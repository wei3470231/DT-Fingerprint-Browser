'use strict';

// Regression & performance test for the manager table with large environment counts.
// Run with: runtime/electron.exe scripts/test-manager-perf.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const ENV_COUNT = 2000;
const GROUP_COUNT = 50;

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-manager-perf-'));
const dataDir = path.join(sandbox, 'data');
fs.mkdirSync(path.join(dataDir, 'profiles'), { recursive: true });

const groups = ['默认分组'];
for (let g = 1; g < GROUP_COUNT; g++) groups.push(`分组-${String(g).padStart(3, '0')}`);

const fixtureEnvs = Array.from({ length: ENV_COUNT }, (_, i) => ({
  id: `env-${(0x10000000 + i).toString(16)}`,
  name: `测试环境-${String(i + 1).padStart(5, '0')}`,
  group: groups[i % groups.length],
  notes: `备注信息-${i % 25}`,
  url: `https://example${i}.test/`,
  remotePortEnabled: true,
  remotePort: 10000 + i,
  browserCore: i % 2 === 0 ? 'chromium' : 'electron',
  language: 'en-US',
  timezone: 'America/New_York',
  customUa: '',
  proxy: i % 3 === 0 ? {
    enabled: true, type: 'socks5', host: `10.0.${(i >> 8) & 255}.${i & 255}`, port: '1080',
    username: 'u', password: 'p', rawString: '', scope: 'all', rules: '', bypass: '<local>;localhost;127.0.0.1'
  } : { enabled: false, type: 'socks5', host: '', port: '', username: '', password: '', rawString: '', scope: 'all', rules: '', bypass: '<local>;localhost;127.0.0.1' },
  rotatingProxy: { enabled: false, filePath: '', rules: '', mode: 'random' },
  blockDialogs: false,
  extensions: '',
  userDataDir: `data\\profiles\\env-${(0x10000000 + i).toString(16)}`,
  fp: {
    schemaVersion: 1,
    seed: (0x1000000000000000n + BigInt(i)).toString(16),
    chromiumSeed: (1000 + i) >>> 0,
    uaString: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36',
    navigator: { platform: 'Win32', hardwareConcurrency: 8, deviceMemory: 16, languages: ['en-US', 'en'] },
    screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, dpr: 1 },
    webgl: { vendor: 'Google Inc. (NVIDIA)', renderer: 'ANGLE (NVIDIA, RTX 3060)' },
    timezone: 'America/New_York',
    fonts: 'win-default',
    noise: { canvas: true, audio: true, rects: true },
    disable: []
  }
}));

fs.writeFileSync(path.join(dataDir, 'environments.json'), JSON.stringify(fixtureEnvs), 'utf8');
fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ browserCore: 'chromium', groups }), 'utf8');
fs.writeFileSync(path.join(dataDir, 'active-instances.json'), '{}', 'utf8');

process.env.DT_APP_ROOT = sandbox;
const { app, BrowserWindow, ipcMain } = require('electron');
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-direct-composition');
app.setPath('userData', path.join(sandbox, 'userData'));

const store = require('../src/manager/store');
const processManager = require('../src/manager/process-manager');

const deadline = setTimeout(() => {
  console.error('Manager perf regression test exceeded deadline');
  app.exit(1);
}, 30000);

app.whenReady().then(async () => {
  // 1. Verify store stat-based cache & fast idle version checks
  const first = store.getEnvironmentsSnapshot();
  assert.equal(first.list.length, ENV_COUNT);

  const tWarm0 = performance.now();
  const second = store.getEnvironmentsSnapshot();
  const warmMs = performance.now() - tWarm0;
  assert.equal(second.version, first.version);
  assert.ok(warmMs < 15, `Warm store snapshot should hit cache (<15ms), got ${warmMs.toFixed(2)}ms`);

  const tPoll0 = performance.now();
  const v = store.getEnvironmentsVersion();
  const sv = store.getSettingsVersion();
  const running = processManager.getRunningStatus();
  const pollMs = performance.now() - tPoll0;
  assert.equal(v, first.version);
  assert.ok(sv.length > 0);
  assert.deepEqual(running, {});
  assert.ok(pollMs < 15, `Idle poll check should be fast (<15ms), got ${pollMs.toFixed(2)}ms`);
  console.log(`PASS store stat cache and idle poll check (warm=${warmMs.toFixed(2)}ms, poll=${pollMs.toFixed(2)}ms)`);

  // Verify external write invalidates cache immediately
  const edited = store.updateEnvironment(fixtureEnvs[0].id, { notes: 'updated-note' });
  assert.equal(edited.notes, 'updated-note');
  const third = store.getEnvironmentsSnapshot();
  assert.notEqual(third.version, first.version);
  assert.equal(third.list[0].notes, 'updated-note');
  console.log('PASS store cache invalidates on write');

  // 2. Mount real manager UI with 2,000 projected environments
  const toListItem = env => ({
    id: env.id, name: env.name, group: env.group, notes: env.notes, browserCore: env.browserCore,
    remotePortEnabled: env.remotePortEnabled, remotePort: env.remotePort,
    language: env.language, timezone: env.timezone, customUa: env.customUa,
    proxy: env.proxy?.enabled ? { enabled: true, type: env.proxy.type, host: env.proxy.host, port: env.proxy.port, scope: env.proxy.scope } : { enabled: false },
    fp: env.fp ? {
      timezone: env.fp.timezone,
      navigator: { hardwareConcurrency: env.fp.navigator?.hardwareConcurrency, deviceMemory: env.fp.navigator?.deviceMemory },
      screen: { width: env.fp.screen?.width, height: env.fp.screen?.height },
      webgl: { renderer: env.fp.webgl?.renderer },
    } : undefined
  });

  ipcMain.handle('get-state', () => {
    const { list } = store.getEnvironmentsSnapshot();
    const settings = store.getSettings();
    return {
      environments: list.map(toListItem),
      groups: store.computeGroups(list, settings),
      running: {},
      settings,
      activeFont: store.getActiveFontInfo()
    };
  });
  ipcMain.handle('get-env', (_e, id) => store.getEnvironment(id));
  ipcMain.handle('get-running-status', () => ({}));
  ipcMain.handle('get-groups', () => store.getGroups());
  ipcMain.handle('get-settings', () => store.getSettings());
  ipcMain.handle('get-fonts', () => ({ fonts: store.getAvailableFonts(), current: store.getActiveFontInfo() }));
  ipcMain.handle('prepare-default-browser', () => {});
  ipcMain.handle('get-sync-status', () => ({ enabled: false, connectedEnvIds: [] }));
  ipcMain.handle('cloud-local-environments', () => store.getEnvironmentsSnapshot().list.map(e => ({ id: e.id, name: e.name, group: e.group, browserCore: e.browserCore })));
  ipcMain.handle('cloud-list-backups', () => []);

  const win = new BrowserWindow({
    width: 1380, height: 880, show: false, backgroundColor: '#0f172a',
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  });

  try {
    await win.loadFile(path.join(PROJECT_ROOT, 'src/gui/ui/index.html'));
    const check = await win.webContents.executeJavaScript(`
      (async () => {
        const waitReady = () => new Promise(resolve => {
          function poll() {
            if (typeof allEnvironments !== 'undefined' && allEnvironments.length === ${ENV_COUNT} &&
                document.querySelectorAll('#envTableBody tr[data-environment-id]').length > 0) {
              resolve();
            } else setTimeout(poll, 10);
          }
          poll();
        });
        await waitReady();
        const nextFrame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

        const initialRows = Array.from(document.querySelectorAll('#envTableBody tr[data-environment-id]'));
        const initialRowSet = new Set(initialRows);

        // Verify DOM row recycling: scrolling and re-rendering reuse existing <tr> nodes without recreating them
        const scroll = document.querySelector('.table-scroll');
        const tJump0 = performance.now();
        scroll.scrollTop = Math.floor(scroll.scrollHeight / 2);
        renderVisibleRows();
        const jumpJsMs = performance.now() - tJump0;
        const midRows = Array.from(document.querySelectorAll('#envTableBody tr[data-environment-id]'));
        const reusedCount = midRows.filter(r => initialRowSet.has(r)).length;
        const midFirstId = midRows[0]?.dataset.environmentId;

        // Verify scroll back to top
        scroll.scrollTop = 0;
        renderVisibleRows();
        const topFirstId = document.querySelector('#envTableBody tr[data-environment-id]')?.dataset.environmentId;

        // Verify delegated checkbox selection & checkAll without recreating rows
        const tChk0 = performance.now();
        const checkAll = document.getElementById('checkAll');
        checkAll.checked = true;
        checkAll.dispatchEvent(new Event('change'));
        const checkAllJsMs = performance.now() - tChk0;
        const selectedCountAfterAll = selectedIds.size;
        const firstChkChecked = document.querySelector('#envTableBody input.row-chk').checked;
        checkAll.checked = false;
        checkAll.dispatchEvent(new Event('change'));

        // Verify delegated group badge filter click
        document.querySelector('#envTableBody .group-filter-badge').click();
        const filteredByGroupCount = filteredEnvironments.length;
        document.getElementById('filterGroup').value = '';
        document.getElementById('filterGroup').dispatchEvent(new Event('change'));

        // Verify openEditModal fetches full env via get-env
        await openEditModal(allEnvironments[0]);
        const modalUrl = document.getElementById('formUrl').value;
        const modalNotes = document.getElementById('formNotes').value;
        document.getElementById('envModal').classList.remove('show');

        // Verify cloud local list virtualizes, group upload mode filters strictly by group & cleans up DOM nodes on close
        const domBeforeCloud = document.getElementsByTagName('*').length;
        document.getElementById('cloudUploadPanel').open = true;
        await refreshCloudLocalEnvironments();
        const cloudRenderedItems = document.querySelectorAll('#cloudLocalEnvironments label').length;

        // Verify switching to "按分组上传" hides search, shows group selector, and filters list to ONLY that group
        const modeSelect = document.getElementById('cloudUploadMode');
        const groupSelect = document.getElementById('cloudUploadGroup');
        modeSelect.value = 'group';
        modeSelect.dispatchEvent(new Event('change'));
        const groupWrapVisible = getComputedStyle(document.getElementById('cloudUploadGroupWrap')).display !== 'none';
        const searchWrapHidden = getComputedStyle(document.getElementById('cloudLocalSearchWrap')).display === 'none';
        const firstGroupName = groupSelect.value;
        const firstGroupCount = cloudFilteredLocal.length;
        const allMatchFirstGroup = cloudFilteredLocal.every(e => ((e.group || '').trim() || '默认分组') === firstGroupName);

        groupSelect.selectedIndex = Math.min(1, groupSelect.options.length - 1);
        groupSelect.dispatchEvent(new Event('change'));
        const secondGroupName = groupSelect.value;
        const secondGroupFirstText = document.querySelector('#cloudLocalEnvironments label')?.textContent || '';
        const allMatchSecondGroup = cloudFilteredLocal.every(e => ((e.group || '').trim() || '默认分组') === secondGroupName);

        // Switch back to individual mode and confirm group selector hides properly
        modeSelect.value = 'individual';
        modeSelect.dispatchEvent(new Event('change'));
        const groupWrapHiddenBack = getComputedStyle(document.getElementById('cloudUploadGroupWrap')).display === 'none';

        closeThemeModal();
        const domAfterClose = document.getElementsByTagName('*').length;

        // Verify renderTable(false) JS time is tiny
        const tRt0 = performance.now();
        renderTable(false);
        const renderTableJsMs = performance.now() - tRt0;

        await nextFrame();
        return {
          initialRowCount: initialRows.length,
          reusedCount,
          midRowCount: midRows.length,
          midFirstId,
          topFirstId,
          jumpJsMs,
          checkAllJsMs,
          selectedCountAfterAll,
          firstChkChecked,
          filteredByGroupCount,
          modalUrl,
          modalNotes,
          domBeforeCloud,
          cloudRenderedItems,
          groupWrapVisible,
          searchWrapHidden,
          firstGroupCount,
          allMatchFirstGroup,
          secondGroupName,
          secondGroupFirstText,
          allMatchSecondGroup,
          groupWrapHiddenBack,
          domAfterClose,
          renderTableJsMs
        };
      })()
    `);

    assert.ok(check.initialRowCount > 0 && check.initialRowCount < 40, `Expected virtualized rows, got ${check.initialRowCount}`);
    assert.equal(check.reusedCount, Math.min(check.initialRowCount, check.midRowCount), 'Scrolling must recycle existing <tr> DOM nodes');
    assert.notEqual(check.midFirstId, check.topFirstId, 'Scrolling to middle must render different environments');
    assert.equal(check.topFirstId, fixtureEnvs[0].id, 'Scrolling back to top must restore first environment');
    assert.equal(check.selectedCountAfterAll, ENV_COUNT);
    assert.equal(check.firstChkChecked, true);
    assert.equal(check.filteredByGroupCount, ENV_COUNT / GROUP_COUNT);
    assert.equal(check.modalUrl, 'https://example0.test/');
    assert.equal(check.modalNotes, 'updated-note');
    assert.ok(check.cloudRenderedItems > 0 && check.cloudRenderedItems < 50, `Cloud local list must virtualize, got ${check.cloudRenderedItems}`);
    assert.equal(check.groupWrapVisible, true, 'Group selector must be visible in group upload mode');
    assert.equal(check.searchWrapHidden, true, 'Search box must be hidden via [hidden] in group upload mode');
    assert.equal(check.firstGroupCount, ENV_COUNT / GROUP_COUNT, 'Group upload mode must filter strictly to selected group');
    assert.equal(check.allMatchFirstGroup, true, 'Every filtered row must belong to selected group 1');
    assert.equal(check.allMatchSecondGroup, true, 'Every filtered row must belong to selected group 2');
    assert.ok(check.secondGroupFirstText.includes(check.secondGroupName), 'Rendered group preview must update when switching groups');
    assert.equal(check.groupWrapHiddenBack, true, 'Group selector must hide when switching back to individual mode');
    assert.ok(check.domAfterClose <= check.domBeforeCloud + 50, 'Closing settings modal must release cloud list DOM nodes');
    assert.ok(check.jumpJsMs < 30, `Scroll jump JS must be fast (<30ms), got ${check.jumpJsMs.toFixed(1)}ms`);
    assert.ok(check.checkAllJsMs < 30, `checkAll JS must be fast (<30ms), got ${check.checkAllJsMs.toFixed(1)}ms`);
    assert.ok(check.renderTableJsMs < 30, `renderTable JS must be fast (<30ms), got ${check.renderTableJsMs.toFixed(1)}ms`);

    // 3. Verify partial running state-updated patches visible row without rebuilding DOM
    win.webContents.send('state-updated', {
      partial: 'running',
      running: { [fixtureEnvs[0].id]: { pid: 99999, core: 'chromium', port: 10000 } }
    });
    const partialResult = await win.webContents.executeJavaScript(`
      new Promise(resolve => setTimeout(() => {
        const firstRow = document.querySelector('#envTableBody tr[data-environment-id]');
        resolve({
          statRunning: document.getElementById('statRunning').textContent,
          badgeClass: firstRow.querySelector('.status-badge').className,
          statusText: firstRow.querySelector('.status-text').textContent,
          delDisabled: firstRow.querySelector('button[data-action="delete"]').disabled
        });
      }, 50))
    `);
    assert.equal(partialResult.statRunning, '1');
    assert.match(partialResult.badgeClass, /\brunning\b/);
    assert.equal(partialResult.statusText, '运行中');
    assert.equal(partialResult.delDisabled, true);

    console.log(`PASS 2000-env virtual row recycling, delegation, get-env modal, cloud virtualization & partial running push (jumpJs=${check.jumpJsMs.toFixed(1)}ms, checkAllJs=${check.checkAllJsMs.toFixed(1)}ms, renderTableJs=${check.renderTableJsMs.toFixed(1)}ms)`);
  } finally {
    win.destroy();
  }

  clearTimeout(deadline);
  app.exit(0);
}).catch(error => {
  clearTimeout(deadline);
  console.error(error);
  app.exit(1);
}).finally(() => {
  try { fs.rmSync(sandbox, { recursive: true, force: true }); } catch {}
});


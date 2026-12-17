// 0. 主进程调度防护：若携带浏览器参数启动（如点击【启动环境】拉起新进程），直接转发至浏览器主模块
// 当作为 app.asar 发行时，所有拉起 electron.exe 的子进程都会默认加载主入口。
// 必须在最前置进行拦截分流，杜绝误触管理器的全局互斥锁导致浏览器子进程秒退！
const isBrowserProcess = process.argv.some(a => 
  a.startsWith('--env-id=') || 
  a === '--browser-mode' || 
  a.startsWith('--browser-mode=') ||
  a.includes('src/browser/main.js') ||
  a.includes('src\\browser\\main.js') ||
  a.startsWith('--remote-debugging-port=')
);

if (isBrowserProcess) {
  require('../browser/main.js');
} else {
  runManager();
}

function runManager() {
  const { app, BrowserWindow, ipcMain, shell, Menu, Tray, nativeImage, screen, dialog } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const store = require('../manager/store');
const cloudSync = require('../manager/cloud-sync');
const processManager = require('../manager/process-manager');
const { chromiumProfile } = require('../manager/chromium');
const systemSettings = require('../manager/system-settings');
const { ensureCore } = require('../../scripts/runtime-path');
const { chromiumSeed } = require('../shared/chromium-seed');
const ipcHub = require('../manager/ipc-hub');
const { parseCookies, exportAsJson, exportAsNetscape } = require('../shared/cookie-helper');

// 核心修复：彻底根除 Chromium 在 Windows 双屏跨屏移动、高刷新率/DPI差异、睡眠唤醒下的 UI 偶发黑屏
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-direct-composition');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-gpu-process-crash-limit');
app.commandLine.appendSwitch('high-dpi-support', '1');

// Keep the manager lock away from the older app's userData directory.
const managerData = path.join(store.DATA_DIR, 'manager-v3');
fs.mkdirSync(managerData, { recursive: true });
app.setPath('userData', managerData);
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  console.log('[DT Manager] 检测到管理器已有实例正在运行，禁止多开，当前进程自动退出。');
  app.quit();
  process.exit(0);
}

let mainWindow = null;
let rendererRecoveryScheduled = false;
let lastRendererRecoveryAt = 0;

function logRendererFailure(eventName, details = {}) {
  const entry = JSON.stringify({
    time: new Date().toISOString(),
    event: eventName,
    reason: details.reason || '',
    exitCode: Number.isFinite(details.exitCode) ? details.exitCode : null,
  }) + '\n';
  fs.promises.mkdir(store.DATA_DIR, { recursive: true })
    .then(() => fs.promises.appendFile(path.join(store.DATA_DIR, 'manager-renderer.log'), entry, 'utf8'))
    .catch(error => console.warn('[DT Manager] 无法写入渲染进程诊断日志:', error.message));
}

function recoverRenderer(eventName, details = {}) {
  logRendererFailure(eventName, details);
  if (isQuitting || rendererRecoveryScheduled || !mainWindow || mainWindow.isDestroyed()) return;
  const now = Date.now();
  if (now - lastRendererRecoveryAt < 10000) {
    console.warn('[DT Manager] 短时间内重复出现渲染进程异常，已限制自动重载。');
    return;
  }
  lastRendererRecoveryAt = now;
  rendererRecoveryScheduled = true;
  setTimeout(() => {
    rendererRecoveryScheduled = false;
    if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.reload();
  }, 300);
}
let tray = null;
let isQuitting = false;
let hasShownTrayBalloon = false;

// 多级可靠图标解析：确保在开发模式、asar打包模式、安装后的不同工作目录下，任务栏与托盘图标永不丢失
function getAppIcon() {
  const candidates = [
    path.resolve(__dirname, '../../app.ico'),
    path.resolve(__dirname, '../../../app.ico'),
    path.resolve(__dirname, '../../../../app.ico'),
    path.join(process.resourcesPath || '', '../app.ico'),
    path.join(process.resourcesPath || '', 'app.ico'),
    path.join(process.env.DT_APP_ROOT || '', 'app.ico'),
    path.resolve(process.cwd(), 'app.ico')
  ];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      try {
        const img = nativeImage.createFromPath(c);
        if (!img.isEmpty()) return { path: c, native: img };
      } catch (_) {}
    }
  }

  // 兜底内存 16x16 图标，杜绝空图标导致托盘或任务栏隐形
  const fallbackPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAAXNSR0IArs4c6QAAAERlWElmTU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAIKADAAQAAAABAAAAIAAAAACcA80OAAABeUlEQVRYCe2WvUoDQRRGz8xsks0mZqNEETsVFCx9C618CF/C1s7S0lcQLAQVLCwsxCL4A8VSsBBBSLJZ/mYmmw2bxISksuAOd1jOPfdw586Zmd3t7S2pX6fVag07nU71Y2K/3295nndjPvf+u5eXlzf7/b78t1sJ4L/b/t0rADqgAw6k+77v7/f7cRrf399vFovFU3n9+vqq3W6347i3+Xw+L6+D4TDuO44zF3sURf8iAJ8vFovv+/1e5y5QADjA3gE4jmM7jsM2x3Hc27ZtO46D74eG4zje7Xa7T6fT6fN2u73t+/7rYDDYltdhGG66rvuIomg7n8/v2u12x3VdjuOwv7u9AeA3n8+v9/v9/vV6/Wzb9kH34/HYDgaDjeM4vM+8915eXn57v99713XvjuN89Xq9G/V3Op13wQv/6wXgVb7vN9vt9sVxnP1+v3+3bXt7fn5e11vP8zqe5+Xf8+jDfwF4VbPZnHa73afjOLvFYnFnXqfT4TjOdZIk+6b/h/Y3aA5o7bU1+fAAAAAASUVORK5CYII=';
  const img = nativeImage.createFromDataURL(fallbackPng);
  return { path: null, native: img };
}

function showMainWindow() {
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

app.on('second-instance', () => {
  showMainWindow();
});

function createWindow() {
  const isStartMinimized = process.argv.includes('--minimized') || process.argv.includes('--hidden');
  const appIcon = getAppIcon();

  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1060,
    minHeight: 600,
    show: !isStartMinimized,
    title: 'DT - 指纹浏览器',
    icon: appIcon.native || appIcon.path || undefined,
    backgroundColor: '#0f172a',
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      backgroundThrottling: false,
      spellcheck: false
    }
  });

  if (appIcon.native) {
    mainWindow.setIcon(appIcon.native);
  }

  // 双屏支持与最小化/唤醒黑屏自愈
  mainWindow.on('minimize', () => {
    // 确保最小化时在对应显示器的任务栏保持图标可见
    mainWindow.setSkipTaskbar(false);
  });

  mainWindow.on('restore', () => {
    mainWindow.setSkipTaskbar(false);
    mainWindow.show();
    mainWindow.focus();
    // 关键：强制 Chromium 表面重绘合成，杜绝双屏最小化恢复后的黑屏
    mainWindow.webContents.invalidate();
    broadcastState(false);
  });

  mainWindow.on('show', () => {
    mainWindow.setSkipTaskbar(false);
    mainWindow.webContents.invalidate();
    broadcastState(false);
  });

  mainWindow.on('focus', () => {
    mainWindow.webContents.invalidate();
  });

  mainWindow.on('moved', () => {
    // 跨屏移动后强制重绘
    mainWindow.webContents.invalidate();
  });

  // 记录崩溃原因，并限制自动恢复频率，避免崩溃重载循环。
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.warn('[DT Manager] 渲染进程异常:', details.reason, details.exitCode);
    if (details.reason !== 'clean-exit') recoverRenderer('render-process-gone', details);
  });

  mainWindow.webContents.on('unresponsive', () => {
    console.warn('[DT Manager] 界面无响应，正在自动刷新恢复...');
    recoverRenderer('unresponsive');
  });

  Menu.setApplicationMenu(null);
  mainWindow.setMenu(null);
  mainWindow.setMenuBarVisibility(false);

  // 启用右键菜单（复制、粘贴、剪切、全选）
  mainWindow.webContents.on('context-menu', (_e, params) => {
    const template = [];
    if (params.isEditable) {
      template.push({ label: '剪切 (Cut)', role: 'cut', enabled: params.editFlags.canCut });
      template.push({ label: '复制 (Copy)', role: 'copy', enabled: params.editFlags.canCopy });
      template.push({ label: '粘贴 (Paste)', role: 'paste', enabled: params.editFlags.canPaste });
      template.push({ type: 'separator' });
      template.push({ label: '全选 (Select All)', role: 'selectAll', enabled: params.editFlags.canSelectAll });
    } else if (params.selectionText && params.selectionText.trim()) {
      template.push({ label: '复制 (Copy)', role: 'copy' });
    } else {
      template.push({ label: '重新加载页面', click: () => mainWindow.webContents.reload() });
      template.push({ label: '检查元素', click: () => mainWindow.webContents.openDevTools({ mode: 'detach' }) });
    }
    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup({ window: mainWindow });
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'ui/index.html'));

  if (process.argv.includes('--take-screenshots')) {
    mainWindow.webContents.once('did-finish-load', async () => {
      const screenshotsDir = path.resolve(__dirname, '../../assets/screenshots');
      if (!fs.existsSync(screenshotsDir)) fs.mkdirSync(screenshotsDir, { recursive: true });
      await new Promise(r => setTimeout(r, 2500));

      // 1. Capture Manager Main Window
      const imgMain = await mainWindow.webContents.capturePage();
      fs.writeFileSync(path.join(screenshotsDir, 'manager-main.png'), imgMain.toPNG());
      console.log('✅ Captured manager-main.png');

      // 2. Open theme modal
      await mainWindow.webContents.executeJavaScript(`
        if (typeof openThemeModal === 'function') openThemeModal();
        else document.getElementById('themeModal').style.display = 'flex';
      `);
      await new Promise(r => setTimeout(r, 1200));
      const imgTheme = await mainWindow.webContents.capturePage();
      fs.writeFileSync(path.join(screenshotsDir, 'manager-settings.png'), imgTheme.toPNG());
      console.log('✅ Captured manager-settings.png');

      // 3. Open env modal
      await mainWindow.webContents.executeJavaScript(`
        document.getElementById('themeModal').style.display = 'none';
        if (typeof openEditModal === 'function') openEditModal(allEnvironments && allEnvironments[0]);
        else document.getElementById('envModal').style.display = 'flex';
      `);
      await new Promise(r => setTimeout(r, 1200));
      const imgEnv = await mainWindow.webContents.capturePage();
      fs.writeFileSync(path.join(screenshotsDir, 'manager-env-config.png'), imgEnv.toPNG());
      console.log('✅ Captured manager-env-config.png');

      // 4. Open fingerprint probe window
      const testWin = new BrowserWindow({
        width: 1280,
        height: 850,
        show: true,
        backgroundColor: '#0f172a',
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true
        }
      });
      testWin.loadFile(path.resolve(__dirname, '../browser/testing/index.html'));
      await new Promise(r => setTimeout(r, 2500));
      const imgProbe = await testWin.webContents.capturePage();
      fs.writeFileSync(path.join(screenshotsDir, 'fingerprint-probe.png'), imgProbe.toPNG());
      console.log('✅ Captured fingerprint-probe.png');
      testWin.destroy();

      isQuitting = true;
      app.quit();
      process.exit(0);
    });
  }

  // 关键：拦截 UI 上的关闭操作（点击右上角X或Alt+F4），阻止销毁，强制最小化/隐藏到系统托盘
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow.hide();

      // 首次隐藏到托盘时，显示 Windows 右下角通知气泡提示
      if (tray && process.platform === 'win32' && !hasShownTrayBalloon) {
        hasShownTrayBalloon = true;
        try {
          tray.displayBalloon({
            iconType: 'info',
            title: 'DT - 指纹浏览器',
            content: '管理器已最小化至任务图标栏。如需彻底关闭，请在右下角图标右键选择【退出管理器】。'
          });
        } catch (_) {}
      }
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// 创建系统托盘（任务图标栏）
function createTray() {
  if (tray) return;

  const appIcon = getAppIcon();
  tray = new Tray(appIcon.native || appIcon.path);
  tray.setToolTip('DT - 指纹浏览器 (后台运行中)');

  const updateTrayMenu = () => {
    const runningStatus = processManager.getRunningStatus();
    const runningCount = Object.keys(runningStatus).length;

    const contextMenu = Menu.buildFromTemplate([
      {
        label: '显示主界面',
        click: () => showMainWindow()
      },
      {
        label: `当前运行中: ${runningCount} 个浏览器`,
        enabled: false
      },
      {
        label: '停止所有运行中的浏览器',
        enabled: runningCount > 0,
        click: async () => {
          await processManager.stopAll();
          broadcastState(true);
        }
      },
      { type: 'separator' },
      {
        label: '退出管理器',
        click: () => {
          isQuitting = true;
          app.quit();
        }
      }
    ]);

    tray.setContextMenu(contextMenu);
  };

  updateTrayMenu();
  tray.setToolTip('DT - 指纹浏览器 (后台运行中)');

  // 单击托盘图标：唤起并置顶主界面
  tray.on('click', () => {
    showMainWindow();
  });

  // 双击托盘图标：唤起并置顶主界面
  tray.on('double-click', () => {
    showMainWindow();
  });

  // 弹出右键菜单前动态更新当前运行环境数量
  tray.on('right-click', () => {
    updateTrayMenu();
  });
}

// 将环境对象投影为列表渲染所需的轻量摘要，大幅降低 IPC 序列化与内存拷贝开销；
// 编辑弹窗需要完整字段时再通过 get-env 按单个 ID 拉取。
function toEnvironmentListItem(env) {
  if (!env || typeof env !== 'object') return env;
  const fp = env.fp;
  const proxy = env.proxy;
  return {
    id: env.id,
    name: env.name,
    group: env.group,
    notes: env.notes,
    browserCore: env.browserCore,
    remotePortEnabled: env.remotePortEnabled,
    remotePort: env.remotePort,
    language: env.language,
    timezone: env.timezone,
    customUa: env.customUa,
    proxy: proxy && proxy.enabled ? {
      enabled: true,
      type: proxy.type,
      host: proxy.host,
      port: proxy.port,
      scope: proxy.scope,
    } : { enabled: false },
    fp: fp ? {
      timezone: fp.timezone,
      navigator: fp.navigator ? {
        hardwareConcurrency: fp.navigator.hardwareConcurrency,
        deviceMemory: fp.navigator.deviceMemory,
      } : undefined,
      screen: fp.screen ? {
        width: fp.screen.width,
        height: fp.screen.height,
      } : undefined,
      webgl: fp.webgl ? {
        renderer: fp.webgl.renderer,
      } : undefined,
    } : undefined,
  };
}

let cachedListProjection = { version: null, items: null };

function getProjectedEnvironments() {
  const { list, version } = store.getEnvironmentsSnapshot();
  if (cachedListProjection.version !== version || !cachedListProjection.items) {
    cachedListProjection = {
      version,
      items: list.map(toEnvironmentListItem),
    };
  }
  return { list, items: cachedListProjection.items, version };
}

function fontSignature(font) {
  if (!font) return '';
  return `${font.id || ''}|${font.type || ''}|${font.fileUrl || ''}`;
}

// 统一数据与状态
function getFullState() {
  const { list, items, version: envVersion } = getProjectedEnvironments();
  const running = processManager.getRunningStatus();
  const settings = store.getSettings();
  const settingsVersion = store.getSettingsVersion();
  const activeFont = store.getActiveFontInfo();
  const groups = store.computeGroups(list, settings);
  return {
    state: { environments: items, groups, running, settings, activeFont },
    meta: {
      envVersion,
      settingsVersion,
      fontKey: fontSignature(activeFont),
      runningJson: JSON.stringify(running),
    },
  };
}

let lastBroadcastMeta = {
  envVersion: null,
  settingsVersion: null,
  fontKey: null,
  runningJson: null,
};

function recordBroadcastMeta(meta) {
  lastBroadcastMeta = { ...meta };
}

function isElectronWindowConnected(id, running) {
  return Object.hasOwn(running, id) && running[id].core !== 'chromium' && ipcHub.isClientConnected(id);
}

function environmentRuntimeCore(env, active) {
  return active ? (active.core || 'electron') : env.browserCore;
}

function cookieEnvironmentStatus(id) {
  if (!id) return { error: '未指定环境ID' };
  const env = store.getEnvironment(id);
  if (!env) return { error: '未找到该环境。' };
  const active = processManager.getRunningStatus()[id];
  if (environmentRuntimeCore(env, active) === 'chromium') {
    return { error: 'Chromium 环境暂不支持 Cookie 导入和导出。' };
  }
  return { active };
}

function comparableProxy(value) {
  const { rawString, ...proxy } = store.parseAndBuildProxyConfig(value);
  return proxy.enabled ? proxy : { enabled: false };
}

function comparableRotatingProxy(value) {
  if (!value?.enabled) return { enabled: false };
  return { enabled: true, filePath: value.filePath || '', rules: value.rules || '', mode: value.mode || 'random' };
}

function broadcastState(force = false) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!force && !mainWindow.isVisible()) return;

  if (!force && lastBroadcastMeta.envVersion !== null) {
    const envVersion = store.getEnvironmentsVersion();
    const settingsVersion = store.getSettingsVersion();
    const activeFont = store.getActiveFontInfo();
    const fontKey = fontSignature(activeFont);
    const running = processManager.getRunningStatus();
    const runningJson = JSON.stringify(running);

    if (
      envVersion === lastBroadcastMeta.envVersion &&
      settingsVersion === lastBroadcastMeta.settingsVersion &&
      fontKey === lastBroadcastMeta.fontKey
    ) {
      if (runningJson === lastBroadcastMeta.runningJson) {
        return;
      }
      lastBroadcastMeta.runningJson = runningJson;
      mainWindow.webContents.send('state-updated', { partial: 'running', running });
      return;
    }
  }

  const { state, meta } = getFullState();
  if (
    force ||
    meta.envVersion !== lastBroadcastMeta.envVersion ||
    meta.settingsVersion !== lastBroadcastMeta.settingsVersion ||
    meta.fontKey !== lastBroadcastMeta.fontKey ||
    meta.runningJson !== lastBroadcastMeta.runningJson
  ) {
    recordBroadcastMeta(meta);
    mainWindow.webContents.send('state-updated', state);
  }
}

async function confirmCloudAction(message, detail, button) {
  const dialogOptions = {
    type: 'warning', title: 'DT 云同步', message, detail,
    buttons: ['取消', button], defaultId: 0, cancelId: 0, noLink: true,
  };
  const result = mainWindow && !mainWindow.isDestroyed()
    ? await dialog.showMessageBox(mainWindow, dialogOptions)
    : await dialog.showMessageBox(dialogOptions);
  return result.response === 1;
}

function confirmEnvironmentOverwrite(env) {
  return confirmCloudAction('覆盖本机环境「' + env.name + '」？',
    (env.group || '默认分组') + ' · ' + (env.browserCore === 'chromium' ? 'Chromium' : 'Electron'), '确认覆盖');
}

function confirmEnvironmentBatchOverwrite(environments) {
  const names = environments.slice(0, 8).map(env => '「' + env.name + '」').join('、');
  const remaining = environments.length > 8 ? ' 等 ' + environments.length + ' 个环境' : '';
  return confirmCloudAction('整批恢复会覆盖本机 ' + environments.length + ' 个同名环境，是否继续？',
    '受影响的环境：' + names + remaining + '。备份中的其他环境会新增；未涉及的本机环境保持不变。', '确认整批恢复');
}

const backupFileFilters = [{ name: 'DT 同步备份', extensions: ['dt-sync.gz', 'gz'] }];
let selectedBackupFile = null;

app.whenReady().then(async () => {
  await store.withStoreWrite(store.loadAll);
  createWindow();
  createTray();

  // IPC 接口
  ipcMain.handle('get-state', () => {
    const { state, meta } = getFullState();
    recordBroadcastMeta(meta);
    return state;
  });
  ipcMain.handle('get-env', (_e, id) => store.getEnvironment(id));
  ipcMain.handle('get-running-status', () => processManager.getRunningStatus());
  ipcMain.handle('get-settings', () => store.getSettings());
  async function persistCloudConnection(config) {
    if (!config.address && !config.key) return config;
    const current = store.getSettings().cloudSync || {};
    if (current.address !== config.address || current.key !== config.key) {
      await store.withStoreWrite(() => store.updateSettings({ cloudSync: config }));
    }
    return config;
  }

  ipcMain.handle('cloud-save-connection', async (_event, input) => {
    const cloudSyncConfig = cloudSync.normalizeConnection(input);
    await store.withStoreWrite(() => store.updateSettings({ cloudSync: cloudSyncConfig }));
    return cloudSyncConfig;
  });
  ipcMain.handle('cloud-test-connection', async (_event, input) => {
    const config = cloudSync.normalizeConnection(input);
    const list = await cloudSync.listEnvironments(config);
    await persistCloudConnection(config);
    return { ok: true, count: list.environments.length, maxBytes: list.maxBytes, connection: config };
  });
  ipcMain.handle('cloud-local-environments', () => cloudSync.localEnvironments());
  ipcMain.handle('cloud-list', async (_event, input) => {
    const config = cloudSync.normalizeConnection(input);
    const result = await cloudSync.listEnvironments(config);
    await persistCloudConnection(config);
    return result;
  });
  ipcMain.handle('cloud-list-backups', () => cloudSync.listBackups());
  ipcMain.handle('cloud-open-backups', () => {
    fs.mkdirSync(cloudSync.backupDirectory, { recursive: true });
    return shell.openPath(cloudSync.backupDirectory);
  });
  ipcMain.handle('cloud-upload', async (_event, { connection, selection }) => {
    const config = cloudSync.normalizeConnection(connection);
    await persistCloudConnection(config);
    return cloudSync.uploadSelection(config, selection);
  });
  ipcMain.handle('cloud-download', async (_event, { connection, item }) => {
    const config = cloudSync.normalizeConnection(connection);
    await persistCloudConnection(config);
    const result = await cloudSync.syncEnvironment(config, item, confirmEnvironmentOverwrite);
    if (result) broadcastState(true);
    return result;
  });
  ipcMain.handle('cloud-restore-snapshot', async (_event, { connection, revision }) => {
    const config = cloudSync.normalizeConnection(connection);
    await persistCloudConnection(config);
    const result = await cloudSync.syncSnapshot(config, revision, confirmEnvironmentBatchOverwrite);
    if (result) broadcastState(true);
    return result;
  });
  ipcMain.handle('cloud-delete-snapshot', async (_event, { connection, revision, label }) => {
    const config = cloudSync.normalizeConnection(connection);
    if (!await confirmCloudAction('确认删除云端备份？',
      (label || revision) + '\n删除后无法从服务器恢复该云端快照。', '确认删除')) return null;
    await persistCloudConnection(config);
    return cloudSync.deleteSnapshot(config, revision);
  });
  ipcMain.handle('cloud-export-file', async () => {
    const date = new Date().toISOString().replace(/[:.]/g, '-');
    const answer = await dialog.showSaveDialog(mainWindow, {
      title: '导出本地备份', defaultPath: 'DT-' + date + '.dt-sync.gz', filters: backupFileFilters,
    });
    if (answer.canceled || !answer.filePath) return null;
    const file = /\.dt-sync\.gz$/i.test(answer.filePath) ? answer.filePath : answer.filePath.replace(/\.gz$/i, '') + '.dt-sync.gz';
    if (file !== answer.filePath && fs.existsSync(file) &&
        !await confirmCloudAction('覆盖已有的本地备份文件？', path.basename(file), '确认覆盖')) return null;
    return cloudSync.exportFile(file);
  });
  ipcMain.handle('cloud-open-file', async () => {
    selectedBackupFile = null;
    const answer = await dialog.showOpenDialog(mainWindow, {
      title: '选择同步备份文件', filters: backupFileFilters, properties: ['openFile'],
    });
    if (answer.canceled || !answer.filePaths[0]) return null;
    const file = answer.filePaths[0];
    const environments = await cloudSync.inspectFile(file);
    selectedBackupFile = file;
    return { name: path.basename(file), environments };
  });
  ipcMain.handle('cloud-restore-file', async (_event, id) => {
    if (!selectedBackupFile) throw new Error('请先选择本地备份文件。');
    const result = await cloudSync.restoreFile(selectedBackupFile, id, confirmEnvironmentOverwrite);
    if (result) broadcastState(true);
    return result;
  });
  ipcMain.handle('cloud-restore-file-all', async () => {
    if (!selectedBackupFile) throw new Error('请先选择本地备份文件。');
    const result = await cloudSync.restoreFileAll(selectedBackupFile, confirmEnvironmentBatchOverwrite);
    if (result) broadcastState(true);
    return result;
  });
  ipcMain.handle('cloud-restore-backup', async (_event, id) => {
    if (!cloudSync.listBackups().includes(id)) throw new Error('没有找到选中的本地备份。');
    if (!await confirmCloudAction('确认恢复本地备份？',
      id + '\n恢复前会另存当前浏览器资料。', '备份并恢复')) return null;
    const result = await cloudSync.restoreBackup(id);
    broadcastState(true);
    return result;
  });
  const prepareCore = (sender, core) => ensureCore(core, store.ROOT_DIR, status => {
    if (!sender.isDestroyed()) sender.send('core-install-progress', status);
  });
  ipcMain.handle('prepare-default-browser', event => prepareCore(event.sender, 'chromium'));
  ipcMain.handle('select-browser-core', async (event, core) => {
    await prepareCore(event.sender, core);
    await store.withStoreWrite(() => store.updateSettings({ browserCore: core }));
    broadcastState(true);
    return core;
  });
  ipcMain.handle('update-settings', async (_e, patch) => {
    const updated = await store.withStoreWrite(() => store.updateSettings(patch));
    broadcastState(true);
    return updated;
  });
  ipcMain.handle('get-system-status', () => systemSettings.getSystemStatusAsync(app));
  ipcMain.handle('get-autostart', () => systemSettings.getAutoStartAsync(app));
  ipcMain.handle('set-autostart', (_e, { enabled, silent }) => systemSettings.setAutoStartAsync(app, enabled, silent));
  ipcMain.handle('get-path-status', () => systemSettings.getPathStatusAsync());
  ipcMain.handle('set-path-env', (_e, { enabled }) => systemSettings.setPathEnvironmentAsync(enabled));
  ipcMain.handle('get-random-fp', (_e, options) => store.getRandomFp(options));

  // 字体管理 IPC
  ipcMain.handle('get-fonts', () => ({
    fonts: store.getAvailableFonts(),
    current: store.getActiveFontInfo()
  }));
  ipcMain.handle('set-font', async (_e, fontId) => {
    await store.withStoreWrite(() => store.updateSettings({ fontFamily: fontId }));
    const active = store.getActiveFontInfo();
    broadcastState(true);
    return { success: true, active };
  });
  ipcMain.handle('open-fonts-dir', () => {
    shell.openPath(store.FONTS_DIR);
  });
  ipcMain.handle('open-external', (_e, url) => {
    if (url && (url.startsWith('https://') || url.startsWith('http://'))) {
      shell.openExternal(url);
    }
  });

  ipcMain.handle('get-groups', () => store.getGroups());
  ipcMain.handle('add-group', async (_e, name) => {
    const res = await store.withStoreWrite(() => store.addGroup(name));
    broadcastState();
    return res;
  });
  ipcMain.handle('delete-group', async (_e, name) => {
    const res = await store.withStoreWrite(() => store.deleteGroup(name));
    broadcastState();
    return res;
  });
  ipcMain.handle('rename-group', async (_e, { oldName, newName }) => {
    const res = await store.withStoreWrite(() => store.renameGroup(oldName, newName));
    broadcastState();
    return res;
  });
  ipcMain.handle('batch-set-group', async (_e, payload) => {
    const ids = (payload && payload.ids) || [];
    const targetGroup = (payload && (payload.group || payload.groupName)) || '默认分组';
    const count = await store.withStoreWrite(() => store.batchSetGroup(ids, targetGroup));
    broadcastState();
    return { success: true, count };
  });

  ipcMain.handle('create-env', async (_e, data) => {
    const created = await store.withStoreWrite(() => store.addEnvironment(data));
    broadcastState();
    return created;
  });

  ipcMain.handle('update-env', async (_e, { id, updates }) => {
    const previous = store.getEnvironment(id);
    if (!previous) throw new Error(`未找到环境 ID: ${id}`);
    const active = processManager.getRunningStatus()[id];
    if (active?.core === 'chromium') {
      const proxyChanged = updates.proxy !== undefined &&
        !isDeepStrictEqual(comparableProxy(previous.proxy), comparableProxy(updates.proxy));
      const rotatingProxyChanged = updates.rotatingProxy !== undefined &&
        !isDeepStrictEqual(comparableRotatingProxy(previous.rotatingProxy), comparableRotatingProxy(updates.rotatingProxy));
      if (proxyChanged || rotatingProxyChanged) {
        throw new Error('请先停止 Chromium 环境，再修改代理配置。');
      }
    }
    const updated = await store.withStoreWrite(() => store.updateEnvironment(id, updates));
    if (previous.fp?.seed !== updated.fp?.seed || chromiumSeed(previous.fp) !== chromiumSeed(updated.fp) ||
      previous.customUa !== updated.customUa ||
      previous.language !== updated.language || previous.timezone !== updated.timezone) {
      await processManager.refreshChromium(id);
    }
    broadcastState();
    return updated;
  });

  ipcMain.handle('delete-env', async (_e, id) => {
    const res = await processManager.removeEnvironment(id, { stopRunning: true });
    broadcastState();
    return res;
  });

  ipcMain.handle('clear-env-cache', async (_e, id) => {
    const res = await processManager.clearCache(id);
    if (!res) {
      throw new Error('当前环境正在运行中，清理缓存前请先停止该环境！');
    }
    broadcastState();
    return res;
  });

  ipcMain.handle('clone-env', async (_e, { id, newName }) => {
    const cloned = await store.withStoreWrite(() => store.cloneEnvironment(id, newName));
    broadcastState();
    return cloned;
  });

  ipcMain.handle('random-fp', async (_e, id) => {
    const updated = await processManager.randomizeEnvironment(id);
    broadcastState();
    return updated;
  });

  ipcMain.handle('launch-env', async (_e, id) => {
    const res = await processManager.launch(id);
    broadcastState();
    return res;
  });

  ipcMain.handle('stop-env', async (_e, id) => {
    const res = await processManager.stop(id);
    broadcastState();
    return res;
  });

  ipcMain.handle('stop-all', async () => {
    const res = await processManager.stopAll();
    broadcastState();
    return res;
  });

  ipcMain.handle('open-path', (_e, targetPath) => {
    if (!targetPath) return;
    let absPath = targetPath;
    if (!path.isAbsolute(targetPath)) {
      const sub = path.basename(targetPath);
      absPath = path.join(store.PROFILES_DIR, sub);
    }
    if (!fs.existsSync(absPath)) {
      try { fs.mkdirSync(absPath, { recursive: true }); } catch (_) {}
    }
    shell.openPath(absPath);
  });

  ipcMain.handle('open-environment-directory', (_e, id) => {
    const env = store.getEnvironment(id);
    if (!env) return '未找到该环境。';
    const active = processManager.getRunningStatus()[id];
    const electronPath = env.userDataDir || env.id;
    const target = environmentRuntimeCore(env, active) === 'chromium'
      ? chromiumProfile(store.DATA_DIR, id)
      : path.isAbsolute(electronPath) ? electronPath : path.join(store.PROFILES_DIR, path.basename(electronPath));
    try {
      fs.mkdirSync(target, { recursive: true });
    } catch (error) {
      return error.message;
    }
    return shell.openPath(target);
  });

  const { testProxy } = require('../manager/proxy-tester');
  const { parseProxyString } = require('../manager/proxy-parser');

  ipcMain.handle('parse-proxy', (_e, raw) => parseProxyString(raw));
  ipcMain.handle('test-proxy', (_e, proxyConfig) => testProxy(proxyConfig));
  ipcMain.handle('get-next-port', async () => await store.getNextAvailablePort());
  ipcMain.handle('check-port-available', async (_e, port) => await store.isPortAvailable(port));

  // 启动多窗口中枢 Named Pipe 服务 (平铺控制器、实时Cookie交换与键鼠同步)
  try {
    ipcHub.start();
  } catch (hubErr) {
    console.warn('[IPC Hub Start Warning]', hubErr.message);
  }

  // 1. 多窗口一键批量排列与平铺控制器 (Tile / Grid / Cascade)
  ipcMain.handle('arrange-windows', async (_e, { layout = 'grid', envIds = [] } = {}) => {
    const runningStatus = processManager.getRunningStatus();
    const requestedIds = (Array.isArray(envIds) && envIds.length > 0)
      ? [...new Set(envIds)]
      : Object.keys(runningStatus);
    const targetIds = requestedIds.filter(id => isElectronWindowConnected(id, runningStatus));

    if (targetIds.length === 0) {
      return { success: false, count: 0, dispatched: 0, layout, message: '当前没有已连接的 Electron 窗口可排列。' };
    }

    const primaryDisplay = screen.getPrimaryDisplay();
    const { x: workX, y: workY, width: workW, height: workH } = primaryDisplay.workArea;
    const count = targetIds.length;
    const boundsList = [];

    if (layout === 'grid') {
      const cols = Math.ceil(Math.sqrt(count));
      const rows = Math.ceil(count / cols);
      const cellW = Math.floor(workW / cols);
      const cellH = Math.floor(workH / rows);

      for (let i = 0; i < count; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        boundsList.push({
          envId: targetIds[i],
          bounds: {
            x: workX + col * cellW,
            y: workY + row * cellH,
            width: cellW,
            height: cellH
          }
        });
      }
    } else if (layout === 'horizontal' || layout === 'tile-h') {
      const cellW = Math.floor(workW / count);
      for (let i = 0; i < count; i++) {
        boundsList.push({
          envId: targetIds[i],
          bounds: {
            x: workX + i * cellW,
            y: workY,
            width: cellW,
            height: workH
          }
        });
      }
    } else if (layout === 'vertical' || layout === 'tile-v') {
      const cellH = Math.floor(workH / count);
      for (let i = 0; i < count; i++) {
        boundsList.push({
          envId: targetIds[i],
          bounds: {
            x: workX,
            y: workY + i * cellH,
            width: workW,
            height: cellH
          }
        });
      }
    } else if (layout === 'cascade') {
      const defaultW = Math.min(1200, Math.max(800, Math.floor(workW * 0.7)));
      const defaultH = Math.min(800, Math.max(550, Math.floor(workH * 0.7)));
      const offsetStep = 32;
      for (let i = 0; i < count; i++) {
        const maxXOffset = Math.max(0, workW - defaultW);
        const maxYOffset = Math.max(0, workH - defaultH);
        const offsetX = (i * offsetStep) % (maxXOffset || 1);
        const offsetY = (i * offsetStep) % (maxYOffset || 1);
        boundsList.push({
          envId: targetIds[i],
          bounds: {
            x: workX + offsetX,
            y: workY + offsetY,
            width: defaultW,
            height: defaultH
          }
        });
      }
    } else {
      return { success: false, count: 0, dispatched: 0, layout, message: '不支持此窗口排列方式。' };
    }

    let dispatched = 0;
    for (const item of boundsList) {
      if (ipcHub.setWindowBounds(item.envId, item.bounds)) {
        dispatched++;
      }
    }

    const skipped = requestedIds.length - dispatched;
    return {
      success: dispatched > 0,
      count: dispatched,
      dispatched,
      layout,
      message: dispatched > 0
        ? `已向 ${dispatched} 个 Electron 窗口发送排列指令${skipped ? `，跳过 ${skipped} 个窗口` : ''}。`
        : 'Electron 窗口已断开，未发送排列指令。'
    };
  });

  // 2. 多窗口键鼠镜像同步器 (Mouse & Keyboard Synchronizer)
  ipcMain.handle('set-window-sync', (_e, { enabled, masterId, slaveIds = [] } = {}) => {
    if (!enabled) return ipcHub.setSyncConfig({ enabled: false });

    const running = processManager.getRunningStatus();
    const targets = Array.isArray(slaveIds) ? [...new Set(slaveIds)].filter(id => id !== masterId) : [];
    if (!isElectronWindowConnected(masterId, running) || targets.length === 0 ||
        targets.some(id => !isElectronWindowConnected(id, running))) {
      throw new Error('键鼠同步需要已连接的 Electron 主控窗口和至少一个已连接的 Electron 从属窗口。');
    }

    ipcHub.setSyncConfig({ enabled: true, masterId, slaveIds: targets });
    return ipcHub.getSyncStatus();
  });

  ipcMain.handle('get-sync-status', () => {
    const status = ipcHub.getSyncStatus();
    const running = processManager.getRunningStatus();
    const connectedEnvIds = status.connectedEnvIds.filter(id => isElectronWindowConnected(id, running));
    const hasPair = connectedEnvIds.includes(status.masterId) && status.slaveIds.some(id => connectedEnvIds.includes(id));
    return { ...status, enabled: status.enabled && hasPair, connectedCount: connectedEnvIds.length, connectedEnvIds };
  });

  // 3. Cookie / 网站数据一键导入导出 (JSON & Netscape 格式，支持热写入与离线写入)
  ipcMain.handle('import-cookies', async (_e, { envId, rawData, format = 'auto' }) => {
    const { active, error: environmentError } = cookieEnvironmentStatus(envId);
    if (environmentError) return { success: false, error: environmentError };
    const { cookies, error } = parseCookies(rawData, format);
    if (error || !cookies || cookies.length === 0) {
      return { success: false, error: error || '未能从输入中解析出任何有效Cookie' };
    }

    if (active && ipcHub.isClientConnected(envId)) {
      try {
        await ipcHub.injectCookies(envId, cookies);
        return {
          success: true,
          count: cookies.length,
          hot: true,
          message: `已成功将 ${cookies.length} 条 Cookie 实时注入到运行中的浏览器！`
        };
      } catch (hotErr) {
        return { success: false, error: `实时注入失败: ${hotErr.message}` };
      }
    } else {
      // 离线写入 profiles/<envId>/pending_cookies.json
      try {
        const envDir = path.join(store.PROFILES_DIR, envId);
        if (!fs.existsSync(envDir)) fs.mkdirSync(envDir, { recursive: true });
        const pendingFile = path.join(envDir, 'pending_cookies.json');
        fs.writeFileSync(pendingFile, JSON.stringify(cookies, null, 2), 'utf8');
        return {
          success: true,
          count: cookies.length,
          hot: false,
          message: `已保存 ${cookies.length} 条 Cookie 至该环境离线待注入文件，下次启动该环境时将自动静默载入！`
        };
      } catch (fileErr) {
        return { success: false, error: `离线保存 Cookie 失败: ${fileErr.message}` };
      }
    }
  });

  ipcMain.handle('export-cookies', async (_e, { envId, format = 'json' }) => {
    const { active, error } = cookieEnvironmentStatus(envId);
    if (error) return { success: false, error };
    let cookies = [];

    if (active && ipcHub.isClientConnected(envId)) {
      try {
        cookies = await ipcHub.requestCookies(envId);
      } catch (err) {
        return { success: false, error: `实时读取Cookie失败: ${err.message}` };
      }
    } else {
      const envDir = path.join(store.PROFILES_DIR, envId);
      const pendingFile = path.join(envDir, 'pending_cookies.json');
      if (fs.existsSync(pendingFile)) {
        try {
          cookies = JSON.parse(fs.readFileSync(pendingFile, 'utf8'));
        } catch (_) {}
      }
      if (!cookies || cookies.length === 0) {
        return {
          success: false,
          error: '浏览器当前未运行。实时 Cookie 存储在 Chromium 独立底层数据库中，请先启动该环境后再导出最新实时 Cookie。'
        };
      }
    }

    if (!Array.isArray(cookies) || cookies.length === 0) {
      return { success: false, error: '当前环境中没有任何可导出的 Cookie 数据。' };
    }

    let exportedText = '';
    if (format === 'netscape') {
      exportedText = exportAsNetscape(cookies);
    } else {
      exportedText = exportAsJson(cookies);
    }

    return {
      success: true,
      count: cookies.length,
      format,
      data: exportedText
    };
  });

  ipcMain.handle('select-cookie-file', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Cookie 文件',
      filters: [
        { name: 'Cookie 文件 (*.json, *.txt)', extensions: ['json', 'txt'] },
        { name: '所有文件 (*.*)', extensions: ['*'] }
      ],
      properties: ['openFile']
    });
    if (!res.canceled && res.filePaths && res.filePaths.length > 0) {
      const filePath = res.filePaths[0];
      try {
        const content = fs.readFileSync(filePath, 'utf8');
        return { success: true, filePath, content };
      } catch (err) {
        return { success: false, error: err.message };
      }
    }
    return { success: false };
  });

  ipcMain.handle('select-extension-dir', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择 Chrome 扩展解压目录 (包含 manifest.json)',
      properties: ['openDirectory']
    });
    if (!res.canceled && res.filePaths && res.filePaths.length > 0) {
      const dirPath = res.filePaths[0];
      const hasManifest = fs.existsSync(path.join(dirPath, 'manifest.json'));
      return { success: true, dirPath, hasManifest };
    }
    return { success: false };
  });

  ipcMain.handle('select-proxy-file', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '选择本地代理文档 (.txt 一行一个)',
      filters: [
        { name: '文本文件 (*.txt)', extensions: ['txt'] },
        { name: '所有文件 (*.*)', extensions: ['*'] }
      ],
      properties: ['openFile']
    });
    if (!res.canceled && res.filePaths && res.filePaths.length > 0) {
      const filePath = res.filePaths[0];
      try {
        const content = fs.readFileSync(filePath, 'utf8');
        const lines = content.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#') && !l.trim().startsWith('//'));
        return { success: true, filePath, count: lines.length };
      } catch (err) {
        return { success: true, filePath, count: 0, error: err.message };
      }
    }
    return { success: false };
  });

  ipcMain.handle('save-cookie-file', async (_e, { content, defaultName = 'cookies.json' }) => {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出保存 Cookie 文件',
      defaultPath: defaultName,
      filters: [
        { name: 'Cookie 文件', extensions: ['json', 'txt'] },
        { name: '所有文件 (*.*)', extensions: ['*'] }
      ]
    });
    if (!res.canceled && res.filePath) {
      fs.writeFileSync(res.filePath, content, 'utf8');
      return { success: true, filePath: res.filePath };
    }
    return { success: false };
  });

  // 定时向前端推送运行状态更新
  setInterval(() => {
    broadcastState();
  }, 1500);
}).catch(error => {
  dialog.showErrorBox('DT 指纹浏览器启动失败', error.message);
  app.quit();
});

app.on('before-quit', () => {
  isQuitting = true;
});

app.on('will-quit', () => {
  try {
    ipcHub.stop();
  } catch (_) {}
  if (tray && !tray.isDestroyed()) {
    try {
      tray.destroy();
    } catch (_) {}
    tray = null;
  }
});

app.on('window-all-closed', () => {
  // UI 无法真正关闭管理器，仅在从托盘右键退出时才退出程序
  if (isQuitting) {
    app.quit();
  }
});
}

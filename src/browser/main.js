'use strict';

// 全局异常防护：拦截窗口关闭与页面析构时 Chromium/Electron 内部产生的瞬态销毁异常，杜绝报错弹窗
process.on('uncaughtException', (err) => {
  const msg = err && err.message ? err.message : String(err);
  if (msg.includes('Object has been destroyed') || msg.includes('render frame was disposed')) {
    return;
  }
  console.error('[Browser Uncaught Exception]', err);
});

let isWindowClosing = false;

const { app, BaseWindow, WebContentsView, ipcMain, session, Menu, BrowserWindow, screen } = require('electron');

// 防止显卡驱动超时导致浏览器退出。
app.commandLine.appendSwitch('disable-gpu-process-crash-limit');
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
const fs = require('node:fs');
const path = require('node:path');
const url = require('node:url');
const net = require('node:net');
const { isDeepStrictEqual } = require('node:util');
const { getEnvironment, getSettings, getActiveFontInfo, ROOT_DIR, DATA_DIR, PROFILES_DIR, loadBookmarks, saveBookmarks, withStoreWrite } = require('../manager/store');
const { applyProxy, closeCurrentBridge, stopRotatingProxy } = require('./proxy-helper');
const { PIPE_PATH } = require('../manager/ipc-hub');
const { buildCookieUrl } = require('../shared/cookie-helper');
const { setElectronCookies } = require('../manager/cloud-cookies');
const { effectiveUserAgent } = require('../shared/user-agent');

const LOCAL_TEST_PAGE_PATH = path.join(__dirname, 'testing', 'index.html');
const LOCAL_TEST_PAGE_URL = url.pathToFileURL(LOCAL_TEST_PAGE_PATH).href;

// 保证 F12 开发者工具每次弹出时大小固定为 800*600 且在当前屏幕工作区居中
function attachDevToolsHandler(wc) {
  if (!wc || wc._hasDevToolsHandler) return;
  wc._hasDevToolsHandler = true;
  wc.on('devtools-opened', () => {
    try {
      const dtWc = wc.devToolsWebContents;
      if (dtWc) {
        const dtWin = BrowserWindow.fromWebContents(dtWc);
        if (dtWin && !dtWin.isDestroyed()) {
          const primaryDisplay = screen.getPrimaryDisplay();
          const { width: sw, height: sh } = primaryDisplay.workAreaSize;
          const w = 800;
          const h = 600;
          const x = Math.max(0, Math.round((sw - w) / 2));
          const y = Math.max(0, Math.round((sh - h) / 2));
          dtWin.setBounds({ x, y, width: w, height: h });
        }
      }
    } catch (_) {}
  });
}

// 智能网址解析器：自动补全协议头、解析域名与回退搜索引擎，彻底杜绝无协议头传参导致 ERR_INVALID_URL 页面白板
function resolveNavUrl(rawUrl) {
  if (!rawUrl) return LOCAL_TEST_PAGE_URL;
  let s = String(rawUrl).trim();
  if (s === 'dt://fingerprint-test' || s === 'dt://test' || s === 'about:fingerprint' || s === '') {
    return LOCAL_TEST_PAGE_URL;
  }
  // 已包含已知合法协议头或 about:/data:/blob: 页面
  if (/^(https?|chrome-extension|file|dt):\/\//i.test(s) || /^(about|data|blob):/i.test(s)) {
    return s;
  }
  // 本地回路 IP 或 localhost
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?([/?#].*)?$/i.test(s)) {
    return 'http://' + s;
  }
  // 方括号 IPv6 地址格式：[::1](:port)?(/path)?
  if (/^\[[0-9a-f:]+\](:\d+)?([/?#].*)?$/i.test(s)) {
    return 'http://' + s;
  }
  // IPv4 地址格式：xxx.xxx.xxx.xxx(:port)?(/path)?
  if (/^(\d{1,3}\.){3}\d{1,3}(:\d+)?([/?#].*)?$/.test(s)) {
    return 'http://' + s;
  }
  // 常见主域名格式：如 baidu.com, www.google.com, whoer.net/zh, test.co.uk:8080
  if (/^([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(:\d+)?([/?#].*)?$/i.test(s)) {
    return 'https://' + s;
  }
  // 搜索词回退
  if (!s.includes('://')) {
    return 'https://www.google.com/search?q=' + encodeURIComponent(s);
  }
  return s;
}

// 1. 获取传入的环境 ID 与命令行开关
function getArg(key) {
  for (const arg of process.argv) {
    if (arg.startsWith(`--${key}=`)) {
      return arg.slice(key.length + 3);
    }
  }
  return null;
}

const envId = getArg('env-id');
const themeArg = getArg('theme');
const storeSettings = typeof getSettings === 'function' ? getSettings() : null;
const initialTheme = themeArg || (storeSettings && storeSettings.browserTheme) || 'dark';
let env = null;

if (envId) {
  env = getEnvironment(envId);
  if (!env) {
    console.error(`未找到环境配置: ${envId}`);
    process.exit(1);
  }
} else {
  // 自动化脚本原生直通模式 (Chrome Direct Invocation Mode)
  // 支持直接替代 chrome.exe 由 Puppeteer / Playwright / Selenium 拉起
  const { generateFingerprint } = require('../../fp-sdk');
  const customUserData = getArg('user-data-dir') || path.join(PROFILES_DIR, 'direct-default');
  const customPort = getArg('remote-debugging-port');
  const customProxy = getArg('proxy-server');

  let targetUrl = LOCAL_TEST_PAGE_URL;
  for (const arg of process.argv.slice(2)) {
    if (!arg.startsWith('-') && (arg.startsWith('http://') || arg.startsWith('https://') || arg.startsWith('file://') || arg.startsWith('about:') || arg.startsWith('dt://'))) {
      targetUrl = resolveNavUrl(arg);
      break;
    }
  }

  const { parseProxyString } = require('../manager/proxy-parser');
  let proxyConfig = { enabled: false, type: 'socks5', host: '', port: '', username: '', password: '', rawString: '', scope: 'all', rules: '', bypass: '<local>;localhost;127.0.0.1' };
  if (customProxy) {
    const parsed = parseProxyString(customProxy);
    if (parsed) {
      proxyConfig.enabled = true;
      proxyConfig.type = parsed.type;
      proxyConfig.host = parsed.host;
      proxyConfig.port = parsed.port;
      proxyConfig.username = parsed.username;
      proxyConfig.password = parsed.password;
      proxyConfig.rawString = customProxy;
    }
  }

  env = {
    id: 'direct-default',
    name: 'Chrome 直通实例',
    group: '直通模式',
    notes: '自动化脚本原生调用',
    url: targetUrl,
    remotePortEnabled: Boolean(customPort),
    remotePort: customPort ? Number(customPort) : null,
    customArgs: '',
    language: 'en-US',
    timezone: 'America/New_York',
    proxy: proxyConfig,
    extensions: getArg('load-extension') || '',
    userDataDir: customUserData,
    fp: generateFingerprint({ language: 'en-US', timezone: 'America/New_York' }),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

// 支持命令行直接传入或覆盖动态轮换代理池与弹窗屏蔽 (供自动化脚本直调)
const cmdRotatingFile = getArg('rotating-file') || getArg('rotating-proxy-file');
const cmdRotatingRules = getArg('rotating-rules') || getArg('rotating-proxy-rules');
const cmdRotatingMode = getArg('rotating-mode');
if (cmdRotatingFile) {
  env.rotatingProxy = {
    enabled: true,
    filePath: cmdRotatingFile,
    rules: cmdRotatingRules || (env.rotatingProxy && env.rotatingProxy.rules) || '',
    mode: cmdRotatingMode || (env.rotatingProxy && env.rotatingProxy.mode) || 'random'
  };
}
if (process.argv.includes('--block-dialogs')) {
  env.blockDialogs = true;
} else if (process.argv.includes('--no-block-dialogs')) {
  env.blockDialogs = false;
}

// 2. 配置用户数据/缓存目录与远程调试端口 (必须在 app.whenReady 之前)
const cmdUserData = getArg('user-data-dir');
let absUserData;
if (cmdUserData) {
  absUserData = path.isAbsolute(cmdUserData) ? cmdUserData : path.resolve(ROOT_DIR, cmdUserData);
} else if (env.userDataDir && path.isAbsolute(env.userDataDir)) {
  absUserData = env.userDataDir;
} else {
  // 统一存放在可写的 PROFILES_DIR (支持回退至 AppData，防 Program Files 权限拦截)
  const profileSub = env.userDataDir ? path.basename(env.userDataDir) : env.id;
  absUserData = path.join(PROFILES_DIR, profileSub);
}
fs.mkdirSync(absUserData, { recursive: true });
app.setPath('userData', absUserData);

function recordCloudHistory(targetUrl) {
  if (!envId || !/^https?:\/\//i.test(targetUrl)) return;
  try {
    fs.appendFileSync(path.join(absUserData, 'cloud-history.jsonl'),
      JSON.stringify({ url: targetUrl, visitedAt: new Date().toISOString() }) + '\n', 'utf8');
  } catch (error) {
    console.warn('[History] 无法保存访问记录：' + error.code);
  }
}

const cmdPort = getArg('remote-debugging-port');
const effectivePort = cmdPort ? Number(cmdPort) : (env.remotePortEnabled && env.remotePort ? Number(env.remotePort) : null);
if (effectivePort) {
  if (!app.commandLine.hasSwitch('remote-debugging-port')) {
    app.commandLine.appendSwitch('remote-debugging-port', String(effectivePort));
  }
}

// 健壮的命令行参数分词器：支持多参数、带空格引号包裹的字符串、--key=val、-flag 等
function tokenizeCommandLineArgs(input) {
  if (!input || !input.trim()) return [];
  const tokens = [];
  let current = '';
  let inQuotes = false;
  let quoteChar = '';

  for (let i = 0; i < input.length; i++) {
    const char = input[i];

    if ((char === '"' || char === "'") && (!inQuotes || char === quoteChar)) {
      inQuotes = !inQuotes;
      quoteChar = inQuotes ? char : '';
      continue;
    }

    if (char === ' ' && !inQuotes) {
      if (current.trim()) {
        tokens.push(current.trim());
        current = '';
      }
    } else {
      current += char;
    }
  }

  if (current.trim()) {
    tokens.push(current.trim());
  }

  return tokens;
}

// 注入用户自定义命令行参数（支持多参数、引号及多种格式）
if (env.customArgs) {
  const customParts = tokenizeCommandLineArgs(env.customArgs);
  for (const part of customParts) {
    if (part.startsWith('--')) {
      const stripped = part.slice(2);
      const eqIdx = stripped.indexOf('=');
      if (eqIdx !== -1) {
        const key = stripped.slice(0, eqIdx);
        const val = stripped.slice(eqIdx + 1).replace(/^["']|["']$/g, '');
        app.commandLine.appendSwitch(key, val);
      } else {
        app.commandLine.appendSwitch(stripped);
      }
    } else if (part.startsWith('-')) {
      const stripped = part.slice(1);
      const eqIdx = stripped.indexOf('=');
      if (eqIdx !== -1) {
        const key = stripped.slice(0, eqIdx);
        const val = stripped.slice(eqIdx + 1).replace(/^["']|["']$/g, '');
        app.commandLine.appendSwitch(key, val);
      } else {
        app.commandLine.appendSwitch(stripped);
      }
    } else {
      app.commandLine.appendArgument(part);
    }
  }
}

// 3. 多标签状态与窗口模型
const SHELL_HEIGHT = 106;
let mainWindow = null;
let shellView = null;
let tabs = [];
let activeTabId = null;
let currentEnv = env;
let effectiveBrowserUa;
let loadedExtensions = [];
let cachedBookmarks = null;

function getBookmarks() {
  if (!cachedBookmarks) {
    cachedBookmarks = loadBookmarks();
  }
  return cachedBookmarks;
}

async function updateBookmarks(newBookmarks) {
  const prior = getBookmarks();
  cachedBookmarks = await withStoreWrite(() => {
    const current = loadBookmarks();
    if (isDeepStrictEqual(current, prior)) return saveBookmarks(newBookmarks);
    const changed = new Map(newBookmarks.map(bookmark => [bookmark.id, bookmark]));
    const baseline = new Map(prior.map(bookmark => [bookmark.id, bookmark]));
    const merged = new Map(current.map(bookmark => [bookmark.id, bookmark]));
    for (const id of baseline.keys()) {
      if (!changed.has(id)) merged.delete(id);
    }
    for (const [id, bookmark] of changed) {
      if (!isDeepStrictEqual(bookmark, baseline.get(id))) merged.set(id, bookmark);
    }
    return saveBookmarks([...merged.values()]);
  });
  notifyShell();
}

function urlsMatch(u1, u2) {
  if (!u1 || !u2) return false;
  if (u1 === u2) return true;
  const clean = s => s.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '').toLowerCase();
  return clean(u1) === clean(u2);
}

// 快速、平滑加载完成检测：优先保证主文档 DOM 与主体内容就绪，不被死链或挂起的跨域广告框架阻塞
async function checkTabFramesComplete(tab) {
  if (!tab || !tabs.includes(tab) || !tab.view || !tab.view.webContents || tab.view.webContents.isDestroyed()) return true;
  const wc = tab.view.webContents;
  if (wc.isLoading()) return false;

  const main = wc.mainFrame;
  if (!main) return true;

  try {
    const readyState = await wc.executeJavaScript('document.readyState', true);
    if (readyState === 'complete' || readyState === 'interactive') {
      return true;
    }
  } catch (_) {
    return true;
  }
  return false;
}

function markTabLoading(tab, pendingUrl = null) {
  if (!tab) return;
  const wasLoading = tab.isLoading;
  tab.isLoading = true;
  if (pendingUrl) {
    tab.pendingNavUrl = pendingUrl;
  }
  if (tab.checkTimer) {
    clearTimeout(tab.checkTimer);
    tab.checkTimer = null;
  }
  // 安全保护超时：若页面内存在死链或挂起的第三方跟踪 iframe，防止状态永久卡在加载中 (15秒兜底)
  if (tab.safetyTimer) clearTimeout(tab.safetyTimer);
  tab.safetyTimer = setTimeout(() => {
    if (tab && tab.isLoading) {
      tab.isLoading = false;
      tab.pendingNavUrl = null;
      notifyShell();
    }
  }, 15000);

  if (!wasLoading) {
    notifyShell();
  }
}

function scheduleTabLoadingCheck(tab) {
  if (!tab || !tabs.includes(tab) || !tab.view || !tab.view.webContents || tab.view.webContents.isDestroyed()) return;
  if (tab.checkTimer) clearTimeout(tab.checkTimer);
  tab.checkTimer = setTimeout(async () => {
    tab.checkTimer = null;
    const isComplete = await checkTabFramesComplete(tab);
    if (isComplete || (tab.checkCount || 0) >= 4) {
      if (tab.safetyTimer) {
        clearTimeout(tab.safetyTimer);
        tab.safetyTimer = null;
      }
      tab.isLoading = false;
      tab.pendingNavUrl = null;
      tab.checkCount = 0;
      notifyShell();
    } else {
      tab.checkCount = (tab.checkCount || 0) + 1;
      if (tab.isLoading) {
        scheduleTabLoadingCheck(tab);
      }
    }
  }, 100);
}

let notifyShellTimer = null;
function notifyShell() {
  if (notifyShellTimer) return;
  notifyShellTimer = setImmediate(() => {
    notifyShellTimer = null;
    doNotifyShell();
  });
}

function doNotifyShell() {
  if (isWindowClosing || !mainWindow || mainWindow.isDestroyed()) return;
  if (!shellView || !shellView.webContents || shellView.webContents.isDestroyed()) return;
  const isLocalTest = (u) => Boolean(u && (u === LOCAL_TEST_PAGE_URL || (u.startsWith('file:') && u.includes('testing/index.html'))));

  // 关键保护：清理已被销毁的标签页（释放计时器、子视图并切换活跃标签）
  const deadTabs = tabs.filter(t => !t.view || !t.view.webContents || t.view.webContents.isDestroyed());
  if (deadTabs.length > 0) {
    for (const dead of deadTabs) {
      closeTab(dead.id, true);
    }
    if (isWindowClosing || !mainWindow || mainWindow.isDestroyed()) return;
  }

  const tabStates = tabs.map(t => {
    let curUrl = t.initialUrl || '';
    let pageTitle = '新标签页';
    let canGoBack = false;
    let canGoForward = false;
    try {
      if (t.view && t.view.webContents && !t.view.webContents.isDestroyed()) {
        curUrl = t.view.webContents.getURL() || t.initialUrl || '';
        pageTitle = t.view.webContents.getTitle() || (isLocalTest(curUrl) ? '本地指纹检测 · 实际读数' : '新标签页');
        canGoBack = t.view.webContents.navigationHistory?.canGoBack?.() || false;
        canGoForward = t.view.webContents.navigationHistory?.canGoForward?.() || false;
      }
    } catch (_) {}

    const effectiveUrl = t.pendingNavUrl || curUrl;
    const displayUrl = isLocalTest(effectiveUrl) ? 'dt://fingerprint-test' : effectiveUrl;
    const displayActual = isLocalTest(curUrl) ? 'dt://fingerprint-test' : curUrl;
    return {
      id: t.id,
      url: displayUrl,
      actualUrl: displayActual,
      pendingUrl: t.pendingNavUrl ? (isLocalTest(t.pendingNavUrl) ? 'dt://fingerprint-test' : t.pendingNavUrl) : null,
      title: pageTitle,
      canGoBack,
      canGoForward,
      isLoading: Boolean(t.isLoading)
    };
  });

  const fontInfo = typeof getActiveFontInfo === 'function' ? getActiveFontInfo() : null;
  const proxyHost = (currentEnv.proxy && currentEnv.proxy.host) ? `${currentEnv.proxy.host}:${currentEnv.proxy.port}` : '';
  try {
    shellView.webContents.send('update-state', {
      env: currentEnv,
      tabs: tabStates,
      activeId: activeTabId,
      port: currentEnv.remotePortEnabled ? currentEnv.remotePort : null,
      extensions: loadedExtensions,
      isMaximized: mainWindow && !mainWindow.isDestroyed() ? mainWindow.isMaximized() : false,
      defaultTheme: initialTheme,
      fontInfo,
      bookmarks: getBookmarks(),
      isUsingProxy: isCurrentlyUsingProxy,
      proxyHost: proxyHost,
      userWantsProxy: userWantsProxy,
      isSyncMaster: Boolean(isSyncMaster),
      isSyncSlave: Boolean(isSyncSlave)
    });
  } catch (_) {}
}

function resizeViews() {
  if (isWindowClosing || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    const [width, height] = mainWindow.getContentSize();
    if (shellView && shellView.webContents && !shellView.webContents.isDestroyed()) {
      shellView.setBounds({ x: 0, y: 0, width, height: SHELL_HEIGHT });
    }

    const contentHeight = Math.max(1, height - SHELL_HEIGHT);
    for (const tab of tabs) {
      if (!tab.view || !tab.view.webContents || tab.view.webContents.isDestroyed()) continue;
      try {
        if (tab.id === activeTabId) {
          tab.view.setVisible(true);
          tab.view.setBounds({ x: 0, y: SHELL_HEIGHT, width, height: contentHeight });
        } else {
          tab.view.setVisible(false);
        }
      } catch (_) {}
    }
  } catch (_) {}
}

let lastNativeClickTime = 0;
// 派发底层硬件级真实鼠标事件 (isTrusted: true，专用于 Cloudflare Turnstile 验证穿透)
async function dispatchNativePhysicalClick(wc, x, y) {
  if (!wc || wc.isDestroyed()) return;
  const now = Date.now();
  if (now - lastNativeClickTime < 1500) {
    return; // 防抖节流，避免多个扩展或并发重复轰炸点击
  }
  lastNativeClickTime = now;
  const clickX = Math.round(x);
  const clickY = Math.round(y);

  // 优先策略 1: 使用 Electron 内置 Debugger 协议派发底层 Input.dispatchMouseEvent (天然支持跨域 OOPIF Iframe 穿透，isTrusted: true)
  let attachedByUs = false;
  try {
    if (!wc.debugger.isAttached()) {
      try {
        wc.debugger.attach('1.3');
        attachedByUs = true;
      } catch (attErr) {}
    }
    if (wc.debugger.isAttached()) {
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', x: clickX, y: clickY });
      await new Promise(r => setTimeout(r, 35));
      if (wc.isDestroyed()) return;
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: clickX,
        y: clickY,
        button: 'left',
        clickCount: 1
      });
      await new Promise(r => setTimeout(r, 70 + Math.floor(Math.random() * 40)));
      if (wc.isDestroyed()) return;
      await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: clickX,
        y: clickY,
        button: 'left',
        clickCount: 1
      });
      console.log(`[Turnstile Auto] 宿主 CDP 级真实物理点击已成功勾选 @ (${clickX}, ${clickY})`);
      return;
    }
  } catch (cdpErr) {
    console.warn('[CDP Dispatch Fallback]', cdpErr.message);
  } finally {
    if (attachedByUs && !wc.isDestroyed() && wc.debugger.isAttached()) {
      try { wc.debugger.detach(); } catch (_) {}
    }
  }

  // 备用策略 2: sendInputEvent 模拟输入
  if (wc.isDestroyed()) return;
  try {
    wc.sendInputEvent({ type: 'mouseMove', x: clickX, y: clickY });
    await new Promise(r => setTimeout(r, 35));
    if (wc.isDestroyed()) return;
    wc.sendInputEvent({
      type: 'mouseDown',
      x: clickX,
      y: clickY,
      button: 'left',
      clickCount: 1
    });
    await new Promise(r => setTimeout(r, 80));
    if (wc.isDestroyed()) return;
    wc.sendInputEvent({
      type: 'mouseUp',
      x: clickX,
      y: clickY,
      button: 'left',
      clickCount: 1
    });
    console.log(`[Turnstile Auto] 宿主 sendInputEvent 物理点击已派发 @ (${clickX}, ${clickY})`);
  } catch (err) {
    console.warn(`[Turnstile Click Error] 派发失败: ${err.message}`);
  }
}

// 派发多窗口键鼠镜像同步鼠标点击 (无 1500ms Turnstile 节流防抖限制，毫秒级响应，真实合成 inputEvent)
function dispatchSyncClick(wc, x, y) {
  if (!wc || wc.isDestroyed()) return;
  const clickX = Math.round(x);
  const clickY = Math.round(y);
  try {
    wc.sendInputEvent({ type: 'mouseMove', x: clickX, y: clickY });
    wc.sendInputEvent({
      type: 'mouseDown',
      x: clickX,
      y: clickY,
      button: 'left',
      clickCount: 1
    });
    wc.sendInputEvent({
      type: 'mouseUp',
      x: clickX,
      y: clickY,
      button: 'left',
      clickCount: 1
    });
  } catch (err) {
    console.warn('[Sync Click Error]', err.message);
  }
}

// 页面按需注入轻量同步捕获脚本 (仅在当前窗口作为主控端时启用，滚轮采用 40ms 严格节流，严禁高频 IPC 洪泛)
function injectSyncCapture(wc) {
  if (!isSyncMaster || !wc || wc.isDestroyed()) return;
  wc.executeJavaScript(`
    (() => {
      window.__dt_sync_active = true;
      if (window.__dt_sync_listener_set) return;
      window.__dt_sync_listener_set = true;
      window.addEventListener('click', (e) => {
        if (!window.__dt_sync_active || !e.isTrusted) return;
        const xRatio = e.clientX / Math.max(1, window.innerWidth);
        const yRatio = e.clientY / Math.max(1, window.innerHeight);
        console.log('__DT_SYNC_CLICK__:' + JSON.stringify({ xRatio, yRatio }));
      }, true);
      let lastWheel = 0;
      window.addEventListener('wheel', (e) => {
        if (!window.__dt_sync_active || !e.isTrusted) return;
        const now = Date.now();
        if (now - lastWheel < 40) return;
        lastWheel = now;
        const xRatio = e.clientX / Math.max(1, window.innerWidth);
        const yRatio = e.clientY / Math.max(1, window.innerHeight);
        console.log('__DT_SYNC_WHEEL__:' + JSON.stringify({ xRatio, yRatio, deltaX: e.deltaX, deltaY: e.deltaY }));
      }, { passive: true, capture: true });
    })();
  `, true).catch(() => {});
}

// 触发标签页重新加载
function triggerTabReload(tabItem) {
  if (!tabItem || !tabItem.view || !tabItem.view.webContents || tabItem.view.webContents.isDestroyed()) return;
  markTabLoading(tabItem);
  tabItem.view.webContents.reload();
}

// 4. 为标签页配置快捷键、右键菜单、真实物理点击及加载事件监听
function setupTabListeners(tabItem) {
  const { view, id: tabId } = tabItem;

  // 绑定 F12 开发者工具尺寸 (800*600) 与居中监听
  attachDevToolsHandler(view.webContents);

  // 网页快捷键支持 (Ctrl+T, Ctrl+W, Ctrl+R, F5, F12 等) 与主控端键鼠同步广播
  view.webContents.on('before-input-event', (event, input) => {
    const isCtrl = input.control || input.meta;
    const lowerKey = (input.key || '').toLowerCase();
    let handledChromeShortcut = false;

    if (input.type === 'keyDown') {
      if (isCtrl && lowerKey === 't') {
        event.preventDefault();
        createTab(LOCAL_TEST_PAGE_URL);
        handledChromeShortcut = true;
      } else if (isCtrl && lowerKey === 'w') {
        event.preventDefault();
        closeTab(tabId);
        handledChromeShortcut = true;
      } else if (isCtrl && lowerKey === 'r') {
        event.preventDefault();
        triggerTabReload(tabItem);
        if (isSyncMaster && tabItem.id === activeTabId) {
          sendHubMessage({ action: 'sync-event', envId: currentEnv.id, payload: { type: 'reload' } });
        }
        handledChromeShortcut = true;
      } else if (input.key === 'F5') {
        event.preventDefault();
        triggerTabReload(tabItem);
        if (isSyncMaster && tabItem.id === activeTabId) {
          sendHubMessage({ action: 'sync-event', envId: currentEnv.id, payload: { type: 'reload' } });
        }
        handledChromeShortcut = true;
      } else if (input.key === 'F12') {
        event.preventDefault();
        view.webContents.isDevToolsOpened() ? view.webContents.closeDevTools() : view.webContents.openDevTools({ mode: 'detach' });
        handledChromeShortcut = true;
      } else if (isCtrl && lowerKey === 'd') {
        event.preventDefault();
        if (shellView && !shellView.webContents.isDestroyed()) {
          shellView.webContents.send('trigger-bookmark-current');
        }
        handledChromeShortcut = true;
      }
    }

    // 键鼠同步器：主控窗口当前标签页按键广播（包含 keyDown/keyUp 及修饰键，允许 Ctrl+A/C/V/X/Z）
    if (isSyncMaster && tabItem.id === activeTabId && !handledChromeShortcut && input.key &&
        (input.type === 'keyDown' || input.type === 'keyUp')) {
      const modifiers = [];
      if (input.shift) modifiers.push('shift');
      if (input.control) modifiers.push('control');
      if (input.alt) modifiers.push('alt');
      if (input.meta) modifiers.push('meta');
      sendHubMessage({
        action: 'sync-event',
        envId: currentEnv.id,
        payload: {
          type: 'key',
          keyCode: input.key,
          isDown: input.type === 'keyDown',
          text: isCtrl || input.alt ? '' : input.key,
          modifiers
        }
      });
    }
  });

  // 网页内链接在新窗口打开时自动以新标签打开
  view.webContents.setWindowOpenHandler(({ url }) => {
    createTab(url);
    return { action: 'deny' };
  });

  // 网页内右键菜单支持：复制、剪切、粘贴、在新标签打开、全选、检查元素
  view.webContents.on('context-menu', (_event, params) => {
    const menuTemplate = [];

    // 选中文本
    if (params.selectionText && params.selectionText.trim()) {
      menuTemplate.push({
        label: '复制 (Copy)',
        role: 'copy',
        accelerator: 'CmdOrCtrl+C'
      });
      const query = params.selectionText.trim();
      const displayQuery = query.length > 15 ? query.slice(0, 15) + '...' : query;
      menuTemplate.push({
        label: `搜索 "${displayQuery}"`,
        click: () => createTab(`https://www.google.com/search?q=${encodeURIComponent(query)}`)
      });
      menuTemplate.push({
        label: '翻译选中文本 (谷歌翻译)',
        click: () => createTab(`https://translate.google.com/?sl=auto&tl=zh-CN&text=${encodeURIComponent(query)}`)
      });
      menuTemplate.push({ type: 'separator' });
    }

    // 点击链接
    if (params.linkURL) {
      menuTemplate.push({
        label: '在新建标签页中打开链接',
        click: () => createTab(params.linkURL)
      });
      menuTemplate.push({
        label: '复制链接地址',
        click: () => {
          const { clipboard } = require('electron');
          clipboard.writeText(params.linkURL);
        }
      });
      menuTemplate.push({ type: 'separator' });
    }

    // 点击图片
    if (params.hasImageContents && params.srcURL) {
      menuTemplate.push({
        label: '在新建标签页中打开图片',
        click: () => createTab(params.srcURL)
      });
      menuTemplate.push({
        label: '复制图片地址',
        click: () => {
          const { clipboard } = require('electron');
          clipboard.writeText(params.srcURL);
        }
      });
      menuTemplate.push({ type: 'separator' });
    }

    // 可编辑输入框
    if (params.isEditable) {
      menuTemplate.push({
        label: '剪切 (Cut)',
        role: 'cut',
        enabled: params.editFlags.canCut,
        accelerator: 'CmdOrCtrl+X'
      });
      menuTemplate.push({
        label: '复制 (Copy)',
        role: 'copy',
        enabled: params.editFlags.canCopy,
        accelerator: 'CmdOrCtrl+C'
      });
      menuTemplate.push({
        label: '粘贴 (Paste)',
        role: 'paste',
        enabled: params.editFlags.canPaste,
        accelerator: 'CmdOrCtrl+V'
      });
      menuTemplate.push({ type: 'separator' });
      menuTemplate.push({
        label: '全选 (Select All)',
        role: 'selectAll',
        enabled: params.editFlags.canSelectAll,
        accelerator: 'CmdOrCtrl+A'
      });
      menuTemplate.push({ type: 'separator' });
    }

    // 基础导航
    menuTemplate.push({
      label: '后退',
      enabled: view.webContents.navigationHistory?.canGoBack?.() || false,
      click: () => {
        if (typeof view.webContents.navigationHistory?.goBack === 'function') {
          view.webContents.navigationHistory.goBack();
        } else {
          view.webContents.goBack();
        }
      }
    });
    menuTemplate.push({
      label: '前进',
      enabled: view.webContents.navigationHistory?.canGoForward?.() || false,
      click: () => {
        if (typeof view.webContents.navigationHistory?.goForward === 'function') {
          view.webContents.navigationHistory.goForward();
        } else {
          view.webContents.goForward();
        }
      }
    });
    menuTemplate.push({
      label: '重新加载 (Reload)',
      accelerator: 'F5',
      click: () => {
        triggerTabReload(tabItem);
      }
    });

    // 右键翻译当前网页功能
    const currentNavUrl = view.webContents.getURL();
    if (currentNavUrl && /^https?:\/\//i.test(currentNavUrl)) {
      menuTemplate.push({
        label: '🌐 翻译当前网页为中文',
        click: () => {
          createTab(`https://translate.google.com/translate?sl=auto&tl=zh-CN&u=${encodeURIComponent(currentNavUrl)}`);
        }
      });
    }
    menuTemplate.push({ type: 'separator' });

    // 检查元素
    menuTemplate.push({
      label: '检查元素 (Inspect Element)',
      click: () => {
        view.webContents.inspectElement(params.x, params.y);
        if (!view.webContents.isDevToolsOpened()) {
          view.webContents.openDevTools({ mode: 'detach' });
        }
      }
    });

    const menu = Menu.buildFromTemplate(menuTemplate);
    menu.popup({ window: mainWindow });
  });

  // 监听来自扩展插件的底层真实点击请求与同步捕获请求（全参数安全扫描）
  view.webContents.on('console-message', (...args) => {
    let rawMsg = '';
    for (const a of args) {
      if (typeof a === 'string' && a.startsWith('__DT_')) {
        rawMsg = a;
        break;
      }
      if (a && typeof a === 'object' && typeof a.message === 'string' && a.message.startsWith('__DT_')) {
        rawMsg = a.message;
        break;
      }
    }

    if (!rawMsg) return;

    if (rawMsg.startsWith('__DT_PHYSICAL_CLICK__:')) {
      try {
        const payload = JSON.parse(rawMsg.slice('__DT_PHYSICAL_CLICK__:'.length));
        if (typeof payload.x === 'number' && typeof payload.y === 'number') {
          dispatchNativePhysicalClick(view.webContents, payload.x, payload.y);
        }
      } catch (err) {
        console.warn('[DT Click Error]', err.message);
      }
    } else if (rawMsg.startsWith('__DT_SYNC_CLICK__:')) {
      if (isSyncMaster && tabItem.id === activeTabId) {
        try {
          const p = JSON.parse(rawMsg.slice('__DT_SYNC_CLICK__:'.length));
          sendHubMessage({ action: 'sync-event', envId: currentEnv.id, payload: { type: 'click', ...p } });
        } catch (_) {}
      }
    } else if (rawMsg.startsWith('__DT_SYNC_WHEEL__:')) {
      if (isSyncMaster && tabItem.id === activeTabId) {
        try {
          const p = JSON.parse(rawMsg.slice('__DT_SYNC_WHEEL__:'.length));
          sendHubMessage({ action: 'sync-event', envId: currentEnv.id, payload: { type: 'scroll', ...p } });
        } catch (_) {}
      }
    }
  });

  view.webContents.on('dom-ready', () => {
    if (isSyncMaster) {
      injectSyncCapture(view.webContents);
    }
    injectBlockDialogs(view.webContents);
  });

  view.webContents.on('did-finish-load', () => {
    if (isSyncMaster) {
      injectSyncCapture(view.webContents);
    }
    injectBlockDialogs(view.webContents);
  });

  // 拦截页面内跳转至内部协议 dt://fingerprint-test / dt://test / about:fingerprint
  view.webContents.on('will-navigate', (event, targetUrl) => {
    if (targetUrl === 'dt://fingerprint-test' || targetUrl === 'dt://test' || targetUrl === 'about:fingerprint') {
      event.preventDefault();
      markTabLoading(tabItem, 'dt://fingerprint-test');
      view.webContents.loadURL(LOCAL_TEST_PAGE_URL).catch(() => {});
    }
  });

  // 监听导航和加载事件：支持多框架递归彻底完成检测
  view.webContents.on('did-start-loading', () => {
    markTabLoading(tabItem);
  });
  view.webContents.on('did-start-navigation', (_event, _url, _isInPlace, isMainFrame) => {
    markTabLoading(tabItem);
  });
  view.webContents.on('did-stop-loading', () => {
    scheduleTabLoadingCheck(tabItem);
  });
  view.webContents.on('did-finish-load', () => {
    scheduleTabLoadingCheck(tabItem);
  });
  view.webContents.on('did-frame-finish-load', () => {
    scheduleTabLoadingCheck(tabItem);
  });
  view.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (errorCode === -3) {
      return; // ERR_ABORTED: 正常被 stop() 中止，绝不误清除新导航的 pendingNavUrl
    }
    scheduleTabLoadingCheck(tabItem);

    // 关键核心修复：页面内嵌的子 iframe (如 Cloudflare Turnstile 验证码 challenges.cloudflare.com 等)、第三方资源加载失败时，
    // 严禁将整个顶层页面替换为本地错误页！子框架加载失败由网页自身容错处理。
    if (isMainFrame === false) {
      console.warn(`[Subframe Load Notice] 网页内嵌子框架加载中断 (已自动隔离保护主页面): ${validatedURL} (${errorCode}: ${errorDescription})`);
      return;
    }

    // 关键优化：若非内部自测页，且是主框架真正无法打开时，才展示友好诊断页
    if (validatedURL && !validatedURL.includes('testing/index.html') && !validatedURL.startsWith('devtools://') && !validatedURL.startsWith('data:')) {
      const escapeHtml = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
      const escapedUrl = escapeHtml(validatedURL);
      const escapedDesc = escapeHtml(errorDescription || '连接超时或未响应');
      const isProxyUsed = isCurrentlyUsingProxy;
      const proxyInfo = escapeHtml(currentEnv.proxy && currentEnv.proxy.host ? `${currentEnv.proxy.type}://${currentEnv.proxy.host}:${currentEnv.proxy.port}` : '直连');
      const retryTarget = /^https?:\/\//i.test(validatedURL) ? validatedURL : null;
      const retryScript = retryTarget
        ? `const retryUrl=${JSON.stringify(retryTarget).replace(/</g, '\\u003c')};document.getElementById('retryBtn').addEventListener('click',()=>{location.href=retryUrl;});`
        : `document.getElementById('retryBtn').addEventListener('click',()=>{history.back();});`;
      const errorHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>无法访问此网站</title><style>body{margin:0;padding:40px 24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0f172a;color:#f1f5f9;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:80vh;box-sizing:border-box}.card{background:#1e293b;border:1px solid #334155;border-radius:12px;padding:32px;max-width:580px;width:100%;box-shadow:0 10px 25px -5px rgba(0,0,0,0.5)}h2{margin:0 0 12px;font-size:20px;color:#f87171;display:flex;align-items:center;gap:8px}p{margin:0 0 16px;font-size:14px;color:#94a3b8;line-height:1.6}.url-box{background:#090d16;border:1px solid #1e293b;padding:8px 12px;border-radius:6px;font-family:monospace;font-size:13px;color:#38bdf8;word-break:break-all;margin-bottom:20px}.info-badge{display:inline-block;padding:4px 10px;background:rgba(56,189,248,0.12);color:#38bdf8;border-radius:4px;font-size:12px;margin-bottom:20px}.btn-group{display:flex;gap:12px}button{background:#2563eb;color:#fff;border:none;padding:9px 18px;border-radius:6px;font-size:13px;font-weight:500;cursor:pointer;transition:background 0.15s}button:hover{background:#1d4ed8}button.sec{background:#334155;color:#e2e8f0}button.sec:hover{background:#475569}</style></head><body><div class="card"><h2>⚠️ 无法连接到此网站</h2><div class="url-box">${escapedUrl}</div><p>网络错误代码：<strong>${escapedDesc}</strong> (${Number(errorCode)})</p><div class="info-badge">当前网络模式：${isProxyUsed ? '代理通道 (' + proxyInfo + ')' : '本地直连'}</div><p>排查建议：<br>1. 若开启了代理，请检查顶栏代理开关是否可用，可临时取消勾选【使用代理】尝试直连；<br>2. 检查网络连通性或域名拼写是否正确。</p><div class="btn-group"><button id="retryBtn">🔄 重新加载</button><button class="sec" onclick="location.href='dt://fingerprint-test'">🏠 返回本地指纹自测页</button></div></div><script>${retryScript}</script></body></html>`;
      try {
        view.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(errorHtml));
      } catch (_) {}
    }
  });
  view.webContents.on('did-navigate', (_event, navUrl) => {
    recordCloudHistory(navUrl);
    if (tabItem.pendingNavUrl && urlsMatch(navUrl, tabItem.pendingNavUrl)) {
      tabItem.pendingNavUrl = null;
    }
    if (isSyncMaster && tabItem.id === activeTabId && navUrl && !navUrl.startsWith('devtools://') && !navUrl.startsWith('data:')) {
      sendHubMessage({ action: 'sync-event', envId: currentEnv.id, payload: { type: 'navigate', url: navUrl } });
    }
    notifyShell();
    scheduleTabLoadingCheck(tabItem);
  });
  view.webContents.on('did-navigate-in-page', (_event, navUrl, isMainFrame) => {
    if (isMainFrame) recordCloudHistory(navUrl);
    if (tabItem.pendingNavUrl && urlsMatch(navUrl, tabItem.pendingNavUrl)) {
      tabItem.pendingNavUrl = null;
    }
    if (isSyncMaster && isMainFrame && tabItem.id === activeTabId && navUrl && !navUrl.startsWith('devtools://') && !navUrl.startsWith('data:')) {
      sendHubMessage({ action: 'sync-event', envId: currentEnv.id, payload: { type: 'navigate', url: navUrl } });
    }
    notifyShell();
    scheduleTabLoadingCheck(tabItem);
  });
  view.webContents.on('page-title-updated', () => {
    notifyShell();
  });

  // 自动化工具 (CDP / Playwright / Puppeteer) 或页面脚本自关闭保护
  view.webContents.once('destroyed', () => {
    if (isWindowClosing || !mainWindow || mainWindow.isDestroyed()) return;
    try {
      closeTab(tabId, true);
    } catch (_) {}
  });
}

// 5. 创建新标签页 (优先创建 Target 0 确保自动化脚本精准操控)
async function createTab(targetUrl, history) {
  const tabId = 'tab-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const resolvedTarget = resolveNavUrl(targetUrl);

  const view = new WebContentsView({
    webPreferences: {
      session: getEnvSession(),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  });
  view.webContents.setUserAgent(effectiveBrowserUa);
  view.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.contentView.addChildView(view);
  }

  const tabItem = {
    id: tabId,
    view,
    initialUrl: targetUrl,
    isLoading: true,
    pendingNavUrl: targetUrl,
    navSeq: 1,
    checkTimer: null,
    safetyTimer: null,
    checkCount: 0
  };

  setupTabListeners(tabItem);
  tabs.push(tabItem);
  switchTab(tabId);
  markTabLoading(tabItem, targetUrl);

  const thisSeq = tabItem.navSeq;
  // 关键优化：异步非阻塞导航，绝不卡死主线程事件循环，确保窗口与插件瞬间可点击
  const navigation = history?.entries.length
    ? view.webContents.navigationHistory.restore(history)
    : view.webContents.loadURL(resolvedTarget);
  navigation.catch(err => {
    if (tabItem.navSeq !== thisSeq) {
      return; // 已被新导航替代，忽略上一导航中断，绝不清除新 pendingNavUrl
    }
    console.error('加载页面出错:', err.message);
    tabItem.pendingNavUrl = null;
    if (tabs.includes(tabItem) && tabItem.view && tabItem.view.webContents && !tabItem.view.webContents.isDestroyed()) {
      scheduleTabLoadingCheck(tabItem);
    }
  });
  return tabItem;
}

function switchTab(tabId) {
  if (isWindowClosing || !mainWindow || mainWindow.isDestroyed()) return;
  activeTabId = tabId;
  resizeViews();
  setImmediate(resizeViews);
  notifyShell();
}

function closeTab(tabId, alreadyDestroyed = false) {
  if (isWindowClosing || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    const index = tabs.findIndex(t => t.id === tabId);
    if (index === -1) return;
    const tab = tabs[index];
    if (tab.checkTimer) clearTimeout(tab.checkTimer);
    if (tab.safetyTimer) clearTimeout(tab.safetyTimer);

    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.contentView.removeChildView(tab.view);
      } catch (_) {}
    }

    if (!alreadyDestroyed && tab.view && tab.view.webContents && !tab.view.webContents.isDestroyed()) {
      try {
        tab.view.webContents.close();
      } catch (_) {}
    }
    tabs.splice(index, 1);

    if (tabs.length === 0) {
      // 若标签全被关闭，且窗口未处于退出过程中，关闭整个窗口
      if (!isWindowClosing && mainWindow && !mainWindow.isDestroyed()) {
        try {
          mainWindow.close();
        } catch (_) {}
      }
      return;
    }

    if (!isWindowClosing && mainWindow && !mainWindow.isDestroyed()) {
      if (activeTabId === tabId) {
        const nextTab = tabs[Math.max(0, index - 1)];
        if (nextTab) switchTab(nextTab.id);
      } else {
        notifyShell();
      }
    }
  } catch (_) {}
}

let userWantsProxy = true; // 顶栏选择框：默认勾选使用代理
let isCurrentlyUsingProxy = false; // 当前 Session 是否实际使用了代理

// 统一采用环境专属持久化 Session 分区隔离 (确保存储、Cookie 与指纹时区内核完全生效)
let envSession = null;
function getEnvSession() {
  if (!envSession) {
    const partitionName = `persist:${currentEnv.id || 'default'}`;
    envSession = session.fromPartition(partitionName);
  }
  return envSession;
}

// 注入弹窗屏蔽脚本 (若当前环境勾选了 blockDialogs)
function injectBlockDialogs(wc) {
  if (!currentEnv.blockDialogs || !wc || wc.isDestroyed()) return;
  wc.executeJavaScript(`
    (() => {
      try {
        window.alert = () => true;
        window.confirm = () => true;
        window.prompt = () => null;
      } catch (_) {}
    })();
  `, true).catch(() => {});
}

// 动态应用/切换代理
let proxyUpdate = Promise.resolve();
async function updateSessionProxy(useProxy) {
  const proxy = useProxy ? currentEnv.proxy : null;
  const rotatingProxy = useProxy ? currentEnv.rotatingProxy : null;
  for (const ses of [getEnvSession(), session.defaultSession]) {
    await applyProxy(ses, proxy, rotatingProxy);
    await ses.closeAllConnections();
  }
  userWantsProxy = useProxy;
  isCurrentlyUsingProxy = Boolean(rotatingProxy?.enabled || (proxy?.enabled && proxy.host && proxy.port));
}

function applySessionFingerprint(ses, config) {
  if (typeof ses.setFingerprintConfig !== 'function') {
    throw new Error('当前内核未提供 setFingerprintConfig，必须使用定制 electron.exe 启动！');
  }

  const fp = config.fp;
  const effectiveUa = effectiveUserAgent(config);
  const savedLanguages = fp.navigator?.languages;
  const language = config.language || savedLanguages?.[0] || 'en-US';
  const baseLanguage = language.split('-')[0];
  const languages = savedLanguages?.[0] === language
    ? savedLanguages
    : [...new Set([language, baseLanguage])];
  ses.setUserAgent(effectiveUa, languages.join(','));
  ses.setFingerprintConfig(JSON.stringify({
    ...fp,
    uaString: effectiveUa,
    navigator: { ...fp.navigator, languages },
    timezone: config.timezone || fp.timezone,
  }));
  return effectiveUa;
}

async function configureSession(ses, config) {
  effectiveBrowserUa = applySessionFingerprint(ses, config);
  app.userAgentFallback = effectiveBrowserUa;
  ses.setPermissionCheckHandler(() => false);
}

async function injectCookiesToSession(ses, cookies) {
  if (!Array.isArray(cookies) || cookies.length === 0) return { imported: 0, failed: 0 };
  const validSameSite = new Set(['unspecified', 'no_restriction', 'lax', 'strict']);
  let imported = 0;
  let failed = 0;
  for (const c of cookies) {
    if (!c || !c.name) {
      failed++;
      continue;
    }
    try {
      const details = {
        url: buildCookieUrl(c),
        name: String(c.name),
        value: c.value != null ? String(c.value) : '',
        path: c.path || '/',
        secure: Boolean(c.secure) || String(c.name).startsWith('__Host-') || String(c.name).startsWith('__Secure-'),
        httpOnly: Boolean(c.httpOnly)
      };
      // __Host- 前缀 Cookie 或显式 hostOnly Cookie 不能携带 domain 属性，否则 Chromium 直接拒收
      if (!c.hostOnly && !String(c.name).startsWith('__Host-') && c.domain) {
        details.domain = c.domain;
      }
      if (typeof c.sameSite === 'string' && validSameSite.has(c.sameSite)) {
        details.sameSite = c.sameSite;
        if (c.sameSite === 'no_restriction') details.secure = true;
      }
      if (typeof c.expirationDate === 'number' && Number.isFinite(c.expirationDate) && c.expirationDate > 0) {
        details.expirationDate = c.expirationDate;
      }
      await ses.cookies.set(details);
      imported++;
    } catch (_) {
      failed++;
    }
  }
  if (imported > 0 && typeof ses.cookies.flushStore === 'function') {
    await ses.cookies.flushStore().catch(() => {});
  }
  return { imported, failed };
}

// 检查并自动导入待处理 Cookie（仅对环境专属分区会话执行一次）
async function applyPendingCookies(ses, envId) {
  if (!envId) return;
  const pendingFile = path.join(PROFILES_DIR, envId, 'pending_cookies.json');
  if (!fs.existsSync(pendingFile)) return;
  try {
    const raw = fs.readFileSync(pendingFile, 'utf8');
    const cookies = JSON.parse(raw);
    if (Array.isArray(cookies) && cookies.length > 0) {
      const { imported, failed } = await injectCookiesToSession(ses, cookies);
      console.log(`[Cookie Import] 环境 ${envId} 启动时已自动导入 ${imported}/${cookies.length} 条 Cookie${failed ? ` (失败 ${failed} 条)` : ''}`);
    }
    fs.unlinkSync(pendingFile);
  } catch (e) {
    console.warn('[Cookie Import Error]', e.message);
  }
}

let isSyncMaster = false;
let isSyncSlave = false;
let hubSocket = null;
let hubReconnectTimer = null;
let isHubConnecting = false;

function sendHubMessage(msg) {
  if (hubSocket && !hubSocket.destroyed) {
    try {
      hubSocket.write(JSON.stringify(msg) + '\n');
    } catch (_) {}
  }
}

// 核心修复：建立严格单例重连调度，彻底根除 error + close 连续触发引发的 2^N 级几何重连风暴与 2 分钟卡顿假死
function scheduleHubReconnect(delayMs = 3000) {
  if (isWindowClosing) return;
  if (hubReconnectTimer) return;
  if (hubSocket) {
    try {
      hubSocket.removeAllListeners();
      hubSocket.destroy();
    } catch (_) {}
    hubSocket = null;
  }
  isHubConnecting = false;
  hubReconnectTimer = setTimeout(() => {
    hubReconnectTimer = null;
    if (!isWindowClosing) connectToHub();
  }, delayMs);
}

function connectToHub() {
  if (isWindowClosing) return;
  if (hubSocket && !hubSocket.destroyed) return;
  if (isHubConnecting) return;
  if (hubReconnectTimer) {
    clearTimeout(hubReconnectTimer);
    hubReconnectTimer = null;
  }

  isHubConnecting = true;
  try {
    const socket = net.connect(PIPE_PATH, () => {
      if (isWindowClosing) {
        try { socket.destroy(); } catch (_) {}
        return;
      }
      isHubConnecting = false;
      hubSocket = socket;
      sendHubMessage({
        action: 'register',
        envId: currentEnv.id
      });
    });

    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();

      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          handleHubMessage(msg);
        } catch (_) {}
      }
    });

    socket.once('error', () => {
      scheduleHubReconnect(3000);
    });

    socket.once('close', () => {
      scheduleHubReconnect(3000);
    });
  } catch (_) {
    scheduleHubReconnect(3000);
  }
}

async function handleHubMessage(msg) {
  const { action, msgId, bounds, payload, isMaster, isSlave } = msg;

  if (action === 'set-bounds') {
    if (mainWindow && !mainWindow.isDestroyed() && bounds) {
      if (mainWindow.isMaximized()) {
        mainWindow.unmaximize();
      }
      mainWindow.setBounds(bounds);
      resizeViews();
    }
  } else if (action === 'get-cookies') {
    try {
      const ses = getEnvSession();
      const cookies = await ses.cookies.get({});
      sendHubMessage({ msgId, payload: cookies });
    } catch (err) {
      sendHubMessage({ msgId, error: err.message });
    }
  } else if (action === 'set-cookies') {
    try {
      const ses = getEnvSession();
      const cookies = Array.isArray(payload) ? payload : [];
      const { imported, failed } = await injectCookiesToSession(ses, cookies);
      sendHubMessage({ msgId, payload: { success: true, count: imported, total: cookies.length, failed } });
    } catch (err) {
      sendHubMessage({ msgId, error: err.message });
    }
  } else if (action === 'set-sync-role' || action === 'register-ack') {
    const oldMaster = isSyncMaster;
    isSyncMaster = Boolean(isMaster);
    isSyncSlave = Boolean(isSlave);
    if (!oldMaster && isSyncMaster) {
      for (const t of tabs) {
        if (t.view && t.view.webContents && !t.view.webContents.isDestroyed()) {
          injectSyncCapture(t.view.webContents);
        }
      }
    } else if (oldMaster && !isSyncMaster) {
      for (const t of tabs) {
        if (t.view && t.view.webContents && !t.view.webContents.isDestroyed()) {
          t.view.webContents.executeJavaScript('window.__dt_sync_active = false;', true).catch(() => {});
        }
      }
    }
    notifyShell();
  } else if (action === 'dispatch-sync-event') {
    handleDispatchedSyncEvent(msg.event);
  }
}

async function handleDispatchedSyncEvent(evt) {
  if (!evt) return;
  const activeTab = tabs.find(t => t.id === activeTabId);
  if (!activeTab || !activeTab.view || !activeTab.view.webContents || activeTab.view.webContents.isDestroyed()) return;
  const wc = activeTab.view.webContents;

  if (evt.type === 'navigate' && evt.url) {
    const resolvedUrl = resolveNavUrl(evt.url);
    activeTab.pendingNavUrl = resolvedUrl;
    markTabLoading(activeTab, resolvedUrl);
    notifyShell();
    wc.loadURL(resolvedUrl).catch(() => {});
  } else if (evt.type === 'reload') {
    markTabLoading(activeTab);
    wc.reload();
  } else if (evt.type === 'scroll') {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) {
      const [width, height] = mainWindow.getContentSize();
      const contentH = height - SHELL_HEIGHT;
      if (width > 0 && contentH > 0) {
        // Electron sendInputEvent mouseWheel uses opposite sign convention from DOM WheelEvent.deltaX/deltaY.
        wc.sendInputEvent({
          type: 'mouseWheel',
          x: Math.max(0, Math.min(width - 1, Math.round(evt.xRatio * width))),
          y: Math.max(0, Math.min(contentH - 1, Math.round(evt.yRatio * contentH))),
          deltaX: Math.round(-(evt.deltaX || 0)),
          deltaY: Math.round(-(evt.deltaY || 0))
        });
      }
    }
  } else if (evt.type === 'click') {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isMinimized()) {
      const [width, height] = mainWindow.getContentSize();
      const contentH = height - SHELL_HEIGHT;
      if (width > 0 && contentH > 0) {
        const targetX = Math.max(0, Math.min(width - 1, Math.round(evt.xRatio * width)));
        const targetY = Math.max(0, Math.min(contentH - 1, Math.round(evt.yRatio * contentH)));
        dispatchSyncClick(wc, targetX, targetY);
      }
    }
  } else if (evt.type === 'key') {
    const modifiers = Array.isArray(evt.modifiers) ? evt.modifiers : [];
    wc.sendInputEvent({
      type: evt.isDown ? 'keyDown' : 'keyUp',
      keyCode: evt.keyCode,
      modifiers
    });
    if (evt.isDown && evt.text && evt.text.length === 1 && !modifiers.includes('control') && !modifiers.includes('meta') && !modifiers.includes('alt')) {
      wc.sendInputEvent({
        type: 'char',
        keyCode: evt.text,
        modifiers
      });
    }
  }
}

// 6. 热更新指纹
function fingerprintState(config) {
  return JSON.stringify([config.fp, config.customUa, config.language, config.timezone]);
}

async function applyHotFingerprint(config) {
  for (const s of [session.defaultSession, getEnvSession()]) {
    effectiveBrowserUa = applySessionFingerprint(s, config);
  }
  app.userAgentFallback = effectiveBrowserUa;
  currentEnv.fp = config.fp;
  currentEnv.customUa = config.customUa;
  currentEnv.language = config.language;
  currentEnv.timezone = config.timezone;

  // 指纹在渲染进程启动时下发。保留标签历史并使用同一持久化会话重建内容视图。
  const previousTabs = tabs.splice(0);
  const renderers = new Set();
  const snapshots = [];
  let restoredActiveIndex = -1;
  for (const tab of previousTabs) {
    clearTimeout(tab.checkTimer);
    clearTimeout(tab.safetyTimer);
    const contents = tab.view?.webContents;
    if (!contents || contents.isDestroyed()) continue;
    if (tab.id === activeTabId) restoredActiveIndex = snapshots.length;
    if (contents.mainFrame?.framesInSubtree) {
      for (const frame of contents.mainFrame.framesInSubtree) renderers.add(frame.osProcessId);
    }
    const history = contents.navigationHistory;
    snapshots.push({
      url: tab.pendingNavUrl || contents.getURL() || tab.initialUrl,
      history: tab.pendingNavUrl ? undefined : { entries: history.getAllEntries(), index: history.getActiveIndex() },
    });
    try { mainWindow.contentView.removeChildView(tab.view); } catch (_) {}
    contents.close();
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && app.getAppMetrics().some(metric => renderers.has(metric.pid))) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (isWindowClosing || !mainWindow || mainWindow.isDestroyed()) return;
  const restored = await Promise.all(snapshots.map(tab => createTab(tab.url, tab.history)));
  if (restoredActiveIndex >= 0 && restored[restoredActiveIndex]) switchTab(restored[restoredActiveIndex].id);
  notifyShell();
  console.log('[Hot Update] 窗口已热加载新指纹');
}

app.whenReady().then(async () => {
  await updateSessionProxy(userWantsProxy);
  await configureSession(session.defaultSession, currentEnv);
  await configureSession(getEnvSession(), currentEnv);
  await applyPendingCookies(getEnvSession(), currentEnv.id);
  const cloudSessionFile = path.join(absUserData, 'cloud-session-cookies.json');
  if (envId && fs.existsSync(cloudSessionFile)) {
    try {
      await setElectronCookies(getEnvSession(), JSON.parse(fs.readFileSync(cloudSessionFile, 'utf8')));
      fs.unlinkSync(cloudSessionFile);
    } catch {
      console.warn('[Cloud Sync] 会话 Cookie 恢复失败，已保留待恢复文件。');
    }
  }

  // 代理用户名密码认证（限制同一代理短时间内重复 407 认证重试次数，防止账号错误触发死循环）
  const proxyAuthAttempts = new Map();
  app.on('login', (event, _webContents, request, authInfo, callback) => {
    if (authInfo.isProxy && isCurrentlyUsingProxy && currentEnv.proxy && currentEnv.proxy.username) {
      const key = `${authInfo.host || ''}:${authInfo.port || ''}:${request?.url || ''}`;
      const now = Date.now();
      const entry = proxyAuthAttempts.get(key);
      const count = (entry && now - entry.ts < 10000) ? entry.count + 1 : 1;
      proxyAuthAttempts.set(key, { count, ts: now });
      if (proxyAuthAttempts.size > 100) {
        for (const [k, v] of proxyAuthAttempts.entries()) {
          if (now - v.ts > 15000) proxyAuthAttempts.delete(k);
        }
      }
      if (count > 2) {
        return; // 凭证被上游反复拒绝，停止继续提交以免死循环
      }
      event.preventDefault();
      callback(currentEnv.proxy.username, currentEnv.proxy.password || '');
    }
  });

// 插件兼容性安全预处理 (解决部分 Chrome 插件因包含 Electron 不支持的权限导致 Chromium C++ FATAL DCHECK 崩溃)
function prepareExtensionDir(extDir) {
  try {
    const manifestFile = path.join(extDir, 'manifest.json');
    if (!fs.existsSync(manifestFile)) return;
    const content = fs.readFileSync(manifestFile, 'utf8');
    const manifest = JSON.parse(content);
    let changed = false;

    // 1. 过滤导致 Electron 内核 crash 的危险权限 (例如 management)
    if (Array.isArray(manifest.permissions)) {
      const dangerous = ['management'];
      const filtered = manifest.permissions.filter(p => !dangerous.includes(p));
      if (filtered.length !== manifest.permissions.length) {
        manifest.permissions = filtered;
        changed = true;
      }
    }

    if (changed) {
      if (!fs.existsSync(manifestFile + '.orig')) {
        fs.writeFileSync(manifestFile + '.orig', content, 'utf8');
      }
      fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2), 'utf8');
      console.log(`[Extension Safe] 已自动优化插件 manifest.json 兼容性: ${extDir}`);
    }

    // 2. 检查 service worker 或 background 脚本，注入 contextMenus/management 防崩垫片
    const bgList = [];
    if (typeof manifest.background?.service_worker === 'string') bgList.push(manifest.background.service_worker);
    if (Array.isArray(manifest.background?.scripts)) bgList.push(...manifest.background.scripts);
    bgList.push('background.js');

    const polyfill = `/* Electron Compatibility Polyfill */
if (typeof chrome !== 'undefined') {
  if (!chrome.contextMenus) {
    chrome.contextMenus = {
      removeAll: function(cb) { if (typeof cb === 'function') cb(); },
      create: function() {},
      remove: function() {},
      onClicked: { addListener: function() {}, removeListener: function() {} }
    };
  }
  if (!chrome.management) {
    chrome.management = {
      getAll: function(cb) { if (typeof cb === 'function') cb([]); }
    };
  }
}
`;

    for (const bgRel of bgList) {
      const bgPath = path.join(extDir, bgRel);
      if (fs.existsSync(bgPath)) {
        const bgCode = fs.readFileSync(bgPath, 'utf8');
        if (!bgCode.includes('/* Electron Compatibility Polyfill */')) {
          fs.writeFileSync(bgPath, polyfill + bgCode, 'utf8');
          console.log(`[Extension Safe] 已自动为 ${bgRel} 注入 API 兼容垫片`);
        }
      }
    }
  } catch (e) {
    console.warn(`[Extension Prepare Error] ${extDir}: ${e.message}`);
  }
}

  // 加载扩展插件 (支持多个，分号或换行分隔)
  if (currentEnv.extensions) {
    const extPaths = currentEnv.extensions.split(/[;\r\n]+/).map(p => p.trim()).filter(Boolean);
    for (const rawExt of extPaths) {
      const extDir = path.isAbsolute(rawExt) ? rawExt : path.resolve(ROOT_DIR, rawExt);
      if (fs.existsSync(extDir)) {
        try {
          prepareExtensionDir(extDir);
          let ext = null;
          try {
            ext = await getEnvSession().extensions.loadExtension(extDir, { allowFileAccess: true });
          } catch (_) {
            ext = await session.defaultSession.extensions.loadExtension(extDir, { allowFileAccess: true });
          }
          const optPage = ext.manifest?.options_ui?.page || ext.manifest?.options_page || null;
          const popPage = ext.manifest?.action?.default_popup || ext.manifest?.browser_action?.default_popup || null;
          loadedExtensions.push({
            id: ext.id,
            name: ext.name,
            version: ext.version,
            url: ext.url,
            path: extDir,
            optionsUrl: optPage ? `chrome-extension://${ext.id}/${optPage}` : null,
            popupUrl: popPage ? `chrome-extension://${ext.id}/${popPage}` : null
          });
          console.log(`[Extension Loaded] 插件已加载: ${ext.name} (${ext.id})`);
        } catch (err) {
          console.warn(`[Extension Failed] 加载插件失败: ${extDir}, ${err.message}`);
        }
      } else {
        console.warn(`[Extension Not Found] 插件目录不存在: ${extDir}`);
      }
    }
  }

  // 彻底移除顶部系统默认菜单栏 (File, Edit, View, Window 等)
  Menu.setApplicationMenu(null);

  const openUrlOverride = getArg('open-url');
  const isHeadless = process.argv.some(a => a === '--headless' || a.startsWith('--headless='));

  // 创建外层宿主窗口 (现代一体化无边框设计，彻底去掉原生白色/系统强调色丑陋外框)
  const candidateIcons = [
    path.resolve(ROOT_DIR, 'app.ico'),
    path.resolve(__dirname, '../../app.ico'),
    path.join(process.resourcesPath || '', '../app.ico'),
    path.join(process.resourcesPath || '', 'app.ico')
  ];
  let iconPath = undefined;
  for (const p of candidateIcons) {
    if (fs.existsSync(p)) {
      iconPath = p;
      break;
    }
  }
  const stateFile = path.join(absUserData, 'window-state.json');
  let savedState = null;
  try {
    if (fs.existsSync(stateFile)) {
      savedState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    }
  } catch (_) {}

  const winBounds = {
    width: (savedState && savedState.width) ? savedState.width : 1360,
    height: (savedState && savedState.height) ? savedState.height : 860,
    minWidth: 800,
    minHeight: 500,
    frame: false, // 彻底移除系统默认边框与双层标题栏，实现现代沉浸式无边框外观
    title: `${currentEnv.name} - DT 指纹浏览器`,
    icon: (iconPath && fs.existsSync(iconPath)) ? iconPath : undefined,
    show: !isHeadless
  };

  // 恢复关闭前的位置 (带屏幕越界保护，防止外接显示器断开后窗口移到屏幕外)
  if (savedState && typeof savedState.x === 'number' && typeof savedState.y === 'number') {
    const { screen } = require('electron');
    const displays = screen.getAllDisplays();
    const isVisible = displays.some(d => {
      const b = d.bounds;
      return savedState.x >= b.x - 200 &&
             savedState.x < b.x + b.width &&
             savedState.y >= b.y - 100 &&
             savedState.y < b.y + b.height;
    });
    if (isVisible) {
      winBounds.x = savedState.x;
      winBounds.y = savedState.y;
    }
  }

  mainWindow = new BaseWindow(winBounds);

  if (savedState && savedState.isMaximized) {
    mainWindow.maximize();
  }

  // 窗口位置与尺寸记忆防抖保存
  let stateSaveTimer = null;
  function scheduleSaveWindowState() {
    if (stateSaveTimer) clearTimeout(stateSaveTimer);
    stateSaveTimer = setTimeout(saveWindowState, 300);
  }

  function saveWindowState() {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
    try {
      const isMaximized = mainWindow.isMaximized();
      const bounds = isMaximized ? mainWindow.getNormalBounds() : mainWindow.getBounds();
      if (!bounds || bounds.width < 200 || bounds.height < 200) return;
      const state = {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        isMaximized
      };
      if (!fs.existsSync(absUserData)) fs.mkdirSync(absUserData, { recursive: true });
      fs.writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
    } catch (_) {}
  }

  mainWindow.on('resize', () => {
    resizeViews();
    scheduleSaveWindowState();
  });
  mainWindow.on('move', scheduleSaveWindowState);
  mainWindow.on('close', () => {
    isWindowClosing = true;
    saveWindowState();
  });

  if (typeof mainWindow.setMenu === 'function') mainWindow.setMenu(null);
  if (typeof mainWindow.setMenuBarVisibility === 'function') mainWindow.setMenuBarVisibility(false);

  // 1. 优先注册并即时绑定 Shell IPC 操作 (确保在任何标签页或 Shell 就绪前立刻可用)
  ipcMain.on('action-new-tab', () => createTab(LOCAL_TEST_PAGE_URL));
  ipcMain.on('action-new-tab-url', (_event, u) => { if (u) createTab(resolveNavUrl(u)); });
  ipcMain.on('action-close-tab', (_event, tabId) => closeTab(tabId));
  ipcMain.on('action-switch-tab', (_event, tabId) => switchTab(tabId));
  ipcMain.on('action-navigate', (_event, rawUrl) => {
    const activeTab = tabs.find(t => t.id === activeTabId);
    if (activeTab && activeTab.view && activeTab.view.webContents && !activeTab.view.webContents.isDestroyed()) {
      const url = resolveNavUrl(rawUrl);
      activeTab.navSeq = (activeTab.navSeq || 0) + 1;
      const currentSeq = activeTab.navSeq;
      activeTab.pendingNavUrl = url;
      activeTab.checkCount = 0;

      // 关键：立即彻底中止 A 网址及其所有子框架、挂起网络流与多媒体，释放连接全力加载 B 网址
      try {
        activeTab.view.webContents.stop();
      } catch (_) {}
      try {
        activeTab.view.webContents.executeJavaScript('window.stop();', true).catch(() => {});
      } catch (_) {}

      if (activeTab.checkTimer) {
        clearTimeout(activeTab.checkTimer);
        activeTab.checkTimer = null;
      }
      if (activeTab.safetyTimer) {
        clearTimeout(activeTab.safetyTimer);
        activeTab.safetyTimer = null;
      }

      markTabLoading(activeTab, url);
      notifyShell();
      activeTab.view.webContents.loadURL(url).catch(err => {
        if (activeTab.navSeq !== currentSeq) {
          return; // 已被新导航替代，忽略上一导航中断
        }
        console.error('加载页面出错:', err.message);
        activeTab.pendingNavUrl = null;
        scheduleTabLoadingCheck(activeTab);
      });
    }
  });
  ipcMain.on('action-nav-back', () => {
    const activeTab = tabs.find(t => t.id === activeTabId);
    if (activeTab && activeTab.view && activeTab.view.webContents && !activeTab.view.webContents.isDestroyed()) {
      const wc = activeTab.view.webContents;
      if (wc.navigationHistory?.canGoBack()) {
        markTabLoading(activeTab);
        if (typeof wc.navigationHistory.goBack === 'function') wc.navigationHistory.goBack();
        else wc.goBack();
      }
    }
  });
  ipcMain.on('action-nav-forward', () => {
    const activeTab = tabs.find(t => t.id === activeTabId);
    if (activeTab && activeTab.view && activeTab.view.webContents && !activeTab.view.webContents.isDestroyed()) {
      const wc = activeTab.view.webContents;
      if (wc.navigationHistory?.canGoForward()) {
        markTabLoading(activeTab);
        if (typeof wc.navigationHistory.goForward === 'function') wc.navigationHistory.goForward();
        else wc.goForward();
      }
    }
  });
  ipcMain.on('action-nav-reload', () => {
    const activeTab = tabs.find(t => t.id === activeTabId);
    if (activeTab) {
      if (isSyncMaster) {
        sendHubMessage({ action: 'sync-event', envId: currentEnv.id, payload: { type: 'reload' } });
      }
      triggerTabReload(activeTab);
    }
  });
  ipcMain.on('action-nav-stop', () => {
    const activeTab = tabs.find(t => t.id === activeTabId);
    if (activeTab) {
      activeTab.navSeq = (activeTab.navSeq || 0) + 1;
      if (activeTab.checkTimer) clearTimeout(activeTab.checkTimer);
      if (activeTab.safetyTimer) clearTimeout(activeTab.safetyTimer);
      activeTab.isLoading = false;
      activeTab.pendingNavUrl = null;
      if (activeTab.view && activeTab.view.webContents && !activeTab.view.webContents.isDestroyed()) {
        try { activeTab.view.webContents.stop(); } catch (_) {}
        try { activeTab.view.webContents.executeJavaScript('window.stop();', true).catch(() => {}); } catch (_) {}
      }
      notifyShell();
    }
  });
  ipcMain.on('action-toggle-devtools', () => {
    const activeTab = tabs.find(t => t.id === activeTabId);
    if (activeTab) {
      const wc = activeTab.view.webContents;
      wc.isDevToolsOpened() ? wc.closeDevTools() : wc.openDevTools({ mode: 'detach' });
    }
  });

  // 窗口无边框控制 (最小化、最大化/向下还原、关闭)
  ipcMain.on('action-window-minimize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.minimize();
    }
  });
  ipcMain.on('action-window-maximize', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMaximized()) {
        mainWindow.unmaximize();
      } else {
        mainWindow.maximize();
      }
    }
  });
  ipcMain.on('action-window-close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.close();
    }
  });

  ipcMain.on('action-toggle-proxy', (event, useProxy) => {
    if (event.sender !== shellView?.webContents) return;
    proxyUpdate = proxyUpdate.then(() => updateSessionProxy(Boolean(useProxy)))
      .catch(err => console.error('[Proxy] 切换失败:', err.message))
      .finally(notifyShell);
  });

  ipcMain.on('action-open-extension-page', (_event, targetUrl) => {
    if (targetUrl) createTab(targetUrl);
  });
  ipcMain.on('action-save-bookmarks', (_event, bookmarks) => {
    if (Array.isArray(bookmarks)) {
      updateBookmarks(bookmarks).catch(error => console.error('保存书签失败:', error));
    }
  });
  ipcMain.on('action-bookmark-context-menu', (_event, { index, bookmark }) => {
    if (!bookmark) return;
    const menu = Menu.buildFromTemplate([
      {
        label: '在新标签页中打开',
        click: () => {
          if (bookmark.url) createTab(bookmark.url);
        }
      },
      {
        label: '在当前标签页中打开',
        click: () => {
          const activeTab = tabs.find(t => t.id === activeTabId);
          if (activeTab && bookmark.url && activeTab.view && activeTab.view.webContents && !activeTab.view.webContents.isDestroyed()) {
            const targetUrl = resolveNavUrl(bookmark.url);
            activeTab.navSeq = (activeTab.navSeq || 0) + 1;
            const currentSeq = activeTab.navSeq;
            activeTab.pendingNavUrl = targetUrl;
            activeTab.checkCount = 0;
            try { activeTab.view.webContents.stop(); } catch (_) {}
            try { activeTab.view.webContents.executeJavaScript('window.stop();', true).catch(() => {}); } catch (_) {}
            if (activeTab.checkTimer) clearTimeout(activeTab.checkTimer);
            if (activeTab.safetyTimer) clearTimeout(activeTab.safetyTimer);
            markTabLoading(activeTab, targetUrl);
            notifyShell();
            activeTab.view.webContents.loadURL(targetUrl).catch(err => {
              if (activeTab.navSeq !== currentSeq) return;
              console.error('加载书签页面出错:', err.message);
              activeTab.pendingNavUrl = null;
              scheduleTabLoadingCheck(activeTab);
            });
          }
        }
      },
      { type: 'separator' },
      {
        label: '编辑书签...',
        click: () => {
          if (shellView && !shellView.webContents.isDestroyed()) {
            shellView.webContents.send('action-edit-bookmark', { index, bookmark });
          }
        }
      },
      {
        label: '复制网址链接',
        click: () => {
          const { clipboard } = require('electron');
          if (bookmark.url) clipboard.writeText(bookmark.url);
        }
      },
      { type: 'separator' },
      {
        label: '删除书签',
        click: () => {
          if (shellView && !shellView.webContents.isDestroyed()) {
            shellView.webContents.send('action-delete-bookmark', { index, bookmark });
          }
        }
      }
    ]);
    menu.popup({ window: mainWindow });
  });
  ipcMain.on('action-bookmarks-bar-context-menu', () => {
    const activeTab = tabs.find(t => t.id === activeTabId);
    const curUrl = activeTab ? (activeTab.pendingNavUrl || activeTab.view.webContents.getURL() || activeTab.initialUrl) : '';
    const menu = Menu.buildFromTemplate([
      {
        label: '收藏当前网页到此栏',
        enabled: Boolean(curUrl && !curUrl.startsWith('about:')),
        click: () => {
          if (shellView && !shellView.webContents.isDestroyed()) {
            shellView.webContents.send('trigger-bookmark-current');
          }
        }
      },
      {
        label: '添加新书签...',
        click: () => {
          if (shellView && !shellView.webContents.isDestroyed()) {
            shellView.webContents.send('action-add-new-bookmark');
          }
        }
      }
    ]);
    menu.popup({ window: mainWindow });
  });
  ipcMain.on('action-show-extensions-menu', () => {
    if (loadedExtensions.length === 0) {
      const menu = Menu.buildFromTemplate([
        { label: '🧩 当前环境未加载任何扩展插件', enabled: false },
        { type: 'separator' },
        { label: '提示：请在管理器编辑配置中设置插件解压目录', enabled: false }
      ]);
      menu.popup({ window: mainWindow });
      return;
    }

    const template = [
      { label: `🧩 已加载扩展插件 (${loadedExtensions.length} 个)`, enabled: false },
      { type: 'separator' }
    ];

    for (const ext of loadedExtensions) {
      const subItems = [];
      if (ext.optionsUrl) {
        subItems.push({
          label: '⚙️ 打开插件设置 (Options)',
          click: () => createTab(ext.optionsUrl)
        });
      }
      if (ext.popupUrl) {
        subItems.push({
          label: '🚀 打开扩展弹窗 (Popup)',
          click: () => createTab(ext.popupUrl)
        });
      }
      subItems.push({
        label: '🌐 打开扩展根页面',
        click: () => createTab(ext.url)
      });
      subItems.push({ type: 'separator' });
      subItems.push({
        label: `ID: ${ext.id}`,
        enabled: false
      });
      subItems.push({
        label: `目录: ${ext.path}`,
        enabled: false
      });

      template.push({
        label: `${ext.name} (v${ext.version})`,
        submenu: subItems
      });
    }

    const menu = Menu.buildFromTemplate(template);
    menu.popup({ window: mainWindow });
  });

  // 2. 创建顶部控制器 Shell View
  shellView = new WebContentsView({
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      devTools: false
    }
  });
  if (typeof shellView.webContents.setInspectable === 'function') {
    shellView.webContents.setInspectable(false);
  }
  mainWindow.contentView.addChildView(shellView);

  // 关键防护：拦截 Shell View 被非预期导航，并确保始终恢复本地 UI
  shellView.webContents.on('will-navigate', (event, targetUrl) => {
    event.preventDefault();
    const activeTab = tabs.find(t => t.id === activeTabId);
    if (activeTab && activeTab.view && activeTab.view.webContents && !activeTab.view.webContents.isDestroyed()) {
      activeTab.navSeq = (activeTab.navSeq || 0) + 1;
      activeTab.pendingNavUrl = targetUrl;
      activeTab.checkCount = 0;
      try { activeTab.view.webContents.stop(); } catch (_) {}
      try { activeTab.view.webContents.executeJavaScript('window.stop();', true).catch(() => {}); } catch (_) {}
      if (activeTab.checkTimer) clearTimeout(activeTab.checkTimer);
      if (activeTab.safetyTimer) clearTimeout(activeTab.safetyTimer);
      markTabLoading(activeTab, targetUrl);
      notifyShell();
      activeTab.view.webContents.loadURL(targetUrl).catch(() => {});
    } else {
      createTab(targetUrl);
    }
  });

  shellView.webContents.on('did-finish-load', () => {
    const cur = shellView.webContents.getURL();
    if (cur && !cur.includes('ui/index.html')) {
      // 若被外部意外导航，延时异步重载恢复 Shell UI，杜绝 Chromium NavigationRequest 内部崩溃
      setTimeout(() => {
        if (shellView && !shellView.webContents.isDestroyed()) {
          shellView.webContents.loadFile(path.join(__dirname, 'ui/index.html')).catch(() => {});
        }
      }, 50);
    }
  });

  // 顶部 Shell View 地址栏右键菜单
  shellView.webContents.on('context-menu', (_e, params) => {
    if (params.isEditable) {
      const template = [
        { label: '剪切 (Cut)', role: 'cut', enabled: params.editFlags.canCut },
        { label: '复制 (Copy)', role: 'copy', enabled: params.editFlags.canCopy },
        { label: '粘贴 (Paste)', role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { label: '全选 (Select All)', role: 'selectAll', enabled: params.editFlags.canSelectAll }
      ];
      Menu.buildFromTemplate(template).popup({ window: mainWindow });
    }
  });

  // 顶部 Shell View 快捷键支持
  shellView.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const isCtrl = input.control || input.meta;
    if (isCtrl && input.key.toLowerCase() === 't') {
      event.preventDefault();
      createTab(LOCAL_TEST_PAGE_URL);
    } else if (isCtrl && input.key.toLowerCase() === 'w') {
      event.preventDefault();
      if (activeTabId) closeTab(activeTabId);
    } else if (isCtrl && input.key.toLowerCase() === 'r') {
      event.preventDefault();
      const activeTab = tabs.find(t => t.id === activeTabId);
      if (activeTab) triggerTabReload(activeTab);
    } else if (input.key === 'F5') {
      event.preventDefault();
      const activeTab = tabs.find(t => t.id === activeTabId);
      if (activeTab) triggerTabReload(activeTab);
    } else if (input.key === 'F12') {
      event.preventDefault();
      const activeTab = tabs.find(t => t.id === activeTabId);
      if (activeTab) {
        const wc = activeTab.view.webContents;
        wc.isDevToolsOpened() ? wc.closeDevTools() : wc.openDevTools({ mode: 'detach' });
      }
    } else if (isCtrl && input.key.toLowerCase() === 'd') {
      event.preventDefault();
      shellView.webContents.send('trigger-bookmark-current');
    }
  });

  await shellView.webContents.loadFile(path.join(__dirname, 'ui/index.html'));

  // 3. 创建内容网页标签 (后创建确保成为 LIFO 顶层 Target 0)
  const defaultCandidate = openUrlOverride || currentEnv.url;
  const startUrl = resolveNavUrl(defaultCandidate);
  await createTab(startUrl);

  // 4. 监听外部 CDP 创建的新页面 (如 Python 调用 context.new_page() / browser.newPage())
  // 自动接入浏览器多标签管理体系，显示在下方内容区，并在顶栏标签栏显示
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'window') return;
    contents.setUserAgent(effectiveBrowserUa);
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    setImmediate(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (shellView && shellView.webContents === contents) return;
      if (tabs.some(t => t.view && t.view.webContents && !t.view.webContents.isDestroyed() && t.view.webContents === contents)) return;

      try {
        const tabId = 'tab-cdp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
        const view = new WebContentsView({ webContents: contents });
        mainWindow.contentView.addChildView(view);
        const currentUrl = contents.getURL() || 'about:blank';
        const tabItem = {
          id: tabId,
          view,
          initialUrl: currentUrl,
          isLoading: contents.isLoading(),
          pendingNavUrl: null,
          navSeq: 1,
          checkTimer: null,
          safetyTimer: null,
          checkCount: 0
        };
        setupTabListeners(tabItem);
        tabs.push(tabItem);
        switchTab(tabId);
        notifyShell();
      } catch (err) {
        console.warn('[CDP Tab Attach Error]', err.message);
      }
    });
  });

  app.on('before-quit', () => {
    isWindowClosing = true;
  });

  mainWindow.on('maximize', notifyShell);
  mainWindow.on('unmaximize', notifyShell);
  mainWindow.on('closed', () => {
    isWindowClosing = true;
    if (hubReconnectTimer) {
      clearTimeout(hubReconnectTimer);
      hubReconnectTimer = null;
    }
    if (hubSocket) {
      try { hubSocket.destroy(); } catch (_) {}
      hubSocket = null;
    }
    closeCurrentBridge();
    stopRotatingProxy();
    app.quit();
  });

  // 5. 初始同步 Shell 状态与布局
  resizeViews();
  notifyShell();

  // 6. 连接至管理器 IPC Hub 接收平铺控制、Cookie交换与键鼠同步广播
  connectToHub();

  // store 已按配置文件的修改时间缓存数据。
  if (envId) {
    let appliedFingerprint = fingerprintState(currentEnv);
    let applyingFingerprint = false;
    setInterval(async () => {
      if (applyingFingerprint || isWindowClosing) return;
      applyingFingerprint = true;
      try {
        const latestEnv = getEnvironment(envId);
        if (!latestEnv?.fp) return;
        const latestFingerprint = fingerprintState(latestEnv);
        if (latestFingerprint !== appliedFingerprint) {
          await applyHotFingerprint(latestEnv);
          appliedFingerprint = latestFingerprint;
        }
      } catch (err) {
        console.warn('[Hot Update] 读取或更新指纹失败:', err.message);
      } finally {
        applyingFingerprint = false;
      }
    }, 1000);
  }

  console.log(`[Window Started] ${currentEnv.name} | Port: ${currentEnv.remotePort} | Profile: ${absUserData}`);
}).catch(err => {
  console.error('启动窗口发生异常:', err);
  app.exit(1);
});

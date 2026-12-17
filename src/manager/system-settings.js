'use strict';

const path = require('node:path');
const fs = require('node:fs');
const cp = require('node:child_process');
const { promisify } = require('node:util');
const store = require('./store');

const execFileAsync = promisify(cp.execFile);

const ROOT_DIR = store.ROOT_DIR || process.env.DT_APP_ROOT || path.resolve(__dirname, '../../');

function normalizePath(p) {
  if (!p) return '';
  return path.resolve(p).toLowerCase().replace(/[\\/]+$/, '');
}

const RUN_SUBKEY = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const ENV_SUBKEY = 'Environment';

function getPowerShellExe() {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const fullPath = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return fs.existsSync(fullPath) ? fullPath : 'powershell.exe';
}

function runRegistryPowerShell(script, extraEnv = {}, options = {}) {
  return cp.execFileSync(getPowerShellExe(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: options.timeout || 10000,
    env: { ...process.env, ...extraEnv }
  });
}

async function runRegistryPowerShellAsync(script, extraEnv = {}, options = {}) {
  const { stdout } = await execFileAsync(getPowerShellExe(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeout || 10000,
    env: { ...process.env, ...extraEnv }
  });
  return stdout;
}

function readHkcuValueStrict(subKey, name) {
  const script = [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:DT_REG_KEY, $false)',
    'if ($null -eq $k) { Write-Output \'{"exists":false,"value":""}\'; exit 0 }',
    'try {',
    '  $v = $k.GetValue($env:DT_REG_NAME, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)',
    '  if ($null -eq $v) { Write-Output \'{"exists":false,"value":""}\' }',
    '  else { @{ exists = $true; value = [string]$v } | ConvertTo-Json -Compress }',
    '} finally { $k.Dispose() }'
  ].join('; ');
  const out = runRegistryPowerShell(script, { DT_REG_KEY: subKey, DT_REG_NAME: name }).trim();
  const parsed = JSON.parse(out || '{"exists":false,"value":""}');
  return { exists: Boolean(parsed.exists), value: typeof parsed.value === 'string' ? parsed.value : '' };
}

function writeHkcuValue(subKey, name, value, kind = 'String') {
  const script = [
    '$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:DT_REG_KEY)',
    'if ($null -eq $k) { throw "Cannot open HKCU registry key" }',
    'try {',
    '  $rk = if ($env:DT_REG_KIND -eq "ExpandString") { [Microsoft.Win32.RegistryValueKind]::ExpandString } else { [Microsoft.Win32.RegistryValueKind]::String }',
    '  $k.SetValue($env:DT_REG_NAME, $env:DT_REG_VALUE, $rk)',
    '} finally { $k.Dispose() }'
  ].join('; ');
  runRegistryPowerShell(script, {
    DT_REG_KEY: subKey,
    DT_REG_NAME: name,
    DT_REG_VALUE: String(value),
    DT_REG_KIND: kind
  });
}

function deleteHkcuValue(subKey, name) {
  const script = [
    '$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:DT_REG_KEY, $true)',
    'if ($null -eq $k) { exit 0 }',
    'try { $k.DeleteValue($env:DT_REG_NAME, $false) } finally { $k.Dispose() }'
  ].join('; ');
  runRegistryPowerShell(script, { DT_REG_KEY: subKey, DT_REG_NAME: name });
}

function readRunCommand(name) {
  try {
    return readHkcuValueStrict(RUN_SUBKEY, name).value.trim();
  } catch {
    return '';
  }
}

function ownsRunCommand(command) {
  const executable = command.match(/^"([^"]+)"|^(.+?\.exe)(?:\s|$)/i);
  const target = normalizePath(executable?.[1] || executable?.[2]);
  return ['DT-Fingerprint-Browser.exe', 'DT - 指纹浏览器.exe',
    'runtime/electron.exe', 'runtime/cores/electron/electron.exe'].some(name =>
    target === normalizePath(path.join(ROOT_DIR, name)));
}

function getAutoStart(app) {
  if (process.platform === 'win32') {
    const command = ['DTFingerprintBrowser', 'electron.app.Electron'].map(readRunCommand).find(ownsRunCommand);
    return { enabled: Boolean(command), silent: /--(?:minimized|hidden)\b/i.test(command || '') };
  }
  const settings = store.getSettings();
  const login = app?.getLoginItemSettings?.();
  return { enabled: login?.openAtLogin ?? Boolean(settings.autoStart), silent: Boolean(settings.autoStartSilent) };
}

function setAutoStart(app, enabled, silent = false) {
  const targetExe = [path.join(ROOT_DIR, 'DT-Fingerprint-Browser.exe'), path.join(ROOT_DIR, 'DT - 指纹浏览器.exe')]
    .find(file => fs.existsSync(file));
  const isEnabled = Boolean(enabled);
  const isSilent = Boolean(silent);
  return store.withStoreWrite(() => {
    if (process.platform === 'win32') {
      if (isEnabled) {
        if (!targetExe) throw new Error('找不到 DT 指纹浏览器启动程序。');
        const command = '"' + targetExe + '"' + (isSilent ? ' --minimized' : '');
        writeHkcuValue(RUN_SUBKEY, 'DTFingerprintBrowser', command, 'String');
      }
      const values = isEnabled ? ['electron.app.Electron'] : ['DTFingerprintBrowser', 'electron.app.Electron'];
      for (const value of values) {
        if (ownsRunCommand(readRunCommand(value))) {
          deleteHkcuValue(RUN_SUBKEY, value);
        }
      }
    } else {
      app?.setLoginItemSettings?.({ openAtLogin: isEnabled, openAsHidden: isSilent });
    }
    store.updateSettings({ autoStart: isEnabled, autoStartSilent: isSilent });
    return { success: true, enabled: isEnabled, silent: isSilent };
  });
}

/**
 * 获取当前用户 PATH 及是否包含本项目根目录 (全 Unicode 安全读写 HKCU\Environment)
 */
function getPathStatus() {
  if (process.platform !== 'win32') {
    return { inPath: false, rootDir: ROOT_DIR, currentPath: '' };
  }

  let currentPath = '';
  try {
    currentPath = readHkcuValueStrict(ENV_SUBKEY, 'Path').value.trim();
  } catch (_) {
    currentPath = '';
  }

  const normRoot = normalizePath(ROOT_DIR);
  const segments = currentPath.split(';').map(s => s.trim()).filter(Boolean);
  const inPath = segments.some(s => normalizePath(s) === normRoot);

  return {
    inPath,
    rootDir: ROOT_DIR,
    cliPath: path.resolve(ROOT_DIR, 'DT-CLI.exe'),
    currentPath
  };
}

/**
 * 添加或移除用户环境变量 PATH / DT_BROWSER_DIR / DT_CLI_PATH
 * 使用 .NET Registry API 全 Unicode 读写，保留未展开的 %VAR% 并避免截断或中文路径乱码
 */
function setPathEnvironment(enabled) {
  if (process.platform !== 'win32') {
    throw new Error('环境变量自动配置仅支持 Windows 操作系统');
  }

  // 严格读取现有 PATH：若注册表访问失败直接抛出，绝不覆盖清空用户现有 PATH
  const existing = readHkcuValueStrict(ENV_SUBKEY, 'Path');
  const currentPath = existing.value.trim();
  const normRoot = normalizePath(ROOT_DIR);
  const segments = currentPath.split(';').map(s => s.trim()).filter(Boolean);
  const inPath = segments.some(s => normalizePath(s) === normRoot);

  let newSegments = [];
  if (enabled) {
    newSegments = inPath ? segments : [...segments, ROOT_DIR];
  } else {
    newSegments = segments.filter(s => normalizePath(s) !== normRoot);
  }

  const newPathStr = newSegments.join(';');
  const cliPath = path.resolve(ROOT_DIR, 'DT-CLI.exe');

  // 1. 核心持久化：写入 HKCU\Environment\Path (ExpandString，无 1024 字符截断且全 Unicode)
  if (newPathStr) {
    writeHkcuValue(ENV_SUBKEY, 'Path', newPathStr, 'ExpandString');
  } else if (existing.exists) {
    deleteHkcuValue(ENV_SUBKEY, 'Path');
  }

  // 2. 写入或清除辅助环境变量 DT_BROWSER_DIR 与 DT_CLI_PATH
  if (enabled) {
    writeHkcuValue(ENV_SUBKEY, 'DT_BROWSER_DIR', ROOT_DIR, 'String');
    writeHkcuValue(ENV_SUBKEY, 'DT_CLI_PATH', cliPath, 'String');
  } else {
    try { deleteHkcuValue(ENV_SUBKEY, 'DT_BROWSER_DIR'); } catch (_) {}
    try { deleteHkcuValue(ENV_SUBKEY, 'DT_CLI_PATH'); } catch (_) {}
  }

  // 3. 安全广播系统全局 WM_SETTINGCHANGE 通知（execFileSync 直传参数，避免引号转义失效）
  try {
    const psScript = `Add-Type -Namespace Win32 -Name NativeMethods -MemberDefinition '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'; $res = [UIntPtr]::Zero; [void][Win32.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, 'Environment', 2, 3000, [ref]$res);`;
    cp.execFileSync(getPowerShellExe(), ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      stdio: 'ignore',
      timeout: 4000,
      windowsHide: true
    });
  } catch (_) {}

  return { success: true, inPath: Boolean(enabled), rootDir: ROOT_DIR };
}

/**
 * 单次异步批量读取开机自启与用户 PATH 状态，避免在 Electron 主线程连续同步派生多个 PowerShell 导致设置界面卡死。
 */
async function getSystemStatusAsync(app) {
  if (process.platform !== 'win32') {
    return {
      autoStart: getAutoStart(app),
      pathStatus: getPathStatus()
    };
  }

  const script = [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    '$opt = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames',
    '$runKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:DT_RUN_KEY, $false)',
    '$runDt = ""; $runElec = ""',
    'if ($null -ne $runKey) { try {',
    '  $v1 = $runKey.GetValue("DTFingerprintBrowser", $null, $opt); if ($null -ne $v1) { $runDt = [string]$v1 }',
    '  $v2 = $runKey.GetValue("electron.app.Electron", $null, $opt); if ($null -ne $v2) { $runElec = [string]$v2 }',
    '} finally { $runKey.Dispose() } }',
    '$envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:DT_ENV_KEY, $false)',
    '$pathVal = ""',
    'if ($null -ne $envKey) { try {',
    '  $vp = $envKey.GetValue("Path", $null, $opt); if ($null -ne $vp) { $pathVal = [string]$vp }',
    '} finally { $envKey.Dispose() } }',
    '@{ runDt = $runDt; runElec = $runElec; pathVal = $pathVal } | ConvertTo-Json -Compress'
  ].join('; ');

  let runDt = '';
  let runElec = '';
  let currentPath = '';
  try {
    const out = (await runRegistryPowerShellAsync(script, {
      DT_RUN_KEY: RUN_SUBKEY,
      DT_ENV_KEY: ENV_SUBKEY
    })).trim();
    const parsed = JSON.parse(out || '{}');
    runDt = typeof parsed.runDt === 'string' ? parsed.runDt.trim() : '';
    runElec = typeof parsed.runElec === 'string' ? parsed.runElec.trim() : '';
    currentPath = typeof parsed.pathVal === 'string' ? parsed.pathVal.trim() : '';
  } catch (_) {}

  const command = [runDt, runElec].find(ownsRunCommand);
  const autoStart = {
    enabled: Boolean(command),
    silent: /--(?:minimized|hidden)\b/i.test(command || '')
  };

  const normRoot = normalizePath(ROOT_DIR);
  const segments = currentPath.split(';').map(s => s.trim()).filter(Boolean);
  const inPath = segments.some(s => normalizePath(s) === normRoot);

  return {
    autoStart,
    pathStatus: {
      inPath,
      rootDir: ROOT_DIR,
      cliPath: path.resolve(ROOT_DIR, 'DT-CLI.exe'),
      currentPath
    }
  };
}

async function getAutoStartAsync(app) {
  return (await getSystemStatusAsync(app)).autoStart;
}

async function getPathStatusAsync() {
  return (await getSystemStatusAsync(null)).pathStatus;
}

async function setAutoStartAsync(app, enabled, silent = false) {
  const targetExe = [path.join(ROOT_DIR, 'DT-Fingerprint-Browser.exe'), path.join(ROOT_DIR, 'DT - 指纹浏览器.exe')]
    .find(file => fs.existsSync(file));
  const isEnabled = Boolean(enabled);
  const isSilent = Boolean(silent);

  return store.withStoreWrite(async () => {
    if (process.platform === 'win32') {
      if (isEnabled && !targetExe) throw new Error('找不到 DT 指纹浏览器启动程序。');
      const command = isEnabled ? ('"' + targetExe + '"' + (isSilent ? ' --minimized' : '')) : '';
      const ownedTargets = ['DT-Fingerprint-Browser.exe', 'DT - 指纹浏览器.exe',
        'runtime/electron.exe', 'runtime/cores/electron/electron.exe']
        .map(name => normalizePath(path.join(ROOT_DIR, name)));

      // 单次异步 PowerShell 脚本完成读写与旧键清理，避免多次进程冷启动阻塞主线程
      const script = [
        '$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:DT_RUN_KEY)',
        'if ($null -eq $k) { throw "Cannot open HKCU Run registry key" }',
        'try {',
        '  $owned = ($env:DT_OWNED_TARGETS -split "\\|") | Where-Object { $_ }',
        '  function IsOwned($cmd) {',
        '    if (-not $cmd) { return $false }',
        '    if ($cmd -match \'^"([^"]+)"|^(.+?\\.exe)(?:\\s|$)\') {',
        '      $exe = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }',
        '      try { $norm = [System.IO.Path]::GetFullPath($exe).ToLowerInvariant().TrimEnd("\\", "/") } catch { return $false }',
        '      return $owned -contains $norm',
        '    }',
        '    return $false',
        '  }',
        '  if ($env:DT_AUTO_ENABLED -eq "1") {',
        '    $k.SetValue("DTFingerprintBrowser", $env:DT_AUTO_CMD, [Microsoft.Win32.RegistryValueKind]::String)',
        '    $vOld = $k.GetValue("electron.app.Electron", $null)',
        '    if (IsOwned ([string]$vOld)) { $k.DeleteValue("electron.app.Electron", $false) }',
        '  } else {',
        '    foreach ($name in @("DTFingerprintBrowser", "electron.app.Electron")) {',
        '      $v = $k.GetValue($name, $null)',
        '      if (IsOwned ([string]$v)) { $k.DeleteValue($name, $false) }',
        '    }',
        '  }',
        '} finally { $k.Dispose() }'
      ].join('\n');

      await runRegistryPowerShellAsync(script, {
        DT_RUN_KEY: RUN_SUBKEY,
        DT_AUTO_ENABLED: isEnabled ? '1' : '0',
        DT_AUTO_CMD: command,
        DT_OWNED_TARGETS: ownedTargets.join('|')
      });
    } else {
      app?.setLoginItemSettings?.({ openAtLogin: isEnabled, openAsHidden: isSilent });
    }
    store.updateSettings({ autoStart: isEnabled, autoStartSilent: isSilent });
    return { success: true, enabled: isEnabled, silent: isSilent };
  });
}

async function setPathEnvironmentAsync(enabled) {
  if (process.platform !== 'win32') {
    throw new Error('环境变量自动配置仅支持 Windows 操作系统');
  }

  const isEnabled = Boolean(enabled);
  const cliPath = path.resolve(ROOT_DIR, 'DT-CLI.exe');
  const normRoot = normalizePath(ROOT_DIR);

  // 单次异步 PowerShell 脚本：严格读取现有 PATH -> 更新 HKCU\Environment -> 广播 WM_SETTINGCHANGE
  const script = [
    '$opt = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames',
    '$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($env:DT_ENV_KEY)',
    'if ($null -eq $k) { throw "Cannot open HKCU Environment registry key" }',
    'try {',
    '  $raw = $k.GetValue("Path", $null, $opt)',
    '  $exists = ($null -ne $raw)',
    '  $cur = if ($exists) { ([string]$raw).Trim() } else { "" }',
    '  $normRoot = $env:DT_NORM_ROOT',
    '  $segs = @()',
    '  if ($cur) { foreach ($s in ($cur -split ";")) { $t = $s.Trim(); if ($t) { $segs += $t } } }',
    '  function NormSeg($p) { try { [System.IO.Path]::GetFullPath($p).ToLowerInvariant().TrimEnd("\\", "/") } catch { $p.ToLowerInvariant().TrimEnd("\\", "/") } }',
    '  $has = $false',
    '  foreach ($s in $segs) { if ((NormSeg $s) -eq $normRoot) { $has = $true; break } }',
    '  $next = @()',
    '  if ($env:DT_PATH_ENABLED -eq "1") {',
    '    $next = if ($has) { $segs } else { $segs + @($env:DT_ROOT_DIR) }',
    '  } else {',
    '    foreach ($s in $segs) { if ((NormSeg $s) -ne $normRoot) { $next += $s } }',
    '  }',
    '  $joined = $next -join ";"',
    '  if ($joined) {',
    '    $k.SetValue("Path", $joined, [Microsoft.Win32.RegistryValueKind]::ExpandString)',
    '  } elseif ($exists) {',
    '    $k.DeleteValue("Path", $false)',
    '  }',
    '  if ($env:DT_PATH_ENABLED -eq "1") {',
    '    $k.SetValue("DT_BROWSER_DIR", $env:DT_ROOT_DIR, [Microsoft.Win32.RegistryValueKind]::String)',
    '    $k.SetValue("DT_CLI_PATH", $env:DT_CLI_PATH, [Microsoft.Win32.RegistryValueKind]::String)',
    '  } else {',
    '    $k.DeleteValue("DT_BROWSER_DIR", $false)',
    '    $k.DeleteValue("DT_CLI_PATH", $false)',
    '  }',
    '} finally { $k.Dispose() }',
    'try {',
    '  Add-Type -Namespace Win32 -Name NativeMethods -MemberDefinition \'[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);\';',
    '  $res = [UIntPtr]::Zero;',
    '  [void][Win32.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 2, 3000, [ref]$res);',
    '} catch {}'
  ].join('\n');

  await runRegistryPowerShellAsync(script, {
    DT_ENV_KEY: ENV_SUBKEY,
    DT_PATH_ENABLED: isEnabled ? '1' : '0',
    DT_ROOT_DIR: ROOT_DIR,
    DT_NORM_ROOT: normRoot,
    DT_CLI_PATH: cliPath
  }, { timeout: 12000 });

  return { success: true, inPath: isEnabled, rootDir: ROOT_DIR };
}

module.exports = {
  ROOT_DIR,
  getAutoStart,
  setAutoStart,
  getPathStatus,
  setPathEnvironment,
  getSystemStatusAsync,
  getAutoStartAsync,
  getPathStatusAsync,
  setAutoStartAsync,
  setPathEnvironmentAsync
};

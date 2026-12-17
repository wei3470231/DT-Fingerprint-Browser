#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const store = require('./src/manager/store');
const { browserCoreName } = require('./src/shared/browser-core');
const processManager = require('./src/manager/process-manager');
const { ensureCore, installedChromiumVersion } = require('./scripts/runtime-path');
const { effectiveUserAgent } = require('./src/shared/user-agent');
const { chromiumSeed } = require('./src/shared/chromium-seed');

const KNOWN_COMMANDS = new Set([
  'list', 'start', 'open', 'stop', 'close', 'status',
  'get', 'info', 'update', 'edit',
  'random-fp', 'set-proxy', 'set-rotating', 'set-rotating-proxy', 'set-dialogs', 'set-ext', 'test-proxy',
  'create', 'clone', 'delete', 'clear-cache', 'clean-cache',
  'group', 'set-group',
  'bookmark', 'bookmarks',
  'font', 'fonts',
  'theme', 'themes',
  'settings', 'setting',
  'batch-set-group', 'batch-delete', 'batch-random-fp',
  'cdp-url',
  'env', 'autostart',
  'compile', 'build-exe',
  'gui', 'start-gui', 'manager',
  'help', '--help', '-h'
]);

function printUsage() {
  console.log(`
================================================================================
   DT - 指纹浏览器：企业级控制台与自动化命令行管理工具 (DT-FP CLI)
================================================================================

常用管理命令 (支持 --json 结构化输出供自动化脚本解析):
  [环境启动与控制]
    dt-cli start --name "环境名" [--url 网址] [--headless] [--rotating-file 文件] [--rotating-rules 规则] [--block-dialogs] [--json] 启动浏览器并等待CDP就绪
    dt-cli start --id "env-xxxx" [--core electron|chromium] [--url 网址] [--json] 按已保存内核启动，--core 仅覆盖本次启动
    dt-cli start --group "分组名" [--headless] [--json]             批量启动指定分组下的所有环境
    dt-cli start --names "A,B,C" [--headless] [--json]              批量启动指定名称或ID的环境
    dt-cli stop --name "环境名" [--json]                            停止指定浏览器环境
    dt-cli stop --group "分组名" [--json]                           停止指定业务分组下的所有环境
    dt-cli stop --all [--json]                                      一键停止全部正在运行的环境
    dt-cli status --name "环境名" [--json]                          查询环境运行状态、PID及CDP地址
    dt-cli cdp-url --name "环境名" [--ws|--http|--port]             查询已运行且开启 CDP 的环境地址

  [环境配置与 CRUD]
    dt-cli list [--group 组名] [--search 关键词] [--running] [--json] 列出环境配置及其实时运行状态
    dt-cli get --name "环境名" [--json]                             查看环境完整配置与指纹详情 (别名: info)
    dt-cli create --name "新环境" [--core electron|chromium] [--group 组名] [--proxy 代理] [--proxy-scope all|rules] [--proxy-rules 规则] [--proxy-bypass "域名;域名"] [--rotating-file 文件.txt] [--rotating-rules 规则] [--block-dialogs] [--port 9222] [--url 网址] [--ext 插件] [--lang en-US] 创建新环境
    dt-cli update --name "环境名" [--new-name 新名] [--url 网址] [--group 组] [--port 端口] [--proxy 代理] [--proxy-scope 范围] [--proxy-rules 规则] [--proxy-bypass "白名单"] [--rotating-file 文件] [--rotating-rules 规则] [--clear-rotating] [--block-dialogs] [--no-block-dialogs] [--ext 插件] 修改环境配置
    dt-cli clone --name "已有环境" [--new-name "新名"] [--json]     快速克隆环境 (继承设置并分配新端口与新指纹)
    dt-cli delete --name "环境名" [--json]                          删除环境配置
    dt-cli clear-cache [--name "环境名"|--group 组|--names A,B|--all] [--json] 深度清理环境用户缓存数据 (Cookies/Cache/LevelDB)

  [指纹与代理专项控制]
    dt-cli random-fp --name "环境名" [--json]                       随机重置硬件指纹 (运行中的 Electron 热加载，Chromium 自动重启)
    dt-cli set-proxy --name "环境名" --proxy "代理串" [--scope all|rules] [--rules 规则] [--bypass "白名单"] [--json] 设置代理
    dt-cli set-proxy --name "环境名" --clear [--json]               清除代理 (切换为直连模式)
    dt-cli set-rotating --name "环境名" --file "代理.txt" --rules "域名1;域名2" [--mode random|round-robin] [--json] 配置目标多域名动态轮换代理池 (每次连接必换IP)
    dt-cli set-rotating --name "环境名" --clear [--json]            清除动态轮换代理池
    dt-cli set-dialogs --name "环境名" [--block|--allow] [--json]    开启或关闭屏蔽网页弹窗 (window.alert/confirm)
    dt-cli test-proxy --proxy "代理串" [--json]                     独立测试代理服务器连通性与网络延迟
    dt-cli test-proxy --name "环境名" [--json]                      测试已配置环境的代理连通性
    dt-cli set-ext --name "环境名" --ext "插件路径" [--json]        设置加载扩展插件 (支持多路径分号分割)
    修改 Chromium 代理前，请先停止该环境。

  [分组管理与批量操作]
    dt-cli group list [--json]                                      列出所有分组及各组环境统计
    dt-cli group add --name "分组名" [--json]                       新建业务分类分组
    dt-cli group delete --name "旧分组" [--json]                    删除分组 (安全防丢保护：自动归入默认分组)
    dt-cli group rename --name "A" --new-name "B" [--json]          重命名分组
    dt-cli set-group --name "环境名" --group "目标组" [--json]      移动环境至目标分组
    dt-cli batch-set-group --names "A,B,C" --group "组名" [--json]  批量移动环境至指定分组
    dt-cli batch-delete --names "A,B,C" [--json]                    批量删除多个环境 (安全跳过运行中环境)
    dt-cli batch-random-fp [--group 组名|--all|--names A,B] [--json] 批量重置多个环境的硬件指纹

  [书签/收藏夹管理 (横向收藏栏联动)]
    dt-cli bookmark list [--json]                                   查看当前浏览器横向书签列表
    dt-cli bookmark add --title "标题" --url "网址" [--json]        添加新网页书签至收藏夹
    dt-cli bookmark delete --id "bm-xxx" [--json]                   按ID或网址删除书签
    dt-cli bookmark clear [--json]                                  清空所有书签

  [字体与主题外观管理]
    dt-cli font list [--json]                                       列出 Fonts/ 目录中所有内置与本地字体
    dt-cli font status [--json]                                     查看当前系统界面所应用的字体
    dt-cli font set --name "字体文件名/family" [--json]             切换全局统一界面字体 (支持本地扩展)
    dt-cli theme list [--json]                                      列出全部 16 款主题皮肤配色代号
    dt-cli theme status [--json]                                    查看当前管理器与浏览器默认皮肤
    dt-cli theme set --browser "themeKey" [--manager "key"] [--json] 更改浏览器或管理器的默认主题外观

  [系统设置与构建工具]
    dt-cli settings [get] [--json]                                  查看系统全局配置信息
    dt-cli settings set [--browser-theme 皮肤] [--font 字体] [--json] 修改全局配置
    dt-cli env [--add] [--remove] [--status] [--json]               配置当前目录至系统用户 PATH 环境变量
    dt-cli autostart [--enable] [--disable] [--silent] [--json]     设置 Windows 开机自动启动与静默托盘
    dt-cli gui [--minimized]                                        启动可视化桌面管理器 (可选静默托盘模式)
    node cli.js compile [--json]                                    在源码目录编译原生启动器 (需要 .NET Framework csc.exe)

  [旧版直通模式 (Electron)]
    dt-cli --version                                                输出兼容版本字符串
    dt-cli --remote-debugging-port=9222 [URL]                       启动独立 Electron 实例，可通过 CDP 连接
    dt-cli https://example.com                                      通过 Electron 直通实例打开网页
`);
}

function proxyConfigFromOption(raw, { scope, rules, bypass }) {
  const proxy = store.parseAndBuildProxyConfig(raw);
  if (!proxy.enabled) throw new Error('代理地址无效。请提供有效代理，或明确清除代理以切换为直连。');
  if (!scope && rules === undefined && bypass === undefined) return raw;
  proxy.rawString = '';
  if (scope) proxy.scope = scope;
  if (rules !== undefined) proxy.rules = rules;
  if (bypass !== undefined) proxy.bypass = bypass;
  return proxy;
}

function comparableProxy(value) {
  const { rawString, ...proxy } = store.parseAndBuildProxyConfig(value);
  return proxy.enabled ? proxy : { enabled: false };
}

function comparableRotatingProxy(value) {
  if (!value?.enabled) return { enabled: false };
  return { enabled: true, filePath: value.filePath || '', rules: value.rules || '', mode: value.mode || 'random' };
}

function requireStoppedChromiumForProxyChanges(env, updates, isJson) {
  if (updates.proxy === undefined && updates.rotatingProxy === undefined) return;
  if (processManager.getRunningStatus()[env.id]?.core !== 'chromium') return;

  const proxyChanged = updates.proxy !== undefined &&
    !isDeepStrictEqual(comparableProxy(env.proxy), comparableProxy(updates.proxy));
  const rotatingChanged = updates.rotatingProxy !== undefined &&
    !isDeepStrictEqual(comparableRotatingProxy(env.rotatingProxy), comparableRotatingProxy(updates.rotatingProxy));
  if (!proxyChanged && !rotatingChanged) return;

  const message = '请先停止 Chromium 环境，再修改代理配置。';
  if (isJson) console.log(JSON.stringify({ code: 1, success: false, message }));
  else console.error(`❌ ${message}`);
  process.exit(1);
}

const BOOLEAN_FLAGS = new Set([
  'json', 'running', 'stopped', 'headless', 'all',
  'clear', 'clear-proxy', 'clear-rotating', 'clear-ext',
  'block', 'allow', 'block-dialogs', 'no-block-dialogs', 'allow-dialogs',
  'no-port', 'disable-port',
  'ws', 'http',
  'add', 'delete', 'del', 'remove', 'rename', 'list', 'set', 'status',
  'enable', 'on', 'disable', 'off',
  'silent', 'minimized', 'hidden', 'gui', 'autostart',
  'version', 'product-version', 'help'
]);

const VALUE_FLAGS = new Set([
  'name', 'id', 'new-name', 'group', 'search', 'url', 'core',
  'proxy', 'proxy-scope', 'proxy-rules', 'proxy-bypass', 'scope', 'rules', 'rule', 'bypass',
  'file', 'path', 'rotating-file', 'rotating-proxy-file', 'rot-file',
  'rotating-rules', 'rotating-proxy-rules', 'rot-rules', 'rotating-mode', 'mode',
  'ext', 'extensions', 'lang', 'timezone', 'notes', 'names', 'ids', 'targets',
  'title', 'browser', 'manager', 'key', 'browser-theme', 'manager-theme', 'font',
  'args', 'custom-ua', 'ua'
]);

function isBooleanFlag(key, command) {
  if (key === 'port') return command === 'cdp-url';
  return BOOLEAN_FLAGS.has(key);
}

function isValueFlag(key, command) {
  if (key === 'port') return command !== 'cdp-url';
  return VALUE_FLAGS.has(key);
}

function parseBoolString(val) {
  const lowered = String(val).trim().toLowerCase();
  if (lowered === 'false' || lowered === '0' || lowered === 'no' || lowered === 'off') return false;
  return true;
}

function parseArgs() {
  const rawArgs = process.argv.slice(2);
  const command = rawArgs[0];
  const options = {};
  const positional = [];
  const missingValueFlags = [];

  for (let i = 1; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === '--') {
      positional.push(...rawArgs.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const body = arg.slice(2);
      const eqIdx = body.indexOf('=');
      if (eqIdx !== -1) {
        const key = body.slice(0, eqIdx);
        const val = body.slice(eqIdx + 1).replace(/^(['"])(.*)\1$/, '$2');
        options[key] = isBooleanFlag(key, command) ? parseBoolString(val) : val;
      } else {
        const key = body;
        if (isBooleanFlag(key, command)) {
          options[key] = true;
        } else if (isValueFlag(key, command)) {
          const next = rawArgs[i + 1];
          const nextIsAnotherFlag = next !== undefined && next.startsWith('--') &&
            (key !== 'args' || isBooleanFlag(next.slice(2).split('=')[0], command) || isValueFlag(next.slice(2).split('=')[0], command));
          if (next === undefined || nextIsAnotherFlag) {
            missingValueFlags.push(key);
          } else {
            options[key] = next;
            i++;
          }
        } else {
          const next = rawArgs[i + 1];
          if (next !== undefined && !next.startsWith('--')) {
            options[key] = next;
            i++;
          } else {
            options[key] = true;
          }
        }
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      options[arg.slice(1)] = true;
    } else {
      positional.push(arg);
    }
  }
  return { rawArgs, command, options, positional, missingValueFlags };
}

function settingsForCli(settings) {
  const { cloudSync, ...rest } = settings;
  if (!cloudSync) return rest;
  return { ...rest, cloudSync: { address: cloudSync.address || '', hasKey: Boolean(cloudSync.key) } };
}

async function main() {
  const { rawArgs, command, options, positional, missingValueFlags } = parseArgs();

  // 1. Chrome 兼容版本探测 (供 Selenium / Chromedriver / Playwright 检测，不劫持已知子命令参数)
  if (!KNOWN_COMMANDS.has(command)) {
    if (rawArgs.includes('--version') || rawArgs.includes('-v') || rawArgs.includes('-V')) {
      console.log('Google Chrome 152.0.7977.130');
      return;
    }
    if (rawArgs.includes('--product-version')) {
      console.log('152.0.7977.130');
      return;
    }
  }

  // 2. 帮助提示
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    printUsage();
    return;
  }

  // 2.5 管理器 GUI 启动分支 (显式请求启动图形界面)
  if (['gui', 'start-gui', 'manager'].includes(command) ||
      (!KNOWN_COMMANDS.has(command) && ['--gui', '--minimized', '--silent', '--hidden', '--autostart'].includes(command))) {
    const cp = require('node:child_process');
    const isAsar = __filename.match(/^(.+?[/\\]app\.asar)(?:[/\\]|$)/i);
    const envVars = { ...process.env };
    delete envVars.ELECTRON_RUN_AS_NODE;

    const guiEntry = isAsar?.[1] || path.resolve(__dirname, 'src/gui/main.js');
    const mappedArgs = rawArgs.map(arg => (arg === '--silent' ? '--minimized' : arg));
    const guiArgs = [guiEntry, ...mappedArgs];
    const child = cp.spawn(await ensureCore('electron'), guiArgs, {
      detached: true,
      stdio: 'ignore',
      env: envVars
    });
    child.unref();
    console.log('已启动 DT - 指纹浏览器图形管理器');
    return;
  }

  // 3. Chrome 原生调用直通模式 (Direct Chrome Invocation Mode)
  // 严格要求：仅当外部自动化框架 (Playwright, Puppeteer, Selenium) 显式传递浏览器参数或 URL 时才启动直通浏览器
  const isDirectChromeInvocation = rawArgs.some(a => 
    a.startsWith('--remote-debugging-port') || 
    a.startsWith('--remote-debugging-pipe') || 
    a.startsWith('--user-data-dir') || 
    a.startsWith('--headless') || 
    a === '--browser-mode' ||
    a.startsWith('--browser-mode=') ||
    /^https?:\/\//i.test(a) ||
    /^file:\/\//i.test(a) ||
    a === 'about:blank'
  );

  if (!KNOWN_COMMANDS.has(command)) {
    if (isDirectChromeInvocation) {
      const cp = require('node:child_process');
      const browserEntry = path.resolve(__dirname, 'src/browser/main.js');
      const envVars = { ...process.env };
      delete envVars.ELECTRON_RUN_AS_NODE;

      const child = cp.spawn(await ensureCore('electron'), [browserEntry, '--browser-mode', ...rawArgs], {
        stdio: 'inherit',
        env: envVars
      });
      child.on('exit', (code) => process.exit(code ?? 0));
      return;
    }

    console.error(`未知命令或参数: "${command}"\n输入 "dt-cli --help" 查看完整帮助说明。`);
    process.exit(1);
    return;
  }

  const nameOrId = options.name || options.id;
  const isJson = Boolean(options.json);
  if (missingValueFlags.length > 0) {
    const msg = `参数 --${missingValueFlags[0]} 缺少有效取值`;
    if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
    else console.error(`【错误】${msg}`);
    process.exit(1);
  }
  await store.withStoreWrite(store.loadAll);

  switch (command) {
    case 'list': {
      let list = store.loadAll();
      if (options.group) {
        list = list.filter(env => (env.group || '默认分组') === options.group);
      }
      if (options.search) {
        const kw = String(options.search).toLowerCase();
        list = list.filter(env => 
          env.name.toLowerCase().includes(kw) || 
          env.id.toLowerCase().includes(kw) || 
          (env.url && env.url.toLowerCase().includes(kw)) || 
          (env.notes && env.notes.toLowerCase().includes(kw)) ||
          (env.proxy?.host && env.proxy.host.toLowerCase().includes(kw))
        );
      }
      const statusMap = processManager.getRunningStatus();
      if (options.running) {
        list = list.filter(env => Boolean(statusMap[env.id]));
      } else if (options.stopped) {
        list = list.filter(env => !statusMap[env.id]);
      }

      if (isJson) {
        const data = list.map(env => ({
          ...env,
          group: env.group || '默认分组',
          running: Boolean(statusMap[env.id]),
          runningInfo: statusMap[env.id] || null
        }));
        console.log(JSON.stringify({ code: 0, success: true, count: data.length, data }, null, 2));
        return;
      }

      console.log(`\n==== DT - 指纹环境列表 (共 ${list.length} 个${options.group ? `，筛选分组: ${options.group}` : ''}${options.search ? `，搜索: "${options.search}"` : ''}${options.running ? '，仅运行中' : ''}${options.stopped ? '，仅已停止' : ''}) ====`);
      list.forEach((env, index) => {
        const running = statusMap[env.id];
        const statusStr = running ? `🟢 运行中 [PID: ${running.pid} | CDP端口: ${running.port || '无'}]` : '⚪ 已停止';
        const fp = env.fp || {};
        const runtimeCore = running?.core || env.browserCore;
        const hwStr = runtimeCore === 'chromium'
          ? `${fp.navigator?.hardwareConcurrency > 0 ? fp.navigator.hardwareConcurrency + '核（已应用）' : '使用内核默认 CPU 核心数'}；内存/显卡/分辨率由 Chromium 内核决定`
          : `${fp.navigator?.hardwareConcurrency || '?'}核 / ${fp.navigator?.deviceMemory || '?'}G / ${fp.webgl?.renderer ? fp.webgl.renderer.slice(0, 30) + '...' : '默认显卡'}`;
        const proxyStr = env.proxy?.enabled ? `${env.proxy.type.toUpperCase()}://${env.proxy.host}:${env.proxy.port}` : '直连';
        const rotStr = env.rotatingProxy?.enabled ? ` | ⚡动态代理池: ${env.rotatingProxy.rules}` : '';
        const dialogStr = env.blockDialogs ? ' | 🛡️屏蔽弹窗' : '';

        console.log(`\n[${index + 1}] ${env.name} (ID: ${env.id}) [分组: ${env.group || '默认分组'}]`);
        console.log(`    内核: ${browserCoreName(env.browserCore)} | 状态: ${statusStr}`);
        console.log(`    调试端口: ${env.remotePortEnabled ? env.remotePort : '关闭'} | 语言: ${env.language}`);
        console.log(`    硬件指纹: ${hwStr}`);
        console.log(`    代理: ${proxyStr}${rotStr}${dialogStr}`);
        console.log(`    插件: ${env.extensions || '未配置'}`);
        console.log(`    目标网址: ${env.url}`);
        console.log(`    数据目录: ${env.userDataDir}`);
      });
      console.log('\n');
      break;
    }

    case 'info':
    case 'get': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定环境';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      const env = store.getEnvironment(nameOrId);
      if (!env) {
        const msg = `未找到环境: ${nameOrId}`;
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`❌ ${msg}`);
        process.exit(1);
      }
      const statusMap = processManager.getRunningStatus();
      const runningInfo = statusMap[env.id] || null;

      if (isJson) {
        console.log(JSON.stringify({
          code: 0,
          success: true,
          data: {
            ...env,
            running: Boolean(runningInfo),
            runningInfo
          }
        }, null, 2));
        return;
      }

      console.log(`\n==== 环境详细信息: "${env.name}" (ID: ${env.id}) ====`);
      console.log(`  所属分组: ${env.group || '默认分组'}`);
      console.log(`  环境内核: ${browserCoreName(env.browserCore)}`);
      console.log(`  运行状态: ${runningInfo ? `🟢 运行中 [PID: ${runningInfo.pid} | CDP端口: ${runningInfo.port || '无'}]` : '⚪ 已停止'}`);
      console.log(`  调试端口: ${env.remotePortEnabled ? env.remotePort : '关闭'}`);
      console.log(`  目标网址: ${env.url}`);
      console.log(`  语言/时区: ${env.language} / ${env.timezone || '默认'}`);
      console.log(`  备注说明: ${env.notes || '(无)'}`);
      const proxyStr = env.proxy?.enabled ? `${env.proxy.type.toUpperCase()}://${env.proxy.host}:${env.proxy.port} (范围: ${env.proxy.scope === 'rules' ? '指定URL' : '全局'})` : '直连 (未启用)';
      console.log(`  代理设置: ${proxyStr}`);
      const rot = env.rotatingProxy;
      if (rot && rot.enabled) {
        console.log(`  动态代理池: ⚡开启 [文件: ${rot.filePath}] [规则: ${rot.rules || '*'}] [模式: ${rot.mode || 'random'}]`);
      }
      if (env.blockDialogs) {
        console.log(`  弹窗拦截: 🛡️已启用 (静默阻止 window.alert / window.confirm)`);
      }
      console.log(`  扩展插件: ${env.extensions || '未配置'}`);
      console.log(`  数据目录: ${env.userDataDir}`);
      if (env.customArgs) console.log(`  自定义开关: ${env.customArgs}`);
      const fp = env.fp || {};
      const isChromium = (runningInfo?.core || env.browserCore) === 'chromium';
      console.log(`  指纹种子: ${isChromium ? (chromiumSeed(fp) ?? '-') : (fp.seed || '-')}`);
      console.log(`  操作系统/UA: ${effectiveUserAgent(env, isChromium ? installedChromiumVersion() : process.versions.chrome) || '-'}`);
      console.log(`  CPU核心: ${isChromium
        ? (fp.navigator?.hardwareConcurrency > 0 ? `${fp.navigator.hardwareConcurrency}核（已应用）` : '使用内核默认值')
        : `${fp.navigator?.hardwareConcurrency || '?'}核`}`);
      if (isChromium) {
        console.log('  内存/显卡/屏幕: 由 Chromium 内核决定');
      } else {
        console.log(`  内存: ${fp.navigator?.deviceMemory || '?'}G`);
        console.log(`  显卡渲染器: ${fp.webgl?.renderer || '-'}`);
        console.log(`  屏幕分辨率: ${fp.screen ? `${fp.screen.width}x${fp.screen.height}` : '-'}`);
      }
      console.log(`  创建时间: ${env.createdAt || '-'}`);
      console.log(`  更新时间: ${env.updatedAt || '-'}\n`);
      break;
    }

    case 'open':
    case 'start': {
      const rotFile = options['rotating-file'] || options['rotating-proxy-file'] || options.file;
      const rotRules = options['rotating-rules'] || options['rotating-proxy-rules'] || options.rules;
      const rotMode = options['rotating-mode'] || options.mode;
      const blockDialogs = options['block-dialogs'] ? true : (options['no-block-dialogs'] ? false : undefined);

      const commonLaunchOpts = {
        core: options.core,
        url: options.url || undefined,
        headless: Boolean(options.headless),
        rotatingFile: rotFile ? (path.isAbsolute(rotFile) ? rotFile : path.resolve(process.cwd(), rotFile)) : undefined,
        rotatingRules: rotRules || undefined,
        rotatingMode: rotMode || undefined,
        blockDialogs,
        args: options.args || undefined
      };

      if (options.group) {
        const allEnvs = store.loadAll().filter(e => (e.group || '默认分组') === options.group);
        const results = [];
        for (const e of allEnvs) {
          try {
            const r = await processManager.launch(e.id, commonLaunchOpts);
            results.push({ name: e.name, id: e.id, success: true, pid: r.pid, port: r.port });
          } catch (err) {
            results.push({ name: e.name, id: e.id, success: false, error: err.message });
          }
        }
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `已启动分组 "${options.group}" 下的环境`, count: results.filter(r => r.success).length, data: results }, null, 2));
        } else {
          console.log(`🚀 已启动分组 "${options.group}" 下 ${results.filter(r => r.success).length} 个环境`);
        }
        return;
      }

      if (options.names || options.ids) {
        const raw = options.names || options.ids;
        const list = String(raw).split(',').map(s => s.trim()).filter(Boolean);
        const allEnvs = store.loadAll().filter(e => list.includes(e.id) || list.includes(e.name));
        const results = [];
        for (const e of allEnvs) {
          try {
            const r = await processManager.launch(e.id, commonLaunchOpts);
            results.push({ name: e.name, id: e.id, success: true, pid: r.pid, port: r.port });
          } catch (err) {
            results.push({ name: e.name, id: e.id, success: false, error: err.message });
          }
        }
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `批量启动完成`, count: results.filter(r => r.success).length, data: results }, null, 2));
        } else {
          console.log(`🚀 批量启动完成：成功启动 ${results.filter(r => r.success).length} 个环境`);
        }
        return;
      }

      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定要启动的环境，或使用 --group 批量启动指定分组，或使用 --names 批量启动多个环境';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      try {
        const res = await processManager.launch(nameOrId, commonLaunchOpts);

        if (isJson) {
          console.log(JSON.stringify({
            code: 0,
            success: true,
            data: {
              id: res.env.id,
              name: res.env.name,
              pid: res.pid,
              core: res.core,
              port: res.port,
              http: res.http,
              ws: res.ws,
              alreadyRunning: Boolean(res.alreadyRunning)
            }
          }, null, 2));
        } else {
          console.log(`✅ ${res.message} (PID: ${res.pid})`);
          if (res.port) {
            console.log(`🔗 远程调试端口 (CDP): http://127.0.0.1:${res.port}`);
          }
          if (res.ws) {
            console.log(`🚀 WebSocket 调试地址: ${res.ws}`);
          }
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 启动失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'close':
    case 'stop': {
      if (options.all) {
        const res = await processManager.stopAll();
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `已停止全部 ${res.count} 个运行中的环境`, count: res.count }));
        } else {
          console.log(`⏹️ 已停止全部 ${res.count} 个运行中的环境`);
        }
        return;
      }

      if (options.group) {
        const allEnvs = store.loadAll().filter(e => (e.group || '默认分组') === options.group);
        let stopped = 0;
        const errors = [];
        for (const e of allEnvs) {
          if (processManager.isRunning(e.id)) {
            try {
              await processManager.stop(e.id);
              stopped++;
            } catch (err) {
              errors.push({ id: e.id, name: e.name, error: err.message });
            }
          }
        }
        const ok = errors.length === 0;
        if (isJson) console.log(JSON.stringify({ code: ok ? 0 : 1, success: ok, message: `已停止分组 "${options.group}" 下 ${stopped} 个环境`, count: stopped, errors }));
        else console.log(`⏹️ 已停止分组 "${options.group}" 下 ${stopped} 个运行中的环境${errors.length ? ` (失败 ${errors.length} 个)` : ''}`);
        if (!ok) process.exit(1);
        return;
      }

      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定要停止的环境，或使用 --all 停止所有，或使用 --group 停止指定分组';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      try {
        const res = await processManager.stop(nameOrId);
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: res.message }));
        } else {
          console.log(`⏹️ ${res.message}`);
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 停止失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'status': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定环境';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      try {
        const env = store.getEnvironment(nameOrId);
        if (!env) throw new Error(`未找到环境: ${nameOrId}`);
        const statusMap = processManager.getRunningStatus();
        const info = statusMap[env.id] || null;

        if (isJson) {
          console.log(JSON.stringify({
            code: 0,
            success: true,
            data: {
              id: env.id,
              name: env.name,
              running: Boolean(info),
              info
            }
          }, null, 2));
        } else {
          console.log(`\n环境 "${env.name}" 运行状态:`);
          if (info) {
            console.log(`  🟢 运行中 [PID: ${info.pid}]`);
            console.log(`  🔗 CDP 端口: ${info.port || '未开启'}`);
            console.log(`  ⏱️ 启动时间: ${info.startedAt}`);
          } else {
            console.log(`  ⚪ 已停止`);
          }
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 查询失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'cdp-url': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定环境';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      const env = store.getEnvironment(nameOrId);
      if (!env) {
        const msg = `未找到环境: ${nameOrId}`;
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`❌ ${msg}`);
        process.exit(1);
      }
      const statusMap = processManager.getRunningStatus();
      const info = statusMap[env.id];
      if (!info || !info.port) {
        const msg = `环境 "${env.name}" 尚未运行或未开启 CDP 端口`;
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`❌ ${msg}`);
        process.exit(1);
      }
      if (options.port) {
        if (isJson) console.log(JSON.stringify({ code: 0, success: true, data: { port: info.port } }, null, 2));
        else console.log(info.port);
        return;
      }
      if (options.http) {
        const httpUrl = `http://127.0.0.1:${info.port}`;
        if (isJson) console.log(JSON.stringify({ code: 0, success: true, data: { http: httpUrl } }, null, 2));
        else console.log(httpUrl);
        return;
      }
      try {
        const res = await fetch(`http://127.0.0.1:${info.port}/json/version`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const ver = await res.json();
        const wsUrl = ver.webSocketDebuggerUrl;
        if (options.ws && !wsUrl) {
          throw new Error('未获取到 WebSocket 调试地址');
        }
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, data: { port: info.port, http: `http://127.0.0.1:${info.port}`, ws: wsUrl || null } }, null, 2));
        } else {
          console.log(wsUrl || `http://127.0.0.1:${info.port}`);
        }
      } catch (err) {
        if (options.ws) {
          const msg = `获取 WebSocket 调试地址失败: ${err.message}`;
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`❌ ${msg}`);
          process.exit(1);
        }
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, data: { port: info.port, http: `http://127.0.0.1:${info.port}`, ws: null } }, null, 2));
        } else {
          console.log(`http://127.0.0.1:${info.port}`);
        }
      }
      break;
    }

    case 'random-fp': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定要修改指纹的环境';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      try {
        const env = store.getEnvironment(nameOrId);
        if (!env) throw new Error(`未找到环境: ${nameOrId}`);
        const { env: updated, core: runtimeCore, hotReloaded, restarted } = await processManager.randomizeEnvironment(env.id, options.timezone);

        if (isJson) {
          console.log(JSON.stringify({
            code: 0,
            success: true,
            data: {
              id: updated.id,
              name: updated.name,
              seed: updated.fp.seed,
              ...(runtimeCore === 'chromium' ? { chromiumSeed: chromiumSeed(updated.fp) } : {}),
              hotReloaded,
              restarted,
              fp: updated.fp
            }
          }, null, 2));
        } else {
          console.log(`🎲 已成功为 "${updated.name}" 随机重置指纹！`);
          if (runtimeCore === 'chromium') {
            console.log(`   Chromium Seed: ${chromiumSeed(updated.fp)}`);
            console.log(`   UA: ${effectiveUserAgent(updated, installedChromiumVersion())}`);
            console.log(`   CPU核心: ${updated.fp.navigator?.hardwareConcurrency > 0 ? updated.fp.navigator.hardwareConcurrency + '核（已应用）' : '使用内核默认值'}`);
            console.log('   内存/显卡/屏幕: 由 Chromium 内核决定');
          } else {
            console.log(`   新 Seed: ${updated.fp.seed}`);
            console.log(`   CPU核心: ${updated.fp.navigator.hardwareConcurrency} | 内存: ${updated.fp.navigator.deviceMemory}G`);
            console.log(`   显卡: ${updated.fp.webgl.renderer}`);
            console.log(`   分辨率: ${updated.fp.screen.width}x${updated.fp.screen.height}`);
          }
          if (hotReloaded) {
            console.log('⚡ 该窗口当前处于运行中，新指纹将在 1 秒内自动热生效并刷新页面！');
          }
          if (restarted) console.log('Chromium 窗口已重新启动并加载新指纹。');
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 修改指纹失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'batch-random-fp': {
      let targetEnvs = [];
      const allEnvs = store.loadAll();
      if (options.group) {
        targetEnvs = allEnvs.filter(e => (e.group || '默认分组') === options.group);
      } else if (options.all) {
        targetEnvs = allEnvs;
      } else {
        const rawTargets = options.ids || options.names || options.targets;
        if (!rawTargets) {
          const msg = '请提供 --names 或 --ids 或 --group 或 --all 指定要重置指纹的环境';
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`【错误】${msg}`);
          process.exit(1);
        }
        const targetList = String(rawTargets).split(',').map(s => s.trim()).filter(Boolean);
        targetEnvs = allEnvs.filter(e => targetList.includes(e.id) || targetList.includes(e.name));
      }
      let count = 0;
      const errors = [];
      for (const e of targetEnvs) {
        try {
          await processManager.randomizeEnvironment(e.id);
          count++;
        } catch (err) {
          errors.push({ id: e.id, name: e.name, error: err.message });
        }
      }
      const ok = errors.length === 0;
      if (isJson) {
        console.log(JSON.stringify({ code: ok ? 0 : 1, success: ok, message: `已为 ${count} 个环境重新生成随机硬件指纹`, count, errors }));
      } else {
        console.log(`🎲 批量重置指纹完成：已为 ${count} 个环境成功生成全新随机硬件指纹${errors.length ? ` (失败 ${errors.length} 个)` : ''}！`);
      }
      if (!ok) process.exit(1);
      break;
    }

    case 'set-proxy': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定环境';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      const env = store.getEnvironment(nameOrId);
      if (!env) {
        const msg = `未找到环境: ${nameOrId}`;
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`❌ ${msg}`);
        process.exit(1);
      }

      if (options.clear || options.proxy === 'none' || options.proxy === 'direct' || options.proxy === '') {
        const updates = { proxy: null };
        requireStoppedChromiumForProxyChanges(env, updates, isJson);
        const updated = await store.withStoreWrite(() => store.updateEnvironment(env.id, updates));
        if (isJson) console.log(JSON.stringify({ code: 0, success: true, message: `已将环境 "${updated.name}" 设为直连模式`, data: updated.proxy }, null, 2));
        else console.log(`🌐 已将环境 "${updated.name}" 设为直连模式 (已关闭代理)`);
        break;
      }

      if (!options.proxy) {
        const msg = '请提供 --proxy 参数传入代理字符串，或使用 --clear 切换为直连';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      try {
        const proxy = proxyConfigFromOption(options.proxy, {
          scope: options.scope,
          rules: options.rules,
          bypass: options.bypass ?? options['proxy-bypass']
        });
        const updates = { proxy };
        requireStoppedChromiumForProxyChanges(env, updates, isJson);
        const updated = await store.withStoreWrite(() => store.updateEnvironment(env.id, updates));

        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, data: updated.proxy }, null, 2));
        } else {
          console.log(`🌐 已为 "${updated.name}" 设置代理:`);
          console.log(`   类型: ${updated.proxy.type.toUpperCase()}`);
          console.log(`   主机: ${updated.proxy.host}:${updated.proxy.port}`);
          console.log(`   账号: ${updated.proxy.username || '(无)'}`);
          console.log(`   范围: ${updated.proxy.scope === 'rules' ? '指定URL' : '全局代理'}`);
          if (updated.proxy.scope === 'rules' && updated.proxy.rules) {
            console.log(`   规则: ${updated.proxy.rules}`);
          }
          if (updated.proxy.bypass) {
            console.log(`   白名单(走本地IP): ${updated.proxy.bypass}`);
          }
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 设置代理失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'set-rotating':
    case 'set-rotating-proxy': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定环境';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      const env = store.getEnvironment(nameOrId);
      if (!env) {
        const msg = `未找到环境: ${nameOrId}`;
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`❌ ${msg}`);
        process.exit(1);
      }

      if (options.clear) {
        const updates = {
          rotatingProxy: { enabled: false, filePath: '', rules: '', mode: 'random' }
        };
        requireStoppedChromiumForProxyChanges(env, updates, isJson);
        const updated = await store.withStoreWrite(() => store.updateEnvironment(env.id, updates));
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `已关闭环境 "${updated.name}" 的动态轮换代理池`, data: updated.rotatingProxy }, null, 2));
        } else {
          console.log(`⚡ 已关闭环境 "${updated.name}" 的动态轮换代理池`);
        }
        break;
      }

      const filePathRaw = options.file || options['rotating-file'] || options.path;
      const rules = options.rules || options['rotating-rules'] || options.rule;
      const mode = options.mode || options['rotating-mode'] || 'random';

      if (!filePathRaw) {
        const msg = '请提供 --file <路径> 指定包含代理列表的本地 .txt 文件路径，或使用 --clear 关闭动态代理池';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }

      const resolvedPath = path.isAbsolute(filePathRaw) ? filePathRaw : path.resolve(process.cwd(), filePathRaw);
      const fs = require('node:fs');
      if (!fs.existsSync(resolvedPath)) {
        const msg = `指定的本地代理文档不存在: ${resolvedPath}`;
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`❌ ${msg}`);
        process.exit(1);
      }

      if (!rules) {
        const msg = '请提供 --rules <域名规则> 指定走动态代理的目标域名 (支持多域名分号分隔，例如：challenges.cloudflare.com;*.turnstile.com)';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }

      const updates = {
        rotatingProxy: {
          enabled: true,
          filePath: resolvedPath,
          rules,
          mode: mode === 'round-robin' ? 'round-robin' : 'random'
        }
      };
      requireStoppedChromiumForProxyChanges(env, updates, isJson);

      const { RotatingProxyPool } = require('./src/browser/rotating-proxy/proxy-pool');
      const pool = new RotatingProxyPool();
      const log = console.log;
      let loadRes;
      try {
        if (isJson) console.log = console.error;
        loadRes = pool.loadFromFile(resolvedPath);
      } finally {
        console.log = log;
      }
      if (!loadRes.success || pool.proxies.length === 0) {
        const msg = loadRes.error || `代理文档中未解析到有效的代理记录 (支持4种单行格式: host:port, host:port:u:p, http://u:p@host:port, socks5://u:p@host:port)`;
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`❌ ${msg}`);
        process.exit(1);
      }

      const updated = await store.withStoreWrite(() => store.updateEnvironment(env.id, updates));

      if (isJson) {
        console.log(JSON.stringify({
          code: 0,
          success: true,
          message: `已为 "${updated.name}" 配置动态轮换代理池 (共解析出 ${pool.proxies.length} 条有效代理)`,
          data: {
            ...updated.rotatingProxy,
            loadedCount: pool.proxies.length
          }
        }, null, 2));
      } else {
        console.log(`⚡ 已成功为 "${updated.name}" 配置动态轮换代理池:`);
        console.log(`   文档路径: ${updated.rotatingProxy.filePath}`);
        console.log(`   可用代理: ${pool.proxies.length} 条有效代理 (每次连接新建并随机/轮换)`);
        console.log(`   目标域名: ${updated.rotatingProxy.rules}`);
        console.log(`   抽取模式: ${updated.rotatingProxy.mode === 'round-robin' ? '按序轮询' : '任意随机'}`);
      }
      break;
    }

    case 'set-dialogs': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定环境';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      const env = store.getEnvironment(nameOrId);
      if (!env) {
        const msg = `未找到环境: ${nameOrId}`;
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`❌ ${msg}`);
        process.exit(1);
      }
      const block = options.block !== undefined ? Boolean(options.block) : (options.allow ? false : true);
      const updated = await store.withStoreWrite(() => store.updateEnvironment(env.id, { blockDialogs: block }));
      if (isJson) {
        console.log(JSON.stringify({ code: 0, success: true, data: { blockDialogs: updated.blockDialogs } }, null, 2));
      } else {
        console.log(`🛡️ 已为 "${updated.name}" ${updated.blockDialogs ? '开启' : '关闭'} 弹窗屏蔽 (window.alert/confirm)`);
      }
      break;
    }

    case 'test-proxy': {
      let proxyTarget = options.proxy;
      if (!proxyTarget && nameOrId) {
        const env = store.getEnvironment(nameOrId);
        if (env && env.proxy && env.proxy.enabled) {
          proxyTarget = env.proxy;
        } else if (env) {
          const msg = `环境 "${env.name}" 当前为直连模式，未配置代理`;
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`【提示】${msg}`);
          process.exit(1);
        }
      }
      if (!proxyTarget) {
        const msg = '请通过 --proxy 传入代理字符串，或通过 --name 指定环境测试其代理配置';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      try {
        const { parseProxyString } = require('./src/manager/proxy-parser');
        const { testProxy } = require('./src/manager/proxy-tester');
        const proxyConfig = typeof proxyTarget === 'string' ? parseProxyString(proxyTarget) : proxyTarget;
        if (!proxyConfig || !proxyConfig.host || !proxyConfig.port) {
          throw new Error('代理格式解析失败，请检查主机与端口格式');
        }
        if (!isJson) {
          console.log(`📡 正在测试代理服务器连通性 [${proxyConfig.type.toUpperCase()}://${proxyConfig.host}:${proxyConfig.port}]...`);
        }
        const result = await testProxy(proxyConfig);
        if (isJson) {
          console.log(JSON.stringify({
            code: result.success ? 0 : 1,
            success: result.success,
            latency: result.latency || null,
            message: result.message,
            proxy: {
              type: proxyConfig.type,
              host: proxyConfig.host,
              port: proxyConfig.port,
              username: proxyConfig.username || ''
            }
          }, null, 2));
        } else {
          if (result.success) {
            console.log(`✅ 代理连通成功！延迟: ${result.latency}ms`);
            console.log(`   ${result.message}`);
          } else {
            console.error(`❌ 代理连接失败: ${result.message}`);
          }
        }
        if (!result.success) process.exit(1);
      } catch (e) {
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        else console.error(`❌ 测试代理出错: ${e.message}`);
        process.exit(1);
      }
      break;
    }

    case 'set-ext': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定环境';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      const extVal = options.ext || options.extensions;
      if (!extVal && !options.clear) {
        const msg = '请提供 --ext 或 --extensions 参数传入插件路径，或使用 --clear 清空插件';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      try {
        const env = store.getEnvironment(nameOrId);
        if (!env) throw new Error(`未找到环境: ${nameOrId}`);
        const updated = await store.withStoreWrite(() => store.updateEnvironment(env.id, { extensions: options.clear ? '' : extVal }));

        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, data: { extensions: updated.extensions } }, null, 2));
        } else {
          console.log(`🧩 已为 "${updated.name}" 设置扩展插件路径:`);
          console.log(`   ${updated.extensions || '(已清空)'}`);
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 设置插件失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'create': {
      if (!options.name) {
        const msg = '请提供 --name 指定新环境名称';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      try {
        const extVal = options.ext || options.extensions;
        const portDisabled = Boolean(options['no-port'] || options['disable-port']);
        const rawProxy = options.proxy;
        const proxyConfig = rawProxy && rawProxy !== 'none' && rawProxy !== 'direct'
          ? proxyConfigFromOption(rawProxy, {
            scope: options['proxy-scope'],
            rules: options['proxy-rules'],
            bypass: options['proxy-bypass'] ?? options.bypass
          })
          : undefined;

        let rotatingProxy = undefined;
        const rotFile = options['rotating-file'] || options['rotating-proxy-file'] || options['rot-file'];
        if (rotFile) {
          const resolvedPath = path.isAbsolute(rotFile) ? rotFile : path.resolve(process.cwd(), rotFile);
          rotatingProxy = {
            enabled: true,
            filePath: resolvedPath,
            rules: options['rotating-rules'] || options['rotating-proxy-rules'] || options['rot-rules'] || '',
            mode: options['rotating-mode'] || 'random'
          };
        }
        const blockDialogs = Boolean(options['block-dialogs']);

        const created = await store.withStoreWrite(async () => store.addEnvironment({
          name: options.name,
          browserCore: options.core,
          group: options.group || '默认分组',
          notes: options.notes || undefined,
          remotePortEnabled: !portDisabled,
          remotePort: portDisabled ? null : options.port ?? await store.getNextAvailablePort(),
          url: options.url || 'dt://fingerprint-test',
          language: options.lang || 'en-US',
          timezone: options.timezone || 'America/New_York',
          proxy: proxyConfig,
          rotatingProxy,
          blockDialogs,
          extensions: extVal || undefined,
          customArgs: options.args || undefined
        }));

        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, data: created }, null, 2));
        } else {
          console.log(`✅ 成功创建新环境: "${created.name}" (ID: ${created.id}, 端口: ${created.remotePort}, 分组: ${created.group || '默认分组'})`);
          if (created.proxy && created.proxy.enabled) {
            console.log(`   代理已自动识别配置: ${created.proxy.type.toUpperCase()}://${created.proxy.host}:${created.proxy.port}`);
            if (created.proxy.scope === 'rules' && created.proxy.rules) {
              console.log(`   代理生效规则: ${created.proxy.rules}`);
            }
          }
          if (created.rotatingProxy && created.rotatingProxy.enabled) {
            console.log(`   ⚡ 动态轮换代理池: ${created.rotatingProxy.filePath} (规则: ${created.rotatingProxy.rules})`);
          }
          if (created.blockDialogs) {
            console.log(`   🛡️ 弹窗拦截: 已启用 (屏蔽 window.alert / window.confirm)`);
          }
          if (created.extensions) {
            console.log(`   扩展插件: ${created.extensions}`);
          }
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 创建失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'edit':
    case 'update': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定要修改的环境';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      try {
        const env = store.getEnvironment(nameOrId);
        if (!env) throw new Error(`未找到环境: ${nameOrId}`);

        const updates = {};
        if (options['new-name']) updates.name = options['new-name'];
        if (options.url) updates.url = options.url;
        if (options.group) updates.group = options.group;
        if (options.notes !== undefined) updates.notes = options.notes;
        if (options.lang) updates.language = options.lang;
        if (options.timezone) updates.timezone = options.timezone;
        if (options.port) {
          updates.remotePort = Number(options.port);
          updates.remotePortEnabled = true;
        }
        if (options['no-port'] || options['disable-port']) {
          updates.remotePortEnabled = false;
        }
        if (options.args !== undefined) updates.customArgs = options.args;
        if (options['clear-ext']) updates.extensions = '';
        else if (options.ext || options.extensions) updates.extensions = options.ext || options.extensions;

        const bypass = options['proxy-bypass'] ?? options.bypass;
        if (options['clear-proxy'] || options.proxy === 'none' || options.proxy === 'direct' || options.proxy === '') {
          updates.proxy = null;
        } else if (options.proxy) {
          updates.proxy = proxyConfigFromOption(options.proxy, {
            scope: options['proxy-scope'],
            rules: options['proxy-rules'],
            bypass
          });
        } else if (options['proxy-scope'] || options['proxy-rules'] !== undefined || bypass !== undefined) {
          const curProxy = env.proxy ? { ...env.proxy } : {};
          if (options['proxy-scope']) curProxy.scope = options['proxy-scope'];
          if (options['proxy-rules'] !== undefined) curProxy.rules = options['proxy-rules'];
          if (bypass !== undefined) curProxy.bypass = bypass;
          updates.proxy = curProxy;
        }

        // 动态代理池更新
        if (options['clear-rotating']) {
          updates.rotatingProxy = { enabled: false, filePath: '', rules: '', mode: 'random' };
        } else if (options['rotating-file'] || options['rotating-rules'] || options['rotating-mode']) {
          const curRot = env.rotatingProxy ? { ...env.rotatingProxy } : { enabled: true, filePath: '', rules: '', mode: 'random' };
          curRot.enabled = true;
          if (options['rotating-file']) {
            const rf = options['rotating-file'];
            curRot.filePath = path.isAbsolute(rf) ? rf : path.resolve(process.cwd(), rf);
          }
          if (options['rotating-rules']) curRot.rules = options['rotating-rules'];
          if (options['rotating-mode']) curRot.mode = options['rotating-mode'];
          updates.rotatingProxy = curRot;
        }

        // 弹窗拦截更新
        if (options['block-dialogs']) {
          updates.blockDialogs = true;
        } else if (options['no-block-dialogs'] || options['allow-dialogs']) {
          updates.blockDialogs = false;
        }

        requireStoppedChromiumForProxyChanges(env, updates, isJson);
        const updated = await store.withStoreWrite(() => store.updateEnvironment(env.id, updates));
        if (env.fp?.seed !== updated.fp?.seed || env.customUa !== updated.customUa ||
          env.language !== updated.language || env.timezone !== updated.timezone) {
          await processManager.refreshChromium(env.id);
        }
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `成功更新环境: "${updated.name}"`, data: updated }, null, 2));
        } else {
          console.log(`✅ 成功更新环境 "${updated.name}" 配置！`);
        }
      } catch (e) {
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        else console.error(`❌ 更新失败: ${e.message}`);
        process.exit(1);
      }
      break;
    }

    case 'clone': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 指定要复制的环境';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      try {
        const env = store.getEnvironment(nameOrId);
        if (!env) throw new Error(`未找到环境: ${nameOrId}`);
        const cloned = await store.withStoreWrite(() => store.cloneEnvironment(env.id, options['new-name']));

        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, data: cloned }, null, 2));
        } else {
          console.log(`📋 成功克隆环境: "${cloned.name}" (新端口: ${cloned.remotePort})`);
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 复制失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'delete': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 指定要删除的环境';
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        } else {
          console.error(`【错误】${msg}`);
        }
        process.exit(1);
      }
      try {
        const env = store.getEnvironment(nameOrId);
        if (!env) throw new Error(`未找到环境: ${nameOrId}`);
        if (!await processManager.removeEnvironment(env.id)) {
          throw new Error(`环境 "${env.name}" 正在运行中，为保障数据安全禁止删除，请先停止运行！`);
        }

        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `成功删除环境: "${env.name}"` }));
        } else {
          console.log(`🗑️ 成功删除环境: "${env.name}"`);
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 删除失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'clean-cache':
    case 'clear-cache': {
      if (options.all) {
        const allEnvs = store.loadAll();
        let cleaned = 0;
        let skipped = 0;
        const errors = [];
        for (const e of allEnvs) {
          try {
            if (await processManager.clearCache(e.id)) cleaned++;
            else skipped++;
          } catch (err) {
            errors.push({ id: e.id, name: e.name, error: err.message });
          }
        }
        const ok = errors.length === 0;
        if (isJson) console.log(JSON.stringify({ code: ok ? 0 : 1, success: ok, message: `已清理 ${cleaned} 个离线环境的缓存数据`, cleanedCount: cleaned, skippedCount: skipped, errors }));
        else console.log(`🧹 已成功清理 ${cleaned} 个离线环境的用户缓存${skipped ? ` (跳过 ${skipped} 个运行中环境)` : ''}${errors.length ? ` (失败 ${errors.length} 个)` : ''}！`);
        if (!ok) process.exit(1);
        return;
      }

      if (options.group) {
        const allEnvs = store.loadAll().filter(e => (e.group || '默认分组') === options.group);
        let cleaned = 0;
        let skipped = 0;
        const errors = [];
        for (const e of allEnvs) {
          try {
            if (await processManager.clearCache(e.id)) cleaned++;
            else skipped++;
          } catch (err) {
            errors.push({ id: e.id, name: e.name, error: err.message });
          }
        }
        const ok = errors.length === 0;
        if (isJson) console.log(JSON.stringify({ code: ok ? 0 : 1, success: ok, message: `已清理分组 "${options.group}" 下 ${cleaned} 个离线环境的缓存数据`, cleanedCount: cleaned, skippedCount: skipped, errors }));
        else console.log(`🧹 已成功清理分组 "${options.group}" 下 ${cleaned} 个环境缓存${skipped ? ` (跳过 ${skipped} 个运行中环境)` : ''}${errors.length ? ` (失败 ${errors.length} 个)` : ''}！`);
        if (!ok) process.exit(1);
        return;
      }

      if (options.names || options.ids) {
        const raw = options.names || options.ids;
        const list = String(raw).split(',').map(s => s.trim()).filter(Boolean);
        const allEnvs = store.loadAll().filter(e => list.includes(e.id) || list.includes(e.name));
        let cleaned = 0;
        let skipped = 0;
        const errors = [];
        for (const e of allEnvs) {
          try {
            if (await processManager.clearCache(e.id)) cleaned++;
            else skipped++;
          } catch (err) {
            errors.push({ id: e.id, name: e.name, error: err.message });
          }
        }
        const ok = errors.length === 0;
        if (isJson) console.log(JSON.stringify({ code: ok ? 0 : 1, success: ok, message: `已清理 ${cleaned} 个环境缓存`, cleanedCount: cleaned, skippedCount: skipped, errors }));
        else console.log(`🧹 批量清理完成：已清理 ${cleaned} 个环境缓存${skipped ? ` (跳过 ${skipped} 个运行中环境)` : ''}${errors.length ? ` (失败 ${errors.length} 个)` : ''}！`);
        if (!ok) process.exit(1);
        return;
      }

      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 指定要清理缓存的环境，或使用 --group 指定分组，或使用 --names 批量清理，或使用 --all 清理全部离线环境';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      try {
        const env = store.getEnvironment(nameOrId);
        if (!env) throw new Error(`未找到环境: ${nameOrId}`);
        if (!await processManager.clearCache(env.id)) {
          throw new Error(`环境 "${env.name}" 正在运行中，为防文件锁冲突，请先停止运行后再清理缓存！`);
        }
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `已成功清理环境 "${env.name}" 的独立缓存数据` }));
        } else {
          console.log(`🧹 已成功清理环境 "${env.name}" 的所有本地独立缓存数据 (Cookies/Cache/LevelDB)！`);
        }
      } catch (e) {
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        else console.error(`❌ 清理缓存失败: ${e.message}`);
        process.exit(1);
      }
      break;
    }

    case 'group': {
      const subAction = positional[0] || (options.add ? 'add' : options.delete ? 'delete' : options.rename ? 'rename' : 'list');
      const allEnvs = store.loadAll();
      const groups = store.getGroups();

      if (subAction === 'list') {
        const groupStats = groups.map(g => {
          const count = allEnvs.filter(e => (e.group || '默认分组') === g).length;
          return { name: g, count, isDefault: g === '默认分组' };
        });
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, count: groupStats.length, data: groupStats }, null, 2));
        } else {
          console.log(`\n==== DT - 环境分组列表 (共 ${groups.length} 个) ====`);
          groupStats.forEach((g, idx) => {
            console.log(`  [${idx + 1}] 📁 ${g.name} (${g.count} 个环境)${g.isDefault ? ' [系统默认]' : ''}`);
          });
          console.log('\n');
        }
        break;
      }

      if (subAction === 'add') {
        const groupName = options.name || positional[1];
        if (!groupName) {
          const msg = '请提供 --name 参数指定新分组名称';
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`【错误】${msg}`);
          process.exit(1);
        }
        try {
          const res = await store.withStoreWrite(() => store.addGroup(groupName));
          if (isJson) {
            console.log(JSON.stringify({ code: 0, success: true, message: `成功创建分组: ${res.name}`, data: res }, null, 2));
          } else {
            console.log(`✅ 成功建立新分组: "${res.name}"`);
          }
        } catch (e) {
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
          else console.error(`❌ 添加分组失败: ${e.message}`);
          process.exit(1);
        }
        break;
      }

      if (subAction === 'delete') {
        const groupName = options.name || positional[1];
        if (!groupName) {
          const msg = '请提供 --name 参数指定要删除的分组名称';
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`【错误】${msg}`);
          process.exit(1);
        }
        try {
          const res = await store.withStoreWrite(() => store.deleteGroup(groupName));
          if (isJson) {
            console.log(JSON.stringify({ code: 0, success: true, message: `成功删除分组 "${res.deletedGroup}"，${res.migratedCount} 个环境已安全转移至默认分组`, data: res }, null, 2));
          } else {
            console.log(`🗑️ 成功删除分组: "${res.deletedGroup}" (该分组下的 ${res.migratedCount} 个环境已自动安全转移至 "默认分组")`);
          }
        } catch (e) {
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
          else console.error(`❌ 删除分组失败: ${e.message}`);
          process.exit(1);
        }
        break;
      }

      if (subAction === 'rename') {
        const oldName = options.name || positional[1];
        const newName = options['new-name'] || positional[2];
        if (!oldName || !newName) {
          const msg = '请提供 --name 原分组名 和 --new-name 新分组名';
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`【错误】${msg}`);
          process.exit(1);
        }
        try {
          const res = await store.withStoreWrite(() => store.renameGroup(oldName, newName));
          if (isJson) {
            console.log(JSON.stringify({ code: 0, success: true, message: `成功将分组 "${oldName}" 重命名为 "${newName}"`, data: res }, null, 2));
          } else {
            console.log(`✏️ 成功将分组 "${oldName}" 重命名为 "${newName}" (已同步更新 ${res.migratedCount} 个环境)`);
          }
        } catch (e) {
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
          else console.error(`❌ 重命名分组失败: ${e.message}`);
          process.exit(1);
        }
        break;
      }

      console.error(`未知分组子命令: ${subAction}。可用子命令: list, add, delete, rename`);
      process.exit(1);
    }

    case 'set-group': {
      if (!nameOrId) {
        const msg = '请提供 --name 或 --id 参数指定环境';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      const targetGroup = options.group;
      if (!targetGroup) {
        const msg = '请提供 --group 参数指定目标分组名称';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      try {
        const env = store.getEnvironment(nameOrId);
        if (!env) throw new Error(`未找到环境: ${nameOrId}`);
        const updated = await store.withStoreWrite(() => store.updateEnvironment(env.id, { group: targetGroup }));
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, data: { id: updated.id, name: updated.name, group: updated.group } }, null, 2));
        } else {
          console.log(`📁 已成功将环境 "${updated.name}" 移动至分组: "${updated.group}"`);
        }
      } catch (e) {
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        else console.error(`❌ 设置分组失败: ${e.message}`);
        process.exit(1);
      }
      break;
    }

    case 'batch-set-group': {
      const group = options.group;
      if (!group) {
        const msg = '请提供 --group 参数指定目标分组';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      const rawTargets = options.ids || options.names || options.targets;
      if (!rawTargets) {
        const msg = '请提供 --ids 或 --names 指定环境，以逗号分隔';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      const allEnvs = store.loadAll();
      const targetList = String(rawTargets).split(',').map(s => s.trim()).filter(Boolean);
      const matchedIds = allEnvs.filter(e => targetList.includes(e.id) || targetList.includes(e.name)).map(e => e.id);
      if (matchedIds.length === 0) {
        const msg = '未找到匹配的环境';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`❌ ${msg}`);
        process.exit(1);
      }
      const count = await store.withStoreWrite(() => store.batchSetGroup(matchedIds, group));
      if (isJson) {
        console.log(JSON.stringify({ code: 0, success: true, message: `已成功将 ${count} 个环境移动至分组 "${group}"`, count }));
      } else {
        console.log(`📁 批量操作完成：已将 ${count} 个环境成功移动至分组 "${group}"！`);
      }
      break;
    }

    case 'batch-delete': {
      const rawTargets = options.ids || options.names || options.targets;
      if (!rawTargets) {
        const msg = '请提供 --ids 或 --names 指定要删除的环境，以逗号分隔';
        if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
        else console.error(`【错误】${msg}`);
        process.exit(1);
      }
      const allEnvs = store.loadAll();
      const targetList = String(rawTargets).split(',').map(s => s.trim()).filter(Boolean);
      const matchedEnvs = allEnvs.filter(e => targetList.includes(e.id) || targetList.includes(e.name));
      let deleted = 0;
      let skipped = 0;
      for (const e of matchedEnvs) {
        if (!await processManager.removeEnvironment(e.id)) {
          skipped++;
          continue;
        }
        deleted++;
      }
      if (isJson) {
        console.log(JSON.stringify({ code: 0, success: true, message: `已删除 ${deleted} 个环境${skipped ? ` (${skipped}个运行中跳过)` : ''}`, deletedCount: deleted, skippedCount: skipped }));
      } else {
        console.log(`🗑️ 批量删除完成：已删除 ${deleted} 个环境${skipped ? ` (跳过 ${skipped} 个正在运行中的环境)` : ''}！`);
      }
      break;
    }

    case 'bookmarks':
    case 'bookmark': {
      const subAction = positional[0] || (options.add ? 'add' : options.delete ? 'delete' : options.clear ? 'clear' : 'list');
      if (subAction === 'list') {
        const curBookmarks = store.loadBookmarks();
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, count: curBookmarks.length, data: curBookmarks }, null, 2));
        } else {
          console.log(`\n==== DT - 浏览器收藏夹书签列表 (共 ${curBookmarks.length} 个) ====`);
          curBookmarks.forEach((b, idx) => {
            console.log(`  [${idx + 1}] ⭐ ${b.title || '未命名'} (ID: ${b.id})`);
            console.log(`      网址: ${b.url}`);
          });
          console.log('\n');
        }
        break;
      }

      if (subAction === 'add') {
        const title = options.title || positional[1] || '新书签';
        let url = options.url || positional[2];
        if (!url) {
          const msg = '请提供 --url 参数指定书签网址';
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`【错误】${msg}`);
          process.exit(1);
        }
        if (!/^(https?|file|dt|chrome-extension):\/\//i.test(url) && !/^about:/i.test(url)) {
          url = 'https://' + url;
        }
        const newBm = {
          id: 'bm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
          title: String(title).trim(),
          url: String(url).trim(),
          createdAt: Date.now()
        };
        await store.withStoreWrite(() => store.saveBookmarks([...store.loadBookmarks(), newBm]));

        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `成功添加书签: "${newBm.title}"`, data: newBm }, null, 2));
        } else {
          console.log(`⭐ 成功添加书签: "${newBm.title}" -> ${newBm.url}`);
        }
        break;
      }

      if (subAction === 'delete' || subAction === 'del' || subAction === 'remove') {
        const target = options.id || options.url || options.title || positional[1];
        if (!target) {
          const msg = '请提供 --id 或 --url 或 --title 指定要删除的书签';
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`【错误】${msg}`);
          process.exit(1);
        }
        const deletedCount = await store.withStoreWrite(() => {
          const current = store.loadBookmarks();
          const filtered = current.filter(b => b.id !== target && b.url !== target && b.title !== target);
          const count = current.length - filtered.length;
          if (count) store.saveBookmarks(filtered);
          return count;
        });
        if (!deletedCount) {
          const msg = `未找到匹配书签: ${target}`;
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`❌ ${msg}`);
          process.exit(1);
        }
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `成功删除 ${deletedCount} 个书签`, deletedCount }));
        } else {
          console.log(`🗑️ 成功删除 ${deletedCount} 个书签！`);
        }
        break;
      }

      if (subAction === 'clear') {
        await store.withStoreWrite(() => store.saveBookmarks([]));
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: '已清空所有书签' }));
        } else {
          console.log('🗑️ 已成功清空所有书签！');
        }
        break;
      }

      console.error(`未知书签子命令: ${subAction}。可用子命令: list, add, delete, clear`);
      process.exit(1);
    }

    case 'fonts':
    case 'font': {
      const subAction = positional[0] || (options.set ? 'set' : options.list ? 'list' : 'status');
      if (subAction === 'list') {
        const fonts = store.getAvailableFonts();
        const active = store.getActiveFontInfo();
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, activeFont: active, count: fonts.length, data: fonts }, null, 2));
        } else {
          console.log(`\n==== DT - 可用字体库列表 (共 ${fonts.length} 种) ====`);
          fonts.forEach((f, idx) => {
            const isCur = f.id === active.id;
            console.log(`  [${idx + 1}] 🔤 ${f.name} [ID: ${f.id}]${isCur ? ' 🟢 [当前使用中]' : ''}`);
            if (f.filePath) console.log(`      文件路径: ${f.filePath}`);
          });
          console.log('\n');
        }
        break;
      }

      if (subAction === 'set') {
        const fontNameOrId = options.name || options.id || positional[1];
        if (!fontNameOrId) {
          const msg = '请提供 --name 或 --id 参数指定要应用的字体 (或使用 system-default 恢复系统默认)';
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`【错误】${msg}`);
          process.exit(1);
        }
        const fonts = store.getAvailableFonts();
        const matched = fonts.find(f => f.id === fontNameOrId || f.name === fontNameOrId || (f.fileName && f.fileName.includes(fontNameOrId)));
        if (!matched && fontNameOrId !== 'system-default') {
          const msg = `未在 Fonts/ 目录中找到匹配字体: "${fontNameOrId}"`;
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`❌ ${msg}`);
          process.exit(1);
        }
        const targetId = matched ? matched.id : 'system-default';
        await store.withStoreWrite(() => store.updateSettings({ fontFamily: targetId, font: targetId }));
        const updatedInfo = store.getActiveFontInfo();
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `成功切换全局字体为: ${updatedInfo.name}`, data: updatedInfo }, null, 2));
        } else {
          console.log(`🔤 成功切换全局字体为: "${updatedInfo.name}"！管理器与浏览器界面已同步应用。`);
        }
        break;
      }

      // status
      const active = store.getActiveFontInfo();
      if (isJson) {
        console.log(JSON.stringify({ code: 0, success: true, data: active }, null, 2));
      } else {
        console.log(`\n当前活跃字体: ${active.name} [ID: ${active.id}]`);
        if (active.filePath) console.log(`字体文件: ${active.filePath}`);
        console.log('提示: 使用 `DT-CLI.exe font list` 列出所有字体，`DT-CLI.exe font set --name "字体名"` 进行切换。\n');
      }
      break;
    }

    case 'themes':
    case 'theme': {
      const THEMES_LIST = [
        { key: 'dark', name: '经典深色 · 曜石极夜', type: 'classic' },
        { key: 'light', name: '极简浅色 · 象牙素雅', type: 'classic' },
        { key: 'red', name: '赤 · 绯霞柔粉', type: 'soft' },
        { key: 'orange', name: '暖阳杏橙', type: 'soft' },
        { key: 'yellow', name: '暖玉麦金', type: 'soft' },
        { key: 'green', name: '翠竹松影', type: 'soft' },
        { key: 'cyan', name: '碧水青瓷', type: 'soft' },
        { key: 'blue', name: '极光霁蓝', type: 'soft' },
        { key: 'purple', name: '幽夜紫罗', type: 'soft' },
        { key: 'red-dark', name: '赤 · 沉稳红木 (深)', type: 'dark' },
        { key: 'orange-dark', name: '橙 · 焦糖琥珀 (深)', type: 'dark' },
        { key: 'yellow-dark', name: '黄 · 曜石麦金 (深)', type: 'dark' },
        { key: 'green-dark', name: '绿 · 深林松柏 (深)', type: 'dark' },
        { key: 'cyan-dark', name: '青 · 黛色青瓷 (深)', type: 'dark' },
        { key: 'blue-dark', name: '蓝 · 深海群青 (深)', type: 'dark' },
        { key: 'purple-dark', name: '紫 · 幽夜紫晶 (深)', type: 'dark' }
      ];
      const subAction = positional[0] || (options.set ? 'set' : options.list ? 'list' : 'status');

      if (subAction === 'list') {
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, count: THEMES_LIST.length, data: THEMES_LIST }, null, 2));
        } else {
          console.log(`\n==== DT - 可用外观皮肤列表 (共 ${THEMES_LIST.length} 套) ====`);
          THEMES_LIST.forEach((t, idx) => {
            console.log(`  [${idx + 1}] 🎨 ${t.name} (Key: ${t.key})`);
          });
          console.log('\n');
        }
        break;
      }

      if (subAction === 'set') {
        const targetBrowser = options.browser || options.name || options.key || positional[1];
        const targetManager = options.manager;
        if (!targetBrowser && !targetManager) {
          const msg = '请提供 --browser 或 --manager 参数指定皮肤代号 (如 dark, light, blue, purple-dark)';
          if (isJson) console.log(JSON.stringify({ code: 1, success: false, message: msg }));
          else console.error(`【错误】${msg}`);
          process.exit(1);
        }
        const updates = {};
        if (targetBrowser) updates.browserTheme = targetBrowser;
        if (targetManager) updates.managerTheme = targetManager;
        await store.withStoreWrite(() => store.updateSettings(updates));
        if (isJson) {
          console.log(JSON.stringify({ code: 0, success: true, message: `成功更新外观主题`, data: updates }, null, 2));
        } else {
          const desc = [
            targetBrowser ? `浏览器=${targetBrowser}` : null,
            targetManager ? `管理器=${targetManager}` : null
          ].filter(Boolean).join('，');
          console.log(`🎨 成功设置默认主题外观: ${desc}！`);
        }
        break;
      }

      const settings = store.getSettings();
      if (isJson) {
        console.log(JSON.stringify({ code: 0, success: true, data: { browserTheme: settings.browserTheme || 'dark', managerTheme: settings.managerTheme || 'dark' } }, null, 2));
      } else {
        console.log(`\n当前外观主题: 浏览器默认 = ${settings.browserTheme || 'dark'} | 管理器 = ${settings.managerTheme || 'dark'}`);
        console.log('提示: 使用 `DT-CLI.exe theme list` 列出所有主题，`DT-CLI.exe theme set --browser <key>` 更改。\n');
      }
      break;
    }

    case 'setting':
    case 'settings': {
      const subAction = positional[0] || (options.set ? 'set' : 'get');
      if (subAction === 'set') {
        const updates = {};
        if (options['browser-theme']) updates.browserTheme = options['browser-theme'];
        if (options['manager-theme']) updates.managerTheme = options['manager-theme'];
        if (options.font) {
          updates.font = options.font;
          updates.fontFamily = options.font;
        }
        if (options.url) updates.defaultUrl = options.url;
        const updated = await store.withStoreWrite(() => store.updateSettings(updates));
        if (isJson) console.log(JSON.stringify({ code: 0, success: true, message: '已更新系统设置', data: settingsForCli(updated) }, null, 2));
        else console.log('⚙️ 已成功更新系统全局设置！');
        break;
      }
      const curSettings = store.getSettings();
      if (isJson) {
        console.log(JSON.stringify({ code: 0, success: true, data: settingsForCli(curSettings) }, null, 2));
      } else {
        console.log(`\n==== DT - 系统全局配置 ====`);
        console.log(`  浏览器皮肤: ${curSettings.browserTheme || 'dark'}`);
        console.log(`  管理器皮肤: ${curSettings.managerTheme || 'dark'}`);
        console.log(`  界面字体: ${curSettings.fontFamily || curSettings.font || 'system-default'}`);
        console.log(`  默认新建网址: ${curSettings.defaultUrl || 'https://www.browserscan.net/'}\n`);
      }
      break;
    }

    case 'env': {
      const sysSettings = require('./src/manager/system-settings');
      try {
        if (options.add || options.set) {
          const res = sysSettings.setPathEnvironment(true);
          if (isJson) {
            console.log(JSON.stringify({ code: 0, success: true, message: '已成功将项目路径添加到用户 PATH 环境变量', data: res }));
          } else {
            console.log(`✅ 已成功将项目目录添加到用户 PATH 环境变量: ${res.rootDir}`);
            console.log('💡 现在您可以在任何终端中直接输入 `dt-cli` 或 `DT-CLI` 调用指纹浏览器 API！');
          }
        } else if (options.remove || options.delete || options.del) {
          const res = sysSettings.setPathEnvironment(false);
          if (isJson) {
            console.log(JSON.stringify({ code: 0, success: true, message: '已从用户 PATH 环境变量中移除项目路径', data: res }));
          } else {
            console.log(`✅ 已从用户 PATH 环境变量中移除项目路径: ${res.rootDir}`);
          }
        } else {
          const st = sysSettings.getPathStatus();
          if (isJson) {
            console.log(JSON.stringify({ code: 0, success: true, data: st }, null, 2));
          } else {
            console.log('\n==== DT - 环境变量配置状态 ====');
            console.log(`项目根目录: ${st.rootDir}`);
            console.log(`PATH 状态: ${st.inPath ? '🟢 已添加到用户 PATH 环境变量' : '⚪ 未添加到 PATH'}`);
            if (!st.inPath) {
              console.log('提示: 运行 `DT-CLI.exe env --add` 可一键配置环境变量，实现全局任意路径直接调用。');
            }
            console.log('');
          }
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 操作环境变量失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'autostart': {
      const sysSettings = require('./src/manager/system-settings');
      try {
        if (options.enable || options.on) {
          const silent = Boolean(options.silent || options.minimized || options.hidden);
          const res = await sysSettings.setAutoStart(null, true, silent);
          if (isJson) {
            console.log(JSON.stringify({ code: 0, success: true, message: '已启用开机自动启动', data: res }));
          } else {
            console.log(`✅ 已成功启用开机自动启动${silent ? ' (静默最小化到托盘)' : ''}`);
          }
        } else if (options.disable || options.off) {
          const res = await sysSettings.setAutoStart(null, false, false);
          if (isJson) {
            console.log(JSON.stringify({ code: 0, success: true, message: '已关闭开机自动启动', data: res }));
          } else {
            console.log('✅ 已关闭开机自动启动');
          }
        } else {
          const st = sysSettings.getAutoStart(null);
          if (isJson) {
            console.log(JSON.stringify({ code: 0, success: true, data: st }, null, 2));
          } else {
            console.log('\n==== DT - 开机启动配置状态 ====');
            console.log(`开机自启: ${st.enabled ? '🟢 已启用' : '⚪ 未启用'}`);
            if (st.enabled) {
              console.log(`启动模式: ${st.silent ? '静默最小化到任务托盘' : '正常显示主界面'}`);
            }
            console.log('提示: 使用 `DT-CLI.exe autostart --enable [--silent]` 开启自启，`--disable` 关闭。');
            console.log('');
          }
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 操作开机自启失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    case 'compile':
    case 'build-exe': {
      try {
        if (/[/\\]app\.asar[/\\]/i.test(__filename)) {
          throw new Error('请在项目源码目录运行 node cli.js compile。');
        }
        const buildExe = require('./scripts/build-exe');
        const results = buildExe.compileAll({ silent: isJson });
        if (isJson) {
          console.log(JSON.stringify({
            code: 0,
            success: true,
            message: '编译原生可执行文件成功',
            data: results
          }, null, 2));
        }
      } catch (e) {
        if (isJson) {
          console.log(JSON.stringify({ code: 1, success: false, message: e.message }));
        } else {
          console.error(`❌ 编译失败: ${e.message}`);
        }
        process.exit(1);
      }
      break;
    }

    default:
      console.error(`未知命令: ${command}`);
      printUsage();
      process.exit(1);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});

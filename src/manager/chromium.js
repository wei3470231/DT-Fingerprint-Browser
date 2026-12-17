'use strict';

const { createHash } = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromiumSeed } = require('../shared/chromium-seed');
const { FINGERPRINT_PAGE_FOLDER, usesCanvasCompatibility } = require('./chromium-canvas');
const { DEFAULT_PROXY_BYPASS, proxyHostRules, buildRoutingPac, pacDataUrl } = require('../browser/proxy-rules');

function chromiumProfile(dataDir, id) {
  const key = createHash('sha256').update(String(id)).digest('hex');
  return path.join(dataDir, 'chromium-profiles', key);
}

function prepareProxy(proxy = {}, rotating = {}) {
  if (rotating.enabled) throw new Error('此环境启用了轮换代理，请使用 Electron 内核启动。');
  if (!proxy.enabled) return { flags: () => ['--no-proxy-server'] };
  const rawHost = String(proxy.host || '').trim();
  const rawPort = String(proxy.port ?? '').trim();
  const portNum = Number(rawPort);
  if (!rawHost || !/^\d{1,5}$/.test(rawPort) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error('Chromium 代理地址或端口无效。');
  }
  const bareHost = rawHost.replace(/^\[|\]$/g, '');
  const isIpv6 = net.isIP(bareHost) === 6;
  const isValidHost = isIpv6 || net.isIP(bareHost) === 4 || /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)*$/.test(bareHost);
  if (!isValidHost) {
    throw new Error('Chromium 代理地址或端口无效。');
  }
  const protocol = proxy.type === 'socks5' ? 'socks5' : 'http';
  const host = isIpv6 ? '[' + bareHost + ']' : bareHost;
  const username = String(proxy.username || '');
  const password = String(proxy.password || '');
  let socksAuth;
  let httpAuth;
  if (username || password) {
    if (protocol === 'socks5') {
      if (!username || !password || Buffer.byteLength(username) > 255 || Buffer.byteLength(password) > 255) {
        throw new Error('SOCKS5 认证需要填写账号和密码，两项均不得超过 255 字节。');
      }
      socksAuth = { host: bareHost, port: portNum, username, password };
    } else {
      if (!username) throw new Error('HTTP 代理认证需要填写账号。');
      httpAuth = { host: bareHost, port: portNum, username, password };
    }
  }
  const bypass = proxy.bypass ?? DEFAULT_PROXY_BYPASS;
  if (proxy.scope === 'rules' && !proxyHostRules(proxy.rules).length) {
    throw new Error('请至少提供一个有效的代理目标域名。');
  }
  return {
    socksAuth,
    httpAuth,
    flags(localPort) {
      const requiresBridge = Boolean(socksAuth || httpAuth);
      if (requiresBridge && !localPort) throw new Error('Chromium 代理认证桥未启动。');
      const address = requiresBridge ? '127.0.0.1:' + localPort : host + ':' + portNum;
      if (proxy.scope === 'rules') {
        const endpoint = (protocol === 'socks5' ? 'SOCKS5 ' : 'PROXY ') + address;
        return ['--proxy-pac-url=' + pacDataUrl(buildRoutingPac({ rules: proxy.rules, bypass, targets: [endpoint] }))];
      }
      const bypassList = proxyHostRules(bypass).join(';');
      const flags = ['--proxy-server=' + protocol + '://' + address];
      if (bypassList) flags.push('--proxy-bypass-list=' + bypassList);
      return flags;
    },
  };
}

function chromiumDeviceMemory(fp, seed) {
  // Real Chrome caps navigator.deviceMemory at 8 GB per W3C Device Memory spec (valid set: 0.25, 0.5, 1, 2, 4, 8).
  const configured = Number(fp?.navigator?.deviceMemory);
  if (configured === 4 || configured === 8) return configured;
  if (configured > 8) return 8;
  return (seed & 1) === 0 ? 8 : 4;
}

function normalizeChromiumLaunchUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return s;
  if (/^(https?|file|about|chrome|chrome-extension|data|blob):/i.test(s)) return s;
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?([/?#].*)?$/i.test(s)) return 'http://' + s;
  if (/^\[[0-9a-f:]+\](:\d+)?([/?#].*)?$/i.test(s)) return 'http://' + s;
  if (/^(\d{1,3}\.){3}\d{1,3}(:\d+)?([/?#].*)?$/.test(s)) return 'http://' + s;
  if (/^([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(:\d+)?([/?#].*)?$/i.test(s)) return 'https://' + s;
  return s;
}

function prepareChromiumLaunch(env, options, root, dataDir) {
  if (!env.fp?.seed) throw new Error('缺少环境指纹，请先生成指纹。');
  if (options.blockDialogs ?? env.blockDialogs) throw new Error('此环境启用了弹窗屏蔽，请使用 Electron 内核启动。');

  const fp = env.fp;
  const profile = chromiumProfile(dataDir, env.id);
  const canvasAssets = path.join(profile, 'dt-canvas');
  const seed = chromiumSeed(fp);
  const language = env.language || fp.navigator?.languages?.[0] || 'en-US';
  const storedLanguages = Array.isArray(fp.navigator?.languages) ? fp.navigator.languages : [];
  const languages = (storedLanguages[0] === language
    ? storedLanguages
    : [...new Set([language, language.split('-')[0]])]).join(',') || language;
  const proxy = prepareProxy(env.proxy, {
    enabled: Boolean(env.rotatingProxy?.enabled || options.rotatingFile || options.rotatingRules),
  });
  // Use the profile's Canvas compatibility code in place of the blocking native readback hook.
  const disable = new Set(['canvas', ...(fp.disable || []).filter(value =>
    ['font', 'audio', 'clientrects', 'gpu'].includes(value))]);
  if (fp.noise?.audio === false) disable.add('audio');
  if (fp.noise?.rects === false) disable.add('clientrects');
  const args = [
    '--user-data-dir=' + profile,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-mode',
    '--disable-non-proxied-udp',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--fingerprint=' + seed,
    '--fingerprint-platform=windows',
    '--fingerprint-brand=Chrome',
    '--fingerprint-memory=' + chromiumDeviceMemory(fp, seed),
    '--lang=' + language,
    '--accept-lang=' + languages,
    '--timezone=' + (env.timezone || fp.timezone || 'America/New_York'),
  ];
  if (fp.navigator?.hardwareConcurrency > 0) args.push('--fingerprint-hardware-concurrency=' + fp.navigator.hardwareConcurrency);
  // 仅当用户显式配置自定义 UA 时才传入 --user-agent；默认场景交由 Chromium 内核原生生成
  // 简化 UA 与匹配的 Sec-CH-UA / Full-Version-List / Bitness("64")，避免 --user-agent 清空 bitness 或造成版本错配。
  const customUa = typeof env.customUa === 'string' ? env.customUa.trim() : '';
  if (customUa) {
    args.push('--user-agent=' + customUa);
  }
  args.push('--disable-spoofing=' + [...disable].join(','));
  if (env.remotePortEnabled && env.remotePort) {
    args.push('--remote-debugging-port=' + env.remotePort, '--remote-debugging-address=127.0.0.1');
  }
  if (options.headless) args.push('--headless');

  const extensions = (env.extensions || '').split(/[;\r\n]+/).map(item => item.trim()).filter(Boolean)
    .map(item => path.resolve(root, item));
  if (usesCanvasCompatibility(fp)) extensions.push(canvasAssets);
  if (extensions.length) args.push('--load-extension=' + extensions.join(','));

  const custom = [env.customArgs, options.args].filter(Boolean).join(' ').match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  for (const part of custom) {
    const arg = part
      .replace(/^(['"])(.*)\1$/, '$2')
      .replace(/^(--[\w-]+=)(['"])(.*)\2$/, '$1$3');
    if (!arg.startsWith('--') || /^--(?:user-data-dir|user-agent|proxy-[\w-]+|no-proxy-server|remote-debugging-[\w-]+|fingerprint[\w-]*|disable-spoofing|load-extension|disable-extensions[\w-]*|lang|accept-lang|timezone)(?:=|$)/i.test(arg)) {
      throw new Error('Chromium 自定义参数与环境设置冲突：' + arg.split('=')[0]);
    }
    args.push(arg);
  }

  if (options.restoreSession) {
    args.push('--restore-last-session');
  } else {
    const url = options.url || env.url;
    if (url === 'dt://fingerprint-test' || !url) {
      args.push(pathToFileURL(path.join(canvasAssets, FINGERPRINT_PAGE_FOLDER, 'index.html')).href);
    } else {
      args.push('--', normalizeChromiumLaunchUrl(url));
    }
  }
  return { socksAuth: proxy.socksAuth, httpAuth: proxy.httpAuth, args: port => [...proxy.flags(port), ...args] };
}

module.exports = { chromiumProfile, prepareChromiumLaunch };

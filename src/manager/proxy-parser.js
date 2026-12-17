'use strict';

const net = require('node:net');

function isValidPort(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return false;
  const num = Number(trimmed);
  return num >= 1 && num <= 65535;
}

function safeDecode(value) {
  if (!value) return '';
  try {
    return decodeURIComponent(value);
  } catch (_) {
    return value;
  }
}

function parseHostPort(segment) {
  if (!segment || typeof segment !== 'string') return null;
  const cleaned = segment.trim().replace(/\/.*$/, '');
  if (!cleaned) return null;

  const ipv6Match = cleaned.match(/^\[([^\]]+)\]:(\d{1,5})$/);
  if (ipv6Match) {
    const h = ipv6Match[1].trim();
    const p = ipv6Match[2];
    if (net.isIP(h) === 6 && isValidPort(p)) {
      return { host: h, port: String(Number(p)) };
    }
    return null;
  }

  const colon = cleaned.lastIndexOf(':');
  if (colon <= 0) return null;
  const h = cleaned.slice(0, colon).trim();
  const p = cleaned.slice(colon + 1).trim();
  if (!h || h.includes(':') || /\s/.test(h) || !isValidPort(p)) return null;
  return { host: h, port: String(Number(p)) };
}

function splitUserPass(segment, decodePercent) {
  const uColon = segment.indexOf(':');
  const rawUser = uColon !== -1 ? segment.slice(0, uColon) : segment;
  const rawPass = uColon !== -1 ? segment.slice(uColon + 1) : '';
  return {
    username: decodePercent ? safeDecode(rawUser) : rawUser,
    password: decodePercent ? safeDecode(rawPass) : rawPass
  };
}

/**
 * 自动识别常见代理格式：
 * 1. 代理服务器:端口:代理账号:代理密码 (host:port:user:pass)
 * 2. 代理服务器:端口@代理账号:代理密码 (host:port@user:pass)
 * 3. 代理账号:代理密码:代理服务器:端口 (user:pass:host:port)
 * 4. 代理账号:代理密码@代理服务器:端口 (user:pass@host:port)
 * 以及纯 host:port 与 IPv6 [host]:port
 */
function parseProxyString(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let str = raw.trim();
  if (!str) return null;

  // 1. 协议识别
  let type = 'socks5'; // 默认 SOCKS5
  let hasScheme = false;
  if (/^socks5h?:\/\//i.test(str)) {
    type = 'socks5';
    hasScheme = true;
    str = str.replace(/^socks5h?:\/\//i, '');
  } else if (/^socks4a?:\/\//i.test(str)) {
    type = 'socks5';
    hasScheme = true;
    str = str.replace(/^socks4a?:\/\//i, '');
  } else if (/^https?:\/\//i.test(str)) {
    type = 'http';
    hasScheme = true;
    str = str.replace(/^https?:\/\//i, '');
  }

  let host = '', port = '', username = '', password = '';

  // 2. 带 @ 分隔符的情况：格式 2 或 格式 4
  if (str.includes('@')) {
    const lastAt = str.lastIndexOf('@');
    const partA = str.slice(0, lastAt).trim();
    const partB = str.slice(lastAt + 1).trim();
    const hpA = parseHostPort(partA);
    const hpB = parseHostPort(partB);

    if (hasScheme && hpB) {
      // RFC 3986: scheme://user:pass@host:port
      ({ username, password } = splitUserPass(partA, true));
      host = hpB.host;
      port = hpB.port;
    } else if (hpB && (!hpA || isLikelyHost(hpB.host))) {
      // 格式 4: user:pass@host:port
      ({ username, password } = splitUserPass(partA, hasScheme));
      host = hpB.host;
      port = hpB.port;
    } else if (hpA) {
      // 格式 2: host:port@user:pass
      host = hpA.host;
      port = hpA.port;
      ({ username, password } = splitUserPass(partB, hasScheme));
    } else {
      // 兼容 host:port@user:p@ss（密码本身含 @）
      const firstAt = str.indexOf('@');
      if (firstAt !== -1 && firstAt !== lastAt) {
        const firstLeft = str.slice(0, firstAt).trim();
        const firstRight = str.slice(firstAt + 1).trim();
        const firstHp = parseHostPort(firstLeft);
        if (firstHp) {
          host = firstHp.host;
          port = firstHp.port;
          ({ username, password } = splitUserPass(firstRight, hasScheme));
        }
      }
    }
  } else {
    // 3. 只有冒号分隔的情况：IPv6、格式 1、格式 3、3段格式 或 host:port
    const directHp = parseHostPort(str);
    if (directHp) {
      host = directHp.host;
      port = directHp.port;
    } else if (str.includes('[')) {
      const leadV6 = str.match(/^\[([^\]]+)\]:(\d{1,5}):([^:]*)(?::(.*))?$/);
      const trailV6 = !leadV6 && str.match(/^([^:]+):(.*):\[([^\]]+)\]:(\d{1,5})(?:\/.*)?$/);
      if (leadV6 && net.isIP(leadV6[1].trim()) === 6 && isValidPort(leadV6[2])) {
        host = leadV6[1].trim();
        port = String(Number(leadV6[2]));
        username = leadV6[3].trim();
        password = (leadV6[4] || '').trim();
      } else if (trailV6 && net.isIP(trailV6[3].trim()) === 6 && isValidPort(trailV6[4])) {
        username = trailV6[1].trim();
        password = trailV6[2].trim();
        host = trailV6[3].trim();
        port = String(Number(trailV6[4]));
      }
    } else {
      const parts = str.split(':');
      if (parts.length === 3) {
        // host:port:user 或 user:host:port
        const secondIsPort = isValidPort(parts[1]);
        const lastPortRaw = parts[2].trim().replace(/\/.*$/, '');
        const lastIsPort = isValidPort(lastPortRaw);
        if (secondIsPort && parts[0].trim() && !/\s/.test(parts[0].trim())) {
          host = parts[0].trim();
          port = String(Number(parts[1].trim()));
          username = parts[2].trim();
          password = '';
        } else if (lastIsPort && parts[1].trim() && !/\s/.test(parts[1].trim())) {
          username = parts[0].trim();
          host = parts[1].trim();
          port = String(Number(lastPortRaw));
          password = '';
        }
      } else if (parts.length >= 4) {
        const secondIsPort = isValidPort(parts[1]);
        const lastPortRaw = parts[parts.length - 1].trim().replace(/\/.*$/, '');
        const lastIsPort = isValidPort(lastPortRaw);
        const firstIsHost = isLikelyHost(parts[0].trim());
        const secondLastIsHost = isLikelyHost(parts[parts.length - 2].trim());

        // 若首字段具有明显 Host/IP 特征且第二字段为端口，即使密码为纯数字也严格判定为格式 1
        if (firstIsHost && secondIsPort && (!secondLastIsHost || !lastIsPort)) {
          host = parts[0].trim();
          port = String(Number(parts[1].trim()));
          username = parts[2].trim();
          password = parts.slice(3).join(':').trim();
        } else if (secondLastIsHost && lastIsPort && (!firstIsHost || !secondIsPort)) {
          // 格式 3: user:pass:host:port
          port = String(Number(lastPortRaw));
          host = parts[parts.length - 2].trim();
          username = parts[0].trim();
          password = parts.slice(1, parts.length - 2).join(':').trim();
        } else if (secondIsPort) {
          host = parts[0].trim();
          port = String(Number(parts[1].trim()));
          username = parts[2].trim();
          password = parts.slice(3).join(':').trim();
        } else if (lastIsPort) {
          port = String(Number(lastPortRaw));
          host = parts[parts.length - 2].trim();
          username = parts[0].trim();
          password = parts.slice(1, parts.length - 2).join(':').trim();
        }
      }
    }
  }

  if (!host || /\s/.test(host) || !isValidPort(port)) return null;

  return {
    type,
    host,
    port: String(Number(port)),
    username,
    password
  };
}

function isLikelyHost(str) {
  if (!str) return false;
  return str.includes('.') || str.toLowerCase() === 'localhost' || net.isIP(str.replace(/^\[|\]$/g, '')) !== 0 || str.includes('[');
}

module.exports = { parseProxyString };

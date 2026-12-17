'use strict';

/**
 * Cookie 格式处理助手：
 * - 支持标准 JSON 格式 (EditThisCookie / Cookie-Editor / Puppeteer / Playwright)
 * - 支持标准 Netscape HTTP Cookie 格式 (cURL / wget / 很多自动化批量格式)
 * - 转换为 Electron session.cookies.set() 标准参数
 */

/**
 * 自动嗅探或指定格式解析 Cookie 字符串 (JSON 或 Netscape)
 * @param {string} rawText 
 * @param {string} format 'auto' | 'json' | 'netscape'
 * @returns {Array<object>} 标准 cookie 列表 (同时兼容 { cookies, error } 解构)
 */
function parseCookies(rawText, format = 'auto') {
  const emptyRes = [];
  emptyRes.cookies = [];
  emptyRes.error = '内容为空';
  if (!rawText || typeof rawText !== 'string') return emptyRes;
  const trimmed = rawText.trim();
  if (!trimmed) return emptyRes;

  let cookies = [];
  try {
    if (format === 'json') {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      cookies = list.map(c => normalizeCookieObject(c)).filter(Boolean);
    } else if (format === 'netscape') {
      cookies = parseNetscapeCookies(rawText);
    } else {
      // auto 智能检测
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try {
          const parsed = JSON.parse(trimmed);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          cookies = list.map(c => normalizeCookieObject(c)).filter(Boolean);
        } catch (_) {
          cookies = parseNetscapeCookies(rawText);
        }
      } else {
        cookies = parseNetscapeCookies(rawText);
      }
    }
  } catch (err) {
    const errRes = [];
    errRes.cookies = [];
    errRes.error = err.message;
    return errRes;
  }

  cookies.cookies = cookies;
  cookies.error = cookies.length > 0 ? null : '未能解析出有效Cookie';
  return cookies;
}

/**
 * 规范化单个 Cookie 对象为 Electron/标准字段
 */
function normalizeCookieObject(c) {
  if (!c || !c.name) return null;
  const name = String(c.name).trim();
  const value = String(c.value !== undefined ? c.value : '');
  let domain = String(c.domain || '').trim();
  let path = String(c.path || '/').trim();
  if (!path.startsWith('/')) path = '/' + path;

  let secure = Boolean(c.secure);
  let httpOnly = Boolean(c.httpOnly);
  
  // 过期时间统一换算为秒数 (Unix timestamp in seconds)；会话 Cookie（session=true 或 expires<=0）保留 undefined
  let expirationDate = undefined;
  if (!c.session) {
    const rawExp = c.expirationDate ?? c.expires;
    if (rawExp !== undefined && rawExp !== null && rawExp !== '') {
      const expNum = Number(rawExp);
      if (Number.isFinite(expNum)) {
        if (expNum > 0) {
          expirationDate = expNum > 1e11 ? Math.floor(expNum / 1000) : expNum;
        }
      } else if (typeof rawExp === 'string') {
        const parsedDate = Date.parse(rawExp);
        if (Number.isFinite(parsedDate) && parsedDate > 0) {
          expirationDate = Math.floor(parsedDate / 1000);
        }
      }
    }
  }

  let sameSite = 'unspecified';
  if (c.sameSite) {
    const s = String(c.sameSite).trim().toLowerCase();
    if (s === 'lax') sameSite = 'lax';
    else if (s === 'strict') sameSite = 'strict';
    else if (s === 'none' || s === 'no_restriction') sameSite = 'no_restriction';
  }

  return {
    name,
    value,
    domain,
    path,
    secure,
    httpOnly,
    expirationDate,
    sameSite
  };
}

/**
 * 解析 Netscape 格式文本
 * 每行格式: domain\tflag\tpath\tsecure\texpiration\tname\tvalue
 */
function parseNetscapeCookies(text) {
  const lines = text.split(/\r?\n/);
  const result = [];

  for (const line of lines) {
    let rawLine = line.replace(/\r$/, '');
    let lead = rawLine.trimStart();
    if (!lead) continue;

    // 标准 Netscape/curl 规范中，HttpOnly 类型的 Cookie 会被标以 #HttpOnly_ 前缀
    let isHttpOnly = false;
    if (lead.startsWith('#HttpOnly_')) {
      isHttpOnly = true;
      rawLine = lead.substring('#HttpOnly_'.length).trimStart();
    } else if (lead.startsWith('#')) {
      // 真正的普通注释行跳过
      continue;
    } else {
      rawLine = lead;
    }

    // 优先按 Tab 制表符分割（保留末尾空 value 的制表符）；仅当不含制表符时兜底按空白分割并严格校验列格式
    const hasTab = rawLine.includes('\t');
    const parts = hasTab ? rawLine.split('\t') : rawLine.trim().split(/\s+/);

    if (parts.length >= 7) {
      const domain = parts[0].trim();
      const flagStr = parts[1].trim().toUpperCase();
      let cookiePath = parts[2].trim() || '/';
      if (!cookiePath.startsWith('/')) cookiePath = '/' + cookiePath;
      const secureStr = parts[3].trim().toUpperCase();
      const expStr = parts[4].trim();
      const name = parts[5].trim();
      const value = hasTab ? parts.slice(6).join('\t') : parts.slice(6).join(' ');

      if (!hasTab && (!/^(TRUE|FALSE)$/.test(flagStr) || !/^(TRUE|FALSE)$/.test(secureStr) || !/^-?\d+$/.test(expStr))) {
        continue;
      }

      const secure = secureStr === 'TRUE';
      let expirationDate = Number(expStr);
      if (!Number.isFinite(expirationDate) || expirationDate <= 0) expirationDate = undefined;
      else if (expirationDate > 1e11) expirationDate = Math.floor(expirationDate / 1000);

      if (domain && name) {
        result.push({
          name,
          value,
          domain,
          path: cookiePath,
          secure,
          httpOnly: isHttpOnly,
          expirationDate,
          sameSite: 'unspecified'
        });
      }
    }
  }

  return result;
}

/**
 * 将 Cookie 列表导出为美化的 JSON 字符串
 */
function exportAsJson(cookies) {
  if (!Array.isArray(cookies)) return '[]';
  const clean = cookies.map(c => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || '/',
    secure: Boolean(c.secure),
    httpOnly: Boolean(c.httpOnly),
    expirationDate: c.expirationDate,
    sameSite: c.sameSite || 'unspecified'
  }));
  return JSON.stringify(clean, null, 2);
}

/**
 * 将 Cookie 列表导出为标准 Netscape 格式文本
 */
function exportAsNetscape(cookies) {
  if (!Array.isArray(cookies)) return '';
  const lines = [
    '# Netscape HTTP Cookie File',
    '# https://curl.haxx.se/docs/http-cookies.html',
    '# Exported by DT-Fingerprint-Browser',
    '# Generated on ' + new Date().toISOString(),
    ''
  ];

  for (const c of cookies) {
    if (!c || !c.name) continue;
    let domain = c.domain || 'localhost';
    if (c.httpOnly) {
      domain = '#HttpOnly_' + domain;
    }
    const flag = (c.domain || '').startsWith('.') ? 'TRUE' : 'FALSE';
    const path = c.path || '/';
    const secure = c.secure ? 'TRUE' : 'FALSE';
    const expires = c.expirationDate ? Math.floor(c.expirationDate) : '0';
    const name = c.name;
    const value = c.value || '';

    lines.push([domain, flag, path, secure, expires, name, value].join('\t'));
  }

  return lines.join('\n');
}

/**
 * 根据 Cookie 的 domain 和 path 构造 Electron session.cookies.set() 必须的合法 URL
 */
function buildCookieUrl(cookie = {}) {
  let domain = String(cookie.domain || '').trim().replace(/^\.+/, '') || 'localhost';
  if (domain.includes(':') && !domain.startsWith('[')) {
    domain = '[' + domain.replace(/^\[|\]$/g, '') + ']';
  }
  const proto = cookie.secure ? 'https://' : 'http://';
  let p = cookie.path || '/';
  if (!p.startsWith('/')) p = '/' + p;
  return proto + domain + p;
}

module.exports = {
  parseCookies,
  exportAsJson,
  exportAsNetscape,
  buildCookieUrl,
  normalizeCookieObject
};

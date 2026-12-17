'use strict';

const net = require('node:net');
const http = require('node:http');

const SOCKS5_REP_REASONS = {
  1: '通用失败 (General failure)',
  2: '规则集禁止连接 (Connection not allowed by ruleset)',
  3: '网络不可达 (Network unreachable)',
  4: '目标主机不可达 (Host unreachable)',
  5: '连接被拒绝 (Connection refused)',
  6: 'TTL超时 (TTL expired)'
};

const SOCKS5_PROBE_PACKET = Buffer.from([
  0x05, 0x01, 0x00, 0x01,
  0x01, 0x01, 0x01, 0x01,
  0x00, 0x50
]);

/**
 * 测试代理连通性 (支持 HTTP 和 SOCKS5)
 */
function testProxy(proxyConfig) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    if (!proxyConfig || typeof proxyConfig !== 'object') {
      return done({ success: false, message: '代理配置为空' });
    }

    const startTime = Date.now();
    const type = String(proxyConfig.type || 'socks5').toLowerCase();
    const host = String(proxyConfig.host || '').trim().replace(/^\[|\]$/g, '');
    const port = Number(proxyConfig.port);
    const username = proxyConfig.username != null ? String(proxyConfig.username) : '';
    const password = proxyConfig.password != null ? String(proxyConfig.password) : '';

    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      return done({ success: false, message: '代理主机或端口无效' });
    }

    if (type === 'socks5') {
      const uBuf = Buffer.from(username, 'utf8');
      const pBuf = Buffer.from(password, 'utf8');
      if (uBuf.length > 255 || pBuf.length > 255) {
        return done({ success: false, message: 'SOCKS5 账号或密码长度超过 255 字节' });
      }

      let stage = 'greeting';
      let prefixMsg = '免密连接';
      let buf = Buffer.alloc(0);

      const socket = net.createConnection({ host, port }, () => {
        const greeting = username
          ? Buffer.from([0x05, 0x02, 0x00, 0x02])
          : Buffer.from([0x05, 0x01, 0x00]);
        socket.write(greeting);
      });

      socket.setTimeout(6000, () => {
        socket.destroy();
        done({ success: false, message: '连接代理服务器超时 (6s)' });
      });

      socket.on('data', chunk => {
        if (settled) return;
        buf = Buffer.concat([buf, chunk]);

        while (!settled) {
          if (stage === 'greeting') {
            if (buf.length < 2) return;
            const ver = buf[0];
            const method = buf[1];
            buf = buf.subarray(2);

            if (ver !== 0x05) {
              socket.destroy();
              return done({ success: false, message: '非有效 SOCKS5 协议响应' });
            }
            if (method === 0x02) {
              if (!username) {
                socket.destroy();
                return done({ success: false, message: '代理服务器要求账号密码，但未填写' });
              }
              stage = 'auth';
              prefixMsg = '认证成功';
              const authPacket = Buffer.concat([
                Buffer.from([0x01, uBuf.length]),
                uBuf,
                Buffer.from([pBuf.length]),
                pBuf
              ]);
              socket.write(authPacket);
              continue;
            }
            if (method === 0x00) {
              stage = 'connect';
              prefixMsg = '免密连接';
              socket.write(SOCKS5_PROBE_PACKET);
              continue;
            }
            socket.destroy();
            if (!username && method === 0xff) {
              return done({ success: false, message: '代理服务器要求账号密码，但未填写' });
            }
            return done({ success: false, message: '代理服务器不支持的认证方式' });
          }

          if (stage === 'auth') {
            if (buf.length < 2) return;
            const status = buf[1];
            buf = buf.subarray(2);
            if (status === 0x00) {
              stage = 'connect';
              socket.write(SOCKS5_PROBE_PACKET);
              continue;
            }
            socket.destroy();
            const latency = Date.now() - startTime;
            return done({ success: false, latency, message: 'SOCKS5 代理账号或密码错误 (认证失败)' });
          }

          if (stage === 'connect') {
            if (buf.length < 2) return;
            const ver = buf[0];
            const rep = buf[1];
            socket.destroy();
            const latency = Date.now() - startTime;
            if (ver === 0x05 && rep === 0x00) {
              return done({ success: true, latency, message: `SOCKS5 代理${prefixMsg}且外网打通！延迟 ${latency}ms` });
            }
            const detail = SOCKS5_REP_REASONS[rep] || `REP code 0x${(rep || 0).toString(16)}`;
            return done({ success: false, latency, message: `SOCKS5 握手通过但外网连通受阻: ${detail}` });
          }
        }
      });

      socket.on('error', err => {
        done({ success: false, message: `连接失败: ${err.message}` });
      });

      socket.once('close', () => {
        done({ success: false, latency: Date.now() - startTime, message: 'SOCKS5 代理服务器提前关闭了连接' });
      });
    } else {
      // HTTP 代理测试
      const headers = { Host: 'www.google.com:443' };
      if (username) {
        headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(`${username}:${password}`).toString('base64');
      }

      const req = http.request({
        host,
        port,
        method: 'CONNECT',
        path: 'www.google.com:443',
        agent: false,
        headers
      });

      req.setTimeout(6000, () => {
        req.destroy();
        done({ success: false, message: '连接 HTTP 代理超时 (6s)' });
      });

      req.on('connect', (res, socket) => {
        const latency = Date.now() - startTime;
        socket.destroy();
        if (res.statusCode >= 200 && res.statusCode < 300) {
          done({ success: true, latency, message: `HTTP 代理连通正常！延迟 ${latency}ms` });
        } else if (res.statusCode === 407) {
          done({ success: false, latency, message: 'HTTP 代理 407: 代理账号或密码错误 (认证失败)' });
        } else {
          done({ success: false, latency, message: `HTTP 代理返回状态码: ${res.statusCode}` });
        }
      });

      // 当代理返回非 200/非 CONNECT 建立时（如 403, 407, 502 等），处理 response 避免卡死超时
      req.on('response', res => {
        const latency = Date.now() - startTime;
        req.destroy();
        if (res.statusCode === 407) {
          done({ success: false, latency, message: 'HTTP 代理 407: 代理账号或密码错误 (认证失败)' });
        } else {
          done({ success: false, latency, message: `HTTP 代理返回状态码: ${res.statusCode}` });
        }
      });

      req.on('error', err => {
        done({ success: false, message: `HTTP 代理连接失败: ${err.message}` });
      });

      req.once('close', () => {
        done({ success: false, latency: Date.now() - startTime, message: 'HTTP 代理服务器提前关闭了连接' });
      });

      req.end();
    }
  });
}

module.exports = { testProxy };

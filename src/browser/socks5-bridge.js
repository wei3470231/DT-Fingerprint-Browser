'use strict';

const net = require('node:net');

/**
 * 本地 SOCKS5 认证中转桥接服务 (解决 Chromium 原生不支持 SOCKS5 用户名/密码认证的问题)
 * 采用严格的 TCP 流式数据缓冲区与状态机，彻底杜绝数据分包、粘包与流水线请求导致的挂起死锁。
 */
function createSocks5AuthBridge(targetHost, targetPort, username, password) {
  return new Promise((resolve, reject) => {
    const cleanHost = String(targetHost || '').trim().replace(/^\[|\]$/g, '');
    const numericPort = Number(targetPort);
    const uBuf = Buffer.from(username || '', 'utf8');
    const pBuf = Buffer.from(password || '', 'utf8');

    if (!cleanHost || !Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
      return reject(new Error('SOCKS5 上游代理地址或端口无效'));
    }
    if (uBuf.length > 255 || pBuf.length > 255) {
      return reject(new Error('SOCKS5 账号或密码长度超过 255 字节'));
    }

    const activeSockets = new Set();
    const server = net.createServer({ pauseOnConnect: false }, clientSocket => {
      activeSockets.add(clientSocket);
      clientSocket.setKeepAlive(true, 15000);
      clientSocket.setNoDelay(true);
      clientSocket.setTimeout(15000);
      let clientBuffer = Buffer.alloc(0);
      let upstreamBuffer = Buffer.alloc(0);
      let stage = 'greeting'; // 'greeting' | 'connect' | 'upstream_connecting' | 'piped' | 'destroyed'
      let clientRequest = null;
      let upstream = null;

      function destroyAll() {
        if (stage === 'destroyed') return;
        stage = 'destroyed';
        try { clientSocket.destroy(); } catch (_) {}
        if (upstream) {
          try { upstream.destroy(); } catch (_) {}
        }
      }

      clientSocket.on('error', destroyAll);
      clientSocket.on('timeout', () => {
        if (stage !== 'piped') destroyAll();
      });
      clientSocket.on('close', hadError => {
        activeSockets.delete(clientSocket);
        if (stage !== 'piped' || hadError) destroyAll();
      });

      function getSocks5PacketLength(buf) {
        if (buf.length < 4) return 0;
        const atyp = buf[3];
        if (atyp === 0x01) {
          // IPv4: 4 (header) + 4 (IPv4) + 2 (Port) = 10
          return 10;
        } else if (atyp === 0x03) {
          // Domain: 4 (header) + 1 (len) + domainLen + 2 (Port)
          if (buf.length < 5) return 0;
          const dlen = buf[4];
          return 4 + 1 + dlen + 2;
        } else if (atyp === 0x04) {
          // IPv6: 4 (header) + 16 (IPv6) + 2 (Port) = 22
          return 22;
        }
        return -1; // 无效类型
      }

      function handleClientData(chunk) {
        if (stage === 'piped' || stage === 'destroyed') return;
        if (clientBuffer.length + chunk.length > 65536) return destroyAll();
        clientBuffer = Buffer.concat([clientBuffer, chunk]);

        if (stage === 'greeting') {
          if (clientBuffer.length < 2) return;
          if (clientBuffer[0] !== 0x05) return destroyAll();
          const nMethods = clientBuffer[1];
          if (clientBuffer.length < 2 + nMethods) return;

          // 消费客户端协商报文
          clientBuffer = clientBuffer.subarray(2 + nMethods);
          stage = 'connect';

          // 响应客户端：无需认证 (0x00)
          clientSocket.write(Buffer.from([0x05, 0x00]));
        }

        if (stage === 'connect') {
          const reqLen = getSocks5PacketLength(clientBuffer);
          if (reqLen === -1) return destroyAll();
          if (reqLen === 0 || clientBuffer.length < reqLen) return;

          clientRequest = clientBuffer.subarray(0, reqLen);
          clientBuffer = clientBuffer.subarray(reqLen);
          stage = 'upstream_connecting';

          // 建立远端上游连接并开启长连接保活
          upstream = net.createConnection({ host: cleanHost, port: numericPort }, () => {
            if (stage === 'destroyed') {
              try { upstream.destroy(); } catch (_) {}
              return;
            }
            upstream.setKeepAlive(true, 15000);
            upstream.setNoDelay(true);
            // 优先提议账号密码认证 (0x02)，同时允许免密服务端回退 (0x00)
            upstream.write(Buffer.from([0x05, 0x02, 0x02, 0x00]));
          });
          activeSockets.add(upstream);
          upstream.setTimeout(15000);

          upstream.on('error', destroyAll);
          upstream.on('timeout', () => {
            if (stage !== 'piped') destroyAll();
          });
          upstream.on('close', hadError => {
            activeSockets.delete(upstream);
            if (stage !== 'piped' || hadError) destroyAll();
          });

          let upstreamStep = 0; // 0: 等待握手响应, 1: 等待认证响应, 2: 等待连接响应

          function handleUpstreamData(upChunk) {
            if (stage === 'piped' || stage === 'destroyed') return;
            if (upstreamBuffer.length + upChunk.length > 16384) return destroyAll();
            upstreamBuffer = Buffer.concat([upstreamBuffer, upChunk]);

            if (upstreamStep === 0) {
              if (upstreamBuffer.length < 2) return;
              if (upstreamBuffer[0] !== 0x05) return destroyAll();
              const method = upstreamBuffer[1];
              upstreamBuffer = upstreamBuffer.subarray(2);

              if (method === 0x02) {
                // 需要账号密码认证
                upstreamStep = 1;
                const authPacket = Buffer.concat([
                  Buffer.from([0x01, uBuf.length]),
                  uBuf,
                  Buffer.from([pBuf.length]),
                  pBuf
                ]);
                upstream.write(authPacket);
              } else if (method === 0x00) {
                // 免密，直接转发客户端 CONNECT 请求
                upstreamStep = 2;
                upstream.write(clientRequest);
              } else {
                return destroyAll();
              }
            }

            if (upstreamStep === 1) {
              if (upstreamBuffer.length < 2) return;
              if (upstreamBuffer[1] !== 0x00) return destroyAll(); // 认证失败
              upstreamBuffer = upstreamBuffer.subarray(2);
              upstreamStep = 2;
              upstream.write(clientRequest);
            }

            if (upstreamStep === 2) {
              const respLen = getSocks5PacketLength(upstreamBuffer);
              if (respLen === -1) return destroyAll();
              if (respLen === 0 || upstreamBuffer.length < respLen) return;

              const connectResp = upstreamBuffer.subarray(0, respLen);
              const extraUpstreamData = upstreamBuffer.subarray(respLen);
              upstreamBuffer = Buffer.alloc(0);

              clientSocket.off('data', handleClientData);
              upstream.off('data', handleUpstreamData);

              // 上游 CONNECT 拒绝：把错误响应回传给客户端后优雅关闭
              if (connectResp[1] !== 0x00) {
                stage = 'destroyed';
                try { clientSocket.end(connectResp); } catch (_) { destroyAll(); }
                try { upstream.destroy(); } catch (_) {}
                return;
              }

              stage = 'piped';
              clientSocket.setTimeout(0);
              upstream.setTimeout(0);

              // 转发连接成功响应回本地客户端
              clientSocket.write(connectResp);

              // 如果客户端在握手期已有流水线堆积数据（例如 TLS Client Hello），转发给远端
              if (clientBuffer.length > 0) {
                upstream.write(clientBuffer);
                clientBuffer = Buffer.alloc(0);
              }

              // 如果远端在 CONNECT 响应中已粘带业务首包，转发给本地客户端
              if (extraUpstreamData.length > 0) {
                clientSocket.write(extraUpstreamData);
              }

              // 双向全双工管道打通
              clientSocket.pipe(upstream);
              upstream.pipe(clientSocket);
            }
          }

          upstream.on('data', handleUpstreamData);
        }
      }

      clientSocket.on('data', handleClientData);
    });

    server.on('close', () => {
      for (const s of activeSockets) {
        try { s.destroy(); } catch (_) {}
      }
      activeSockets.clear();
    });

    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, port });
    });

    server.on('error', reject);
  });
}

module.exports = { createSocks5AuthBridge };

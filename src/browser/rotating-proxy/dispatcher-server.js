'use strict';

const net = require('node:net');
const http = require('node:http');

/**
 * 本地多路动态代理分发调度器 (Local Dynamic Rotating Dispatcher)
 * - 拦截来自 Chromium 的每一个网络连接
 * - 为每一次新连接动态随机指派一个独立的上游代理 (支持 SOCKS5 / HTTP，含认证透传)
 * - 毫秒级建立双向数据隧道，支持自动故障重试
 */
class RotatingDispatcherServer {
  constructor(proxyPool, options = {}) {
    this.pool = proxyPool;
    this.port = 0;
    this.ports = [];
    this.servers = [];
    this.portCount = options.portCount || 3; // 默认开设 3 个独立分发端口，打破 Chromium 单端口连接池复用
    this.connectTimeout = options.connectTimeout || options.handshakeTimeout || 3000; // 单个上游握手超时 3 秒 (3000ms)，超过 3 秒立即切换
    this.handshakeTimeout = this.connectTimeout;
    this.idleTimeout = options.idleTimeout !== undefined ? options.idleTimeout : 60000; // 合理空闲超时 60 秒，避免误杀 WebSocket / SSE / 高延迟请求
    this.maxRetries = options.maxRetries !== undefined ? options.maxRetries : 3; // 默认重试 3 次，每次随机抽取一条
    this.activeConnections = new Set();
  }

  /**
   * 启动本地监听 (同时开设多个独立端口)
   */
  start() {
    return new Promise((resolve, reject) => {
      this.servers = [];
      this.ports = [];
      const createdServers = [];
      let startedCount = 0;
      let hasError = false;

      const abortAll = () => {
        for (const s of createdServers) {
          try { s.close(); } catch (_) {}
        }
        this.servers = [];
        this.ports = [];
        this.server = null;
      };

      for (let i = 0; i < this.portCount; i++) {
        const server = net.createServer({ pauseOnConnect: false }, clientSocket => {
          this.handleClientSocket(clientSocket);
        });
        createdServers.push(server);

        server.on('error', err => {
          console.error('[RotatingDispatcher] 本地服务异常:', err.message);
          if (!hasError) {
            hasError = true;
            abortAll();
            reject(err);
          }
        });

        // 绑定到 127.0.0.1 上的随机可用端口
        server.listen(0, '127.0.0.1', () => {
          if (hasError) {
            try { server.close(); } catch (_) {}
            return;
          }
          const addr = server.address();
          this.ports.push(addr.port);
          this.servers.push(server);
          startedCount++;

          if (startedCount === this.portCount) {
            this.port = this.ports[0];
            this.server = this.servers[0];
            console.log(`[RotatingDispatcher] 动态轮换代理分发器已就绪 @ 127.0.0.1:[${this.ports.join(', ')}] (开设 ${this.ports.length} 个独立分发端口，已挂载 ${this.pool.getCount()} 条代理)`);
            resolve(this.port);
          }
        });
      }
    });
  }

  /**
   * 关闭分发器并清理所有正在进行的连接
   */
  close() {
    for (const s of this.servers) {
      try {
        s.close();
      } catch (_) {}
    }
    this.servers = [];
    this.ports = [];
    this.server = null;

    for (const socket of this.activeConnections) {
      try {
        socket.destroy();
      } catch (_) {}
    }
    this.activeConnections.clear();
  }

  /**
   * 处理进入的客户端连接
   */
  handleClientSocket(clientSocket) {
    this.activeConnections.add(clientSocket);

    let clientBuffer = Buffer.alloc(0);
    let isHandled = false;

    const cleanup = () => {
      this.activeConnections.delete(clientSocket);
      try { clientSocket.destroy(); } catch (_) {}
    };

    clientSocket.once('error', cleanup);
    clientSocket.once('close', cleanup);

    const onClientData = chunk => {
      if (isHandled) return;
      clientBuffer = Buffer.concat([clientBuffer, chunk]);

      // 检测是否为 HTTP CONNECT 请求 (HTTPS 隧道握手)
      const headerEnd = clientBuffer.indexOf('\r\n\r\n');
      if (headerEnd !== -1) {
        const headerStr = clientBuffer.subarray(0, headerEnd).toString('utf8');
        const firstLine = headerStr.split('\r\n')[0] || '';
        const match = firstLine.match(/^CONNECT\s+(\[[^\]]+\]|[^:\s]+)(?::(\d+))?\s+HTTP/i);

        if (match) {
          isHandled = true;
          clientSocket.pause();
          clientSocket.off('data', onClientData);
          const targetHost = match[1].replace(/^\[|\]$/g, '');
          const targetPort = Number(match[2]) || 443;
          if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
            this.sendHttpError(clientSocket, 400, 'Bad Request: Invalid Port');
            return;
          }
          const initialPayload = clientBuffer.subarray(headerEnd + 4);
          clientBuffer = Buffer.alloc(0);

          this.dispatchTunnel(clientSocket, targetHost, targetPort, initialPayload);
          return;
        }

        // 普通 HTTP 代理请求 (GET http://host:port/... 或 GET /path ...)
        const httpMatch = firstLine.match(/^(GET|POST|HEAD|PUT|DELETE|OPTIONS|PATCH)\s+(?:http:\/\/(\[[^\]]+\]|[^/:\s]+)(?::(\d+))?)?(\/[^\s]*)?\s+HTTP/i);
        if (httpMatch) {
          isHandled = true;
          clientSocket.pause();
          clientSocket.off('data', onClientData);
          const hostFromHeader = this.extractHostAndPort(headerStr);
          const targetHost = (httpMatch[2] ? httpMatch[2].replace(/^\[|\]$/g, '') : '') || hostFromHeader.host;
          const targetPort = Number(httpMatch[3]) || hostFromHeader.port || 80;

          if (targetHost && Number.isInteger(targetPort) && targetPort >= 1 && targetPort <= 65535) {
            const payload = clientBuffer;
            clientBuffer = Buffer.alloc(0);
            this.dispatchTunnel(clientSocket, targetHost, targetPort, payload, true);
            return;
          }
          this.sendHttpError(clientSocket, 400, 'Bad Request: Missing Host');
          return;
        }

        // 收到完整请求头但既非 CONNECT 也非支持的 HTTP 方法
        isHandled = true;
        clientSocket.off('data', onClientData);
        this.sendHttpError(clientSocket, 400, 'Bad Request');
        return;
      }

      // 如果数据超出 16KB 仍无法识别有效 HTTP 头部，安全关闭
      if (clientBuffer.length > 16384 && !isHandled) {
        cleanup();
      }
    };

    clientSocket.on('data', onClientData);
  }

  extractHostAndPort(headerStr) {
    const lines = headerStr.split('\r\n');
    for (const line of lines) {
      if (/^Host:\s*/i.test(line)) {
        const raw = line.replace(/^Host:\s*/i, '').trim();
        const ipv6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
        if (ipv6) {
          return { host: ipv6[1].trim(), port: ipv6[2] ? Number(ipv6[2]) : 0 };
        }
        const colon = raw.lastIndexOf(':');
        if (colon > 0 && /^\d{1,5}$/.test(raw.slice(colon + 1))) {
          return { host: raw.slice(0, colon).trim(), port: Number(raw.slice(colon + 1)) };
        }
        return { host: raw, port: 0 };
      }
    }
    return { host: '', port: 0 };
  }

  extractHostHeader(headerStr) {
    return this.extractHostAndPort(headerStr).host;
  }

  /**
   * 调度转发核心：为每一次新连接从池中抽取随机代理，并建立上游管道
   * 支持握手超过 3 秒立即超时并切换池内其他随机 IP，默认重试 3 次
   */
  async dispatchTunnel(clientSocket, targetHost, targetPort, initialPayload, isRawHttp = false) {
    if (this.pool.getCount() === 0) {
      console.warn('[RotatingDispatcher] 代理池中无可用代理！');
      this.sendHttpError(clientSocket, 502, 'Bad Gateway: Empty Proxy Pool');
      return;
    }

    // 默认重试 3 次 (即首次连接 + 3 次重试 = 最多尝试 4 条候选代理)
    const maxRetries = this.maxRetries;
    const totalAttempts = 1 + maxRetries;
    const candidates = this.pool.getCandidates(totalAttempts);

    // 如果代理池条目较少（例如仅有 2 条），使用 getProxy 补齐候选项，确保完整重试 3 次
    while (candidates.length < totalAttempts && this.pool.getCount() > 0) {
      const extra = this.pool.getProxy();
      if (extra) candidates.push(extra);
      else break;
    }

    let connected = false;

    for (let attempt = 0; attempt < candidates.length; attempt++) {
      if (clientSocket.destroyed || !clientSocket.writable) {
        return;
      }

      const upstreamProxy = candidates[attempt];
      const attemptLabel = attempt === 0 ? '首选尝试' : `第 ${attempt}/${maxRetries} 次重试`;

      try {
        const upstreamSocket = await this.connectViaProxy(upstreamProxy, targetHost, targetPort);
        if (clientSocket.destroyed || !clientSocket.writable) {
          try { upstreamSocket.destroy(); } catch (_) {}
          return;
        }
        connected = true;
        this.activeConnections.add(upstreamSocket);

        if (!isRawHttp) {
          // HTTPS CONNECT 成功，回复 200 建立隧道并提示关闭长连接
          clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: DT-Rotating-Dispatcher\r\nProxy-Connection: close\r\nConnection: close\r\n\r\n');
        }

        if (initialPayload && initialPayload.length > 0) {
          upstreamSocket.write(initialPayload);
        }

        // 双向管道数据直通（pipe 会自动恢复已暂停的 clientSocket，无丢包）
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.pipe(clientSocket);

        // 关键增强：为解决 Chromium HTTP/2 和 Keep-Alive 连接池长久保持导致多标签页/多次刷新复用旧 IP 的问题：
        // 增加数据活动感应空闲超时计时器 (默认 60000ms)。在隧道完全空闲后自动优雅释放资源，
        // 同时支持 TCP Keep-Alive 保活，避免过早中断 WebSocket、SSE 流式响应与高延迟长请求。
        const idleTimeoutMs = this.idleTimeout || 60000;
        let idleTimer = null;
        let closeForceTimer = null;
        const resetIdleTimer = () => {
          if (idleTimer) clearTimeout(idleTimer);
          idleTimer = setTimeout(() => {
            try { clientSocket.end(); } catch (_) {}
            try { upstreamSocket.end(); } catch (_) {}
            closeForceTimer = setTimeout(() => {
              try { clientSocket.destroy(); } catch (_) {}
              try { upstreamSocket.destroy(); } catch (_) {}
            }, 3000);
            if (closeForceTimer.unref) closeForceTimer.unref();
          }, idleTimeoutMs);
        };

        try { clientSocket.setKeepAlive(true, 10000); } catch (_) {}
        try { upstreamSocket.setKeepAlive(true, 10000); } catch (_) {}

        clientSocket.on('data', resetIdleTimer);
        upstreamSocket.on('data', resetIdleTimer);
        resetIdleTimer();

        const clearTimers = () => {
          if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
          if (closeForceTimer) { clearTimeout(closeForceTimer); closeForceTimer = null; }
        };

        const destroyBoth = () => {
          clearTimers();
          this.activeConnections.delete(upstreamSocket);
          try { clientSocket.destroy(); } catch (_) {}
          try { upstreamSocket.destroy(); } catch (_) {}
        };

        upstreamSocket.once('error', destroyBoth);
        clientSocket.once('error', destroyBoth);
        upstreamSocket.once('close', hadError => {
          this.activeConnections.delete(upstreamSocket);
          if (hadError) destroyBoth();
          else if (clientSocket.destroyed) clearTimers();
        });
        clientSocket.once('close', hadError => {
          if (hadError) destroyBoth();
          else if (upstreamSocket.destroyed) clearTimers();
        });

        break;
      } catch (err) {
        console.warn(`[RotatingDispatcher] 代理节点 [${upstreamProxy.type}://${upstreamProxy.host}:${upstreamProxy.port}] (${attemptLabel}) 握手失败/超时: ${err.message}，立即切换池内其他随机 IP 重试...`);
      }
    }

    if (!connected) {
      this.sendHttpError(clientSocket, 504, 'Gateway Timeout: All Candidate Proxies Failed (握手超时或全部候选项连接断开)');
    }
  }

  /**
   * 向上游代理发起连接并完成协议握手 (握手超过 3 秒立即超时并切换池内其他 IP，绝不无限等待)
   */
  connectViaProxy(proxy, targetHost, targetPort) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let socket = null;

      // 握手超过 3 秒立即超时并切换，绝不无限等待
      const timeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          if (socket) {
            try { socket.destroy(); } catch (_) {}
          }
          reject(new Error(`连接与握手超时 (超过 ${this.handshakeTimeout / 1000} 秒)`));
        }
      }, this.handshakeTimeout);

      try {
        socket = net.createConnection({ host: proxy.host, port: Number(proxy.port) }, () => {
          if (settled) {
            try { socket.destroy(); } catch (_) {}
            return;
          }

          if (proxy.type === 'socks5') {
            this.performSocks5Handshake(socket, proxy, targetHost, targetPort, (err) => {
              clearTimeout(timeout);
              if (settled) return;
              settled = true;
              if (err) {
                try { socket.destroy(); } catch (_) {}
                return reject(err);
              }
              resolve(socket);
            });
          } else {
            // 默认 HTTP CONNECT 隧道代理
            this.performHttpConnectHandshake(socket, proxy, targetHost, targetPort, (err) => {
              clearTimeout(timeout);
              if (settled) return;
              settled = true;
              if (err) {
                try { socket.destroy(); } catch (_) {}
                return reject(err);
              }
              resolve(socket);
            });
          }
        });

        socket.once('error', err => {
          clearTimeout(timeout);
          if (!settled) {
            settled = true;
            try { socket.destroy(); } catch (_) {}
            reject(err);
          }
        });

        socket.once('close', () => {
          clearTimeout(timeout);
          if (!settled) {
            settled = true;
            try { socket.destroy(); } catch (_) {}
            reject(new Error('上游代理连接中断 (Connection closed unexpectedly)'));
          }
        });
      } catch (err) {
        clearTimeout(timeout);
        if (!settled) {
          settled = true;
          reject(err);
        }
      }
    });
  }

  /**
   * 执行 SOCKS5 上游代理握手
   */
  performSocks5Handshake(socket, proxy, targetHost, targetPort, callback) {
    let step = 0; // 0: greeting, 1: auth (if needed), 2: connect
    let buf = Buffer.alloc(0);

    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);

      if (step === 0) {
        if (buf.length < 2) return;
        if (buf[0] !== 0x05) {
          cleanup();
          return callback(new Error('上游不是有效 SOCKS5 服务'));
        }
        const method = buf[1];
        buf = buf.slice(2);

        if (method === 0x02) {
          // 用户名密码认证
          step = 1;
          const uBuf = Buffer.from(proxy.username || '', 'utf8');
          const pBuf = Buffer.from(proxy.password || '', 'utf8');
          if (uBuf.length > 255 || pBuf.length > 255) {
            cleanup();
            return callback(new Error('上游 SOCKS5 账号或密码长度超过 255 字节'));
          }
          const authReq = Buffer.concat([
            Buffer.from([0x01, uBuf.length]),
            uBuf,
            Buffer.from([pBuf.length]),
            pBuf
          ]);
          socket.write(authReq);
          return;
        } else if (method === 0x00) {
          // 无需认证，直接连接目标
          step = 2;
          try {
            this.sendSocks5ConnectRequest(socket, targetHost, targetPort);
          } catch (err) {
            cleanup();
            return callback(err);
          }
          return;
        } else {
          cleanup();
          return callback(new Error(`上游 SOCKS5 要求的认证方式不支持: ${method}`));
        }
      }

      if (step === 1) {
        if (buf.length < 2) return;
        if (buf[1] !== 0x00) {
          cleanup();
          return callback(new Error('上游 SOCKS5 用户名或密码认证被拒绝'));
        }
        buf = buf.slice(2);
        step = 2;
        try {
          this.sendSocks5ConnectRequest(socket, targetHost, targetPort);
        } catch (err) {
          cleanup();
          return callback(err);
        }
        return;
      }

      if (step === 2) {
        if (buf.length < 4) return;
        if (buf[1] !== 0x00) {
          cleanup();
          return callback(new Error(`上游 SOCKS5 连接目标失败，错误码: 0x${buf[1].toString(16)}`));
        }

        // 判定 SOCKS5 响应完整长度
        const atyp = buf[3];
        let totalLen = 0;
        if (atyp === 0x01) totalLen = 10;
        else if (atyp === 0x03) {
          if (buf.length < 5) return;
          totalLen = 5 + buf[4] + 2;
        } else if (atyp === 0x04) totalLen = 22;
        else {
          cleanup();
          return callback(new Error(`上游 SOCKS5 返回无效地址类型: 0x${atyp.toString(16)}`));
        }

        if (buf.length < totalLen) return;

        const leftover = buf.subarray(totalLen);
        // 握手圆满完成！将粘包余留数据退回流缓冲区
        cleanup();
        if (leftover.length > 0) socket.unshift(leftover);
        callback(null);
      }
    };

    const cleanup = () => {
      socket.removeListener('data', onData);
    };

    socket.on('data', onData);

    // 发起初始协商 (支持无密 0x00 与密码 0x02)
    const hasAuth = Boolean(proxy.username);
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
  }

  ipv6ToBuffer(address) {
    const raw = String(address).replace(/^\[|\]$/g, '').split('%')[0];
    let normalized = raw;
    const lastColon = normalized.lastIndexOf(':');
    if (normalized.includes('.') && lastColon !== -1) {
      const ipv4Parts = normalized.slice(lastColon + 1).split('.').map(Number);
      const hi = ((ipv4Parts[0] << 8) | ipv4Parts[1]).toString(16);
      const lo = ((ipv4Parts[2] << 8) | ipv4Parts[3]).toString(16);
      normalized = normalized.slice(0, lastColon + 1) + hi + ':' + lo;
    }
    const halves = normalized.split('::');
    const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const right = halves.length > 1 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const fill = Math.max(0, 8 - left.length - right.length);
    const groups = [...left, ...new Array(fill).fill('0'), ...right];
    const buf = Buffer.alloc(16);
    for (let i = 0; i < 8; i++) {
      buf.writeUInt16BE(parseInt(groups[i] || '0', 16) & 0xffff, i * 2);
    }
    return buf;
  }

  sendSocks5ConnectRequest(socket, targetHost, targetPort) {
    const cleanHost = String(targetHost || '').replace(/^\[|\]$/g, '');
    const numericPort = Number(targetPort);
    if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
      throw new Error(`无效的目标端口: ${targetPort}`);
    }
    const isIp = net.isIP(cleanHost);
    let destBuf;
    if (isIp === 4) {
      destBuf = Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x01]),
        Buffer.from(cleanHost.split('.').map(Number)),
        this.portToBuffer(numericPort)
      ]);
    } else if (isIp === 6) {
      destBuf = Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x04]),
        this.ipv6ToBuffer(cleanHost),
        this.portToBuffer(numericPort)
      ]);
    } else {
      const hostBuf = Buffer.from(cleanHost, 'utf8');
      if (hostBuf.length === 0 || hostBuf.length > 255) {
        throw new Error(`无效的目标域名长度: ${hostBuf.length}`);
      }
      destBuf = Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]),
        hostBuf,
        this.portToBuffer(numericPort)
      ]);
    }
    socket.write(destBuf);
  }

  portToBuffer(port) {
    const buf = Buffer.alloc(2);
    buf.writeUInt16BE(Number(port), 0);
    return buf;
  }

  /**
   * 执行 HTTP CONNECT 上游代理握手
   */
  performHttpConnectHandshake(socket, proxy, targetHost, targetPort, callback) {
    const cleanHost = String(targetHost || '').replace(/^\[|\]$/g, '');
    const authority = net.isIP(cleanHost) === 6 ? `[${cleanHost}]:${targetPort}` : `${cleanHost}:${targetPort}`;
    let headers = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n`;
    if (proxy.username) {
      const auth = Buffer.from(`${proxy.username}:${proxy.password || ''}`).toString('base64');
      headers += `Proxy-Authorization: Basic ${auth}\r\n`;
    }
    headers += 'Proxy-Connection: keep-alive\r\n\r\n';

    let resBuf = Buffer.alloc(0);
    const onData = chunk => {
      if (resBuf.length + chunk.length > 16384) {
        cleanup();
        return callback(new Error('上游 HTTP 代理响应头过大'));
      }
      resBuf = Buffer.concat([resBuf, chunk]);
      const headerEnd = resBuf.indexOf('\r\n\r\n');
      if (headerEnd !== -1) {
        cleanup();
        const headerStr = resBuf.subarray(0, headerEnd).toString('utf8');
        const leftover = resBuf.subarray(headerEnd + 4);
        const statusCode = Number((headerStr.match(/^HTTP\/\d\.\d\s+(\d+)/i) || [])[1]);

        if (statusCode >= 200 && statusCode < 300) {
          if (leftover.length > 0) socket.unshift(leftover);
          callback(null);
        } else {
          callback(new Error(`上游 HTTP 代理拒绝 CONNECT 隧道请求 (状态码: ${statusCode})`));
        }
      }
    };

    const cleanup = () => {
      socket.removeListener('data', onData);
    };

    socket.on('data', onData);
    socket.write(headers);
  }

  sendHttpError(socket, code, msg) {
    try {
      const body = `${msg}\n`;
      socket.end(`HTTP/1.1 ${code} ${http.STATUS_CODES[code]}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
    } catch (_) {}
  }
}

module.exports = { RotatingDispatcherServer };

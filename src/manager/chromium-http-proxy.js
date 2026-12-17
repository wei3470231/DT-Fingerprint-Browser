'use strict';

const { fork } = require('node:child_process');
const http = require('node:http');

function request(worker, payload) {
  return new Promise((resolve, reject) => {
    function finish(error, value) {
      clearTimeout(timeout);
      worker.off('exit', failed);
      worker.off('disconnect', failed);
      worker.off('error', failed);
      worker.off('message', reply);
      if (error) reject(error);
      else resolve(value);
    }
    const failed = () => finish(new Error('Chromium HTTP 代理认证桥无法启动。'));
    const reply = value => value ? finish(null, value) : failed();
    const timeout = setTimeout(failed, 10000);
    worker.once('exit', failed);
    worker.once('disconnect', failed);
    worker.once('error', failed);
    worker.once('message', reply);
    worker.send(payload, error => { if (error) failed(); });
  });
}

async function startChromiumHttpProxy(credentials) {
  // Keep credentials on private IPC, not on the browser or helper command line.
  const worker = fork(__filename, [], {
    detached: true,
    execArgv: [],
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  worker.on('error', () => {});
  const abort = () => worker.kill();
  try {
    const port = await request(worker, credentials);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('Chromium HTTP 代理认证桥未返回有效端口。');
    }
    return {
      port,
      abort,
      async follow(pid) {
        await request(worker, pid);
        worker.disconnect();
        worker.unref();
      },
    };
  } catch (error) {
    abort();
    throw error;
  }
}

function createHttpProxyServer(credentials) {
  const upstreamHost = String(credentials.host || '').trim().replace(/^\[|\]$/g, '');
  const upstreamPort = Number(credentials.port);
  const authorization = 'Basic ' + Buffer.from(`${credentials.username}:${credentials.password || ''}`).toString('base64');

  const server = http.createServer((clientRequest, clientResponse) => {
    const requestUrl = /^http:\/\//i.test(clientRequest.url)
      ? clientRequest.url
      : `http://${clientRequest.headers.host || ''}${clientRequest.url}`;
    const headers = { ...clientRequest.headers, 'proxy-authorization': authorization };
    delete headers['proxy-connection'];

    const upstreamRequest = http.request({
      hostname: upstreamHost,
      port: upstreamPort,
      method: clientRequest.method,
      path: requestUrl,
      headers,
      agent: false,
      timeout: 20000,
    });

    const cleanup = () => {
      upstreamRequest.destroy();
    };
    clientRequest.on('error', cleanup);
    clientRequest.on('aborted', cleanup);
    clientResponse.on('error', cleanup);
    clientResponse.on('close', () => {
      if (!clientResponse.writableEnded) cleanup();
    });

    upstreamRequest.once('response', upstreamResponse => {
      upstreamResponse.on('error', () => {
        if (!clientResponse.destroyed) clientResponse.destroy();
      });
      if (!clientResponse.headersSent) {
        clientResponse.writeHead(upstreamResponse.statusCode || 502, upstreamResponse.statusMessage, upstreamResponse.headers);
      }
      upstreamResponse.pipe(clientResponse);
    });
    upstreamRequest.once('timeout', () => {
      upstreamRequest.destroy(new Error('Upstream HTTP proxy timeout'));
    });
    upstreamRequest.once('error', () => {
      if (!clientResponse.headersSent && !clientResponse.destroyed) {
        clientResponse.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
        clientResponse.end('Upstream HTTP proxy connection failed.');
      } else if (!clientResponse.destroyed) {
        clientResponse.destroy();
      }
    });
    clientRequest.pipe(upstreamRequest);
  });

  server.on('clientError', (_error, socket) => {
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      else socket.destroy();
    } catch (_) {
      try { socket.destroy(); } catch (_) {}
    }
  });

  server.on('connect', (clientRequest, clientSocket, clientHead) => {
    const target = clientRequest.url;
    let upstreamSocketRef = null;
    let settled = false;
    let piped = false;

    const upstreamRequest = http.request({
      hostname: upstreamHost,
      port: upstreamPort,
      method: 'CONNECT',
      path: target,
      headers: {
        host: target,
        'proxy-authorization': authorization,
        'proxy-connection': 'keep-alive',
      },
      agent: false,
      timeout: 20000,
    });

    const destroyAll = () => {
      settled = true;
      upstreamRequest.destroy();
      if (upstreamSocketRef && !upstreamSocketRef.destroyed) upstreamSocketRef.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };

    const onSocketClose = hadError => {
      if (!piped || hadError) destroyAll();
    };

    // 必须在发起上游连接前就绑定 clientSocket 错误/关闭监听，避免 Chromium 预连接中止触发未捕获异常导致代理桥崩溃
    clientSocket.on('error', destroyAll);
    clientSocket.on('close', onSocketClose);
    clientRequest.on('error', destroyAll);

    upstreamRequest.once('timeout', () => {
      upstreamRequest.destroy(new Error('Upstream CONNECT timeout'));
    });

    upstreamRequest.once('connect', (upstreamResponse, upstreamSocket, upstreamHead) => {
      upstreamSocketRef = upstreamSocket;
      upstreamSocket.on('error', destroyAll);
      upstreamSocket.on('close', onSocketClose);

      if (settled || clientSocket.destroyed) {
        upstreamSocket.destroy();
        return;
      }
      settled = true;

      if (upstreamResponse.statusCode >= 200 && upstreamResponse.statusCode < 300) {
        piped = true;
        clientSocket.setNoDelay(true);
        upstreamSocket.setNoDelay(true);
        clientSocket.setTimeout(0);
        upstreamSocket.setTimeout(0);
        // RFC 9110 §9.3.6: 2xx CONNECT 响应不携带 Content-Length / Transfer-Encoding 等可能破坏隧道的头
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (upstreamHead.length) clientSocket.write(upstreamHead);
        if (clientHead.length) upstreamSocket.write(clientHead);
        clientSocket.pipe(upstreamSocket);
        upstreamSocket.pipe(clientSocket);
      } else {
        upstreamSocket.off('close', onSocketClose);
        const statusMessage = upstreamResponse.statusMessage || http.STATUS_CODES[upstreamResponse.statusCode] || '';
        clientSocket.end(`HTTP/1.1 ${upstreamResponse.statusCode} ${statusMessage}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
        upstreamSocket.destroy();
      }
    });
    upstreamRequest.once('error', () => {
      if (!settled && !clientSocket.destroyed) {
        settled = true;
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      }
    });
    upstreamRequest.end();
  });

  return server;
}

function closeServer(server) {
  try { server.close(); } catch (_) {}
  process.exit(0);
}

const exitBeforeAttach = () => process.exit(0);

async function serve(credentials) {
  const server = createHttpProxyServer(credentials);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.on('error', () => {});
  const port = server.address().port;

  process.once('message', pid => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return closeServer(server);
    process.off('disconnect', exitBeforeAttach);
    setInterval(() => {
      try { process.kill(pid, 0); }
      catch (error) { if (error.code !== 'EPERM') closeServer(server); }
    }, 1000);
    process.send(true);
  });
  process.send(port);
}

if (require.main === module && process.connected) {
  process.once('disconnect', exitBeforeAttach);
  process.once('message', credentials => {
    serve(credentials).catch(() => process.exit(1));
  });
}

module.exports = { startChromiumHttpProxy };

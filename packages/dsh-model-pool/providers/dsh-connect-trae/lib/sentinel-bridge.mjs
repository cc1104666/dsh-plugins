import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export function loadBridgeConfig() {
  const file = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-data', 'dsh-connect-trae-sentinel', 'bridge.json');
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(file, JSON.stringify({ apiKey: randomBytes(32).toString('base64url'), ports: { cn: 43810, enterprise: 43811, ai: 43812 } }, null, 2), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const config = JSON.parse(readFileSync(file, 'utf8'));
  if (typeof config.apiKey !== 'string' || config.apiKey.length < 32) throw new Error('哨兵桥接密钥配置无效');
  return config;
}

export function createSentinelBridge({ panel, shim, secret, logger, config = loadBridgeConfig() }) {
  const port = config.ports[panel];
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('哨兵桥接端口配置无效');
  const expected = Buffer.from(`Bearer ${config.apiKey}`);
  const sockets = new Set();
  const server = createServer((incoming, outgoing) => {
    const offered = Buffer.from(incoming.headers.authorization || '');
    if (offered.length !== expected.length || !timingSafeEqual(offered, expected)) {
      outgoing.writeHead(401, { 'content-type': 'application/json' });
      outgoing.end(JSON.stringify({ error: { message: '哨兵桥接 API Key 无效', type: 'authentication_error' } }));
      return;
    }
    const path = incoming.url;
    if (!((incoming.method === 'GET' && ['/healthz', '/v1/models', '/v1/models/'].includes(path)) || (incoming.method === 'POST' && ['/v1/chat/completions', '/v1/chat/completions/'].includes(path)))) {
      outgoing.writeHead(404);
      outgoing.end();
      return;
    }
    const address = shim.address();
    if (!address || typeof address === 'string') {
      outgoing.writeHead(503);
      outgoing.end('Trae 内部服务尚未就绪');
      return;
    }
    // 固定外部凭据只在这里换为插件内部的临时凭据，内部凭据不落盘。
    const headers = { authorization: `Bearer ${secret}`, host: `127.0.0.1:${address.port}` };
    for (const name of ['content-type', 'content-length', 'accept']) {
      if (incoming.headers[name] !== undefined) headers[name] = incoming.headers[name];
    }
    const upstream = request({ hostname: '127.0.0.1', port: address.port, path, method: incoming.method, headers }, (response) => {
      outgoing.writeHead(response.statusCode || 502, response.headers);
      response.on('error', () => outgoing.destroy());
      response.pipe(outgoing);
    });
    upstream.on('error', () => {
      if (outgoing.headersSent) outgoing.destroy();
      else {
        outgoing.writeHead(502, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify({ error: { message: 'Trae 内部服务连接失败' } }));
      }
    });
    incoming.on('aborted', () => upstream.destroy());
    outgoing.on('close', () => { if (!outgoing.writableFinished) upstream.destroy(); });
    incoming.pipe(upstream);
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const ready = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      logger?.info(`Trae 哨兵桥接已启动：${panel} http://127.0.0.1:${server.address().port}/v1`);
      resolve();
    });
  });
  return {
    ready,
    address: () => server.address(),
    close: () => new Promise((resolve, reject) => {
      for (const socket of sockets) socket.destroy();
      if (!server.listening) { resolve(); return; }
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

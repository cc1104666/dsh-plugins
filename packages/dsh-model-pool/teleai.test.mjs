import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createGateway } from './gateway.mjs';
import { openStore } from './store.mjs';
import { createRelay } from './providers/dsh-teleai/lib/relay.js';
import { computeSignature } from './providers/dsh-teleai/lib/sign.js';

const token = `test:${Buffer.from('{"alg":"HS256"}').toString('base64url')}.${Buffer.from('{"exp":9999999999}').toString('base64url')}.${'a'.repeat(43)}`;
const completion = { model: 'chat-flash', choices: [{ index: 0, message: { role: 'assistant', content: 'local mock' }, finish_reason: 'stop' }] };

async function setup(t, accounts, fetchImpl) {
  const relay = createRelay({ getConfig: () => ({ accounts, timeoutMs: 3000 }), getModels: () => [{ id: 'chat-flash', name: '极速' }], fetchImpl });
  await relay.start(43699);
  const backup = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(completion)); });
  await new Promise(resolve => backup.listen(0, '127.0.0.1', resolve));
  const config = { apiKey: 'test-call', adminKey: 'test-admin', sources: [
    { id: 'teleai', baseUrl: relay.baseURL, auth: 'none', enabled: true },
    { id: 'backup', baseUrl: `http://127.0.0.1:${backup.address().port}/v1`, auth: 'none', enabled: true },
  ], pools: [{ id: 'pool', enabled: true, members: [{ source: 'teleai', model: 'chat-flash', enabled: true }, { source: 'backup', model: 'backup-model', enabled: true }] }] };
  const gateway = createGateway({ port: 0, store: { get: () => structuredClone(config), key: () => '', revision: () => 'test' }, logger: { warn() {} } });
  await gateway.listen();
  t.after(async () => { await gateway.close(); relay.close(); backup.closeAllConnections(); await new Promise(resolve => backup.close(resolve)); });
  return { gateway, call: () => fetch(`http://127.0.0.1:${gateway.server.address().port}/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer test-call', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'pool', messages: [{ role: 'user', content: 'local test' }] }) }) };
}

test('TeleAI 经统一出口调用，签名对应实际请求字节，先切账号再切平台', async t => {
  const seen = [];
  const accounts = [{ id: 'a', token, installId: 'first', enabled: true }, { id: 'b', token, installId: 'second', enabled: true }];
  const { gateway, call } = await setup(t, accounts, async (url, options) => {
    seen.push(options.headers['x-superagent-install-id']);
    const signature = computeSignature({ token, installId: options.headers['x-superagent-install-id'], method: options.method, signPath: new URL(url).pathname, body: options.body, appVersion: options.headers['x-app-version'], ts: options.headers['x-superagent-timestamp'], nonce: options.headers['x-superagent-nonce'] });
    assert.equal(options.headers['x-superagent-signature'], signature.signature);
    assert.equal(JSON.parse(options.body).model, 'chat-flash');
    if (seen.length === 1) return Response.json({ error: { message: 'exhausted' } }, { status: 402 });
    assert.equal(options.signal.aborted, false);
    return Response.json(completion);
  });
  assert.deepEqual((await gateway.discover())[0].models, ['chat-flash']);
  const response = await call();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-model-pool-source'), 'teleai');
  assert.equal((await response.json()).model, 'pool');
  assert.deepEqual(seen, ['first', 'second']);
});

test('TeleAI 无账号或全部额度耗尽时，统一出口切换其他平台', async t => {
  for (const accounts of [[], [{ id: 'a', token, installId: 'one', enabled: true }]]) {
    const { gateway, call } = await setup(t, accounts, async () => Response.json({ error: { message: 'exhausted' } }, { status: 402 }));
    const response = await call();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-model-pool-source'), 'backup');
    const state = gateway.state();
    assert.equal(state.health[0].source, 'teleai');
    assert.equal(state.health[0].category, 'exhausted');
  }
});

test('升级只新增 TeleAI 平台，保留密钥、模型池与顺序；移除后不重复迁移', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-pool-teleai-'));
  try {
    const previous = openStore(directory).get();
    delete previous.teleaiSourceAdded;
    previous.sources = previous.sources.filter(source => source.id !== 'teleai');
    previous.pools = [{ id: 'saved', enabled: true, members: [{ source: 'trae', model: 'old', enabled: false }, { source: 'workbuddy', model: 'old', enabled: true }] }];
    writeFileSync(join(directory, 'config.json'), JSON.stringify(previous));
    const store = openStore(directory);
    const migrated = store.get();
    assert.equal(migrated.sources.at(-1).id, 'teleai');
    assert.deepEqual(migrated.pools, previous.pools);
    assert.equal(migrated.apiKey, previous.apiKey);
    assert.equal(migrated.adminKey, previous.adminKey);
    const backups = readdirSync(directory).filter(name => name.startsWith('config.pre-teleai.'));
    assert.equal(backups.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(directory, backups[0]), 'utf8')), previous);
    migrated.sources = migrated.sources.filter(source => source.id !== 'teleai');
    store.save(migrated, store.revision());
    assert.ok(!openStore(directory).get().sources.some(source => source.id === 'teleai'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGateway, classify } from './gateway.mjs';
import { openStore, validateConfig } from './store.mjs';

const apiKey = 'caller-test-key';
const adminKey = 'admin-test-key';
const quiet = { warn() {} };
const complete = (text = 'OK') => ({ id: 'test', object: 'chat.completion', model: 'vendor-id', choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
const event = (delta, extra = {}) => `data: ${JSON.stringify({ id: 'stream', model: 'vendor-id', choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`;

async function setup(t, handlers, members) {
  const servers = [];
  const sources = [];
  for (let i = 0; i < handlers.length; i++) {
    const server = createServer(handlers[i]);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    sources.push({ id: `p${i}`, name: `平台${i}`, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, auth: 'custom', apiKey: 'upstream-test-key', enabled: true });
  }
  const config = { port: 44110, apiKey, adminKey, sources, pools: [{ id: 'shared-model', enabled: true, members: members || sources.map((source) => ({ source: source.id, model: 'vendor-id', enabled: true })) }] };
  const store = { get: () => structuredClone(config), key: (source) => source.apiKey, revision: () => 'revision', save(input, revision) { assert.equal(revision, 'revision'); Object.assign(config, validateConfig(input)); } };
  const gateway = createGateway({ store, port: 0, logger: quiet });
  await gateway.listen();
  const base = `http://127.0.0.1:${gateway.server.address().port}`;
  t.after(async () => { await gateway.close(); for (const server of servers) { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); } });
  return { gateway, config, base, call: (body = {}, key = apiKey) => fetch(base + '/v1/chat/completions', { method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'shared-model', messages: [{ role: 'user', content: 'hello' }], ...body }) }) };
}

test('额度耗尽跨平台切换，模型别名和凭据正确，非流式响应使用统一 ID', async (t) => {
  let first = 0;
  const { call } = await setup(t, [
    (req, res) => { first++; res.writeHead(402); res.end(JSON.stringify({ error: { code: 'quota_exceeded' } })); },
    async (req, res) => {
      assert.equal(req.headers.authorization, 'Bearer upstream-test-key');
      let body = ''; for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body);
      assert.equal(parsed.model, 'vendor-id');
      assert.equal(parsed.tools[0].function.name, 'read');
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(complete()));
    },
  ]);
  const payload = { tools: [{ type: 'function', function: { name: 'read' } }] };
  for (let i = 0; i < 2; i++) {
    const response = await call(payload);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-model-pool-source'), 'p1');
    assert.equal((await response.json()).model, 'shared-model');
  }
  assert.equal(first, 1, '已耗尽成员进入冷却，不重复调用');
});

test('200 SSE 首帧错误可安全切换，调用方要求 SSE 而上游为 JSON 也兼容', async (t) => {
  const { call } = await setup(t, [
    (req, res) => { res.setHeader('content-type', 'text/event-stream'); res.end(`data: ${JSON.stringify({ error: { code: 'quota_exceeded' } })}\n\n`); },
    (req, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(complete('second'))); },
  ]);
  const response = await call({ stream: true });
  assert.equal(response.status, 200);
  const body = await response.text();
  assert.match(body, /second/);
  assert.match(body, /shared-model/);
  assert.match(body, /\[DONE\]/);
});

test('已输出思考或正文后中断不切换，明确报告流中断', async (t) => {
  let second = 0;
  const { call } = await setup(t, [
    (req, res) => { res.setHeader('content-type', 'text/event-stream'); res.end(event({ reasoning_content: 'thinking' }) + 'data: {"error":{"code":"quota_exceeded"}}\n\n'); },
    (req, res) => { second++; res.end(JSON.stringify(complete())); },
  ]);
  const response = await call({ stream: true });
  const text = await response.text();
  assert.match(text, /thinking/);
  assert.match(text, /upstream_stream_interrupted/);
  assert.doesNotMatch(text, /\[DONE\]/);
  assert.equal(second, 0);
});

test('非流式请求聚合上游 SSE，保留工具参数和使用量', async (t) => {
  const { call } = await setup(t, [(req, res) => {
    res.setHeader('content-type', 'text/event-stream');
    res.end(event({ role: 'assistant' }) + event({ tool_calls: [{ index: 0, id: 'call1', function: { name: 'read', arguments: '{"path":' } }] }) + event({ tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] }) + event({}, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { total_tokens: 8 } }) + 'data: [DONE]\n\n');
  }]);
  const response = await call({ stream: false });
  const data = await response.json();
  assert.equal(data.choices[0].message.tool_calls[0].function.arguments, '{"path":"a"}');
  assert.equal(data.choices[0].finish_reason, 'tool_calls');
  assert.equal(data.usage.total_tokens, 8);
  assert.equal(data.model, 'shared-model');
});

test('全部平台不可用返回统一错误与脱敏原因', async (t) => {
  const { call } = await setup(t, [
    (req, res) => { res.writeHead(402); res.end('{"error":{"message":"private-upstream-key", "code":"quota_exceeded"}}'); },
    (req, res) => { res.writeHead(429); res.end('{"error":{"message":"rate limited"}}'); },
  ]);
  const response = await call();
  assert.equal(response.status, 503);
  const body = await response.text();
  const data = JSON.parse(body);
  assert.equal(data.error.message, '该模型已无可调用账户');
  assert.equal(data.error.attempts.length, 2);
  assert.equal(data.error.attempts[1].category, 'rate_limit');
  assert.doesNotMatch(body, /private-upstream-key/);
});

test('请求参数错误不切换；禁用成员不调用；调用密钥不能修改配置', async (t) => {
  let calls = 0;
  const { call, config, base } = await setup(t, [(req, res) => { calls++; res.writeHead(400); res.end('{"error":{"code":"invalid_request"}}'); }]);
  assert.equal((await call({}, 'wrong')).status, 401);
  assert.equal(calls, 0);
  assert.equal((await call()).status, 400);
  assert.equal(calls, 1);
  config.pools[0].members[0].enabled = false;
  assert.equal((await call()).status, 503);
  assert.equal(calls, 1);
  assert.equal((await fetch(base + '/admin/state', { headers: { authorization: 'Bearer ' + apiKey } })).status, 401);
  const state = await (await fetch(base + '/admin/state', { headers: { authorization: 'Bearer ' + adminKey } })).json();
  assert.equal(state.sources[0].apiKey, null);
  assert.equal(state.adminKey, undefined);
});

test('持久化校验、并发保存保护、密钥保持与稳定入口', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pool-test-'));
  try {
    const store = openStore(dir);
    const config = store.get();
    const revision = store.revision();
    config.pools.push({ id: 'one', members: [{ source: 'trae', model: 'real-id', enabled: true }], enabled: true });
    store.save(config, revision);
    assert.throws(() => store.save(config, revision), /其他页面/);
    assert.equal(openStore(dir).get().apiKey, config.apiKey);
    assert.throws(() => validateConfig({ ...config, pools: [{ id: 'x', members: [{ source: 'missing', model: 'x' }] }] }), /成员/);
    assert.throws(() => validateConfig({ ...config, sources: [{ ...config.sources[0], baseUrl: 'file:///tmp' }] }), /HTTP/);
    assert.equal(classify(429, { code: 'all_accounts_failed', message: 'rate limited' }), 'rate_limit');
    assert.equal(classify(403, { code: 'upgrade_required' }), 'permission');
    assert.equal(classify(400, { code: 'client', message: 'workbuddy 上游失败：请求被上游拒绝（http 401）' }), 'permission');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

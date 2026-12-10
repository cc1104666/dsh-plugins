import assert from 'node:assert/strict';
import test from 'node:test';
import { createDailyLogin, beijingDay } from './providers/dsh-teleai/lib/daily-login.js';

function setup(fetchImpl) {
  let timestamp = Date.parse('2026-12-10T15:59:00Z');
  let state = {};
  const config = { accounts: [{ id: 'one', token: 'private-test', installId: 'device', enabled: true }, { id: 'off', token: 'off', enabled: false }] };
  const store = { config: () => config, state: () => structuredClone(state), patchState: patch => { state = { ...state, ...structuredClone(patch) }; } };
  return { store, config, nextDay: () => { timestamp += 120000; }, create: () => createDailyLogin({ store, fetchImpl, now: () => timestamp }) };
}

test('北京时间跨天、启用账号、重启去重与鉴权请求', async () => {
  let calls = 0;
  const env = setup(async (url, options) => {
    calls++;
    assert.equal(new URL(url).search, '?type=daily_login');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers['x-token'], 'private-test');
    assert.equal(env.store.state().dailyLogin.accounts.one.status, 'pending');
    return Response.json({ code: 0 });
  });
  await Promise.all([env.create().tick(), env.create().tick()]);
  await env.create().tick();
  assert.equal(calls, 1);
  assert.equal(env.store.state().dailyLogin.accounts.one.status, 'accepted');
  env.nextDay(); await env.create().tick(); assert.equal(calls, 2);
  assert.equal(beijingDay(Date.parse('2026-12-10T16:00:00Z')), '2026-12-11');
  env.config.autoDailyLogin = false; env.nextDay(); await env.create().tick(); assert.equal(calls, 2);
});

test('HTTP 200 业务失败不冒充领取成功；超时结果未知也不重试', async () => {
  for (const fetchImpl of [async () => Response.json({ code: 401 }), async () => { throw new Error('private-test'); }]) {
    let calls = 0;
    const env = setup(async (...args) => { calls++; return fetchImpl(...args); });
    const worker = env.create(); await worker.tick(); await worker.tick(); await env.create().tick();
    assert.equal(calls, 1);
    assert.notEqual(env.store.state().dailyLogin.accounts.one.status, 'accepted');
    assert.ok(!JSON.stringify(env.store.state()).includes('private-test'));
    worker.stop(); env.nextDay(); await worker.tick(); assert.equal(calls, 1);
  }
});

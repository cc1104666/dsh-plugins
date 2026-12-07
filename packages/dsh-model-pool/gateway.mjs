import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { once } from 'node:events';

const MAX_BODY = 32 * 1024 * 1024;
const MAX_FRAME = 4 * 1024 * 1024;

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  response.end(JSON.stringify(value));
}

function matches(offered, key) {
  const a = Buffer.from(offered || '');
  const b = Buffer.from(`Bearer ${key}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('请求体超过 32 MiB'), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('请求体不是合法 JSON'), { status: 400 }); }
}

// 错误类别只用于故障切换；参数错误直接回传，禁止靠换平台掩盖错误。
export function classify(status, error) {
  const code = String(error?.code || error?.type || '');
  const message = String(error?.message || '');
  if (/upgrade_required|plan.*(?:access|permission)/i.test(code + message)) return 'permission';
  // WorkBuddy 将网关 401/403 包在 HTTP 400 + client 中，需要识别内层鉴权状态。
  if (status === 400 && code === 'client' && /\bhttp\s+40[13]\b/i.test(message)) return 'permission';
  if (status === 429 && !/quota_exceeded|insufficient_quota|额度.*(?:不足|耗尽)|余额不足/i.test(code + message)) return 'rate_limit';
  if (status === 402 || /quota_exceeded|insufficient_quota|all_accounts_failed|no_account|no.*credential|额度.*(?:不足|耗尽)|余额不足/i.test(code + message)) return 'exhausted';
  if ([401, 403].includes(status)) return 'permission';
  if (status === 429) return 'rate_limit';
  if (status >= 500 || status === 408) return 'temporary';
  if (status === 404 || /model_not_found|model.*(?:not found|unsupported|not available|does not exist)/i.test(code + message)) return 'model_unavailable';
  return 'request';
}

async function boundedText(response, limit = MAX_FRAME) {
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > limit) throw new Error('上游响应过大');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function* frames(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    buffer = buffer.replace(/\r\n/g, '\n');
    let end;
    while ((end = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (frame.length > MAX_FRAME) throw new Error('上游 SSE 帧过大');
      const data = frame.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
      if (data) yield data;
    }
    if (buffer.length > MAX_FRAME) throw new Error('上游 SSE 帧过大');
  }
  buffer += decoder.decode();
  if (buffer.trim()) throw new Error('上游 SSE 未完整结束');
}

async function write(response, content) {
  if (response.destroyed) throw new Error('客户端已断开');
  if (!response.write(content)) await once(response, 'drain');
}

export function createGateway({ store, port, logger = console, onChange = async () => {} }) {
  const health = new Map();
  const active = new Set();
  const keyOf = (source, model) => JSON.stringify([source, model]);
  const safeFailure = (source, model, status, category) => ({ source, model, status, category, message: ({ exhausted: '账号池额度不足或无可用账号', permission: '凭据失效或没有调用权限', rate_limit: '平台限流，稍后重试', temporary: '平台暂时不可用或连接中断', model_unavailable: '平台不提供此模型', request: '请求参数不被平台接受' })[category] });

  async function upstream(source, suffix, options, signal) {
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const key = store.key(source);
    if (key) headers.authorization = `Bearer ${key}`;
    return fetch(source.baseUrl + suffix, { ...options, headers, signal, redirect: 'error' });
  }

  async function discover() {
    const config = store.get();
    return Promise.all(config.sources.map(async (source) => {
      try {
        const response = await upstream(source, '/models', { method: 'GET' }, AbortSignal.timeout(7000));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const parsed = JSON.parse(await boundedText(response));
        if (!Array.isArray(parsed.data)) throw new Error('无模型目录');
        return { source: source.id, ok: true, models: parsed.data.filter((model) => typeof model.id === 'string').map((model) => model.id) };
      } catch { return { source: source.id, ok: false, models: [], error: '平台未启动、凭据失效或目录暂不可用' }; }
    }));
  }

  function state() {
    const config = store.get();
    return { ...config, adminKey: undefined, sources: config.sources.map((source) => ({ ...source, apiKey: null, keyConfigured: Boolean(source.apiKey) })), revision: store.revision(), health: [...health.values()], baseUrl: `http://127.0.0.1:${server.address()?.port || config.port}/v1` };
  }

  async function chat(request, response, body) {
    if (!body || typeof body !== 'object' || typeof body.model !== 'string' || !Array.isArray(body.messages) || body.messages.length === 0) {
      json(response, 400, { error: { message: '需要模型池 ID 和非空 messages', code: 'invalid_request' } }); return;
    }
    const config = store.get();
    const pool = config.pools.find((entry) => entry.id === body.model && entry.enabled);
    if (!pool) { json(response, 404, { error: { message: '模型池不存在或已禁用', code: 'model_not_found' } }); return; }
    const failures = [];
    const controller = new AbortController();
    active.add(controller);
    response.on('close', () => controller.abort());
    try {
      for (const member of pool.members) {
        const source = config.sources.find((entry) => entry.id === member.source && entry.enabled);
        if (!member.enabled || !source) continue;
        const slot = keyOf(source.id, member.model);
        const previous = health.get(slot);
        if (previous && previous.retryAt > Date.now()) { failures.push(previous); continue; }
        if (controller.signal.aborted) return;
        const attempt = new AbortController();
        const signal = AbortSignal.any([controller.signal, attempt.signal]);
        const deadline = setTimeout(() => attempt.abort(), 90000);
        let committed = false;
        let status = 502;
        let category = 'temporary';
        try {
          const result = await upstream(source, '/chat/completions', { method: 'POST', body: JSON.stringify({ ...body, model: member.model }) }, signal);
          status = result.status;
          if (!result.ok) {
            const text = await boundedText(result);
            let error;
            try { error = JSON.parse(text).error; } catch { error = {}; }
            category = classify(status, error);
            if (category === 'request') { json(response, status, { error: { message: '请求参数不被平台接受，请检查上下文、工具或模型参数', code: 'invalid_request', source: source.id } }); return; }
            throw new Error('上游拒绝请求');
          }
          const begin = async (event) => {
            if (!committed) {
              committed = true;
              health.delete(slot);
              response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-model-pool-source': source.id });
            }
            await write(response, `data: ${JSON.stringify(event)}\n\n`);
          };
          let full;
          if ((result.headers.get('content-type') || '').includes('text/event-stream')) {
            let meaningful = false;
            let finished = false;
            let identity = {};
            const choiceMap = new Map();
            let usage;
            let size = 0;
            for await (const data of frames(result.body)) {
              deadline.refresh();
              if (data === '[DONE]') { finished = true; break; }
              const chunk = JSON.parse(data);
              if (chunk.error) { category = classify(Number(chunk.error.status || 502), chunk.error); if (category === 'request') category = 'temporary'; throw new Error('上游流内错误'); }
              if (chunk.model) chunk.model = pool.id;
              if (body.stream !== true) { size += data.length; if (size > MAX_BODY) throw new Error('非流式响应超过 32 MiB'); }
              identity = { id: chunk.id || identity.id, created: chunk.created || identity.created };
              if (chunk.usage) usage = chunk.usage;
              for (const choice of chunk.choices || []) {
                const delta = choice.delta || {};
                if (delta.content || delta.reasoning_content || delta.reasoning || delta.refusal || delta.tool_calls?.length || delta.function_call?.arguments) meaningful = true;
                if (body.stream === true) continue;
                const index = choice.index || 0;
                const saved = choiceMap.get(index) || { index, message: { role: 'assistant', content: '' }, finish_reason: null };
                for (const field of ['content', 'reasoning_content', 'reasoning', 'refusal']) if (typeof delta[field] === 'string') saved.message[field] = (saved.message[field] || '') + delta[field];
                for (const call of delta.tool_calls || []) {
                  saved.message.tool_calls ||= [];
                  const callIndex = call.index || 0;
                  const tool = saved.message.tool_calls[callIndex] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
                  if (call.id) tool.id = call.id;
                  if (call.function?.name) tool.function.name += call.function.name;
                  if (call.function?.arguments) tool.function.arguments += call.function.arguments;
                }
                if (delta.function_call) {
                  saved.message.function_call ||= { name: '', arguments: '' };
                  for (const field of ['name', 'arguments']) saved.message.function_call[field] += delta.function_call[field] || '';
                }
                if (choice.finish_reason) saved.finish_reason = choice.finish_reason;
                choiceMap.set(index, saved);
              }
              if (body.stream === true && meaningful) await begin(chunk);
            }
            if (!finished || !meaningful) throw new Error('上游空响应或流中断');
            if (body.stream === true) { await write(response, 'data: [DONE]\n\n'); response.end(); return; }
            full = { ...identity, object: 'chat.completion', model: pool.id, choices: [...choiceMap.values()], ...(usage ? { usage } : {}) };
          } else {
            full = JSON.parse(await boundedText(result, MAX_BODY));
            if (full.error) { category = classify(Number(full.error.status || 502), full.error); throw new Error('上游响应错误'); }
            if (!full.choices?.some((choice) => choice.message?.content || choice.message?.reasoning_content || choice.message?.refusal || choice.message?.tool_calls?.length || choice.message?.function_call)) throw new Error('上游空响应');
            full.model = pool.id;
            if (body.stream === true) {
              await begin({ id: full.id, object: 'chat.completion.chunk', created: full.created, model: pool.id, choices: full.choices.map((choice) => ({ index: choice.index || 0, delta: choice.message, finish_reason: choice.finish_reason })), usage: full.usage });
              await write(response, 'data: [DONE]\n\n'); response.end(); return;
            }
          }
          health.delete(slot);
          response.setHeader('x-model-pool-source', source.id);
          json(response, 200, full);
          return;
        } catch {
          if (controller.signal.aborted) return;
          const failure = { ...safeFailure(source.id, member.model, status, category), retryAt: Date.now() + (['exhausted', 'permission', 'model_unavailable'].includes(category) ? 600000 : 30000) };
          health.set(slot, failure);
          failures.push(failure);
          logger.warn?.(`[model-pool] ${pool.id} / ${source.id}: ${category}`);
          if (committed) {
            await write(response, `data: ${JSON.stringify({ error: { message: '上游回复中断；已输出内容，未切换平台', code: 'upstream_stream_interrupted', source: source.id } })}\n\n`);
            response.end(); return;
          }
        } finally { clearTimeout(deadline); attempt.abort(); }
      }
      json(response, 503, { error: { message: '该模型已无可调用账户', type: 'model_pool_exhausted', code: 'no_callable_accounts', attempts: failures.map(({ retryAt, ...entry }) => ({ ...entry, retryAt })) } });
    } finally { active.delete(controller); }
  }

  const html = readFileSync(new URL('./manager.html', import.meta.url), 'utf8');
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://localhost').pathname;
      const config = store.get();
      if (request.method === 'GET' && path === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'SAMEORIGIN', 'referrer-policy': 'no-referrer' }); response.end(html); return;
      }
      if (path.startsWith('/admin/')) {
        if (!matches(request.headers.authorization, config.adminKey)) { json(response, 401, { error: { message: '管理密钥无效' } }); return; }
        if (request.method !== 'GET' && request.headers.origin && request.headers.origin !== `http://${request.headers.host}`) { json(response, 403, { error: { message: '拒绝跨站配置写入' } }); return; }
        if (request.method === 'GET' && path === '/admin/state') { json(response, 200, state()); return; }
        if (request.method === 'GET' && path === '/admin/catalog') { json(response, 200, { platforms: await discover() }); return; }
        if (request.method === 'POST' && path === '/admin/config') {
          const input = await readJson(request);
          store.save(input, input.revision);
          try { await onChange(); } catch { logger.warn?.('[model-pool] 配置已保存，但 DSH 模型注册暂未更新'); }
          json(response, 200, state()); return;
        }
        if (request.method === 'POST' && path === '/admin/reset') { health.clear(); json(response, 200, state()); return; }
      } else {
        if (!matches(request.headers.authorization, config.apiKey)) { json(response, 401, { error: { message: '统一出口 API Key 无效', code: 'invalid_api_key' } }); return; }
        if (request.method === 'GET' && path === '/healthz') { json(response, 200, { ok: true }); return; }
        if (request.method === 'GET' && path.replace(/\/$/, '') === '/v1/models') {
          json(response, 200, { object: 'list', data: config.pools.filter((pool) => pool.enabled && pool.members.some((member) => member.enabled && config.sources.some((source) => source.id === member.source && source.enabled))).map((pool) => ({ id: pool.id, object: 'model', created: 0, owned_by: 'dsh-model-pool' })) }); return;
        }
        if (request.method === 'POST' && path.replace(/\/$/, '') === '/v1/chat/completions') { await chat(request, response, await readJson(request)); return; }
      }
      json(response, 404, { error: { message: '接口不存在' } });
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(); return; }
      json(response, error.status || 400, { error: { message: error.status ? error.message : '配置或请求无效，请检查格式' } });
    }
  });
  return {
    server, discover, state,
    listen: () => new Promise((resolve, reject) => { server.once('error', reject); server.listen(port ?? store.get().port, '127.0.0.1', resolve); }),
    close: async () => { for (const controller of active) controller.abort(); server.closeAllConnections(); if (server.listening) await new Promise((resolve) => server.close(resolve)); },
  };
}

/**
 * 本机反代：把 DSH 的 OpenAI 请求译成 notrack.ai 的那一套。
 *
 * 为什么**必须**有反代（和 LightVela 相反）：
 *   LightVela 的网关本身 OpenAI 兼容，填个 baseURL 就行；
 *   notrack.ai 只有一个 /api/dispatch，请求体是单段 user_input，响应是它自己
 *   拼的 SSE（type: delta / message / done）。模型选择器只会说标准 OpenAI，
 *   所以中间得有人翻译。
 *
 * 只做三件事：
 *   GET  /v1/models             列模型
 *   POST /v1/chat/completions   对话（stream / 非 stream 都支持）
 *   GET  /healthz               探活
 *
 * 翻译规则在 lib/upstream.js（buildNotrackPayload / chat），这里只管协议适配。
 */
import http from 'node:http'
import { randomUUID } from 'node:crypto'
import { buildNotrackPayload, explainFailure, chat } from './upstream.js'
import { MODELS, canonicalModel } from './models.js'

function sendJson(res, status, value, extraHeaders) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    ...(extraHeaders || {}),
  })
  res.end(body)
}

function sendError(res, status, message, code) {
  sendJson(res, status, {
    error: { message, type: 'notrack_relay_error', code: code || 'notrack_error' },
  })
}

/** 上游 code → HTTP 状态码。DSH 靠状态码分类（429 可以重试，4xx 不行）。 */
function statusOf(result) {
  const code = String((result && result.code) || '')
  if (code === 'ratelimit') return 429
  // too_long 是报文超限，重发同样的内容永远不会成功，必须回 4xx 让 DSH 别再试 5 次
  if (code === 'instr_refused' || code === 'too_long') return 400
  if (code === 'network' || code === 'busy' || code === 'empty' || code === 'http') return 502
  return (result && result.status) || 502
}

function readBody(req, limit = 8 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function estimateTokens(text) {
  const length = String(text || '').length
  // 中英混排粗估：中文约 1 字 1 token，英文约 4 字符 1 token；取中间值 2.5
  return Math.max(1, Math.round(length / 2.5))
}

/**
 * @param {object} deps
 * @param {() => object} deps.getConfig
 * @param {(line:string)=>void} [deps.log]
 */
export function createRelay(deps) {
  const log = deps.log || (() => {})
  let server = null
  let port = 0

  async function handleChat(req, res) {
    const config = deps.getConfig()
    const raw = await readBody(req)
    let body
    try {
      body = raw.length === 0 ? {} : JSON.parse(raw.toString('utf8'))
    } catch {
      sendError(res, 400, '请求体不是合法 JSON', 'bad_request')
      return
    }

    const payload = buildNotrackPayload(config, body)
    const wantStream = Boolean(body && body.stream)
    const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`
    const created = Math.floor(Date.now() / 1000)
    const modelName = canonicalModel(payload.model)

    if (!wantStream) {
      const result = await chat(config, payload, {})
      if (!result.ok) {
        sendError(res, statusOf(result), explainFailure(result), result.code || 'notrack_error')
        return
      }
      const usage = {
        prompt_tokens: estimateTokens(payload.userInput),
        completion_tokens: estimateTokens(result.text),
        total_tokens: 0,
      }
      usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
      sendJson(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model: modelName,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: result.text },
            finish_reason: result.finishReason || 'stop',
          },
        ],
        usage,
      })
      return
    }

    // 流式：先不写头，等第一块内容到了再写 —— 否则上游报错时就没法拉回状态码了。
    let started = false
    const startStream = () => {
      if (started) return
      started = true
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
    }
    const writeChunk = (delta, finishReason) => {
      startStream()
      const chunk = {
        id,
        object: 'chat.completion.chunk',
        created,
        model: modelName,
        choices: [{ index: 0, delta, finish_reason: finishReason || null }],
      }
      res.write(`data: ${JSON.stringify(chunk)}\n\n`)
    }

    let sentRole = false
    const result = await chat(config, payload, {
      onDelta: (delta) => {
        if (!sentRole) {
          sentRole = true
          writeChunk({ role: 'assistant', content: '' })
        }
        writeChunk({ content: delta })
      },
    })

    if (!result.ok) {
      const message = explainFailure(result)
      if (!started) {
        sendError(res, statusOf(result), message, result.code || 'notrack_error')
        return
      }
      // 已经吐过字了：用一条错误事件收尾，让 DSH 知道这轮是残缺的
      res.write(`data: ${JSON.stringify({ error: { message, code: result.code || 'notrack_error' } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }

    if (!sentRole) {
      writeChunk({ role: 'assistant', content: result.text || '' })
    }
    const usage = {
      prompt_tokens: estimateTokens(payload.userInput),
      completion_tokens: estimateTokens(result.text),
      total_tokens: 0,
    }
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens
    startStream()
    res.write(
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model: modelName,
        choices: [{ index: 0, delta: {}, finish_reason: result.finishReason || 'stop' }],
        usage,
      })}\n\n`,
    )
    res.write('data: [DONE]\n\n')
    res.end()
  }

  const handler = async (req, res) => {
    const path = String(req.url || '').split('?')[0]
    try {
      if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
        sendJson(res, 200, {
          object: 'list',
          data: MODELS.map((item) => ({
            id: item.id,
            object: 'model',
            owned_by: 'notrack.ai',
            created: 0,
          })),
        })
        return
      }
      if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
        await handleChat(req, res)
        return
      }
      if (req.method === 'GET' && path === '/healthz') {
        sendJson(res, 200, { ok: true, port })
        return
      }
      sendError(res, 404, `没有这条路由：${path}`, 'not_found')
    } catch (error) {
      log(`relay 出错：${String((error && error.message) || error)}`)
      if (!res.headersSent) sendError(res, 500, String((error && error.message) || error), 'relay_error')
      else res.end()
    }
  }

  return {
    /** 起服务（重复调用无害），返回监听端口。固定端口被占就顺延，最后才随机。 */
    async start(preferred) {
      if (server && port) return port
      const candidates = []
      const base = Number(preferred) > 0 ? Number(preferred) : 43691
      for (let i = 0; i < 12; i += 1) candidates.push(base + i)
      candidates.push(0)

      for (const candidate of candidates) {
        const attempt = http.createServer(handler)
        try {
          await new Promise((resolve, reject) => {
            attempt.once('error', reject)
            attempt.listen(candidate, '127.0.0.1', resolve)
          })
          server = attempt
          port = attempt.address().port
          log(`反代已启动：http://127.0.0.1:${port}/v1`)
          return port
        } catch (error) {
          attempt.close()
          if (candidate === 0) throw error
        }
      }
      throw new Error('找不到可用端口起反代')
    },
    get port() {
      return port
    },
    get baseURL() {
      return port ? `http://127.0.0.1:${port}/v1` : ''
    },
    close() {
      if (server) {
        server.close()
        server = null
        port = 0
      }
    },
  }
}

/**
 * 本机反代：给每个请求补上 TeleAgent 网关要求的签名头，然后把响应**原样**透传。
 *
 * 和 dsh-notrack 那种"翻译层"不同，这里上游本来就是 OpenAI 兼容的，所以：
 *   · 请求体一个字节都不改（改了 bodyHash 就对不上，签名会失效）
 *   · 响应状态码 / content-type / 字节流全部透传
 *   · 只有失败时才读响应体 —— 为了判断要不要换下一个账号
 *
 * 路由：
 *   GET  /v1/models             列出模型（来自 model-options 缓存）
 *   POST /v1/chat/completions   对话（流式/非流式都透传）
 *   GET  /healthz               探活
 */
import http from 'node:http'
import { Readable } from 'node:stream'
import { chatRequest, classify, explainFailure, shouldFailover } from './upstream.js'
import { FALLBACK_MODELS } from './store.js'

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function sendError(res, status, message, code) {
  sendJson(res, status, { error: { message, type: 'teleagent_relay_error', code: code || 'teleagent_error' } })
}

function readBody(req, limit = 32 * 1024 * 1024) {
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

/** 上游 code → HTTP 状态码。DSH 靠状态码分类（429 可重试，4xx 不重试）。 */
function statusOf(result) {
  const code = String((result && result.code) || '')
  if (code === 'ratelimit') return 429
  if (code === 'auth' || code === 'sign' || code === 'missing_headers' || code === 'clock') return 401
  if (code === 'banned' || code === 'risk') return 403
  if (code === 'quota') return 402
  if (code === 'version') return 400
  if (code === 'network' || code === 'http') return 502
  return (result && result.status) || 502
}

/**
 * @param {object} deps
 * @param {() => object} deps.getConfig
 * @param {() => {id:string,name:string}[]} deps.getModels
 * @param {(line:string)=>void} [deps.log]
 */
export function createRelay(deps) {
  const log = deps.log || (() => {})
  let server = null
  let port = 0

  async function handleChat(req, res) {
    const config = deps.getConfig()
    const bodyBuffer = await readBody(req)

    const accounts = (config.accounts || []).filter((account) => account && account.enabled !== false && account.token)
    if (accounts.length === 0) {
      sendError(res, 400, '插件里还没有可用的账号。打开插件面板，粘贴一个 X-Token。', 'no_account')
      return
    }

    // 客户端断开就把上游也掐掉，别让它在后台继续烧积分
    const controller = new AbortController()
    let clientGone = false
    req.on('close', () => {
      if (!res.writableEnded) {
        clientGone = true
        controller.abort()
      }
    })

    const timeoutMs = Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : 600000
    const timer = setTimeout(() => controller.abort(), timeoutMs)

    let lastFailure = null
    try {
      for (const account of accounts) {
        const result = await chatRequest(config, account, bodyBuffer, {
          signal: controller.signal,
          fetchImpl: deps.fetchImpl,
        })

        if (result.ok) {
          clearTimeout(timer)
          if (clientGone) {
            try {
              result.response.body && result.response.body.cancel()
            } catch {
              /* 已经断了 */
            }
            return
          }
          const contentType = result.response.headers.get('content-type') || 'application/json; charset=utf-8'
          res.writeHead(200, {
            'content-type': contentType,
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
          })
          if (!result.response.body) {
            res.end()
            return
          }
          // 原样透传字节流（SSE 或整段 JSON 都走这条路）
          const stream = Readable.fromWeb(result.response.body)
          stream.on('error', (error) => {
            log(`透传中断：${String((error && error.message) || error)}`)
            try {
              res.end()
            } catch {
              /* 已结束 */
            }
          })
          stream.pipe(res)
          return
        }

        const failure = { ...result, code: classify(result.status, result.code) }
        lastFailure = { failure, account }
        log(`账号「${account.label}」失败：${failure.code} ${failure.message}`)
        if (!shouldFailover(failure)) break
      }

      clearTimeout(timer)
      if (clientGone) return
      const failure = lastFailure ? lastFailure.failure : { code: 'unknown', message: '没有可用账号' }
      const account = lastFailure ? lastFailure.account : null
      sendError(res, statusOf(failure), explainFailure(failure, account), failure.code || 'teleagent_error')
    } catch (error) {
      clearTimeout(timer)
      if (!res.headersSent) {
        sendError(res, 500, String((error && error.message) || error), 'relay_error')
      } else {
        try {
          res.end()
        } catch {
          /* 已结束 */
        }
      }
    }
  }

  const handler = async (req, res) => {
    const path = String(req.url || '').split('?')[0]
    try {
      if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
        const models = deps.getModels()
        sendJson(res, 200, {
          object: 'list',
          data: models.map((item) => ({ id: item.id, object: 'model', owned_by: 'agent.teleai.com.cn', created: 0 })),
        })
        return
      }
      if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
        await handleChat(req, res)
        return
      }
      if (req.method === 'GET' && path === '/healthz') {
        sendJson(res, 200, { ok: true, port, models: deps.getModels().length })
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
      const base = Number(preferred) > 0 ? Number(preferred) : 43692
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

export { FALLBACK_MODELS }

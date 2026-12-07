/**
 * dsh-notrack —— 宿主半区（Node 侧）。
 *
 * 一句话：把 notrack.ai 的免费对话，变成 DSH 模型选择器里的一个模型。
 *
 * 和另外两个插件的关系：
 *   dsh-lightvela     网关本身 OpenAI 兼容 → 没有反代
 *   dsh-grok-online   上游自定义接口 + 自带 SSE 格式 → 有反代、有额度/代理池
 *   dsh-notrack       上游自定义接口 + 自带 SSE 格式 → 有反代，但**没有额度概念**
 *
 * 为什么比 grok 那套简单一半：notrack.ai 没有「每天 N 条」的计数器，也不按 IP
 * 记账，所以这里没有额度查询、没有奖励领取、没有出口池。省下来的复杂度全部
 * 花在协议翻译上（见 lib/upstream.js 的 SSE 解析）。
 *
 * 需要说明的取舍：站点宣称「不记录、不训练」，但这只是它的说法，客户端无法验证。
 * 往里发敏感内容前，请自行评估。
 */
import { DEFAULT_MODEL, MODELS, LOCKED_MODELS, toProviderModels } from './models.js'
import { buildNotrackPayload, chat, explainFailure } from './upstream.js'
import { createRelay } from './relay.js'
import { createStore } from './store.js'

export const name = 'notrack'

const BASE = '/plugins/dsh-notrack'
const MAX_BODY = 1024 * 1024
const MODEL_KEY_ENV = 'NOTRACK_API_KEY'

function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJsonBody(req, limit) {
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
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      if (text.trim() === '') return resolve({})
      try {
        resolve(JSON.parse(text))
      } catch (error) {
        reject(new Error(`请求体不是合法 JSON：${String((error && error.message) || error)}`))
      }
    })
    req.on('error', reject)
  })
}

function fail(error) {
  return String((error && error.message) || error)
}

export function apply(ctx, config) {
  const store = createStore(config || {})
  const log = (...args) => console.log('[notrack]', ...args)

  let settingsSeam = null
  let credentialsSeam = null
  /** 上次注册进 llm-pi-ai 的结果。 */
  let published = null

  const relay = createRelay({
    getConfig: () => store.config(),
    log,
  })

  const snapshot = () => {
    const cfg = store.config()
    return {
      ok: true,
      relay: {
        port: relay.port,
        baseURL: relay.baseURL,
      },
      provider: {
        registered: Boolean(published),
        count: published ? published.count : 0,
        baseURL: published ? published.baseURL : '',
        at: published ? published.at : null,
        providerId: cfg.providerId,
        providerName: cfg.providerName,
      },
      models: MODELS.map((item) => ({ ...item })),
      locked: LOCKED_MODELS.map((item) => ({ ...item })),
      config: {
        siteBase: cfg.siteBase,
        apiPath: cfg.apiPath,
        contextChars: cfg.contextChars,
      },
      note: 'notrack.ai 没有账号、没有 key、没有每日额度。本站宣称不记录不训练，用前自行判断。',
    }
  }

  /** 把 provider 写进 llm-pi-ai。baseURL 指向本机反代。 */
  const publishProvider = async () => {
    if (!settingsSeam || typeof settingsSeam.mutate !== 'function') {
      throw new Error('宿主没有提供 settings 服务，模型注册不了')
    }
    const cfg = store.config()
    const port = await relay.start(cfg.relayPort)
    const baseURL = `http://127.0.0.1:${port}/v1`
    const models = toProviderModels(MODELS)

    if (credentialsSeam && typeof credentialsSeam.set === 'function') {
      await credentialsSeam.set(MODEL_KEY_ENV, cfg.relayToken)
    }
    await settingsSeam.mutate('llm-pi-ai', [
      {
        op: 'set',
        path: ['providers', cfg.providerId],
        value: {
          displayName: cfg.providerName,
          apiKeyEnv: MODEL_KEY_ENV,
          api: 'openai-completions',
          baseURL,
          models,
        },
      },
    ])

    published = { at: Date.now(), count: models.length, baseURL }
    store.patchState({ port, baseURL })
    log(`已注册模型 provider「${cfg.providerName}」：${models.length} 个模型 → ${baseURL}`)
    return published
  }

  const routes = [
    {
      path: '/status',
      handler: async (req, res) => json(res, 200, snapshot()),
    },
    {
      path: '/models/register',
      handler: async (req, res) => {
        try {
          const result = await publishProvider()
          return json(res, 200, { ...snapshot(), ok: true, message: '已重新注册，模型选择器里应该能看到 NoTrack', published: result })
        } catch (error) {
          return json(res, 200, { ...snapshot(), ok: false, error: fail(error) })
        }
      },
    },
    {
      path: '/relay/restart',
      handler: async (req, res) => {
        try {
          relay.close()
          const port = await relay.start(store.config().relayPort)
          const result = await publishProvider()
          return json(res, 200, { ...snapshot(), ok: true, message: `反代换到 127.0.0.1:${port}`, published: result })
        } catch (error) {
          return json(res, 200, { ...snapshot(), ok: false, error: fail(error) })
        }
      },
    },
    {
      /** 面板上的「试一句」：真打一发，用来分辨「模型不行」还是「没注册上」。 */
      path: '/test',
      handler: async (req, res) => {
        try {
          const body = await readJsonBody(req, MAX_BODY)
          const model = String(body.model || DEFAULT_MODEL)
          const text = String(body.text || '用一句话说明你是谁')
          const payload = buildNotrackPayload(store.config(), {
            model,
            messages: [{ role: 'user', content: text }],
          })
          const result = await chat(store.config(), payload, {})
          if (!result.ok) {
            return json(res, 200, {
              ok: false,
              status: result.status,
              code: result.code,
              model: payload.model,
              error: explainFailure(result),
            })
          }
          return json(res, 200, {
            ok: true,
            status: 200,
            elapsed: result.elapsed,
            model: payload.model,
            speaker: result.speaker || '',
            text: String(result.text || '').slice(0, 1200),
            busyNote: result.busyNote || '',
          })
        } catch (error) {
          return json(res, 200, { ...snapshot(), ok: false, error: fail(error) })
        }
      },
    },
  ]

  ctx.inject(['webServer'], (serverCtx) => {
    const server = serverCtx.webServer
    if (!server || typeof server.register !== 'function') {
      log('webServer 不可用，浏览器半区将无法调用宿主')
      return
    }
    for (const route of routes) {
      try {
        server.register({
          kind: 'exact',
          path: `${BASE}${route.path}`,
          handler: (req, res) =>
            Promise.resolve()
              .then(() => route.handler(req, res))
              .catch((error) => {
                log(`路由 ${route.path} 出错：`, error)
                try {
                  json(res, 500, { ok: false, error: fail(error) })
                } catch {
                  /* 响应可能已经发出去了 */
                }
              }),
        })
      } catch (error) {
        log(`注册路由 ${route.path} 失败：`, error)
      }
    }
    log(`已注册 ${routes.length} 条路由，前缀 ${BASE}`)
  })

  /**
   * 启动就把反代起来 + 把 provider 写一遍。
   * 理由和 grok 那个一样：providers 是宿主配置，profile 重建/插件重装会丢，
   * 开机重写一次几乎零成本，换来「重装插件后选择器里还在」。
   */
  ctx.inject(['settings', 'credentials'], (seamCtx) => {
    settingsSeam = (seamCtx && seamCtx.settings) || null
    credentialsSeam = (seamCtx && seamCtx.credentials) || null
    publishProvider().catch((error) => log(`启动时注册模型失败：${fail(error)}`))
  })

  if (typeof ctx.on === 'function') {
    try {
      ctx.on('dispose', () => relay.close())
    } catch {
      /* 老版本没有 dispose 事件，忽略 */
    }
  }
}

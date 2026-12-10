/**
 * dsh-teleai —— 宿主半区（Node 侧）。
 *
 * 把星辰超级智能体（TeleAgent，agent.teleai.com.cn/teleagent）接进 DSH 模型选择器。
 *
 * 和另外几个插件的关系：
 *   dsh-connect-workbuddy  读桌面端登录态，多账号 + 积分面板
 *   dsh-notrack            免登录站点，需要协议翻译
 *   dsh-teleai             上游**本身就 OpenAI 兼容**，插件只做签名 + 多账号轮换
 *
 * 所以这里的复杂度不在协议上，而在三件事：
 *   ① 每个请求现算两轮嵌套 HMAC 签名（lib/sign.js）
 *   ② 账号池：401/402/429 自动换下一个号
 *   ③ 模型清单要跟着上游走（model-options），变了要重新注册 provider
 */
import { createStore, FALLBACK_MODELS } from './store.js'
import {
  accountIssue,
  chatRequest,
  classify,
  enabledAccounts,
  explainFailure,
  listModels,
  normalizeAccounts,
  tokenRemainDays,
} from './upstream.js'
import { parseToken } from './sign.js'
import { createRelay } from './relay.js'
import { createLoginFlow } from './login.js'
import { createDailyLogin } from './daily-login.js'

export const name = 'teleai'

const BASE = '/plugins/dsh-teleai'
const MAX_BODY = 1024 * 1024
const MODEL_KEY_ENV = 'TELEAI_API_KEY'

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

function maskToken(token) {
  const raw = String(token || '')
  if (raw === '') return ''
  const colon = raw.indexOf(':')
  if (colon > 0) return `${raw.slice(0, colon)}:${raw.slice(colon + 1, colon + 10)}…${raw.slice(-6)}`
  return `${raw.slice(0, 8)}…${raw.slice(-6)}`
}

export function apply(ctx, config) {
  const store = createStore(config || {})
  const log = (...args) => console.log('[teleai]', ...args)
  const dailyLogin = createDailyLogin({ store, log })
  const dailyTimer = setInterval(() => { dailyLogin.tick().catch(() => log('每日登录状态保存失败，本轮停止')) }, 60000)
  dailyTimer.unref?.()
  dailyLogin.tick().catch(() => log('每日登录状态保存失败，本轮停止'))
  ctx.effect(() => () => { clearInterval(dailyTimer); dailyLogin.stop() })

  let settingsSeam = null
  let credentialsSeam = null
  let published = null

  /** 模型清单：优先用 config 里缓存的，没有就用兜底表。 */
  const currentModels = () => {
    const cached = store.config().models
    if (Array.isArray(cached) && cached.length > 0) {
      return cached
        .map((item) => ({ id: String(item.id || ''), name: String(item.name || item.id || ''), note: String(item.note || '') }))
        .filter((item) => item.id)
    }
    return FALLBACK_MODELS
  }

  let loginFlow = null

  const relay = createRelay({
    getConfig: () => store.config(),
    getModels: currentModels,
    log,
  })

  const publicAccount = (account) => {
    const parsed = parseToken(account.token)
    return {
      id: account.id,
      label: account.label,
      enabled: account.enabled,
      installId: account.installId,
      tokenMasked: maskToken(account.token),
      tenant: parsed.ok ? parsed.tenant : '',
      remainDays: tokenRemainDays(account.token),
      issue: accountIssue(account),
    }
  }

  const snapshot = () => {
    const cfg = store.config()
    const accounts = normalizeAccounts(cfg.accounts)
    return {
      ok: true,
      relay: { port: relay.port, baseURL: relay.baseURL },
      provider: {
        registered: Boolean(published),
        count: published ? published.count : 0,
        baseURL: published ? published.baseURL : '',
        at: published ? published.at : null,
        providerId: cfg.providerId,
        providerName: cfg.providerName,
      },
      accounts: accounts.map(publicAccount),
      dailyLogin: store.state()?.dailyLogin || null,
      models: currentModels(),
      login: loginFlow ? loginFlow.status() : null,
      config: {
        siteBase: cfg.siteBase,
        chatPath: cfg.chatPath,
        appVersion: cfg.appVersion,
        relayPort: cfg.relayPort,
        timeoutMs: cfg.timeoutMs,
        modelsAt: cfg.modelsAt || 0,
        autoDailyLogin: cfg.autoDailyLogin !== false,
      },
      note:
        '上游是 OpenAI 兼容接口，插件只负责签名与多账号轮换。X-Token 形如 <tenant>:<JWT>，只存在本机 ~/.dsh/plugin-data/dsh-teleai/config.json。',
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
    const models = currentModels().map((item) => ({ id: item.id, name: item.name, input: ['text'] }))

    if (models.length === 0) {
      published = null
      store.patchState({ port, baseURL })
      return { count: 0, baseURL, skipped: true }
    }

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
    log(`已注册 provider「${cfg.providerName}」：${models.length} 个模型 → ${baseURL}`)
    return published
  }

  /** 拉一次上游模型清单并落盘。 */
  const refreshModels = async () => {
    const cfg = store.config()
    const accounts = enabledAccounts(cfg)
    if (accounts.length === 0) throw new Error('还没有可用账号，先粘一个 X-Token')
    let lastError = ''
    for (const account of accounts) {
      const result = await listModels(cfg, account, {})
      if (result.ok) {
        store.patchConfig({ models: result.models, modelsAt: Date.now() })
        log(`模型清单已更新：${result.models.map((item) => item.id).join(', ')}`)
        return result.models
      }
      lastError = result.message || result.code || '未知错误'
      log(`账号「${account.label}」拉模型清单失败：${lastError}`)
    }
    throw new Error(`所有账号都拉不到模型清单：${lastError}`)
  }

  /**
   * 登录回调拿到的 token 直接写进账号池。
   * 同一个 token 重复登录就复用原来那条，不叠一堆一样的账号。
   */
  const saveToken = async (token, label) => {
    const clean = String(token || '').trim()
    if (!clean) throw new Error('token 为空')
    const list = normalizeAccounts(store.config().accounts)
    const existing = list.findIndex((item) => item.token === clean)
    let target
    if (existing >= 0) {
      list[existing] = { ...list[existing], enabled: true }
      target = list[existing]
    } else {
      const [created] = normalizeAccounts([
        { id: `acc-${Date.now().toString(36)}`, label: label || `账号 ${list.length + 1}`, token: clean },
      ])
      list.push(created)
      target = created
    }
    store.patchConfig({ accounts: normalizeAccounts(list) })
    publishProvider().catch((error) => log(`登录后重新注册失败：${fail(error)}`))
    refreshModels()
      .then(() => publishProvider())
      .catch((error) => log(`登录后刷新模型失败：${fail(error)}`))
    return publicAccount(target)
  }

  loginFlow = createLoginFlow({
    getDataDir: () => store.dir,
    saveToken,
    log,
  })

  const routes = [
    { path: '/status', handler: async (req, res) => json(res, 200, snapshot()) },
    {
      /** 开一轮扫码登录：插件自己拉起浏览器，登录完自动把 token 收回来。 */
      path: '/login/url',
      handler: async (req, res) => {
        const result = loginFlow.begin()
        if (!result.ok) return json(res, 200, { ...snapshot(), ok: false, error: result.error })
        return json(res, 200, { ...snapshot(), ok: true, url: result.url, reuse: Boolean(result.reuse) })
      },
    },
    {
      /** 面板轮询这个看登录成没成。 */
      path: '/login/status',
      handler: async (req, res) => json(res, 200, { ok: true, ...loginFlow.status() }),
    },
    {
      path: '/login/reset',
      handler: async (req, res) => json(res, 200, { ok: true, ...loginFlow.reset() }),
    },
    {
      path: '/models/register',
      handler: async (req, res) => {
        try {
          const result = await publishProvider()
          return json(res, 200, {
            ...snapshot(),
            ok: true,
            message: result.skipped ? '还没有模型可注册' : `已注册 ${result.count} 个模型，模型选择器里应该能看到`,
            published: result,
          })
        } catch (error) {
          return json(res, 200, { ...snapshot(), ok: false, error: fail(error) })
        }
      },
    },
    {
      path: '/models/refresh',
      handler: async (req, res) => {
        try {
          const models = await refreshModels()
          const result = await publishProvider()
          return json(res, 200, {
            ...snapshot(),
            ok: true,
            message: `模型清单已更新（${models.length} 个），provider 已重写`,
            published: result,
          })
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
      path: '/accounts/save',
      handler: async (req, res) => {
        try {
          const body = await readJsonBody(req, MAX_BODY)
          const incoming = body && body.account ? body.account : body
          if (!incoming || typeof incoming !== 'object') throw new Error('缺少 account 字段')
          const cfg = store.config()
          const list = normalizeAccounts(cfg.accounts)
          const originalId = String((body && body.originalId) || incoming.id || '').trim()
          const index = list.findIndex((item) => item.id === originalId)
          const previous = index >= 0 ? list[index] : null
          const merged = previous ? { ...previous, ...incoming } : incoming
          const [normalized] = normalizeAccounts([merged])
          if (index >= 0) list[index] = normalized
          else list.push(normalized)
          store.patchConfig({ accounts: normalizeAccounts(list) })
          return json(res, 200, {
            ...snapshot(),
            ok: true,
            message: `已保存「${normalized.label}」`,
            account: publicAccount(normalized),
          })
        } catch (error) {
          return json(res, 200, { ...snapshot(), ok: false, error: fail(error) })
        }
      },
    },
    {
      path: '/accounts/delete',
      handler: async (req, res) => {
        try {
          const body = await readJsonBody(req, MAX_BODY)
          const id = String((body && body.id) || '').trim()
          if (!id) throw new Error('缺少 id')
          const cfg = store.config()
          const list = normalizeAccounts(cfg.accounts).filter((item) => item.id !== id)
          store.patchConfig({ accounts: list })
          return json(res, 200, { ...snapshot(), ok: true, message: `已删除，剩 ${list.length} 个账号` })
        } catch (error) {
          return json(res, 200, { ...snapshot(), ok: false, error: fail(error) })
        }
      },
    },
    {
      /** 面板上的「试一句」：真打一发，分辨是 token 问题、签名问题还是网络问题。 */
      path: '/test',
      handler: async (req, res) => {
        try {
          const body = await readJsonBody(req, MAX_BODY)
          const cfg = store.config()
          const text = String(body.text || '用一句话说明你是谁')
          const accounts = enabledAccounts(cfg)
          if (accounts.length === 0) throw new Error('还没有可用账号，先粘一个 X-Token')
          const target = body.id ? accounts.find((item) => item.id === body.id) : accounts[0]
          if (!target) throw new Error('找不到这个账号')
          const model = String(body.model || currentModels()[0].id)
          const payload = JSON.stringify({
            model,
            messages: [{ role: 'user', content: text }],
            stream: false,
          })
          const started = Date.now()
          const result = await chatRequest(cfg, target, Buffer.from(payload, 'utf8'), {})
          if (!result.ok) {
            const failure = { ...result, code: classify(result.status, result.code) }
            return json(res, 200, {
              ok: false,
              status: result.status,
              code: failure.code,
              account: target.label,
              error: explainFailure(failure, target),
            })
          }
          const data = await result.response.json().catch(() => null)
          const message = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message : {}
          return json(res, 200, {
            ok: true,
            status: 200,
            elapsed: Date.now() - started,
            account: target.label,
            model,
            text: String(message.content || '').slice(0, 1200),
            reasoning: String(message.reasoning_content || '').slice(0, 400),
            usage: data && data.usage ? data.usage : null,
          })
        } catch (error) {
          return json(res, 200, { ...snapshot(), ok: false, error: fail(error) })
        }
      },
    },
    {
      path: '/config/save',
      handler: async (req, res) => {
        try {
          const body = await readJsonBody(req, MAX_BODY)
          const patch = body && body.config ? body.config : body
          const allowed = ['siteBase', 'chatPath', 'modelsPath', 'appVersion', 'language', 'relayPort', 'timeoutMs', 'autoDailyLogin']
          const clean = {}
          for (const key of allowed) {
            if (patch && patch[key] !== undefined) clean[key] = patch[key]
          }
          store.patchConfig(clean)
          return json(res, 200, { ...snapshot(), ok: true, message: '配置已保存（端口改动要重启反代才生效）' })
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
   * 启动：起反代 → 写 provider → 后台刷一次模型清单。
   * 刷新放在 provider 之后，因为拉清单要联网，不能挡住模型出现。
   */
  ctx.inject(['settings', 'credentials'], (seamCtx) => {
    settingsSeam = (seamCtx && seamCtx.settings) || null
    credentialsSeam = (seamCtx && seamCtx.credentials) || null
    publishProvider()
      .then(() => refreshModels().then(() => publishProvider()))
      .catch((error) => log(`启动时注册/刷新失败：${fail(error)}`))
  })

  if (typeof ctx.on === 'function') {
    try {
      ctx.on('dispose', () => relay.close())
    } catch {
      /* 老版本没有 dispose 事件，忽略 */
    }
  }
}

/**
 * TeleAgent 上游客户端。
 *
 * 好消息：`/superCowork/sapi/api/v1/chat/completions` 本身就是 **OpenAI 兼容**的
 * （请求体、SSE chunk、usage、reasoning_content 全都对得上），所以这里不做协议翻译，
 * 只做两件事：
 *   ① 每个请求现算一遍签名头（superagent-auth-v1，见 lib/sign.js）
 *   ② 把上游响应**原样**交回去（状态码、content-type、字节流都不动）
 *
 * 这样最大的好处是：平台以后加字段（新的 delta 类型、新的 usage 统计）我们不用跟。
 *
 * 账号池：一个账号 = 一个 X-Token + 一个 installId。installId 随机 UUID 就行 ——
 * 网关只把它当签名材料，不校验它有没有注册过（实测换新的照样 200）。
 */
import crypto from 'node:crypto'
import { buildHeaders, computeSignature, parseToken, tokenExpiry } from './sign.js'

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36'

export function normalizeAccount(raw, index = 0) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const token = String(source.token || '').trim()
  const parsed = parseToken(token)
  const label = String(source.label || '').trim() || (parsed.ok ? `账号 ${index + 1}` : `账号 ${index + 1}`)
  const id = String(source.id || '').trim() || `acc-${index + 1}`
  return {
    id,
    label,
    token,
    installId: String(source.installId || '').trim() || crypto.randomUUID(),
    deviceId: String(source.deviceId || '').trim(),
    enabled: source.enabled === undefined ? true : Boolean(source.enabled),
  }
}

export function normalizeAccounts(list) {
  const source = Array.isArray(list) ? list : []
  const used = new Set()
  return source.map((raw, index) => {
    const account = normalizeAccount(raw, index)
    let id = account.id
    let suffix = 2
    while (used.has(id)) {
      id = `${account.id}-${suffix}`
      suffix += 1
    }
    used.add(id)
    return { ...account, id }
  })
}

export function enabledAccounts(config) {
  return normalizeAccounts(config && config.accounts).filter((account) => account.enabled && account.token)
}

/** 账号能不能用（只看形状，不联网）。 */
export function accountIssue(account) {
  if (!account.token) return '缺少 X-Token'
  const parsed = parseToken(account.token)
  if (!parsed.ok) return parsed.error
  const exp = tokenExpiry(account.token)
  if (exp > 0 && exp * 1000 < Date.now()) return 'token 已过期，重新从浏览器复制'
  return ''
}

export function tokenRemainDays(token) {
  const exp = tokenExpiry(token)
  if (!exp) return 0
  return Math.max(0, Math.round((exp * 1000 - Date.now()) / 86400000))
}

function baseUrl(config) {
  return String(config.siteBase || 'https://agent.teleai.com.cn').replace(/\/+$/, '')
}

function commonHeaders(config) {
  const base = baseUrl(config)
  return {
    accept: '*/*',
    origin: base,
    referer: `${base}/teleagent`,
    'user-agent': config.userAgent || DEFAULT_UA,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  }
}

/**
 * 发一轮对话。**不解析**响应体 —— 成功时把 Response 原样返回，让反代直接透传；
 * 失败时把错误体读成文本，好判断要不要换账号。
 *
 * @returns {Promise<{ok:boolean, status:number, response?:Response, text?:string, code?:string, message?:string}>}
 */
export async function chatRequest(config, account, bodyBuffer, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const path = String(config.chatPath || '/superCowork/sapi/api/v1/chat/completions')
  const appVersion = String(config.appVersion || '3.2.0-rc.1')

  let signature
  try {
    signature = computeSignature({
      token: account.token,
      installId: account.installId,
      method: 'POST',
      signPath: path,
      body: bodyBuffer,
      appVersion,
    })
  } catch (error) {
    return { ok: false, status: 0, code: 'sign', message: String((error && error.message) || error) }
  }

  const headers = {
    ...commonHeaders(config),
    ...buildHeaders({
      token: account.token,
      installId: account.installId,
      deviceId: account.deviceId,
      appVersion,
      signature: signature.signature,
      ts: signature.ts,
      nonce: signature.nonce,
    }),
  }

  let response
  try {
    response = await fetchImpl(`${baseUrl(config)}${path}`, {
      method: 'POST',
      headers,
      body: bodyBuffer,
      signal: options.signal,
    })
  } catch (error) {
    if (options.signal && options.signal.aborted) {
      return { ok: false, status: 0, code: 'abort', message: '请求被取消' }
    }
    return {
      ok: false,
      status: 0,
      code: 'network',
      message: `连不上 ${baseUrl(config)}：${String((error && error.message) || error)}`,
    }
  }

  if (response.ok) return { ok: true, status: response.status, response }

  const text = await response.text().catch(() => '')
  const failure = parseErrorBody(text)
  return {
    ok: false,
    status: response.status,
    code: failure.code || `http_${response.status}`,
    message: failure.message || text.slice(0, 300) || `HTTP ${response.status}`,
    text,
  }
}

export function parseErrorBody(text) {
  const raw = String(text || '').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      if (parsed.error && typeof parsed.error === 'object') {
        return { code: String(parsed.error.code || parsed.error.type || ''), message: String(parsed.error.message || '') }
      }
      return { code: String(parsed.code || ''), message: String(parsed.message || parsed.msg || '') }
    }
  } catch {
    /* 非 JSON，交给调用方截断显示 */
  }
  return {}
}

/**
 * 拉模型清单。这个接口**不签名**，走的是另一套头：
 *   x-nonce / x-timestamp（普通头，不是 x-superagent-*）+ x-superagent-device-id
 * 换成 x-superagent-nonce 那一套反而会被安全过滤器回 40101（实测）。
 */
export async function listModels(config, account, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const base = baseUrl(config)
  const path = String(config.modelsPath || '/superCowork/sapi/api/v1/model-options')
  const url = `${base}${path}?language=${encodeURIComponent(config.language || 'zh-CN')}`
  const ts = Math.floor(Date.now() / 1000)
  const nonce = crypto.randomUUID()
  const installId = account.installId

  let response
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      headers: {
        ...commonHeaders(config),
        'x-token': account.token,
        'x-app-version': String(config.appVersion || '3.2.0-rc.1'),
        'x-os-type': 'web',
        'x-superagent-device-id': account.deviceId || installId,
        'x-nonce': nonce,
        'x-timestamp': String(ts),
      },
      signal: options.signal,
    })
  } catch (error) {
    return { ok: false, code: 'network', message: String((error && error.message) || error) }
  }

  const text = await response.text().catch(() => '')
  if (!response.ok) {
    const failure = parseErrorBody(text)
    return { ok: false, status: response.status, code: failure.code || '', message: failure.message || text.slice(0, 200) }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, code: 'parse', message: '模型清单不是合法 JSON' }
  }
  const list = (parsed && parsed.data && Array.isArray(parsed.data.models) ? parsed.data.models : []).map((item) => ({
    id: String(item.model || ''),
    name: String(item.display_name || item.model || ''),
    note: String(item.description || ''),
    category: String(item.category_name || item.category || ''),
  }))
  if (list.length === 0) return { ok: false, code: 'empty', message: '上游返回的模型清单是空的' }
  return { ok: true, models: list.filter((item) => item.id), version: parsed.data.version || '' }
}

/** 上游 code → 我们内部的语义 code。 */
export function classify(status, code) {
  const text = String(code || '')
  if (text === '40101') return 'missing_headers'
  if (text === '40103') return 'clock'
  if (text === '40104') return 'sign'
  if (text === '40105') return 'risk'
  if (text === '40109') return 'banned'
  if (text === '40301') return 'version'
  if (status === 401 || status === 403) return 'auth'
  if (status === 402) return 'quota'
  if (status === 429) return 'ratelimit'
  if (status >= 500) return 'http'
  return 'http'
}

/** 这个失败要不要换下一个账号试。 */
export function shouldFailover(result) {
  const code = String((result && result.code) || '')
  if (code === 'abort') return false
  if (code === 'missing_headers' || code === 'clock' || code === 'sign') return false // 插件自身问题，换号也没用
  if (code === 'version') return false // 版本门槛，换号没用
  return ['auth', 'quota', 'ratelimit', 'banned', 'risk', 'network', 'http'].includes(code) || Number(result.status) >= 500
}

/** 把失败翻成「能照着做」的中文。 */
export function explainFailure(result, account) {
  const code = String((result && result.code) || '')
  const raw = String((result && result.message) || '')
  const who = account && account.label ? `账号「${account.label}」` : '上游'

  if (code === 'missing_headers') {
    return `${who} 缺安全头（${raw}）。这通常是插件版本对不上平台改版，先重启 DSH 让插件重载。`
  }
  if (code === 'clock') {
    return `本机时间与网关不同步（${raw}）。签名时间戳是秒级的，把系统时间校准一下（误差别超过 5 分钟）。`
  }
  if (code === 'sign') {
    return `签名被拒（${raw}）。检查 X-Token 是不是完整复制（要 \`<tenant>:<JWT>\` 整段，JWT 必须三段）。`
  }
  if (code === 'risk') {
    return `网关判定为疑似攻击（${raw}）。**别再连续重试**，过一段时间再用；频繁失败可能触发风控。`
  }
  if (code === 'banned') {
    return `这个账号被平台封禁了（${raw}）。换一个账号。`
  }
  if (code === 'version') {
    return `客户端版本过低（${raw}）。把插件配置里的 appVersion 调成平台当前版本（浏览器 DevTools 里 x-app-version 那个值）。`
  }
  if (code === 'auth') {
    return `${who} 的 token 无效或已过期（${raw}）。重新从浏览器复制 x-token（Cookie 里那个 \`<tenant>:<JWT>\`）。`
  }
  if (code === 'quota') {
    return `${who} 积分/额度不足（${raw}）。去平台看一眼积分，或换号。`
  }
  if (code === 'ratelimit') {
    return `${who} 被限流（${raw}）。稍等再发，或加账号轮换。`
  }
  if (code === 'network') return `${raw}。检查这台机器能不能打开 agent.teleai.com.cn。`
  return raw || '上游没有给出可读的错误信息'
}

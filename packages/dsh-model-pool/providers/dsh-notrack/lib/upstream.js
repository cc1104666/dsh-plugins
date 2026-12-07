/**
 * notrack.ai 的上游客户端。
 *
 * 站点只有一个对话接口：POST /api/dispatch。
 * 它**不是** OpenAI 兼容接口 —— 甚至比 grok.online 更"原始"：
 *
 *   请求  {
 *           user_input: "<这一轮的话>",
 *           mode: "usual",        ← 只跑单模型；"debate" 才是三模型轮流
 *           model: "C",           ← 固定字母，后端据此路由到 NoTrack
 *           persona: "normal",
 *           max_turns: 3,
 *           chat_id: null,        ← null = 新会话，服务端会回一个 uuid
 *           attachments: [],
 *           regenerate: false,
 *           edit: false,
 *           edit_mid: null,
 *           via: "typed"
 *         }
 *
 *   响应  text/event-stream。注意它的分隔**不是**标准的 `\n\n`，
 *         实测流长这样（相邻事件直接粘在一起）：
 *
 *           data: {"type":"chat_meta","chat_id":"..."}
 *           data: {"type":"user","turn":0,"content":"..."}
 *           data: {"type":"thinking","speaker":"C","turn":1}
 *           data: {"type":"busy","why":"load","text":"..."}
 *           data: {"type":"delta","speaker":"C","turn":1,"chunk":"OK"}
 *           data: {"type":"message","speaker":"C","turn":1,"content":"OK","message_id":"..."}
 *           data: {"type":"done"}
 *
 *         所以不能用「按空行切块」来解析，这里改成「找到 data: 之后用括号计数
 *         抠出一个完整 JSON」—— 对粘包和半包都稳。
 *
 * 没有任何鉴权：不登录、不要 key。服务端会种一个 uid cookie 用来记会话，
 * 但我们每次都是新会话（把历史拍平进 user_input），所以不需要保存它。
 *
 * 私密性说明：站点宣称不落盘、不训练。这一点无法从客户端验证，用之前自己心里有数。
 */
import { canonicalModel } from './models.js'
import { makeFetcher } from './fetch.js'

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36'

function endpoint(config) {
  const base = String(config.siteBase || 'https://notrack.ai').replace(/\/$/, '')
  const api = config.apiPath || '/api/dispatch'
  return `${base}${api}`
}

function headersFor(config, accept) {
  const base = String(config.siteBase || 'https://notrack.ai').replace(/\/$/, '')
  const headers = {
    'content-type': 'application/json',
    accept: accept || 'text/event-stream',
    origin: base,
    referer: `${base}/chat`,
    'user-agent': config.userAgent || DEFAULT_UA,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
  }
  if (config.cookie) headers.cookie = config.cookie
  return headers
}

/** 一条消息取纯文本：OpenAI 的 content 可能是字符串，也可能是 [{type:'text',text}]。 */
export function contentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (!part || typeof part !== 'object') return ''
        if (typeof part.text === 'string') return part.text
        if (part.type === 'image_url' || part.type === 'input_image') return '[图片]'
        return ''
      })
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

/**
 * 站点对 user_input 的硬上限（字符数，不是 token）。
 *
 * 报错长这样，而且它**不是** HTTP 错误码，是 502 里带一段 JSON：
 *   {"type":"error","code":"too_long","plan":"free","max":4000,
 *    "limits":{"free":4000,"plus":12000,"pro":20000},
 *    "content":"user_input too long (max 4000 chars)"}
 *
 * 所以这里必须自己掐死，不能指望服务端宽容。
 */
const FREE_MAX_CHARS = 4000

/**
 * 按字符截断，保留头尾（头多尾少），中间换成省略标记。
 * 头尾都留是刻意的：这类长文往往开头有背景、结尾有诉求，只砍尾巴会丢掉问题本身。
 */
function clip(text, max) {
  const value = String(text || '')
  const limit = Math.max(0, Math.floor(max))
  if (value.length <= limit) return value
  if (limit < 160) return value.slice(0, limit)
  const reserve = 40 // 给省略标记留的位置
  const room = Math.max(0, limit - reserve)
  const head = Math.ceil(room * 0.65)
  const tail = Math.max(0, room - head)
  const omitted = value.length - head - tail
  const out = `${value.slice(0, head)}\n…（省略 ${omitted} 字）…\n${tail > 0 ? value.slice(value.length - tail) : ''}`
  return out.length > limit ? out.slice(0, limit) : out
}

/**
 * OpenAI 的 messages 数组 → notrack 的单个 user_input 字符串。
 *
 * 站点没有 messages 字段，也没有真正的 system 角色（只有一个「新会话指令」
 * instructions，触发限制时会整轮被拒），所以这里把三种东西按顺序拼成一段：
 *
 *   【系统设定】 ...      ← 来自 role=system（DSH 的 harness 提示词，通常超长）
 *   【对话历史】 用户：/助手：...   ← 中间轮次
 *   【当前提问】 ...      ← 最后一条 user，单独列出来，模型不会认错
 *
 * 拼装受 contextChars 约束，且**永远不超过 4000**：超了站点整轮拒收，
 * 表现就是 DSH 里连着重试 5 次然后 502。
 * 收缩顺序：先丢最老的历史 → 再压 system → 最后才压当前提问（它最重要）。
 *
 * 只有一条 user、且没有 system 时，直接用原文 —— 不给简单请求加噪音。
 */
export function buildNotrackPayload(config, body) {
  const messages = Array.isArray(body && body.messages) ? body.messages : []
  const systems = []
  const turns = []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const role = String(message.role || 'user')
    const text = contentText(message.content).trim()
    if (!text) continue
    if (role === 'system') {
      systems.push(text)
      continue
    }
    if (role === 'tool') {
      turns.push({ role: 'user', text: `工具返回：\n${text}` })
      continue
    }
    if (role !== 'user' && role !== 'assistant') continue
    turns.push({ role, text })
  }

  const configured = Number(config.contextChars) > 0 ? Number(config.contextChars) : FREE_MAX_CHARS
  // 再保险一层：配置写大了也没用，站点只认 4000
  const cap = Math.max(400, Math.min(configured, FREE_MAX_CHARS))

  const systemRaw = systems.join('\n\n').trim()
  const lastRaw = turns.length > 0 ? turns[turns.length - 1].text : ''
  const historyRaw = turns.slice(0, Math.max(0, turns.length - 1))

  const assemble = (systemText, picked, lastText) => {
    if (!systemText && picked.length === 0) return lastText
    const blocks = []
    if (systemText) blocks.push(`【系统设定】\n${systemText}`)
    if (picked.length > 0) {
      const lines = picked.map((item) => `${item.role === 'assistant' ? '助手' : '用户'}：${item.text}`)
      blocks.push(`【对话历史】\n${lines.join('\n\n')}`)
    }
    blocks.push(`【当前提问】\n${lastText}`)
    return blocks.join('\n\n')
  }

  let sysRatio = 0.3
  let lastRatio = 0.72
  let picked = historyRaw.slice(-6).map((item) => ({ role: item.role, text: clip(item.text, 500) }))
  let systemText = systemRaw ? clip(systemRaw, Math.floor(cap * sysRatio)) : ''
  let lastText = clip(lastRaw, Math.floor(cap * lastRatio))

  let userInput = assemble(systemText, picked, lastText)
  for (let guard = 0; guard < 60 && userInput.length > cap; guard += 1) {
    if (picked.length > 0) {
      picked = picked.slice(1)
    } else if (systemText && sysRatio > 0.02) {
      sysRatio *= 0.6
      systemText = clip(systemRaw, Math.floor(cap * sysRatio))
      if (systemText.length < 80) systemText = ''
    } else if (lastText.length > 160) {
      lastRatio *= 0.7
      lastText = clip(lastRaw, Math.max(200, Math.floor(cap * lastRatio)))
    } else {
      break
    }
    userInput = assemble(systemText, picked, lastText)
  }

  if (!userInput || userInput.length > cap) {
    // 兜底：任何情况下都不让超限的报文发出去
    userInput = clip(lastRaw || userInput, cap)
  }

  // 收缩完往往还剩一截富余（尤其是没有 system、没有历史的时候）。
  // 这里把当前提问尽量还原完整 —— 它才是真正要问的东西。
  if (lastText.length < lastRaw.length && userInput.length < cap) {
    const trial = clip(lastRaw, lastText.length + (cap - userInput.length))
    const assembled = assemble(systemText, picked, trial)
    if (assembled.length <= cap) {
      lastText = trial
      userInput = assembled
    }
  }

  return {
    model: canonicalModel(body && body.model),
    userInput: userInput || '你好',
  }
}

/**
 * 从一段以 `{` 开头的文本里抠出一个完整 JSON 对象。
 * 返回 { json, rest } —— rest 是 JSON 之后的剩余文本；不完整就返回 null。
 * 用括号计数而不是正则，因为 delta 的 chunk 里可能带 `}` 或引号。
 */
function takeJson(text) {
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return { json: text.slice(0, i + 1), rest: text.slice(i + 1) }
    }
  }
  return null
}

/**
 * 从一段响应体里认出站点的错误对象。
 *
 * 站点报错有三种皮：纯 JSON、`data: {…}` 单行、以及 SSE 多行。
 * 而且错误体的形状是 `{type:'error',code,content}`，**不是** `{error:{…}}`。
 * 早期版本只认第三种，于是 too_long 被归成了泛泛的 `http`，
 * 反代回 502，DSH 判定可重试，一路重试 5 次才报错。
 */
function parseUpstreamError(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  const candidates = [raw]
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith('data:')) candidates.push(trimmed.slice(5).trim())
  }
  for (const candidate of candidates) {
    if (!candidate) continue
    let parsed
    try {
      parsed = JSON.parse(candidate)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object') continue
    if (parsed.type === 'error' || parsed.code) return parsed
    if (parsed.error && typeof parsed.error === 'object') return parsed.error
  }
  return null
}

/**
 * 发一轮对话。不抛异常，所有失败都收成 {ok:false, code, status, message}，
 * 让反代那边能按 code 决定回 429 还是 502。
 *
 * @param {object} config
 * @param {{model:string, userInput:string}} payload
 * @param {{signal?:AbortSignal, onDelta?:(delta:string, full:string)=>void, onThinking?:()=>void}} [hooks]
 */
export async function chat(config, payload, hooks = {}, fetchImpl = null) {
  const started = Date.now()
  const doFetch = fetchImpl || (await makeFetcher(config))
  const body = JSON.stringify({
    user_input: payload.userInput,
    mode: 'usual',
    model: 'C',
    persona: 'normal',
    max_turns: 3,
    chat_id: null,
    attachments: [],
    regenerate: false,
    edit: false,
    edit_mid: null,
    via: 'typed',
  })

  let response
  try {
    response = await doFetch(endpoint(config), {
      method: 'POST',
      headers: headersFor(config),
      body,
      signal: hooks.signal,
    })
  } catch (error) {
    if (hooks.signal && hooks.signal.aborted) {
      return { ok: false, aborted: true, code: 'abort', status: 0, message: '请求被取消', elapsed: Date.now() - started }
    }
    return {
      ok: false,
      code: 'network',
      status: 0,
      message: `连不上 notrack.ai：${String((error && error.message) || error)}`,
      elapsed: Date.now() - started,
    }
  }

  const contentType = response.headers.get('content-type') || ''
  if (!response.ok || !contentType.includes('event-stream')) {
    const text = await response.text().catch(() => '')
    const failure = parseUpstreamError(text)
    return {
      ok: false,
      status: response.status,
      code: String(
        (failure && failure.code) || (response.status === 429 ? 'ratelimit' : 'http'),
      ),
      message: String(
        (failure && (failure.message || failure.content)) ||
          text.slice(0, 300) ||
          `HTTP ${response.status}`,
      ),
      elapsed: Date.now() - started,
    }
  }

  if (!response.body) {
    return { ok: false, status: 502, code: 'empty', message: '上游没有返回内容', elapsed: Date.now() - started }
  }

  const decoder = new TextDecoder()
  let buffer = ''
  let text = ''
  let finalText = ''
  let streamError = null
  let busyNote = ''
  let sawDone = false
  let chatId = ''
  let speaker = ''

  const handleJson = (raw) => {
    let evt
    try {
      evt = JSON.parse(raw)
    } catch {
      return
    }
    if (!evt || typeof evt !== 'object') return
    const type = String(evt.type || '')
    if (type === 'chat_meta') {
      chatId = String(evt.chat_id || '')
      return
    }
    if (type === 'thinking') {
      if (!speaker) speaker = String(evt.speaker || '')
      if (hooks.onThinking) hooks.onThinking()
      return
    }
    if (type === 'busy') {
      // 只是「高负载，可能慢一点」的提示，不是错误
      busyNote = String(evt.text || '')
      return
    }
    if (type === 'delta') {
      if (!speaker) speaker = String(evt.speaker || '')
      // debate 模式下会有多个 speaker；usual 只有一个，这里仍然只认第一个
      if (speaker && evt.speaker && String(evt.speaker) !== speaker) return
      const delta = String(evt.chunk || '')
      if (!delta) return
      text += delta
      if (hooks.onDelta) hooks.onDelta(delta, text)
      return
    }
    if (type === 'message' || type === 'consensus') {
      if (speaker && evt.speaker && String(evt.speaker) !== speaker) return
      if (typeof evt.content === 'string' && evt.content) finalText = evt.content
      return
    }
    if (type === 'error') {
      streamError = {
        code: String(evt.code || 'stream_error'),
        message: String(evt.content || evt.message || '上游在流式过程中报错'),
      }
      return
    }
    if (type === 'done') {
      sawDone = true
    }
  }

  const drain = () => {
    for (;;) {
      const at = buffer.indexOf('data:')
      if (at < 0) {
        buffer = ''
        return
      }
      if (at > 0) buffer = buffer.slice(at)
      const payloadText = buffer.slice(5).trimStart()
      if (!payloadText) return
      if (!payloadText.startsWith('{')) {
        // 非 JSON 的 data 行，直接丢掉这 5 个字符往后找
        buffer = buffer.slice(5)
        continue
      }
      const taken = takeJson(payloadText)
      if (!taken) return // 半包，等下一次 read
      buffer = taken.rest
      handleJson(taken.json)
      if (sawDone) return
    }
  }

  try {
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true })
      drain()
      if (sawDone) break
    }
    buffer += decoder.decode()
    drain()
  } catch (error) {
    if (hooks.signal && hooks.signal.aborted) {
      return { ok: false, aborted: true, code: 'abort', status: 0, message: '请求被取消', text, elapsed: Date.now() - started }
    }
    return {
      ok: false,
      code: 'network',
      status: 0,
      message: `读到一半断了：${String((error && error.message) || error)}`,
      text,
      elapsed: Date.now() - started,
    }
  }

  if (streamError) {
    return {
      ok: false,
      code: streamError.code,
      status: streamError.code === 'ratelimit' ? 429 : 502,
      message: streamError.message,
      text,
      elapsed: Date.now() - started,
    }
  }

  // message 事件的 content 是服务端最终版本，比 delta 拼出来的更可信
  const result = finalText || text

  if (!result.trim()) {
    return {
      ok: false,
      code: 'empty',
      status: 502,
      message: `模型这次一个字都没吐${busyNote ? `（站点提示：${busyNote}）` : ''}，重试一次通常就好`,
      text: result,
      elapsed: Date.now() - started,
    }
  }

  return {
    ok: true,
    status: 200,
    text: result,
    speaker,
    chatId,
    busyNote,
    finishReason: 'stop',
    elapsed: Date.now() - started,
  }
}

/**
 * 把上游 code 翻成「能照着做」的中文。
 */
export function explainFailure(result) {
  const code = String((result && result.code) || '')
  const raw = String((result && result.message) || '')

  if (code === 'ratelimit') {
    return `notrack.ai 在限流（${raw}）。等一会儿再发，或者少发几条 —— 免费站没有额度上限，但有突发限速。`
  }
  if (code === 'too_long') {
    return `这一轮拼给站点的内容超过字数上限：${raw}。插件已按 4000 字符自动截断，如果还报，说明 ~/.dsh/plugin-data/dsh-notrack/config.json 里的 contextChars 被调大了，改回 4000 再重启 DSH。`
  }
  if (code === 'instr_refused') {
    return '新会话的指令被站点拒绝了。清一下会话再发，或者把系统提示改得简单一点。'
  }
  if (code === 'busy') {
    return `站点在高负载（${raw}）。重试一次通常就好。`
  }
  if (code === 'network') {
    return `${raw}。检查网络能不能访问 notrack.ai。`
  }
  if (code === 'empty') {
    return raw
  }
  return raw
}

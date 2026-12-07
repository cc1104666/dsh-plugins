/**
 * notrack.ai 的模型清单。
 *
 * 和 grok.online 不一样，这里**只有一个模型**：
 *
 *   notrack-uncensored   NoTrack Uncensored
 *
 * 站点前端把 model 写死成 'C'（`const currentModel = 'C'`），后端再用这个字母
 * 路由到自家的 NoTrack 模型。官方付费 API（api.notrack.ai/v1）暴露的模型名是
 * `notrack-uncensored`，两边指的是同一个东西 —— 所以我们对外也用这个名字，
 * 用户从 DSH 里看到的 id 和官方文档能对上。
 *
 * 上下文 100K token，够用很久；但网页端一次请求只吃一段 user_input（没有
 * messages 数组），所以 lib/upstream.js 会把多轮历史拍平进一个字符串里。
 */

export const MODELS = [
  {
    id: 'notrack-uncensored',
    name: 'NoTrack Uncensored',
    mono: 'notrack',
    upstream: 'C',
    note: '免费、免登录、无审查，100K 上下文',
    input: ['text'],
  },
]

/** 网页端明确不开放的模型（留着占位，目前是空的）。 */
export const LOCKED_MODELS = []

export const DEFAULT_MODEL = 'notrack-uncensored'

const BY_KEY = new Map()
for (const item of [...MODELS, ...LOCKED_MODELS]) {
  BY_KEY.set(item.id, item)
  BY_KEY.set(item.mono, item)
}

/**
 * 把各种写法收成内部 id：
 *   `notrack-uncensored` / `notrack` / `NotTrack Uncensored` / `api.notrack.ai` 都行。
 * 认不出来就返回默认模型 —— DSH 传什么进来都别直接 500。
 */
export function canonicalModel(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return DEFAULT_MODEL
  const lower = raw.toLowerCase()
  if (BY_KEY.has(lower)) return BY_KEY.get(lower).id
  const normalized = lower.replace(/^api\./, '').replace(/[\s_.]+/g, '-')
  if (BY_KEY.has(normalized)) return BY_KEY.get(normalized).id
  if (normalized.includes('notrack') || normalized === 'c') return DEFAULT_MODEL
  const hit = MODELS.find((item) => normalized.includes(item.id) || item.id.includes(normalized))
  return hit ? hit.id : DEFAULT_MODEL
}

export function isLockedModel(value) {
  const id = canonicalModel(value)
  return LOCKED_MODELS.some((item) => item.id === id)
}

/** 转成 llm-pi-ai 要的模型条目形状。 */
export function toProviderModels(models = MODELS) {
  return models.map((item) => ({
    id: item.id,
    name: item.name,
    input: item.input || ['text'],
  }))
}

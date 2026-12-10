/**
 * TeleAgent 云网关签名（superagent-auth-v1）。
 *
 * 这套网关 2026-11 开始真验签，缺头 / 签错会分别回：
 *   40101 缺少安全头或签名头
 *   40103 时间不同步（ts 必须是**秒**）
 *   40104 签名无效 / 签名版本不支持
 *   40105 疑似攻击（风控，别再试）
 *   40109 账号被封
 *   40301 客户端版本过低（调 appVersion）
 *
 * 算法是**两轮嵌套 HMAC-SHA256**，两轮分隔符不同，这是最容易踩的坑：
 *
 *   K        = X-Token 去掉 "<tenant>:" 之后的 JWT 第 3 段（签名段，43 字符）
 *   m1       = "superagent-auth-v1/{token}/{installId}/{ts}/{nonce}"   ← 斜杠
 *   sig1     = hex(HMAC_SHA256(K, m1))
 *   bodyHash = hex(SHA256(实际发出的 body 原始字节))
 *   m2       = "superagent-auth-v1\n{METHOD}\n{signPath}\n{ts}\n{nonce}\n{appVersion}\n{bodyHash}"  ← 换行
 *   sig2     = hex(HMAC_SHA256(sig1, m2))   → X-Superagent-Signature
 *
 * 注意两处"两个不同字符串"的坑：
 *   · 头里版本是 `v1`，消息里的方案常量是 `superagent-auth-v1`
 *   · bodyHash 必须对应真正发出去的字节（重新序列化 JSON 就会变）
 */
import crypto from 'node:crypto'

export const SCHEME = 'superagent-auth-v1'
export const SIGN_VERSION = 'v1'

/**
 * X-Token 形如 `<tenant>:<JWT>`，密钥是 JWT 的第三段。
 * 也兼容只给了 JWT 的情况（此时 tenant 为空）。
 */
export function parseToken(token) {
  const raw = String(token || '').trim()
  if (raw === '') return { ok: false, error: 'token 为空' }
  const colon = raw.indexOf(':')
  const tenant = colon > 0 ? raw.slice(0, colon) : ''
  const jwt = colon > 0 ? raw.slice(colon + 1) : raw
  const parts = jwt.split('.')
  if (parts.length < 3) return { ok: false, error: 'token 不是 <tenant>:<JWT> 形式（JWT 应该有三段）' }
  const key = parts[2]
  if (!key) return { ok: false, error: 'JWT 第三段为空，无法作为签名密钥' }
  return { ok: true, token: raw, tenant, jwt, key }
}

/** JWT 里的过期时间（秒），用来在面板上提示 token 还剩多久。 */
export function tokenExpiry(token) {
  const parsed = parseToken(token)
  if (!parsed.ok) return 0
  try {
    const payload = JSON.parse(Buffer.from(parsed.jwt.split('.')[1], 'base64url').toString('utf8'))
    return Number(payload.exp) || 0
  } catch {
    return 0
  }
}

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function hmacHex(key, message) {
  return crypto.createHmac('sha256', key).update(message, 'utf8').digest('hex')
}

/**
 * 算一次请求的签名。
 * @param {object} input
 * @param {string} input.token       X-Token（<tenant>:<JWT>）
 * @param {string} input.installId   设备安装 id（随机 UUID 即可，网关不校验注册关系）
 * @param {string} input.method      大写方法
 * @param {string} input.signPath    只含路径，不含 query
 * @param {Buffer} input.body        真正要发出去的字节
 * @param {string} input.appVersion  与 X-App-Version 一致
 * @param {number} [input.ts]        秒级时间戳
 * @param {string} [input.nonce]     UUID
 */
export function computeSignature(input) {
  const parsed = parseToken(input.token)
  if (!parsed.ok) throw new Error(parsed.error)
  const ts = Number(input.ts) > 0 ? Math.floor(Number(input.ts)) : Math.floor(Date.now() / 1000)
  const nonce = input.nonce || crypto.randomUUID()
  const installId = String(input.installId || '').trim()
  if (!installId) throw new Error('缺少 installId')

  const m1 = [SCHEME, parsed.token, installId, String(ts), nonce].join('/')
  const sig1 = hmacHex(parsed.key, m1)
  const bodyHash = sha256Hex(input.body || Buffer.alloc(0))
  const m2 = [SCHEME, String(input.method || 'POST').toUpperCase(), input.signPath, String(ts), nonce, input.appVersion, bodyHash].join('\n')
  const signature = hmacHex(sig1, m2)
  return { ts, nonce, signature, installId, bodyHash }
}

/** 组装请求头。设备 id 和 installId 分开，但都允许是随机 UUID。 */
export function buildHeaders({ token, installId, deviceId, appVersion, signature, ts, nonce, extra }) {
  return {
    'content-type': 'application/json',
    accept: '*/*',
    'x-token': token,
    'x-app-version': appVersion,
    'x-os-type': 'web',
    'x-superagent-device-id': deviceId || installId,
    'x-superagent-install-id': installId,
    'x-superagent-nonce': nonce,
    'x-superagent-timestamp': String(ts),
    'x-superagent-sign-version': SIGN_VERSION,
    'x-superagent-signature': signature,
    ...(extra || {}),
  }
}

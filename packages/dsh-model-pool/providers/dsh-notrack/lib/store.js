/**
 * 插件自己的持久化层。
 *
 * 位置：<home>/.dsh/plugin-data/dsh-notrack/
 *   config.json   运行期配置（面板写入，可覆盖 DEFAULT_CONFIG）
 *   state.json    反代端口 + 上次注册信息（面板首帧就能显示，不用等网络）
 *
 * 为什么只有这两个：notrack.ai 没有登录、没有 API Key、也没有每日额度。
 * 全站靠「发了就答」的免费模式（突发限速，但没有计数器），所以这里既没有
 * auth.json，也没有 apiKey —— 插件不需要任何凭据。
 *
 * 全部写盘走 tmp + rename，避免进程被 kill 时留下半截 JSON。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_CONFIG = {
  /** 站点本体。/api/dispatch 挂在它下面，Origin/Referer 也得拼它。 */
  siteBase: 'https://notrack.ai',
  /** 对话接口路径。 */
  apiPath: '/api/dispatch',
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  /**
   * 可选的 Cookie。站点不要求，服务端会种一个 uid 用来记会话；
   * 但插件每轮都是新会话（历史拍平进 user_input），所以留空即可。
   */
  cookie: '',
  /**
   * 出口代理。notrack.ai 在国内直连不通，必须走代理。
   *
   *   留空  → 优先用 Electron 的 net.fetch（自动继承系统代理设置），最省事
   *   填写  → 强制走这个代理，支持 http://user:pass@host:port
   *
   * 实测这台机器的系统代理是 127.0.0.1:10808（v2ray 系），填上它最稳。
   */
  proxy: 'http://127.0.0.1:10808',
  /** 本机反代的固定端口。被占用会自动往后找，实际端口记在 state.json 里。 */
  relayPort: 43691,
  /** 注册进 DSH 模型选择器的 provider id / 显示名。 */
  providerId: 'notrack',
  providerName: 'NoTrack',
  /**
   * 单轮 user_input 的字数上限。**站点按字符算，不是 token。**
   *
   *   免费版 4000 / Plus 12000 / Pro 20000
   *
   * 写大了没用：upstream.js 里还有一层 4000 的硬限，超了站点直接
   * `{"type":"error","code":"too_long"}` 整轮拒收。
   */
  contextChars: 4000,
  /** DSH 端的假钥匙。反代不校验它，但 llm-pi-ai 要求有个 apiKeyEnv 有值。 */
  relayToken: 'local-relay',
  /** 留空用默认目录。 */
  dataDir: '',
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function mergeConfig(...layers) {
  const out = {}
  for (const layer of layers) {
    if (!isPlainObject(layer)) continue
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) continue
      out[key] = value
    }
  }
  return out
}

export function defaultDataDir() {
  return path.join(os.homedir(), '.dsh', 'plugin-data', 'dsh-notrack')
}

export function utcDay(date = new Date()) {
  return date.toISOString().slice(0, 10)
}

export function createStore(initialConfig = {}) {
  const patchRaw = isPlainObject(initialConfig) ? { ...initialConfig } : {}
  delete patchRaw.dataDir
  const dir = initialConfig.dataDir || defaultDataDir()
  const configPath = path.join(dir, 'config.json')
  const statePath = path.join(dir, 'state.json')

  const ensure = () => {
    fs.mkdirSync(dir, { recursive: true })
  }

  const readJSON = (file, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      return fallback
    }
  }

  const writeJSON = (file, value) => {
    ensure()
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  }

  ensure()

  let runtimeConfig = readJSON(configPath, {})
  if (!isPlainObject(runtimeConfig)) runtimeConfig = {}

  const store = {
    dir,

    config() {
      return mergeConfig(DEFAULT_CONFIG, patchRaw, runtimeConfig)
    },

    patchConfig(patch) {
      if (!isPlainObject(patch)) return store.config()
      runtimeConfig = mergeConfig(runtimeConfig, patch)
      writeJSON(configPath, runtimeConfig)
      return store.config()
    },

    state() {
      const value = readJSON(statePath, null)
      return isPlainObject(value) ? value : null
    },

    patchState(patch) {
      const current = store.state() || {}
      const next = { ...current, ...patch }
      next.at = Date.now()
      writeJSON(statePath, next)
      return store.state()
    },
  }

  return store
}

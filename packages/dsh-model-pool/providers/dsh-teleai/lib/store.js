/**
 * 插件自己的持久化层。
 *
 * 位置：<home>/.dsh/plugin-data/dsh-teleai/
 *   config.json   运行期配置（面板写入）：账号池 + 站点参数
 *   state.json    反代端口、上次注册信息、模型缓存时间
 *
 * 为什么账号是数组：这套网关按账号计积分，多账号轮换是常态；
 * 每个账号只需要两样东西 —— X-Token 和一个 installId（随机 UUID 就行）。
 *
 * 全部写盘走 tmp + rename，避免进程被 kill 时留下半截 JSON。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_CONFIG = {
  /** 站点本体。 */
  siteBase: 'https://agent.teleai.com.cn',
  /** 对话接口（OpenAI 兼容，但要签名的那个）。 */
  chatPath: '/superCowork/sapi/api/v1/chat/completions',
  /** 模型清单接口。 */
  modelsPath: '/superCowork/sapi/api/v1/model-options',
  /** 参与签名的客户端版本号；平台抬门槛时会回 40301，改这里。 */
  appVersion: '3.2.0-rc.1',
  /** model-options 的语言参数。 */
  language: 'zh-CN',
  /** 本机反代的固定端口。被占用会自动往后找，实际端口记在 state.json 里。 */
  relayPort: 43692,
  /** 注册进 DSH 模型选择器的 provider id / 显示名。 */
  providerId: 'teleai',
  providerName: 'TeleAgent 星辰',
  /** DSH 端的假钥匙。反代不校验它，但 llm-pi-ai 要求有个 apiKeyEnv 有值。 */
  relayToken: 'local-relay',
  /** 单轮最长等待，毫秒。TeleAgent 跑长任务时很慢，默认给足 10 分钟。 */
  timeoutMs: 600000,
  /** 账号池。{ id, label, token, installId, enabled } */
  accounts: [],
  /** DSH 运行时，每个启用账号按北京时间每天请求一次每日登录奖励。 */
  autoDailyLogin: true,
  /** 模型缓存（来自 model-options），面板首帧就能显示。 */
  models: [],
  /** 留空用默认目录。 */
  dataDir: '',
}

/** 拿不到 model-options 时的兜底清单（2026-12 实测）。 */
export const FALLBACK_MODELS = [
  { id: 'chat-pro', name: '智能', note: '按任务复杂度自动匹配，日常办公' },
  { id: 'chat-flagship', name: '旗舰', note: 'PPT、代码开发等复杂场景' },
  { id: 'chat-flash', name: '极速', note: '问答、总结、改写等轻量场景' },
  { id: 'xing4.1-preview', name: 'Xing4.1-Preview', note: '285b，长程任务与前端代码' },
  { id: 'qwen4-max', name: 'Qwen4-Max', note: 'Qwen 系列旗舰' },
  { id: 'kimi-k3.1-pro-a', name: 'Kimi K3.1 Pro', note: '复杂任务与专业工作' },
]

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
  return path.join(os.homedir(), '.dsh', 'plugin-data', 'dsh-teleai')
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

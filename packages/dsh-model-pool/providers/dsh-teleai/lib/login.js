/**
 * 扫码登录：插件拉起一个受控 Chrome，登录完成后直接从浏览器里把 x-token 取出来。
 *
 * 为什么不用「回调劫持」那条路（已实测否定）：
 *   · authorize 接口虽然不校验 redirect_uri，但**非白名单**的 redirect_uri 不会
 *     生成 loginFlowId/state，落到 /master-auth 时页面退化成「手机号/账号登录」，
 *     连扫码 tab 都没有 —— 拿不到扫码页，等于白做。
 *   · 而且真实浏览器打开那个地址会回 400（curl 却是 302），协议层还有别的坑。
 *
 * 现在这条路：
 *   ① 用 Chrome 的远程调试端口（CDP）起一个独立 profile 的窗口，直接开**正规登录页**
 *      https://agent.teleai.com.cn/meter/teleagent-login/login
 *      （它内嵌 open.e.189.cn 的天翼登录框，扫码 / 短信两个 tab 都在）
 *   ② 轮询 CDP 的 Storage.getCookies，等 x-token 出现
 *   ③ 拿到就写进账号池，然后关掉浏览器
 *
 * 好处：走的是平台认可的登录流程，不碰任何白名单；token 是真的登录态；
 * 用户看到的就是熟悉的扫码页。代价：需要本机有 Chrome 或 Edge。
 */
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { parseToken } from './sign.js'

/** 正规登录页（内嵌天翼账号登录框，有扫码 tab）。 */
const LOGIN_PAGE = 'https://agent.teleai.com.cn/meter/teleagent-login/login'
/** 等登录完成的上限。 */
const TIMEOUT_MS = 5 * 60 * 1000
/** 轮询间隔。 */
const POLL_MS = 1200
/** 站点域，用来优先挑 cookie。 */
const SITE = 'teleai.com.cn'

const TOKEN_COOKIE = /^(x-token|token|authorization)$/i
const TOKEN_KEYS = /token|credential|authorization/i

const text = (value) => String(value === undefined || value === null ? '' : value)
const fail = (error) => text((error && error.message) || error)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 常见浏览器路径。 */
function browserCandidates() {
  const list = []
  const add = (p) => {
    if (p && !list.includes(p)) list.push(p)
  }
  add('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe')
  add('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe')
  if (process.env.LOCALAPPDATA) add(path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  if (process.env.PROGRAMFILES) add(path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe'))
  add('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')
  add('C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe')
  if (process.env.PROGRAMFILES) add(path.join(process.env.PROGRAMFILES, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
  return list
}

function findBrowser() {
  for (const candidate of browserCandidates()) {
    try {
      if (fs.existsSync(candidate)) return candidate
    } catch {
      /* 没权限就当没有 */
    }
  }
  return ''
}

/** 找一个空闲端口给 CDP 用。 */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

/** 读本机调试端口的 JSON 接口（不走系统代理）。 */
function localJson(port, pathname, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname, timeout: timeoutMs }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) {
          reject(new Error('调试端口返回的不是 JSON'))
        }
      })
    })
    req.on('timeout', () => {
      req.destroy(new Error('调试端口没响应'))
    })
    req.on('error', reject)
  })
}

/** ws 包 / 内置 WebSocket 都兼容。 */
async function loadWebSocket() {
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket
  try {
    const mod = await import('ws')
    return mod.default || mod.WebSocket || mod
  } catch {
    return null
  }
}

/** 统一 ws 包（EventEmitter）与内置 WebSocket（事件属性）的接口。 */
function attach(sock, handlers) {
  const bind = (name, fn) => {
    if (typeof sock.on === 'function') {
      sock.on(name, (arg) => {
        if (name === 'message') fn(typeof arg === 'string' ? arg : Buffer.isBuffer(arg) ? arg.toString('utf8') : text(arg))
        else fn(arg)
      })
    } else if (typeof sock.addEventListener === 'function') {
      sock.addEventListener(name, (event) => fn(name === 'message' ? text(event && event.data) : event))
    }
  }
  bind('open', handlers.open || (() => {}))
  bind('message', handlers.message || (() => {}))
  bind('error', handlers.error || (() => {}))
  bind('close', handlers.close || (() => {}))
}

/** 极简 CDP 客户端：只要 request/response，不用事件。 */
function connectCdp(wsUrl, WS) {
  return new Promise((resolve, reject) => {
    let sock
    try {
      sock = new WS(wsUrl)
    } catch (error) {
      reject(error)
      return
    }
    const pending = new Map()
    let seq = 0
    let settled = false

    const api = {
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const id = ++seq
          const timer = setTimeout(() => {
            pending.delete(id)
            rej(new Error(`CDP ${method} 超时`))
          }, 15000)
          pending.set(id, (msg) => {
            clearTimeout(timer)
            if (msg.error) rej(new Error(text(msg.error.message) || 'CDP 调用失败'))
            else res(msg.result || {})
          })
          try {
            sock.send(JSON.stringify({ id, method, params }))
          } catch (error) {
            clearTimeout(timer)
            pending.delete(id)
            rej(error)
          }
        })
      },
      close() {
        try {
          sock.close()
        } catch {
          /* 已经断了 */
        }
      },
    }

    attach(sock, {
      open: () => {
        if (settled) return
        settled = true
        resolve(api)
      },
      message: (raw) => {
        let msg
        try {
          msg = JSON.parse(raw)
        } catch {
          return
        }
        if (msg.id && pending.has(msg.id)) {
          const fn = pending.get(msg.id)
          pending.delete(msg.id)
          fn(msg)
        }
      },
      error: () => {
        if (settled) return
        settled = true
        reject(new Error('连不上浏览器的调试端口'))
      },
      close: () => {
        if (settled) return
        settled = true
        reject(new Error('浏览器调试连接被关闭'))
      },
    })
  })
}

/** 从一堆 cookie 里挑出 x-token。 */
function pickToken(cookies) {
  const ordered = [...cookies].sort((a, b) => {
    const sa = text(a.domain).includes(SITE) ? 0 : 1
    const sb = text(b.domain).includes(SITE) ? 0 : 1
    return sa - sb
  })
  for (const cookie of ordered) {
    if (!TOKEN_COOKIE.test(text(cookie.name))) continue
    let value = text(cookie.value)
    try {
      value = decodeURIComponent(value)
    } catch {
      /* 原样用 */
    }
    if (parseToken(value).ok) return { token: value, via: `cookie ${cookie.name} @ ${cookie.domain}` }
  }
  return null
}

/** 从 localStorage / sessionStorage 里兜一层（平台可能把 token 放这儿）。 */
function pickTokenFromStorage(entries) {
  for (const [key, value] of entries) {
    if (!TOKEN_KEYS.test(key)) continue
    let raw = text(value)
    if (raw.startsWith('"') && raw.endsWith('"')) {
      try {
        raw = JSON.parse(raw)
      } catch {
        /* 原样用 */
      }
    }
    if (parseToken(raw).ok) return { token: raw, via: `storage ${key}` }
  }
  return null
}

function labelFromToken(token, fallback) {
  const parsed = parseToken(token)
  if (!parsed.ok) return fallback
  try {
    const payload = JSON.parse(Buffer.from(parsed.jwt.split('.')[1], 'base64url').toString('utf8'))
    const name = payload.accountName || payload.userName || payload.name || payload.nickName || ''
    if (name) return String(name).slice(0, 40)
  } catch {
    /* 载荷解不开就算了 */
  }
  return fallback
}

/**
 * @param {object} deps
 * @param {() => string} deps.getDataDir  插件数据目录（浏览器 profile 放这儿）
 * @param {(token:string, label:string) => Promise<object>} deps.saveToken
 * @param {(msg:string) => void} [deps.log]
 */
export function createLoginFlow(deps) {
  const log = deps.log || (() => {})

  let state = {
    phase: 'idle',
    url: LOGIN_PAGE,
    startedAt: 0,
    error: '',
    hint: '',
    account: null,
    browser: '',
    port: 0,
  }

  let child = null
  let cdp = null
  let running = false
  let cancelled = false

  const status = () => ({
    phase: state.phase,
    pending: state.phase === 'waiting',
    url: state.url,
    startedAt: state.startedAt,
    account: state.account,
    error: state.error,
    hint: state.hint,
    browser: state.browser,
    port: state.port,
  })

  function killBrowser() {
    if (cdp) {
      cdp.close()
      cdp = null
    }
    if (child && !child.killed) {
      try {
        child.kill()
      } catch {
        /* 已经退了 */
      }
    }
    child = null
  }

  /** 等调试端口起来，顺便拿到 ws 地址。 */
  async function waitForCdp(port, deadline) {
    const WS = await loadWebSocket()
    if (!WS) throw new Error('运行时没有可用的 WebSocket 客户端')
    let lastError = null
    while (Date.now() < deadline) {
      if (cancelled) throw new Error('已取消')
      try {
        const info = await localJson(port, '/json/version', 1500)
        if (info && info.webSocketDebuggerUrl) {
          return await connectCdp(info.webSocketDebuggerUrl, WS)
        }
      } catch (error) {
        lastError = error
      }
      await sleep(400)
    }
    throw lastError || new Error('浏览器调试端口没起来')
  }

  /** 读一次 cookie（含 localStorage 兜底）。 */
  async function readToken(client) {
    let cookies = []
    try {
      const result = await client.send('Storage.getCookies')
      cookies = (result && result.cookies) || []
    } catch {
      try {
        const result = await client.send('Network.getAllCookies')
        cookies = (result && result.cookies) || []
      } catch {
        /* 两个都不行就只走 storage */
      }
    }
    const hit = pickToken(cookies)
    if (hit) return hit

    // localStorage 兜底：挂到 teleai 的页面上问一句
    try {
      const targets = await client.send('Target.getTargets')
      const page = ((targets && targets.targetInfos) || []).find(
        (item) => item.type === 'page' && text(item.url).includes(SITE),
      )
      if (!page) return null
      const attached = await client.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })
      const sessionId = attached.sessionId
      const evaluated = await client.send('Runtime.evaluate', {
        expression: `JSON.stringify([...Object.entries(localStorage), ...Object.entries(sessionStorage)])`,
        returnByValue: true,
      })
      const raw = evaluated && evaluated.result ? evaluated.result.value : ''
      const entries = raw ? JSON.parse(raw) : []
      return pickTokenFromStorage(entries)
    } catch {
      return null
    }
  }

  async function run(deadline) {
    try {
      cdp = await waitForCdp(state.port, Math.min(deadline, Date.now() + 20000))
      log('调试通道已连上，开始等登录态')
      while (!cancelled && Date.now() < deadline) {
        if (state.phase !== 'waiting') return
        const hit = await readToken(cdp)
        if (hit) {
          const label = labelFromToken(hit.token, '扫码账号')
          let account = null
          try {
            account = await deps.saveToken(hit.token, label)
          } catch (error) {
            state = { ...state, phase: 'error', error: `拿到了 token 但保存失败：${fail(error)}` }
            return
          }
          state = { ...state, phase: 'done', account, error: '', hint: `来源：${hit.via}` }
          log(`登录成功（${hit.via}）`)
          killBrowser()
          return
        }
        // 浏览器被用户关掉了
        if (child && child.exitCode !== null) {
          state = { ...state, phase: 'error', error: '浏览器关掉了，没等到登录态', hint: '再点一次「扫码登录」' }
          return
        }
        await sleep(POLL_MS)
      }
      if (state.phase === 'waiting' && !cancelled) {
        state = { ...state, phase: 'error', error: '等太久了（5 分钟），登录没完成', hint: '再点一次「扫码登录」' }
        killBrowser()
      }
    } catch (error) {
      if (state.phase !== 'waiting') return
      state = { ...state, phase: 'error', error: fail(error), hint: '浏览器可能被占用，关掉它再试' }
      killBrowser()
    } finally {
      running = false
    }
  }

  /** 开一轮登录：起浏览器 + 后台轮询。 */
  function begin() {
    if (running && state.phase === 'waiting') return { ok: true, url: state.url, reuse: true }

    const exe = findBrowser()
    if (!exe) {
      state = { ...state, phase: 'error', error: '没找到 Chrome 或 Edge，装一个再试（或者手动粘 token）' }
      return { ok: false, error: state.error }
    }

    cancelled = false
    running = true
    const startedAt = Date.now()
    state = {
      phase: 'waiting',
      url: LOGIN_PAGE,
      startedAt,
      error: '',
      hint: '浏览器已经打开，扫码或短信登录都行',
      account: null,
      browser: exe,
      port: 0,
    }

    freePort()
      .then((port) => {
        state = { ...state, port }
        const base = deps.getDataDir ? deps.getDataDir() : ''
        const profileDir = base ? path.join(base, 'browser-profile') : ''
        const args = [`--remote-debugging-port=${port}`]
        if (profileDir) {
          try {
            fs.mkdirSync(profileDir, { recursive: true })
            args.push(`--user-data-dir=${profileDir}`)
          } catch {
            /* 建不出来就用默认 profile，可能被占用，先试 */
          }
        }
        args.push('--no-first-run', '--no-default-browser-check', '--remote-allow-origins=*')
        // 自测时用无头模式，别弹窗打扰人
        if (process.env.TELEAI_LOGIN_HEADLESS === '1') args.unshift('--headless=new', '--disable-gpu')
        args.push(LOGIN_PAGE)
        log(`拉起浏览器：${path.basename(exe)} @ 调试端口 ${port}`)
        child = spawn(exe, args, { stdio: 'ignore', windowsHide: false })
        child.on('error', (error) => {
          if (state.phase === 'waiting') {
            state = { ...state, phase: 'error', error: `浏览器起不来：${fail(error)}` }
            running = false
          }
        })
        return run(startedAt + TIMEOUT_MS)
      })
      .catch((error) => {
        state = { ...state, phase: 'error', error: fail(error) }
        running = false
      })

    return { ok: true, url: LOGIN_PAGE }
  }

  function reset() {
    cancelled = true
    killBrowser()
    running = false
    state = { phase: 'idle', url: LOGIN_PAGE, startedAt: 0, error: '', hint: '', account: null, browser: '', port: 0 }
    return status()
  }

  return { begin, status, reset, LOGIN_PAGE }
}

export { LOGIN_PAGE, findBrowser, freePort, pickToken, labelFromToken }

/**
 * 取数层：决定这一轮请求从哪条路出去。
 *
 * 这不是过度设计，是被环境逼出来的。三条路各有各的存在理由：
 *
 * ① Electron 的 net.fetch
 *    DSH 本体是 Electron，插件跑在主进程里。这条路的好处是走 Chromium 的
 *    网络栈 —— TLS 指纹和一个真浏览器完全一致，Cloudflare 不会拦；系统代理
 *    也是自动继承的。**能用就用它。**
 *
 * ② 系统 curl（spawn 子进程）
 *    Electron 拿不到时用这个。curl 用 Schannel（Windows 原生 TLS），指纹同样
 *    正常，实测能完整拿到 notrack.ai 的 SSE 流。
 *
 *    为什么不用 Node 自己的 https/TLS：实测走不通。同样的 CONNECT 隧道、
 *    同样的请求头，Node 的 OpenSSL 只能收到第一批 213 字节（chat_meta + user
 *    两条事件），之后再无数据 —— 而 curl 和 PowerShell 用同一个代理、同一套
 *    请求头都能拿到完整的 delta/message/done。这是 Cloudflare 按 TLS 指纹
 *    （JA3）做的分流：Node 的指纹不在正常浏览器名单里，被当成爬虫卡住了。
 *    所以这里不是"偷懒调外部命令"，是唯一可靠的做法。
 *
 * ③ globalThis.fetch
 *    最后的兜底（直连）。在国内基本连不上，会如实报错。
 */
import fs from 'node:fs'
import { spawn } from 'node:child_process'

let electronFetchCache = null
let electronProbed = false

/** 试着拿 Electron 的 net.fetch。不是 Electron 环境就返回 null。 */
export async function resolveElectronFetch() {
  if (electronProbed) return electronFetchCache
  electronProbed = true
  try {
    const mod = await import('electron')
    const net = (mod && mod.net) || (mod && mod.default && mod.default.net)
    if (net && typeof net.fetch === 'function') {
      electronFetchCache = (url, options) => net.fetch(url, options)
    }
  } catch {
    /* 不是 Electron，或者没开 ESM 入口 —— 正常，走兜底 */
  }
  return electronFetchCache
}

function curlPath() {
  const root = process.env.SystemRoot || 'C:\\Windows'
  const candidates = [`${root}\\System32\\curl.exe`, `${root}\\Sysnative\\curl.exe`]
  for (const item of candidates) {
    try {
      if (fs.existsSync(item)) return item
    } catch {
      /* ignore */
    }
  }
  return 'curl'
}

/**
 * 把任意 Readable 包成"先读响应头、再按 chunked / content-length 读正文"。
 * curl 的 stdout 和原始 socket 都能用。
 */
function makeHeadReader(stream) {
  let buffer = Buffer.alloc(0)
  let ended = false
  const queue = []
  let waiter = null

  const wake = () => {
    if (!waiter) return
    const fn = waiter
    waiter = null
    fn()
  }

  stream.on('data', (chunk) => {
    queue.push(chunk)
    wake()
  })
  stream.once('end', () => {
    ended = true
    wake()
  })
  stream.once('error', () => {
    ended = true
    wake()
  })

  const pump = () => {
    while (queue.length > 0) {
      buffer = Buffer.concat([buffer, queue.shift()])
    }
  }

  const wait = async () => {
    if (queue.length === 0 && !ended) {
      await new Promise((resolve) => {
        waiter = resolve
      })
    }
    pump()
  }

  return {
    async readHead() {
      for (;;) {
        pump()
        const idx = buffer.indexOf('\r\n\r\n')
        if (idx >= 0) {
          const headText = buffer.slice(0, idx).toString('utf8')
          const rest = buffer.slice(idx + 4)
          buffer = Buffer.alloc(0)
          const lines = headText.split('\r\n')
          const statusLine = lines.shift() || ''
          const status = Number((statusLine.match(/HTTP\/\d\.\d\s+(\d{3})/) || [])[1]) || 0
          const headers = {}
          for (const line of lines) {
            const at = line.indexOf(':')
            if (at < 0) continue
            headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim()
          }
          return { status, headers, rest }
        }
        if (buffer.length > 128 * 1024) throw new Error('响应头过大')
        if (ended && queue.length === 0) {
          if (buffer.length === 0) throw new Error('连接在响应头之前就关闭了')
          throw new Error(`响应头不完整：${buffer.slice(0, 200).toString('utf8')}`)
        }
        await wait()
      }
    },

    async *body(headers, rest) {
      const transfer = String(headers['transfer-encoding'] || '').toLowerCase()
      const length = Number(headers['content-length'])
      let buf = rest

      if (transfer.includes('chunked')) {
        for (;;) {
          // 读 chunk 大小行
          for (;;) {
            const idx = buf.indexOf('\r\n')
            if (idx >= 0) {
              const sizeLine = buf.slice(0, idx).toString('utf8').trim()
              const size = parseInt(sizeLine.split(';')[0], 16)
              buf = buf.slice(idx + 2)
              if (!Number.isFinite(size) || size === 0) return
              // 读满这一块
              for (;;) {
                if (buf.length >= size + 2) {
                  yield buf.slice(0, size)
                  buf = buf.slice(size + 2)
                  break
                }
                if (queue.length === 0 && ended) {
                  if (buf.length > 0) yield buf
                  return
                }
                await wait()
              }
              break
            }
            if (queue.length === 0 && ended) return
            await wait()
          }
        }
      }

      if (Number.isFinite(length) && length >= 0) {
        if (buf.length > 0) yield buf
        let left = length - buf.length
        while (left > 0) {
          if (queue.length === 0 && ended) return
          await wait()
          while (queue.length > 0 && left > 0) {
            const chunk = queue.shift()
            const take = chunk.length <= left ? chunk : chunk.slice(0, left)
            left -= take.length
            if (take.length > 0) yield take
          }
        }
        return
      }

      if (buf.length > 0) yield buf
      // 注意：这个分支读的是 queue 本身，**不能**用 wait() —— wait() 会把 queue
      // 搬进 buffer，搬走等于丢数据。表现就是只吐出第一批（rest）然后直接结束。
      for (;;) {
        while (queue.length > 0) yield queue.shift()
        if (ended) return
        await new Promise((resolve) => {
          waiter = resolve
        })
      }
    },
  }
}

/** 用系统 curl 发请求，返回一个"够用的 Response"（字段对齐 chat() 的用法）。 */
export function curlFetch(proxy, url, options = {}) {
  const args = ['-sS', '-N', '--max-time', String(Number(options.timeout) || 300)]
  if (proxy) args.push('--proxy', proxy)
  args.push('-X', options.method || 'GET')
  args.push('-D', '-') // 响应头也打到 stdout，由 makeHeadReader 拆
  // 走代理时 curl 会先把 "HTTP/1.1 200 Connection established" 也打进 stdout，
  // 那条是隧道确认头，不是真响应 —— 必须抑制，否则会被当成最终响应。
  args.push('--suppress-connect-headers')
  for (const [key, value] of Object.entries(options.headers || {})) {
    if (value === undefined || value === null) continue
    args.push('-H', `${key}: ${value}`)
  }
  if (options.body !== undefined && options.body !== null) {
    args.push('--data-binary', '@-')
  }
  args.push(url)

  const child = spawn(curlPath(), args, { stdio: ['pipe', 'pipe', 'pipe'] })

  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
    if (stderr.length > 4000) stderr = stderr.slice(-2000)
  })

  if (options.body !== undefined && options.body !== null) {
    child.stdin.on('error', () => {})
    child.stdin.end(options.body)
  } else {
    child.stdin.end()
  }

  if (options.signal) {
    options.signal.addEventListener('abort', () => {
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    })
  }

  const reader = makeHeadReader(child.stdout)
  const chunks = []

  const responsePromise = (async () => {
    const { status, headers, rest } = await reader.readHead()
    // curl 作为 HTTP 客户端**已经自己解过 chunked 了**，stdout 里是明文。
    // 如果这里还按 Transfer-Encoding: chunked 去解一遍，会把 "data: {...}"
    // 当成十六进制长度行解析（'d' 恰好是合法 hex），吐出一堆垃圾。
    // 所以把 transfer-encoding 抹掉，让它走"读到关闭"的分支。
    const bodyHeaders = { ...headers }
    delete bodyHeaders['transfer-encoding']
    delete bodyHeaders['content-length']
    const bodyStream = reader.body(bodyHeaders, rest)
    const iterable = {
      async *[Symbol.asyncIterator]() {
        for await (const chunk of bodyStream) {
          chunks.push(chunk)
          yield chunk
        }
      },
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: {
        get(name) {
          const value = headers[String(name).toLowerCase()]
          return value === undefined ? null : value
        },
      },
      body: iterable,
      async text() {
        for await (const chunk of bodyStream) chunks.push(chunk)
        return Buffer.concat(chunks).toString('utf8')
      },
    }
  })()

  // 让调用方还能拿到 curl 的报错文本
  responsePromise.catch(() => {})
  child.on('close', (code) => {
    if (code !== 0 && stderr) {
      responsePromise.then(
        (res) => {
          if (!res.__stderr) res.__stderr = stderr
        },
        () => {},
      )
    }
  })

  return responsePromise
}

/**
 * 给 upstream 用的 fetch 实现。
 *
 * 顺序：显式 proxy + curl → Electron → 直连。
 * 配了 proxy 就直接走 curl（已验证能拿到完整流），不配则优先 Electron。
 */
export async function makeFetcher(config) {
  const explicit = String((config && config.proxy) || '').trim()
  if (explicit) {
    return (url, options) => curlFetch(explicit, url, options)
  }
  const electronFetch = await resolveElectronFetch()
  if (electronFetch) return electronFetch
  return (url, options) => globalThis.fetch(url, options)
}

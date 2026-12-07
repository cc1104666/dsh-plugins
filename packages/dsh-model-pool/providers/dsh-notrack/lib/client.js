/**
 * dsh-notrack —— 浏览器半区。
 *
 * 形态：输入框下方 dock 里一个「NoTrack」胶囊 + 插件页里的一张卡片（同一份面板）。
 *
 * 和 grok 那个面板的区别：这个没有额度、没有出口池，所以面板只讲三件事：
 *   ① 反代起来了没、地址是什么
 *   ② 模型有没有注册进 DSH 选择器
 *   ③ 试一句 —— 分辨「上游不通」还是「没注册上」
 *
 * 注意：整个文件包在 IIFE 里。DSH 把每个插件的 client.js 当普通脚本塞进同一个
 * 全局作用域，顶层写 const 会跟别的插件撞名（踩过：MODULE_LOADER 重复声明，
 * 直接把 DSH 打进恢复模式）。
 */
;(function () {
  const MODULE_LOADER = window.__ModuleLoader__ || window.ModuleLoader
  if (!MODULE_LOADER || typeof MODULE_LOADER.load !== 'function') {
    console.error('[dsh-notrack] 找不到模块加载器，浏览器半区未加载')
  } else
    MODULE_LOADER.load({
      id: 'dsh-notrack',
      factory: (require) => {
        const module = { exports: {} }
        const exports = module.exports

        const React = require('react')
        const h = React.createElement

        const BASE = '/plugins/dsh-notrack'
        const name = 'dsh-notrack-client'
        const inject = ['slots']

        // ---------------------------------------------------------------- 基础工具

        async function api(path, body) {
          try {
            const options =
              body === undefined
                ? { method: 'GET' }
                : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
            const response = await fetch(BASE + path, options)
            const parsed = await response.json().catch(() => null)
            if (parsed === null) {
              if (response.status === 404 || response.status === 405) {
                return {
                  ok: false,
                  stale: true,
                  error: `宿主端没有这条接口（${path} → HTTP ${response.status}）——插件刚装/刚更新过，重启 DSH 后生效`,
                }
              }
              return { ok: false, error: `响应不是 JSON（HTTP ${response.status}）` }
            }
            if (!parsed.ok && parsed.error === undefined) parsed.error = `HTTP ${response.status}`
            return parsed
          } catch (error) {
            return { ok: false, error: `请求失败：${String((error && error.message) || error)}` }
          }
        }

        function detectDark() {
          const root = document.documentElement
          const attr = `${root.dataset ? root.dataset.theme || '' : ''} ${root.className || ''}`
          if (/light/i.test(attr)) return false
          if (/dark/i.test(attr)) return true
          if (root.style && root.style.colorScheme) return root.style.colorScheme !== 'light'
          try {
            return window.matchMedia('(prefers-color-scheme: dark)').matches
          } catch {
            return false
          }
        }

        function useTheme() {
          const [dark, setDark] = React.useState(detectDark)
          React.useEffect(() => {
            let media
            try {
              media = window.matchMedia('(prefers-color-scheme: dark)')
            } catch {
              media = null
            }
            const sync = () => setDark(detectDark())
            const observer = new MutationObserver(sync)
            observer.observe(document.documentElement, {
              attributes: true,
              attributeFilter: ['data-theme', 'class', 'style'],
            })
            if (media && media.addEventListener) media.addEventListener('change', sync)
            return () => {
              observer.disconnect()
              if (media && media.removeEventListener) media.removeEventListener('change', sync)
            }
          }, [])
          return dark
        }

        function palette(dark) {
          return dark
            ? {
                dark,
                panel: '#1e2129',
                soft: '#232732',
                border: '#2e333f',
                text: '#e6e8ec',
                muted: '#98a1b0',
                accent: '#4c8dff',
                accentText: '#ffffff',
                ok: '#3ddc84',
                warn: '#ffb020',
                danger: '#ff6b6b',
                input: '#12141a',
              }
            : {
                dark,
                panel: '#ffffff',
                soft: '#f4f6f9',
                border: '#e0e5ec',
                text: '#1b1f24',
                muted: '#657083',
                accent: '#2f6fed',
                accentText: '#ffffff',
                ok: '#12a150',
                warn: '#b86e00',
                danger: '#d64545',
                input: '#fbfcfe',
              }
        }

        function dot(color, p) {
          return h('span', {
            style: {
              display: 'inline-block',
              width: 7,
              height: 7,
              borderRadius: 99,
              background: color,
              marginRight: 6,
              flex: '0 0 auto',
            },
          })
        }

        function Button({ children, onClick, disabled, tone, p }) {
          const bg = tone === 'primary' ? p.accent : p.soft
          const fg = tone === 'primary' ? p.accentText : p.text
          return h(
            'button',
            {
              type: 'button',
              onClick,
              disabled,
              style: {
                appearance: 'none',
                border: `1px solid ${tone === 'primary' ? p.accent : p.border}`,
                background: disabled ? p.border : bg,
                color: disabled ? p.muted : fg,
                padding: '6px 12px',
                borderRadius: 8,
                fontSize: 12.5,
                fontWeight: 600,
                cursor: disabled ? 'not-allowed' : 'pointer',
                lineHeight: 1.4,
              },
            },
            children,
          )
        }

        // ---------------------------------------------------------------- 面板

        function NotrackPanel({ p }) {
          const [state, setState] = React.useState(null)
          const [busy, setBusy] = React.useState('')
          const [message, setMessage] = React.useState('')
          const [tone, setTone] = React.useState('muted')
          const [testOut, setTestOut] = React.useState(null)

          const load = React.useCallback(async () => {
            const result = await api('/status')
            if (result && result.ok) setState(result)
            else if (result && result.error) setMessage(result.error)
            return result
          }, [])

          React.useEffect(() => {
            load()
          }, [load])

          const notify = (text, kind) => {
            setMessage(text || '')
            setTone(kind || 'muted')
          }

          const doRegister = async () => {
            setBusy('register')
            notify('正在把模型写进 DSH…', 'muted')
            const result = await api('/models/register', {})
            setBusy('')
            if (result && result.ok) {
              setState(result)
              notify('已注册，模型选择器里现在能看到 NoTrack 了', 'ok')
            } else {
              notify((result && result.error) || '注册失败', 'danger')
            }
          }

          const doRestart = async () => {
            setBusy('restart')
            notify('正在重启反代…', 'muted')
            const result = await api('/relay/restart', {})
            setBusy('')
            if (result && result.ok) {
              setState(result)
              notify(result.message || '反代已重启', 'ok')
            } else {
              notify((result && result.error) || '重启失败', 'danger')
            }
          }

          const doTest = async () => {
            setBusy('test')
            setTestOut(null)
            notify('正在实际发一条请求…', 'muted')
            const result = await api('/test', { text: '用一句话说明你是谁' })
            setBusy('')
            if (result && result.ok) {
              setTestOut(result)
              notify(`通了，耗时 ${result.elapsed} ms`, 'ok')
            } else {
              setTestOut(result || null)
              notify((result && result.error) || '没通', 'danger')
            }
          }

          const relay = (state && state.relay) || {}
          const provider = (state && state.provider) || {}
          const models = (state && state.models) || []
          const cfg = (state && state.config) || {}

          const row = (label, value, color) =>
            h(
              'div',
              { style: { display: 'flex', gap: 10, alignItems: 'baseline', margin: '5px 0' } },
              h('span', { style: { color: p.muted, fontSize: 12, minWidth: 76, flex: '0 0 auto' } }, label),
              h(
                'span',
                {
                  style: {
                    color: p.text,
                    fontSize: 12.5,
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                    wordBreak: 'break-all',
                    display: 'flex',
                    alignItems: 'center',
                  },
                },
                color ? dot(color, p) : null,
                value,
              ),
            )

          return h(
            'div',
            {
              style: {
                background: p.panel,
                color: p.text,
                border: `1px solid ${p.border}`,
                borderRadius: 12,
                padding: '14px 16px',
                fontSize: 13,
                fontFamily:
                  'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
                minWidth: 280,
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
              h('div', { style: { fontWeight: 700, fontSize: 13.5 } }, 'NoTrack'),
              h(
                'div',
                { style: { color: p.muted, fontSize: 11.5 } },
                '免费 · 免登录 · 无审查',
              ),
            ),

            row(
              '反代',
              relay.baseURL || (busy ? '启动中…' : '未启动'),
              relay.port ? p.ok : p.warn,
            ),
            row(
              '模型注册',
              provider.registered
                ? `已注册 ${provider.count} 个（${provider.providerName}）`
                : '未注册',
              provider.registered ? p.ok : p.warn,
            ),
            row('上游', cfg.siteBase ? `${cfg.siteBase}${cfg.apiPath || ''}` : '—'),
            row('上下文上限', cfg.contextChars ? `${cfg.contextChars} 字符` : '—'),

            models.length > 0
              ? h(
                  'div',
                  { style: { marginTop: 8 } },
                  h('div', { style: { color: p.muted, fontSize: 11.5, marginBottom: 4 } }, '模型'),
                  ...models.map((item) =>
                    h(
                      'div',
                      {
                        key: item.id,
                        style: {
                          background: p.soft,
                          border: `1px solid ${p.border}`,
                          borderRadius: 8,
                          padding: '6px 9px',
                          marginBottom: 4,
                          fontSize: 12,
                        },
                      },
                      h('div', { style: { fontWeight: 600 } }, item.name),
                      h(
                        'div',
                        { style: { color: p.muted, fontSize: 11, fontFamily: 'ui-monospace, monospace' } },
                        item.id,
                      ),
                      item.note
                        ? h('div', { style: { color: p.muted, fontSize: 11, marginTop: 2 } }, item.note)
                        : null,
                    ),
                  ),
                )
              : null,

            state && state.note
              ? h(
                  'div',
                  { style: { color: p.muted, fontSize: 11, lineHeight: 1.5, marginTop: 8 } },
                  state.note,
                )
              : null,

            h(
              'div',
              { style: { display: 'flex', gap: 6, marginTop: 12, flexWrap: 'wrap' } },
              h(
                Button,
                { p, tone: 'primary', onClick: doRegister, disabled: Boolean(busy) },
                busy === 'register' ? '注册中…' : '重新注册',
              ),
              h(
                Button,
                { p, onClick: doTest, disabled: Boolean(busy) },
                busy === 'test' ? '测试中…' : '试一句',
              ),
              h(
                Button,
                { p, onClick: doRestart, disabled: Boolean(busy) },
                busy === 'restart' ? '重启中…' : '重启反代',
              ),
            ),

            message
              ? h(
                  'div',
                  {
                    style: {
                      marginTop: 9,
                      color: tone === 'ok' ? p.ok : tone === 'danger' ? p.danger : p.muted,
                      fontSize: 11.5,
                      lineHeight: 1.5,
                      wordBreak: 'break-word',
                    },
                  },
                  message,
                )
              : null,

            testOut && testOut.ok
              ? h(
                  'div',
                  {
                    style: {
                      marginTop: 9,
                      background: p.input,
                      border: `1px solid ${p.border}`,
                      borderRadius: 8,
                      padding: '8px 10px',
                      fontSize: 12,
                      lineHeight: 1.6,
                      whiteSpace: 'pre-wrap',
                      maxHeight: 180,
                      overflow: 'auto',
                    },
                  },
                  testOut.text || '(空)',
                  testOut.busyNote
                    ? h('div', { style: { color: p.warn, fontSize: 11, marginTop: 6 } }, testOut.busyNote)
                    : null,
                )
              : null,
          )
        }

        // ---------------------------------------------------------------- 胶囊 + 弹层

        function NotrackDock() {
          const dark = useTheme()
          const p = palette(dark)
          const [open, setOpen] = React.useState(false)
          const boxRef = React.useRef(null)

          React.useEffect(() => {
            if (!open) return
            const onDown = (event) => {
              if (boxRef.current && !boxRef.current.contains(event.target)) setOpen(false)
            }
            document.addEventListener('mousedown', onDown)
            return () => document.removeEventListener('mousedown', onDown)
          }, [open])

          return h(
            'div',
            { ref: boxRef, style: { position: 'relative', display: 'inline-block' } },
            h(
              'button',
              {
                type: 'button',
                onClick: () => setOpen((value) => !value),
                title: 'NoTrack 免费无审查模型',
                style: {
                  appearance: 'none',
                  border: `1px solid ${open ? p.accent : p.border}`,
                  background: open ? p.soft : 'transparent',
                  color: open ? p.text : p.muted,
                  borderRadius: 999,
                  padding: '4px 10px',
                  fontSize: 12,
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  lineHeight: 1.5,
                },
              },
              dot(p.accent, p),
              'NoTrack',
            ),
            open
              ? h(
                  'div',
                  {
                    style: {
                      position: 'absolute',
                      bottom: 34,
                      left: 0,
                      zIndex: 40,
                      boxShadow: '0 12px 32px rgba(0,0,0,.28)',
                      borderRadius: 12,
                    },
                  },
                  h(NotrackPanel, { p }),
                )
              : null,
          )
        }

        function NotrackCard() {
          const dark = useTheme()
          const p = palette(dark)
          return h(NotrackPanel, { p })
        }

        // ---------------------------------------------------------------- 装配

        const CARD_KEYS = ['dsh-notrack', 'include:dsh-notrack']

        function apply(ctx) {
          try {
            ctx.slots.inject('conversation.composer.dock', () =>
              ctx.slots.register(
                { name: 'conversation.composer.dock', id: 'dsh-notrack-dock', order: 43 },
                NotrackDock,
              ),
            )
          } catch (error) {
            console.error('[dsh-notrack] 注册输入框插槽失败：', error)
          }

          const registerCard = (slotName, key) => {
            try {
              return ctx.slots.inject(slotName, () =>
                ctx.slots.register({ name: slotName, key, priority: 32 }, NotrackCard),
              )
            } catch (error) {
              console.error(`[dsh-notrack] 注册插件页卡片 "${slotName}" 失败：`, error)
              return undefined
            }
          }

          for (const key of CARD_KEYS) registerCard('plugins.bundle.config', key)
          for (const key of CARD_KEYS) registerCard('plugins.row.config', `${key}#${key}`)
        }

        exports.apply = apply
        exports.inject = inject
        exports.name = name
        return module.exports
      },
    })
})()

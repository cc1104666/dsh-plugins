/**
 * dsh-teleai —— 浏览器半区。
 *
 * 形态：输入框下方 dock 里一个「星辰」胶囊 + 插件页里的一张卡片（同一份面板）。
 *
 * 面板讲四件事：
 *   ① 反代起来了没、地址是什么
 *   ② 模型有没有注册进 DSH 选择器（几个）
 *   ③ 账号池 —— 粘 X-Token、看剩余天数、单个试一句
 *   ④ 模型清单 —— 上游 model-options 里有什么，一键刷新
 *
 * 注意：整个文件包在 IIFE 里。DSH 把每个插件的 client.js 当普通脚本塞进同一个
 * 全局作用域，顶层写 const 会跟别的插件撞名（踩过：MODULE_LOADER 重复声明，
 * 直接把 DSH 打进恢复模式）。
 */
;(function () {
  const MODULE_LOADER = window.__ModuleLoader__ || window.ModuleLoader
  if (!MODULE_LOADER || typeof MODULE_LOADER.load !== 'function') {
    console.error('[dsh-teleai] 找不到模块加载器，浏览器半区未加载')
  } else
    MODULE_LOADER.load({
      id: 'dsh-teleai',
      factory: (require) => {
        const module = { exports: {} }
        const exports = module.exports

        const React = require('react')
        const h = React.createElement

        const BASE = '/plugins/dsh-teleai'
        const name = 'dsh-teleai-client'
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

        function dot(color) {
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

        function Button({ children, onClick, disabled, tone, p, title }) {
          const bg = tone === 'primary' ? p.accent : p.soft
          const fg = tone === 'primary' ? p.accentText : tone === 'danger' ? p.danger : p.text
          return h(
            'button',
            {
              type: 'button',
              onClick,
              disabled,
              title,
              style: {
                appearance: 'none',
                border: `1px solid ${tone === 'primary' ? p.accent : tone === 'danger' ? p.danger : p.border}`,
                background: disabled ? p.border : bg,
                color: disabled ? p.muted : fg,
                padding: '5px 10px',
                borderRadius: 8,
                fontSize: 12,
                fontWeight: 600,
                cursor: disabled ? 'not-allowed' : 'pointer',
                lineHeight: 1.4,
              },
            },
            children,
          )
        }

        function Field({ label, p, children, hint }) {
          return h(
            'div',
            { style: { marginBottom: 7 } },
            h('div', { style: { color: p.muted, fontSize: 11, marginBottom: 3 } }, label),
            children,
            hint ? h('div', { style: { color: p.muted, fontSize: 10.5, marginTop: 3, lineHeight: 1.4 } }, hint) : null,
          )
        }

        function TextInput({ value, onChange, placeholder, p, mono, password }) {
          return h('input', {
            value: value === undefined || value === null ? '' : value,
            onChange: (event) => onChange(event.target.value),
            placeholder,
            type: password ? 'password' : 'text',
            spellCheck: false,
            style: {
              width: '100%',
              boxSizing: 'border-box',
              background: p.input,
              color: p.text,
              border: `1px solid ${p.border}`,
              borderRadius: 7,
              padding: '5px 8px',
              fontSize: 12,
              outline: 'none',
              fontFamily: mono ? 'ui-monospace, SFMono-Regular, Menlo, monospace' : 'inherit',
            },
          })
        }

        // ---------------------------------------------------------------- 账号表单

        const EMPTY_ACCOUNT = { id: '', label: '', token: '', installId: '', enabled: true }

        function AccountForm({ initial, onSave, onCancel, p, busy }) {
          const [form, setForm] = React.useState(() => ({ ...EMPTY_ACCOUNT, ...(initial || {}) }))
          const set = (key) => (value) => setForm((current) => ({ ...current, [key]: value }))
          const isEdit = Boolean(initial && initial.id)

          return h(
            'div',
            {
              style: {
                border: `1px solid ${p.accent}`,
                borderRadius: 9,
                padding: '9px 10px',
                background: p.soft,
                marginBottom: 8,
              },
            },
            h('div', { style: { fontWeight: 700, fontSize: 12, marginBottom: 8 } }, isEdit ? '编辑账号' : '添加账号'),

            h(Field, { label: '备注名', p }, h(TextInput, { value: form.label, onChange: set('label'), placeholder: '例如：主号', p })),

            h(
              Field,
              {
                label: 'X-Token',
                p,
                hint: '形如 Em9xR4:eyJhbGci…，整段复制。浏览器 F12 → Application → Cookies → x-token，或 Console 里 copy(document.cookie.match(/x-token=([^;]+)/)[1])',
              },
              h(TextInput, { value: form.token, onChange: set('token'), placeholder: 'tenant:JWT', p, mono: true, password: true }),
            ),

            h(
              Field,
              {
                label: 'installId（留空自动生成）',
                p,
                hint: '随机 UUID 就行，网关只把它当签名材料，不校验注册关系。',
              },
              h(TextInput, { value: form.installId, onChange: set('installId'), placeholder: '自动生成', p, mono: true }),
            ),

            h(
              'label',
              { style: { display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, margin: '2px 0 9px', cursor: 'pointer' } },
              h('input', {
                type: 'checkbox',
                checked: Boolean(form.enabled),
                onChange: (event) => set('enabled')(event.target.checked),
              }),
              '启用（关掉后不参与轮换）',
            ),

            h(
              'div',
              { style: { display: 'flex', gap: 6 } },
              h(
                Button,
                { p, tone: 'primary', disabled: Boolean(busy), onClick: () => onSave({ ...form, originalId: (initial && initial.id) || form.id || '' }) },
                busy ? '保存中…' : '保存',
              ),
              h(Button, { p, disabled: Boolean(busy), onClick: onCancel }, '取消'),
            ),
          )
        }

        // ---------------------------------------------------------------- 面板

        function TeleaiPanel({ p }) {
          const [state, setState] = React.useState(null)
          const [busy, setBusy] = React.useState('')
          const [message, setMessage] = React.useState('')
          const [tone, setTone] = React.useState('muted')
          const [testOut, setTestOut] = React.useState(null)
          const [editing, setEditing] = React.useState(null)
          const [showConfig, setShowConfig] = React.useState(false)
          const [showModels, setShowModels] = React.useState(false)
          const [cfgDraft, setCfgDraft] = React.useState(null)
          const [login, setLogin] = React.useState(null)
          const [loginUrl, setLoginUrl] = React.useState('')

          const load = React.useCallback(async () => {
            const result = await api('/status')
            if (result && result.ok) {
              setState(result)
              setCfgDraft((current) => current || { ...result.config })
            } else if (result && result.error) setMessage(result.error)
            return result
          }, [])

          React.useEffect(() => {
            load()
          }, [load])

          const notify = (text, kind) => {
            setMessage(text || '')
            setTone(kind || 'muted')
          }

          const run = async (kind, path, body, okText) => {
            setBusy(kind)
            const result = await api(path, body === undefined ? {} : body)
            setBusy('')
            if (result && result.ok) {
              if (result.accounts || result.relay) setState(result)
              notify(result.message || okText || '完成', 'ok')
            } else {
              notify((result && result.error) || '失败', 'danger')
            }
            return result
          }

          /** 开一轮扫码登录：插件自己拉起浏览器，登录完自动收回 token。 */
          const startLogin = async () => {
            setBusy('login')
            const result = await api('/login/url', {})
            setBusy('')
            if (!result || !result.ok || !result.url) {
              notify((result && result.error) || '拉不起浏览器', 'danger')
              return
            }
            setLoginUrl(result.url)
            setLogin({ phase: 'waiting', startedAt: Date.now(), hint: (result.login && result.login.hint) || '' })
            notify(
              result.reuse
                ? '浏览器窗口已经开着，扫码就行。'
                : '浏览器已打开登录页。扫码（或短信）登录，登录态会自动收回来，不用复制任何东西。',
              'muted',
            )
          }

          const cancelLogin = async () => {
            setLoginUrl('')
            setLogin({ phase: 'idle' })
            await api('/login/reset', {})
          }

          // 登录没回来之前每 2 秒问一次宿主
          React.useEffect(() => {
            if (!login || login.phase !== 'waiting') return undefined
            let alive = true
            const tick = async () => {
              const result = await api('/login/status')
              if (!alive || !result || !result.ok) return
              if (result.phase === 'done') {
                setLogin(result)
                setLoginUrl('')
                await load()
                notify(`登录成功，账号「${(result.account && result.account.label) || '新账号'}」已加入`, 'ok')
              } else if (result.phase === 'error') {
                setLogin(result)
                notify(result.error || '登录没成功', 'danger')
              } else if (Date.now() - (login.startedAt || 0) > 300000) {
                setLogin({ ...login, phase: 'timeout' })
                notify('五分钟没等到登录态，浏览器已经关掉了。再点一次「扫码登录」。', 'danger')
              }
            }
            const timer = setInterval(tick, 2000)
            return () => {
              alive = false
              clearInterval(timer)
            }
          }, [login && login.phase, load])

          const doTest = async (account) => {
            setBusy(`test:${account ? account.id : ''}`)
            setTestOut(null)
            notify('正在实际发一条请求…', 'muted')
            const result = await api('/test', { text: '用一句话说明你是谁', ...(account ? { id: account.id } : {}) })
            setBusy('')
            if (result && result.ok) {
              setTestOut(result)
              notify(`通了，耗时 ${result.elapsed} ms`, 'ok')
            } else {
              setTestOut(result || null)
              notify((result && result.error) || '没通', 'danger')
            }
          }

          const saveAccount = async (account) => {
            setBusy('save')
            const result = await api('/accounts/save', { account, originalId: account.originalId })
            setBusy('')
            if (result && result.ok) {
              setState(result)
              setEditing(null)
              notify(result.message || '已保存', 'ok')
            } else {
              notify((result && result.error) || '保存失败', 'danger')
            }
          }

          const removeAccount = async (account) => {
            if (!window.confirm(`删除账号「${account.label}」？token 会一起从本机删掉。`)) return
            setBusy(`del:${account.id}`)
            const result = await api('/accounts/delete', { id: account.id })
            setBusy('')
            if (result && result.ok) {
              setState(result)
              notify(result.message || '已删除', 'ok')
            } else {
              notify((result && result.error) || '删除失败', 'danger')
            }
          }

          const saveConfig = async () => {
            setBusy('config')
            const result = await api('/config/save', { config: cfgDraft })
            setBusy('')
            if (result && result.ok) {
              setState(result)
              setShowConfig(false)
              notify(result.message || '配置已保存', 'ok')
            } else {
              notify((result && result.error) || '保存失败', 'danger')
            }
          }

          const relay = (state && state.relay) || {}
          const provider = (state && state.provider) || {}
          const accounts = (state && state.accounts) || []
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
                color ? dot(color) : null,
                value,
              ),
            )

          const accountCard = (account) =>
            h(
              'div',
              {
                key: account.id,
                style: {
                  background: p.soft,
                  border: `1px solid ${account.issue ? p.warn : p.border}`,
                  borderRadius: 9,
                  padding: '7px 9px',
                  marginBottom: 5,
                },
              },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                dot(account.enabled ? (account.issue ? p.warn : p.ok) : p.muted),
                h('div', { style: { fontWeight: 600, fontSize: 12.5, flex: '1 1 auto', minWidth: 0 } }, account.label),
                account.tenant
                  ? h(
                      'span',
                      {
                        style: {
                          fontSize: 10.5,
                          color: p.muted,
                          border: `1px solid ${p.border}`,
                          borderRadius: 999,
                          padding: '1px 6px',
                          flex: '0 0 auto',
                        },
                      },
                      account.tenant,
                    )
                  : null,
              ),
              h(
                'div',
                { style: { color: p.muted, fontSize: 10.5, fontFamily: 'ui-monospace, monospace', marginTop: 3, wordBreak: 'break-all' } },
                account.tokenMasked,
              ),
              h(
                'div',
                { style: { color: account.remainDays <= 3 ? p.warn : p.muted, fontSize: 10.5, marginTop: 2 } },
                account.remainDays > 0 ? `token 还剩 ${account.remainDays} 天` : 'token 有效期未知或已过期',
              ),
              account.issue ? h('div', { style: { color: p.warn, fontSize: 10.5, marginTop: 3 } }, `⚠ ${account.issue}`) : null,
              h(
                'div',
                { style: { display: 'flex', gap: 5, marginTop: 6, flexWrap: 'wrap' } },
                h(Button, { p, disabled: Boolean(busy), onClick: () => setEditing(account) }, '编辑'),
                h(Button, { p, disabled: Boolean(busy), onClick: () => doTest(account) }, busy === `test:${account.id}` ? '测试中…' : '试一句'),
                h(
                  Button,
                  { p, tone: 'danger', disabled: Boolean(busy), onClick: () => removeAccount(account) },
                  busy === `del:${account.id}` ? '删除中…' : '删除',
                ),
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
                fontFamily: 'system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
                width: 420,
                maxWidth: '92vw',
                maxHeight: '78vh',
                overflow: 'auto',
                boxSizing: 'border-box',
              },
            },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
              h('div', { style: { fontWeight: 700, fontSize: 13.5 } }, 'TeleAgent 星辰'),
              h('div', { style: { color: p.muted, fontSize: 11.5 } }, 'agent.teleai.com.cn'),
            ),

            row('反代', relay.baseURL || (busy ? '启动中…' : '未启动'), relay.port ? p.ok : p.warn),
            row(
              '模型注册',
              provider.registered ? `已注册 ${provider.count} 个（${provider.providerName}）` : '未注册',
              provider.registered ? p.ok : p.warn,
            ),
            row('站点', cfg.siteBase || '—'),
            row('客户端版本', cfg.appVersion || '—'),

            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, margin: '12px 0 6px' } },
              h('div', { style: { fontWeight: 700, fontSize: 12.5, flex: '1 1 auto' } }, `账号（${accounts.length}）`),
              h(
                Button,
                { p, tone: 'primary', disabled: Boolean(busy), onClick: startLogin, title: '插件会打开一个浏览器窗口，扫码登录后自动把登录态收回来' },
                busy === 'login' ? '打开中…' : '扫码登录',
              ),
              h(Button, { p, disabled: Boolean(busy), onClick: () => setEditing({ ...EMPTY_ACCOUNT }) }, '+ 添加'),
            ),

            loginUrl || (login && login.phase !== 'idle')
              ? h(
                  'div',
                  {
                    style: {
                      background: p.soft,
                      border: `1px solid ${p.border}`,
                      borderRadius: 8,
                      padding: '8px 10px',
                      marginBottom: 8,
                    },
                  },
                  h(
                    'div',
                    { style: { fontSize: 12, color: p.text, lineHeight: 1.6 } },
                    login && login.phase === 'waiting'
                      ? '浏览器窗口已经打开，扫码或短信登录都行。登录成功后会自动收回来，不用复制任何东西。'
                      : login && login.phase === 'error'
                        ? `没成功：${login.error || '未知原因'}`
                        : '没等到登录态。可以重新打开一次浏览器，或者用「+ 添加」手动粘 x-token。',
                  ),
                  login && login.phase === 'waiting' && login.hint
                    ? h('div', { style: { marginTop: 4, fontSize: 11, color: p.muted } }, login.hint)
                    : null,
                  loginUrl
                    ? h(
                        'div',
                        { style: { marginTop: 4, fontSize: 11, color: p.muted, wordBreak: 'break-all' } },
                        `页面：${loginUrl}`,
                      )
                    : null,
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6, marginTop: 7 } },
                    h(
                      Button,
                      {
                        p,
                        disabled: Boolean(busy),
                        onClick: () => {
                          startLogin()
                        },
                      },
                      '重新打开浏览器',
                    ),
                    h(Button, { p, onClick: cancelLogin }, '取消'),
                  ),
                )
              : null,

            editing ? h(AccountForm, { initial: editing, onSave: saveAccount, onCancel: () => setEditing(null), p, busy: busy === 'save' }) : null,

            accounts.length === 0 && !editing
              ? h(
                  'div',
                  { style: { color: p.muted, fontSize: 11.5, lineHeight: 1.6, padding: '6px 0' } },
                  '还没有账号。点「扫码登录」最快 —— 浏览器里扫码，登录态自动回来；也可以点「+ 添加」手动粘 x-token。',
                )
              : null,

            ...accounts.map(accountCard),

            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, margin: '12px 0 6px' } },
              h('div', { style: { fontWeight: 700, fontSize: 12.5, flex: '1 1 auto' } }, `模型（${models.length}）`),
              h(Button, { p, disabled: Boolean(busy), onClick: () => setShowModels((value) => !value) }, showModels ? '收起' : '展开'),
            ),
            showModels
              ? h(
                  'div',
                  null,
                  ...models.map((item) =>
                    h(
                      'div',
                      {
                        key: item.id,
                        style: {
                          background: p.soft,
                          border: `1px solid ${p.border}`,
                          borderRadius: 8,
                          padding: '5px 9px',
                          marginBottom: 4,
                          fontSize: 12,
                        },
                      },
                      h('div', { style: { fontWeight: 600 } }, item.name),
                      h('div', { style: { color: p.muted, fontSize: 10.5, fontFamily: 'ui-monospace, monospace' } }, item.id),
                    ),
                  ),
                )
              : null,

            h(
              'div',
              { style: { display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' } },
              h(Button, { p, tone: 'primary', disabled: Boolean(busy), onClick: () => run('refresh', '/models/refresh', {}, '模型清单已刷新') }, busy === 'refresh' ? '刷新中…' : '刷新模型'),
              h(Button, { p, disabled: Boolean(busy), onClick: () => run('register', '/models/register', {}, '已注册') }, busy === 'register' ? '注册中…' : '重新注册'),
              h(Button, { p, disabled: Boolean(busy), onClick: () => doTest(null) }, busy === 'test:' ? '测试中…' : '试一句'),
              h(Button, { p, disabled: Boolean(busy), onClick: () => run('restart', '/relay/restart', {}, '反代已重启') }, busy === 'restart' ? '重启中…' : '重启反代'),
              h(Button, { p, disabled: Boolean(busy), onClick: () => setShowConfig((value) => !value) }, '站点设置'),
            ),

            showConfig && cfgDraft
              ? h(
                  'div',
                  { style: { marginTop: 9, border: `1px solid ${p.border}`, borderRadius: 9, padding: '9px 10px', background: p.soft } },
                  h(Field, { label: '站点地址', p }, h(TextInput, { value: cfgDraft.siteBase, onChange: (value) => setCfgDraft({ ...cfgDraft, siteBase: value }), p, mono: true })),
                  h(Field, { label: '对话路径', p }, h(TextInput, { value: cfgDraft.chatPath, onChange: (value) => setCfgDraft({ ...cfgDraft, chatPath: value }), p, mono: true })),
                  h(
                    Field,
                    { label: '客户端版本（x-app-version，也参与签名）', p, hint: '平台抬门槛会回 40301，改成 DevTools 里看到的那个值。' },
                    h(TextInput, { value: cfgDraft.appVersion, onChange: (value) => setCfgDraft({ ...cfgDraft, appVersion: value }), p, mono: true }),
                  ),
                  h(
                    Field,
                    { label: '单轮超时（毫秒）', p },
                    h(TextInput, {
                      value: cfgDraft.timeoutMs,
                      onChange: (value) => setCfgDraft({ ...cfgDraft, timeoutMs: Number(value.replace(/[^0-9]/g, '')) || 0 }),
                      p,
                      mono: true,
                    }),
                  ),
                  h(
                    Field,
                    { label: '反代端口（改了要重启反代）', p },
                    h(TextInput, {
                      value: cfgDraft.relayPort,
                      onChange: (value) => setCfgDraft({ ...cfgDraft, relayPort: Number(value.replace(/[^0-9]/g, '')) || 0 }),
                      p,
                      mono: true,
                    }),
                  ),
                  h(
                    'div',
                    { style: { display: 'flex', gap: 6 } },
                    h(Button, { p, tone: 'primary', disabled: Boolean(busy), onClick: saveConfig }, busy === 'config' ? '保存中…' : '保存配置'),
                    h(Button, { p, disabled: Boolean(busy), onClick: () => { setShowConfig(false); setCfgDraft({ ...cfg }) } }, '取消'),
                  ),
                )
              : null,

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
                      maxHeight: 200,
                      overflow: 'auto',
                    },
                  },
                  testOut.text || '(空)',
                  testOut.usage
                    ? h(
                        'div',
                        { style: { color: p.muted, fontSize: 10.5, marginTop: 6 } },
                        `tokens ${testOut.usage.prompt_tokens || 0} → ${testOut.usage.completion_tokens || 0}`,
                      )
                    : null,
                )
              : null,

            state && state.note
              ? h('div', { style: { color: p.muted, fontSize: 10.5, lineHeight: 1.5, marginTop: 8 } }, state.note)
              : null,
          )
        }

        // ---------------------------------------------------------------- 胶囊 + 弹层

        function TeleaiDock() {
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
                title: 'TeleAgent 星辰超级智能体',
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
              dot(p.accent),
              '星辰',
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
                  h(TeleaiPanel, { p }),
                )
              : null,
          )
        }

        function TeleaiCard() {
          const dark = useTheme()
          const p = palette(dark)
          return h(TeleaiPanel, { p })
        }

        // ---------------------------------------------------------------- 装配

        const CARD_KEYS = ['dsh-teleai', 'include:dsh-teleai']

        function apply(ctx) {
          try {
            ctx.slots.inject('conversation.composer.dock', () =>
              ctx.slots.register(
                { name: 'conversation.composer.dock', id: 'dsh-teleai-dock', order: 44 },
                TeleaiDock,
              ),
            )
          } catch (error) {
            console.error('[dsh-teleai] 注册输入框插槽失败：', error)
          }

          const registerCard = (slotName, key) => {
            try {
              return ctx.slots.inject(slotName, () =>
                ctx.slots.register({ name: slotName, key, priority: 33 }, TeleaiCard),
              )
            } catch (error) {
              console.error(`[dsh-teleai] 注册插件页卡片 "${slotName}" 失败：`, error)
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

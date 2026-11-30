/**
 * Browser half of the CodeBuddy LLM settings page. Ships as the package-root `client.js` the host client-modules loader expects (see SPEC.md §7).
 *
 * The DSH client loader runs this file as a single lazy-CJS factory — `require`
 * only reaches host-provided modules (react, locale), so everything stays in
 * one file. All structured data (settings, regions, credential metadata, the
 * effort list, the CLI payload check, the model catalogue) comes from the
 * Host's /state and /models routes under /dsh-codebuddy-llm; this file owns
 * wording and layout only.
 *
 * Sections:
 *   1. copy       — en/zh wording, side by side
 *   2. helpers    — jsonFetch, Row, Section
 *   3. login      — the browser sign-in flow (start → open auth URL → poll)
 *   4. page       — general config, authentication, model catalogue
 */
window.__ModuleLoader__.load({
  id: 'dsh-codebuddy-llm',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo, useRef } = React

    /** Route prefix shared with the Host half. */
    const BASE = '/dsh-codebuddy-llm'

    // Credential metadata (order, wording, secret-ness) is served by the Host
    // under /state as `authOrder` / `authMeta` — the Host owns that list.

    /* ---- 1. copy ------------------------------------------------------- */

    const COPY = {
      en: {
        title: 'CodeBuddy',
        subtitle: 'Use the models of the local CodeBuddy CLI as a DeepSeek Harness provider.',
        cliBroken: 'The CodeBuddy CLI payload is missing; reinstall the bundle or generation will fail.',
        accountTitle: 'Account',
        accountHint: 'Read from the CLI login.',
        accountNone: 'Not signed in — use the login below or an API key.',
        accountRateLimited: 'Rate limited right now; the status will be available after the window resets.',
        authMethod: 'Login method',
        authMethodHint: 'How the child obtains credentials; exactly one method is active.',
        methodEnv: 'Environment variables',
        methodBrowser: 'Browser login',
        envInactive: 'Stored environment credentials are kept but inactive while browser login is selected.',
        authTitle: 'Login and authentication',
        authHint: 'The CLI reuses your local sign-in. An API key below overrides it; browser login caches a token for the CLI.',
        authHintEndpoint: 'This region also needs the enterprise service address (CODEBUDDY_BASE_URL), otherwise requests cannot reach it.',
        regionMissing: 'This region requires: {keys}',
        region: 'Service region',
        getKey: 'Get a key',
        browserLogin: 'Browser sign-in',
        loginNone: 'Not signed in — click Browser sign-in.',
        logout: 'Log out',
        loginStarting: 'Starting the login…',
        loginAwaiting: 'Finish the login in your browser; the CLI stores the token and the child picks it up.',
        loginOpen: 'Open the login page',
        loginFailed: 'Login failed',
        loginSuccess: 'Signed in',
        envTitle: 'Environment variables',
        envHint: 'Passed to the CLI child process. Secret values are masked and never echoed back; submit an empty value to clear one.',
        envAdd: 'Add',
        envEmpty: 'No extra variables.',
        remove: 'Remove',
        modelsTitle: 'Model catalogue',
        modelsHint: 'Read from the CLI itself; reload to refresh.',
        modelsReload: 'Reload',
        modelsLoading: 'Reading the model catalogue…',
        modelsEmpty: 'No models found; the CLI sign-in may be missing.',
        save: 'Save',
        saveUnavailable: 'This profile cannot save plugin settings; edit cordis.yml instead.',
        saving: 'Saving…',
        saved: 'Saved',
        loading: 'Loading…',
      },
      zh: {
        title: 'CodeBuddy',
        subtitle: '把本机 CodeBuddy CLI 的模型接入 DeepSeek Harness。',
        cliBroken: '未找到 CodeBuddy CLI 载荷；请重新安装本插件，否则生成会失败。',
        accountTitle: '账户',
        accountHint: '读取自 CLI 登录态。',
        accountNone: '未登录 —— 可用下方浏览器登录或 API Key。',
        accountRateLimited: '暂时限流；窗口重置后状态可用。',
        authMethod: '登录方式',
        authMethodHint: '子任务获取凭据的方式；两种方式同时只有一个生效。',
        methodEnv: '环境变量',
        methodBrowser: '浏览器登录',
        envInactive: '浏览器登录模式下，已保存的环境变量凭据保留但未启用。',
        authTitle: '🔐 登录认证',
        authHint: 'CLI 默认复用本机登录态。填 API Key 会覆盖它；浏览器登录会为 CLI 缓存一份 token。',
        authHintEndpoint: '该区域还需填写企业服务地址（CODEBUDDY_BASE_URL），否则请求无法指向企业服务。',
        regionMissing: '该区域还需要配置：{keys}',
        region: '服务区域',
        getKey: '获取密钥',
        browserLogin: '浏览器登录',
        loginNone: '未登录——点击「浏览器登录」开始。',
        logout: '退出登录',
        loginStarting: '正在启动登录…',
        loginAwaiting: '请在浏览器中完成登录；token 由 CLI 自动保存，子任务直接使用。',
        loginOpen: '打开登录页',
        loginFailed: '登录失败',
        loginSuccess: '已登录',
        envTitle: '环境变量',
        envHint: '传给 CLI 子进程。敏感值打码且不回显；提交空值即清除。',
        envAdd: '添加',
        envEmpty: '暂无额外变量。',
        remove: '删除',
        modelsTitle: '模型目录',
        modelsHint: '从 CLI 自身读取；点「重新读取」刷新。',
        modelsReload: '重新读取',
        modelsLoading: '正在读取模型目录…',
        modelsEmpty: '未发现模型；可能缺少 CLI 登录态。',
        save: '保存',
        saveUnavailable: '当前 profile 不能保存插件配置；请改用 cordis.yml。',
        saving: '保存中…',
        saved: '已保存',
        loading: '加载中…',
      },
    }

    /* ---- 1b. styles ------------------------------------------------------ */
    /* Every rule resolves through the host's --dsw-alias tokens (following the
       dsh-subagent-codebuddy-code settings page), so the card tracks the
       theme; the plain fallbacks only cover hosts without the token set. */

    const S = {
      page: { display: 'flex', flexDirection: 'column', gap: 24, maxWidth: 620, color: 'var(--dsw-alias-label-primary, inherit)' },
      head: { display: 'flex', flexDirection: 'column', gap: 4 },
      title: { fontSize: 15, fontWeight: 600, lineHeight: '22px' },
      subtitle: { fontSize: 13, lineHeight: '20px', color: 'var(--dsw-alias-label-secondary, inherit)' },

      section: { display: 'flex', flexDirection: 'column', gap: 2 },
      sectionTitle: { fontSize: 13, fontWeight: 600, lineHeight: '20px', marginBottom: 2 },
      sectionHint: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary, inherit)', marginBottom: 8 },
      hint: { fontSize: 12, lineHeight: '17px', color: 'var(--dsw-alias-label-tertiary, inherit)' },
      required: { marginLeft: 2, color: 'var(--dsw-alias-state-error-primary, #e5484d)' },

      field: {
        display: 'grid', gridTemplateColumns: 'minmax(150px, 244px) minmax(0, 1fr)',
        alignItems: 'start', gap: 18, padding: '9px 0',
      },
      labelCol: { display: 'flex', flexDirection: 'column', gap: 1, paddingTop: 6, minWidth: 0 },
      label: { fontSize: 13, lineHeight: '20px' },
      mono: { fontFamily: 'var(--dsw-font-mono, monospace)', fontSize: 10.5, lineHeight: '16px', color: 'var(--dsw-alias-label-secondary, inherit)', overflowWrap: 'anywhere' },
      labelMono: { fontFamily: 'var(--dsw-font-mono)', fontSize: 10.5, lineHeight: '16px', letterSpacing: '-0.01em', color: 'var(--dsw-alias-label-secondary)' },
      column: { display: 'flex', flexDirection: 'column', gap: 6 },
      divider: { height: 0.5, background: 'var(--dsw-alias-border-l2, rgba(128,128,128,0.25))' },

      input: {
        font: 'inherit', fontSize: 13, lineHeight: '20px',
        width: '100%', boxSizing: 'border-box', height: 32, padding: '0 10px',
        color: 'var(--dsw-alias-label-primary, inherit)',
        background: 'var(--dsw-alias-bg-base, transparent)',
        border: '1px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.35))',
        borderRadius: 'var(--dsw-radius-sm, 6px)', outline: 'none',
        boxShadow: '0 1px 1px rgba(0,0,0,0.03)',
      },
      select: {
        font: 'inherit', fontSize: 13, lineHeight: '20px',
        width: '100%', boxSizing: 'border-box', height: 32, padding: '0 8px',
        color: 'var(--dsw-alias-label-primary, inherit)',
        background: 'var(--dsw-alias-bg-base, transparent)',
        border: '1px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.35))',
        borderRadius: 'var(--dsw-radius-sm, 6px)', outline: 'none', cursor: 'pointer',
        boxShadow: '0 1px 1px rgba(0,0,0,0.03)',
      },

      panel: {
        display: 'flex', flexDirection: 'column',
        padding: '2px 16px',
        borderRadius: 'var(--dsw-radius-md, 8px)',
        background: 'var(--dsw-alias-bg-module-platform, rgba(128,128,128,0.08))',
      },

      status: ok => ({
        display: 'inline-flex', alignItems: 'center', gap: 6,
        fontSize: 12, lineHeight: '18px', overflowWrap: 'anywhere',
        color: ok ? 'var(--dsw-alias-state-success-primary, #2e7d32)' : 'var(--dsw-alias-state-error-primary, #e5484d)',
      }),
      dot: ok => ({
        width: 6, height: 6, borderRadius: 999, flex: 'none',
        background: ok ? 'var(--dsw-alias-state-success-primary, #2e7d32)' : 'var(--dsw-alias-state-error-primary, #e5484d)',
      }),
      link: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-link, inherit)', overflowWrap: 'anywhere' },
      btn: primary => ({
        font: 'inherit', fontSize: 13, lineHeight: '20px',
        height: 32, padding: '0 14px', borderRadius: 'var(--dsw-radius-md, 8px)', cursor: 'pointer',
        color: primary ? 'var(--dsw-alias-label-on-color, #fff)' : 'var(--dsw-alias-label-primary, inherit)',
        background: primary ? 'var(--dsw-alias-button-primary-fill, #2563eb)' : 'var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.12))',
        border: primary ? '0.5px solid transparent' : '0.5px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.35))',
      }),
      btnSmall: {
        font: 'inherit', fontSize: 12, lineHeight: '18px', whiteSpace: 'nowrap',
        height: 26, padding: '0 10px', borderRadius: 'var(--dsw-radius-sm, 6px)', flex: 'none', cursor: 'pointer',
        color: 'var(--dsw-alias-label-secondary, inherit)', background: 'transparent',
        border: '0.5px solid var(--dsw-alias-border-l4, rgba(128,128,128,0.35))',
      },
      footer: { display: 'flex', alignItems: 'center', gap: 12, paddingTop: 4 },
      error: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary, #e5484d)', overflowWrap: 'anywhere' },
    }

    /** Wording for the SDK's AuthenticationError types (sibling-bundle copy). */
    const AUTH_ERROR_COPY = {
      timeout: { zh: '登录超时（5 分钟），请重试。', en: 'The login window timed out (5 minutes); try again.' },
      cancelled: { zh: '登录流程已被取消。', en: 'The login flow was cancelled.' },
      network_error: { zh: '登录过程出现网络错误。', en: 'A network error occurred during login.' },
      invalid_method: { zh: '当前区域或登录方式不受支持。', en: 'This region or login method is not supported.' },
      auth_failed: { zh: '认证失败。', en: 'Authentication failed.' },
    }

    /* ---- 2. helpers ----------------------------------------------------- */

    async function jsonFetch(path, init) {
      const response = await fetch(`${BASE}${path}`, {
        headers: { 'content-type': 'application/json' }, ...init,
      })
      const text = await response.text()
      let body
      try { body = text === '' ? undefined : JSON.parse(text) } catch { body = undefined }
      if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`)
      return body
    }

    function useCopy() {
      return useMemo(() => {
        const lang = ((typeof navigator !== 'undefined' && navigator.language) || 'en').toLowerCase()
        return lang.startsWith('zh') ? { t: COPY.zh, zh: true } : { t: COPY.en, zh: false }
      }, [])
    }

    /**
     * One label/control row. The hint belongs to the label column so every
     * control keeps the same vertical position down the panel.
     */
    function Row({ label, hint, mono, required, children }) {
      return h('div', { style: S.field },
        h('div', { style: S.labelCol },
          h('div', { style: mono ? S.labelMono : S.label, title: mono ? label : undefined },
            label,
            required ? h('span', { style: S.required }, '*') : null,
          ),
          hint ? h('div', { style: S.hint }, hint) : null,
        ),
        h('div', { style: { paddingTop: 2 } }, children),
      )
    }

    function Section({ title, hint, children }) {
      return h('section', { style: S.section },
        h('div', { style: S.sectionTitle }, title),
        hint ? h('div', { style: S.sectionHint }, hint) : null,
        children,
      )
    }

    const inputStyle = { ...S.input }

    /* ---- 3. login -------------------------------------------------------- */

    /**
     * Browser sign-in state, mirroring the Host's login machine: the start
     * POST returns immediately (a 409 means another flow is running — adopt
     * its state), and the page polls /login/state while it is starting or
     * awaiting. The Host opens the system browser itself; the awaiting link
     * is the fallback for headless setups.
     */
    function useBrowserLogin(onDone) {
      const [status, setStatus] = useState({ state: 'idle' })
      const timer = useRef(undefined)
      const mounted = useRef(true)

      const stopPolling = () => {
        if (timer.current !== undefined) {
          clearInterval(timer.current)
          timer.current = undefined
        }
      }

      useEffect(() => {
        // Re-assert on (re)mount: a StrictMode double-invoke or a remount must
        // not leave the flag false after the cleanup ran once.
        mounted.current = true
        return () => { mounted.current = false; stopPolling() }
      }, [])

      const start = useCallback(async () => {
        let first
        try {
          first = await jsonFetch('/login', { method: 'POST' })
        } catch {
          // Another flow may be running (409): adopt its current state.
          const current = await jsonFetch('/login/state').catch(() => undefined)
          if (mounted.current && current !== undefined) setStatus(current)
          return
        }
        // The page may have unmounted while the POST was in flight: starting
        // an interval then would outlive the component (the cleanup already
        // ran) and keep polling forever.
        if (!mounted.current) return
        setStatus(first)
        stopPolling()
        timer.current = setInterval(async () => {
          if (!mounted.current) { stopPolling(); return }
          try {
            const state = await jsonFetch('/login/state')
            if (!mounted.current) { stopPolling(); return }
            setStatus(state)
            if (state.state !== 'starting' && state.state !== 'awaiting') {
              stopPolling()
              onDone?.()
            }
          } catch {
            // Transient poll failures keep the spinner running.
          }
        }, 1500)
      }, [onDone])

      const logout = useCallback(async () => {
        try {
          await jsonFetch('/logout', { method: 'POST' })
          if (mounted.current) setStatus({ state: 'idle' })
        } catch (error) {
          if (mounted.current) setStatus({ state: 'error', error: error.message })
        }
        onDone?.()
      }, [onDone])

      return { status, start, logout }
    }

    /* ---- 4. page --------------------------------------------------------- */

    function SettingsPage() {
      const { t, zh } = useCopy()
      const [state, setState] = useState(null)
      const [form, setForm] = useState(null)
      const [models, setModels] = useState({ models: [], loading: false })
      const [status, setStatus] = useState({ kind: 'idle' })
      // Every hook must run unconditionally: this page early-returns while the
      // state snapshot loads, so anything below that return breaks the hook
      // order on the second render.
      const [newKey, setNewKey] = useState('')
      const [account, setAccount] = useState(null)

      const reloadState = useCallback(async () => {
        try {
          const body = await jsonFetch('/state')
          setState(body)
          setForm({ ...body.settings })
        } catch (error) { setStatus({ kind: 'error', message: error.message }) }
      }, [])

      useEffect(() => { void reloadState() }, [reloadState])

      const loadModels = useCallback(async (refresh = false) => {
        setModels(prev => ({ ...prev, loading: true }))
        try {
          const body = await jsonFetch('/models', { method: 'POST', body: JSON.stringify({ refresh: refresh === true }) })
          setModels({ models: body.models ?? [], loading: false })
        } catch (error) {
          setModels({ models: [], loading: false })
          setStatus({ kind: 'error', message: error.message })
        }
      }, [])

      const loadAccount = useCallback(async () => {
        try { setAccount(await jsonFetch('/account', { method: 'POST' })) }
        catch (error) { setAccount({ ok: false, error: error.message }) }
      }, [])
      useEffect(() => { void loadAccount() }, [loadAccount])

      const onLoginDone = useCallback(() => { void loadModels(); void loadAccount() }, [loadModels, loadAccount])
      const login = useBrowserLogin(onLoginDone)

      // One status line that merges the login flow with the account probe:
      // the flow states win while a login runs, and the account answer backs
      // the idle state (signed-in users see the check, others see the hint).
      const authStatus = (() => {
        if (login.status.state === 'starting') return { busy: true, text: t.loginStarting }
        if (login.status.state === 'awaiting') return { busy: true, text: t.loginAwaiting }
        if (login.status.state === 'success') return { ok: true }
        if (login.status.state === 'error') {
          return { error: AUTH_ERROR_COPY[login.status.errorType]?.[zh ? 'zh' : 'en'] ?? login.status.error ?? t.loginFailed }
        }
        if (account === null) return { busy: true, text: t.loading }
        if (account.ok) return { ok: true }
        if (account.reason === 'not-signed-in') return { text: t.loginNone }
        if (account.reason === 'rate-limited') return { text: t.accountRateLimited }
        return { error: account.error }
      })()
      const signedIn = authStatus.ok === true

      const browserControl = h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start', padding: '10px 0' } },
          // Mutually exclusive: signed in shows Log out, not signed in shows
          // Browser sign-in. The status text sits beside whichever button is up.
          h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            signedIn
              ? h('button', { type: 'button', style: S.btnSmall, onClick: login.logout }, t.logout)
              : h('button', {
                type: 'button', style: S.btnSmall, onClick: login.start,
                disabled: login.status.state === 'starting' || login.status.state === 'awaiting',
              }, login.status.state === 'starting' || login.status.state === 'awaiting' ? '…' : t.browserLogin),
            authStatus.ok
              ? h('span', { style: S.status(true) }, h('span', { style: S.dot(true) }), t.loginSuccess)
              : h('span', { style: authStatus.error ? S.error : S.hint }, authStatus.text),
          ),
          login.status.state === 'awaiting' && login.status.authUrl ? h('a', {
            href: login.status.authUrl, target: '_blank', rel: 'noreferrer noopener',
            style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-link)', wordBreak: 'break-all' },
          }, `${t.loginOpen}: ${login.status.authUrl}`) : null,
          login.status.state === 'awaiting' ? h('div', { style: S.hint }, t.loginAwaiting) : null,
      )

      const setField = (key, value) => setForm(prev => ({ ...prev, [key]: value }))
      const setEnv = (key, value) => setForm(prev => {
        const env = { ...prev.env }
        if (value === '') delete env[key]
        else env[key] = value
        return { ...prev, env }
      })

      // Credential metadata comes from the Host, which also renders it in the
      // env section below; the page carries no copy of the list.
      const authOrder = state?.authOrder ?? []
      const authMeta = state?.authMeta ?? {}
      const canSave = state?.canSave !== false

      const save = useCallback(async () => {
        // A region's required credentials must be present before the patch is
        // submitted; the mask sentinel counts as "still set" (unchanged).
        const regionMeta = (state?.regions ?? []).find(r => r.value === (form.env[state?.regionKey] ?? ''))
        const missing = (regionMeta?.required ?? [])
          .filter(key => form.env[key] === undefined || form.env[key] === '')
        if (missing.length > 0) {
          const labels = missing.map(key => {
            const meta = authMeta[key]
            return meta ? (zh ? meta.zh : meta.en) : key
          })
          setStatus({ kind: 'error', message: t.regionMissing.replace('{keys}', labels.join(', ')) })
          return
        }
        setStatus({ kind: 'saving' })
        try {
          // Masked secret values mean "unchanged"; the Host swaps them back.
          const body = await jsonFetch('/settings', { method: 'POST', body: JSON.stringify(form) })
          setForm({ ...body.settings })
          setStatus({ kind: 'saved' })
        } catch (error) { setStatus({ kind: 'error', message: error.message }) }
      }, [form, state, t, zh, authMeta])

      if (form === null || state === null) {
        return h('div', { style: S.page },
          h('div', { style: S.hint }, status.kind === 'error' ? status.message : t.loading))
      }

      const storedCredentials = [state.envKeys.apiKey, state.envKeys.authToken].some(key => form.env[key])
      const region = (state.regions ?? []).find(r => r.value === (form.env[state.regionKey] ?? '')) ?? { required: [], optional: [], keysUrl: null }
      const shownAuthKeys = authOrder.filter(key =>
        region.required.includes(key) || region.optional.includes(key) || key === state.envKeys.customHeaders)
      const customKeys = Object.keys(form.env)
        .filter(k => k !== state.regionKey && !authOrder.includes(k)).sort()
      const addKey = () => {
        const key = newKey.trim()
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          setStatus({ kind: 'error', message: 'Invalid environment variable name' })
          return
        }
        setEnv(key, '')
        setNewKey('')
      }

      return h('div', { style: S.page },
        h('div', { style: S.head },
          h('div', { style: S.title }, t.title),
          h('div', { style: S.subtitle }, t.subtitle),
        ),

        // A broken install otherwise surfaces only in the host log.
        state.cli?.ok === false
          ? h('div', { style: { ...S.error, whiteSpace: 'pre-wrap' } }, `${t.cliBroken}\n${state.cli.error}`)
          : null,

        h(Section, { title: t.accountTitle, hint: t.accountHint },
          account === null ? h('div', { style: S.hint }, t.loading)
            : !account.ok ? h('div', { style: { ...S.hint, color: 'var(--dsw-alias-state-error-primary)' } },
                account.reason === 'rate-limited' ? t.accountRateLimited
                  : account.reason === 'not-signed-in' ? t.accountNone
                    : account.error)
              : h('div', { style: S.panel, key: 'account' },
                  h(Row, { label: zh ? '昵称' : 'Nickname' }, h('div', { style: S.label }, account.nickname ?? account.userName ?? '—')),
                  h('div', { style: S.divider }),
                  h(Row, { label: zh ? '类型' : 'Type' }, h('div', { style: S.label }, account.type ?? '—')),
                  h('div', { style: S.divider }),
                  // The balance rides on the same handshake as the account, so
                  // it shares the panel; failures show as a reason, not a number.
                  account.balance?.ok === true
                    ? h(Row, { label: zh ? '积分余额' : 'Credit balance' },
                        h('div', { style: S.label },
                          zh
                            ? `${Math.floor(account.balance.remaining)} / ${Math.floor(account.balance.total)}（已用 ${Math.floor(account.balance.used)}）积分`
                            : `${Math.floor(account.balance.remaining)} / ${Math.floor(account.balance.total)} (used ${Math.floor(account.balance.used)} credits)`))
                    : h(Row, { label: zh ? '积分余额' : 'Credit balance' },
                        h('div', { style: S.hint },
                          zh ? `余额暂不可用：${account.balance?.error ?? ''}` : `Balance unavailable: ${account.balance?.error ?? ''}`)),
                  // The 72h window mirrors the CLI's own display; only a
                  // successful read renders, a failure stays silent rather
                  // than showing a scary line for a cosmetic number.
                  ...(account.expiringCredits?.ok === true
                    ? [
                        h('div', { style: S.divider }),
                        h(Row, { label: zh ? '72 小时内到期' : 'Expiring in 72h' },
                          h('div', { style: S.label }, `${Math.floor(account.expiringCredits.remaining)}${zh ? ' 积分' : ' credits'}`)),
                      ]
                    : []),
                ),
        ),

        h(Section, { title: t.authTitle, hint: region.required?.includes(state.envKeys.baseUrl) === true ? t.authHintEndpoint : t.authHint },
          h('div', { style: S.panel },
            // Region first: it decides which service the credentials below are
            // talking to, and the CLI reads it as an ordinary environment
            // variable, so it writes into the same map.
            h(Row, { label: t.region, hint: zh ? region.zhHint : region.enHint },
              h('select', { style: S.select, value: form.env[state.regionKey] ?? '',
                onChange: e => setEnv(state.regionKey, e.target.value) },
                (state.regions ?? []).map(item => h('option', { key: item.value || 'default', value: item.value },
                  zh ? item.zh : item.en)))),
            h('div', { style: S.divider }),
            h(Row, { label: t.authMethod, hint: t.authMethodHint },
              h('select', { style: S.select, value: form.authMethod ?? 'env',
                onChange: e => setField('authMethod', e.target.value) },
                [{ value: 'env', label: t.methodEnv }, { value: 'browser', label: t.methodBrowser }].map(item =>
                  h('option', { key: item.value, value: item.value }, item.label)))),
            ...(form.authMethod === 'browser' ? [
              h('div', { key: 'browser-d', style: S.divider }),
              h(Row, { key: 'browser', label: t.browserLogin }, browserControl),
              storedCredentials
                ? h('div', { key: 'browser-hint', style: { ...S.hint, padding: '6px 0 2px' } }, t.envInactive)
                : null,
            ] : [
              ...shownAuthKeys.map(key => [
                h('div', { key: `${key}-d`, style: S.divider }),
                h(Row, { key,
                  label: (() => { const meta = authMeta[key]; return meta ? (zh ? meta.zh : meta.en) : key })(),
                  hint: (() => { const meta = authMeta[key]; return meta ? (zh ? meta.zhHint : meta.enHint) : undefined })(),
                  required: region.required.includes(key) },
                  h('input', {
                    style: inputStyle,
                    type: (authMeta[key]?.secret === true) ? 'password' : 'text',
                    spellCheck: false, autoComplete: 'off', placeholder: '—',
                    value: form.env[key] ?? '',
                    onChange: e => setEnv(key, e.target.value),
                  })),
              ]),
            ]),
            region.keysUrl === null ? null : [
              h('div', { key: 'keys-d', style: S.divider }),
              h('div', { key: 'keys', style: { ...S.field, gridTemplateColumns: 'minmax(150px, 244px) minmax(0, 1fr)' } },
                h('div', { style: { ...S.labelCol, paddingTop: 6 } }, h('div', { style: S.label }, t.getKey)),
                h('div', { style: { paddingTop: 6 } },
                  h('a', {
                    href: region.keysUrl, target: '_blank', rel: 'noreferrer noopener',
                    style: { fontSize: 12, lineHeight: '18px', color: 'var(--dsw-alias-link)', wordBreak: 'break-all' },
                  }, region.keysUrl)),
              ),
            ],
          ),
        ),

        h(Section, { title: t.envTitle, hint: t.envHint },
          h('div', { style: S.panel },
            customKeys.length === 0
              ? h('div', { style: { ...S.hint, padding: '10px 0' } }, t.envEmpty)
              : customKeys.map((key, index) => [
                index === 0 ? null : h('div', { key: `${key}-d`, style: S.divider }),
                h('div', { key, style: { ...S.field, gridTemplateColumns: 'minmax(140px, 190px) minmax(0, 1fr) auto' } },
                  h('div', { style: { ...S.labelCol, paddingTop: 7 } },
                    h('div', { style: S.labelMono }, key)),
                  h('input', { style: S.input, value: form.env[key] ?? '', spellCheck: false,
                    onChange: e => setEnv(key, e.target.value) }),
                  h('button', { style: { ...S.btnSmall, marginTop: 3 }, onClick: () => setEnv(key, '') }, t.remove)),
              ]),
            h('div', { style: { display: 'flex', gap: 8, padding: '8px 0' } },
              h('input', { style: { ...inputStyle, fontFamily: 'monospace' }, placeholder: 'CODEBUDDY_…',
                spellCheck: false, value: newKey,
                onChange: e => setNewKey(e.target.value),
                onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); addKey() } } }),
              h('button', { style: S.btnSmall, onClick: addKey }, t.envAdd)),
          ),
        ),

        h(Section, { title: t.modelsTitle, hint: t.modelsHint },
          h('div', { style: S.panel },
            h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', padding: '6px 0' } },
              h('button', { style: S.btnSmall, onClick: () => loadModels(true), disabled: models.loading }, t.modelsReload),
              models.loading ? h('span', { style: S.hint }, t.modelsLoading) : null),
            models.models.length === 0 && !models.loading
              ? h('div', { style: { ...S.hint, padding: '2px 0 8px' } }, t.modelsEmpty)
              : null,
            models.models.map(model => h('div', { key: model.id, style: { display: 'flex', gap: 8, padding: '2px 0' } },
              h('span', { style: S.labelMono }, model.id),
              h('span', { style: S.hint }, model.name !== model.id ? model.name : ''),
              model.window === undefined ? null : h('span', { style: S.hint }, `· ${model.window}`),
              model.efforts?.length ? h('span', { style: S.hint }, `· ${model.efforts.join('/')}`) : null,
              model.defaultEffort ? h('span', { style: S.hint }, zh ? `· 默认 ${model.defaultEffort}` : `· default ${model.defaultEffort}`) : null))),
        ),

        h('div', { style: S.footer },
          h('button', { style: S.btn(true), onClick: save, disabled: status.kind === 'saving' || !canSave },
            status.kind === 'saving' ? t.saving : t.save),
          !canSave ? h('span', { style: S.hint }, t.saveUnavailable) : null,
          status.kind === 'saved' ? h('span', { style: S.status(true) },
            h('span', { style: S.dot(true) }), t.saved) : null,
          status.kind === 'error' ? h('span', { style: S.error }, status.message) : null,
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-codebuddy-llm',
          order: 35,
          label: () => 'CodeBuddy',
        }, SettingsPage))
      },
    }
  },
})

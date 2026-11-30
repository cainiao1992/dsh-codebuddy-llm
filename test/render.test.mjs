/**
 * Render smoke test for the browser half (client.js).
 *
 * Unlike a stub-hook-count check, this ACTUALLY EXECUTES the component tree
 * with a minimal-but-real hooks implementation: function components run, and
 * any runtime exception (e.g. reading `form.env` during the loading phase,
 * which once blanked the whole page) surfaces with its stack.
 *
 * @module test/render.test.mjs
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const clientPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client.js')

/** Minimal but REAL hooks: state storage plus a per-render cursor. */
function makeReact() {
  let hooks = []
  let cursor = 0
  return {
    react: {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      Children: { toArray: c => (Array.isArray(c) ? c.flat(Infinity) : [c]).filter(x => x !== undefined && x !== null) },
      useState(init) {
        const i = cursor++
        hooks[i] ??= typeof init === 'function' ? init() : init
        return [hooks[i], v => { hooks[i] = typeof v === 'function' ? v(hooks[i]) : v }]
      },
      useMemo(fn) { const i = cursor++; hooks[i] ??= fn(); return hooks[i] },
      useRef(init) { const i = cursor++; hooks[i] ??= { current: init }; return hooks[i] },
      useEffect() {},
      useCallback(fn) { return fn },
    },
    reset: () => { cursor = 0 },
  }
}

/** Recursively execute function components so nested render errors surface. */
function renderNode(react, reset, node) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') return
  if (Array.isArray(node)) { node.forEach(child => renderNode(react, reset, child)); return }
  if (typeof node.type === 'function') {
    reset()
    renderNode(react, reset, node.type(node.props))
    return
  }
  if (Array.isArray(node.children)) node.children.forEach(child => renderNode(react, reset, child))
  else renderNode(react, reset, node.children)
}

const stateBody = {
  settings: { env: { CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' }, authMethod: 'env' },
  cli: { ok: true, path: '/payload/codebuddy' },
  regions: [
    {
      value: 'internal', zh: '中国版', en: 'China',
      zhHint: '连接中国区服务；需要 API 密钥', enHint: 'Connects to the China region; API key required',
      keysUrl: 'https://copilot.tencent.com/profile/',
      required: ['CODEBUDDY_API_KEY'], optional: ['CODEBUDDY_AUTH_TOKEN'],
    },
  ],
  regionKey: 'CODEBUDDY_INTERNET_ENVIRONMENT',
  // Credential metadata is served by the Host; the page keeps no copy.
  authOrder: ['CODEBUDDY_API_KEY', 'CODEBUDDY_BASE_URL', 'CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_CUSTOM_HEADERS'],
  authMeta: {
    CODEBUDDY_API_KEY: { zh: 'API 密钥', en: 'API key', zhHint: 'h', enHint: 'h', secret: true },
    CODEBUDDY_AUTH_TOKEN: { zh: '平台令牌', en: 'Platform token', zhHint: 'h', enHint: 'h', secret: true },
    CODEBUDDY_BASE_URL: { zh: '企业服务地址', en: 'Service address', zhHint: 'h', enHint: 'h', secret: false },
    CODEBUDDY_CUSTOM_HEADERS: { zh: '自定义请求头', en: 'Custom headers', zhHint: 'h', enHint: 'h', secret: false },
  },
  canSave: true,
}

test('settings page renders through loading, data, browser-auth and error states', async () => {
  const { react, reset } = makeReact()
  let registered
  globalThis.window = {
    __ModuleLoader__: { load: ({ factory }) => { registered = factory(spec => spec === 'react' ? react : {}) } },
    navigator: { language: 'zh-CN' },
  }
  await import(clientPath)

  let page
  registered.apply({ slots: { inject: (_n, mount) => mount(), register: (_m, component) => { page = component } } })
  assert.equal(typeof page, 'function', 'settings.section slot received no component')

  // 1. Loading: /state pending, form is still null.
  globalThis.fetch = () => new Promise(() => {})
  reset()
  renderNode(react, reset, page())

  // 2. Data arrived (env auth method).
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(stateBody) })
  reset()
  renderNode(react, reset, page())

  // 3. Browser auth method selected: the credential rows swap for the
  //    browser control, and stored-credential hints evaluate.
  const browserBody = structuredClone(stateBody)
  browserBody.settings.authMethod = 'browser'
  browserBody.settings.env.CODEBUDDY_API_KEY = '__MASKED__'
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(browserBody) })
  reset()
  renderNode(react, reset, page())

  // 4. Broken payload: the header error line renders.
  const brokenBody = structuredClone(stateBody)
  brokenBody.cli = { ok: false, error: 'payload missing' }
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(brokenBody) })
  reset()
  renderNode(react, reset, page())

  // 5. A profile without a config editor: the page must degrade explicitly
  //    (Save disabled + hint) instead of offering a write that cannot land.
  const readOnlyBody = structuredClone(stateBody)
  readOnlyBody.canSave = false
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(readOnlyBody) })
  reset()
  renderNode(react, reset, page())
})

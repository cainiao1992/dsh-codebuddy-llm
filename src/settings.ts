/**
 * Host-side settings surface for the CodeBuddy LLM provider.
 *
 * HTTP routing and request shaping only: configuration validity lives in
 * config.ts (schema + environment assembly), the CLI payload in
 * cli-payload.ts, the model catalogue in the adapter, and the interactive
 * sign-in in the Agent SDK's authenticate API (wrapped by sdk-compat.ts).
 * The browser half (the package-root client.js) renders from /state and
 * mutates through /settings and /login.
 *
 * Routes (prefix: ROUTE_PREFIX):
 *   GET  /state         — settings snapshot, CLI payload check, shared metadata
 *   POST /settings      — schema-validated patch, persisted through the config editor
 *   POST /account       — the CLI's signed-in account (initialize handshake, no model call)
 *   POST /models        — the CLI's model catalogue, for the page's dropdown
 *   POST /login         — start (or re-attach to) an interactive sign-in
 *   GET  /login/state   — sign-in progress: awaiting / ok / error + auth URL
 *   POST /logout        — clear the cached sign-in for the current region
 *
 * @module dsh-codebuddy-llm/settings
 */

import { spawn } from 'node:child_process'

import { untilAborted } from './async.ts'
import { readBalance, readExpiringCredits } from './billing.ts'
import type { BalanceProjection, ExpiringProjection } from './billing.ts'
import { describeCodebuddyPayload, resolveCodebuddyPayload } from './cli-payload.ts'
import { childEnv, validatePluginConfig } from './config.ts'
import { authenticate, authenticationErrorType, isAuthenticationError, logout, probeAccount } from './sdk-compat.ts'
import type { AuthEnvironmentId, AuthOptions } from './sdk-compat.ts'
import {
  AUTH_META,
  AUTH_ORDER,
  ENV_KEYS,
  REGIONS,
  REGION_KEY,
  maskConfig,
  unmaskConfig,
  windowLabel,
} from './shared.ts'
import type { CodeBuddyLlmAdapter } from './adapter.ts'
import type { Logger } from './adapter.ts'
import type { PluginConfig } from './shared.ts'

/** Route prefix owned by this bundle. */
export const ROUTE_PREFIX = '/dsh-codebuddy-llm'

export interface SettingsParts {
  /** The authoritative resolved config. */
  current: () => PluginConfig
  /** Apply a validated patch to the running adapter immediately. */
  setCurrent: (next: PluginConfig) => void
  /** Model catalogue access. */
  adapter: CodeBuddyLlmAdapter
  /** Durably persist the plugin's own profile row with this complete config. */
  persist: (config: PluginConfig) => Promise<PluginConfig>
  /** Whether this profile can persist at all (a `configEditor` is mounted). */
  canPersist: () => boolean
  /** Account probe; defaults to the real initialize handshake (tests inject one). */
  account?: (env: Record<string, string>) => Promise<AccountInfo>
  logger?: Logger
}

interface LoginRun {
  state: 'idle' | 'starting' | 'awaiting' | 'success' | 'error'
  authUrl?: string
  userinfo?: { userId: string; userName: string; userNickname: string; enterprise?: string }
  error?: string
  errorType?: string
}

/** Write one JSON response. */
function sendJson(res: unknown, status: number, body: unknown): void {
  const r = res as { writeHead: (status: number, headers: Record<string, string>) => unknown; end: (text: string) => unknown }
  const text = JSON.stringify(body)
  r.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(Buffer.byteLength(text)),
  })
  r.end(text)
}

/** Read and parse a bounded JSON request body. */
async function readJson(req: unknown): Promise<unknown> {
  const r = req as { [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of r) {
    size += chunk.byteLength
    if (size > 1_000_000) throw new Error('request body is too large')
    chunks.push(Buffer.from(chunk))
  }
  if (chunks.length === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function isLoopback(req: unknown): boolean {
  const remote = (req as { socket?: { remoteAddress?: string } }).socket?.remoteAddress ?? ''
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
}

/**
 * Environment for the authenticate API: the region value doubles as the SDK's
 * predefined environment; self-hosted deployments pass their endpoint instead.
 */
function authTarget(config: PluginConfig): { environment?: AuthEnvironmentId; endpoint?: string } {
  const region = config.env[REGION_KEY] ?? ''
  const endpoint = config.env.CODEBUDDY_BASE_URL
  if (region === 'selfhosted') return endpoint !== undefined && endpoint !== '' ? { endpoint } : {}
  if (region === '') return { environment: 'external' }
  if (region === 'internal' || region === 'ioa' || region === 'cloudhosted') return { environment: region }
  return { environment: 'external' }
}

/** Project SDK userinfo for the page. The token never leaves the Host. */
function publicUserinfo(
  userinfo: { userId?: unknown; userName?: unknown; userNickname?: unknown; enterprise?: unknown } | undefined | null,
): LoginRun['userinfo'] {
  if (userinfo === undefined || userinfo === null) return undefined
  return {
    userId: String(userinfo.userId ?? ''),
    userName: String(userinfo.userName ?? ''),
    userNickname: String(userinfo.userNickname ?? ''),
    ...(typeof userinfo.enterprise === 'string' && userinfo.enterprise !== '' ? { enterprise: userinfo.enterprise } : {}),
  }
}

/**
 * Best-effort platform browser open for the desktop profile, where the Host
 * runs as a local process. Failure is expected on headless machines; the page
 * always shows the login link as the fallback.
 */
function openBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open'
    : process.platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' })
    child.on('error', () => { /* binary missing or blocked; the link remains */ })
    child.unref()
  } catch {
    // Same fallback: the page link.
  }
}

/** The signed-in account as the page renders it. */
export type AccountInfo =
  | { ok: true; nickname?: string; userName?: string; type?: string; balance: BalanceProjection; expiringCredits: ExpiringProjection }
  | { ok: false; reason?: 'not-signed-in' | 'rate-limited'; error: string }

/**
 * Read the CLI's signed-in account through the initialize handshake.
 *
 * The account block rides on protocol setup between the CLI and its gateway —
 * NOT a model call — so this probe is free and works even while rate limited
 * (a query() turn would burn quota and fail exactly when the user most wants
 * to see why). The handshake token also authorizes one credit-balance read
 * (billing.ts) when it carries uid + token. Session is closed before returning.
 *
 * The environment is the same assembled view every CLI child gets
 * (`childEnv`), so browser mode cannot report an account authenticated by a
 * stray `CODEBUDDY_API_KEY` in the Host's own environment.
 */
async function readAccount(env: Record<string, string>): Promise<AccountInfo> {
  try {
    const account = await probeAccount({
      cwd: process.cwd(),
      pathToCodebuddyCode: resolveCodebuddyPayload().path,
      env,
    }) ?? {}
    const read = (key: string): string | undefined =>
      typeof account[key] === 'string' ? account[key] as string : undefined
    const nickname = read('userNickname')
    const userName = read('userName')
    const uid = read('uid')
    const token = read('token')
    if (nickname === undefined && userName === undefined && uid === undefined) {
      return { ok: false, reason: 'not-signed-in', error: 'the CLI reports no signed-in account' }
    }
    return {
      ok: true,
      ...(nickname === undefined ? {} : { nickname }),
      ...(userName === undefined ? {} : { userName }),
      ...(read('type') === undefined ? {} : { type: read('type') }),
      // The credits balance and the 72h expiring window live on the official
      // billing endpoint, not in the SDK; both reads fail soft, so either
      // problem never hides the account.
      ...(uid !== undefined && token !== undefined
        ? await Promise.all([readBalance({ token, uid }), readExpiringCredits({ token, uid })]).then(([balance, expiringCredits]) => ({ balance, expiringCredits }))
        : {
            balance: { ok: false, reason: 'unavailable', error: 'the handshake carried no billing credentials' } as BalanceProjection,
            expiringCredits: { ok: false, reason: 'unavailable', error: 'the handshake carried no billing credentials' } as ExpiringProjection,
          }),
    }
  } catch (error) {
    // Common cases get a reason the page can localize; the raw text stays for
    // anything unexpected.
    const raw = error instanceof Error ? error.message : String(error)
    if (/401|sign in|login|not signed in/i.test(raw)) {
      return { ok: false, reason: 'not-signed-in', error: raw.slice(0, 200) }
    }
    if (/429|频率限制|rate limit/i.test(raw)) {
      return { ok: false, reason: 'rate-limited', error: raw.slice(0, 200) }
    }
    return { ok: false, error: raw.slice(0, 200) }
  }
}

/** Register the settings routes on the harness web server. */
export function registerSettingsRoutes(webCtx: {
  effect: (factory: () => unknown, label?: string) => unknown
  webServer: { register: (route: Record<string, unknown>) => unknown }
}, parts: SettingsParts): void {
  // The login flow lives in this closure, not module scope: the effect below
  // is removed with the plugin, so a reload cannot orphan a running
  // authenticate() flow or let a second one start over it. One flow at a
  // time; the CLI caches the token in the system keyring, so nothing needs
  // persistence.
  const login: LoginRun = { state: 'idle' }
  /** Aborted when the flow is superseded, logged out, or the plugin unloads. */
  let loginAbort: AbortController | undefined

  const cancelLogin = (): void => {
    loginAbort?.abort()
    loginAbort = undefined
  }

  // The SDK's authenticate() has no cancellation handle of its own; abandoning
  // our wait is what makes the page (and a fresh login) responsive. The CLI
  // child exits on its own timeout.
  webCtx.effect(() => () => { cancelLogin() })

  /**
   * Authenticate/logout parameters for the currently configured region. The
   * environment is the browser-auth one: stored credentials (config or Host
   * process) would make the CLI report an env-authenticated account instead of
   * opening a browser.
   */
  const authOptions = (): Omit<AuthOptions, 'onAuthUrl'> => {
    const current = parts.current()
    return {
      ...authTarget(current),
      env: childEnv({ ...current, authMethod: 'browser' }),
      pathToCodebuddyCode: resolveCodebuddyPayload().path,
    }
  }

  const loginState = () => ({
    state: login.state,
    ...(login.authUrl === undefined ? {} : { authUrl: login.authUrl }),
    ...(login.userinfo === undefined ? {} : { userinfo: login.userinfo }),
    ...(login.error === undefined ? {} : { error: login.error }),
    ...(login.errorType === undefined ? {} : { errorType: login.errorType }),
  })

  // Not awaited by the route: the page polls /login/state instead, so the
  // HTTP request never sits open for the SDK's 5-minute login window.
  async function runLogin(): Promise<void> {
    const controller = new AbortController()
    loginAbort = controller
    /** A superseded flow must not touch the state of the one that replaced it. */
    const current = () => loginAbort === controller
    try {
      const pending = authenticate({
        ...authOptions(),
        onAuthUrl: async authState => {
          if (!current()) return
          login.state = 'awaiting'
          login.authUrl = authState.authUrl
          openBrowser(authState.authUrl)
        },
      })
      const { userinfo } = await untilAborted(pending, controller.signal, 'the sign-in flow was cancelled')
      if (!current()) return
      login.state = 'success'
      login.authUrl = undefined
      login.userinfo = publicUserinfo(userinfo)
    } catch (error) {
      // Cancelled (logout, a new flow, or unload): leave the state to whoever
      // cancelled it, and stay quiet about the abandoned wait.
      if (!current() || controller.signal.aborted) return
      login.state = 'error'
      login.authUrl = undefined
      login.error = error instanceof Error ? error.message : String(error)
      login.errorType = isAuthenticationError(error) ? authenticationErrorType(error) : undefined
      parts.logger?.warn?.('browser login failed: %s', login.error)
    } finally {
      if (current()) loginAbort = undefined
    }
  }

  const route = (path: string, handler: (req: unknown, res: unknown) => Promise<void>) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}${path}`,
      auth: 'anonymous',
      handler: async (req: unknown, res: unknown) => {
        if (!isLoopback(req)) {
          sendJson(res, 403, { error: 'loopback requests only' })
          return
        }
        if (path === '/settings' && !/^application\/json(?:;|$)/i.test((req as { headers?: Record<string, string> }).headers?.['content-type'] ?? '')) {
          sendJson(res, 415, { error: 'application/json required' })
          return
        }
        try {
          await handler(req, res)
        } catch (error) {
          parts.logger?.warn?.('settings route %s failed: %s', path,
            error instanceof Error ? (error.stack ?? error.message) : String(error))
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    }))
  }

  route('/state', async (_req, res) => {
    const config = parts.current()
    sendJson(res, 200, {
      settings: maskConfig(config),
      cli: describeCodebuddyPayload(),
      regions: REGIONS,
      regionKey: REGION_KEY,
      // The page renders from this metadata instead of carrying its own copy.
      authOrder: AUTH_ORDER,
      authMeta: AUTH_META,
      envKeys: ENV_KEYS,
      canSave: parts.canPersist(),
    })
  })

  route('/settings', async (req, res) => {
    // Schema validation first: an unknown value is a client error (400), not
    // something to silently normalize away. A masked secret means "unchanged",
    // resolved against the stored value BEFORE persisting.
    const submitted = unmaskConfig(validatePluginConfig(await readJson(req)), parts.current())
    const persisted = await parts.persist(submitted)
    const next = validatePluginConfig(persisted)
    parts.setCurrent(next)
    sendJson(res, 200, { settings: maskConfig(next) })
  })

  route('/account', async (_req, res) => {
    // Same assembly every CLI child gets, so browser mode cannot display an
    // account authenticated from the Host's environment.
    const account = await (parts.account ?? readAccount)(childEnv(parts.current()))
    sendJson(res, 200, account)
  })

  route('/models', async (req, res) => {
    // The page's reload button asks for a fresh probe; a plain read serves the
    // TTL cache that generation-time discovery shares.
    const request = await readJson(req) as { refresh?: unknown } | undefined
    const { models, windows, reasoning } = request?.refresh === true
      ? await parts.adapter.refreshCatalog()
      : await parts.adapter.describeCatalog()
    // Windows and effort levels ride along so the page can show what each
    // model actually accepts instead of a plugin-wide guess.
    sendJson(res, 200, {
      models: models.map(model => {
        const meta = reasoning.get(model.id)
        return {
          ...model,
          ...windows.get(model.id) === undefined ? {} : { window: windowLabel(windows.get(model.id)!) },
          ...(meta?.efforts?.length ? { efforts: meta.efforts } : {}),
          ...(meta?.defaultEffort === undefined ? {} : { defaultEffort: meta.defaultEffort }),
        }
      }),
    })
  })

  route('/login', async (_req, res) => {
    if (login.state === 'starting' || login.state === 'awaiting') {
      sendJson(res, 409, { error: 'a login flow is already running' })
      return
    }
    cancelLogin()
    login.state = 'starting'
    login.authUrl = undefined
    login.error = undefined
    login.errorType = undefined
    sendJson(res, 200, loginState())
    void runLogin()
  })

  route('/login/state', async (_req, res) => {
    sendJson(res, 200, loginState())
  })

  route('/logout', async (_req, res) => {
    cancelLogin()
    try {
      await logout(authOptions())
      login.state = 'idle'
      login.userinfo = undefined
      sendJson(res, 200, { ok: true })
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  })
}

/**
 * Host-side settings surface for the CodeBuddy LLM provider.
 *
 * HTTP routing and request shaping only: configuration validity lives in
 * shared.ts (schema + resolvePluginConfig), the CLI payload in cli-payload.ts,
 * the model catalogue in the adapter, and the interactive sign-in in the
 * Agent SDK's authenticate API. The browser half (the package-root client.js) renders
 * from /state and mutates through /settings and /login.
 *
 * Routes (prefix: ROUTE_PREFIX):
 *   GET  /state         — settings snapshot, CLI payload check, shared enums
 *   POST /settings      — validated patch, persisted through the config editor
 *   POST /account       — the CLI's signed-in account (initialize handshake, no model call)
 *   POST /models        — the CLI's model catalogue, for the page's dropdown
 *   POST /login         — start (or re-attach to) an interactive sign-in
 *   GET  /login/state   — sign-in progress: awaiting / ok / error + auth URL
 *   POST /logout        — clear the cached sign-in for the current region
 *
 * @module dsh-codebuddy-llm/settings
 */

import { spawn } from 'node:child_process'

import { unstable_v2_authenticate, unstable_v2_createSession, unstable_v2_logout } from '@tencent-ai/agent-sdk'
import type { AuthEnvironment } from '@tencent-ai/agent-sdk'

import { describeCodebuddyPayload, resolveCodebuddyPayload } from './cli-payload.ts'
import { readBalance } from './billing.ts'
import type { BalanceProjection } from './billing.ts'
import {
  REGION_KEY,
  REGIONS,
  maskConfig,
  resolvePluginConfig,
  unmaskConfig,
  windowLabel,
  withoutCredentialEnv,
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
  const r = req as { [Symbol.asyncIterator](): AsyncIterableIterator<{ length: number }> }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of r) {
    size += chunk.length
    if (size > 1_000_000) throw new Error('request body is too large')
    chunks.push(Buffer.from(chunk as unknown as string))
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
function authTarget(config: PluginConfig): { environment?: AuthEnvironment; endpoint?: string } {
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
  | { ok: true; nickname?: string; userName?: string; type?: string; balance: BalanceProjection }
  | { ok: false; reason?: 'not-signed-in' | 'rate-limited'; error: string }

/**
 * Read the CLI's signed-in account through the initialize handshake.
 *
 * The account block rides on protocol setup between the CLI and its gateway —
 * NOT a model call — so this probe is free and works even while rate limited
 * (a query() turn would burn quota and fail exactly when the user most wants
 * to see why). The handshake token also authorizes one credit-balance read
 * (billing.ts) when it carries uid + token. Session is closed before returning.
 */
async function readAccount(env: Record<string, string>): Promise<AccountInfo> {
  let session: unknown
  try {
    session = unstable_v2_createSession({
      cwd: process.cwd(),
      pathToCodebuddyCode: resolveCodebuddyPayload().path,
      env: { ...process.env, ...env } as Record<string, string>,
    })
    const transport = await (session as { transport: () => Promise<{ sendControlRequest: (request: unknown) => Promise<{ account?: Record<string, unknown> }> }> }).transport()
    const response = await transport.sendControlRequest({ subtype: 'initialize' })
    const account = response.account ?? {}
    const read = (key: string): string | undefined =>
      typeof account[key] === 'string' ? account[key] as string : undefined
    const nickname = read('userNickname')
    const userName = read('userName')
    const uid = read('uid')
    const token = read('token')
    if (nickname === undefined && userName === undefined && uid === undefined) {
      return { ok: false, reason: 'not-signed-in', error: 'the CLI reports no signed-in account' }
    }
    const info: AccountInfo = {
      ok: true,
      ...(nickname === undefined ? {} : { nickname }),
      ...(userName === undefined ? {} : { userName }),
      ...(read('type') === undefined ? {} : { type: read('type') }),
      // The credits balance lives on the official billing endpoint, not in the
      // SDK; readBalance fails soft, so a balance problem never hides the account.
      balance: uid !== undefined && token !== undefined
        ? await readBalance({ token, uid })
        : { ok: false, reason: 'unavailable', error: 'the handshake carried no billing credentials' },
    }
    return info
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
  } finally {
    try { await (session as { close?: () => Promise<void> } | undefined)?.close?.() } catch { /* already closed */ }
  }
}

/** Register the settings routes on the harness web server. */
export function registerSettingsRoutes(webCtx: {
  effect: (factory: () => unknown, label?: string) => unknown
  webServer: { register: (route: Record<string, unknown>) => unknown }
}, parts: SettingsParts): unknown[] {
  const disposers: unknown[] = []
  // The login flow lives in this closure, not module scope: the disposers
  // below are removed with the plugin, so a reload cannot orphan a running
  // authenticate() flow or let a second one start over it. One flow at a
  // time; the CLI caches the token in the system keyring, so nothing needs
  // persistence.
  const login: LoginRun = { state: 'idle' }

  /** Authenticate/logout parameters for the currently configured region. */
  const authOptions = () => {
    const current = parts.current()
    return {
      ...authTarget(current),
      // Browser login must not see stored credentials: they would make the
      // CLI report an env-authenticated account instead of opening a browser.
      // Empty string reads as unset to the CLI.
      env: withoutCredentialEnv(current.env),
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
  // HTTP request never sits open for the SDK's 5-minute login window. The
  // flow cannot be cancelled from outside (the SDK offers no handle), so a
  // stuck flow simply reaches its own timeout and settles as an error.
  async function runLogin(): Promise<void> {
    try {
      const { userinfo } = await unstable_v2_authenticate({
        ...authOptions(),
        onAuthUrl: async authState => {
          login.state = 'awaiting'
          login.authUrl = authState.authUrl
          openBrowser(authState.authUrl)
        },
      })
      login.state = 'success'
      login.authUrl = undefined
      login.userinfo = publicUserinfo(userinfo)
    } catch (error) {
      login.state = 'error'
      login.authUrl = undefined
      login.error = error instanceof Error ? error.message : String(error)
      login.errorType = (error as { name?: string; type?: unknown })?.name === 'AuthenticationError'
        ? String((error as { type?: unknown }).type)
        : undefined
      parts.logger?.warn?.('browser login failed: %s', login.error)
    }
  }

  const route = (path: string, handler: (req: unknown, res: unknown) => Promise<void>) => {
    disposers.push(webCtx.effect(() => webCtx.webServer.register({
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
    })))
  }

  route('/state', async (_req, res) => {
    const config = parts.current()
    sendJson(res, 200, {
      settings: maskConfig(config),
      cli: describeCodebuddyPayload(),
      regions: REGIONS,
      regionKey: REGION_KEY,
    })
  })

  route('/settings', async (req, res) => {
    // A masked secret means "unchanged"; resolve against the stored value
    // BEFORE persisting so the mask never lands in the profile patch.
    const submitted = resolvePluginConfig(await readJson(req) as Partial<PluginConfig>)
    const nextConfig = unmaskConfig(submitted, parts.current())
    const persisted = await parts.persist(nextConfig)
    const next = resolvePluginConfig(persisted)
    parts.setCurrent(next)
    sendJson(res, 200, { settings: maskConfig(next) })
  })

  route('/account', async (_req, res) => {
    const account = await readAccount(parts.current().env)
    sendJson(res, 200, account)
  })

  route('/models', async (_req, res) => {
    // Windows and effort levels ride along so the page can show what each
    // model actually accepts instead of a plugin-wide guess.
    const { models, windows, reasoning } = await parts.adapter.describeCatalog()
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
    try {
      await unstable_v2_logout(authOptions())
      login.state = 'idle'
      login.userinfo = undefined
      sendJson(res, 200, { ok: true })
    } catch (error) {
      sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
    }
  })

  return disposers
}

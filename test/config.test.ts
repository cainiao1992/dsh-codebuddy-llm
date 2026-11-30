/**
 * Configuration boundary tests: normalization, strict schema validation, the
 * one environment assembly (including browser mode blanking credentials that
 * live in the Host's own process env), and the settings routes that consume
 * them — `/settings` must answer 400 for a value the schema rejects, and
 * `/account` must probe with the same environment a CLI child receives.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { childEnv, resolvePluginConfig, validatePluginConfig, withoutCredentialEnv } from '../src/config.ts'
import { registerSettingsRoutes } from '../src/settings.ts'
import type { SettingsParts } from '../src/settings.ts'
import type { CodeBuddyLlmAdapter } from '../src/adapter.ts'
import type { PluginConfig } from '../src/shared.ts'

const ENV_MODE: PluginConfig = {
  env: { CODEBUDDY_API_KEY: 'key-from-config', CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' },
  authMethod: 'env',
}

const touchHostEnv = () => {
  const previous = process.env.CODEBUDDY_API_KEY
  process.env.CODEBUDDY_API_KEY = 'key-from-host'
  return () => {
    if (previous === undefined) delete process.env.CODEBUDDY_API_KEY
    else process.env.CODEBUDDY_API_KEY = previous
  }
}

describe('resolvePluginConfig', () => {
  it('fills defaults and tolerates a stale profile row', () => {
    assert.deepEqual(resolvePluginConfig(undefined), { env: {}, authMethod: 'env' })
    assert.deepEqual(resolvePluginConfig({}), { env: {}, authMethod: 'env' })
    // a value the schema would reject is normalized rather than trusted
    // @ts-expect-error the schema rejects this value; resolution stays total
    assert.equal(resolvePluginConfig({ authMethod: 'turbo' }).authMethod, 'env')
    assert.deepEqual(resolvePluginConfig({ env: { A: 'b' } }), { env: { A: 'b' }, authMethod: 'env' })
  })
})

describe('validatePluginConfig', () => {
  it('accepts what the schema accepts and applies defaults', () => {
    assert.deepEqual(validatePluginConfig({ authMethod: 'browser' }), { env: {}, authMethod: 'browser' })
    assert.deepEqual(
      validatePluginConfig({ env: { CODEBUDDY_API_KEY: '__MASKED__' }, authMethod: 'env' }),
      { env: { CODEBUDDY_API_KEY: '__MASKED__' }, authMethod: 'env' },
    )
  })

  it('rejects an unknown auth method instead of silently normalizing it', () => {
    assert.throws(() => validatePluginConfig({ authMethod: 'turbo' }), /authMethod/)
  })

  it('rejects a non-string environment value', () => {
    assert.throws(() => validatePluginConfig({ env: { CODEBUDDY_API_KEY: 1 } }), /env\.CODEBUDDY_API_KEY/)
  })
})

describe('childEnv', () => {
  it('merges the Host environment under the configured overlay', () => {
    const restore = touchHostEnv()
    try {
      const env = childEnv(ENV_MODE, { PATH: '/bin', CODEBUDDY_API_KEY: 'key-from-host' })
      assert.equal(env.PATH, '/bin')
      assert.equal(env.CODEBUDDY_API_KEY, 'key-from-config', 'the plugin env wins over the Host env')
      assert.equal(env.CODEBUDDY_INTERNET_ENVIRONMENT, 'internal')
    } finally { restore() }
  })

  it('blanks credentials in browser mode, including ones inherited from the Host', () => {
    const restore = touchHostEnv()
    try {
      const env = childEnv({ ...ENV_MODE, authMethod: 'browser' }, { PATH: '/bin', CODEBUDDY_API_KEY: 'key-from-host', CODEBUDDY_AUTH_TOKEN: 'token' })
      assert.equal(env.CODEBUDDY_API_KEY, '', 'config credential cleared')
      assert.equal(env.CODEBUDDY_AUTH_TOKEN, '', 'Host credential cleared')
      assert.equal(env.PATH, '/bin', 'unrelated variables survive')
      assert.equal(env.CODEBUDDY_INTERNET_ENVIRONMENT, 'internal', 'region survives')
    } finally { restore() }
  })

  it('reads process.env when no base is supplied', () => {
    const restore = touchHostEnv()
    try {
      assert.equal(childEnv(ENV_MODE).CODEBUDDY_API_KEY, 'key-from-config')
      assert.equal(childEnv({ env: {}, authMethod: 'browser' }).CODEBUDDY_API_KEY, '')
    } finally { restore() }
  })
})

describe('withoutCredentialEnv', () => {
  it('blanks only the credential variables', () => {
    assert.deepEqual(
      withoutCredentialEnv({ CODEBUDDY_API_KEY: 'k', CODEBUDDY_AUTH_TOKEN: 't', CODEBUDDY_BASE_URL: 'u' }),
      { CODEBUDDY_API_KEY: '', CODEBUDDY_AUTH_TOKEN: '', CODEBUDDY_BASE_URL: 'u' },
    )
  })
})

/* ---- settings routes ------------------------------------------------- */

interface Captured {
  status: number
  body: any
}

function routeHarness(parts: SettingsParts): (path: string, body?: unknown) => Promise<Captured> {
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  registerSettingsRoutes({
    effect: (factory: () => unknown) => factory(),
    webServer: {
      register: (route: Record<string, unknown>) => {
        routes.set(route.path as string, route.handler as (req: unknown, res: unknown) => Promise<void>)
        return () => {}
      },
    },
  }, parts)

  return async (path, body) => {
    const handler = routes.get(`/dsh-codebuddy-llm${path}`)
    assert.ok(handler !== undefined, `route ${path} was not registered`)
    let status = 0
    let text = ''
    const res = {
      writeHead: (code: number) => { status = code },
      end: (value: string) => { text = value },
    }
    const req = {
      headers: { 'content-type': 'application/json' },
      socket: { remoteAddress: '127.0.0.1' },
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body))
      },
    }
    await handler(req, res)
    return { status, body: text === '' ? undefined : JSON.parse(text) }
  }
}

function stubParts(overrides: Partial<SettingsParts> = {}): {
  parts: SettingsParts
  persisted: PluginConfig[]
  applied: PluginConfig[]
} {
  const persisted: PluginConfig[] = []
  const applied: PluginConfig[] = []
  const current: PluginConfig = { env: { CODEBUDDY_API_KEY: 'stored-key' }, authMethod: 'env' }
  const parts: SettingsParts = {
    current: () => current,
    setCurrent: next => { applied.push(next) },
    adapter: {} as CodeBuddyLlmAdapter,
    persist: async next => { persisted.push(next); return next },
    canPersist: () => true,
    ...overrides,
  }
  return { parts, persisted, applied }
}

describe('settings routes', () => {
  it('/state exposes the credential metadata and the persistence capability', async () => {
    const { parts } = stubParts()
    const call = routeHarness(parts)
    const response = await call('/state')
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.authOrder, ['CODEBUDDY_API_KEY', 'CODEBUDDY_BASE_URL', 'CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_CUSTOM_HEADERS'])
    assert.equal(response.body.authMeta.CODEBUDDY_API_KEY.secret, true)
    assert.deepEqual(response.body.envKeys, {
      apiKey: 'CODEBUDDY_API_KEY',
      authToken: 'CODEBUDDY_AUTH_TOKEN',
      baseUrl: 'CODEBUDDY_BASE_URL',
      customHeaders: 'CODEBUDDY_CUSTOM_HEADERS',
    })
    assert.equal(response.body.canSave, true)
    assert.equal(response.body.settings.env.CODEBUDDY_API_KEY, '__MASKED__')
  })

  it('/models serves the cache by default and refreshes on request', async () => {
    const calls: string[] = []
    const catalog = {
      models: [{ provider: 'codebuddy', id: 'm', name: 'M' }],
      windows: new Map([['m', 128_000]]),
      reasoning: new Map([['m', { efforts: ['low', 'high'], defaultEffort: 'high' }]]),
      fetchedAt: 0,
    }
    const { parts } = stubParts({
      adapter: {
        describeCatalog: async () => { calls.push('load'); return catalog },
        refreshCatalog: async () => { calls.push('refresh'); return catalog },
      } as unknown as CodeBuddyLlmAdapter,
    })
    const call = routeHarness(parts)

    const cached = await call('/models')
    assert.equal(cached.status, 200)
    assert.deepEqual(calls, ['load'], 'a plain read keeps the TTL cache')
    assert.equal(cached.body.models[0].window, '128k')
    assert.deepEqual(cached.body.models[0].efforts, ['low', 'high'])

    const refreshed = await call('/models', { refresh: true })
    assert.equal(refreshed.status, 200)
    assert.deepEqual(calls, ['load', 'refresh'], 'the reload button bypasses the cache')
  })

  it('/settings rejects an invalid body with 400 and persists nothing', async () => {
    const { parts, persisted } = stubParts()
    const call = routeHarness(parts)
    const response = await call('/settings', { env: {}, authMethod: 'turbo' })
    assert.equal(response.status, 400)
    assert.match(String(response.body.error), /authMethod/)
    assert.equal(persisted.length, 0)
  })

  it('/settings resolves a masked secret against the stored value and applies it', async () => {
    const { parts, persisted, applied } = stubParts()
    const call = routeHarness(parts)
    const response = await call('/settings', { env: { CODEBUDDY_API_KEY: '__MASKED__' }, authMethod: 'browser' })
    assert.equal(response.status, 200)
    assert.equal(persisted[0]?.env.CODEBUDDY_API_KEY, 'stored-key')
    assert.equal(persisted[0]?.authMethod, 'browser')
    assert.equal(applied[0]?.authMethod, 'browser')
  })

  it('/account probes with the assembled child environment', async () => {
    const restore = touchHostEnv()
    try {
      const seen: Array<Record<string, string>> = []
      const { parts } = stubParts({
        current: () => ({ env: { CODEBUDDY_API_KEY: 'stored-key', CODEBUDDY_INTERNET_ENVIRONMENT: 'internal' }, authMethod: 'browser' }),
        account: async env => {
          seen.push(env)
          return { ok: false, reason: 'not-signed-in', error: 'none' }
        },
      })
      const call = routeHarness(parts)
      const response = await call('/account')
      assert.equal(response.status, 200)
      assert.equal(seen.length, 1)
      assert.equal(seen[0]?.CODEBUDDY_API_KEY, '', 'browser mode must not expose an env-authenticated account')
      assert.equal(seen[0]?.CODEBUDDY_INTERNET_ENVIRONMENT, 'internal')
    } finally { restore() }
  })
})

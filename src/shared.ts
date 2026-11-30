/**
 * Shared, dependency-free definitions consumed by both the Host half and the
 * browser half of this bundle: the configuration shape and its normalization,
 * plus the deployment regions and credential variables the settings page
 * renders. Everything here is plain data — no SDK import, no Node-only module
 * — so the browser factory can require the same module the Host uses.
 *
 * @module dsh-codebuddy-llm/shared
 */

/** Environment variable that selects the CodeBuddy deployment region. */
export const REGION_KEY = 'CODEBUDDY_INTERNET_ENVIRONMENT'

/** Credential environment variables, in settings-page display order. */
export const AUTH_ORDER = ['CODEBUDDY_API_KEY', 'CODEBUDDY_BASE_URL', 'CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_CUSTOM_HEADERS'] as const

export type AuthEnvKey = (typeof AUTH_ORDER)[number]

/**
 * Deployment regions and the credential variables each one actually needs.
 * An empty value means the variable is unset, which is the overseas default.
 * Labels are bilingual (zh/en pairs, sibling-bundle wording); the page picks
 * by locale.
 */
export const REGIONS: Array<{
  value: string
  zh: string
  en: string
  zhHint: string
  enHint: string
  keysUrl: string | null
  required: AuthEnvKey[]
  optional: AuthEnvKey[]
}> = [
  {
    value: '',
    zh: '海外版（默认）', en: 'Overseas (default)',
    zhHint: '不设置，连接海外服务', enHint: 'Unset: connects to the overseas service',
    keysUrl: 'https://www.codebuddy.ai/profile/keys',
    required: ['CODEBUDDY_API_KEY'],
    optional: ['CODEBUDDY_AUTH_TOKEN'],
  },
  {
    value: 'internal',
    zh: '中国版', en: 'China',
    zhHint: '连接中国区服务；需要 API 密钥', enHint: 'Connects to the China region; API key required',
    keysUrl: 'https://copilot.tencent.com/profile/',
    required: ['CODEBUDDY_API_KEY'],
    optional: ['CODEBUDDY_AUTH_TOKEN'],
  },
  {
    value: 'ioa',
    zh: 'iOA 版', en: 'iOA',
    zhHint: '连接腾讯 iOA 内网服务；需要 API 密钥', enHint: 'Connects to the Tencent iOA intranet; API key required',
    keysUrl: 'https://tencent.sso.copilot.tencent.com/profile/keys',
    required: ['CODEBUDDY_API_KEY'],
    optional: ['CODEBUDDY_AUTH_TOKEN'],
  },
  {
    value: 'cloudhosted',
    zh: '专享版', en: 'Dedicated',
    zhHint: '连接腾讯代运维的企业实例；需要 API 密钥与企业服务地址', enHint: 'Connects to a Tencent-operated enterprise instance; API key and service address required',
    keysUrl: null,
    required: ['CODEBUDDY_API_KEY', 'CODEBUDDY_BASE_URL'],
    optional: ['CODEBUDDY_AUTH_TOKEN'],
  },
  {
    value: 'selfhosted',
    zh: '私有化部署', en: 'Self-hosted',
    zhHint: '连接客户自建的企业服务；需要 API 密钥与服务地址', enHint: 'Connects to a customer-run enterprise service; API key and service address required',
    keysUrl: null,
    required: ['CODEBUDDY_API_KEY', 'CODEBUDDY_BASE_URL'],
    optional: ['CODEBUDDY_AUTH_TOKEN'],
  },
]

/** Reasoning effort ids this adapter can declare, weakest first. */
export const EFFORT_IDS = ['off', 'low', 'medium', 'high'] as const
export type EffortId = (typeof EFFORT_IDS)[number]

/** Every effort id a model may advertise, weakest first (`EFFORT_IDS` ∪ CLI-only tiers). */
export const ALL_EFFORT_IDS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type AllEffortId = (typeof ALL_EFFORT_IDS)[number]

/** Human display name per effort id, weakest first. */
export const EFFORT_NAMES: Readonly<Record<AllEffortId, string>> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
}

/** CLI-side effort accepted by `--effort` (measured set); `off` maps to thinking disabled instead. */
export const CLI_EFFORTS: ReadonlySet<string> = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/** Human label for a token count, e.g. 960000 → "960k", 1000000 → "1m". */
export function windowLabel(tokens: number): string {
  return tokens >= 1_000_000
    ? `${+(tokens / 1_000_000).toFixed(1)}m`
    : `${Math.round(tokens / 1000)}k`
}

/** Provider route this adapter registers as. */
export const PROVIDER = 'codebuddy'

/**
 * Fallback user-settings namespace. A Loader entry id is what actually keys a
 * settings section, so the live value is read from the fiber (index.ts); this
 * constant only covers a host that mounted the plugin without an entry id.
 */
export const SETTINGS_NS = 'codebuddy-llm'

/** MCP server name the bridge registers under; tool names become mcp__dsh__<tool>. */
export const MCP_SERVER_NAME = 'dsh'

/** Plugin configuration, exactly as `cordis.yml` / the settings page write it. */
export interface PluginConfig {
  /** Extra environment variables for the CLI child process. */
  env: Record<string, string>
  /**
   * How the CLI child obtains its credentials. `env` passes the stored
   * variables through; `browser` blanks them so the CLI uses the token its
   * interactive sign-in cached in the system keyring.
   */
  authMethod: 'env' | 'browser'
}

export const CONFIG_DEFAULTS: PluginConfig = {
  env: {},
  authMethod: 'env',
}

/** Credential variables blanked in browser mode (empty string reads as unset). */
export const CREDENTIAL_ENV_KEYS = ['CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN'] as const

export function withoutCredentialEnv(env: Record<string, string>): Record<string, string> {
  const filtered = { ...env }
  for (const key of CREDENTIAL_ENV_KEYS) filtered[key] = ''
  return filtered
}

/**
 * Normalize a raw config into a complete one. Values the schema already
 * rejects arrive here only through the settings page's own merge path; the
 * function stays total so the browser half can share it.
 */
export function resolvePluginConfig(raw: Partial<PluginConfig> | undefined): PluginConfig {
  const merged = { ...CONFIG_DEFAULTS, ...(raw ?? {}) }
  return {
    env: isPlainObject(merged.env) ? { ...merged.env } : { ...CONFIG_DEFAULTS.env },
    authMethod: merged.authMethod === 'browser' ? 'browser' : 'env',
  }
}

function isPlainObject(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * CLI-side tool name sanitizer: MCP names must stay within [a-zA-Z0-9_-], and
 * the CLI does not rewrite what is already legal. Keeping the transformation
 * here means the adapter can invert it exactly.
 */
export function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'tool'
}

/** The wire name a DSH tool takes inside the CLI. */
export function wireToolName(toolName: string): string {
  return `mcp__${MCP_SERVER_NAME}__${sanitizeToolName(toolName)}`
}

/** Sentinel the settings page sends back for a secret it must not echo. */
export const SECRET_MASK = '__MASKED__'

/** Values the page must not see again: secret credential variables. */
export function isSecretEnvKey(key: string): boolean {
  return key === 'CODEBUDDY_API_KEY' || key === 'CODEBUDDY_AUTH_TOKEN'
}

/** Masked view of the config for wire responses. */
export function maskConfig(config: PluginConfig): PluginConfig {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(config.env)) {
    env[key] = isSecretEnvKey(key) && value !== '' ? SECRET_MASK : value
  }
  return { ...config, env }
}

/**
 * Resolve a page submission against the stored config: a masked secret means
 * "unchanged", an empty string means "cleared", anything else is a new value.
 */
export function unmaskConfig(submitted: PluginConfig, stored: PluginConfig): PluginConfig {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(submitted.env)) {
    if (isSecretEnvKey(key) && value === SECRET_MASK) {
      const kept = stored.env[key]
      if (kept !== undefined && kept !== '') env[key] = kept
    } else if (value !== '') {
      env[key] = value
    }
  }
  return { ...submitted, env }
}

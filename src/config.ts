/**
 * Configuration boundary: the one schema, the one normalizer, and the one
 * environment assembly every CLI child (generation, catalogue probe, account
 * handshake, sign-in) goes through.
 *
 * Keeping the environment assembly in one place is what makes browser auth
 * actually work: the SDK merges `process.env` under `options.env`, so clearing
 * the credentials only in the plugin's own map is not enough — the merged view
 * must be handed over explicitly, with the credential keys blanked last.
 *
 * @module dsh-codebuddy-llm/config
 */

import Schema from '@deepseek-ai/schemastery'

import { CONFIG_DEFAULTS, CREDENTIAL_ENV_KEYS } from './shared.ts'
import type { PluginConfig } from './shared.ts'

/** Cordis configuration schema: the shape `cordis.yml` and the settings page write. */
export const Config: Schema<PluginConfig> = Schema.object({
  env: Schema.dict(Schema.string())
    .description('Environment variables for the CLI child process, e.g. CODEBUDDY_API_KEY, CODEBUDDY_INTERNET_ENVIRONMENT.')
    .default(CONFIG_DEFAULTS.env),
  authMethod: Schema.union(['env', 'browser'])
    .description('How the CLI child obtains credentials: env passes the stored variables through, browser blanks them so the CLI uses the token cached by its interactive sign-in.')
    .default(CONFIG_DEFAULTS.authMethod),
})

/** Credential variables blanked in browser mode (empty string reads as unset to the CLI). */
export function withoutCredentialEnv(env: Record<string, string>): Record<string, string> {
  const filtered = { ...env }
  for (const key of CREDENTIAL_ENV_KEYS) filtered[key] = ''
  return filtered
}

/**
 * Resolve a raw config into a complete one. The function stays total because
 * the adapter reads whatever the host already validated; values the schema
 * would reject arrive here only through a stale profile row.
 */
export function resolvePluginConfig(raw: Partial<PluginConfig> | undefined): PluginConfig {
  const merged = { ...CONFIG_DEFAULTS, ...(raw ?? {}) }
  return {
    env: isPlainObject(merged.env) ? { ...merged.env } : { ...CONFIG_DEFAULTS.env },
    authMethod: merged.authMethod === 'browser' ? 'browser' : 'env',
  }
}

/**
 * Validate one submitted config strictly: the settings route must answer 400
 * for a value the schema rejects instead of silently normalizing it away.
 * @throws when the value violates the schema.
 */
export function validatePluginConfig(raw: unknown): PluginConfig {
  return resolvePluginConfig(Config(raw as PluginConfig))
}

/**
 * The environment one CLI child receives, honoring the browser-auth mode.
 *
 * The full merged view is returned (not just the plugin's delta) because the
 * SDK merges `process.env` underneath its own options anyway; handing the
 * merge over explicitly lets browser mode blank credentials that live in
 * `process.env` too. Empty string is what the CLI reads as unset.
 *
 * No User-Agent shaping here: every request goes through Agent SDK -> CLI, and
 * the CLI owns its own request headers. The `400 unapproved channel` failure is
 * the CLI's wrapper around a gateway 401 — a configuration error, not a
 * transient rejection. CODEBUDDY_CUSTOM_HEADERS is the CLI's own env and
 * reaches it untouched.
 */
export function childEnv(config: PluginConfig, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) env[key] = value
  }
  const merged = { ...env, ...config.env }
  return config.authMethod === 'browser' ? withoutCredentialEnv(merged) : merged
}

function isPlainObject(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

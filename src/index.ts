/**
 * dsh-codebuddy-llm — CodeBuddy CLI models as a DeepSeek Harness LLM provider.
 *
 * Registers one LLM adapter on the `codebuddy` provider route. Every harness
 * generation drives one official Agent SDK V2 session (create/resume) against
 * the CLI payload bundled with `@tencent-ai/agent-sdk`; credentials come from
 * the CLI's own sign-in unless `config.env` supplies variables such as
 * CODEBUDDY_API_KEY.
 * Behavior spec: docs/SPEC.md.
 *
 * There is deliberately no CLI-path setting. The adapter owns the payload it
 * ships with, so a missing payload is an install fault to report, not a
 * configuration choice to make wrong — see cli-payload.ts.
 *
 * Context windows are a property of the selected MODEL, not of this plugin:
 * `resolveModel()` returns the window the CLI reports for that model (see
 * adapter.ts), and DSH sizes compaction from the session's own model. A single
 * provider-wide number would be wrong for most of the roster.
 *
 * @module dsh-codebuddy-llm
 */

import type { Context } from '@deepseek-ai/cordis'

import { CodeBuddyLlmAdapter } from './adapter.ts'
import { describeCodebuddyPayload } from './cli-payload.ts'
import { Config as ConfigSchema, resolvePluginConfig } from './config.ts'
import { registerSettingsRoutes } from './settings.ts'
import { PROVIDER, SETTINGS_NS } from './shared.ts'
import type { PluginConfig } from './shared.ts'

export const name = 'dsh-codebuddy-llm'
export const inject = ['llm']

export type Config = PluginConfig

export const Config = ConfigSchema

/** One Loader entry: the profile row this plugin's settings are written to. */
interface LoaderEntry {
  options?: { id?: unknown }
}

/** The `configEditor` host service, when the profile mounts one. */
interface ConfigEditor {
  edit?: (entry: LoaderEntry, edit: () => PluginConfig) => Promise<void>
}

/** The host context with the `webServer` service mounted (not declared by a package here). */
type WebHost = Context & {
  effect: (factory: () => unknown, label?: string) => unknown
  webServer: { register: (route: Record<string, unknown>) => unknown }
}

function loaderEntry(ctx: Context): LoaderEntry | undefined {
  return (ctx.fiber as typeof ctx.fiber & { entry?: LoaderEntry }).entry
}

function configEditor(ctx: Context): ConfigEditor | undefined {
  return (ctx as Context & { get?: (name: string) => unknown }).get?.('configEditor') as ConfigEditor | undefined
}

export function apply(ctx: Context, config: PluginConfig): void {
  let current = resolvePluginConfig(config)
  const adapter = new CodeBuddyLlmAdapter(() => current, ctx.logger)
  const setCurrent = (next: PluginConfig) => {
    current = next
  }

  ctx.llm.registerAdapter([PROVIDER], adapter)

  // Declare the route a configurable one. Without this the model settings page
  // has no card to select or configure `codebuddy`, so the adapter is reachable
  // only by hand-writing cordis.yml — the defect this registration fixes.
  // A Loader entry id keys both the settings section and this directory entry;
  // the constant only covers a host that mounted the plugin without one.
  const entryId = loaderEntry(ctx)?.options?.id
  const settingsNs = typeof entryId === 'string' && entryId !== '' ? entryId : SETTINGS_NS

  ctx.llm.registerConfigurableProviders([{
    provider: PROVIDER,
    displayName: 'CodeBuddy',
    settingsNs,
    settingsPath: [],
    declared: false,
    nativeAuth: { env: ['CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN'], oauth: true },
  }])

  // The catalogue probe doubles as model discovery: the CLI already lists the
  // models it will accept, windows included, so a draft card can offer them
  // without a second code path.
  ctx.llm.registerModelDiscovery(settingsNs, async (request, signal) => {
    const { models, windows } = await adapter.describeCatalog(signal)
    return models.map(model => ({
      id: model.id,
      name: model.name,
      ...windows.get(model.id) === undefined ? {} : { contextWindow: windows.get(model.id) },
    }))
  })

  // A broken install should be visible in the host log before the first
  // generation fails with a transport error.
  const payload = describeCodebuddyPayload()
  if (!payload.ok) {
    ctx.logger?.warn('dsh-codebuddy-llm: bundled CLI payload not usable: %s', payload.error)
  }

  // Optional settings surface; the adapter works without a web host.
  // `webServer` comes from the host-webserver service, not plain Context.
  // Every route (and the login flow) is registered through an effect owned by
  // this plugin, so unloading disposes all of them.
  ctx.inject(['webServer'], webCtx => registerSettingsRoutes(
    webCtx as WebHost,
    {
      current: () => current,
      setCurrent,
      adapter,
      // `configEditor` is a host service reached only when it is mounted; the
      // page learns whether saving is possible from /state's `canSave`.
      canPersist: () => loaderEntry(ctx) !== undefined && typeof configEditor(ctx)?.edit === 'function',
      persist: async (nextConfig: PluginConfig) => {
        const entry = loaderEntry(ctx)
        const editor = configEditor(ctx)
        if (entry === undefined || editor?.edit === undefined) {
          throw new Error('this profile cannot save plugin configuration')
        }
        await editor.edit(entry, () => nextConfig)
        return resolvePluginConfig(nextConfig)
      },
      logger: ctx.logger,
    },
  ))
}

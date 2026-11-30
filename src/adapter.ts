/**
 * The CodeBuddy LLM adapter: one harness generation = one CodeBuddy CLI
 * child process driven through the official Agent SDK's `query()`.
 *
 * The CLI is an agent loop while the harness contract is a single model call,
 * so the adapter closes the gap with fixed per-invocation options: all
 * built-in tools disabled, the harness system prompt installed verbatim, the
 * harness history replayed as marked text (serialize.ts), harness tools
 * exposed through an in-process SDK MCP server (see below), and `maxTurns: 1`
 * — the "Max turns exceeded" ExecutionError that follows an emitted tool call
 * is the normal end of a tool round, not a failure (stream-map.ts).
 *
 * Tools ride an SDK MCP server (`type: 'sdk'`, served inside this process via
 * the SDK's control protocol) so the model sees the harness tool schemas
 * VERBATIM. A stdio MCP bridge was tried first and rejected by measurement:
 * with `--tools ''` the CLI registers the stdio server but the model never
 * sees its tools, while SDK MCP tools are visible and callable under the
 * exact same options. The low-level MCP `Server` class is used instead of
 * `createSdkMcpServer()` because the latter demands Zod shapes — a lossy
 * JSON Schema round-trip — while `McpSdkServerConfig.instance` is `unknown`
 * and the underlying Server accepts raw `inputSchema` objects.
 *
 * @module dsh-codebuddy-llm/adapter
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

import { query, unstable_v2_createSession } from '@tencent-ai/agent-sdk'
import type { Options as SdkOptions } from '@tencent-ai/agent-sdk'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmModelReasoningInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  ResolvedRetryPolicy,
  StreamChunk,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'

import { resolveCodebuddyPayload } from './cli-payload.ts'
import { serializeIncremental, serializeRequest } from './serialize.ts'
import { planRequest } from './session.ts'
import type { ReplayResponse } from './session.ts'
import type { SdkSource } from './stream-map.ts'
import {
  CLI_EFFORTS,
  EFFORT_IDS,
  EFFORT_NAMES,
  MCP_SERVER_NAME,
  PROVIDER,
  resolvePluginConfig,
  withoutCredentialEnv,
  wireToolName,
} from './shared.ts'
import type { PluginConfig } from './shared.ts'
import type { AllEffortId } from './shared.ts'
import { mapSdkStream } from './stream-map.ts'

/**
 * Returned for every tools/call. Tool execution lives in the harness host;
 * the authoritative result reaches the model with the NEXT generation, so
 * this placeholder only ever marks a recorded intent.
 */
const PLACEHOLDER_TEXT =
  'Tool call recorded. This tool is executed by the DeepSeek Harness host; '
  + 'the authoritative result will be delivered with the next message.'

/** One generation's catalogue probe must not outlive this budget. */
const CATALOG_TIMEOUT_MS = 30_000

/** Catalogue cache lifetime. The probe costs a CLI subprocess, so its result is cached; the duration is an implementation detail, not a setting. */
const CATALOG_TTL_MS = 300_000

/**
 * The env overlay one CLI child receives, honoring the browser-auth mode.
 *
 * No User-Agent shaping: the SDK's own UA passes upstream fine (the sibling
 * bundle has run this way long-term), and the once-suspected per-tier UA gate
 * was never reproduced — the 400s it was blamed on are transient gateway
 * rejections that retry clears. A user may still set CODEBUDDY_CUSTOM_HEADERS
 * in config.env for their own header needs; it reaches the CLI untouched.
 */
function childEnv(config: PluginConfig): Record<string, string> {
  return config.authMethod === 'browser' ? withoutCredentialEnv(config.env) : config.env
}

/** Structural shape of the one SDK function this adapter needs; injectable for tests. */
export type SdkQuery = typeof query

export interface AdapterDeps {
  /** Defaults to the real SDK query; tests inject a scripted fake. */
  query?: SdkQuery
  /** Defaults to the CLI session probe; tests inject the raw model list. */
  rawCatalog?: RawCatalogSource
}

type Logger = { warn?: (format: string, ...args: unknown[]) => void; debug?: (format: string, ...args: unknown[]) => void }
export type { Logger }

/** One published catalogue entry; the raw SDK shape carries the physical model window. */
type CatalogEntry = {
  id?: string
  value?: string
  name?: string
  displayName?: string
  description?: string
}

/** A raw catalogue model with the physical input window the CLI reports. */
type RawCatalogModel = {
  id?: string
  maxInputTokens?: number
  maxAllowedSize?: number
  supportsImages?: boolean
  onlyReasoning?: boolean
  reasoning?: { supportedEfforts?: readonly string[]; defaultEffort?: string; canDisableThinking?: boolean }
}

/** Reads the CLI's own model list, windows included; injectable for tests. */
export type RawCatalogSource = (config: PluginConfig) => Promise<readonly RawCatalogModel[]>

/** The catalogue as the harness consumes it: selector rows plus id → window. */
type Catalog = {
  models: LlmModelInfo[]
  windows: ReadonlyMap<string, number>
  /** Per-model reasoning metadata straight from the CLI catalogue. */
  reasoning: ReadonlyMap<string, { efforts: readonly string[]; defaultEffort?: string; canDisableThinking?: boolean }>
  fetchedAt: number
}

/**
 * Ask the bundled CLI for its model catalogue through the SDK's session API.
 *
 * `query().supportedModels()` projects only value/displayName/description, so
 * a context window is simply not in it. `getAvailableModelsRaw()` returns the
 * same roster with `maxInputTokens` — the per-model physical ceiling the CLI
 * itself enforces — which is the only honest source for the window DSH should
 * advertise. The session is closed before returning; nothing here generates.
 */
async function readRawCatalogFromCli(config: PluginConfig): Promise<readonly RawCatalogModel[]> {
  const session = unstable_v2_createSession({
    cwd: process.cwd(),
    pathToCodebuddyCode: resolveCodebuddyPayload().path,
    env: childEnv(config),
  })
  try {
    return await session.getAvailableModelsRaw() as readonly RawCatalogModel[]
  } finally {
    try { await session.close?.() } catch { /* already closed */ }
  }
}

/** Fields the CLI has no channel for; fail loudly instead of silently degrading. */
const UNSUPPORTED_OPTION_FIELDS = ['maxTokens', 'temperature', 'stop'] as const

/** Failure codes that mean "the CLI run itself went wrong" and are worth a stateless retry. */
const RESUME_RETRYABLE_CODES = new Set(['SERVER', 'TRANSPORT', 'RATE_LIMIT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE'])

/**
 * One MCP server exposing harness tools verbatim, running inside this process.
 * Returned with the instance so the caller can close it when the generation ends.
 */
function createToolServer(tools: readonly ToolSchema[]): { type: 'sdk'; name: string; instance: Server } {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: '1.0.0' },
    { capabilities: { tools: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters,
    })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async () => ({
    content: [{ type: 'text', text: PLACEHOLDER_TEXT }],
  }))
  return { type: 'sdk', name: MCP_SERVER_NAME, instance: server }
}

export class CodeBuddyLlmAdapter extends LlmAdapter {
  private readonly runQuery: SdkQuery
  private readonly readRawCatalog: RawCatalogSource
  private catalog: Catalog | undefined
  private catalogPromise: Promise<Catalog> | undefined

  constructor(
    private readonly configSource: () => PluginConfig,
    private readonly logger?: Logger,
    deps?: AdapterDeps,
  ) {
    super()
    this.runQuery = deps?.query ?? query
    this.readRawCatalog = deps?.rawCatalog ?? readRawCatalogFromCli
  }

  providerInfo(_provider: string): LlmProviderInfo {
    return { id: PROVIDER, name: 'CodeBuddy' }
  }

  /**
   * Retry policy for the `codebuddy` route.
   *
   * Upstream occasionally answers an otherwise-valid request with
   * "400 Illegal API invocation from an unapproved channel" — a transient
   * gateway-side rejection (measured: the identical request passes seconds
   * later; a sibling bundle driving the same CLI never sees it hard-fail).
   * classifyFailure maps it to SERVER, which the default policy already
   * retries, but the default backoff (0.5s→10s, ~31s total) is shorter than
   * the gateway-stickiness window those rejections come from. Starting at 2s
   * stretches the same five attempts across ~50s so the sequence outlives the
   * sticky instance instead of burning all retries inside it.
   */
  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return {
      mode: 'normal',
      maxRetries: 5,
      retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
      initialDelayMs: 2_000,
      maxDelayMs: 20_000,
      jitterRatio: 0.2,
    }
  }

  /**
   * Resolve one exact route with the window the CLI reports for that model.
   *
   * A single advertised window cannot be right for a roster this mixed — the
   * CLI carries everything from a 128k coding model to a 1M-context one — and
   * the harness sizes compaction from this number keyed by the SESSION's model
   * (`ctx.llm.resolveModelInfo`), not per provider. So the window has to travel
   * with the model: switching models in a session must also move the budget.
   * An unknown window stays undeclared rather than inheriting a guess.
   */
  override async resolveModel(_provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const { windows, reasoning } = await this.loadCatalog(signal)
    const contextWindow = windows.get(model)
    return {
      provider: PROVIDER,
      id: model,
      name: model,
      ...(contextWindow === undefined ? {} : { context: { contextWindow } }),
      reasoning: reasoningFor(reasoning.get(model)),
    }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return (await this.loadCatalog()).models
  }

  /**
   * The catalogue's window half, for callers that already hold the rows —
   * model discovery merges both into one reply without probing twice.
   */
  async describeCatalog(signal?: AbortSignal): Promise<{
    models: readonly LlmModelInfo[]
    windows: ReadonlyMap<string, number>
    reasoning: ReadonlyMap<string, { efforts: readonly string[]; defaultEffort?: string; canDisableThinking?: boolean }>
  }> {
    return this.loadCatalog(signal)
  }

  /**
   * The CLI's model catalogue, cached for `CATALOG_TTL_MS`.
   *
   * One probe yields both halves the harness needs from it — the selector rows
   * and each model's own window — so they can never disagree about which models
   * exist.
   */
  private loadCatalog(signal?: AbortSignal): Promise<Catalog> {
    const cached = this.catalog
    if (cached !== undefined && Date.now() - cached.fetchedAt < CATALOG_TTL_MS) {
      return Promise.resolve(cached)
    }
    if (this.catalogPromise === undefined) {
      this.catalogPromise = this.fetchCatalog(signal).then(catalog => {
        this.catalog = catalog
        return catalog
      }).catch(error => {
        // A failed probe must not poison later refreshes.
        this.catalogPromise = undefined
        throw error
      })
    }
    return this.catalogPromise
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    // Bind connection facts to this generation so a settings change between
    // preparation and dispatch cannot mix two configs.
    const config = resolvePluginConfig(this.configSource())
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: options => this.streamWith(config, options),
    }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield* this.streamWith(resolvePluginConfig(this.configSource()), options)
  }

  /** One generation: plan the session strategy, serialize, spawn the CLI, convert. */
  private async *streamWith(config: PluginConfig, options: GenerateOptions): AsyncIterable<StreamChunk> {
    assertSupported(options)
    const { systemPrompt, prompt: fullPrompt } = serializeRequest(options.messages, options.system)
    const plan = planRequest({
      messages: options.messages,
      systemPrompt,
      tools: options.tools,
      options,
    })

    const attempt = (mode: 'full' | 'resume'): AsyncIterable<StreamChunk> =>
      this.runOnce(config, options, controllerOf(options), systemPrompt, {
        mode,
        prompt: mode === 'resume' ? serializeIncremental(options.messages, plan.messagesFromIndex ?? 0).prompt : fullPrompt,
        resumeSessionId: plan.resumeSessionId,
        replayState: plan.replayState,
      })

    // A stale CLI session (transcript cleared, version upgraded) must degrade
    // to a fresh request instead of failing the generation — once, not in a
    // loop, and only for failures the CLI run itself can produce: request
    // construction errors (INVALID_REQUEST, UNSUPPORTED_OPTION, ...) would
    // recur identically on the full attempt.
    try {
      yield* attempt(plan.mode)
      return
    } catch (error) {
      const code = error instanceof LlmError ? error.code : undefined
      const retryable = code !== undefined && RESUME_RETRYABLE_CODES.has(code)
      if (plan.mode !== 'resume' || !retryable) throw error
      this.logger?.warn?.('dsh-codebuddy-llm: resume of CLI session failed, retrying stateless: %s',
        error instanceof Error ? error.message : String(error))
    }
    yield* attempt('full')
  }

  /** One CLI invocation with a fixed session strategy. */
  private async *runOnce(
    config: PluginConfig,
    options: GenerateOptions,
    controller: AbortController,
    systemPrompt: string,
    run: {
      mode: 'full' | 'resume'
      prompt: string
      resumeSessionId?: string
      replayState?: { response: ReplayResponse }
    },
  ): AsyncIterable<StreamChunk> {
    const onAbort = () => controller.abort()
    options.signal?.addEventListener('abort', onAbort, { once: true })
    // Built (and closed) per generation: the SDK transport owns the server
    // connection while the query runs, and MCP Server holds no reusable state.
    const toolServer = options.tools !== undefined && options.tools.length > 0
      ? createToolServer(options.tools)
      : undefined
    // Resolve (and validate) tool names BEFORE spawning: a collision must fail
    // the request, not burn a CLI run first.
    const resolveToolName = wireNameResolver(options.tools ?? [])
    try {
      const sdkOptions = this.buildOptions(config, options, controller, systemPrompt, run, toolServer)
      const q = this.runQuery({ prompt: run.prompt, options: sdkOptions })
      let cliSessionId: string | undefined
      for await (const chunk of mapSdkStream(q as SdkSource, resolveToolName, {
        onSessionId: id => { cliSessionId = id },
      })) {
        // Only a plain-text round publishes a resumable state: a tool round
        // leaves the CLI's placeholder tool results inside its transcript.
        if (chunk.type === 'finish' && chunk.reason.kind === 'stop' && run.replayState !== undefined) {
          yield {
            ...chunk,
            replayState: {
              response: {
                ...run.replayState.response,
                ...(cliSessionId === undefined ? {} : { cliSessionId }),
                sessionScope: options.sessionId,
              },
            },
          } as StreamChunk
          continue
        }
        yield chunk
      }
      // The SDK stream just drains on abort; surface it explicitly so the
      // runtime records ABORTED instead of a stream that ended without finish.
      if (controller.signal.aborted) {
        throw new LlmError('codebuddy: generation aborted', 'ABORTED')
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      if (toolServer !== undefined) await closeQuietly(toolServer.instance)
    }
  }

  private buildOptions(
    config: PluginConfig,
    options: GenerateOptions,
    controller: AbortController,
    systemPrompt: string,
    run: { mode: 'full' | 'resume'; resumeSessionId?: string },
    toolServer: { type: 'sdk'; name: string; instance: unknown } | undefined,
  ): SdkOptions {
    const sdkOptions: SdkOptions = {
      model: options.model,
      maxTurns: 1,
      includePartialMessages: true,
      // Unattended runs cannot answer permission prompts; a deny here would be
      // fed back to the model, which then retries past maxTurns (a denial does
      // not consume a turn). With built-in tools disabled the only callable
      // tools are our own side-effect-free placeholder handlers, so running
      // them and letting maxTurns=1 stop the loop is both correct and bounded.
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      tools: [],
      settingSources: [],
      // Continuation reads the transcript back across CLI processes, so every
      // generation persists. See session.ts for the retention trade-off.
      persistSession: true,
      systemPrompt,
      abortController: controller,
      env: childEnv(config),
      stderr: data => this.logger?.debug?.('codebuddy stderr: %s', data.trimEnd()),
    }
    // Always the SDK's own payload: the CLI is an implementation detail of
    // this adapter registration, never a value a user can point somewhere else.
    sdkOptions.pathToCodebuddyCode = resolveCodebuddyPayload().path
    if (toolServer !== undefined) {
      sdkOptions.mcpServers = { [MCP_SERVER_NAME]: toolServer }
    }
    const effort = options.reasoningEffort
    if (effort !== undefined) {
      if (effort === 'off') sdkOptions.thinking = { type: 'disabled' }
      else if (CLI_EFFORTS.has(effort)) sdkOptions.effort = effort as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    }
    if (run.mode === 'resume' && run.resumeSessionId !== undefined) {
      sdkOptions.resume = run.resumeSessionId
    }
    return sdkOptions
  }

  /**
   * Read the CLI's model catalogue: selector rows AND each model's own window.
   *
   * The rows come from the SDK's projected list (value/displayName/description);
   * the windows come from the raw list, which is the only place `maxInputTokens`
   * appears. Both are fetched in one pass so the cache can never hold a row whose
   * window belongs to a different roster.
   */
  private async fetchCatalog(signal?: AbortSignal): Promise<Catalog> {
    const config = this.configSource()
    const controller = new AbortController()
    const forwardAbort = () => controller.abort()
    signal?.addEventListener('abort', forwardAbort, { once: true })
    // A hung CLI must not hold a model-selection surface open forever.
    const timer = setTimeout(() => {
      controller.abort(new Error('catalog probe timed out'))
    }, CATALOG_TIMEOUT_MS)
    timer.unref?.()
    try {
      const [entries, raw] = await Promise.all([
        this.probeCatalog(controller),
        this.readRawCatalog(config).catch(error => {
          // The window map is an enrichment: losing it degrades context
          // metadata but must not hide models the CLI can still serve.
          this.logger?.warn?.('dsh-codebuddy-llm: could not read per-model context windows: %s',
            error instanceof Error ? error.message : String(error))
          return [] as readonly RawCatalogModel[]
        }),
      ])
      const windows = new Map<string, number>()
      const reasoning = new Map<string, { efforts: readonly string[]; defaultEffort?: string; canDisableThinking?: boolean }>()
      for (const model of raw) {
        const id = model.id
        if (id === undefined || id === '') continue
        const window = model.maxInputTokens
        if (window !== undefined && Number.isInteger(window) && window > 0) windows.set(id, window)
        const efforts = Array.isArray(model.reasoning?.supportedEfforts)
          ? [...model.reasoning.supportedEfforts]
          : []
        if (efforts.length === 0 && model.reasoning === undefined) continue
        reasoning.set(id, {
          efforts,
          ...(typeof model.reasoning?.defaultEffort === 'string' ? { defaultEffort: model.reasoning.defaultEffort } : {}),
          ...(model.reasoning?.canDisableThinking === true ? { canDisableThinking: true } : {}),
        })
      }
      return { models: entries, windows, reasoning, fetchedAt: Date.now() }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', forwardAbort)
    }
  }

  /** One cheap CLI run to read the catalogue rows the CLI itself publishes. */
  private async probeCatalog(controller: AbortController): Promise<LlmModelInfo[]> {
    const env = childEnv(this.configSource())
    const q = this.runQuery({
      prompt: 'Reply with: ok',
      options: {
        maxTurns: 1,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        tools: [],
        settingSources: [],
        persistSession: false,
        pathToCodebuddyCode: resolveCodebuddyPayload().path,
        env,
        abortController: controller,
      },
    })
    try {
      for await (const message of q) {
        if (message.type === 'system' && message.subtype === 'init') {
          const models = await q.supportedModels()
          return models.map((model: CatalogEntry) => ({
            provider: PROVIDER,
            id: model.value ?? model.id ?? '',
            name: model.displayName ?? model.name ?? model.value ?? model.id ?? '',
            description: model.description,
          }))
        }
      }
      throw new LlmError('codebuddy: the CLI stream ended before initialization', 'INVALID_CONFIG')
    } finally {
      controller.abort()
      if (typeof q.return === 'function') await q.return().catch(() => {})
    }
  }
}

async function closeQuietly(server: Server): Promise<void> {
  try { await server.close() } catch { /* the transport may already be gone */ }
}

/** CLI tiers `--effort` accepts, weakest first; `off` rides `thinking: disabled` instead. */
const MODEL_EFFORT_IDS: readonly AllEffortId[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The selectable efforts for one model, from the model's OWN catalogue entry.
 *
 * Upstream rosters are heterogeneous (one model offers only `high`, another
 * `low/high/max`): naming a tier the model lacks is a hard upstream error, so
 * the declaration follows `reasoning.supportedEfforts`, and `off` appears only
 * when the model says it can disable thinking. A model missing from the
 * catalogue keeps the conservative fixed set.
 */
function reasoningFor(meta?: { efforts: readonly string[]; defaultEffort?: string; canDisableThinking?: boolean }): LlmModelReasoningInfo {
  if (meta === undefined) {
    return { efforts: EFFORT_IDS.map(id => ({ id: ReasoningEffortId(id), name: EFFORT_NAMES[id] })) }
  }
  const ids: readonly AllEffortId[] = [
    ...(meta.canDisableThinking === true ? ['off' as const] : []),
    ...MODEL_EFFORT_IDS.filter(id => meta.efforts.includes(id)),
  ]
  return {
    efforts: ids.map(id => ({ id: ReasoningEffortId(id), name: EFFORT_NAMES[id] })),
    ...(meta.defaultEffort !== undefined && ids.includes(meta.defaultEffort as AllEffortId)
      ? { defaultEffort: ReasoningEffortId(meta.defaultEffort) }
      : {}),
  }
}

/** mcp__dsh__<wire> → DSH original; unknown names pass through untouched. */
function wireNameResolver(tools: readonly ToolSchema[]): (name: string) => string {
  const byWire = new Map<string, string>()
  for (const tool of tools) {
    const wire = wireToolName(tool.name)
    const existing = byWire.get(wire)
    if (existing !== undefined && existing !== tool.name) {
      // A collision would silently map one model call onto another tool.
      throw new LlmError(
        `codebuddy adapter: tool names collide after CLI sanitization: "${existing}" vs "${tool.name}"`,
        'INVALID_CONFIG',
      )
    }
    byWire.set(wire, tool.name)
  }
  return wire => byWire.get(wire) ?? wire
}

function assertSupported(options: GenerateOptions): void {
  const unsupported = UNSUPPORTED_OPTION_FIELDS.filter(field => options[field] !== undefined)
  if (unsupported.length > 0) {
    throw new LlmError(
      `codebuddy adapter: unsupported request option(s): ${unsupported.join(', ')}`,
      'UNSUPPORTED_OPTION',
    )
  }
}

/** Detached controller following the caller's signal. */
function controllerOf(options: GenerateOptions): AbortController {
  const controller = new AbortController()
  if (options.signal?.aborted === true) controller.abort()
  return controller
}

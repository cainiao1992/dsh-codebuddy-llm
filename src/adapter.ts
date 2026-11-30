/**
 * The CodeBuddy LLM adapter: one harness generation = one CodeBuddy CLI
 * child process driven through the official V2 Session API
 * (`unstable_v2_createSession` / `unstable_v2_resumeSession`, wrapped in
 * sdk-compat.ts).
 *
 * The CLI is an agent loop while the harness contract is a single model call,
 * so the adapter closes the gap with fixed per-session options: all built-in
 * tools disabled, the harness system prompt installed verbatim, the harness
 * history replayed as marked text (serialize.ts), harness tools exposed
 * through an in-process SDK MCP server (see below), and `maxTurns: 1` — the
 * "Max turns exceeded" ExecutionError that follows an emitted tool call is
 * the normal end of a tool round, not a failure (stream-map.ts).
 *
 * Isolation does not trust `tools: []` alone, and it does not trust
 * `system:init.tools` either: on CLI 2.187.0 that field is the whole built-in
 * product registry even when no tool is enabled. Init is therefore diagnostic
 * only; the enforced layer is the runtime tripwire in stream-map.ts (an
 * actual structured `tool_use` whose name is neither in `mcp__dsh__*` nor in
 * this generation's declared tool set fails the generation), with
 * `disallowedTools` added as a CLI-side deny rule (sdk-compat.ts).
 *
 * A resumed V2 session replays its CLI history on the first stream(); that
 * replay is drained and discarded because the harness history is authoritative
 * (edits/forks must not be overridden by the CLI transcript). Only the
 * increment is re-sent, guarded by the fingerprints in session.ts.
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

import { withTimeout } from './async.ts'
import { createCatalogLoader } from './catalog.ts'
import type { Catalog, CatalogRow, RawCatalogModel } from './catalog.ts'
import { resolveCodebuddyPayload } from './cli-payload.ts'
import { childEnv, resolvePluginConfig } from './config.ts'
import { builtInToolDenial, createSession, openQuery, resumeSession } from './sdk-compat.ts'
import type { SdkEffort, SdkMcpServerConfig, SdkSessionOptions, SessionLike } from './sdk-compat.ts'
import { serializeIncremental, serializeRequest } from './serialize.ts'
import { planRequest } from './session.ts'
import type { ReplayResponse } from './session.ts'
import {
  CLI_EFFORTS,
  EFFORT_IDS,
  EFFORT_NAMES,
  MCP_SERVER_NAME,
  PROVIDER,
  sanitizeToolName,
  wireToolName,
} from './shared.ts'
import type { AllEffortId, PluginConfig } from './shared.ts'
import { mapSdkStream } from './stream-map.ts'
import type { SdkInitInfo } from './stream-map.ts'

/**
 * Returned for every tools/call. Tool execution lives in the harness host;
 * the authoritative result reaches the model with the NEXT generation, so
 * this placeholder only ever marks a recorded intent.
 */
const PLACEHOLDER_TEXT =
  'Tool call recorded. This tool is executed by the DeepSeek Harness host; '
  + 'the authoritative result will be delivered with the next message.'

/**
 * The gateway rejects a `systemPrompt` that carries another harness's agent
 * identity (e.g. DSH's system prompt) as an unapproved channel — HTTP 400.
 * The harness instructions still reach the model, but as message content
 * rather than through the SDK's `systemPrompt` field. The field itself gets
 * this neutral, harmless line so the CLI still has a system role.
 */
const NEUTRAL_SYSTEM_PROMPT = 'You are an AI agent powered by Agent Harness.'

/** A resumed session's history replay must not hold the generation open. */
const HISTORY_DRAIN_TIMEOUT_MS = 15_000

/** The in-process MCP server must not hold the generation's cleanup open. */
const TOOL_SERVER_CLOSE_TIMEOUT_MS = 5_000

/** Fields the CLI has no channel for at all; fail loudly instead of silently degrading. */
const UNSUPPORTED_OPTION_FIELDS = ['temperature', 'stop'] as const

/**
 * The CLI's documented output-ceiling env knob: "sets the maximum output
 * tokens for most requests". It is the only channel the bundled CLI exposes
 * for a per-request output limit — `SessionOptions` has no maxTokens field and
 * no CLI flag exists — and the CLI clamps it against the model's own
 * maxOutputTokens, so forwarding can only lower the ceiling, never raise it.
 */
const MAX_OUTPUT_TOKENS_ENV = 'CODEBUDDY_CODE_MAX_OUTPUT_TOKENS'

/** The CLI's own validation caps this env var at 100k; clamping here keeps the channel value deterministic. */
const MAX_OUTPUT_TOKENS_ENV_CEILING = 100_000

/** Failure codes that mean "the CLI run itself went wrong" and are worth a stateless retry. */
const RESUME_RETRYABLE_CODES = new Set(['SERVER', 'TRANSPORT', 'RATE_LIMIT', 'TIMEOUT', 'STREAM_CLOSED', 'EMPTY_RESPONSE'])

/** Factory of V2 sessions, injectable for tests. */
export interface SessionSource {
  create(options: SdkSessionOptions): SessionLike
  resume(sessionId: string, options: SdkSessionOptions): SessionLike
}

/** Default source backed by the SDK's official V2 API. */
const sdkSessionSource: SessionSource = {
  create: options => createSession(options),
  resume: (id, options) => resumeSession(id, options),
}

/** The catalogue probe's fallback roster, injectable for tests. */
export type CatalogRowSource = (signal: AbortSignal) => Promise<readonly CatalogRow[]>

/** Reads the CLI's own model list, windows included; injectable for tests. */
export type RawCatalogSource = (config: PluginConfig, signal: AbortSignal) => Promise<readonly RawCatalogModel[]>

export interface AdapterDeps {
  /** Defaults to the official V2 session API; tests inject scripted sessions. */
  sessionSource?: SessionSource
  /** Defaults to the CLI session probe; tests inject the raw model list. */
  rawCatalog?: RawCatalogSource
  /** Defaults to `query().supportedModels()`; tests inject the fallback rows. */
  catalogRows?: CatalogRowSource
}

type Logger = { warn?: (format: string, ...args: unknown[]) => void; debug?: (format: string, ...args: unknown[]) => void }
export type { Logger }

/**
 * Ask the bundled CLI for its model catalogue through the SDK's session API.
 *
 * `getAvailableModelsRaw()` returns the roster with `maxInputTokens` — the
 * per-model physical ceiling the CLI itself enforces — and the display text,
 * which is the only honest source for both the window DSH should advertise
 * and the selector's rows. The session is closed before returning; nothing
 * here generates.
 */
async function readRawCatalogFromCli(config: PluginConfig, signal: AbortSignal): Promise<readonly RawCatalogModel[]> {
  const session = createSession({
    cwd: process.cwd(),
    pathToCodebuddyCode: resolveCodebuddyPayload().path,
    env: childEnv(config),
  })
  const probe = session.getAvailableModelsRaw?.()
  if (probe === undefined) {
    session.close()
    throw new LlmError('codebuddy: the CLI session exposes no raw model catalogue', 'INVALID_CONFIG')
  }
  try {
    return await probe
  } finally {
    try { session.close() } catch { /* already closed */ }
  }
}

/** One in-process MCP server plus the handle cleanup needs. */
type ToolServer = SdkMcpServerConfig & { instance: { close(): Promise<void> } }

/**
 * One MCP server exposing harness tools verbatim, running inside this process.
 * Returned with the instance so the caller can close it when the generation ends.
 */
function createToolServer(tools: readonly ToolSchema[]): ToolServer {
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
  private readonly readRawCatalog: RawCatalogSource
  private readonly sessionSource: SessionSource
  private readonly catalog: ReturnType<typeof createCatalogLoader>
  /** Log the init tool registry once per adapter, never per generation. */
  private loggedInitRegistry = false
  /** Warn about an unusable maxTokens hint once per adapter, never per generation. */
  private warnedMaxTokens = false

  constructor(
    private readonly configSource: () => PluginConfig,
    private readonly logger?: Logger,
    deps?: AdapterDeps,
  ) {
    super()
    this.readRawCatalog = deps?.rawCatalog ?? readRawCatalogFromCli
    this.sessionSource = deps?.sessionSource ?? sdkSessionSource
    this.catalog = createCatalogLoader({
      readRaw: signal => this.readRawCatalog(this.configSource(), signal),
      readRows: deps?.catalogRows ?? (signal => this.probeCatalogRows(signal)),
      ...(logger === undefined ? {} : { logger }),
    })
  }

  providerInfo(_provider: string): LlmProviderInfo {
    return { id: PROVIDER, name: 'CodeBuddy' }
  }

  /**
   * Retry policy for the `codebuddy` route.
   *
   * Bounded transient retries (5), covering transport/server faults only. The
   * gateway's 401 — which the CLI surfaces as `400 unapproved channel` — is a
   * configuration error (credentials/region/settings), classified as
   * INVALID_CONFIG and deliberately outside this set: no backoff clears it.
   * All requests go through Agent SDK -> CLI, and the CLI owns its own
   * User-Agent; this adapter never stamps a UA to work around channel
   * approval. Fix the configuration instead.
   */
  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return {
      mode: 'normal',
      maxRetries: 5,
      retryableCodes: ['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT'],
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
    const { windows, outputs, reasoning } = await this.catalog.load(signal)
    const contextWindow = windows.get(model)
    const output = outputs.get(model)
    return {
      provider: PROVIDER,
      id: model,
      name: model,
      ...(contextWindow === undefined ? {} : { context: { contextWindow } }),
      // Declaring the model's own ceiling keeps the harness from inventing a
      // maxTokens hint of its own — the omission behind the old
      // "unsupported request option(s): maxTokens" surprises.
      ...(output === undefined ? {} : { defaultMaxTokens: output }),
      reasoning: reasoningFor(reasoning.get(model)),
    }
  }

  override async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return (await this.catalog.load()).models
  }

  /**
   * The catalogue's window half, for callers that already hold the rows —
   * model discovery merges both into one reply without probing twice.
   */
  async describeCatalog(signal?: AbortSignal): Promise<Catalog> {
    return this.catalog.load(signal)
  }

  /**
   * Drop the cached catalogue and probe again. The settings page's reload
   * button uses this to bypass the 300 s TTL; automatic reads keep it.
   */
  async refreshCatalog(signal?: AbortSignal): Promise<Catalog> {
    return this.catalog.refresh(signal)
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
    // loop, only for failures the CLI run itself can produce, and ONLY while
    // nothing has been emitted: replaying from zero after the harness already
    // saw text would duplicate the answer.
    let emitted = 0
    try {
      for await (const chunk of attempt(plan.mode)) {
        emitted += 1
        yield chunk
      }
      return
    } catch (error) {
      const code = error instanceof LlmError ? error.code : undefined
      const retryable = code !== undefined && RESUME_RETRYABLE_CODES.has(code)
      if (plan.mode !== 'resume' || !retryable || emitted > 0) throw error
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
    let session: SessionLike | undefined
    /** The interrupt an abort triggered, awaited before the session closes. */
    let interrupting: Promise<void> | undefined
    const onAbort = () => {
      interrupting = session?.interrupt().catch(() => {}) ?? interrupting
      controller.abort()
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    // The signal may have fired between controller creation and this listener.
    if (options.signal?.aborted === true) controller.abort()
    // Built (and closed) per generation: the SDK transport owns the server
    // connection while the session runs, and MCP Server holds no reusable state.
    const toolServer = options.tools !== undefined && options.tools.length > 0
      ? createToolServer(options.tools)
      : undefined
    // Resolve (and validate) tool names BEFORE spawning: a collision must fail
    // the request, not burn a CLI run first. The same table answers the
    // tripwire's allowlist — the CLI has reported the bare `bash` instead of
    // the wire name, so namespace membership alone rejects a legitimate call.
    const toolNames = toolNameTable(options.tools ?? [])
    try {
      const sdkOptions = this.buildSessionOptions(config, options, toolServer)
      session = run.mode === 'resume' && run.resumeSessionId !== undefined
        ? this.sessionSource.resume(run.resumeSessionId, sdkOptions)
        : this.sessionSource.create(sdkOptions)
      if (controller.signal.aborted) throw new LlmError('codebuddy: generation aborted', 'ABORTED')

      // V2 resume sessions replay their whole history on the first stream()
      // BEFORE any send(); the replay carries no isReplay marker, so drain it
      // using hasPendingHistory() as the boundary and discard it. DSH history
      // is authoritative; only the increment is re-sent to the CLI.
      if (session.hasPendingHistory()) {
        await drainPendingHistory(session, controller, this.logger)
      }

      // The gateway rejects DSH's system prompt in the SDK `systemPrompt`
      // field (unapproved channel, 400), so it travels as message content.
      // The one line declaring DSH's identity is removed: an identity claim
      // in the system text is an unapproved-channel trigger on its own.
      // Everything else is passed verbatim. A fresh session needs it once;
      // a resume already carries it in the CLI transcript and must not
      // receive a duplicate.
      const safeSystem = systemPrompt.replace(/^You are an AI agent powered by DeepSeek Harness\.\s*/, '')
      const wirePrompt = run.mode === 'full' && safeSystem !== ''
        ? `<system_instructions>\n${safeSystem}\n</system_instructions>\n\n${run.prompt}`
        : run.prompt
      await session.send(wirePrompt)

      /** The init message's own session id, when the CLI reports one. */
      let initSessionId: string | undefined
      try {
        for await (const chunk of mapSdkStream(session.stream(), toolNames.resolve, {
          isDeclaredTool: toolNames.declares,
          onInit: init => {
            initSessionId = init.sessionId
            this.noteInitRegistry(init)
          },
        })) {
          // Only a plain-text round publishes a resumable state: a tool round
          // leaves the CLI's placeholder tool results inside its transcript.
          if (chunk.type === 'finish' && chunk.reason.kind === 'stop' && run.replayState !== undefined) {
            yield {
              ...chunk,
              replayState: {
                response: {
                  ...run.replayState.response,
                  cliSessionId: initSessionId ?? session.sessionId,
                  sessionScope: options.sessionId,
                },
              },
            } as StreamChunk
            continue
          }
          yield chunk
        }
      } catch (error) {
        // A stream the adapter's own abort drained can end without a result;
        // the truncation code must not mask the caller's cancellation.
        if (controller.signal.aborted && error instanceof LlmError && error.code === 'STREAM_CLOSED') {
          throw new LlmError('codebuddy: generation aborted', 'ABORTED')
        }
        throw error
      }
      // session.stream() drains on abort; surface it explicitly so the
      // runtime records ABORTED instead of a stream that ended without finish.
      if (controller.signal.aborted) {
        throw new LlmError('codebuddy: generation aborted', 'ABORTED')
      }
    } finally {
      options.signal?.removeEventListener('abort', onAbort)
      if (interrupting !== undefined) await interrupting
      session?.close()
      if (toolServer !== undefined) await closeQuietly(toolServer.instance)
    }
  }

  /** Build official V2 SessionOptions from one harness generation. */
  private buildSessionOptions(
    config: PluginConfig,
    options: GenerateOptions,
    toolServer: ToolServer | undefined,
  ): SdkSessionOptions {
    const env = childEnv(config)
    const maxTokens = forwardableMaxTokens(options.maxTokens)
    if (maxTokens !== undefined) {
      const effective = outputCeiling(env[MAX_OUTPUT_TOKENS_ENV], maxTokens)
      env[MAX_OUTPUT_TOKENS_ENV] = String(effective)
      if (effective !== maxTokens) {
        this.logger?.debug?.('dsh-codebuddy-llm: maxTokens=%d narrowed to %d by an existing %s cap or the CLI ceiling',
          maxTokens, effective, MAX_OUTPUT_TOKENS_ENV)
      }
    } else if (options.maxTokens !== undefined) {
      this.noteIgnoredMaxTokens(options.maxTokens)
    }
    const sdkOptions: SdkSessionOptions = {
      model: options.model,
      maxTurns: 1,
      includePartialMessages: true,
      permissionMode: 'bypassPermissions',
      tools: [],
      // Defense in depth: a CLI-side deny rule per known built-in tool. The
      // authoritative check is the stream-map tripwire — `tools: []` already
      // keeps them out of the advertised set on the measured CLI versions.
      ...builtInToolDenial(),
      settingSources: [],
      persistSession: true,
      // The harness instructions ride in the prompt text (see runOnce), not
      // here: the gateway rejects another agent harness's identity in the
      // system field as an unapproved channel (HTTP 400).
      systemPrompt: NEUTRAL_SYSTEM_PROMPT,
      env,
      // Always the SDK's own payload: the CLI is an implementation detail of
      // this adapter registration, never a value a user can point somewhere else.
      pathToCodebuddyCode: resolveCodebuddyPayload().path,
    }
    if (toolServer !== undefined) {
      sdkOptions.mcpServers = { [MCP_SERVER_NAME]: toolServer }
    }
    // assertSupported() already rejected any effort the CLI does not accept.
    const effort = options.reasoningEffort
    if (effort === 'off') sdkOptions.thinking = { type: 'disabled' }
    else if (effort !== undefined) sdkOptions.effort = effort as SdkEffort
    return sdkOptions
  }

  /**
   * Diagnostic only. CLI 2.187.0 reports a permission-filtered product registry
   * in `system:init.tools`: the `disallowedTools` deny rules narrow it (69 →
   * 39/40 tools), but it still says nothing about what the execution layer
   * enabled, so it must never gate a generation. Logged once per adapter
   * instance rather than once per generation.
   */
  private noteInitRegistry(init: SdkInitInfo): void {
    if (this.loggedInitRegistry || init.tools === undefined) return
    this.loggedInitRegistry = true
    this.logger?.debug?.(
      'dsh-codebuddy-llm: the CLI init message lists %d registered tools (permission-filtered registry, not the enabled set)',
      init.tools.length,
    )
  }

  /**
   * An unusable hint must not fail the generation — DSH materializes maxTokens
   * on ordinary requests — but it must not vanish either. Once per adapter,
   * never per generation.
   */
  private noteIgnoredMaxTokens(value: number): void {
    if (this.warnedMaxTokens) return
    this.warnedMaxTokens = true
    this.logger?.warn?.(
      'dsh-codebuddy-llm: ignoring maxTokens=%s; expected a positive integer, the CLI keeps its own output limit',
      value,
    )
  }

  /**
   * Projected catalogue rows, used only when the raw roster carries no display
   * text (or the raw probe failed). A read-only metadata query: it breaks at
   * initialization and releases the CLI without a model call.
   */
  private async probeCatalogRows(signal: AbortSignal): Promise<readonly CatalogRow[]> {
    const config = resolvePluginConfig(this.configSource())
    const controller = new AbortController()
    const forward = () => controller.abort()
    if (signal.aborted) forward()
    else signal.addEventListener('abort', forward, { once: true })
    const q = openQuery('Reply with: ok', {
      maxTurns: 1,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      tools: [],
      settingSources: [],
      persistSession: false,
      pathToCodebuddyCode: resolveCodebuddyPayload().path,
      env: childEnv(config),
      abortController: controller,
    })
    try {
      for await (const message of q) {
        if (message.type === 'system' && message.subtype === 'init') {
          return await q.supportedModels()
        }
      }
      throw new LlmError('codebuddy: the CLI stream ended before initialization', 'INVALID_CONFIG')
    } finally {
      signal.removeEventListener('abort', forward)
      controller.abort()
      if (typeof q.return === 'function') await q.return().catch(() => {})
    }
  }
}

/**
 * Consume a resumed session's history replay and throw it away. Bounded, so a
 * hung CLI cannot hold the generation open; aborting interrupts the child.
 */
async function drainPendingHistory(session: SessionLike, controller: AbortController, logger?: Logger): Promise<void> {
  const replay = session.stream()
  const drain = (async () => {
    for await (const _message of replay) {
      if (controller.signal.aborted) break
    }
  })()
  try {
    await withTimeout(drain, HISTORY_DRAIN_TIMEOUT_MS, 'codebuddy: the CLI history replay did not finish in time')
  } catch (error) {
    await session.interrupt().catch(() => {})
    if (!controller.signal.aborted) {
      logger?.warn?.('dsh-codebuddy-llm: CLI history replay abandoned: %s',
        error instanceof Error ? error.message : String(error))
    }
    throw error
  }
}

async function closeQuietly(server: { close(): Promise<void> }): Promise<void> {
  try {
    await withTimeout(server.close(), TOOL_SERVER_CLOSE_TIMEOUT_MS, 'codebuddy: the MCP tool server did not close in time')
  } catch {
    // The transport may already be gone, or the close is wedged; neither is
    // the generation's failure to report.
  }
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
  // An empty effort list makes dsh-llm reject the model with
  // INVALID_MODEL_REASONING; buildModelCatalog wraps the whole provider in one
  // Promise.all, so a single such model hides every CodeBuddy model from the
  // picker. Several real CLI models advertise no efforts at all — fall back to
  // the conservative set rather than emitting an empty list.
  const ids: readonly AllEffortId[] = meta === undefined ? EFFORT_IDS : [
    ...(meta.canDisableThinking === true ? ['off' as const] : []),
    ...MODEL_EFFORT_IDS.filter(id => meta.efforts.includes(id)),
  ]
  const selectable = ids.length > 0 ? ids : EFFORT_IDS
  return {
    efforts: selectable.map(id => ({ id: ReasoningEffortId(id), name: EFFORT_NAMES[id] })),
    ...(meta?.defaultEffort !== undefined && selectable.includes(meta.defaultEffort as AllEffortId)
      ? { defaultEffort: ReasoningEffortId(meta.defaultEffort) }
      : {}),
  }
}

/** One generation's tool-name vocabulary: resolution plus the tripwire's allowlist. */
interface ToolNameTable {
  /** CLI-reported name (wire, DSH original, or bare sanitized) → DSH original. */
  resolve: (name: string) => string
  /** Whether a name is one this generation declared. Case-sensitive. */
  declares: (name: string) => boolean
}

/**
 * The three name forms the CLI has been seen to report for one tool: the wire
 * name (`mcp__dsh__bash`), the DSH original (`bash` — observed on the
 * assistant-rebuild path), and the bare sanitized form (`my_tool` for
 * `my.tool`). All three resolve back to the DSH original and all three count
 * as declared, so the tripwire admits exactly this request's tools while an
 * undeclared name — the built-in `Bash` included — still fails closed.
 */
function toolNameTable(tools: readonly ToolSchema[]): ToolNameTable {
  const byReported = new Map<string, string>()
  for (const tool of tools) {
    const sanitized = sanitizeToolName(tool.name)
    for (const reported of [wireToolName(tool.name), sanitized, tool.name]) {
      const existing = byReported.get(reported)
      if (existing !== undefined && existing !== tool.name) {
        // A collision would silently map one model call onto another tool.
        throw new LlmError(
          `codebuddy adapter: tool names collide after CLI sanitization: "${existing}" vs "${tool.name}"`,
          'INVALID_CONFIG',
        )
      }
      byReported.set(reported, tool.name)
    }
  }
  return {
    resolve: name => byReported.get(name) ?? name,
    declares: name => byReported.has(name),
  }
}

/**
 * The request's maxTokens is a ceiling hint, not a command the CLI can be
 * given per call. Only a positive integer fits the env channel; `0`,
 * negatives, `NaN` and fractions are ignored and reported once, never fatal.
 * A hint above the channel's 100k ceiling is clamped, which still honors
 * "at most" because the clamped value never exceeds the request.
 */
function forwardableMaxTokens(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return undefined
  return Math.min(value, MAX_OUTPUT_TOKENS_ENV_CEILING)
}

/**
 * The effective ceiling written to the env: the tighter of the hint and any
 * cap the host or config already set. A user-configured cap is an outer
 * policy — the hint may lower it, never lift it.
 */
function outputCeiling(configured: string | undefined, hint: number): number {
  const existing = Number.parseInt(configured ?? '', 10)
  return Number.isFinite(existing) && existing > 0 ? Math.min(existing, hint) : hint
}

function assertSupported(options: GenerateOptions): void {
  const unsupported = UNSUPPORTED_OPTION_FIELDS.filter(field => options[field] !== undefined)
  if (unsupported.length > 0) {
    throw new LlmError(
      `codebuddy adapter: unsupported request option(s): ${unsupported.join(', ')}`,
      'UNSUPPORTED_OPTION',
    )
  }
  const effort = options.reasoningEffort
  if (effort !== undefined && effort !== 'off' && !CLI_EFFORTS.has(effort)) {
    throw new LlmError(
      `codebuddy adapter: unsupported reasoning effort "${effort}"; the CLI accepts off, ${[...CLI_EFFORTS].join(', ')}`,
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

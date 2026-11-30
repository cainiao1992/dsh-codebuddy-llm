/**
 * The single boundary between this adapter and the parts of
 * `@tencent-ai/agent-sdk` that are unstable, private, or shape-shifting.
 *
 * Everything below exists so the rest of the source compiles against a small,
 * intentional surface:
 *
 * - the four `unstable_v2_*` entry points (generation sessions, sign-in/out);
 * - `ExecutionError` / `AuthenticationError` / `AbortError`, which the stream
 *   mapper and the settings routes classify without importing the SDK;
 * - the account handshake, whose only public spelling (`Query.accountInfo()`)
 *   is not usable from here: `Query` exposes no public `close()`/dispose, so a
 *   probe would leave a CLI child behind, and its declared `AccountInfo` omits
 *   the `uid`/`token` pair the credit-balance read needs. A V2 session has a
 *   public `close()`, so the handshake rides its (private) transport instead;
 *   `scripts/verify-sdk.mjs --live` pins that member.
 *
 * `as unknown as` casts are deliberately confined to this file.
 *
 * @module dsh-codebuddy-llm/sdk-compat
 */

import {
  AbortError,
  ExecutionError,
  query,
  unstable_v2_authenticate,
  unstable_v2_createSession,
  unstable_v2_logout,
  unstable_v2_resumeSession,
} from '@tencent-ai/agent-sdk'
import type {
  AuthEnvironment,
  Effort,
  McpSdkServerConfig,
  Options as SdkQueryOptions,
  SessionOptions,
} from '@tencent-ai/agent-sdk'

/** Session options as the SDK's V2 API declares them. */
export type SdkSessionOptions = SessionOptions

/**
 * Built-in tool names the bundled CLI registers, verified against the CLI
 * 2.187.0 payload. They are denied on every session as defense in depth.
 *
 * Must never contain an `mcp__dsh__*` entry: the CLI filters MCP tools that
 * match a deny rule out of the model's context, which would hide the harness
 * tools this adapter exists to expose.
 */
export const BUILT_IN_TOOL_DENYLIST: readonly string[] = [
  // Execution, filesystem and notebook access
  'Bash', 'BashOutput', 'PowerShell', 'KillShell',
  'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
  'Glob', 'Grep',
  // Network
  'WebFetch', 'WebSearch',
  // Agents, teams, skills, workflows and the REPL
  'Agent', 'Task', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskOutput', 'TaskStop',
  'TeamCreate', 'TeamDelete', 'Skill', 'SkillManage', 'Workflow', 'Monitor', 'REPL',
  // Workspace and desktop automation
  'EnterWorktree', 'LeaveWorktree', 'ComputerUse',
  // Scheduling
  'CronCreate', 'CronList', 'CronDelete',
]

/**
 * SessionOptions fragment denying every known built-in tool.
 *
 * The CLI treats these entries as permission deny rules (`--disallowedTools`),
 * so the runtime tripwire in stream-map.ts remains the authoritative check:
 * a deny rule cannot prove that the registry stayed closed.
 */
export function builtInToolDenial(): Pick<SessionOptions, 'disallowedTools'> {
  return { disallowedTools: [...BUILT_IN_TOOL_DENYLIST] }
}

/** Query options, for the read-only catalogue probe. */
export type { SdkQueryOptions }

/** The effort levels the CLI's `--effort` accepts. */
export type SdkEffort = Effort

/** The SDK MCP server config shape the session accepts. */
export type SdkMcpServerConfig = McpSdkServerConfig

/** Options of the interactive sign-in flow. */
export type AuthOptions = Parameters<typeof unstable_v2_authenticate>[0]

/** Region selector shared by sign-in and sign-out. */
export type AuthEnvironmentId = AuthEnvironment

/** One SDK stream message, structurally: the SDK's union is additive. */
export type SdkMessage = {
  type: string
  subtype?: string
  message?: { content?: Array<Record<string, unknown>>; stop_reason?: string | null }
  event?: Record<string, unknown>
  usage?: Record<string, unknown>
  errors?: string[]
  /** Actual tool list reported by the CLI's `system:init` message. */
  tools?: readonly string[]
  session_id?: string
}

/**
 * One raw catalogue model, structurally (the SDK's `RawLanguageModel` is
 * wider; this is what the adapter reads).
 */
export type RawModelInfo = {
  id?: string
  name?: string
  description?: string
  maxInputTokens?: number
  disabled?: boolean
  reasoning?: { supportedEfforts?: readonly string[]; defaultEffort?: string; canDisableThinking?: boolean }
}

/**
 * The official V2 session, narrowed to the surface the adapter uses.
 * `hasPendingHistory` is a method, not a property.
 */
export interface SessionLike {
  readonly sessionId: string
  hasPendingHistory(): boolean
  send(message: string): Promise<void>
  stream(): AsyncGenerator<SdkMessage, void>
  interrupt(): Promise<void>
  close(): void
  /** Raw model roster (experimental SDK control request); absent on test doubles. */
  getAvailableModelsRaw?(): Promise<readonly RawModelInfo[]>
}

/** A read-only query handle: an async iterator plus its metadata probes. */
export type QueryLike = AsyncIterable<SdkMessage> & {
  supportedModels(): Promise<readonly { value?: string; id?: string; displayName?: string; name?: string; description?: string }[]>
  return?(): Promise<unknown>
}

/** Create a fresh V2 session. */
export function createSession(options: SdkSessionOptions): SessionLike {
  return unstable_v2_createSession(options) as unknown as SessionLike
}

/** Resume an existing V2 session by id. */
export function resumeSession(sessionId: string, options: SdkSessionOptions): SessionLike {
  return unstable_v2_resumeSession(sessionId, options) as unknown as SessionLike
}

/** Start the interactive sign-in flow. */
export function authenticate(options: AuthOptions): ReturnType<typeof unstable_v2_authenticate> {
  return unstable_v2_authenticate(options)
}

/** Clear the cached sign-in for one region. */
export function logout(options: Parameters<typeof unstable_v2_logout>[0]): Promise<void> {
  return unstable_v2_logout(options)
}

/** Open a read-only query; the caller iterates it and releases it with `return()`. */
export function openQuery(prompt: string, options: SdkQueryOptions): QueryLike {
  return query({ prompt, options }) as unknown as QueryLike
}

/** Structural view of the session's control transport (private in the SDK types). */
interface SessionControl {
  transport(): Promise<{ sendControlRequest(request: { subtype: string }): Promise<{ account?: Record<string, unknown> }> }>
}

/**
 * Read the CLI's signed-in account through its initialize handshake.
 *
 * A protocol setup exchange, never a model call: the probe is free and works
 * while rate limited. The session is always closed before returning; the
 * caller owns the returned record (it carries the account name and the
 * billing pair `uid`/`token`).
 */
export async function probeAccount(options: {
  cwd: string
  pathToCodebuddyCode: string
  env: Record<string, string>
}): Promise<Record<string, unknown> | undefined> {
  const session = unstable_v2_createSession({
    cwd: options.cwd,
    pathToCodebuddyCode: options.pathToCodebuddyCode,
    env: options.env,
  })
  try {
    const transport = await (session as unknown as SessionControl).transport()
    const response = await transport.sendControlRequest({ subtype: 'initialize' })
    return response.account ?? {}
  } finally {
    try { session.close() } catch { /* already closed */ }
  }
}

/** True for the SDK's structured execution failure. */
export function isExecutionError(error: unknown): error is ExecutionError {
  return error instanceof ExecutionError
}

/** The failure text an ExecutionError carries (its `errors` joined). */
export function executionErrorText(error: ExecutionError): string {
  return (error.errors ?? [error.message]).join('; ')
}

/**
 * The SDK's structured failure kind: `error_max_turns` is the normal end of a
 * tool round, the others are real failures. Present on `ExecutionError` since
 * 0.3.x; classification keys on it before falling back to provider prose.
 */
export function executionErrorSubtype(error: ExecutionError): string {
  return error.subtype
}

/** True when the SDK cancelled the run. */
export function isAbortError(error: unknown): boolean {
  return error instanceof AbortError || (error instanceof Error && error.name === 'AbortError')
}

/**
 * True for the sign-in flow's own failure type.
 *
 * `AuthenticationError` is declared in `errors.d.ts` but NOT re-exported from
 * the package root, so there is no constructor to `instanceof` against; the
 * class name plus its `type` field is the available discriminator.
 */
export function isAuthenticationError(error: unknown): error is Error & { type: string } {
  return error instanceof Error
    && error.name === 'AuthenticationError'
    && typeof (error as { type?: unknown }).type === 'string'
}

/** The sign-in failure kind the page localizes. */
export function authenticationErrorType(error: Error & { type: string }): string {
  return error.type
}

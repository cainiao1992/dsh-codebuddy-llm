/**
 * SDK message stream → harness StreamChunk converter.
 *
 * The CodeBuddy CLI speaks the Anthropic raw stream event vocabulary inside
 * `stream_event` messages and interleaves it with several assistant messages
 * per generation, CLI-synthetic notices, user tool_result echoes, and a
 * terminal result. This module owns the whole mapping: block reassembly with
 * harness-side indexes, the `mcp__dsh__` name unwrapping, usage buffering
 * ahead of finish, the Max-turns ExecutionError as the tool-round signal, and
 * the failure-code classification. Fixture shapes come from live runs.
 *
 * It also owns the execution-layer isolation tripwire: the CLI's `tools: []`
 * is a request, and its `system:init.tools` is a registry rather than the
 * enabled set (measured on CLI 2.187.0), so the only authoritative signal is
 * an actual structured `tool_use` block. A block is legitimate only under this
 * adapter's MCP namespace or under a DSH tool name declared by THIS request;
 * anything else fails the generation closed. The CLI does not always keep the
 * `mcp__dsh__` prefix on the assistant-rebuild path — live runs have reported
 * the bare DSH original `bash` — so namespace membership alone is too strict.
 * A mimicking model that writes call syntax as literal text instead of a
 * structured block gets that text recovered back into real calls when the
 * block completes; only wired names recover, any other blob stays prose.
 *
 * @module dsh-codebuddy-llm/stream-map
 */

import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

import {
  executionErrorSubtype,
  executionErrorText,
  isAbortError,
  isExecutionError,
} from './sdk-compat.ts'
import type { SdkMessage } from './sdk-compat.ts'
import { WIRE_PREFIX } from './shared.ts'

export type { SdkMessage }

/**
 * Minimal source contract: the SDK's Query generator, structurally — an async
 * iterator plus `return` so every exit path can reap the CLI child process.
 */
export type SdkSource = AsyncIterable<SdkMessage> & {
  return?: (value?: any) => Promise<unknown>
}

/** Unwrap a CLI tool name to its DSH original. */
export type ToolNameResolver = (name: string) => string

/** What the CLI reported when it initialized one generation. */
export interface SdkInitInfo {
  sessionId?: string
  /**
   * The CLI's REGISTERED tool list — a product registry, not the enabled set.
   * CLI 2.187.0 reports all 69 built-ins here even under `tools: []`, so this
   * is diagnostic only and never gates a generation.
   */
  tools?: readonly string[]
}

/** Observations the adapter collects while the converter walks the stream. */
export interface StreamMapHooks {
  /** The CLI's `system:init` message: session id plus registry diagnostics. */
  onInit?: (init: SdkInitInfo) => void
  /**
   * Whether this generation declared a DSH tool under exactly this name
   * (case-sensitive). The adapter builds it from `GenerateOptions.tools`.
   */
  isDeclaredTool?: (name: string) => boolean
}

/**
 * The execution-layer tripwire: a structured `tool_use` for a name that is
 * neither in this adapter's MCP namespace nor declared by this request means
 * a built-in tool was actually invoked, regardless of what `tools: []` asked
 * for. It throws at the first such block, before any part of the call is
 * emitted. Names are case-sensitive, so a declared `bash` never admits the
 * built-in `Bash`.
 */
function assertWiredTool(name: string, isDeclaredTool?: (name: string) => boolean): void {
  if (name.startsWith(WIRE_PREFIX) || isDeclaredTool?.(name) === true) return
  throw new LlmError(`codebuddy: unexpected tool call outside the declared set: ${name}`, 'INVALID_CONFIG')
}

interface BlockState {
  kind: 'text' | 'reasoning' | 'tool-call' | 'skip'
  /** Harness-side block index, assigned on first sight in stream order. */
  index: number
  id?: string
  name?: string
  text: string
}

/** The ExecutionError wording the CLI uses for a maxTurns stop. */
const MAX_TURNS_TEXT = /max\s*turns?.{0,8}exceeded/i

/**
 * Literal call syntax a mimicking model writes into plain text instead of a
 * structured tool_use block: the history grammar's
 * `<tool_call id="…" name="…">…</tool_call>`, its HTML-escaped echo
 * (`&lt;tool_call … &lt;/tool_call>`), and the native
 * `<parameter name="…">…</parameter>` body style. The recovery layer parses
 * these back into real calls so a leak still executes instead of dying as
 * text the harness cannot act on.
 */
interface RecoveredCall {
  id: string
  name: string
  arguments: string
}

const LITERAL_CALL = /(?:&lt;|<)tool_call\s+([\s\S]*?)>([\s\S]*?)(?:&lt;\/?|<\/)tool_call>/g

function headerAttribute(header: string, key: string): string | undefined {
  return new RegExp(`${key}="([^"]*)"`).exec(header)?.[1]
}

/** Body → JSON arguments: a JSON object passes through; `<parameter>` tags fold into one. */
function parseCallBody(body: string): string {
  const trimmed = body.trim()
  if (trimmed === '') return '{}'
  if (trimmed.startsWith('{')) {
    try { return JSON.stringify(JSON.parse(trimmed)) } catch { return trimmed }
  }
  const params: Record<string, string> = {}
  for (const match of trimmed.matchAll(/<parameter\s+name="([^"]+)">([\s\S]*?)<\/parameter>/g)) {
    const key = match[1]
    if (key !== undefined) params[key] = match[2] ?? ''
  }
  return Object.keys(params).length > 0 ? JSON.stringify(params) : '{}'
}

/**
 * Split one text block into leftover prose and recoverable calls. A call is
 * recovered only when its name is wired for this request (MCP namespace or a
 * declared DSH tool); anything else stays prose, so a blob naming a built-in
 * can never become a call the request never declared.
 */
function recoverCalls(text: string, isDeclaredTool?: (name: string) => boolean): { remainder: string; calls: RecoveredCall[] } {
  if (!text.includes('tool_call')) return { remainder: text, calls: [] }
  const calls: RecoveredCall[] = []
  let remainder = ''
  let cursor = 0
  for (const match of text.matchAll(LITERAL_CALL)) {
    const id = headerAttribute(match[1] ?? '', 'id')
    const name = headerAttribute(match[1] ?? '', 'name')
    if (id === undefined || id === '' || name === undefined || name === '') continue
    if (!(name.startsWith(WIRE_PREFIX) || isDeclaredTool?.(name) === true)) continue
    remainder += text.slice(cursor, match.index ?? 0)
    cursor = (match.index ?? 0) + match[0].length
    calls.push({ id, name, arguments: parseCallBody(match[2] ?? '') })
  }
  remainder += text.slice(cursor)
  return { remainder, calls }
}

/**
 * Consume one CLI message stream and emit harness chunks.
 *
 * Ends with exactly one `finish` chunk (usage first, when the provider
 * reported any). Throws `LlmError` for failures the harness should surface;
 * the Max-turns ExecutionError after emitted tool calls is the normal
 * end of a tool round and finishes with `tool-calls` instead.
 * @param source - the SDK query iterator; released (`return()`) on every exit.
 * @param resolveToolName - unwraps CLI tool names to their DSH originals.
 * @param hooks - init observations and the declared-tool predicate the tripwire uses.
 */
export async function* mapSdkStream(
  source: SdkSource,
  resolveToolName: ToolNameResolver,
  hooks?: StreamMapHooks,
): AsyncGenerator<StreamChunk> {
  const isDeclaredTool = hooks?.isDeclaredTool
  /** SDK content-block index → block state (the harness index lives in the state). */
  const blocks = new Map<number, BlockState>()
  let nextIndex = 0
  let sawStreamEvent = false
  let sawToolUse = false
  /** Any content block has been emitted (text or reasoning; tool rounds track via sawToolUse). */
  let blockEmitted = false
  /** Set at the FIRST terminal stop_reason; later assistant messages are CLI-synthetic. */
  let terminalStopSeen = false
  let streamStopReason: string | null = null
  let assistantStopReason: string | null = null
  let usageBuffer: Record<string, unknown> | undefined
  let finished = false
  /** Assistant contents retained only while no stream events arrive (fallback path). */
  const assistantBacklog: Array<Record<string, unknown>>[] = []

  /** Emit the buffered usage and the terminal finish chunk. */
  function* finishChunks(stopReason: string | null): Generator<StreamChunk> {
    if (usageBuffer !== undefined) {
      const usage: StreamChunk = { type: 'usage', usage: mapUsage(usageBuffer) }
      yield usage
    }
    finished = true
    yield { type: 'finish', reason: mapStopReason(stopReason) }
  }

  /** Emit one call recovered from literal text as a first-class tool-call block. */
  function* recoveredCallChunks(call: RecoveredCall): Generator<StreamChunk> {
    sawToolUse = true
    const index = nextIndex++
    yield { type: 'block-start', index, blockType: 'tool-call' } as StreamChunk
    yield {
      type: 'block-end',
      index,
      block: { type: 'tool-call', id: ToolCallId(call.id), name: resolveToolName(call.name), arguments: call.arguments },
    } as StreamChunk
  }

  // The harness routes errors by stable code, never by provider prose. The
  // SDK's `ExecutionError.subtype` is the structured signal, so it decides
  // first (`error_max_turns` is the normal end of a tool round); provider text
  // is only the fallback for failures the subtype does not explain. Each
  // regex below is pinned by a live-error fixture in test/stream-map.test.ts,
  // so a CLI rewording fails these tests instead of every error silently
  // degrading to SERVER in production.
  function classifyFailure(text: string): LlmError {
    // The gateway's 401, wrapped by the CLI as an HTTP-400 unapproved-channel
    // rejection: a credential/region misconfiguration, never transient.
    if (/unapproved\s*channel/i.test(text)) {
      return new LlmError(`codebuddy: ${text}`, 'INVALID_CONFIG', { status: 400 })
    }
    if (/429|rate\s*limit/i.test(text)) {
      return new LlmError(`codebuddy: ${text}`, 'RATE_LIMIT', { status: 429 })
    }
    if (/context.{0,20}(length|window|exceed)|too many tokens|maximum.{0,10}tokens|prompt.{0,10}too.{0,10}long/i.test(text)) {
      return new LlmError(`codebuddy: ${text}`, 'CONTEXT_WINDOW_EXCEEDED')
    }
    if (/\bmodel\b.{0,30}(not.{0,10}(found|exist|support|available)|invalid|unknown)|unknown model/i.test(text)) {
      return new LlmError(`codebuddy: ${text}`, 'UNKNOWN_MODEL')
    }
    // A remaining HTTP 400 is a malformed request or a rejected credential:
    // repeating it with backoff cannot help.
    if (/\b400\b/.test(text)) {
      return new LlmError(`codebuddy: ${text}`, 'INVALID_CONFIG', { status: 400 })
    }
    return new LlmError(`codebuddy: ${text}`, 'SERVER')
  }

  /**
   * Handle a provider-side failure.
   *
   * `error_max_turns` after an emitted tool call is the normal end of a tool
   * round. Live CLI runs also report it as `error_during_execution` with the
   * "Max turns … exceeded" text, so that wording is the fallback signal for
   * the same condition. Every other failure throws, classified by text.
   */
  function handleFailure(text: string, subtype?: string): Iterable<StreamChunk> {
    if (sawToolUse && (subtype === 'error_max_turns' || MAX_TURNS_TEXT.test(text))) {
      return finishChunks('tool_use')
    }
    throw classifyFailure(text)
  }

  try {
    for await (const message of source) {
      if (finished) break

      if (message.type === 'stream_event') {
        sawStreamEvent = true
        const event = message.event ?? {}
        const kind = event.type

        if (kind === 'content_block_start') {
          const sdkIndex = event.index as number
          const block = event.content_block as Record<string, unknown>
          const type = block.type as string
          if (type === 'redacted_thinking') {
            // Encrypted reasoning bytes cannot be displayed; emit no block.
            blocks.set(sdkIndex, { kind: 'skip', index: -1, text: '' })
            continue
          }
          const index = nextIndex++
          blockEmitted = true
          if (type === 'thinking') blocks.set(sdkIndex, { kind: 'reasoning', index, text: '' })
          else if (type === 'tool_use') {
            assertWiredTool(block.name as string, isDeclaredTool)
            sawToolUse = true
            blocks.set(sdkIndex, { kind: 'tool-call', index, id: block.id as string, name: block.name as string, text: '' })
          } else blocks.set(sdkIndex, { kind: 'text', index, text: '' })
          yield { type: 'block-start', index, blockType: type === 'thinking' ? 'reasoning' : type === 'tool_use' ? 'tool-call' : 'text' } as StreamChunk
        } else if (kind === 'content_block_delta') {
          const state = blocks.get(event.index as number)
          if (state === undefined || state.kind === 'skip') continue
          const delta = event.delta as Record<string, unknown>
          if (delta.type === 'text_delta') {
            state.text += delta.text as string
            yield { type: 'text-delta', index: state.index, text: delta.text as string } as StreamChunk
          } else if (delta.type === 'thinking_delta') {
            state.text += delta.thinking as string
            yield { type: 'reasoning-delta', index: state.index, text: delta.thinking as string } as StreamChunk
          } else if (delta.type === 'input_json_delta') {
            state.text += delta.partial_json as string
            yield {
              type: 'tool-call-delta',
              index: state.index,
              id: ToolCallId(state.id ?? ''),
              name: resolveToolName(state.name ?? ''),
              argumentsDelta: delta.partial_json as string,
            } as StreamChunk
          }
          // signature_delta carries no user-visible content.
        } else if (kind === 'content_block_stop') {
          const state = blocks.get(event.index as number)
          if (state === undefined || state.kind === 'skip') continue
          if (state.kind === 'text') {
            // Literal call syntax leaks through text deltas before the block
            // completes; the stop is the first point the whole blob is known,
            // so the remainder is re-emitted (block-end is the harness's
            // authoritative content) and recovered calls ride as first-class
            // blocks. Unwired names stay prose.
            const { remainder, calls } = recoverCalls(state.text, isDeclaredTool)
            yield { type: 'block-end', index: state.index, block: { type: 'text', text: remainder } } as StreamChunk
            for (const call of calls) yield* recoveredCallChunks(call)
          } else if (state.kind === 'reasoning') {
            yield { type: 'block-end', index: state.index, block: { type: 'reasoning', text: state.text } } as StreamChunk
          } else {
            yield {
              type: 'block-end',
              index: state.index,
              block: { type: 'tool-call', id: ToolCallId(state.id ?? ''), name: resolveToolName(state.name ?? ''), arguments: state.text },
            } as StreamChunk
          }
        } else if (kind === 'message_delta') {
          const delta = event.delta as { stop_reason?: string | null }
          // First terminal stop_reason wins: a tool round arrives as
          // `tool_use` followed by a trailing CLI-synthesized `end_turn`, and
          // the tool-call semantics must survive the second one.
          if (!terminalStopSeen && delta.stop_reason !== null && delta.stop_reason !== undefined) {
            terminalStopSeen = true
            streamStopReason = delta.stop_reason
          }
          if (event.usage !== undefined) usageBuffer = event.usage as Record<string, unknown>
        }
        // message_start / message_stop carry nothing the harness needs.
        continue
      }

      if (message.type === 'assistant') {
        const stopReason = message.message?.stop_reason ?? null
        if (stopReason !== null && assistantStopReason === null) assistantStopReason = stopReason
        if (terminalStopSeen) continue // CLI-synthetic notices ("Max turns (1) exceeded") live here
        const content = message.message?.content ?? []
        if (!sawStreamEvent && content.length > 0) {
          assistantBacklog.push(content)
          for (const block of content) {
            if ((block as { type?: string }).type === 'tool_use') sawToolUse = true
          }
        }
        continue
      }

      if (message.type === 'result') {
        if (message.subtype === 'success') {
          yield* finishFromStream()
          break
        }
        const text = (message.errors ?? [message.subtype]).join('; ')
        yield* handleFailure(text, message.subtype)
        break
      }
      // user / status / task messages: not model output.
      if (message.type === 'system' && message.subtype === 'init') {
        hooks?.onInit?.({
          ...(typeof message.session_id === 'string' && message.session_id !== ''
            ? { sessionId: message.session_id }
            : {}),
          ...(Array.isArray(message.tools) ? { tools: message.tools } : {}),
        })
        continue
      }
    }
  } catch (error) {
    if (isExecutionError(error)) {
      for (const chunk of handleFailure(executionErrorText(error), executionErrorSubtype(error))) yield chunk
    } else if (isAbortError(error)) {
      throw new LlmError('codebuddy: generation aborted', 'ABORTED')
    } else if (error instanceof LlmError) {
      throw error
    } else {
      throw new LlmError(`codebuddy transport: ${error instanceof Error ? error.message : String(error)}`, 'TRANSPORT', {
        cause: error instanceof Error ? error : undefined,
      })
    }
  } finally {
    if (typeof source.return === 'function') {
      try { await source.return(undefined) } catch { /* already closing */ }
    }
  }

  // Success is exactly one finish: a source that simply stops (CLI killed,
  // transport truncated) is an error, never a silent end.
  if (!finished) {
    throw new LlmError('codebuddy: stream ended without result', 'STREAM_CLOSED')
  }

  /** Emit the generation tail for a success result, including the fallback path. */
  function* finishFromStream(): Generator<StreamChunk> {
    if (!sawStreamEvent && assistantBacklog.length > 0) {
      yield* emitBacklog()
    }
    if (!sawToolUse && !anyBlockEmitted()) {
      throw new LlmError('codebuddy: the model returned no content', 'EMPTY_RESPONSE')
    }
    // A round that emitted tool calls is a tool round, regardless of any
    // trailing stop_reason the CLI appended after its agent-loop bookkeeping.
    const stopReason = sawToolUse ? 'tool_use' : (streamStopReason ?? assistantStopReason)
    yield* finishChunks(stopReason)
  }

  function anyBlockEmitted(): boolean {
    return blockEmitted || sawToolUse
  }

  /** Rebuild one-shot blocks from complete assistant messages (no stream events seen). */
  function* emitBacklog(): Generator<StreamChunk> {
    for (const content of assistantBacklog) {
      for (const raw of content) {
        const block = raw as Record<string, unknown>
        if (block.type === 'text') {
          const { remainder, calls } = recoverCalls(block.text as string, isDeclaredTool)
          if (remainder !== '') {
            const index = nextIndex++
            blockEmitted = true
            yield { type: 'block-start', index, blockType: 'text' } as StreamChunk
            yield { type: 'block-end', index, block: { type: 'text', text: remainder } } as StreamChunk
          }
          for (const call of calls) yield* recoveredCallChunks(call)
        } else if (block.type === 'thinking') {
          blockEmitted = true
          const index = nextIndex++
          yield { type: 'block-start', index, blockType: 'reasoning' } as StreamChunk
          yield { type: 'block-end', index, block: { type: 'reasoning', text: block.thinking as string } } as StreamChunk
        } else if (block.type === 'tool_use') {
          // Same tripwire as the streaming path: a complete assistant message
          // carries structured tool_use blocks too.
          assertWiredTool(block.name as string, isDeclaredTool)
          blockEmitted = true
          const index = nextIndex++
          const name = resolveToolName(block.name as string)
          const args = JSON.stringify(block.input ?? {})
          yield { type: 'block-start', index, blockType: 'tool-call' } as StreamChunk
          yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(block.id as string), name, arguments: args } } as StreamChunk
        }
      }
    }
  }
}

/**
 * Provider usage → harness TokenUsage.
 *
 * The harness reads `inputTokens` as the UNCACHED input bucket and derives
 * context pressure by summing all three buckets (`dsh-token-meter`:
 * `inputTokens + cacheReadTokens + cacheWriteTokens`). The CLI reports the
 * opposite shape: its `input_tokens` is the whole input side, cache hits
 * included — the same 6.3k-token prompt answered twice reports
 * `input_tokens=6274` both times while `cache_read_input_tokens` goes
 * 0 → 6272. Passing that total through makes every cache hit count twice and
 * halves the effective compaction threshold, so the cached part is subtracted
 * back out here. Clamped at zero: a degenerate report must not produce a
 * negative bucket, which the harness schema rejects.
 */
function mapUsage(usage: Record<string, unknown>) {
  const totalInput = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0
  const cacheRead = typeof usage.cache_read_input_tokens === 'number' ? usage.cache_read_input_tokens : 0
  const cacheWrite = typeof usage.cache_creation_input_tokens === 'number' ? usage.cache_creation_input_tokens : 0
  const mapped: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
  } = {
    inputTokens: Math.max(0, totalInput - cacheRead - cacheWrite),
    outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
  }
  if (typeof usage.cache_read_input_tokens === 'number') mapped.cacheReadTokens = cacheRead
  if (typeof usage.cache_creation_input_tokens === 'number') mapped.cacheWriteTokens = cacheWrite
  return mapped
}

/** Anthropic stop reason → harness finish reason. */
function mapStopReason(stopReason: string | null) {
  switch (stopReason) {
    case 'tool_use':
      return { kind: 'tool-calls' } as const
    case 'max_tokens':
      return { kind: 'max-tokens' } as const
    default:
      // end_turn, stop_sequence, pause_turn, refusal, null → plain stop.
      return { kind: 'stop' } as const
  }
}

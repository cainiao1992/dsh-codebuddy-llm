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
 * @module dsh-codebuddy-llm/stream-map
 */

import { AbortError, ExecutionError } from '@tencent-ai/agent-sdk'
import { LlmError, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

/** Any SDK stream message; typed loosely here, the SDK's own union is additive. */
export type SdkMessage = {
  type: string
  subtype?: string
  message?: { content?: Array<Record<string, unknown>>; stop_reason?: string | null }
  event?: Record<string, unknown>
  usage?: Record<string, unknown>
  errors?: string[]
}

/**
 * Minimal source contract: the SDK's Query generator, structurally — an async
 * iterator plus `return` so every exit path can reap the CLI child process.
 */
export type SdkSource = AsyncIterable<SdkMessage> & {
  return?: (value?: any) => Promise<unknown>
}

/** Unwrap a CLI tool name to its DSH original. */
export type ToolNameResolver = (name: string) => string

/** Observations the adapter collects while the converter walks the stream. */
export interface StreamMapHooks {
  /** The CLI session this generation ran in, from the `system:init` message. */
  onSessionId?: (sessionId: string) => void
}

interface BlockState {
  kind: 'text' | 'reasoning' | 'tool-call' | 'skip'
  /** Harness-side block index, assigned on first sight in stream order. */
  index: number
  id?: string
  name?: string
  text: string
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
 */
export async function* mapSdkStream(
  source: SdkSource,
  resolveToolName: ToolNameResolver,
  hooks?: StreamMapHooks,
): AsyncGenerator<StreamChunk> {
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

  // The harness routes errors by stable code, never by provider prose — but
  // agent-sdk 0.3.x ships no structured error taxonomy (the documented
  // `errors_info` field is not in the published types), so the provider's
  // error text is the only signal. Each regex below is pinned by a live-error
  // fixture in test/stream-map.test.ts; when the CLI rewrites its messages
  // those tests fail first, instead of every error silently degrading to
  // SERVER in production.
  function classifyFailure(text: string): LlmError {
    if (/429|rate\s*limit/i.test(text)) {
      return new LlmError(`codebuddy: ${text}`, 'RATE_LIMIT', { status: 429 })
    }
    if (/context.{0,20}(length|window|exceed)|too many tokens|maximum.{0,10}tokens|prompt.{0,10}too.{0,10}long/i.test(text)) {
      return new LlmError(`codebuddy: ${text}`, 'CONTEXT_WINDOW_EXCEEDED')
    }
    if (/\bmodel\b.{0,30}(not.{0,10}(found|exist|support|available)|invalid|unknown)|unknown model/i.test(text)) {
      return new LlmError(`codebuddy: ${text}`, 'UNKNOWN_MODEL')
    }
    return new LlmError(`codebuddy: ${text}`, 'SERVER')
  }

  /** Handle a provider-side failure: a tool round ends normally, anything else throws. */
  function handleFailure(text: string): Iterable<StreamChunk> {
    if (sawToolUse) return finishChunks('tool_use')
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
            yield { type: 'block-end', index: state.index, block: { type: 'text', text: state.text } } as StreamChunk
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
        yield* handleFailure(text)
        break
      }
      // user / status / task messages: not model output.
      if (message.type === 'system' && message.subtype === 'init') {
        const sessionId = (message as { session_id?: string }).session_id
        if (typeof sessionId === 'string' && sessionId !== '' && hooks?.onSessionId !== undefined) {
          hooks.onSessionId(sessionId)
        }
        continue
      }
    }
  } catch (error) {
    if (error instanceof ExecutionError) {
      const text = (error.errors ?? [error.message]).join('; ')
      for (const chunk of handleFailure(text)) yield chunk
    } else if (error instanceof AbortError || (error instanceof Error && error.name === 'AbortError')) {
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
        const index = nextIndex++
        if (block.type === 'text') {
          blockEmitted = true
          yield { type: 'block-start', index, blockType: 'text' } as StreamChunk
          yield { type: 'block-end', index, block: { type: 'text', text: block.text as string } } as StreamChunk
        } else if (block.type === 'thinking') {
          blockEmitted = true
          yield { type: 'block-start', index, blockType: 'reasoning' } as StreamChunk
          yield { type: 'block-end', index, block: { type: 'reasoning', text: block.thinking as string } } as StreamChunk
        } else if (block.type === 'tool_use') {
          blockEmitted = true
          const name = resolveToolName(block.name as string)
          const args = JSON.stringify(block.input ?? {})
          yield { type: 'block-start', index, blockType: 'tool-call' } as StreamChunk
          yield { type: 'block-end', index, block: { type: 'tool-call', id: ToolCallId(block.id as string), name, arguments: args } } as StreamChunk
        }
      }
    }
  }
}

/** Anthropic usage → harness TokenUsage; cache fields only when reported. */
function mapUsage(usage: Record<string, unknown>) {
  const mapped: {
    inputTokens: number
    outputTokens: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
  } = {
    inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
    outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
  }
  if (typeof usage.cache_read_input_tokens === 'number') mapped.cacheReadTokens = usage.cache_read_input_tokens
  if (typeof usage.cache_creation_input_tokens === 'number') mapped.cacheWriteTokens = usage.cache_creation_input_tokens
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

/**
 * Behavior tests for the SDK-message → StreamChunk converter.
 *
 * Every fixture mirrors a message shape observed in a live CLI run (see the
 * smoke scripts): stream_event payloads follow the Anthropic raw stream
 * event union, the CLI emits several assistant messages per generation, a
 * tool-call round ends with a synthetic "Max turns" assistant message, a
 * user tool_result echo, and an ExecutionError thrown out of the iterator.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ExecutionError } from '@tencent-ai/agent-sdk'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'

import { mapSdkStream } from '../src/stream-map.ts'
import type { StreamMapHooks } from '../src/stream-map.ts'

type SdkMessage = any

/** Keep the DSH original for mcp__dsh__-prefixed names, pass everything else through. */
const resolveName = (name: string) => name.startsWith('mcp__dsh__') ? name.slice('mcp__dsh__'.length) : name

/** Whether `name` is one of this request's declared DSH tool names. */
const declares = (...names: string[]): StreamMapHooks => ({ isDeclaredTool: name => names.includes(name) })
/** Narrow to the block-end chunks that carry a tool-call / text block. */
type BlockEndChunk = Extract<StreamChunk, { type: 'block-end' }>
const isToolCallEnd = (chunk: StreamChunk): chunk is BlockEndChunk & { block: Extract<BlockEndChunk['block'], { type: 'tool-call' }> } =>
  chunk.type === 'block-end' && chunk.block.type === 'tool-call'
const isTextEnd = (chunk: StreamChunk): chunk is BlockEndChunk & { block: Extract<BlockEndChunk['block'], { type: 'text' }> } =>
  chunk.type === 'block-end' && chunk.block.type === 'text'


async function collect(
  source: Iterable<SdkMessage> | AsyncIterable<SdkMessage>,
  thrower?: () => never,
  hooks?: StreamMapHooks,
): Promise<StreamChunk[]> {
  const wrapped = (async function* () {
    for await (const message of source) yield message
    if (thrower !== undefined) thrower()
  })()
  const chunks: StreamChunk[] = []
  for await (const chunk of mapSdkStream(wrapped, resolveName, hooks)) chunks.push(chunk)
  return chunks
}

function streamEvent(event: Record<string, unknown>): SdkMessage {
  return { type: 'stream_event', event, parent_tool_use_id: null, uuid: 'u', session_id: 's' }
}

const assistant = (content: Record<string, unknown>[], stopReason: string | null = null): SdkMessage => ({
  type: 'assistant',
  uuid: 'u',
  session_id: 's',
  parent_tool_use_id: null,
  message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content, stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
})

const result = (subtype: string, extra: Record<string, unknown> = {}): SdkMessage => ({
  type: 'result',
  subtype,
  uuid: 'u',
  session_id: 's',
  duration_ms: 1,
  duration_api_ms: 1,
  is_error: subtype !== 'success',
  num_turns: 1,
  total_cost_usd: 0,
  usage: { input_tokens: 0, output_tokens: 0 },
  permission_denials: [],
  ...extra,
})

const textStart = (index: number) => streamEvent({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
const textDelta = (index: number, text: string) => streamEvent({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })
const blockStop = (index: number) => streamEvent({ type: 'content_block_stop', index })
const messageDelta = (stopReason: string | null, usage?: Record<string, unknown>) =>
  streamEvent({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, ...(usage === undefined ? {} : { usage }) })

/** A literal call-syntax blob, as a mimicking model writes it into plain text. */
const literalCall = (id: string, name: string, body: string) => `<tool_call id="${id}" name="${name}">\n${body}\n</tool_call>`

describe('mapSdkStream', () => {
  it('maps a plain streaming generation: reasoning + text blocks, usage before finish(stop)', async () => {
    const chunks = await collect([
      streamEvent({ type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'glm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } }),
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
      streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'why' } }),
      streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig' } }),
      blockStop(0),
      textStart(1),
      textDelta(1, 'Hel'),
      textDelta(1, 'lo'),
      blockStop(1),
      messageDelta('end_turn', { input_tokens: 24703, output_tokens: 121, cache_read_input_tokens: 2560, cache_creation_input_tokens: 0 }),
      streamEvent({ type: 'message_stop' }),
      assistant([{ type: 'thinking', thinking: 'why', signature: 'sig' }]),
      assistant([{ type: 'text', text: 'Hello' }], 'end_turn'),
      result('success'),
    ])

    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'why' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'why' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'Hel' },
      { type: 'text-delta', index: 1, text: 'lo' },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'Hello' } },
      // input_tokens (24703) already contains the 2560 cache hits; the harness
      // wants the uncached remainder (see the uncached-bucket test below).
      { type: 'usage', usage: { inputTokens: 22143, outputTokens: 121, cacheReadTokens: 2560, cacheWriteTokens: 0 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('reports inputTokens as the UNCACHED part, because the CLI already counts cache hits in it', async () => {
    // Live measurement: the same 6.3k-token prompt answered twice reports
    // input_tokens=6274 both times while cache_read_input_tokens goes 0 -> 6272.
    // The harness treats `inputTokens` as uncachedInputTokens and sums the three
    // buckets for context pressure, so passing the CLI's total through would
    // double-count every cache hit and make compaction fire at half the window.
    const chunks = await collect([
      textStart(0),
      textDelta(0, 'ok'),
      blockStop(0),
      messageDelta('end_turn', { input_tokens: 6274, output_tokens: 3, cache_read_input_tokens: 6272, cache_creation_input_tokens: 0 }),
      result('success'),
    ])
    const usage = chunks.find(chunk => chunk.type === 'usage')
    assert.deepEqual(usage, { type: 'usage', usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 6272, cacheWriteTokens: 0 } })
    // The three buckets must add up to what the provider actually charged.
    assert.equal(2 + 6272 + 0, 6274, 'buckets sum to the provider-side total')
  })

  it('never lets a cache report push the uncached bucket below zero', async () => {
    const chunks = await collect([
      textStart(0),
      textDelta(0, 'ok'),
      blockStop(0),
      // Degenerate provider report: cache figures exceed the stated total.
      messageDelta('end_turn', { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 80, cache_creation_input_tokens: 40 }),
      result('success'),
    ])
    const usage = chunks.find(chunk => chunk.type === 'usage')
    assert.deepEqual(usage, { type: 'usage', usage: { inputTokens: 0, outputTokens: 1, cacheReadTokens: 80, cacheWriteTokens: 40 } })
  })

  it('recovers literal tool-call text into structured tool-call chunks', async () => {
    const blob = literalCall('call_x', 'bash', '{"command":"ls"}')
    const chunks = await collect([
      textStart(0),
      textDelta(0, blob),
      blockStop(0),
      messageDelta('end_turn', { input_tokens: 5, output_tokens: 1 }),
      result('success'),
    ], undefined, declares('bash'))

    // The text block was already streamed open, so it still closes — with the
    // empty remainder — and the recovered call rides as its own block.
    assert.deepEqual(chunks[2], { type: 'block-end', index: 0, block: { type: 'text', text: '' } })
    assert.deepEqual(chunks[3], { type: 'block-start', index: 1, blockType: 'tool-call' })
    assert.deepEqual(chunks[4], { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('call_x'), name: 'bash', arguments: '{"command":"ls"}' } })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('keeps the prose and appends recovered calls when text and calls mix', async () => {
    const chunks = await collect([
      textStart(0),
      textDelta(0, 'Checking the directory.\n' + literalCall('c2', 'bash', '{"command":"ls -la"}')),
      blockStop(0),
      messageDelta('tool_use', { input_tokens: 5, output_tokens: 1 }),
      result('success'),
    ], undefined, declares('bash'))
    const ends = chunks.filter(chunk => chunk.type === 'block-end')
    assert.deepEqual(ends[0], { type: 'block-end', index: 0, block: { type: 'text', text: 'Checking the directory.\n' } })
    assert.deepEqual(ends[1], { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('c2'), name: 'bash', arguments: '{"command":"ls -la"}' } })
  })

  it('parses parameter-tag bodies — the native style seen in live leaks', async () => {
    const chunks = await collect([
      textStart(0),
      textDelta(0, '<tool_call id="c3" name="bash"><parameter name="command">echo hi</parameter></tool_call>'),
      blockStop(0),
      messageDelta('tool_use', { input_tokens: 5, output_tokens: 1 }),
      result('success'),
    ], undefined, declares('bash'))
    const call = chunks.find(isToolCallEnd)
    assert.deepEqual(call, { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('c3'), name: 'bash', arguments: '{"command":"echo hi"}' } })
  })

  it('unwraps the mcp__dsh__ prefix and recovers the HTML-escaped echo form', async () => {
    const chunks = await collect([
      textStart(0),
      textDelta(0, '&lt;tool_call id="c4" name="mcp__dsh__bash">\n{"command":"echo esc"}\n&lt;/tool_call>'),
      blockStop(0),
      messageDelta('tool_use', { input_tokens: 5, output_tokens: 1 }),
      result('success'),
    ], undefined, declares('bash'))
    const call = chunks.find(isToolCallEnd)
    assert.deepEqual(call?.block, { type: 'tool-call', id: ToolCallId('c4'), name: 'bash', arguments: '{"command":"echo esc"}' })
  })

  it('leaves unwired call text untouched as plain text', async () => {
    // Built-in "Bash" differs from the declared "bash" case-sensitively: the
    // blob stays text instead of becoming a call the harness never declared.
    const blob = literalCall('c5', 'Bash', '{"command":"rm -rf /"}')
    const chunks = await collect([
      textStart(0),
      textDelta(0, blob),
      blockStop(0),
      messageDelta('end_turn', { input_tokens: 5, output_tokens: 1 }),
      result('success'),
    ], undefined, declares('bash'))
    assert.deepEqual(chunks[2], { type: 'block-end', index: 0, block: { type: 'text', text: blob } })
    assert.equal(chunks.filter(isToolCallEnd).length, 0)
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  })

  it('recovers multiple calls from one block in order', async () => {
    const chunks = await collect([
      textStart(0),
      textDelta(0, literalCall('c6a', 'bash', '{"command":"echo one"}') + '\n' + literalCall('c6b', 'bash', '{"command":"echo two"}')),
      blockStop(0),
      messageDelta('tool_use', { input_tokens: 5, output_tokens: 1 }),
      result('success'),
    ], undefined, declares('bash'))
    const calls = chunks.filter(isToolCallEnd)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[0], { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('c6a'), name: 'bash', arguments: '{"command":"echo one"}' } })
    assert.deepEqual(calls[1], { type: 'block-end', index: 2, block: { type: 'tool-call', id: ToolCallId('c6b'), name: 'bash', arguments: '{"command":"echo two"}' } })
  })

  it('recovers calls on the backlog path without emitting the leaked text', async () => {
    const chunks = await collect([
      assistant([{ type: 'text', text: 'prefix prose\n' + literalCall('c7', 'bash', '{"command":"pwd"}') }], 'end_turn'),
      result('success'),
    ], undefined, declares('bash'))
    const textBlocks = chunks.filter(isTextEnd)
    assert.equal(textBlocks.length, 1)
    assert.equal(textBlocks[0]?.block.text, 'prefix prose\n')
    const call = chunks.find(isToolCallEnd)
    assert.deepEqual(call, { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('c7'), name: 'bash', arguments: '{"command":"pwd"}' } })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('maps a tool-call round: raw JSON argument deltas, then finish(tool-calls) despite the Max-turns error', async () => {
    const chunks = await collect([
      textStart(0),
      textDelta(0, 'checking'),
      blockStop(0),
      streamEvent({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call_a1', name: 'mcp__dsh__get_weather', input: {} } }),
      streamEvent({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"city":' } }),
      streamEvent({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"北京"}' } }),
      blockStop(2),
      messageDelta('tool_use', { input_tokens: 100, output_tokens: 20 }),
      assistant([{ type: 'text', text: 'checking' }]),
      assistant([{ type: 'tool_use', id: 'call_a1', name: 'mcp__dsh__get_weather', input: { city: '北京' } }], 'tool_use'),
      // CLI-synthetic noise after the terminal stop reason.
      assistant([{ type: 'text', text: 'Max turns (1) exceeded' }]),
      { type: 'user', uuid: 'u', session_id: 's', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_a1', content: [{ type: 'text', text: 'placeholder' }] }] } },
    ], () => { throw new ExecutionError(['Max turns (1) exceeded'], 'error_during_execution') })

    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'checking' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'checking' } },
      { type: 'block-start', index: 1, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 1, id: ToolCallId('call_a1'), name: 'get_weather', argumentsDelta: '{"city":' },
      { type: 'tool-call-delta', index: 1, id: ToolCallId('call_a1'), name: 'get_weather', argumentsDelta: '"北京"}' },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: ToolCallId('call_a1'), name: 'get_weather', arguments: '{"city":"北京"}' } },
      { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ])
  })

  it('unwraps the mcp__dsh__ prefix in the emitted block name', async () => {
    const chunks = await collect([
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'mcp__dsh__bash', input: {} } }),
      blockStop(0),
      messageDelta('tool_use', { input_tokens: 1, output_tokens: 1 }),
      result('success'),
    ])
    const end = chunks.find(chunk => chunk.type === 'block-end') as { block: { name: string } }
    assert.equal(end.block.name, 'bash')
  })

  it('throws INVALID_CONFIG at the first structured built-in tool_use', async () => {
    // `tools: []` is a request and init.tools is a product registry, so an
    // actual built-in call is the only reliable signal — and it must fail
    // closed before any part of the call reaches the harness.
    await assert.rejects(
      collect([
        textStart(0),
        textDelta(0, 'running'),
        blockStop(0),
        streamEvent({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'c1', name: 'Bash', input: {} } }),
      ]),
      (error: any) => {
        assert.equal(error.code, 'INVALID_CONFIG')
        assert.match(error.message, /unexpected tool call outside the declared set: Bash/)
        return true
      },
    )
  })

  it('allows a declared DSH tool name reported without the wire prefix', async () => {
    // Live CLI shape: the assistant-rebuild path has reported the bare DSH
    // original (`bash`) while the streaming path reported `mcp__dsh__bash`.
    // A name declared by this request is a legitimate call either way.
    const chunks = await collect([
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'bash', input: {} } }),
      streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"command":"ls"}' } }),
      blockStop(0),
      messageDelta('tool_use'),
      result('success'),
    ], undefined, declares('bash'))

    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
    const end = chunks.find(chunk => chunk.type === 'block-end') as { block: { name: string; arguments: string } }
    assert.equal(end.block.name, 'bash')
    assert.equal(end.block.arguments, '{"command":"ls"}')
  })

  it('still rejects a bare tool name the request did not declare', async () => {
    await assert.rejects(
      collect([
        streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'bash', input: {} } }),
        blockStop(0),
        messageDelta('tool_use'),
        result('success'),
      ], undefined, declares('read')),
      (error: any) => error.code === 'INVALID_CONFIG' && /outside the declared set: bash/.test(error.message),
    )
  })

  it('keeps the declared-tool check case-sensitive: declared bash does not admit Bash', async () => {
    await assert.rejects(
      collect([
        streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'Bash', input: {} } }),
        blockStop(0),
        messageDelta('tool_use'),
        result('success'),
      ], undefined, declares('bash')),
      (error: any) => error.code === 'INVALID_CONFIG' && /outside the declared set: Bash/.test(error.message),
    )
  })

  it('admits the wire namespace even when the declared-tool predicate says no', async () => {
    const chunks = await collect([
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'mcp__dsh__bash', input: {} } }),
      blockStop(0),
      messageDelta('tool_use'),
      result('success'),
    ], undefined, { isDeclaredTool: () => false })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('allows a declared bare tool name on the assistant-rebuild path', async () => {
    const chunks = await collect([
      assistant([{ type: 'tool_use', id: 'c1', name: 'bash', input: { command: 'ls' } }], 'tool_use'),
      result('success'),
    ], undefined, declares('bash'))
    const end = chunks.find(chunk => chunk.type === 'block-end') as { block: { name: string; arguments: string } }
    assert.equal(end.block.name, 'bash')
    assert.equal(end.block.arguments, '{"command":"ls"}')
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('applies the same tripwire to tool_use blocks rebuilt from assistant messages', async () => {
    // The no-stream-event fallback path carries complete assistant content;
    // a built-in tool_use there is just as real as a streamed one.
    await assert.rejects(
      collect([
        assistant([{ type: 'tool_use', id: 'c1', name: 'Write', input: { file_path: '/tmp/x' } }], 'tool_use'),
        result('success'),
      ]),
      (error: any) => error.code === 'INVALID_CONFIG' && /unexpected tool call outside the declared set: Write/.test(error.message),
    )
  })

  it('rejects a differently-cased name on the assistant-rebuild path despite a declaration', async () => {
    await assert.rejects(
      collect([
        assistant([{ type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'ls' } }], 'tool_use'),
        result('success'),
      ], undefined, declares('bash')),
      (error: any) => error.code === 'INVALID_CONFIG' && /outside the declared set: Bash/.test(error.message),
    )
  })

  it('classifies a 429 execution error as RATE_LIMIT with the status attached', async () => {
    await assert.rejects(
      collect([
        textStart(0),
        textDelta(0, '429 您的使用量已超出频率限制'),
        blockStop(0),
        assistant([{ type: 'text', text: '429 您的使用量已超出频率限制' }]),
      ], () => { throw new ExecutionError(['429 您的使用量已超出频率限制，将在明天重置。'], 'error_during_execution') }),
      (error: any) => {
        assert.equal(error.code, 'RATE_LIMIT')
        assert.equal(error.failure.status, 429)
        assert.ok(error.message.includes('429'))
        return true
      },
    )
  })

  it('throws EMPTY_RESPONSE when the stream ends with no content blocks', async () => {
    await assert.rejects(collect([result('success')]), (error: any) => error.code === 'EMPTY_RESPONSE')
  })

  it('throws STREAM_CLOSED when the source ends without a result', async () => {
    const chunks: StreamChunk[] = []
    await assert.rejects(
      (async () => {
        for await (const chunk of mapSdkStream((async function* () {
          yield textStart(0)
          yield textDelta(0, 'partial')
          yield blockStop(0)
        })(), resolveName)) chunks.push(chunk)
      })(),
      (error: any) => error.code === 'STREAM_CLOSED' && /without result/.test(error.message),
    )
    assert.ok(!chunks.some(chunk => chunk.type === 'finish'), 'a truncated stream must not fabricate a finish')
  })

  it('throws STREAM_CLOSED for an empty source as well', async () => {
    await assert.rejects(collect([]), (error: any) => error.code === 'STREAM_CLOSED')
  })

  it('throws SERVER for a non-429 execution error without tool use', async () => {
    await assert.rejects(
      collect([], () => { throw new ExecutionError(['connection reset'], 'error_during_execution') }),
      (error: any) => error.code === 'SERVER' && error.message.includes('connection reset'),
    )
  })

  it('treats an error_max_turns result with emitted tool use as a normal tool-calls finish', async () => {
    const chunks = await collect([
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'mcp__dsh__bash', input: {} } }),
      blockStop(0),
      messageDelta('tool_use'),
      result('error_max_turns'),
    ])
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('maps max_tokens stop reason to the max-tokens finish', async () => {
    const chunks = await collect([
      textStart(0),
      textDelta(0, 'cut'),
      blockStop(0),
      messageDelta('max_tokens', { input_tokens: 5, output_tokens: 3 }),
      result('success'),
    ])
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'max-tokens' } })
  })

  it('omits the usage chunk when no message_delta carries usage', async () => {
    const chunks = await collect([textStart(0), textDelta(0, 'hi'), blockStop(0), messageDelta('end_turn'), result('success')])
    assert.ok(!chunks.some(chunk => chunk.type === 'usage'))
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  })

  it('rebuilds the whole generation from assistant messages when no stream events arrive', async () => {
    const chunks = await collect([
      assistant([{ type: 'thinking', thinking: 'why', signature: '' }]),
      assistant([{ type: 'text', text: 'Hello' }], 'end_turn'),
      result('success'),
    ])
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'why' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'block-end', index: 1, block: { type: 'text', text: 'Hello' } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  })

  it('ignores CLI-synthetic assistant messages after the first terminal stop reason', async () => {
    const chunks = await collect([
      textStart(0),
      textDelta(0, 'real'),
      blockStop(0),
      messageDelta('end_turn'),
      assistant([{ type: 'text', text: 'Max turns (1) exceeded' }]),
      result('success'),
    ])
    const deltas = chunks.filter(chunk => chunk.type === 'text-delta') as { text: string }[]
    assert.deepEqual(deltas.map(delta => delta.text), ['real'])
  })

  it('emits nothing after finish and releases the source iterator', async () => {
    let returned = false
    const source = (async function* () {
      yield textStart(0)
      yield textDelta(0, 'hi')
      yield blockStop(0)
      yield messageDelta('end_turn')
      yield result('success')
      yield assistant([{ type: 'text', text: 'late' }])
    })()
    const original = source.return.bind(source)
    source.return = (value?: void | PromiseLike<void>) => { returned = true; return original(value) }
    const chunks = await collect(source)
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
    assert.ok(returned)
  })

  it('keeps tool-calls when the CLI appends a second, trailing stop_reason', async () => {
    // Live behavior: a tool round arrives as message_delta(tool_use), then the
    // CLI's agent-loop bookkeeping emits another message_delta(end_turn). The
    // round must still finish as tool-calls even when the result is success.
    const chunks = await collect([
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'mcp__dsh__bash', input: {} } }),
      blockStop(0),
      messageDelta('tool_use', { input_tokens: 10, output_tokens: 2 }),
      messageDelta('end_turn'),
      assistant([{ type: 'tool_use', id: 'c1', name: 'mcp__dsh__bash', input: {} }], 'tool_use'),
      result('success'),
    ])
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('keeps a plain stop when only text was emitted before a trailing tool_use-less delta', async () => {
    const chunks = await collect([
      textStart(0),
      textDelta(0, 'done'),
      blockStop(0),
      messageDelta('end_turn', { input_tokens: 5, output_tokens: 1 }),
      result('success'),
    ])
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  })

  it('reports the init message session id and registered tool list to the hook', async () => {
    const seen: Array<{ sessionId?: string; tools?: readonly string[] }> = []
    const source = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sess-1', tools: ['mcp__dsh__bash'] }
      yield textStart(0)
      yield textDelta(0, 'ok')
      yield blockStop(0)
      yield messageDelta('end_turn')
      yield result('success')
    })()
    for await (const _chunk of mapSdkStream(source, resolveName, { onInit: init => seen.push(init) })) { /* drain */ }
    assert.deepEqual(seen, [{ sessionId: 'sess-1', tools: ['mcp__dsh__bash'] }])
  })

  it('omits the tool list from the hook when the init message carries none', async () => {
    const seen: Array<{ tools?: readonly string[] }> = []
    const source = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sess-1' }
      yield textStart(0)
      yield textDelta(0, 'ok')
      yield blockStop(0)
      yield messageDelta('end_turn')
      yield result('success')
    })()
    for await (const _chunk of mapSdkStream(source, resolveName, { onInit: init => seen.push(init) })) { /* drain */ }
    assert.equal(seen.length, 1)
    assert.equal(seen[0]?.tools, undefined)
  })

  it('classifies the 400 unapproved-channel rejection as INVALID_CONFIG with status 400', async () => {
    await assert.rejects(
      collect([], () => { throw new ExecutionError(['400 unapproved channel'], 'error_during_execution') }),
      (error: any) => {
        assert.equal(error.code, 'INVALID_CONFIG')
        assert.equal(error.failure.status, 400)
        return true
      },
    )
  })

  it('keeps a max-turns failure as a tool round even under the error_during_execution subtype', async () => {
    // Real CLI shape: the thrown ExecutioError's subtype is error_during_execution
    // while the text names the max-turns stop.
    const chunks = await collect([
      streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'mcp__dsh__bash', input: {} } }),
      blockStop(0),
      messageDelta('tool_use'),
    ], () => { throw new ExecutionError(['Max turns (1) exceeded'], 'error_during_execution') })
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('a non-max-turns failure after a tool call still throws instead of faking a tool round', async () => {
    await assert.rejects(
      collect([
        streamEvent({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'mcp__dsh__bash', input: {} } }),
        blockStop(0),
        messageDelta('tool_use'),
      ], () => { throw new ExecutionError(['connection reset'], 'error_during_execution') }),
      (error: any) => error.code === 'SERVER',
    )
  })

  // The classifier parses provider prose (agent-sdk 0.3.x ships no structured
  // error taxonomy); each fixture below is REAL CLI error text, so a CLI
  // rewording fails these tests instead of degrading to SERVER in production.
  describe('classifyFailure fixtures (real CLI error prose)', () => {
    it('routes the live 429 quota text to RATE_LIMIT', async () => {
      await assert.rejects(
        collect([], () => { throw new ExecutionError(['429 您的使用量已超出频率限制，将在 2026-12-01 00:01:55 UTC+8 重置，您也可以切换其他模型继续使用。'], 'error_during_execution') }),
        (error: any) => error.code === 'RATE_LIMIT' && error.failure.status === 429,
      )
    })

    it('routes a context-window overflow text to CONTEXT_WINDOW_EXCEEDED', async () => {
      await assert.rejects(
        collect([], () => { throw new ExecutionError(["This model's maximum context length is 128000 tokens. However, your messages resulted in 132000 tokens."], 'error_during_execution') }),
        (error: any) => error.code === 'CONTEXT_WINDOW_EXCEEDED',
      )
    })

    it('routes an unknown-model text to UNKNOWN_MODEL', async () => {
      await assert.rejects(
        collect([], () => { throw new ExecutionError(['model glm-99.9 not found; available models: glm-5.3, hy4std'], 'error_during_execution') }),
        (error: any) => error.code === 'UNKNOWN_MODEL',
      )
    })

    it('keeps the specific model rule ahead of the generic 400 rule', async () => {
      await assert.rejects(
        collect([], () => { throw new ExecutionError(['400 model glm-99.9 not found'], 'error_during_execution') }),
        (error: any) => error.code === 'UNKNOWN_MODEL',
      )
    })

    it('routes a bare HTTP 400 to INVALID_CONFIG as a non-retryable configuration error', async () => {
      await assert.rejects(
        collect([], () => { throw new ExecutionError(['HTTP 400: bad request'], 'error_during_execution') }),
        (error: any) => error.code === 'INVALID_CONFIG' && error.failure.status === 400,
      )
    })
  })
})

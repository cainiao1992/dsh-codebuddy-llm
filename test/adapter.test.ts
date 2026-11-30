/**
 * Adapter behavior tests with a scripted V2 session source.
 *
 * These cover the paths the pure-function tests cannot reach: the session
 * strategy (create vs resume), the resume degradation (a stale CLI session
 * must retry statelessly exactly once, and only before anything was emitted),
 * request-construction errors that must NOT retry, the replay-state
 * publication on a stop finish, the tool-name collision guard, the init
 * registry diagnostics (which must never abort a generation), the runtime
 * built-in tool tripwire, and the V2 SessionOptions contract. Every stream
 * fixture mirrors shapes observed in live CLI runs.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ExecutionError } from '@tencent-ai/agent-sdk'
import { LlmError, MessageId, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'

import { CodeBuddyLlmAdapter } from '../src/adapter.ts'
import type { AdapterDeps, SessionSource } from '../src/adapter.ts'
import type { SdkMessage, SdkSessionOptions, SessionLike } from '../src/sdk-compat.ts'

const CONFIG = () => ({
  env: {},
  authMethod: 'env' as const,
})

let seq = 0
const user = (text: string): RequestMessage => ({
  role: 'user',
  source: { kind: 'user' },
  id: MessageId(`u-${seq++}`),
  content: [{ type: 'text', text }],
})

const assistantWith = (text: string, replayState: { response: Record<string, unknown> }): RequestMessage => ({
  role: 'assistant',
  source: { kind: 'model', provider: 'codebuddy', model: 'm', replayState },
  id: MessageId(`a-${seq++}`),
  content: [{ type: 'text', text }],
})

const systemMsg = (text: string): RequestMessage => ({
  role: 'system',
  source: { kind: 'system-prompt' },
  id: MessageId(`s-${seq++}`),
  content: [{ type: 'text', text }],
})

interface FakeSession extends SessionLike {
  calls: string[]
  sent: string[]
}

/** A scripted V2 session: records calls, plays one history replay, then answers. */
function fakeSession(opts: {
  sessionId: string
  answer?: SdkMessage[]
  /** Throw `failWith` right before yielding answer[`failAfter`]. */
  failAfter?: number
  failWith?: unknown
  pendingHistory?: boolean
  history?: SdkMessage[]
}): FakeSession {
  const calls: string[] = []
  const sent: string[] = []
  let pending = opts.pendingHistory ?? false
  return {
    sessionId: opts.sessionId,
    calls,
    sent,
    hasPendingHistory() { return pending },
    async send(message: string) {
      calls.push('send')
      sent.push(message)
      pending = false
    },
    async *stream() {
      calls.push('stream')
      if (pending) {
        for (const message of opts.history ?? []) yield message
        pending = false
        return
      }
      const answer = opts.answer ?? []
      for (let index = 0; index < answer.length; index += 1) {
        if (opts.failAfter === index && opts.failWith !== undefined) throw opts.failWith
        const message = answer[index]
        if (message !== undefined) yield message
      }
      if (opts.failAfter !== undefined && opts.failWith !== undefined && opts.failAfter >= answer.length) {
        throw opts.failWith
      }
    },
    async interrupt() { calls.push('interrupt') },
    close() { calls.push('close') },
  }
}

interface FakeSource extends SessionSource {
  created: Array<{ mode: 'create' | 'resume'; id?: string; options: SdkSessionOptions; session: FakeSession }>
}

/** A source that hands back scripted sessions in creation order. */
function fakeSource(sessions: FakeSession[]): FakeSource {
  const created: FakeSource['created'] = []
  let next = 0
  const take = (mode: 'create' | 'resume', id: string | undefined, options: SdkSessionOptions): SessionLike => {
    const session = sessions[next]
    if (session === undefined) throw new Error('the adapter opened more CLI sessions than the test scripted')
    next += 1
    created.push({ mode, ...(id === undefined ? {} : { id }), options, session })
    return session
  }
  return {
    created,
    create(options) { return take('create', undefined, options) },
    resume(id, options) { return take('resume', id, options) },
  }
}

const init = (sessionId: string, tools?: readonly string[]) => ({
  type: 'system',
  subtype: 'init',
  session_id: sessionId,
  ...(tools === undefined ? {} : { tools }),
})

/** One complete plain-text answer; `tools: undefined` omits the init tool list. */
const textRound = (sessionId: string, text = 'hi', tools: readonly string[] | undefined = []) => [
  init(sessionId, tools),
  { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } },
  { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
  { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: 'result', subtype: 'success' },
]

/** A plain-text answer whose init message omits the tool list entirely. */
const textRoundWithoutTools = (sessionId: string, text = 'hi') => [
  { type: 'system', subtype: 'init', session_id: sessionId },
  ...textRound(sessionId, text).slice(1),
]

const catalogDeps = (rawCatalog: AdapterDeps['rawCatalog']): AdapterDeps => ({
  rawCatalog,
  catalogRows: async () => [],
})

const adapterWith = (source: SessionSource, deps: AdapterDeps = {}): CodeBuddyLlmAdapter =>
  new CodeBuddyLlmAdapter(CONFIG, undefined, { sessionSource: source, ...deps })

const envOf = (created: FakeSource['created'][number]): Record<string, string | undefined> =>
  created.options.env as Record<string, string | undefined>

async function collect(adapter: CodeBuddyLlmAdapter, options: GenerateOptions): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

describe('CodeBuddyLlmAdapter (scripted V2 sessions)', () => {
  it('a fresh request runs stateless and publishes a resumable state on stop', async () => {
    const source = fakeSource([fakeSession({ sessionId: 'sess-1', answer: textRound('sess-1') })])
    const adapter = adapterWith(source)

    const chunks = await collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('hello')], tools: [] })
    const finish = chunks.at(-1) as { reason: { kind: string }; replayState?: { response: Record<string, unknown> } }

    assert.equal(finish.reason.kind, 'stop')
    assert.equal(source.created.length, 1)
    assert.equal(source.created[0]?.mode, 'create')
    assert.match(source.created[0]?.session.sent[0] ?? '', /hello/)
    assert.equal(finish.replayState?.response.cliSessionId, 'sess-1')
    assert.equal((finish.replayState?.response.fingerprints as string[]).length, 1)
    assert.equal(finish.replayState?.response.model, 'm')
    assert.equal(source.created[0]?.options.persistSession, true)
    assert.ok(source.created[0]?.session.calls.includes('close'))
  })

  it('a natural continuation resumes with only the increment, and survives a stale session', async () => {
    // Round 1: full, publishes state.
    const first = fakeSource([fakeSession({ sessionId: 'sess-1', answer: textRound('sess-1') })])
    const adapter1 = adapterWith(first)
    const round1Messages = [user('first')]
    const chunks1 = await collect(adapter1, { provider: 'codebuddy', model: 'm', messages: round1Messages, tools: [] })
    const state = (chunks1.at(-1) as { replayState?: { response: Record<string, unknown> } }).replayState!
    assert.notEqual(state.response.cliSessionId, undefined)

    // Round 2: the history carries the state; the CLI session is STALE — the
    // resume attempt fails before emitting anything, then the stateless retry.
    const warns: string[] = []
    const stale = fakeSession({
      sessionId: 'sess-1',
      answer: [init('sess-1', [])],
      failAfter: 1,
      failWith: new ExecutionError(['No conversation found with session ID sess-1'], 'error_during_execution'),
    })
    const second = fakeSource([stale, fakeSession({ sessionId: 'sess-2', answer: textRound('sess-2') })])
    const adapter2 = new CodeBuddyLlmAdapter(CONFIG, { warn: format => warns.push(String(format)) }, { sessionSource: second })

    const round2Messages = [...round1Messages, assistantWith('hi', state), user('again')]
    const chunks2 = await collect(adapter2, { provider: 'codebuddy', model: 'm', messages: round2Messages, tools: [] })

    assert.equal(second.created.length, 2, 'resume attempt + stateless retry')
    assert.equal(second.created[0]?.mode, 'resume', 'first attempt resumes')
    assert.equal(second.created[1]?.mode, 'create', 'second attempt is stateless')
    assert.equal(second.created[0]?.session.sent[0], 'again', 'the increment starts at the new user turn')
    assert.ok((second.created[0]?.session.sent[0] ?? '').length < (second.created[1]?.session.sent[0] ?? '').length,
      'resume prompt is the increment, the retry is full')
    assert.equal((chunks2.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
    assert.equal(warns.length, 1, 'degradation warns once')
  })

  it('a continuation never re-sends the previous assistant reply', async () => {
    // Round 1: full request, the reply ANSWER-1 is published with the state.
    const first = fakeSource([fakeSession({ sessionId: 'sess-1', answer: textRound('sess-1', 'ANSWER-1') })])
    const adapter1 = adapterWith(first)
    const round1Messages = [user('first')]
    const chunks1 = await collect(adapter1, { provider: 'codebuddy', model: 'm', messages: round1Messages, tools: [] })
    const state = (chunks1.at(-1) as { replayState?: { response: Record<string, unknown> } }).replayState!

    // Round 2 resumes: the CLI transcript already holds ANSWER-1, so the
    // increment must start at the new user turn, not at the assistant.
    const resumed = fakeSession({ sessionId: 'sess-1', pendingHistory: true, history: [init('sess-1', [])], answer: textRound('sess-1', 'ANSWER-2') })
    const adapter2 = adapterWith(fakeSource([resumed]))
    const round2Messages = [...round1Messages, assistantWith('ANSWER-1', state), user('again')]
    await collect(adapter2, { provider: 'codebuddy', model: 'm', messages: round2Messages, tools: [] })

    assert.equal(resumed.sent[0], 'again')
    assert.ok(!(resumed.sent[0] ?? '').includes('ANSWER-1'), 'the previous assistant text must not be re-sent')
    assert.ok(!(resumed.sent[0] ?? '').includes('<assistant>'), 'the increment starts at the new user turn')
  })

  it('resumes at the original array index when the history starts with a system message', async () => {
    // Regression: fingerprints skip system messages, so slicing the raw
    // history by fingerprint count re-sent the first user turn on resume.
    const first = fakeSource([fakeSession({ sessionId: 'sess-1', answer: textRound('sess-1', 'answer') })])
    const adapter1 = adapterWith(first)
    const round1Messages = [systemMsg('system prompt'), user('first')]
    const chunks1 = await collect(adapter1, { provider: 'codebuddy', model: 'm', messages: round1Messages, tools: [] })
    const state = (chunks1.at(-1) as { replayState?: { response: Record<string, unknown> } }).replayState!

    const resumed = fakeSession({ sessionId: 'sess-1', pendingHistory: true, history: [init('sess-1', [])], answer: textRound('sess-1', 'ok') })
    const source = fakeSource([resumed])
    const adapter = adapterWith(source)
    await collect(adapter, {
      provider: 'codebuddy', model: 'm',
      messages: [...round1Messages, assistantWith('answer', state), user('again')],
      tools: [],
    })

    assert.equal(source.created[0]?.mode, 'resume')
    const increment = resumed.sent[0] ?? ''
    assert.equal(increment, 'again', 'only the new user turn is re-sent')
  })

  it('does NOT replay from zero after any chunk was emitted', async () => {
    const first = fakeSource([fakeSession({ sessionId: 'sess-1', answer: textRound('sess-1', 'first answer') })])
    const adapter1 = adapterWith(first)
    const round1Messages = [user('first')]
    const chunks1 = await collect(adapter1, { provider: 'codebuddy', model: 'm', messages: round1Messages, tools: [] })
    const state = (chunks1.at(-1) as { replayState?: { response: Record<string, unknown> } }).replayState!

    // The resume emits a partial answer and THEN fails: the harness already
    // received text, so a full retry would duplicate it. The error must surface.
    const flaky = fakeSession({
      sessionId: 'sess-1',
      answer: [
        init('sess-1', []),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } } },
      ],
      failAfter: 3,
      failWith: new ExecutionError(['connection reset'], 'error_during_execution'),
    })
    const source = fakeSource([flaky])
    const adapter = adapterWith(source)

    const received: string[] = []
    await assert.rejects((async () => {
      for await (const chunk of adapter.stream({
        provider: 'codebuddy', model: 'm',
        messages: [...round1Messages, assistantWith('hi', state), user('again')],
        tools: [],
      })) {
        if (chunk.type === 'text-delta') received.push(chunk.text)
      }
    })(), (error: any) => error.code === 'SERVER')

    assert.deepEqual(received, ['partial'], 'exactly one copy of the emitted text')
    assert.equal(source.created.length, 1, 'no stateless replay after emission')
  })

  it('degrades a truncated resume (STREAM_CLOSED) to one stateless retry', async () => {
    const first = fakeSource([fakeSession({ sessionId: 'sess-1', answer: textRound('sess-1', 'first answer') })])
    const adapter1 = adapterWith(first)
    const round1Messages = [user('first')]
    const chunks1 = await collect(adapter1, { provider: 'codebuddy', model: 'm', messages: round1Messages, tools: [] })
    const state = (chunks1.at(-1) as { replayState?: { response: Record<string, unknown> } }).replayState!

    // The resumed CLI stream stops after init: no result, no finish.
    const truncated = fakeSession({ sessionId: 'sess-1', pendingHistory: true, history: [init('sess-1', [])], answer: [init('sess-1', [])] })
    const second = fakeSource([truncated, fakeSession({ sessionId: 'sess-2', answer: textRound('sess-2', 'ok') })])
    const warns: string[] = []
    const adapter2 = new CodeBuddyLlmAdapter(CONFIG, { warn: format => warns.push(String(format)) }, { sessionSource: second })
    const chunks = await collect(adapter2, {
      provider: 'codebuddy', model: 'm',
      messages: [...round1Messages, assistantWith('first answer', state), user('again')],
      tools: [],
    })

    assert.equal(second.created.length, 2, 'truncated resume + stateless retry')
    assert.equal(second.created[0]?.mode, 'resume')
    assert.equal(second.created[1]?.mode, 'create')
    assert.equal(warns.length, 1)
    assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
  })

  it('forwards maxTokens as the CLI output-ceiling env, clamped to the channel ceiling', async () => {
    const source = fakeSource([
      fakeSession({ sessionId: 'sess-mt1', answer: textRound('sess-mt1', 'ok') }),
      fakeSession({ sessionId: 'sess-mt2', answer: textRound('sess-mt2', 'ok') }),
    ])
    // Blank the inherited variable so the assertion does not depend on the host env.
    const adapter = new CodeBuddyLlmAdapter(
      () => ({ env: { CODEBUDDY_CODE_MAX_OUTPUT_TOKENS: '' }, authMethod: 'env' }),
      undefined,
      { sessionSource: source },
    )

    await collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('x')], tools: [], maxTokens: 2048 })
    await collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('y')], tools: [], maxTokens: 200_000 })

    assert.equal(source.created.length, 2)
    assert.equal(envOf(source.created[0]!).CODEBUDDY_CODE_MAX_OUTPUT_TOKENS, '2048')
    assert.equal(envOf(source.created[1]!).CODEBUDDY_CODE_MAX_OUTPUT_TOKENS, '100000')
  })

  it('keeps a smaller configured output ceiling when maxTokens asks for more', async () => {
    const source = fakeSource([fakeSession({ sessionId: 'sess-cap', answer: textRound('sess-cap', 'ok') })])
    const adapter = new CodeBuddyLlmAdapter(
      () => ({ env: { CODEBUDDY_CODE_MAX_OUTPUT_TOKENS: '1024' }, authMethod: 'env' }),
      undefined,
      { sessionSource: source },
    )

    await collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('x')], tools: [], maxTokens: 8192 })

    assert.equal(envOf(source.created[0]!).CODEBUDDY_CODE_MAX_OUTPUT_TOKENS, '1024')
  })

  it('ignores an invalid maxTokens and warns once per adapter', async () => {
    const source = fakeSource([
      fakeSession({ sessionId: 'sess-i1', answer: textRound('sess-i1', 'ok') }),
      fakeSession({ sessionId: 'sess-i2', answer: textRound('sess-i2', 'ok') }),
      fakeSession({ sessionId: 'sess-i3', answer: textRound('sess-i3', 'ok') }),
      fakeSession({ sessionId: 'sess-i4', answer: textRound('sess-i4', 'ok') }),
    ])
    const warns: string[] = []
    const adapter = new CodeBuddyLlmAdapter(CONFIG, { warn: format => warns.push(String(format)) }, { sessionSource: source })

    for (const maxTokens of [0, -1, Number.NaN, 1.5]) {
      await collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('x')], tools: [], maxTokens })
    }

    assert.equal(source.created.length, 4, 'every generation still runs')
    assert.equal(warns.length, 1, 'warned once for the whole adapter, not per generation')
    assert.match(warns[0] ?? '', /maxTokens/)
    for (const created of source.created) {
      assert.ok(!['0', '-1', 'NaN', '1.5'].includes(envOf(created).CODEBUDDY_CODE_MAX_OUTPUT_TOKENS ?? ''),
        'an invalid hint never reaches the CLI env')
    }
  })

  it('still rejects temperature and stop before spawning the CLI', async () => {
    const temperatureSource = fakeSource([])
    await assert.rejects(
      collect(adapterWith(temperatureSource), {
        provider: 'codebuddy', model: 'm', messages: [user('x')], tools: [], temperature: 0.5,
      }),
      (error: any) => error.code === 'UNSUPPORTED_OPTION' && /temperature/.test(error.message),
    )
    assert.equal(temperatureSource.created.length, 0)

    const stopSource = fakeSource([])
    await assert.rejects(
      collect(adapterWith(stopSource), {
        provider: 'codebuddy', model: 'm', messages: [user('x')], tools: [], stop: ['STOP'],
      }),
      (error: any) => error.code === 'UNSUPPORTED_OPTION' && /stop/.test(error.message),
    )
    assert.equal(stopSource.created.length, 0)
  })

  it('rejects an effort the CLI has no channel for instead of silently dropping it', async () => {
    const source = fakeSource([])
    const adapter = adapterWith(source)
    await assert.rejects(
      collect(adapter, {
        provider: 'codebuddy', model: 'm', messages: [user('x')], tools: [],
        reasoningEffort: ReasoningEffortId('turbo'),
      }),
      (error: any) => error.code === 'UNSUPPORTED_OPTION' && /turbo/.test(error.message),
    )
    assert.equal(source.created.length, 0)
  })

  it('a tool round finishes tool-calls without publishing a resumable state', async () => {
    const session = fakeSession({
      sessionId: 'sess-tool',
      answer: [
        init('sess-tool', ['mcp__dsh__bash']),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'mcp__dsh__bash', input: {} } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 5, output_tokens: 1 } } },
      ],
      failAfter: 4,
      failWith: new ExecutionError(['Max turns (1) exceeded'], 'error_during_execution'),
    })
    const adapter = adapterWith(fakeSource([session]))

    const chunks = await collect(adapter, {
      provider: 'codebuddy', model: 'm',
      messages: [user('ls')],
      tools: [{ name: 'bash', description: 'd', parameters: { type: 'object' } }],
    })
    const finish = chunks.at(-1) as { reason: { kind: string }; replayState?: unknown }
    assert.equal(finish.reason.kind, 'tool-calls')
    assert.equal(finish.replayState, undefined, 'tool rounds publish no state')
  })

  it('accepts a declared tool reported without the mcp__dsh__ prefix', async () => {
    // Live failure shape: the CLI rebuilt the block from the assistant message
    // and named it `bash`, the DSH original, so the namespace-only tripwire
    // rejected a legitimate call. The declared set must admit it.
    const session = fakeSession({
      sessionId: 'sess-bare',
      answer: [
        init('sess-bare', ['mcp__dsh__bash']),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'bash', input: {} } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 5, output_tokens: 1 } } },
      ],
      failAfter: 4,
      failWith: new ExecutionError(['Max turns (1) exceeded'], 'error_during_execution'),
    })
    const adapter = adapterWith(fakeSource([session]))

    const chunks = await collect(adapter, {
      provider: 'codebuddy', model: 'm',
      messages: [user('ls')],
      tools: [{ name: 'bash', description: 'd', parameters: { type: 'object' } }],
    })
    assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'tool-calls')
    const end = chunks.find(chunk => chunk.type === 'block-end') as { block: { name: string } }
    assert.equal(end.block.name, 'bash')
  })

  it('resolves a bare sanitized tool name back to the DSH original', async () => {
    // The third name form: dropping the wire prefix from `mcp__dsh__fs_read`
    // yields `fs_read`, which must map back to the declared `fs.read`.
    const session = fakeSession({
      sessionId: 'sess-sanitized',
      answer: [
        init('sess-sanitized', ['mcp__dsh__fs_read']),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'fs_read', input: {} } } },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 5, output_tokens: 1 } } },
      ],
      failAfter: 4,
      failWith: new ExecutionError(['Max turns (1) exceeded'], 'error_during_execution'),
    })
    const adapter = adapterWith(fakeSource([session]))
    const chunks = await collect(adapter, {
      provider: 'codebuddy', model: 'm',
      messages: [user('read')],
      tools: [{ name: 'fs.read', description: 'd', parameters: { type: 'object' } }],
    })
    const end = chunks.find(chunk => chunk.type === 'block-end') as { block: { name: string } }
    assert.equal(end.block.name, 'fs.read')
    assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'tool-calls')
  })

  it('rejects a bare built-in tool name even when lowercase tools are declared', async () => {
    const session = fakeSession({
      sessionId: 'sess-builtin',
      answer: [
        init('sess-builtin', ['Bash']),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'Bash', input: {} } } },
      ],
    })
    const adapter = adapterWith(fakeSource([session]))
    await assert.rejects(
      collect(adapter, {
        provider: 'codebuddy', model: 'm',
        messages: [user('x')],
        tools: [{ name: 'bash', description: 'd', parameters: { type: 'object' } }],
      }),
      (error: any) => error.code === 'INVALID_CONFIG' && /outside the declared set: Bash/.test(error.message),
    )
    assert.ok(session.calls.includes('close'), 'the CLI session must not outlive the failed generation')
  })

  it('treats init.tools as the product registry, not the enabled set', async () => {
    // Live CLI 2.187.0 observation: with tools: [], init.tools still lists all
    // 69 built-in product tools while the execution layer has none enabled.
    // The registry must not abort the generation.
    const registry = ['Agent', 'Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Task']
    const source = fakeSource([fakeSession({ sessionId: 's', answer: textRound('s', 'hi', registry) })])
    const adapter = adapterWith(source)
    const chunks = await collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('x')], tools: [] })
    assert.equal((chunks.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
    assert.ok(source.created[0]?.session.calls.includes('close'))
  })

  it('aborts with INVALID_CONFIG only when a built-in tool_use actually appears', async () => {
    const session = fakeSession({
      sessionId: 's',
      answer: [
        init('s', ['Bash']),
        { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'Bash', input: {} } } },
      ],
    })
    const source = fakeSource([session])
    const adapter = adapterWith(source)
    await assert.rejects(
      collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('x')], tools: [] }),
      (error: any) => error.code === 'INVALID_CONFIG' && /unexpected tool call outside the declared set: Bash/.test(error.message),
    )
    assert.ok(session.calls.includes('close'), 'the CLI session must not outlive the failed generation')
  })

  it('completes normally when the init message carries no tool list', async () => {
    const warns: string[] = []
    const source = fakeSource([
      fakeSession({ sessionId: 's1', answer: textRoundWithoutTools('s1') }),
      fakeSession({ sessionId: 's2', answer: textRoundWithoutTools('s2') }),
    ])
    const adapter = new CodeBuddyLlmAdapter(CONFIG, { warn: format => warns.push(String(format)) }, { sessionSource: source })
    const first = await collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('a')], tools: [] })
    const second = await collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('b')], tools: [] })
    assert.equal((first.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
    assert.equal((second.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
    assert.deepEqual(warns, [], 'the registry field is diagnostic and must not warn per generation')
  })

  it('builds the V2 SessionOptions contract from one harness generation', async () => {
    const source = fakeSource([
      fakeSession({ sessionId: 'sess-1', answer: textRound('sess-1') }),
      fakeSession({ sessionId: 'sess-2', answer: textRound('sess-2') }),
    ])
    const adapter = adapterWith(source)
    await collect(adapter, { provider: 'codebuddy', model: 'model-x', messages: [user('hello')], tools: [] })
    await collect(adapter, {
      provider: 'codebuddy', model: 'model-y', messages: [user('hello')], tools: [],
      reasoningEffort: ReasoningEffortId('off'),
    })

    const first = source.created[0]!.options
    assert.equal(first.model, 'model-x')
    assert.equal(first.maxTurns, 1)
    assert.equal(first.includePartialMessages, true)
    assert.equal(first.permissionMode, 'bypassPermissions')
    assert.equal(first.persistSession, true)
    assert.deepEqual(first.tools, [])
    assert.ok(Array.isArray(first.disallowedTools), 'the built-in denylist must ride SessionOptions')
    assert.ok(first.disallowedTools?.includes('Bash'))
    assert.ok(
      first.disallowedTools?.every(name => !name.startsWith('mcp__dsh__')),
      'a deny rule matching the harness MCP namespace would hide the harness tools',
    )
    assert.deepEqual(first.settingSources, [])
    assert.equal(first.systemPrompt, 'You are an AI agent powered by Agent Harness.')
    assert.equal(first.effort, undefined)
    assert.equal(first.thinking, undefined)
    assert.equal(first.mcpServers, undefined)
    assert.ok(typeof first.pathToCodebuddyCode === 'string' && first.pathToCodebuddyCode !== '')

    const second = source.created[1]!.options
    assert.deepEqual(second.thinking, { type: 'disabled' }, 'off rides thinking: disabled')
    assert.equal(second.effort, undefined)
  })

  it('passes an explicit effort through and shapes mcpServers as an SDK server', async () => {
    const source = fakeSource([fakeSession({ sessionId: 'sess-1', answer: textRound('sess-1', 'ok', ['mcp__dsh__bash']) })])
    const adapter = adapterWith(source)
    await collect(adapter, {
      provider: 'codebuddy', model: 'm', messages: [user('x')],
      tools: [{ name: 'bash', description: 'd', parameters: { type: 'object' } }],
      reasoningEffort: ReasoningEffortId('high'),
    })

    const options = source.created[0]!.options
    assert.equal(options.effort, 'high')
    const servers = options.mcpServers as Exclude<SdkSessionOptions['mcpServers'], string | undefined>
    const server = servers.dsh
    assert.equal(server?.type, 'sdk')
    assert.equal(server?.type === 'sdk' ? server.name : undefined, 'dsh')
    assert.ok(server?.type === 'sdk' && server.instance !== undefined)
  })

  it('an auxiliary (purpose) request never resumes and publishes no state', async () => {
    const first = fakeSource([fakeSession({ sessionId: 'sess-1', answer: textRound('sess-1', 'answer') })])
    const adapter1 = adapterWith(first)
    const round1Messages = [user('first')]
    const chunks1 = await collect(adapter1, { provider: 'codebuddy', model: 'm', messages: round1Messages, tools: [] })
    const state = (chunks1.at(-1) as { replayState?: { response: Record<string, unknown> } }).replayState!

    const source = fakeSource([fakeSession({ sessionId: 'sess-aux', answer: textRound('sess-aux', 'summary') })])
    const adapter = adapterWith(source)
    const options: GenerateOptions = {
      provider: 'codebuddy', model: 'm',
      messages: [...round1Messages, assistantWith('answer', state), user('summarize this')],
      tools: [],
      // dsh-llm 0.2.3 declares no purpose keys yet; a future producer widens it.
      // @ts-expect-error purpose is not part of the declared purpose map yet
      purpose: 'summarize',
    }
    const chunks = await collect(adapter, options)
    assert.equal(source.created[0]?.mode, 'create', 'auxiliary requests are always stateless')
    assert.equal((chunks.at(-1) as { replayState?: unknown }).replayState, undefined)
  })

  it('resolves each model with the window the CLI reports, and none for an unknown id', async () => {
    const rawCatalog = async () => [
      { id: 'wide', name: 'Wide', maxInputTokens: 1_000_000, maxOutputTokens: 131_072 },
      { id: 'narrow', name: 'Narrow', maxInputTokens: 128_000 },
      { id: 'high-only', name: 'High', reasoning: { supportedEfforts: ['high'], defaultEffort: 'high', canDisableThinking: false } },
      { id: 'full', name: 'Full', reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'max', canDisableThinking: true } },
      { id: 'no-window', name: 'No window' },
    ]
    const adapter = adapterWith(fakeSource([]), catalogDeps(rawCatalog))

    const wide = await adapter.resolveModel('codebuddy', 'wide')
    assert.equal(wide.context?.contextWindow, 1_000_000)
    assert.equal(wide.defaultMaxTokens, 131_072, 'the model owns its output ceiling and declares it')
    assert.equal((await adapter.resolveModel('codebuddy', 'narrow')).context?.contextWindow, 128_000)
    // A model the catalogue does not size stays UNDECLARED instead of inheriting
    // another model's budget: a wrong window silently truncates.
    assert.equal((await adapter.resolveModel('codebuddy', 'no-window')).context, undefined)
    assert.equal((await adapter.resolveModel('codebuddy', 'absent')).context, undefined)
  })

  it('refreshCatalog bypasses the TTL cache that describeCatalog serves', async () => {
    let probes = 0
    const rawCatalog = async () => [{ id: `m${++probes}`, name: `M${probes}` }]
    const adapter = adapterWith(fakeSource([]), catalogDeps(rawCatalog))

    assert.equal((await adapter.describeCatalog()).models[0]?.id, 'm1')
    assert.equal((await adapter.describeCatalog()).models[0]?.id, 'm1', 'the cached probe is reused')
    assert.equal((await adapter.refreshCatalog()).models[0]?.id, 'm2', 'refresh probes again')
    assert.equal(probes, 2)
  })

  it('declares reasoning efforts from the model itself, not a fixed ladder', async () => {
    const rawCatalog = async () => [
      { id: 'high-only', name: 'H', reasoning: { supportedEfforts: ['high'], defaultEffort: 'high', canDisableThinking: false } },
      { id: 'full', name: 'F', reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'max', canDisableThinking: true } },
    ]
    const adapter = adapterWith(fakeSource([]), catalogDeps(rawCatalog))

    const idsOf = (info: { reasoning?: { efforts: readonly { id: string }[]; defaultEffort?: string } }) =>
      info.reasoning!.efforts.map(effort => effort.id)

    // Only what the model advertises: 'high-only' must NOT offer off/low/max.
    const highOnly = await adapter.resolveModel('codebuddy', 'high-only')
    assert.deepEqual(idsOf(highOnly), ['high'])
    assert.equal(highOnly.reasoning!.defaultEffort, 'high')

    // off rides canDisableThinking; the advertised order stays weakest-first.
    const full = await adapter.resolveModel('codebuddy', 'full')
    assert.deepEqual(idsOf(full), ['off', 'low', 'high', 'max'])
    assert.equal(full.reasoning!.defaultEffort, 'max')

    // An absent catalogue entry keeps the conservative fixed set.
    const fallback = await adapter.resolveModel('codebuddy', 'unknown-model')
    assert.deepEqual(idsOf(fallback), ['off', 'low', 'medium', 'high'])
  })

  it('a model with an empty effort catalogue still declares selectable efforts', async () => {
    // Real CLI rosters carry models whose reasoning.supportedEfforts is [] and
    // canDisableThinking is absent. dsh-llm rejects an empty reasoning.efforts
    // with INVALID_MODEL_REASONING, and buildModelCatalog wraps the whole
    // provider in one Promise.all — one such model hides every CodeBuddy model
    // from the picker. The adapter must never emit an empty effort list.
    const rawCatalog = async () => [
      { id: 'no-efforts', name: 'A', reasoning: { supportedEfforts: [], defaultEffort: undefined, canDisableThinking: false } },
      { id: 'no-reasoning', name: 'B', reasoning: { supportedEfforts: [] } },
    ]
    const adapter = adapterWith(fakeSource([]), catalogDeps(rawCatalog))

    for (const id of ['no-efforts', 'no-reasoning']) {
      const info = await adapter.resolveModel('codebuddy', id)
      assert.ok(info.reasoning!.efforts.length > 0, `${id} must declare at least one effort`)
    }
  })

  it('exposes a retry policy for transient faults that never masks a 401 misconfiguration', () => {
    const adapter = adapterWith(fakeSource([]))
    const policy = adapter.providerRetryPolicy('codebuddy')
    assert.equal(policy?.mode, 'normal')
    // SERVER/RATE_LIMIT cover genuine transient faults. The gateway's
    // `400 unapproved channel` (CLI's wrapper of a 401 config error) is
    // classified INVALID_CONFIG and is not in this set, so backoff cannot
    // mask a misconfiguration.
    assert.ok(policy?.retryableCodes.includes('SERVER'))
    assert.ok(policy?.retryableCodes.includes('RATE_LIMIT'))
    assert.ok(policy?.retryableCodes.includes('STREAM_CLOSED'), 'a truncated stream is transient')
    assert.ok(!policy?.retryableCodes.includes('INVALID_CONFIG'))
    assert.equal(policy?.mode === 'normal' ? policy.maxRetries : undefined, 5)
    assert.ok((policy?.initialDelayMs ?? 0) >= 2_000)
  })

  it('rejects colliding tool names loudly instead of mis-routing calls', async () => {
    const source = fakeSource([])
    const adapter = adapterWith(source)
    await assert.rejects(
      collect(adapter, {
        provider: 'codebuddy', model: 'm',
        messages: [user('x')],
        tools: [
          { name: `${'a'.repeat(70)}1`, description: 'd', parameters: { type: 'object' } },
          { name: `${'a'.repeat(70)}2`, description: 'd', parameters: { type: 'object' } },
        ],
      }),
      (error: any) => error.code === 'INVALID_CONFIG' && /collide/.test(error.message),
    )
    assert.equal(source.created.length, 0, 'collision fails before spawning')
  })

  it('surfaces an LlmError from the stream mapper unchanged', async () => {
    const failing = fakeSession({
      sessionId: 's',
      answer: [init('s', []), { type: 'result', subtype: 'error_during_execution', errors: ['boom'] }],
    })
    const adapter = adapterWith(fakeSource([failing]))
    await assert.rejects(
      collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('x')], tools: [] }),
      (error: any) => error instanceof LlmError && error.code === 'SERVER' && /boom/.test(error.message),
    )
  })
})

/**
 * Adapter behavior tests with an injected fake SDK `query`.
 *
 * These cover the paths the pure-function tests cannot reach: the resume
 * degradation (a stale CLI session must retry statelessly exactly once),
 * request-construction errors must NOT retry, the replay-state publication on
 * a stop finish, and the tool-name collision guard. Every fake stream mirrors
 * shapes observed in live CLI runs.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ExecutionError } from '@tencent-ai/agent-sdk'
import { LlmError, MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'

import { CodeBuddyLlmAdapter } from '../src/adapter.ts'
import type { SdkQuery } from '../src/adapter.ts'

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
} as unknown as RequestMessage)

const assistantWith = (text: string, replayState: { response: Record<string, unknown> }): RequestMessage => ({
  role: 'assistant',
  source: { kind: 'model', provider: 'codebuddy', model: 'm', replayState },
  id: MessageId(`a-${seq++}`),
  content: [{ type: 'text', text }],
} as unknown as RequestMessage)

interface FakeCall { prompt: string; options: Record<string, unknown> }

/**
 * Build an SdkQuery-shaped fake. `respond` returns the message stream for one
 * CLI invocation; every call is recorded for assertions.
 */
function fakeQuery(respond: (call: FakeCall) => Array<Record<string, unknown>> | never): {
  query: SdkQuery
  calls: FakeCall[]
} {
  const calls: FakeCall[] = []
  const query = (input: { prompt: string; options?: Record<string, unknown> }) => {
    const call = { prompt: input.prompt, options: input.options ?? {} }
    calls.push(call)
    const output = respond(call)
    if (!Array.isArray(output)) throw output as never // a sync construction error
    return Object.assign((async function* () {
      for (const message of output) yield message
    })(), { supportedModels: async () => [] })
  }
  return { query: query as unknown as SdkQuery, calls }
}

const okRound = (sessionId: string) => [
  { type: 'system', subtype: 'init', session_id: sessionId },
  { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } } },
  { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
  { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: 'result', subtype: 'success' },
]

async function collect(adapter: CodeBuddyLlmAdapter, options: GenerateOptions): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

describe('CodeBuddyLlmAdapter (injected fake SDK)', () => {
  it('a fresh request runs stateless and publishes a resumable state on stop', async () => {
    const { query, calls } = fakeQuery(() => okRound('sess-1'))
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, { query })

    const chunks = await collect(adapter, { provider: 'codebuddy', model: 'm', messages: [user('hello')], tools: [] })
    const finish = chunks.at(-1) as { reason: { kind: string }; replayState?: { response: Record<string, unknown> } }

    assert.equal(finish.reason.kind, 'stop')
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.options.resume, undefined)
    assert.equal(finish.replayState?.response.cliSessionId, 'sess-1')
    assert.equal((finish.replayState?.response.fingerprints as string[]).length, 1)
    assert.equal(calls[0]!.options.persistSession, true)
  })

  it('a natural continuation resumes with only the increment, and survives a stale session', async () => {
    // Round 1: full, publishes state.
    const first = fakeQuery(() => okRound('sess-1'))
    const adapter1 = new CodeBuddyLlmAdapter(CONFIG, undefined, { query: first.query })
    const round1Messages = [user('first')]
    const chunks1 = await collect(adapter1, { provider: 'codebuddy', model: 'm', messages: round1Messages, tools: [] })
    const state = (chunks1.at(-1) as { replayState?: { response: Record<string, unknown> } }).replayState!
    assert.notEqual(state.response.cliSessionId, undefined)

    // Round 2: the history carries the state; the CLI session is STALE — the
    // resume attempt fails with a CLI-side error, then the stateless retry runs.
    // The stale stream must NOT contain a result:success (the converter stops
    // at the first terminal result), so the failure comes from the result
    // error record alone.
    const warns: string[] = []
    const staleRound = (sessionId: string) => okRound(sessionId).slice(0, -1)
    const second = fakeQuery(call => {
      if (call.options.resume !== undefined) {
        return [...staleRound('sess-1'), { type: 'result', subtype: 'error_during_execution', errors: ['No conversation found with session ID sess-1'] }]
      }
      return okRound('sess-2')
    })
    const adapter2 = new CodeBuddyLlmAdapter(CONFIG, { warn: f => warns.push(String(f)) }, { query: second.query })

    const round2Messages = [...round1Messages, assistantWith('hi', state), user('again')]
    const chunks2 = await collect(adapter2, { provider: 'codebuddy', model: 'm', messages: round2Messages, tools: [] })

    assert.equal(second.calls.length, 2, 'resume attempt + stateless retry')
    assert.notEqual(second.calls[0]!.options.resume, undefined, 'first attempt resumes')
    assert.equal(second.calls[1]!.options.resume, undefined, 'second attempt is stateless')
    assert.ok(second.calls[0]!.prompt.length < second.calls[1]!.prompt.length, 'resume prompt is the increment, the retry is full')
    assert.equal((chunks2.at(-1) as { reason: { kind: string } }).reason.kind, 'stop')
    assert.equal(warns.length, 1, 'degradation warns once')
  })

  it('request-construction errors do NOT trigger the stateless retry', async () => {
    const { query, calls } = fakeQuery(() => okRound('sess-1'))
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, { query })

    // maxTokens has no CLI channel: assertSupported fails before any run,
    // and even on a resumable history the construction error is terminal.
    const history = [user('x'), assistantWith('hi', { response: { systemFingerprint: '', toolsFingerprint: '', fingerprints: [], cliSessionId: 'sess-x' } })]
    await assert.rejects(
      collect(adapter, { provider: 'codebuddy', model: 'm', messages: history, tools: [], maxTokens: 100 } as GenerateOptions),
      (error: any) => error.code === 'UNSUPPORTED_OPTION',
    )
    assert.equal(calls.length, 0, 'fails before any CLI run')
  })

  it('a tool round finishes tool-calls without publishing a resumable state', async () => {
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, {
      query: ((() => Object.assign((async function* () {
        yield { type: 'system', subtype: 'init', session_id: 'sess-tool' }
        yield { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'c1', name: 'mcp__dsh__bash', input: {} } } }
        yield { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }
        yield { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 5, output_tokens: 1 } } }
        // No result message: the CLI's Max-turns ExecutionError arrives first.
        throw new ExecutionError(['Max turns (1) exceeded'], 'error_during_execution')
      })(), { supportedModels: async () => [] })) as unknown as SdkQuery),
    })

    const chunks = await collect(adapter, {
      provider: 'codebuddy', model: 'm',
      messages: [user('ls')],
      tools: [{ name: 'bash', description: 'd', parameters: { type: 'object' } }],
    })
    const finish = chunks.at(-1) as { reason: { kind: string }; replayState?: unknown }
    assert.equal(finish.reason.kind, 'tool-calls')
    assert.equal(finish.replayState, undefined, 'tool rounds publish no state')
  })

  it('resolves each model with the window the CLI reports, and none for an unknown id', async () => {
    const { query } = fakeQuery(() => okRound('sess-1'))
    const rawCatalog = async () => [
      { id: 'wide', maxInputTokens: 1_000_000 },
      { id: 'narrow', maxInputTokens: 128_000 },
      { id: 'high-only', reasoning: { supportedEfforts: ['high'], defaultEffort: 'high', canDisableThinking: false } },
      { id: 'full', reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'max', canDisableThinking: true } },
      { id: 'no-window' },
    ]
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, { query, rawCatalog })

    assert.equal((await adapter.resolveModel('codebuddy', 'wide')).context?.contextWindow, 1_000_000)
    assert.equal((await adapter.resolveModel('codebuddy', 'narrow')).context?.contextWindow, 128_000)
    // A model the catalogue does not size stays UNDECLARED instead of inheriting
    // another model's budget: a wrong window silently truncates.
    assert.equal((await adapter.resolveModel('codebuddy', 'no-window')).context, undefined)
    assert.equal((await adapter.resolveModel('codebuddy', 'absent')).context, undefined)
  })

  it('declares reasoning efforts from the model itself, not a fixed ladder', async () => {
    const { query } = fakeQuery(() => okRound('sess-1'))
    const rawCatalog = async () => [
      { id: 'high-only', reasoning: { supportedEfforts: ['high'], defaultEffort: 'high', canDisableThinking: false } },
      { id: 'full', reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'max', canDisableThinking: true } },
    ]
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, { query, rawCatalog })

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
    const { query } = fakeQuery(() => okRound('sess-1'))
    const rawCatalog = async () => [
      { id: 'no-efforts', reasoning: { supportedEfforts: [], defaultEffort: undefined, canDisableThinking: false } },
      { id: 'no-reasoning', reasoning: { supportedEfforts: [] } },
    ]
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, { query, rawCatalog })

    for (const id of ['no-efforts', 'no-reasoning']) {
      const info = await adapter.resolveModel('codebuddy', id)
      assert.ok(info.reasoning!.efforts.length > 0, `${id} must declare at least one effort`)
    }
  })

  it('exposes a retry policy for transient faults that never masks a 401 misconfiguration', () => {
    const { query } = fakeQuery(() => okRound('sess-1'))
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, { query })

    const policy = adapter.providerRetryPolicy('codebuddy')
    assert.equal(policy?.mode, 'normal')
    // SERVER/RATE_LIMIT cover genuine transient faults. The gateway's
    // `400 unapproved channel` (CLI's wrapper of a 401 config error) is marked
    // retryable:false by the gateway itself, so backoff cannot clear it — the
    // configuration must be fixed instead.
    assert.ok(policy?.retryableCodes.includes('SERVER'))
    assert.ok(policy?.retryableCodes.includes('RATE_LIMIT'))
    assert.ok((policy?.initialDelayMs ?? 0) >= 2_000)
  })

  it('rejects colliding tool names loudly instead of mis-routing calls', async () => {
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, { query: (() => { throw new Error('never reached') }) as unknown as SdkQuery })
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
  })
})

/**
 * V2 Session API migration tests (TDD red phase).
 *
 * The adapter must drive the official V2 session API instead of query():
 *   - full generations create a fresh session and send the full prompt
 *   - natural continuations resume the CLI session and send only the increment
 *   - a resumed session's history replay is consumed BEFORE send() and discarded
 *   - abort calls session.interrupt(); every path closes the session
 *   - a finished stop round publishes the CLI session id for the next resume
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { MessageId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

import { CodeBuddyLlmAdapter } from '../src/adapter.ts'
import type { AdapterDeps, SessionLike, SessionSource } from '../src/adapter.ts'
import { fingerprintJson, fingerprintsFor } from '../src/session.ts'
import { serializeRequest } from '../src/serialize.ts'

const CONFIG = () => ({ env: {}, authMethod: 'env' as const })

let seq = 0
const user = (text: string): RequestMessage => ({
  role: 'user',
  source: { kind: 'user' },
  id: MessageId(`u-${seq++}`),
  content: [{ type: 'text', text }],
} as unknown as RequestMessage)

// planRequest fingerprints the SERIALIZED system prompt (system + replay
// preamble), not the raw `system` option. Use the same value as the adapter.
const SYS_FP = fingerprintJson(serializeRequest([user('probe')], 'sys').systemPrompt)
const TOOLS_FP = fingerprintJson([])

const assistantWith = (text: string, cliSessionId: string, fingerprints: string[]): RequestMessage => ({
  role: 'assistant',
  source: {
    kind: 'model',
    provider: 'codebuddy',
    model: 'm',
    replayState: { response: {
      cliSessionId,
      systemFingerprint: SYS_FP,
      toolsFingerprint: TOOLS_FP,
      fingerprints,
    } },
  },
  id: MessageId(`a-${seq++}`),
  content: [{ type: 'text', text }],
} as unknown as RequestMessage)

/** A scripted V2 session: records send/stream/interrupt/close in order. */
function fakeSession(opts: {
  sessionId: string
  pendingHistory?: boolean
  history?: unknown[]
  answer?: unknown[]
}): SessionLike & { calls: string[]; sent: string[] } {
  const calls: string[] = []
  const sent: string[] = []
  let pending = opts.pendingHistory ?? false
  return {
    sessionId: opts.sessionId,
    calls,
    sent,
    hasPendingHistory() { return pending },
    async send(message: string | { type: string }) {
      calls.push('send')
      sent.push(typeof message === 'string' ? message : JSON.stringify(message))
      pending = false
    },
    async *stream() {
      calls.push('stream')
      if (pending) {
        for (const m of opts.history ?? []) yield m as never
        pending = false
        return
      }
      for (const m of opts.answer ?? []) yield m as never
    },
    async interrupt() { calls.push('interrupt') },
    close() { calls.push('close') },
  }
}

/** A minimal source that hands back scripted sessions in creation order. */
function fakeSource(sessions: Array<SessionLike>): SessionSource & { created: Array<{ mode: string; id?: string; sent: string[] }> } {
  const created: Array<{ mode: string; id?: string; sent: string[] }> = []
  let i = 0
  return {
    created,
    create(_options: unknown) {
      const s = sessions[i++]!
      created.push({ mode: 'create', sent: (s as { sent?: string[] }).sent ?? [] })
      return s
    },
    resume(id: string, _options: unknown) {
      const s = sessions[i++]!
      created.push({ mode: 'resume', id, sent: (s as { sent?: string[] }).sent ?? [] })
      return s
    },
  }
}

const initMessage = (sid: string) => ({ type: 'system', subtype: 'init', session_id: sid })
const resultMessage = () => ({ type: 'result', subtype: 'success', is_error: false, result: 'ok', errors: [] })

/** A complete model answer: one text block + end-turn, so mapSdkStream emits a finish. */
const answerMessages = (sid: string) => [
  initMessage(sid),
  { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } } },
  { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
  { type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 10, output_tokens: 1 } } },
  resultMessage(),
]

function depsWith(source: SessionSource): AdapterDeps {
  return { sessionSource: source, rawCatalog: async () => [] }
}

async function collect(iterable: AsyncIterable<unknown>): Promise<unknown[]> {
  const out: unknown[] = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

const genOptions = (messages: RequestMessage[], extra: Partial<GenerateOptions> = {}): GenerateOptions => ({
  provider: 'codebuddy',
  model: 'm',
  messages,
  system: 'sys',
  tools: [],
  ...extra,
} as GenerateOptions)

describe('V2 session adapter', () => {
  it('a fresh generation creates a session and sends the FULL prompt', async () => {
    const session = fakeSession({ sessionId: 'sid-new', answer: answerMessages('sid-new') })
    const source = fakeSource([session])
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, depsWith(source))

    await collect(adapter.stream(genOptions([user('hello')])))

    assert.equal(source.created[0]?.mode, 'create')
    assert.equal(session.sent.length, 1)
    assert.match(session.sent[0] ?? '', /hello/)
    assert.ok(session.calls.includes('close'), 'session must be closed')
  })

  it('a natural continuation resumes the CLI session and sends only the INCREMENT', async () => {
    // The first message is inside the CLI session; only the last is new.
    const first = assistantWith('seen', 'sid-old', [])
    const history = [first, user('only this is new')]
    const insideFingerprints = fingerprintsFor([first])
    ;(first.source as { replayState: { response: { fingerprints: string[] } } }).replayState.response.fingerprints = insideFingerprints
    const session = fakeSession({ sessionId: 'sid-old', pendingHistory: true, history: [initMessage('sid-old')], answer: answerMessages('sid-old') })
    const source = fakeSource([session])
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, depsWith(source))

    await collect(adapter.stream(genOptions(history)))

    assert.equal(source.created[0]?.mode, 'resume')
    assert.equal(source.created[0]?.id, 'sid-old')
    assert.equal(session.sent.length, 1)
    assert.match(session.sent[0] ?? '', /only this is new/)
    assert.doesNotMatch(session.sent[0] ?? '', /seen/, 'the old turn must not be re-sent')
  })

  it('a resumed session consumes its history replay BEFORE send() and discards it', async () => {
    const first = assistantWith('seen', 'sid-old', fingerprintsFor([assistantWith('seen', 'sid-old', [])]))
    const history = [first, user('new')]
    const oldAnswer = { type: 'assistant', message: { content: [{ type: 'text', text: 'OLD ANSWER' }] } }
    const session = fakeSession({
      sessionId: 'sid-old',
      pendingHistory: true,
      history: [initMessage('sid-old'), oldAnswer, resultMessage()],
      answer: answerMessages('sid-old'),
    })
    const source = fakeSource([session])
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, depsWith(source))

    const chunks = await collect(adapter.stream(genOptions(history))) as Array<{ type: string; text?: string }>

    const streamCalls = session.calls.filter(c => c === 'stream')
    assert.equal(streamCalls.length, 2, 'resume must stream once to drain history, once for the answer')
    assert.ok(session.calls.indexOf('stream') < session.calls.indexOf('send'), 'the history stream comes before send()')
    assert.ok(!chunks.some(c => c.text === 'OLD ANSWER'), 'history replay must never reach the harness')
  })

  it('abort interrupts the session and surfaces ABORTED', async () => {
    const session = fakeSession({ sessionId: 'sid-abort', answer: answerMessages('sid-abort') })
    const source = fakeSource([session])
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, depsWith(source))
    const controller = new AbortController()

    const promise = collect(adapter.stream(genOptions([user('hello')], { signal: controller.signal })))
    controller.abort()

    await assert.rejects(promise, (error: unknown) => {
      const code = (error as { code?: string })?.code
      return code === 'ABORTED'
    })
    assert.ok(session.calls.includes('interrupt'), 'abort must call session.interrupt()')
    assert.ok(session.calls.includes('close'), 'session must be closed on abort')
  })

  it('publishing a stop finish carries the CLI session id for the next resume', async () => {
    const session = fakeSession({ sessionId: 'sid-publish', answer: answerMessages('sid-publish') })
    const source = fakeSource([session])
    const adapter = new CodeBuddyLlmAdapter(CONFIG, undefined, depsWith(source))

    const chunks = await collect(adapter.stream(genOptions([user('hello')]))) as Array<{ type: string; replayState?: { response: { cliSessionId?: string } } }>
    const finish = chunks.find(c => c.type === 'finish')

    assert.equal(finish?.replayState?.response.cliSessionId, 'sid-publish')
  })
})

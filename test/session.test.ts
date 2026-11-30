/**
 * Behavior tests for the session-continuation layer.
 *
 * The adapter keeps CLI sessions alive across generations when the harness
 * history is a natural continuation (no rewind, no system/tool/model/effort
 * change) and the previous round ended with plain text. These tests pin the
 * fingerprint scheme, the continuation decision — including the ORIGINAL
 * message index resume slices from — and the replay-state round trip.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message, RequestMessage, StreamChunk } from '@deepseek-ai/dsh-llm'

import { fingerprintsFor, planGeneration, planRequest, readReplayState, replayOf } from '../src/session.ts'
import type { CodebuddyReplayState } from '../src/session.ts'
import { serializeIncremental } from '../src/serialize.ts'

let seq = 0
const msg = (role: Message['role'], text: string, extra: Partial<Message> = {}): RequestMessage => ({
  role,
  content: [{ type: 'text', text }],
  source: { kind: role === 'user' ? 'user' : role },
  id: MessageId(`m${seq++}`),
  ...extra,
} as RequestMessage)

const assistantMsg = (text: string, replay?: unknown): RequestMessage =>
  msg('assistant', text, { source: { kind: 'model', provider: 'codebuddy', model: 'm', ...(replay === undefined ? {} : { replayState: replay }) } })

const history = () => [
  msg('user', 'first question'),
  assistantMsg('first answer'),
]

const options = (extra: Partial<GenerateOptions> = {}): GenerateOptions => ({
  provider: 'codebuddy',
  model: 'm',
  messages: [],
  ...extra,
})

describe('fingerprintsFor', () => {
  it('produces one stable fingerprint per message, order-sensitive', () => {
    const a = fingerprintsFor(history())
    const b = fingerprintsFor(history())
    assert.deepEqual(a, b)
    assert.equal(a.length, 2)
    const swapped = fingerprintsFor([history()[1]!, history()[0]!])
    assert.notDeepEqual(a, swapped)
  })

  it('changes when content changes but not when unrelated fields do', () => {
    const u = history()[0]!
    const edited = fingerprintsFor([msg('user', 'first question EDITED')])
    assert.notEqual(fingerprintsFor([u])[0], edited[0])
    // same role+content, different id: same fingerprint
    assert.equal(
      fingerprintsFor([{ ...u, id: MessageId('other-id') } as RequestMessage])[0],
      fingerprintsFor([u])[0],
    )
  })

  it('skips system messages without shifting the entries it does produce', () => {
    const withSystem = [msg('system', 'sys'), msg('user', 'a'), msg('system', 'sys2')]
    assert.equal(fingerprintsFor(withSystem).length, 1)
  })
})

describe('planGeneration', () => {
  const systemFingerprint = 'sys-fp'
  const toolsFingerprint = 'tools-fp'
  const model = 'glm-5.3'

  const plan = (input: Partial<Parameters<typeof planGeneration>[0]> & { messages: readonly RequestMessage[] }) =>
    planGeneration({ systemFingerprint, toolsFingerprint, model, ...input })
  /** The state round 1 would publish for a request history. */
  const stateOf = (messages: readonly RequestMessage[]): CodebuddyReplayState =>
    replayOf(plan({ messages }).replayState!, 'sess-1')

  it('plans a fresh full request without a replay state', () => {
    const fresh = plan({ messages: [msg('user', 'first question')] })
    assert.equal(fresh.mode, 'full')
    assert.equal(fresh.resumeSessionId, undefined)
  })

  it('resumes AFTER the state-bearing assistant, never at it', () => {
    const first = msg('user', 'first question')
    const state = stateOf([first])
    const answer = assistantMsg('ANSWER-1', state)
    const round2 = [first, answer, msg('user', 'follow-up')]
    const anchor = readReplayState(round2)!
    assert.equal(anchor.index, 1, 'the state lives on the previous assistant')
    const next = plan({ messages: round2, replay: anchor.state, replayIndex: anchor.index })
    assert.equal(next.mode, 'resume')
    assert.equal(next.resumeSessionId, 'sess-1')
    assert.equal(next.messagesFromIndex, 2, 'the increment starts after that assistant')
    const increment = serializeIncremental(round2, next.messagesFromIndex!)
    assert.equal(increment.prompt, 'follow-up')
    assert.ok(!increment.prompt.includes('ANSWER-1'), 'the previous assistant reply must not be re-sent')
  })

  it('falls back to full after a later assistant that published no state', () => {
    const first = msg('user', 'first')
    const state = stateOf([first])
    const textAnswer = assistantMsg('answer', state)
    // A tool round: its own assistant carries no state, so the older one is stale.
    const history = [
      first,
      textAnswer,
      msg('user', 'use a tool'),
      assistantMsg('calling…'),
      msg('tool', 'result', {
        toolCallId: ToolCallId('c1'),
        isError: false,
        source: { kind: 'tool', callId: ToolCallId('c1') },
      }),
    ]
    assert.equal(readReplayState(history), undefined, 'the last assistant carries no state')
    assert.equal(plan({ messages: history, replay: state, replayIndex: 1 }).mode, 'full')
  })

  it('resumes at the ORIGINAL index when the history carries system messages', () => {
    // Regression: fingerprints skip system messages and cover only the history
    // BEFORE the state-bearing assistant; slicing by fingerprint count landed
    // on that assistant and re-sent it.
    const system = msg('system', 'system prompt')
    const first = msg('user', 'first')
    const state = stateOf([system, first])
    const answer = assistantMsg('answer', state)
    const longer = [system, first, answer, msg('system', 'another notice'), msg('user', 'follow-up')]
    const anchor = readReplayState(longer)!
    assert.equal(anchor.index, 2)
    const next = plan({ messages: longer, replay: anchor.state, replayIndex: anchor.index })
    assert.equal(next.mode, 'resume')
    assert.equal(next.messagesFromIndex, 3, 'original index right after the state-bearing assistant')
    assert.equal(serializeIncremental(longer, next.messagesFromIndex!).prompt, 'follow-up')
  })

  it('falls back to full when the history rewound', () => {
    const state = stateOf([msg('user', 'first')])
    assert.equal(plan({ messages: [msg('user', 'first')], replay: state }).mode, 'full')
  })

  it('falls back to full when no message follows the state-bearing assistant', () => {
    const first = msg('user', 'first')
    const state = stateOf([first])
    const answer = assistantMsg('answer', state)
    assert.equal(plan({ messages: [first, answer], replay: state, replayIndex: 1 }).mode, 'full')
  })

  it('falls back to full when the replay state sits on no assistant message', () => {
    const state = stateOf([msg('user', 'first')])
    assert.equal(
      plan({ messages: [msg('user', 'first'), msg('user', 'second')], replay: state, replayIndex: 0 }).mode,
      'full',
    )
    // Without an anchor, planGeneration cannot locate the increment.
    assert.equal(plan({ messages: [msg('user', 'first'), msg('user', 'second')], replay: state }).mode, 'full')
  })

  it('falls back to full when the system or tools changed', () => {
    const first = msg('user', 'first')
    const state = stateOf([first])
    const answer = assistantMsg('answer', state)
    const longer = [first, answer, msg('user', 'more')]
    assert.equal(plan({ messages: longer, replay: state, replayIndex: 1 }).mode, 'resume')
    assert.equal(plan({ messages: longer, replay: state, replayIndex: 1, systemFingerprint: 'changed' }).mode, 'full')
    assert.equal(plan({ messages: longer, replay: state, replayIndex: 1, toolsFingerprint: 't2' }).mode, 'full')
  })

  it('falls back to full when the model or effort changed, or was never recorded', () => {
    const first = msg('user', 'first')
    const answer = assistantMsg('answer', stateOf([first]))
    const longer = [first, answer, msg('user', 'more')]
    const prior = plan({ messages: [first], effort: 'low' })
    const state = replayOf(prior.replayState!, 'sess-1')
    assert.equal(plan({ messages: longer, replay: state, replayIndex: 1, effort: 'low' }).mode, 'resume')
    assert.equal(plan({ messages: longer, replay: state, replayIndex: 1, effort: 'high' }).mode, 'full', 'effort switch')
    assert.equal(plan({ messages: longer, replay: state, replayIndex: 1, effort: undefined }).mode, 'full', 'effort dropped')
    assert.equal(plan({ messages: longer, replay: state, replayIndex: 1, model: 'other' }).mode, 'full', 'model switch')
    // A state recorded before model/effort were fingerprinted cannot prove the
    // CLI session matches this request.
    const legacy = { ...state, model: undefined, effort: undefined }
    assert.equal(plan({ messages: longer, replay: legacy, replayIndex: 1 }).mode, 'full')
  })

  it('falls back to full on a foreign or malformed replay state', () => {
    const first = msg('user', 'first')
    const state = stateOf([first])
    const answer = assistantMsg('answer', state)
    const longer = [first, answer, msg('user', 'more')]
    assert.equal(plan({ messages: longer, replay: { ...state, fingerprints: ['not-a-prefix'] }, replayIndex: 1 }).mode, 'full')
    assert.equal(plan({ messages: longer, replay: { ...state, fingerprints: [...state.fingerprints, 'extra'] }, replayIndex: 1 }).mode, 'full')
    assert.equal(plan({ messages: longer, replay: { nonsense: true } as never, replayIndex: 1 }).mode, 'full')
    assert.equal(plan({ messages: longer, replay: state, replayIndex: 2 }).mode, 'full', 'anchor on the user turn')
  })
})

describe('serializeIncremental', () => {
  it('renders only the new tail: bare text for user, markers otherwise', () => {
    const out = serializeIncremental([msg('user', 'follow-up')], 0)
    assert.equal(out.prompt, 'follow-up')
    const outTool = serializeIncremental([msg('tool', 'result', {
      toolCallId: ToolCallId('c1'),
      isError: false,
      source: { kind: 'tool', callId: ToolCallId('c1') },
    })], 0)
    assert.ok(outTool.prompt.startsWith('<tool_result call_id="c1"'))
  })

  it('marks intermediate new messages and leaves the last one bare', () => {
    const out = serializeIncremental([msg('user', 'a'), msg('assistant', 'b'), msg('user', 'c')], 0)
    assert.ok(out.prompt.includes('<user>\na\n</user>'))
    assert.ok(out.prompt.includes('<assistant>\nb\n</assistant>'))
    assert.ok(out.prompt.trimEnd().endsWith('c'))
  })
})

describe('finish chunk replay state', () => {
  it('travels through the finish chunk unchanged', () => {
    const finish: StreamChunk = {
      type: 'finish',
      reason: { kind: 'stop' },
      replayState: { response: { systemFingerprint: 's', toolsFingerprint: 't', fingerprints: ['f1'], model: 'm' } },
    }
    const state = replayOf((finish.replayState as { response: unknown }).response, 'sess-2')
    assert.equal(state.cliSessionId, 'sess-2')
    assert.deepEqual(state.fingerprints, ['f1'])
    assert.equal(state.model, 'm')
  })
})

describe('readReplayState + planRequest (adapter entry)', () => {
  const systemFingerprint = 'sys-fp'
  const toolsFingerprint = 'tools-fp'
  const scope = 'h-1' as GenerateOptions['sessionId']

  it('reads the most recent assistant state together with its original index', () => {
    const base = [msg('user', 'x')]
    const round = [
      ...base,
      assistantMsg('answer', {
        response: {
          systemFingerprint, toolsFingerprint, fingerprints: fingerprintsFor(base), cliSessionId: 'sess-9', model: 'm',
        },
      }),
    ]
    const anchor = readReplayState(round)
    assert.equal(anchor?.index, 1)
    assert.equal(anchor?.state.cliSessionId, 'sess-9')
    // messages without any assistant state yield nothing
    assert.equal(readReplayState([msg('user', 'x')]), undefined)
  })

  it('ignores a state left on an earlier assistant once a later round exists', () => {
    const base = [msg('user', 'x')]
    const round = [
      ...base,
      assistantMsg('answer', {
        response: {
          systemFingerprint, toolsFingerprint, fingerprints: fingerprintsFor(base), cliSessionId: 'sess-9', model: 'm',
        },
      }),
      assistantMsg('a later tool round with no state'),
    ]
    assert.equal(readReplayState(round), undefined)
  })

  it('planRequest resumes from the new user turn without re-sending the last reply', () => {
    const round1 = [msg('user', 'first')]
    const prior = planRequest({ messages: round1, systemPrompt: 'sys', tools: [], options: options({ sessionId: scope }) })
    assert.equal(prior.mode, 'full')
    const state = replayOf(prior.replayState!, 'sess-9')
    const round2 = [...round1, assistantMsg('ANSWER-1', state), msg('user', 'more')]
    const plan = planRequest({ messages: round2, systemPrompt: 'sys', tools: [], options: options({ sessionId: scope }) })
    assert.equal(plan.mode, 'resume')
    assert.equal(plan.resumeSessionId, 'sess-9')
    assert.equal(plan.messagesFromIndex, 2)
    const increment = serializeIncremental(round2, plan.messagesFromIndex!)
    assert.equal(increment.prompt, 'more')
    assert.ok(!increment.prompt.includes('ANSWER-1'))
  })

  it('planRequest falls back after a fork or when the state is missing', () => {
    const round1 = [msg('user', 'first')]
    const prior = planRequest({ messages: round1, systemPrompt: 'sys', tools: [], options: options({ sessionId: scope }) })
    const state = replayOf(prior.replayState!, 'sess-9')
    // The state was recorded under a DIFFERENT harness session: fork guard.
    const forked = [...round1, assistantMsg('answer', { response: { ...state, sessionScope: 'h-0' } }), msg('user', 'more')]
    assert.equal(planRequest({ messages: forked, systemPrompt: 'sys', tools: [], options: options({ sessionId: scope }) }).mode, 'full')
    // No assistant carries a state at all.
    const bare = [...round1, assistantMsg('answer'), msg('user', 'more')]
    assert.equal(planRequest({ messages: bare, systemPrompt: 'sys', tools: [], options: options({ sessionId: scope }) }).mode, 'full')
  })

  it('an auxiliary purpose never resumes and publishes no state', () => {
    const round1 = [msg('user', 'first')]
    const prior = planRequest({ messages: round1, systemPrompt: 'sys', tools: [], options: options() })
    const state = replayOf(prior.replayState!, 'sess-9')
    const continued = [...round1, assistantMsg('answer', state), msg('user', 'aux input')]
    // dsh-llm 0.2.3 declares no purpose keys yet; a future producer widens it.
    // @ts-expect-error purpose is not part of the declared purpose map yet
    const auxiliary: GenerateOptions = { ...options({ messages: continued }), purpose: 'summarize' }
    const plan = planRequest({ messages: continued, systemPrompt: 'sys', tools: [], options: auxiliary })
    assert.equal(plan.mode, 'full', 'auxiliary requests always run stateless')
    assert.equal(plan.replayState, undefined, 'and never publish resumable state')
  })
})

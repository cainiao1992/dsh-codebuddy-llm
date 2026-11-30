/**
 * Session continuation: reuse the CLI's own conversation when the harness
 * history is a natural continuation of it.
 *
 * The CLI accepts `resume: sessionId`, which replays its own transcript —
 * native message structures instead of our marked text, at a fraction of the
 * tokens. The adapter therefore fingerprints every harness message; a
 * generation RESUMES when the previous round's replay state (carried on the
 * assistant message's `source.replayState` through the harness's
 * ReplayEnvelope channel) prefixes the current history exactly and neither
 * the system prompt, the tool set, the model, nor the effort changed. Any
 * rewind, edit, or capability change falls back to a fresh stateless request.
 *
 * Only plain-text rounds (finish `stop`) publish replay state. A tool round
 * leaves the CLI's own placeholder tool results inside its transcript, so
 * resuming one would mix fabricated outcomes with the harness's real ones.
 * Auxiliary (purpose-tagged) requests never resume and never publish state.
 *
 * @module dsh-codebuddy-llm/session
 */

import { createHash } from 'node:crypto'

import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

/** Adapter-private state carried through the harness ReplayEnvelope. */
export interface CodebuddyReplayState {
  /** CLI session id this history lives in (present only at runtime). */
  cliSessionId?: string
  /** Fingerprint of the serialized system prompt the session was built with. */
  systemFingerprint: string
  /** Fingerprint of the tool set the session was built with. */
  toolsFingerprint: string
  /** Fingerprints of the harness history already inside the CLI session. */
  fingerprints: string[]
  /** Harness session scope the CLI session was created under (fork guard). */
  sessionScope?: string
  /** Model the CLI session was built with; a model switch must start over. */
  model?: string
  /** Reasoning effort selected for that session; absent means the provider default. */
  effort?: string
}

/** Persisted form of the envelope's `response` field. */
export type ReplayResponse = Omit<CodebuddyReplayState, 'cliSessionId'>

/** One non-system message: its original index plus its content fingerprint. */
interface FingerprintEntry {
  /** Index in the ORIGINAL message array (system messages included). */
  index: number
  fingerprint: string
}

/** One fingerprint per message, in order; role+content only. */
export function fingerprintsFor(messages: readonly RequestMessage[]): string[] {
  return entriesFor(messages).map(entry => entry.fingerprint)
}

function entriesFor(messages: readonly RequestMessage[]): FingerprintEntry[] {
  const entries: FingerprintEntry[] = []
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message === undefined || message.role === 'system') continue
    entries.push({
      index,
      fingerprint: createHash('sha1')
        .update(`${message.role}\0${JSON.stringify(message.content)}`)
        .digest('hex'),
    })
  }
  return entries
}

/** Attach the runtime session id to a persisted replay envelope or response. */
export function replayOf(envelope: unknown, cliSessionId: string): CodebuddyReplayState {
  const response = (envelope as { response?: unknown } | null)?.response ?? envelope
  const state = response as Partial<ReplayResponse> | null
  const sessionScope = typeof state?.sessionScope === 'string' ? state.sessionScope : undefined
  return {
    cliSessionId,
    systemFingerprint: typeof state?.systemFingerprint === 'string' ? state.systemFingerprint : '',
    toolsFingerprint: typeof state?.toolsFingerprint === 'string' ? state.toolsFingerprint : '',
    fingerprints: Array.isArray(state?.fingerprints) ? state.fingerprints.map(String) : [],
    ...(sessionScope === undefined ? {} : { sessionScope }),
    ...(typeof state?.model === 'string' ? { model: state.model } : {}),
    ...(typeof state?.effort === 'string' ? { effort: state.effort } : {}),
  }
}

/** Stable content hash for system prompt / tool set fingerprints. */
export function fingerprintJson(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('hex')
}

/** A replay state plus the original index of the assistant message carrying it. */
export interface ReplayAnchor {
  /** Index in the ORIGINAL message array (system messages included). */
  index: number
  state: CodebuddyReplayState
}

/**
 * The previous round's replay state, from the LAST assistant message's source.
 *
 * Only that message may carry the state that describes this history: an
 * earlier assistant means at least one later round happened, and a later round
 * either published its own state or (tool/abort) must not be continued at all.
 * The original index travels with the state because the increment starts after
 * the state-bearing assistant, never after "the first N fingerprinted
 * messages" — that assistant is itself a history entry.
 */
export function readReplayState(messages: readonly RequestMessage[]): ReplayAnchor | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'assistant') continue
    const source = message.source as { replayState?: { response?: unknown } }
    const envelope = source?.replayState
    if (envelope === undefined) return undefined
    // Tolerate both shapes replayOf accepts: the full envelope and the bare
    // response object.
    const response = ((envelope as { response?: unknown }).response ?? envelope) as { cliSessionId?: unknown }
    if (typeof response?.cliSessionId !== 'string' || response.cliSessionId === '') return undefined
    return { index: i, state: replayOf(envelope, response.cliSessionId) }
  }
  return undefined
}

/** How the next CLI invocation should be built. */
export interface GenerationPlan {
  mode: 'full' | 'resume'
  /** For resume: the CLI session id to continue. */
  resumeSessionId?: string
  /**
   * For resume: index in the ORIGINAL message array of the first message not
   * yet inside the CLI session. This is the state-bearing assistant's index
   * plus one: the assistant itself is already in the CLI transcript, and
   * counting fingerprints would land on it (fingerprints cover only the
   * history before it). System messages are never fingerprinted, so the index
   * must be the raw array index or the resume point shifts.
   */
  messagesFromIndex?: number
  /** Persisted response for a `stop` finish chunk; the adapter adds the session id. */
  replayState?: { response: ReplayResponse }
}

function isWellFormed(state: CodebuddyReplayState): boolean {
  return state.cliSessionId !== undefined
    && state.cliSessionId !== ''
    && state.systemFingerprint !== ''
    && state.toolsFingerprint !== ''
}

/**
 * Decide one generation's session strategy.
 * @param input.messages - the current harness history.
 * @param input.systemFingerprint - fingerprint of this request's system prompt.
 * @param input.toolsFingerprint - fingerprint of this request's tool set.
 * @param input.model - the model this request asks for.
 * @param input.effort - the requested reasoning effort, when one was named.
 * @param input.replay - the previous round's state, when the history carries one.
 * @param input.replayIndex - original index of the assistant message carrying
 *   `replay`; the resume increment starts right after it.
 * @param input.sessionScope - the current harness session id; a state recorded
 *   under a different scope (forked or replayed history) never continues.
 */
export function planGeneration(input: {
  messages: readonly RequestMessage[]
  systemFingerprint: string
  toolsFingerprint: string
  model: string
  effort?: string
  replay?: CodebuddyReplayState
  replayIndex?: number
  sessionScope?: string
}): GenerationPlan {
  const entries = entriesFor(input.messages)
  const replay = input.replay
  const full: GenerationPlan = {
    mode: 'full',
    replayState: {
      response: {
        systemFingerprint: input.systemFingerprint,
        toolsFingerprint: input.toolsFingerprint,
        fingerprints: entries.map(entry => entry.fingerprint),
        model: input.model,
        ...(input.effort === undefined ? {} : { effort: input.effort }),
      },
    },
  }
  const anchor = input.replayIndex
  if (replay === undefined || anchor === undefined || !isWellFormed(replay)) return full
  const anchorMessage = input.messages[anchor]
  if (anchorMessage?.role !== 'assistant') return full
  if ((anchorMessage.source as { replayState?: unknown } | undefined)?.replayState === undefined) return full
  // The anchor must be the LAST assistant: a later round means this state is
  // stale (tool and abort rounds publish none), and continuing from it would
  // re-send turns the CLI transcript already holds.
  for (let i = anchor + 1; i < input.messages.length; i += 1) {
    if (input.messages[i]?.role === 'assistant') return full
  }
  if (replay.systemFingerprint !== input.systemFingerprint) return full
  if (replay.toolsFingerprint !== input.toolsFingerprint) return full
  // A state recorded before model/effort were fingerprinted cannot prove the
  // CLI session matches this request: treat it as a different session.
  if (replay.model === undefined || replay.model !== input.model) return full
  if (replay.effort !== input.effort) return full
  if (replay.sessionScope !== undefined && input.sessionScope !== undefined
    && replay.sessionScope !== input.sessionScope) return full
  // Strict prefix with at least one new message; anything else (rewind,
  // edit, equal length) is not a natural continuation. The known fingerprints
  // cover exactly the non-system messages BEFORE the state-bearing assistant;
  // the assistant itself is not part of them and must not be sliced back in.
  const known = entries.filter(entry => entry.index < anchor)
  if (known.length === 0 || known.length !== replay.fingerprints.length) return full
  for (let i = 0; i < replay.fingerprints.length; i += 1) {
    if (replay.fingerprints[i] !== known[i]?.fingerprint) return full
  }
  if (!entries.some(entry => entry.index > anchor)) return full
  return {
    mode: 'resume',
    resumeSessionId: replay.cliSessionId,
    messagesFromIndex: anchor + 1,
    replayState: full.replayState,
  }
}

/**
 * The adapter's one entry point into this module: read the previous round's
 * replay state off the history, fingerprint this request's system prompt and
 * tool set, and decide the session strategy. An auxiliary request never
 * resumes and never publishes state — its CLI transcript would mix an
 * internal prompt into a conversation the user continues.
 * @param input.messages - the current harness history, exactly as assembled.
 * @param input.systemPrompt - this request's serialized system prompt.
 * @param input.tools - this request's tool declarations, if any.
 * @param input.options - the generate options, consulted for scope/model/effort.
 */
export function planRequest(input: {
  messages: readonly RequestMessage[]
  systemPrompt: string
  tools: readonly { name: string }[] | undefined
  options: GenerateOptions
}): GenerationPlan {
  // dsh-llm 0.2.3 declares no purpose keys, but forwarding adapters accept any
  // string; read it structurally so a future producer's tag still forces full.
  const purpose = (input.options as { purpose?: string }).purpose
  const systemFingerprint = fingerprintJson(input.systemPrompt)
  const toolsFingerprint = fingerprintJson(input.tools ?? [])
  if (purpose !== undefined) return { mode: 'full' }
  const anchor = readReplayState(input.messages)
  return planGeneration({
    messages: input.messages,
    systemFingerprint,
    toolsFingerprint,
    model: input.options.model,
    ...(input.options.reasoningEffort === undefined ? {} : { effort: input.options.reasoningEffort }),
    ...(anchor === undefined ? {} : { replay: anchor.state, replayIndex: anchor.index }),
    ...(input.options.sessionId === undefined ? {} : { sessionScope: input.options.sessionId }),
  })
}

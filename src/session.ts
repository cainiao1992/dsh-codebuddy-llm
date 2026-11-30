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
 * the system prompt nor the tool set changed. Any rewind, edit, or capability
 * change falls back to a fresh stateless request.
 *
 * Only plain-text rounds (finish `stop`) publish replay state. A tool round
 * leaves the CLI's own placeholder tool results inside its transcript, so
 * resuming one would mix fabricated outcomes with the harness's real ones.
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
}

/** Persisted form of the envelope's `response` field. */
export type ReplayResponse = Omit<CodebuddyReplayState, 'cliSessionId'>

/** One fingerprint per message, in order; role+content only. */
export function fingerprintsFor(messages: readonly RequestMessage[]): string[] {
  return messages
    .filter(message => message.role !== 'system')
    .map(message => createHash('sha1')
      .update(`${message.role}\0${JSON.stringify(message.content)}`)
      .digest('hex'))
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
  }
}

/** Stable content hash for system prompt / tool set fingerprints. */
export function fingerprintJson(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('hex')
}

/** The previous round's replay state, from the LAST assistant message's source. */
export function readReplayState(messages: readonly RequestMessage[]): CodebuddyReplayState | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (message?.role !== 'assistant') continue
    const source = message.source as { replayState?: { response?: unknown } }
    const envelope = source?.replayState
    if (envelope === undefined) continue
    const response = envelope.response as { cliSessionId?: unknown } | undefined
    if (typeof response?.cliSessionId !== 'string' || response.cliSessionId === '') continue
    return replayOf(envelope, response.cliSessionId)
  }
  return undefined
}

/** How the next CLI invocation should be built. */
export interface GenerationPlan {
  mode: 'full' | 'resume'
  /** For resume: the CLI session id to continue. */
  resumeSessionId?: string
  /** For resume: index of the first message NOT yet inside the CLI session. */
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
 * @param input.replay - the previous round's state, when the history carries one.
 * @param input.sessionScope - the current harness session id; a state recorded
 *   under a different scope (forked or replayed history) never continues.
 */
export function planGeneration(input: {
  messages: readonly RequestMessage[]
  systemFingerprint: string
  toolsFingerprint: string
  replay?: CodebuddyReplayState
  sessionScope?: string
}): GenerationPlan {
  const fingerprints = fingerprintsFor(input.messages)
  const replay = input.replay
  const full: GenerationPlan = {
    mode: 'full',
    replayState: { response: { systemFingerprint: input.systemFingerprint, toolsFingerprint: input.toolsFingerprint, fingerprints } },
  }
  if (replay === undefined || !isWellFormed(replay)) return full
  if (replay.systemFingerprint !== input.systemFingerprint) return full
  if (replay.toolsFingerprint !== input.toolsFingerprint) return full
  if (replay.sessionScope !== undefined && input.sessionScope !== undefined
    && replay.sessionScope !== input.sessionScope) return full
  // Strict prefix with at least one new message; anything else (rewind,
  // edit, equal length) is not a natural continuation.
  if (replay.fingerprints.length === 0 || replay.fingerprints.length >= fingerprints.length) return full
  for (let i = 0; i < replay.fingerprints.length; i += 1) {
    if (replay.fingerprints[i] !== fingerprints[i]) return full
  }
  return {
    mode: 'resume',
    resumeSessionId: replay.cliSessionId,
    messagesFromIndex: replay.fingerprints.length,
    replayState: full.replayState,
  }
}

/**
 * The adapter's one entry point into this module: read the previous round's
 * replay state off the history, fingerprint this request's system prompt and
 * tool set, and decide the session strategy.
 * @param input.messages - the current harness history, exactly as assembled.
 * @param input.systemPrompt - this request's serialized system prompt.
 * @param input.tools - this request's tool declarations, if any.
 * @param input.options - the generate options, consulted for the session scope.
 */
export function planRequest(input: {
  messages: readonly RequestMessage[]
  systemPrompt: string
  tools: readonly { name: string }[] | undefined
  options: GenerateOptions
}): GenerationPlan {
  const systemFingerprint = fingerprintJson(input.systemPrompt)
  const toolsFingerprint = fingerprintJson(input.tools ?? [])
  const replay = readReplayState(input.messages)
  return planGeneration({
    messages: input.messages,
    systemFingerprint,
    toolsFingerprint,
    ...(replay === undefined ? {} : { replay }),
    ...(input.options.sessionId === undefined ? {} : { sessionScope: input.options.sessionId }),
  })
}

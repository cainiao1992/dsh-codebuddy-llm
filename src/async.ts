/**
 * Settlement helpers shared by the Host half: bounded waits, and waits that
 * stop mattering once the caller aborts. Both exist because the SDK hands out
 * promises — a CLI handshake, a history replay, a control probe — that have no
 * cancellation handle of their own; the adapter still owes the harness a
 * prompt answer on abort and a bounded answer on a hung child process.
 *
 * @module dsh-codebuddy-llm/async
 */

import { LlmError } from '@deepseek-ai/dsh-llm'

/**
 * Await `promise`, failing with `TIMEOUT` once `ms` elapses.
 * The underlying promise keeps running; its eventual rejection is consumed by
 * the race, so a late failure cannot surface as an unhandled rejection.
 */
export async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new LlmError(message, 'TIMEOUT')), ms)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/** The abort reason as an LlmError, preserving a reason the aborter already chose. */
export function abortReason(signal: AbortSignal, fallback: string): LlmError {
  const reason: unknown = signal.reason
  return reason instanceof LlmError ? reason : new LlmError(fallback, 'ABORTED')
}

/**
 * Settle with `promise`, but reject as soon as `signal` fires (an aborted
 * signal rejects immediately). The wait is abandoned, not the work: callers
 * that own the producer are responsible for stopping it.
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, message: string): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) return Promise.reject(abortReason(signal, message))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal, message))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value) },
      error => { signal.removeEventListener('abort', onAbort); reject(error) },
    )
  })
}

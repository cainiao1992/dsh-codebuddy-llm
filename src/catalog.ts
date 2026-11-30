/**
 * The CLI's model catalogue: one probe per TTL, shared by every consumer.
 *
 * The raw model list is the primary source — it is the only place a model's
 * own `maxInputTokens` and reasoning tiers appear, and it also carries the
 * name/description the selector needs, so one CLI start answers both halves.
 * The projected `supportedModels()` list is only a fallback for a CLI that
 * reports ids without display text (or a raw probe that failed).
 *
 * The loader owns the three things a cached probe must get right: a TTL
 * (300 s), single-flight (concurrent callers share one probe), and failure
 * hygiene (a failed probe never poisons the next refresh). One 30 s budget
 * covers every step of one probe, and the caller's abort signal reaches the
 * CLI through it.
 *
 * @module dsh-codebuddy-llm/catalog
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmModelBadge, LlmModelInfo } from '@deepseek-ai/dsh-llm'

import { abortReason, untilAborted } from './async.ts'
import { PROVIDER } from './shared.ts'

/** One probe must not outlive this budget, including its fallback step. */
export const CATALOG_TIMEOUT_MS = 30_000

/** Catalogue cache lifetime. The probe costs a CLI subprocess, so its result is cached; the duration is an implementation detail, not a setting. */
export const CATALOG_TTL_MS = 300_000

const TIMEOUT_MESSAGE = 'codebuddy: the CLI model catalogue probe timed out'
const ABORT_MESSAGE = 'codebuddy: the model catalogue probe was aborted'

/** A raw catalogue model, narrowed to the fields this adapter reads. */
export type RawCatalogModel = {
  id?: string
  name?: string
  description?: string
  /** Localized display blurbs the CLI publishes; `descriptionZh` wins when present. */
  descriptionZh?: string
  descriptionEn?: string
  /** Credit multiplier, e.g. "x0.29 credits"; "x0.00" marks a free model. */
  credits?: string
  /** The CLI's own default model flag. */
  isDefault?: boolean
  maxInputTokens?: number
  maxOutputTokens?: number
  disabled?: boolean
  reasoning?: { supportedEfforts?: readonly string[]; defaultEffort?: string; canDisableThinking?: boolean }
}

/** One projected catalogue row, from `supportedModels()`. */
export type CatalogRow = {
  value?: string
  id?: string
  displayName?: string
  name?: string
  description?: string
}

/** Per-model reasoning metadata straight from the CLI catalogue. */
export type CatalogReasoning = { efforts: readonly string[]; defaultEffort?: string; canDisableThinking?: boolean }

/** The catalogue as the harness consumes it: selector rows plus id → metadata. */
export interface Catalog {
  models: LlmModelInfo[]
  windows: ReadonlyMap<string, number>
  /** Per-model output ceiling, the honest source for `defaultMaxTokens`. */
  outputs: ReadonlyMap<string, number>
  reasoning: ReadonlyMap<string, CatalogReasoning>
  fetchedAt: number
}

export interface CatalogDeps {
  /** Reads the CLI's raw roster (windows included); one CLI start. */
  readRaw: (signal: AbortSignal) => Promise<readonly RawCatalogModel[]>
  /** Fallback roster probe for a raw list without display text. */
  readRows?: (signal: AbortSignal) => Promise<readonly CatalogRow[]>
  logger?: { warn?: (format: string, ...args: unknown[]) => void }
  ttlMs?: number
  timeoutMs?: number
  now?: () => number
}

export interface CatalogLoader {
  /** The cached catalogue, or one shared probe result. */
  load(signal?: AbortSignal): Promise<Catalog>
  /** Drop the cached result and probe again (still single-flight). */
  refresh(signal?: AbortSignal): Promise<Catalog>
}

/**
 * Build one catalogue loader. The dependencies are read at probe time, so a
 * settings change between generations is picked up by the next probe.
 */
export function createCatalogLoader(deps: CatalogDeps): CatalogLoader {
  const ttlMs = deps.ttlMs ?? CATALOG_TTL_MS
  const timeoutMs = deps.timeoutMs ?? CATALOG_TIMEOUT_MS
  const now = deps.now ?? Date.now
  let cached: Catalog | undefined
  let inflight: Promise<Catalog> | undefined

  const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

  async function readRawSafely(signal: AbortSignal): Promise<{ raw: readonly RawCatalogModel[]; error?: unknown }> {
    try {
      return { raw: await untilAborted(deps.readRaw(signal), signal, ABORT_MESSAGE) }
    } catch (error) {
      if (signal.aborted) throw abortReason(signal, ABORT_MESSAGE)
      // The raw roster is an enrichment for callers that already have rows;
      // losing it degrades context metadata, not the generation itself.
      deps.logger?.warn?.('dsh-codebuddy-llm: could not read the raw model catalogue: %s', messageOf(error))
      return { raw: [], error }
    }
  }

  /**
   * The credit multiplier as a selector badge. "x0.00" marks a free model —
   * the one genuinely beneficial distinction, so it gets the success tone;
   * any other parseable multiplier is a plain fact. An unparseable string
   * carries no badge rather than guessing.
   */
  function badgeOf(credits: string | undefined): LlmModelBadge | undefined {
    if (credits === undefined) return undefined
    // Some rosters omit the "credits" suffix entirely (kimi-k3-2 => "x1.62").
    const match = /^x(\d+(?:\.\d+)?)(?:\s*credits?)?$/i.exec(credits.trim())
    if (match === null) return undefined
    if (Number(match[1]) === 0) return { text: { en: 'Free', zh: '免费' }, tone: 'success' }
    return { text: `×${match[1]}`, tone: 'neutral' }
  }

  /**
   * The searchable description: the CLI's localized blurb when it has one,
   * plus the facts a picker consumer cares about — default flag, the model's
   * own default thinking effort, and its context window. Facts-only rows stay
   * described even when the CLI publishes no blurb.
   */
  function describeModel(
    model: RawCatalogModel,
    window: number | undefined,
    reasoning: CatalogReasoning | undefined,
  ): string | undefined {
    const blurb = model.descriptionZh ?? model.descriptionEn ?? model.description
    const facts: string[] = []
    if (model.isDefault === true) facts.push('官方默认')
    if (reasoning?.defaultEffort !== undefined) facts.push(`默认思考 ${reasoning.defaultEffort}`)
    if (window !== undefined) facts.push(`上下文 ${Math.round(window / 1000)}K`)
    const text = [blurb, ...facts].filter(part => part !== undefined && part !== '').join(' · ')
    return text === '' ? undefined : text
  }

  /** Rows derived from the raw roster, when it carries display text. */
  function rowsFromRaw(
    raw: readonly RawCatalogModel[],
    windows: ReadonlyMap<string, number>,
    reasoning: ReadonlyMap<string, CatalogReasoning>,
  ): { rows: LlmModelInfo[]; usable: boolean } {
    const visible = raw.filter(model => model.disabled !== true && typeof model.id === 'string' && model.id !== '')
    const rows = visible.map(model => {
      const id = model.id as string
      const description = describeModel(model, windows.get(id), reasoning.get(id))
      const badge = badgeOf(model.credits)
      return {
        provider: PROVIDER,
        id,
        name: model.name !== undefined && model.name !== '' ? model.name : id,
        ...(description === undefined ? {} : { description }),
        ...(badge === undefined ? {} : { badge }),
      }
    })
    // A roster of bare ids still needs the projected list for display names.
    const usable = visible.some(model =>
      (model.name !== undefined && model.name !== '')
      || model.descriptionZh !== undefined || model.descriptionEn !== undefined
      || model.description !== undefined)
    return { rows, usable }
  }

  async function readFallbackRows(signal: AbortSignal): Promise<LlmModelInfo[]> {
    if (deps.readRows === undefined) return []
    try {
      const rows = await untilAborted(deps.readRows(signal), signal, ABORT_MESSAGE)
      return rows
        .map(row => ({ id: row.value ?? row.id ?? '', name: row.displayName ?? row.name ?? row.value ?? row.id ?? '', description: row.description }))
        .filter(row => row.id !== '')
        .map(row => ({
          provider: PROVIDER,
          id: row.id,
          name: row.name === '' ? row.id : row.name,
          ...(row.description === undefined ? {} : { description: row.description }),
        }))
    } catch (error) {
      if (signal.aborted) throw abortReason(signal, ABORT_MESSAGE)
      deps.logger?.warn?.('dsh-codebuddy-llm: could not read the projected model catalogue: %s', messageOf(error))
      return []
    }
  }

  async function probe(signal: AbortSignal): Promise<Catalog> {
    const { raw, error } = await readRawSafely(signal)
    const windows = new Map<string, number>()
    const outputs = new Map<string, number>()
    const reasoning = new Map<string, CatalogReasoning>()
    for (const model of raw) {
      const id = model.id
      if (id === undefined || id === '') continue
      const window = model.maxInputTokens
      if (window !== undefined && Number.isInteger(window) && window > 0) windows.set(id, window)
      const output = model.maxOutputTokens
      if (output !== undefined && Number.isInteger(output) && output > 0) outputs.set(id, output)
      const efforts = Array.isArray(model.reasoning?.supportedEfforts) ? [...model.reasoning.supportedEfforts] : []
      if (efforts.length === 0 && model.reasoning === undefined) continue
      reasoning.set(id, {
        efforts,
        ...(typeof model.reasoning?.defaultEffort === 'string' ? { defaultEffort: model.reasoning.defaultEffort } : {}),
        ...(model.reasoning?.canDisableThinking === true ? { canDisableThinking: true } : {}),
      })
    }

    const fromRaw = rowsFromRaw(raw, windows, reasoning)
    let models: LlmModelInfo[] = fromRaw.usable ? fromRaw.rows : []
    if (models.length === 0 && !fromRaw.usable) models = await readFallbackRows(signal)
    if (models.length === 0) models = fromRaw.rows
    // Both sources failed: surface the raw probe's failure instead of caching
    // an empty roster as if the CLI had genuinely offered no models.
    if (models.length === 0 && error !== undefined) {
      throw new LlmError(
        `codebuddy: the CLI model catalogue is unavailable: ${messageOf(error)}`,
        'TRANSPORT',
        { cause: error instanceof Error ? error : undefined },
      )
    }
    return { models, windows, outputs, reasoning, fetchedAt: now() }
  }

  function begin(signal?: AbortSignal): Promise<Catalog> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new LlmError(TIMEOUT_MESSAGE, 'TIMEOUT')), timeoutMs)
    timer.unref?.()
    const forward = () => {
      if (signal !== undefined) controller.abort(abortReason(signal, ABORT_MESSAGE))
    }
    if (signal?.aborted === true) forward()
    else signal?.addEventListener('abort', forward, { once: true })
    const work = probe(controller.signal)
      .then(catalog => { cached = catalog; return catalog })
      .finally(() => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', forward)
        inflight = undefined
      })
    inflight = work
    return work
  }

  const shared = (candidate: Promise<Catalog>, signal: AbortSignal | undefined): Promise<Catalog> =>
    signal === undefined ? candidate : untilAborted(candidate, signal, ABORT_MESSAGE)

  return {
    load(signal) {
      if (signal?.aborted === true) return Promise.reject(abortReason(signal, ABORT_MESSAGE))
      const hit = cached
      if (hit !== undefined && now() - hit.fetchedAt < ttlMs) return Promise.resolve(hit)
      return shared(inflight ?? begin(signal), signal)
    },
    refresh(signal) {
      if (signal?.aborted === true) return Promise.reject(abortReason(signal, ABORT_MESSAGE))
      cached = undefined
      return shared(inflight ?? begin(signal), signal)
    },
  }
}

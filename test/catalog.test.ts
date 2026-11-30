/**
 * Catalogue loader behavior: TTL, single-flight, explicit refresh, abort and
 * timeout, and the raw-first / projected-fallback row resolution. These are
 * the properties that made the old inline cache return a stale Promise
 * forever and let a hung CLI probe outlive its timeout.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { createCatalogLoader } from '../src/catalog.ts'
import type { CatalogDeps, RawCatalogModel } from '../src/catalog.ts'

const model = (id: string, extra: Partial<RawCatalogModel> = {}): RawCatalogModel => ({ id, name: id.toUpperCase(), ...extra })

/** A promise plus its resolver, for holding a probe open. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(settle => { resolve = settle })
  return { promise, resolve }
}

describe('createCatalogLoader', () => {
  it('caches a successful probe for the TTL and probes again afterwards', async () => {
    let clock = 0
    let calls = 0
    const loader = createCatalogLoader({
      readRaw: async () => { calls += 1; return [model('a')] },
      ttlMs: 100,
      now: () => clock,
    })
    assert.equal((await loader.load()).models.length, 1)
    assert.equal((await loader.load()).models.length, 1)
    assert.equal(calls, 1, 'second load within the TTL is served from cache')
    clock = 100
    await loader.load()
    assert.equal(calls, 2, 'an expired entry probes again')
  })

  it('single-flights concurrent loads', async () => {
    const gate = deferred<readonly RawCatalogModel[]>()
    let calls = 0
    const loader = createCatalogLoader({
      readRaw: () => { calls += 1; return gate.promise },
    })
    const [a, b, c] = [loader.load(), loader.load(), loader.load()]
    gate.resolve([model('a')])
    const results = await Promise.all([a, b, c])
    assert.equal(calls, 1, 'three callers share one probe')
    assert.ok(results.every(catalog => catalog.models.length === 1))
  })

  it('refresh() ignores the cached entry and probes again', async () => {
    let calls = 0
    const loader = createCatalogLoader({ readRaw: async () => { calls += 1; return [model(`m${calls}`)] } })
    assert.equal((await loader.load()).models[0]?.id, 'm1')
    assert.equal((await loader.load()).models[0]?.id, 'm1')
    assert.equal((await loader.refresh()).models[0]?.id, 'm2')
    assert.equal(calls, 2)
  })

  it('clears the in-flight probe when it fails, so the next load retries', async () => {
    let calls = 0
    const loader = createCatalogLoader({
      readRaw: async () => {
        calls += 1
        if (calls === 1) throw new Error('CLI crashed')
        return [model('a')]
      },
    })
    await assert.rejects(loader.load(), /catalogue is unavailable/)
    const catalog = await loader.load()
    assert.equal(calls, 2, 'the failure did not poison the next probe')
    assert.equal(catalog.models.length, 1)
  })

  it('rejects ABORTED when the caller aborts, and recovers on the next load', async () => {
    const gate = deferred<readonly RawCatalogModel[]>()
    let calls = 0
    const loader = createCatalogLoader({
      readRaw: () => { calls += 1; return gate.promise },
    })
    const controller = new AbortController()
    const pending = loader.load(controller.signal)
    controller.abort()
    await assert.rejects(pending, (error: any) => error.code === 'ABORTED')
    gate.resolve([model('a')])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal((await loader.load()).models.length, 1)
    assert.equal(calls, 2, 'the aborted probe did not leave a stuck single-flight')
  })

  it('rejects TIMEOUT when the probe outlives the budget', async () => {
    const loader = createCatalogLoader({ readRaw: () => new Promise(() => {}), timeoutMs: 20 })
    await assert.rejects(loader.load(), (error: any) => error.code === 'TIMEOUT')
  })

  it('derives rows, windows and reasoning from the raw roster alone', async () => {
    let rowProbes = 0
    const loader = createCatalogLoader({
      readRaw: async () => [
        model('wide', { maxInputTokens: 1_000_000, maxOutputTokens: 131_072, description: 'wide one' }),
        model('reasoning', { reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high', canDisableThinking: true } }),
        model('disabled-model', { disabled: true }),
        { id: '' },
      ],
      readRows: async () => { rowProbes += 1; return [] },
    })
    const catalog = await loader.load()
    assert.deepEqual(catalog.models.map(entry => entry.id), ['wide', 'reasoning'], 'disabled and empty ids are dropped')
    assert.equal(catalog.models[0]?.name, 'WIDE')
    assert.equal(catalog.models[0]?.description, 'wide one · 上下文 1000K')
    assert.equal(catalog.models[0]?.provider, 'codebuddy')
    assert.equal(catalog.windows.get('wide'), 1_000_000)
    assert.equal(catalog.outputs.get('wide'), 131_072, 'the output ceiling travels with the model')
    assert.deepEqual(catalog.reasoning.get('reasoning'), {
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      canDisableThinking: true,
    })
    assert.equal(rowProbes, 0, 'a raw roster with display text needs no second probe')
  })

  it('advertises the credit multiplier as the badge and marks free models as a benefit', async () => {
    const loader = createCatalogLoader({
      readRaw: async () => [
        model('paid', { credits: 'x0.29 credits' }),
        model('free', { credits: 'x0.00 credits' }),
        model('odd', { credits: 'mystery' }),
        model('plain'),
        // The CLI omits the "credits" suffix on some rosters (kimi-k3-2).
        model('suffixless', { credits: 'x1.62' }),
      ],
      readRows: async () => [],
    })
    const catalog = await loader.load()
    const byId = new Map(catalog.models.map(entry => [entry.id, entry]))
    assert.deepEqual(byId.get('paid')?.badge, { text: '×0.29', tone: 'neutral' })
    assert.deepEqual(byId.get('free')?.badge, { text: { en: 'Free', zh: '免费' }, tone: 'success' })
    assert.deepEqual(byId.get('suffixless')?.badge, { text: '×1.62', tone: 'neutral' }, 'the credits suffix is optional')
    assert.equal(byId.get('odd')?.badge, undefined, 'an unparseable credit string carries no badge')
    assert.equal(byId.get('plain')?.badge, undefined)
  })

  it('composes the description from locale blurbs, default flag, effort and window', async () => {
    const loader = createCatalogLoader({
      readRaw: async () => [
        model('big', {
          descriptionZh: '大杯旗舰', descriptionEn: 'Big flagship',
          maxInputTokens: 960_000, isDefault: true,
          reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high' },
        }),
        model('en-only', { descriptionEn: 'English only', maxInputTokens: 128_000 }),
        model('facts-only', { maxInputTokens: 200_000, reasoning: { supportedEfforts: ['high'], defaultEffort: 'high' } }),
      ],
      readRows: async () => [],
    })
    const catalog = await loader.load()
    const byId = new Map(catalog.models.map(entry => [entry.id, entry]))
    assert.equal(byId.get('big')?.description, '大杯旗舰 · 官方默认 · 默认思考 high · 上下文 960K')
    assert.equal(byId.get('en-only')?.description, 'English only · 上下文 128K', 'English is the fallback blurb')
    assert.equal(byId.get('facts-only')?.description, '默认思考 high · 上下文 200K', 'facts alone still describe the model')
  })

  it('falls back to the projected rows when the raw roster carries no display text', async () => {
    const loader = createCatalogLoader({
      readRaw: async () => [{ id: 'bare', maxInputTokens: 128_000 }],
      readRows: async () => [{ value: 'bare', displayName: 'Bare Model', description: 'projected' }],
    })
    const catalog = await loader.load()
    assert.deepEqual(catalog.models, [{ provider: 'codebuddy', id: 'bare', name: 'Bare Model', description: 'projected' }])
    assert.equal(catalog.windows.get('bare'), 128_000, 'the window still comes from the raw roster')
  })

  it('keeps bare-id rows when the fallback probe also fails', async () => {
    const loader = createCatalogLoader({
      readRaw: async () => [{ id: 'bare' }],
      readRows: async () => { throw new Error('no control channel') },
    })
    const catalog = await loader.load()
    assert.deepEqual(catalog.models, [{ provider: 'codebuddy', id: 'bare', name: 'bare' }])
  })

  it('reads its dependencies at probe time, so a later config change is picked up', async () => {
    let region = 'internal'
    const deps: CatalogDeps = {
      readRaw: async () => [model(region)],
    }
    const loader = createCatalogLoader(deps)
    assert.equal((await loader.load()).models[0]?.id, 'internal')
    region = 'ioa'
    assert.equal((await loader.refresh()).models[0]?.id, 'ioa')
  })
})

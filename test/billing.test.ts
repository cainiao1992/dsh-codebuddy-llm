/**
 * Credit-balance aggregation tests. `summarizeRows` is the pure core of the
 * unofficial billing adapter: every accepted layout and every rejection path
 * is pinned here, because a wrong number is worse than "unavailable".
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { readBalance, readExpiringCredits, summarizeRows } from '../src/billing.ts'

describe('summarizeRows', () => {
  it('sums the nested accounts layout, accepting string and numeric quotas', () => {
    const result = summarizeRows([
      { CycleCapacitySizePrecise: 100, CycleCapacityRemainPrecise: 30, unit: 'credits' },
      { CycleCapacitySize: '50', CycleCapacityRemain: '20' },
    ], 'accounts')
    assert.deepEqual(result, { total: 150, remaining: 50 })
  })

  it('sums the flat resources layout', () => {
    const result = summarizeRows([
      { total: 10, remaining: 4, unit: '积分' },
      { total: 5, remaining: 5 },
    ], 'resources')
    assert.deepEqual(result, { total: 15, remaining: 9 })
  })

  it('returns zero for an empty page', () => {
    assert.deepEqual(summarizeRows([], 'accounts'), { total: 0, remaining: 0 })
  })

  it('rejects a row that is not an object', () => {
    const result = summarizeRows([42], 'accounts')
    assert.ok('error' in result)
  })

  it('rejects an infinite grant instead of folding it into a finite sum', () => {
    const result = summarizeRows([{ Unlimited: true, CycleCapacitySizePrecise: 1 }], 'accounts')
    assert.ok('error' in result && /无限/.test(result.error))
  })

  it('rejects an unknown unit', () => {
    const result = summarizeRows([{ total: 10, remaining: 1, unit: 'usd' }], 'resources')
    assert.ok('error' in result && /单位/.test(result.error))
  })

  it('rejects missing or invalid quota fields instead of estimating', () => {
    assert.ok('error' in summarizeRows([{ CycleCapacitySizePrecise: 10 }], 'accounts'))
    assert.ok('error' in summarizeRows([{ total: 'n/a', remaining: 1 }], 'resources'))
  })

  it('rejects a remaining amount larger than the grant', () => {
    const result = summarizeRows([{ total: 1, remaining: 2 }], 'resources')
    assert.ok('error' in result)
  })

  it('rejects a sum beyond the safe integer range', () => {
    const row = { total: Number.MAX_SAFE_INTEGER, remaining: Number.MAX_SAFE_INTEGER }
    const result = summarizeRows([row, row], 'resources')
    assert.ok('error' in result && /安全范围/.test(result.error))
  })
})

describe('readExpiringCredits', () => {
  /** Standard envelope the gateway answers with (nested accounts layout). */
  const envelope = (rows: readonly unknown[], total = rows.length) => ({
    code: 0,
    data: { Response: { Data: { Accounts: rows, TotalCount: total } } },
  })
  const credits = (size: number | string, left: number | string) => ({ CycleCapacitySizePrecise: size, CycleCapacityRemainPrecise: left, unit: 'credits' })

  /** Fetch stub that records request bodies and answers one envelope per call. */
  function stubFetch(pages: readonly unknown[][]): { calls: { url: string; body: Record<string, unknown> }[]; fetcher: typeof fetch } {
    const calls: { url: string; body: Record<string, unknown> }[] = []
    const responses = [...pages]
    const fetcher = (async (url: any, init?: any) => {
      calls.push({ url: String(url), body: JSON.parse(init.body as string) })
      const rows = responses.shift() ?? []
      return new Response(JSON.stringify(envelope(rows, rows.length === 0 ? 0 : undefined)), { status: 200 })
    }) as unknown as typeof fetch
    return { calls, fetcher }
  }

  it('narrows the package-end window to now + 72h', async () => {
    const { calls, fetcher } = stubFetch([[]])
    const before = Date.now()
    const result = await readExpiringCredits({ token: 't', uid: 'u' }, undefined, fetcher)
    const after = Date.now()
    assert.equal(result.ok, true)
    const begin = new Date(calls[0]?.body.PackageEndTimeRangeBegin as string).getTime()
    const end = new Date(calls[0]?.body.PackageEndTimeRangeEnd as string).getTime()
    assert.ok(begin >= before - 5_000 && begin <= after + 5_000, 'window opens at now')
    assert.ok(end >= before + 72 * 3_600_000 - 5_000 && end <= after + 72 * 3_600_000 + 5_000, 'window closes at now + 72h')
  })

  it('reads an empty window as a normal zero, not an error', async () => {
    const { fetcher } = stubFetch([[]])
    const result = await readExpiringCredits({ token: 't', uid: 'u' }, undefined, fetcher)
    assert.deepEqual(result, { ok: true, remaining: 0, windowHours: 72 })
  })

  it('sums the credits of grants expiring inside the window', async () => {
    const { fetcher } = stubFetch([[credits(100, 30), credits('50', '20')]])
    const result = await readExpiringCredits({ token: 't', uid: 'u' }, undefined, fetcher)
    assert.deepEqual(result, { ok: true, remaining: 50, windowHours: 72 })
  })

  it('stays fail-soft on auth rejection', async () => {
    const fetcher = (async () => new Response('{"code":401}', { status: 200 })) as unknown as typeof fetch
    const result = await readExpiringCredits({ token: 't', uid: 'u' }, undefined, fetcher)
    assert.deepEqual(result, { ok: false, reason: 'auth-required', error: '认证失败；请在官方客户端重新登录' })
  })

  it('keeps the full-window balance read independent of the expiring window', async () => {
    const { calls, fetcher } = stubFetch([[credits(100, 30)]])
    const result = await readBalance({ token: 't', uid: 'u' }, undefined, fetcher)
    assert.equal(result.ok, true)
    assert.ok(calls[0] !== undefined && new Date(calls[0].body.PackageEndTimeRangeEnd as string).getTime() > Date.now() + 365 * 24 * 3_600_000, 'the default balance window still spans years')
  })
})

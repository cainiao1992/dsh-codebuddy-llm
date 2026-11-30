/**
 * Credit-balance aggregation tests. `summarizeRows` is the pure core of the
 * unofficial billing adapter: every accepted layout and every rejection path
 * is pinned here, because a wrong number is worse than "unavailable".
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { summarizeRows } from '../src/billing.ts'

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

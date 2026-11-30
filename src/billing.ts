/**
 * Read-only adapter for the official CodeBuddy credit-balance endpoint.
 *
 * This is a protocol adapter over an UNDOCUMENTED endpoint
 * (`https://www.codebuddy.cn/v2/billing/meter/get-user-resource`), verified
 * against observed traffic by the sibling bundle dsh-subagent-codebuddy-code
 * (this module is its TypeScript port). The official CLI does not expose the
 * credit balance through the SDK. Because the endpoint is unofficial, every
 * response is validated strictly and anything unexpected fails soft with a
 * reason — the page shows "unavailable" rather than a wrong number.
 *
 * The request never carries anything but the caller-supplied credentials, and
 * nothing here touches the CLI process or its login.
 *
 * @module dsh-codebuddy-llm/billing
 */

/** The endpoint only exists on the China regional gateway. */
export const BALANCE_ENDPOINT = 'https://www.codebuddy.cn/v2/billing/meter/get-user-resource'

const PAGE_SIZE = 100
const MAX_PAGES = 5
const MAX_RESPONSE_BYTES = 1024 * 1024

/** One balance read must not hold the settings page open indefinitely. */
const BALANCE_TIMEOUT_MS = 15_000

type RowFormat = 'accounts' | 'resources'

export type BalanceProjection =
  | { ok: true; total: number; remaining: number; used: number; unit: string }
  | { ok: false; reason: 'auth-required' | 'unavailable'; error: string }

/** The expiring-credits read: a normal zero means no grant expires in the window. */
export type ExpiringProjection =
  | { ok: true; remaining: number; windowHours: number }
  | { ok: false; reason: 'auth-required' | 'unavailable'; error: string }

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Coerce a JSON value into a safe non-negative integer-like number. */
function amount(value: unknown): number | undefined {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return undefined
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 && number <= Number.MAX_SAFE_INTEGER
    ? number
    : undefined
}

/**
 * Aggregate one page of resource rows into totals.
 *
 * Two response layouts are known from observed traffic: a nested
 * `Response.Data.Accounts` layout (with TotalCount) and a flat
 * `data.resources` layout. Per-row the unit must be credits, infinite grants
 * are rejected, and `total >= remaining` must hold — anything else fails with
 * a reason instead of producing a wrong balance.
 */
export function summarizeRows(rows: readonly unknown[], format: RowFormat): { total: number; remaining: number } | { error: string } {
  let total = 0
  let remaining = 0
  const quota = (row: Record<string, unknown>, keys: readonly string[]): number | undefined => {
    for (const key of keys) {
      const value = amount(row[key])
      if (value !== undefined) return value
    }
    return undefined
  }
  for (const value of rows) {
    const row = object(value)
    if (!row) return { error: '积分资源行不是对象' }
    if (row.Unlimited === true || row.unlimited === true) return { error: '资源包含无限配额，无法统计' }
    for (const key of ['unit', 'Unit']) {
      if (row[key] !== undefined && row[key] !== 'credits' && row[key] !== '积分') {
        return { error: `资源单位不受支持：${String(row[key])}` }
      }
    }
    const size = format === 'resources'
      ? amount(row.total)
      : quota(row, ['CycleCapacitySizePrecise', 'CycleCapacitySize', 'CapacitySizePrecise', 'CapacitySize'])
    const left = format === 'resources'
      ? amount(row.remaining)
      : quota(row, ['CycleCapacityRemainPrecise', 'CycleCapacityRemain', 'CapacityRemainPrecise', 'CapacityRemain'])
    if (size === undefined || left === undefined || left > size) {
      return { error: '积分字段缺失或无效；不使用估算值' }
    }
    total += size
    remaining += left
    if (!Number.isFinite(total) || total > Number.MAX_SAFE_INTEGER || remaining > Number.MAX_SAFE_INTEGER) {
      return { error: '积分数值超出安全范围' }
    }
  }
  return { total, remaining }
}

/**
 * Read the credit balance for one account.
 *
 * Paginates the resource list (at most 5 pages of 100) and sums the remaining
 * and total credits across grants. Any unknown envelope, unit, pagination
 * inconsistency or oversized response fails soft with a reason. Never rejects.
 */
export async function readBalance(
  credentials: { token?: unknown; uid?: unknown },
  signal?: AbortSignal,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
  hours: number = 24 * 365 * 100,
): Promise<BalanceProjection> {
  const authFailure = (message: string): BalanceProjection => ({ ok: false, reason: 'auth-required', error: message })
  const unavailable = (message: string): BalanceProjection => ({ ok: false, reason: 'unavailable', error: message })
  const complete = (total: number, remaining: number): BalanceProjection => ({
    ok: true,
    total,
    remaining,
    used: Math.max(0, total - remaining),
    unit: '积分',
  })

  if (typeof credentials?.token !== 'string' || typeof credentials?.uid !== 'string') {
    return unavailable('缺少余额查询所需的账户凭据')
  }
  const token: string = credentials.token
  const uid: string = credentials.uid

  const localTime = (date: Date): string => {
    const pad = (value: number): string => String(value).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('timed out')), BALANCE_TIMEOUT_MS)
  timer.unref?.()
  const onSignalAbort = () => controller.abort(new Error('cancelled'))
  signal?.addEventListener('abort', onSignalAbort, { once: true })

  try {
    const now = new Date()
    const end = new Date(now.getTime() + hours * 3_600_000)
    let total = 0
    let remaining = 0
    let count = 0
    let format: RowFormat | undefined
    let expectedCount: number | undefined

    for (let page = 1; page <= MAX_PAGES; page += 1) {
      let response: Response
      try {
        response = await fetcher(BALANCE_ENDPOINT, {
          method: 'POST', redirect: 'error', signal: controller.signal,
          headers: {
            Authorization: `Bearer ${token}`,
            'X-User-Id': uid,
            'Content-Type': 'application/json',
            Accept: 'application/json, text/plain, */*',
          },
          body: JSON.stringify({
            PageNumber: page, PageSize: PAGE_SIZE, ProductCode: 'p_tcaca', Status: [0, 3],
            PackageEndTimeRangeBegin: localTime(now), PackageEndTimeRangeEnd: localTime(end),
          }),
        })
      } catch {
        return unavailable('余额查询请求失败；请检查网络')
      }

      if (response.status === 401 || response.status === 403) {
        return authFailure('认证失败；请在官方客户端重新登录')
      }
      if (!response.ok || response.redirected || (response.url && response.url !== BALANCE_ENDPOINT)) {
        return unavailable('余额查询请求被重定向或拒绝')
      }
      const text = await response.text()
      if (text.length > MAX_RESPONSE_BYTES) return unavailable('余额响应过大')
      let payload: unknown
      try { payload = JSON.parse(text) } catch { return unavailable('余额响应不是 JSON') }
      const envelope = object(payload)
      if (!envelope) return unavailable('余额响应格式未知')
      const code = envelope.code === undefined ? undefined : Number(envelope.code)
      if (code === 401 || code === 403) return authFailure('认证失败；请在官方客户端重新登录')
      if (code !== undefined && code !== 0 && code !== 200) return unavailable('官方接口未返回已知成功状态')

      const data = object(envelope.data ?? envelope)
      const responseData = object(data?.Response ?? data)
      if (responseData?.Error) return unavailable('官方接口返回错误')
      const accountsData = object(responseData?.Data ?? responseData)
      format = Array.isArray(accountsData?.Accounts) ? 'accounts'
        : Array.isArray(data?.resources) ? 'resources' : undefined
      if (!format) return unavailable('积分资源格式未知')
      const rows = format === 'accounts' ? accountsData?.Accounts : data?.resources
      if (!Array.isArray(rows) || rows.length > PAGE_SIZE) return unavailable('分页格式无效')

      const reported = accountsData?.TotalCount ?? responseData?.TotalCount ?? data?.totalCount
      if (reported !== undefined) {
        const parsed = amount(reported)
        if (parsed === undefined || !Number.isSafeInteger(parsed)
          || (expectedCount !== undefined && expectedCount !== parsed)) {
          return unavailable('分页总数无效或变化，无法确认完整积分')
        }
        expectedCount = parsed
      }

      if (rows.length === 0) {
        if (count === 0) {
          // A full-window read finding nothing means the account exposes no
          // grants at all (cannot infer zero); a narrow window legitimately
          // finding nothing is the normal "nothing expires soon".
          return unavailable(hours >= 8760
            ? '未返回个人积分资源；不能据此推断零余额'
            : '窗口内没有即将到期的积分包')
        }
        if (expectedCount !== undefined && count !== expectedCount) {
          return unavailable('分页提前结束，无法确认完整积分')
        }
        return complete(total, remaining)
      }

      const summed = summarizeRows(rows, format)
      if ('error' in summed) return unavailable(summed.error)
      total += summed.total
      remaining += summed.remaining
      count += rows.length
      if (expectedCount !== undefined) {
        if (count > expectedCount) return unavailable('资源数量超过分页总数')
        if (count === expectedCount) return complete(total, remaining)
      } else if (rows.length < PAGE_SIZE) {
        return complete(total, remaining)
      }
    }
    return unavailable('分页超过安全上限，无法确认完整积分')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onSignalAbort)
  }
}

/**
 * Credits in grants that expire within the next 72 hours.
 *
 * The same paginated query as the balance read with the package-end window
 * narrowed to now + 72h — the CLI's own UI shows the same figure. An empty
 * window is a normal success (0), not an error. Never rejects.
 */
export async function readExpiringCredits(
  credentials: { token?: unknown; uid?: unknown },
  signal?: AbortSignal,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
): Promise<ExpiringProjection> {
  const result = await readBalance(credentials, signal, fetcher, 72)
  if (result.ok) return { ok: true, remaining: result.remaining, windowHours: 72 }
  return result.error === '窗口内没有即将到期的积分包'
    ? { ok: true, remaining: 0, windowHours: 72 }
    : { ok: false, reason: result.reason, error: result.error }
}

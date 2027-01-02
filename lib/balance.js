import { normalizeBaseUrl, profileHeaders } from './connection.js'

// Only render known fields. Gateways can echo secrets or HTML in errors.
function number(value) {
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value)
  return Number.isFinite(value) ? value : undefined
}

function amount(value, unit) {
  const prefix = { USD: '$', CNY: '¥', EUR: '€' }
  const currency = Object.hasOwn(prefix, unit) ? prefix[unit] : ''
  const digits = currency ? 2 : 0
  const text = Math.abs(value) > 0 && Math.abs(value) < 0.0001
    ? (value < 0 ? '−' : '') + '<0.0001'
    : value.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: 4 })
  return currency + text + (unit === 'TOKENS' ? ' tokens' : '')
}

function usageResult(data) {
  if (!data || data.error || data.success === false) return
  if (data.isValid === false) return { error: 'Key 不可用' }
  const balance = number(data.balance)
  const remaining = number(data.quota?.remaining) ?? number(data.remaining)
  if (data.mode === 'quota_limited' || data.quota?.remaining != null) {
    if (remaining !== undefined) return { text: 'Key 剩余 ' + amount(remaining, data.quota?.unit ?? data.unit) }
    if (data.rate_limits?.length) return { text: '仅提供周期限额' }
  }
  if (balance !== undefined) return { text: '账户余额 ' + amount(balance, data.unit) }
  if (remaining !== undefined) {
    const label = data.subscription ? '套餐剩余 ' : '剩余额度 '
    return { text: label + amount(remaining, data.unit) }
  }
}

// New API reports raw quota units. A site's conversion rate and currency
// can differ from the defaults, so leave the value in points if unspecified.
function quotaAmount(value, settings) {
  const scale = number(settings?.quota_per_unit)
  const unit = settings?.quota_display_type
  if (unit === 'TOKENS') return amount(value, unit)
  if (scale > 0 && unit === 'USD') return amount(value / scale, unit)
  const rate = number(settings?.usd_exchange_rate)
  if (scale > 0 && unit === 'CNY' && rate > 0) return amount(value / scale * rate, unit)
  return amount(value) + ' 点'
}

async function readJson(url, headers, signal) {
  const res = await fetch(url, { method: 'GET', headers, signal, redirect: 'manual', credentials: 'omit', cache: 'no-store' })
  if (!res.ok || !res.body || res.headers.get('content-type')?.includes('text/html')) {
    await res.body?.cancel()
    return { status: res.status }
  }
  const chunks = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.length
    if (size > 512 * 1024) return { status: res.status }
    chunks.push(chunk)
  }
  let data
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch {}
  return { status: res.status, data }
}

function httpError(status) {
  if (status === 401 || status === 403) return { error: '无查询权限 · HTTP ' + status }
  if (status === 429) return { error: '查询限流，请稍后重试' }
  if (status >= 500) return { error: '查询失败 · HTTP ' + status }
  return { error: '未提供余额接口' }
}

async function tokenResult(root, headers, signal) {
  const { status, data } = await readJson(root + '/api/usage/token/', headers, signal)
  if (status !== 200) return httpError(status)
  const token = data?.data
  if (data?.code === false || data?.success === false || token?.object !== 'token_usage') return httpError(status)
  const account = number(token.user_quota?.total_available)
  const remaining = number(token.total_available)
  const unlimited = token.unlimited_quota === true
  if (account === undefined && unlimited) return { text: 'Key 未设限 · 账户余额未提供' }
  if (account === undefined && remaining === undefined) return httpError(status)
  // This is a public endpoint. No API key or custom headers are needed.
  const info = await readJson(root + '/api/status', { Accept: 'application/json' }, signal).catch(() => undefined)
  const settings = info?.data?.data
  const parts = []
  if (account !== undefined) parts.push('账户余额 ' + quotaAmount(account, settings))
  if (!unlimited && remaining !== undefined) parts.push('Key 剩余 ' + quotaAmount(remaining, settings))
  return { text: parts.join(' · ') }
}

export async function queryBalance(profile, cancel) {
  if (!profile.apiKey) return { error: '缺少 API Key' }
  let base
  try { base = normalizeBaseUrl(profile.baseUrl) } catch { return { error: '接口地址无效' } }
  const timeout = AbortSignal.timeout(10000)
  const signal = cancel ? AbortSignal.any([cancel, timeout]) : timeout
  try {
    const headers = { ...profileHeaders(profile), Accept: 'application/json', Authorization: 'Bearer ' + profile.apiKey }
    const { data, status } = await readJson(base + '/usage', headers, signal)
    if (![200, 404, 405].includes(status)) return httpError(status)
    const result = usageResult(data)
    if (result) return result
    // Keep the gateway's path prefix, including installations below /gateway/v1.
    return await tokenResult(base.replace(/\/v1$/, ''), headers, signal)
  } catch {
    return { error: cancel?.aborted ? '已取消查询' : timeout.aborted ? '查询超时' : '余额查询失败' }
  }
}

// The result belongs to the panel and connection, never to a reusable profile ID.
export function balancePanel(readProfile, refresh) {
  const results = new Map()
  let running
  const close = () => {
    running?.abort()
    results.clear()
  }

  function label(profile) {
    const entry = results.get(profile.id)
    if (!entry || entry.connection !== profile.connection) return
    if (entry.error) return entry.error
    const time = new Date(entry.at).toTimeString().slice(0, 5)
    return entry.text + ' · ' + time
  }

  function check(profiles) {
    if (!profiles.length || running) return []
    const queue = profiles.map(({ id, connection }) => ({ id, connection }))
    return {
      pending: { label: '正在查询余额…', timeoutMs: 60000 },
      result: async signal => {
        if (running || signal?.aborted) return []
        const controller = new AbortController()
        running = controller
        const cancel = () => controller.abort()
        signal?.addEventListener('abort', cancel, { once: true })
        const timer = setTimeout(cancel, 52000)
        let done = 0, failed = 0
        async function worker() {
          while (queue.length && !controller.signal.aborted) {
            const { id, connection } = queue.shift()
            const profile = readProfile(id)
            if (profile?.connection !== connection) continue
            const result = await queryBalance(profile, controller.signal)
            if (controller.signal.aborted || readProfile(id)?.connection !== connection) continue
            results.set(id, { ...result, connection, at: Date.now() })
            if (result.error) failed++
            done++
          }
        }
        try {
          await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker))
          if (!signal?.aborted) {
            const note = controller.signal.aborted ? '查询已停止' : done ? '已查询 ' + done + ' 个档位' : '档位已变化，请重新查询'
            refresh(note + (failed ? ' · ' + failed + ' 个未查到' : ''))
          }
          return []
        } finally {
          clearTimeout(timer)
          signal?.removeEventListener('abort', cancel)
          running = undefined
        }
      },
    }
  }
  return { label, check, close }
}

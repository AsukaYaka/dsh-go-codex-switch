import { test } from 'node:test'
import assert from 'node:assert/strict'
import { balancePanel, queryBalance } from '../lib/balance.js'

const profile = { id: 'a', connection: 'original', baseUrl: 'https://api.example.test/gateway/v1', apiKey: 'sample-key' }

test('account, API key, package and zero balances are distinct, no usage is mistaken for remaining', async t => {
  const cases = [
    [{ mode: 'unrestricted', balance: 0, remaining: 12, unit: 'USD' }, '账户余额 $0.00'],
    [{ mode: 'quota_limited', quota: { remaining: '0.015', unit: 'USD' }, balance: 13 }, 'Key 剩余 $0.015'],
    [{ mode: 'unrestricted', subscription: {}, remaining: 28, unit: 'CNY' }, '套餐剩余 ¥28.00'],
    [{ balance: null, remaining: '25', unit: 'TOKENS' }, '剩余额度 25 tokens'],
  ]
  let data
  t.mock.method(globalThis, 'fetch', async () => Response.json(data))
  for (const [response, expected] of cases) {
    data = response
    assert.deepEqual(await queryBalance(profile), { text: expected })
  }
  data = { error: 'sample-key', usage: 999, remaining: null, balance: '' }
  assert.deepEqual(await queryBalance(profile), { error: '未提供余额接口' })
})

test('New API uses site-specific conversion and requests public settings without credentials', async t => {
  let settings = { quota_per_unit: 100, quota_display_type: 'CNY', usd_exchange_rate: 7 }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, ...options })
    if (url.endsWith('/v1/usage')) return new Response('not here', { status: 404 })
    if (url.endsWith('/api/status')) return Response.json({ data: settings })
    return Response.json({ data: { object: 'token_usage', user_quota: { total_available: 900 }, total_available: 50, unlimited_quota: false } })
  })
  const result = await queryBalance({ ...profile, extraHeaders: { 'X-Test': 'test-value' } })
  assert.equal(result.text, '账户余额 ¥63.00 · Key 剩余 ¥3.50')
  assert.deepEqual(calls.map(c => c.url), ['v1/usage', 'api/usage/token/', 'api/status'].map(path => 'https://api.example.test/gateway/' + path))
  assert.ok(calls.every(c => c.redirect === 'manual' && c.method === 'GET'))
  assert.equal(calls[1].headers.Authorization, 'Bearer sample-key')
  assert.deepEqual(calls[2].headers, { Accept: 'application/json' })
  settings = {}
  assert.equal((await queryBalance(profile)).text, '账户余额 900 点 · Key 剩余 50 点')
})

test('unlimited token does not imply unlimited funds or a zero wallet', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => url.endsWith('/v1/usage')
    ? new Response('<html>', { headers: { 'Content-Type': 'text/html' } })
    : Response.json({ data: { object: 'token_usage', total_available: 0, unlimited_quota: true } }))
  assert.equal((await queryBalance(profile)).text, 'Key 未设限 · 账户余额未提供')
  assert.equal(fetch.mock.callCount(), 2)
})

test('redirects, server failures and rejected credentials stop without leaking the response', async t => {
  let status
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('sample-key', { status, headers: { Location: 'https://unrelated.example.test/' } }))
  for (status of [302, 401, 403, 429, 503]) {
    const result = await queryBalance(profile)
    assert.ok(result.error)
    assert.doesNotMatch(result.error, /sample-key|unrelated/)
  }
  assert.equal(fetch.mock.callCount(), 5)
})

test('profile replacement during a lookup cannot attach a balance to a new key', async t => {
  const gate = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', () => gate.promise)
  let current = profile
  const view = balancePanel(() => current, () => {})
  const pending = view.check([profile]).result()
  current = { ...profile, connection: 'new' }
  gate.resolve(Response.json({ balance: 180, unit: 'USD' }))
  await pending
  assert.equal(view.label(current), undefined)
  assert.equal(view.label(profile), undefined)
})

test('batch queries limit concurrency and abort outstanding requests on close', async t => {
  const profiles = Array.from({ length: 8 }, (_, i) => ({ ...profile, id: i }))
  const signals = []
  t.mock.method(globalThis, 'fetch', (_, { signal }) => new Promise((resolve, reject) => {
    signals.push(signal)
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  }))
  const view = balancePanel(id => profiles[id], () => {})
  const pending = view.check(profiles).result()
  assert.equal(signals.length, 4)
  view.close()
  await pending
  assert.equal(signals.length, 4)
  assert.ok(signals.every(signal => signal.aborted))
})

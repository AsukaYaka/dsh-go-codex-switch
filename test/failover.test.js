import { test } from 'node:test'
import assert from 'node:assert/strict'
import { channelFailure } from '../lib/failover.js'

const balanceFailure = 'unexpected status 403 Forbidden: {"code":"INSUFFICIENT_BALANCE","message":"Insufficient account balance"}, url: https://api.example.test request id: example-request'

test('the reported balance failure is a channel error with or without its transport category', () => {
  for (const category of ['http-connection-failed', undefined, 'other', 'unknown', 'http-error']) {
    assert.equal(channelFailure({ kind: 'error', category, message: balanceFailure }), true, String(category))
  }
})

test('generic terminal errors recognize bounded balance codes and account balance messages', () => {
  for (const category of [undefined, 'other', 'unknown', 'http-error']) {
    for (const message of ['INSUFFICIENT_BALANCE', '{"code":"insufficient_balance"}', 'Insufficient account balance', 'Insufficient balance']) {
      assert.equal(channelFailure({ kind: 'error', category, message }), true, String(category) + ': ' + message)
    }
  }
  for (const message of ['INSUFFICIENT_BALANCE_BACKUP', 'INSUFFICIENT_BALANCES', 'Insufficient account balances', 'Sufficient account balance', 'Balance lookup failed']) {
    assert.equal(channelFailure({ kind: 'error', message }), false, message)
  }
  assert.equal(channelFailure({ kind: 'error', message: 'x'.repeat(2048) + ' INSUFFICIENT_BALANCE' }), false)
})

test('balance messages do not override terminal kind or a known non-channel category', () => {
  for (const kind of [undefined, 'completed', 'interrupted', 'aborted', 'other']) {
    assert.equal(channelFailure({ kind, category: 'http-connection-failed', message: balanceFailure }), false, String(kind))
  }
  for (const category of ['context-window-exceeded', 'sandbox-error', 'invalid-request']) {
    assert.equal(channelFailure({ kind: 'error', category, message: balanceFailure }), false, category)
  }
})

test('context, moderation, cancellation and rejected input exclusions still precede channel errors', () => {
  for (const message of [
    'context_length_exceeded', 'context window exceeded', 'input too large', '上下文过长',
    'content_policy', 'safety', 'moderation', 'sandbox', 'cancelled', 'canceled', 'interrupted', '内容审核', '用户取消',
    'HTTP 400', 'status 413', 'status code: 422',
  ]) {
    for (const category of [undefined, 'http-connection-failed']) {
      assert.equal(channelFailure({ kind: 'error', category, message: message + ': INSUFFICIENT_BALANCE' }), false, message)
    }
  }
})

import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

// Load node:sqlite lazily so environments without it keep normal config-file switching.
let DatabaseSync
function loadSqlite() {
  if (DatabaseSync !== undefined) return DatabaseSync
  try {
    const req = createRequire(import.meta.url)
    ;({ DatabaseSync } = req('node:sqlite'))
  } catch {
    DatabaseSync = null
  }
  return DatabaseSync
}

export function threadIdFromScope(scope) {
  const raw = typeof scope?.sessionId === 'string' ? scope.sessionId.trim() : ''
  if (!raw || scope?.backend === 'dsh') return ''
  // DSH Go external session keys look like "<backendId>/<sessionId>".
  const tail = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  return /^[a-zA-Z0-9_-]{1,128}$/.test(tail) ? tail : ''
}

export function readThreadBinding(codexDir, scope) {
  const DB = loadSqlite()
  if (!DB) return { supported: false }
  const file = path.join(codexDir, 'state_5.sqlite')
  if (!fs.existsSync(file)) return { supported: true, threadId: '' }
  const tid = threadIdFromScope(scope)
  let db
  try {
    db = new DB(file, { open: true, readOnly: true })
    const rows = tid
      ? db.prepare('SELECT id, model, model_provider FROM threads WHERE id = ?').all(tid)
      : []
    if (rows.length === 1) {
      return { supported: true, threadId: tid, model: rows[0].model || '', provider: rows[0].model_provider || '' }
    }
    // Scope unavailable (e.g. opened from global features page): only safe to auto-update
    // the most recently active thread if there is exactly one.
    if (!tid) {
      const all = db.prepare('SELECT id, model, model_provider FROM threads ORDER BY COALESCE(updated_at_ms, updated_at * 1000) DESC LIMIT 2').all()
      if (all.length === 1) {
        return { supported: true, threadId: all[0].id, model: all[0].model || '', provider: all[0].model_provider || '', inferred: true }
      }
    }
    return { supported: true, threadId: '', rowsFound: rows.length }
  } catch {
    return { supported: true, error: true }
  } finally {
    try { db?.close() } catch {}
  }
}

// Update the thread row after the old app-server process has exited (or before restart).
// Never let WAL state overwrite our commit by using an immediate transaction on the main db.
export function writeThreadBinding(codexDir, threadId, model, provider) {
  if (!threadId || !model || !provider) return false
  const DB = loadSqlite()
  if (!DB) return false
  const file = path.join(codexDir, 'state_5.sqlite')
  if (!fs.existsSync(file)) return false
  let db
  try {
    db = new DB(file)
    db.exec('PRAGMA busy_timeout = 4000')
    const res = db.prepare('UPDATE threads SET model = ?, model_provider = ?, updated_at_ms = ?, updated_at = ? WHERE id = ?')
      .run(model, provider, Date.now(), Math.floor(Date.now() / 1000), threadId)
    return Number(res?.changes || 0) === 1
  } catch {
    return false
  } finally {
    try { db?.close() } catch {}
  }
}

// Switch a live DSH Go external session's model via the host's own agent service so that
// in-memory settings.model (used on automatic resume after reconnect) becomes the target model.
// Uses a one-off child context carrying a local owner peer, without mutating global context.
export async function switchLiveSessionModel(cordisCtx, scope, model, opts = {}) {
  const threadId = threadIdFromScope(scope)
  if (!threadId) return { attempted: false }
  const signal = new AbortController()
  const timer = setTimeout(() => signal.abort(), opts.timeoutMs || 12_000)
  try {
    const base = cordisCtx
    if (typeof base?.get !== 'function') return { attempted: false }
    // Probe service availability on base first (returns 'owner-required' if absent/unauthorized).
    if (typeof base.extend !== 'function') return { attempted: false }
    const callWithPeer = async (peerKind, key) => {
      const peer = peerKind === 'owner'
        ? { principal: { kind: 'owner' }, signal: signal.signal }
        : undefined
      const child = base.extend(peer ? { invocation: { peer } } : {})
      const svc = child?.get?.('dshGoAgents')
      if (!svc || typeof svc.call !== 'function') return { noService: true }
      return await svc.call({ op: 'model', key, model }, signal.signal)
    }
    // Prefer the exact scope.sessionId key, fall back to codex/<threadId> if hub key differs.
    const candidates = [scope.sessionId, `codex/${threadId}`, threadId]
      .filter((k, i, arr) => typeof k === 'string' && k && arr.indexOf(k) === i)

    for (const key of candidates) {
      try {
        const res = await callWithPeer('owner', key)
        if (res?.noService) return { attempted: false }
        // runAgentCommand wraps as { ok: true, result } or throws; some versions return {ok, result}
        const ok = res?.ok === true || res?.kind === 'switched' || res === undefined
        if (ok) return { attempted: true, ok: true, key }
      } catch (err) {
        if (signal.signal.aborted) return { attempted: true, ok: false, reason: '切换会话模型超时' }
      }
    }
    return { attempted: true, ok: false, reason: '未能更新当前会话的模型设置' }
  } catch (err) {
    return { attempted: true, ok: false, reason: String(err?.message || err).slice(0, 80) }
  } finally {
    clearTimeout(timer)
  }
}

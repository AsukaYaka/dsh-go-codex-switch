import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'

export function threadIdFromScope(scope) {
  const key = scope?.sessionId
  if (typeof key !== 'string' || ![undefined, 'codex', 'external'].includes(scope.backend)) return ''
  const id = key.startsWith('codex/') ? key.slice(6) : scope.backend === 'codex' ? key : ''
  return /^[a-zA-Z0-9_-]{1,128}$/.test(id) ? id : ''
}

// Only touch an exact, persisted thread. Codex reads its provider on thread/resume.
// Keep the activity timestamps intact and never hold a database lock across an await.
function withDatabase(dir, fn) {
  const file = path.join(dir, 'state_5.sqlite')
  let db
  try {
    if (!fs.existsSync(file)) throw new Error()
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
    db = new DatabaseSync(file)
    db.exec('PRAGMA busy_timeout = 250')
    return fn(db)
  } catch {
    throw new Error('无法同步 Codex 线程，请检查数据库后重试')
  } finally {
    try { db?.close() } catch {}
  }
}

export function threadBinding(dir, id) {
  const before = withDatabase(dir, db => db.prepare(
    'SELECT model, model_provider AS provider FROM threads WHERE id = ?'
  ).get(id))
  if (!before) throw new Error('对话尚未落盘，已保留原对话，请在首轮完成后切换')
  function replace(from, to) {
    if (from.provider === to.provider && from.model === to.model) return
    withDatabase(dir, db => {
      const result = db.prepare(
        'UPDATE threads SET model = ?, model_provider = ? WHERE id = ? AND model IS ? AND model_provider IS ?'
      ).run(to.model, to.provider, id, from.model, from.provider)
      if (result.changes !== 1) throw new Error()
    })
  }
  return {
    before,
    update(next) {
      replace(before, next)
      return () => replace(next, before)
    },
  }
}

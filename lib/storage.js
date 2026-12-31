import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export function readOptional(file) {
  try { return fs.readFileSync(file, 'utf8') }
  catch (err) { if (err.code !== 'ENOENT') throw err }
  return null
}

export function writePrivate(file, text, backup = false, expected) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.tmp-' + randomUUID()
  const options = { flag: 'wx', mode: 0o600 }
  try {
    fs.writeFileSync(tmp, text, options)
    if (backup && fs.existsSync(file)) {
      const stamp = new Date().toISOString().replace(/\D/g, '')
      // 先写完再发布备份，避免磁盘写满时留下看似可恢复的残缺文件。
      const staged = tmp + '.backup'
      try {
        fs.writeFileSync(staged, fs.readFileSync(file), options)
        fs.renameSync(staged, file + '.bak-' + stamp + '-' + randomUUID())
      } finally {
        fs.rmSync(staged, { force: true })
      }
    }
    if (expected !== undefined && readOptional(file) !== expected) {
      throw new Error('配置已变化，请重新载入')
    }
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

// Undo only our own version. Never overwrite an edit made during thread/resume.
export function rememberFile(file) {
  const before = readOptional(file)
  return () => {
    const after = readOptional(file)
    return () => {
      if (before === after) return
      if (before !== null) return writePrivate(file, before, false, after)
      if (readOptional(file) !== after) throw new Error('配置已变化')
      fs.unlinkSync(file)
    }
  }
}

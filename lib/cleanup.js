import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { credentialRoot } from './credentials.js'
import { parseTomlSubset } from './config.js'

const week = 7 * 24 * 60 * 60 * 1000
const blob = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.bin$/

function list(dir) {
  try { return fs.readdirSync(dir) }
  catch (err) {
    if (err.code === 'ENOENT' && !fs.lstatSync(dir, { throwIfNoEntry: false })) return []
  }
  throw new Error('无法检查凭据引用')
}

// Include decoded strings (even escaped references), inactive providers and retained backups.
function references(home, used) {
  function visit(value) {
    if (typeof value === 'string' && value.length === 36) used.add(value)
    else if (value && typeof value === 'object') Object.values(value).forEach(visit)
  }
  const providers = path.join(home, 'providers')
  for (const dir of [home, providers, path.join(providers, '.trash')]) {
    for (const name of list(dir)) {
      if (dir === home && !name.startsWith('config.toml')) continue
      if (!name.includes('.toml')) continue
      const file = path.join(dir, name)
      if (!fs.statSync(file).isFile()) throw new Error('无法检查配置文件')
      visit(parseTomlSubset(fs.readFileSync(file, 'utf8')))
    }
  }
}

export function unusedKeys(home) {
  const root = credentialRoot()
  const older = []
  for (const name of list(root).filter(name => blob.test(name)).sort()) {
    const stat = fs.lstatSync(path.join(root, name))
    if (!stat.isFile() || stat.nlink !== 1 || stat.mtimeMs > Date.now() - week) continue
    older.push({ name, inode: stat.ino, modified: stat.mtimeMs, size: stat.size })
  }
  if (!older.length) return []
  const used = new Set()
  for (const dir of new Set([home, path.join(os.homedir(), '.codex')])) references(dir, used)
  return older.filter(item => !used.has(item.name.slice(0, -4)))
}

// The panel keeps the snapshot locally. No file names are accepted from the UI.
export function cleanUnusedKeys(home, snapshot) {
  const current = unusedKeys(home)
  if (!isDeepStrictEqual(snapshot, current)) return '引用或文件已变化，请重新检查'
  let count = 0
  for (const { name } of current) {
    try { fs.unlinkSync(path.join(credentialRoot(), name)); count++ }
    catch { return '清理中断，已删除 ' + count + ' 个，请重新检查' }
  }
  return '已清理 ' + count + ' 个未引用凭据'
}

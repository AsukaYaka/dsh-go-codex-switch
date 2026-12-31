import fs from 'node:fs'
import path from 'node:path'
import { readOptional, writePrivate } from './storage.js'

// DSH injects command-line overrides only for an active connection, not every saved row.
export function channelWarning(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'channels.json'), 'utf8'))
    const row = data?.active && data.channels?.find(r => r?.id?.trim() === data.active)
    if (row && (row.baseUrl || row.tokenRef || Object.keys(row.env || {}).length)) {
      return '请先在 DSH 中解除 Codex 渠道绑定'
    }
  } catch (err) {
    if (err.code !== 'ENOENT') return '无法检查 DSH 渠道绑定，请检查渠道配置'
  }
  return ''
}

export function reconnectCodex() {
  let entries
  try { entries = fs.readdirSync('/proc') } catch { return false }
  const candidates = []
  for (const entry of entries) {
    const pid = Number(entry)
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue
    try {
      const read = file => fs.readFileSync('/proc/' + entry + '/' + file, 'utf8')
      const parent = Number(read('status').match(/^PPid:\s+(\d+)/m)?.[1])
      const [exe, first, second, third] = read('cmdline').split('\0')
      const node = path.basename(exe) === 'node' && path.basename(first || '') === 'codex.js'
      if (!node && path.basename(exe) !== 'codex') continue
      if ((node ? second : first) !== 'app-server') continue
      const arg = node ? third : second
      if (arg && !arg.startsWith('-')) continue
      candidates.push({ pid, parent, node })
    } catch {}
  }
  // Prefer the native child of a wrapper. A separate terminal's server is never a target.
  const owned = candidates.filter(p => p.parent === process.pid)
  if (owned.length !== 1) return false
  const root = owned[0]
  const children = candidates.filter(p => p.parent === root.pid && !p.node)
  if (root.node && children.length > 1) return false
  const pid = root.node && children.length ? children[0].pid : root.pid
  try { return process.kill(pid, 'SIGTERM') } catch { return false }
}

const prefsWarning = 'Codex 配置已写入，DSH 偏好未同步，检查 prefs.json 后重试'

function readPrefs(dir) {
  const file = path.join(dir, 'prefs.json')
  const src = readOptional(file)
  const prefs = src === null ? {} : JSON.parse(src)
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) throw new Error('DSH 偏好格式错误')
  return { file, src, prefs }
}

export function prefsMismatch(dir, model, managed) {
  if (!model) return false
  try {
    const { prefs } = readPrefs(dir)
    return prefs.model ? prefs.model !== model : !!managed && fs.existsSync(dir)
  } catch { return true }
}

export function syncPreferences(dir, model) {
  try {
    if (!fs.existsSync(dir)) return { changed: false }
    const { file, src, prefs } = readPrefs(dir)
    if (prefs.model === model) return { changed: false }
    prefs.model = model
    writePrivate(file, JSON.stringify(prefs, null, 2) + '\n', true, src)
    return { changed: true }
  } catch {
    // A failed second write must be reported separately from a failed config edit.
    return { warning: prefsWarning }
  }
}

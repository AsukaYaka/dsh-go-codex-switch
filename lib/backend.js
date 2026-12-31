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

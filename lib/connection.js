import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'

export function normalizeBaseUrl(value) {
  let url
  try { url = new URL(String(value).trim()) } catch {}
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('请填写有效的 HTTPS Base URL，不含账号、查询参数或片段')
  }
  return url.href.replace(/\/+$/, '').replace(/\/models$/, '')
}

export function sameEndpoint(a, b) {
  try { return normalizeBaseUrl(a) === normalizeBaseUrl(b) }
  catch { return false }
}

let cachedUa = ''
function getCodexUa() {
  if (cachedUa) return cachedUa
  let ver = '0.180.0'
  try {
    const out = execFileSync('codex', ['--version'], { timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
    const m = String(out).match(/(\d+\.\d+\.\d+)/)
    if (m) ver = m[1]
  } catch {}
  cachedUa = `codex_cli_rs/${ver}`
  return cachedUa
}
export function resetUa() { cachedUa = '' }

// All callers use the same case-insensitive, last-value-wins set of user headers.
export function customHeaders(input) {
  const headers = new Map()
  for (const [key, value] of Object.entries(input || {})) {
    const lower = key.toLowerCase()
    if (!/^[a-z0-9_-]+$/.test(lower) || typeof value !== 'string' || !value || /[\r\n]/.test(value)) continue
    if (['authorization', 'originator', 'user-agent'].includes(lower)) continue
    headers.set(lower, [key, value])
  }
  return Object.fromEntries(headers.values())
}

export function profileHeaders(p) {
  return { originator: 'codex_cli_rs', 'User-Agent': getCodexUa(), ...customHeaders(p.extraHeaders) }
}

export function connectionId(endpoint, key, input) {
  const headers = Object.entries(customHeaders(input)).map(([k, v]) => [k.toLowerCase(), v]).sort()
  return createHash('sha256').update(JSON.stringify([endpoint, key, headers])).digest('hex')
}

export function matchingProfile(profiles, config, importing = false) {
  if (!config.apiKey || !config.baseUrl) return
  let endpoint
  try { endpoint = normalizeBaseUrl(config.baseUrl) } catch { return }
  const id = connectionId(endpoint, config.apiKey, config.headers)
  const candidates = profiles.filter(p => !config.profile || p.id === config.profile)
  const matches = candidates.filter(p => p.connection === id)
  if (matches.length === 1) return matches[0]
  // A pasted edit may intentionally replace headers. Never use this fallback for active selection.
  if (!importing || matches.length) return
  const sameKey = candidates.filter(p => p.apiKey === config.apiKey && sameEndpoint(p.baseUrl, endpoint))
  if (sameKey.length === 1) return sameKey[0]
}

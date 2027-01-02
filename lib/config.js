import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { parse } from 'smol-toml'
import { readOptional, writePrivate } from './storage.js'
import { keyCommand, localKeyRef, readKey, reusableKey } from './credentials.js'
import { connectionId, normalizeBaseUrl, profileHeaders } from './connection.js'

// Keep the original public export. Never forward a parser error containing source lines to the panel.
export function parseTomlSubset(src) {
  try { return parse(String(src ?? ''), { integersAsBigInt: 'asNeeded' }) }
  catch (err) {
    const at = Number.isInteger(err.line) ? '（第 ' + err.line + ' 行）' : ''
    throw new Error('TOML 格式错误' + at)
  }
}

// The scanner only locates source spans. TOML values and provider names come from the parser.
function unq(key) {
  const s = key.trim()
  return /^['"]/.test(s) ? parseTomlSubset('key = ' + s).key : s
}

function splitTop(s, sep) {
  const out = []
  let start = 0, q = null, br = 0, cu = 0, esc = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (esc) { esc = false; continue }
    if (q === '"' && c === '\\') { esc = true; continue }
    if (q) { if (c === q) q = null; continue }
    if (c === '"' || c === "'") { q = c; continue }
    if (c === '[') br++; else if (c === ']') br--
    else if (c === '{') cu++; else if (c === '}') cu--
    else if (c === sep && br === 0 && cu === 0) { out.push(s.slice(start, i)); start = i + 1 }
  }
  out.push(s.slice(start))
  return out
}

function findTopEq(s) {
  let q = null, br = 0, cu = 0, esc = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (esc) { esc = false; continue }
    if (q === '"' && c === '\\') { esc = true; continue }
    if (q) { if (c === q) q = null; continue }
    if (c === '"' || c === "'") { q = c; continue }
    if (c === '[') br++; else if (c === ']') br--
    else if (c === '{') cu++; else if (c === '}') cu--
    else if (c === '=' && br === 0 && cu === 0) return i
  }
  return -1
}

// 同时记录原文范围。改配置时只替换目标项，保留注释、其他节和多行值。
function tomlEntries(src) {
  const entries = []
  let section = [], quote = '', depth = 0, start = 0, code = ''
  for (let i = 0; i <= src.length; i++) {
    const c = src[i]
    if (quote) {
      if (c === undefined || (c === '\n' && quote.length === 1)) throw new Error('TOML 字符串未闭合')
      if (c === '\\' && quote[0] === '"') {
        code += src.slice(i, i + 2)
        i++
      } else if (src.startsWith(quote, i)) {
        code += quote
        i += quote.length - 1
        quote = ''
      } else code += c
      continue
    }
    if (c === '#') {
      const end = src.indexOf('\n', i)
      i = (end < 0 ? src.length : end) - 1
      continue
    }
    if (c === '"' || c === "'") {
      quote = src.startsWith(c.repeat(3), i) ? c.repeat(3) : c
      code += quote
      i += quote.length - 1
      continue
    }
    if (c === '[' || c === '{') depth++
    if (c === ']' || c === '}') depth--
    if (depth < 0 || (c === undefined && depth)) throw new Error('TOML 括号不匹配')
    if (c !== undefined && (c !== '\n' || depth)) { code += c; continue }

    const s = code.trim()
    const raw = src.slice(start, i + 1)
    const parts = (key) => splitTop(key, '.').map(unq)
    if (s.startsWith('[') && s.endsWith(']')) {
      const n = s.startsWith('[[') ? 2 : 1
      section = parts(s.slice(n, -n))
      entries.push({ raw, section, table: true })
    } else {
      const eq = findTopEq(s)
      if (s && eq < 1) throw new Error('无法识别 TOML 配置行')
      const keys = s ? parts(s.slice(0, eq)) : []
      entries.push({ raw, section, keys, value: s.slice(eq + 1) })
    }
    start = i + 1
    code = ''
  }
  if (quote || depth) throw new Error('TOML 配置不完整')
  return entries
}

export function extractCodexConfig(doc, env = process.env) {
  const rawProvider = String(doc.model_provider || '').trim()
  const provs = (doc.model_providers && typeof doc.model_providers === 'object') ? doc.model_providers : {}
  const pKey = rawProvider
    ? (Object.hasOwn(provs, rawProvider) ? rawProvider : Object.keys(provs).find((k) => k.toLowerCase() === rawProvider.toLowerCase()) || rawProvider)
    : (Object.keys(provs)[0] || '')
  const p = provs[pKey] || {}
  const baseUrl = String(p.base_url || doc.openai_base_url || '').trim().replace(/\/+$/, '')
  let apiKey = ''
  let keyHint = ''
  if (typeof p.experimental_bearer_token === 'string' && p.experimental_bearer_token) {
    apiKey = p.experimental_bearer_token
    keyHint = 'experimental_bearer_token'
  } else if (typeof p.env_key === 'string' && p.env_key) {
    keyHint = `env_key(${p.env_key})`
    if (typeof env[p.env_key] === 'string') apiKey = env[p.env_key]
  } else if (typeof doc.experimental_bearer_token === 'string' && doc.experimental_bearer_token) {
    apiKey = doc.experimental_bearer_token
  } else if (!baseUrl && env.OPENAI_API_KEY) {
    apiKey = env.OPENAI_API_KEY
  }
  const model = String(doc.model || '').trim()
  const reviewModel = String(doc.review_model || '').trim()
  const models = []
  for (const m of [model, reviewModel]) if (m && !models.includes(m)) models.push(m)
  const headers = (p.http_headers && typeof p.http_headers === 'object' && !Array.isArray(p.http_headers)) ? p.http_headers : {}
  // 从域名猜测档位 id
  let slug = 'custom'
  try {
    slug = new URL(baseUrl).hostname.split('.').slice(-2).join('-').replace(/[^a-z0-9-]/gi, '-').toLowerCase() || 'custom'
  } catch {}
  return {
    providerId: pKey || 'OpenAI',
    providerName: String(p.name || pKey || 'OpenAI'),
    baseUrl,
    apiKey,
    keyHint,
    model: model || (models[0] || ''),
    models,
    headers, hasHeaders: Object.hasOwn(p, 'http_headers'),
    suggestedId: slug.slice(0, 24) || 'custom',
    wireApi: String(p.wire_api || 'responses'),
    supportsWebsockets: typeof p.supports_websockets === 'boolean' ? p.supports_websockets : undefined,
  }
}

// 只有读取本机配置时才解析环境变量。粘贴的 TOML 始终传入空环境。
export function readLocalConfig(file, providerId) {
  const src = fs.readFileSync(file, 'utf8')
  const doc = parseTomlSubset(src)
  const entries = tomlEntries(src)
  for (const value of [doc.model_context_window, doc.model_auto_compact_token_limit]) {
    if (value !== undefined && !Number.isSafeInteger(value)) throw new Error('上下文设置必须是有效整数')
  }
  if (providerId) doc.model_provider = providerId
  const active = extractCodexConfig(doc)
  const provider = doc.model_providers?.[active.providerId]
  const keyRef = localKeyRef(provider?.auth, active.baseUrl)
  if (keyRef) {
    try { active.apiKey = readKey(keyRef, active.baseUrl) }
    catch { active.apiKey = '' }
  }
  const marker = entries.find(e => !e.section.length && /^\s*# current_profile:/.test(e.raw))
  return {
    ...active, keyRef,
    // review_model 仅用于审查，不能作为当前对话的模型。
    model: String(doc.model || '').trim(),
    profile: providerId ? '' : marker?.raw.match(/^\s*# current_profile:\s*(\S+)/)?.[1] || '',
    provider: String(doc.model_provider || ''),
    catalog: doc.model_catalog_json,
    window: doc.model_context_window, compact: doc.model_auto_compact_token_limit,
  }
}

// Codex caches connections by provider id. Never reuse an id for a different
// endpoint, credential, header or transport. HTTP and WS can share a model
// list but an existing session must keep its own connection on a toggle.
function managedProvider(providers, profile) {
  const owned = new Set(['name', 'base_url', 'wire_api', 'requires_openai_auth', 'request_max_retries',
    'stream_max_retries', 'auth', 'http_headers', 'supports_websockets'])
  for (let n = 1; ; n++) {
    const id = n === 1 ? 'dsh_switch' : 'dsh_switch_' + n
    if (!Object.hasOwn(providers, id)) return id
    const p = providers[id]
    const ref = localKeyRef(p?.auth, p?.base_url)
    if (p?.name !== 'Codex Switch' || p.requires_openai_auth || !ref || p.wire_api !== 'responses' ||
        (p.supports_websockets ?? false) !== (profile.supportsWebsockets ?? false) ||
        p.base_url !== profile.baseUrl || !Object.keys(p).every(k => owned.has(k))) continue
    try {
      if (connectionId(p.base_url, readKey(ref, p.base_url), p.http_headers) === profile.connection) return id
    } catch { /* Keep an unavailable provider intact. */ }
  }
}

function expandProviders(value, nl) {
  const v = value.trim()
  if (!v.startsWith('{') || !v.endsWith('}')) throw new Error('无法解析 model_providers')
  return splitTop(v.slice(1, -1), ',').filter(pair => pair.trim()).map(pair => {
    const eq = findTopEq(pair)
    if (eq <= 0) throw new Error('无法解析服务商行内表')
    return 'model_providers.' + pair.trim() + nl
  }).join('')
}

// Check both documents so an unsupported source layout cannot silently change unrelated settings.
function verifyEdit(before, text, fields, target) {
  const after = parseTomlSubset(text)
  for (const [k, v] of Object.entries(fields)) {
    if (after[k] !== v) throw new Error('配置写入校验失败')
    delete before[k]
    delete after[k]
  }
  if (target) {
    if (!after.model_providers?.[target]) throw new Error('服务商写入校验失败')
    before.model_providers ??= Object.create(null)
    delete before.model_providers[target]
    delete after.model_providers[target]
  }
  if (!isDeepStrictEqual(before, after)) throw new Error('无法保留原有配置，已取消修改')
}

export function editConfig(file, fields, profile, { providerOnly = false, original = readOptional(file) } = {}) {
  const src = original ?? ''
  const doc = parseTomlSubset(src)
  const nl = src.includes('\r\n') ? '\r\n' : '\n'
  const entries = tomlEntries(src)
  const lines = []
  let target
  if (profile) {
    const providers = doc.model_providers ?? {}
    if (typeof providers !== 'object' || Array.isArray(providers)) throw new Error('无法解析 model_providers')
    const current = providers[doc.model_provider]
    let keepAuth = false
    if (current?.base_url && !current.experimental_bearer_token) {
      try {
        const base = normalizeBaseUrl(current.base_url)
        const ref = localKeyRef(current.auth, base)
        const sameAuth = current.env_key ? process.env[current.env_key] === profile.apiKey
          : ref && (ref === profile.keyRef || readKey(ref, base) === profile.apiKey)
        const sameConnection = sameAuth && connectionId(base, profile.apiKey, current.http_headers) === profile.connection
        // An older profile may already have WebSocket enabled manually in config.toml.
        if (sameConnection && profile.supportsWebsockets === undefined && current.supports_websockets === true) {
          profile = { ...profile, supportsWebsockets: true }
        }
        keepAuth = sameConnection && (current.supports_websockets ?? false) === (profile.supportsWebsockets ?? false) &&
          (!ref || !/^dsh_switch(?:_\d+)?$/.test(doc.model_provider))
      } catch { /* A different provider can use an unsupported URL. Leave it intact. */ }
    }
    if (!keepAuth) {
      target = managedProvider(providers, profile)
      if (!providerOnly) fields.model_provider = target
    }
    if (providerOnly && (!target || Object.hasOwn(providers, target))) return target ?? doc.model_provider
    if (!providerOnly) lines.push('# current_profile: ' + profile.id)
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) lines.push(key + ' = ' + JSON.stringify(value))
  }
  let text = lines.length ? lines.join(nl) + nl : ''
  for (const { raw, section, keys, table, value } of entries) {
    if (!table && !section.length && keys.length === 1 && Object.hasOwn(fields, keys[0])) continue
    if (profile && !providerOnly && !section.length && /^\s*# current_profile:/.test(raw)) continue
    if (target) {
      const full = table ? section : [...section, ...keys]
      if (full[0] === 'model_providers') {
        if (full.length === 1 && !table && keys.length) {
          text += expandProviders(value, nl)
          continue
        }
        if (full[1] === target) continue
      }
    }
    text += raw
  }
  if (target) {
    const q = JSON.stringify
    const base = normalizeBaseUrl(profile.baseUrl)
    const oldRef = localKeyRef(doc.model_providers?.[target]?.auth, base)
    const ref = profile.keyRef || reusableKey(profile, base, oldRef)
    const auth = keyCommand(ref, base)
    const headers = Object.entries(profileHeaders(profile)).map(([k, v]) => q(k) + ' = ' + q(v)).join(', ')
    text = text.trimEnd() + nl + nl + [
      '[model_providers.' + target + ']',
      'name = "Codex Switch"',
      'base_url = ' + q(base),
      'wire_api = "responses"',
      'supports_websockets = ' + (profile.supportsWebsockets === true),
      'requires_openai_auth = false',
      'request_max_retries = 2',
      'stream_max_retries = 2',
      'auth = { command = ' + q(auth.command) + ', args = ' + q(auth.args) + ' }',
      'http_headers = { ' + headers + ' }',
      '',
    ].join(nl)
  }
  verifyEdit(doc, text, fields, target)
  writePrivate(file, text, true, original)
  return target ?? fields.model_provider ?? doc.model_provider
}

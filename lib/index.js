import fs from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'

export const name = 'dsh-go-codex-switch'

const HOME = os.homedir()
const CODEX_DIR = path.join(HOME, '.codex')
const PROVIDERS_DIR = path.join(CODEX_DIR, 'providers')
const CONFIG_PATH = path.join(CODEX_DIR, 'config.toml')
const DSH_CODEX_DIR = path.join(HOME, '.dsh', 'dsh-go', 'agents', 'backends', 'codex')

// ---------------- TOML 子集解析（支持点键、[a.b] 节、数组、行内表、引号、# 注释） ----------------
function unq(s) {
  s = String(s ?? '').trim()
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1)
  if (s.startsWith('"') && s.endsWith('"')) {
    try { return JSON.parse(s) } catch { return s.slice(1, -1) }
  }
  return s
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

function parseVal(raw) {
  const v = String(raw ?? '').trim()
  if (!v) return ''
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return unq(v)
  if (v.startsWith('[') && v.endsWith(']')) {
    return splitTop(v.slice(1, -1), ',').map((x) => x.trim()).filter(Boolean).map(parseVal)
  }
  if (v.startsWith('{') && v.endsWith('}')) {
    const obj = Object.create(null)
    for (const pair of splitTop(v.slice(1, -1), ',')) {
      if (!pair.trim()) continue
      const eq = findTopEq(pair)
      if (eq > 0) obj[unq(pair.slice(0, eq).trim())] = parseVal(pair.slice(eq + 1))
    }
    return obj
  }
  if (v === 'true') return true
  if (v === 'false') return false
  if (v !== '' && !Number.isNaN(Number(v))) return Number(v)
  return v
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

export function parseTomlSubset(src) {
  const root = Object.create(null)
  for (const { section, keys, value, table } of tomlEntries(String(src || ''))) {
    if (!table && !keys.length) continue
    let obj = root
    for (const k of table ? section : [...section, ...keys.slice(0, -1)]) {
      if (!Object.hasOwn(obj, k) || !obj[k] || typeof obj[k] !== 'object') obj[k] = Object.create(null)
      obj = obj[k]
    }
    if (!table) obj[keys.at(-1)] = parseVal(value)
  }
  return root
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
    headers,
    suggestedId: slug.slice(0, 24) || 'custom',
    wireApi: String(p.wire_api || 'responses'),
  }
}

function deriveChannelName(baseUrl) {
  try {
    const host = new URL(String(baseUrl || '')).hostname
    const parts = host.split('.')
    const core = parts.length >= 3 && parts[0] === 'api' ? parts[1] : parts[0]
    return (core || 'default').slice(0, 24)
  } catch {
    return 'default'
  }
}

const MODEL_CACHE_PATH = path.join(PROVIDERS_DIR, '.models-cache.json')
const NON_CHAT_MODEL_RE = /(?:embedding|whisper|tts|transcribe|rerank|moderation)/i

function readModelCache() {
  try {
    const obj = JSON.parse(fs.readFileSync(MODEL_CACHE_PATH, 'utf8'))
    return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {}
  } catch {
    return {}
  }
}

function writePrivate(file, text, backup = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.tmp-' + randomUUID()
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
    if (backup && fs.existsSync(file)) {
      const stamp = new Date().toISOString().replace(/\D/g, '')
      fs.writeFileSync(file + '.bak-' + stamp + '-' + randomUUID(), fs.readFileSync(file), { flag: 'wx', mode: 0o600 })
    }
    fs.renameSync(tmp, file)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

function updateCache(id, entry) {
  // 每次落盘前合并最新快照，读写之间不能 await。
  const cache = readModelCache()
  if (entry) cache[id] = entry
  else delete cache[id]
  writePrivate(MODEL_CACHE_PATH, JSON.stringify(cache, null, 2) + '\n')
}

function cachedModels(p, cache) {
  const entry = cache[p.id]
  return entry?.source === p.source ? entry : undefined
}

function getProfileModels(p, cache = readModelCache()) {
  const models = cachedModels(p, cache)?.models
  if (Array.isArray(models) && models.length) return models
  return [...new Set([p.defaultModel, ...p.models].filter(Boolean))]
}

function normalizeBaseUrl(value) {
  let url
  try { url = new URL(String(value).trim()) } catch {}
  if (url?.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('请填写有效的 HTTPS Base URL，不含账号、查询参数或片段')
  }
  return url.href.replace(/\/+$/, '').replace(/\/models$/, '')
}

function profileHeaders(p) {
  const headers = new Map()
  for (const [key, value] of Object.entries(p.extraHeaders || {})) {
    const lower = key.toLowerCase()
    if (!/^[a-z0-9_-]+$/.test(lower) || typeof value !== 'string' || !value || /[\r\n]/.test(value)) continue
    if (['authorization', 'originator', 'user-agent'].includes(lower)) continue
    headers.set(lower, [key, value])
  }
  return Object.fromEntries([
    ['originator', 'codex_cli_rs'], ['User-Agent', getCodexUa()],
    ...headers.values(),
  ])
}

async function fetchProfileModels(p) {
  const url = normalizeBaseUrl(p.baseUrl) + '/models'
  if (!p.apiKey) throw new Error('缺少 API Key')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 12_000)
  try {
    const headers = { Accept: 'application/json', ...profileHeaders(p), Authorization: 'Bearer ' + p.apiKey }
    const res = await fetch(url, { headers, signal: controller.signal, redirect: 'error' })
      .catch(() => { throw new Error(controller.signal.aborted ? '请求超时' : '网络请求失败') })
    if (!res.ok) {
      await res.body?.cancel()
      throw new Error('HTTP ' + res.status)
    }
    const body = await res.json().catch(() => { throw new Error('模型列表响应无效') })
    const list = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
    const ids = list.map(x => typeof x === 'string' ? x : x?.id || x?.slug)
      .filter(x => typeof x === 'string').map(x => x.trim())
      .filter(x => x && x.length <= 160 && !/[\x00-\x1f]/.test(x) && !NON_CHAT_MODEL_RE.test(x))
    if (!ids.length) throw new Error('接口未返回对话模型')
    return [...new Set(ids)].sort()
  } finally {
    clearTimeout(timer)
  }
}

// 自动、手动和保存后的刷新共用队列。仅合并同一档位同一版本的请求。
const inflight = new Map()
const queue = []
let running = 0
let lastSyncNote = ''

function pumpQueue() {
  while (running < 4 && queue.length) {
    const job = queue.shift()
    running++
    job().finally(() => { running--; pumpQueue() })
  }
}

function refreshProfile(p) {
  const key = p.id + ':' + p.source
  if (inflight.has(key)) return inflight.get(key)
  const task = new Promise(resolve => {
    queue.push(async () => {
      let error = ''
      try {
        if (readProfile(p.id)?.source !== p.source) return
        let models
        try { models = await fetchProfileModels(p) }
        catch (err) { error = err.message }
        if (readProfile(p.id)?.source !== p.source) { error = ''; return }
        const previous = cachedModels(p, readModelCache())
        updateCache(p.id, { source: p.source, models: models || previous?.models || [], checkedAt: Date.now(), error })
      } catch {
        error = '模型缓存读写失败'
      } finally {
        inflight.delete(key)
        resolve(error ? p.label + '：' + error : '')
      }
    })
  })
  inflight.set(key, task)
  pumpQueue()
  return task
}

async function refreshModels(profiles) {
  const results = await Promise.all(profiles.map(refreshProfile))
  const errors = results.filter(Boolean)
  lastSyncNote = errors.length
    ? '模型更新：' + errors.length + ' 个档位失败（' + errors[0] + '）'
    : '模型列表已刷新（' + profiles.length + ' 个档位）'
  return lastSyncNote
}

function modelsCacheStale(p, cache) {
  const entry = cachedModels(p, cache)
  return !Number.isFinite(entry?.checkedAt) || Date.now() - entry.checkedAt >= (entry.error ? 60_000 : 30_000)
}

function readProfile(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(id)) return
  try {
    const text = fs.readFileSync(path.join(PROVIDERS_DIR, id + '.toml'), 'utf8')
    const doc = parseTomlSubset(text)
    const models = Array.isArray(doc.models) ? doc.models.map(String).filter(Boolean) : []
    const baseUrl = String(doc.base_url || '').trim().replace(/\/+$/, '')
    const apiKey = String(doc.api_key || '').trim()
    const extraHeaders = doc.extra_headers && typeof doc.extra_headers === 'object' && !Array.isArray(doc.extra_headers) ? doc.extra_headers : {}
    return {
      id, label: String(doc.label || id), channel: String(doc.channel || deriveChannelName(baseUrl)),
      note: String(doc.note || ''), baseUrl, apiKey, extraHeaders, models,
      defaultModel: String(doc.default_model || models[0] || ''),
      source: createHash('sha256').update(text).digest('hex'),
    }
  } catch {}
}

function readProfiles() {
  try {
    return fs.readdirSync(PROVIDERS_DIR).filter(f => f.endsWith('.toml')).sort()
      .map(f => readProfile(f.slice(0, -5))).filter(Boolean)
  } catch { return [] }
}

function saveProfile({ id, label, channel, note, baseUrl, apiKey, defaultModel, models, extraHeaders }) {
  const cleanId = String(id || '').trim()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(cleanId)) {
    throw new Error('档位 ID 只能包含字母、数字、-、_')
  }
  baseUrl = normalizeBaseUrl(baseUrl)
  if (!String(apiKey || '').trim()) {
    throw new Error('请填写 API Key（或原配置里的 experimental_bearer_token）')
  }
  const modelList = (Array.isArray(models) ? models : String(models || '').split(','))
    .map((s) => String(s).trim()).filter(Boolean)
  const uniqueModels = [...new Set(modelList)]
  const dm = String(defaultModel || uniqueModels[0] || '').trim()
  if (!dm) throw new Error('请填写默认模型')
  if (!uniqueModels.includes(dm) && uniqueModels.length > 0) uniqueModels.unshift(dm)

  const q = (s) => JSON.stringify(String(s ?? ''))
  const hdrs = Object.entries(extraHeaders || {})
    .filter(([k, v]) => /^[A-Za-z0-9_-]+$/.test(k) && typeof v === 'string' && v !== ''
      && !/^(authorization|originator|user-agent)$/i.test(k))
    .map(([k, v]) => `${q(k)} = ${q(v)}`).join(', ')

  const toml = [
    `label = ${q(label || cleanId)}`,
    `channel = ${q(String(channel || deriveChannelName(baseUrl)).trim() || 'default')}`,
    `note = ${q(note || '')}`,
    `base_url = ${q(String(baseUrl).trim().replace(/\/+$/, ''))}`,
    `api_key = ${q(String(apiKey).trim())}`,
    `default_model = ${q(dm)}`,
    `models = [${uniqueModels.map(q).join(', ')}]`,
    `extra_headers = { ${hdrs} }`,
    '',
  ].join('\n')

  writePrivate(path.join(PROVIDERS_DIR, cleanId + '.toml'), toml, true)
  return readProfile(cleanId)
}

function readCurrent() {
  try {
    const text = fs.readFileSync(CONFIG_PATH, 'utf8')
    const doc = parseTomlSubset(text)
    const active = extractCodexConfig(doc, {})
    const curMatch = /^\s*# current_profile:\s*(\S+)/m.exec(text)
    return {
      profile: curMatch ? curMatch[1] : '',
      model: String(doc.model || ''),
      provider: String(doc.model_provider || ''),
      baseUrl: active.baseUrl, apiKey: active.apiKey,
    }
  } catch {
    return { profile: '', model: '', provider: '', baseUrl: '' }
  }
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

function editConfig(fields, profile) {
  const src = fs.existsSync(CONFIG_PATH) ? fs.readFileSync(CONFIG_PATH, 'utf8') : ''
  const nl = src.includes('\r\n') ? '\r\n' : '\n'
  const lines = []
  if (profile) lines.push('# current_profile: ' + profile.id)
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) lines.push(key + ' = ' + JSON.stringify(value))
  }
  let text = lines.length ? lines.join(nl) + nl : ''
  for (const { raw, section, keys, table } of tomlEntries(src)) {
    if (!table && !section.length && keys.length === 1 && Object.hasOwn(fields, keys[0])) continue
    if (profile) {
      if (/^\s*# current_profile:/.test(raw)) continue
      const full = table ? section : [...section, ...keys]
      if (full[0] === 'model_providers') {
        if (full.length === 1 && !table && keys.length) throw new Error('请先将 model_providers 行内表改为独立节')
        if (full[1] === 'OpenAI') continue
      }
    }
    text += raw
  }
  if (profile) {
    const q = JSON.stringify
    const headers = Object.entries(profileHeaders(profile)).map(([k, v]) => q(k) + ' = ' + q(v)).join(', ')
    text = text.trimEnd() + nl + nl + [
      '[model_providers.OpenAI]',
      'name = "OpenAI"',
      'base_url = ' + q(normalizeBaseUrl(profile.baseUrl)),
      'wire_api = "responses"',
      'requires_openai_auth = false',
      'request_max_retries = 2',
      'stream_max_retries = 2',
      'experimental_bearer_token = ' + q(profile.apiKey),
      'http_headers = { ' + headers + ' }',
      '',
    ].join(nl)
  }
  writePrivate(CONFIG_PATH, text, true)
}

function reconnectCodex() {
  let entries
  try { entries = fs.readdirSync('/proc') } catch { return }
  for (const entry of entries) {
    const pid = Number(entry)
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue
    try {
      const [exe, command] = fs.readFileSync('/proc/' + entry + '/cmdline', 'utf8').split('\0')
      if (path.basename(exe) === 'codex' && command === 'app-server') process.kill(pid, 'SIGTERM')
    } catch {}
  }
}

function applySwitch(profile, model) {
  if (!profile.baseUrl || !profile.apiKey) throw new Error('该档位缺少地址或 Key')
  if (!model || (model !== profile.defaultModel && !getProfileModels(profile).includes(model))) {
    throw new Error('该档位未列出此模型，请刷新后重试')
  }
  editConfig({ model_provider: 'OpenAI', model, review_model: model }, profile)
  try {
    const prefsPath = path.join(DSH_CODEX_DIR, 'prefs.json')
    if (fs.existsSync(DSH_CODEX_DIR)) {
      const prefs = fs.existsSync(prefsPath) ? JSON.parse(fs.readFileSync(prefsPath, 'utf8')) : {}
      prefs.model = model
      writePrivate(prefsPath, JSON.stringify(prefs, null, 2) + '\n')
    }
  } catch {}
  reconnectCodex()
}

function maskKey(k) {
  if (!k) return '未填写'
  if (k.length <= 10) return '****'
  return `${k.slice(0, 6)}…${k.slice(-4)}`
}

// 从任意嵌套结构里找出我们认识的字段名（如 pasteText, baseUrl, id 等），支持多种回传格式
const KNOWN_KEYS = new Set(['pasteText', 'id', 'label', 'note', 'baseUrl', 'apiKey', 'defaultModel', 'modelsText', 'ctxWindowText', 'compactLimitText', 'channel'])
function eventPayload(event) {
  if (!event) return {}
  return event.value !== undefined ? event.value : event
}

function extractKnownFields(obj, depth = 0, acc = {}) {
  if (!obj || typeof obj !== 'object' || depth > 6) return acc
  if (Array.isArray(obj)) {
    for (const item of obj) extractKnownFields(item, depth + 1, acc)
    return acc
  }
  for (const [k, v] of Object.entries(obj)) {
    const clean = k.replace(/^.*\./, '') // 去掉 data. / form. / fields. 前缀
    if (KNOWN_KEYS.has(clean) && (typeof v === 'string' || typeof v === 'number')) {
      acc[clean] = String(v)
    } else if (v && typeof v === 'object') {
      extractKnownFields(v, depth + 1, acc)
    }
  }
  return acc
}

// 给所有 textField 绑 onChange，将输入保存在当前会话，避免用事件中的面板 ID 覆盖档位 ID
function tf(field, label, bindKey, placeholder, opts = {}) {
  return {
    type: 'textField',
    label,
    bind: bindKey, // 形如 data.pasteText，纯用于初始显示（不随每次输入回写刷新）
    onChange: 'field_' + field,
    ...(opts.multiline ? { multiline: true, maxLines: 8, maxLength: 2000 } : { maxLength: opts.maxLength || 256 }),
    ...(placeholder ? { placeholder } : {}),
  }
}

function runCmd(cmd, args, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' } }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message || err).trim().slice(0, 200)))
      else resolve(String(stdout || ''))
    })
    if (signal) signal.addEventListener('abort', () => { try { child.kill('SIGKILL') } catch {} }, { once: true })
  })
}

function buildCtxPresets() {
  const make = (title, subtitle, w, c) => ({
    title, subtitle,
    action: { id: 'presetContext', args: { window: String(w || ''), compact: String(c || '') } },
  })
  return [
    make('默认（不指定）', '移除 model_context_window，由 Codex / 模型自动决定', '', ''),
    make('256K（262144）· 稳妥档', '适合大多数 API 服务，不易触发 429', 262144, 230000),
    make('400K（400000）· 进阶档', '较大上下文，上游承载不足时可能返回 429', 400000, 350000),
  ]
}

// ---------------- 插件入口 ----------------
export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.on('open-switcher', () => [{ open: 'panel:switcher' }])

    ctx.dshGo.strip('current-model', (_scope, emit) => {
      const push = () => {
        const cur = readCurrent()
        const shortModel = (cur.model || '').replace(/^gpt-/i, 'GPT-').slice(0, 22) || 'Codex'
        const label = (cur.profile || '直连').slice(0, 10)
        emit({ text: `${label}·${shortModel}`.slice(0, 24), icon: 'model', tone: 'good' })
      }
      push()
      const timer = setInterval(push, 5000)
      return () => clearInterval(timer)
    })

    // 按会话隔离输入和删除确认，最后一个订阅结束即释放草稿。
    const sessions = new Map()
    const panelFor = scope => {
      const key = scope?.sessionId || ''
      if (!sessions.has(key)) sessions.set(key, createPanel())
      return sessions.get(key)
    }
    const { view, actions } = createPanel()
    ctx.dshGo.panel('switcher', {
      view,
      data(scope, emit) {
        const panel = panelFor(scope)
        const stop = panel.data(scope, emit)
        return () => {
          stop()
          if (!panel.active()) sessions.delete(scope?.sessionId || '')
        }
      },
      actions: Object.fromEntries(Object.keys(actions).map(name => [
        name, (scope, event) => panelFor(scope).actions[name](scope, event),
      ])),
    })
  })
}

function createPanel() {
  const pages = { models: 0, profiles: 0 }
  const listeners = new Set()
  const emitData = data => { for (const emit of listeners) emit(data) }
  let pendingSource = ''
  let importedHeaders = {}
  let importedBase = ''
  const dirty = new Set()
  const formState = {
    pasteText: '',
    id: '',
    label: '',
    channel: '',
    note: '',
    baseUrl: '',
    apiKey: '',
    defaultModel: '',
    modelsText: '',
    statusText: '粘贴你的 config.toml 原文，点下方「自动识别上面内容」。识别后所有字段都可以修改。',
    statusTone: 'info',
    summary: '',
    items: [],
    deleteList: [],
    confirmItems: [],
    ctxWindowText: '',
    compactLimitText: '',
    updateStatus: '点击下方「检查更新」查询 npm 上的最新 Codex 版本。',
    updateBtnItems: [],
    pendingDeleteId: '',
  }

  const setFieldVal = (k, v) => {
    const s = String(v ?? '')
    dirty.add(k)
    formState[k] = s
  }

  const syncList = () => {
    const profiles = readProfiles()
    const cur = readCurrent()
    const isActive = p => (!cur.profile || cur.profile === p.id)
      && cur.baseUrl === p.baseUrl && Boolean(cur.apiKey && cur.apiKey === p.apiKey)
    // 按渠道名称排序（自定义 channel 字段），同渠道内再按档位 label 排序
    const sortedProfiles = [...profiles].sort((a, b) => {
      const ca = (a.channel || 'default').localeCompare(b.channel || 'default', 'zh-CN')
      return ca !== 0 ? ca : a.label.localeCompare(b.label, 'zh-CN')
    })
    const cache = readModelCache()
    const rows = []
    const modelCacheErr = []
    for (const p of sortedProfiles) {
      const error = cachedModels(p, cache)?.error
      if (error) modelCacheErr.push(p.label + '：' + error)
      for (const model of getProfileModels(p, cache)) rows.push({ p, model, error })
    }
    const page = (list, key, size, render) => {
      const last = Math.max(0, Math.ceil(list.length / size) - 1)
      const index = pages[key] = Math.min(last, pages[key])
      const items = render(list.slice(index * size, (index + 1) * size))
      const nav = (title, target) => ({
        title, trailing: (index + 1) + ' / ' + (last + 1),
        action: { id: 'changePage', args: { key, index: target } },
      })
      if (index) items.unshift(nav('上一页', index - 1))
      if (index < last) items.push(nav('下一页', index + 1))
      return items
    }
    formState.items = page(rows, 'models', 20, slice => {
      const items = []
      let channel
      for (const { p, model, error } of slice) {
        if (p.channel !== channel) {
          channel = p.channel
          items.push({ title: '▸ 渠道：' + channel.slice(0, 32), icon: 'cloud', tone: 'info' })
        }
        const current = isActive(p) && model === cur.model
        items.push({
          title: (current ? '✓ ' : '') + model,
          subtitle: (p.label.slice(0, 24) + ' · ' + maskKey(p.apiKey) + (error ? ' · 刷新失败' : '')).slice(0, 50),
          trailing: current ? '当前' : '切换',
          tone: current ? 'good' : undefined,
          icon: current ? 'check' : 'bolt',
          action: { id: 'pick', args: { profile: p.id, model } },
        })
      }
      return items
    })
    formState.deleteList = page(profiles, 'profiles', 12, slice => slice.map(p => ({
      title: (isActive(p) ? '✓ ' : '') + p.label.slice(0, 40),
      subtitle: isActive(p) ? '当前使用中 · 移出列表不影响当前对话' : p.id + ' · 点击准备移除',
      trailing: '删除',
      tone: 'bad',
      icon: 'delete',
      action: { id: 'requestDelete', args: { profile: p.id } },
    })))

    const pending = formState.pendingDeleteId ? profiles.find((p) => p.id === formState.pendingDeleteId) : null
    if (!pending) formState.pendingDeleteId = ''
    const confirmItems = pending ? [
      {
        title: `确认删除「${pending.label}」`,
        subtitle: '点此确认 · 文件将移入 .trash 回收站',
        trailing: '确认删除',
        tone: 'bad',
        icon: 'delete',
        action: { id: 'doDelete', args: { profile: pending.id } },
      },
      {
        title: '取消删除',
        subtitle: '返回档位列表，不做任何改动',
        trailing: '取消',
        icon: 'remove',
        action: { id: 'cancelDelete' },
      },
    ] : [
      {
        title: '需要删除不用的档位？',
        subtitle: '点上方某项右侧的「删除」即可，会有二次确认',
        trailing: '提示',
        icon: 'info',
      },
    ]
    formState.confirmItems = confirmItems
    formState.summary = `当前：${cur.profile || '自定义'} / ${cur.model || '未知'} · ${profiles.length} 个档位`
    try {
      const cd = parseTomlSubset(fs.readFileSync(CONFIG_PATH, 'utf8'))
      if (!dirty.has('ctxWindowText')) formState.ctxWindowText = String(cd.model_context_window ?? '')
      if (!dirty.has('compactLimitText')) formState.compactLimitText = String(cd.model_auto_compact_token_limit ?? '')
    } catch {}
    formState.modelFetchHint = inflight.size ? '正在后台向各 API Key 查询最新模型列表…' : (lastSyncNote || modelCacheErr[0] || '列表模型来自各 Key 的 /models 接口实时查询（自动缓存，可点下方「刷新模型列表」手动更新）。')
    formState.ctxPresets = buildCtxPresets()
    emitData({ ...formState })
  }

  const importConfig = (ex) => {
    const profiles = readProfiles()
    const existing = ex.baseUrl && ex.apiKey && profiles.find(p => p.baseUrl === ex.baseUrl && p.apiKey === ex.apiKey)
    const slug = ex.suggestedId.replace(/^[^a-z0-9]+/i, '') || 'custom'
    let id = slug
    for (let i = 2; profiles.some(p => p.id === id); i++) id = slug + '-' + i
    importedBase = ex.baseUrl
    importedHeaders = Object.keys(ex.headers).length ? ex.headers : existing?.extraHeaders || {}
    const vals = {
      id: existing?.id || id,
      label: existing?.label || (ex.providerName + '·' + (ex.model || 'codex').replace('gpt-', '')).slice(0, 24),
      channel: existing?.channel || deriveChannelName(ex.baseUrl),
      note: existing?.note || 'wire_api=' + ex.wireApi,
      baseUrl: ex.baseUrl, apiKey: ex.apiKey, defaultModel: ex.model, modelsText: '',
    }
    for (const [k, v] of Object.entries(vals)) setFieldVal(k, v)
  }

  const save = (switchNow) => {
    let saved
    try {
      const extraHeaders = formState.baseUrl.trim().replace(/\/+$/, '') === importedBase ? importedHeaders : {}
      saved = saveProfile({ ...formState, models: formState.modelsText, extraHeaders })
      if (!saved) throw new Error('无法重新读取档位')
      refreshModels([saved]).then(() => { if (listeners.size) syncList() })
      if (switchNow) applySwitch(saved, saved.defaultModel)
      formState.statusText = switchNow
        ? '已保存并切换到「' + saved.label + '」，正在重连 Codex…'
        : '已保存档位「' + saved.id + '」，未切换当前生效配置。'
      formState.statusTone = 'good'
      syncList()
      return [{ toast: switchNow ? ('已切换：' + saved.label).slice(0, 40) : '已保存到列表' }]
    } catch (err) {
      formState.statusText = (saved ? '档位已保存，切换失败：' : '保存失败：') + String(err?.message || err).slice(0, 80)
      formState.statusTone = 'bad'
      syncList()
      return [{ toast: formState.statusText.slice(0, 40) }]
    }
  }

  const handleLive = (scope, event) => {
    let fieldName = String(event?.action || '')
    if (fieldName.startsWith('field_')) fieldName = fieldName.slice(6)
    // 兼容从 event.value / args 中读 field
    const v = event?.value
    if ((!fieldName || !KNOWN_KEYS.has(fieldName)) && v && typeof v === 'object' && typeof v.field === 'string') {
      fieldName = v.field
    }
    if (!fieldName || !KNOWN_KEYS.has(fieldName)) return []
    let val
    if (typeof v === 'string' || typeof v === 'number') val = v
    else if (v && typeof v === 'object') {
      for (const cand of ['value', 'text', 'content', 'newValue', fieldName]) {
        if (typeof v[cand] === 'string' || typeof v[cand] === 'number') { val = v[cand]; break }
      }
      if (val === undefined && v.value && typeof v.value === 'object' && typeof v.value.value === 'string') val = v.value.value
    }
    if (val !== undefined) setFieldVal(fieldName, val)
    // 输入变化时不要返回刷新视图，避免打断输入
    return []
  }

  const liveActions = {}
  for (const f of KNOWN_KEYS) {
    liveActions['field_' + f] = (scope, event) => handleLive(scope, event)
  }

  return {
    view: () => ({
      v: 2,
      title: 'Codex 通道切换',
      type: 'stack',
      children: [
        { type: 'text', text: { $: 'data.summary' }, style: { weight: 'medium' } },
        {
          type: 'tabs',
          items: [
            {
              label: '快速切换',
              children: [
                { type: 'callout', text: { $: 'data.modelFetchHint' }, tone: 'info' },
                { type: 'list', items: { $: 'data.items' } },
                { type: 'text', text: '— 管理 / 删除档位 —', style: { weight: 'medium' } },
                { type: 'list', items: { $: 'data.deleteList' } },
                { type: 'list', items: { $: 'data.confirmItems' } },
                { type: 'actions', items: [{ label: '刷新模型列表', action: 'refreshModels', icon: 'refresh' }, { label: '仅刷新本地显示', action: 'refresh', icon: 'list' }] },
              ],
            },
            {
              label: '粘贴识别',
              children: [
                { type: 'text', text: '第 1 步：粘贴你的 config.toml 原文' },
                {
                  type: 'stack',
                  children: [
                    tf('pasteText', 'config.toml 内容（粘贴后点下方按钮识别）', 'data.pasteText', 'model_provider = "OpenAI"\nmodel = "gpt-6.1-sol"\n[model_providers.OpenAI]\nbase_url = "https://..."\nexperimental_bearer_token = "sk-..."', { multiline: true }),
                  ],
                },
                {
                  type: 'actions',
                  items: [
                    { label: '自动识别上面内容', action: 'parseToml', icon: 'search' },
                  ],
                },
                { type: 'callout', text: { $: 'data.statusText' }, tone: { $: 'data.statusTone' } },
                { type: 'text', text: '第 2 步：确认识别出的字段（可直接修改）' },
                {
                  type: 'stack',
                  children: [
                    tf('id', '档位 ID（英文/数字/短横线）', 'data.id', '如 my-key-1', { maxLength: 32 }),
                    tf('label', '显示名称（备注这把 Key）', 'data.label', '如 6.1sol专用Key', { maxLength: 40 }),
                    tf('channel', '渠道名称（按此分组排序）', 'data.channel', '如 provider-a', { maxLength: 24 }),
                    tf('baseUrl', 'Base URL', 'data.baseUrl', 'https://.../v1', { maxLength: 200 }),
                    tf('apiKey', 'API Key', 'data.apiKey', 'sk-...', { maxLength: 256 }),
                    tf('defaultModel', '默认模型 model', 'data.defaultModel', 'gpt-6.1-sol', { maxLength: 80 }),
                    tf('modelsText', '可用模型（请留空 = 自动按 Key 实时拉取）', 'data.modelsText', '留空即可，不要填；特殊需要时才手动逗号分隔', { maxLength: 200 }),
                    tf('note', '备注（选填）', 'data.note', '', { maxLength: 60 }),
                  ],
                },
                {
                  type: 'actions',
                  items: [
                    { label: '保存并立即切换', action: 'saveForm' },
                    { label: '仅保存到列表', action: 'saveOnly', icon: 'save' },
                    { label: '载入当前配置', action: 'loadActive', icon: 'document' },
                  ],
                },
              ],
            },
            {
              label: '上下文/更新',
              children: [
                { type: 'text', text: '默认上下文窗口（model_context_window）' },
                { type: 'callout', text: '提示：上下文设得过大而超出上游承载时可能触发 429。留空保存 = 恢复默认。', tone: 'warn' },
                { type: 'list', items: { $: 'data.ctxPresets' } },
                {
                  type: 'stack',
                  children: [
                    tf('ctxWindowText', '自定义上下文窗口 tokens（如 272000，留空=默认）', 'data.ctxWindowText', '留空则恢复 Codex 默认', { maxLength: 20 }),
                    tf('compactLimitText', '自动压缩阈值 model_auto_compact_token_limit（选填）', 'data.compactLimitText', '例如 240000，留空不设置', { maxLength: 20 }),
                  ],
                },
                {
                  type: 'actions',
                  items: [{ label: '保存上下文并重连', action: 'saveContext', icon: 'save' }],
                },
                { type: 'text', text: '— Codex 版本检测与更新 —' },
                { type: 'callout', text: { $: 'data.updateStatus' }, tone: 'info' },
                {
                  type: 'actions',
                  items: [{ label: '检查更新', action: 'checkUpdate', icon: 'search' }],
                },
                { type: 'actions', items: { $: 'data.updateBtnItems' } },
              ],
            },
          ],
        },
      ],
    }),
    active: () => listeners.size > 0,
    data: (_scope, emit) => {
      listeners.add(emit)
      syncList()
      let stopped = false
      let syncing = false
      const autoSync = async () => {
        if (syncing) return
        syncing = true
        try {
          const cache = readModelCache()
          const stale = readProfiles().filter(p => modelsCacheStale(p, cache))
          if (stale.length) {
            await refreshModels(stale)
            if (!stopped) syncList()
          }
        } finally { syncing = false }
      }
      autoSync()
      const timer = setInterval(() => { if (!stopped) autoSync() }, 25_000)
      return () => { stopped = true; clearInterval(timer); listeners.delete(emit) }
    },
    actions: {
      ...liveActions,
      changePage: (_scope, event) => {
        const { key, index } = event?.value || {}
        if (Object.hasOwn(pages, key) && Number.isInteger(index) && index >= 0) {
          pages[key] = index
          syncList()
        }
        return []
      },
      presetContext: (_scope, event) => {
        const w = String(event?.value?.window || '')
        const c = String(event?.value?.compact || '')
        setFieldVal('ctxWindowText', w)
        setFieldVal('compactLimitText', c)
        emitData({ ...formState, ctxPresets: buildCtxPresets() })
        return [{ toast: w ? `已填入 ${Number(w)/1000}K，点下方保存生效` : '已填入默认（空），点保存生效' }]
      },
      saveContext: (_scope, event) => {
        const w = String(formState.ctxWindowText || '').trim()
        const c = String(formState.compactLimitText || '').trim()

        for (const value of [w, c]) {
          if (value && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 400000)) {
            return [{ toast: '窗口和阈值请填写 1 到 400000 的整数或留空' }]
          }
        }
        if (w && c && Number(c) > Number(w)) return [{ toast: '压缩阈值不能超过上下文窗口' }]
        try {
          editConfig({
            model_context_window: w ? Number(w) : undefined,
            model_auto_compact_token_limit: c ? Number(c) : undefined,
          })
          reconnectCodex()
          dirty.delete('ctxWindowText'); dirty.delete('compactLimitText')
          syncList()
          return [{ toast: w ? `已设为 ${w} tokens` : '已恢复默认上下文' }]
        } catch (err) {
          return [{ toast: `保存失败：${String(err?.message || err).slice(0, 30)}` }]
        }
      },
      checkUpdate: (_scope) => ({
        pending: { label: '正在查询版本…', timeoutMs: 45_000 },
        result: async () => {
          const curVer = await runCmd('codex', ['--version'], 10_000).then((r) => r.match(/(\d+\.\d+\.\d+)/)?.[1] || '未知').catch(() => '未知')
          let latest = ''
          let source = ''
          for (const [label, reg] of [['官方源', 'https://registry.npmjs.org'], ['国内镜像', 'https://registry.npmmirror.com']]) {
            try {
              const r = await runCmd('npm', ['view', '@openai/codex', 'version', `--registry=${reg}`], 15_000)
              const m = r.trim().match(/(\d+\.\d+\.\d+)/)
              if (m) { latest = m[1]; source = label; break }
            } catch {}
          }
          formState.updateBtnItems = []
          if (!latest) {
            formState.updateStatus = `当前版本：${curVer}。查询最新版本失败（网络超时），请稍后重试。`
          } else if (curVer === '未知') {
            formState.updateStatus = '未能读取本机版本，最新版本为 ' + latest
          } else if (latest.localeCompare(curVer, 'en', { numeric: true }) > 0) {
            formState.updateStatus = `发现新版本！当前：${curVer} → 最新：${latest}（来源：${source}）。点下方「立即升级」按钮。`
            formState.updateBtnItems = [{ label: `立即升级到 ${latest}`, action: 'doUpgrade', icon: 'download' }]
          } else {
            formState.updateStatus = `无需升级（${curVer}）。`
            formState.updateBtnItems = []
          }
          emitData({ ...formState }); return [{ type: 'patch', id: 'switcher', data: { updateStatus: formState.updateStatus, updateBtnItems: formState.updateBtnItems } }]
        },
      }),
      doUpgrade: (_scope) => ({
        pending: { label: '正在升级 Codex…', timeoutMs: 60_000 },
        result: async (signal) => {
          try {
            await runCmd('npm', ['install', '-g', '@openai/codex@latest'], 55_000, signal)
            const v = (await runCmd('codex', ['--version'], 10_000).catch(() => '')).match(/(\d+\.\d+\.\d+)/)?.[1] || ''
            cachedUa = ''
            formState.updateStatus = `升级完成！当前版本：${v}。请到 App「引擎」页重启一次引擎使新版本生效。`
            formState.updateBtnItems = []
          } catch (err) {
            formState.updateStatus = `升级未完成：${String(err?.message || err).slice(0, 100)}（可能是下载超时或网络慢，请重试）。`
          }
          emitData({ ...formState }); return [{ type: 'patch', id: 'switcher', data: { updateStatus: formState.updateStatus, updateBtnItems: formState.updateBtnItems } }]
        },
      }),
      refresh: () => { syncList(); return [] },
      refreshModels: () => ({
        pending: { label: '正在拉取模型…', timeoutMs: 60_000 },
        result: async () => {
          const note = await refreshModels(readProfiles())
          syncList()
          return [{ type: 'patch', id: 'switcher', data: { modelFetchHint: note } }]
        },
      }),

      parseToml: (_scope, event) => {
        const fromEvt = extractKnownFields(eventPayload(event))
        const src = (fromEvt.pasteText ?? formState.pasteText).trim()
        if (fromEvt.pasteText !== undefined) setFieldVal('pasteText', src)
        if (!src) {
          formState.statusText = '没有读到粘贴框的内容。请确认：粘贴后先点一下输入框以外的地方让内容落定，再点「自动识别上面内容」。请勿在对话中发送密钥。'
          formState.statusTone = 'warn'
          emitData({ ...formState })
          return [{ toast: '未读到输入内容' }]
        }
        try {
          const doc = parseTomlSubset(src)
          const ex = extractCodexConfig(doc, {})
          importConfig(ex)
          if (!ex.baseUrl && !ex.model && !ex.apiKey) {
            formState.statusText = '没能识别出 base_url / model / token，请检查粘贴内容是否包含 model_provider 和 [model_providers.xxx] 段。'
            formState.statusTone = 'warn'
          } else {
            const missing = []
            if (!ex.baseUrl) missing.push('base_url')
            if (!ex.model) missing.push('model')
            if (!ex.apiKey) missing.push(`Key（检测到${ex.keyHint || '未找到 token'}，请在下方补填）`)
            if (missing.length) {
              formState.statusText = `部分识别：已填入 ${ex.baseUrl ? 'base_url、model ' : 'model '}，还缺 ${missing.join('、')}，补填后点保存即可。`
              formState.statusTone = 'warn'
            } else {
              formState.statusText = `识别成功！provider=${ex.providerId}，model=${ex.model}，Key=${maskKey(ex.apiKey)}，自定义头 ${Object.keys(ex.headers).length} 个。已自动填入下方表单，可直接改完保存。`
              formState.statusTone = 'good'
            }
          }
        } catch (err) {
          setFieldVal('apiKey', '')
          importedHeaders = {}
          formState.statusText = '解析出错：' + String(err?.message || err).slice(0, 60)
          formState.statusTone = 'bad'
        }
        emitData({ ...formState })
        return []
      },
      saveForm: () => save(true),
      saveOnly: () => save(false),
      loadActive: () => {
        try {
          const doc = parseTomlSubset(fs.readFileSync(CONFIG_PATH, 'utf8'))
          const ex = extractCodexConfig(doc)
          importConfig(ex)
          formState.statusText = '已载入当前配置，确认档位和模型后保存。'
          formState.statusTone = 'info'
        } catch (err) {
          formState.statusText = '读取失败：' + String(err?.message || err).slice(0, 60)
          formState.statusTone = 'bad'
        }
        syncList()
        return []
      },
      requestDelete: (_scope, event) => {
        const id = String(event?.value?.profile || '')
        const p = readProfile(id)
        if (!p) return [{ toast: '未找到该档位' }]
        formState.pendingDeleteId = p.id
        pendingSource = p.source
        syncList()
        return [{ toast: `确定删除 ${p.label} 吗？请点下方确认`.slice(0, 40) }]
      },
      cancelDelete: () => {
        formState.pendingDeleteId = ''
        syncList()
        return [{ toast: '已取消删除' }]
      },
      doDelete: (_scope, event) => {
        const id = String(event?.value?.profile || formState.pendingDeleteId || '')
        if (!id || id !== formState.pendingDeleteId || readProfile(id)?.source !== pendingSource) {
          formState.pendingDeleteId = ''
          syncList()
          return [{ toast: '删除请求已失效，请重新操作' }]
        }
        const src = path.join(PROVIDERS_DIR, `${id}.toml`)
        if (!fs.existsSync(src)) {
          formState.pendingDeleteId = ''
          syncList()
          return [{ toast: '该档位已不存在' }]
        }
        try {
          const trashDir = path.join(PROVIDERS_DIR, '.trash')
          fs.mkdirSync(trashDir, { recursive: true })
          fs.renameSync(src, path.join(trashDir, id + '-' + Date.now() + '-' + randomUUID() + '.toml'))
          try { updateCache(id) } catch {}
          const isActive = readCurrent().profile === id
          formState.pendingDeleteId = ''
          formState.statusText = isActive
            ? `已将「${id}」移出列表（已备份到 .trash）。当前正在进行的对话不受影响，下次请切换其它档位。`
            : `已将档位「${id}」移出快速切换列表，备份在 ~/.codex/providers/.trash/。`
          formState.statusTone = 'info'
          syncList()
          return [{ toast: `已移除档位 ${id}（已备份）`.slice(0, 40) }]
        } catch (err) {
          formState.pendingDeleteId = ''
          syncList()
          return [{ toast: `删除失败：${String(err?.message || err).slice(0, 30)}` }]
        }
      },
      pick: (_scope, event) => {
        const args = event?.value || {}
        const profile = readProfile(String(args.profile || ''))
        if (!profile) return [{ toast: '未找到该配置档位' }, { refresh: true }]
        try {
          applySwitch(profile, args.model)
          formState.statusText = `已切换到「${profile.label}」（${args.model}），Codex 正在自动重连。`
          formState.statusTone = 'good'
          syncList()
          return [{ toast: ('已切到 ' + profile.label).slice(0, 40) }]
        } catch (err) {
          return [{ toast: String(err?.message || err).slice(0, 40) }]
        }
      },
    },
  }
}

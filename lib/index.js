import fs from 'node:fs'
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
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, '\n').replace(/\\\\/g, '\\')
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
    const obj = {}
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

export function parseTomlSubset(src) {
  const root = {}
  let cur = root
  const rawLines = String(src || '').split(/\r?\n/)
  const cleanLines = []
  for (const raw of rawLines) {
    let out = '', quote = null, esc = false
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i]
      if (esc) { out += ch; esc = false; continue }
      if (quote === '"' && ch === '\\') { out += ch; esc = true; continue }
      if (quote) { out += ch; if (ch === quote) quote = null; continue }
      if (ch === '"' || ch === "'") { quote = ch; out += ch; continue }
      if (ch === '#') break
      out += ch
    }
    cleanLines.push(out)
  }
  const bal = (s) => {
    let q = null, b = 0, k = 0
    for (let i = 0; i < s.length; i++) {
      const c = s[i]
      if (q) { if (c === q && s[i - 1] !== '\\') q = null; continue }
      if (c === '"' || c === "'") { q = c; continue }
      if (c === '[') b++; else if (c === ']') b--
      else if (c === '{') k++; else if (c === '}') k--
    }
    return b + k
  }
  const entries = []
  let acc = ''
  for (const l of cleanLines) {
    const t = l.trim()
    if (!t && !acc) continue
    acc = acc ? acc + ' ' + t : t
    if (bal(acc) <= 0) { entries.push(acc); acc = '' }
  }
  if (acc) entries.push(acc)

  for (const entry of entries) {
    const s = entry.trim()
    if (s.startsWith('[') && s.endsWith(']')) {
      const inner = s.slice(1, -1).trim()
      const parts = splitTop(inner, '.').map((p) => unq(p.trim()))
      cur = root
      for (const part of parts) {
        if (!part) continue
        if (typeof cur[part] !== 'object' || cur[part] === null) cur[part] = {}
        cur = cur[part]
      }
      continue
    }
    const eq = findTopEq(s)
    if (eq < 0) continue
    const keyParts = splitTop(s.slice(0, eq).trim(), '.').map((p) => unq(p.trim()))
    let obj = cur
    for (const kp of keyParts.slice(0, -1)) {
      if (!kp) continue
      if (typeof obj[kp] !== 'object' || obj[kp] === null) obj[kp] = {}
      obj = obj[kp]
    }
    if (keyParts.length) obj[keyParts[keyParts.length - 1]] = parseVal(s.slice(eq + 1))
  }
  return root
}

export function extractCodexConfig(doc, env = process.env) {
  const rawProvider = String(doc.model_provider || '').trim()
  const provs = (doc.model_providers && typeof doc.model_providers === 'object') ? doc.model_providers : {}
  const pKey = rawProvider
    ? (Object.keys(provs).find((k) => k.toLowerCase() === rawProvider.toLowerCase()) || rawProvider)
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
    if (env[p.env_key]) apiKey = env[p.env_key]
  } else if (typeof doc.experimental_bearer_token === 'string' && doc.experimental_bearer_token) {
    apiKey = doc.experimental_bearer_token
  } else if (env.OPENAI_API_KEY) {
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

function writeModelCache(obj) {
  try {
    fs.mkdirSync(PROVIDERS_DIR, { recursive: true })
    fs.writeFileSync(MODEL_CACHE_PATH, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
  } catch {}
}

function getProfileModels(p, cacheArg) {
  const cache = cacheArg || readModelCache()
  const entry = cache[p.id]
  if (entry && Array.isArray(entry.models) && entry.models.length > 0) {
    return [...entry.models]
  }
  return p.defaultModel ? [p.defaultModel] : []
}

async function fetchProfileModels(p) {
  const cleanBase = String(p.baseUrl || '').replace(/\/+$/, '')
  const url = cleanBase.endsWith('/models') ? cleanBase : cleanBase + '/models'
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 12_000)
  try {
    const headers = {
      'Authorization': 'Bearer ' + p.apiKey,
      'Accept': 'application/json',
      'originator': 'codex_cli_rs',
      'User-Agent': getCodexUa(),
      'x-openai-actor-authorization': 'local-image-extension',
      ...(p.extraHeaders || {}),
    }
    const res = await fetch(url, { method: 'GET', headers, signal: controller.signal })
    const text = await res.text()
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 80)}`)
    }
    const body = JSON.parse(text)
    const rawList = Array.isArray(body.data) ? body.data.map((x) => (typeof x === 'string' ? x : x?.id)).filter(Boolean)
      : Array.isArray(body.models) ? body.models.map((x) => (typeof x === 'string' ? x : x?.slug || x?.id)).filter(Boolean)
      : []
    const chatModels = rawList.map((m) => String(m).trim()).filter((m) => m && !NON_CHAT_MODEL_RE.test(m))
    const finalModels = chatModels.length > 0 ? [...new Set(chatModels)] : rawList
    if (finalModels.length === 0) throw new Error('接口未返回模型列表')
    return { models: finalModels.sort(), error: '' }
  } finally {
    clearTimeout(timer)
  }
}

let refreshingModels = false
let inflightRefresh = null
let pendingFullRefresh = false
let lastSyncNote = ''

async function runFetchBatch(targets) {
  const cache = readModelCache()
  let okCount = 0
  const errs = []
  let cursor = 0
  const worker = async () => {
    while (cursor < targets.length) {
      const p = targets[cursor++]
      try {
        const r = await fetchProfileModels(p)
        cache[p.id] = { models: r.models, updatedAt: Date.now(), error: '' }
        okCount++
      } catch (err) {
        const msg = String(err?.message || err).slice(0, 60)
        cache[p.id] = { ...(cache[p.id] || {}), error: msg, checkedAt: Date.now() }
        errs.push(`${p.label}: ${msg}`)
      }
      writeModelCache(cache)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, targets.length) }, () => worker()))
  return { okCount, errs }
}

async function refreshAllModels(onlyProfileId = '', force = false) {
  // 单档位指定刷新：直接独立执行，绝不因为全量刷新在跑而跳过该档位
  if (!onlyProfileId) {
    if (refreshingModels && inflightRefresh) {
      if (force) pendingFullRefresh = true
      return inflightRefresh
    }
    refreshingModels = true
    inflightRefresh = (async () => {
      try {
        do {
          pendingFullRefresh = false
          const targets = readProfiles()
          const { okCount, errs } = await runFetchBatch(targets)
          lastSyncNote = errs.length
            ? `模型更新：${okCount} 个档位已刷新，${errs.length} 个失败（${errs[0]}）`
            : `模型已按各 API Key 实时查询更新（${okCount} 个档位）`
        } while (pendingFullRefresh)
        return lastSyncNote
      } finally {
        refreshingModels = false
        inflightRefresh = null
      }
    })()
    return inflightRefresh
  }

  // 单档位刷新
  const p = readProfiles().find((x) => x.id === onlyProfileId)
  if (!p) return '未找到该档位'
  const { okCount, errs } = await runFetchBatch([p])
  const note = errs.length ? `${p.label} 拉取失败：${errs[0]}` : `${p.label} 模型已更新（共 ${(getProfileModels(p).length)} 个）`
  lastSyncNote = note
  return note
}

function modelsCacheStale(p, maxAgeMs = 30_000) {
  const cache = readModelCache()
  const entry = cache[p.id]
  if (!entry) return true
  if (!entry.models || entry.models.length === 0) {
    // 失败的每 60 秒重试一次
    const t = entry.checkedAt || 0
    return Date.now() - t > 60_000
  }
  const t = entry.updatedAt || 0
  return Date.now() - t > maxAgeMs
}

// ---------------- 档位与配置读写 ----------------
function readProfiles() {
  const out = []
  let files = []
  try {
    files = fs.readdirSync(PROVIDERS_DIR).filter((f) => f.endsWith('.toml')).sort()
  } catch {
    return out
  }
  for (const file of files) {
    const id = file.slice(0, -5)
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) continue
    try {
      const text = fs.readFileSync(path.join(PROVIDERS_DIR, file), 'utf8')
      const doc = parseTomlSubset(text)
      const models = Array.isArray(doc.models) ? doc.models.map(String).filter(Boolean) : []
      const defaultModel = String(doc.default_model || models[0] || 'gpt-6.1-sol')
      const modelList = models.length ? models : [defaultModel]
      out.push({
        id,
        label: String(doc.label || id),
        channel: String(doc.channel || deriveChannelName(doc.base_url)),
        note: String(doc.note || ''),
        baseUrl: String(doc.base_url || ''),
        apiKey: String(doc.api_key || ''),
        defaultModel,
        models: modelList,
        extraHeaders: (doc.extra_headers && typeof doc.extra_headers === 'object' && !Array.isArray(doc.extra_headers)) ? doc.extra_headers : {},
      })
    } catch {}
  }
  return out
}

function saveProfile({ id, label, channel, note, baseUrl, apiKey, defaultModel, models, extraHeaders }) {
  const cleanId = String(id || '').trim()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(cleanId)) {
    throw new Error('档位 ID 只能包含字母、数字、-、_')
  }
  if (!/^https:\/\//.test(String(baseUrl || '').trim())) {
    throw new Error('Base URL 需以 https:// 开头')
  }
  if (!String(apiKey || '').trim()) {
    throw new Error('请填写 API Key（或原配置里的 experimental_bearer_token）')
  }
  const modelList = (Array.isArray(models) ? models : String(models || '').split(','))
    .map((s) => String(s).trim()).filter(Boolean)
  const uniqueModels = [...new Set(modelList)]
  const dm = String(defaultModel || uniqueModels[0] || '').trim()
  if (!dm) throw new Error('请填写默认模型')
  if (!uniqueModels.includes(dm) && uniqueModels.length > 0) uniqueModels.unshift(dm)

  const q = (s) => '"' + String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ') + '"'
  const hdrs = Object.entries(extraHeaders || {})
    .filter(([k, v]) => /^[A-Za-z0-9-]+$/.test(k) && typeof v === 'string' && v !== '')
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

  fs.mkdirSync(PROVIDERS_DIR, { recursive: true })
  fs.writeFileSync(path.join(PROVIDERS_DIR, `${cleanId}.toml`), toml, { mode: 0o600 })
  return { id: cleanId, defaultModel: dm, models: uniqueModels }
}

function readCurrent() {
  try {
    const text = fs.readFileSync(CONFIG_PATH, 'utf8')
    const doc = parseTomlSubset(text)
    const curMatch = /^\s*# current_profile:\s*(\S+)/m.exec(text)
    return {
      profile: curMatch ? curMatch[1] : '',
      model: String(doc.model || ''),
      provider: String(doc.model_provider || ''),
      baseUrl: String(doc.model_providers?.OpenAI?.base_url || Object.values(doc.model_providers || {})[0]?.base_url || ''),
    }
  } catch {
    return { profile: '', model: '', provider: '', baseUrl: '' }
  }
}


let cachedUa = ''
function getCodexUa() {
  let ver = '0.180.0'
  try {
    const out = execFileSync('codex', ['--version'], { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' })
    const m = String(out).match(/(\d+\.\d+\.\d+)/)
    if (m) ver = m[1]
  } catch {}
  cachedUa = `codex_cli_rs/${ver}`
  return cachedUa
}

function buildToml(profile, model) {
  const extra = { 'x-openai-actor-authorization': 'local-image-extension', ...profile.extraHeaders }
  const q = (s) => JSON.stringify(String(s ?? ''))
  const headerStr = [
    '"originator" = "codex_cli_rs"',
    `"User-Agent" = ${q(getCodexUa())}`,
    ...Object.entries(extra).map(([k, v]) => `${q(k)} = ${q(v)}`),
  ].join(', ')

  return [
    `# current_profile: ${profile.id}`,
    'model_provider = "OpenAI"',
    `model = ${q(model)}`,
    `review_model = ${q(model)}`,
    'web_search = "live"',
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    '',
    '[sandbox_workspace_write]',
    'network_access = true',
    '',
    '[model_providers.OpenAI]',
    'name = "OpenAI"',
    `base_url = ${q(profile.baseUrl)}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'request_max_retries = 2',
    'stream_max_retries = 2',
    `experimental_bearer_token = ${q(profile.apiKey)}`,
    `http_headers = { ${headerStr} }`,
    '',
    '[features]',
    'api_key_model_discovery = true',
    'image_generation = true',
    'goals = true',
    '',
  ].join('\n')
}

function applySwitch(profile, model) {
  if (!profile.baseUrl || !profile.apiKey) throw new Error('该档位缺少地址或 Key')
  const allowed = getProfileModels(profile)
  if (allowed.length && !allowed.includes(model)) {
    throw new Error(`该档位未列出此模型：${allowed.slice(0, 5).join('、')}…`)
  }
  fs.mkdirSync(CODEX_DIR, { recursive: true })
  if (fs.existsSync(CONFIG_PATH)) {
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
    fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak-${ts}`)
  }
  fs.writeFileSync(CONFIG_PATH, buildToml(profile, model), { mode: 0o600 })

  try {
    const prefsPath = path.join(DSH_CODEX_DIR, 'prefs.json')
    const prefs = fs.existsSync(prefsPath) ? JSON.parse(fs.readFileSync(prefsPath, 'utf8')) : {}
    prefs.model = model
    fs.writeFileSync(prefsPath, JSON.stringify(prefs, null, 2) + '\n')
  } catch {}

  try {
    const chPath = path.join(DSH_CODEX_DIR, 'channels.json')
    if (fs.existsSync(chPath)) {
      const ch = JSON.parse(fs.readFileSync(chPath, 'utf8'))
      if (Array.isArray(ch.channels) && ch.channels.length > 0) {
        fs.writeFileSync(chPath, '{\n  "channels": []\n}\n')
      }
    }
  } catch {}

  for (const entry of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const cmd = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ')
      if (cmd.includes('codex') && cmd.includes('app-server') && !cmd.includes('node')) {
        const pid = Number(entry)
                if (pid > 1 && pid !== process.pid) process.kill(pid, 'SIGTERM')
      }
    } catch {}
  }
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

// 给所有 textField 绑 onChange，实时把值同步到 live 内存，彻底摆脱 form submit 回传格式的不确定性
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
    let emitData = () => {}
    const live = {
      ctxWindowText: '', compactLimitText: '',
      pasteText: '', id: '', label: '', channel: '', note: '', baseUrl: '', apiKey: '', defaultModel: '', modelsText: '',
      dirty: new Set(),
    }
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
      ctxStatus: '',
      updateStatus: '点击下方「检查更新」查询 npm 上的最新 Codex 版本。',
      updateBtnItems: [],
      pendingDeleteId: '',
      pendingDeleteLabel: '',
    }

    // 把表单某字段同步给内存 live 和界面初始回显
    const setFieldVal = (k, v, forceView = false) => {
      const s = String(v ?? '')
      live[k] = s
      live.dirty.add(k)
      if (forceView || !formState[k]) formState[k] = s
    }

    const syncList = () => {
      const profiles = readProfiles()
      const cur = readCurrent()
      // 按渠道名称排序（自定义 channel 字段），同渠道内再按档位 label 排序
      const sortedProfiles = [...profiles].sort((a, b) => {
        const ca = (a.channel || 'default').localeCompare(b.channel || 'default', 'zh-CN')
        return ca !== 0 ? ca : a.label.localeCompare(b.label, 'zh-CN')
      })
      const cache = readModelCache()
      const items = []
      const groups = new Map()
      for (const p of sortedProfiles) {
        const ch = p.channel || deriveChannelName(p.baseUrl)
        if (!groups.has(ch)) groups.set(ch, [])
        groups.get(ch).push(p)
      }
      const modelCacheErr = []
      const MAX_ITEMS = 48
      outer: for (const [ch, group] of groups) {
        const totalModels = group.reduce((n, p) => n + getProfileModels(p, cache).length, 0)
        if (items.length >= MAX_ITEMS - 1) break outer
        items.push({
          title: `▸ 渠道：${ch}`,
          subtitle: `${group.length} 个 Key 档位 · 约 ${totalModels} 个可用模型`,
          icon: 'cloud',
          tone: 'info',
        })
        for (const p of group) {
          const pModels = getProfileModels(p, cache)
          const cacheErr = cache[p.id]?.error
          if (cacheErr) modelCacheErr.push(`${p.label}: ${cacheErr}`)
          const listToShow = pModels.slice(0, 10)
          for (const m of listToShow) {
            if (items.length >= MAX_ITEMS - 1) break outer
            const isCurrent = (p.id === cur.profile && m === cur.model) || (cur.baseUrl === p.baseUrl && m === cur.model)
            const subText = group.length > 1
              ? `${p.label} · ${maskKey(p.apiKey)}`
              : (cacheErr ? `刷新失败(用缓存)：${cacheErr}` : '点击切换到此模型')
            items.push({
              title: `${isCurrent ? '✓ ' : '　'}${m}`,
              subtitle: subText.slice(0, 50),
              trailing: isCurrent ? '当前' : '切换',
              tone: isCurrent ? 'good' : undefined,
              icon: isCurrent ? 'check' : 'bolt',
              action: { id: 'pick', args: { profile: p.id, model: m } },
            })
          }
          if (pModels.length > listToShow.length && items.length < MAX_ITEMS - 1) {
            items.push({
              title: `… ${p.label} 还有 ${pModels.length - listToShow.length} 个模型`,
              subtitle: `在「粘贴识别」里改默认模型可切到其余模型`,
              icon: 'more',
            })
          }
        }
      }
      if (items.length >= MAX_ITEMS - 1 && profiles.length > 0) {
        items.push({
          title: '… 模型较多，列表已折叠部分',
          subtitle: '可用「粘贴识别」编辑档位的默认模型直接切换',
          icon: 'info',
        })
      }
      const deleteList = []
      for (const p of profiles) {
        const isCur = p.id === cur.profile
        deleteList.push({
          title: `${isCur ? '✓ ' : ''}${p.label}`,
          subtitle: isCur ? '当前使用中 · 移出列表不影响当前对话' : `${p.models.join('、')} · 点击准备移除`,
          trailing: '删除',
          tone: 'bad',
          icon: 'delete',
          action: { id: 'requestDelete', args: { profile: p.id } },
        })
      }
      formState.deleteList = deleteList
      const pending = formState.pendingDeleteId ? profiles.find((p) => p.id === formState.pendingDeleteId) : null
      if (!pending) { formState.pendingDeleteId = ''; formState.pendingDeleteLabel = '' }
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
      if (!formState.ctxWindowText) {
        try {
          const cd = parseTomlSubset(fs.readFileSync(CONFIG_PATH, 'utf8'))
          if (cd.model_context_window) { formState.ctxWindowText = String(cd.model_context_window); live.ctxWindowText = String(cd.model_context_window) }
          if (cd.model_auto_compact_token_limit) { formState.compactLimitText = String(cd.model_auto_compact_token_limit); live.compactLimitText = String(cd.model_auto_compact_token_limit) }
        } catch {}
      }
      formState.items = items
      formState.modelFetchHint = refreshingModels ? '正在后台向各 API Key 查询最新模型列表…' : (lastSyncNote || modelCacheErr[0] || '列表模型来自各 Key 的 /models 接口实时查询（自动缓存，可点下方「刷新模型列表」手动更新）。')
      formState.ctxPresets = buildCtxPresets()
      emitData({ ...formState })
    }

    const loadProfileToForm = (p, toastMsg) => {
      const vals = {
        id: p.id || '', label: p.label || p.id || '', channel: p.channel || deriveChannelName(p.baseUrl), note: p.note || '',
        baseUrl: p.baseUrl || '', apiKey: p.apiKey || '',
        defaultModel: p.defaultModel || p.models?.[0] || '',
        modelsText: (p.models || []).join(', '),
      }
      for (const [k, v] of Object.entries(vals)) setFieldVal(k, v, true)
      if (toastMsg) {
        formState.statusText = toastMsg
        formState.statusTone = 'info'
      }
    }

    ctx.dshGo.on('open-switcher', () => [{ open: 'panel:switcher' }])

    const ALL_KEYS = ['pasteText','id','label','note','baseUrl','apiKey','defaultModel','modelsText','ctxWindowText','compactLimitText','channel']
    const handleLive = (scope, event) => {
      let fieldName = String(event?.action || '')
      if (fieldName.startsWith('field_')) fieldName = fieldName.slice(6)
      // 兼容从 event.value / args 中读 field
      const v = event?.value
      if ((!fieldName || !ALL_KEYS.includes(fieldName)) && v && typeof v === 'object' && typeof v.field === 'string') {
        fieldName = v.field
      }
      if (!fieldName || !ALL_KEYS.includes(fieldName)) return []
      let val
      if (typeof v === 'string' || typeof v === 'number') val = v
      else if (v && typeof v === 'object') {
        for (const cand of ['value', 'text', 'content', 'newValue', fieldName]) {
          if (typeof v[cand] === 'string' || typeof v[cand] === 'number') { val = v[cand]; break }
        }
        if (val === undefined && v.value && typeof v.value === 'object' && typeof v.value.value === 'string') val = v.value.value
      }
      if (val !== undefined) {
        live[fieldName] = String(val)
        live.dirty.add(fieldName)
        formState[fieldName] = String(val)
      }
      // 输入变化时不要返回刷新视图，避免打断输入
      return []
    }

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

    const liveActions = {}
    for (const f of ['pasteText','id','label','note','baseUrl','apiKey','defaultModel','modelsText','ctxWindowText','compactLimitText','channel']) {
      liveActions['field_' + f] = (scope, event) => handleLive(scope, event)
    }

    ctx.dshGo.panel('switcher', {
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
      data: (_scope, emit) => {
        emitData = (data) => emit(data)
        syncList()
        let stopped = false
        const autoSync = async () => {
          try {
            // 只拉取未缓存或缓存已过期的档位
            const stale = readProfiles().filter((p) => modelsCacheStale(p, 30_000))
            if (stale.length > 0) {
              for (const p of stale) await refreshAllModels(p.id, true)
              if (!stopped) syncList()
            }
          } catch {}
        }
        autoSync()
        const timer = setInterval(() => { if (!stopped) autoSync() }, 25_000)
        return () => { stopped = true; clearInterval(timer); emitData = () => {} }
      },
      actions: {
        ...liveActions,
        presetContext: (_scope, event) => {
          const w = String(event?.value?.window || '')
          const c = String(event?.value?.compact || '')
          live.ctxWindowText = w; live.compactLimitText = c
          live.dirty.add('ctxWindowText'); live.dirty.add('compactLimitText')
          formState.ctxWindowText = w; formState.compactLimitText = c
          emitData({ ...formState, ctxPresets: buildCtxPresets() })
          return [{ refresh: true }, { toast: w ? `已填入 ${Number(w)/1000}K，点下方保存生效` : '已填入默认（空），点保存生效' }]
        },
        saveContext: (_scope, event) => {
          const w = String(live.ctxWindowText || '').trim()
          const c = String(live.compactLimitText || '').trim()
          // 如果 extractKnownFields 没包含 ctx 字段，上面取不到就回退 live

          if (w && !/^\d+$/.test(w)) return [{ toast: '上下文窗口只能填纯数字或留空' }]
          if (c && !/^\d+$/.test(c)) return [{ toast: '压缩阈值只能填纯数字或留空' }]
          if (w && Number(w) > 400000) {
            return [{ toast: '超过 400K 易触发上游 429，建议不超过 400K' }]
          }
          try {
            let text = fs.existsSync(CONFIG_PATH) ? fs.readFileSync(CONFIG_PATH, 'utf8') : ''
            const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
            fs.copyFileSync(CONFIG_PATH, `${CONFIG_PATH}.bak-${ts}`)
            // 移除已有的两个键（仅顶层非注释行）
            text = text.split('\n').filter((line) => !/^\s*(model_context_window|model_auto_compact_token_limit)\s*=/.test(line)).join('\n')
            // 插到第一个 [section] 之前（顶层字段必须在任何 [section] 前）
            const lines = text.split('\n')
            let insertAt = lines.findIndex((l) => l.trim().startsWith('['))
            if (insertAt < 0) insertAt = lines.length
            const toInsert = []
            if (w) toInsert.push(`model_context_window = ${w}`)
            if (c) toInsert.push(`model_auto_compact_token_limit = ${c}`)
            lines.splice(insertAt, 0, ...toInsert)
            // 若原本没换行导致 section 粘连，保证空行
            fs.writeFileSync(CONFIG_PATH, lines.join('\n'), { mode: 0o600 })
            // 重连 codex 后端让新上下文生效
            for (const entry of fs.readdirSync('/proc')) {
              if (!/^\d+$/.test(entry)) continue
              try {
                const cmd = fs.readFileSync(`/proc/${entry}/cmdline`, 'utf8').replace(/\0/g, ' ')
                if (cmd.includes('codex') && cmd.includes('app-server') && !cmd.includes('node')) {
                  const pid = Number(entry)
                if (pid > 1 && pid !== process.pid) process.kill(pid, 'SIGTERM')
                }
              } catch {}
            }
            live.dirty.delete('ctxWindowText'); live.dirty.delete('compactLimitText')
            formState.ctxStatus = w ? `上下文窗口已设为 ${w}，已重连 Codex 生效。` : '已恢复默认上下文窗口，已重连 Codex。'
            formState.statusTone = 'good'
            syncList()
            return [{ toast: w ? `已设为 ${w} tokens` : '已恢复默认上下文' }]
          } catch (err) {
            return [{ toast: `保存失败：${String(err?.message || err).slice(0, 30)}` }]
          }
        },
        checkUpdate: (_scope) => ({
          pending: { label: '正在查询版本…', timeoutMs: 30_000 },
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
            if (!latest) {
              formState.updateStatus = `当前版本：${curVer}。查询最新版本失败（网络超时），请稍后重试。`
            } else if (latest !== curVer) {
              formState.updateStatus = `发现新版本！当前：${curVer} → 最新：${latest}（来源：${source}）。点下方「立即升级」按钮。`
              formState.updateBtnItems = [{ label: `立即升级到 ${latest}`, action: 'doUpgrade', icon: 'download' }]
            } else {
              formState.updateStatus = `已是最新版（${curVer}），无需更新。`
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
              formState.updateStatus = `升级完成！当前版本：${v}。请到 App「引擎」页重启一次引擎使新版本生效。`
              formState.updateBtnItems = []
            } catch (err) {
              formState.updateStatus = `升级未完成：${String(err?.message || err).slice(0, 100)}（可能是下载超时或网络慢，请重试）。`
            }
            emitData({ ...formState }); return [{ type: 'patch', id: 'switcher', data: { updateStatus: formState.updateStatus, updateBtnItems: formState.updateBtnItems } }]
          },
        }),
        refresh: () => { syncList(); return [{ refresh: true }] },
        refreshModels: () => ({
          pending: { label: '正在拉取模型…', timeoutMs: 30_000 },
          result: async () => {
            const note = await refreshAllModels('', true)
            syncList()
            emitData({ ...formState, modelFetchHint: note })
            return [{ type: 'patch', id: 'switcher', data: { modelFetchHint: note, items: formState.items } }]
          },
        }),

        parseToml: (_scope, event) => {
          const fromEvt = extractKnownFields(eventPayload(event))
          const candidates = [live.pasteText, fromEvt.pasteText].filter((x) => typeof x === 'string' && x.trim() !== '')
          const rawPaste = candidates.find((x) => x.includes('=')) || candidates[0] || ''
          const src = rawPaste.trim()
          if (fromEvt.pasteText !== undefined) { live.pasteText = src; live.dirty.add('pasteText') }
          if (!src) {
            formState.statusText = '没有读到粘贴框的内容。请确认：粘贴后先点一下输入框以外的地方让内容落定，再点「自动识别上面内容」。若仍不行，可以把内容直接发在当前对话里让 AI 帮你建档位。'
            formState.statusTone = 'warn'
            emitData({ ...formState })
            return [{ toast: '未读到输入内容' }]
          }
          try {
            const doc = parseTomlSubset(src)
            const ex = extractCodexConfig(doc)
            if (!ex.baseUrl && !ex.model && !ex.apiKey) {
              formState.statusText = '没能识别出 base_url / model / token，请检查粘贴内容是否包含 model_provider 和 [model_providers.xxx] 段。'
              formState.statusTone = 'warn'
            } else {
              const existing = ex.baseUrl && ex.apiKey ? readProfiles().find((p) => p.baseUrl === ex.baseUrl && p.apiKey === ex.apiKey) : null
              setFieldVal('id', existing ? existing.id : ex.suggestedId, true)
              setFieldVal('label', existing ? existing.label : `${ex.providerName}·${(ex.model || 'codex').replace('gpt-', '')}`.slice(0, 24), true)
              setFieldVal('note', existing ? existing.note : `wire_api=${ex.wireApi}`, true)
              setFieldVal('baseUrl', ex.baseUrl || (existing ? existing.baseUrl : ''), true)
              if (ex.apiKey) setFieldVal('apiKey', ex.apiKey, true)
              else if (existing) setFieldVal('apiKey', existing.apiKey, true)
              setFieldVal('defaultModel', ex.model, true)
              setFieldVal('modelsText', '', true) // 可用模型默认留空，由接口实时拉取
              const missing = []
              if (!ex.baseUrl) missing.push('base_url')
              if (!ex.apiKey && !(existing && existing.apiKey)) missing.push(`Key（检测到${ex.keyHint || '未找到 token'}，请在下方补填）`)
              if (missing.length) {
                formState.statusText = `部分识别：已填入 ${ex.baseUrl ? 'base_url、model ' : 'model '}，还缺 ${missing.join('、')}，补填后点保存即可。`
                formState.statusTone = 'warn'
              } else {
                formState.statusText = `识别成功！provider=${ex.providerId}，model=${ex.model}，Key=${maskKey(ex.apiKey)}，自定义头 ${Object.keys(ex.headers).length} 个。已自动填入下方表单，可直接改完保存。`
                formState.statusTone = 'good'
              }
            }
          } catch (err) {
            formState.statusText = '解析出错：' + String(err?.message || err).slice(0, 60)
            formState.statusTone = 'bad'
          }
          emitData({ ...formState })
          return [{ refresh: true }]
        },
        saveForm: (_scope, event) => {
          const merged = { id: live.id, label: live.label, channel: live.channel, note: live.note, baseUrl: live.baseUrl, apiKey: live.apiKey, defaultModel: live.defaultModel, modelsText: live.dirty.has('modelsText') ? live.modelsText : '' }
          try {
            const models = String(merged.modelsText || '').split(',').map((s) => s.trim()).filter(Boolean)
            const saved = saveProfile({ ...merged, models })
            const prof = readProfiles().find((p) => p.id === saved.id)
            applySwitch(prof, saved.defaultModel)
            refreshAllModels(prof.id, true).then(() => { if (emitData) syncList() }).catch(() => {})
            formState.statusText = `已保存「${prof.label}」并切换生效（模型 ${saved.defaultModel}），正在重连 Codex…`
            formState.statusTone = 'good'
            syncList()
            return [{ toast: `已切换：${prof.label}` }]
          } catch (err) {
            formState.statusText = '保存未成功：' + String(err?.message || err).slice(0, 80)
            formState.statusTone = 'bad'
            syncList()
            return [{ toast: String(err?.message || '保存失败').slice(0, 40) }]
          }
        },
        saveOnly: (_scope, event) => {
          const merged = { id: live.id, label: live.label, channel: live.channel, note: live.note, baseUrl: live.baseUrl, apiKey: live.apiKey, defaultModel: live.defaultModel, modelsText: live.dirty.has('modelsText') ? live.modelsText : '' }
          try {
            const models = String(merged.modelsText || '').split(',').map((s) => s.trim()).filter(Boolean)
            const saved = saveProfile({ ...merged, models })
            refreshAllModels(saved.id, true).then(() => { if (emitData) syncList() }).catch(() => {})
            formState.statusText = `已保存档位「${saved.id}」，未切换当前生效配置。`
            formState.statusTone = 'good'
            syncList()
            return [{ toast: '已保存到列表' }]
          } catch (err) {
            formState.statusText = '保存未成功：' + String(err?.message || err).slice(0, 80)
            formState.statusTone = 'bad'
            syncList()
            return [{ toast: String(err?.message || '保存失败').slice(0, 40) }]
          }
        },
        loadActive: () => {
          try {
            const doc = parseTomlSubset(fs.readFileSync(CONFIG_PATH, 'utf8'))
            const ex = extractCodexConfig(doc)
            loadProfileToForm({
              id: formState.id || 'current-edit',
              label: `当前配置(${ex.providerId})`,
              note: '从 ~/.codex/config.toml 读取',
              baseUrl: ex.baseUrl,
              apiKey: ex.apiKey,
              defaultModel: ex.model,
              models: ex.models,
            }, `已读取当前生效配置：${ex.baseUrl || '未找到 base_url'}。修改后点「保存为新档位并切换」即可。`)
            formState.statusTone = 'info'
          } catch (err) {
            formState.statusText = '读取失败：' + String(err?.message || err).slice(0, 60)
            formState.statusTone = 'bad'
          }
          syncList()
          return [{ refresh: true }]
        },
        requestDelete: (_scope, event) => {
          const id = String(event?.value?.profile || '')
          const p = readProfiles().find((x) => x.id === id)
          if (!p) return [{ toast: '未找到该档位' }]
          formState.pendingDeleteId = p.id
          formState.pendingDeleteLabel = p.label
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
          if (!id || id !== formState.pendingDeleteId) {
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
            const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
            fs.renameSync(src, path.join(trashDir, `${id}-${ts}.toml`))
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
          const profile = readProfiles().find((p) => p.id === args.profile)
          if (!profile) return [{ toast: '未找到该配置档位' }, { refresh: true }]
          try {
            applySwitch(profile, args.model)
            formState.statusText = `已切换到「${profile.label}」（${args.model}），Codex 正在自动重连。`
            formState.statusTone = 'good'
            syncList()
            return [{ toast: `已切到 ${profile.label}` }]
          } catch (err) {
            return [{ toast: String(err?.message || err).slice(0, 40) }]
          }
        },
      },
    })
  })
}

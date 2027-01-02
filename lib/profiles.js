import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { readKey, saveKey } from './credentials.js'
import { editConfig, parseTomlSubset } from './config.js'
import { connectionId, customHeaders, normalizeBaseUrl, profileHeaders } from './connection.js'
import { readOptional, writePrivate } from './storage.js'
import { nameProfiles } from './ui.js'

export function deriveChannelName(baseUrl) {
  try {
    const host = new URL(String(baseUrl || '')).hostname
    const parts = host.split('.')
    const core = parts.length >= 3 && parts[0] === 'api' ? parts[1] : parts[0]
    return (core || 'default').slice(0, 24)
  } catch {
    return 'default'
  }
}

export function createProfileStore(PROVIDERS_DIR) {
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

  function updateCache(id, entry) {
    // 每次落盘前合并最新快照，读写之间不能 await。
    const cache = readModelCache()
    if (entry) cache[id] = entry
    else delete cache[id]
    writePrivate(MODEL_CACHE_PATH, JSON.stringify(cache, null, 2) + '\n')
  }

  function cachedModels(p, cache) {
    const entry = cache[p.id]
    if (!entry) return
    const matches = entry.connection ? [p.connection, p.legacyConnection].includes(entry.connection) : entry.source === p.source
    if (!matches || !Array.isArray(entry.models) || !entry.models.every(m => typeof m === 'string' && m)) return
    return entry
  }

  function getProfileModels(p, cache = readModelCache()) {
    const models = cachedModels(p, cache)?.models
    if (Array.isArray(models) && models.length) return models
    return [...new Set([p.defaultModel, ...p.models].filter(Boolean))]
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

  // 自动、手动和保存后的刷新共用队列。仅合并同一档位且连接参数一致的请求。
  const inflight = new Map()
  const queue = []
  let running = 0

  function pumpQueue() {
    while (running < 4 && queue.length) {
      const job = queue.shift()
      running++
      job().finally(() => { running--; pumpQueue() })
    }
  }

  function refreshProfile(p) {
    const key = p.id + ':' + p.connection
    if (inflight.has(key)) return inflight.get(key)
    const task = new Promise(resolve => {
      queue.push(async () => {
        let error = ''
        try {
          if (readProfile(p.id)?.connection !== p.connection) return
          let models
          try { models = await fetchProfileModels(p) }
          catch (err) { error = err.message }
          if (readProfile(p.id)?.connection !== p.connection) { error = ''; return }
          const previous = cachedModels(p, readModelCache())
          updateCache(p.id, { connection: p.connection, models: models || previous?.models || [], checkedAt: Date.now(), error })
        } catch {
          error = '模型缓存读写失败'
        } finally {
          inflight.delete(key)
          resolve(error ? (p.displayName || p.channel) + '：' + error : '')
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
    return errors.length
      ? '模型更新：' + errors.length + ' 个档位失败（' + errors[0] + '）'
      : '模型列表已刷新（' + profiles.length + ' 个档位）'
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
      let endpoint = baseUrl
      try { endpoint = normalizeBaseUrl(baseUrl) } catch {}
      const keyRef = doc.key_ref
      let apiKey = String(doc.api_key || '').trim()
      if (keyRef) {
        try { apiKey = readKey(keyRef, endpoint) } catch { apiKey = '' }
      }
      const extraHeaders = doc.extra_headers && typeof doc.extra_headers === 'object' && !Array.isArray(doc.extra_headers) ? doc.extra_headers : {}
      return {
        id, label: String(doc.label || id), channel: String(doc.channel || deriveChannelName(baseUrl)),
        note: String(doc.note || ''), baseUrl, apiKey, extraHeaders, models,
        supportsWebsockets: typeof doc.supports_websockets === 'boolean' ? doc.supports_websockets : undefined,
        defaultModel: String(doc.default_model || models[0] || ''),
        keyRef,
        connection: connectionId(endpoint, apiKey, extraHeaders),
        legacyConnection: createHash('sha256').update(JSON.stringify([endpoint, apiKey, Object.entries(extraHeaders).sort()])).digest('hex'),
        source: createHash('sha256').update(text).digest('hex'),
      }
    } catch {}
  }

  // 即使文件无法解析，也不能把它的 ID 分配给新导入的档位。
  function profileExists(id) {
    return !!fs.lstatSync(path.join(PROVIDERS_DIR, id + '.toml'), { throwIfNoEntry: false })
  }

  function readProfiles() {
    try {
      const profiles = fs.readdirSync(PROVIDERS_DIR).filter(f => f.endsWith('.toml')).sort()
        .map(f => readProfile(f.slice(0, -5))).filter(Boolean)
      return nameProfiles(profiles)
    } catch { return [] }
  }

  function saveProfile({ id, label, channel, note, baseUrl, apiKey, defaultModel, models, extraHeaders, supportsWebsockets }, existing) {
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
    const file = path.join(PROVIDERS_DIR, cleanId + '.toml')
    const original = readOptional(file)
    if (existing ? original === null || createHash('sha256').update(original).digest('hex') !== existing.source : original !== null) {
      throw new Error('档位已变化，请重新载入或换一个 ID')
    }
    const keyRef = existing?.keyRef && existing.apiKey === apiKey.trim() && normalizeBaseUrl(existing.baseUrl) === baseUrl
      ? existing.keyRef : saveKey(apiKey.trim(), baseUrl)

    const q = (s) => JSON.stringify(String(s ?? ''))
    const hdrs = Object.entries(customHeaders(extraHeaders))
      .map(([k, v]) => `${q(k)} = ${q(v)}`).join(', ')

    const toml = [
      `label = ${q(label || cleanId)}`,
      `channel = ${q(String(channel || deriveChannelName(baseUrl)).trim() || 'default')}`,
      `note = ${q(note || '')}`,
      `base_url = ${q(String(baseUrl).trim().replace(/\/+$/, ''))}`,
      `key_ref = ${q(keyRef)}`,
      `supports_websockets = ${(supportsWebsockets ?? existing?.supportsWebsockets) === true}`,
      `default_model = ${q(dm)}`,
      `models = [${uniqueModels.map(q).join(', ')}]`,
      `extra_headers = { ${hdrs} }`,
      '',
    ].join('\n')

    parseTomlSubset(toml)
    if (existing) migrateCache(existing)
    writePrivate(file, toml, true, original)
    return readProfile(cleanId)
  }

  // A transport change doesn't affect GET /models. Preserve legacy file-hash caches.
  function migrateCache(existing) {
    const entry = cachedModels(existing, readModelCache())
    if (entry && entry.connection !== existing.connection) {
      const { source, ...snapshot } = entry
      updateCache(existing.id, { ...snapshot, connection: existing.connection })
    }
  }

  function setWebsockets(existing, enabled) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(existing.id)) throw new Error('档位 ID 无效')
    const file = path.join(PROVIDERS_DIR, existing.id + '.toml')
    const original = fs.readFileSync(file, 'utf8')
    if (createHash('sha256').update(original).digest('hex') !== existing.source || typeof enabled !== 'boolean') {
      throw new Error('档位已变化，请重新打开管理')
    }
    migrateCache(existing)
    // Edit just one key, including for hand-written profiles with extra fields.
    editConfig(file, { supports_websockets: enabled }, undefined, { original })
  }

  return {
    readModelCache, updateCache, cachedModels, getProfileModels, inflight, refreshModels,
    modelsCacheStale, readProfile, profileExists, readProfiles, saveProfile, setWebsockets,
  }
}

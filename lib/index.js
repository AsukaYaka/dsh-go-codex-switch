import { editConfig, extractCodexConfig, parseTomlSubset, readLocalConfig } from './config.js'
import { matchingProfile, resetUa, sameEndpoint } from './connection.js'
import { createProfileStore, deriveChannelName } from './profiles.js'
import { channelWarning, prefsMismatch, syncPreferences } from './backend.js'
import { threadBinding, threadIdFromScope } from './session-switch.js'
import { failoverSettings, routesFor } from './failover.js'
import { balancePanel } from './balance.js'
import { liveSessions } from './live-session.js'
import { rememberFile } from './storage.js'
import { catalogFileFor, syncCatalogFile } from './model-catalog.js'
import { checkPluginUpdate, latestRelease, pluginVersion } from './plugin-update.js'
import { cleanUnusedKeys, unusedKeys } from './cleanup.js'
import { cleanupActions, contextLabel, contextPresets, modelResults, profileRows, switcherView, updateActions } from './ui.js'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'

export const name = 'dsh-go-codex-switch'

const HOME = os.homedir()
const CODEX_DIR = process.env.CODEX_HOME || path.join(HOME, '.codex')
const PROVIDERS_DIR = path.join(CODEX_DIR, 'providers')
const CONFIG_PATH = path.join(CODEX_DIR, 'config.toml')
const DSH_CODEX_DIR = path.join(process.env.DSH_HOME || path.join(HOME, '.dsh'), 'dsh-go', 'agents', 'backends', 'codex')
const failover = failoverSettings(PROVIDERS_DIR)
export { parseTomlSubset, extractCodexConfig }

const { readModelCache, updateCache, cachedModels, getProfileModels, inflight, refreshModels,
  modelsCacheStale, readProfile, profileExists, readProfiles, saveProfile, setWebsockets } = createProfileStore(PROVIDERS_DIR)

function readCurrent() {
  try {
    const cur = readLocalConfig(CONFIG_PATH)
    return { ...cur, prefsMismatch: prefsMismatch(DSH_CODEX_DIR, cur.model, cur.profile) }
  } catch (err) {
    return { profile: '', model: '', provider: '', baseUrl: '', invalid: err.code !== 'ENOENT' }
  }
}

function activeSnapshot(provider) {
  const cur = provider ? readLocalConfig(CONFIG_PATH, provider) : readCurrent()
  const p = matchingProfile(readProfiles(), cur)
  return {
    profile: p?.id, connection: p?.connection, provider: cur.provider || 'openai', model: cur.model,
    supportsWebsockets: cur.supportsWebsockets === true,
  }
}

function sameModelRoutes(active, profiles = readProfiles(), cache = readModelCache()) {
  return routesFor(active, profiles, p => getProfileModels(p, cache))
}

function profileModelOptions(active) {
  if (!active.profile) return
  const profile = readProfile(active.profile)
  // A saved profile can be edited or removed while its old connection lives.
  // Never offer the replacement key's models on the original connection.
  if (!profile || profile.connection !== active.connection) return []
  return getProfileModels(profile).map(id => ({ id, label: id }))
}

function validateSwitch(profile, model) {
  if (!profile.baseUrl || !profile.apiKey) throw new Error('该档位缺少地址或 Key')
  if (!model || (model !== profile.defaultModel && !getProfileModels(profile).includes(model))) {
    throw new Error('该档位未列出此模型，请刷新后重试')
  }
  const warning = channelWarning(DSH_CODEX_DIR)
  if (warning) throw new Error(warning)
}

function refreshActiveCatalog() {
  try {
    const cur = readCurrent()
    const p = matchingProfile(readProfiles(), cur)
    if (p) syncActiveCatalogForProfile(p, cur.model)
    return ''
  } catch {
    return '模型目录未同步，请检查文件权限后重新刷新'
  }
}

function syncActiveCatalogForProfile(profile, model) {
  const models = getProfileModels(profile) || []
  return syncCatalogFile(CODEX_DIR, CONFIG_PATH, [...new Set([...models, ...(model ? [model] : [])].filter(Boolean))])
}

function writeModelConfig(profile, model, undo, writeConfig = true) {
  const catalog = rememberFile(catalogFileFor(CONFIG_PATH))
  syncActiveCatalogForProfile(profile, model)
  undo.push(catalog())
  if (!writeConfig) return
  const config = rememberFile(CONFIG_PATH)
  const provider = editConfig(CONFIG_PATH, { model, review_model: model, model_catalog_json: catalogFileFor(CONFIG_PATH) }, profile)
  undo.push(config())
  return provider
}

function stageThreadSwitch(id, source, model, threadId, previousProvider, automatic = false) {
  const profile = readProfile(id)
  if (!profile || profile.source !== source) throw new Error('档位已变化，请重新选择')
  validateSwitch(profile, model)
  if (automatic && !getProfileModels(profile).includes(model)) throw new Error('模型列表已变化')
  const binding = threadBinding(CODEX_DIR, threadId)
  if (previousProvider && binding.before.provider !== previousProvider) {
    throw new Error('对话服务商已变化，请重新打开原对话')
  }
  const undo = []
  function rollback() {
    let failed = false
    for (const restore of undo.reverse()) {
      try { restore() } catch { failed = true }
    }
    if (failed) throw new Error('未能完全还原，请检查配置及线程绑定')
  }
  try {
    let provider
    if (automatic) {
      // Keep defaults and other chats intact. Only this thread needs the new provider.
      const config = rememberFile(CONFIG_PATH)
      provider = editConfig(CONFIG_PATH, {}, profile, { providerOnly: true })
      undo.push(config())
    } else {
      const prefs = rememberFile(path.join(DSH_CODEX_DIR, 'prefs.json'))
      provider = writeModelConfig(profile, model, undo)
      if (syncPreferences(DSH_CODEX_DIR, model).warning) throw new Error('无法同步 DSH 偏好，请检查 prefs.json')
      undo.push(prefs())
    }
    const target = {
      profile: id, connection: profile.connection, provider, model,
      supportsWebsockets: profile.supportsWebsockets ?? (readLocalConfig(CONFIG_PATH, provider).supportsWebsockets === true),
    }
    const bind = () => undo.push(binding.update(target))
    return { target, rollback, bind }
  } catch (err) {
    rollback()
    throw err
  }
}

async function applySwitch(profile, model, scope, findLive, report) {
  if (findLive.switching()) throw new Error('正在切换渠道，请稍后重试')
  validateSwitch(profile, model)
  const live = findLive(scope)
  const label = profile.displayName || profile.channel
  if (live) {
    const { id, source } = profile
    const result = await live.switch((tid, provider) => stageThreadSwitch(id, source, model, tid, provider), report)
    return result?.queued ? '当前回复和排队消息完成后自动切换' : '当前对话已切到 ' + label
  }

  // A global panel may change defaults, but cannot identify a live writer.
  const cur = readCurrent()
  const sameTransport = profile.supportsWebsockets === undefined || (cur.supportsWebsockets ?? false) === profile.supportsWebsockets
  const same = sameTransport && cur.model === model && matchingProfile(readProfiles(), cur)?.id === profile.id
  const undo = []
  try {
    writeModelConfig(profile, model, undo, !same || cur.catalog !== catalogFileFor(CONFIG_PATH))
  } catch (err) {
    for (const restore of undo.reverse()) restore()
    throw err
  }
  const { warning, changed } = syncPreferences(DSH_CODEX_DIR, model)
  if (warning) return warning
  if (threadIdFromScope(scope)) return '仅更新默认配置，请重启引擎后在原对话重选'
  return same ? (changed ? '已同步 DSH 偏好' : '已在使用此模型') : '默认配置已切到 ' + label
}

function maskKey(k) {
  if (!k) return '未填写'
  if (k.length <= 10) return '****'
  return `${k.slice(0, 6)}…${k.slice(-4)}`
}

// 从任意嵌套结构里找出我们认识的字段名（如 pasteText, baseUrl, id 等），支持多种回传格式
const KNOWN_KEYS = new Set(['query', 'pasteText', 'id', 'label', 'note', 'baseUrl', 'apiKey', 'defaultModel', 'modelsText', 'ctxWindowText', 'compactLimitText', 'channel'])
function eventPayload(event) {
  if (!event) return {}
  return event.value !== undefined ? event.value : event
}

function toggleValue(event) {
  const value = eventPayload(event)
  return typeof value === 'boolean' ? value : value?.value ?? value?.enabled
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

function runCmd(cmd, args, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin' } }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message || err).trim().slice(0, 200)))
      else resolve(String(stdout || ''))
    })
    if (signal) signal.addEventListener('abort', () => { try { child.kill('SIGKILL') } catch {} }, { once: true })
  })
}

// ---------------- 插件入口 ----------------
export function apply(ctx) {
  register(ctx)
}

export function register(ctx, loadBridge) {
  ctx.inject(['dshGo'], (ctx) => {
    const findLive = liveSessions(ctx, DSH_CODEX_DIR, activeSnapshot, loadBridge, profileModelOptions, {
      enabled: failover.enabled,
      routes: sameModelRoutes,
      stage: (route, model, id, previous) => stageThreadSwitch(route.id, route.source, model, id, previous, true),
      changed: () => { if (sessions.size) syncPanels() },
    })
    // The capsule opens the panel locally via its manifest effect. The strip
    // also has a static, tappable label until the host attaches its live feed.
    ctx.dshGo.strip('current-model', (scope, emit) => {
      const readStrip = () => {
        if (channelWarning(DSH_CODEX_DIR)) return { text: 'DSH 渠道优先', icon: 'model', tone: 'warn' }
        const live = findLive(scope)?.snapshot()
        if (live?.paused) return { text: '同模型续接暂停', icon: 'warning', tone: 'warn' }
        if (live?.pending) return { text: '等待切换渠道', icon: 'model', tone: 'warn' }
        if (live) {
          const profile = live.profile && readProfile(live.profile)
          const label = profile && profile.connection === live.connection ? profile.channel : live.provider
          return { text: ((label || 'Codex') + '·' + live.model).slice(0, 24), icon: 'model', tone: 'good' }
        }
        if (threadIdFromScope(scope)) return { text: '当前渠道未确认', icon: 'model', tone: 'warn' }
        const cur = readCurrent()
        if (cur.invalid || cur.prefsMismatch) return { text: cur.invalid ? '配置读取失败' : 'DSH 偏好未同步', icon: 'model', tone: 'warn' }
        const shortModel = (cur.model || '').replace(/^gpt-/i, 'GPT-').slice(0, 22) || 'Codex'
        const candidates = cur.profile ? [readProfile(cur.profile)].filter(Boolean)
          : cur.baseUrl && cur.apiKey ? readProfiles() : []
        const match = matchingProfile(candidates, cur)
        if (cur.profile && !match) return { text: '档位已变化', icon: 'model', tone: 'warn' }
        const label = (match?.channel || '直连').slice(0, 10)
        return { text: `${label}·${shortModel}`.slice(0, 24), icon: 'model', tone: 'good' }
      }
      let previous
      const push = () => {
        let value
        try { value = readStrip() }
        catch { value = { text: '当前渠道未确认', icon: 'model', tone: 'warn' } }
        if (value.text === previous?.text && value.tone === previous?.tone) return
        emit(value)
        previous = value
      }
      push()
      const timer = setInterval(push, 5000)
      return () => clearInterval(timer)
    })

    // 按会话隔离输入和删除确认，最后一个订阅结束即释放草稿。
    const sessions = new Map()
    // 一次读取已保存的配置，每个会话用自己的搜索条件和草稿重新渲染。
    const syncPanels = (profiles = readProfiles()) => {
      if (!sessions.size) return
      const snapshot = { profiles, cur: readCurrent(), cache: readModelCache() }
      for (const panel of sessions.values()) {
        if (panel.active()) panel.syncList(snapshot)
      }
    }
    // 自动刷新由所有订阅共用，关闭发起请求的面板不影响其他订阅。
    let timer
    let refreshing = false
    const autoSync = async (initialPanel) => {
      const profiles = readProfiles()
      const cache = readModelCache()
      const stale = profiles.filter(p => modelsCacheStale(p, cache))
      if (!initialPanel) syncPanels(profiles)
      initialPanel?.syncList({ profiles, cache, loading: stale.length > 0 || inflight.size > 0 })
      if (refreshing || !stale.length) return
      refreshing = true
      try {
        await refreshModels(stale)
        if (!findLive.switching()) refreshActiveCatalog()
        syncPanels()
      } finally { refreshing = false }
    }
    const panelKey = scope => JSON.stringify([scope?.backend, scope?.sessionId])
    const panelFor = scope => {
      const key = panelKey(scope)
      if (!sessions.has(key)) sessions.set(key, createPanel(findLive, syncPanels, scope))
      return sessions.get(key)
    }
    const { view, actions } = createPanel(findLive, syncPanels)
    ctx.dshGo.panel('switcher', {
      view,
      data(scope, emit) {
        const panel = panelFor(scope)
        const stop = panel.subscribe(emit)
        autoSync(panel)
        timer ??= setInterval(autoSync, 25_000)
        return () => {
          stop()
          const id = panelKey(scope)
          if (!panel.active() && sessions.get(id) === panel) sessions.delete(id)
          if (![...sessions.values()].some(p => p.active())) {
            clearInterval(timer)
            timer = undefined
          }
        }
      },
      actions: Object.fromEntries(Object.keys(actions).map(name => [
        name, (scope, event) => sessions.get(panelKey(scope))?.actions[name](scope, event) ?? [],
      ])),
    })
  })
}

function createPanel(findLive, syncPanels, panelScope) {
  const pages = { profiles: 0 }
  const channels = new Map()
  const channelPages = { page: 0, searchPage: 0 }
  const profileHint = '点「管理」可单独查余额或设置连接方式。'
  const removalHint = '移除的档位会保存在本机回收站，当前对话不受影响。'
  let groups = []
  const listeners = new Set()
  const emitData = () => {
    const statusColor = { good: 'green', info: 'gray', warn: 'orange', bad: 'red' }[formState.statusTone]
    // One feedback line: a fresh action takes precedence over the list count.
    const resultLabel = formState.modelStatus || formState.resultLabel
    for (const emit of listeners) emit({ ...formState, statusColor, resultLabel })
  }
  let updateRequest = 0
  let modelRequest = 0
  let cleanupReview
  let pendingSource = ''
  let managedProfile
  let importedHeaders = {}
  let importedBase = ''
  let draftProfile
  let loadedProfile
  let savedContext
  let retainedKey
  const formState = {
    pasteText: '',
    id: '',
    label: '',
    channel: '',
    note: '',
    baseUrl: '',
    apiKey: '',
    supportsWebsockets: false,
    defaultModel: '',
    modelsText: '',
    query: '',
    modelStatus: '',
    profileStatus: profileHint,
    contextStatus: '',
    statusText: '密钥只在本机保存，请勿分享表单截图。',
    statusTone: 'info',
    ctxWindowText: '',
    compactLimitText: '',
    pluginUpdateStatus: '当前 v' + pluginVersion + ' · 手动检查 GitHub 正式版',
    updateStatus: '查看本机版本与可用更新。',
    updateActions: updateActions(),
    cleanupStatus: '仅检查保存超过 7 天的凭据。检查不会删除文件。',
    cleanupActions: cleanupActions(),
    pendingDeleteId: '',
  }

  // Toasts are throttled across the whole plugin. Keep results in the
  // initiating panel's data, including failures and deferred actions.
  function feedback(field, text, publish = emitData) {
    formState[field] = text
    publish()
    return []
  }

  const balances = balancePanel(readProfile, note => feedback('profileStatus', note, syncList))

  function cleanup(action) {
    const pending = cleanupReview
    cleanupReview = undefined
    let message = '已取消清理'
    try {
      if (action === 'review') {
        const files = unusedKeys(CODEX_DIR)
        message = '没有可清理的凭据'
        if (files.length) {
          cleanupReview = { files, expires: Date.now() + 60_000 }
          message = '发现 ' + files.length + ' 个未引用凭据。仅核对默认及当前 Codex 目录的配置、档位、备份和回收站。其他目录或外部备份仍需使用时请取消。删除不可恢复。'
        }
      } else if (action === 'confirm') {
        message = pending && Date.now() <= pending.expires ? cleanUnusedKeys(CODEX_DIR, pending.files) : '清理确认已失效，请重新检查'
      }
    } catch { message = '无法完整检查配置和备份，已停止清理' }
    formState.cleanupActions = cleanupActions(cleanupReview?.files.length)
    return feedback('cleanupStatus', message)
  }

  const setFieldVal = (k, v) => {
    const s = String(v ?? '')
    if (k === 'apiKey') {
      retainedKey = undefined
      if (draftProfile) draftProfile.pastedKey = false
    }
    if (k === 'ctxWindowText' || k === 'compactLimitText') formState.contextStatus = ''
    formState[k] = s
  }

  const syncList = ({
    loading = inflight.size > 0, profiles = readProfiles(), cur = readCurrent(), cache = readModelCache(),
  } = {}) => {
    // 按渠道名称排序（自定义 channel 字段），同渠道内再按档位 label 排序
    const sortedProfiles = [...profiles].sort((a, b) => {
      const ca = (a.channel || 'default').localeCompare(b.channel || 'default', 'zh-CN')
      return ca !== 0 ? ca : a.label.localeCompare(b.label, 'zh-CN')
    })
    const warning = channelWarning(DSH_CODEX_DIR)
    // The host may be between connections. Keep panel feeds and other
    // panels' writes usable until its current-model capability recovers.
    let live
    try { live = findLive(panelScope)?.snapshot() } catch {}
    if (live) cur = { ...cur, ...live, prefsMismatch: false }
    const selected = !warning && !cur.prefsMismatch && (live || !threadIdFromScope(panelScope)) && (live
      ? profiles.find(p => p.id === live.profile && p.connection === live.connection)
      : matchingProfile(profiles, cur))
    const routes = selected ? sameModelRoutes({
      profile: selected.id, connection: selected.connection, model: cur.model,
    }, profiles, cache) : []
    const priority = new Map(routes.map(({ id }, i) => [id, i + 1]))
    groups = sortedProfiles.map(p => {
      const active = p === selected
      const entry = cachedModels(p, cache)
      return {
        id: p.id, label: p.alias, displayName: p.displayName,
        channel: p.channel, keyHint: maskKey(p.apiKey), balance: balances.label(p),
        supportsWebsockets: p.supportsWebsockets ?? (active && !!cur.supportsWebsockets),
        active, alternative: priority.get(p.id), current: active ? cur.model : '', models: getProfileModels(p, cache),
        error: entry?.error, cached: !!entry?.models?.length,
      }
    })
    if (!profiles.some(p => p.id === formState.pendingDeleteId && p.source === pendingSource)) {
      formState.pendingDeleteId = ''
    }
    formState.failoverEnabled = failover.enabled()
    formState.failoverStatus = formState.failoverEnabled
      ? selected ? '已开启 · 当前模型有 ' + routes.length + ' 个备用渠道' : '已开启 · 当前档位未确认'
      : '已关闭'
    formState.modelTitle = warning ? 'DSH 渠道优先' : cur.model || '跟随 Codex'
    if (warning) formState.profileLabel = warning
    else if (!live && threadIdFromScope(panelScope)) formState.profileLabel = '仅显示默认配置，当前对话状态未确认'
    else if (live?.paused) formState.profileLabel = '自动续接已暂停 · ' + (selected?.displayName || live.provider)
    else if (live?.pending) formState.profileLabel = '等待切换渠道'
    else if (cur.invalid) formState.profileLabel = '配置读取失败'
    else if (cur.prefsMismatch) formState.profileLabel = 'DSH 偏好未同步，请重新点选模型'
    else if (cur.profile && !selected) formState.profileLabel = '档位已变化，请重新点选模型'
    else formState.profileLabel = selected?.displayName || cur.provider || '默认配置'
    formState.contextLabel = contextLabel(cur.window)
    formState.profileCount = '本机档位 · ' + groups.length
    if (managedProfile && !profiles.some(p => p.id === managedProfile.id && p.source === managedProfile.source)) {
      managedProfile = undefined
    }
    formState.profileList = profileRows(groups, pages, formState.pendingDeleteId, managedProfile?.id)
    const context = JSON.stringify([cur.window, cur.compact])
    if (context !== savedContext) {
      savedContext = context
      formState.ctxWindowText = String(cur.window ?? '')
      formState.compactLimitText = String(cur.compact ?? '')
    }
    formState.ctxPresets = contextPresets(formState.ctxWindowText, formState.compactLimitText)
    Object.assign(formState, modelResults(groups, formState.query, channels, loading, channelPages))
    emitData()
  }

  // Search only in the current snapshot. Do not reread files or echo editable fields for each keystroke.
  const search = query => {
    formState.modelStatus = ''
    formState.query = query
    if (query.trim()) channelPages.alternatives = false
    channelPages.searchPage = 0
    for (const state of channels.values()) state.searchPage = 0
    const results = modelResults(groups, query, channels, inflight.size > 0, channelPages)
    Object.assign(formState, results)
    return [{ patch: results }]
  }

  const renderModels = () => {
    formState.modelStatus = ''
    Object.assign(formState, modelResults(groups, formState.query, channels, inflight.size > 0, channelPages))
    emitData()
    return []
  }

  const importConfig = (ex, loadActive = false) => {
    const profiles = readProfiles()
    const existing = matchingProfile(profiles, ex, !loadActive)
    const slug = ex.suggestedId.replace(/^[^a-z0-9]+/i, '') || 'custom'
    let id = existing?.id || slug
    if (!existing) {
      for (let i = 2; profileExists(id); i++) id = slug + '-' + i
    }
    draftProfile = {
      id, source: existing?.source,
      pastedHeaders: !loadActive && ex.hasHeaders, pastedKey: !loadActive && !!ex.apiKey,
    }
    loadedProfile = loadActive ? existing?.id : undefined
    const transport = loadActive ? existing?.supportsWebsockets ?? ex.supportsWebsockets
      : ex.supportsWebsockets ?? existing?.supportsWebsockets
    formState.supportsWebsockets = transport ?? false
    importedBase = ex.baseUrl
    retainedKey = loadActive && ex.apiKey ? ex.apiKey : undefined
    importedHeaders = ex.hasHeaders ? ex.headers : existing?.extraHeaders || {}
    const vals = {
      id,
      label: existing?.label || '',
      channel: existing?.channel || deriveChannelName(ex.baseUrl),
      note: existing?.note ?? 'wire_api=' + ex.wireApi,
      baseUrl: ex.baseUrl, apiKey: retainedKey ? '' : ex.apiKey,
      defaultModel: loadActive && existing?.defaultModel ? existing.defaultModel : ex.model,
      modelsText: existing?.models.join(', ') || '',
    }
    Object.assign(formState, vals)
  }

  const report = err => {
    modelRequest++
    formState.modelStatus = formState.statusText = err ? '自动切换失败，请重新选择' : '当前对话已切换'
    formState.statusTone = err ? 'warn' : 'good'
    syncPanels()
  }
  const switchAction = (scope, run) => findLive(scope)
    ? { pending: { label: '切换渠道…', timeoutMs: 60_000 }, result: run } : run()

  const save = async (switchNow, scope) => {
    let saved
    try {
      const id = formState.id.trim()
      let existing
      if (loadedProfile === id) {
        const current = readCurrent()
        const currentId = current.profile || matchingProfile(readProfiles(), current)?.id
        if (currentId !== id) throw new Error('当前档位已变化，请重新载入或换一个 ID')
      }
      if (draftProfile?.id === id) {
        existing = readProfile(id)
        const changed = draftProfile.source
          ? existing?.source !== draftProfile.source
          : profileExists(id)
        if (changed) throw new Error('档位已变化，请重新载入或换一个 ID')
      } else if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(id) && profileExists(id)) {
        throw new Error('ID 已存在，请载入该档位或更换 ID')
      }
      const sameBase = sameEndpoint(formState.baseUrl, importedBase)
      if (!sameBase && draftProfile?.pastedKey) throw new Error('接口地址已变化，请重新填写 API Key')
      const extraHeaders = sameBase && (id === draftProfile?.id || draftProfile?.pastedHeaders) ? importedHeaders : {}
      const apiKey = formState.apiKey || (sameBase && id === draftProfile?.id ? retainedKey : '')
      saved = saveProfile({ ...formState, apiKey, models: formState.modelsText, extraHeaders }, existing)
      if (!saved) throw new Error('无法重新读取档位')
      draftProfile = { id: saved.id, source: saved.source }
      if (loadedProfile !== saved.id) loadedProfile = undefined
      importedBase = formState.baseUrl.trim().replace(/\/+$/, '')
      importedHeaders = extraHeaders
      retainedKey = saved.apiKey
      formState.apiKey = formState.pasteText = ''
      const profiles = readProfiles()
      const named = profiles.find(p => p.id === saved.id) || saved
      refreshModels([named]).then(() => syncPanels())
      const message = switchNow ? await applySwitch(named, saved.defaultModel, scope, findLive, report)
        : '已保存档位「' + (named.displayName || saved.channel) + '」，未切换当前生效配置。'
      if (switchNow) {
        loadedProfile = saved.id
        modelRequest++
        formState.modelStatus = message
      }
      formState.query = ''
      channelPages.page = channelPages.searchPage = 0
      for (const state of channels.values()) state.page = state.searchPage = 0
      formState.statusText = message
      formState.statusTone = /未同步|仅更新/.test(message) ? 'warn' : 'good'
      syncPanels()
      return []
    } catch (err) {
      formState.statusText = (saved ? '档位已保存，切换失败：' : '保存失败：') + String(err?.message || err).slice(0, 80)
      formState.statusTone = 'bad'
      if (saved) syncPanels()
      else syncList()
      return []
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
    if (val !== undefined) {
      if (fieldName === 'query') return search(String(val))
      setFieldVal(fieldName, val)
      if (fieldName === 'baseUrl' && formState.supportsWebsockets && importedBase && !sameEndpoint(val, importedBase)) {
        formState.supportsWebsockets = false
        return [{ patch: { supportsWebsockets: false } }]
      }
      if (fieldName === 'ctxWindowText' || fieldName === 'compactLimitText') {
        formState.ctxPresets = contextPresets(formState.ctxWindowText, formState.compactLimitText)
        return [{ patch: { ctxPresets: formState.ctxPresets, contextStatus: '' } }]
      }
    }
    // 输入变化时不要返回刷新视图，避免打断输入
    return []
  }

  const liveActions = {}
  for (const f of KNOWN_KEYS) {
    liveActions['field_' + f] = (scope, event) => handleLive(scope, event)
  }

  return {
    view: switcherView,
    syncList,
    active: () => listeners.size > 0,
    subscribe(emit) {
      listeners.add(emit)
      return () => {
        listeners.delete(emit)
        if (!listeners.size) balances.close()
      }
    },
    actions: {
      ...liveActions,
      reviewCleanup: () => cleanup('review'),
      confirmCleanup: () => cleanup('confirm'),
      cancelCleanup: () => cleanup('cancel'),
      clearSearch: () => {
        search('')
        emitData()
        return []
      },
      setFailover: (_scope, event) => {
        const enabled = toggleValue(event)
        if (typeof enabled !== 'boolean') return []
        try { failover.set(enabled) } catch { return feedback('failoverStatus', '无法保存自动续接设置') }
        if (!enabled) findLive.stopFailover()
        syncPanels()
        return []
      },
      showAlternatives: () => {
        channelPages.alternatives = true
        channelPages.alternativePage = 0
        return renderModels()
      },
      hideAlternatives: () => {
        channelPages.alternatives = false
        return renderModels()
      },
      changeAlternativePage: (_scope, event) => {
        const index = event?.value?.index
        if (!channelPages.alternatives || !Number.isInteger(index) || index < 0) return []
        channelPages.alternativePage = index
        return renderModels()
      },
      toggleChannel: (_scope, event) => {
        const channel = event?.value?.channel
        const state = channels.get(channel)
        if (!state || formState.query.trim()) return []
        state.collapsed = !state.collapsed
        channelPages.anchor = channel
        return renderModels()
      },
      setChannelsCollapsed: (_scope, event) => {
        const collapsed = event?.value?.collapsed
        if (typeof collapsed !== 'boolean' || formState.query.trim()) return []
        for (const state of channels.values()) state.collapsed = collapsed
        channelPages.page = 0
        return renderModels()
      },
      changeChannelPage: (_scope, event) => {
        const { channel, index } = event?.value || {}
        const state = channels.get(channel)
        if (!state || !Number.isInteger(index) || index < 0) return []
        const searching = !!formState.query.trim()
        if (state.collapsed && !searching) return []
        state[searching ? 'searchPage' : 'page'] = index
        channelPages.anchor = channel
        return renderModels()
      },
      changeChannelListPage: (_scope, event) => {
        const index = event?.value?.index
        if (!Number.isInteger(index) || index < 0) return []
        channelPages[formState.query.trim() ? 'searchPage' : 'page'] = index
        return renderModels()
      },
      changePage: (_scope, event) => {
        const { key, index } = event?.value || {}
        if (Object.hasOwn(pages, key) && Number.isInteger(index) && index >= 0) {
          if (key === 'profiles') formState.pendingDeleteId = ''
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
        formState.ctxPresets = contextPresets(w, c)
        emitData()
        return []
      },
      saveContext: (_scope, event) => {
        if (findLive.switching()) return feedback('contextStatus', '请等待渠道切换完成')
        const current = readCurrent()
        if (savedContext !== JSON.stringify([current.window, current.compact])) {
          return feedback('contextStatus', '上下文已变化，请核对后重新保存', syncList)
        }
        const w = String(formState.ctxWindowText || '').trim()
        const c = String(formState.compactLimitText || '').trim()

        for (const value of [w, c]) {
          if (value && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 400000)) {
            return feedback('contextStatus', '窗口和阈值请填写 1 到 400000 的整数或留空')
          }
        }
        if (w && c && Number(c) > Number(w)) return feedback('contextStatus', '压缩阈值不能超过上下文窗口')
        try {
          editConfig(CONFIG_PATH, {
            model_context_window: w ? Number(w) : undefined,
            model_auto_compact_token_limit: c ? Number(c) : undefined,
          })
          savedContext = undefined
          return feedback('contextStatus', (w ? `已设为 ${w} tokens` : '已恢复默认上下文') + '，请新建对话或重启引擎', syncPanels)
        } catch (err) {
          return feedback('contextStatus', `保存失败：${String(err?.message || err).slice(0, 30)}`)
        }
      },
      openPluginRelease: () => [{ link: latestRelease }],
      checkPluginUpdate: () => ({
        pending: { label: '正在检查插件更新…', timeoutMs: 15_000 },
        result: async signal => {
          const request = ++updateRequest
          const status = await checkPluginUpdate(signal)
          if (!status || request !== updateRequest || !listeners.size) return []
          formState.pluginUpdateStatus = status
          emitData()
          return [{ patch: { pluginUpdateStatus: status } }]
        },
      }),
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
          formState.updateActions = updateActions()
          if (!latest) {
            formState.updateStatus = `当前版本：${curVer}。查询最新版本失败（网络超时），请稍后重试。`
          } else if (curVer === '未知') {
            formState.updateStatus = '未能读取本机版本，最新版本为 ' + latest
          } else if (latest.localeCompare(curVer, 'en', { numeric: true }) > 0) {
            formState.updateStatus = curVer + ' → ' + latest + ' · ' + source
            formState.updateActions = updateActions(latest)
          } else {
            formState.updateStatus = `无需升级（${curVer}）。`
            formState.updateActions = updateActions()
          }
          emitData()
          return [{ patch: { updateStatus: formState.updateStatus, updateActions: formState.updateActions } }]
        },
      }),
      doUpgrade: (_scope) => ({
        pending: { label: '正在升级 Codex…', timeoutMs: 60_000 },
        result: async (signal) => {
          try {
            await runCmd('npm', ['install', '-g', '@openai/codex@latest'], 55_000, signal)
            const v = (await runCmd('codex', ['--version'], 10_000).catch(() => '')).match(/(\d+\.\d+\.\d+)/)?.[1] || ''
            resetUa()
            formState.updateStatus = `升级完成！当前版本：${v}。请到 App「引擎」页重启一次引擎使新版本生效。`
            formState.updateActions = updateActions()
          } catch (err) {
            formState.updateStatus = `升级未完成：${String(err?.message || err).slice(0, 100)}（可能是下载超时或网络慢，请重试）。`
          }
          emitData()
          return [{ patch: { updateStatus: formState.updateStatus, updateActions: formState.updateActions } }]
        },
      }),
      refresh: () => { syncList(); return [] },
      refreshModels: () => ({
        pending: { label: '正在拉取模型…', timeoutMs: 60_000 },
        result: async () => {
          const request = ++modelRequest
          formState.modelStatus = ''
          const task = refreshModels(readProfiles())
          syncList()
          const note = await task
          const warning = findLive.switching() ? '' : refreshActiveCatalog()
          if (request === modelRequest) formState.modelStatus = warning || note
          syncPanels()
          return []
        },
      }),

      parseToml: (_scope, event) => {
        const fromEvt = extractKnownFields(eventPayload(event))
        const src = (fromEvt.pasteText ?? formState.pasteText).trim()
        if (fromEvt.pasteText !== undefined) setFieldVal('pasteText', src)
        if (!src) {
          formState.statusText = '请先粘贴 config.toml 内容。'
          formState.statusTone = 'warn'
          emitData()
          return []
        }
        try {
          const doc = parseTomlSubset(src)
          const ex = extractCodexConfig(doc, {})
          importConfig(ex)
          if (!ex.baseUrl && !ex.model && !ex.apiKey) {
            formState.statusText = '未识别出配置，请检查模型和服务商字段。'
            formState.statusTone = 'warn'
          } else {
            const missing = []
            if (!ex.baseUrl) missing.push('base_url')
            if (!ex.model) missing.push('model')
            if (!ex.apiKey) missing.push(ex.keyHint || 'API Key')
            if (missing.length) {
              formState.statusText = '请补填 ' + missing.join('、')
              formState.statusTone = 'warn'
            } else {
              formState.statusText = '已识别 ' + ex.providerId + ' · ' + maskKey(ex.apiKey)
              formState.statusTone = 'good'
            }
          }
        } catch (err) {
          setFieldVal('apiKey', '')
          formState.supportsWebsockets = false
          importedHeaders = {}
          draftProfile = loadedProfile = undefined
          importedBase = ''
          formState.statusText = '解析出错：' + String(err?.message || err).slice(0, 60)
          formState.statusTone = 'bad'
        }
        emitData()
        return []
      },
      saveForm: scope => switchAction(scope, () => save(true, scope)),
      saveOnly: (scope) => save(false, scope),
      loadActive: () => {
        try {
          const warning = channelWarning(DSH_CODEX_DIR)
          if (warning) throw new Error(warning)
          const local = readLocalConfig(CONFIG_PATH)
          importConfig(local, true)
          formState.pasteText = ''
          formState.statusText = local.apiKey ? '已载入当前配置，留空沿用原密钥。' : '已载入当前配置，请补填 API Key。'
          formState.statusTone = 'info'
        } catch (err) {
          formState.statusText = '读取失败：' + String(err?.message || err).slice(0, 60)
          formState.statusTone = 'bad'
        }
        syncList()
        return []
      },
      setDraftTransport: (_scope, event) => {
        const enabled = toggleValue(event)
        if (typeof enabled === 'boolean') formState.supportsWebsockets = enabled
        return []
      },
      checkAllBalances: () => {
        const profiles = readProfiles()
        return profiles.length ? balances.check(profiles) : feedback('profileStatus', '请先添加档位')
      },
      checkBalance: (_scope, event) => {
        const profile = readProfile(event?.value?.profile)
        if (!profile || profile.id !== managedProfile?.id || profile.source !== managedProfile.source) {
          return feedback('profileStatus', '档位已变化，请重新选择', syncList)
        }
        return balances.check([profile])
      },
      manageProfile: (_scope, event) => {
        const id = event?.value?.profile
        const profile = readProfile(id)
        if (!profile || managedProfile?.id === id) managedProfile = undefined
        else {
          const { source, connection, legacyConnection } = profile
          managedProfile = { id, source, connection, legacyConnection }
        }
        formState.pendingDeleteId = ''
        return feedback('profileStatus', profileHint, syncList)
      },
      setProfileTransport: (_scope, event) => {
        const { profile, enabled } = event?.value || {}
        if (!managedProfile || managedProfile.id !== profile || typeof enabled !== 'boolean') return []
        if (findLive.switching()) return feedback('profileStatus', '正在切换渠道，请稍后重试')
        try {
          setWebsockets(managedProfile, enabled)
          const status = enabled ? '已开启 WebSocket 提速' : '已切回 HTTP'
          return feedback('profileStatus', status + '，下次点选该档位的模型或自动续接时生效。', syncPanels)
        } catch {
          return feedback('profileStatus', '保存失败，请重读本地并检查档位', syncList)
        }
      },
      requestDelete: (_scope, event) => {
        const id = String(event?.value?.profile || '')
        const p = readProfile(id)
        if (!p) return feedback('profileStatus', '未找到该档位', syncList)
        managedProfile = undefined
        formState.profileStatus = removalHint
        formState.pendingDeleteId = p.id
        pendingSource = p.source
        syncList()
        return []
      },
      cancelDelete: () => {
        formState.pendingDeleteId = ''
        return feedback('profileStatus', '已取消删除', syncList)
      },
      doDelete: (_scope, event) => {
        const id = String(event?.value?.profile || formState.pendingDeleteId || '')
        if (!id || id !== formState.pendingDeleteId || readProfile(id)?.source !== pendingSource) {
          formState.pendingDeleteId = ''
          return feedback('profileStatus', '删除请求已失效，请重新操作', syncList)
        }
        const src = path.join(PROVIDERS_DIR, `${id}.toml`)
        if (!fs.existsSync(src)) {
          formState.pendingDeleteId = ''
          return feedback('profileStatus', '该档位已不存在', syncList)
        }
        try {
          const trashDir = path.join(PROVIDERS_DIR, '.trash')
          fs.mkdirSync(trashDir, { recursive: true })
          fs.renameSync(src, path.join(trashDir, id + '-' + Date.now() + '-' + randomUUID() + '.toml'))
          try { updateCache(id) } catch {}
          formState.pendingDeleteId = ''
          return feedback('profileStatus', `已移除档位 ${id}（已备份）`, syncPanels)
        } catch (err) {
          formState.pendingDeleteId = ''
          return feedback('profileStatus', `删除失败：${String(err?.message || err).slice(0, 30)}`, syncList)
        }
      },
      pick: (scope, event) => switchAction(scope, async () => {
        const args = event?.value || {}
        const profiles = readProfiles()
        const profile = profiles.find(p => p.id === args.profile)
        modelRequest++
        if (!profile) return feedback('modelStatus', '未找到该配置档位', syncList)
        let message
        try {
          if (args.alternative) {
            const live = findLive(scope)?.snapshot()
            const active = live ?? (threadIdFromScope(scope) ? undefined : activeSnapshot())
            if (!active || active.model !== args.model || !sameModelRoutes(active, profiles).some(route => route.id === profile.id)) {
              return feedback('modelStatus', '备用渠道已变化，请重新选择', syncList)
            }
          }
          message = await applySwitch(profile, args.model, scope, findLive, report)
          channelPages.alternatives = false
        } catch (err) {
          message = String(err?.message || err).slice(0, 80)
        }
        return feedback('modelStatus', message, syncPanels)
      }),
    },
  }
}

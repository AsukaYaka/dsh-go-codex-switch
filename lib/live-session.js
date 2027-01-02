import { randomUUID } from 'node:crypto'
import { channelFailure, continueTask } from './failover.js'
import { threadIdFromScope } from './session-switch.js'

// DSH Go 0.5 exposes the Codex adapter as an ESM singleton. Native panel
// callbacks have no owner peer. Use the adapter's session lifecycle, never
// manufacture a principal or terminate the app-server shared by other chats.
const bridge = '/opt/dsh-go/dsh-go-bridge/lib/vendor/agent-backends/agent-backends.mjs'

function loadBridge() {
  const direct = globalThis[Symbol.for('dsh.go.direct')]
  return import(direct?.toHost?.(bridge) || bridge)
}

export function liveSessions(ctx, dataDir, snapshot, load = loadBridge, modelOptions = () => undefined, failover) {
  const sessions = new Map()
  const find = scope => sessions.get(threadIdFromScope(scope))
  let switching
  find.switching = () => !!switching
  find.stopFailover = () => { for (const entry of sessions.values()) entry.stopFailover() }
  async function lock(work, wait = false) {
    if (!wait && switching) throw new Error('正在切换渠道，请稍后重试')
    while (switching) await switching
    let release
    switching = new Promise(resolve => { release = resolve })
    try { await work() } finally { switching = undefined; release() }
  }
  if (typeof ctx.effect !== 'function') return find
  ctx.effect(() => {
    let disposed = false
    let restore
    load().then(({ codexBackend: backend, fileCodexPrefs }) => {
      if (disposed || backend?.id !== 'codex' || typeof backend.open !== 'function' ||
          typeof fileCodexPrefs !== 'function') return
      const open = backend.open
      async function trackedOpen(target, host, options) {
        if (host?.dataDir !== dataDir) return open.call(backend, target, host, options)
        // A pooled app-server keeps the failed thread's writer and connection
        // after unsubscribe. Give opted-in chats their own pool entry, released
        // by the adapter when the last session reference goes away.
        const isolated = failover?.enabled()
        if (isolated) {
          const tag = { DSH_TUI_CODEX_SWITCH_SESSION: randomUUID() }
          options = { ...options, hubDeps: { ...options?.hubDeps, idleMs: 0 } }
          if (options.env) options.env = { ...options.env, ...tag }
          else host = { ...host, env: { ...host.env, ...tag } }
        }
        const initial = snapshot()
        const session = await open.call(backend, target, host, options)
        const id = session.ref?.sessionId
        if (disposed || !id || sessions.has(id) ||
            typeof session.capabilities?.models?.current !== 'function' ||
            !['subscribe', 'submit', 'dispose', 'history', 'cancel'].every(k => typeof session[k] === 'function')) return session
        const prefs = options?.prefs || fileCodexPrefs(dataDir, host.debug)
        async function resume(sessionId, cwd, overrides, forceReload) {
          // Codex 0.180 can reuse an idle connection for same-model resumes
          // without config overrides. MCP servers or effort already force a
          // config reload. Otherwise reset the temporary effort before use.
          const reset = forceReload && !host.mcpServers?.length && !overrides.effort
          let opening = true
          const scoped = {
            ...prefs,
            read: () => opening
              ? { ...prefs.read(), ...overrides, ...(reset ? { effort: 'medium' } : {}) }
              : prefs.read(),
            write: patch => { if (!opening) prefs.write(patch) },
          }
          // Let the adapter's idle callback close the old writer before resume.
          if (isolated) await new Promise(resolve => setTimeout(resolve, 100))
          const next = await open.call(backend, { kind: 'resume', sessionId, cwd }, host, { ...options, prefs: scoped })
          try {
            if (reset) await next.capabilities.effort.set(null)
            return next
          } catch (err) {
            await next.dispose()
            throw err
          } finally { opening = false }
        }
        const entry = track(session, initial, resume, lock, () => sessions.delete(id), modelOptions, failover, snapshot)
        sessions.set(id, entry)
        return entry.facade
      }
      backend.open = trackedOpen
      restore = () => { if (backend.open === trackedOpen) backend.open = open }
    }).catch(() => { /* Different bridge layout: default configuration only. */ })
    return () => {
      disposed = true
      restore?.()
      for (const entry of sessions.values()) entry.cancelPending()
      sessions.clear()
    }
  }, 'Codex Switch: live Codex sessions')
  return find
}

// AgentHub retains one session object, its subscriptions, message log and
// submission receipts. Replace only its idle Codex connection. Do not replay
// history or resubmit a user input when handing off to the resumed session.
function permissionModeOf(session) {
  const modes = session.capabilities.modes
  const mode = modes?.current()
  return mode === 'plan' ? modes.cycle?.().find(item => item.id !== 'plan')?.id : mode
}

function track(session, initial, resume, lock, forget, modelOptions, failover, snapshot) {
  const threadId = session.ref.sessionId
  let active = initial
  let recovery, turn, goalPhase, continuationId, startingInput
  let lifecycle = 0, historyRead = false, historySettled = false, earlyEnd
  let goalTask = false
  let paused = false, detached = false, readySeen = false
  function stopFailover() {
    lifecycle++
    recovery = undefined
    turn = undefined
    startingInput = undefined
    earlyEnd = undefined
  }
  function notifyPanels() {
    try { failover?.changed() } catch { /* The session must outlive a panel read failure. */ }
  }
  let unsubscribe, transition, pending
  let closed = false, running = session.status !== 'idle', queued = false, sending = 0
  const listeners = new Set()
  // submit() can resolve before the turn starts. Follow accepted inputs
  // through their claims, including queued follow-ups, without storing text.
  const unclaimed = new Set()
  const busy = () => running || queued || sending || unclaimed.size || session.status !== 'idle'
  const publish = (batch, meta) => {
    for (const listener of listeners) listener(batch, meta)
  }
  const mainInput = e => e.type === 'user.message' && e.parentCallId == null && (!e.source || e.source === 'user')
  function rememberInput(current, e) {
    if (current && mainInput(e) && (e.turn == null || e.turn === current.number)) {
      current.inputId = e.id
      current.inputAnchor = e.anchor
    }
  }
  async function history() {
    const current = session
    const revision = lifecycle
    const seed = !historyRead
    historyRead = true
    let events
    try { events = await current.history() }
    catch (err) {
      if (seed) { historySettled = true; earlyEnd = undefined }
      throw err
    }
    // A resumed running turn is already open in the adapter. It will not emit
    // another live turn.start. Seed identities only from its unfinished main
    // history, and never overwrite events received while history was loading.
    if (seed && !closed && !detached && session === current) {
      let unfinished
      for (const e of events) {
        if (e.parentCallId != null) continue
        if (e.type === 'session.reset') unfinished = undefined
        if (e.type === 'turn.start') unfinished = { number: e.turn, inputId: e.userMessageId }
        rememberInput(unfinished, e)
        if (e.type === 'turn.end' && unfinished?.number === e.turn) unfinished = undefined
      }
      if (lifecycle === revision && running && current.status !== 'idle') turn = unfinished
      // A live failure can arrive while initial history is still loading.
      // Only that exact unfinished turn may supply its missing task identity.
      if (earlyEnd?.revision === lifecycle && unfinished?.number === earlyEnd.event.turn) {
        turn = unfinished
        finishTurn(earlyEnd.event)
        queueMicrotask(drain)
      }
    }
    if (seed) { historySettled = true; earlyEnd = undefined }
    return events
  }
  function finishTurn(event) {
    const finished = turn
    if (!finished) return
    turn = undefined
    const hasTask = finished.inputId || goalTask
    if (detached || pending || queued || !hasTask || !channelFailure(event.reason) || !failover?.enabled()) {
      recovery = undefined
      return
    }
    let model
    try { model = session.capabilities.models.current()?.model } catch {}
    if (!model || (recovery && recovery.model !== model)) {
      recovery = undefined
      return
    }
    if (!recovery) {
      let routes = []
      try { routes = failover.routes({ ...active, model }) } catch {}
      recovery = { model, routes }
    }
    recovery.inputId = finished.inputId
    recovery.inputAnchor = finished.inputAnchor
    recovery.waiting = true
  }
  function receive(batch, meta) {
    let injected
    for (const e of batch) {
      if (e.parentCallId != null || meta?.replay) continue
      if (['turn.start', 'turn.end', 'user.message', 'session.reset'].includes(e.type)) lifecycle++
      const initializing = e.type === 'session.ready' && !readySeen
      if (e.type === 'session.ready') readySeen = true
      if ((e.type === 'session.ready' || e.type === 'model.changed') && e.provider && e.provider !== active.provider) {
        if (!initializing) stopFailover()
        try { active = snapshot(e.provider) } catch { active = { provider: e.provider } }
      }
      if (e.type === 'goal.change') {
        goalPhase = e.goal?.phase
        goalTask = goalPhase === 'active' || (goalPhase === 'blocked' && e.goal?.blockedReason?.code === 'usageLimited')
        if (goalPhase === 'paused' || goalPhase === 'complete' || e.goal?.blockedReason?.code === 'budgetLimited') stopFailover()
      }
      if (e.type === 'session.reset' || (e.type === 'model.changed' && e.model !== recovery?.model)) stopFailover()
      if (e.type === 'turn.start') {
        running = true
        earlyEnd = undefined
        if (recovery?.waiting) recovery = undefined
        // A fast upstream rejection may close the turn before any input item
        // is echoed. Only a submission sent while idle can identify that turn.
        turn = { number: e.turn, inputId: e.userMessageId || startingInput?.id }
        startingInput = undefined
      }
      if (e.type === 'user.message') {
        if (!turn && running && mainInput(e) && e.turn != null) turn = { number: e.turn }
        unclaimed.delete(e.id)
        if (continuationId && e.id === continuationId) {
          injected = e
          continuationId = undefined
        }
        rememberInput(turn, e)
        if (startingInput?.id === e.id) startingInput = undefined
      }
      if (e.type === 'pending.changed') {
        queued = !!e.items?.length
        for (const k of ['claimed', 'dropped', 'discarded']) {
          for (const id of e[k] || []) unclaimed.delete(id)
          if (e[k]?.includes(startingInput?.id)) startingInput = undefined
        }
      }
      if (e.type === 'turn.end' && (!turn || turn.number === e.turn)) {
        if (!turn && running && !historySettled) earlyEnd = { event: e, revision: lifecycle }
        running = false
        finishTurn(e)
      }
    }
    // Mark our own continuation as injected in the live feed, not as user input.
    if (injected) batch = batch.map(e => e === injected ? { ...e, source: 'injected', label: '自动续接' } : e)
    publish(batch, meta)
    // The adapter settles claims and drains its queue just after publishing turn.end.
    if (pending || recovery?.waiting) queueMicrotask(drain)
  }
  function drain() {
    if (closed || transition || busy()) return
    if (pending) {
      const work = pending
      pending = undefined
      work()
    } else if (recovery?.waiting) {
      const job = recovery
      job.waiting = false
      const task = Promise.resolve().then(() => recover(job)).catch(() => pause(job, '无法安全续接'))
      transition = task.then(() => true, () => false).finally(() => {
        transition = undefined
        notifyPanels()
        queueMicrotask(drain)
      })
    }
  }
  async function pause(job, reason) {
    if (closed || recovery !== job) return
    recovery = undefined
    paused = true
    let text = reason + '，任务已暂停。可在「切模型」选择可用渠道后继续。'
    if (goalTask) {
      try { await session.capabilities.goals.pause() }
      catch { text = reason + '，自动续接已停止，未能确认目标暂停。' }
    }
    if (!closed && paused) publish([{ type: 'notice', level: 'warning', text }], { replay: false, wake: 'sync' })
  }
  async function recover(job) {
    const valid = () => !closed && recovery === job && !pending && failover.enabled() &&
      session.ref.sessionId === threadId && session.capabilities.models.current()?.model === job.model
    while (job.routes.length && valid()) {
      const route = job.routes.shift()
      let switched = false
      try {
        await lock(async () => {
          if (!valid() || busy()) return
          await change((id, provider) => failover.stage(route, job.model, id, provider))
          switched = true
        }, true)
      } catch {
        // Failed handoff has either rolled back or closed this session. No input was sent.
        continue
      }
      if (!switched || !valid() || busy()) return
      if (job.missingInput) return pause(job, '未在恢复的对话中找到原任务')
      const id = randomUUID()
      continuationId = id
      let result
      try { result = await send({ text: continueTask, clientMessageId: id }, 'followup') }
      finally {
        if (!result?.accepted) {
          unclaimed.delete(id)
          continuationId = undefined
        }
      }
      if (result?.accepted) return
      // A missing receipt may mean the turn already started. Never send it a second time.
      if (!result?.dropped || !channelFailure({ kind: 'error', message: result.reason })) {
        return pause(job, '未确认续接消息送达')
      }
    }
    if (valid()) await pause(job, '没有其他可用的同模型渠道')
  }
  async function send(...args) {
    const id = args[0]?.clientMessageId
    const candidate = id && !busy() ? { id } : undefined
    if (candidate) startingInput = candidate
    if (id) unclaimed.add(id)
    sending++
    let result
    try {
      result = await session.submit(...args)
      return result
    } finally {
      if (!result?.accepted) {
        unclaimed.delete(id)
        if (startingInput === candidate) startingInput = undefined
      }
      sending--
      drain()
    }
  }
  const facade = {
    get ref() { return session.ref },
    get cwd() { return session.cwd },
    get status() { return (transition || recovery?.waiting) && !closed ? 'running' : session.status },
    get capabilities() {
      const caps = session.capabilities
      // Both app-server and the adapter cache model/list across sessions. The
      // native picker reads this capability through AgentHub; resolve options
      // from this exact connection on every read, retaining the native setter.
      const current = { ...caps, models: { ...caps.models, async list() {
        return modelOptions(active) ?? caps.models.list()
      } } }
      if (caps.pendingRetraction) current.pendingRetraction = { remove(id) {
        const removed = caps.pendingRetraction.remove(id)
        if (removed) {
          unclaimed.delete(id)
          queued = unclaimed.size > 0
          queueMicrotask(drain)
        }
        return removed
      } }
      return current
    },
    history,
    subscribe(listener) {
      listeners.add(listener)
      unsubscribe ??= session.subscribe(receive)
      return () => listeners.delete(listener)
    },
    async submit(...args) {
      // Explicit input takes priority over a scheduled continuation.
      lifecycle++
      earlyEnd = undefined
      recovery = undefined
      if (paused) {
        paused = false
        notifyPanels()
      }
      if (transition && !(await transition)) {
        return { accepted: false, dropped: true, reason: '渠道切换失败，消息未发送' }
      }
      if (closed) throw new Error('对话已关闭')
      return send(...args)
    },
    cancel(...args) {
      stopFailover()
      if (transition) return transition.then(() => session.cancel(...args))
      return session.cancel(...args)
    },
    async dispose() {
      closed = true
      stopFailover()
      pending = undefined
      forget()
      await transition
      unsubscribe?.()
      listeners.clear()
      return session.dispose()
    },
  }

  async function reopen(target, overrides) {
    const id = session.ref.sessionId
    const sameModel = target.model === session.capabilities.models.current().model
    const next = await resume(id, session.cwd, overrides, sameModel)
    // The bridge queues session.ready before open() resolves and drains its
    // backlog in a microtask on subscribe. Validate it before forwarding events.
    let ready, attached = false
    const backlog = []
    const off = next.subscribe((batch, meta) => {
      if (attached) return receive(batch, meta)
      ready ??= batch.find(e => e.type === 'session.ready')
      backlog.push([batch, meta])
    })
    try {
      const history = await next.history()
      if (recovery?.inputId) {
        const identities = new Set([recovery.inputId, recovery.inputAnchor].filter(Boolean))
        recovery.missingInput = !history.some(e => mainInput(e) && (identities.has(e.id) || identities.has(e.anchor)))
      }
      if (next.ref.sessionId !== id || ready?.sessionId !== id || ready.model !== target.model ||
          ready.provider !== target.provider || (target.mode && next.capabilities.modes?.current() !== target.mode) ||
          (target.permissionMode && permissionModeOf(next) !== target.permissionMode)) throw new Error()
    } catch (err) {
      off()
      await next.dispose()
      throw err
    }
    session = next
    active = target
    unsubscribe = off
    attached = true
    // Update AgentHub metadata without announcing a new session, repeating
    // startup notices, or replaying historical messages into its live feed.
    for (const [batch, meta] of backlog) {
      const events = batch.flatMap(e => {
        if (e.type === 'session.ready') return [{ type: 'model.changed', model: e.model, provider: e.provider, source: recovery ? 'fallback' : 'user' }]
        if (e.type === 'notice' && e.key === 'codex-drift') return []
        if (e.type === 'effort.changed' && e.effort && e.effort !== next.capabilities.effort?.current()) return []
        return [e]
      })
      if (events.length) receive(events, meta)
    }
  }

  async function change(apply) {
    const mode = session.capabilities.modes?.current()
    const permissionMode = permissionModeOf(session)
    if (!['read-only', 'auto', 'full-access'].includes(permissionMode)) {
      throw new Error('无法安全恢复当前权限，请保留原对话')
    }
    const previous = { ...active, mode, permissionMode, model: session.capabilities.models.current().model }
    const settings = { effort: session.capabilities.effort?.current(), plan: mode === 'plan', mode: permissionMode }
    const { target, rollback, bind } = apply(session.ref.sessionId, previous.provider)
    unsubscribe?.()
    try {
      await session.dispose()
      bind()
      await reopen({ ...target, mode, permissionMode }, { ...settings, model: target.model })
    } catch {
      try {
        rollback()
        await reopen(previous, { ...settings, model: previous.model })
      } catch {
        closed = true
        forget()
        publish([{ type: 'session.status', status: 'disposed' }], { replay: false, wake: 'sync' })
        throw new Error('恢复失败，请核对配置并重新打开原对话')
      }
      throw new Error('切换失败，已恢复原对话和配置')
    }
  }

  return {
    facade,
    snapshot: () => ({ ...active, model: session.capabilities.models?.current()?.model, paused, pending: !!pending || !!transition }),
    stopFailover,
    cancelPending() { detached = true; pending = undefined; stopFailover() },
    switch(apply, report) {
      if (closed || transition || session.ref.sessionId !== threadId) throw new Error('对话正在切换或已关闭')
      stopFailover()
      paused = false
      const run = () => {
        const task = lock(() => {
          if (session.ref.sessionId !== threadId) throw new Error('对话已变化，请重新选择')
          return change(apply)
        }).finally(() => { transition = undefined })
        transition = task.then(() => true, () => false)
        return task
      }
      if (busy()) {
        pending = () => run().then(() => report(), err => {
          publish([{ type: 'notice', level: 'warning', text: '渠道切换失败，请重新选择' }], { replay: false, wake: 'sync' })
          report(err)
        })
        return { queued: true }
      }
      pending = undefined
      return run()
    },
  }
}

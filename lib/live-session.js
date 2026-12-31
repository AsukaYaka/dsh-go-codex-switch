import { threadIdFromScope } from './session-switch.js'

// DSH Go 0.5 exposes the Codex adapter as an ESM singleton. Native panel
// callbacks have no owner peer. Use the adapter's session lifecycle, never
// manufacture a principal or terminate the app-server shared by other chats.
const bridge = '/opt/dsh-go/dsh-go-bridge/lib/vendor/agent-backends/agent-backends.mjs'

function loadBridge() {
  const direct = globalThis[Symbol.for('dsh.go.direct')]
  return import(direct?.toHost?.(bridge) || bridge)
}

export function liveSessions(ctx, dataDir, snapshot, load = loadBridge, modelOptions = () => undefined) {
  const sessions = new Map()
  const find = scope => sessions.get(threadIdFromScope(scope))
  let switching = false
  find.switching = () => switching
  async function lock(work) {
    if (switching) throw new Error('正在切换渠道，请稍后重试')
    switching = true
    try { await work() } finally { switching = false }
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
          const next = await open.call(backend, { kind: 'resume', sessionId, cwd }, host, { ...options, prefs: scoped })
          try {
            if (reset) await next.capabilities.effort.set(null)
            return next
          } catch (err) {
            await next.dispose()
            throw err
          } finally { opening = false }
        }
        const entry = track(session, initial, resume, lock, () => sessions.delete(id), modelOptions)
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

function track(session, initial, resume, lock, forget, modelOptions) {
  const threadId = session.ref.sessionId
  let active = initial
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
  function receive(batch, meta) {
    for (const e of batch) {
      if (e.type === 'session.ready' && e.provider && e.provider !== active.provider) {
        active = { provider: e.provider }
      }
      if (e.type === 'turn.start' && !e.parentCallId) running = true
      if (e.type === 'turn.end' && !e.parentCallId) running = false
      if (e.type === 'user.message') unclaimed.delete(e.id)
      if (e.type === 'pending.changed') {
        queued = !!e.items?.length
        for (const k of ['claimed', 'dropped', 'discarded']) {
          for (const id of e[k] || []) unclaimed.delete(id)
        }
      }
    }
    publish(batch, meta)
    if (pending) queueMicrotask(drain)
  }
  function drain() {
    if (!pending || closed || busy() || transition) return
    const work = pending
    pending = undefined
    work()
  }
  const facade = {
    get ref() { return session.ref },
    get cwd() { return session.cwd },
    get status() { return transition && !closed ? 'running' : session.status },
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
    history: () => session.history(),
    subscribe(listener) {
      listeners.add(listener)
      unsubscribe ??= session.subscribe(receive)
      return () => listeners.delete(listener)
    },
    async submit(...args) {
      if (transition && !(await transition)) {
        return { accepted: false, dropped: true, reason: '渠道切换失败，消息未发送' }
      }
      if (closed) throw new Error('对话已关闭')
      const input = args[0]
      const id = input?.clientMessageId
      if (id) unclaimed.add(id)
      sending++
      let result
      try {
        result = await session.submit(...args)
        return result
      } finally {
        if (!result?.accepted) unclaimed.delete(id)
        sending--
        drain()
      }
    },
    cancel: (...args) => session.cancel(...args),
    async dispose() {
      closed = true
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
      await next.history()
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
        if (e.type === 'session.ready') return [{ type: 'model.changed', model: e.model, provider: e.provider, source: 'user' }]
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
    snapshot: () => ({ ...active, model: session.capabilities.models?.current()?.model, pending: !!pending || !!transition }),
    cancelPending() { pending = undefined },
    switch(apply, report) {
      if (closed || transition || session.ref.sessionId !== threadId) throw new Error('对话正在切换或已关闭')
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

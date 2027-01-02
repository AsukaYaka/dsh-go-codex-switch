import { test } from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'
import { buildCatalogDocument } from '../lib/model-catalog.js'

const read = file => fs.readFileSync(file, 'utf8')
const response = ids => Response.json({ data: ids.map(id => ({ id })) })

async function fixture(t, fetch = async () => response(['one', 'two']), customHome = false, bridge) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-test-'))
  const prev = { HOME: process.env.HOME, PATH: process.env.PATH }
  process.env.HOME = home
  process.env.PATH = home
  const homes = ['CODEX_HOME', 'DSH_HOME'].map(key => [key, process.env[key]])
  for (const [key] of homes) delete process.env[key]
  if (customHome) {
    process.env.CODEX_HOME = path.join(home, 'custom-codex')
    process.env.DSH_HOME = path.join(home, 'custom-dsh')
  }
  const stops = []
  t.after(() => {
    for (const stop of stops) stop()
    Object.assign(process.env, prev)
    for (const [key, value] of homes) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(home, { recursive: true, force: true })
  })
  t.mock.method(process, 'kill', () => true)
  t.mock.method(globalThis, 'fetch', fetch)
  const plugin = await import('../lib/index.js?' + path.basename(home))
  const codex = process.env.CODEX_HOME || path.join(home, '.codex')
  const dir = path.join(codex, 'providers')
  const config = path.join(codex, 'config.toml')
  const channels = path.join(process.env.DSH_HOME || path.join(home, '.dsh'), 'dsh-go/agents/backends/codex/channels.json')
  fs.mkdirSync(path.dirname(channels), { recursive: true })
  fs.writeFileSync(channels, '{"channels":[{"id":"keep"}]}')
  const cache = () => JSON.parse(read(path.join(dir, '.models-cache.json')))
  let panel, strip
  const ctx = {
    inject: (_, fn) => fn(ctx),
    dshGo: { panel: (_, def) => { panel = def }, strip: (id, fn) => { assert.equal(id, 'current-model'); strip = fn } },
  }
  if (bridge) {
    ctx.effect = fn => stops.push(fn())
    plugin.register(ctx, async () => bridge)
    await tick()
  } else plugin.apply(ctx)
  function open(sessionId = 'first') {
    const scope = typeof sessionId === 'string' ? { sessionId } : sessionId
    let data
    const stop = panel.data(scope, value => { data = value })
    stops.push(stop)
    const run = (action, value) => panel.actions[action](scope, { action, value })
    const fields = values => {
      for (const [key, value] of Object.entries(values)) run('field_' + key, value)
    }
    const fill = (id, apiKey = id) => fields({ id, apiKey, baseUrl: 'https://api.example.test/v1', defaultModel: 'one' })
    const message = async (action, value) => {
      const result = await run(action, value)
      assert.deepEqual(result, [])
      const field = {
        saveContext: 'contextStatus', pick: 'modelStatus', doDelete: 'profileStatus',
        saveForm: 'statusText', saveOnly: 'statusText',
        confirmCleanup: 'cleanupStatus', reviewCleanup: 'cleanupStatus',
      }[action]
      return data[field]
    }
    return { run, message, fill, fields, stop, data: () => data, refresh: () => run('refreshModels').result() }
  }
  return { dir, config, cache, channels, open, strip, view: panel.view, parse: plugin.parseTomlSubset }
}

test('native capsule opens the declared panel locally and the strip has a fallback before subscription', async t => {
  const { strip, view } = await fixture(t)
  const { contributes } = JSON.parse(read(new URL('../package.json', import.meta.url))).dshGo
  const [capsule] = contributes['composer.actions']
  const [line] = contributes['composer.strip']
  const [panel] = contributes.panels
  assert.equal(capsule.id, 'open-switcher')
  assert.deepEqual(capsule.effect, { type: 'open', page: 'panel:' + panel.id })
  assert.equal(line.panel, panel.id)
  assert.ok(line.text.zh && line.text.en)
  assert.equal(typeof strip, 'function')
  for (const [tab, field] of ['resultLabel', 'profileStatus', 'statusText', 'contextStatus'].entries()) {
    assert.ok(JSON.stringify(view().items[tab]).includes('data.' + field))
  }
})

test('each live strip publishes on attach and on changes only, then stops on detach', async t => {
  const { strip, config } = await fixture(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const lines = []
  const attach = () => strip({}, line => lines.push(line))
  const stop = attach()
  assert.equal(lines.length, 1)
  t.mock.timers.tick(5000)
  assert.equal(lines.length, 1)
  fs.mkdirSync(path.dirname(config))
  fs.writeFileSync(config, 'model="test-model"')
  t.mock.timers.tick(5000)
  assert.match(lines.at(-1).text, /test-model/)
  stop()
  const detach = attach()
  assert.equal(lines.length, 3)
  detach()
  fs.writeFileSync(config, 'model="changed"')
  t.mock.timers.tick(5000)
  assert.equal(lines.length, 3)
})

test('a slow refresh cannot replace newer inline feedback or write it into another panel', async t => {
  const gate = Promise.withResolvers()
  const { open } = await fixture(t, () => gate.promise)
  const p = open(), other = open('other')
  p.fill('work')
  assert.match(await p.message('saveOnly'), /已保存/)
  const refresh = p.refresh()
  assert.match(await p.message('pick', { profile: 'work', model: 'one' }), /已切到/)
  assert.match(await p.message('pick', { profile: 'missing', model: 'one' }), /未找到/)
  gate.resolve(response(['one']))
  assert.deepEqual(await refresh, [])
  assert.match(p.data().modelStatus, /未找到/)
  assert.equal(other.data().modelStatus, '')
})

test('first run, context validation, clear through a refresh, preserve nested settings', async t => {
  const { config, open, parse } = await fixture(t)
  const { message, run, fields, data } = open()
  fields({ ctxWindowText: '0' })
  assert.match(await message('saveContext'), /整数/)
  fields({ ctxWindowText: '256', compactLimitText: '300' })
  assert.match(await message('saveContext'), /不能超过/)
  assert.ok(!fs.existsSync(config))
  fields({ ctxWindowText: '0262144', compactLimitText: '230000' })
  run('saveContext')
  assert.equal(parse(read(config)).model_context_window, 262144)
  fs.appendFileSync(config, '[profiles.keep]\nmodel_context_window = 123\n')
  run('presetContext', { window: '', compact: '' })
  run('refresh')
  assert.equal(data().ctxWindowText, '')
  run('saveContext')
  assert.equal(read(config), '[profiles.keep]\nmodel_context_window = 123\n')
})

test('switch keeps user settings, other providers and channels, writes distinct private backups', async t => {
  const { open, config, channels, parse } = await fixture(t)
  fs.mkdirSync(path.dirname(config))
  const before = [
    '# retained', 'model = "old"', 'approval_policy = "on-request"', 'sandbox_mode = "read-only"',
    'model_context_window = 12345', 'note = """multi', 'model = "leave"', '[fake]', 'line"""',
    '[model_providers.OpenAI]', 'base_url = "https://old.test"', '[model_providers.OpenAI.http_headers]',
    'stale = "old"', '[model_providers.other]', 'base_url = "https://other.test"',
    '[features]', 'goals = false', '[[list]]', 'model = "nested"', '',
  ].join('\r\n')
  fs.writeFileSync(config, before)
  const { run, fill, refresh } = open()
  fill('a')
  await run('saveForm')
  await refresh()
  await run('pick', { profile: 'a', model: 'two' })
  const text = read(config)
  const doc = parse(text)
  assert.equal(doc.model, 'two')
  assert.equal(doc.model_context_window, 12345)
  assert.equal(doc.model_providers.other.base_url, 'https://other.test')
  assert.equal(doc.features.goals, false)
  assert.equal(doc.sandbox_mode, 'read-only')
  assert.equal(doc.approval_policy, 'on-request')
  assert.ok(text.includes('model = "leave"\r\n[fake]'))
  assert.ok(text.includes('model = "nested"'))
  assert.equal(doc.model_providers.OpenAI.http_headers.stale, 'old')
  assert.ok(!doc.model_providers[doc.model_provider].http_headers.stale)
  assert.equal((text.match(/\[model_providers.OpenAI\]/g) || []).length, 1)
  assert.equal(JSON.parse(read(channels)).channels[0].id, 'keep')
  const dir = path.dirname(config)
  const backups = fs.readdirSync(dir).filter(f => f.includes('.bak-')).map(f => path.join(dir, f))
  assert.equal(backups.length, 2)
  assert.ok(backups.some(f => read(f) === before))
  for (const f of [config, ...backups]) assert.equal(fs.statSync(f).mode & 0o777, 0o600)
})

test('manual and save refreshes share four slots and merge out-of-order writes', async t => {
  const pending = []
  const { open, cache } = await fixture(t, (url, { headers }) => new Promise(resolve => {
    pending.push(() => resolve(response([headers.Authorization.split(' ')[1]])))
  }))
  const { fill, run, refresh } = open()
  for (let i = 1; i <= 7; i++) { fill('key' + i); await run('saveOnly') }
  const all = refresh()
  assert.equal(pending.length, 4)
  for (let i = 0; i < 7; i++) {
    pending.pop()()
    await tick()
    assert.ok(pending.length <= 4)
  }
  await all
  assert.equal(pending.length, 0)
  for (let i = 1; i <= 7; i++) assert.deepEqual(cache()['key' + i].models, ['key' + i])
})

test('rotation and deletion discard late results, including when saving and switching', async t => {
  const pending = []
  const { open, cache, config, parse } = await fixture(t, () => new Promise(resolve => pending.push(resolve)))
  const { fill, fields, run, data } = open()
  fill('same', 'old')
  await run('saveOnly')
  fill('same', 'new')
  fields({ defaultModel: 'changed' })
  await run('saveForm')
  pending[1](response(['changed']))
  await tick()
  pending[0](response(['old']))
  await tick()
  assert.equal(parse(read(config)).model, 'changed')
  assert.deepEqual(cache().same.models, ['changed'])
  fields({ defaultModel: 'manual' })
  await run('saveForm')
  assert.equal(parse(read(config)).model, 'manual')
  run('requestDelete', { profile: 'same' })
  run('doDelete', { profile: 'same' })
  pending[2](response(['late']))
  await tick()
  assert.ok(!cache().same)
  assert.equal(data().profileList.some(row => row.action), false)
  assert.equal(data().profileCount, '本机档位 · 0')
})

test('paste, load active and reimport preserve custom headers and isolate keys and sessions', async t => {
  let request
  const { open, dir, config, parse } = await fixture(t, async (url, options) => {
    request = { url, ...options }
    return response(['one'])
  })
  const { message, run, data, refresh, fields } = open()
  const other = open('other')
  const src = 'model="one"\n[model_providers.a]\nbase_url="https://api.example.test/v1"\n'
  const paste = text => { fields({ pasteText: text }); run('parseToml') }
  paste(src + 'experimental_bearer_token="first"\nhttp_headers={ "X-Test"="abc", "User-Agent"="old", originator="old" }')
  await run('saveForm')
  await refresh()
  assert.equal(request.url, 'https://api.example.test/v1/models')
  assert.equal(request.headers['X-Test'], 'abc')
  assert.equal(request.redirect, 'error')
  assert.equal(parse(read(config)).model_providers.dsh_switch.http_headers['X-Test'], 'abc')
  assert.equal((read(config).match(/User-Agent/g) || []).length, 1)
  run('loadActive')
  assert.equal(data().modelsText, '')
  assert.equal(other.data().apiKey, '')
  paste(src + 'experimental_bearer_token="second"')
  assert.equal(data().id, 'example-test-2')
  await run('saveOnly')
  await refresh()
  const active = data().items.filter(item => item.trailing === '当前')
  assert.equal(active.length, 1)
  assert.equal(active[0].action.args.profile, 'example-test')
  assert.deepEqual(parse(read(path.join(dir, 'example-test.toml'))).models, [])
  paste(src + 'env_key="MISSING"')
  assert.equal(data().apiKey, '')
  assert.match(await message('saveOnly'), /API Key/)
})

test('API errors retain last good models, respect backoff, and do not persist response bodies', async t => {
  let calls = 0
  const { open, cache } = await fixture(t, async () => ++calls === 1
    ? Response.json({ models: [{ slug: 'one' }, 'one', 'tts', { id: 'two' }] })
    : new Response('private response', { status: 403 }))
  const p = open()
  p.fill('a')
  await p.run('saveOnly')
  await tick()
  await p.refresh()
  assert.deepEqual(cache().a.models, ['one', 'two'])
  assert.equal(cache().a.error, 'HTTP 403')
  p.stop()
  open('new')
  assert.equal(calls, 2)
})

test('model pagination reaches the last model, manual fallback works offline', async t => {
  const ids = Array.from({ length: 51 }, (_, i) => 'm' + i)
  const { open } = await fixture(t, async () => response(ids))
  const { run, fields, fill, data, refresh } = open()
  fill('p')
  fields({ modelsText: 'manual,one' })
  await run('saveOnly')
  assert.ok(data().items.some(i => i.title === 'manual'))
  await refresh()
  const seen = []
  for (;;) {
    const items = data().items
    assert.ok(items.length <= 50)
    seen.push(...items.filter(i => i.action?.id === 'pick').map(i => i.action.args.model))
    const more = items.find(i => i.title === '下一页')
    if (!more) break
    run(more.action.id, more.action.args)
  }
  assert.deepEqual(seen, ids.sort())
})

test('stale confirmation cannot remove a replaced profile', async t => {
  const { open, dir } = await fixture(t)
  const { message, run, fill, refresh } = open()
  fill('a')
  await run('saveOnly')
  run('requestDelete', { profile: 'a' })
  fill('a', 'replacement')
  await run('saveOnly')
  assert.match(await message('doDelete', { profile: 'a' }), /失效/)
  await refresh()
  assert.ok(fs.existsSync(path.join(dir, 'a.toml')))
})

test('malformed configuration is left intact and reports a partial save', async t => {
  const { open, config, dir } = await fixture(t)
  fs.mkdirSync(path.dirname(config))
  const before = 'model_providers = { other = { name = "keep" }\n'
  fs.writeFileSync(config, before)
  const { message, fill, refresh } = open()
  fill('a')
  assert.match(await message('saveForm'), /档位已保存，切换失败/)
  assert.equal(read(config), before)
  assert.ok(fs.existsSync(path.join(dir, 'a.toml')))
  await refresh()
})

test('repeated paste uses the latest payload, and changing hosts drops imported headers', async t => {
  let request
  const { open } = await fixture(t, async (url, options) => {
    request = options
    return response(['one'])
  })
  const { message, run, fields, data, refresh } = open()
  fields({ pasteText: 'model = "stale"' })
  run('parseToml', { pasteText: 'model="one"\n[model_providers.demo]\nbase_url="https://example.test"\nexperimental_bearer_token="sample"\nhttp_headers={"X-Custom"="example"}' })
  assert.equal(data().defaultModel, 'one')
  fields({ baseUrl: 'https://other.test/v1/' })
  assert.match(await message('saveOnly'), /API Key/)
  assert.equal(request, undefined)
  fields({ apiKey: 'replacement' })
  await run('saveOnly')
  await refresh()
  assert.ok(!request.headers['X-Custom'])
  run('parseToml', { pasteText: 'model = "incomplete' })
  assert.equal(data().apiKey, '')
})

test('search combines terms across group and model, restores pagination and leaves other sessions intact', async t => {
  const ids = Array.from({ length: 15 }, (_, i) => 'model-' + i)
  const { open } = await fixture(t, async () => response(ids))
  const p = open()
  p.fill('a')
  p.fields({ label: 'My Team', channel: '上海' })
  await p.run('saveOnly')
  await p.refresh()
  const other = open('other')
  p.run('changeChannelPage', { channel: '上海', index: 1 })
  const [{ patch }] = p.run('field_query', { value: '上海  TEAM Model-13' })
  assert.equal(patch.resultLabel, '1 个匹配结果')
  assert.deepEqual(patch.items[1].action.args, { profile: 'a', model: 'model-13' })
  assert.deepEqual(Object.keys(patch).sort(), ['channelActions', 'items', 'resultLabel'])
  const empty = p.run('field_query', 'no-match')[0].patch
  assert.equal(empty.items[0].action, 'clearSearch')
  assert.equal(other.data().query, '')
  p.run('clearSearch')
  assert.equal(p.data().query, '')
  assert.ok(p.data().items.some(i => i.title === '上一页'))
  assert.ok(!p.data().items.some(i => i.title === '下一页'))
})

test('channel buttons, refresh and model picks respect each open conversation', async t => {
  const { open, view } = await fixture(t)
  const setup = open('setup')
  for (const [id, channel] of [['a', '工作'], ['b', '工作'], ['c', '个人']]) {
    setup.fill(id)
    setup.fields({ channel })
    await setup.run(id === 'a' ? 'saveForm' : 'saveOnly')
  }
  await setup.refresh()
  setup.stop()
  const p = open()
  const other = open('other')
  const visible = panel => panel.data().items.filter(item => item.action?.id === 'pick').map(item => item.action.args.profile)
  const click = ({ action }) => p.run(action.id, action.args)
  const header = title => p.data().items.find(item => item.title === title)
  const toolbar = label => p.data().channelActions.find(item => item.label === label)
  assert.ok(JSON.stringify(view().items[0]).includes('data.channelActions'))
  assert.deepEqual(visible(p), [])
  assert.equal(p.data().items[0].title, '工作')
  click(header('工作'))
  assert.deepEqual(visible(p), ['a', 'a', 'b', 'b'])
  click(header('工作'))
  assert.deepEqual(visible(p), [])
  assert.match(header('工作').trailing, /当前/)
  click(header('个人'))
  await p.refresh()
  assert.deepEqual(visible(p), ['c', 'c'])
  assert.deepEqual(visible(other), [])

  click(toolbar('全部收起'))
  const [{ patch }] = p.run('field_query', '工作 two')
  const pick = patch.items.find(item => item.action?.args.profile === 'b')
  await click(pick)
  p.run('clearSearch')
  assert.equal(p.data().profileLabel, '工作 · b')
  assert.equal(p.data().modelTitle, 'two')
  assert.match(header('工作').trailing, /当前/)
  assert.deepEqual(visible(p), [])
  click(toolbar('全部展开'))
  assert.deepEqual(visible(p).sort(), ['a', 'a', 'b', 'b', 'c', 'c'])
  p.stop()
  assert.deepEqual(visible(open()), [])
})

test('model groups distinguish duplicate labels without exposing key hints or delete actions', async t => {
  const { open } = await fixture(t)
  const { fill, fields, run, refresh, data } = open()
  for (const id of ['first', 'second']) {
    fill(id, 'long-sample-value-' + id)
    fields({ label: 'Work', channel: 'Team' })
    await run('saveOnly')
  }
  await refresh()
  assert.deepEqual(data().items.filter(row => row.action?.id === 'toggleChannel').map(row => row.title), ['Team'])
  assert.deepEqual(data().items.filter(row => row.icon === 'server').map(row => row.title), ['Team · Work · first', 'Team · Work · second'])
  assert.ok(!JSON.stringify(data().items).includes('long-s'))
  assert.ok(!JSON.stringify(data().items).includes('Delete'))
  assert.equal(data().profileList[0].action.id, 'manageProfile')
  run('manageProfile', { profile: 'first' })
  assert.equal(data().profileList.find(row => row.icon === 'delete').action.id, 'requestDelete')
  run('requestDelete', { profile: 'first' })
  assert.equal(data().profileList[0].action, 'cancelDelete')
  assert.equal(data().profileList[1].action.id, 'doDelete')
  run('cancelDelete')
  assert.equal(data().profileList.length, 2)
})

test('context card reflects saved values while preset highlights reflect the draft', async t => {
  const { open } = await fixture(t)
  const { data, run } = open()
  assert.equal(data().ctxPresets[0].icon, 'check')
  run('presetContext', data().ctxPresets[1].action.args)
  assert.equal(data().ctxPresets[1].icon, 'check')
  assert.equal(data().contextLabel, '自动上下文')
  run('saveContext')
  assert.equal(data().contextLabel, '256K 上下文')
  assert.ok(run('field_compactLimitText', '220000')[0].patch.ctxPresets.every(p => !p.icon))
})

test('channel replaces the old imported label on all panel surfaces, including when a refresh fails', async t => {
  const { open, dir } = await fixture(t, async (_, options) =>
    options.headers.Authorization === 'Bearer first' ? new Response('', { status: 503 }) : response(['gpt-6.3-astra']))
  const { fill, fields, run, data, refresh } = open()
  const legacy = 'OpenAI·6.1-sol'
  for (const [id, channel] of [['first', '渠道甲'], ['second', '渠道乙']]) {
    fill(id)
    fields({ label: legacy, channel, defaultModel: 'gpt-6.1-sol' })
    await run('saveOnly')
  }
  assert.deepEqual(await refresh(), [])
  assert.ok(!data().modelStatus.includes(legacy))
  assert.match(data().modelStatus, /渠道甲/)
  const before = read(path.join(dir, 'second.toml'))
  assert.deepEqual(await run('pick', { profile: 'second', model: 'gpt-6.3-astra' }), [])
  assert.match(data().modelStatus, /渠道乙/)
  assert.equal(data().modelTitle, 'gpt-6.3-astra')
  assert.equal(data().profileLabel, '渠道乙')
  assert.equal(data().items.find(x => x.trailing?.startsWith('当前 ·')).title, '渠道乙')
  assert.equal(data().items.find(x => x.icon === 'warning').title, '渠道甲')
  assert.deepEqual(data().profileList.map(i => i.title).sort(), ['渠道乙', '渠道甲'].sort())
  assert.ok(data().profileList.every(i => !i.subtitle.includes(i.title)))
  assert.equal(run('field_query', '6.1-sol')[0].patch.items.filter(i => i.action?.id === 'pick').length, 1)
  run('requestDelete', { profile: 'second' })
  assert.ok(data().profileList.some(row => row.title === '保留「渠道乙」'))
  assert.equal(read(path.join(dir, 'second.toml')), before)
})

test('shared channels keep aliases or stable IDs even while filtering, then simplify after removal', async t => {
  const { open } = await fixture(t)
  const { fill, fields, run, data, refresh } = open()
  fill('main')
  fields({ channel: 'Team', label: 'OpenAI·6.1-sol' })
  await run('saveForm')
  fill('other')
  fields({ channel: 'Team', label: '测试' })
  await run('saveOnly')
  await refresh()
  assert.equal(data().profileLabel, 'Team · main')
  assert.equal(run('field_query', '测试')[0].patch.items[1].title, 'Team · 测试')
  run('requestDelete', { profile: 'other' })
  run('doDelete', { profile: 'other' })
  assert.equal(data().profileLabel, 'Team')
  assert.equal(data().profileList[0].title, 'Team')
})

test('new imports do not generate a provider and model alias', async t => {
  const { open } = await fixture(t)
  const { run, data } = open()
  run('parseToml', { pasteText: 'model="gpt-6.1-sol"\n[model_providers.OpenAI]\nbase_url="https://example.test"\nexperimental_bearer_token="demo"' })
  assert.equal(data().label, '')
  assert.equal(data().defaultModel, 'gpt-6.1-sol')
})

test('round-trip: loading the active profile preserves manual fallback models when only a note changes', async t => {
  const { open, dir, parse } = await fixture(t, async () => new Response('', { status: 503 }))
  const p = open()
  p.fill('work')
  p.fields({ modelsText: 'one, two' })
  await p.run('saveForm')
  await p.refresh()
  p.run('loadActive')
  p.fields({ note: 'edited' })
  await p.run('saveOnly')
  await p.refresh()
  const file = path.join(dir, 'work.toml')
  assert.deepEqual(parse(read(file)).models, ['one', 'two'])
  assert.ok(p.data().items.some(row => row.title === 'two'))
  p.fields({ modelsText: '' })
  await p.run('saveOnly')
  await p.refresh()
  assert.deepEqual(parse(read(file)).models, [])
})

test('round-trip: load active honors the exact profile ID even when endpoint and key are shared', async t => {
  const { open, dir, parse } = await fixture(t)
  const p = open()
  for (const id of ['alpha', 'beta']) {
    p.fill(id, 'same')
    p.fields({ note: id, channel: id })
    await p.run('saveForm')
  }
  await p.refresh()
  p.run('loadActive')
  assert.equal(p.data().id, 'beta')
  p.fields({ note: 'edited beta' })
  await p.run('saveOnly')
  await p.refresh()
  assert.equal(parse(read(path.join(dir, 'alpha.toml'))).note, 'alpha')
  assert.equal(parse(read(path.join(dir, 'beta.toml'))).note, 'edited beta')
})

test('round-trip: a profile using a full models URL stays selected after switching', async t => {
  const { open, config, dir, parse } = await fixture(t)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'team.toml'), [
    'channel = "工作"', 'base_url = "https://api.example.test/v1/models/"',
    'api_key = "sample"', 'default_model = "one"',
  ].join('\n'))
  const p = open()
  await p.refresh()
  await p.run('pick', { profile: 'team', model: 'two' })
  assert.equal(parse(read(config)).model_providers.dsh_switch.base_url, 'https://api.example.test/v1')
  assert.equal(p.data().profileLabel, '工作')
  assert.equal(p.data().items.find(i => i.trailing === '当前')?.title, 'two')
  p.run('loadActive')
  assert.equal(p.data().id, 'team')
})

test('round-trip: a local env_key config keeps its provider when enabling the catalog and on repeated picks', async t => {
  const { open, config, parse } = await fixture(t)
  const envName = 'DSH_SWITCH_FIXTURE_KEY'
  const original = process.env[envName]
  process.env[envName] = 'local-test-value'
  t.after(() => {
    if (original === undefined) delete process.env[envName]
    else process.env[envName] = original
  })
  const p = open()
  p.fill('team', process.env[envName])
  p.fields({ channel: '工作' })
  await p.run('saveOnly')
  await p.refresh()
  const source = [
    'model="one"', 'model_provider="demo"', '[model_providers.demo]',
    'base_url="https://api.example.test/v1"', 'env_key="' + envName + '"',
  ].join('\n')
  fs.writeFileSync(config, source)
  p.run('refresh')
  assert.equal(p.data().profileLabel, '工作')
  assert.equal(p.data().items.find(i => i.trailing === '当前')?.title, 'one')
  await p.run('pick', { profile: 'team', model: 'one' })
  const enabled = read(config)
  const doc = parse(enabled)
  assert.equal(doc.model_provider, 'demo')
  assert.deepEqual(doc.model_providers, parse(source).model_providers)
  assert.ok(fs.existsSync(doc.model_catalog_json))
  await p.run('pick', { profile: 'team', model: 'one' })
  assert.equal(read(config), enabled)
  p.run('parseToml', { pasteText: source })
  assert.equal(p.data().apiKey, '')
})

test('round-trip: TOML decimal separators in context settings can be displayed and saved', async t => {
  const { open, config, parse } = await fixture(t)
  fs.mkdirSync(path.dirname(config))
  fs.writeFileSync(config, 'model_context_window = 262_144\nmodel_auto_compact_token_limit = 230_000\n')
  const p = open()
  assert.equal(p.data().contextLabel, '256K 上下文')
  assert.equal(p.data().ctxPresets[1].icon, 'check')
  assert.match(await p.message('saveContext'), /已设为/)
  assert.equal(parse(read(config)).model_auto_compact_token_limit, 230000)
  assert.equal(parse('label = "230_000"').label, '230_000')
})

test('round-trip: open sessions see each other’s saved models without sharing form drafts', async t => {
  const { open } = await fixture(t)
  const a = open('a')
  const b = open('b')
  b.fields({ id: 'draft', ctxWindowText: '100000', query: 'two' })
  a.fill('work')
  await a.run('saveForm')
  await a.refresh()
  assert.equal(b.data().profileCount, '本机档位 · 1')
  assert.equal(b.data().modelTitle, 'one')
  assert.equal(b.data().items[1].title, 'two')
  await a.run('pick', { profile: 'work', model: 'two' })
  assert.equal(b.data().modelTitle, 'two')
  a.run('presetContext', { window: '400000', compact: '350000' })
  a.run('saveContext')
  assert.equal(b.data().contextLabel, '400K 上下文')
  assert.equal(b.data().ctxWindowText, '400000')
  assert.equal(b.data().id, 'draft')
  assert.equal(b.data().apiKey, '')
  a.run('requestDelete', { profile: 'work' })
  assert.equal(b.data().pendingDeleteId, '')
  a.run('doDelete', { profile: 'work' })
  assert.equal(b.data().profileCount, '本机档位 · 0')
})

test('ambiguous unmarked profiles never select or overwrite the first match', async t => {
  const { open, config } = await fixture(t)
  const p = open()
  for (const id of ['alpha', 'beta']) {
    p.fill(id, 'shared')
    await p.run('saveForm')
  }
  await p.refresh()
  const unmarked = read(config).replace(/^# current_profile: beta\n/, '')
  fs.writeFileSync(config, unmarked)
  p.run('loadActive')
  assert.ok(!['alpha', 'beta'].includes(p.data().id))
  assert.equal(p.data().items.filter(i => i.trailing === '当前').length, 0)
  await p.run('pick', { profile: 'beta', model: 'one' })
  assert.match(read(config), /^# current_profile: beta\n/)
  assert.equal(p.data().items.filter(i => i.trailing === '当前').length, 1)
})

test('a second session receives an automatic refresh even after the first session closes', async t => {
  let finish, calls = 0
  const { open, dir } = await fixture(t, () => new Promise(resolve => {
    calls++
    finish = resolve
  }))
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'a.toml'), 'base_url="https://example.test/v1"\napi_key="demo"\n')
  const a = open('a')
  const b = open('b')
  a.stop()
  assert.equal(calls, 1)
  finish(response(['model-a']))
  await tick()
  assert.ok(b.data().items.some(i => i.title === 'model-a'))
  assert.doesNotMatch(b.data().resultLabel, /刷新中/)
})

for (const stage of ['config write', 'backup write', 'backup rename', 'config rename']) {
  test('switch tolerates failed ' + stage + ' and can retry without losing the original', async t => {
    const { open, config, channels, parse } = await fixture(t)
    const p = open()
    p.fill('team')
    await p.run('saveOnly')
    await p.refresh()
    const before = 'model = "old"\n[features]\ngoals = false\n'
    const prefs = path.join(path.dirname(channels), 'prefs.json')
    fs.writeFileSync(config, before)
    fs.writeFileSync(prefs, '{"model":"old","keep":true}')
    const catalog = path.join(path.dirname(config), 'codex-switch-catalog.json')
    const oldCatalog = fs.existsSync(catalog) ? read(catalog) : null
    const { readdirSync, readFileSync, writeFileSync, renameSync } = fs
    t.mock.method(fs, 'readdirSync', (dir, ...rest) =>
      dir === '/proc' ? ['987654'] : readdirSync(dir, ...rest))
    t.mock.method(fs, 'readFileSync', (file, ...rest) =>
      file === '/proc/987654/status' ? 'PPid: ' + process.pid :
      file === '/proc/987654/cmdline' ? '/bin/codex\0app-server\0' : readFileSync(file, ...rest))
    const write = t.mock.method(fs, 'writeFileSync', (file, data, opts) => {
      if (String(file).startsWith(config + '.') && stage === (Buffer.isBuffer(data) ? 'backup write' : 'config write')) {
        writeFileSync(file, data.slice(0, 5), opts)
        throw new Error('ENOSPC')
      }
      return writeFileSync(file, data, opts)
    })
    const rename = t.mock.method(fs, 'renameSync', (from, to) => {
      if (stage === 'config rename' && to === config) throw new Error('EIO')
      if (stage === 'backup rename' && to.startsWith(config + '.bak-')) throw new Error('EIO')
      return renameSync(from, to)
    })
    const pick = () => p.message('pick', { profile: 'team', model: 'two' })
    const checkFiles = count => {
      const dir = path.dirname(config)
      const files = fs.readdirSync(dir).filter(name => name.startsWith('config.toml.'))
      for (const file of files) {
        assert.match(file, /^config\.toml\.bak-/)
        assert.equal(read(path.join(dir, file)), before)
        assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600)
      }
      assert.equal(files.length, count)
    }
    assert.match(await pick(), stage.endsWith('rename') ? /EIO/ : /ENOSPC/)
    assert.equal(read(config), before)
    assert.equal(read(prefs), '{"model":"old","keep":true}')
    assert.equal(fs.existsSync(catalog) ? read(catalog) : null, oldCatalog)
    assert.equal(process.kill.mock.callCount(), 0)
    const completed = stage === 'config rename' ? 1 : 0
    checkFiles(completed)
    write.mock.restore()
    rename.mock.restore()
    assert.match(await pick(), /已切到/)
    assert.equal(parse(read(config)).model, 'two')
    assert.deepEqual(JSON.parse(read(prefs)), { model: 'two', keep: true })
    assert.equal(process.kill.mock.callCount(), 0)
    checkFiles(completed + 1)
  })
}

test('suggested import ID skips files that cannot be parsed as profiles', async t => {
  const { open, dir } = await fixture(t)
  fs.mkdirSync(dir, { recursive: true })
  const broken = path.join(dir, 'example-test.toml')
  const original = 'note = "unfinished'
  fs.writeFileSync(broken, original)
  const p = open()
  p.run('parseToml', { pasteText: 'model="two"\n[model_providers.demo]\nbase_url="https://api.example.test"\nexperimental_bearer_token="sample"' })
  await p.run('saveOnly')
  await p.refresh()
  assert.equal(read(broken), original)
  assert.ok(fs.existsSync(path.join(dir, 'example-test-2.toml')))
})

test('editing a note after switching models preserves the saved profile default and manual list', async t => {
  const { open, dir, config, parse } = await fixture(t)
  const p = open()
  p.fill('team')
  p.fields({ modelsText: 'one, fallback' })
  await p.run('saveForm')
  await p.refresh()
  await p.run('pick', { profile: 'team', model: 'two' })
  p.run('loadActive')
  assert.equal(p.data().modelTitle, 'two')
  assert.equal(p.data().defaultModel, 'one')
  assert.equal(p.data().note, '')
  p.fields({ note: 'new note' })
  await p.run('saveOnly')
  await p.refresh()
  const profile = parse(read(path.join(dir, 'team.toml')))
  assert.equal(profile.note, 'new note')
  assert.equal(profile.default_model, 'one')
  assert.deepEqual(profile.models, ['one', 'fallback'])
  assert.equal(parse(read(config)).model, 'two')
  p.fields({ defaultModel: 'fallback' })
  await p.run('saveForm')
  await p.refresh()
  assert.equal(parse(read(config)).model, 'fallback')
  assert.equal(parse(read(path.join(dir, 'team.toml'))).default_model, 'fallback')
})

test('an import cannot silently overwrite a profile added or edited by another panel', async t => {
  const { open, dir, parse } = await fixture(t)
  const a = open('a')
  const b = open('b')
  const source = 'model="two"\n[model_providers.demo]\nbase_url="https://api.example.test"\nexperimental_bearer_token="sample"'
  const file = path.join(dir, 'example-test.toml')
  for (const note of ['first', 'second']) {
    a.run('parseToml', { pasteText: source })
    b.run('parseToml', { pasteText: source })
    b.fields({ note })
    await b.run('saveOnly')
    await b.refresh()
    assert.match(await a.message('saveForm'), /已变化/)
    assert.equal(parse(read(file)).note, note)
    assert.equal(process.kill.mock.callCount(), 0)
  }
  b.fields({ note: 'third' })
  await b.run('saveOnly')
  await b.refresh()
  assert.equal(parse(read(file)).note, 'third')
})

test('metadata edits survive HTTP 401 with cached remote models, key changes do not', async t => {
  let offline = false
  const { open, cache, dir } = await fixture(t, async () => offline ? new Response('', { status: 401 }) : response(['live-a', 'live-b']))
  const p = open()
  p.fill('a')
  p.fields({ modelsText: 'static-m' })
  await p.run('saveForm')
  await p.refresh()
  offline = true
  p.run('loadActive')
  p.fields({ note: 'edited' })
  await p.run('saveOnly')
  await p.refresh()
  assert.deepEqual(cache().a.models, ['live-a', 'live-b'])
  assert.match(cache().a.error, /401/)
  assert.ok(p.data().items.some(i => i.title === 'live-b'))
  assert.match(read(path.join(dir, 'a.toml')), /static-m/)
  p.fields({ apiKey: 'new-key' })
  await p.run('saveOnly')
  await p.refresh()
  assert.deepEqual(cache().a.models, [])
  assert.ok(p.data().items.some(i => i.title === 'static-m'))
})

test('external context changes replace stale presets and reject an unseen conflicting write', async t => {
  const { open, config } = await fixture(t)
  const p = open()
  fs.mkdirSync(path.dirname(config), { recursive: true })
  p.run('presetContext', { window: '262144', compact: '230000' })
  fs.writeFileSync(config, 'model_context_window = 199999\n')
  p.run('refresh')
  assert.equal(p.data().ctxWindowText, '199999')
  assert.equal(p.data().compactLimitText, '')
  assert.ok(p.data().ctxPresets.every(x => !x.icon))
  p.fields({ ctxWindowText: '128000' })
  fs.writeFileSync(config, 'model_context_window = 200000\n')
  assert.match(await p.message('saveContext'), /已变化/)
  assert.equal(read(config), 'model_context_window = 200000\n')
})

test('closing the last subscriber resets search and pagination even after late events', async t => {
  const { open } = await fixture(t, async () => response(Array.from({ length: 18 }, (_, i) => 'test-' + i)))
  const p = open()
  p.fill('a')
  await p.run('saveOnly')
  await p.refresh()
  p.fields({ query: 'test' })
  p.run('changeChannelPage', { channel: 'example', index: 1 })
  p.stop()
  p.fields({ query: 'stale' })
  const next = open()
  assert.equal(next.data().query, '')
  assert.equal(next.data().items[1].title, 'test-0')
  p.stop()
  next.fields({ query: 'test-17' })
  next.run('refresh')
  assert.equal(next.data().resultLabel, '1 个匹配结果')
})

test('DSH active connections block switching without clearing channels or claiming success', async t => {
  const { open, config, channels } = await fixture(t)
  const p = open()
  p.fill('a')
  await p.run('saveForm')
  await p.refresh()
  const before = read(config)
  for (const baseUrl of ['http://127.0.0.1:1234/gw/test', 'https://example.test/v1']) {
    const binding = JSON.stringify({ active: 'a', channels: [{ id: 'a', baseUrl }] })
    fs.writeFileSync(channels, binding)
    p.run('refresh')
    assert.match(p.data().profileLabel, /DSH/)
    assert.ok(!p.data().items.some(i => i.trailing === '当前'))
    for (const model of ['one','two']) assert.match(await p.message('pick', { profile: 'a', model }), /DSH/)
    assert.equal(read(config), before)
    assert.equal(read(channels), binding)
  }
})

test('editing an unrelated draft cannot overwrite a manually entered existing ID', async t => {
  const { open, dir } = await fixture(t)
  const p = open()
  p.fill('a')
  await p.run('saveForm')
  p.fill('b')
  await p.run('saveOnly')
  await p.refresh()
  const file = path.join(dir, 'b.toml')
  const before = read(file)
  p.run('loadActive')
  p.fields({ id: 'b', note: 'wrong' })
  assert.match(await p.message('saveOnly'), /ID/)
  assert.equal(read(file), before)
})

test('switching providers preserves login settings and nested provider tables', async t => {
  const { open, config, parse } = await fixture(t)
  fs.mkdirSync(path.dirname(config))
  const provider = '[model_providers.OpenAI]\nname="old"\nrequires_openai_auth=true\n[model_providers.OpenAI.capabilities]\nexternal_web_access=false\n'
  fs.writeFileSync(config, 'model_provider="OpenAI"\n' + provider)
  const p = open()
  p.fill('a')
  await p.run('saveForm')
  await p.refresh()
  const doc = parse(read(config))
  assert.ok(read(config).includes(provider))
  assert.notEqual(doc.model_provider, 'OpenAI')
  assert.equal(doc.model_providers[doc.model_provider].base_url, 'https://api.example.test/v1')
})

test('inline providers expand once and preserve unrelated strings, headers and settings', async t => {
  const { open, config, parse } = await fixture(t)
  fs.mkdirSync(path.dirname(config))
  fs.writeFileSync(config, 'model_providers = { other = { name = "a,b#c", http_headers = { X = "a=b" } }, dsh_switch = { name="reserved" } }\n[features]\ngoals=true\n')
  const p = open()
  p.fill('a')
  await p.run('saveForm')
  await p.refresh()
  await p.run('pick', { profile: 'a', model: 'two' })
  const doc = parse(read(config))
  assert.equal(doc.model_provider, 'dsh_switch_2')
  assert.equal(doc.model_providers.other.name, 'a,b#c')
  assert.equal(doc.model_providers.other.http_headers.X, 'a=b')
  assert.equal(doc.model_providers.dsh_switch.name, 'reserved')
  assert.equal(doc.features.goals, true)
  assert.equal((read(config).match(/\[model_providers.dsh_switch_2\]/g) || []).length, 1)
})

test('model-only switches keep the matching env_key provider and its capabilities', async t => {
  const { open, config } = await fixture(t)
  const key = 'DSH_FIXTURE_ENV_2'
  const prev = process.env[key]
  process.env[key] = 'sample'
  t.after(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev })
  const p = open()
  p.fill('a', 'sample')
  await p.run('saveOnly')
  await p.refresh()
  const provider = 'model_provider="demo"\n[model_providers.demo]\nbase_url="https://api.example.test/v1"\nenv_key="' + key + '"\n[model_providers.demo.capabilities]\nexternal_web_access=true\n'
  fs.writeFileSync(config, 'model="one"\n' + provider)
  await p.run('pick', { profile: 'a', model: 'two' })
  assert.ok(read(config).includes(provider))
  assert.doesNotMatch(read(config), /experimental_bearer_token|sample/)
  assert.equal(p.data().modelTitle, 'two')
})

test('key references work after reload and cannot be reused for a changed endpoint', async t => {
  const { open, config, dir, parse } = await fixture(t)
  const p = open()
  const key = 'only-for-this-test-0001'
  p.fill('a', key)
  await p.run('saveForm')
  await p.refresh()
  const file = path.join(dir, 'a.toml')
  const doc = parse(read(config))
  const auth = doc.model_providers[doc.model_provider].auth
  assert.ok(!read(config).includes(key))
  assert.ok(!read(file).includes(key))
  assert.equal(p.data().apiKey, '')
  assert.equal(execFileSync(auth.command, auth.args, { encoding: 'utf8' }), key)
  const store = path.dirname(auth.args[0])
  assert.equal(fs.statSync(store).mode & 0o777, 0o700)
  for (const name of fs.readdirSync(store)) {
    assert.equal(fs.statSync(path.join(store, name)).mode & 0o777, 0o600)
    assert.ok(!read(path.join(store, name)).includes(key))
  }
  p.run('loadActive')
  assert.equal(p.data().apiKey, '')
  p.fields({ baseUrl: 'https://other.test' })
  assert.match(await p.message('saveOnly'), /API Key/)
  fs.writeFileSync(file, read(file).replace('api.example.test', 'other.test'))
  const calls = fetch.mock.callCount()
  await p.refresh()
  assert.equal(fetch.mock.callCount(), calls)
  assert.throws(() => execFileSync(auth.command, [...auth.args.slice(0, 2), 'https://other.test']))
})

test('saving context never terminates app-server children or their native wrappers', async t => {
  const { open } = await fixture(t)
  const p = open()
  const { readdirSync, readFileSync } = fs
  const cmd = '/bin/codex\0app-server\0'
  const simulated = {
    101: [234, cmd],
    102: [process.pid, 'node\0/pkg/codex.js\0app-server\0'],
    103: [process.pid, cmd + 'proxy\0'],
    104: [process.pid, 'node\0other.js\0app-server\0'],
  }
  t.mock.method(fs, 'readdirSync', (dir, ...rest) => dir === '/proc' ? Object.keys(simulated) : readdirSync(dir, ...rest))
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    const match = String(file).match(/^\/proc\/(\d+)\/(cmdline|status)$/)
    if (!match) return readFileSync(file, ...rest)
    const [parent, command] = simulated[match[1]]
    return match[2] === 'status' ? 'PPid:\t' + parent : command
  })
  p.run('saveContext')
  simulated[105] = [102, cmd]
  p.run('saveContext')
  simulated[106] = [process.pid, cmd]
  p.run('saveContext')
  assert.equal(process.kill.mock.callCount(), 0)
})

test('old cache upgrades on a note-only edit and separates custom header changes', async t => {
  const { open, dir, cache } = await fixture(t, async () => new Response('', { status: 401 }))
  fs.mkdirSync(dir, { recursive: true })
  const src = 'api_key="example"\nbase_url="https://example.test"\nmodels=["static-m"]\n'
  fs.writeFileSync(path.join(dir, 'a.toml'), src)
  const entry = { source: createHash('sha256').update(src).digest('hex'), models: ['live'], checkedAt: Date.now() }
  fs.writeFileSync(path.join(dir, '.models-cache.json'), JSON.stringify({ a: entry }))
  const p = open()
  const pasteText = 'model="static-m"\n[model_providers.demo]\nbase_url="https://example.test"\nexperimental_bearer_token="example"\n'
  p.run('parseToml', { pasteText })
  p.fields({ note: 'note' })
  await p.run('saveOnly')
  await p.refresh()
  assert.deepEqual(cache().a.models, ['live'])
  assert.match(p.data().items[0].subtitle, /上次成功/)
  p.run('parseToml', { pasteText: pasteText + 'http_headers = { X = "new" }' })
  await p.run('saveOnly')
  await p.refresh()
  assert.deepEqual(cache().a.models, [])
  assert.match(p.data().items[0].subtitle, /本地备用/)
})

test('switching away invalidates a loaded profile draft but preserves its input', async t => {
  const { open, dir } = await fixture(t)
  const p = open()
  p.fill('a')
  await p.run('saveForm')
  p.fill('b')
  await p.run('saveOnly')
  await p.refresh()
  const file = path.join(dir, 'a.toml')
  const before = read(file)
  p.run('loadActive')
  p.fields({ note: 'edit a' })
  await p.run('pick', { profile: 'b', model: 'two' })
  assert.match(await p.message('saveForm'), /已变化/)
  assert.equal(read(file), before)
  assert.equal(p.data().note, 'edit a')
  assert.equal(p.data().modelTitle, 'two')
})

test('missing local master key never silently replaces an existing credential store', async t => {
  const { open, dir } = await fixture(t)
  const p = open()
  p.fill('a')
  await p.run('saveForm')
  await p.refresh()
  const master = path.join(process.env.HOME, '.local/share/dsh-go-codex-switch/master.key')
  fs.renameSync(master, master + '.moved')
  p.fill('b')
  assert.match(await p.message('saveOnly'), /主密钥丢失/)
  assert.ok(!fs.existsSync(master))
  assert.ok(!fs.existsSync(path.join(dir, 'b.toml')))
  fs.renameSync(master + '.moved', master)
  p.run('refresh')
  assert.equal(p.data().items.find(i => i.trailing === '当前').title, 'one')
})

const projectConfig = (project, auth = 'experimental_bearer_token="sample"') => [
  'model="one"', 'model_provider="demo"', '[model_providers.demo]',
  'base_url="https://api.example.test/v1"', auth, 'http_headers={"X-Project"="' + project + '"}',
].join('\n')

test('dotted inline providers reserve their name and stay valid across switches', async t => {
  const { open, config, parse } = await fixture(t)
  fs.mkdirSync(path.dirname(config))
  fs.writeFileSync(config, 'model_providers = { dsh_switch.name="team", dsh_switch.base_url="https://team.test/v1" }')
  const p = open()
  p.fill('a')
  await p.run('saveForm')
  await p.refresh()
  await p.run('pick', { profile: 'a', model: 'two' })
  const doc = parse(read(config))
  assert.equal(doc.model_provider, 'dsh_switch_2')
  assert.equal(doc.model_providers.dsh_switch.name, 'team')
  assert.equal(doc.model, 'two')
})

test('duplicate fields prevent context writes and switching without leaking input', async t => {
  const { config, open } = await fixture(t)
  fs.mkdirSync(path.dirname(config))
  const original = 'model="first"\nmodel="private-value"\n'
  fs.writeFileSync(config, original)
  const p = open()
  p.fill('a')
  for (const action of ['saveForm', 'saveContext']) {
    const msg = await p.message(action)
    assert.match(msg, /失败/)
    assert.doesNotMatch(msg, /private-value/)
    assert.equal(read(config), original)
  }
  await p.refresh()
})

test('explicit headers survive editing the suggested ID', async t => {
  const { open, config, parse, dir } = await fixture(t)
  const p = open()
  p.run('parseToml', { pasteText: projectConfig('A') })
  p.fields({ id: 'mine' })
  await p.run('saveForm')
  await p.refresh()
  assert.equal(parse(read(path.join(dir, 'mine.toml'))).extra_headers['X-Project'], 'A')
  assert.equal(parse(read(config)).model_providers.dsh_switch.http_headers['X-Project'], 'A')
})

test('header changes invalidate selection and apply on the same model', async t => {
  const { open, config, parse } = await fixture(t)
  const p = open()
  p.run('parseToml', { pasteText: projectConfig('A') })
  await p.run('saveForm')
  await p.refresh()
  p.run('parseToml', { pasteText: projectConfig('B') })
  await p.run('saveOnly')
  await p.refresh()
  assert.equal(p.data().profileCount, '本机档位 · 1')
  assert.ok(!p.data().items.some(row => row.trailing === '当前'))
  await p.run('pick', { profile: p.data().id, model: 'one' })
  const doc = parse(read(config))
  assert.equal(doc.model_providers.dsh_switch.http_headers['X-Project'], 'A')
  assert.equal(doc.model_providers[doc.model_provider].http_headers['X-Project'], 'B')
  assert.ok(p.data().items.some(row => row.trailing === '当前'))
})

test('env provider reuse requires equivalent headers, ignoring name casing', async t => {
  const { open, config, parse } = await fixture(t)
  const p = open()
  const name = 'DSH_SWITCH_TEST_PROJECT_KEY'
  const prev = process.env[name]
  t.after(() => { if (prev === undefined) delete process.env[name]; else process.env[name] = prev })
  process.env[name] = 'sample'
  p.run('parseToml', { pasteText: projectConfig('B') })
  await p.run('saveOnly')
  await p.refresh()
  for (const project of ['B', 'A']) {
    fs.writeFileSync(config, projectConfig(project, 'env_key="' + name + '"').replace('X-Project', 'x-project'))
    await p.run('pick', { profile: p.data().id, model: 'two' })
    const doc = parse(read(config))
    assert.equal(doc.model_provider, project === 'B' ? 'demo' : 'dsh_switch')
    assert.equal(doc.model_providers.demo.http_headers['x-project'], project)
  }
})

test('prefs errors are visible and recover by picking the same model without rewriting config', async t => {
  const { open, config, channels } = await fixture(t)
  const prefs = path.join(path.dirname(channels), 'prefs.json')
  fs.writeFileSync(prefs, '{"model":"old","keep":true}')
  const p = open()
  p.fill('a')
  const rename = fs.renameSync
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === prefs) throw new Error('EIO')
    return rename(from, to)
  })
  assert.match(await p.message('saveForm'), /偏好/)
  await p.refresh()
  assert.equal(process.kill.mock.callCount(), 0)
  assert.equal(JSON.parse(read(prefs)).model, 'old')
  assert.ok(!p.data().items.some(row => row.trailing === '当前'))
  const pick = () => p.message('pick', { profile: 'a', model: 'one' })
  assert.match(await pick(), /偏好/)
  failure.mock.restore()
  assert.match(await pick(), /同步/)
  assert.deepEqual(JSON.parse(read(prefs)), { model: 'one', keep: true })
  assert.match(await pick(), /已在使用/)
  assert.ok(!fs.readdirSync(path.dirname(config)).some(name => name.startsWith('config.toml.bak-')))
})

test('legacy model switches reuse credentials while leaving legacy files alone', async t => {
  const { open, dir, config, parse } = await fixture(t)
  fs.mkdirSync(dir, { recursive: true })
  const original = 'api_key="sample"\nbase_url="https://example.test"\nmodels=["one","two"]'
  fs.writeFileSync(path.join(dir, 'a.toml'), original)
  fs.writeFileSync(path.join(dir, 'b.toml'), original.replace('sample', 'second'))
  const p = open()
  await p.refresh()
  const pick = async (profile, model) => {
    await p.run('pick', { profile, model })
    const doc = parse(read(config))
    return doc.model_providers[doc.model_provider].auth.args
  }
  const [helper, ref] = await pick('a', 'one')
  assert.equal(((await pick('a', 'two')))[1], ref)
  assert.notEqual(((await pick('b', 'two')))[1], ref)
  assert.equal(((await pick('a', 'one')))[1], ref)
  assert.equal(read(path.join(dir, 'a.toml')), original)
  assert.equal(fs.readdirSync(path.dirname(helper)).filter(f => f.endsWith('.bin')).length, 2)
})

test('cleanup protects config, backups, trash, profiles and recent keys and rechecks after preview', async t => {
  const { open, dir, config, parse } = await fixture(t)
  const p = open()
  p.fill('a')
  await p.run('saveForm')
  await p.refresh()
  const [helper, active] = parse(read(config)).model_providers.dsh_switch.auth.args
  const root = path.dirname(helper)
  const bin = id => path.join(root, id + '.bin')
  const old = new Date(Date.now() - 10 * 86400000)
  const make = (age = true) => {
    const id = randomUUID()
    fs.writeFileSync(bin(id), 'mock')
    if (age) fs.utimesSync(bin(id), old, old)
    return id
  }
  fs.utimesSync(bin(active), old, old)
  const target = make()
  const recent = make(false)
  const refs = [make(), make(), make(), make()]
  const trash = path.join(dir, '.trash')
  fs.mkdirSync(trash)
  fs.writeFileSync(path.join(dir, 'a.toml'), 'key_ref="' + refs[0] + '"')
  fs.writeFileSync(path.join(dir, 'a.toml.bak-test'), 'key_ref="' + refs[1] + '"')
  fs.writeFileSync(path.join(trash, 'deleted.toml'), 'key_ref="' + refs[2] + '"')
  fs.writeFileSync(config + '.bak-test', 'auth = {args = ["helper", "' + refs[3] + '"]}')
  fs.writeFileSync(path.join(root, 'unknown.bin'), 'unrelated')
  p.run('reviewCleanup')
  assert.match(p.data().cleanupStatus, /发现 1 个/)
  assert.ok(!JSON.stringify(p.data()).includes(target))
  const other = open('other')
  assert.match(await other.message('confirmCleanup'), /失效/)
  p.run('cancelCleanup')
  assert.match(await p.message('confirmCleanup'), /失效/)
  assert.ok(fs.existsSync(bin(target)))
  p.run('reviewCleanup')
  const extra = path.join(trash, 'new.toml')
  fs.writeFileSync(extra, 'key_ref="' + target + '"')
  assert.match(await p.message('confirmCleanup'), /变化/)
  fs.writeFileSync(extra, 'bad =')
  assert.match(await p.message('reviewCleanup'), /停止清理/)
  assert.ok(fs.existsSync(bin(target)))
  fs.writeFileSync(extra, '# empty')
  p.run('reviewCleanup')
  assert.match(await p.message('confirmCleanup'), /已清理 1 个/)
  assert.ok(!fs.existsSync(bin(target)))
  for (const id of [recent, active, ...refs]) assert.ok(fs.existsSync(bin(id)))
  assert.equal(read(path.join(root, 'unknown.bin')), 'unrelated')
  assert.ok(fs.existsSync(path.join(root, 'master.key')))
  assert.ok(fs.existsSync(helper))
  await other.refresh()
})

test('invalid prefs remain untouched, with a retry after repair', async t => {
  const { open, channels } = await fixture(t)
  const file = path.join(path.dirname(channels), 'prefs.json')
  const p = open()
  p.fill('a')
  await p.run('saveOnly')
  await p.refresh()
  const pick = () => p.message('pick', { profile: 'a', model: 'two' })
  for (const source of ['{', '[]', 'null']) {
    fs.writeFileSync(file, source)
    assert.match(await pick(), /偏好/)
    assert.equal(read(file), source)
  }
  fs.writeFileSync(file, '{}')
  assert.match(await pick(), /同步/)
  assert.equal(JSON.parse(read(file)).model, 'two')
})

test('custom homes isolate both config and preferences and protect default-home references', async t => {
  const { open, config, channels, parse } = await fixture(t, undefined, true)
  const p = open()
  p.fill('work')
  await p.run('saveForm')
  await p.refresh()
  const [helper] = parse(read(config)).model_providers.dsh_switch.auth.args
  const prefs = path.join(path.dirname(channels), 'prefs.json')
  assert.equal(JSON.parse(read(prefs)).model, 'one')
  const defaults = path.join(process.env.HOME, '.codex')
  assert.ok(!fs.existsSync(defaults))
  const id = randomUUID()
  const file = path.join(path.dirname(helper), id + '.bin')
  fs.writeFileSync(file, 'mock')
  fs.utimesSync(file, 0, 0)
  fs.mkdirSync(defaults)
  fs.writeFileSync(path.join(defaults, 'config.toml'), 'key_ref="' + id + '"')
  assert.match(await p.message('reviewCleanup'), /没有可清理/)
  assert.ok(fs.existsSync(file))
})

test('explicitly empty pasted headers clear old values, copied profiles do not inherit hidden headers', async t => {
  const { open, dir, parse } = await fixture(t)
  const p = open()
  p.run('parseToml', { pasteText: projectConfig('A') })
  await p.run('saveForm')
  await p.refresh()
  const original = p.data().id
  p.run('loadActive')
  p.fields({ id: 'copy', apiKey: 'other' })
  await p.run('saveOnly')
  await p.refresh()
  const headers = id => parse(read(path.join(dir, id + '.toml'))).extra_headers
  assert.deepEqual(Object.keys(headers('copy')), [])
  assert.equal(headers(original)['X-Project'], 'A')
  p.run('parseToml', { pasteText: projectConfig('A').replace('{"X-Project"="A"}', '{}') })
  await p.run('saveOnly')
  await p.refresh()
  assert.deepEqual(Object.keys(headers(original)), [])
})

test('a malformed cache falls back to local models and a missing helper is reinstalled on switch', async t => {
  const { open, config, dir, cache, parse } = await fixture(t)
  const p = open()
  p.fill('work')
  p.fields({ modelsText: 'fallback' })
  await p.run('saveForm')
  await p.refresh()
  const [helper] = parse(read(config)).model_providers.dsh_switch.auth.args
  fs.unlinkSync(helper)
  const data = cache()
  data.work.models = [null, { id: 'broken' }]
  fs.writeFileSync(path.join(dir, '.models-cache.json'), JSON.stringify(data))
  p.run('refresh')
  assert.ok(p.data().items.some(i => i.title === 'fallback'))
  await p.run('pick', { profile: 'work', model: 'fallback' })
  assert.ok(fs.existsSync(helper))
  assert.equal(parse(read(config)).model, 'fallback')
})

test('plugin release check is manual, compares numeric versions and only opens the project release page', async t => {
  const { pluginVersion, latestRelease } = await import('../lib/plugin-update.js')
  const expected = 'https://github.com/AsukaYaka/dsh-go-codex-switch/releases/latest'
  let version = '100.10.0'
  const { open } = await fixture(t, async (url, opts) => {
    assert.equal(url, expected)
    assert.equal(opts.method, 'HEAD')
    assert.equal(opts.redirect, 'manual')
    assert.equal(opts.credentials, 'omit')
    assert.equal(opts.headers, undefined)
    return new Response(null, { status: 302, headers: { Location: expected.replace('/latest', '/tag/v' + version) } })
  })
  const p = open()
  const other = open('second')
  assert.equal(fetch.mock.callCount(), 0)
  assert.ok(p.data().pluginUpdateStatus.includes(pluginVersion))
  const cli = p.data().updateStatus
  const check = async () => ((await p.run('checkPluginUpdate').result()))[0].patch.pluginUpdateStatus
  assert.match(await check(), /发现新版 v100.10.0/)
  version = pluginVersion
  assert.match(await check(), /已是最新/)
  version = '0.9.9'
  assert.match(await check(), /高于当前正式版/)
  assert.equal(p.data().updateStatus, cli)
  assert.match(other.data().pluginUpdateStatus, /手动检查/)
  assert.equal(latestRelease, expected)
  assert.deepEqual(p.run('openPluginRelease', { url: 'https://other.test' }), [{ link: expected }])
})

test('plugin check falls back to API, rejects unstable tags, and reports access limits', async t => {
  let api = () => Response.json({ tag_name: 'v999.2.0' })
  const { open } = await fixture(t, async (url, opts) => {
    if (opts.method === 'HEAD') return Response.redirect('https://other.test/releases/tag/v100.0.0')
    assert.equal(url, 'https://api.github.com/repos/AsukaYaka/dsh-go-codex-switch/releases/latest')
    assert.equal(opts.redirect, 'manual')
    return api()
  })
  const p = open()
  const check = async () => ((await p.run('checkPluginUpdate').result()))[0].patch.pluginUpdateStatus
  assert.match(await check(), /发现新版 v999.2.0/)
  for (const data of [{ tag_name: 'v999.0.0-beta' }, { tag_name: 'v999.0.0', draft: true },
    { tag_name: 'v999.0.0', prerelease: true }, { tag_name: 'arbitrary text' }]) {
    api = () => Response.json(data)
    assert.match(await check(), /无法确认/)
  }
  api = () => new Response(null, { status: 403 })
  assert.match(await check(), /限制访问/)
  api = () => { throw new Error('private error') }
  assert.match(await check(), /检查失败/)
  assert.doesNotMatch(p.data().pluginUpdateStatus, /private error/)
})

test('cancelled or out-of-order checks do not overwrite the last result', async t => {
  const pending = []
  const { open } = await fixture(t, () => new Promise(resolve => pending.push(resolve)))
  const p = open()
  const check = signal => p.run('checkPluginUpdate').result(signal)
  const first = check()
  const second = check()
  const release = v => Response.redirect('https://github.com/AsukaYaka/dsh-go-codex-switch/releases/tag/v' + v)
  pending[1](release('99.10.0'))
  await second
  pending[0](release('99.9.0'))
  assert.deepEqual(await first, [])
  const controller = new AbortController()
  controller.abort()
  assert.deepEqual(await check(controller.signal), [])
  assert.match(p.data().pluginUpdateStatus, /99[.]10[.]0/)
})

async function liveFixture(t, fetch) {
  const { DatabaseSync } = await import('node:sqlite')
  const sessions = []
  const inputs = []
  const events = []
  const id = randomUUID()
  const other = randomUUID()
  const scope = { backend: 'codex', sessionId: 'codex/' + id }
  const state = {}
  const backend = {
    id: 'codex',
    async open(target, host, options) {
      const sessionId = target.sessionId || id
      if (target.kind === 'resume') {
        assert.equal(target.cwd, '/example')
        await state.onResume?.()
      }
      const { model_provider, model } = row(sessionId)
      const prefs = options?.prefs?.read()
      let currentModel = prefs?.model || model
      const provider = state.wrongProvider ? 'unexpected' : model_provider
      state.wrongProvider = false
      let listener
      const session = {
        ref: { sessionId }, cwd: '/example', status: state.openStatus ?? 'idle', provider,
        capabilities: {
          models: {
            current: () => ({ model: currentModel }),
            list: async () => [{ id: 'host-cached', label: 'Host cached' }],
            async set(ref) {
              currentModel = ref.model
              ;(state.modelSets ||= []).push(ref.model)
              session.emit({ type: 'model.changed', model: ref.model, source: 'user' })
              return { kind: 'switched' }
            },
          },
          modes: {
            current: () => prefs?.plan ? 'plan' : prefs?.mode || 'auto',
            cycle: () => [{ id: prefs?.mode || 'auto' }, { id: 'plan' }],
          },
          effort: { current: () => 'high' },
        },
        subscribe(fn) {
          listener = fn
          queueMicrotask(() => session.emit({ type: 'session.ready', sessionId, model: prefs?.model || model, provider }))
          return () => { listener = undefined }
        },
        emit(...batch) { listener?.(batch) },
        async submit(input, placement) {
          inputs.push([sessionId, provider, input.text])
          session.lastInput = input.clientMessageId
          return state.onSubmit?.(session, input, placement) ?? { accepted: true }
        },
        async history() { return state.onHistory?.(session) ?? state.history ?? [{ type: 'user.message', id: 'history' }] },
        cancel() { state.cancels = (state.cancels || 0) + 1; return { outcome: 'confirmed' } },
        async dispose() {
          session.status = 'disposed'
          session.emit({ type: 'session.status', status: 'disposed' })
        },
      }
      sessions.push(session)
      return session
    },
  }
  const bridge = { codexBackend: backend, fileCodexPrefs: () => ({ read: () => ({}) }) }
  const { config, channels, parse, open, strip } = await fixture(t, fetch, false, bridge)
  const prefs = path.join(path.dirname(channels), 'prefs.json')
  fs.mkdirSync(path.dirname(config), { recursive: true })
  fs.writeFileSync(config, 'model_provider="original"\nmodel="one"\n')
  fs.writeFileSync(prefs, '{"model":"one","keep":true}')
  const db = new DatabaseSync(path.join(path.dirname(config), 'state_5.sqlite'))
  t.after(() => db.close())
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, model TEXT, model_provider TEXT, updated_at INTEGER)')
  for (const tid of [id, other]) db.prepare('INSERT INTO threads VALUES (?,?,?,?)').run(tid, 'one', 'original', 42)
  const row = tid => db.prepare('SELECT * FROM threads WHERE id=?').get(tid)
  const host = { dataDir: path.dirname(channels) }
  const session = await backend.open({ kind: 'create' }, host)
  session.subscribe(batch => events.push(...batch))
  await session.history()
  const panel = open(scope)
  const act = async (action, args) => {
    const result = panel.run(action, args)
    assert.ok(result.pending)
    assert.deepEqual(await result.result(), [])
    return action === 'pick' ? panel.data().modelStatus : panel.data().statusText
  }
  return { id, other, row, db, session, sessions, inputs, events, state, config, prefs, panel, open, act, strip, scope, parse,
    pick: (profile, model = 'one') => act('pick', { profile, model }),
    provider: () => parse(read(config)).model_provider,
    openCurrent: () => backend.open({ kind: 'resume', sessionId: id, cwd: '/example' }, host),
    openOther: () => backend.open({ kind: 'resume', sessionId: other, cwd: '/example' }, host) }
}

test('strip recovers on the next poll when the host temporarily cannot read a live model', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const f = await liveFixture(t)
  const current = t.mock.method(f.sessions[0].capabilities.models, 'current', () => { throw new Error('offline') })
  const lines = []
  const stop = f.strip(f.scope, line => lines.push(line))
  t.after(stop)
  assert.equal(lines[0].tone, 'warn')
  current.mock.restore()
  t.mock.timers.tick(5000)
  assert.equal(lines[1].tone, 'good')
  assert.match(lines[1].text, /original·one/)
})

test('panel refresh tolerates an unreadable live model and recovers without losing drafts', async t => {
  const f = await liveFixture(t)
  const other = f.open({ backend: 'codex', sessionId: 'codex/' + f.other })
  f.panel.fields({ note: 'keep this draft' })
  const current = t.mock.method(f.sessions[0].capabilities.models, 'current', () => { throw new Error('offline') })
  assert.doesNotThrow(() => f.panel.run('refresh'))
  assert.match(f.panel.data().profileLabel, /未确认/)
  assert.equal(f.panel.data().note, 'keep this draft')
  other.fill('work')
  assert.match(await other.message('saveOnly'), /已保存/)
  await other.refresh()
  assert.match(f.panel.data().profileLabel, /未确认/)
  current.mock.restore()
  f.panel.run('refresh')
  assert.equal(f.panel.data().profileLabel, 'original')
  assert.equal(f.panel.data().note, 'keep this draft')
  assert.equal(f.sessions[0].status, 'idle')
})

test('save and pick hand off just one live thread, including same-model key changes and switching back', async t => {
  const f = await liveFixture(t)
  const other = await f.openOther()
  other.subscribe(() => {})
  f.panel.fill('work')
  assert.match(await f.act('saveForm'), /当前对话已切到/)
  const work = f.provider()
  await f.session.submit({ text: 'first' })
  f.panel.fill('home')
  await f.panel.run('saveOnly')
  await f.panel.refresh()
  assert.match(await f.pick('home'), /当前对话已切到/)
  const home = f.provider()
  assert.notEqual(home, work)
  await f.session.submit({ text: 'second' })
  assert.match(await f.pick('work', 'two'), /当前对话已切到/)
  assert.equal(f.provider(), work)
  await f.session.submit({ text: 'third' })
  await other.submit({ text: 'other' })
  assert.deepEqual(f.inputs, [[f.id, work, 'first'], [f.id, home, 'second'], [f.id, work, 'third'], [f.other, 'original', 'other']])
  assert.equal(f.session.capabilities.models.current().model, 'two')
  assert.equal(f.row(f.id).updated_at, 42)
  assert.equal(f.row(f.other).model_provider, 'original')
  assert.equal(f.events.some(e => e.status === 'disposed' || e.id === 'history'), false)
  assert.equal(process.kill.mock.callCount(), 0)
})

test('busy thread finishes queued inputs before applying the last selection even after panel closes', async t => {
  const f = await liveFixture(t)
  f.panel.fill('work')
  await f.panel.run('saveOnly')
  await f.panel.refresh()
  const first = f.sessions[0]
  first.status = 'running'
  first.emit({ type: 'turn.start' })
  await f.session.submit({ text: 'more', clientMessageId: 'next' })
  assert.match(await f.pick('work'), /完成后自动切换/)
  assert.match(await f.pick('work', 'two'), /完成后自动切换/)
  f.panel.stop()
  first.status = 'idle'
  first.emit({ type: 'turn.end' })
  await tick()
  assert.equal(f.provider(), 'original')
  first.emit({ type: 'pending.changed', claimed: ['next'], items: [] }, { type: 'turn.start' })
  first.emit({ type: 'turn.end' })
  await tick()
  assert.equal(f.sessions.length, 2)
  assert.equal(f.row(f.id).model, 'two')
  assert.equal(f.inputs.length, 1)
})

test('a send racing with resume waits for the new session and is delivered once', async t => {
  const f = await liveFixture(t)
  f.panel.fill('work')
  await f.panel.run('saveOnly')
  await f.panel.refresh()
  const gate = Promise.withResolvers()
  f.state.onResume = () => gate.promise
  const change = f.pick('work')
  await tick()
  const send = f.session.submit({ text: 'once' })
  assert.match(await f.pick('work'), /正在切换/)
  assert.deepEqual(f.inputs, [])
  gate.resolve()
  await Promise.all([change, send])
  assert.deepEqual(f.inputs, [[f.id, f.provider(), 'once']])
})

test('provider mismatch rolls back prefs, config and binding and keeps the original conversation usable', async t => {
  const f = await liveFixture(t)
  const config = read(f.config), prefs = read(f.prefs)
  const catalog = path.join(path.dirname(f.config), 'codex-switch-catalog.json')
  fs.writeFileSync(catalog, '{"models":[]}\n')
  const beforeCatalog = read(catalog)
  f.panel.fill('work')
  f.state.wrongProvider = true
  assert.match(await f.act('saveForm'), /已恢复原对话/)
  assert.equal(read(f.config), config)
  assert.equal(read(f.prefs), prefs)
  assert.equal(read(catalog), beforeCatalog)
  assert.equal(f.row(f.id).model_provider, 'original')
  await f.session.submit({ text: 'retry' })
  assert.deepEqual(f.inputs, [[f.id, 'original', 'retry']])
  assert.match(await f.pick('work'), /当前对话已切到/)
})

test('accepted slash inputs keep the connection until their turn and claims finish', async t => {
  const f = await liveFixture(t)
  f.panel.fill('work')
  await f.panel.run('saveOnly')
  await f.panel.refresh()
  await f.session.submit({ text: '/skill task', clientMessageId: 'skill-input' })
  assert.match(await f.pick('work'), /完成后自动切换/)
  assert.equal(f.provider(), 'original')
  f.sessions[0].emit({ type: 'pending.changed', items: [], claimed: ['skill-input'] }, { type: 'turn.start' })
  await tick()
  assert.equal(f.provider(), 'original')
  f.sessions[0].emit({ type: 'turn.end' })
  await tick()
  assert.notEqual(f.provider(), 'original')
  assert.equal(f.inputs.length, 1)
})

test('plan mode keeps its own underlying permissions instead of global preferences', async t => {
  const f = await liveFixture(t)
  f.sessions[0].capabilities.modes = {
    current: () => 'plan',
    cycle: () => [{ id: 'read-only' }, { id: 'plan' }],
  }
  fs.writeFileSync(f.prefs, '{"model":"one","mode":"full-access","plan":false}')
  f.panel.fill('work')
  assert.match(await f.act('saveForm'), /当前对话已切到/)
  assert.equal(f.session.capabilities.modes.current(), 'plan')
  assert.equal(f.session.capabilities.modes.cycle()[0].id, 'read-only')
  assert.equal(JSON.parse(read(f.prefs)).mode, 'full-access')
})

test('global picks and manual model refreshes never signal the shared backend', async t => {
  let models = ['one', 'two']
  const { open } = await fixture(t, async () => response(models))
  const readdir = fs.readdirSync, readFile = fs.readFileSync
  t.mock.method(fs, 'readdirSync', (dir, ...rest) => dir === '/proc' ? ['987654'] : readdir(dir, ...rest))
  t.mock.method(fs, 'readFileSync', (file, ...rest) =>
    file === '/proc/987654/status' ? 'PPid: ' + process.pid :
    file === '/proc/987654/cmdline' ? '/bin/codex\0app-server\0' : readFile(file, ...rest))
  const p = open({})
  p.fill('work')
  await p.run('saveForm')
  assert.equal(process.kill.mock.callCount(), 0)
  models = ['one', 'two', 'three']
  await p.refresh()
  assert.equal(process.kill.mock.callCount(), 0)
})

test('missing row, invalid preferences and failed config validation leave live session intact', async t => {
  const f = await liveFixture(t)
  f.panel.fill('a')
  await f.panel.run('saveOnly')
  await f.panel.refresh()
  const config = read(f.config)
  fs.writeFileSync(f.prefs, 'invalid')
  assert.match(await f.pick('a'), /偏好/)
  assert.equal(read(f.config), config)
  fs.writeFileSync(f.prefs, '{}')
  fs.writeFileSync(f.config, 'broken =')
  assert.match(await f.pick('a'), /TOML/)
  f.db.prepare('DELETE FROM threads WHERE id=?').run(f.id)
  assert.match(await f.pick('a'), /未落盘/)
  assert.equal(f.sessions[0].status, 'idle')
  assert.equal(f.row(f.other).model_provider, 'original')
})

test('global, foreign and untracked scopes never guess a sole thread or terminate a process', async t => {
  const f = await liveFixture(t)
  f.db.prepare('DELETE FROM threads WHERE id=?').run(f.other)
  for (const scope of [{}, { backend: 'dsh', sessionId: f.id }, { backend: 'claude', sessionId: 'codex/' + f.id },
    { backend: 'codex', sessionId: 'other/' + f.id }, { backend: 'codex', sessionId: randomUUID() }]) {
    const p = f.open(scope)
    p.fill('p' + randomUUID().slice(0, 6))
    assert.doesNotMatch(await p.message('saveForm'), /当前对话已切到/)
    await p.refresh()
  }
  assert.equal(f.row(f.id).model_provider, 'original')
  assert.equal(f.sessions.length, 1)
  assert.equal(process.kill.mock.callCount(), 0)
})

test('switching writes model_catalog_json pointing to the active channel models', async t => {
  const { open, dir, config, parse } = await fixture(t, async () => Response.json({ data: [{ id: 'chan-alpha' }, { id: 'chan-beta' }] }))
  fs.mkdirSync(path.dirname(config), { recursive: true })
  fs.writeFileSync(config, 'model_provider = "OpenAI"\nmodel = "old"\n')
  const p = open()
  p.fill('alpha', 'sk-alpha')
  p.fields({ defaultModel: 'chan-alpha' })
  await p.run('saveForm')
  await p.refresh()
  await p.run('pick', { profile: 'alpha', model: 'chan-beta' })

  const doc = parse(read(config))
  assert.ok(typeof doc.model_catalog_json === 'string' && doc.model_catalog_json.endsWith('codex-switch-catalog.json'))
  const cat = JSON.parse(read(doc.model_catalog_json))
  const slugs = cat.models.map(m => m.slug)
  assert.deepEqual(slugs, ['chan-alpha', 'chan-beta'])
})

test('catalog metadata follows the exact model and rereads cache updates without leaking tools into aliases', async t => {
  const { config } = await fixture(t)
  const dir = path.dirname(config)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'models_cache.json')
  const templates = [
    { slug: 'first', tool_mode: 'code_mode_only', context_window: 111 },
    { slug: 'second', tool_mode: 'function_calling', context_window: 222, input_modalities: ['text'] },
  ]
  fs.writeFileSync(file, JSON.stringify({ models: templates }))
  const doc = buildCatalogDocument(dir, ['second', 'alias'])
  assert.equal(doc.models[0].tool_mode, 'function_calling')
  assert.equal(doc.models[0].context_window, 222)
  assert.equal(doc.models[1].tool_mode, undefined)
  assert.deepEqual(doc.models[0].input_modalities, ['text'])
  assert.deepEqual(doc.models[1].input_modalities, ['text', 'image'])
  templates[1].context_window = 333
  fs.writeFileSync(file, JSON.stringify({ models: templates }))
  assert.equal(buildCatalogDocument(dir, ['second']).models[0].context_window, 333)
})

test('native model options use the switched profile instead of the shared adapter cache and keep native set', async t => {
  const f = await liveFixture(t)
  const ids = async session => (await session.capabilities.models.list()).map(row => row.id)
  assert.deepEqual(await ids(f.session), ['host-cached'])
  f.panel.fill('work')
  assert.match(await f.act('saveForm'), /当前对话已切到/)
  await f.panel.refresh()
  assert.deepEqual(await ids(f.sessions.at(-1)), ['host-cached'])
  assert.deepEqual(await ids(f.session), ['one', 'two'])
  assert.deepEqual(await f.session.capabilities.models.set({ model: 'two' }), { kind: 'switched' })
  assert.deepEqual(f.state.modelSets, ['two'])
  assert.equal(f.session.capabilities.models.current().model, 'two')
  assert.deepEqual(f.inputs, [])
})

test('native model options stay isolated from global defaults, other sessions and out-of-order refreshes', async t => {
  let aModels = ['model-a'], bModels = ['model-b']
  t.mock.timers.enable({ apis: ['setInterval'] })
  let delayed = false
  const requests = new Map()
  const f = await liveFixture(t, async (_url, options) => {
    const key = options.headers.Authorization
    if (delayed) return new Promise(resolve => requests.set(key, resolve))
    return response(key === 'Bearer test-a' ? aModels : bModels)
  })
  const ids = async session => (await session.capabilities.models.list()).map(row => row.id)
  f.panel.fill('a', 'test-a')
  f.panel.fields({ defaultModel: 'model-a', modelsText: 'manual-a' })
  await f.panel.run('saveOnly')
  await f.panel.refresh()
  assert.match(await f.pick('a', 'model-a'), /当前对话已切到/)
  const other = await f.openOther()
  other.subscribe(() => {})
  await tick()
  assert.deepEqual(await ids(other), ['host-cached'])
  const global = f.open({})
  global.fill('b', 'test-b')
  global.fields({ defaultModel: 'model-b', modelsText: 'manual-b' })
  await global.run('saveForm')
  await global.refresh()
  assert.deepEqual(await ids(f.session), ['model-a'])
  assert.deepEqual(await ids(other), ['host-cached'])
  const catalog = () => JSON.parse(read(path.join(path.dirname(f.config), 'codex-switch-catalog.json'))).models.map(row => row.slug)
  assert.deepEqual(catalog(), ['model-b'])
  aModels = ['model-a', 'new-a']
  bModels = ['model-b', 'new-b']
  await f.panel.refresh()
  assert.deepEqual(await ids(f.session), ['model-a', 'new-a'])
  assert.deepEqual(catalog(), ['model-b', 'new-b'])
  const file = path.join(path.dirname(f.config), 'providers/.models-cache.json')
  const cache = JSON.parse(read(file))
  for (const entry of Object.values(cache)) entry.checkedAt = 0
  fs.writeFileSync(file, JSON.stringify(cache))
  delayed = true
  t.mock.timers.tick(25_000)
  requests.get('Bearer test-b')(response(['model-b', 'auto-b']))
  await tick()
  assert.deepEqual(await ids(f.session), ['model-a', 'new-a'])
  requests.get('Bearer test-a')(response(['model-a', 'auto-a']))
  await tick()
  assert.deepEqual(await ids(f.session), ['auto-a', 'model-a'])
  assert.deepEqual(catalog(), ['auto-b', 'model-b'])
  assert.equal(process.kill.mock.callCount(), 0)
})

test('a changed profile connection never supplies its models to an older live connection', async t => {
  const f = await liveFixture(t)
  f.panel.fill('work')
  await f.act('saveForm')
  await f.panel.refresh()
  f.panel.fields({ apiKey: 'replacement-test-key' })
  await f.panel.run('saveOnly')
  await f.panel.refresh()
  assert.deepEqual(await f.session.capabilities.models.list(), [])
  assert.equal(f.sessions.at(-1).status, 'idle')
})

test('note-only edits preserve native options and deleting the profile hides them without closing the session', async t => {
  const f = await liveFixture(t)
  f.panel.fill('work')
  await f.act('saveForm')
  await f.panel.refresh()
  f.panel.fields({ note: 'updated note' })
  await f.panel.run('saveOnly')
  assert.deepEqual((await f.session.capabilities.models.list()).map(row => row.id), ['one', 'two'])
  f.panel.run('requestDelete', { profile: 'work' })
  assert.match(await f.panel.message('doDelete', { profile: 'work' }), /已移除档位/)
  assert.deepEqual(await f.session.capabilities.models.list(), [])
  await f.session.submit({ text: 'same connection' })
  assert.deepEqual(f.inputs, [[f.id, f.provider(), 'same connection']])
  assert.equal(f.session.status, 'idle')
})

test('failed handoff restores the previous profile model options with its connection', async t => {
  const f = await liveFixture(t, async (_url, options) =>
    response(options.headers.Authorization === 'Bearer test-a' ? ['one', 'only-a'] : ['one', 'only-b']))
  const ids = async () => (await f.session.capabilities.models.list()).map(row => row.id)
  f.panel.fill('a', 'test-a')
  await f.act('saveForm')
  await f.panel.refresh()
  const provider = f.provider()
  assert.deepEqual(await ids(), ['one', 'only-a'])
  f.panel.fill('b', 'test-b')
  await f.panel.run('saveOnly')
  await f.panel.refresh()
  f.state.wrongProvider = true
  assert.match(await f.pick('b'), /已恢复原对话/)
  assert.equal(f.provider(), provider)
  assert.equal(f.row(f.id).model_provider, provider)
  assert.deepEqual(await ids(), ['one', 'only-a'])
  assert.match(await f.pick('b'), /当前对话已切到/)
  assert.deepEqual(await ids(), ['one', 'only-b'])
  assert.deepEqual(f.inputs, [])
})

test('a native provider change clears the plugin profile model options', async t => {
  const f = await liveFixture(t)
  f.panel.fill('work')
  await f.act('saveForm')
  await f.panel.refresh()
  assert.deepEqual((await f.session.capabilities.models.list()).map(row => row.id), ['one', 'two'])
  f.sessions.at(-1).emit({ type: 'session.ready', sessionId: f.id, model: 'one', provider: 'native-provider' })
  assert.deepEqual((await f.session.capabilities.models.list()).map(row => row.id), ['host-cached'])
})


async function failoverFixture(t, ids = ['a', 'b', 'c']) {
  const f = await liveFixture(t)
  for (const id of ids) {
    f.panel.fill(id)
    f.panel.fields({ channel: id[0], baseUrl: 'https://' + id + '.example.test/v1' })
    await f.panel.run('saveOnly')
  }
  await f.panel.refresh()
  await f.pick('a', 'two')
  assert.match(f.panel.data().failoverStatus, /已关闭/)
  f.panel.run('setFailover', { value: true })
  assert.equal(f.panel.data().failoverEnabled, true)
  assert.match(f.panel.data().failoverStatus, /已开启/)
  f.current = () => f.sessions.at(-1)
  let turn = 0
  f.start = () => {
    const current = f.current()
    const id = current.lastInput ?? 'initial'
    ;(f.state.history ??= []).push({ type: 'user.message', id })
    current.status = 'running'
    current.emit({ type: 'turn.start', turn: ++turn, userMessageId: id }, { type: 'user.message', id, turn, source: 'user' })
  }
  f.end = (reason = { kind: 'error', category: 'rate-limit-exceeded' }) => {
    const current = f.current()
    current.status = 'idle'
    current.emit({ type: 'turn.end', turn, reason }, { type: 'session.status', status: 'idle' })
  }
  return f
}

const insufficientBalance = {
  kind: 'error',
  category: 'http-connection-failed',
  message: 'unexpected status 403 Forbidden: {"code":"INSUFFICIENT_BALANCE","message":"Insufficient account balance"}, url: https://api.example.test request id: example-request',
}

function endWithoutEcho(f, inputId, turn = 1) {
  const current = f.current()
  current.status = 'running'
  current.emit({ type: 'turn.start', turn, origin: 'system' })
  current.status = 'idle'
  current.emit({ type: 'turn.end', turn, reason: insufficientBalance }, { type: 'session.status', status: 'idle' })
  current.emit({ type: 'pending.changed', items: [], dropped: [inputId] })
}

async function reopenRunning(f) {
  await f.session.dispose()
  f.state.openStatus = 'running'
  f.session = await f.openCurrent()
  f.state.openStatus = undefined
  f.session.subscribe(batch => f.events.push(...batch))
}

async function settleIsolatedRecovery() {
  // Opted-in sessions release their isolated app-server before resuming it.
  await new Promise(resolve => setTimeout(resolve, 150))
  await tick()
}

test('an accepted input without a user echo recovers once from the reported balance 403', async t => {
  const f = await failoverFixture(t)
  const original = f.current().provider
  const defaults = f.provider()
  const prefs = read(f.prefs)
  await f.session.submit({ text: 'original request', clientMessageId: 'no-echo-input' })
  f.state.history = [{ type: 'user.message', id: 'no-echo-input', anchor: 'persisted-item' }]
  const failed = f.current()
  endWithoutEcho(f, 'no-echo-input')
  failed.emit({ type: 'turn.end', turn: 1, reason: insufficientBalance })
  await tick()
  assert.notEqual(f.current().provider, original)
  assert.equal(f.row(f.id).model, 'two')
  assert.equal(f.inputs.length, 2)
  assert.match(f.inputs[1][2], /自动续接/)
  assert.equal(f.provider(), defaults)
  assert.equal(read(f.prefs), prefs)
  assert.equal(f.events.filter(e => e.text?.includes('任务已暂停')).length, 0)
})

test('a balance 403 without a persisted original input pauses instead of resending it', async t => {
  const f = await failoverFixture(t)
  await f.session.submit({ text: 'original request', clientMessageId: 'missing-input' })
  f.state.history = [{ type: 'user.message', id: 'unrelated-earlier-input' }]
  endWithoutEcho(f, 'missing-input')
  await tick()
  assert.equal(f.inputs.length, 1)
  assert.match(f.events.at(-1).text, /原任务.*已暂停/)
  assert.match(f.panel.data().profileLabel, /已暂停/)
  assert.equal(f.session.status, 'idle')
})

test('an observed native input anchor survives a lost client id in resumed history', async t => {
  const f = await failoverFixture(t)
  f.start()
  f.current().emit({ type: 'user.message', turn: 1, id: 'client-input', anchor: 'native-input', source: 'user' })
  f.state.history = [{ type: 'user.message', id: 'native-input', anchor: 'native-input', source: 'user' }]
  f.end(insufficientBalance)
  await tick()
  assert.equal(f.panel.data().profileLabel, 'b')
  assert.equal(f.inputs.length, 1)
  assert.match(f.inputs[0][2], /自动续接/)
})

test('a reopened running turn can recover on turn.end without another live turn.start', async t => {
  const f = await failoverFixture(t)
  f.state.history = [
    { type: 'turn.start', turn: 7, origin: 'user', userMessageId: 'running-input' },
    { type: 'user.message', turn: 7, id: 'running-input', anchor: 'running-anchor', source: 'user' },
  ]
  await reopenRunning(f)
  assert.equal(f.session.status, 'running')
  await f.session.history()
  f.current().status = 'idle'
  f.current().emit({ type: 'turn.end', turn: 7, reason: insufficientBalance }, { type: 'session.status', status: 'idle' })
  await settleIsolatedRecovery()
  assert.equal(f.panel.data().profileLabel, 'b')
  assert.equal(f.inputs.length, 1)
  assert.match(f.inputs[0][2], /自动续接/)
})

test('finished history cannot authorize recovery from a stale turn.end', async t => {
  const f = await failoverFixture(t)
  f.state.history = [
    { type: 'turn.start', turn: 7, userMessageId: 'finished-input' },
    { type: 'user.message', turn: 7, id: 'finished-input', source: 'user' },
    { type: 'turn.end', turn: 7, reason: { kind: 'completed' } },
  ]
  await reopenRunning(f)
  await f.session.history()
  const current = f.current()
  current.status = 'idle'
  current.emit({ type: 'turn.end', turn: 7, reason: insufficientBalance }, { type: 'session.status', status: 'idle' })
  await tick()
  assert.equal(f.current(), current)
  assert.equal(f.inputs.length, 0)
})

test('late history and stale turn endings cannot overwrite a newer live turn', async t => {
  const f = await failoverFixture(t)
  await reopenRunning(f)
  const gate = Promise.withResolvers()
  f.state.onHistory = () => gate.promise
  const pendingHistory = f.session.history()
  const current = f.current()
  current.emit(
    { type: 'turn.start', turn: 8, userMessageId: 'newer-input' },
    { type: 'user.message', turn: 8, id: 'newer-input', anchor: 'newer-anchor', source: 'user' },
  )
  f.state.onHistory = undefined
  f.state.history = [{ type: 'user.message', id: 'newer-input', anchor: 'newer-anchor', source: 'user' }]
  gate.resolve([
    { type: 'turn.start', turn: 7, userMessageId: 'stale-input' },
    { type: 'user.message', turn: 7, id: 'stale-input', source: 'user' },
  ])
  await pendingHistory
  current.emit({ type: 'turn.end', turn: 7, reason: insufficientBalance })
  await tick()
  assert.equal(f.current(), current)
  assert.equal(f.inputs.length, 0)
  assert.equal(f.session.status, 'running')
  current.status = 'idle'
  current.emit({ type: 'turn.end', turn: 8, reason: insufficientBalance }, { type: 'session.status', status: 'idle' })
  await settleIsolatedRecovery()
  assert.equal(f.panel.data().profileLabel, 'b')
  assert.equal(f.inputs.length, 1)
  assert.match(f.inputs[0][2], /自动续接/)
})

test('a live user item during initial history identifies the running turn without a new start', async t => {
  const f = await failoverFixture(t)
  await reopenRunning(f)
  const gate = Promise.withResolvers()
  f.state.onHistory = () => gate.promise
  const pendingHistory = f.session.history()
  const current = f.current()
  current.emit({ type: 'user.message', turn: 8, id: 'live-input', anchor: 'live-anchor', source: 'user' })
  f.state.onHistory = undefined
  f.state.history = [{ type: 'user.message', id: 'live-input', anchor: 'live-anchor', source: 'user' }]
  gate.resolve([
    { type: 'turn.start', turn: 7, userMessageId: 'stale-input' },
    { type: 'user.message', turn: 7, id: 'stale-input', source: 'user' },
  ])
  await pendingHistory
  current.status = 'idle'
  current.emit({ type: 'turn.end', turn: 8, reason: insufficientBalance }, { type: 'session.status', status: 'idle' })
  await settleIsolatedRecovery()
  assert.equal(f.panel.data().profileLabel, 'b')
  assert.equal(f.inputs.length, 1)
  assert.match(f.inputs[0][2], /自动续接/)
})

test('a terminal error arriving before initial history recovers once that running input is identified', async t => {
  const f = await failoverFixture(t)
  await reopenRunning(f)
  const gate = Promise.withResolvers()
  f.state.onHistory = () => gate.promise
  const pendingHistory = f.session.history()
  const current = f.current()
  current.status = 'idle'
  current.emit({ type: 'turn.end', turn: 7, reason: insufficientBalance }, { type: 'session.status', status: 'idle' })
  await tick()
  assert.equal(f.current(), current)
  assert.equal(f.inputs.length, 0)
  f.state.onHistory = undefined
  f.state.history = [{ type: 'user.message', id: 'running-input', source: 'user' }]
  gate.resolve([
    { type: 'turn.start', turn: 7, userMessageId: 'running-input' },
    { type: 'user.message', turn: 7, id: 'running-input', source: 'user' },
  ])
  await pendingHistory
  await settleIsolatedRecovery()
  assert.equal(f.panel.data().profileLabel, 'b')
  assert.equal(f.inputs.length, 1)
  assert.match(f.inputs[0][2], /自动续接/)
})

test('canceling while initial history is pending prevents deferred terminal recovery', async t => {
  const f = await failoverFixture(t)
  await reopenRunning(f)
  const gate = Promise.withResolvers()
  f.state.onHistory = () => gate.promise
  const pendingHistory = f.session.history()
  const current = f.current()
  current.status = 'idle'
  current.emit({ type: 'turn.end', turn: 7, reason: insufficientBalance }, { type: 'session.status', status: 'idle' })
  await f.session.cancel('user')
  gate.resolve([
    { type: 'turn.start', turn: 7, userMessageId: 'canceled-input' },
    { type: 'user.message', turn: 7, id: 'canceled-input', source: 'user' },
  ])
  await pendingHistory
  await settleIsolatedRecovery()
  assert.equal(f.current(), current)
  assert.equal(f.inputs.length, 0)
  assert.equal(f.session.status, 'idle')
})

test('a goal turn blocked by channel usage can recover without a user input item', async t => {
  const f = await failoverFixture(t)
  const current = f.current()
  current.emit({ type: 'goal.change', goal: { phase: 'active' } })
  current.status = 'running'
  current.emit({ type: 'turn.start', turn: 1, origin: 'system' })
  current.emit({ type: 'goal.change', goal: { phase: 'blocked', blockedReason: { code: 'usageLimited' } } })
  current.status = 'idle'
  current.emit({ type: 'turn.end', turn: 1, reason: insufficientBalance }, { type: 'session.status', status: 'idle' })
  await tick()
  assert.equal(f.panel.data().profileLabel, 'b')
  assert.equal(f.inputs.length, 1)
  assert.match(f.inputs[0][2], /自动续接/)
})

test('a goal token budget stops recovery even when the channel also reports a balance 403', async t => {
  const f = await failoverFixture(t)
  const current = f.current()
  current.emit({ type: 'goal.change', goal: { phase: 'active' } })
  current.status = 'running'
  current.emit({ type: 'turn.start', turn: 1, origin: 'system' })
  current.emit({ type: 'goal.change', goal: { phase: 'blocked', blockedReason: { code: 'budgetLimited' } } })
  current.status = 'idle'
  current.emit({ type: 'turn.end', turn: 1, reason: insufficientBalance }, { type: 'session.status', status: 'idle' })
  await tick()
  assert.equal(f.current(), current)
  assert.equal(f.inputs.length, 0)
})

test('automatic recovery resumes the failed thread once, with the same model and unchanged defaults', async t => {
  const f = await failoverFixture(t, ['a', 'a2', 'b', 'c'])
  const prefs = read(f.prefs)
  const original = f.provider()
  const before = f.row(f.other)
  const config = () => read(f.config).split('[model_providers.')[0]
  const defaults = config()
  f.panel.stop()
  await f.session.submit({ text: 'partially finished task', clientMessageId: 'input' })
  f.start()
  f.current().emit({ type: 'notice', level: 'warning', key: 'retry:foo' }, { type: 'tool.result', callId: 'done' })
  const failed = f.current()
  f.end()
  failed.emit({ type: 'turn.end', turn: 1, reason: { kind: 'error', category: 'rate-limit-exceeded' } })
  await tick()
  assert.notEqual(f.current().provider, original)
  assert.equal(f.row(f.id).model, 'two')
  assert.equal(f.row(f.id).model_provider, f.current().provider)
  assert.equal(f.inputs.length, 2)
  assert.equal(f.inputs[1][0], f.id)
  assert.match(f.inputs[1][2], /自动续接/)
  assert.doesNotMatch(f.inputs[1][2], /partially finished/)
  assert.equal(f.open(f.scope).data().profileLabel, 'b')
  assert.deepEqual(f.row(f.other), before)
  assert.equal(config(), defaults)
  assert.equal(read(f.prefs), prefs)
  assert.equal(f.provider(), original)
  assert.equal(f.events.filter(e => e.callId === 'done').length, 1)
  f.start()
  assert.equal(f.events.at(-1).source, 'injected')
  f.end({ kind: 'completed' })
  await tick()
  assert.equal(f.inputs.length, 2)
  assert.equal(f.session.status, 'idle')
})

test('a failed continuation advances to the next channel, then pauses the active goal once', async t => {
  const f = await failoverFixture(t)
  let pauses = 0
  const visited = []
  for (const channel of ['a', 'b', 'c']) {
    visited.push(f.current().provider)
    assert.equal(f.panel.data().profileLabel, channel)
    f.current().capabilities.goals = { pause: async () => { pauses++ } }
    f.current().emit({ type: 'goal.change', goal: { phase: 'active' } })
    f.start()
    f.end({ kind: 'error', message: 'unexpected status 503 Service Unavailable' })
    await tick()
  }
  assert.equal(new Set(visited).size, 3)
  assert.equal(f.inputs.length, 2)
  assert.equal(pauses, 1)
  assert.match(f.panel.data().profileLabel, /已暂停/)
  assert.equal(f.events.filter(e => e.text?.includes('任务已暂停')).length, 1)
  assert.equal(f.session.status, 'idle')
})

test('manual stop, context errors, child turns, tool errors and disabled recovery do not switch', async t => {
  const f = await failoverFixture(t)
  const original = f.current()
  f.start()
  original.emit({ type: 'turn.end', parentCallId: 'child', reason: { kind: 'error', message: 'HTTP 429' } })
  original.emit({ type: 'tool.result', isError: true, errorText: 'HTTP 503' })
  f.end({ kind: 'completed' })
  f.start()
  f.end({ kind: 'error', category: 'context-window-exceeded', message: 'status 502' })
  f.start()
  await f.session.cancel('user')
  f.end()
  await tick()
  f.panel.run('setFailover', { enabled: false })
  f.start()
  f.end()
  await tick()
  assert.equal(f.current(), original)
  assert.equal(f.inputs.length, 0)
})

test('a rejected resume rolls back before trying another channel, ambiguous sends stop', async t => {
  const f = await failoverFixture(t)
  f.state.wrongProvider = true
  f.state.onSubmit = async () => { throw new Error('unknown delivery') }
  f.start()
  f.end()
  await tick()
  assert.equal(f.inputs.length, 1)
  assert.match(f.panel.data().profileLabel, /暂停.*c/)
  assert.equal(f.current().provider, f.row(f.id).model_provider)
})

test('user input during automatic resume supersedes the synthetic followup', async t => {
  const f = await failoverFixture(t)
  const gate = Promise.withResolvers()
  f.state.onResume = () => gate.promise
  f.start()
  f.end()
  await tick()
  const send = f.session.submit({ text: 'new intent' })
  gate.resolve()
  await send
  assert.deepEqual(f.inputs, [[f.id, f.current().provider, 'new intent']])
})

test('unrelated history cannot authorize resuming the wrong task', async t => {
  const f = await failoverFixture(t)
  f.start()
  f.state.history = [{ type: 'user.message', id: 'earlier-task' }]
  f.end()
  await tick()
  assert.equal(f.inputs.length, 0)
  assert.match(f.events.at(-1).text, /原任务.*已暂停/)
  assert.equal(f.session.status, 'idle')
})

test('disabling recovery while a provider is opening prevents a followup', async t => {
  const f = await failoverFixture(t)
  const gate = Promise.withResolvers()
  f.state.onResume = () => gate.promise
  f.start()
  f.end()
  await tick()
  f.panel.run('setFailover', { enabled: false })
  gate.resolve()
  await tick()
  assert.equal(f.inputs.length, 0)
  assert.equal(f.session.status, 'idle')
})

test('a missing exact model pauses instead of using an alias, another key of the same channel or a stale default', async t => {
  const f = await failoverFixture(t, ['a', 'a2', 'b'])
  const file = path.join(path.dirname(f.config), 'providers/.models-cache.json')
  const cache = JSON.parse(read(file))
  cache.b.models = ['two-mini', 'Two', 'two-latest']
  fs.writeFileSync(file, JSON.stringify(cache))
  const original = f.current()
  f.start()
  f.end({ kind: 'error', category: 'response-stream-disconnected' })
  await tick()
  assert.equal(f.current(), original)
  assert.equal(f.inputs.length, 0)
  assert.match(f.events.at(-1).text, /没有其他可用的同模型渠道/)
  assert.match(f.panel.data().failoverStatus, /0 个备用渠道/)
})

test('a second incident starts a new chain after a successful continuation', async t => {
  const f = await failoverFixture(t, ['a', 'b'])
  f.start()
  f.end()
  await tick()
  f.start()
  f.end({ kind: 'completed' })
  await f.session.submit({ clientMessageId: 'another', text: 'a new request' })
  f.start()
  f.end({ kind: 'error', category: 'unauthorized' })
  await tick()
  assert.equal(f.panel.data().profileLabel, 'a')
  assert.equal(f.inputs.length, 3)
})

test('WebSocket import and current profile round-trip keep provider settings isolated', async t => {
  const { open, config, dir, parse } = await fixture(t)
  const p = open()
  const source = [
    'model="one"', 'model_provider="pirten"', '[model_providers.pirten]',
    'base_url="https://api.example.test/v1"', 'experimental_bearer_token="sample"',
    'wire_api="responses"', 'supports_websockets=true',
    '[model_providers.other]', 'supports_websockets=false',
  ].join('\n')
  p.run('parseToml', { pasteText: source })
  const id = p.data().id
  assert.equal(p.data().supportsWebsockets, true)
  await p.run('saveForm')
  await p.refresh()
  const current = () => parse(read(config))
  const provider = () => current().model_providers[current().model_provider]
  assert.equal(provider().wire_api, 'responses')
  assert.equal(provider().supports_websockets, true)
  assert.equal(current().features, undefined)
  assert.equal(parse(read(path.join(dir, id + '.toml'))).supports_websockets, true)
  p.run('loadActive')
  assert.equal(p.data().supportsWebsockets, true)
  assert.equal(p.data().apiKey, '')
  p.fields({ baseUrl: 'https://different.test/v1' })
  p.run('refresh')
  assert.equal(p.data().supportsWebsockets, false)
  p.run('loadActive')
  p.run('setDraftTransport', false)
  await p.run('saveForm')
  assert.equal(provider().supports_websockets, false)
  p.run('parseToml', { pasteText: source.replace('supports_websockets=true', 'supports_websockets=false') })
  assert.equal(p.data().supportsWebsockets, false)
  await p.refresh()
})

test('managing transport preserves hand-edited profiles and reuses separate providers even for the same model', async t => {
  const { open, dir, config, parse } = await fixture(t)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'a.toml')
  const original = '# keep\nbase_url="https://api.example.test/v1"\napi_key="sample"\ndefault_model="one"\n[custom]\nvalue=4\n'
  fs.writeFileSync(file, original)
  const p = open()
  const pick = () => p.run('pick', { profile: 'a', model: 'two' })
  const manage = () => p.run('manageProfile', { profile: 'a' })
  const toggle = () => {
    const { id, args } = p.data().profileList.find(r => r.action?.id === 'setProfileTransport').action
    p.run(id, args)
  }
  const doc = () => parse(read(config))
  await p.refresh()
  await pick()
  const first = doc().model_provider
  // v1.2 keys the model list by the exact contents of the profile file.
  fs.writeFileSync(path.join(dir, '.models-cache.json'), JSON.stringify({ a: {
    source: createHash('sha256').update(original).digest('hex'), models: ['two'], checkedAt: Date.now(),
  } }))
  for (const enabled of [true, false, true]) {
    manage()
    const before = read(config)
    toggle()
    assert.equal(read(config), before)
    assert.ok(read(file).includes(original))
    assert.equal(parse(read(file)).supports_websockets, enabled)
    await pick()
    assert.equal(doc().model_provider === first, !enabled)
    assert.equal(doc().model_providers[doc().model_provider].supports_websockets, enabled)
    assert.equal(Object.keys(doc().model_providers).length, 2)
  }
  manage()
  fs.appendFileSync(file, 'changed=true\n')
  toggle()
  assert.match(p.data().profileStatus, /失败/)
  assert.equal(parse(read(file)).supports_websockets, true)
})

test('automatic handoff applies the destination transport while keeping the original HTTP default', async t => {
  const f = await failoverFixture(t)
  f.panel.run('manageProfile', { profile: 'b' })
  f.panel.run('setProfileTransport', { profile: 'b', enabled: true })
  const first = f.provider()
  f.start()
  f.end({ kind: 'error', category: 'response-stream-disconnected' })
  await tick()
  const doc = f.parse(read(f.config))
  assert.equal(doc.model_provider, first)
  assert.equal(doc.model_providers[first].supports_websockets, false)
  assert.equal(doc.model_providers[f.current().provider].supports_websockets, true)
  assert.equal(f.row(f.id).model, 'two')
  assert.equal(f.inputs.length, 1)
})

test('an older profile respects a manually enabled WebSocket transport on the same connection', async t => {
  const { open, dir, config, parse } = await fixture(t)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'legacy.toml'), 'base_url="https://api.example.test/v1"\napi_key="test"\ndefault_model="one"\n')
  const p = open()
  await p.refresh()
  await p.run('pick', { profile: 'legacy', model: 'one' })
  fs.writeFileSync(config, read(config).replace('supports_websockets = false', 'supports_websockets = true'))
  await p.run('pick', { profile: 'legacy', model: 'two' })
  const doc = parse(read(config))
  assert.equal(doc.model_provider, 'dsh_switch')
  assert.equal(doc.model_providers.dsh_switch.supports_websockets, true)
  p.run('loadActive')
  assert.equal(p.data().supportsWebsockets, true)
})

test('same-model shortcut shows exact routes, guards stale selections and targets the current conversation', async t => {
  const f = await failoverFixture(t, ['a', 'a2', 'b', 'c'])
  const p = f.panel
  const toolbar = id => p.data().channelActions.find(button => button.action === id)
  assert.match(toolbar('showAlternatives').label, /2/)
  p.run('showAlternatives')
  assert.deepEqual(p.data().items.map(row => row.action.args.profile), ['b', 'c'])
  const choice = p.data().items[0].action.args
  const original = f.provider()
  await f.session.capabilities.models.set({ model: 'one' })
  assert.match(await f.act('pick', choice), /已变化/)
  assert.equal(f.provider(), original)
  assert.equal(f.row(f.id).model_provider, original)
  assert.ok(toolbar('hideAlternatives'))
  const fresh = p.data().items[0].action.args
  assert.equal(fresh.model, 'one')
  assert.match(await f.act('pick', fresh), /已切到/)
  assert.equal(f.row(f.id).model, 'one')
  assert.equal(p.data().profileLabel, 'b')
  assert.ok(toolbar('showAlternatives'))
})

test('balance lookups are manual, scoped to their panel, refreshable, and do not change model settings', async t => {
  let calls = 0
  const f = await fixture(t, async (url, opts) => {
    if (url.endsWith('/models')) return response(['one'])
    calls++
    if (opts.headers.Authorization === 'Bearer other') return new Response('upstream', { status: 503 })
    return Response.json({ balance: 17 + calls, unit: 'USD', planName: 'private-plan' })
  })
  const p = f.open()
  p.fill('mine')
  await p.run('saveForm')
  p.fill('other')
  await p.run('saveOnly')
  await p.refresh()
  const other = f.open('other')
  const before = read(f.config)
  assert.equal(calls, 0)
  const list = panel => JSON.stringify(panel.data().profileList)
  const check = p.run('checkAllBalances')
  assert.ok(check.pending)
  await check.result()
  assert.equal(calls, 2)
  assert.match(list(p), /账户余额 \$18.00 · \d\d:\d\d/)
  assert.match(list(p), /HTTP 503/)
  assert.doesNotMatch(list(p), /private-plan|upstream/)
  assert.doesNotMatch(list(other), /账户余额|503/)
  assert.match(p.data().profileStatus, /1 个未查到/)
  p.run('manageProfile', { profile: 'mine' })
  const { action } = p.data().profileList.find(row => row.title === '刷新余额')
  await p.run(action.id, action.args).result()
  assert.equal(calls, 3)
  assert.match(list(p), /账户余额 \$20.00/)
  assert.equal(read(f.config), before)
  assert.doesNotMatch(JSON.stringify(f.cache()), /账户余额|private-plan/)
  p.stop()
  assert.doesNotMatch(list(f.open()), /账户余额|503/)
})

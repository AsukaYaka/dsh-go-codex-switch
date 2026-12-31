import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setImmediate as tick } from 'node:timers/promises'

const read = file => fs.readFileSync(file, 'utf8')
const response = ids => Response.json({ data: ids.map(id => ({ id })) })

async function fixture(t, fetch = async () => response(['one', 'two'])) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'switch-test-'))
  const prev = { HOME: process.env.HOME, PATH: process.env.PATH }
  process.env.HOME = home
  process.env.PATH = home
  const stops = []
  t.after(() => {
    for (const stop of stops) stop()
    Object.assign(process.env, prev)
    fs.rmSync(home, { recursive: true, force: true })
  })
  t.mock.method(process, 'kill', () => true)
  t.mock.method(globalThis, 'fetch', fetch)
  const plugin = await import('../lib/index.js?' + path.basename(home))
  const dir = path.join(home, '.codex/providers')
  const config = path.join(home, '.codex/config.toml')
  const channels = path.join(home, '.dsh/dsh-go/agents/backends/codex/channels.json')
  fs.mkdirSync(path.dirname(channels), { recursive: true })
  fs.writeFileSync(channels, '{"channels":[{"id":"keep"}]}')
  const cache = () => JSON.parse(read(path.join(dir, '.models-cache.json')))
  let panel
  const ctx = {
    inject: (_, fn) => fn(ctx),
    dshGo: { panel: (_, def) => { panel = def }, strip() {}, on() {} },
  }
  plugin.apply(ctx)
  function open(sessionId = 'first') {
    const scope = { sessionId }
    let data
    const stop = panel.data(scope, value => { data = value })
    stops.push(stop)
    const run = (action, value) => panel.actions[action](scope, { action, value })
    const fields = values => {
      for (const [key, value] of Object.entries(values)) run('field_' + key, value)
    }
    const fill = (id, apiKey = id) => fields({ id, apiKey, baseUrl: 'https://api.example.test/v1', defaultModel: 'one' })
    return { run, fill, fields, stop, data: () => data, refresh: () => run('refreshModels').result() }
  }
  return { dir, config, cache, channels, open, parse: plugin.parseTomlSubset }
}

test('first run, context validation, clear through a refresh, preserve nested settings', async t => {
  const { config, open, parse } = await fixture(t)
  const { run, fields, data } = open()
  fields({ ctxWindowText: '0' })
  assert.match(run('saveContext')[0].toast, /整数/)
  fields({ ctxWindowText: '256', compactLimitText: '300' })
  assert.match(run('saveContext')[0].toast, /不能超过/)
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
  run('saveForm')
  await refresh()
  run('pick', { profile: 'a', model: 'two' })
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
  assert.ok(!text.includes('stale'))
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
  for (let i = 1; i <= 7; i++) { fill('key' + i); run('saveOnly') }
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
  run('saveOnly')
  fill('same', 'new')
  fields({ defaultModel: 'changed' })
  run('saveForm')
  pending[1](response(['changed']))
  await tick()
  pending[0](response(['old']))
  await tick()
  assert.equal(parse(read(config)).model, 'changed')
  assert.deepEqual(cache().same.models, ['changed'])
  fields({ defaultModel: 'manual' })
  run('saveForm')
  assert.equal(parse(read(config)).model, 'manual')
  run('requestDelete', { profile: 'same' })
  run('doDelete', { profile: 'same' })
  pending[2](response(['late']))
  await tick()
  assert.ok(!cache().same)
  assert.equal(data().deleteList.some(row => row.action), false)
  assert.equal(data().profileCount, '本机档位 · 0')
})

test('paste, load active and reimport preserve custom headers and isolate keys and sessions', async t => {
  let request
  const { open, dir, config, parse } = await fixture(t, async (url, options) => {
    request = { url, ...options }
    return response(['one'])
  })
  const { run, data, refresh, fields } = open()
  const other = open('other')
  const src = 'model="one"\n[model_providers.a]\nbase_url="https://api.example.test/v1"\n'
  const paste = text => { fields({ pasteText: text }); run('parseToml') }
  paste(src + 'experimental_bearer_token="first"\nhttp_headers={ "X-Test"="abc", "User-Agent"="old", originator="old" }')
  run('saveForm')
  await refresh()
  assert.equal(request.url, 'https://api.example.test/v1/models')
  assert.equal(request.headers['X-Test'], 'abc')
  assert.equal(request.redirect, 'error')
  assert.equal(parse(read(config)).model_providers.OpenAI.http_headers['X-Test'], 'abc')
  assert.equal((read(config).match(/User-Agent/g) || []).length, 1)
  run('loadActive')
  assert.equal(data().modelsText, '')
  assert.equal(other.data().apiKey, '')
  paste(src + 'experimental_bearer_token="second"')
  assert.equal(data().id, 'example-test-2')
  run('saveOnly')
  await refresh()
  const active = data().items.filter(item => item.trailing === '当前')
  assert.equal(active.length, 1)
  assert.equal(active[0].action.args.profile, 'example-test')
  assert.deepEqual(parse(read(path.join(dir, 'example-test.toml'))).models, [])
  paste(src + 'env_key="MISSING"')
  assert.equal(data().apiKey, '')
  assert.match(run('saveOnly')[0].toast, /API Key/)
})

test('API errors retain last good models, respect backoff, and do not persist response bodies', async t => {
  let calls = 0
  const { open, cache } = await fixture(t, async () => ++calls === 1
    ? Response.json({ models: [{ slug: 'one' }, 'one', 'tts', { id: 'two' }] })
    : new Response('private response', { status: 403 }))
  const p = open()
  p.fill('a')
  p.run('saveOnly')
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
  run('saveOnly')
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
  const { run, fill, refresh } = open()
  fill('a')
  run('saveOnly')
  run('requestDelete', { profile: 'a' })
  fill('a', 'replacement')
  run('saveOnly')
  assert.match(run('doDelete', { profile: 'a' })[0].toast, /失效/)
  await refresh()
  assert.ok(fs.existsSync(path.join(dir, 'a.toml')))
})

test('unknown inline layout leaves existing config intact and reports a partial save', async t => {
  const { open, config, dir } = await fixture(t)
  fs.mkdirSync(path.dirname(config))
  const before = 'model_providers = { other = { name = "keep" } }\n'
  fs.writeFileSync(config, before)
  const { run, fill, refresh } = open()
  fill('a')
  assert.match(run('saveForm')[0].toast, /档位已保存，切换失败/)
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
  const { run, fields, data, refresh } = open()
  fields({ pasteText: 'model = "stale"' })
  run('parseToml', { pasteText: 'model="one"\n[model_providers.demo]\nbase_url="https://example.test"\nexperimental_bearer_token="sample"\nhttp_headers={"X-Custom"="example"}' })
  assert.equal(data().defaultModel, 'one')
  fields({ baseUrl: 'https://other.test/v1/' })
  run('saveOnly')
  await refresh()
  assert.ok(!request.headers['X-Custom'])
  run('parseToml', { pasteText: 'model = "incomplete' })
  assert.equal(data().apiKey, '')
})

test('search combines terms across group and model, resets pagination and leaves other sessions intact', async t => {
  const ids = Array.from({ length: 15 }, (_, i) => 'model-' + i)
  const { open } = await fixture(t, async () => response(ids))
  const p = open()
  p.fill('a')
  p.fields({ label: 'My Team', channel: '上海' })
  p.run('saveOnly')
  await p.refresh()
  const other = open('other')
  p.run('changePage', { key: 'models', index: 1 })
  const [{ patch }] = p.run('field_query', { value: '上海  TEAM Model-13' })
  assert.equal(patch.resultLabel, '1 个匹配结果')
  assert.deepEqual(patch.items[1].action.args, { profile: 'a', model: 'model-13' })
  assert.deepEqual(Object.keys(patch).sort(), ['items', 'resultLabel'])
  const empty = p.run('field_query', 'no-match')[0].patch
  assert.equal(empty.items[0].action, 'clearSearch')
  assert.equal(other.data().query, '')
  p.run('clearSearch')
  assert.equal(p.data().query, '')
  assert.ok(p.data().items.some(i => i.title === '下一页'))
  assert.ok(!p.data().items.some(i => i.title === '上一页'))
})

test('model groups distinguish duplicate labels without exposing key hints or delete actions', async t => {
  const { open } = await fixture(t)
  const { fill, fields, run, refresh, data } = open()
  for (const id of ['first', 'second']) {
    fill(id, 'long-sample-value-' + id)
    fields({ label: 'Work', channel: 'Team' })
    run('saveOnly')
  }
  await refresh()
  assert.deepEqual(data().items.filter(row => row.icon === 'cloud').map(row => row.title), ['Team · Work · first', 'Team · Work · second'])
  assert.ok(!JSON.stringify(data().items).includes('long-s'))
  assert.ok(!JSON.stringify(data().items).includes('Delete'))
  assert.equal(data().deleteList[0].action.id, 'requestDelete')
  run('requestDelete', { profile: 'first' })
  assert.equal(data().deleteList[0].action, 'cancelDelete')
  assert.equal(data().deleteList[1].action.id, 'doDelete')
  run('cancelDelete')
  assert.equal(data().deleteList.length, 2)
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
    run('saveOnly')
  }
  const note = await refresh()
  assert.ok(!JSON.stringify(note).includes(legacy))
  const before = read(path.join(dir, 'second.toml'))
  const effects = run('pick', { profile: 'second', model: 'gpt-6.3-astra' })
  assert.match(effects[0].toast, /渠道乙/)
  assert.equal(data().modelTitle, 'gpt-6.3-astra')
  assert.equal(data().profileLabel, '渠道乙')
  assert.equal(data().items.find(x => x.icon === 'cloud').title, '渠道乙')
  assert.equal(data().items.find(x => x.icon === 'warning').title, '渠道甲')
  assert.deepEqual(data().deleteList.map(i => i.title).sort(), ['渠道乙', '渠道甲'].sort())
  assert.ok(data().deleteList.every(i => !i.subtitle.includes(i.title)))
  assert.equal(run('field_query', '6.1-sol')[0].patch.items.filter(i => i.action?.id === 'pick').length, 1)
  run('requestDelete', { profile: 'second' })
  assert.ok(data().deleteList.some(row => row.title === '保留「渠道乙」'))
  assert.equal(read(path.join(dir, 'second.toml')), before)
})

test('shared channels keep aliases or stable IDs even while filtering, then simplify after removal', async t => {
  const { open } = await fixture(t)
  const { fill, fields, run, data, refresh } = open()
  fill('main')
  fields({ channel: 'Team', label: 'OpenAI·6.1-sol' })
  run('saveForm')
  fill('other')
  fields({ channel: 'Team', label: '测试' })
  run('saveOnly')
  await refresh()
  assert.equal(data().profileLabel, 'Team · main')
  assert.equal(run('field_query', '测试')[0].patch.items[0].title, 'Team · 测试')
  run('requestDelete', { profile: 'other' })
  run('doDelete', { profile: 'other' })
  assert.equal(data().profileLabel, 'Team')
  assert.equal(data().deleteList[0].title, 'Team')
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
  p.run('saveForm')
  await p.refresh()
  p.run('loadActive')
  p.fields({ note: 'edited' })
  p.run('saveOnly')
  await p.refresh()
  const file = path.join(dir, 'work.toml')
  assert.deepEqual(parse(read(file)).models, ['one', 'two'])
  assert.ok(p.data().items.some(row => row.title === 'two'))
  p.fields({ modelsText: '' })
  p.run('saveOnly')
  await p.refresh()
  assert.deepEqual(parse(read(file)).models, [])
})

test('round-trip: load active honors the exact profile ID even when endpoint and key are shared', async t => {
  const { open, dir, parse } = await fixture(t)
  const p = open()
  for (const id of ['alpha', 'beta']) {
    p.fill(id, 'same')
    p.fields({ note: id, channel: id })
    p.run('saveForm')
  }
  await p.refresh()
  p.run('loadActive')
  assert.equal(p.data().id, 'beta')
  p.fields({ note: 'edited beta' })
  p.run('saveOnly')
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
  p.run('pick', { profile: 'team', model: 'two' })
  assert.equal(parse(read(config)).model_providers.OpenAI.base_url, 'https://api.example.test/v1')
  assert.equal(p.data().profileLabel, '工作')
  assert.equal(p.data().items.find(i => i.trailing === '当前')?.title, 'two')
  p.run('loadActive')
  assert.equal(p.data().id, 'team')
})

test('round-trip: a local env_key config is recognized as active without rewriting it', async t => {
  const { open, config } = await fixture(t)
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
  p.run('saveOnly')
  await p.refresh()
  const source = [
    'model="one"', 'model_provider="demo"', '[model_providers.demo]',
    'base_url="https://api.example.test/v1"', 'env_key="' + envName + '"',
  ].join('\n')
  fs.writeFileSync(config, source)
  p.run('refresh')
  assert.equal(p.data().profileLabel, '工作')
  assert.equal(p.data().items.find(i => i.trailing === '当前')?.title, 'one')
  p.run('pick', { profile: 'team', model: 'one' })
  assert.equal(read(config), source)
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
  assert.match(p.run('saveContext')[0].toast, /已设为/)
  assert.equal(parse(read(config)).model_auto_compact_token_limit, 230000)
  assert.equal(parse('label = "230_000"').label, '230_000')
})

test('round-trip: open sessions see each other’s saved models without sharing form drafts', async t => {
  const { open } = await fixture(t)
  const a = open('a')
  const b = open('b')
  b.fields({ id: 'draft', ctxWindowText: '100000', query: 'two' })
  a.fill('work')
  a.run('saveForm')
  await a.refresh()
  assert.equal(b.data().profileCount, '本机档位 · 1')
  assert.equal(b.data().modelTitle, 'one')
  assert.equal(b.data().items[1].title, 'two')
  a.run('pick', { profile: 'work', model: 'two' })
  assert.equal(b.data().modelTitle, 'two')
  a.run('presetContext', { window: '400000', compact: '350000' })
  a.run('saveContext')
  assert.equal(b.data().contextLabel, '400K 上下文')
  assert.equal(b.data().ctxWindowText, '100000')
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
    p.run('saveForm')
  }
  await p.refresh()
  const unmarked = read(config).replace(/^# current_profile: beta\n/, '')
  fs.writeFileSync(config, unmarked)
  p.run('loadActive')
  assert.ok(!['alpha', 'beta'].includes(p.data().id))
  assert.equal(p.data().items.filter(i => i.trailing === '当前').length, 0)
  p.run('pick', { profile: 'beta', model: 'one' })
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
    p.run('saveOnly')
    await p.refresh()
    const before = 'model = "old"\n[features]\ngoals = false\n'
    const prefs = path.join(path.dirname(channels), 'prefs.json')
    fs.writeFileSync(config, before)
    fs.writeFileSync(prefs, '{"model":"old","keep":true}')
    const { readdirSync, readFileSync, writeFileSync, renameSync } = fs
    t.mock.method(fs, 'readdirSync', (dir, ...rest) =>
      dir === '/proc' ? ['987654'] : readdirSync(dir, ...rest))
    t.mock.method(fs, 'readFileSync', (file, ...rest) =>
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
    const pick = () => p.run('pick', { profile: 'team', model: 'two' })[0].toast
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
    assert.match(pick(), stage.endsWith('rename') ? /EIO/ : /ENOSPC/)
    assert.equal(read(config), before)
    assert.equal(read(prefs), '{"model":"old","keep":true}')
    assert.equal(process.kill.mock.callCount(), 0)
    const completed = stage === 'config rename' ? 1 : 0
    checkFiles(completed)
    write.mock.restore()
    rename.mock.restore()
    assert.match(pick(), /已切到/)
    assert.equal(parse(read(config)).model, 'two')
    assert.deepEqual(JSON.parse(read(prefs)), { model: 'two', keep: true })
    assert.deepEqual(process.kill.mock.calls.map(c => c.arguments), [[987654, 'SIGTERM']])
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
  p.run('saveOnly')
  await p.refresh()
  assert.equal(read(broken), original)
  assert.ok(fs.existsSync(path.join(dir, 'example-test-2.toml')))
})

test('editing a note after switching models preserves the saved profile default and manual list', async t => {
  const { open, dir, config, parse } = await fixture(t)
  const p = open()
  p.fill('team')
  p.fields({ modelsText: 'one, fallback' })
  p.run('saveForm')
  await p.refresh()
  p.run('pick', { profile: 'team', model: 'two' })
  p.run('loadActive')
  assert.equal(p.data().modelTitle, 'two')
  assert.equal(p.data().defaultModel, 'one')
  assert.equal(p.data().note, '')
  p.fields({ note: 'new note' })
  p.run('saveOnly')
  await p.refresh()
  const profile = parse(read(path.join(dir, 'team.toml')))
  assert.equal(profile.note, 'new note')
  assert.equal(profile.default_model, 'one')
  assert.deepEqual(profile.models, ['one', 'fallback'])
  assert.equal(parse(read(config)).model, 'two')
  p.fields({ defaultModel: 'fallback' })
  p.run('saveForm')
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
    b.run('saveOnly')
    await b.refresh()
    assert.match(a.run('saveForm')[0].toast, /已变化/)
    assert.equal(parse(read(file)).note, note)
    assert.equal(process.kill.mock.callCount(), 0)
  }
  b.fields({ note: 'third' })
  b.run('saveOnly')
  await b.refresh()
  assert.equal(parse(read(file)).note, 'third')
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { modelResults } from '../lib/ui.js'

const profile = (id, channel, models, extra = {}) => ({
  id, channel, label: id, displayName: channel + ' · ' + id,
  models, current: '', active: false, keyHint: 'private-key-hint', ...extra,
})
const state = groups => new Map(groups.map(group => [group.channel, { collapsed: false, page: 0, searchPage: 0 }]))
const picks = result => result.items.filter(item => item.action?.id === 'pick')
const headers = result => result.items.filter(item => item.action?.id === 'toggleChannel')
const navigation = result => result.items.filter(item => item.action?.id === 'changeChannelPage')

test('one channel header folds all of its keys while preserving each model target', () => {
  const groups = [
    profile('first', 'Team', ['shared', 'one']),
    profile('second', 'Team', ['shared', 'two']),
    profile('third', 'Other', ['three']),
  ]
  const channels = state(groups)
  let result = modelResults(groups, '', channels, false)
  assert.deepEqual(headers(result).map(item => item.action.args.channel), ['Team', 'Other'])
  assert.deepEqual(picks(result).map(item => item.action.args), [
    { profile: 'first', model: 'shared' }, { profile: 'first', model: 'one' },
    { profile: 'second', model: 'shared' }, { profile: 'second', model: 'two' },
    { profile: 'third', model: 'three' },
  ])
  assert.ok(result.items.some(item => item.title === 'Team · first'))
  assert.ok(result.items.some(item => item.title === 'Team · second'))
  assert.ok(!JSON.stringify(result).includes('private-key-hint'))

  channels.get('Team').collapsed = true
  result = modelResults(groups, '', channels, false)
  assert.equal(headers(result).length, 2)
  assert.deepEqual(picks(result).map(item => item.action.args.profile), ['third'])
  assert.ok(!result.items.some(item => item.title === 'Team · first'))
  assert.ok(!result.items.some(item => item.title === 'Team · second'))
})

test('each channel paginates independently and every channel stays reachable', () => {
  const models = Array.from({ length: 15 }, (_, index) => 'model-' + index)
  const groups = [profile('a', 'Alpha', models), profile('b', 'Beta', models)]
  const channels = state(groups)
  let result = modelResults(groups, '', channels, false)
  assert.equal(headers(result).length, 2)
  assert.equal(picks(result).filter(item => item.action.args.profile === 'a').length, 12)
  assert.equal(picks(result).filter(item => item.action.args.profile === 'b').length, 12)
  assert.deepEqual(navigation(result).map(item => item.action.args), [
    { channel: 'Alpha', index: 1 }, { channel: 'Beta', index: 1 },
  ])

  channels.get('Alpha').page = 1
  result = modelResults(groups, '', channels, false)
  assert.equal(headers(result).length, 2)
  assert.deepEqual(picks(result).filter(item => item.action.args.profile === 'a').map(item => item.title), models.slice(12))
  assert.deepEqual(picks(result).filter(item => item.action.args.profile === 'b').map(item => item.title), models.slice(0, 12))
  assert.equal(channels.get('Beta').page, 0)

  channels.get('Alpha').collapsed = true
  result = modelResults(groups, '', channels, false)
  assert.equal(headers(result).length, 2)
  assert.equal(navigation(result).filter(item => item.action.args.channel === 'Alpha').length, 0)
  assert.deepEqual(picks(result).map(item => item.action.args.profile), Array(12).fill('b'))
})

test('search reveals collapsed matches and clearing it restores browsing state', () => {
  const models = Array.from({ length: 15 }, (_, index) => 'model-' + index)
  const groups = [profile('main', 'Team', models), profile('other', 'Other', ['unrelated'])]
  const channels = state(groups)
  Object.assign(channels.get('Team'), { collapsed: true, page: 1 })
  const before = structuredClone([...channels])
  let result = modelResults(groups, 'Team model-14', channels, false)
  assert.equal(result.resultLabel, '1 个匹配结果')
  assert.deepEqual(picks(result).map(item => item.action.args), [{ profile: 'main', model: 'model-14' }])
  assert.equal(headers(result).length, 0)
  assert.ok(result.channelActions.some(item => item.action === 'clearSearch'))
  assert.ok(!result.channelActions.some(item => item.action?.id === 'setChannelsCollapsed'))
  assert.deepEqual([...channels], before)

  result = modelResults(groups, '', channels, false)
  assert.deepEqual(picks(result).map(item => item.action.args.profile), ['other'])
  assert.equal(channels.get('Team').page, 1)
  assert.equal(channels.get('Team').collapsed, true)

  channels.get('Team').collapsed = false
  result = modelResults(groups, '', channels, false)
  assert.deepEqual(picks(result).filter(item => item.action.args.profile === 'main').map(item => item.title), models.slice(12))
})

test('search pagination does not overwrite a channel browsing page', () => {
  const models = Array.from({ length: 30 }, (_, index) => 'model-' + index)
  const groups = [profile('main', 'Team', models)]
  const channels = state(groups)
  Object.assign(channels.get('Team'), { page: 2, searchPage: 1 })
  const result = modelResults(groups, 'Team', channels, false)
  assert.deepEqual(picks(result).map(item => item.title), models.slice(12, 24))
  assert.equal(channels.get('Team').page, 2)
  assert.equal(channels.get('Team').searchPage, 1)
  assert.equal(navigation(result).length, 2)
  assert.deepEqual(picks(modelResults(groups, '', channels, false)).map(item => item.title), models.slice(24))
})

test('different full channel names stay independent when their displayed prefixes match', () => {
  const prefix = 'long-channel-'.repeat(4)
  const first = prefix + 'first'
  const second = prefix + 'second'
  const groups = [profile('a', first, ['one']), profile('b', second, ['two'])]
  const channels = state(groups)
  channels.get(first).collapsed = true
  const result = modelResults(groups, '', channels, false)
  assert.deepEqual(headers(result).map(item => item.action.args.channel), [first, second])
  assert.deepEqual(picks(result).map(item => item.action.args), [{ profile: 'b', model: 'two' }])
  assert.equal(channels.get(second).collapsed, false)
})

test('a collapsed channel still identifies the active channel, errors and total model count', () => {
  const groups = [
    profile('main', 'Team', ['one', 'two'], { active: true, current: 'two' }),
    profile('fallback', 'Team', ['three'], { error: 'HTTP 503', cached: true }),
  ]
  const channels = state(groups)
  channels.get('Team').collapsed = true
  const result = modelResults(groups, '', channels, true)
  assert.equal(picks(result).length, 0)
  assert.equal(headers(result).length, 1)
  const text = JSON.stringify(headers(result)[0])
  assert.match(text, /当前/)
  assert.match(text, /HTTP 503/)
  assert.match(text, /3/)
  assert.match(result.resultLabel, /3/)
  assert.match(result.resultLabel, /刷新中/)
  assert.ok(!JSON.stringify(result).includes('private-key-hint'))
})

test('empty channel failures keep an expandable header and never masquerade as no profiles', () => {
  const groups = [profile('empty', 'Unavailable', [], { error: 'HTTP 403', cached: false })]
  const channels = state(groups)
  channels.get('Unavailable').collapsed = true
  const result = modelResults(groups, '', channels, false)
  assert.equal(headers(result).length, 1)
  assert.match(JSON.stringify(headers(result)[0]), /HTTP 403/)
  assert.equal(picks(result).length, 0)
  assert.ok(!JSON.stringify(result).includes('尚未添加档位'))
})

test('many expanded channels stay within the native 50-row limit and remain reachable', () => {
  const models = Array.from({ length: 15 }, (_, index) => 'model-' + index)
  const groups = Array.from({ length: 20 }, (_, index) => profile('key-' + index, 'Channel-' + index, models))
  const channels = state(groups)
  const channelPages = { page: 0, searchPage: 0 }
  const seen = []
  for (let iteration = 0; iteration < groups.length; iteration++) {
    const result = modelResults(groups, '', channels, false, channelPages)
    assert.ok(result.items.length <= 50, 'a native list must never truncate a channel')
    seen.push(...headers(result).map(item => item.action.args.channel))
    for (const item of headers(result)) {
      const group = groups.find(group => group.channel === item.action.args.channel)
      assert.equal(picks(result).filter(item => item.action.args.profile === group.id).length, 12)
    }
    const next = result.items.find(item => item.action?.id === 'changeChannelListPage' && item.action.args.index > channelPages.page)
    if (!next) break
    channelPages.page = next.action.args.index
  }
  assert.deepEqual(seen, groups.map(group => group.channel))
})

test('many collapsed and multi-key channels retain all headers across outer pages', () => {
  const groups = Array.from({ length: 120 }, (_, index) => [
    profile('key-' + index + '-a', 'Channel-' + index, ['one']),
    profile('key-' + index + '-b', 'Channel-' + index, ['two']),
  ]).flat()
  const channels = state(groups)
  for (const value of channels.values()) value.collapsed = true
  const channelPages = { page: 0, searchPage: 0 }
  const seen = []
  for (let iteration = 0; iteration < channels.size; iteration++) {
    const result = modelResults(groups, '', channels, false, channelPages)
    assert.ok(result.items.length <= 50)
    assert.equal(picks(result).length, 0)
    seen.push(...headers(result).map(item => item.action.args.channel))
    const next = result.items.find(item => item.action?.id === 'changeChannelListPage' && item.action.args.index > channelPages.page)
    if (!next) break
    channelPages.page = next.action.args.index
  }
  assert.deepEqual(seen, [...channels.keys()])
})

test('outer search pagination leaves the selected browsing channel page unchanged', () => {
  const groups = Array.from({ length: 60 }, (_, index) => profile('key-' + index, 'Channel-' + index, ['needle']))
  const channels = state(groups)
  const channelPages = { page: 2, searchPage: 1 }
  const before = modelResults(groups, '', channels, false, channelPages)
  const searched = modelResults(groups, 'needle', channels, false, channelPages)
  assert.ok(searched.items.length <= 50)
  assert.equal(channelPages.page, 2)
  assert.equal(channelPages.searchPage, 1)
  assert.notDeepEqual(picks(searched), picks(before))
  assert.deepEqual(modelResults(groups, '', channels, false, channelPages), before)
})

test('changing a channel model page keeps that channel visible after outer pages repack', () => {
  const models = Array.from({ length: 15 }, (_, index) => 'model-' + index)
  const groups = [...'ABCDEFG'].map(channel => profile(channel, channel, models))
  const channels = state(groups)
  const channelPages = { page: 1, searchPage: 0 }
  let result = modelResults(groups, '', channels, false, channelPages)
  assert.deepEqual(headers(result).map(item => item.title), ['D', 'E', 'F'])

  channels.get('D').page = 1
  channelPages.anchor = 'D'
  result = modelResults(groups, '', channels, false, channelPages)
  assert.equal(channelPages.page, 0)
  assert.ok(headers(result).some(item => item.title === 'D'))
  assert.deepEqual(picks(result).filter(item => item.action.args.profile === 'D').map(item => item.title), models.slice(12))
  assert.ok(!Object.hasOwn(channelPages, 'anchor'))

  channels.get('D').page = 0
  channelPages.anchor = 'D'
  result = modelResults(groups, '', channels, false, channelPages)
  assert.equal(channelPages.page, 1)
  assert.deepEqual(headers(result).map(item => item.title), ['D', 'E', 'F'])
  assert.equal(picks(result).filter(item => item.action.args.profile === 'D').length, 12)
})

test('search model pagination anchors the target without changing browsing state', () => {
  const models = Array.from({ length: 15 }, (_, index) => 'model-' + index)
  const groups = [...'ABCDEFG'].map(channel => profile(channel, channel, models))
  const channels = state(groups)
  const channelPages = { page: 2, searchPage: 1 }
  channels.get('D').collapsed = true
  let result = modelResults(groups, 'model', channels, false, channelPages)
  assert.ok(picks(result).some(item => item.action.args.profile === 'D'))

  channels.get('D').searchPage = 1
  channelPages.anchor = 'D'
  result = modelResults(groups, 'model', channels, false, channelPages)
  assert.equal(channelPages.searchPage, 0)
  assert.equal(channelPages.page, 2)
  assert.equal(channels.get('D').page, 0)
  assert.equal(channels.get('D').collapsed, true)
  assert.deepEqual(picks(result).filter(item => item.action.args.profile === 'D').map(item => item.title), models.slice(12))
  assert.ok(!Object.hasOwn(channelPages, 'anchor'))
})

test('collapsing and reopening a later channel keeps its header reachable after repacking', () => {
  const models = Array.from({ length: 15 }, (_, index) => 'model-' + index)
  const groups = [...'ABCDEFG'].map(channel => profile(channel, channel, models))
  const channels = state(groups)
  const channelPages = { page: 1, searchPage: 0 }
  assert.ok(headers(modelResults(groups, '', channels, false, channelPages)).some(item => item.title === 'D'))

  channels.get('D').collapsed = true
  channelPages.anchor = 'D'
  let result = modelResults(groups, '', channels, false, channelPages)
  assert.equal(channelPages.page, 0)
  assert.ok(headers(result).some(item => item.title === 'D'))
  assert.ok(!picks(result).some(item => item.action.args.profile === 'D'))

  channels.get('D').collapsed = false
  channelPages.anchor = 'D'
  result = modelResults(groups, '', channels, false, channelPages)
  assert.equal(channelPages.page, 1)
  assert.ok(headers(result).some(item => item.title === 'D'))
  assert.equal(picks(result).filter(item => item.action.args.profile === 'D').length, 12)
  assert.ok(result.items.length <= 50)
})

test('search across channels stays within the native patch budget with long model IDs', () => {
  const models = Array.from({ length: 12 }, (_, index) => '模型'.repeat(76) + index)
  const groups = ['A', 'B', 'C'].map(channel => profile(channel, channel, models))
  const channels = new Map()
  const pages = { page: 0, searchPage: 0 }
  const seen = []
  for (let page = 0; page < groups.length; page++) {
    const result = modelResults(groups, '模型', channels, false, pages)
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16384)
    seen.push(...picks(result).map(item => item.action.args))
    const next = result.items.find(item => item.title === '下一组渠道')
    if (!next) break
    pages.searchPage = next.action.args.index
  }
  assert.deepEqual(seen, groups.flatMap(group => models.map(model => ({ profile: group.id, model }))))
})

test('an oversized channel can be paged without losing a profile or shortening a model ID', () => {
  const name = '渠道'.repeat(12)
  const model = '模型'.repeat(80)
  const groups = Array.from({ length: 12 }, (_, index) => profile('p' + index, name, [model], {
    displayName: name + ' · ' + '名'.repeat(40) + ' · p' + index, error: 'HTTP 429', cached: true,
  }))
  const channels = new Map()
  const seen = []
  for (let page = 0; page < groups.length; page++) {
    const result = modelResults(groups, '模型', channels, false)
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 16384)
    seen.push(...picks(result).map(item => item.action.args))
    const next = result.items.find(item => item.title === '下一页')
    if (!next) break
    channels.get(name).searchPage = next.action.args.index
  }
  assert.deepEqual(seen, groups.map(group => ({ profile: group.id, model })))
})

test('opening a long menu shows channels only, then puts the active model first without changing the cache', () => {
  const models = Array.from({ length: 28 }, (_, i) => 'm-' + i)
  const groups = [profile('a', 'A', ['m-0']), profile('b', 'B', models, { active: true, current: 'm-20' })]
  const channels = new Map()
  const overview = modelResults(groups, '', channels, false)
  assert.deepEqual(overview.items.map(row => row.title), ['B', 'A'])
  assert.match(overview.items[0].trailing, /当前.*28/)
  channels.get('B').collapsed = false
  const expanded = modelResults(groups, '', channels, false)
  assert.equal(picks(expanded)[0].title, 'm-20')
  assert.equal(picks(expanded)[0].trailing, '当前')
  assert.equal(models[0], 'm-0')
  channels.get('B').page = 1
  const second = modelResults(groups, '', channels, false)
  assert.ok(!picks(second).some(row => row.title === 'm-20'))
})

test('same-model options paginate in recovery order without losing the original expanded channel page', () => {
  const models = Array.from({ length: 25 }, (_, i) => 'm-' + i)
  const groups = [profile('main', 'Main', models, { active: true, current: 'm-17' }),
    ...Array.from({ length: 10 }, (_, i) => profile('alt' + i, 'Channel' + i, models, { alternative: 10 - i }))]
  const channels = new Map(), pages = {}
  modelResults(groups, '', channels, false, pages)
  Object.assign(channels.get('Main'), { collapsed: false, page: 1 })
  const before = modelResults(groups, '', channels, false, pages)
  pages.alternatives = true
  const first = modelResults(groups, '', channels, false, pages)
  pages.alternativePage = first.items.find(r => r.action.id === 'changeAlternativePage').action.args.index
  const second = modelResults(groups, '', channels, false, pages)
  const rows = [...picks(first), ...picks(second)]
  assert.deepEqual(rows.map(row => row.action.args.profile), groups.slice(1).reverse().map(p => p.id))
  assert.ok(rows.every(row => row.action.args.model === 'm-17'))
  assert.ok(!JSON.stringify(first).includes('private-key-hint'))
  pages.alternatives = false
  assert.deepEqual(modelResults(groups, '', channels, false, pages), before)
})

// Native DSH Go View v2. Keep fields in the static tree so the host can track edits.
const bind = key => ({ $: 'data.' + key })
const caption = text => ({ type: 'text', text, tone: 'muted', style: { size: 'caption' } })
const heading = text => ({ type: 'text', text, style: { size: 'subtitle', weight: 'semibold' } })
const button = (label, action, icon) => ({ label, action, icon })
const buttons = (...items) => ({ type: 'actions', items })
const stack = (style, ...children) => ({ type: 'stack', style, children })
const row = (columns, ...children) => ({ type: 'row', style: { gap: 'S', columns }, children })
const field = (name, label, placeholder, maxLength, extra = {}) => ({
  type: 'textField', label, placeholder, maxLength, bind: 'data.' + name, onChange: 'field_' + name, ...extra,
})

const fold = (label, ...children) => ({ type: 'collapsible', label, expanded: false, children })
const toggle = (key, label, onChange) => ({ type: 'toggle', label, bind: 'data.' + key, onChange })
const card = (...children) => stack({ card: 'surface', padding: 'M', gap: 'S' }, ...children)

function modelsTab() {
  return {
    label: '模型',
    children: [
      stack({ card: 'tinted', padding: 'M', gap: 'S' },
        { type: 'text', text: bind('modelTitle'), style: { size: 'title', weight: 'semibold', maxLines: 2 } },
        row([3, 2], caption(bind('profileLabel')),
          { ...caption(bind('contextLabel')), style: { size: 'caption', align: 'end' } }),
      ),
      field('query', '搜索', '模型、渠道或档位', 80),
      { type: 'actions', items: bind('channelActions') },
      caption(bind('resultLabel')),
      { type: 'list', items: bind('items') },
    ],
  }
}

function profilesTab() {
  return {
    label: '档位',
    children: [
      heading(bind('profileCount')),
      buttons(button('查全部余额', 'checkAllBalances', 'wallet'), button('重读本地', 'refresh', 'folder')),
      caption(bind('profileStatus')),
      { type: 'list', items: bind('profileList') },
    ],
  }
}

function addTab() {
  return {
    label: '添加',
    children: [
      buttons(button('载入当前档位', 'loadActive', 'document')),
      fold('从 config.toml 导入',
        field('pasteText', '配置内容', '粘贴模型和服务商配置', 2000, { multiline: true, maxLines: 3 }),
        buttons(button('识别配置', 'parseToml', 'paste')),
      ),
      { type: 'text', text: bind('statusText'), style: { size: 'caption', color: bind('statusColor') } },
      field('baseUrl', '接口地址', 'https://api.example.com/v1', 200),
      field('apiKey', 'API Key', '已载入的密钥可留空沿用', 256),
      row('equal', field('id', '档位 ID', '如 work', 32), field('channel', '渠道名称', '默认使用域名', 24)),
      field('defaultModel', '默认模型', '填写模型 ID', 80),
      toggle('supportsWebsockets', 'WebSocket 提速', 'setDraftTransport'),
      fold('别名、备用模型和备注',
        field('label', '档位别名', '区分同一渠道的多个档位', 40),
        field('modelsText', '备用模型', '英文逗号分隔，留空自动获取', 200),
        field('note', '备注', '选填', 60),
      ),
      buttons(button('保存并切换', 'saveForm', 'bolt'), button('仅保存', 'saveOnly', 'save')),
    ],
  }
}

function settingsTab() {
  return {
    label: '设置',
    children: [
      card(
        toggle('failoverEnabled', '同模型自动续接', 'setFailover'),
        caption(bind('failoverStatus')),
        caption('故障时将对话、图片和工具结果交给同模型的其他渠道。全部失败后暂停。开启后请重新载入对话。'),
      ),
      card(
        heading('上下文窗口'),
        { type: 'actions', items: bind('ctxPresets') },
        row('equal', field('ctxWindowText', '窗口大小', '自动', 20), field('compactLimitText', '压缩阈值', '自动', 20)),
        caption('最多 400,000 tokens，留空恢复默认。'),
        buttons(button('保存上下文', 'saveContext', 'save')),
        caption(bind('contextStatus')),
      ),
      fold('版本与更新',
        heading('Codex CLI'), caption(bind('updateStatus')),
        { type: 'actions', items: bind('updateActions') },
        heading('Codex 通道切换'), caption(bind('pluginUpdateStatus')),
        buttons(button('检查插件更新', 'checkPluginUpdate', 'refresh'), button('发行页', 'openPluginRelease', 'download')),
      ),
      fold('清理未使用的凭据', caption(bind('cleanupStatus')), { type: 'actions', items: bind('cleanupActions') }),
    ],
  }
}

export function switcherView() {
  return { v: 2, title: 'Codex', accent: 'app', type: 'tabs', items: [modelsTab(), profilesTab(), addTab(), settingsTab()] }
}

export function contextPresets(window, compact) {
  const preset = (label, w, c) => ({
    label, ...(window === w && compact === c && { icon: 'check' }),
    action: { id: 'presetContext', args: { window: w, compact: c } },
  })
  return [preset('自动', '', ''), preset('256K', '262144', '230000'), preset('400K', '400000', '350000')]
}

export function cleanupActions(count = 0) {
  return count ? [button('取消', 'cancelCleanup', 'reply'), button('永久删除 ' + count + ' 个', 'confirmCleanup', 'delete')]
    : [button('检查未引用凭据', 'reviewCleanup', 'search')]
}

export function updateActions(version) {
  const actions = [button('检查更新', 'checkUpdate', 'refresh')]
  if (version) actions.push(button('升级至 ' + version, 'doUpgrade', 'download'))
  return actions
}

export function contextLabel(tokens) {
  if (!tokens) return '自动上下文'
  const size = tokens === 262144 ? '256K' : tokens % 1000 === 0 ? tokens / 1000 + 'K' : tokens.toLocaleString('en-US')
  return size + ' 上下文'
}

// 在搜索和分页前按全部档位确定名称，筛选后也能辨认同渠道的不同 Key。
export function nameProfiles(profiles) {
  const counts = new Map()
  const aliases = new Map()
  const entries = profiles.map(profile => {
    const { id, label, channel } = profile
    // 旧版导入时曾把模型名写进别名，换模型后它就不再可靠。
    const legacy = /^OpenAI\s*·\s*(?:codex|(?:gpt-)?\d[\w.-]*)$/i.test(label)
    const alias = legacy || label === channel ? id : label.slice(0, 40)
    const key = JSON.stringify([channel, alias])
    counts.set(channel, (counts.get(channel) || 0) + 1)
    aliases.set(key, (aliases.get(key) || 0) + 1)
    return { profile, alias, key }
  })
  return entries.map(({ profile, alias, key }) => {
    const { channel, id } = profile
    const parts = [channel.slice(0, 32)]
    if (counts.get(channel) > 1) {
      if (alias !== channel) parts.push(alias)
      if (aliases.get(key) > 1 && alias !== id) parts.push(id)
    }
    return { ...profile, alias, displayName: parts.join(' · ') }
  })
}

// Leave space for the previous/next channel buttons and the rest of the search patch.
const MAX_CHANNEL_ROWS = 50 - 2
const MAX_CHANNEL_BYTES = 15 * 1024
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value))

function paginate(rows, pages, key, render, {
  action = index => ({ id: 'changePage', args: { key, index } }),
  size = 12, titles = ['上一页', '下一页'],
} = {}) {
  const last = Math.max(0, Math.ceil(rows.length / size) - 1)
  const index = pages[key] = Math.min(last, pages[key] || 0)
  const items = render(rows.slice(index * size, (index + 1) * size))
  const nav = (title, target) => ({
    title, trailing: (index + 1) + ' / ' + (last + 1), tone: 'muted', action: action(target),
  })
  if (index) items.unshift(nav(titles[0], index - 1))
  if (index < last) items.push(nav(titles[1], index + 1))
  return items
}

function modelToolbar(searching, channels, alternatives) {
  const refresh = button('刷新', 'refreshModels', 'refresh')
  if (searching) return [button('清空搜索', 'clearSearch', 'clear'), refresh]
  const actions = []
  if (alternatives) actions.push(button('同模型 · ' + alternatives, 'showAlternatives'))
  if (channels.size > 1) {
    const collapse = [...channels.values()].some(state => !state.collapsed)
    actions.push(button(collapse ? '全部收起' : '全部展开',
      { id: 'setChannelsCollapsed', args: { collapsed: collapse } }, collapse ? 'collapse' : 'expand'))
  }
  return [...actions, refresh]
}

// Only include the actual recovery candidates. Changing the presentation must
// never make a different model, a duplicate account or a stale route eligible.
function alternativeResults(groups, model, pages, loading) {
  const items = paginate(groups, pages, 'alternativePage', slice => slice.map(group => ({
    title: group.displayName,
    subtitle: [group.supportsWebsockets ? 'WebSocket' : 'HTTP', group.error].filter(Boolean).join(' · '),
    icon: group.error ? 'warning' : 'server', trailing: '切换',
    action: { id: 'pick', args: { profile: group.id, model, alternative: true } },
  })), { size: 8, action: index => ({ id: 'changeAlternativePage', args: { index } }) })
  return {
    items, resultLabel: groups.length + ' 个同模型备用渠道' + (loading ? ' · 刷新中' : ''),
    channelActions: [button('全部渠道', 'hideAlternatives', 'reply'), button('刷新', 'refreshModels', 'refresh')],
  }
}

function modelError(group) {
  return group.error + (group.cached ? ' · 上次成功列表' : ' · 本地备用列表')
}

function modelRows(slice, multiple) {
  const items = []
  let previous
  for (const { group, model } of slice) {
    if (multiple && previous !== group) {
      previous = group
      items.push({
        title: group.displayName,
        icon: group.error ? 'warning' : 'server', tone: group.error ? 'warn' : 'info',
        ...(group.error && { subtitle: modelError(group) }),
      })
    }
    items.push({
      title: model,
      ...(group.current === model && { icon: 'check', trailing: '当前', tone: 'good' }),
      action: { id: 'pick', args: { profile: group.id, model } },
    })
  }
  return items
}

// A page of long model IDs can fill the patch even in a single channel. Keep
// the ID intact for selection and reserve space for the header and navigation.
function modelPages(rows, multiple) {
  const pages = []
  for (let start = 0; start < rows.length;) {
    let end = Math.min(start + 12, rows.length)
    let items = modelRows(rows.slice(start, end), multiple)
    while (end - start > 1 && jsonBytes(items) > MAX_CHANNEL_BYTES - 1024) {
      end = start + Math.ceil((end - start) / 2)
      items = modelRows(rows.slice(start, end), multiple)
    }
    pages.push(items)
    start = end
  }
  return pages
}

function channelSection(channel, { groups, rows }, state, searching, loading) {
  const collapsed = !searching && state.collapsed
  const errors = groups.filter(group => group.error)
  const current = groups.find(group => group.current)?.current
  const summary = []
  if (groups.length > 1) summary.push(groups.length + ' 个档位')
  if (errors.length) {
    const first = errors[0]
    if (errors.length > 1) summary.push(errors.length + ' 个档位获取失败')
    summary.push((groups.length > 1 ? first.displayName + ' · ' : '') + modelError(first))
  } else if (!rows.length) summary.push(loading ? '正在获取…' : '暂无可用模型')
  const items = [{
    title: channel.slice(0, 32),
    ...(summary.length > 0 && { subtitle: summary.join(' · ') }),
    icon: errors.length ? 'warning' : searching ? 'cloud' : collapsed ? 'expand' : 'collapse',
    ...(errors.length ? { tone: 'warn' } : current ? { tone: 'info' } : {}),
    trailing: (current && !searching ? '当前 · ' : '') + rows.length,
    ...(!searching && { action: { id: 'toggleChannel', args: { channel } } }),
  }]
  if (!collapsed) {
    const pages = modelPages(rows, groups.length > 1)
    items.push(...paginate(pages, state, searching ? 'searchPage' : 'page', slice => slice.flat(), {
      size: 1, action: index => ({ id: 'changeChannelPage', args: { channel, index } }),
    }))
  }
  return items
}

// Only group display snapshots. The full channel name identifies the section even
// when two truncated titles look alike. Picks still use the original profile ID.
export function modelResults(groups, query, channels, loading, channelPages = {}) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const searching = terms.length > 0
  const pageKey = searching ? 'searchPage' : 'page'
  const active = groups.find(group => group.active)
  const alternatives = groups.filter(group => group.alternative).sort((a, b) => a.alternative - b.alternative)
  if (!active?.current || !alternatives.length) channelPages.alternatives = false
  if (!searching && channelPages.alternatives) return alternativeResults(alternatives, active.current, channelPages, loading)
  const byChannel = new Map()
  // Show the active channel and profile first without sorting the backing
  // model cache or disturbing other profiles that share the channel.
  const ordered = active ? [active, ...groups.filter(group => group !== active)] : groups
  for (const group of ordered) {
    if (!byChannel.has(group.channel)) byChannel.set(group.channel, { groups: [], rows: [] })
    const entry = byChannel.get(group.channel)
    entry.groups.push(group)
    const prefix = [group.channel, group.label, group.id].join(' ').toLowerCase() + ' '
    for (const model of group.models) {
      if (searching) {
        const text = prefix + model.toLowerCase()
        if (!terms.every(term => text.includes(term))) continue
      }
      if (model === group.current) entry.rows.unshift({ group, model })
      else entry.rows.push({ group, model })
    }
  }
  for (const channel of channels.keys()) {
    if (!byChannel.has(channel)) channels.delete(channel)
  }

  const chunks = []
  let count = 0
  let bytes = 0
  for (const [channel, entry] of byChannel) {
    if (!channels.has(channel)) {
      const collapsed = byChannel.size > 1
      channels.set(channel, { collapsed, page: 0, searchPage: 0 })
    }
    if (searching && !entry.rows.length) continue
    count += entry.rows.length
    const section = channelSection(channel, entry, channels.get(channel), searching, loading)
    const size = jsonBytes(section)
    if (!chunks.length || chunks.at(-1).length + section.length > MAX_CHANNEL_ROWS || bytes + size > MAX_CHANNEL_BYTES) {
      chunks.push([])
      bytes = 0
    }
    if (channel === channelPages.anchor) channelPages[pageKey] = chunks.length - 1
    chunks.at(-1).push(...section)
    bytes += size
  }
  delete channelPages.anchor
  const items = paginate(chunks, channelPages, pageKey, slice => slice.flat(), {
    action: index => ({ id: 'changeChannelListPage', args: { index } }),
    size: 1, titles: ['上一组渠道', '下一组渠道'],
  })
  if (!groups.length) items.push({ title: '尚未添加档位', subtitle: '到「添加」页导入或填写配置', icon: 'add' })
  else if (!items.length) items.push({ title: '没有匹配的模型', icon: 'search', trailing: '清空搜索', action: 'clearSearch' })
  const label = searching ? count + ' 个匹配结果' : byChannel.size + ' 个渠道 · ' + count + ' 个模型选项'
  return { items, resultLabel: label + (loading ? ' · 刷新中' : ''), channelActions: modelToolbar(searching, channels, alternatives.length) }
}

export function profileRows(groups, pages, pending, managed) {
  if (!groups.length) return [{ title: '还没有档位', subtitle: '在「添加」页创建第一个档位', icon: 'folder' }]
  return paginate(groups, pages, 'profiles', slice => slice.flatMap(group => {
    const { id, displayName, active, keyHint, error } = group
    if (pending === id) return [
      { title: '保留「' + displayName + '」', trailing: '取消', icon: 'reply', action: 'cancelDelete' },
      { title: '移入回收站', subtitle: id + ' · ' + keyHint, trailing: '确认移除', icon: 'delete', tone: 'bad', action: { id: 'doDelete', args: { profile: id } } },
    ]
    const expanded = managed === id
    const ws = group.supportsWebsockets
    const rows = [{
      title: displayName,
      subtitle: [group.balance, ws ? 'WebSocket' : 'HTTP', expanded && keyHint, error && '模型列表 ' + error].filter(Boolean).join(' · '),
      icon: active ? 'check' : 'server', trailing: expanded ? '收起' : '管理',
      action: { id: 'manageProfile', args: { profile: id } },
    }]
    if (expanded) rows.push(
      { title: 'WebSocket 提速', subtitle: '下次点选模型或自动续接时生效', icon: 'bolt',
        trailing: ws ? '关闭' : '开启', action: { id: 'setProfileTransport', args: { profile: id, enabled: !ws } } },
      { title: group.balance ? '刷新余额' : '查询余额', icon: 'wallet', action: { id: 'checkBalance', args: { profile: id } } },
      { title: '移除档位', subtitle: id, icon: 'delete', action: { id: 'requestDelete', args: { profile: id } } },
    )
    return rows
  }))
}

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

export function switcherView() {
  return {
    v: 2, title: 'Codex', accent: 'app', type: 'tabs',
    items: [
      {
        label: '模型',
        children: [
          stack({ card: 'tinted', padding: 'M', gap: 'S' },
            row([3, 2],
              { type: 'text', text: '当前模型', style: { size: 'caption', weight: 'semibold', color: 'accent' } },
              { type: 'text', text: bind('contextLabel'), style: { size: 'caption', align: 'end' } },
            ),
            { type: 'text', text: bind('modelTitle'), style: { size: 'title', weight: 'semibold', maxLines: 2 } },
            caption(bind('profileLabel')),
          ),
          field('query', '搜索', '模型、档位或渠道', 80),
          row([3, 2], caption(bind('resultLabel')), buttons(button('刷新', 'refreshModels', 'refresh'))),
          caption(bind('modelStatus')),
          { type: 'list', items: bind('items') },
        ],
      },
      {
        label: '档位',
        children: [
          row([3, 2], heading(bind('profileCount')), buttons(button('重读本地', 'refresh', 'folder'))),
          caption(bind('profileStatus')),
          { type: 'list', items: bind('deleteList') },
        ],
      },
      {
        label: '添加',
        children: [
          stack({ card: 'surface', gap: 'S', padding: 'M' },
            field('pasteText', '导入配置', '粘贴 config.toml，或直接填写下方信息', 2000, { multiline: true, maxLines: 3 }),
            buttons(button('识别配置', 'parseToml', 'paste'), button('载入当前', 'loadActive', 'document')),
          ),
          { type: 'text', text: bind('statusText'), style: { size: 'caption', color: bind('statusColor') } },
          field('id', '档位 ID', '如 work，新档位请用未占用的 ID', 32),
          field('baseUrl', '接口地址', 'https://api.example.com/v1', 200),
          field('apiKey', 'API Key', '已载入的密钥不回显', 256),
          field('defaultModel', '默认模型', '填写模型 ID', 80),
          {
            type: 'collapsible', label: '名称、分组与备用模型', expanded: false,
            children: [
              field('channel', '渠道名称', '默认按域名分组', 24),
              field('label', '档位别名', '同一渠道有多个档位时显示', 40),
              field('modelsText', '备用模型', '英文逗号分隔，留空自动获取', 200),
              field('note', '备注', '选填', 60),
            ],
          },
          buttons(button('保存并切换', 'saveForm', 'bolt'), button('仅保存', 'saveOnly', 'save')),
        ],
      },
      {
        label: '设置',
        children: [
          stack({ card: 'surface', gap: 'M', padding: 'M' },
            heading('上下文窗口'),
            { type: 'actions', items: bind('ctxPresets') },
            row('equal',
              field('ctxWindowText', '窗口大小', '自动', 20),
              field('compactLimitText', '压缩阈值', '自动', 20),
            ),
            caption('单位为 token，最多 400,000。留空恢复默认。'),
            buttons(button('保存并重连', 'saveContext', 'save')),
            caption(bind('contextStatus')),
          ),
          stack({ card: 'surface', gap: 'S', padding: 'M' },
            heading('Codex CLI'),
            caption(bind('updateStatus')),
            { type: 'actions', items: bind('updateActions') },
          ),
          stack({ card: 'surface', gap: 'S', padding: 'M' },
            heading('Codex 通道切换插件'),
            caption(bind('pluginUpdateStatus')),
            buttons(button('检查插件更新', 'checkPluginUpdate', 'refresh'), button('打开发行页', 'openPluginRelease', 'download')),
          ),
          stack({ card: 'surface', gap: 'S', padding: 'M' },
            heading('凭据清理'),
            caption(bind('cleanupStatus')),
            { type: 'actions', items: bind('cleanupActions') },
          ),
        ],
      },
    ],
  }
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

function paginate(rows, pages, key, render) {
  const size = 12
  const last = Math.max(0, Math.ceil(rows.length / size) - 1)
  const index = pages[key] = Math.min(last, pages[key])
  const items = render(rows.slice(index * size, (index + 1) * size))
  const nav = (title, target) => ({
    title, trailing: (index + 1) + ' / ' + (last + 1), tone: 'muted',
    action: { id: 'changePage', args: { key, index: target } },
  })
  if (index) items.unshift(nav('上一页', index - 1))
  if (index < last) items.push(nav('下一页', index + 1))
  return items
}

// Each group is a display snapshot. Keep keys and raw configuration out of search results.
export function modelResults(groups, query, pages, loading) {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const rows = []
  for (const group of groups) {
    const prefix = [group.channel, group.label, group.id].join(' ').toLowerCase()
    for (const model of group.models) {
      const text = prefix + ' ' + model.toLowerCase()
      if (terms.every(term => text.includes(term))) rows.push({ group, model })
    }
  }
  const items = paginate(rows, pages, 'models', slice => {
    const result = []
    let previous
    for (const { group, model } of slice) {
      const { id, displayName, error } = group
      if (previous !== group) {
        previous = group
        result.push({
          title: displayName,
          icon: error ? 'warning' : 'cloud', tone: error ? 'warn' : 'info',
          ...(error && { subtitle: error + (group.cached ? ' · 上次成功列表' : ' · 本地备用列表') }),
        })
      }
      const active = group.current === model
      result.push({
        title: model,
        ...(active ? { icon: 'check', trailing: '当前', tone: 'good' } : { icon: 'model' }),
        action: { id: 'pick', args: { profile: id, model } },
      })
    }
    return result
  })
  if (!items.length) {
    if (!groups.length) items.push({ title: '尚未添加档位', subtitle: '到「添加」页导入或填写配置', icon: 'add' })
    else if (terms.length) items.push({ title: '没有匹配的模型', icon: 'search', trailing: '清空搜索', action: 'clearSearch' })
    else if (loading) items.push({ title: '正在获取模型…', icon: 'pending' })
    else items.push({ title: '暂无可用模型', subtitle: groups.find(g => g.error)?.error || '请检查档位配置', trailing: '重试', icon: 'retry', action: 'refreshModels' })
  }
  const resultLabel = rows.length + (terms.length ? ' 个匹配结果' : ' 个可选模型') + (loading ? ' · 刷新中' : '')
  return { items, resultLabel }
}

export function profileRows(groups, pages, pending) {
  if (!groups.length) return [{ title: '还没有档位', subtitle: '在「添加」页创建第一个档位', icon: 'folder' }]
  return paginate(groups, pages, 'profiles', slice => slice.flatMap(group => {
    const { id, displayName, active, keyHint, error } = group
    if (pending === id) return [
      { title: '保留「' + displayName + '」', trailing: '取消', icon: 'reply', action: 'cancelDelete' },
      { title: '移入回收站', subtitle: id + ' · ' + keyHint, trailing: '确认移除', icon: 'delete', tone: 'bad', action: { id: 'doDelete', args: { profile: id } } },
    ]
    return [{
      title: displayName,
      subtitle: [keyHint, error].filter(Boolean).join(' · '),
      icon: active ? 'check' : 'server', trailing: '移除',
      action: { id: 'requestDelete', args: { profile: id } },
    }]
  }))
}

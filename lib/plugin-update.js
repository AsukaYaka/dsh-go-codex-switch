import { readFileSync } from 'node:fs'

export const pluginVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const repo = 'AsukaYaka/dsh-go-codex-switch'
const releases = 'https://github.com/' + repo + '/releases'
export const latestRelease = releases + '/latest'
const tagPrefix = releases + '/tag/'

// Only accept this repository's stable release tags. Never open a URL supplied by the server.
function stableVersion(tag) {
  const match = typeof tag === 'string' && /^v?((?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*)[.](?:0|[1-9][0-9]*))$/.exec(tag)
  if (match && tag.length <= 48) return match[1]
}

async function fetchVersion(signal) {
  const options = { signal, redirect: 'manual', credentials: 'omit', cache: 'no-store' }
  // GitHub's latest release redirect avoids the shared unauthenticated REST quota.
  try {
    const res = await fetch(latestRelease, { ...options, method: 'HEAD' })
    const location = res.headers.get('location')
    if (location && [301, 302, 303, 307, 308].includes(res.status)) {
      const href = new URL(location, latestRelease).href
      if (href.startsWith(tagPrefix)) {
        const version = stableVersion(href.slice(tagPrefix.length))
        if (version) return version
      }
    }
  } catch (err) { if (signal.aborted) throw err }

  const res = await fetch('https://api.github.com/repos/' + repo + '/releases/latest', {
    ...options, headers: { Accept: 'application/vnd.github+json' },
  })
  if (!res.ok) {
    await res.body?.cancel()
    return { status: res.status }
  }
  const data = await res.json()
  if (data?.draft || data?.prerelease) return
  return stableVersion(data?.tag_name)
}

export async function checkPluginUpdate(signal) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, 12_000)
  signal?.addEventListener('abort', abort, { once: true })
  const current = '当前 v' + pluginVersion
  try {
    if (signal?.aborted) return
    const latest = await fetchVersion(controller.signal)
    if (signal?.aborted) return
    if (latest?.status === 404) return current + ' · 未找到正式版，请查看发行页'
    if ([403, 429].includes(latest?.status)) return current + ' · GitHub 限制访问，请稍后重试'
    if (typeof latest !== 'string') return current + ' · 无法确认最新版本，请查看发行页'
    const local = pluginVersion.split('.').map(Number)
    const remote = latest.split('.').map(Number)
    const diff = remote.findIndex((n, i) => n !== local[i])
    if (diff === -1) return current + ' · 已是最新正式版'
    return current + (remote[diff] > local[diff] ? ' · 发现新版 v' : ' · 高于当前正式版 v') + latest
  } catch {
    if (signal?.aborted) return
    return current + (controller.signal.aborted ? ' · 检查超时，请重试' : ' · 检查失败，请查看发行页')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
  }
}

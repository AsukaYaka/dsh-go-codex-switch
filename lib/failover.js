import path from 'node:path'
import { readOptional, writePrivate } from './storage.js'

// Only a terminal failure of the main turn can invoke this. Tool errors,
// preflight failures, retry notices and ambiguous delivery are not turns to retry.
const channelErrors = new Set([
  'unauthorized', 'rate-limit-exceeded', 'usage-limit-exceeded', 'credits-exhausted',
  'flex-unavailable', 'internal-server-error', 'server-overloaded', 'model-not-found', 'model-unavailable', 'http-connection-failed',
  'response-stream-connection-failed', 'response-stream-disconnected', 'response-too-many-failed-attempts',
])

export function channelFailure(reason) {
  if (reason?.kind !== 'error') return false
  const message = String(reason.message || '').slice(0, 2048)
  if (/context (?:window|length)|context_length_exceeded|input too (?:long|large)|上下文过长/i.test(message)) return false
  if (/content[_ -]?policy|safety|moderation|sandbox|cancelled|canceled|interrupted|内容审核|用户取消/i.test(message)) return false
  if (/\b(?:http|status(?: code)?)\s*[:=]?\s*(?:400|413|422)\b/i.test(message)) return false
  if (channelErrors.has(reason.category)) return true
  if (reason.category && !['other', 'unknown', 'http-error'].includes(reason.category)) return false
  return /\b(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?)\s*[:=]?\s*(?:401|402|403|408|429|5\d\d)\b/i.test(message)
    || /\b(?:502 bad gateway|503 service unavailable|504 gateway time[ -]?out|429 too many requests|rate[_ -]?limit(?:ed|[_ -]exceeded)?|insufficient_quota|insufficient_balance|insufficient (?:account )?balance|invalid_api_key|model_not_found|server overloaded|stream disconnected|error sending request)\b/i.test(message)
    || /\b(?:connection (?:refused|reset|timed out)|request timed out|econnreset|etimedout|enotfound)\b|渠道不可用|无可用渠道|余额不足|额度不足|请求超时/i.test(message)
}

export const continueTask = '【自动续接】按原任务和权限从中断处继续。结合对话、工具结果及工作区核实进度，勿重复已完成的操作。'

export function failoverSettings(dir) {
  const file = path.join(dir, '.failover.json')
  return {
    enabled() {
      try { return JSON.parse(readOptional(file))?.enabled === true } catch { return false }
    },
    set(enabled) { writePrivate(file, JSON.stringify({ enabled }) + '\n') },
  }
}

// Snapshot only identities, never keep the profiles' secrets or the user's
// message in a retry queue. Each distinct channel gets one attempt per chain.
export function routesFor(active, profiles, models) {
  const current = profiles.find(p => p.id === active.profile && p.connection === active.connection)
  if (!current || !active.model) return []
  const channels = new Set([current.channel])
  const connections = new Set([current.connection])
  const routes = []
  for (const p of profiles) {
    if (!p.apiKey || !p.baseUrl || channels.has(p.channel) || connections.has(p.connection)) continue
    if (!models(p).includes(active.model)) continue
    channels.add(p.channel)
    connections.add(p.connection)
    routes.push({ id: p.id, source: p.source, channel: p.channel })
  }
  return routes
}

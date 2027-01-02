import fs from 'node:fs'
import path from 'node:path'
import { readOptional, writePrivate } from './storage.js'

// Local Codex model catalog ({"models": [...]}) referenced by top-level `model_catalog_json`.
// Codex serves this exact list over RPC `model/list`, which feeds the DSH Go model picker.

export function catalogFileFor(configPath) {
  return path.join(path.dirname(configPath), 'codex-switch-catalog.json')
}

function loadTemplates(codexDir) {
  const files = [
    path.join(codexDir, 'models_cache.json'),
    path.join(process.env.HOME || '/root', '.codex', 'models_cache.json'),
  ]
  for (const f of files) {
    try {
      const obj = JSON.parse(fs.readFileSync(f, 'utf8'))
      if (Array.isArray(obj?.models) && obj.models.length) return obj.models
    } catch {}
  }
  return []
}

function fallbackTemplate() {
  // A valid Codex ModelInfo even before its first models-cache refresh. Never
  // copy another model's instructions, tools or capability flags into an alias.
  return {
    slug: 'model', display_name: 'model', description: '', priority: 1,
    default_reasoning_level: 'medium',
    supported_reasoning_levels: [
      { effort: 'low', description: 'low' }, { effort: 'medium', description: 'medium' },
      { effort: 'high', description: 'high' }, { effort: 'xhigh', description: 'xhigh' },
    ],
    shell_type: 'shell_command', visibility: 'list', supported_in_api: true,
    support_verbosity: false, default_reasoning_summary: 'none',
    truncation_policy: { mode: 'tokens', limit: 10000 },
    // Match Codex's default. Text-only would silently strip images from history and tool outputs.
    input_modalities: ['text', 'image'],
    experimental_supported_tools: [],
    model_messages: { instructions_template: 'You are a coding assistant. Help the user complete the requested task.' },
    context_window: 272000, effective_context_window_percent: 95,
    supports_reasoning_summary_parameter: true, supports_reasoning_summaries: true,
  }
}

function prettyModelName(slug) {
  return slug.replace(/^gpt-/i, 'GPT-').replace(/-([a-z])/g, (_, ch) => '-' + ch.toUpperCase())
}

export function buildCatalogDocument(codexDir, models) {
  const templates = loadTemplates(codexDir)
  const seen = new Set()
  const items = []
  for (const slug of models) {
    if (typeof slug !== 'string' || !slug.trim() || seen.has(slug)) continue
    seen.add(slug)
    const tpl = templates.find(model => model?.slug === slug) || fallbackTemplate()
    const item = JSON.parse(JSON.stringify(tpl))
    item.slug = slug
    item.display_name = prettyModelName(slug)
    item.priority = items.length + 1
    item.visibility = 'list'
    item.supported_in_api = true
    delete item.minimal_client_version
    items.push(item)
  }
  return { models: items }
}

export function syncCatalogFile(codexDir, configPath, models) {
  const clean = [...new Set((models || []).map((m) => String(m || '').trim()).filter(Boolean))]
  if (!clean.length) return false
  const file = catalogFileFor(configPath)
  const text = JSON.stringify(buildCatalogDocument(codexDir, clean), null, 2) + '\n'
  if (readOptional(file) === text) return false
  writePrivate(file, text, false)
  return true
}

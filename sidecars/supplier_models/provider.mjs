import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { defaultHealthStore, recordFailure, recordSuccess } from './health.mjs'
import { defaultLocalConfigPath } from './i18n.mjs'
import { DEFAULT_METADATA_CACHE_PATH, lookupPublicModelMetadata } from './model_metadata_catalog.mjs'

const SHARED_STORE = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'ai-providers.json')
const PROTOCOLS = new Set(['openai', 'openai-responses', 'anthropic', 'gemini'])
const REASONING_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const REASONING_EFFORTS = new Set(REASONING_ORDER)
const REASONING_BUDGETS = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 24576, max: 32768 }
const EFFORT_FALLBACK_ORDER = {
  off: ['off'],
  minimal: ['low', 'medium'],
  low: ['minimal', 'medium'],
  medium: ['high', 'low'],
  high: ['xhigh', 'max', 'medium'],
  xhigh: ['max', 'high'],
  max: ['xhigh', 'high'],
}

function cleanReasoning(value) {
  const reasoning = String(value || '').trim().toLowerCase()
  return REASONING_EFFORTS.has(reasoning) ? reasoning : ''
}

export function reasoningBudget(value) {
  return REASONING_BUDGETS[cleanReasoning(value)] || 0
}

function sortEfforts(items) {
  const unique = new Set(items)
  return REASONING_ORDER.filter(effort => unique.has(effort))
}

export function normalizeReasoningEfforts(raw) {
  if (raw === false || raw === null) return []
  if (Array.isArray(raw)) {
    const out = []
    for (const item of raw) {
      const val = cleanReasoning(item)
      if (val) out.push(val)
    }
    return sortEfforts(out)
  }
  if (raw && typeof raw === 'object') {
    const out = []
    for (const [k, v] of Object.entries(raw)) {
      if (v === null || v === false || v === '') continue
      const keyEffort = cleanReasoning(k)
      const valEffort = typeof v === 'string' ? cleanReasoning(v) : ''
      if (keyEffort) out.push(keyEffort)
      else if (valEffort) out.push(valEffort)
    }
    return sortEfforts(out)
  }
  return null
}

export function inferReasoningEfforts(model, protocol = 'openai') {
  const m = String(model || '').trim().toLowerCase()
  if (/^dm-auto-model\//.test(m)) return []
  if (/(?:^|[\/_-])(?:gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-3\.5|deepseek-chat|claude-3(?:\.5)?-(?:haiku|sonnet|opus)|ernie-4\.5|qwen2\.5|llama-3(?:\.\d)?)\b/.test(m)
    && !/reasoner|thinking|\br1\b/.test(m)) {
    return []
  }
  if (/(?:^|[\/_-])qwen[-_.]?4\b/.test(m)) return ['off', 'low', 'high', 'xhigh']
  if (/(?:^|[\/_-])qwen[-_.]?3/.test(m)) return ['off', 'low', 'medium', 'high', 'max']
  if (/(?:^|[\/_-])kimi[-_.]?k/.test(m)) return ['low', 'medium', 'high']
  if (/(?:^|[\/_-])deepseek[-_.]?(?:v4|r1|reasoner)/.test(m)) return ['minimal', 'low', 'medium', 'high', 'max']
  if (/(?:^|[\/_-])glm[-_.]?(?:5|4\.5|z1)/.test(m)) return ['minimal', 'low', 'medium', 'high', 'max']
  if (/(?:^|[\/_-])hy4/.test(m)) return ['minimal', 'low', 'medium', 'high', 'max']
  if (/(?:^|[\/_-])o[134](?:[-_.]|$)/.test(m)) return ['low', 'medium', 'high']
  if (/(?:^|[\/_-])gpt-5/.test(m)) return ['minimal', 'low', 'medium', 'high']
  if (/(?:^|[\/_-])claude[-_.]?(?:3\.7|4|sonnet-4|opus-4)/.test(m) || protocol === 'anthropic') {
    return ['low', 'medium', 'high', 'max']
  }
  if (/(?:^|[\/_-])gemini[-_.]?[234]/.test(m) || protocol === 'gemini') {
    return ['minimal', 'low', 'medium', 'high']
  }
  return ['low', 'medium', 'high', 'xhigh']
}

function hasExplicitReasoningConfig(provider, model = provider?.model) {
  return (
    provider?.meta?.reasoningEfforts !== undefined
    || provider?.modelMeta?.[model]?.reasoningEfforts !== undefined
    || provider?.reasoningEfforts !== undefined
  )
}

function resolveMetadataCachePath(explicitPath) {
  if (explicitPath !== undefined) return explicitPath
  if (process.env.AGY_SUPPLIER_METADATA_CACHE !== undefined) return process.env.AGY_SUPPLIER_METADATA_CACHE
  return DEFAULT_METADATA_CACHE_PATH
}

export function modelReasoningEfforts(provider, model = provider?.model, options = {}) {
  const metaRaw = provider?.meta?.reasoningEfforts !== undefined
    ? provider.meta.reasoningEfforts
    : provider?.modelMeta?.[model]?.reasoningEfforts
  if (metaRaw !== undefined) return normalizeReasoningEfforts(metaRaw) ?? []
  if (provider?.reasoningEfforts !== undefined) return normalizeReasoningEfforts(provider.reasoningEfforts) ?? []
  if (model) {
    try {
      const publicMeta = lookupPublicModelMetadata(String(model), {
        ...(options?.catalogIndex !== undefined ? { index: options.catalogIndex } : {}),
        cachePath: resolveMetadataCachePath(options?.metadataCachePath),
        providerName: provider?.name,
        protocol: provider?.protocol,
      })
      if (publicMeta) {
        if (Array.isArray(publicMeta.reasoningEfforts) && publicMeta.reasoningEfforts.length > 0) {
          const normalized = normalizeReasoningEfforts(publicMeta.reasoningEfforts)
          if (normalized && normalized.length > 0) return normalized
        }
        if (publicMeta.supportsThinking === false) {
          return []
        }
      }
    } catch {}
  }
  return inferReasoningEfforts(model, provider?.protocol)
}

export function resolveEffortForModel(provider, reasoning) {
  const effort = cleanReasoning(reasoning)
  if (!effort) return ''
  if (!hasExplicitReasoningConfig(provider, provider?.model)) return effort
  const allowed = modelReasoningEfforts(provider, provider?.model)
  if (!allowed.length) return ''
  if (allowed.includes(effort)) return effort
  const candidates = EFFORT_FALLBACK_ORDER[effort] || []
  return candidates.find(candidate => allowed.includes(candidate)) || ''
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function positiveInt(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

function nonNegInt(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined
}

function cleanSupportedMimeTypes(raw) {
  if (!raw) return undefined
  if (Array.isArray(raw)) {
    const out = {}
    for (const item of raw) {
      const k = String(item || '').trim().toLowerCase()
      if (k) out[k] = true
    }
    return Object.keys(out).length ? out : undefined
  }
  if (typeof raw === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(raw)) {
      const key = String(k || '').trim().toLowerCase()
      if (key && typeof v === 'boolean') out[key] = v
    }
    return Object.keys(out).length ? out : undefined
  }
  return undefined
}

function cleanModelMetaEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = { ...raw }
  const contextWindow = positiveInt(raw.contextWindow ?? raw.maxContextTokens ?? raw.maxInputTokens)
  if (contextWindow) out.contextWindow = contextWindow
  const maxOutputTokens = positiveInt(raw.maxOutputTokens ?? raw.max_output_tokens)
  if (maxOutputTokens) out.maxOutputTokens = maxOutputTokens
  if (typeof raw.supportsImages === 'boolean') out.supportsImages = raw.supportsImages
  if (typeof raw.supportsThinking === 'boolean') out.supportsThinking = raw.supportsThinking
  const thinkingBudget = raw.thinkingBudget !== undefined ? nonNegInt(raw.thinkingBudget) : undefined
  if (thinkingBudget !== undefined) out.thinkingBudget = thinkingBudget
  const supportedMimeTypes = cleanSupportedMimeTypes(raw.supportedMimeTypes)
  if (supportedMimeTypes) out.supportedMimeTypes = supportedMimeTypes
  if (typeof raw.displayName === 'string') out.displayName = raw.displayName.trim()
  if (typeof raw.tagTitle === 'string') out.tagTitle = raw.tagTitle.trim()
  if (typeof raw.description === 'string') out.description = raw.description.trim()
  if (typeof raw.recommended === 'boolean') out.recommended = raw.recommended
  return out
}

function cleanModelMeta(rawMap) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return undefined
  const out = {}
  for (const [modelKey, entry] of Object.entries(rawMap)) {
    const key = String(modelKey || '').trim()
    if (!key) continue
    const cleaned = cleanModelMetaEntry(entry)
    if (cleaned) out[key] = cleaned
  }
  return Object.keys(out).length ? out : undefined
}

function mergeModelMeta(baseMeta, overrideMeta) {
  if (!baseMeta && !overrideMeta) return undefined
  if (!baseMeta) return overrideMeta
  if (!overrideMeta) return baseMeta
  const out = { ...baseMeta }
  for (const [k, v] of Object.entries(overrideMeta)) {
    out[k] = baseMeta[k] && typeof baseMeta[k] === 'object' ? { ...baseMeta[k], ...v } : v
  }
  return out
}

function resolveMaxOutputTokens(provider, overrideMaxOutputTokens) {
  const fromOverride = positiveInt(overrideMaxOutputTokens)
  if (fromOverride) return fromOverride
  const fromMeta = positiveInt(provider?.meta?.maxOutputTokens ?? provider?.meta?.max_output_tokens)
  if (fromMeta) return fromMeta
  const fromProviderOut = positiveInt(provider?.maxOutputTokens ?? provider?.max_output_tokens)
  if (fromProviderOut) return fromProviderOut
  const fromMaxTokens = positiveInt(provider?.maxTokens)
  if (fromMaxTokens) return fromMaxTokens
  return undefined
}

function cleanProvider(raw) {
  if (!raw || typeof raw !== 'object') return null
  const protocol = String(raw.protocol || raw.provider || '').trim().toLowerCase()
  if (!PROTOCOLS.has(protocol)) return null
  const baseUrl = String(raw.baseUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(baseUrl)) return null
  const id = String(raw.id || '').trim()
  const name = String(raw.name || id).trim()
  const models = Array.isArray(raw.models) ? raw.models.map(String).map(s => s.trim()).filter(Boolean) : []
  if (!id || !name || !models.length) return null
  const maxTokens = positiveInt(raw.maxTokens ?? raw.max_tokens)
  const maxOutputTokens = positiveInt(raw.maxOutputTokens ?? raw.max_output_tokens)
  const modelMeta = cleanModelMeta(raw.modelMeta)
  const reasoningEfforts = raw.reasoningEfforts !== undefined
    ? (normalizeReasoningEfforts(raw.reasoningEfforts) ?? [])
    : undefined
  return {
    id,
    name,
    protocol,
    baseUrl,
    apiKey: String(raw.apiKey || '').trim(),
    models: [...new Set(models)],
    ...(maxTokens ? { maxTokens } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
    ...(modelMeta ? { modelMeta } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
  }
}

export function loadCatalog({
  localStore = defaultLocalConfigPath(),
  sharedStore = process.env.AGY_SUPPLIER_SHARED_STORE || SHARED_STORE,
} = {}) {
  const shared = readJson(sharedStore)
  const local = readJson(localStore)
  const excludeSharedAll = Boolean(local?.excludeSharedAll)
  const excludeSharedIds = new Set(
    (Array.isArray(local?.excludeSharedIds) ? local.excludeSharedIds : [])
      .map(s => String(s || '').trim())
      .filter(Boolean),
  )
  const excludeRefs = new Set(
    (Array.isArray(local?.excludeRefs) ? local.excludeRefs : [])
      .map(s => String(s || '').trim())
      .filter(Boolean),
  )
  const merged = new Map()
  if (!excludeSharedAll) {
    for (const raw of shared?.providers || []) {
      const provider = cleanProvider(raw)
      if (!provider || excludeSharedIds.has(provider.id)) continue
      merged.set(provider.id, provider)
    }
  }
  for (const raw of local?.providers || []) {
    const provider = cleanProvider(raw)
    if (!provider) continue
    const previous = merged.get(provider.id)
    const mergedMeta = mergeModelMeta(previous?.modelMeta, provider.modelMeta)
    const next = previous
      ? { ...previous, ...provider, models: provider.models, ...(mergedMeta ? { modelMeta: mergedMeta } : {}) }
      : provider
    const hasExplicitMax = raw && typeof raw === 'object' && ('maxTokens' in raw || 'max_tokens' in raw)
    if (hasExplicitMax && !provider.maxTokens) delete next.maxTokens
    const hasExplicitMaxOut = raw && typeof raw === 'object' && ('maxOutputTokens' in raw || 'max_output_tokens' in raw)
    if (hasExplicitMaxOut && !provider.maxOutputTokens) delete next.maxOutputTokens
    merged.set(provider.id, next)
  }
  const list = [...merged.values()]
  if (!excludeRefs.size) return list
  return list
    .map(p => ({ ...p, models: p.models.filter(m => !excludeRefs.has(`${p.id}::${m}`)) }))
    .filter(p => p.models.length > 0)
}

export function publicCatalog(providers = loadCatalog()) {
  return providers.map(p => ({
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    models: p.models.map(model => {
      const rawMeta = p.modelMeta?.[model]
      const meta = cleanModelMetaEntry(rawMeta)
      return {
        ref: `${p.id}::${model}`,
        label: `${p.name} / ${model}`,
        provider: p.name,
        model,
        reasoningEfforts: modelReasoningEfforts(p, model),
        ...(meta?.displayName ? { displayName: meta.displayName } : {}),
        ...(meta?.tagTitle ? { tagTitle: meta.tagTitle } : {}),
        ...(meta?.description ? { description: meta.description } : {}),
        ...(meta?.contextWindow ? { contextWindow: meta.contextWindow } : {}),
        ...(meta?.maxOutputTokens ? { maxOutputTokens: meta.maxOutputTokens } : {}),
        ...(typeof meta?.supportsImages === 'boolean' ? { supportsImages: meta.supportsImages } : {}),
        ...(typeof meta?.supportsThinking === 'boolean' ? { supportsThinking: meta.supportsThinking } : {}),
        ...(meta?.thinkingBudget !== undefined ? { thinkingBudget: meta.thinkingBudget } : {}),
        ...(meta?.supportedMimeTypes ? { supportedMimeTypes: meta.supportedMimeTypes } : {}),
        ...(meta ? { meta } : {}),
      }
    }),
  }))
}

export function findModel(ref, providers = loadCatalog()) {
  const value = String(ref || '')
  const sep = value.indexOf('::')
  if (sep < 1) throw new Error('invalid model reference')
  const providerId = value.slice(0, sep)
  const model = value.slice(sep + 2)
  const provider = providers.find(p => p.id === providerId)
  if (!provider) throw new Error(`provider not found: ${providerId}`)
  if (!provider.models.includes(model)) throw new Error(`model not found: ${model}`)
  const rawMeta = provider.modelMeta?.[model]
  const meta = cleanModelMetaEntry(rawMeta)
  const hasExplicitMetaMax = Boolean(rawMeta && typeof rawMeta === 'object' && ('maxTokens' in rawMeta || 'max_tokens' in rawMeta))
  const metaMaxTokens = Number(rawMeta?.maxTokens ?? rawMeta?.max_tokens)
  const out = {
    ...provider,
    model,
    reasoningEfforts: modelReasoningEfforts({ ...provider, meta }, model),
    ...(meta ? { meta } : {}),
    ...(meta?.contextWindow ? { contextWindow: meta.contextWindow } : {}),
    ...(meta?.maxOutputTokens ? { maxOutputTokens: meta.maxOutputTokens } : {}),
  }
  if (hasExplicitMetaMax) {
    if (Number.isFinite(metaMaxTokens) && metaMaxTokens > 0) out.maxTokens = Math.floor(metaMaxTokens)
    else delete out.maxTokens
  }
  return out
}

function originPathname(baseUrl) {
  try {
    return new URL(baseUrl).pathname.replace(/\/+$/, '')
  } catch {
    return ''
  }
}

export function endpointFor(provider) {
  const baseUrl = String(provider.baseUrl || '').replace(/\/+$/, '')
  let url = ''
  if (provider.protocol === 'openai') {
    if (/\/chat\/completions$/i.test(baseUrl)) url = baseUrl
    else url = originPathname(baseUrl) === '' ? `${baseUrl}/v1/chat/completions` : `${baseUrl}/chat/completions`
  } else if (provider.protocol === 'openai-responses') {
    if (/\/responses$/i.test(baseUrl)) url = baseUrl
    else url = originPathname(baseUrl) === '' ? `${baseUrl}/v1/responses` : `${baseUrl}/responses`
  } else if (provider.protocol === 'anthropic') {
    if (/\/v1\/messages$/i.test(baseUrl)) url = baseUrl
    else url = `${baseUrl.replace(/\/v1$/i, '')}/v1/messages`
  } else {
    if (/:(?:streamGenerateContent|generateContent)$/i.test(baseUrl)) {
      url = /[?&]alt=sse(?:&|$)/i.test(baseUrl) ? baseUrl : `${baseUrl}${baseUrl.includes('?') ? '&' : '?'}alt=sse`
    } else {
      url = `${baseUrl.replace(/\/v1(?:beta)?(?:\/models)?$/i, '')}/v1beta/models/${encodeURIComponent(provider.model)}:streamGenerateContent?alt=sse`
    }
  }
  return {
    url,
    headers: {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      ...(provider.apiKey ? (
        provider.protocol === 'anthropic' ? { 'x-api-key': provider.apiKey }
        : provider.protocol === 'gemini' ? { 'x-goog-api-key': provider.apiKey }
        : { authorization: `Bearer ${provider.apiKey}` }
      ) : {}),
      ...(provider.protocol === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
    },
  }
}

const DATA_IMAGE_PREFIX_RE = /^data:(image\/[a-z0-9.+-]+);base64,/i
const DATA_MEDIA_PREFIX_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,/i
const MAX_IMAGES_PER_MESSAGE = 4
const MAX_IMAGE_DATA_URL_CHARS = 5_600_000
const MAX_TOTAL_IMAGE_CHARS = 12_000_000

export function cleanImages(images, options = {}) {
  if (!Array.isArray(images) || !images.length) return []
  const maxImages = positiveInt(options?.maxImages) ?? MAX_IMAGES_PER_MESSAGE
  const allowAllMedia = Boolean(options?.allowAllMedia)
  const maxImageChars = positiveInt(options?.maxImageChars) ?? MAX_IMAGE_DATA_URL_CHARS
  const maxTotalChars = positiveInt(options?.maxTotalChars)
    ?? (maxImages > MAX_IMAGES_PER_MESSAGE ? Math.max(MAX_TOTAL_IMAGE_CHARS, maxImages * 3_000_000) : MAX_TOTAL_IMAGE_CHARS)
  const prefixRe = allowAllMedia ? DATA_MEDIA_PREFIX_RE : DATA_IMAGE_PREFIX_RE
  const out = []
  let totalChars = 0
  for (const item of images) {
    if (out.length >= maxImages) break
    const rawUrl = typeof item === 'string'
      ? item
      : (item?.dataUrl || item?.url || (item?.mimeType && item?.base64 ? `data:${item.mimeType};base64,${item.base64}` : ''))
    const trimmed = String(rawUrl || '').trim()
    if (!trimmed || trimmed.length > maxImageChars) continue
    const match = trimmed.match(prefixRe)
    if (!match) continue
    const rawMime = match[1].toLowerCase()
    const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
    const base64 = trimmed.slice(match[0].length).replace(/\s+/g, '')
    if (base64.length < 4 || /[^A-Za-z0-9+/=]/.test(base64)) continue
    const padIdx = base64.indexOf('=')
    if (padIdx !== -1 && /[^=]/.test(base64.slice(padIdx))) continue
    const dataUrl = `data:${mimeType};base64,${base64}`
    if (totalChars + dataUrl.length > maxTotalChars) break
    totalChars += dataUrl.length
    out.push({ mimeType, base64, dataUrl })
  }
  return out
}

export function formatProtocolMessages(messages, protocol, options = {}) {
  const normalized = normalizeMessages(messages, protocol, options)
  if (protocol === 'openai') {
    return normalized.map(m => {
      if (!m.images?.length) return { role: m.role, content: m.content }
      const parts = []
      if (m.content) parts.push({ type: 'text', text: m.content })
      for (const img of m.images) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } })
      return { role: m.role, content: parts }
    })
  }
  if (protocol === 'openai-responses') {
    return normalized.map(m => {
      if (!m.images?.length) return { role: m.role, content: m.content }
      const parts = []
      if (m.content) parts.push({ type: 'input_text', text: m.content })
      for (const img of m.images) parts.push({ type: 'input_image', image_url: img.dataUrl })
      return { role: m.role, content: parts }
    })
  }
  if (protocol === 'anthropic') {
    return normalized.map(m => {
      if (!m.images?.length) return { role: m.role, content: m.content }
      const parts = m.images.map(img => ({
        type: 'image',
        source: { type: 'base64', media_type: img.mimeType, data: img.base64 },
      }))
      if (m.content) parts.push({ type: 'text', text: m.content })
      return { role: m.role, content: parts }
    })
  }
  return normalized.map(m => {
    const parts = []
    if (m.images?.length) {
      for (const img of m.images) parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } })
    }
    if (m.content) parts.push({ text: m.content })
    return { role: m.role === 'assistant' ? 'model' : 'user', parts }
  })
}

export function normalizeMessages(messages, protocol, options = {}) {
  const maxImages = positiveInt(options?.maxImages) ?? MAX_IMAGES_PER_MESSAGE
  const cleaned = (Array.isArray(messages) ? messages : [])
    .map(m => {
      const images = cleanImages(m?.images, options)
      return {
        role: m?.role === 'assistant' ? 'assistant' : 'user',
        content: String(m?.content || '').trim(),
        ...(images.length ? { images } : {}),
      }
    })
    .filter(m => m.content || m.images?.length)
  if (protocol !== 'anthropic' && protocol !== 'gemini') return cleaned
  const out = []
  for (const msg of cleaned) {
    if (!out.length && msg.role === 'assistant') continue
    const prev = out[out.length - 1]
    if (prev && prev.role === msg.role) {
      if (msg.content) prev.content = prev.content ? `${prev.content}\n\n${msg.content}` : msg.content
      if (msg.images?.length) prev.images = [...(prev.images || []), ...msg.images].slice(0, maxImages)
    } else {
      out.push({ ...msg, ...(msg.images ? { images: [...msg.images] } : {}) })
    }
  }
  return out
}

function bodyFor(provider, messages, system, reasoning = '', options = {}) {
  const effort = resolveEffortForModel(provider, reasoning)
  const budget = reasoningBudget(effort)
  const formatted = formatProtocolMessages(messages, provider.protocol, options)
  const maxOut = resolveMaxOutputTokens(provider, options?.maxOutputTokens)
  if (provider.protocol === 'openai') {
    return {
      model: provider.model,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...formatted],
      stream: true,
      ...(options?.includeUsage ? { stream_options: { include_usage: true } } : {}),
      ...(maxOut ? { max_tokens: maxOut } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
    }
  }
  if (provider.protocol === 'openai-responses') {
    return {
      model: provider.model,
      instructions: system || undefined,
      input: formatted,
      stream: true,
      max_output_tokens: maxOut || 8192,
      ...(effort && effort !== 'off' ? { reasoning: { effort, summary: 'auto' } } : {}),
    }
  }
  if (provider.protocol === 'anthropic') {
    const baseMax = maxOut || 8192
    return {
      model: provider.model,
      system: system || undefined,
      messages: formatted,
      stream: true,
      max_tokens: budget ? Math.max(baseMax, budget + 4096) : baseMax,
      ...(budget ? { temperature: 1, thinking: { type: 'enabled', budget_tokens: budget } } : {}),
    }
  }
  const thinkingConfig = effort === 'off'
    ? { thinkingBudget: 0 }
    : (budget ? { thinkingBudget: budget, includeThoughts: true } : null)
  return {
    contents: formatted,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    generationConfig: {
      maxOutputTokens: maxOut || 8192,
      ...(thinkingConfig ? { thinkingConfig } : {}),
    },
  }
}

export function buildRequestBody(provider, messages, system = '', reasoning = '', options = {}) {
  return bodyFor(provider, messages, system, reasoning, options)
}

function textFrom(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(part => typeof part === 'string' ? part : (part?.text || '')).join('')
  return ''
}

function responseIncomplete(payload) {
  const response = payload?.response || payload
  if (payload?.type !== 'response.incomplete' && response?.status !== 'incomplete') return ''
  return String(response.incomplete_details?.reason || 'incomplete')
}

function rejectTruncatedResponseCalls(reason, ...outputs) {
  if (reason === 'max_output_tokens' && outputs.some(items => items.some(item => item?.type === 'function_call'))) {
    throw new Error('供应商达到长度限制，未完成工具调用。')
  }
}

export function extractError(provider, payload) {
  if (!payload || typeof payload !== 'object') return ''
  if (payload.error) {
    if (typeof payload.error === 'string') return payload.error
    return String(payload.error.message || payload.error.type || JSON.stringify(payload.error))
  }
  if (provider.protocol === 'openai-responses') {
    const incomplete = responseIncomplete(payload)
    if (incomplete && incomplete !== 'max_output_tokens') return '供应商在响应完成前已停止。'
    if (payload.type === 'response.failed') {
      return String(payload.response?.error?.message || payload.response?.error?.code || '响应失败 (response.failed)')
    }
    if (payload.type === 'error') {
      return String(payload.message || payload.error?.message || '流式响应错误')
    }
  }
  if (provider.protocol === 'anthropic' && payload.type === 'error') {
    return String(payload.error?.message || payload.error?.type || 'Anthropic 流式错误')
  }
  const hasStandardField = 'choices' in payload || 'candidates' in payload || 'content' in payload || 'output' in payload || 'output_text' in payload || 'type' in payload
  if (!hasStandardField && ((payload.code !== undefined && payload.code !== 0 && payload.code !== 200) || payload.status === 'error')) {
    const msg = payload.msg || payload.message
    if (msg) return String(msg)
  }
  return ''
}

export function extractReasoning(provider, payload) {
  if (!payload) return ''
  if (provider.protocol === 'openai') {
    const delta = payload?.choices?.[0]?.delta
    const message = payload?.choices?.[0]?.message
    return textFrom(
      delta?.reasoning_content ?? delta?.reasoning ?? delta?.thinking ?? delta?.reasoning_details
      ?? message?.reasoning_content ?? message?.reasoning ?? message?.thinking ?? message?.reasoning_details,
    )
  }
  if (provider.protocol === 'openai-responses') {
    if (payload?.type === 'response.reasoning_summary_text.delta' || payload?.type === 'response.reasoning_text.delta') {
      return typeof payload.delta === 'string' ? payload.delta : textFrom(payload.delta)
    }
    if (Array.isArray(payload?.output)) {
      return payload.output
        .filter(item => item && item.type === 'reasoning')
        .flatMap(item => [
          ...(Array.isArray(item.summary) ? item.summary.map(s => s?.text || '') : []),
          ...(Array.isArray(item.content) ? item.content.map(c => c?.text || '') : []),
        ])
        .join('')
    }
    return ''
  }
  if (provider.protocol === 'anthropic') {
    if (payload?.type === 'content_block_delta' && payload?.delta?.type === 'thinking_delta') return textFrom(payload.delta.thinking)
    if (Array.isArray(payload?.content)) {
      return payload.content.filter(b => b && b.type === 'thinking').map(b => b.thinking || b.text || '').join('')
    }
    return ''
  }
  const items = Array.isArray(payload) ? payload : [payload]
  return items.map(item => {
    const parts = item?.candidates?.[0]?.content?.parts
    if (!Array.isArray(parts)) return ''
    return parts.filter(part => part && part.thought === true).map(part => part.text || '').join('')
  }).join('')
}

export function extractDelta(provider, payload, { streaming = true } = {}) {
  if (!payload) return ''
  if (provider.protocol === 'openai') {
    if (streaming) return textFrom(payload?.choices?.[0]?.delta?.content ?? payload?.choices?.[0]?.message?.content)
    return textFrom(payload?.choices?.[0]?.message?.content)
  }
  if (provider.protocol === 'openai-responses') {
    if (streaming) {
      return payload?.type === 'response.output_text.delta' ? (payload.delta || '') : ''
    }
    const direct = textFrom(payload?.output_text)
    if (direct) return direct
    return (payload?.output || [])
      .flatMap(i => (i?.content || []).filter(c => c?.type === 'output_text' || c?.type === 'text').map(c => c.text || ''))
      .join('')
  }
  if (provider.protocol === 'anthropic') {
    if (streaming) {
      return (payload?.type === 'content_block_delta' && payload?.delta?.type === 'text_delta') ? (payload.delta.text || '') : ''
    }
    return (payload?.content || []).filter(b => b && b.type === 'text').map(b => b.text || '').join('')
  }
  const items = Array.isArray(payload) ? payload : [payload]
  return items.map(item => {
    const parts = item?.candidates?.[0]?.content?.parts
    if (!Array.isArray(parts)) return ''
    return parts.filter(p => p && p.thought !== true).map(p => p.text || '').join('')
  }).join('')
}

export function extractUsage(provider, payload, prevUsage = null) {
  if (!payload) return null
  const num = v => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
  }
  if (provider?.protocol === 'openai') {
    const u = payload?.usage
    if (!u || typeof u !== 'object') return null
    const promptTokens = num(u.prompt_tokens ?? u.input_tokens)
    const rawCompletion = num(u.completion_tokens ?? u.output_tokens)
    const cachedTokens = num(u.prompt_tokens_details?.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? u.cached_tokens)
    const thoughtsTokens = num(u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens ?? u.reasoning_tokens)
    const completionTokens = Math.max(rawCompletion - thoughtsTokens, 0)
    const totalTokens = num(u.total_tokens) || (promptTokens + rawCompletion)
    return { promptTokens, completionTokens, thoughtsTokens, cachedTokens, totalTokens }
  }
  if (provider?.protocol === 'openai-responses') {
    const u = payload?.response?.usage || payload?.usage
    if (!u || typeof u !== 'object') return null
    const promptTokens = num(u.input_tokens ?? u.prompt_tokens)
    const rawCompletion = num(u.output_tokens ?? u.completion_tokens)
    const cachedTokens = num(u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens)
    const thoughtsTokens = num(u.output_tokens_details?.reasoning_tokens ?? u.completion_tokens_details?.reasoning_tokens ?? u.reasoning_tokens)
    const completionTokens = Math.max(rawCompletion - thoughtsTokens, 0)
    const totalTokens = num(u.total_tokens) || (promptTokens + rawCompletion)
    return { promptTokens, completionTokens, thoughtsTokens, cachedTokens, totalTokens }
  }
  if (provider?.protocol === 'anthropic') {
    const u = payload?.type === 'message_start' ? payload?.message?.usage : payload?.usage
    if (!u || typeof u !== 'object') return null
    const prevCacheCreation = prevUsage?._cacheCreationTokens ?? prevUsage?.cacheCreationTokens ?? 0
    const prevRawInput = prevUsage?._rawInputTokens !== undefined
      ? prevUsage._rawInputTokens
      : (prevUsage?.rawInputTokens !== undefined
        ? prevUsage.rawInputTokens
        : Math.max((prevUsage?.promptTokens || 0) - (prevUsage?.cachedTokens || 0) - prevCacheCreation, 0))
    const rawInputTokens = u.input_tokens !== undefined ? num(u.input_tokens) : prevRawInput
    const cachedTokens = u.cache_read_input_tokens !== undefined
      ? num(u.cache_read_input_tokens)
      : (prevUsage?.cachedTokens || 0)
    const cacheCreationTokens = u.cache_creation_input_tokens !== undefined
      ? num(u.cache_creation_input_tokens)
      : prevCacheCreation
    const promptTokens = rawInputTokens + cachedTokens + cacheCreationTokens
    const completionTokens = u.output_tokens !== undefined ? num(u.output_tokens) : (prevUsage?.completionTokens || 0)
    const thoughtsTokens = prevUsage?.thoughtsTokens || 0
    const totalTokens = promptTokens + completionTokens + thoughtsTokens
    const result = { promptTokens, completionTokens, thoughtsTokens, cachedTokens, totalTokens }
    Object.defineProperties(result, {
      _rawInputTokens: { value: rawInputTokens, enumerable: false },
      _cacheCreationTokens: { value: cacheCreationTokens, enumerable: false },
    })
    return result
  }
  const items = Array.isArray(payload) ? payload : [payload]
  let u = null
  for (const item of items) {
    if (item?.usageMetadata && typeof item.usageMetadata === 'object') u = item.usageMetadata
  }
  if (!u) return null
  const promptTokens = num(u.promptTokenCount)
  const completionTokens = num(u.candidatesTokenCount)
  const thoughtsTokens = num(u.thoughtsTokenCount)
  const cachedTokens = num(u.cachedContentTokenCount)
  const totalTokens = num(u.totalTokenCount) || (promptTokens + completionTokens + thoughtsTokens)
  return { promptTokens, completionTokens, thoughtsTokens, cachedTokens, totalTokens }
}

function requireCompleteResponse(provider, payload) {
  if (provider.protocol === 'openai-responses' && responseIncomplete(payload) === 'max_output_tokens') {
    throw new Error('响应已达到长度限制，请继续提问或缩小请求范围。')
  }
}

function createThinkSplitter(emitReasoning, emitDelta) {
  let mode = 'init' // 'init' | 'thinking' | 'after' | 'passthrough'
  let buf = ''
  const OPEN = '<think>'
  const CLOSE = '</think>'

  const pushThinkingTailSafe = () => {
    while (true) {
      const idx = buf.indexOf(CLOSE)
      if (idx !== -1) {
        const thought = buf.slice(0, idx)
        if (thought) emitReasoning(thought)
        const rest = buf.slice(idx + CLOSE.length).replace(/^\r?\n/, '')
        buf = ''
        mode = 'after'
        if (rest) emitDelta(rest)
        return
      }
      if (buf.length > CLOSE.length - 1) {
        const safe = buf.slice(0, buf.length - (CLOSE.length - 1))
        buf = buf.slice(buf.length - (CLOSE.length - 1))
        if (safe) emitReasoning(safe)
      }
      return
    }
  }

  return {
    push(chunk) {
      if (!chunk) return
      if (mode === 'passthrough' || mode === 'after') {
        emitDelta(chunk)
        return
      }
      buf += chunk
      if (mode === 'init') {
        const trimmed = buf.replace(/^\s+/, '')
        if (!trimmed) return
        if (trimmed.length < OPEN.length) {
          if (OPEN.startsWith(trimmed)) return
          mode = 'passthrough'
          const out = buf
          buf = ''
          emitDelta(out)
          return
        }
        if (trimmed.startsWith(OPEN)) {
          mode = 'thinking'
          buf = trimmed.slice(OPEN.length).replace(/^\r?\n/, '')
          pushThinkingTailSafe()
          return
        }
        mode = 'passthrough'
        const out = buf
        buf = ''
        emitDelta(out)
        return
      }
      pushThinkingTailSafe()
    },
    end() {
      if (!buf) return
      if (mode === 'thinking') emitReasoning(buf)
      else emitDelta(buf)
      buf = ''
    },
    isActive() {
      return mode === 'thinking' || mode === 'after'
    },
  }
}

export async function streamCompletion({
  ref,
  messages,
  system,
  reasoning = '',
  onDelta,
  onReasoning,
  onUsage,
  onActivity,
  onConnected,
  onKeepalive,
  keepaliveTimeoutMs = 420_000,
  includeUsage = false,
  maxOutputTokens,
  maxImages,
  allowAllMedia = false,
  returnDetails = false,
  fetchImpl = fetch,
  signal,
  providers = loadCatalog(),
}) {
  const provider = typeof ref === 'object' && ref?.protocol ? ref : findModel(ref, providers)
  const { url, headers } = endpointFor(provider)
  const startedAt = Date.now()
  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(bodyFor(provider, messages, system, reasoning, {
      includeUsage,
      maxOutputTokens,
      maxImages,
      allowAllMedia,
    })),
    signal,
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 500)}`)
  }
  onConnected?.()
  const contentType = (res.headers.get('content-type') || '').toLowerCase()
  let full = ''
  let reasoningFull = ''
  let usage = null
  let receivedPayload = false
  let keepaliveCount = 0
  const emit = text => { if (text) { receivedPayload = true; full += text; onDelta?.(text, full) } }
  const emitReasoning = text => { if (text) { receivedPayload = true; reasoningFull += text; onReasoning?.(text, reasoningFull) } }
  const recordUsage = payload => {
    const nextUsage = extractUsage(provider, payload, usage)
    if (nextUsage) {
      usage = nextUsage
      onUsage?.(usage)
    }
  }

  if (!contentType.includes('text/event-stream')) {
    const data = await res.json()
    const items = Array.isArray(data) ? data : [data]
    for (const item of items) {
      const errMsg = extractError(provider, item)
      if (errMsg) throw new Error(errMsg)
      requireCompleteResponse(provider, item)
    }
    for (const item of items) {
      emitReasoning(extractReasoning(provider, item))
      emit(extractDelta(provider, item, { streaming: false }))
      recordUsage(item)
    }
    if (!full && !reasoningFull) {
      throw new Error('供应商返回空内容（可能触发拦截、配额不足或接口格式不兼容）')
    }
    return returnDetails ? { text: full, reasoning: reasoningFull, usage } : full
  }

  const splitter = provider.protocol === 'openai' ? createThinkSplitter(emitReasoning, emit) : null
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let dataLines = []
  let firstChunk = true

  const flush = () => {
    if (!dataLines.length) return
    const raw = dataLines.join('\n').trim()
    dataLines = []
    if (!raw || raw === '[DONE]') return
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      return
    }
    const errMsg = extractError(provider, payload)
    if (errMsg) throw new Error(errMsg)
    requireCompleteResponse(provider, payload)
    recordUsage(payload)
    const rText = extractReasoning(provider, payload)
    if (rText) emitReasoning(rText)
    const dText = extractDelta(provider, payload, { streaming: true })
    if (dText) {
      if (splitter && (splitter.isActive() || !reasoningFull)) splitter.push(dText)
      else emit(dText)
    }
  }

  const processLine = line => {
    if (line === '') { flush(); return }
    if (line.startsWith(':')) {
      keepaliveCount += 1
      const elapsedMs = Date.now() - startedAt
      onKeepalive?.({ count: keepaliveCount, elapsedMs })
      if (!receivedPayload && keepaliveTimeoutMs > 0 && elapsedMs >= keepaliveTimeoutMs) {
        throw new Error('上游长时间仅返回保活心跳，未输出有效内容，请重试或降低推理强度。')
      }
      return
    }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    onActivity?.()
    let chunkText = decoder.decode(value, { stream: true })
    if (firstChunk) {
      firstChunk = false
      if (chunkText.charCodeAt(0) === 0xfeff) chunkText = chunkText.slice(1)
    }
    buffer += chunkText
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) processLine(line)
  }
  buffer += decoder.decode()
  if (buffer) {
    for (const line of buffer.split(/\r?\n/)) processLine(line)
  }
  flush()
  splitter?.end()

  if (!full && !reasoningFull) {
    throw new Error('供应商返回空内容（可能触发拦截、配额不足或接口格式不兼容）')
  }
  return returnDetails ? { text: full, reasoning: reasoningFull, usage } : full
}

export function resolveModelRef(refOrQuery, providers = loadCatalog()) {
  const query = String(refOrQuery || '').trim()
  if (!query) throw new Error('model reference is required')
  if (query.includes('::')) return findModel(query, providers)
  const lower = query.toLowerCase()
  const matches = []
  for (const p of providers) {
    for (const m of p.models) {
      if (
        m.toLowerCase() === lower
        || `${p.name}/${m}`.toLowerCase() === lower
        || `${p.name} / ${m}`.toLowerCase() === lower
      ) {
        matches.push({ ref: `${p.id}::${m}` })
      }
    }
  }
  if (matches.length === 1) {
    return findModel(matches[0].ref, providers)
  }
  if (!matches.length) throw new Error(`model not found: ${query}`)
  throw new Error(`ambiguous model "${query}", matches: ${matches.map(x => x.ref).join(', ')}`)
}

export function redactText(text, providers = loadCatalog()) {
  let out = String(text ?? '')
  for (const provider of providers) {
    const key = provider?.apiKey
    if (!key || key.length < 4) continue
    out = out.split(key).join('[REDACTED]')
    const encoded = encodeURIComponent(key)
    if (encoded !== key) out = out.split(encoded).join('[REDACTED]')
  }
  return out
}

export function nonStreamingEndpointFor(provider) {
  const ep = endpointFor(provider)
  let url = ep.url
  if (provider.protocol === 'gemini') {
    url = url
      .replace(/:streamGenerateContent/i, ':generateContent')
      .replace(/([?&])alt=sse(&|$)/i, (_, p1, p2) => (p1 === '?' && p2 ? '?' : p2 ? p1 : ''))
      .replace(/[?&]$/, '')
  }
  return {
    url,
    headers: {
      ...ep.headers,
      accept: 'application/json',
    },
  }
}

export function splitLeadingThink(text) {
  const raw = String(text || '')
  const m = raw.match(/^\s*<think>\r?\n?([\s\S]*?)<\/think>\r?\n?([\s\S]*)$/)
  if (!m) return { reasoning: '', text: raw }
  return { reasoning: m[1], text: m[2] }
}

function safeParseArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  const str = String(raw || '').trim()
  if (!str) return {}
  try {
    const parsed = JSON.parse(str)
    return parsed && typeof parsed === 'object' ? parsed : { value: parsed }
  } catch {
    return { _raw: str }
  }
}

function formatToolChoiceForProtocol(protocol, toolChoice, hasTools) {
  if (!toolChoice) {
    if (protocol === 'openai' && hasTools) return { tool_choice: 'auto' }
    return {}
  }
  if (typeof toolChoice === 'object' && toolChoice.name) {
    const name = String(toolChoice.name).trim()
    if (!name) return {}
    if (protocol === 'openai') return { tool_choice: { type: 'function', function: { name } } }
    if (protocol === 'openai-responses') return { tool_choice: { type: 'function', name } }
    if (protocol === 'anthropic') return { tool_choice: { type: 'tool', name } }
    return { toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [name] } } }
  }
  const mode = String(toolChoice).trim().toLowerCase()
  if (!mode) return {}
  if (protocol === 'openai') {
    if (mode === 'auto' || mode === 'none' || mode === 'required') return { tool_choice: mode }
    return hasTools ? { tool_choice: 'auto' } : {}
  }
  if (protocol === 'openai-responses') {
    if (mode === 'auto' || mode === 'none' || mode === 'required') return { tool_choice: mode }
    return {}
  }
  if (protocol === 'anthropic') {
    if (mode === 'auto') return { tool_choice: { type: 'auto' } }
    if (mode === 'none') return { tool_choice: { type: 'none' } }
    if (mode === 'required' || mode === 'any') return { tool_choice: { type: 'any' } }
    return {}
  }
  if (mode === 'auto') return { toolConfig: { functionCallingConfig: { mode: 'AUTO' } } }
  if (mode === 'none') return { toolConfig: { functionCallingConfig: { mode: 'NONE' } } }
  if (mode === 'required' || mode === 'any') return { toolConfig: { functionCallingConfig: { mode: 'ANY' } } }
  return {}
}

function formatResponseFormatForProtocol(protocol, responseFormat) {
  if (!responseFormat || typeof responseFormat !== 'object') return {}
  const mime = String(responseFormat.responseMimeType || '').trim().toLowerCase()
  const schema = responseFormat.responseSchema && typeof responseFormat.responseSchema === 'object'
    ? responseFormat.responseSchema
    : null
  if (protocol === 'openai') {
    if (schema) return { response_format: { type: 'json_schema', json_schema: { name: 'response', schema } } }
    if (mime === 'application/json') return { response_format: { type: 'json_object' } }
    return {}
  }
  if (protocol === 'openai-responses') {
    if (schema) return { text: { format: { type: 'json_schema', name: 'response', schema } } }
    if (mime === 'application/json') return { text: { format: { type: 'json_object' } } }
    return {}
  }
  if (protocol === 'gemini') {
    return {
      ...(mime ? { responseMimeType: mime } : {}),
      ...(schema ? { responseSchema: schema } : {}),
    }
  }
  return {}
}

export async function completeTurn({
  ref,
  messages,
  system = '',
  reasoning = '',
  tools = [],
  toolChoice,
  responseFormat,
  maxOutputTokens,
  temperature,
  topP,
  topK,
  stopSequences,
  maxImages,
  allowAllMedia = false,
  onUsage,
  fetchImpl = fetch,
  signal,
  providers = loadCatalog(),
}) {
  const provider = typeof ref === 'object' && ref?.protocol ? ref : resolveModelRef(ref, providers)
  const { url, headers } = nonStreamingEndpointFor(provider)
  const body = turnBodyFor(provider, messages, system, reasoning, tools, false, {
    toolChoice,
    responseFormat,
    maxOutputTokens,
    temperature,
    topP,
    topK,
    stopSequences,
    maxImages,
    allowAllMedia,
  })

  const res = await fetchImpl(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  })
  if (!res.ok) {
    const errText = await res.text().catch(() => '')
    throw new Error(redactText(`HTTP ${res.status}: ${errText.slice(0, 500)}`, providers))
  }
  const data = await res.json()
  const parsed = parseTurnJson(provider, data, providers)
  if (parsed.usage) onUsage?.(parsed.usage)
  return parsed
}

export function turnBodyFor(provider, messages, system = '', reasoning = '', tools = [], stream = false, options = {}) {
  const effort = resolveEffortForModel(provider, reasoning)
  const budget = reasoningBudget(effort)
  const toolDefs = Array.isArray(tools) ? tools : []
  const maxOut = resolveMaxOutputTokens(provider, options?.maxOutputTokens)
  const hasTools = toolDefs.length > 0
  const toolChoicePart = formatToolChoiceForProtocol(provider.protocol, options?.toolChoice, hasTools)
  const respFormatPart = formatResponseFormatForProtocol(provider.protocol, options?.responseFormat)
  const temp = typeof options?.temperature === 'number' && Number.isFinite(options.temperature) ? options.temperature : undefined
  const topP = typeof options?.topP === 'number' && Number.isFinite(options.topP) ? options.topP : undefined
  const topK = typeof options?.topK === 'number' && Number.isFinite(options.topK) ? Math.floor(options.topK) : undefined
  const stopSeqs = Array.isArray(options?.stopSequences) && options.stopSequences.length
    ? options.stopSequences.map(String)
    : undefined

  if (provider.protocol === 'openai') {
    const list = Array.isArray(messages) ? messages : []
    const hasSys = list[0]?.role === 'system'
    return {
      model: provider.model,
      messages: [...(system && !hasSys ? [{ role: 'system', content: system }] : []), ...list],
      stream,
      ...(stream && options?.includeUsage ? { stream_options: { include_usage: true } } : {}),
      ...(maxOut ? { max_tokens: maxOut } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(topP !== undefined ? { top_p: topP } : {}),
      ...(stopSeqs ? { stop: stopSeqs } : {}),
      ...respFormatPart,
      ...(hasTools ? {
        tools: toolDefs.map(t => ({
          type: 'function',
          function: { name: t.name, description: t.description, parameters: t.parameters },
        })),
      } : {}),
      ...(hasTools || options?.toolChoice === 'none' ? toolChoicePart : {}),
    }
  }
  if (provider.protocol === 'openai-responses') {
    return {
      model: provider.model,
      instructions: system || undefined,
      input: Array.isArray(messages) ? messages : [],
      stream,
      max_output_tokens: maxOut || 8192,
      ...(effort && effort !== 'off' ? { reasoning: { effort, summary: 'auto' } } : {}),
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(topP !== undefined ? { top_p: topP } : {}),
      ...respFormatPart,
      ...(hasTools ? {
        tools: toolDefs.map(t => ({
          type: 'function',
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      } : {}),
      ...(hasTools || options?.toolChoice === 'none' ? toolChoicePart : {}),
    }
  }
  if (provider.protocol === 'anthropic') {
    const baseMax = maxOut || 8192
    return {
      model: provider.model,
      system: system || undefined,
      messages: Array.isArray(messages) ? messages : [],
      stream,
      max_tokens: budget ? Math.max(baseMax, budget + 4096) : baseMax,
      ...(budget
        ? { temperature: 1, thinking: { type: 'enabled', budget_tokens: budget } }
        : (temp !== undefined ? { temperature: temp } : {})),
      ...(!budget && topP !== undefined ? { top_p: topP } : {}),
      ...(!budget && topK !== undefined ? { top_k: topK } : {}),
      ...(stopSeqs ? { stop_sequences: stopSeqs } : {}),
      ...(hasTools ? {
        tools: toolDefs.map(t => ({
          name: t.name,
          description: t.description,
          input_schema: t.parameters,
        })),
      } : {}),
      ...(hasTools || options?.toolChoice === 'none' ? toolChoicePart : {}),
    }
  }
  const contents = (Array.isArray(messages) ? messages : []).map(m => {
    if (Array.isArray(m?.parts)) return { role: m.role === 'assistant' ? 'model' : (m.role || 'user'), parts: m.parts }
    const parts = []
    const imgs = cleanImages(m?.images, options)
    for (const img of imgs) parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } })
    const text = String(m?.content || '')
    if (text || !parts.length) parts.push({ text })
    return { role: m?.role === 'assistant' || m?.role === 'model' ? 'model' : 'user', parts }
  })
  const thinkingConfig = effort === 'off'
    ? { thinkingBudget: 0 }
    : (budget ? { thinkingBudget: budget, includeThoughts: true } : null)
  return {
    contents,
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    generationConfig: {
      maxOutputTokens: maxOut || 8192,
      ...(thinkingConfig ? { thinkingConfig } : {}),
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(topP !== undefined ? { topP } : {}),
      ...(topK !== undefined ? { topK } : {}),
      ...(stopSeqs ? { stopSequences: stopSeqs } : {}),
      ...respFormatPart,
    },
    ...(hasTools ? {
      tools: [{
        functionDeclarations: toolDefs.map(t => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      }],
    } : {}),
    ...(hasTools || options?.toolChoice === 'none' ? toolChoicePart : {}),
  }
}

function parseTurnJson(provider, data, providers) {
  const items = Array.isArray(data) ? data : [data]
  for (const item of items) {
    const errMsg = extractError(provider, item)
    if (errMsg) throw new Error(redactText(errMsg, providers))
  }
  const usage = extractUsage(provider, data)
  if (provider.protocol === 'openai') {
    const msg = data?.choices?.[0]?.message || {}
    const rawText = textFrom(msg.content)
    const explicitR = textFrom(msg.reasoning_content ?? msg.reasoning)
    let rText = explicitR
    let text = rawText
    if (!explicitR && rawText) {
      const split = splitLeadingThink(rawText)
      rText = split.reasoning
      text = split.text
    }
    const toolCalls = (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])
      .map((tc, idx) => ({
        id: tc?.id || `call_${idx}`,
        name: tc?.function?.name || '',
        arguments: safeParseArgs(tc?.function?.arguments),
      }))
      .filter(tc => tc.name)
    return { protocol: 'openai', text, reasoning: rText, toolCalls, rawAssistant: msg, finishReason: String(data?.choices?.[0]?.finish_reason || ''), usage }
  }
  if (provider.protocol === 'openai-responses') {
    const output = Array.isArray(data?.output) ? data.output : []
    const finishReason = responseIncomplete(data) || String(data?.status || '')
    rejectTruncatedResponseCalls(finishReason, output)
    const rText = extractReasoning(provider, data)
    const text = extractDelta(provider, data, { streaming: false })
    const toolCalls = output
      .filter(item => item?.type === 'function_call' && item?.name)
      .map((item, idx) => ({
        id: item.call_id || item.id || `resp_fc_${idx}`,
        name: item.name,
        arguments: safeParseArgs(item.arguments),
      }))
    return { protocol: 'openai-responses', text, reasoning: rText, toolCalls, rawOutput: output, finishReason, usage }
  }
  if (provider.protocol === 'anthropic') {
    const content = Array.isArray(data?.content) ? data.content : []
    const rText = extractReasoning(provider, data)
    const text = extractDelta(provider, data, { streaming: false })
    const toolCalls = content
      .filter(b => b?.type === 'tool_use' && b?.name)
      .map((b, idx) => ({
        id: b.id || `anth_tu_${idx}`,
        name: b.name,
        arguments: safeParseArgs(b.input),
      }))
    return { protocol: 'anthropic', text, reasoning: rText, toolCalls, rawContent: content, finishReason: String(data?.stop_reason || ''), usage }
  }
  const parts = items.flatMap(item => Array.isArray(item?.candidates?.[0]?.content?.parts) ? item.candidates[0].content.parts : [])
  const rText = extractReasoning(provider, items)
  const text = parts.filter(p => p && p.thought !== true && !p.functionCall).map(p => p.text || '').join('')
  const toolCalls = parts
    .filter(p => p?.functionCall?.name)
    .map((p, idx) => ({
      id: p.functionCall.id || `gem_fc_${idx}`,
      name: p.functionCall.name,
      arguments: safeParseArgs(p.functionCall.args),
    }))
  const gemReason = String(items.findLast(item => item?.candidates?.[0]?.finishReason)?.candidates[0].finishReason || '')
  return { protocol: 'gemini', text, reasoning: rText, toolCalls, rawParts: parts, finishReason: gemReason, usage }
}

export async function streamTurnWithTools({
  ref,
  messages,
  system = '',
  reasoning = '',
  tools = [],
  toolChoice,
  responseFormat,
  maxOutputTokens,
  temperature,
  topP,
  topK,
  stopSequences,
  maxImages,
  allowAllMedia = false,
  includeUsage = false,
  onDelta,
  onReasoning,
  onToolDelta,
  onUsage,
  onActivity,
  onConnected,
  onKeepalive,
  fetchImpl = fetch,
  signal,
  idleTimeoutMs = 240_000,
  keepaliveTimeoutMs = 420_000,
  providers = loadCatalog(),
}) {
  const provider = typeof ref === 'object' && ref?.protocol ? ref : resolveModelRef(ref, providers)
  const { url, headers } = endpointFor(provider)
  const body = turnBodyFor(provider, messages, system, reasoning, tools, true, {
    toolChoice,
    responseFormat,
    maxOutputTokens,
    temperature,
    topP,
    topK,
    stopSequences,
    maxImages,
    allowAllMedia,
    includeUsage,
  })
  const startedAt = Date.now()

  const idleAc = new AbortController()
  const combinedSignal = signal ? AbortSignal.any([signal, idleAc.signal]) : idleAc.signal
  let idleTimer = null
  const bumpIdle = () => {
    if (idleTimer) clearTimeout(idleTimer)
    if (idleTimeoutMs > 0) {
      idleTimer = setTimeout(() => idleAc.abort(new Error(`供应商流式响应空闲超时（${Math.round(idleTimeoutMs / 1000)} 秒无新数据）`)), idleTimeoutMs)
    }
  }
  bumpIdle()

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: combinedSignal,
    })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(redactText(`HTTP ${res.status}: ${errText.slice(0, 500)}`, providers))
    }
    onConnected?.()
    const contentType = (res.headers.get('content-type') || '').toLowerCase()
    if (!contentType.includes('text/event-stream')) {
      const data = await res.json()
      const parsed = parseTurnJson(provider, data, providers)
      if (parsed.reasoning) onReasoning?.(parsed.reasoning, parsed.reasoning)
      if (parsed.text) onDelta?.(parsed.text, parsed.text)
      if (parsed.usage) onUsage?.(parsed.usage)
      return parsed
    }

    let full = ''
    let reasoningFull = ''
    let usage = null
    let receivedPayload = false
    let keepaliveCount = 0
    const emit = text => { if (text) { receivedPayload = true; full += text; onDelta?.(text, full) } }
    const emitReasoning = text => { if (text) { receivedPayload = true; reasoningFull += text; onReasoning?.(text, reasoningFull) } }
    const recordUsage = payload => {
      const nextUsage = extractUsage(provider, payload, usage)
      if (nextUsage) {
        usage = nextUsage
        onUsage?.(usage)
      }
    }
    const splitter = provider.protocol === 'openai' ? createThinkSplitter(emitReasoning, emit) : null

    const oaiToolMap = new Map()
    const respItemsById = new Map()
    const respItemKeyByIndex = new Map()
    let respFinalOutput = null
    const anthBlocks = new Map()
    const gemParts = []
    let finishReason = ''

    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let dataLines = []
    let firstChunk = true

    const flush = () => {
      if (!dataLines.length) return
      const raw = dataLines.join('\n').trim()
      dataLines = []
      if (!raw || raw === '[DONE]') return
      let payload
      try { payload = JSON.parse(raw) } catch { return }
      const errMsg = extractError(provider, payload)
      if (errMsg) throw new Error(redactText(errMsg, providers))
      recordUsage(payload)

      if (provider.protocol === 'openai') {
        const fr = payload?.choices?.[0]?.finish_reason
        if (fr) finishReason = String(fr)
        const rText = extractReasoning(provider, payload)
        if (rText) emitReasoning(rText)
        const dText = extractDelta(provider, payload, { streaming: true })
        if (dText) {
          if (splitter && (splitter.isActive() || !reasoningFull)) splitter.push(dText)
          else emit(dText)
        }
        const deltaCalls = payload?.choices?.[0]?.delta?.tool_calls
        const msgCalls = payload?.choices?.[0]?.message?.tool_calls
        for (const tc of [...(Array.isArray(deltaCalls) ? deltaCalls : []), ...(Array.isArray(msgCalls) ? msgCalls : [])]) {
          const idx = tc?.index ?? oaiToolMap.size
          const cur = oaiToolMap.get(idx) || { id: '', name: '', args: '' }
          if (tc?.id) cur.id = tc.id
          if (tc?.function?.name) cur.name += tc.function.name
          if (typeof tc?.function?.arguments === 'string') cur.args += tc.function.arguments
          else if (tc?.function?.arguments && typeof tc.function.arguments === 'object') cur.args = JSON.stringify(tc.function.arguments)
          oaiToolMap.set(idx, cur)
          if (cur.name) { receivedPayload = true; onToolDelta?.({ index: idx, id: cur.id, name: cur.name, argsChars: cur.args.length }) }
        }
        return
      }

      if (provider.protocol === 'openai-responses') {
        const fr = responseIncomplete(payload) || payload?.response?.status
        if (fr && ['response.completed', 'response.incomplete'].includes(payload?.type)) finishReason = String(fr)
        const rText = extractReasoning(provider, payload)
        if (rText) emitReasoning(rText)
        const dText = extractDelta(provider, payload, { streaming: true })
        if (dText) emit(dText)
        if (payload?.type === 'response.output_item.added' && payload?.item) {
          const itemKey = payload.item.id || payload.item.call_id || `idx_${payload.output_index ?? respItemsById.size}`
          const item = { ...payload.item, id: itemKey, arguments: payload.item.arguments || '' }
          respItemsById.set(itemKey, item)
          if (payload.output_index !== undefined && payload.output_index !== null) {
            respItemKeyByIndex.set(payload.output_index, itemKey)
          }
          if (item.type === 'function_call' && item.name) {
            receivedPayload = true
            onToolDelta?.({ index: payload.output_index ?? (respItemsById.size - 1), id: item.call_id || item.id, name: item.name, argsChars: String(item.arguments || '').length })
          }
        } else if (payload?.type === 'response.function_call_arguments.delta' && (payload?.item_id || payload?.output_index !== undefined)) {
          const itemKey = (payload.item_id && respItemsById.has(payload.item_id))
            ? payload.item_id
            : ((payload.output_index !== undefined && respItemKeyByIndex.has(payload.output_index))
              ? respItemKeyByIndex.get(payload.output_index)
              : (payload.item_id || `idx_${payload.output_index}`))
          const cur = respItemsById.get(itemKey) || { type: 'function_call', id: itemKey, call_id: itemKey, name: '', arguments: '' }
          cur.arguments = `${cur.arguments || ''}${payload.delta || ''}`
          respItemsById.set(itemKey, cur)
          if (payload.output_index !== undefined && payload.output_index !== null) {
            respItemKeyByIndex.set(payload.output_index, itemKey)
          }
          if (cur.name) { receivedPayload = true; onToolDelta?.({ index: payload.output_index ?? 0, id: cur.call_id || cur.id, name: cur.name, argsChars: cur.arguments.length }) }
        } else if (payload?.type === 'response.function_call_arguments.done' && (payload?.item_id || payload?.output_index !== undefined)) {
          const itemKey = (payload.item_id && respItemsById.has(payload.item_id))
            ? payload.item_id
            : ((payload.output_index !== undefined && respItemKeyByIndex.has(payload.output_index))
              ? respItemKeyByIndex.get(payload.output_index)
              : (payload.item_id || `idx_${payload.output_index}`))
          const cur = respItemsById.get(itemKey) || { type: 'function_call', id: itemKey, call_id: itemKey, name: payload.name || '', arguments: '' }
          if (payload.name && !cur.name) cur.name = payload.name
          if (typeof payload.arguments === 'string') cur.arguments = payload.arguments
          respItemsById.set(itemKey, cur)
          if (payload.output_index !== undefined && payload.output_index !== null) {
            respItemKeyByIndex.set(payload.output_index, itemKey)
          }
        } else if (payload?.type === 'response.output_item.done' && payload?.item) {
          const itemKey = (payload.item.id && respItemsById.has(payload.item.id))
            ? payload.item.id
            : ((payload.output_index !== undefined && respItemKeyByIndex.has(payload.output_index))
              ? respItemKeyByIndex.get(payload.output_index)
              : (payload.item.id || payload.item.call_id || `idx_${payload.output_index ?? respItemsById.size}`))
          const prev = respItemsById.get(itemKey)
          const merged = prev
            ? { ...prev, ...payload.item, arguments: payload.item.arguments || prev.arguments || '' }
            : payload.item
          respItemsById.set(itemKey, merged)
          if (payload.output_index !== undefined && payload.output_index !== null) {
            respItemKeyByIndex.set(payload.output_index, itemKey)
          }
        } else if (['response.completed', 'response.incomplete'].includes(payload?.type) && Array.isArray(payload?.response?.output)) {
          respFinalOutput = payload.response.output
        }
        return
      }

      if (provider.protocol === 'anthropic') {
        const sr = payload?.delta?.stop_reason || payload?.message?.stop_reason
        if (sr) finishReason = String(sr)
        if (payload?.type === 'content_block_start' && payload?.content_block) {
          const idx = payload.index ?? anthBlocks.size
          const block = { ...payload.content_block, _json: '' }
          anthBlocks.set(idx, block)
          if (block.type === 'tool_use' && block.name) {
            receivedPayload = true
            onToolDelta?.({ index: idx, id: block.id || '', name: block.name, argsChars: 0 })
          }
        } else if (payload?.type === 'content_block_delta') {
          const idx = payload.index ?? 0
          const block = anthBlocks.get(idx)
          if (payload?.delta?.type === 'thinking_delta') {
            const t = textFrom(payload.delta.thinking)
            emitReasoning(t)
            if (block) block.thinking = `${block.thinking || ''}${t}`
          } else if (payload?.delta?.type === 'text_delta') {
            const t = payload.delta.text || ''
            emit(t)
            if (block) block.text = `${block.text || ''}${t}`
          } else if (payload?.delta?.type === 'input_json_delta' && block) {
            block._json = `${block._json || ''}${payload.delta.partial_json || ''}`
            if (block.type === 'tool_use' && block.name) {
              receivedPayload = true
              onToolDelta?.({ index: idx, id: block.id || '', name: block.name, argsChars: block._json.length })
            }
          }
        } else if (payload?.type === 'content_block_stop') {
          const block = anthBlocks.get(payload.index)
          if (block && block.type === 'tool_use' && block._json) {
            block.input = safeParseArgs(block._json)
          }
        }
        return
      }

      const gemFr = payload?.candidates?.[0]?.finishReason
      if (gemFr) finishReason = String(gemFr)
      const parts = payload?.candidates?.[0]?.content?.parts
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (!p) continue
          gemParts.push(p)
          if (p.thought === true) emitReasoning(p.text || '')
          else if (p.text) emit(p.text)
        }
      }
    }

    const processLine = line => {
      if (line === '') { flush(); return }
      if (line.startsWith(':')) {
        keepaliveCount += 1
        const elapsedMs = Date.now() - startedAt
        onKeepalive?.({ count: keepaliveCount, elapsedMs })
        if (!receivedPayload && keepaliveTimeoutMs > 0 && elapsedMs >= keepaliveTimeoutMs) {
          throw new Error('上游长时间仅返回保活心跳，未输出有效内容，请重试或降低推理强度。')
        }
        return
      }
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
    }

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bumpIdle()
      onActivity?.()
      let chunkText = decoder.decode(value, { stream: true })
      if (firstChunk) {
        firstChunk = false
        if (chunkText.charCodeAt(0) === 0xfeff) chunkText = chunkText.slice(1)
      }
      buffer += chunkText
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''
      for (const line of lines) processLine(line)
    }
    buffer += decoder.decode()
    if (buffer) {
      for (const line of buffer.split(/\r?\n/)) processLine(line)
    }
    flush()
    splitter?.end()

    if (provider.protocol === 'openai') {
      const toolCalls = [...oaiToolMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, tc], idx) => ({
          id: tc.id || `call_${idx}`,
          name: tc.name,
          arguments: safeParseArgs(tc.args),
          _rawArgs: tc.args,
        }))
        .filter(tc => tc.name)
      const rawAssistant = {
        role: 'assistant',
        content: full || null,
        ...(toolCalls.length ? {
          tool_calls: toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc._rawArgs || JSON.stringify(tc.arguments) },
          })),
        } : {}),
      }
      return {
        protocol: 'openai',
        text: full,
        reasoning: reasoningFull,
        toolCalls: toolCalls.map(({ _rawArgs, ...rest }) => rest),
        rawAssistant,
        finishReason,
        usage,
      }
    }

    if (provider.protocol === 'openai-responses') {
      const streamedOutput = [...respItemsById.values()]
      const rawOutput = respFinalOutput?.length
        ? respFinalOutput.map(item => {
            if (item?.type !== 'function_call' || item.arguments) return item
            const streamed = (item.id && respItemsById.get(item.id))
              || streamedOutput.find(s => s?.type === 'function_call' && ((item.call_id && s.call_id === item.call_id) || (item.id && s.id === item.id)))
            return streamed?.arguments ? { ...item, arguments: streamed.arguments } : item
          })
        : streamedOutput
      rejectTruncatedResponseCalls(finishReason, rawOutput, streamedOutput)
      const toolCalls = rawOutput
        .filter(item => item?.type === 'function_call' && item?.name)
        .map((item, idx) => ({
          id: item.call_id || item.id || `resp_fc_${idx}`,
          name: item.name,
          arguments: safeParseArgs(item.arguments),
        }))
      return { protocol: 'openai-responses', text: full, reasoning: reasoningFull, toolCalls, rawOutput, finishReason, usage }
    }

    if (provider.protocol === 'anthropic') {
      const rawContent = [...anthBlocks.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, b]) => {
          const { _json, ...clean } = b
          if (clean.type === 'tool_use' && _json && !clean.input) clean.input = safeParseArgs(_json)
          return clean
        })
      const toolCalls = rawContent
        .filter(b => b?.type === 'tool_use' && b?.name)
        .map((b, idx) => ({
          id: b.id || `anth_tu_${idx}`,
          name: b.name,
          arguments: safeParseArgs(b.input),
        }))
      return { protocol: 'anthropic', text: full, reasoning: reasoningFull, toolCalls, rawContent, finishReason, usage }
    }

    const toolCalls = gemParts
      .filter(p => p?.functionCall?.name)
      .map((p, idx) => ({
        id: p.functionCall.id || `gem_fc_${idx}`,
        name: p.functionCall.name,
        arguments: safeParseArgs(p.functionCall.args),
      }))
    return { protocol: 'gemini', text: full, reasoning: reasoningFull, toolCalls, rawParts: gemParts, finishReason, usage }
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
  }
}

export async function probeModel(refOrQuery, { providers = loadCatalog(), timeoutMs = 15_000, healthStore = defaultHealthStore() } = {}) {
  const provider = resolveModelRef(refOrQuery, providers)
  const resolvedRef = `${provider.id}::${provider.model}`
  const startedAt = Date.now()
  try {
    await completeTurn({
      ref: { ...provider, maxTokens: 16 },
      messages: [{ role: 'user', content: 'Reply with OK' }],
      system: 'Reply briefly with OK.',
      signal: AbortSignal.timeout(timeoutMs),
      providers,
    })
    const latencyMs = Date.now() - startedAt
    recordSuccess(resolvedRef, latencyMs, healthStore)
    return { ref: resolvedRef, ok: true, latencyMs }
  } catch (error) {
    const latencyMs = Date.now() - startedAt
    const err = redactText(error?.message || error, providers)
    recordFailure(resolvedRef, err, healthStore)
    return { ref: resolvedRef, ok: false, latencyMs, error: err }
  }
}

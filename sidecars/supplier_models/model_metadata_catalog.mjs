import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_METADATA_CACHE_PATH = join(
  homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  'agy-supplier-models',
  'public-model-catalog-cache.json',
)

export const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000

export const PUBLIC_METADATA_SOURCES = Object.freeze({
  modelsDev: 'https://models.dev/api.json',
  openRouter: 'https://openrouter.ai/api/v1/models',
  litellm: 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
})

const CATALOG_VERSION = 1

const CANONICAL_EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

const EFFORT_ALIASES = Object.freeze({
  off: 'off',
  none: 'off',
  disabled: 'off',
  disable: 'off',
  minimal: 'minimal',
  min: 'minimal',
  low: 'low',
  medium: 'medium',
  med: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  extra_high: 'xhigh',
  'extra-high': 'xhigh',
  very_high: 'xhigh',
  'very-high': 'xhigh',
  max: 'max',
  maximum: 'max',
})

const FIRST_PARTY_PROVIDERS = new Set([
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'xai',
  'x-ai',
  'mistral',
  'mistralai',
  'zhipu',
  'zai',
  'z-ai',
  'alibaba',
  'qwen',
  'moonshotai',
  'moonshot',
  'minimax',
  'cohere',
  'meta',
  'meta-llama',
  'nvidia',
  'perplexity',
  'baidu',
  'tencent',
  'bytedance',
  'stepfun',
  '01-ai',
  'xiaomi',
  'meituan',
])

const PROXY_PROVIDERS = new Set([
  'openrouter',
  'vercel',
  'cloudflare-ai-gateway',
  'cloudflare-workers-ai',
  'helicone',
  'portkey',
  'requesty',
  'togetherai',
  'together_ai',
  'fireworks-ai',
  'fireworks_ai',
  'deepinfra',
  'nebius',
  'novita-ai',
  'siliconflow',
  'opencode',
  'github-models',
  'github-copilot',
  'cursor',
  'poe',
  'azure',
  'azure_ai',
  'bedrock',
  'bedrock_converse',
  'amazon-bedrock',
  'vertex_ai',
  'google-vertex',
  'google-vertex-anthropic',
  'replicate',
  'abacus',
  'baseten',
  'cerebras',
  'groq',
  'sambanova',
  'featherless',
  'chutes',
  'hyperbolic',
  'lambda',
  'lepton',
  'anyscale',
  'perplexity-proxy',
  'litellm_proxy',
  'databricks',
  'snowflake',
  'watsonx',
  'sagemaker',
  'hosted_vllm',
  'vllm',
  'ollama',
  'lm_studio',
])

const PROVIDER_ALIASES = Object.freeze({
  openai: ['openai'],
  anthropic: ['anthropic'],
  claude: ['anthropic'],
  google: ['google'],
  gemini: ['google'],
  deepseek: ['deepseek'],
  xai: ['xai', 'x-ai'],
  'x-ai': ['x-ai', 'xai'],
  grok: ['xai', 'x-ai'],
  qwen: ['qwen', 'alibaba'],
  alibaba: ['alibaba', 'qwen'],
  dashscope: ['qwen', 'alibaba'],
  glm: ['z-ai', 'zai', 'zhipu'],
  zhipu: ['zhipu', 'z-ai', 'zai'],
  zhipuai: ['zhipu', 'z-ai', 'zai'],
  zai: ['zai', 'z-ai', 'zhipu'],
  'z-ai': ['z-ai', 'zai', 'zhipu'],
  moonshot: ['moonshotai', 'moonshot'],
  moonshotai: ['moonshotai', 'moonshot'],
  kimi: ['moonshotai', 'moonshot'],
  minimax: ['minimax'],
  mistral: ['mistral', 'mistralai'],
  mistralai: ['mistralai', 'mistral'],
  cohere: ['cohere'],
  meta: ['meta-llama', 'meta'],
})

const PROTOCOL_DEFAULT_PROVIDERS = Object.freeze({
  anthropic: ['anthropic'],
  gemini: ['google'],
  openai: ['openai'],
  'openai-responses': ['openai'],
})

const LITELLM_SKIP_MODES = new Set([
  'embedding',
  'image_generation',
  'audio_transcription',
  'audio_speech',
  'moderation',
  'rerank',
  'search',
  'ocr',
  'video_generation',
])

const IMAGE_MIME_TYPES = Object.freeze({
  'image/png': true,
  'image/jpeg': true,
  'image/webp': true,
  'image/gif': true,
})

const TRAILING_COLON_TAG_RE = /:[a-z0-9._-]+$/i
const TRAILING_AT_SNAPSHOT_RE = /@[a-z0-9._-]+$/i
const TRAILING_FULL_DATE_RE = /[-_](?:20\d{2}[-_]?(?:0[1-9]|1[0-2])[-_]?(?:0[1-9]|[12]\d|3[01]))$/
const TRAILING_MMDD_RE = /[-_](?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/
const TRAILING_CHANNEL_TAG_RE = /[-_](?:preview|latest|beta|alpha|experimental|exp|stable|rc\d*|instruct|chat|base|00\d)$/i
const TRAILING_VARIANT_TIER_RE = /[-_](?:flash|pro|lite|mini|nano|turbo|air|plus|max|ultra|coder|thinking|reasoner|reasoning|distill|fast|standard)$/i

const mtimeCache = new Map()

function positiveInt(value) {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return undefined
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

function normalizeEffortToken(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined
  const key = String(raw).trim().toLowerCase()
  if (!key) return undefined
  return EFFORT_ALIASES[key]
}

function canonicalizeEfforts(rawEfforts) {
  if (!Array.isArray(rawEfforts) || rawEfforts.length === 0) return undefined
  const seen = new Set()
  for (const item of rawEfforts) {
    const normalized = normalizeEffortToken(item)
    if (normalized) seen.add(normalized)
  }
  if (seen.size === 0) return undefined
  return CANONICAL_EFFORT_ORDER.filter(effort => seen.has(effort))
}

function normalizeKey(raw) {
  if (typeof raw !== 'string') return ''
  return raw.trim().toLowerCase()
}

function stripProviderPrefix(key) {
  const norm = normalizeKey(key)
  if (!norm) return ''
  const slashIdx = norm.lastIndexOf('/')
  return slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm
}

function extractTopPrefix(key) {
  const norm = normalizeKey(key)
  const slashIdx = norm.indexOf('/')
  return slashIdx > 0 ? norm.slice(0, slashIdx) : ''
}

function compactEntry(raw) {
  if (!raw || typeof raw !== 'object') return null
  const out = {}
  const contextWindow = positiveInt(raw.contextWindow)
  if (contextWindow !== undefined) out.contextWindow = contextWindow
  const maxOutputTokens = positiveInt(raw.maxOutputTokens)
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens
  if (typeof raw.supportsImages === 'boolean') out.supportsImages = raw.supportsImages
  if (typeof raw.supportsPdf === 'boolean') out.supportsPdf = raw.supportsPdf
  if (typeof raw.supportsThinking === 'boolean') out.supportsThinking = raw.supportsThinking
  const reasoningEfforts = canonicalizeEfforts(raw.reasoningEfforts)
  if (reasoningEfforts && reasoningEfforts.length > 0) out.reasoningEfforts = reasoningEfforts
  const defaultEffort = normalizeEffortToken(raw.defaultEffort)
  if (defaultEffort) out.defaultEffort = defaultEffort
  if (typeof raw.source === 'string' && raw.source.trim()) out.source = raw.source.trim()

  const hasData = (
    out.contextWindow !== undefined
    || out.maxOutputTokens !== undefined
    || out.supportsImages !== undefined
    || out.supportsPdf !== undefined
    || out.supportsThinking !== undefined
    || out.reasoningEfforts !== undefined
    || out.defaultEffort !== undefined
  )
  return hasData ? out : null
}

function entryRichnessScore(entry) {
  if (!entry) return 0
  let score = 0
  if (entry.contextWindow !== undefined) score += 2
  if (entry.maxOutputTokens !== undefined) score += 2
  if (entry.supportsImages !== undefined) score += 1
  if (entry.supportsPdf !== undefined) score += 1
  if (entry.supportsThinking !== undefined) score += 1
  if (Array.isArray(entry.reasoningEfforts) && entry.reasoningEfforts.length > 0) score += 4
  if (entry.defaultEffort !== undefined) score += 2
  return score
}

function mergeTwoEntries(primary, secondary) {
  if (!primary) return secondary ? { ...secondary, ...(secondary.reasoningEfforts ? { reasoningEfforts: [...secondary.reasoningEfforts] } : {}) } : null
  if (!secondary) return { ...primary, ...(primary.reasoningEfforts ? { reasoningEfforts: [...primary.reasoningEfforts] } : {}) }
  const merged = {
    ...(primary.contextWindow !== undefined
      ? { contextWindow: primary.contextWindow }
      : secondary.contextWindow !== undefined ? { contextWindow: secondary.contextWindow } : {}),
    ...(primary.maxOutputTokens !== undefined
      ? { maxOutputTokens: primary.maxOutputTokens }
      : secondary.maxOutputTokens !== undefined ? { maxOutputTokens: secondary.maxOutputTokens } : {}),
    ...(primary.supportsImages !== undefined
      ? { supportsImages: primary.supportsImages }
      : secondary.supportsImages !== undefined ? { supportsImages: secondary.supportsImages } : {}),
    ...(primary.supportsPdf !== undefined
      ? { supportsPdf: primary.supportsPdf }
      : secondary.supportsPdf !== undefined ? { supportsPdf: secondary.supportsPdf } : {}),
    ...(primary.supportsThinking !== undefined
      ? { supportsThinking: primary.supportsThinking }
      : secondary.supportsThinking !== undefined ? { supportsThinking: secondary.supportsThinking } : {}),
    ...(Array.isArray(primary.reasoningEfforts) && primary.reasoningEfforts.length > 0
      ? { reasoningEfforts: [...primary.reasoningEfforts] }
      : Array.isArray(secondary.reasoningEfforts) && secondary.reasoningEfforts.length > 0
        ? { reasoningEfforts: [...secondary.reasoningEfforts] }
        : {}),
    ...(primary.defaultEffort !== undefined
      ? { defaultEffort: primary.defaultEffort }
      : secondary.defaultEffort !== undefined ? { defaultEffort: secondary.defaultEffort } : {}),
    source: primary.source || secondary.source,
  }
  return merged
}

function isEntrySubsumedBy(candidate, base) {
  if (!candidate || !base) return false
  if (candidate.contextWindow !== undefined && candidate.contextWindow !== base.contextWindow) return false
  if (candidate.maxOutputTokens !== undefined && candidate.maxOutputTokens !== base.maxOutputTokens) return false
  if (candidate.supportsImages !== undefined && candidate.supportsImages !== base.supportsImages) return false
  if (candidate.supportsPdf !== undefined && candidate.supportsPdf !== base.supportsPdf) return false
  if (candidate.supportsThinking !== undefined && candidate.supportsThinking !== base.supportsThinking) return false
  if (candidate.defaultEffort !== undefined && candidate.defaultEffort !== base.defaultEffort) return false
  if (candidate.reasoningEfforts !== undefined) {
    const eb = base.reasoningEfforts
    if (!eb || candidate.reasoningEfforts.length !== eb.length) return false
    for (let i = 0; i < candidate.reasoningEfforts.length; i++) {
      if (candidate.reasoningEfforts[i] !== eb[i]) return false
    }
  }
  return true
}

function registerWeighted(bucket, key, entry, weight) {
  const norm = normalizeKey(key)
  if (!norm || !entry) return
  const existing = bucket.get(norm)
  if (!existing) {
    bucket.set(norm, { entry, weight })
    return
  }
  if (weight > existing.weight) {
    bucket.set(norm, { entry: mergeTwoEntries(entry, existing.entry), weight })
    return
  }
  if (weight < existing.weight) {
    bucket.set(norm, { entry: mergeTwoEntries(existing.entry, entry), weight: existing.weight })
    return
  }
  const newScore = entryRichnessScore(entry)
  const oldScore = entryRichnessScore(existing.entry)
  if (newScore > oldScore) {
    bucket.set(norm, { entry: mergeTwoEntries(entry, existing.entry), weight })
  } else {
    bucket.set(norm, { entry: mergeTwoEntries(existing.entry, entry), weight })
  }
}

function bucketToPlainMap(bucket) {
  const out = {}
  for (const [key, { entry }] of bucket.entries()) {
    out[key] = entry
  }
  return out
}

function parseModelsDevReasoning(model) {
  const options = Array.isArray(model?.reasoning_options) ? model.reasoning_options : []
  let effortValues = []
  let defaultEffort
  let hasToggle = false
  let hasBudgetTokens = false

  for (const opt of options) {
    if (!opt || typeof opt !== 'object') continue
    const type = String(opt.type || '').trim().toLowerCase()
    if (type === 'effort') {
      if (Array.isArray(opt.values)) {
        for (const v of opt.values) effortValues.push(v)
      }
      if (defaultEffort === undefined && opt.default !== undefined) {
        defaultEffort = normalizeEffortToken(opt.default)
      }
    } else if (type === 'toggle') {
      hasToggle = true
    } else if (type === 'budget_tokens') {
      hasBudgetTokens = true
    }
  }

  let reasoningEfforts
  const normalizedEffortValues = canonicalizeEfforts(effortValues)
  if (normalizedEffortValues && normalizedEffortValues.length > 0) {
    const combined = hasToggle ? [...normalizedEffortValues, 'off'] : normalizedEffortValues
    reasoningEfforts = canonicalizeEfforts(combined)
  } else if (hasBudgetTokens) {
    const base = ['low', 'medium', 'high', 'max']
    reasoningEfforts = canonicalizeEfforts(hasToggle ? ['off', ...base] : base)
  } else if (hasToggle) {
    reasoningEfforts = ['off', 'high']
  }

  let supportsThinking
  if (typeof model?.reasoning === 'boolean') {
    supportsThinking = model.reasoning
  } else if (options.length > 0 || (reasoningEfforts && reasoningEfforts.length > 0)) {
    supportsThinking = true
  }

  if (supportsThinking === false && options.length === 0) {
    reasoningEfforts = undefined
    defaultEffort = undefined
  }

  if (defaultEffort === undefined && model?.default_reasoning_effort !== undefined) {
    defaultEffort = normalizeEffortToken(model.default_reasoning_effort)
  }

  return { supportsThinking, reasoningEfforts, defaultEffort }
}

export function parseModelsDevPayload(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return {}
  const bucket = new Map()

  for (const [rawProviderKey, providerObj] of Object.entries(json)) {
    if (!providerObj || typeof providerObj !== 'object') continue
    const models = providerObj.models
    if (!models || typeof models !== 'object' || Array.isArray(models)) continue
    const providerKey = normalizeKey(providerObj.id || rawProviderKey)

    const isFirstParty = FIRST_PARTY_PROVIDERS.has(providerKey)
    const isProxy = PROXY_PROVIDERS.has(providerKey)

    for (const [rawModelKey, model] of Object.entries(models)) {
      if (!model || typeof model !== 'object') continue
      const modelId = normalizeKey(model.id || rawModelKey)
      if (!modelId) continue

      const inputModalities = Array.isArray(model.modalities?.input)
        ? new Set(model.modalities.input.map(x => String(x || '').trim().toLowerCase()))
        : null
      const supportsImages = inputModalities ? inputModalities.has('image') : undefined
      const supportsPdf = inputModalities
        ? (inputModalities.has('pdf') || inputModalities.has('file') || inputModalities.has('document'))
        : undefined

      const contextWindow = positiveInt(model.limit?.context ?? model.limit?.input)
      const maxOutputTokens = positiveInt(model.limit?.output)
      const { supportsThinking, reasoningEfforts, defaultEffort } = parseModelsDevReasoning(model)

      const entry = compactEntry({
        contextWindow,
        maxOutputTokens,
        supportsImages,
        supportsPdf,
        supportsThinking,
        reasoningEfforts,
        defaultEffort,
        source: 'models.dev',
      })
      if (!entry) continue

      const canonicalId = normalizeKey(model.canonical_model_id)
      const canonicalPrefix = extractTopPrefix(canonicalId)
      const exactCanonicalOwner = Boolean(canonicalPrefix && canonicalPrefix === providerKey)
      const baseWeight = exactCanonicalOwner ? 4 : isFirstParty ? 3 : isProxy ? 0 : 1
      const hasVariantTag = TRAILING_COLON_TAG_RE.test(modelId)
      const bareWeight = hasVariantTag ? Math.max(0, baseWeight - 2) : baseWeight

      if (canonicalId) {
        registerWeighted(bucket, canonicalId, entry, baseWeight + 1)
      }
      if (modelId.includes('/')) {
        registerWeighted(bucket, modelId, entry, baseWeight)
      } else if (providerKey) {
        registerWeighted(bucket, `${providerKey}/${modelId}`, entry, baseWeight)
      }

      const bareFromCanonical = canonicalId ? stripProviderPrefix(canonicalId) : ''
      const bareFromModel = stripProviderPrefix(modelId)
      if (bareFromCanonical) {
        registerWeighted(bucket, bareFromCanonical, entry, bareWeight + 1)
      }
      if (bareFromModel && bareFromModel !== bareFromCanonical) {
        registerWeighted(bucket, bareFromModel, entry, bareWeight)
      }
    }
  }

  return bucketToPlainMap(bucket)
}

export function parseOpenRouterPayload(json) {
  const list = Array.isArray(json)
    ? json
    : (json && typeof json === 'object' && Array.isArray(json.data) ? json.data : null)
  if (!list) return {}

  const bucket = new Map()

  for (const model of list) {
    if (!model || typeof model !== 'object') continue
    const id = normalizeKey(model.id)
    if (!id) continue

    const contextWindow = positiveInt(model.top_provider?.context_length ?? model.context_length)
    const maxOutputTokens = positiveInt(model.top_provider?.max_completion_tokens ?? model.max_completion_tokens)

    const inputModalities = Array.isArray(model.architecture?.input_modalities)
      ? new Set(model.architecture.input_modalities.map(x => String(x || '').trim().toLowerCase()))
      : null
    const supportsImages = inputModalities ? inputModalities.has('image') : undefined
    const supportsPdf = inputModalities
      ? (inputModalities.has('file') || inputModalities.has('pdf') || inputModalities.has('document'))
      : undefined

    const supportedParams = Array.isArray(model.supported_parameters)
      ? new Set(model.supported_parameters.map(x => String(x || '').trim().toLowerCase()))
      : null

    const reasoningObj = model.reasoning && typeof model.reasoning === 'object' ? model.reasoning : null
    const reasoningEfforts = canonicalizeEfforts(reasoningObj?.supported_efforts)
    const defaultEffort = normalizeEffortToken(reasoningObj?.default_effort)

    let supportsThinking
    if (reasoningObj || (reasoningEfforts && reasoningEfforts.length > 0)) {
      supportsThinking = true
    } else if (supportedParams) {
      supportsThinking = (
        supportedParams.has('reasoning')
        || supportedParams.has('include_reasoning')
        || supportedParams.has('reasoning_effort')
      )
    }

    const entry = compactEntry({
      contextWindow,
      maxOutputTokens,
      supportsImages,
      supportsPdf,
      supportsThinking,
      reasoningEfforts,
      defaultEffort,
      source: 'openrouter',
    })
    if (!entry) continue

    const isVariantTag = TRAILING_COLON_TAG_RE.test(id)
    const weight = isVariantTag ? 0 : 2

    registerWeighted(bucket, id, entry, weight)

    const canonicalSlug = normalizeKey(model.canonical_slug)
    if (canonicalSlug && canonicalSlug !== id) {
      registerWeighted(bucket, canonicalSlug, entry, weight)
    }

    const bareId = stripProviderPrefix(id)
    if (bareId && !isVariantTag) {
      registerWeighted(bucket, bareId, entry, weight)
    }
    const bareSlug = canonicalSlug ? stripProviderPrefix(canonicalSlug) : ''
    if (bareSlug && bareSlug !== bareId && !TRAILING_COLON_TAG_RE.test(bareSlug)) {
      registerWeighted(bucket, bareSlug, entry, weight - 1)
    }
  }

  return bucketToPlainMap(bucket)
}

function parseLitellmReasoning(raw) {
  let reasoningEfforts
  if (Array.isArray(raw.reasoning_effort_levels) && raw.reasoning_effort_levels.length > 0) {
    reasoningEfforts = canonicalizeEfforts(raw.reasoning_effort_levels)
  } else if (raw.supports_reasoning === true) {
    const efforts = []
    if (raw.supports_none_reasoning_effort === true) efforts.push('off')
    if (raw.supports_minimal_reasoning_effort === true) efforts.push('minimal')
    if (raw.supports_low_reasoning_effort !== false) efforts.push('low')
    efforts.push('medium', 'high')
    if (raw.supports_xhigh_reasoning_effort === true) efforts.push('xhigh')
    if (raw.supports_max_reasoning_effort === true) efforts.push('max')
    reasoningEfforts = canonicalizeEfforts(efforts)
  }

  let supportsThinking
  if (typeof raw.supports_reasoning === 'boolean') {
    supportsThinking = raw.supports_reasoning
  } else if (reasoningEfforts && reasoningEfforts.length > 0) {
    supportsThinking = true
  }

  const defaultEffort = normalizeEffortToken(raw.default_reasoning_effort)
  return { supportsThinking, reasoningEfforts, defaultEffort }
}

export function parseLitellmPayload(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return {}
  const bucket = new Map()

  for (const [rawKey, raw] of Object.entries(json)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const key = normalizeKey(rawKey)
    if (!key || key === 'sample_spec') continue

    const mode = typeof raw.mode === 'string' ? raw.mode.trim().toLowerCase() : ''
    if (mode && LITELLM_SKIP_MODES.has(mode)) continue

    const maxInput = positiveInt(raw.max_input_tokens)
    const maxTokens = positiveInt(raw.max_tokens)
    const contextWindow = maxInput ?? maxTokens
    const maxOutputTokens = positiveInt(raw.max_output_tokens) ?? (maxInput !== undefined ? maxTokens : undefined)

    const supportsImages = typeof raw.supports_vision === 'boolean' ? raw.supports_vision : undefined
    const supportsPdf = typeof raw.supports_pdf_input === 'boolean' ? raw.supports_pdf_input : undefined
    const { supportsThinking, reasoningEfforts, defaultEffort } = parseLitellmReasoning(raw)

    const entry = compactEntry({
      contextWindow,
      maxOutputTokens,
      supportsImages,
      supportsPdf,
      supportsThinking,
      reasoningEfforts,
      defaultEffort,
      source: 'litellm',
    })
    if (!entry) continue

    const prefix = extractTopPrefix(key)
    const isDirect = !prefix
    const isFirstParty = Boolean(prefix && FIRST_PARTY_PROVIDERS.has(prefix))
    const isProxy = Boolean(prefix && PROXY_PROVIDERS.has(prefix))
    const weight = isDirect ? 3 : isFirstParty ? 2 : isProxy ? 0 : 1

    registerWeighted(bucket, key, entry, weight)

    const bare = stripProviderPrefix(key)
    if (bare && bare !== key) {
      registerWeighted(bucket, bare, entry, weight)
    }
  }

  return bucketToPlainMap(bucket)
}

function looksLikeRawModelsDev(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  for (const val of Object.values(obj)) {
    if (!val || typeof val !== 'object') continue
    if (val.models && typeof val.models === 'object' && !Array.isArray(val.models)) return true
    if (typeof val.source === 'string') return false
  }
  return false
}

function looksLikeRawOpenRouter(obj) {
  if (Array.isArray(obj)) return true
  if (obj && typeof obj === 'object' && Array.isArray(obj.data)) return true
  return false
}

function looksLikeRawLitellm(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false
  for (const [k, val] of Object.entries(obj)) {
    if (k === 'sample_spec') return true
    if (!val || typeof val !== 'object') continue
    if (typeof val.source === 'string') return false
    if (
      'max_input_tokens' in val
      || 'max_output_tokens' in val
      || 'supports_vision' in val
      || 'supports_reasoning' in val
      || 'litellm_provider' in val
    ) {
      return true
    }
  }
  return false
}

function normalizeParsedSource(raw, detector, parser) {
  if (!raw || typeof raw !== 'object') return {}
  if (detector(raw)) return parser(raw)
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    const key = normalizeKey(k)
    const cleaned = compactEntry(v)
    if (key && cleaned) out[key] = cleaned
  }
  return out
}

export function buildUnifiedCatalogIndex({
  modelsDev,
  openRouter,
  litellm,
  updatedAt = new Date().toISOString(),
} = {}) {
  const mdMap = normalizeParsedSource(modelsDev, looksLikeRawModelsDev, parseModelsDevPayload)
  const orMap = normalizeParsedSource(openRouter, looksLikeRawOpenRouter, parseOpenRouterPayload)
  const llMap = normalizeParsedSource(litellm, looksLikeRawLitellm, parseLitellmPayload)

  const merged = {}
  const allKeys = new Set([
    ...Object.keys(mdMap),
    ...Object.keys(orMap),
    ...Object.keys(llMap),
  ])

  for (const key of allKeys) {
    let entry = null
    if (mdMap[key]) entry = mergeTwoEntries(entry, mdMap[key])
    if (orMap[key]) entry = mergeTwoEntries(entry, orMap[key])
    if (llMap[key]) entry = mergeTwoEntries(entry, llMap[key])
    if (entry) merged[key] = entry
  }

  // Prune redundant non-first-party proxy aliases whose capability is subsumed by the bare entry.
  const entries = {}
  for (const [key, entry] of Object.entries(merged)) {
    const prefix = extractTopPrefix(key)
    if (prefix) {
      const bare = stripProviderPrefix(key)
      const bareEntry = bare ? merged[bare] : null
      if (bareEntry && !FIRST_PARTY_PROVIDERS.has(prefix) && isEntrySubsumedBy(entry, bareEntry)) {
        continue
      }
    }
    entries[key] = entry
  }

  return {
    version: CATALOG_VERSION,
    updatedAt,
    sources: {
      modelsDev: { url: PUBLIC_METADATA_SOURCES.modelsDev, count: Object.keys(mdMap).length },
      openRouter: { url: PUBLIC_METADATA_SOURCES.openRouter, count: Object.keys(orMap).length },
      litellm: { url: PUBLIC_METADATA_SOURCES.litellm, count: Object.keys(llMap).length },
    },
    entries,
  }
}

function isValidCatalogIndex(obj) {
  return Boolean(
    obj
    && typeof obj === 'object'
    && !Array.isArray(obj)
    && obj.version === CATALOG_VERSION
    && obj.entries
    && typeof obj.entries === 'object'
    && !Array.isArray(obj.entries),
  )
}

export function loadCachedCatalogIndex(cachePath = DEFAULT_METADATA_CACHE_PATH) {
  if (!cachePath || typeof cachePath !== 'string') return null
  try {
    const st = statSync(cachePath)
    if (!st.isFile()) {
      mtimeCache.delete(cachePath)
      return null
    }
    const cached = mtimeCache.get(cachePath)
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.index
    }
    const raw = readFileSync(cachePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!isValidCatalogIndex(parsed)) {
      mtimeCache.delete(cachePath)
      return null
    }
    mtimeCache.set(cachePath, { mtimeMs: st.mtimeMs, size: st.size, index: parsed })
    return parsed
  } catch {
    mtimeCache.delete(cachePath)
    return null
  }
}

export function isCatalogCacheStale(index, ttlMs = DEFAULT_CACHE_TTL_MS) {
  if (!isValidCatalogIndex(index)) return true
  if (!index.updatedAt || typeof index.updatedAt !== 'string') return true
  const updatedMs = Date.parse(index.updatedAt)
  if (!Number.isFinite(updatedMs)) return true
  if (Object.keys(index.entries).length === 0) return true
  const effectiveTtl = Number(ttlMs)
  if (!Number.isFinite(effectiveTtl) || effectiveTtl <= 0) return true
  return (Date.now() - updatedMs) >= effectiveTtl
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const payload = JSON.stringify(data)
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  let renamed = false
  try {
    writeFileSync(tmp, payload, 'utf8')
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        renameSync(tmp, filePath)
        renamed = true
        break
      } catch {}
    }
    if (!renamed) {
      try { unlinkSync(tmp) } catch {}
      writeFileSync(filePath, payload, 'utf8')
    }
  } catch (err) {
    try { unlinkSync(tmp) } catch {}
    throw err
  }
  try {
    const st = statSync(filePath)
    mtimeCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, index: data })
  } catch {
    mtimeCache.delete(filePath)
  }
}

async function fetchJsonWithTimeout(url, { fetchImpl, timeoutMs }) {
  const controller = new AbortController()
  let timer
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { controller.abort() } catch {}
      reject(new Error(`Timeout after ${timeoutMs}ms`))
    }, timeoutMs)
  })
  try {
    const res = await Promise.race([
      fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      }),
      timeoutPromise,
    ])
    if (!res || !res.ok) {
      throw new Error(`HTTP ${res?.status ?? 'ERR'} ${res?.statusText || ''}`.trim())
    }
    const json = await Promise.race([res.json(), timeoutPromise])
    return json
  } finally {
    clearTimeout(timer)
  }
}

export async function refreshPublicMetadataCatalog({
  cachePath = DEFAULT_METADATA_CACHE_PATH,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  force = false,
  sources = PUBLIC_METADATA_SOURCES,
  ttlMs = DEFAULT_CACHE_TTL_MS,
} = {}) {
  const existing = loadCachedCatalogIndex(cachePath)
  if (!force && existing && !isCatalogCacheStale(existing, ttlMs)) {
    return {
      ok: true,
      cached: true,
      updatedAt: existing.updatedAt,
      counts: {
        modelsDev: existing.sources?.modelsDev?.count ?? 0,
        openRouter: existing.sources?.openRouter?.count ?? 0,
        litellm: existing.sources?.litellm?.count ?? 0,
        total: Object.keys(existing.entries || {}).length,
      },
      errors: {},
      index: existing,
    }
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      updatedAt: existing?.updatedAt ?? null,
      counts: { modelsDev: 0, openRouter: 0, litellm: 0, total: Object.keys(existing?.entries || {}).length },
      errors: { fetch: 'fetch implementation is unavailable' },
      index: existing ?? null,
    }
  }

  const effectiveSources = {
    modelsDev: sources?.modelsDev,
    openRouter: sources?.openRouter,
    litellm: sources?.litellm,
  }

  const tasks = [
    { key: 'modelsDev', url: effectiveSources.modelsDev, parse: parseModelsDevPayload },
    { key: 'openRouter', url: effectiveSources.openRouter, parse: parseOpenRouterPayload },
    { key: 'litellm', url: effectiveSources.litellm, parse: parseLitellmPayload },
  ].filter(t => typeof t.url === 'string' && t.url.trim().length > 0)

  const results = await Promise.allSettled(
    tasks.map(async task => {
      const json = await fetchJsonWithTimeout(task.url, { fetchImpl, timeoutMs })
      return { key: task.key, parsed: task.parse(json) }
    }),
  )

  const parsedBySource = { modelsDev: {}, openRouter: {}, litellm: {} }
  const errors = {}
  let succeededSources = 0

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i]
    const outcome = results[i]
    if (outcome.status === 'fulfilled') {
      parsedBySource[task.key] = outcome.value.parsed || {}
      succeededSources += 1
    } else {
      errors[task.key] = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
    }
  }

  if (succeededSources === 0) {
    return {
      ok: false,
      updatedAt: existing?.updatedAt ?? null,
      counts: {
        modelsDev: 0,
        openRouter: 0,
        litellm: 0,
        total: Object.keys(existing?.entries || {}).length,
      },
      errors,
      index: existing ?? null,
    }
  }

  const updatedAt = new Date().toISOString()
  const index = buildUnifiedCatalogIndex({
    modelsDev: parsedBySource.modelsDev,
    openRouter: parsedBySource.openRouter,
    litellm: parsedBySource.litellm,
    updatedAt,
  })

  if (cachePath) {
    writeJsonAtomic(cachePath, index)
  }

  return {
    ok: true,
    cached: false,
    updatedAt,
    counts: {
      modelsDev: Object.keys(parsedBySource.modelsDev).length,
      openRouter: Object.keys(parsedBySource.openRouter).length,
      litellm: Object.keys(parsedBySource.litellm).length,
      total: Object.keys(index.entries).length,
    },
    errors,
    index,
  }
}

function versionEquivalenceVariants(key) {
  const variants = []
  const seen = new Set()
  const add = val => {
    if (val && !seen.has(val)) {
      seen.add(val)
      variants.push(val)
    }
  }

  add(key)

  const underscoreToHyphen = key.includes('_') ? key.replace(/_/g, '-') : key
  add(underscoreToHyphen)

  // Dot <-> hyphen numeric version equivalence (e.g. 4.6 <-> 4-6, 3.7 <-> 3-7)
  const dotToHyphen = underscoreToHyphen.replace(/(\d)\.(\d)/g, '$1-$2')
  add(dotToHyphen)

  const hyphenToDot = underscoreToHyphen.replace(/(\d)-(\d)(?=$|[-/.:])/g, '$1.$2')
  add(hyphenToDot)

  // Letter-digit boundary optional hyphen (e.g. qwen3.7-flash <-> qwen-3.7-flash, glm-5.4 <-> glm5.4)
  for (const base of [...variants]) {
    const joined = base.replace(/([a-z])-(\d)/g, '$1$2')
    add(joined)
    const split = base.replace(/([a-z])(\d)/g, '$1-$2')
    add(split)
  }

  return variants
}

function stripTrailingSuffixesStep(name) {
  let current = name
  const chain = []
  const seen = new Set([current])

  const push = next => {
    if (next && next !== current && !seen.has(next)) {
      seen.add(next)
      chain.push(next)
      current = next
      return true
    }
    return false
  }

  // Pass 1: progressively strip colon tags, @snapshots, full dates, MMDD dates, channel tags
  for (let guard = 0; guard < 8; guard++) {
    let changed = false
    if (TRAILING_COLON_TAG_RE.test(current)) {
      changed = push(current.replace(TRAILING_COLON_TAG_RE, '')) || changed
    }
    if (TRAILING_AT_SNAPSHOT_RE.test(current)) {
      changed = push(current.replace(TRAILING_AT_SNAPSHOT_RE, '')) || changed
    }
    if (TRAILING_FULL_DATE_RE.test(current)) {
      changed = push(current.replace(TRAILING_FULL_DATE_RE, '')) || changed
    }
    if (TRAILING_MMDD_RE.test(current)) {
      changed = push(current.replace(TRAILING_MMDD_RE, '')) || changed
    }
    if (TRAILING_CHANNEL_TAG_RE.test(current)) {
      changed = push(current.replace(TRAILING_CHANNEL_TAG_RE, '')) || changed
    }
    if (!changed) break
  }

  return chain
}

function minorVersionFallbacks(name) {
  const out = []
  const seen = new Set([name])
  // Drop minor version digit: e.g. deepseek-v4.1-flash -> deepseek-v4-flash, gpt-5.2 -> gpt-5
  const droppedDotMinor = name.replace(/(\d)\.\d+(?=$|[-_/.:])/g, '$1')
  if (droppedDotMinor !== name && !seen.has(droppedDotMinor)) {
    seen.add(droppedDotMinor)
    out.push(droppedDotMinor)
  }
  const droppedHyphenMinor = name.replace(/([a-z]-?v?\d)-\d+(?=$|[-_/.:])/gi, '$1')
  if (droppedHyphenMinor !== name && !seen.has(droppedHyphenMinor)) {
    seen.add(droppedHyphenMinor)
    out.push(droppedHyphenMinor)
  }
  return out
}

function tierFallbackCandidates(name) {
  const out = []
  let current = name
  const seen = new Set([current])
  for (let guard = 0; guard < 4; guard++) {
    if (!TRAILING_VARIANT_TIER_RE.test(current)) break
    const next = current.replace(TRAILING_VARIANT_TIER_RE, '')
    // Must retain at least a family + version/qualifier (avoid collapsing to bare 'gpt' or 'deepseek')
    if (!next || !/[-_.\d]/.test(next) || next.length < 4) break
    if (seen.has(next)) break
    seen.add(next)
    out.push(next)
    current = next
  }
  return out
}

function resolveProviderPrefixes(providerName, protocol) {
  const prefixes = []
  const seen = new Set()
  const add = p => {
    const norm = normalizeKey(p)
    if (norm && !seen.has(norm)) {
      seen.add(norm)
      prefixes.push(norm)
    }
  }

  if (typeof providerName === 'string' && providerName.trim()) {
    const norm = normalizeKey(providerName)
    add(norm)
    const aliases = PROVIDER_ALIASES[norm]
    if (aliases) {
      for (const a of aliases) add(a)
    }
  }
  if (typeof protocol === 'string' && protocol.trim()) {
    const protoAliases = PROTOCOL_DEFAULT_PROVIDERS[normalizeKey(protocol)]
    if (protoAliases) {
      for (const a of protoAliases) add(a)
    }
  }
  return prefixes
}

function deriveSupportedMimeTypes(supportsImages, supportsPdf) {
  const out = {}
  if (supportsImages === true) {
    Object.assign(out, IMAGE_MIME_TYPES)
  }
  if (supportsPdf === true) {
    out['application/pdf'] = true
  }
  return out
}

function formatLookupResult(matchedKey, entry) {
  return {
    matchedKey,
    source: entry.source,
    contextWindow: entry.contextWindow,
    maxOutputTokens: entry.maxOutputTokens,
    supportsImages: entry.supportsImages,
    supportsPdf: entry.supportsPdf,
    supportedMimeTypes: deriveSupportedMimeTypes(entry.supportsImages, entry.supportsPdf),
    supportsThinking: entry.supportsThinking,
    reasoningEfforts: Array.isArray(entry.reasoningEfforts) ? [...entry.reasoningEfforts] : undefined,
    defaultEffort: entry.defaultEffort,
  }
}

export function lookupPublicModelMetadata(
  modelName,
  { index, cachePath = DEFAULT_METADATA_CACHE_PATH, providerName, protocol } = {},
) {
  if (typeof modelName !== 'string' || !modelName.trim()) return null
  const catalog = index !== undefined ? index : loadCachedCatalogIndex(cachePath)
  if (!isValidCatalogIndex(catalog)) return null
  const entries = catalog.entries

  const rawLower = normalizeKey(modelName)
  if (!rawLower) return null

  const providerPrefixes = resolveProviderPrefixes(providerName, protocol)
  const explicitPrefix = extractTopPrefix(rawLower)
  const bareModel = stripProviderPrefix(rawLower)

  const tried = new Set()
  const tryKey = candidate => {
    if (!candidate || tried.has(candidate)) return null
    tried.add(candidate)
    const hit = entries[candidate]
    return hit ? formatLookupResult(candidate, hit) : null
  }

  const tryWithVariants = (baseKey, prefixes = []) => {
    const variants = versionEquivalenceVariants(baseKey)
    for (const prefix of prefixes) {
      for (const v of variants) {
        const res = tryKey(`${prefix}/${v}`)
        if (res) return res
      }
    }
    for (const v of variants) {
      const res = tryKey(v)
      if (res) return res
    }
    return null
  }

  // Stage 1: Exact lowercase match (with providerName prefix first if given & model has no prefix)
  if (!explicitPrefix && providerPrefixes.length > 0) {
    for (const prefix of providerPrefixes) {
      const hit = tryKey(`${prefix}/${rawLower}`)
      if (hit) return hit
    }
  }
  const exactHit = tryKey(rawLower)
  if (exactHit) return exactHit

  // Stage 1b: Exact key with version dot/hyphen equivalence
  if (explicitPrefix) {
    const hit = tryWithVariants(bareModel, [explicitPrefix])
    if (hit) return hit
  } else {
    const hit = tryWithVariants(rawLower, providerPrefixes)
    if (hit) return hit
  }

  // Stage 2: Strip provider prefix (foo/bar -> bar) + version equivalence
  if (explicitPrefix && bareModel) {
    const hit = tryWithVariants(bareModel, providerPrefixes)
    if (hit) return hit
  }

  // Stage 3a: Progressively strip trailing date/snapshot/channel/colon suffixes
  const allPrefixes = explicitPrefix
    ? [explicitPrefix, ...providerPrefixes.filter(p => p !== explicitPrefix)]
    : providerPrefixes

  const strippedChain = stripTrailingSuffixesStep(bareModel)
  for (const step of strippedChain) {
    const hit = tryWithVariants(step, allPrefixes)
    if (hit) return hit
  }

  // Stage 3b: Minor version fallback on stripped steps first, then bareModel (e.g. deepseek-v4.1-flash -> deepseek-v4-flash)
  const minorBases = [...strippedChain, bareModel]
  const minorSteps = []
  for (const base of minorBases) {
    for (const m of minorVersionFallbacks(base)) {
      minorSteps.push(m)
      const hit = tryWithVariants(m, allPrefixes)
      if (hit) return hit
    }
  }

  // Stage 3c: Trailing variant tier fallback as last resort (e.g. deepseek-v4-flash -> deepseek-v4)
  const tierBases = [...strippedChain, ...minorSteps, bareModel]
  for (const base of tierBases) {
    for (const t of tierFallbackCandidates(base)) {
      const hit = tryWithVariants(t, allPrefixes)
      if (hit) return hit
      for (const m of minorVersionFallbacks(t)) {
        const minorHit = tryWithVariants(m, allPrefixes)
        if (minorHit) return minorHit
      }
    }
  }

  return null
}

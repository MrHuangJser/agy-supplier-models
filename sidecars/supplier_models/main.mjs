import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadHealthStore, resetHealth } from './health.mjs'
import {
  inferReasoningEfforts,
  loadCatalog,
  modelReasoningEfforts,
  normalizeReasoningEfforts,
  probeModel,
  publicCatalog,
} from './provider.mjs'
import { defaultLocalConfigPath, localeExpression, readPreferredLocale } from './i18n.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
const CORE_FILES = /^(?:main\.mjs|provider\.mjs|health\.mjs|ccpa_hybrid_server\.mjs|hybrid_daemon\.mjs|ccpa_codec\.mjs|slot_registry\.mjs|model_metadata_catalog\.mjs|swarm_role_classifier\.mjs|i18n(?:-[a-z-]+)?\.mjs|package\.json)$/i
const DEFAULT_HYBRID_PORT_FALLBACK = 50110
const DEFAULT_SHARED_STORE = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'ai-providers.json')
const VALID_PROTOCOLS = new Set(['openai', 'openai-responses', 'anthropic', 'gemini'])

let cachedHybridDeps = null
async function defaultLoadHybridDeps() {
  if (cachedHybridDeps?.serverMod && cachedHybridDeps?.daemonMod) return cachedHybridDeps
  let serverMod = cachedHybridDeps?.serverMod || null
  let daemonMod = cachedHybridDeps?.daemonMod || null
  if (!serverMod) {
    try { serverMod = await import('./ccpa_hybrid_server.mjs') } catch {}
  }
  if (!daemonMod) {
    try { daemonMod = await import('./hybrid_daemon.mjs') } catch {}
  }
  cachedHybridDeps = { serverMod, daemonMod }
  return cachedHybridDeps
}

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const payload = JSON.stringify(data, null, 2)
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`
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
  } catch {
    try { unlinkSync(tmp) } catch {}
    writeFileSync(filePath, payload, 'utf8')
  }
}

export function maskApiKey(apiKey) {
  const raw = String(apiKey || '').trim()
  if (!raw) return ''
  if (raw.length <= 4) return '****'
  if (raw.length <= 8) return `${raw.slice(0, 2)}...${raw.slice(-2)}`
  const prefixMatch = raw.match(/^([a-zA-Z]{2,4}-)/)
  const prefix = prefixMatch ? prefixMatch[1] : raw.slice(0, 3)
  return `${prefix}...${raw.slice(-4)}`
}

function positiveIntOrUndefined(val) {
  const n = Number(val)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

function sanitizeModelMetaInput(rawMap, allowedModels) {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return undefined
  const allowed = allowedModels ? new Set(allowedModels) : null
  const out = {}
  for (const [modelKey, raw] of Object.entries(rawMap)) {
    const key = String(modelKey || '').trim()
    if (!key || (allowed && !allowed.has(key))) continue
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const entry = {}
    if (typeof raw.displayName === 'string' && raw.displayName.trim()) {
      entry.displayName = raw.displayName.trim()
    }
    if (typeof raw.tagTitle === 'string' && raw.tagTitle.trim()) {
      entry.tagTitle = raw.tagTitle.trim()
    }
    if (typeof raw.description === 'string' && raw.description.trim()) {
      entry.description = raw.description.trim()
    }
    const ctx = positiveIntOrUndefined(raw.contextWindow ?? raw.maxContextTokens ?? raw.maxInputTokens)
    if (ctx) entry.contextWindow = ctx
    const maxOut = positiveIntOrUndefined(raw.maxOutputTokens ?? raw.max_output_tokens)
    if (maxOut) entry.maxOutputTokens = maxOut
    if (typeof raw.supportsImages === 'boolean') entry.supportsImages = raw.supportsImages
    if (typeof raw.supportsThinking === 'boolean') entry.supportsThinking = raw.supportsThinking
    if (raw.thinkingBudget !== undefined && Number.isFinite(Number(raw.thinkingBudget)) && Number(raw.thinkingBudget) >= 0) {
      entry.thinkingBudget = Math.floor(Number(raw.thinkingBudget))
    }
    if (raw.reasoningEfforts !== undefined) {
      const efforts = normalizeReasoningEfforts(raw.reasoningEfforts)
      if (efforts !== null) entry.reasoningEfforts = efforts
    }
    if (typeof raw.recommended === 'boolean') entry.recommended = raw.recommended
    if (Object.keys(entry).length > 0) out[key] = entry
  }
  return Object.keys(out).length ? out : undefined
}

function parseModelsInput(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[\n,]/) : [])
  return [...new Set(list.map(s => String(s || '').trim()).filter(Boolean))]
}

function toPublicManagedProvider(provider, source) {
  const modelMeta = provider.modelMeta && typeof provider.modelMeta === 'object' ? provider.modelMeta : {}
  const modelEfforts = Object.fromEntries(
    (provider.models || []).map(m => [m, modelReasoningEfforts(provider, m)]),
  )
  return {
    id: provider.id,
    name: provider.name,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    hasApiKey: Boolean(String(provider.apiKey || '').trim()),
    apiKeyPreview: maskApiKey(provider.apiKey),
    source,
    models: [...(provider.models || [])],
    ...(provider.reasoningEfforts !== undefined ? { reasoningEfforts: provider.reasoningEfforts } : {}),
    modelMeta,
    modelEfforts,
  }
}

export function listManagedProviders({
  localStore = defaultLocalConfigPath(),
  sharedStore = process.env.AGY_SUPPLIER_SHARED_STORE || DEFAULT_SHARED_STORE,
} = {}) {
  const sharedJson = readJsonSafe(sharedStore)
  const localJson = readJsonSafe(localStore)
  const excludeSharedAll = Boolean(localJson?.excludeSharedAll)
  const excludeSharedIds = new Set(
    (Array.isArray(localJson?.excludeSharedIds) ? localJson.excludeSharedIds : [])
      .map(s => String(s || '').trim())
      .filter(Boolean),
  )
  const sharedIds = new Set()
  if (!excludeSharedAll) {
    for (const raw of sharedJson?.providers || []) {
      const id = String(raw?.id || '').trim()
      if (id && !excludeSharedIds.has(id)) sharedIds.add(id)
    }
  }
  const localIds = new Set()
  for (const raw of localJson?.providers || []) {
    const id = String(raw?.id || '').trim()
    if (id) localIds.add(id)
  }

  const catalog = loadCatalog({ localStore, sharedStore })
  const providers = catalog.map(p => {
    const inLocal = localIds.has(p.id)
    const inShared = sharedIds.has(p.id)
    const source = inLocal ? (inShared ? 'override' : 'local') : 'shared'
    return toPublicManagedProvider(p, source)
  })
  return {
    ok: true,
    providers,
    excludedSharedIds: [...excludeSharedIds],
  }
}

function generateProviderId(name, existingIds) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 16)
  for (let i = 0; i < 8; i++) {
    const suffix = randomBytes(3).toString('hex')
    const candidate = slug ? `prov_${slug}_${suffix}` : `prov_${suffix}`
    if (!existingIds.has(candidate)) return candidate
  }
  return `prov_${randomBytes(6).toString('hex')}`
}

export function saveLocalProvider(input, {
  localStore = defaultLocalConfigPath(),
  sharedStore = process.env.AGY_SUPPLIER_SHARED_STORE || DEFAULT_SHARED_STORE,
} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'invalid_payload' }
  }
  const name = String(input.name || '').trim()
  if (!name) return { ok: false, error: 'name_required' }

  const protocol = String(input.protocol || '').trim().toLowerCase()
  if (!VALID_PROTOCOLS.has(protocol)) {
    return { ok: false, error: 'invalid_protocol' }
  }

  const baseUrl = String(input.baseUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(baseUrl)) {
    return { ok: false, error: 'invalid_base_url' }
  }
  try {
    new URL(baseUrl)
  } catch {
    return { ok: false, error: 'invalid_base_url' }
  }

  const models = parseModelsInput(input.models)
  if (!models.length) {
    return { ok: false, error: 'models_required' }
  }

  const existingLocal = readJsonSafe(localStore) || {}
  const localProviders = Array.isArray(existingLocal.providers) ? [...existingLocal.providers] : []
  const sharedJson = readJsonSafe(sharedStore)
  const sharedProviders = Array.isArray(sharedJson?.providers) ? sharedJson.providers : []

  const existingIds = new Set([
    ...localProviders.map(p => String(p?.id || '').trim()).filter(Boolean),
    ...sharedProviders.map(p => String(p?.id || '').trim()).filter(Boolean),
  ])

  const requestedId = String(input.id || '').trim()
  const id = requestedId || generateProviderId(name, existingIds)

  const prevLocal = localProviders.find(p => String(p?.id || '').trim() === id) || null
  const prevShared = sharedProviders.find(p => String(p?.id || '').trim() === id) || null
  const prevExisting = prevLocal || prevShared

  let apiKey = ''
  const rawKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : ''
  if (rawKey) {
    apiKey = rawKey
  } else if (input.keepExistingApiKey !== false && prevExisting && typeof prevExisting.apiKey === 'string') {
    apiKey = prevExisting.apiKey.trim()
  }

  const modelMeta = sanitizeModelMetaInput(input.modelMeta, models)
  const reasoningEfforts = input.reasoningEfforts !== undefined
    ? (normalizeReasoningEfforts(input.reasoningEfforts) ?? [])
    : undefined

  const nextProvider = {
    id,
    name,
    protocol,
    baseUrl,
    apiKey,
    models,
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
    ...(modelMeta ? { modelMeta } : {}),
  }

  const idx = localProviders.findIndex(p => String(p?.id || '').trim() === id)
  if (idx >= 0) {
    localProviders[idx] = nextProvider
  } else {
    localProviders.push(nextProvider)
  }

  const nextConfig = {
    ...existingLocal,
    providers: localProviders,
  }
  if (Array.isArray(nextConfig.excludeSharedIds)) {
    const filtered = nextConfig.excludeSharedIds.filter(x => String(x || '').trim() !== id)
    nextConfig.excludeSharedIds = filtered
  }

  writeJsonAtomic(localStore, nextConfig)
  const managed = listManagedProviders({ localStore, sharedStore })
  const savedPublic = managed.providers.find(p => p.id === id)
    || toPublicManagedProvider(nextProvider, prevShared ? 'override' : 'local')

  return {
    ok: true,
    savedId: id,
    provider: savedPublic,
    providers: managed.providers,
  }
}

export function deleteLocalProvider(input, {
  localStore = defaultLocalConfigPath(),
  sharedStore = process.env.AGY_SUPPLIER_SHARED_STORE || DEFAULT_SHARED_STORE,
} = {}) {
  const id = String(typeof input === 'string' ? input : (input?.id || '')).trim()
  if (!id) return { ok: false, error: 'id_required' }
  const source = String(input?.source || '').trim().toLowerCase()
  const excludeShared = Boolean(input?.excludeShared)

  const existingLocal = readJsonSafe(localStore) || {}
  const localProviders = Array.isArray(existingLocal.providers) ? [...existingLocal.providers] : []
  const sharedJson = readJsonSafe(sharedStore)
  const sharedProviders = Array.isArray(sharedJson?.providers) ? sharedJson.providers : []

  const hasLocal = localProviders.some(p => String(p?.id || '').trim() === id)
  const hasShared = sharedProviders.some(p => String(p?.id || '').trim() === id)

  let action = 'deleted_local'
  const nextConfig = { ...existingLocal }

  if (hasLocal) {
    nextConfig.providers = localProviders.filter(p => String(p?.id || '').trim() !== id)
    if (hasShared) {
      if (excludeShared) {
        const curExcluded = Array.isArray(existingLocal.excludeSharedIds) ? existingLocal.excludeSharedIds : []
        nextConfig.excludeSharedIds = [...new Set([...curExcluded.map(s => String(s || '').trim()).filter(Boolean), id])]
        action = 'excluded_shared'
      } else {
        action = 'reverted_override'
      }
    } else {
      action = 'deleted_local'
    }
  } else if (hasShared || source === 'shared') {
    const curExcluded = Array.isArray(existingLocal.excludeSharedIds) ? existingLocal.excludeSharedIds : []
    nextConfig.excludeSharedIds = [...new Set([...curExcluded.map(s => String(s || '').trim()).filter(Boolean), id])]
    action = 'excluded_shared'
  } else {
    return { ok: false, error: 'provider_not_found' }
  }

  writeJsonAtomic(localStore, nextConfig)
  const managed = listManagedProviders({ localStore, sharedStore })
  return {
    ok: true,
    id,
    action,
    providers: managed.providers,
  }
}

function extractModelsFromResponse(payload) {
  const out = []
  const pushModel = val => {
    const s = String(val || '').trim().replace(/^models\//, '')
    if (s) out.push(s)
  }
  if (Array.isArray(payload?.data)) {
    for (const item of payload.data) {
      pushModel(typeof item === 'string' ? item : (item?.id || item?.name))
    }
  } else if (Array.isArray(payload?.models)) {
    for (const item of payload.models) {
      pushModel(typeof item === 'string' ? item : (item?.name || item?.id))
    }
  } else if (Array.isArray(payload)) {
    for (const item of payload) {
      pushModel(typeof item === 'string' ? item : (item?.id || item?.name))
    }
  }
  return [...new Set(out)].sort((a, b) => a.localeCompare(b))
}

function buildDiscoverTargets(protocol, rawBaseUrl) {
  const baseUrl = String(rawBaseUrl || '').trim().replace(/\/+$/, '')
  if (protocol === 'gemini') {
    const clean = baseUrl.replace(/\/v1(?:beta)?(?:\/models)?(?::[a-zA-Z]+)?$/i, '')
    return [`${clean}/v1beta/models`]
  }
  if (protocol === 'anthropic') {
    const clean = baseUrl.replace(/\/v1(?:\/messages|\/models)?$/i, '')
    return [`${clean}/v1/models`]
  }
  const clean = baseUrl.replace(/\/(?:chat\/completions|responses|models)$/i, '')
  let pathname = ''
  try {
    pathname = new URL(clean).pathname.replace(/\/+$/, '')
  } catch {}
  if (!pathname) {
    return [`${clean}/v1/models`, `${clean}/models`]
  }
  return [`${clean}/models`, `${clean}/v1/models`]
}

export async function discoverProviderModels({
  protocol = 'openai',
  baseUrl = '',
  apiKey = '',
  providerId = '',
} = {}, {
  localStore = defaultLocalConfigPath(),
  sharedStore = process.env.AGY_SUPPLIER_SHARED_STORE || DEFAULT_SHARED_STORE,
  fetchImpl = fetch,
  timeoutMs = 10_000,
} = {}) {
  const proto = String(protocol || 'openai').trim().toLowerCase()
  if (!VALID_PROTOCOLS.has(proto)) return { ok: false, models: [], error: 'invalid_protocol' }
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(cleanBase)) return { ok: false, models: [], error: 'invalid_base_url' }

  let effectiveKey = String(apiKey || '').trim()
  if (!effectiveKey && providerId) {
    const found = loadCatalog({ localStore, sharedStore }).find(p => p.id === String(providerId).trim())
    if (found?.apiKey) effectiveKey = found.apiKey
  }

  const headers = { accept: 'application/json' }
  if (effectiveKey) {
    if (proto === 'anthropic') {
      headers['x-api-key'] = effectiveKey
      headers['anthropic-version'] = '2023-06-01'
    } else if (proto === 'gemini') {
      headers['x-goog-api-key'] = effectiveKey
    } else {
      headers.authorization = `Bearer ${effectiveKey}`
    }
  } else if (proto === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01'
  }

  const targets = buildDiscoverTargets(proto, cleanBase)
  let lastError = 'no_models_endpoint'
  for (const url of targets) {
    try {
      const res = await fetchImpl(url, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res?.ok) {
        lastError = `HTTP ${res?.status || 0}`
        continue
      }
      const json = await res.json().catch(() => null)
      const models = extractModelsFromResponse(json)
      return { ok: true, models, url }
    } catch (err) {
      lastError = String(err?.message || err)
    }
  }
  return { ok: false, models: [], error: lastError }
}

export async function testProviderConnection(input, {
  localStore = defaultLocalConfigPath(),
  sharedStore = process.env.AGY_SUPPLIER_SHARED_STORE || DEFAULT_SHARED_STORE,
  probeImpl = probeModel,
} = {}) {
  if (!input || typeof input !== 'object') {
    return { ok: false, latencyMs: 0, error: 'invalid_payload' }
  }
  const providers = loadCatalog({ localStore, sharedStore })
  if (input.ref) {
    try {
      const res = await probeImpl(String(input.ref).trim(), { providers })
      return {
        ok: Boolean(res?.ok),
        latencyMs: Number(res?.latencyMs) || 0,
        ref: res?.ref || String(input.ref).trim(),
        ...(res?.error ? { error: res.error } : {}),
      }
    } catch (err) {
      return { ok: false, latencyMs: 0, error: String(err?.message || err) }
    }
  }

  const protocol = String(input.protocol || '').trim().toLowerCase()
  const baseUrl = String(input.baseUrl || '').trim().replace(/\/+$/, '')
  const model = String(input.model || '').trim()
  const providerId = String(input.providerId || input.id || '').trim()
  if (!VALID_PROTOCOLS.has(protocol)) return { ok: false, latencyMs: 0, error: 'invalid_protocol' }
  if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, latencyMs: 0, error: 'invalid_base_url' }
  if (!model) return { ok: false, latencyMs: 0, error: 'model_required' }

  let effectiveKey = String(input.apiKey || '').trim()
  if (!effectiveKey && providerId) {
    const found = providers.find(p => p.id === providerId)
    if (found?.apiKey) effectiveKey = found.apiKey
  }

  const tempId = providerId || '__inline_test__'
  const inlineProvider = {
    id: tempId,
    name: String(input.name || tempId).trim(),
    protocol,
    baseUrl,
    apiKey: effectiveKey,
    models: [model],
  }
  const tempHealthStore = join(tmpdir(), `agy-inline-probe-${process.pid}-${randomBytes(4).toString('hex')}.json`)
  try {
    const res = await probeImpl(`${tempId}::${model}`, {
      providers: [inlineProvider],
      healthStore: tempHealthStore,
    })
    return {
      ok: Boolean(res?.ok),
      latencyMs: Number(res?.latencyMs) || 0,
      ...(res?.error ? { error: res.error } : {}),
    }
  } catch (err) {
    return { ok: false, latencyMs: 0, error: String(err?.message || err) }
  } finally {
    try { unlinkSync(tempHealthStore) } catch {}
  }
}

function inferBuiltInModelMeta(model, protocol = 'openai') {
  const m = String(model || '').trim().toLowerCase()
  const efforts = inferReasoningEfforts(model, protocol)
  const supportsThinking = efforts.length > 0
  let contextWindow = 128_000
  let maxOutputTokens = 16_384
  let supportsImages = /(?:vision|vl|omni|gpt-4o|gpt-4\.1|gpt-5|claude|gemini)/i.test(m)

  if (/gemini[-_.]?(?:2|3|4)/.test(m)) {
    contextWindow = 1_048_576
    maxOutputTokens = 65_536
    supportsImages = true
  } else if (/gpt-5/.test(m)) {
    contextWindow = 400_000
    maxOutputTokens = 128_000
    supportsImages = true
  } else if (/gpt-4\.1/.test(m)) {
    contextWindow = 1_000_000
    maxOutputTokens = 32_768
    supportsImages = true
  } else if (/claude[-_.]?(?:opus|sonnet)[-_.]?4(?:[._-][56])?|claude[-_.]?4/.test(m)) {
    contextWindow = 200_000
    maxOutputTokens = 64_000
    supportsImages = true
  } else if (/deepseek[-_.]?(?:v4|r1|v3)/.test(m)) {
    contextWindow = 131_072
    maxOutputTokens = 65_536
    supportsImages = /vl|vision/i.test(m)
  } else if (/qwen[-_.]?[34]/.test(m)) {
    contextWindow = 262_144
    maxOutputTokens = 32_768
    supportsImages = /vl|vision|omni/i.test(m)
  } else if (/glm[-_.]?(?:5|4\.5)/.test(m)) {
    contextWindow = 200_000
    maxOutputTokens = 65_536
    supportsImages = /v\b|vision/i.test(m)
  } else if (/kimi[-_.]?k/.test(m)) {
    contextWindow = 262_144
    maxOutputTokens = 65_536
    supportsImages = /vl|vision|k2\.5|k3/i.test(m)
  } else if (/o[134](?:[-_.]|$)/.test(m)) {
    contextWindow = 200_000
    maxOutputTokens = 100_000
    supportsImages = true
  }

  return {
    contextWindow,
    maxOutputTokens,
    supportsImages,
    supportsThinking,
    reasoningEfforts: efforts,
  }
}

async function defaultLoadMetadataCatalogMod() {
  try {
    return await import('./model_metadata_catalog.mjs')
  } catch {
    return null
  }
}

let cachedSwarmClassifierMod = null
async function defaultLoadSwarmClassifierMod() {
  if (cachedSwarmClassifierMod) return cachedSwarmClassifierMod
  try {
    cachedSwarmClassifierMod = await import('./swarm_role_classifier.mjs')
    return cachedSwarmClassifierMod
  } catch {
    return null
  }
}

export async function autofillModelMetadata({
  model = '',
  protocol = 'openai',
  providerName = '',
  refresh = false,
} = {}, {
  loadCatalogMod = defaultLoadMetadataCatalogMod,
} = {}) {
  const modelName = String(model || '').trim()
  if (!modelName) return { ok: false, error: 'model_required' }

  const catalogMod = await loadCatalogMod().catch(() => null)
  if (catalogMod && typeof catalogMod.lookupPublicModelMetadata === 'function') {
    try {
      let cached = typeof catalogMod.loadCachedCatalogIndex === 'function'
        ? catalogMod.loadCachedCatalogIndex()
        : null
      const stale = !cached || (typeof catalogMod.isCatalogCacheStale === 'function' && catalogMod.isCatalogCacheStale(cached))
      if ((refresh || !cached || stale) && typeof catalogMod.refreshPublicMetadataCatalog === 'function') {
        try {
          const refreshed = await catalogMod.refreshPublicMetadataCatalog({ force: Boolean(refresh), timeoutMs: 8000 })
          if (refreshed?.index) cached = refreshed.index
        } catch {}
      }
      const hit = catalogMod.lookupPublicModelMetadata(modelName, {
        ...(cached ? { index: cached } : {}),
        providerName: String(providerName || '').trim(),
        protocol: String(protocol || 'openai').trim().toLowerCase(),
      })
      if (hit && typeof hit === 'object') {
        const efforts = Array.isArray(hit.reasoningEfforts)
          ? (normalizeReasoningEfforts(hit.reasoningEfforts) ?? [])
          : inferReasoningEfforts(modelName, protocol)
        return {
          ok: true,
          source: hit.source || 'catalog',
          matchedKey: hit.matchedKey || modelName,
          meta: {
            ...(positiveIntOrUndefined(hit.contextWindow) ? { contextWindow: positiveIntOrUndefined(hit.contextWindow) } : {}),
            ...(positiveIntOrUndefined(hit.maxOutputTokens) ? { maxOutputTokens: positiveIntOrUndefined(hit.maxOutputTokens) } : {}),
            supportsImages: Boolean(hit.supportsImages),
            supportsThinking: typeof hit.supportsThinking === 'boolean' ? hit.supportsThinking : efforts.length > 0,
            reasoningEfforts: efforts,
            ...(hit.defaultEffort ? { defaultEffort: hit.defaultEffort } : {}),
          },
        }
      }
    } catch {}
  }

  return {
    ok: true,
    source: 'inferred',
    matchedKey: modelName,
    meta: inferBuiltInModelMeta(modelName, protocol),
  }
}

export function pickHybridConfigPatch(data) {
  if (!data || typeof data !== 'object') return {}
  const patch = {}
  if (typeof data.enabled === 'boolean') patch.enabled = data.enabled
  if (typeof data.autoBootstrap === 'boolean') patch.autoBootstrap = data.autoBootstrap
  if (data.port !== undefined) {
    const portNum = Number(data.port)
    if (Number.isInteger(portNum) && portNum >= 1024 && portNum <= 65535) patch.port = portNum
  }
  if (typeof data.upstreamUrl === 'string') patch.upstreamUrl = data.upstreamUrl.trim()
  if (typeof data.exposeToSubagent === 'boolean') patch.exposeToSubagent = data.exposeToSubagent
  if (data.tieredModelIds && typeof data.tieredModelIds === 'object' && !Array.isArray(data.tieredModelIds)) {
    const tiers = {}
    for (const key of ['flashLite', 'flash', 'pro']) {
      if (typeof data.tieredModelIds[key] === 'string') tiers[key] = data.tieredModelIds[key].trim()
    }
    patch.tieredModelIds = tiers
  }
  if (Array.isArray(data.swarmSuggestedRefs)) {
    patch.swarmSuggestedRefs = [...new Set(data.swarmSuggestedRefs.map(s => String(s || '').trim()).filter(Boolean))]
  }
  if (typeof data.defaultSwarmWorkerModel === 'string') {
    patch.defaultSwarmWorkerModel = data.defaultSwarmWorkerModel.trim()
  }
  if (data.swarmRoleModels && typeof data.swarmRoleModels === 'object' && !Array.isArray(data.swarmRoleModels)) {
    const roles = {}
    for (const key of ['verifier', 'researcher', 'monitor', 'narrator']) {
      if (typeof data.swarmRoleModels[key] === 'string') roles[key] = data.swarmRoleModels[key].trim()
    }
    if (Object.keys(roles).length) patch.swarmRoleModels = roles
  }
  if (data.swarmRoleClassifier && typeof data.swarmRoleClassifier === 'object' && !Array.isArray(data.swarmRoleClassifier)) {
    const src = data.swarmRoleClassifier
    const classifier = {}
    if (typeof src.enabled === 'boolean') classifier.enabled = src.enabled
    if (typeof src.model === 'string') classifier.model = src.model.trim()
    if (typeof src.timeoutMs === 'number' || (typeof src.timeoutMs === 'string' && src.timeoutMs.trim() !== '')) {
      const ms = Number(src.timeoutMs)
      if (Number.isFinite(ms)) classifier.timeoutMs = Math.min(8000, Math.max(1000, Math.round(ms)))
    }
    if (typeof src.overrideExplicitModel === 'boolean') classifier.overrideExplicitModel = src.overrideExplicitModel
    if (Object.keys(classifier).length) patch.swarmRoleClassifier = classifier
  }
  return patch
}

function normalizeSwarmRoleClassifierConfig(raw = {}) {
  const out = {
    enabled: true,
    model: '',
    timeoutMs: 4500,
    overrideExplicitModel: false,
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled
  if (typeof raw.model === 'string') out.model = raw.model.trim()
  if (typeof raw.timeoutMs === 'number' || (typeof raw.timeoutMs === 'string' && raw.timeoutMs.trim() !== '')) {
    const ms = Number(raw.timeoutMs)
    if (Number.isFinite(ms)) out.timeoutMs = Math.min(8000, Math.max(1000, Math.round(ms)))
  }
  if (typeof raw.overrideExplicitModel === 'boolean') out.overrideExplicitModel = raw.overrideExplicitModel
  return out
}

function defaultHybridConfigFallback(port = DEFAULT_HYBRID_PORT_FALLBACK) {
  return {
    enabled: true,
    autoBootstrap: true,
    port,
    upstreamUrl: '',
    exposeToSubagent: true,
    tieredModelIds: { flashLite: '', flash: '', pro: '' },
    swarmSuggestedRefs: [],
    defaultSwarmWorkerModel: '',
    swarmRoleModels: { verifier: '', researcher: '', monitor: '', narrator: '' },
    swarmRoleClassifier: {
      enabled: true,
      model: '',
      timeoutMs: 4500,
      overrideExplicitModel: false,
    },
  }
}

export function createHybridController({
  loadDeps = defaultLoadHybridDeps,
  loadCatalogMod = defaultLoadMetadataCatalogMod,
  fetchImpl = fetch,
  log = console.error,
  configWatchDir = dirname(defaultLocalConfigPath()),
  env = process.env,
} = {}) {
  let inProcessServer = null
  let inProcessPort = 0
  let configWatcher = null
  let configReloadTimer = null
  let lastBootstrap = null
  let lastStartError = ''
  let stopped = false

  async function readDeps() {
    const deps = (await loadDeps()) || {}
    return { serverMod: deps.serverMod || null, daemonMod: deps.daemonMod || null }
  }

  function readConfig(serverMod, daemonMod) {
    const fallbackPort = Number(serverMod?.DEFAULT_HYBRID_PORT) || DEFAULT_HYBRID_PORT_FALLBACK
    let cfg = defaultHybridConfigFallback(fallbackPort)
    if (typeof serverMod?.loadHybridConfig === 'function') {
      try {
        const loaded = serverMod.loadHybridConfig()
        cfg = { ...cfg, ...(loaded || {}) }
        if (typeof loaded?.autoBootstrap !== 'boolean' && typeof daemonMod?.readHybridAutoBootstrap === 'function') {
          cfg.autoBootstrap = daemonMod.readHybridAutoBootstrap()
        }
      } catch {}
    }
    cfg.swarmRoleClassifier = normalizeSwarmRoleClassifierConfig(cfg.swarmRoleClassifier)
    return cfg
  }

  async function getConfig() {
    const { serverMod, daemonMod } = await readDeps()
    return readConfig(serverMod, daemonMod)
  }

  function persistAutoBootstrapFlag(daemonMod, value) {
    if (typeof value !== 'boolean') return
    if (typeof daemonMod?.writeHybridAutoBootstrap === 'function') {
      try { daemonMod.writeHybridAutoBootstrap(value) } catch {}
    }
  }

  async function probePort(daemonMod, port) {
    if (typeof daemonMod?.probeHybridServer === 'function') {
      try {
        const probed = await daemonMod.probeHybridServer(port)
        if (probed && typeof probed === 'object') return probed
      } catch {}
    }
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/__supplier_hybrid_status`, {
        method: 'GET',
        signal: AbortSignal.timeout(1500),
      })
      if (res?.ok) {
        const status = await res.json().catch(() => null)
        return { alive: true, status }
      }
    } catch {}
    return { alive: false, status: null }
  }

  async function stopInProcess() {
    if (!inProcessServer) return
    const srv = inProcessServer
    inProcessServer = null
    inProcessPort = 0
    try { await srv.stop?.() } catch {}
  }

  async function notifyReload(port, { refreshMetadata = false } = {}) {
    let localReloaded = false
    if (inProcessServer && inProcessPort === port) {
      try {
        await inProcessServer.reloadCatalog?.()
        localReloaded = true
      } catch {}
    }
    const qs = refreshMetadata ? '?refreshMetadata=1' : ''
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/__supplier_hybrid_reload${qs}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(4000),
      })
      if (res?.ok) {
        const payload = await res.json().catch(() => ({}))
        return { ok: true, http: true, localReloaded, payload }
      }
      return { ok: localReloaded, http: false, localReloaded, status: res?.status || 0 }
    } catch (err) {
      return { ok: localReloaded, http: false, localReloaded, error: String(err?.message || err) }
    }
  }

  async function syncServer({ serverMod, daemonMod, cfg, skipInProcessStart = false } = {}) {
    const port = Number(cfg?.port) || Number(serverMod?.DEFAULT_HYBRID_PORT) || DEFAULT_HYBRID_PORT_FALLBACK
    if (!cfg?.enabled) {
      lastStartError = ''
      await stopInProcess()
      return { running: false, mode: 'stopped', port, probe: { alive: false, status: null } }
    }

    if (inProcessServer && inProcessPort !== port) {
      await stopInProcess()
    }

    let probe = await probePort(daemonMod, port)
    let mode = 'stopped'

    if (inProcessServer && inProcessPort === port) {
      lastStartError = ''
      mode = 'in-process'
      if (!probe.alive) {
        const st = inProcessServer.getStatus?.() || null
        if (st) probe = { alive: true, status: st }
      }
    } else if (probe.alive) {
      lastStartError = ''
      mode = 'daemon'
    } else if (!skipInProcessStart && typeof serverMod?.createCcpaHybridServer === 'function') {
      try {
        const srv = serverMod.createCcpaHybridServer({ port })
        await srv.start()
        inProcessServer = srv
        inProcessPort = Number(srv.port) || port
        lastStartError = ''
        mode = 'in-process'
        probe = { alive: true, status: srv.getStatus?.() || null }
      } catch (err) {
        if (err?.code === 'EADDRINUSE') {
          probe = await probePort(daemonMod, port)
          if (probe.alive) {
            lastStartError = ''
            mode = 'daemon'
          } else {
            lastStartError = `EADDRINUSE: ${err?.message || err}`
            mode = 'stopped'
          }
        } else {
          lastStartError = err?.code ? `${err.code}: ${err?.message || err}` : String(err?.message || err)
          log?.('[agy-supplier] in-process hybrid gateway start failed:', err?.message || err)
        }
      }
    }

    const running = Boolean(probe?.alive || inProcessServer)
    return { running, mode, port, probe, startError: lastStartError }
  }

  async function readPublicMetadataSummary(gatewayStatus) {
    if (gatewayStatus?.publicMetadata && typeof gatewayStatus.publicMetadata === 'object') {
      return gatewayStatus.publicMetadata
    }
    const catalogMod = await loadCatalogMod().catch(() => null)
    if (catalogMod && typeof catalogMod.loadCachedCatalogIndex === 'function') {
      try {
        const index = catalogMod.loadCachedCatalogIndex()
        if (index && index.entries && typeof index.entries === 'object') {
          return {
            cached: true,
            updatedAt: index.updatedAt || null,
            count: Object.keys(index.entries).length,
            stale: typeof catalogMod.isCatalogCacheStale === 'function' ? catalogMod.isCatalogCacheStale(index) : false,
          }
        }
      } catch {}
    }
    return { cached: false, updatedAt: null, count: 0, stale: true }
  }

  async function getStatus() {
    const { serverMod, daemonMod } = await readDeps()
    const hybridConfig = readConfig(serverMod, daemonMod)
    const port = Number(hybridConfig.port) || Number(serverMod?.DEFAULT_HYBRID_PORT) || DEFAULT_HYBRID_PORT_FALLBACK
    const probe = await probePort(daemonMod, port)
    const inProcessStatus = (inProcessServer && inProcessPort === port) ? (inProcessServer.getStatus?.() || null) : null
    const gatewayStatus = probe?.status || inProcessStatus || null
    const running = Boolean(probe?.alive || inProcessStatus)
    const mode = inProcessServer && inProcessPort === port
      ? 'in-process'
      : (probe?.alive ? 'daemon' : 'stopped')

    let launchd = { supported: false, installed: false, loaded: false, plistPath: '' }
    if (typeof daemonMod?.getLaunchdStatus === 'function') {
      try { launchd = await daemonMod.getLaunchdStatus() } catch {}
    }

    let daemon = { kind: launchd.supported ? 'launchd' : 'detached', ...launchd }
    if (typeof daemonMod?.getBackgroundDaemonStatus === 'function') {
      try { daemon = await daemonMod.getBackgroundDaemonStatus() } catch {}
    }

    let zshrc = { configured: false, url: '' }
    if (typeof daemonMod?.getShellCloudCodeStatus === 'function') {
      try { zshrc = await daemonMod.getShellCloudCodeStatus({ expectedPort: port }) } catch {}
    } else if (typeof daemonMod?.getZshrcCloudCodeStatus === 'function') {
      try { zshrc = await daemonMod.getZshrcCloudCodeStatus({ expectedPort: port }) } catch {}
    }

    const publicMetadata = await readPublicMetadataSummary(gatewayStatus)

    return {
      ok: true,
      available: Boolean(serverMod),
      running,
      mode,
      port,
      gatewayStatus,
      publicMetadata,
      launchd,
      daemon,
      zshrc,
      bootstrap: lastBootstrap,
      startError: running ? '' : lastStartError,
      hybridConfig,
    }
  }

  async function boot() {
    const { serverMod, daemonMod } = await readDeps()
    const cfg = readConfig(serverMod, daemonMod)

    if (cfg.enabled !== false && cfg.autoBootstrap !== false && typeof daemonMod?.autoBootstrapHybrid === 'function') {
      try {
        lastBootstrap = await daemonMod.autoBootstrapHybrid({
          hybridConfig: cfg,
          lsAddress: env?.ANTIGRAVITY_LS_ADDRESS,
          csrfToken: env?.ANTIGRAVITY_CSRF_TOKEN,
          fetchImpl,
          env,
        })
      } catch (err) {
        log?.('[agy-supplier] hybrid autoBootstrap failed:', err?.message || err)
      }
    }

    const synced = await syncServer({ serverMod, daemonMod, cfg })

    if (
      synced.running
      && cfg.enabled !== false
      && cfg.autoBootstrap !== false
      && lastBootstrap?.fallbackInProcess
      && !lastBootstrap?.liveActivated
      && typeof daemonMod?.activateNativeCloudCodeUrl === 'function'
    ) {
      try {
        const act = await daemonMod.activateNativeCloudCodeUrl(synced.port, {
          lsAddress: env?.ANTIGRAVITY_LS_ADDRESS,
          csrfToken: env?.ANTIGRAVITY_CSRF_TOKEN,
          fetchImpl,
          env,
        })
        if (act?.ok) {
          lastBootstrap = {
            ...lastBootstrap,
            liveActivated: true,
            notes: [...(lastBootstrap.notes || []), 'live_activated_in_process'],
          }
        }
      } catch {}
    }

    if (configWatchDir && existsSync(configWatchDir)) {
      try {
        configWatcher = watch(configWatchDir, (_ev, filename) => {
          if (stopped) return
          const name = String(filename || '')
          if (name && !/^(?:config|hybrid-config)\.json$/i.test(name)) return
          clearTimeout(configReloadTimer)
          configReloadTimer = setTimeout(async () => {
            if (stopped) return
            try {
              const latest = await readDeps()
              const nextCfg = readConfig(latest.serverMod, latest.daemonMod)
              const resynced = await syncServer({ serverMod: latest.serverMod, daemonMod: latest.daemonMod, cfg: nextCfg })
              if (resynced.running) await notifyReload(resynced.port)
            } catch {}
          }, 400)
          configReloadTimer.unref?.()
        })
        configWatcher.unref?.()
      } catch {}
    }
    return getStatus()
  }

  async function updateConfig(data) {
    const { serverMod, daemonMod } = await readDeps()
    if (typeof serverMod?.saveHybridConfig !== 'function') {
      return { ok: false, error: 'hybrid_module_unavailable' }
    }
    const prevCfg = readConfig(serverMod, daemonMod)
    const prevPort = Number(prevCfg.port) || Number(serverMod?.DEFAULT_HYBRID_PORT) || DEFAULT_HYBRID_PORT_FALLBACK
    const patch = pickHybridConfigPatch(data)
    if (data && data.port !== undefined && !Object.hasOwn(patch, 'port')) {
      return { ok: false, error: 'invalid_port' }
    }
    const portChanged = Boolean(patch.port && patch.port !== prevPort)
    const nextAutoBootstrap = typeof patch.autoBootstrap === 'boolean'
      ? patch.autoBootstrap
      : (patch.enabled === false ? false : prevCfg.autoBootstrap)

    const saved = serverMod.saveHybridConfig(patch)
    persistAutoBootstrapFlag(daemonMod, nextAutoBootstrap)

    const cfg = { ...readConfig(serverMod, daemonMod), ...(saved || {}), autoBootstrap: nextAutoBootstrap }
    cfg.swarmRoleClassifier = normalizeSwarmRoleClassifierConfig(cfg.swarmRoleClassifier)
    if (portChanged && cfg.enabled !== false && daemonMod && !inProcessServer) {
      let daemonStatus = null
      try {
        daemonStatus = typeof daemonMod.getBackgroundDaemonStatus === 'function'
          ? await daemonMod.getBackgroundDaemonStatus()
          : (typeof daemonMod.getLaunchdStatus === 'function' ? await daemonMod.getLaunchdStatus() : null)
      } catch {}
      if (daemonStatus?.loaded || daemonStatus?.installed) {
        if (process.platform === 'darwin') {
          if (typeof daemonMod.ensureBackgroundDaemonInstalled === 'function') {
            try { await daemonMod.ensureBackgroundDaemonInstalled({ port: cfg.port }) } catch {}
          } else if (typeof daemonMod.installLaunchAgent === 'function') {
            try { await daemonMod.installLaunchAgent({ port: cfg.port }) } catch {}
          }
        } else {
          if (typeof daemonMod.uninstallBackgroundDaemon === 'function') {
            try { await daemonMod.uninstallBackgroundDaemon() } catch {}
          }
          if (typeof daemonMod.ensureBackgroundDaemonInstalled === 'function') {
            try { await daemonMod.ensureBackgroundDaemonInstalled({ port: cfg.port }) } catch {}
          }
        }
      }
    }
    const synced = await syncServer({ serverMod, daemonMod, cfg })
    if (portChanged && synced.running) {
      let shellRes = null
      let act = null
      if (cfg.autoBootstrap !== false) {
        if (typeof daemonMod?.ensureShellCloudCodeUrl === 'function') {
          try { shellRes = await daemonMod.ensureShellCloudCodeUrl(synced.port) } catch {}
        } else if (typeof daemonMod?.ensureZshrcCloudCodeUrl === 'function') {
          try { shellRes = await daemonMod.ensureZshrcCloudCodeUrl(synced.port) } catch {}
        }
      }
      if (typeof daemonMod?.activateNativeCloudCodeUrl === 'function') {
        try {
          act = await daemonMod.activateNativeCloudCodeUrl(synced.port, {
            lsAddress: env?.ANTIGRAVITY_LS_ADDRESS,
            csrfToken: env?.ANTIGRAVITY_CSRF_TOKEN,
            fetchImpl,
            env,
          })
        } catch {}
      }
      lastBootstrap = {
        ...(lastBootstrap || {}),
        ...(shellRes ? { shellConfigured: Boolean(shellRes.ok) } : {}),
        ...(act ? { liveActivated: Boolean(act.ok) } : {}),
      }
    }
    const reload = synced.running ? await notifyReload(synced.port) : { ok: false, skipped: true }
    const st = await getStatus()
    return { ...st, reload }
  }

  async function refreshModels() {
    const { serverMod, daemonMod } = await readDeps()
    const cfg = readConfig(serverMod, daemonMod)
    const port = Number(cfg.port) || Number(serverMod?.DEFAULT_HYBRID_PORT) || DEFAULT_HYBRID_PORT_FALLBACK
    const reload = await notifyReload(port)
    let nativeRefresh = { ok: false, method: 'none', refreshed: false, reason: 'missing_ls_credentials' }
    if (cfg.enabled !== false && typeof daemonMod?.activateNativeCloudCodeUrl === 'function') {
      try {
        const act = await daemonMod.activateNativeCloudCodeUrl(port, {
          lsAddress: env?.ANTIGRAVITY_LS_ADDRESS,
          csrfToken: env?.ANTIGRAVITY_CSRF_TOKEN,
          fetchImpl,
          env,
        })
        if (act?.ok && act?.refreshed) {
          nativeRefresh = { ok: true, method: 'ls-api', refreshed: true, status: act.status || 200 }
        }
      } catch {}
    }
    if (!nativeRefresh.refreshed && typeof daemonMod?.triggerNativeModelRefresh === 'function') {
      try {
        nativeRefresh = await daemonMod.triggerNativeModelRefresh({
          lsAddress: env?.ANTIGRAVITY_LS_ADDRESS,
          csrfToken: env?.ANTIGRAVITY_CSRF_TOKEN,
          fetchImpl,
          env,
        })
      } catch (err) {
        nativeRefresh = { ok: false, method: 'ls-api', refreshed: false, error: String(err?.message || err) }
      }
    }
    const status = await getStatus()
    return {
      ok: Boolean(reload.ok || nativeRefresh.ok),
      reload,
      nativeRefresh,
      status,
    }
  }

  async function refreshPublicMetadata() {
    const { serverMod, daemonMod } = await readDeps()
    const cfg = readConfig(serverMod, daemonMod)
    const port = Number(cfg.port) || Number(serverMod?.DEFAULT_HYBRID_PORT) || DEFAULT_HYBRID_PORT_FALLBACK
    const catalogMod = await loadCatalogMod().catch(() => null)
    if (!catalogMod || typeof catalogMod.refreshPublicMetadataCatalog !== 'function') {
      return { ok: false, error: 'metadata_catalog_unavailable' }
    }
    try {
      const refreshed = await catalogMod.refreshPublicMetadataCatalog({ force: true, timeoutMs: 15_000 })
      const reload = await notifyReload(port, { refreshMetadata: false })
      const status = await getStatus()
      return {
        ok: Boolean(refreshed?.ok),
        count: Number(refreshed?.counts?.total || status?.publicMetadata?.count || 0),
        counts: refreshed?.counts || null,
        updatedAt: refreshed?.updatedAt || null,
        errors: refreshed?.errors || {},
        reload,
        status,
      }
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    }
  }

  async function manageLaunchd(data) {
    const action = String(data?.action || '').trim()
    if (action !== 'install' && action !== 'uninstall') {
      return { ok: false, error: 'invalid_action' }
    }
    const { serverMod, daemonMod } = await readDeps()
    if (!daemonMod) {
      return { ok: false, error: 'daemon_module_unavailable' }
    }
    const cfg = readConfig(serverMod, daemonMod)
    const port = Number(data?.port) || Number(cfg.port) || Number(serverMod?.DEFAULT_HYBRID_PORT) || DEFAULT_HYBRID_PORT_FALLBACK
    const configureShell = Boolean(data?.configureShell)

    let launchdResult = null
    let shellResult = null
    if (action === 'install') {
      if (inProcessServer && inProcessPort === port) {
        await stopInProcess()
      }
      if (process.platform === 'darwin' && typeof daemonMod.installLaunchAgent === 'function') {
        launchdResult = await daemonMod.installLaunchAgent({ port })
      } else if (typeof daemonMod.ensureBackgroundDaemonInstalled === 'function') {
        launchdResult = await daemonMod.ensureBackgroundDaemonInstalled({ port })
      } else if (typeof daemonMod.installLaunchAgent === 'function') {
        launchdResult = await daemonMod.installLaunchAgent({ port })
      } else {
        return { ok: false, error: 'install_unsupported' }
      }
      if (configureShell) {
        if (typeof daemonMod.ensureShellCloudCodeUrl === 'function') {
          shellResult = await daemonMod.ensureShellCloudCodeUrl(port)
        } else if (typeof daemonMod.ensureZshrcCloudCodeUrl === 'function') {
          shellResult = await daemonMod.ensureZshrcCloudCodeUrl(port)
        }
      }
      if (typeof serverMod?.saveHybridConfig === 'function') {
        serverMod.saveHybridConfig({ enabled: true, port, autoBootstrap: true })
      }
      persistAutoBootstrapFlag(daemonMod, true)
    } else {
      if (process.platform === 'darwin' && typeof daemonMod.uninstallLaunchAgent === 'function') {
        launchdResult = await daemonMod.uninstallLaunchAgent()
      } else if (typeof daemonMod.uninstallBackgroundDaemon === 'function') {
        launchdResult = await daemonMod.uninstallBackgroundDaemon()
      } else if (typeof daemonMod.uninstallLaunchAgent === 'function') {
        launchdResult = await daemonMod.uninstallLaunchAgent()
      } else {
        return { ok: false, error: 'uninstall_unsupported' }
      }
      if (configureShell) {
        if (typeof daemonMod.removeShellCloudCodeUrl === 'function') {
          shellResult = await daemonMod.removeShellCloudCodeUrl()
        } else if (typeof daemonMod.removeZshrcCloudCodeUrl === 'function') {
          shellResult = await daemonMod.removeZshrcCloudCodeUrl()
        }
      }
      if (typeof serverMod?.saveHybridConfig === 'function') {
        serverMod.saveHybridConfig({ autoBootstrap: false })
      }
      persistAutoBootstrapFlag(daemonMod, false)
    }

    const updatedCfg = readConfig(serverMod, daemonMod)
    await syncServer({ serverMod, daemonMod, cfg: updatedCfg, skipInProcessStart: action === 'install' })
    const status = await getStatus()
    return { ok: true, action, launchdResult, shellResult, status }
  }

  async function stop() {
    stopped = true
    clearTimeout(configReloadTimer)
    configReloadTimer = null
    try { configWatcher?.close?.() } catch {}
    configWatcher = null
    await stopInProcess()
  }

  return {
    boot,
    getStatus,
    getConfig,
    updateConfig,
    refreshModels,
    refreshPublicMetadata,
    manageLaunchd,
    stop,
  }
}

function buildSwarmRoutingConfig(hybridConfig) {
  const roles = hybridConfig?.swarmRoleModels && typeof hybridConfig.swarmRoleModels === 'object' && !Array.isArray(hybridConfig.swarmRoleModels)
    ? hybridConfig.swarmRoleModels
    : {}
  return {
    defaultWorker: typeof hybridConfig?.defaultSwarmWorkerModel === 'string'
      ? hybridConfig.defaultSwarmWorkerModel.trim()
      : '',
    roles: {
      verifier: typeof roles.verifier === 'string' ? roles.verifier.trim() : '',
      researcher: typeof roles.researcher === 'string' ? roles.researcher.trim() : '',
      monitor: typeof roles.monitor === 'string' ? roles.monitor.trim() : '',
      narrator: typeof roles.narrator === 'string' ? roles.narrator.trim() : '',
    },
  }
}

function resolveTargetModelForRole(role, routing) {
  const FOLLOW_MAIN_SENTINEL = '__follow_main__'
  const r = routing?.roles || {}
  const pickNonFollowMain = val => {
    const s = String(val || '').trim()
    return s && s !== FOLLOW_MAIN_SENTINEL ? s : ''
  }
  if (role === 'monitor') return pickNonFollowMain(r.monitor)
  if (role === 'narrator') return pickNonFollowMain(r.narrator)
  if (role === 'verifier') {
    const v = String(r.verifier || '').trim()
    if (v === FOLLOW_MAIN_SENTINEL) return ''
    if (v) return v
  }
  if (role === 'researcher') {
    const v = String(r.researcher || '').trim()
    if (v === FOLLOW_MAIN_SENTINEL) return ''
    if (v) return v
  }
  return pickNonFollowMain(routing?.defaultWorker)
}

export async function readHybridRoutingLog({
  loadClassifierMod = defaultLoadSwarmClassifierMod,
} = {}) {
  const mod = await loadClassifierMod().catch(() => null)
  if (!mod || typeof mod.readSwarmRoutingLog !== 'function') {
    return { ok: true, entries: [] }
  }
  try {
    const entries = mod.readSwarmRoutingLog()
    return { ok: true, entries: Array.isArray(entries) ? entries : [] }
  } catch {
    return { ok: true, entries: [] }
  }
}

export async function runRoleClassifyPreview(data = {}, {
  getHybridConfig = null,
  providers = null,
  loadClassifierMod = defaultLoadSwarmClassifierMod,
} = {}) {
  const mod = await loadClassifierMod().catch(() => null)
  if (!mod || typeof mod.classifySwarmRole !== 'function') {
    return { ok: false, error: 'classifier_unavailable' }
  }
  try {
    const hybridConfig = typeof getHybridConfig === 'function'
      ? (await getHybridConfig()) || defaultHybridConfigFallback()
      : defaultHybridConfigFallback()
    const routing = buildSwarmRoutingConfig(hybridConfig)
    const classifierConfig = normalizeSwarmRoleClassifierConfig(hybridConfig?.swarmRoleClassifier)
    const resolvedProviders = Array.isArray(providers) ? providers : loadCatalog()
    const name = String(data?.name || '').trim()
    const brief = String(data?.brief || '').trim()
    const tasks = data?.tasks
    const result = await mod.classifySwarmRole({
      name,
      brief,
      tasks,
      routing,
      classifierConfig,
      providers: resolvedProviders,
      bypassCache: true,
    })
    const role = String(result?.role || 'worker').trim() || 'worker'
    const targetModel = resolveTargetModelForRole(role, routing)
    return {
      ok: true,
      role,
      method: String(result?.method || 'heuristic'),
      reason: String(result?.reason || ''),
      classifierModel: String(result?.classifierModel || ''),
      latencyMs: Number(result?.latencyMs) || 0,
      targetModel,
    }
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

export function snapshotCoreFiles(dir = here) {
  const out = {}
  try {
    for (const name of readdirSync(dir).sort()) {
      if (!CORE_FILES.test(name)) continue
      try {
        out[name] = createHash('sha256').update(readFileSync(join(dir, name))).digest('hex')
      } catch {}
    }
  } catch {}
  return JSON.stringify(out)
}

const isMain = (() => {
  try { return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)) }
  catch { return false }
})()

export function renderSidePanel(preferredLocale) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>供应商模型控制台</title><script src="/preload.js"></script><style>
:root{
  color-scheme:light dark;
  --ag-bg:var(--background,#f8fafc);
  --ag-fg:var(--foreground,#0f172a);
  --ag-muted:var(--muted-foreground,#64748b);
  --ag-border:var(--border,color-mix(in srgb,var(--ag-fg) 10%,transparent));
  --ag-surface:color-mix(in srgb,var(--ag-fg) 4%,transparent);
  --ag-surface-hover:color-mix(in srgb,var(--ag-fg) 7.5%,transparent);
  --ag-elevated:var(--card,var(--ag-bg));
  --ag-ok:#16a34a;--ag-ok-fg:#15803d;
  --ag-warn:#d97706;--ag-warn-fg:#b45309;
  --ag-bad:#dc2626;--ag-bad-fg:#dc2626;
}
@media (prefers-color-scheme: dark){
  :root{
    --ag-bg:var(--background,#111318);
    --ag-fg:var(--foreground,#f1f5f9);
    --ag-muted:var(--muted-foreground,#94a3b8);
    --ag-ok-fg:#4ade80;--ag-warn-fg:#fbbf24;--ag-bad-fg:#f87171;
  }
}
:root[data-theme="light"]{--ag-ok-fg:#15803d;--ag-warn-fg:#b45309;--ag-bad-fg:#dc2626}
:root[data-theme="dark"]{--ag-ok-fg:#4ade80;--ag-warn-fg:#fbbf24;--ag-bad-fg:#f87171}
*{box-sizing:border-box;margin:0;padding:0}
body{padding:12px 14px 20px;background:var(--ag-bg);color:var(--ag-fg);font:12.5px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif;-webkit-font-smoothing:antialiased}
.app{max-width:600px;margin:0 auto;display:flex;flex-direction:column;gap:14px}
.topbar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding-bottom:10px;border-bottom:1px solid var(--ag-border)}
.brand{display:flex;align-items:center;gap:8px;min-width:0}
h1{font-size:14px;line-height:20px;font-weight:600;letter-spacing:-.01em}
.conn{font-size:11px;line-height:18px;padding:0 7px;border-radius:999px;background:var(--ag-surface);color:var(--ag-muted);font-weight:500;white-space:nowrap}
.conn.ok{color:var(--ag-ok-fg);background:color-mix(in srgb,var(--ag-ok) 12%,transparent)}
.conn.warn{color:var(--ag-warn-fg);background:color-mix(in srgb,var(--ag-warn) 12%,transparent)}
.conn.bad{color:var(--ag-bad-fg);background:color-mix(in srgb,var(--ag-bad) 12%,transparent)}
.sec{display:flex;flex-direction:column;gap:6px;padding-bottom:12px;border-bottom:1px solid var(--ag-border)}
.sec:last-child{border-bottom:0;padding-bottom:0}
.head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px}
h2{font-size:11.5px;line-height:16px;font-weight:600;color:var(--ag-muted)}
.muted{color:var(--ag-muted);font-size:11px;line-height:16px}
.kv-list{display:flex;flex-direction:column}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:28px;padding:4px 0}
.row-label{display:flex;align-items:center;gap:7px;color:var(--ag-muted);font-size:12px;flex:none}
.row-val{font-size:12px;color:var(--ag-fg);text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;font-variant-numeric:tabular-nums}
.row-val-wrap{display:flex;align-items:center;gap:6px;min-width:0}
.btn-xs{padding:2px 7px;font-size:10.5px;line-height:15px}
.port-editor{display:flex;flex-direction:column;gap:4px;padding:6px 8px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-elevated)}
.port-input{max-width:140px}
code.row-val{font-family:ui-monospace,Consolas,monospace;font-size:11px;word-break:break-all}
.dot{width:7px;height:7px;border-radius:50%;display:inline-block;background:color-mix(in srgb,var(--ag-muted) 60%,transparent);flex:none}
.dot.ok{background:var(--ag-ok)}.dot.bad{background:var(--ag-bad)}.dot.warn{background:var(--ag-warn)}
.err{margin-top:4px;padding:7px 10px;border-radius:8px;background:color-mix(in srgb,var(--ag-bad) 9%,transparent);color:var(--ag-bad-fg);white-space:pre-wrap;word-break:break-word;font-size:11.5px;line-height:17px}
.ok-note{color:var(--ag-ok-fg);font-size:11px;line-height:16px}
.btns{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.btn{appearance:none;border:1px solid var(--ag-border);background:var(--ag-surface);color:var(--ag-fg);border-radius:6px;padding:3px 9px;font-size:11px;line-height:16px;cursor:pointer;transition:background-color .15s ease,border-color .15s ease;white-space:nowrap}
.btn:hover{background:var(--ag-surface-hover)}.btn[disabled]{opacity:.55;cursor:default}
.btn.primary{background:color-mix(in srgb,var(--ag-ok) 15%,transparent);border-color:color-mix(in srgb,var(--ag-ok) 35%,transparent);color:var(--ag-ok-fg);font-weight:500}
.btn.danger{color:var(--ag-bad-fg);border-color:color-mix(in srgb,var(--ag-bad) 30%,transparent)}
.seg{display:flex;gap:2px;padding:2px;border-radius:7px;background:var(--ag-surface);flex:none;flex-wrap:wrap}
.seg-btn{appearance:none;border:0;background:transparent;color:var(--ag-muted);border-radius:5px;padding:3px 8px;font-size:11px;line-height:16px;cursor:pointer;white-space:nowrap;transition:color .15s ease,background-color .15s ease}
.seg-btn:hover{color:var(--ag-fg)}
.seg-btn[disabled]{opacity:.55;cursor:default}
.seg-btn.active{background:var(--ag-elevated);color:var(--ag-fg);font-weight:500;box-shadow:0 1px 2px rgba(0,0,0,.08)}
.switch{appearance:none;border:0;background:transparent;color:inherit;width:100%;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 6px;margin:0 -6px;border-radius:8px;cursor:pointer;text-align:left;transition:background-color .15s ease}
.switch:hover{background:var(--ag-surface)}
.switch[disabled]{opacity:.6;cursor:default}
.sw-title{font-size:12.5px;line-height:17px;font-weight:500;color:var(--ag-fg)}
.pill{position:relative;width:30px;height:17px;border-radius:999px;background:color-mix(in srgb,var(--ag-fg) 20%,transparent);flex:none;transition:background-color .18s ease}
.pill::after{content:'';position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.22);transition:transform .18s cubic-bezier(.2,.8,.2,1)}
.switch[aria-checked="true"] .pill{background:var(--ag-ok)}.switch[aria-checked="true"] .pill::after{transform:translateX(13px)}
.ws-input{flex:1;min-width:0;appearance:none;background:var(--ag-surface);border:1px solid var(--ag-border);color:var(--ag-fg);border-radius:6px;padding:4px 8px;font:11.5px/16px ui-monospace,Consolas,monospace;outline:none}
.ws-input:focus{border-color:color-mix(in srgb,var(--ag-fg) 40%,transparent)}
.prov-title{font-size:11px;font-weight:500;color:var(--ag-muted);margin:6px 0 2px}
.model-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:5px 0}
.model-name{display:flex;align-items:center;gap:8px;min-width:0;flex:1;font-size:12.5px}
.model-name span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.badge{font-size:11px;color:var(--ag-muted);white-space:nowrap;font-variant-numeric:tabular-nums}
.badge.ok{color:var(--ag-ok-fg)}.badge.warn{color:var(--ag-warn-fg)}.badge.bad{color:var(--ag-bad-fg)}
.note-line{min-height:16px}
.note-line:empty{display:none}
.hybrid-card{padding:10px 11px;border-radius:10px;border:1px solid var(--ag-border);background:var(--ag-surface);display:flex;flex-direction:column;gap:6px}
.hybrid-adv{margin-top:4px;padding-top:6px;border-top:1px dashed var(--ag-border);display:flex;flex-direction:column;gap:4px}
.classifier-box{margin-top:6px;padding-top:8px;border-top:1px dashed var(--ag-border);display:flex;flex-direction:column;gap:6px}
.classifier-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.classifier-log{display:flex;flex-direction:column;gap:4px;margin-top:2px}
.log-list{display:flex;flex-direction:column;gap:4px;max-height:190px;overflow-y:auto;padding:5px 6px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-elevated)}
.log-item{display:flex;flex-direction:column;gap:2px;padding:4px 5px;border-radius:6px;font-size:11px;line-height:15px}
.log-item:hover{background:var(--ag-surface)}
.log-top{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.log-name{font-weight:500;color:var(--ag-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:150px}
.log-meta{color:var(--ag-muted);font-size:10.5px;white-space:nowrap;font-variant-numeric:tabular-nums}
.log-route{color:var(--ag-muted);font-size:10.5px;line-height:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,Consolas,monospace}
.tier-list{display:flex;flex-direction:column;gap:4px;padding:4px 0}
.tier-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:26px}
.tier-label{font-size:11.5px;color:var(--ag-muted);flex:none}
.tier-picker{position:relative;flex:1;min-width:0;display:flex;justify-content:flex-end}
.tier-trigger{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tier-menu{display:flex;flex-direction:column;gap:2px;margin-top:4px;padding:4px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-elevated);max-height:240px;overflow-y:auto;overflow-x:hidden}
.tier-opt{appearance:none;border:0;background:transparent;color:var(--ag-fg);text-align:left;padding:5px 8px;border-radius:5px;font-size:11.5px;line-height:1.4;min-height:26px;flex:none;width:100%;box-sizing:border-box;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tier-opt:hover{background:var(--ag-surface-hover)}
.tier-opt.active{background:color-mix(in srgb,var(--ag-ok) 15%,transparent);color:var(--ag-ok-fg);font-weight:500}
.hybrid-actions{display:flex;gap:6px;flex-wrap:wrap;padding-top:4px}
.prov-list{display:flex;flex-direction:column;gap:8px}
.prov-card{padding:9px 10px;border-radius:9px;border:1px solid var(--ag-border);background:var(--ag-surface);display:flex;flex-direction:column;gap:6px}
.prov-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.prov-card-title{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.prov-card-name{font-size:12.5px;font-weight:600;color:var(--ag-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tag{font-size:10.5px;line-height:16px;padding:0 6px;border-radius:5px;border:1px solid var(--ag-border);background:var(--ag-elevated);color:var(--ag-muted);white-space:nowrap}
.tag.local{color:var(--ag-ok-fg);border-color:color-mix(in srgb,var(--ag-ok) 30%,transparent)}
.tag.shared{color:var(--ag-muted)}
.tag.override{color:var(--ag-warn-fg);border-color:color-mix(in srgb,var(--ag-warn) 35%,transparent)}
.prov-url{font:11px/15px ui-monospace,Consolas,monospace;color:var(--ag-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.chip-list{display:flex;flex-wrap:wrap;gap:5px}
.chip{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;border:1px solid var(--ag-border);background:var(--ag-elevated);font-size:11px;line-height:16px;max-width:100%}
.chip-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:180px}
.chip-meta{font-size:10px;color:var(--ag-muted)}
.chip-btn{appearance:none;border:0;background:transparent;color:var(--ag-muted);cursor:pointer;font-size:10.5px;padding:0 2px;line-height:14px;border-radius:4px}
.chip-btn:hover{color:var(--ag-fg);background:var(--ag-surface-hover)}
.chip-btn.active{color:var(--ag-ok-fg);font-weight:600}
.drawer{padding:10px 11px;border-radius:10px;border:1px solid color-mix(in srgb,var(--ag-fg) 18%,transparent);background:var(--ag-elevated);display:flex;flex-direction:column;gap:8px}
.field{display:flex;flex-direction:column;gap:3px}
.field-label{font-size:11px;color:var(--ag-muted);font-weight:500}
.field-row{display:flex;gap:6px;align-items:center}
.field-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.check-row{display:flex;gap:14px;align-items:center;flex-wrap:wrap;padding:2px 0}
.check-label{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;color:var(--ag-fg);cursor:pointer}
.discover-box{display:flex;flex-direction:column;gap:5px;padding:7px 8px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-surface)}
.discover-grid{display:flex;flex-wrap:wrap;gap:4px;max-height:130px;overflow:auto}
.disc-pill{appearance:none;border:1px solid var(--ag-border);background:var(--ag-elevated);color:var(--ag-fg);border-radius:999px;padding:2px 8px;font-size:11px;cursor:pointer}
.disc-pill.selected{background:color-mix(in srgb,var(--ag-ok) 15%,transparent);border-color:color-mix(in srgb,var(--ag-ok) 40%,transparent);color:var(--ag-ok-fg);font-weight:500}
.meta-box{padding:8px 9px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-surface);display:flex;flex-direction:column;gap:6px}
.effort-pills{display:flex;flex-wrap:wrap;gap:4px}
.effort-pill{appearance:none;border:1px solid var(--ag-border);background:var(--ag-elevated);color:var(--ag-muted);border-radius:999px;padding:2px 8px;font-size:10.5px;cursor:pointer}
.effort-pill.active{background:color-mix(in srgb,var(--ag-ok) 15%,transparent);border-color:color-mix(in srgb,var(--ag-ok) 40%,transparent);color:var(--ag-ok-fg);font-weight:500}
:is(button):focus-visible{outline:2px solid color-mix(in srgb,var(--ag-fg) 45%,transparent);outline-offset:1px}
@media (prefers-reduced-motion: reduce){
  .btn,.seg-btn,.switch,.pill,.pill::after{transition:none!important}
}
</style></head><body><main class="app">
<header class="topbar"><div class="brand"><span id="connDot" class="dot"></span><h1 id="panelTitle">供应商模型控制台</h1><span id="connBadge" class="conn">…</span></div><span id="ver" class="muted"></span></header>
<section class="sec" id="hybridSec"><div class="hybrid-card"><div class="head"><h2 id="hybridTitle">原生混合网关 (OAuth + 第三方共存)</h2><span id="hybridBadge" class="conn">…</span></div><div id="hybridBox" class="kv-list muted">读取状态中…</div><div id="hybridNote" class="muted note-line"></div></div></section>
<section class="sec" id="providersSec"><div class="head"><h2 id="providersTitle">供应商与模型管理</h2><button id="addProviderBtn" type="button" class="btn primary">+ 添加供应商</button></div><div id="providerNote" class="muted note-line"></div><div id="providerFormWrap"></div><div id="providerList" class="prov-list muted">读取状态中…</div></section>
<section class="sec" id="healthSec"><div class="head"><h2 id="healthTitle">模型状态</h2><div class="btns"><button id="probeAll" type="button" class="btn">全部测速</button><button id="resetHealth" type="button" class="btn">重置状态</button></div></div><div id="probeNote" class="muted note-line"></div><div id="healthList"></div></section>
</main><script>
const { locale, t, diagnostic } = ${localeExpression(preferredLocale)}
document.documentElement.lang = locale
document.title = t('供应商模型控制台')
for (const [selector, label] of Object.entries({"#panelTitle": "供应商模型控制台", "#hybridTitle": "原生混合网关 (OAuth + 第三方共存)", "#hybridBox": "读取状态中…", "#providersTitle": "供应商与模型管理", "#addProviderBtn": "+ 添加供应商", "#providerList": "读取状态中…", "#healthTitle": "模型状态", "#probeAll": "全部测速", "#resetHealth": "重置状态"})) {
  document.querySelector(selector).textContent = t(label)
}
const token = new URLSearchParams(location.search).get('token') || ''
const ALL_PROTOCOLS = ['openai-responses', 'openai', 'anthropic', 'gemini']
const ALL_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
let probing = false
let lastSig = ''
let lastProvidersSig = ''
let openTierPicker = ''
let openHybridAdvanced = false
let openPortEditor = false
let hybridPortDraft = ''
let openRoutingLog = false
let routingLogEntries = null
let routingLogLoading = false
let routingLogError = ''
let lastHybridData = null
let lastCatalogData = []
let lastProvidersData = []
let confirmDeleteId = ''
let providerForm = null
function syncTheme() {
  try {
    const bg = getComputedStyle(document.body).backgroundColor
    const m = bg.match(/rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/)
    if (!m) return
    const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])].map(v => {
      const c = v / 255
      return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
    })
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    document.documentElement.dataset.theme = lum < 0.4 ? 'dark' : 'light'
  } catch {}
}
async function postApi(path, body) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers['x-sidecar-token'] = token
  const res = await fetch(path, { method: 'POST', headers, body: JSON.stringify(body || {}) })
  if (!res.ok) throw new Error('HTTP ' + res.status)
  return res.json()
}
function el(tag, cls, text) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = String(text)
  return node
}
function formatCompactTokens(num) {
  const n = Number(num)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1000000) return (n % 1000000 === 0 ? (n / 1000000) : (n / 1000000).toFixed(1)) + 'M'
  if (n >= 1000) return Math.round(n / 1000) + 'K'
  return String(n)
}
function makeRow(label, value, dotCls, titleText) {
  const row = el('div', 'row')
  const left = el('span', 'row-label')
  if (dotCls) left.appendChild(el('span', 'dot ' + dotCls))
  left.appendChild(document.createTextNode(label))
  const right = el('code', 'row-val', value ?? '')
  if (titleText) right.title = titleText
  row.append(left, right)
  return row
}
function makeHybridSwitch(key, title, note, checked) {
  const btn = el('button', 'switch')
  btn.type = 'button'
  btn.setAttribute('role', 'switch')
  btn.setAttribute('aria-checked', checked ? 'true' : 'false')
  const info = el('span')
  info.append(el('div', 'sw-title', title), el('div', 'muted', note))
  btn.append(info, el('span', 'pill'))
  btn.addEventListener('click', async () => {
    btn.disabled = true
    try {
      const res = await postApi('/api/hybrid/config', { [key]: !checked })
      if (res && res.ok === false && res.error) {
        document.getElementById('hybridNote').textContent = t("更新失败：") + res.error
      }
      await tick(true)
    } catch (e) {
      document.getElementById('hybridNote').textContent = t("开关更新失败：") + e.message
    } finally {
      btn.disabled = false
    }
  })
  return btn
}
function makeSwarmClassifierSwitch(field, title, note, checked, currentClassifier) {
  const btn = el('button', 'switch')
  btn.type = 'button'
  btn.setAttribute('role', 'switch')
  btn.setAttribute('aria-checked', checked ? 'true' : 'false')
  const info = el('span')
  info.append(el('div', 'sw-title', title), el('div', 'muted', note))
  btn.append(info, el('span', 'pill'))
  btn.addEventListener('click', async () => {
    btn.disabled = true
    try {
      const res = await postApi('/api/hybrid/config', {
        swarmRoleClassifier: {
          enabled: currentClassifier.enabled !== false,
          model: String(currentClassifier.model || ''),
          timeoutMs: Number(currentClassifier.timeoutMs) || 4500,
          overrideExplicitModel: Boolean(currentClassifier.overrideExplicitModel),
          [field]: !checked,
        },
      })
      if (res && res.ok === false && res.error) {
        document.getElementById('hybridNote').textContent = t("更新失败：") + res.error
      }
      await tick(true)
    } catch (e) {
      document.getElementById('hybridNote').textContent = t("开关更新失败：") + e.message
    } finally {
      btn.disabled = false
    }
  })
  return btn
}
function formatHybridUpstream(rawUrl, upstreamMode) {
  if (upstreamMode === 'agarmor') return 'agarmor:50100'
  if (upstreamMode === 'google-direct') return t("直连 Google")
  const raw = String(rawUrl || '').trim()
  if (!raw || raw === 'auto') return t("直连 Google")
  try {
    const u = new URL(raw)
    if (u.port === '50100' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return 'agarmor:50100'
    if (u.hostname.includes('googleapis.com')) return t("直连 Google")
    return u.host || raw
  } catch {
    return raw
  }
}
function buildTierOptions(catalog, currentVal) {
  const opts = [{ value: '', label: t("默认 Google") }]
  const seen = new Set([''])
  for (const p of (catalog || [])) {
    for (const m of (p.models || [])) {
      const ref = p.id + '::' + m
      if (seen.has(ref)) continue
      seen.add(ref)
      opts.push({ value: ref, label: p.name + ' / ' + m })
    }
  }
  if (currentVal && !seen.has(currentVal)) {
    opts.push({ value: currentVal, label: currentVal })
  }
  return opts
}
function buildClassifierModelOptions(catalog, currentVal) {
  const opts = [{ value: '', label: t("自动选择（最快健康第三方模型）") }]
  const seen = new Set([''])
  for (const p of (catalog || [])) {
    for (const m of (p.models || [])) {
      const cleanModel = String(m || '').trim()
      if (!cleanModel) continue
      const ref = p.id + '::' + cleanModel
      if (seen.has(ref)) continue
      seen.add(ref)
      opts.push({ value: ref, label: p.name + ' / ' + cleanModel })
    }
  }
  if (currentVal && !seen.has(currentVal)) {
    opts.push({ value: currentVal, label: currentVal })
  }
  return opts
}
const NATIVE_SWARM_MODELS = [
  ['gemini-4-neon-low', 'Gemini Neon (Low)'],
  ['gemini-4-neon-medium', 'Gemini Neon (Medium)'],
  ['gemini-4-neon-high', 'Gemini Neon (High)'],
  ['gemini-4-neon-xhigh', 'Gemini Neon (XHigh)'],
  ['gemini-4-carbon-low', 'Gemini Carbon (Low)'],
  ['gemini-4-carbon-medium', 'Gemini Carbon (Medium)'],
  ['gemini-4-carbon-high', 'Gemini Carbon (High)'],
  ['gemini-4-hydrogen-low', 'Gemini Hydrogen (Low)'],
  ['gemini-4-hydrogen-medium', 'Gemini Hydrogen (Medium)'],
  ['gemini-4-hydrogen-high', 'Gemini Hydrogen (High)'],
  ['gemini-4-hydrogen-xhigh', 'Gemini Hydrogen (XHigh)'],
  ['gemini-helium-low', 'Gemini Helium (Low)'],
  ['gemini-helium-medium', 'Gemini Helium (Medium)'],
  ['gemini-helium-high', 'Gemini Helium (High)'],
  ['gemini-helium-xhigh', 'Gemini Helium (XHigh)'],
  ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'],
  ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
  ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'],
  ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'],
  ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'],
]
function formatEffortBadge(effort) {
  const e = String(effort || '').trim().toLowerCase()
  if (!e) return ''
  if (e === 'xhigh') return 'XHigh'
  return e.charAt(0).toUpperCase() + e.slice(1)
}
function buildSwarmWorkerOptions(catalog, gw, currentVal, roleKind = 'worker') {
  const opts = []
  const seen = new Set()
  if (roleKind === 'verifier' || roleKind === 'researcher') {
    opts.push({ value: '', label: t("跟随默认力工（默认）") })
    opts.push({ value: '__follow_main__', label: t("跟随主会话") })
    seen.add('')
    seen.add('__follow_main__')
  } else {
    opts.push({ value: '', label: t("跟随主会话（默认）") })
    seen.add('')
  }
  const entries = Array.isArray(gw?.entries) ? gw.entries : []
  if (entries.length) {
    for (const e of entries) {
      const val = String(e.modelId || e.baseModelId || e.ref || '').trim()
      if (!val || seen.has(val)) continue
      seen.add(val)
      const prov = String(e.providerName || e.providerId || '').trim()
      const base = String(e.model || e.baseModelId || val).trim()
      const eff = formatEffortBadge(e.effort)
      const modelLabel = eff ? (base + ' (' + eff + ')') : base
      opts.push({ value: val, label: prov ? (prov + ' / ' + modelLabel) : modelLabel })
    }
  } else {
    const modelCounts = new Map()
    for (const p of (catalog || [])) {
      for (const m of (p.models || [])) {
        const key = String(m || '').trim().toLowerCase()
        if (key) modelCounts.set(key, (modelCounts.get(key) || 0) + 1)
      }
    }
    for (const p of (catalog || [])) {
      for (const m of (p.models || [])) {
        const cleanModel = String(m || '').trim()
        if (!cleanModel) continue
        const hasCollision = (modelCounts.get(cleanModel.toLowerCase()) || 0) > 1
        const val = hasCollision ? (p.id + '::' + cleanModel) : cleanModel
        if (seen.has(val)) continue
        seen.add(val)
        opts.push({ value: val, label: p.name + ' / ' + cleanModel })
      }
    }
  }
  const nativePrefix = t("原生") + ' / '
  for (const [nativeId, nativeLabel] of NATIVE_SWARM_MODELS) {
    if (seen.has(nativeId)) continue
    seen.add(nativeId)
    opts.push({ value: nativeId, label: nativePrefix + nativeLabel })
  }
  if (currentVal && !seen.has(currentVal)) {
    opts.push({ value: currentVal, label: currentVal })
  }
  return opts
}
function renderHybrid(h, catalog) {
  const box = document.getElementById('hybridBox')
  const badge = document.getElementById('hybridBadge')
  if (!box || !badge) return
  const prevMenu = typeof box.querySelector === 'function' ? box.querySelector('.tier-menu') : null
  const prevMenuFor = prevMenu?.dataset?.menuFor || ''
  const prevMenuScrollTop = Number(prevMenu?.scrollTop || 0)
  lastHybridData = h
  lastCatalogData = catalog || []
  if (!h) {
    badge.className = 'conn'
    badge.textContent = t("已停止（网关）")
    box.replaceChildren(el('div', 'muted', t("网关模块尚未就绪")))
    return
  }
  const cfg = h.hybridConfig || {}
  const gw = h.gatewayStatus || {}
  const pubMeta = h.publicMetadata || gw.publicMetadata || {}
  const boot = h.bootstrap || null
  const running = Boolean(h.running)
  const port = Number(h.port || cfg.port || 50110)
  const upstreamRaw = String(gw.activeUpstreamUrl || gw.upstreamUrl || cfg.upstreamUrl || '')
  const upstreamMode = String(gw.upstreamMode || '')
  const slotCount = Number(gw.slotCount ?? gw.activeSlots ?? (Array.isArray(gw.entries) ? gw.entries.length : (Array.isArray(gw.slots) ? gw.slots.length : 0)))
  const metaCount = Number(pubMeta.count || 0)
  const launchd = h.launchd || {}
  const daemon = h.daemon || launchd
  const zshrc = h.zshrc || {}

  badge.className = 'conn ' + (running ? 'ok' : '')
  badge.textContent = running ? t("运行中") : t("已停止（网关）")

  const autoEnabled = cfg.enabled !== false && cfg.autoBootstrap !== false
  let autoText = t("自动启动中或未就绪")
  let autoDot = ''
  if (!autoEnabled) {
    autoText = t("已暂停自动托管（手动模式）")
    autoDot = 'warn'
  } else if (boot?.liveActivated) {
    autoText = t("已自动启用 · 已热联动 Antigravity")
    autoDot = 'ok'
  } else if (running && h.mode === 'daemon') {
    autoText = t("已自动启用 · 后台守护运行中")
    autoDot = 'ok'
  } else if (running) {
    autoText = t("已自动启用 · 进程内运行")
    autoDot = 'ok'
  }

  const daemonKindLabel = daemon.kind === 'systemd'
    ? 'systemd'
    : (daemon.kind === 'detached' ? t("运行中 (后台进程)") : 'LaunchAgent')
  const modeSuffix = h.mode === 'daemon'
    ? daemonKindLabel
    : (h.mode === 'in-process' ? t("进程内回退") : t("已停止（网关）"))
  const launchdText = daemon.kind === 'systemd'
    ? (daemon.loaded ? t("运行中 (systemd)") : (daemon.installed ? t("已安装 (未运行)") : t("未安装")))
    : (daemon.kind === 'detached'
      ? (daemon.loaded ? t("运行中 (后台进程)") : t("未安装"))
      : (launchd.supported === false
        ? t("当前平台不支持")
        : (launchd.loaded ? t("运行中 (LaunchAgent)") : (launchd.installed ? t("已安装 (未运行)") : t("未安装")))))
  const launchdDot = (daemon.loaded || launchd.loaded) ? 'ok' : ((daemon.installed || launchd.installed) ? 'warn' : '')
  const zshrcUrl = String(zshrc.url || '')
  const zshrcText = zshrc.configured
    ? (t("已配置") + (zshrcUrl ? ' · ' + zshrcUrl : ''))
    : t("未配置")
  const metaText = metaCount > 0 ? t("{0} 条", metaCount.toLocaleString()) : t("未缓存")
  const metaDot = metaCount > 0 ? (pubMeta.stale ? 'warn' : 'ok') : ''

  const portRow = el('div', 'row')
  const portLeft = el('span', 'row-label')
  if (running) portLeft.appendChild(el('span', 'dot ok'))
  portLeft.appendChild(document.createTextNode(t("网关端口")))
  const portRight = el('div', 'row-val-wrap')
  portRight.appendChild(el('code', 'row-val', String(port) + ' · ' + modeSuffix))
  const portEditBtn = el('button', 'btn btn-xs', openPortEditor ? t("收起") : t("修改端口"))
  portEditBtn.type = 'button'
  portEditBtn.dataset.action = 'togglePortEditor'
  portEditBtn.addEventListener('click', () => {
    if (openPortEditor) {
      openPortEditor = false
      hybridPortDraft = ''
      renderHybrid(lastHybridData, lastCatalogData)
    } else {
      openPortEditor = true
      hybridPortDraft = String(port)
      renderHybrid(lastHybridData, lastCatalogData)
      const inp = document.getElementById('hybridPortInput')
      if (inp) {
        inp.focus?.()
        inp.select?.()
      }
    }
  })
  portRight.appendChild(portEditBtn)
  portRow.append(portLeft, portRight)

  const nodes = [
    makeRow(t("自动托管"), autoText, autoDot, (boot?.notes || []).join(', ')),
    portRow,
  ]
  if (openPortEditor) {
    const portWrap = el('div', 'port-editor')
    const portFormRow = el('div', 'field-row')
    const portInput = el('input', 'ws-input port-input')
    portInput.id = 'hybridPortInput'
    portInput.type = 'number'
    portInput.min = '1024'
    portInput.max = '65535'
    portInput.step = '1'
    portInput.inputMode = 'numeric'
    portInput.placeholder = t("输入端口 (1024-65535)")
    portInput.value = hybridPortDraft || String(port)
    portInput.addEventListener('input', () => {
      hybridPortDraft = portInput.value
    })
    const portApplyBtn = el('button', 'btn primary', t("应用"))
    portApplyBtn.type = 'button'
    const portCancelBtn = el('button', 'btn', t("取消"))
    portCancelBtn.type = 'button'
    const submitPort = async () => {
      const note = document.getElementById('hybridNote')
      const nextPort = Number(String(portInput.value || '').trim())
      if (!Number.isInteger(nextPort) || nextPort < 1024 || nextPort > 65535) {
        note.textContent = t("端口号需在 1024–65535 之间")
        return
      }
      portApplyBtn.disabled = true
      portCancelBtn.disabled = true
      portInput.disabled = true
      note.textContent = t("切换中…")
      try {
        const res = await postApi('/api/hybrid/config', { port: nextPort })
        if (res && res.ok === false) {
          note.textContent = t("更新失败：") + (res.error || 'unknown')
        } else if (res?.running || res?.hybridConfig?.enabled === false) {
          openPortEditor = false
          hybridPortDraft = ''
          note.textContent = t("已切换端口至 {0}", nextPort)
        } else {
          hybridPortDraft = String(nextPort)
          note.textContent = t("端口 {0} 启动失败：{1}", nextPort, res?.startError || 'unknown')
        }
        await tick(true)
      } catch (e) {
        note.textContent = t("更新失败：") + e.message
      } finally {
        portApplyBtn.disabled = false
        portCancelBtn.disabled = false
        portInput.disabled = false
      }
    }
    portInput.addEventListener('keydown', e => {
      if (e.key === 'Enter') {
        e.preventDefault()
        void submitPort()
      } else if (e.key === 'Escape') {
        e.preventDefault()
        openPortEditor = false
        hybridPortDraft = ''
        renderHybrid(lastHybridData, lastCatalogData)
      }
    })
    portApplyBtn.addEventListener('click', () => { void submitPort() })
    portCancelBtn.addEventListener('click', () => {
      openPortEditor = false
      hybridPortDraft = ''
      renderHybrid(lastHybridData, lastCatalogData)
    })
    portFormRow.append(portInput, portApplyBtn, portCancelBtn)
    portWrap.append(portFormRow, el('div', 'muted', t("端口范围 1024–65535，保存后自动切换并热联动")))
    nodes.push(portWrap)
  }
  if (!running && h.startError) {
    nodes.push(el('div', 'err', t("网关启动失败：{0}", h.startError)))
  }
  nodes.push(
    makeRow(t("上游链路"), formatHybridUpstream(upstreamRaw, upstreamMode), running ? 'ok' : '', upstreamRaw || 'Google'),
    makeRow(t("活跃槽位"), t("{0} 个 (M1500+)", slotCount), slotCount > 0 ? 'ok' : ''),
    makeRow(t("公共元信息库"), metaText, metaDot, pubMeta.updatedAt || ''),
  )
  if (h.available === false) {
    nodes.push(el('div', 'muted', t("网关模块尚未就绪")))
  }

  const swarmRoles = (cfg.swarmRoleModels && typeof cfg.swarmRoleModels === 'object') ? cfg.swarmRoleModels : {}
  const swarmHint = t("未显式指定 model 的 /swarm 成员按角色自动路由（支持第三方全档位与原生模型；主控跟随主会话选择器，显式指定的 model 优先保留）")
  const swarmWrap = el('div', 'tier-list')
  swarmWrap.append(el('div', 'sw-title', t("蜂群分角色模型路由")))
  const swarmRoleSpecs = [
    { key: 'worker', pickerId: 'swarmWorker', label: t("默认力工 (worker)"), val: String(cfg.defaultSwarmWorkerModel || '') },
    { key: 'verifier', pickerId: 'swarmRole:verifier', label: t("审查/验收 (verifier)"), val: String(swarmRoles.verifier || '') },
    { key: 'researcher', pickerId: 'swarmRole:researcher', label: t("调研/规划 (researcher)"), val: String(swarmRoles.researcher || '') },
    { key: 'monitor', pickerId: 'swarmRole:monitor', label: t("监控 (monitor)"), val: String(swarmRoles.monitor || '') },
    { key: 'narrator', pickerId: 'swarmRole:narrator', label: t("解说 (narrator)"), val: String(swarmRoles.narrator || '') },
  ]
  for (const spec of swarmRoleSpecs) {
    const roleOpts = buildSwarmWorkerOptions(catalog, gw, spec.val, spec.key)
    const roleActive = roleOpts.find(o => o.value === spec.val) || roleOpts[0]
    const row = el('div', 'tier-row')
    const lbl = el('span', 'tier-label', spec.label)
    lbl.title = swarmHint
    row.appendChild(lbl)
    const picker = el('div', 'tier-picker')
    const trig = el('button', 'btn tier-trigger', roleActive.label)
    trig.type = 'button'
    trig.dataset.picker = spec.pickerId
    trig.title = (spec.val || roleActive.label) + ' · ' + swarmHint
    trig.addEventListener('click', () => {
      openTierPicker = openTierPicker === spec.pickerId ? '' : spec.pickerId
      renderHybrid(lastHybridData, lastCatalogData)
    })
    picker.appendChild(trig)
    row.appendChild(picker)
    swarmWrap.appendChild(row)
    if (openTierPicker === spec.pickerId) {
      const menu = el('div', 'tier-menu')
      menu.dataset.menuFor = spec.pickerId
      for (const opt of roleOpts) {
        const optBtn = el('button', 'tier-opt' + (opt.value === spec.val ? ' active' : ''), opt.label)
        optBtn.type = 'button'
        optBtn.addEventListener('click', async () => {
          optBtn.disabled = true
          openTierPicker = ''
          try {
            const payload = spec.key === 'worker'
              ? { defaultSwarmWorkerModel: opt.value }
              : {
                  swarmRoleModels: {
                    verifier: String(swarmRoles.verifier || ''),
                    researcher: String(swarmRoles.researcher || ''),
                    monitor: String(swarmRoles.monitor || ''),
                    narrator: String(swarmRoles.narrator || ''),
                    [spec.key]: opt.value,
                  },
                }
            const res = await postApi('/api/hybrid/config', payload)
            if (res && res.ok === false && res.error) {
              document.getElementById('hybridNote').textContent = t("更新失败：") + res.error
            }
            await tick(true)
          } catch (e) {
            document.getElementById('hybridNote').textContent = t("更新失败：") + e.message
          }
        })
        menu.appendChild(optBtn)
      }
      swarmWrap.appendChild(menu)
    }
  }
  swarmWrap.appendChild(el('div', 'muted', swarmHint))

  const classifierCfg = (cfg.swarmRoleClassifier && typeof cfg.swarmRoleClassifier === 'object') ? cfg.swarmRoleClassifier : {}
  const classifierEnabled = classifierCfg.enabled !== false
  const overrideExplicit = Boolean(classifierCfg.overrideExplicitModel)
  const classifierModelVal = String(classifierCfg.model || '')
  const classifierHint = t("未指定时自动选择当前最快的健康第三方模型进行语义分类；模型不可用时自动回退本地启发式规则")
  const classifierBox = el('div', 'classifier-box')
  classifierBox.id = 'swarmClassifierBox'
  const classifierHead = el('div', 'classifier-head')
  classifierHead.append(
    el('div', 'sw-title', t("智能角色语义评估")),
    el('span', 'tag' + (classifierEnabled ? ' local' : ''), classifierEnabled ? t("已开启") : t("未开启")),
  )
  classifierBox.appendChild(classifierHead)
  classifierBox.append(
    makeSwarmClassifierSwitch('enabled', t("启用第三方模型语义评估"), t("评估 worker 的 name + brief 以自动识别角色（模型不可用时自动回退本地启发式规则）"), classifierEnabled, classifierCfg),
    makeSwarmClassifierSwitch('overrideExplicitModel', t("拦截并覆写已指定的模型"), t("开启后，即使调用方显式传入了 model 参数也会被拦截，并按分类得到的角色改写为对应路由模型"), overrideExplicit, classifierCfg),
  )
  const classifierOpts = buildClassifierModelOptions(catalog, classifierModelVal)
  const activeClassifierOpt = classifierOpts.find(o => o.value === classifierModelVal) || classifierOpts[0]
  const classifierModelRow = el('div', 'tier-row')
  const classifierModelLbl = el('span', 'tier-label', t("评估用模型"))
  classifierModelLbl.title = classifierHint
  classifierModelRow.appendChild(classifierModelLbl)
  const classifierPicker = el('div', 'tier-picker')
  const classifierTrig = el('button', 'btn tier-trigger', activeClassifierOpt.label)
  classifierTrig.type = 'button'
  classifierTrig.dataset.picker = 'swarmRoleClassifierModel'
  classifierTrig.title = (classifierModelVal || activeClassifierOpt.label) + ' · ' + classifierHint
  classifierTrig.addEventListener('click', () => {
    openTierPicker = openTierPicker === 'swarmRoleClassifierModel' ? '' : 'swarmRoleClassifierModel'
    renderHybrid(lastHybridData, lastCatalogData)
  })
  classifierPicker.appendChild(classifierTrig)
  classifierModelRow.appendChild(classifierPicker)
  classifierBox.appendChild(classifierModelRow)
  classifierBox.appendChild(el('div', 'muted', classifierHint))
  if (openTierPicker === 'swarmRoleClassifierModel') {
    const menu = el('div', 'tier-menu')
    menu.dataset.menuFor = 'swarmRoleClassifierModel'
    for (const opt of classifierOpts) {
      const optBtn = el('button', 'tier-opt' + (opt.value === classifierModelVal ? ' active' : ''), opt.label)
      optBtn.type = 'button'
      optBtn.addEventListener('click', async () => {
        optBtn.disabled = true
        openTierPicker = ''
        try {
          const res = await postApi('/api/hybrid/config', {
            swarmRoleClassifier: {
              enabled: classifierCfg.enabled !== false,
              model: opt.value,
              timeoutMs: Number(classifierCfg.timeoutMs) || 4500,
              overrideExplicitModel: Boolean(classifierCfg.overrideExplicitModel),
            },
          })
          if (res && res.ok === false && res.error) {
            document.getElementById('hybridNote').textContent = t("更新失败：") + res.error
          }
          await tick(true)
        } catch (e) {
          document.getElementById('hybridNote').textContent = t("更新失败：") + e.message
        }
      })
      menu.appendChild(optBtn)
    }
    classifierBox.appendChild(menu)
  }
  const logSection = el('div', 'classifier-log')
  const logHead = el('div', 'head')
  const logCount = Array.isArray(routingLogEntries) ? ' (' + routingLogEntries.length + ')' : ''
  const logToggle = el('button', 'btn btn-xs', (openRoutingLog ? '▾ ' : '▸ ') + t("最近路由记录") + logCount)
  logToggle.type = 'button'
  logToggle.dataset.action = 'toggleRoutingLog'
  logToggle.addEventListener('click', () => {
    openRoutingLog = !openRoutingLog
    renderHybrid(lastHybridData, lastCatalogData)
    if (openRoutingLog) void fetchRoutingLog()
  })
  const logRefreshBtn = el('button', 'btn btn-xs', routingLogLoading ? t("刷新中…") : t("刷新"))
  logRefreshBtn.type = 'button'
  logRefreshBtn.disabled = routingLogLoading
  logRefreshBtn.dataset.action = 'refreshRoutingLog'
  logRefreshBtn.addEventListener('click', () => {
    if (!routingLogLoading) void fetchRoutingLog()
  })
  logHead.append(logToggle, logRefreshBtn)
  logSection.appendChild(logHead)
  if (openRoutingLog) {
    if (routingLogError) {
      logSection.appendChild(el('div', 'err', t("加载路由记录失败：") + routingLogError))
    } else if (!Array.isArray(routingLogEntries)) {
      logSection.appendChild(el('div', 'muted', t("读取状态中…")))
    } else if (!routingLogEntries.length) {
      logSection.appendChild(el('div', 'muted', t("暂无路由记录")))
    } else {
      const logList = el('div', 'log-list')
      for (const entry of routingLogEntries.slice(0, 30)) {
        const item = el('div', 'log-item')
        const workerName = String(entry?.workerName || 'worker')
        const role = String(entry?.role || 'worker')
        const method = String(entry?.method || '')
        const resolvedModel = String(entry?.resolvedModel || '')
        const latencyMs = Number(entry?.latencyMs)
        const reason = String(entry?.reason || '')
        const classifierModel = String(entry?.classifierModel || '')
        const explicitModel = String(entry?.explicitModel || '')
        const overwritten = Boolean(entry?.overwritten)
        const at = String(entry?.at || '')
        const top = el('div', 'log-top')
        const left = el('div', 'row-val-wrap')
        left.appendChild(el('span', 'log-name', workerName))
        left.appendChild(el('span', 'tag' + (overwritten ? ' override' : ' local'), role))
        if (overwritten) left.appendChild(el('span', 'tag override', t("覆写")))
        const metaParts = []
        if (method) metaParts.push(method)
        if (Number.isFinite(latencyMs) && latencyMs >= 0) metaParts.push(Math.round(latencyMs) + 'ms')
        top.append(left, el('span', 'log-meta', metaParts.join(' · ')))
        const routeLine = el('div', 'log-route', resolvedModel || t("跟随主会话"))
        const titleParts = []
        if (reason) titleParts.push(reason)
        if (classifierModel) titleParts.push('classifier: ' + classifierModel)
        if (explicitModel) titleParts.push('explicit: ' + explicitModel)
        if (at) titleParts.push(at)
        item.title = titleParts.join(' | ')
        item.append(top, routeLine)
        logList.appendChild(item)
      }
      logSection.appendChild(logList)
    }
  }
  classifierBox.appendChild(logSection)
  swarmWrap.appendChild(classifierBox)
  nodes.push(swarmWrap)

  const actions = el('div', 'hybrid-actions')
  const refreshBtn = el('button', 'btn', t("热刷新原生模型"))
  refreshBtn.type = 'button'
  refreshBtn.addEventListener('click', async () => {
    refreshBtn.disabled = true
    const note = document.getElementById('hybridNote')
    note.textContent = t("刷新中…")
    try {
      const res = await postApi('/api/hybrid/refresh-models', {})
      note.textContent = res?.nativeRefresh?.refreshed
        ? t("已热刷新原生模型列表")
        : t("网关目录已重载（未检测到可刷新的 AGY 窗口）")
      await tick(true)
    } catch (e) {
      note.textContent = t("刷新失败：") + e.message
    } finally {
      refreshBtn.disabled = false
    }
  })
  actions.appendChild(refreshBtn)

  const advToggle = el('button', 'btn', openHybridAdvanced ? t("收起高级选项") : t("高级与手动管理"))
  advToggle.type = 'button'
  advToggle.addEventListener('click', () => {
    openHybridAdvanced = !openHybridAdvanced
    renderHybrid(lastHybridData, lastCatalogData)
  })
  actions.appendChild(advToggle)
  nodes.push(actions)

  if (openHybridAdvanced) {
    const adv = el('div', 'hybrid-adv')
    adv.append(
      makeRow(t("后台守护"), launchdText, launchdDot, launchd.plistPath || daemon.unitPath || ''),
      makeRow(t("Shell 环境变量"), zshrcText, zshrc.configured ? 'ok' : 'warn', zshrcUrl),
      makeHybridSwitch('enabled', t("启用原生混合网关"), t("启动本地 CCPA 混合网关，原生 OAuth 与第三方模型共存于原生选择器"), Boolean(cfg.enabled)),
      makeHybridSwitch('autoBootstrap', t("自动后台守护与热联动"), t("插件启动时自动拉起后台网关并热切换到 Antigravity，无需手动执行脚本"), cfg.autoBootstrap !== false),
      makeHybridSwitch('exposeToSubagent', t("开放给子代理 (MODEL_PROVIDER_GOOGLE)"), t("允许子代理与蜂群通过原生协议调用已配置的第三方模型"), cfg.exposeToSubagent !== false),
    )

    const tiers = (cfg.tieredModelIds && typeof cfg.tieredModelIds === 'object') ? cfg.tieredModelIds : {}
    const tierWrap = el('div', 'tier-list')
    tierWrap.append(el('div', 'sw-title', t("子代理分层路由")), el('div', 'muted', t("为不同档位子代理指定第三方模型，留空则使用默认 Google")))
    const tierSpecs = [
      ['flashLite', 'flashLite'],
      ['flash', 'flash'],
      ['pro', 'pro'],
    ]
    for (const [tierKey, tierLabel] of tierSpecs) {
      const currentVal = String(tiers[tierKey] || '')
      const opts = buildTierOptions(catalog, currentVal)
      const activeOpt = opts.find(o => o.value === currentVal) || opts[0]
      const row = el('div', 'tier-row')
      row.appendChild(el('span', 'tier-label', tierLabel))
      const picker = el('div', 'tier-picker')
      const trig = el('button', 'btn tier-trigger', activeOpt.label)
      trig.type = 'button'
      trig.dataset.tier = tierKey
      trig.title = currentVal || t("默认 Google")
      trig.addEventListener('click', () => {
        openTierPicker = openTierPicker === tierKey ? '' : tierKey
        renderHybrid(lastHybridData, lastCatalogData)
      })
      picker.appendChild(trig)
      row.appendChild(picker)
      tierWrap.appendChild(row)
      if (openTierPicker === tierKey) {
        const menu = el('div', 'tier-menu')
        menu.dataset.menuFor = tierKey
        for (const opt of opts) {
          const optBtn = el('button', 'tier-opt' + (opt.value === currentVal ? ' active' : ''), opt.label)
          optBtn.type = 'button'
          optBtn.addEventListener('click', async () => {
            optBtn.disabled = true
            openTierPicker = ''
            try {
              const nextTiers = {
                flashLite: String(tiers.flashLite || ''),
                flash: String(tiers.flash || ''),
                pro: String(tiers.pro || ''),
                [tierKey]: opt.value,
              }
              await postApi('/api/hybrid/config', { tieredModelIds: nextTiers })
              await tick(true)
            } catch (e) {
              document.getElementById('hybridNote').textContent = t("更新失败：") + e.message
            }
          })
          menu.appendChild(optBtn)
        }
        tierWrap.appendChild(menu)
      }
    }
    adv.appendChild(tierWrap)

    const daemonActions = el('div', 'hybrid-actions')
    const isInstalled = Boolean(launchd.installed || daemon.installed)
    const daemonBtn = el('button', 'btn', isInstalled ? t("卸载后台守护 (LaunchAgent)") : t("安装后台守护 (LaunchAgent)"))
    daemonBtn.type = 'button'
    if (launchd.supported === false && daemon.supported === false) daemonBtn.disabled = true
    daemonBtn.addEventListener('click', async () => {
      daemonBtn.disabled = true
      const note = document.getElementById('hybridNote')
      note.textContent = t("正在处理后台守护…")
      try {
        const action = isInstalled ? 'uninstall' : 'install'
        const res = await postApi('/api/hybrid/launchd', { action, configureShell: true })
        if (res?.ok) {
          note.textContent = action === 'install'
            ? t("已安装并启动后台守护 (LaunchAgent)")
            : t("已卸载后台守护 (LaunchAgent)")
        } else {
          note.textContent = t("守护进程操作失败：") + (res?.error || 'unknown')
        }
        await tick(true)
      } catch (e) {
        note.textContent = t("守护进程操作失败：") + e.message
      } finally {
        daemonBtn.disabled = false
      }
    })
    daemonActions.appendChild(daemonBtn)

    const refreshMetaBtn = el('button', 'btn', t("刷新公共元信息库"))
    refreshMetaBtn.type = 'button'
    refreshMetaBtn.addEventListener('click', async () => {
      refreshMetaBtn.disabled = true
      const note = document.getElementById('hybridNote')
      note.textContent = t("刷新元信息中…")
      try {
        const res = await postApi('/api/hybrid/refresh-metadata', {})
        if (res?.ok) {
          note.textContent = t("已刷新公共元信息库（{0} 条）", Number(res.count || 0).toLocaleString())
        } else {
          note.textContent = t("刷新失败：") + (res?.error || 'unknown')
        }
        await tick(true)
      } catch (e) {
        note.textContent = t("刷新失败：") + e.message
      } finally {
        refreshMetaBtn.disabled = false
      }
    })
    daemonActions.appendChild(refreshMetaBtn)

    adv.appendChild(daemonActions)
    nodes.push(adv)
  }

  box.replaceChildren(...nodes)
  if (openTierPicker && prevMenuFor === openTierPicker && prevMenuScrollTop > 0 && typeof box.querySelector === 'function') {
    const nextMenu = box.querySelector('.tier-menu')
    if (nextMenu && nextMenu.dataset?.menuFor === openTierPicker) {
      nextMenu.scrollTop = prevMenuScrollTop
    }
  }
}

async function fetchRoutingLog() {
  routingLogLoading = true
  routingLogError = ''
  renderHybrid(lastHybridData, lastCatalogData)
  try {
    const res = await fetch('/api/hybrid/routing-log', { cache: 'no-store' })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const data = await res.json()
    routingLogEntries = Array.isArray(data?.entries) ? data.entries : []
  } catch (e) {
    routingLogError = e?.message || String(e)
    if (!Array.isArray(routingLogEntries)) routingLogEntries = []
  } finally {
    routingLogLoading = false
    renderHybrid(lastHybridData, lastCatalogData)
  }
}
function openProviderForm(existing = null) {
  const clonedMeta = {}
  if (existing?.modelMeta && typeof existing.modelMeta === 'object') {
    for (const [k, v] of Object.entries(existing.modelMeta)) {
      clonedMeta[k] = { ...v, ...(Array.isArray(v?.reasoningEfforts) ? { reasoningEfforts: [...v.reasoningEfforts] } : {}) }
    }
  }
  providerForm = {
    mode: existing ? (existing.source === 'shared' ? 'override' : 'edit') : 'add',
    id: existing?.id || '',
    source: existing?.source || 'local',
    name: existing?.name || '',
    protocol: existing?.protocol || 'openai-responses',
    baseUrl: existing?.baseUrl || '',
    apiKey: '',
    showKey: false,
    hasExistingKey: Boolean(existing?.hasApiKey),
    apiKeyPreview: existing?.apiKeyPreview || '',
    models: Array.isArray(existing?.models) ? [...existing.models] : [],
    modelInput: '',
    modelMeta: clonedMeta,
    activeMetaModel: '',
    discoveredModels: [],
    discoverFilter: '',
    discoverNote: '',
    formNote: '',
    formNoteIsErr: false,
    busy: false,
  }
  renderProviderForm()
}

function closeProviderForm() {
  providerForm = null
  const wrap = document.getElementById('providerFormWrap')
  if (wrap) wrap.replaceChildren()
}

function addModelsToForm(rawText) {
  if (!providerForm) return
  const parts = String(rawText || '').split(/[\\n,]/).map(s => s.trim()).filter(Boolean)
  let added = false
  for (const m of parts) {
    if (!providerForm.models.includes(m)) {
      providerForm.models.push(m)
      added = true
    }
  }
  providerForm.modelInput = ''
  if (added) renderProviderForm()
}

function ensureFormModelMeta(model) {
  if (!providerForm.modelMeta[model]) providerForm.modelMeta[model] = {}
  return providerForm.modelMeta[model]
}

function renderProviderForm() {
  const wrap = document.getElementById('providerFormWrap')
  if (!wrap) return
  if (!providerForm) {
    wrap.replaceChildren()
    return
  }
  const f = providerForm
  const box = el('div', 'drawer')

  const head = el('div', 'head')
  const titleText = f.mode === 'add'
    ? t("添加供应商")
    : (f.mode === 'override' ? t("覆写共享供应商") : t("编辑供应商"))
  head.appendChild(el('div', 'sw-title', titleText))
  const closeBtn = el('button', 'btn', t("关闭表单"))
  closeBtn.type = 'button'
  closeBtn.addEventListener('click', closeProviderForm)
  head.appendChild(closeBtn)
  box.appendChild(head)

  const nameField = el('div', 'field')
  nameField.appendChild(el('label', 'field-label', t("名称")))
  const nameInp = el('input', 'ws-input')
  nameInp.type = 'text'
  nameInp.value = f.name
  nameInp.placeholder = t("例如 OpenAI / DeepSeek / 中转站")
  nameInp.addEventListener('input', () => { f.name = nameInp.value })
  nameField.appendChild(nameInp)
  box.appendChild(nameField)

  const protoField = el('div', 'field')
  protoField.appendChild(el('label', 'field-label', t("协议")))
  const protoSeg = el('div', 'seg')
  for (const proto of ALL_PROTOCOLS) {
    const b = el('button', 'seg-btn' + (f.protocol === proto ? ' active' : ''), proto)
    b.type = 'button'
    b.addEventListener('click', () => {
      f.protocol = proto
      renderProviderForm()
    })
    protoSeg.appendChild(b)
  }
  protoField.appendChild(protoSeg)
  box.appendChild(protoField)

  const urlField = el('div', 'field')
  urlField.appendChild(el('label', 'field-label', t("API 地址 (Base URL)")))
  const urlInp = el('input', 'ws-input')
  urlInp.type = 'text'
  urlInp.value = f.baseUrl
  urlInp.placeholder = 'https://api.openai.com/v1'
  urlInp.addEventListener('input', () => { f.baseUrl = urlInp.value })
  urlField.appendChild(urlInp)
  box.appendChild(urlField)

  const keyField = el('div', 'field')
  keyField.appendChild(el('label', 'field-label', t("API Key")))
  const keyRow = el('div', 'field-row')
  const keyInp = el('input', 'ws-input')
  keyInp.type = f.showKey ? 'text' : 'password'
  keyInp.value = f.apiKey
  keyInp.placeholder = f.hasExistingKey ? t("(保持不变)") : t("输入 API Key（可选，留空按无鉴权发送）")
  keyInp.addEventListener('input', () => { f.apiKey = keyInp.value })
  const toggleKeyBtn = el('button', 'btn', f.showKey ? t("隐藏") : t("显示"))
  toggleKeyBtn.type = 'button'
  toggleKeyBtn.addEventListener('click', () => {
    f.showKey = !f.showKey
    renderProviderForm()
  })
  keyRow.append(keyInp, toggleKeyBtn)
  keyField.appendChild(keyRow)
  if (f.hasExistingKey && f.apiKeyPreview) {
    keyField.appendChild(el('div', 'muted', t("当前密钥：{0}", f.apiKeyPreview)))
  }
  box.appendChild(keyField)

  const modelsField = el('div', 'field')
  modelsField.appendChild(el('label', 'field-label', t("模型列表")))
  const modelRow = el('div', 'field-row')
  const modelInp = el('input', 'ws-input')
  modelInp.type = 'text'
  modelInp.value = f.modelInput
  modelInp.placeholder = t("输入模型 ID（逗号分隔或回车添加）")
  modelInp.addEventListener('input', () => { f.modelInput = modelInp.value })
  modelInp.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault()
      addModelsToForm(modelInp.value)
    }
  })
  const addModelBtn = el('button', 'btn', t("添加"))
  addModelBtn.type = 'button'
  addModelBtn.addEventListener('click', () => addModelsToForm(modelInp.value))

  const fetchModelsBtn = el('button', 'btn', t("拉取模型"))
  fetchModelsBtn.type = 'button'
  fetchModelsBtn.addEventListener('click', async () => {
    const cleanUrl = f.baseUrl.trim()
    if (!/^https?:\\/\\//i.test(cleanUrl)) {
      f.formNote = t("请先填写有效 Base URL")
      f.formNoteIsErr = true
      renderProviderForm()
      return
    }
    fetchModelsBtn.disabled = true
    fetchModelsBtn.textContent = t("拉取中…")
    try {
      const res = await postApi('/api/providers/discover-models', {
        protocol: f.protocol,
        baseUrl: cleanUrl,
        apiKey: f.apiKey.trim(),
        providerId: f.id,
      })
      if (res?.ok && Array.isArray(res.models) && res.models.length) {
        f.discoveredModels = res.models
        f.discoverNote = t("已拉取 {0} 个模型，点击勾选加入", res.models.length)
        f.formNote = ''
        f.formNoteIsErr = false
      } else if (res?.ok) {
        f.discoveredModels = []
        f.discoverNote = t("未拉取到可用模型")
      } else {
        f.formNote = t("拉取失败：") + (res?.error || 'unknown')
        f.formNoteIsErr = true
      }
    } catch (e) {
      f.formNote = t("拉取失败：") + e.message
      f.formNoteIsErr = true
    } finally {
      renderProviderForm()
    }
  })
  modelRow.append(modelInp, addModelBtn, fetchModelsBtn)
  modelsField.appendChild(modelRow)

  if (f.discoveredModels.length) {
    const discBox = el('div', 'discover-box')
    if (f.discoverNote) discBox.appendChild(el('div', 'muted', f.discoverNote))
    if (f.discoveredModels.length > 8) {
      const filterInp = el('input', 'ws-input')
      filterInp.type = 'text'
      filterInp.value = f.discoverFilter
      filterInp.placeholder = t("筛选拉取到的模型…")
      filterInp.addEventListener('input', () => {
        f.discoverFilter = filterInp.value
        renderProviderForm()
      })
      discBox.appendChild(filterInp)
    }
    const grid = el('div', 'discover-grid')
    const kw = f.discoverFilter.trim().toLowerCase()
    const filtered = kw ? f.discoveredModels.filter(m => m.toLowerCase().includes(kw)) : f.discoveredModels
    for (const m of filtered.slice(0, 120)) {
      const selected = f.models.includes(m)
      const pill = el('button', 'disc-pill' + (selected ? ' selected' : ''), (selected ? '✓ ' : '+ ') + m)
      pill.type = 'button'
      pill.addEventListener('click', () => {
        if (f.models.includes(m)) {
          f.models = f.models.filter(x => x !== m)
          if (f.activeMetaModel === m) f.activeMetaModel = ''
        } else {
          f.models.push(m)
        }
        renderProviderForm()
      })
      grid.appendChild(pill)
    }
    discBox.appendChild(grid)
    modelsField.appendChild(discBox)
  }

  if (f.models.length) {
    const chips = el('div', 'chip-list')
    for (const m of f.models) {
      const meta = f.modelMeta[m] || {}
      const chip = el('span', 'chip')
      chip.appendChild(el('span', 'chip-text', m))
      const parts = []
      if (meta.contextWindow) parts.push(formatCompactTokens(meta.contextWindow))
      if (Array.isArray(meta.reasoningEfforts) && meta.reasoningEfforts.length) parts.push(t("{0} 档", meta.reasoningEfforts.length))
      if (parts.length) chip.appendChild(el('span', 'chip-meta', parts.join('·')))

      const metaBtn = el('button', 'chip-btn' + (f.activeMetaModel === m ? ' active' : ''), t("配置"))
      metaBtn.type = 'button'
      metaBtn.addEventListener('click', () => {
        f.activeMetaModel = f.activeMetaModel === m ? '' : m
        renderProviderForm()
      })
      const rmBtn = el('button', 'chip-btn', '×')
      rmBtn.type = 'button'
      rmBtn.addEventListener('click', () => {
        f.models = f.models.filter(x => x !== m)
        delete f.modelMeta[m]
        if (f.activeMetaModel === m) f.activeMetaModel = ''
        renderProviderForm()
      })
      chip.append(metaBtn, rmBtn)
      chips.appendChild(chip)
    }
    modelsField.appendChild(chips)
  }

  if (f.activeMetaModel && f.models.includes(f.activeMetaModel)) {
    const targetModel = f.activeMetaModel
    const meta = ensureFormModelMeta(targetModel)
    const metaBox = el('div', 'meta-box')
    const metaHead = el('div', 'head')
    metaHead.appendChild(el('div', 'sw-title', t("模型元信息：{0}", targetModel)))
    const autoBtn = el('button', 'btn', t("自动填充元信息"))
    autoBtn.type = 'button'
    autoBtn.addEventListener('click', async () => {
      autoBtn.disabled = true
      autoBtn.textContent = t("填充中…")
      try {
        const res = await postApi('/api/providers/autofill-meta', {
          model: targetModel,
          protocol: f.protocol,
          providerName: f.name,
        })
        if (res?.ok && res.meta) {
          f.modelMeta[targetModel] = { ...meta, ...res.meta }
          f.formNote = t("已自动填充元信息（来源：{0}）", res.source || 'catalog')
          f.formNoteIsErr = false
        } else {
          f.formNote = t("自动填充失败：") + (res?.error || 'unknown')
          f.formNoteIsErr = true
        }
      } catch (e) {
        f.formNote = t("自动填充失败：") + e.message
        f.formNoteIsErr = true
      } finally {
        renderProviderForm()
      }
    })
    metaHead.appendChild(autoBtn)
    metaBox.appendChild(metaHead)

    const dispField = el('div', 'field')
    dispField.appendChild(el('label', 'field-label', t("显示名")))
    const dispInp = el('input', 'ws-input')
    dispInp.type = 'text'
    dispInp.value = meta.displayName || ''
    dispInp.placeholder = t("可选自定义显示名")
    dispInp.addEventListener('input', () => { meta.displayName = dispInp.value })
    dispField.appendChild(dispInp)
    metaBox.appendChild(dispField)

    const grid = el('div', 'field-grid')
    const ctxField = el('div', 'field')
    ctxField.appendChild(el('label', 'field-label', t("上下文窗口")))
    const ctxInp = el('input', 'ws-input')
    ctxInp.type = 'number'
    ctxInp.min = '1024'
    ctxInp.value = meta.contextWindow ? String(meta.contextWindow) : ''
    ctxInp.placeholder = '1000000'
    ctxInp.addEventListener('input', () => {
      const n = Number(ctxInp.value)
      if (Number.isFinite(n) && n > 0) meta.contextWindow = Math.floor(n)
      else delete meta.contextWindow
    })
    ctxField.appendChild(ctxInp)

    const outField = el('div', 'field')
    outField.appendChild(el('label', 'field-label', t("最大输出 Token")))
    const outInp = el('input', 'ws-input')
    outInp.type = 'number'
    outInp.min = '256'
    outInp.value = meta.maxOutputTokens ? String(meta.maxOutputTokens) : ''
    outInp.placeholder = '128000'
    outInp.addEventListener('input', () => {
      const n = Number(outInp.value)
      if (Number.isFinite(n) && n > 0) meta.maxOutputTokens = Math.floor(n)
      else delete meta.maxOutputTokens
    })
    outField.appendChild(outInp)
    grid.append(ctxField, outField)
    metaBox.appendChild(grid)

    const checkRow = el('div', 'check-row')
    const imgLbl = el('label', 'check-label')
    const imgCb = el('input')
    imgCb.type = 'checkbox'
    imgCb.checked = Boolean(meta.supportsImages)
    imgCb.addEventListener('change', () => { meta.supportsImages = imgCb.checked })
    imgLbl.append(imgCb, document.createTextNode(t("支持图片")))

    const thinkLbl = el('label', 'check-label')
    const thinkCb = el('input')
    thinkCb.type = 'checkbox'
    thinkCb.checked = meta.supportsThinking !== undefined ? Boolean(meta.supportsThinking) : (Array.isArray(meta.reasoningEfforts) && meta.reasoningEfforts.length > 0)
    thinkCb.addEventListener('change', () => { meta.supportsThinking = thinkCb.checked })
    thinkLbl.append(thinkCb, document.createTextNode(t("支持思考")))
    checkRow.append(imgLbl, thinkLbl)
    metaBox.appendChild(checkRow)

    const effortField = el('div', 'field')
    effortField.appendChild(el('label', 'field-label', t("思考深度档位")))
    const effortWrap = el('div', 'effort-pills')
    const activeEfforts = new Set(Array.isArray(meta.reasoningEfforts) ? meta.reasoningEfforts : [])
    for (const eff of ALL_EFFORTS) {
      const pill = el('button', 'effort-pill' + (activeEfforts.has(eff) ? ' active' : ''), eff)
      pill.type = 'button'
      pill.addEventListener('click', () => {
        if (activeEfforts.has(eff)) activeEfforts.delete(eff)
        else activeEfforts.add(eff)
        meta.reasoningEfforts = ALL_EFFORTS.filter(x => activeEfforts.has(x))
        renderProviderForm()
      })
      effortWrap.appendChild(pill)
    }
    effortField.appendChild(effortWrap)
    metaBox.appendChild(effortField)
    modelsField.appendChild(metaBox)
  }

  box.appendChild(modelsField)

  if (f.formNote) {
    box.appendChild(el('div', f.formNoteIsErr ? 'err' : 'ok-note', f.formNote))
  }

  const foot = el('div', 'btns')
  const testBtn = el('button', 'btn', t("测试连接"))
  testBtn.type = 'button'
  testBtn.disabled = f.busy
  testBtn.addEventListener('click', async () => {
    if (f.modelInput.trim()) addModelsToForm(f.modelInput)
    const testModel = f.activeMetaModel || f.models[0] || ''
    if (!/^https?:\\/\\//i.test(f.baseUrl.trim())) {
      f.formNote = t("请先填写有效 Base URL")
      f.formNoteIsErr = true
      renderProviderForm()
      return
    }
    if (!testModel) {
      f.formNote = t("请先至少添加一个模型用于测试")
      f.formNoteIsErr = true
      renderProviderForm()
      return
    }
    f.busy = true
    testBtn.disabled = true
    testBtn.textContent = t("测试中…")
    try {
      const res = await postApi('/api/providers/test', {
        providerId: f.id,
        name: f.name.trim(),
        protocol: f.protocol,
        baseUrl: f.baseUrl.trim(),
        apiKey: f.apiKey.trim(),
        model: testModel,
      })
      if (res?.ok) {
        f.formNote = t("连接成功 · {0}ms", res.latencyMs || 0)
        f.formNoteIsErr = false
      } else {
        f.formNote = t("连接失败：") + (res?.error || 'unknown')
        f.formNoteIsErr = true
      }
    } catch (e) {
      f.formNote = t("连接失败：") + e.message
      f.formNoteIsErr = true
    } finally {
      f.busy = false
      renderProviderForm()
    }
  })

  const saveBtn = el('button', 'btn primary', f.busy ? t("保存中…") : t("保存并刷新 AGY"))
  saveBtn.type = 'button'
  saveBtn.disabled = f.busy
  saveBtn.addEventListener('click', async () => {
    if (f.modelInput.trim()) addModelsToForm(f.modelInput)
    if (!f.name.trim() || !/^https?:\\/\\//i.test(f.baseUrl.trim()) || !f.models.length) {
      f.formNote = t("请先填写名称、有效 Base URL 并至少添加一个模型")
      f.formNoteIsErr = true
      renderProviderForm()
      return
    }
    f.busy = true
    renderProviderForm()
    try {
      const res = await postApi('/api/providers', {
        id: f.id || undefined,
        name: f.name.trim(),
        protocol: f.protocol,
        baseUrl: f.baseUrl.trim(),
        apiKey: f.apiKey.trim(),
        keepExistingApiKey: !f.apiKey.trim() && f.hasExistingKey,
        models: f.models,
        modelMeta: f.modelMeta,
      })
      if (res?.ok) {
        document.getElementById('providerNote').textContent = t("已保存供应商并刷新模型列表")
        closeProviderForm()
        await tick(true)
      } else {
        f.busy = false
        f.formNote = t("保存失败：") + (res?.error || 'unknown')
        f.formNoteIsErr = true
        renderProviderForm()
      }
    } catch (e) {
      f.busy = false
      f.formNote = t("保存失败：") + e.message
      f.formNoteIsErr = true
      renderProviderForm()
    }
  })

  const cancelBtn = el('button', 'btn', t("取消"))
  cancelBtn.type = 'button'
  cancelBtn.addEventListener('click', closeProviderForm)

  foot.append(testBtn, saveBtn, cancelBtn)
  box.appendChild(foot)
  wrap.replaceChildren(box)
}

function renderProviders(providers) {
  const box = document.getElementById('providerList')
  if (!box) return
  lastProvidersData = Array.isArray(providers) ? providers : []
  if (!lastProvidersData.length) {
    box.replaceChildren(el('div', 'muted', t("暂无已配置的供应商，点击右上角「+ 添加供应商」直接新增，无需手动编辑 JSON。")))
    return
  }
  const nodes = lastProvidersData.map(p => {
    const card = el('div', 'prov-card')
    const head = el('div', 'prov-card-head')
    const titleWrap = el('div', 'prov-card-title')
    titleWrap.appendChild(el('span', 'prov-card-name', p.name))
    titleWrap.appendChild(el('span', 'tag', p.protocol))
    const srcLabel = p.source === 'shared' ? t("共享") : (p.source === 'override' ? t("本地覆写") : t("本地"))
    titleWrap.appendChild(el('span', 'tag ' + (p.source || 'local'), srcLabel))

    const actions = el('div', 'btns')
    const editBtn = el('button', 'btn', t("编辑"))
    editBtn.type = 'button'
    editBtn.addEventListener('click', () => {
      confirmDeleteId = ''
      openProviderForm(p)
    })

    const testBtn = el('button', 'btn', t("测试"))
    testBtn.type = 'button'
    testBtn.addEventListener('click', async () => {
      const firstModel = p.models?.[0]
      if (!firstModel) return
      testBtn.disabled = true
      testBtn.textContent = t("测试中…")
      const note = document.getElementById('providerNote')
      try {
        const res = await postApi('/api/providers/test', { ref: p.id + '::' + firstModel })
        note.textContent = res?.ok
          ? (p.name + ' / ' + firstModel + ' · ' + t("连接成功 · {0}ms", res.latencyMs || 0))
          : (t("连接失败：") + (res?.error || 'unknown'))
        await tick(true)
      } catch (e) {
        note.textContent = t("连接失败：") + e.message
      } finally {
        testBtn.disabled = false
        testBtn.textContent = t("测试")
      }
    })

    const isConfirming = confirmDeleteId === p.id
    const delLabel = isConfirming
      ? t("确认删除?")
      : (p.source === 'override' ? t("还原默认") : (p.source === 'shared' ? t("隐藏共享") : t("删除")))
    const delBtn = el('button', 'btn' + (isConfirming ? ' danger' : ''), delLabel)
    delBtn.type = 'button'
    delBtn.addEventListener('click', async () => {
      if (confirmDeleteId !== p.id) {
        confirmDeleteId = p.id
        renderProviders(lastProvidersData)
        return
      }
      confirmDeleteId = ''
      delBtn.disabled = true
      const note = document.getElementById('providerNote')
      try {
        const res = await postApi('/api/providers/delete', { id: p.id, source: p.source })
        if (res?.ok) {
          note.textContent = res.action === 'reverted_override'
            ? t("已还原共享供应商默认配置")
            : (res.action === 'excluded_shared' ? t("已隐藏共享供应商") : t("已删除供应商并刷新模型列表"))
          await tick(true)
        } else {
          note.textContent = t("删除失败：") + (res?.error || 'unknown')
        }
      } catch (e) {
        note.textContent = t("删除失败：") + e.message
      } finally {
        delBtn.disabled = false
      }
    })

    actions.append(editBtn, testBtn, delBtn)
    head.append(titleWrap, actions)
    card.appendChild(head)

    const urlInfo = (p.baseUrl || '') + ' · ' + (p.hasApiKey ? p.apiKeyPreview : t("无密钥"))
    const urlEl = el('div', 'prov-url', urlInfo)
    urlEl.title = p.baseUrl || ''
    card.appendChild(urlEl)

    const chips = el('div', 'chip-list')
    for (const m of (p.models || [])) {
      const meta = p.modelMeta?.[m] || {}
      const efforts = p.modelEfforts?.[m] || meta.reasoningEfforts || []
      const chip = el('span', 'chip')
      chip.appendChild(el('span', 'chip-text', meta.displayName || m))
      chip.title = m
      const badges = []
      if (meta.contextWindow) badges.push(formatCompactTokens(meta.contextWindow))
      if (Array.isArray(efforts) && efforts.length) badges.push(t("{0} 档", efforts.length))
      if (badges.length) chip.appendChild(el('span', 'chip-meta', badges.join('·')))
      chips.appendChild(chip)
    }
    card.appendChild(chips)
    return card
  })
  box.replaceChildren(...nodes)
}

function renderHealth(d) {
  const box = document.getElementById('healthList')
  const health = d.health || {}
  const now = Date.now()
  const nodes = []
  for (const p of (d.catalog || [])) {
    nodes.push(el('div', 'prov-title', p.name + ' [' + p.protocol + ']'))
    for (const m of (p.models || [])) {
      const ref = p.id + '::' + m
      const h = health[ref]
      const cooling = h?.cooldownUntil > now
      const dotCls = cooling ? 'warn' : (h?.status === 'ok' ? 'ok' : (h?.status === 'error' ? 'bad' : ''))
      const statusText = cooling
        ? (t("冷却 ") + Math.max(1, Math.ceil((h.cooldownUntil - now) / 60000)) + 'm')
        : (h?.ewmaMs ? (h.ewmaMs + 'ms') : (h?.status === 'error' ? t("失败") : t("未测")))
      const row = el('div', 'model-row')
      const nameWrap = el('div', 'model-name')
      nameWrap.append(el('span', 'dot ' + (dotCls || '')), el('span', '', m))
      if (h?.lastError) row.title = diagnostic(h.lastError)
      const right = el('div', 'btns')
      right.appendChild(el('span', 'badge' + (dotCls ? ' ' + dotCls : ''), statusText))
      const pBtn = el('button', 'btn', t("测速"))
      pBtn.type = 'button'
      pBtn.addEventListener('click', async () => {
        pBtn.disabled = true
        pBtn.textContent = t("测速中")
        try { await postApi('/api/probe', { ref }); await tick(true) }
        catch (e) { document.getElementById('probeNote').textContent = t("测速失败：") + e.message }
        finally { pBtn.disabled = false; pBtn.textContent = t("测速") }
      })
      right.appendChild(pBtn)
      row.append(nameWrap, right)
      nodes.push(row)
    }
  }
  box.replaceChildren(...(nodes.length ? nodes : [el('div', 'muted', t("暂无外接模型"))]))
}

async function tick(force = false) {
  syncTheme()
  try {
    const [d, hybridData, provData] = await Promise.all([
      fetch('/api/status', { cache: 'no-store' }).then(r => r.json()),
      fetch('/api/hybrid/status', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch('/api/providers', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null),
    ])
    const nowMin = Math.floor(Date.now() / 60000)
    const providers = Array.isArray(provData?.providers) ? provData.providers : []
    const provSig = JSON.stringify([providers, confirmDeleteId])
    if (force || provSig !== lastProvidersSig) {
      lastProvidersSig = provSig
      renderProviders(providers)
    }

    const sig = JSON.stringify([d.version, d.catalog, d.health, hybridData, openTierPicker, openHybridAdvanced, openPortEditor, nowMin])
    if (!force && (sig === lastSig || openPortEditor)) return
    lastSig = sig

    if (!force && openTierPicker) {
      lastHybridData = hybridData
      lastCatalogData = d.catalog || []
    } else {
      renderHybrid(hybridData, d.catalog)
    }
    document.getElementById('ver').textContent = 'v' + (d.version || '')
    const running = Boolean(hybridData?.running)
    const connDot = document.getElementById('connDot')
    const connBadge = document.getElementById('connBadge')
    connDot.className = 'dot ' + (running ? 'ok' : 'warn')
    connBadge.className = 'conn ' + (running ? 'ok' : 'warn')
    connBadge.textContent = running ? t("运行中") : t("已停止（网关）")

    renderHealth(d)
  } catch (e) {
    document.getElementById('connDot').className = 'dot bad'
    document.getElementById('connBadge').className = 'conn bad'
    document.getElementById('connBadge').textContent = t("错误")
    document.getElementById('hybridBox').replaceChildren(el('div', 'err', t("状态读取失败：") + (e?.message || e)))
  }
}
document.getElementById('addProviderBtn').addEventListener('click', () => {
  confirmDeleteId = ''
  openProviderForm(null)
})
document.getElementById('probeAll').addEventListener('click', async () => {
  if (probing) return
  probing = true
  const btn = document.getElementById('probeAll')
  const note = document.getElementById('probeNote')
  btn.disabled = true
  note.textContent = t("正在测速…")
  try {
    const res = await postApi('/api/probe', {})
    const okN = (res.results || []).filter(r => r.ok).length
    note.textContent = t("测速完成：") + okN + '/' + (res.results || []).length + t(" 可用")
    await tick(true)
  } catch (e) {
    note.textContent = t("测速失败：") + e.message
  } finally {
    probing = false
    btn.disabled = false
  }
})
document.getElementById('resetHealth').addEventListener('click', async () => {
  await postApi('/api/health/reset', {})
  document.getElementById('probeNote').textContent = t("已重置全部模型状态")
  await tick(true)
})
tick(true)
setInterval(() => tick(false), 3000)
</script></body></html>`
}

export const SIDE_PANEL_HTML = renderSidePanel()

async function probeAllCatalog(providers) {
  const targets = publicCatalog(providers).flatMap(p => p.models.map(m => m.ref))
  const results = new Array(targets.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(4, Math.max(1, targets.length)) }, async () => {
    while (cursor < targets.length) {
      const idx = cursor++
      results[idx] = await probeModel(targets[idx], { providers })
    }
  })
  await Promise.all(workers)
  return results
}

if (isMain) {
  const keepAliveTimer = setInterval(() => {}, 1 << 30)
  const preferredLocale = readPreferredLocale()
  const hybridController = createHybridController()
  await hybridController.boot().catch(err => {
    console.error('[agy-supplier] hybrid gateway boot error:', err?.message || err)
  })
  console.log('[agy-supplier] sidecar started')

  const status = () => {
    const providers = loadCatalog()
    const pub = publicCatalog(providers)
    return {
      version: VERSION,
      plugin: 'agy-supplier-models',
      providers: pub.length,
      models: pub.reduce((sum, p) => sum + p.models.length, 0),
      health: loadHealthStore(),
      catalog: pub.map(p => ({
        id: p.id,
        name: p.name,
        protocol: p.protocol,
        models: p.models.map(m => m.model),
        modelEfforts: Object.fromEntries(p.models.map(m => [m.model, m.reasoningEfforts])),
      })),
    }
  }

  if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    try {
      const { SidecarApp } = await import('sidecar_sdk')
      const app = new SidecarApp()
      app.page('/', () => renderSidePanel(preferredLocale))
      app.api('/api/status', status, 'GET')
      app.api('/api/hybrid/status', () => hybridController.getStatus(), 'GET')
      app.api('/api/hybrid/config', data => hybridController.updateConfig(data), 'POST')
      app.api('/api/hybrid/refresh-models', () => hybridController.refreshModels(), 'POST')
      app.api('/api/hybrid/refresh-metadata', () => hybridController.refreshPublicMetadata(), 'POST')
      app.api('/api/hybrid/launchd', data => hybridController.manageLaunchd(data), 'POST')
      app.api('/api/hybrid/routing-log', () => readHybridRoutingLog(), 'GET')
      app.api('/api/hybrid/test-role-classify', data => runRoleClassifyPreview(data, {
        getHybridConfig: () => hybridController.getConfig(),
        providers: loadCatalog(),
      }), 'POST')
      app.api('/api/providers', () => listManagedProviders(), 'GET')
      app.api('/api/providers', async data => {
        const res = saveLocalProvider(data)
        if (res.ok) {
          const refresh = await hybridController.refreshModels().catch(() => ({ ok: false }))
          return { ...res, refresh }
        }
        return res
      }, 'POST')
      const handleDeleteProvider = async data => {
        const res = deleteLocalProvider(data)
        if (res.ok) {
          const refresh = await hybridController.refreshModels().catch(() => ({ ok: false }))
          return { ...res, refresh }
        }
        return res
      }
      app.api('/api/providers/delete', handleDeleteProvider, 'POST')
      app.api('/api/providers', handleDeleteProvider, 'DELETE')
      app.api('/api/providers/discover-models', data => discoverProviderModels(data), 'POST')
      app.api('/api/providers/test', data => testProviderConnection(data), 'POST')
      app.api('/api/providers/autofill-meta', data => autofillModelMetadata(data), 'POST')
      app.api('/api/probe', async data => {
        const providers = loadCatalog()
        if (data?.ref) {
          const single = await probeModel(String(data.ref), { providers })
          return { ok: true, results: [single], health: loadHealthStore() }
        }
        const results = await probeAllCatalog(providers)
        return { ok: true, results, health: loadHealthStore() }
      }, 'POST')
      app.api('/api/health/reset', data => {
        const health = resetHealth(String(data?.ref || ''))
        return { ok: true, health }
      }, 'POST')
      app.run()
    } catch (error) {
      console.error('[agy-supplier] sidecar web UI failed:', error?.message || error)
    }
  }

  const initialCoreSnapshot = snapshotCoreFiles(here)
  let reloadTimer = null
  let reloading = false
  const triggerReload = () => {
    if (reloading) return
    reloading = true
    console.log('[agy-supplier] core file contents changed; restarting sidecar')
    void hybridController.stop().finally(() => {
      setTimeout(() => process.exit(0), 150)
    })
  }
  try {
    const watcher = watch(here, (_eventType, filename) => {
      if (reloading) return
      if (filename && !CORE_FILES.test(String(filename))) return
      clearTimeout(reloadTimer)
      reloadTimer = setTimeout(() => {
        if (reloading) return
        if (snapshotCoreFiles(here) === initialCoreSnapshot) return
        triggerReload()
      }, 300)
    })
    watcher.unref?.()
  } catch {}

  const shutdown = () => {
    void hybridController.stop().finally(() => {
      setTimeout(() => process.exit(0), 100)
    })
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  void keepAliveTimer
}

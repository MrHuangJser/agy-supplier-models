import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, watch, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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
import {
  inferQuotaPoolForBucket,
  inferQuotaPoolForModel,
  mergeSwarmQuotaFallback,
  normalizeSwarmRoleFallbacks,
  pickSwarmRoleFallbacksPatch,
  reconcileQuotaWithBuckets,
  resolveSwarmDataDir,
} from './swarm_role_classifier.mjs'
import {
  readSupplierQuotaCache,
  refreshSupplierQuotas,
  SUPPLIER_QUOTA_CACHE_TTL_MS,
  SUPPLIER_QUOTA_UNSUPPORTED_TTL_MS,
} from './supplier_quota.mjs'

import {
  generateSwarmAutoAssignment,
  inferModelTierRank,
  pickAutoAssignEvaluator,
} from './swarm_auto_assign.mjs'

const here = dirname(fileURLToPath(import.meta.url))
function resolvePluginVersion() {
  for (const rel of ['../../plugin.json', './package.json']) {
    try {
      const parsed = JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'))
      const v = String(parsed?.version || '').trim()
      if (v) return v
    } catch {}
  }
  return '0.0.0'
}
const GIT_SHA_RE = /^[0-9a-f]{7,64}$/i

export function resolveGitShortSha(repoRoot = join(here, '..', '..')) {
  try {
    let gitDir = join(repoRoot, '.git')
    if (!existsSync(gitDir)) return ''
    if (statSync(gitDir).isFile()) {
      // Linked worktree or submodule: gitdir may be absolute or relative to the checkout
      const m = /^gitdir:\s*(.+)$/im.exec(readFileSync(gitDir, 'utf8'))
      if (!m) return ''
      gitDir = resolve(repoRoot, m[1].trim())
    }
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim()
    if (GIT_SHA_RE.test(head)) return head.slice(0, 7)

    const refName = (/^ref:\s*(.+)$/i.exec(head)?.[1] || '').trim()
    if (!/^refs\/[A-Za-z0-9._\/-]+$/.test(refName) || refName.includes('..')) return ''

    // Branch refs of a linked worktree live in the main repository, named by commondir
    const refDirs = [gitDir]
    const commonDirFile = join(gitDir, 'commondir')
    if (existsSync(commonDirFile)) refDirs.push(resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim()))

    for (const dir of refDirs) {
      const loosePath = join(dir, refName)
      if (!existsSync(loosePath)) continue
      const sha = readFileSync(loosePath, 'utf8').trim()
      if (GIT_SHA_RE.test(sha)) return sha.slice(0, 7)
    }
    for (const dir of refDirs) {
      const packedPath = join(dir, 'packed-refs')
      if (!existsSync(packedPath)) continue
      for (const line of readFileSync(packedPath, 'utf8').split(/\r?\n/)) {
        const [sha, name] = line.trim().split(/\s+/)
        if (name === refName && GIT_SHA_RE.test(sha)) return sha.slice(0, 7)
      }
    }
  } catch {}
  return ''
}
const CORE_FILES = /^(?:main\.mjs|provider\.mjs|health\.mjs|ccpa_hybrid_server\.mjs|hybrid_daemon\.mjs|ccpa_codec\.mjs|slot_registry\.mjs|model_metadata_catalog\.mjs|swarm_role_classifier\.mjs|swarm_auto_assign\.mjs|supplier_quota\.mjs|i18n(?:-[a-z-]+)?\.mjs|package\.json)$/i
const DEFAULT_HYBRID_PORT_FALLBACK = 50110
const DEFAULT_SHARED_STORE = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'ai-providers.json')
const VALID_PROTOCOLS = new Set(['openai', 'openai-responses', 'anthropic', 'gemini'])
const SWARM_ROLES = ['worker', 'verifier', 'researcher', 'monitor', 'narrator']
const RESERVED_SWARM_ROLES = new Set([...SWARM_ROLES, 'all', 'coordinator'])
const CUSTOM_ROLE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
const MAX_CUSTOM_SWARM_ROLES = 20
const MAX_QUOTA_FALLBACK_CHAIN = 6
const VALID_SOFT_QUOTA_ACTIONS = new Set(['none', 'downshift_effort', 'use_low_model'])
const NATIVE_QUOTA_STALE_MS = 60 * 60 * 1000
const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_SUFFIX_RE = /-(?:off|minimal|low|medium|high|xhigh|max)$/i
const DEFAULT_SWARM_ROLE_EFFORT = {
  worker: { mode: 'auto', minEffort: '', maxEffort: '' },
  verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
  researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
  monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
  narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
}
const DEFAULT_SWARM_ROLE_ESCALATION = {
  worker: { lowModel: '', highModel: '', maxModel: '' },
  verifier: { lowModel: '', highModel: '', maxModel: '' },
  researcher: { lowModel: '', highModel: '', maxModel: '' },
  monitor: { lowModel: '', highModel: '', maxModel: '' },
  narrator: { lowModel: '', highModel: '', maxModel: '' },
}
const DEFAULT_SWARM_QUOTA_FALLBACK = {
  enabled: true,
  softThreshold: 0.35,
  softAction: 'downshift_effort',
  hardEnabled: true,
  threshold: 0.2,
  fallbackModel: '',
  fallbackChain: [],
  respectRoleEffort: true,
}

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
  if (data.swarmRoleEffort && typeof data.swarmRoleEffort === 'object' && !Array.isArray(data.swarmRoleEffort)) {
    const effortPatch = {}
    for (const role of SWARM_ROLES) {
      const rawRole = data.swarmRoleEffort[role]
      if (!rawRole || typeof rawRole !== 'object' || Array.isArray(rawRole)) continue
      const entry = {}
      if (rawRole.mode === 'auto' || rawRole.mode === 'fixed') entry.mode = rawRole.mode
      if (typeof rawRole.minEffort === 'string') entry.minEffort = normalizeEffortBound(rawRole.minEffort)
      if (typeof rawRole.maxEffort === 'string') entry.maxEffort = normalizeEffortBound(rawRole.maxEffort)
      if (entry.minEffort && entry.maxEffort && EFFORT_ORDER.indexOf(entry.minEffort) > EFFORT_ORDER.indexOf(entry.maxEffort)) {
        entry.maxEffort = entry.minEffort
      }
      if (Object.keys(entry).length) effortPatch[role] = entry
    }
    if (Object.keys(effortPatch).length) patch.swarmRoleEffort = effortPatch
  }
  if (data.swarmRoleEscalation && typeof data.swarmRoleEscalation === 'object' && !Array.isArray(data.swarmRoleEscalation)) {
    const escPatch = {}
    for (const role of SWARM_ROLES) {
      const rawRole = data.swarmRoleEscalation[role]
      if (!rawRole || typeof rawRole !== 'object' || Array.isArray(rawRole)) continue
      const entry = {}
      if (typeof rawRole.lowModel === 'string') entry.lowModel = rawRole.lowModel.trim()
      if (typeof rawRole.highModel === 'string') entry.highModel = rawRole.highModel.trim()
      if (typeof rawRole.maxModel === 'string') entry.maxModel = rawRole.maxModel.trim()
      if (Object.keys(entry).length) escPatch[role] = entry
    }
    if (Object.keys(escPatch).length) patch.swarmRoleEscalation = escPatch
  }
  if (Array.isArray(data.swarmCustomRoles)) {
    patch.swarmCustomRoles = normalizeSwarmCustomRoles(data.swarmCustomRoles)
  }
  if (data.swarmQuotaFallback && typeof data.swarmQuotaFallback === 'object' && !Array.isArray(data.swarmQuotaFallback)) {
    const src = data.swarmQuotaFallback
    const fb = {}
    if (typeof src.enabled === 'boolean') fb.enabled = src.enabled
    if (typeof src.hardEnabled === 'boolean') fb.hardEnabled = src.hardEnabled
    if (typeof src.softThreshold === 'number' || (typeof src.softThreshold === 'string' && src.softThreshold.trim() !== '')) {
      const n = Number(src.softThreshold)
      if (Number.isFinite(n)) fb.softThreshold = Math.round(Math.min(0.95, Math.max(0, n)) * 1000) / 1000
    }
    if (typeof src.softAction === 'string') {
      const act = src.softAction.trim().toLowerCase()
      if (VALID_SOFT_QUOTA_ACTIONS.has(act)) fb.softAction = act
    }
    if (typeof src.threshold === 'number' || (typeof src.threshold === 'string' && src.threshold.trim() !== '')) {
      const n = Number(src.threshold)
      if (Number.isFinite(n)) fb.threshold = Math.round(Math.min(0.95, Math.max(0, n)) * 1000) / 1000
    }
    if (fb.hardEnabled !== false && fb.softThreshold !== undefined && fb.threshold !== undefined && fb.softThreshold > 0 && fb.softThreshold < fb.threshold) {
      fb.softThreshold = fb.threshold
    }
    if (typeof src.fallbackModel === 'string') fb.fallbackModel = src.fallbackModel.trim()
    if (Array.isArray(src.fallbackChain)) fb.fallbackChain = normalizeFallbackChain(src.fallbackChain)
    if (typeof src.respectRoleEffort === 'boolean') fb.respectRoleEffort = src.respectRoleEffort
    const roleFallbacks = pickSwarmRoleFallbacksPatch(src.roleFallbacks)
    if (Object.keys(roleFallbacks).length) fb.roleFallbacks = roleFallbacks
    if (Object.keys(fb).length) patch.swarmQuotaFallback = fb
  }
  return patch
}

function normalizeEffortBound(val) {
  const e = String(val || '').trim().toLowerCase()
  return EFFORT_ORDER.includes(e) ? e : ''
}

function normalizeSingleRoleEffort(raw, fallback = { mode: 'auto', minEffort: '', maxEffort: '' }) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const mode = (src.mode === 'auto' || src.mode === 'fixed') ? src.mode : fallback.mode
  let minEffort = src.minEffort !== undefined ? normalizeEffortBound(src.minEffort) : normalizeEffortBound(fallback.minEffort)
  let maxEffort = src.maxEffort !== undefined ? normalizeEffortBound(src.maxEffort) : normalizeEffortBound(fallback.maxEffort)
  if (minEffort && maxEffort && EFFORT_ORDER.indexOf(minEffort) > EFFORT_ORDER.indexOf(maxEffort)) {
    maxEffort = minEffort
  }
  return { mode, minEffort, maxEffort }
}

function normalizeSwarmRoleEffortConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const role of SWARM_ROLES) {
    out[role] = normalizeSingleRoleEffort(src[role], DEFAULT_SWARM_ROLE_EFFORT[role])
  }
  return out
}

function normalizeSingleEscalation(raw, fallback = { lowModel: '', highModel: '', maxModel: '' }) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    lowModel: typeof src.lowModel === 'string' ? src.lowModel.trim() : String(fallback.lowModel || ''),
    highModel: typeof src.highModel === 'string' ? src.highModel.trim() : String(fallback.highModel || ''),
    maxModel: typeof src.maxModel === 'string' ? src.maxModel.trim() : String(fallback.maxModel || ''),
  }
}

function normalizeSwarmRoleEscalationConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const role of SWARM_ROLES) {
    out[role] = normalizeSingleEscalation(src[role], DEFAULT_SWARM_ROLE_ESCALATION[role])
  }
  return out
}

function normalizeKeywordsList(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[\n,，]/) : [])
  const out = []
  const seen = new Set()
  for (const item of list) {
    const s = String(item || '').trim()
    if (!s || seen.has(s.toLowerCase())) continue
    seen.add(s.toLowerCase())
    out.push(s.slice(0, 48))
    if (out.length >= 24) break
  }
  return out
}

function normalizeSwarmCustomRoles(raw = []) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const id = String(item.id || '').trim().toLowerCase()
    if (!CUSTOM_ROLE_ID_RE.test(id) || RESERVED_SWARM_ROLES.has(id) || seen.has(id)) continue
    seen.add(id)
    const label = String(item.label || '').trim().slice(0, 40) || id
    const description = String(item.description || '').trim().slice(0, 240)
    const keywords = normalizeKeywordsList(item.keywords)
    const model = typeof item.model === 'string' ? item.model.trim() : ''
    const effort = normalizeSingleRoleEffort(item.effort, { mode: 'auto', minEffort: '', maxEffort: '' })
    const escalation = normalizeSingleEscalation(item.escalation)
    const fallbackModel = typeof item.fallbackModel === 'string' ? item.fallbackModel.trim() : ''
    out.push({ id, label, description, keywords, model, effort, escalation, fallbackModel })
    if (out.length >= MAX_CUSTOM_SWARM_ROLES) break
  }
  return out
}

function normalizeFallbackChain(raw) {
  const list = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[\n,]/) : [])
  const out = []
  const seen = new Set()
  for (const item of list) {
    const s = String(item || '').trim()
    if (!s || seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= MAX_QUOTA_FALLBACK_CHAIN) break
  }
  return out
}

function normalizeSwarmQuotaFallbackConfig(raw = {}) {
  const out = {
    enabled: DEFAULT_SWARM_QUOTA_FALLBACK.enabled,
    softThreshold: DEFAULT_SWARM_QUOTA_FALLBACK.softThreshold,
    softAction: DEFAULT_SWARM_QUOTA_FALLBACK.softAction,
    hardEnabled: DEFAULT_SWARM_QUOTA_FALLBACK.hardEnabled,
    threshold: DEFAULT_SWARM_QUOTA_FALLBACK.threshold,
    fallbackModel: '',
    fallbackChain: [],
    respectRoleEffort: DEFAULT_SWARM_QUOTA_FALLBACK.respectRoleEffort,
    roleFallbacks: normalizeSwarmRoleFallbacks(raw?.roleFallbacks),
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  if (typeof raw.enabled === 'boolean') out.enabled = raw.enabled
  if (typeof raw.hardEnabled === 'boolean') out.hardEnabled = raw.hardEnabled
  if (typeof raw.threshold === 'number' || (typeof raw.threshold === 'string' && raw.threshold.trim() !== '')) {
    const n = Number(raw.threshold)
    if (Number.isFinite(n)) out.threshold = Math.round(Math.min(0.95, Math.max(0, n)) * 1000) / 1000
  }
  if (typeof raw.softThreshold === 'number' || (typeof raw.softThreshold === 'string' && raw.softThreshold.trim() !== '')) {
    const n = Number(raw.softThreshold)
    if (Number.isFinite(n)) out.softThreshold = Math.round(Math.min(0.95, Math.max(0, n)) * 1000) / 1000
  }
  if (out.hardEnabled && out.softThreshold > 0 && out.softThreshold < out.threshold) {
    out.softThreshold = out.threshold
  }
  if (typeof raw.softAction === 'string') {
    const act = raw.softAction.trim().toLowerCase()
    if (VALID_SOFT_QUOTA_ACTIONS.has(act)) out.softAction = act
  }
  if (typeof raw.fallbackModel === 'string') out.fallbackModel = raw.fallbackModel.trim()
  if (Array.isArray(raw.fallbackChain)) out.fallbackChain = normalizeFallbackChain(raw.fallbackChain)
  if (typeof raw.respectRoleEffort === 'boolean') out.respectRoleEffort = raw.respectRoleEffort
  return out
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
    swarmRoleEffort: normalizeSwarmRoleEffortConfig(),
    swarmRoleEscalation: normalizeSwarmRoleEscalationConfig(),
    swarmCustomRoles: [],
    swarmQuotaFallback: normalizeSwarmQuotaFallbackConfig(),
  }
}

const STATE_SEVERITY = {
  MODEL_AVAILABILITY_STATE_CONGESTED: 3,
  MODEL_AVAILABILITY_STATE_HIGH_TRAFFIC: 2,
  MODEL_AVAILABILITY_STATE_OPERATIONAL: 1,
}

function stripDisplayEffortSuffix(name) {
  return String(name || '').trim().replace(/\s*\((?:off|minimal|low|medium|high|xhigh|extra high|max)\)\s*$/i, '').trim()
}

function isInternalNativeModelId(id) {
  const s = String(id || '').trim().toLowerCase()
  if (!s) return false
  return /^tab_/.test(s)
    || /-sonar$/.test(s)
    || /-tiered$/.test(s)
    || /-worker-agy$/.test(s)
    || /-image$/.test(s)
}

export function buildNativeQuotaSummaryFromDisk(dataDir, { now = Date.now(), staleMs = NATIVE_QUOTA_STALE_MS, threshold = 0.2, hardEnabled = true } = {}) {
  const dir = String(dataDir || '').trim() || String(process.env.AGY_SUPPLIER_DATA_DIR || '').trim() || dirname(defaultLocalConfigPath())
  const cachePath = join(dir, 'native-quota-cache.json')
  const raw = readJsonSafe(cachePath)
  if (!raw || typeof raw !== 'object') {
    return { updatedAt: null, modelCount: 0, stale: true, lowQuotaModels: [], groups: [], models: [], buckets: [], byModelId: {}, groupedModels: {} }
  }
  const updatedAt = raw.updatedAt || null
  const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN
  const isFresh = Number.isFinite(updatedMs) && (now - updatedMs) <= staleMs
  const modelsObj = raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models) ? raw.models : {}
  const groupedObj = raw.groupedModels && typeof raw.groupedModels === 'object' && !Array.isArray(raw.groupedModels) ? raw.groupedModels : {}
  const rawBuckets = Array.isArray(raw.buckets) ? raw.buckets : []
  const recSet = new Set(Array.isArray(raw.recommendedModelIds) ? raw.recommendedModelIds.map(id => String(id || '').trim()).filter(Boolean) : [])
  const hasRecList = recSet.size > 0

  const buckets = rawBuckets
    .filter(b => b && typeof b === 'object')
    .map(b => {
      const resetTime = typeof b.resetTime === 'string' ? b.resetTime : ''
      const resetMs = resetTime ? Date.parse(resetTime) : NaN
      const resetPassed = Number.isFinite(resetMs) && resetMs <= now
      const rawFrac = typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
        ? Math.min(1, Math.max(0, b.remainingFraction))
        : null
      return {
        groupName: String(b.groupName || '').trim(),
        bucketId: String(b.bucketId || '').trim(),
        displayName: String(b.displayName || b.bucketId || '').trim(),
        window: String(b.window || '').trim(),
        remainingFraction: resetPassed ? 1 : rawFrac,
        remainingAmount: b.remainingAmount ?? null,
        resetTime,
        resetPassed,
        disabled: Boolean(b.disabled),
        ...(typeof b.available === 'boolean' ? { available: b.available } : {}),
      }
    })

  const isInjectedId = id => /^supplier::/i.test(id)
  const byModelId = {}
  const lowQuotaModels = []
  const familyMap = new Map()

  for (const [modelId, entry] of Object.entries(modelsObj)) {
    if (!modelId || isInjectedId(modelId) || !entry || typeof entry !== 'object') continue
    const reconciled = reconcileQuotaWithBuckets(modelId, entry, buckets, now)
    const resetTime = typeof reconciled.resetTime === 'string' ? reconciled.resetTime : ''
    const resetMs = resetTime ? Date.parse(resetTime) : NaN
    const resetPassed = !reconciled.overriddenByBucket && Number.isFinite(resetMs) && resetMs <= now
    const rawFrac = typeof reconciled.remainingFraction === 'number' && Number.isFinite(reconciled.remainingFraction)
      ? Math.min(1, Math.max(0, reconciled.remainingFraction))
      : null
    const effFrac = resetPassed ? 1 : rawFrac
    const bindingWindow = reconciled.bindingWindow || ''
    const pool = reconciled.pool || ''
    const state = typeof entry.state === 'string' ? entry.state : ''
    const available = typeof entry.available === 'boolean'
      ? entry.available
      : (state ? state === 'MODEL_AVAILABILITY_STATE_OPERATIONAL' : true)
    const displayName = typeof entry.displayName === 'string' && entry.displayName.trim()
      ? entry.displayName.trim()
      : ''
    const disabled = Boolean(entry.disabled)

    byModelId[modelId] = { displayName, remainingFraction: effFrac, resetTime, resetPassed, available, state, bindingWindow, pool, disabled }

    const isLow = hardEnabled && (!disabled) && (
      available === false
      || (effFrac !== null && !resetPassed && effFrac <= threshold && (isFresh || (Number.isFinite(resetMs) && resetMs > now) || reconciled.overriddenByBucket))
    )
    if (isLow) {
      lowQuotaModels.push({
        modelId,
        displayName,
        remainingFraction: effFrac ?? 0,
        resetTime,
        state,
        ...(bindingWindow ? { bindingWindow } : {}),
        ...(pool ? { pool } : {}),
      })
    }

    const baseId = modelId.replace(EFFORT_SUFFIX_RE, '')
    if (!familyMap.has(baseId)) {
      const grp = groupedObj[baseId] || {}
      familyMap.set(baseId, {
        baseModelId: baseId,
        displayName: (typeof grp.displayName === 'string' && grp.displayName.trim()) || stripDisplayEffortSuffix(displayName) || baseId,
        modelIds: [],
        efforts: new Set(),
        remainingFraction: null,
        bindingWindow: '',
        pool: '',
        resetTime: '',
        resetMs: NaN,
        futureResetMs: NaN,
        futureResetTime: '',
        allResetPassed: true,
        hasReset: false,
        available: true,
        state: '',
        stateRank: 0,
        allDisabled: true,
        allInternal: true,
      })
    }
    const fam = familyMap.get(baseId)
    fam.modelIds.push(modelId)
    if (!entry.isInternal) fam.allInternal = false
    if (!fam.pool && pool) fam.pool = pool
    const effMatch = modelId.match(/-((?:off|minimal|low|medium|high|xhigh|max))$/i)
    if (effMatch) fam.efforts.add(effMatch[1].toLowerCase())
    if (!fam.displayName || fam.displayName === baseId) {
      const stripped = stripDisplayEffortSuffix(displayName)
      if (stripped) fam.displayName = stripped
    }
    if (!disabled) {
      fam.allDisabled = false
      if (effFrac !== null && (fam.remainingFraction === null || effFrac < fam.remainingFraction)) {
        fam.remainingFraction = effFrac
        fam.bindingWindow = bindingWindow
      } else if (effFrac === fam.remainingFraction && !fam.bindingWindow && bindingWindow) {
        fam.bindingWindow = bindingWindow
      }
    }
    if (!available) fam.available = false
    const rank = STATE_SEVERITY[state] || 0
    if (rank > fam.stateRank) {
      fam.stateRank = rank
      fam.state = state
    }
    if (resetTime && Number.isFinite(resetMs)) {
      fam.hasReset = true
      if (resetMs > now) {
        fam.allResetPassed = false
        if (!Number.isFinite(fam.futureResetMs) || resetMs < fam.futureResetMs) {
          fam.futureResetMs = resetMs
          fam.futureResetTime = resetTime
        }
      } else if (!Number.isFinite(fam.resetMs) || resetMs > fam.resetMs) {
        fam.resetMs = resetMs
        fam.resetTime = resetTime
      }
    }
  }

  const models = [...familyMap.values()].map(fam => {
    const supportedEfforts = EFFORT_ORDER.filter(e => fam.efforts.has(e))
    const resetTime = fam.futureResetTime || fam.resetTime || ''
    const resetPassed = fam.hasReset && fam.allResetPassed && !fam.futureResetTime
    const modelIds = fam.modelIds.sort()
    const displayName = fam.displayName || fam.baseModelId
    const isHiddenInternal = isInternalNativeModelId(fam.baseModelId) || fam.allInternal
    const isOrchestrator = /orchestrator/i.test(fam.baseModelId) || /orchestrator/i.test(displayName)
    const recommended = hasRecList
      ? (!isHiddenInternal && (recSet.has(fam.baseModelId) || modelIds.some(id => recSet.has(id))))
      : (!isHiddenInternal && (supportedEfforts.length > 0 || isOrchestrator))
    return {
      baseModelId: fam.baseModelId,
      displayName,
      modelIds,
      supportedEfforts,
      remainingFraction: fam.remainingFraction,
      resetTime,
      resetPassed,
      available: fam.available,
      state: fam.state,
      disabled: fam.allDisabled,
      recommended,
      bindingWindow: fam.bindingWindow,
      pool: fam.pool || inferQuotaPoolForModel(fam.baseModelId),
    }
  }).sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1
    return a.displayName.localeCompare(b.displayName) || a.baseModelId.localeCompare(b.baseModelId)
  })

  const windowOrder = w => {
    const s = String(w || '').toLowerCase()
    if (s === 'weekly' || /week/.test(s)) return 0
    if (s === '5h' || /5h|five/.test(s)) return 1
    return 2
  }
  const poolOrder = p => (p === 'gemini' ? 0 : (p === '3p' ? 1 : 2))
  const poolGroupsMap = new Map()
  for (const b of buckets) {
    const bPool = inferQuotaPoolForBucket(b)
    const gName = String(b.groupName || '').trim()
      || (bPool === 'gemini' ? 'Gemini Models' : (bPool === '3p' ? 'Claude and GPT models' : (b.displayName || b.bucketId || 'Other')))
    const key = `${bPool}|${gName.toLowerCase()}`
    if (!poolGroupsMap.has(key)) {
      poolGroupsMap.set(key, {
        pool: bPool,
        groupName: gName,
        buckets: [],
      })
    }
    poolGroupsMap.get(key).buckets.push(b)
  }
  const groups = [...poolGroupsMap.values()].map(g => {
    const sortedBuckets = [...g.buckets].sort((a, b) => windowOrder(a.window || a.bucketId) - windowOrder(b.window || b.bucketId))
    const activeFracs = sortedBuckets
      .filter(b => !b.disabled && !b.resetPassed && typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction))
      .map(b => b.remainingFraction)
    const effectiveRemaining = activeFracs.length > 0 ? Math.min(...activeFracs) : null
    const modelNames = g.pool
      ? models
        .filter(m => m.recommended && m.pool === g.pool)
        .map(m => m.displayName)
        .filter(Boolean)
      : []
    return {
      pool: g.pool,
      groupName: g.groupName,
      effectiveRemaining,
      buckets: sortedBuckets,
      modelNames,
    }
  }).sort((a, b) => poolOrder(a.pool) - poolOrder(b.pool) || a.groupName.localeCompare(b.groupName))

  return {
    updatedAt,
    modelCount: Object.keys(byModelId).length,
    stale: !isFresh,
    lowQuotaModels,
    groups,
    models,
    buckets,
    byModelId,
    groupedModels: groupedObj,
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
    cfg.swarmRoleEffort = normalizeSwarmRoleEffortConfig(cfg.swarmRoleEffort)
    cfg.swarmRoleEscalation = normalizeSwarmRoleEscalationConfig(cfg.swarmRoleEscalation)
    cfg.swarmCustomRoles = normalizeSwarmCustomRoles(cfg.swarmCustomRoles)
    cfg.swarmQuotaFallback = normalizeSwarmQuotaFallbackConfig(cfg.swarmQuotaFallback)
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
    let nativeQuota = gatewayStatus?.nativeQuota && typeof gatewayStatus.nativeQuota === 'object'
      ? gatewayStatus.nativeQuota
      : null
    const hasGroupedModels = Boolean(
      nativeQuota?.groupedModels
      && typeof nativeQuota.groupedModels === 'object'
      && !Array.isArray(nativeQuota.groupedModels)
      && Object.keys(nativeQuota.groupedModels).length,
    )
    if (!nativeQuota || !Number(nativeQuota.modelCount) || ((!Array.isArray(nativeQuota.models) || !hasGroupedModels) && configWatchDir)) {
      const diskQuota = buildNativeQuotaSummaryFromDisk(configWatchDir || dirname(defaultLocalConfigPath()), {
        threshold: hybridConfig.swarmQuotaFallback?.threshold ?? 0.2,
        hardEnabled: hybridConfig.swarmQuotaFallback?.enabled !== false && hybridConfig.swarmQuotaFallback?.hardEnabled !== false,
      })
      if (!nativeQuota || !Number(nativeQuota.modelCount)) {
        nativeQuota = diskQuota
      } else if (diskQuota.modelCount > 0 || (diskQuota.groupedModels && Object.keys(diskQuota.groupedModels).length > 0)) {
        nativeQuota = {
          ...diskQuota,
          ...nativeQuota,
          models: Array.isArray(nativeQuota.models) && nativeQuota.models.length ? nativeQuota.models : diskQuota.models,
          groups: Array.isArray(nativeQuota.groups) && nativeQuota.groups.length ? nativeQuota.groups : diskQuota.groups,
          buckets: Array.isArray(nativeQuota.buckets) && nativeQuota.buckets.length ? nativeQuota.buckets : diskQuota.buckets,
          byModelId: nativeQuota.byModelId && Object.keys(nativeQuota.byModelId).length ? nativeQuota.byModelId : diskQuota.byModelId,
          groupedModels: nativeQuota.groupedModels && Object.keys(nativeQuota.groupedModels).length ? nativeQuota.groupedModels : (diskQuota.groupedModels || {}),
        }
      }
    }

    return {
      ok: true,
      available: Boolean(serverMod),
      running,
      mode,
      port,
      gatewayStatus,
      nativeQuota,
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

    const effectivePatch = { ...patch }
    if (patch.swarmRoleEffort) {
      const mergedEffort = {}
      for (const role of SWARM_ROLES) {
        mergedEffort[role] = {
          ...prevCfg.swarmRoleEffort[role],
          ...(patch.swarmRoleEffort[role] || {}),
        }
      }
      effectivePatch.swarmRoleEffort = normalizeSwarmRoleEffortConfig(mergedEffort)
    }
    if (patch.swarmRoleEscalation) {
      const mergedEsc = {}
      for (const role of SWARM_ROLES) {
        mergedEsc[role] = {
          ...prevCfg.swarmRoleEscalation[role],
          ...(patch.swarmRoleEscalation[role] || {}),
        }
      }
      effectivePatch.swarmRoleEscalation = normalizeSwarmRoleEscalationConfig(mergedEsc)
    }
    if (patch.swarmCustomRoles) {
      effectivePatch.swarmCustomRoles = normalizeSwarmCustomRoles(patch.swarmCustomRoles)
    }
    if (patch.swarmQuotaFallback) {
      effectivePatch.swarmQuotaFallback = normalizeSwarmQuotaFallbackConfig(
        mergeSwarmQuotaFallback(prevCfg.swarmQuotaFallback, patch.swarmQuotaFallback),
      )
    }
    const saved = serverMod.saveHybridConfig(effectivePatch)
    persistAutoBootstrapFlag(daemonMod, nextAutoBootstrap)

    const cfg = { ...readConfig(serverMod, daemonMod), ...(saved || {}), autoBootstrap: nextAutoBootstrap }
    cfg.swarmRoleClassifier = normalizeSwarmRoleClassifierConfig(cfg.swarmRoleClassifier)
    cfg.swarmRoleEffort = normalizeSwarmRoleEffortConfig(cfg.swarmRoleEffort)
    cfg.swarmRoleEscalation = normalizeSwarmRoleEscalationConfig(cfg.swarmRoleEscalation)
    cfg.swarmCustomRoles = normalizeSwarmCustomRoles(cfg.swarmCustomRoles)
    cfg.swarmQuotaFallback = normalizeSwarmQuotaFallbackConfig(cfg.swarmQuotaFallback)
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
    customRoles: normalizeSwarmCustomRoles(hybridConfig?.swarmCustomRoles),
    roleEscalation: normalizeSwarmRoleEscalationConfig(hybridConfig?.swarmRoleEscalation),
    roleEffort: normalizeSwarmRoleEffortConfig(hybridConfig?.swarmRoleEffort),
    quotaFallback: normalizeSwarmQuotaFallbackConfig(hybridConfig?.swarmQuotaFallback),
    classifier: normalizeSwarmRoleClassifierConfig(hybridConfig?.swarmRoleClassifier),
  }
}

function resolveTargetModelForRole(role, routing) {
  const FOLLOW_MAIN_SENTINEL = '__follow_main__'
  const r = routing?.roles || {}
  const pickNonFollowMain = val => {
    const s = String(val || '').trim()
    return s && s !== FOLLOW_MAIN_SENTINEL ? s : ''
  }
  const custom = Array.isArray(routing?.customRoles) ? routing.customRoles.find(c => c.id === role) : null
  if (custom) {
    const m = String(custom.model || '').trim()
    if (m === FOLLOW_MAIN_SENTINEL) return ''
    if (m) return m
    return pickNonFollowMain(routing?.defaultWorker)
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
  if (!mod || (typeof mod.resolveSwarmRouteDecision !== 'function' && typeof mod.classifySwarmRole !== 'function')) {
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
    const workspace = String(data?.workspace || '').trim()
    const explicitModel = String(data?.explicitModel || data?.model || '').trim()
    if (typeof mod.resolveSwarmRouteDecision === 'function') {
      const decision = await mod.resolveSwarmRouteDecision({
        name,
        brief,
        tasks,
        workspace,
        explicitModel,
        routing,
        providers: resolvedProviders,
        bypassCache: true,
      })
      const role = String(decision?.role || 'worker').trim() || 'worker'
      const customMatch = routing.customRoles.find(c => c.id === role)
      const targetModel = String(decision?.resolvedModel || decision?.rawTargetModel || resolveTargetModelForRole(role, routing) || '')
      const quotaFallback = Boolean(decision?.quotaFallback)
      const quotaAction = String(decision?.quotaAction || (quotaFallback ? 'fallback' : 'none'))
      return {
        ok: true,
        role,
        roleLabel: String(decision?.roleLabel || customMatch?.label || ''),
        isCustomRole: Boolean(decision?.isCustomRole ?? customMatch),
        complexity: String(decision?.complexity || ''),
        escalated: String(decision?.escalated || ''),
        escalationFrom: String(decision?.escalationFrom || ''),
        snappedEffort: String(decision?.snappedEffort || ''),
        quotaAction,
        quotaFallback,
        quotaAdjusted: Boolean(decision?.quotaAdjusted ?? quotaFallback),
        originalModel: String(decision?.originalModel || ''),
        quotaRemaining: typeof decision?.quotaRemaining === 'number' && Number.isFinite(decision.quotaRemaining)
          ? decision.quotaRemaining
          : null,
        method: String(decision?.method || 'heuristic'),
        reason: String(decision?.reason || ''),
        classifierModel: String(decision?.classifierModel || ''),
        latencyMs: Number(decision?.latencyMs) || 0,
        targetModel,
      }
    }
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
    const customMatch = routing.customRoles.find(c => c.id === role)
    const targetModel = resolveTargetModelForRole(role, routing)
    return {
      ok: true,
      role,
      roleLabel: String(customMatch?.label || ''),
      isCustomRole: Boolean(customMatch),
      complexity: String(result?.complexity || ''),
      escalated: '',
      escalationFrom: '',
      snappedEffort: '',
      quotaAction: 'none',
      quotaFallback: false,
      quotaAdjusted: false,
      originalModel: '',
      quotaRemaining: null,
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

export function normalizeNativeQuotaForAutoAssign(nq) {
  if (!nq || typeof nq !== 'object' || Array.isArray(nq)) return undefined
  const buckets = Array.isArray(nq.buckets) ? nq.buckets : []
  let models = {}
  if (nq.models && typeof nq.models === 'object' && !Array.isArray(nq.models)) {
    models = { ...nq.models }
  } else {
    if (Array.isArray(nq.models)) {
      for (const fam of nq.models) {
        if (!fam || typeof fam !== 'object') continue
        const ids = Array.isArray(fam.modelIds) && fam.modelIds.length ? fam.modelIds : (fam.baseModelId ? [fam.baseModelId] : [])
        for (const id of ids) {
          if (id) models[id] = { ...fam }
        }
      }
    }
    if (nq.byModelId && typeof nq.byModelId === 'object' && !Array.isArray(nq.byModelId)) {
      for (const [id, entry] of Object.entries(nq.byModelId)) {
        if (!entry || typeof entry !== 'object') continue
        const prev = models[id] && typeof models[id] === 'object' ? models[id] : {}
        const merged = { ...prev, ...entry }
        if (typeof entry.available === 'boolean') merged.available = entry.available
        else if (typeof prev.available === 'boolean') merged.available = prev.available
        if (typeof entry.disabled === 'boolean') merged.disabled = entry.disabled
        else if (typeof prev.disabled === 'boolean') merged.disabled = prev.disabled
        models[id] = merged
      }
    }
  }
  if (!Object.keys(models).length && !buckets.length) return undefined
  return {
    ...nq,
    ...(nq.updatedAt !== undefined ? { updatedAt: nq.updatedAt } : {}),
    ...(typeof nq.stale === 'boolean' ? { stale: nq.stale } : {}),
    models,
    buckets,
  }
}

export async function runSwarmAutoAssign(data = {}, {
  getHybridConfig = null,
  getHybridStatus = null,
  getSupplierQuotas = null,
  providers = null,
  healthStore = undefined,
  nativeQuota = undefined,
  dataDir = undefined,
  fetchImpl = undefined,
  streamCompletionImpl = undefined,
  timeoutMs = undefined,
  locale = undefined,
  signal = undefined,
} = {}) {
  try {
    const hybridConfig = typeof getHybridConfig === 'function'
      ? (await getHybridConfig()) || defaultHybridConfigFallback()
      : defaultHybridConfigFallback()
    const hybridStatus = typeof getHybridStatus === 'function'
      ? (await getHybridStatus().catch(() => null))
      : null
    const gatewayEntries = Array.isArray(hybridStatus?.gatewayStatus?.entries)
      ? hybridStatus.gatewayStatus.entries
      : []
    const supplierQuotas = typeof getSupplierQuotas === 'function'
      ? (await getSupplierQuotas())
      : undefined
    const resolvedProviders = Array.isArray(providers) ? providers : loadCatalog()
    const evaluatorModel = String(data?.evaluatorModel || 'auto').trim() || 'auto'
    const evaluatorReasoning = String(data?.evaluatorReasoning || 'auto').trim().toLowerCase() || 'auto'
    const effectiveLocale = String(data?.locale || locale || readPreferredLocale() || 'zh-CN').trim()

    const resolvedNativeQuota = nativeQuota !== undefined
      ? nativeQuota
      : normalizeNativeQuotaForAutoAssign(hybridStatus?.nativeQuota)

    return await generateSwarmAutoAssignment({
      evaluatorModel,
      evaluatorReasoning,
      currentConfig: hybridConfig,
      providers: resolvedProviders,
      gatewayEntries,
      healthStore,
      nativeQuota: resolvedNativeQuota,
      supplierQuotas,
      dataDir,
      locale: effectiveLocale,
      ...(fetchImpl ? { fetchImpl } : {}),
      ...(streamCompletionImpl ? { streamCompletionImpl } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      signal,
    })
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
}

// The sidecar SDK hands API handlers only the parsed body, not the request, so a browser disconnect is
// invisible here. The console names each evaluation with a requestId and cancels it through its own route.
export function createAutoAssignRequests({ run = runSwarmAutoAssign } = {}) {
  const inFlight = new Map()
  const cancelledEarly = new Set()
  const readId = data => {
    const id = String(data?.requestId || '')
    return /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : ''
  }
  return {
    async start(data, options = {}) {
      const id = readId(data)
      const controller = new AbortController()
      if (id) {
        // The two requests use separate connections, so the cancel can arrive first
        if (cancelledEarly.delete(id)) controller.abort()
        inFlight.get(id)?.abort()
        inFlight.set(id, controller)
      }
      try {
        return await run(data, { ...options, signal: controller.signal })
      } finally {
        if (id && inFlight.get(id) === controller) inFlight.delete(id)
      }
    },
    cancel(data) {
      const id = readId(data)
      if (!id) return { ok: false, error: 'invalid_request_id' }
      const controller = inFlight.get(id)
      if (controller) {
        controller.abort()
      } else {
        cancelledEarly.add(id)
        if (cancelledEarly.size > 50) cancelledEarly.delete(cancelledEarly.values().next().value)
      }
      return { ok: true, cancelled: Boolean(controller) }
    },
  }
}

// dataDir defaults to the directory the /swarm hook reads, so routing sees the quotas shown in the console.
export function createSupplierQuotaService({
  dataDir = resolveSwarmDataDir(),
  loadProviders = loadCatalog,
  fetchImpl = fetch,
  log = console.error,
} = {}) {
  let inFlight = null
  let inFlightForced = false
  let lastFailureAt = 0

  function read(providers = loadProviders()) {
    const cache = readSupplierQuotaCache(dataDir)
    const known = new Set(providers.map(p => p.id))
    return {
      updatedAt: cache.updatedAt,
      providers: Object.fromEntries(Object.entries(cache.providers).filter(([id]) => known.has(id))),
    }
  }

  function refresh({ force = true } = {}) {
    if (inFlight && (inFlightForced || !force)) return inFlight
    const prior = inFlight
    const run = (async () => {
      if (prior) await prior.catch(() => {})
      const providers = loadProviders()
      await refreshSupplierQuotas(providers, { dataDir, force, fetchImpl })
      return read(providers)
    })()
    inFlight = run
    inFlightForced = force
    const settle = () => {
      if (inFlight !== run) return
      inFlight = null
      inFlightForced = false
    }
    run.then(() => { lastFailureAt = 0; settle() }, () => { lastFailureAt = Date.now(); settle() })
    return run
  }

  // A failed probe keeps the previous fetchedAt, so lastAttemptAt has to count too:
  // otherwise an unreachable supplier would be retried on every 3s console poll.
  function isDue(providers, cache, now = Date.now()) {
    if (now - lastFailureAt < SUPPLIER_QUOTA_CACHE_TTL_MS) return false
    return providers.some(p => {
      if (p.enabled === false) return false
      const entry = cache.providers[p.id]
      if (!entry) return true
      const ttl = entry.supported === false ? SUPPLIER_QUOTA_UNSUPPORTED_TTL_MS : SUPPLIER_QUOTA_CACHE_TTL_MS
      return now - Math.max(Number(entry.fetchedAt) || 0, Number(entry.lastAttemptAt) || 0) >= ttl
    })
  }

  // Never waits on the network: returns the cached quotas and refreshes them in the background when due.
  function snapshot() {
    const providers = loadProviders()
    const cache = read(providers)
    if (!inFlight && isDue(providers, cache)) {
      refresh({ force: false }).catch(err => {
        log?.('[agy-supplier] supplier quota refresh failed:', err?.message || err)
      })
    }
    return cache
  }

  return { snapshot, refresh }
}

// The console is served from a random port, so localStorage (keyed by origin) is lost on every
// sidecar restart. The layout is kept on disk next to hybrid-config.json instead.
const CONSOLE_LAYOUT_MAX_CARDS = 200
const CONSOLE_LAYOUT_MAX_ID_LENGTH = 160
const isPlainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const isLayoutCardId = v => typeof v === 'string' && v.length > 0 && v.length <= CONSOLE_LAYOUT_MAX_ID_LENGTH

function normalizeConsoleLayoutTab(raw) {
  const pickSizes = (sizes, min, max) => Object.fromEntries(
    Object.entries(isPlainObject(sizes) ? sizes : {})
      .filter(([id, v]) => isLayoutCardId(id) && typeof v === 'number' && Number.isFinite(v))
      .slice(0, CONSOLE_LAYOUT_MAX_CARDS)
      .map(([id, v]) => [id, Math.min(max, Math.max(min, Math.round(v)))]),
  )
  const order = Array.isArray(raw?.order) ? raw.order : []
  return {
    order: [...new Set(order.filter(isLayoutCardId))].slice(0, CONSOLE_LAYOUT_MAX_CARDS),
    cols: pickSizes(raw?.cols, 3, 12),
    heights: pickSizes(raw?.heights, 130, 1000),
  }
}

export function normalizeConsoleLayout(raw) {
  return {
    version: 1,
    overview: normalizeConsoleLayoutTab(raw?.overview),
    routing: normalizeConsoleLayoutTab(raw?.routing),
  }
}

export function resolveConsoleLayoutPath() {
  return join(resolveSwarmDataDir(), 'console-layout.json')
}

export function readConsoleLayout(filePath = resolveConsoleLayoutPath()) {
  return normalizeConsoleLayout(readJsonSafe(filePath))
}

// A tab missing from the payload keeps its saved layout; a payload with neither tab is rejected
// so a malformed request cannot wipe the file.
export function saveConsoleLayout(data, filePath = resolveConsoleLayoutPath()) {
  if (!isPlainObject(data?.overview) && !isPlainObject(data?.routing)) return { ok: false, error: 'invalid layout' }
  const saved = readConsoleLayout(filePath)
  const consoleLayout = normalizeConsoleLayout({
    overview: isPlainObject(data.overview) ? data.overview : saved.overview,
    routing: isPlainObject(data.routing) ? data.routing : saved.routing,
  })
  try {
    writeJsonAtomic(filePath, consoleLayout)
  } catch (err) {
    return { ok: false, error: String(err?.message || err) }
  }
  return { ok: true, consoleLayout }
}

export function registerConsoleStateRoutes(app, { status, supplierQuotaService, hybridController, consoleLayoutPath = resolveConsoleLayoutPath() }) {
  const state = () => ({
    ...status(),
    supplierQuotas: supplierQuotaService.snapshot(),
    consoleLayout: readConsoleLayout(consoleLayoutPath),
  })
  app.api('/api/status', state, 'GET')
  app.api('/api/state', state, 'GET')
  app.api('/api/console/layout', data => saveConsoleLayout(data, consoleLayoutPath), 'POST')
  app.api('/api/suppliers/quotas/refresh', async data => {
    try {
      return { ok: true, supplierQuotas: await supplierQuotaService.refresh({ force: data?.force !== false }) }
    } catch (err) {
      return { ok: false, error: String(err?.message || err) }
    }
  }, 'POST')
  app.api('/api/hybrid/refresh-models', async () => {
    const [res, supplierQuotas] = await Promise.all([
      hybridController.refreshModels(),
      supplierQuotaService.refresh({ force: true }).catch(() => null),
    ])
    return { ...res, supplierQuotas }
  }, 'POST')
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
  --ag-border-strong:color-mix(in srgb,var(--ag-fg) 18%,transparent);
  --ag-surface:color-mix(in srgb,var(--ag-fg) 3.5%,transparent);
  --ag-surface-hover:color-mix(in srgb,var(--ag-fg) 7%,transparent);
  --ag-elevated:var(--card,#ffffff);
  --ag-ok:#16a34a;--ag-ok-fg:#15803d;
  --ag-warn:#d97706;--ag-warn-fg:#b45309;
  --ag-bad:#dc2626;--ag-bad-fg:#dc2626;
  --ag-accent:#2563eb;--ag-accent-fg:#1d4ed8;
  --ag-shadow:0 1px 3px rgba(15,23,42,.06);
}
@media (prefers-color-scheme: dark){
  :root{
    --ag-bg:var(--background,#0f1117);
    --ag-fg:var(--foreground,#f1f5f9);
    --ag-muted:var(--muted-foreground,#94a3b8);
    --ag-elevated:var(--card,#181b23);
    --ag-ok-fg:#4ade80;--ag-warn-fg:#fbbf24;--ag-bad-fg:#f87171;
    --ag-accent:#3b82f6;--ag-accent-fg:#60a5fa;
    --ag-shadow:0 1px 4px rgba(0,0,0,.35);
  }
}
:root[data-theme="light"]{--ag-elevated:var(--card,#ffffff);--ag-ok-fg:#15803d;--ag-warn-fg:#b45309;--ag-bad-fg:#dc2626;--ag-accent-fg:#1d4ed8;--ag-shadow:0 1px 3px rgba(15,23,42,.06)}
:root[data-theme="dark"]{--ag-elevated:var(--card,#181b23);--ag-ok-fg:#4ade80;--ag-warn-fg:#fbbf24;--ag-bad-fg:#f87171;--ag-accent-fg:#60a5fa;--ag-shadow:0 1px 4px rgba(0,0,0,.35)}
*{box-sizing:border-box;margin:0;padding:0}
body{padding:0;overflow-x:clip;background:var(--ag-bg);color:var(--ag-fg);font:12px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei UI",sans-serif;-webkit-font-smoothing:antialiased}
.app{width:100%;max-width:1240px;margin:0 auto;padding:0 20px 32px;display:flex;flex-direction:column;gap:12px}
@media (max-width: 719px){.app{padding:0 14px 24px;gap:10px}}
.topbar{position:sticky;top:0;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:nowrap;padding:12px 0 10px;background:var(--ag-bg);border-bottom:1px solid var(--ag-border)}
.brand{display:flex;align-items:center;gap:8px;flex:1 1 auto;min-width:0;flex-wrap:nowrap}
.topbar-right{display:flex;align-items:center;gap:8px;flex:0 1 auto;min-width:0}
h1{font-size:15px;line-height:22px;font-weight:650;letter-spacing:-.015em;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}
h2{font-size:13px;line-height:20px;font-weight:600;color:var(--ag-fg);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#ver{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media (max-width: 759px){#headerPortPill{display:none}}
.conn{font-size:11px;line-height:18px;padding:0 8px;border-radius:999px;background:var(--ag-surface);color:var(--ag-muted);font-weight:500;white-space:nowrap;flex:none}
.conn.ok{color:var(--ag-ok-fg);background:color-mix(in srgb,var(--ag-ok) 13%,transparent)}
.conn.warn{color:var(--ag-warn-fg);background:color-mix(in srgb,var(--ag-warn) 13%,transparent)}
.conn.bad{color:var(--ag-bad-fg);background:color-mix(in srgb,var(--ag-bad) 13%,transparent)}
.port-pill{font:11px/18px ui-monospace,Consolas,monospace;padding:0 8px;border-radius:999px;border:1px solid var(--ag-border);background:var(--ag-elevated);color:var(--ag-muted);white-space:nowrap;flex:none}
.tab-bar-wrap{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.tab-bar{display:flex;gap:4px;padding:3px;border-radius:10px;border:1px solid var(--ag-border);background:var(--ag-surface);align-self:flex-start;flex-wrap:wrap}
.bento-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));grid-auto-rows:8px;grid-auto-flow:dense;column-gap:12px;row-gap:0;align-items:start;margin-bottom:-12px}
.bento-card{position:relative;grid-column:span var(--bento-fill,var(--bento-cols,12));align-self:start;margin-bottom:12px;transition:border-color .15s ease,box-shadow .15s ease,opacity .15s ease}
.bento-section{grid-column:1 / -1;align-self:start;margin-bottom:12px;min-width:0}
.bento-section:empty,.bento-section[hidden]{display:none!important}
.bento-card.dragging{opacity:.55}
.bento-card.drag-over{border-color:var(--ag-accent)!important;border-style:dashed!important;box-shadow:0 0 0 2px color-mix(in srgb,var(--ag-accent) 22%,transparent)}
.bento-card.resizing{border-color:var(--ag-accent)!important;box-shadow:0 0 0 2px color-mix(in srgb,var(--ag-accent) 20%,transparent);user-select:none;transition:none!important}
.bento-card.has-custom-height.is-scrollable{display:flex;flex-direction:column;overflow:hidden}
.bento-card.has-custom-height.is-scrollable > :not(.head):not(.classifier-head):not(.bento-resize-handle):not(.bento-resize-hud){min-height:0;overflow-y:auto}
#hybridSec:not(.has-custom-height){overflow:visible}
#hybridSec.has-custom-height > #hybridBox{flex:1 1 auto;min-height:0;overflow-y:auto}
#hybridSec.has-custom-height > #hybridNote{flex:none}
#routingLogCard{display:flex;flex-direction:column}
#routingLogBox{display:flex;flex-direction:column;gap:10px;flex:1 1 auto;min-height:0}
#routingLogCard.has-custom-height #routingLogBox{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}
#routingLogCard.has-custom-height .log-list{flex:1;max-height:none;overflow-y:auto}
@media (max-width: 919px) and (min-width: 640px){
  .bento-grid{grid-template-columns:repeat(6,minmax(0,1fr))}
  .bento-card{grid-column:span var(--bento-fill-md,var(--bento-cols-md,6))}
}
@media (max-width: 639px){
  .bento-grid{grid-template-columns:minmax(0,1fr);grid-auto-rows:auto;row-gap:12px;margin-bottom:0}
  .bento-card{grid-column:1 / -1;grid-row-end:auto!important;margin-bottom:0}
  .bento-section{margin-bottom:0;grid-row-end:auto!important}
  .bento-span-btn,.bento-resize-handle{display:none!important}
}
.bento-grip,.bento-span-btn,.bento-resize-handle{opacity:0;transition:opacity .15s ease}
.bento-grip{position:absolute;left:1px;top:16px;margin:0;z-index:3;display:inline-flex;align-items:center;justify-content:center;color:var(--ag-muted);cursor:grab;font-size:11px;line-height:1;padding:2px;border-radius:4px;user-select:none;letter-spacing:-1px}
.bento-grip:hover{color:var(--ag-fg);background:var(--ag-surface-hover)}
.bento-grip:active{cursor:grabbing}
.bento-span-btn{position:absolute;right:1px;top:16px;padding:0;width:14px;height:18px;z-index:3;appearance:none;border:1px solid transparent;background:transparent;color:var(--ag-muted);cursor:pointer;border-radius:4px;font-size:11px;line-height:16px;display:inline-flex;align-items:center;justify-content:center}
.bento-span-btn[hidden]{display:none!important}
.bento-span-btn:hover{color:var(--ag-fg);background:var(--ag-surface-hover);border-color:var(--ag-border)}
.bento-resize-handle{position:absolute;right:2px;bottom:2px;width:16px;height:16px;cursor:nwse-resize;touch-action:none;z-index:5;border-radius:0 0 10px 0}
.bento-resize-handle::before{content:'';position:absolute;right:4px;bottom:4px;width:8px;height:8px;background:linear-gradient(135deg,transparent 0%,transparent 42%,var(--ag-muted) 42%,var(--ag-muted) 54%,transparent 54%,transparent 72%,var(--ag-muted) 72%,var(--ag-muted) 84%,transparent 84%)}
.bento-card:hover .bento-grip,.bento-card:hover .bento-span-btn,.bento-card:hover .bento-resize-handle,.bento-card:focus-within .bento-grip,.bento-card:focus-within .bento-span-btn,.bento-card:focus-within .bento-resize-handle{opacity:.7}
.bento-grip:hover,.bento-grip:focus-visible,.bento-span-btn:hover,.bento-span-btn:focus-visible,.bento-resize-handle:hover,.bento-card.resizing .bento-resize-handle{opacity:1}
@media (hover:none){.bento-grip,.bento-span-btn{opacity:.45}}
.bento-resize-hud{position:absolute;right:22px;bottom:6px;z-index:6;pointer-events:none;font:600 10.5px/14px ui-monospace,Consolas,monospace;padding:2px 7px;border-radius:999px;background:var(--ag-accent);color:#fff;box-shadow:var(--ag-shadow);white-space:nowrap}
.quota-contents{display:contents}
.section-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;min-height:28px;padding:2px 0}
.section-head-left{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.section-head-title{font-size:13px;line-height:20px;font-weight:600;color:var(--ag-fg);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#quotaExtrasBox{display:flex;flex-direction:column;gap:8px}
#autoAssignWrap:empty,#customRoleFormWrap:empty,#providerFormWrap:empty{display:none}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
.tab-btn{appearance:none;border:0;background:transparent;color:var(--ag-muted);border-radius:7px;padding:5px 13px;font-size:12px;line-height:18px;font-weight:500;cursor:pointer;white-space:nowrap;transition:color .15s ease,background-color .15s ease,box-shadow .15s ease}
.tab-btn:hover{color:var(--ag-fg);background:var(--ag-surface-hover)}
.tab-btn.active{background:var(--ag-elevated);color:var(--ag-fg);font-weight:600;box-shadow:var(--ag-shadow)}
.tab-panel{display:flex;flex-direction:column;gap:12px}
.tab-panel[hidden]{display:none!important}
.prov-grid{display:grid;grid-template-columns:1fr;gap:12px;align-items:stretch}
.prov-grid > .empty-box{grid-column:1 / -1}
.health-grid{display:grid;grid-template-columns:1fr;gap:10px}
@media (min-width: 920px){
  .prov-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  .prov-card:last-child:nth-child(odd){grid-column:1 / -1}
  .health-grid{grid-template-columns:repeat(2,minmax(0,1fr))}
  .health-group:last-child:nth-child(odd){grid-column:1 / -1}
  .health-group:last-child:nth-child(odd) .health-rows{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:24px}
  .health-group:last-child:nth-child(odd) .health-rows .model-row:nth-child(-n+2){border-top:0}
}
.card{padding:14px 16px;border-radius:12px;border:1px solid var(--ag-border);background:var(--ag-elevated);box-shadow:0 1px 2px color-mix(in srgb,var(--ag-fg) 4%,transparent);display:flex;flex-direction:column;gap:10px;min-width:0}
.gw-strip{display:flex;flex-wrap:wrap;align-items:stretch;justify-content:space-between;gap:8px 14px;width:100%}
.gw-kpis{display:grid;grid-template-columns:minmax(0,1.35fr) minmax(0,1.35fr) repeat(3,minmax(0,1fr));gap:8px;width:100%;min-width:0}
.gw-kpi{display:flex;flex-direction:column;gap:3px;min-width:0;padding:8px 10px;border-radius:8px;background:var(--ag-surface)}
.gw-kpi-lbl{font-size:10.5px;line-height:14px;color:var(--ag-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gw-kpi-val{display:flex;align-items:center;gap:6px;min-width:0;min-height:22px;font-size:12px;line-height:18px;font-weight:550;color:var(--ag-fg);font-variant-numeric:tabular-nums}
.gw-kpi-txt{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gw-kpi-val .btn-xs{margin-left:auto;flex:none}
.gw-kpi-val code{font-family:ui-monospace,Consolas,monospace;font-size:11.5px;font-weight:550}
@media (max-width: 919px) and (min-width: 640px){
  .gw-kpis{grid-template-columns:repeat(6,minmax(0,1fr))}
  .gw-kpi:nth-child(1),.gw-kpi:nth-child(2){grid-column:span 3}
  .gw-kpi:nth-child(n+3){grid-column:span 2}
}
@media (max-width: 639px){
  .gw-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
  .gw-kpi:nth-child(1){grid-column:1 / -1}
}
.head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px;flex-wrap:nowrap}
.head-left{display:flex;align-items:center;gap:8px;min-width:0;flex:1;flex-wrap:nowrap}
.head .btns{flex:none;flex-wrap:nowrap;white-space:nowrap}
#quotaBox .bento-card > .head{min-height:36px;align-items:flex-start}
.muted{color:var(--ag-muted);font-size:11px;line-height:16px}
.kv-list{display:flex;flex-direction:column;gap:1px}
.row{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:28px;padding:3px 0}
.row-label{display:flex;align-items:center;gap:7px;color:var(--ag-muted);font-size:12px;flex:none}
.row-val{font-size:12px;color:var(--ag-fg);text-align:right;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;font-variant-numeric:tabular-nums}
.row-val-wrap{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.port-editor{display:flex;flex-direction:column;gap:4px;padding:7px 9px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-elevated)}
.port-input{max-width:140px}
code.row-val{font-family:ui-monospace,Consolas,monospace;font-size:11px;word-break:break-all}
.dot{width:7px;height:7px;border-radius:50%;display:inline-block;background:color-mix(in srgb,var(--ag-muted) 60%,transparent);flex:none}
.dot.ok{background:var(--ag-ok)}.dot.bad{background:var(--ag-bad)}.dot.warn{background:var(--ag-warn)}
.err{margin-top:4px;padding:7px 10px;border-radius:8px;background:color-mix(in srgb,var(--ag-bad) 9%,transparent);color:var(--ag-bad-fg);white-space:pre-wrap;word-break:break-word;font-size:11.5px;line-height:17px}
.ok-note{color:var(--ag-ok-fg);font-size:11px;line-height:16px}
.btns{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
.btn{appearance:none;border:1px solid var(--ag-border);background:var(--ag-elevated);color:var(--ag-fg);border-radius:6px;padding:4px 10px;min-height:26px;font-size:11.5px;line-height:16px;cursor:pointer;transition:background-color .15s ease,border-color .15s ease;white-space:nowrap}
.btn-xs{padding:2px 7px;min-height:22px;font-size:10.5px;line-height:15px}
.btn:hover{background:var(--ag-surface-hover);border-color:var(--ag-border-strong)}.btn[disabled]{opacity:.55;cursor:default}
.btn.primary{background:color-mix(in srgb,var(--ag-ok) 15%,transparent);border-color:color-mix(in srgb,var(--ag-ok) 35%,transparent);color:var(--ag-ok-fg);font-weight:500}
.btn.danger{color:var(--ag-bad-fg);border-color:color-mix(in srgb,var(--ag-bad) 32%,transparent)}
.btn.active{background:color-mix(in srgb,var(--ag-accent) 13%,transparent);border-color:color-mix(in srgb,var(--ag-accent) 38%,transparent);color:var(--ag-accent-fg);font-weight:500}
.btn.btn-ghost{border-color:transparent;background:transparent;color:var(--ag-muted)}
.btn.btn-ghost:hover{color:var(--ag-fg);background:var(--ag-surface-hover);border-color:var(--ag-border)}
#resetLayoutBtn{margin-right:-8px}
#resetLayoutBtn[hidden]{display:none!important}
.seg{display:flex;gap:2px;padding:2px;border-radius:6px;background:var(--ag-surface);border:1px solid var(--ag-border);flex:none;flex-wrap:wrap;max-width:100%}
.seg-btn{appearance:none;border:0;background:transparent;color:var(--ag-muted);border-radius:4px;padding:3px 8px;font-size:11px;line-height:16px;cursor:pointer;white-space:nowrap;transition:color .15s ease,background-color .15s ease}
.seg-btn:hover{color:var(--ag-fg)}
.seg-btn[disabled]{opacity:.55;cursor:default}
.seg-btn.active{background:var(--ag-elevated);color:var(--ag-fg);font-weight:600;box-shadow:var(--ag-shadow)}
.seg-xs{padding:1px;border-radius:6px}
.seg-xs .seg-btn{padding:2px 7px;font-size:10.5px;line-height:15px}
.switch{appearance:none;border:0;background:transparent;color:inherit;width:calc(100% + 14px);display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 7px;margin:0 -7px;border-radius:8px;cursor:pointer;text-align:left;transition:background-color .15s ease}
.switch:hover{background:var(--ag-surface-hover)}
.switch[disabled]{opacity:.6;cursor:default}
.sw-title{font-size:12px;line-height:18px;font-weight:600;color:var(--ag-fg)}
.pill{position:relative;width:30px;height:17px;border-radius:999px;background:color-mix(in srgb,var(--ag-fg) 20%,transparent);flex:none;transition:background-color .18s ease}
.pill::after{content:'';position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.22);transition:transform .18s cubic-bezier(.2,.8,.2,1)}
.switch[aria-checked="true"] .pill{background:var(--ag-ok)}.switch[aria-checked="true"] .pill::after{transform:translateX(13px)}
.ws-input{flex:1;min-width:0;appearance:none;background:var(--ag-elevated);border:1px solid var(--ag-border);color:var(--ag-fg);border-radius:6px;padding:4px 8px;font:11.5px/16px ui-monospace,Consolas,monospace;outline:none}
.ws-input:focus{border-color:color-mix(in srgb,var(--ag-fg) 42%,transparent)}
textarea.ws-input{font-family:inherit;resize:vertical;min-height:46px}
.health-group{padding:10px 12px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-surface);display:flex;flex-direction:column;gap:4px;min-width:0}
.health-rows{display:flex;flex-direction:column}
.prov-title{font-size:11.5px;font-weight:600;color:var(--ag-muted);margin-bottom:2px;display:flex;align-items:center;justify-content:space-between;gap:6px}
.model-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:4px 0;border-top:1px solid color-mix(in srgb,var(--ag-fg) 5%,transparent);min-width:0}
.model-row:first-of-type{border-top:0}
.model-name{display:flex;align-items:center;gap:8px;min-width:0;flex:1;font-size:12px}
.model-name span:last-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.badge{font-size:11px;color:var(--ag-muted);white-space:nowrap;font-variant-numeric:tabular-nums;min-width:56px;text-align:right}
.badge.ok{color:var(--ag-ok-fg)}.badge.warn{color:var(--ag-warn-fg)}.badge.bad{color:var(--ag-bad-fg)}
.note-line{min-height:16px}
.note-line:empty{display:none}
.hybrid-adv{margin-top:12px;padding-top:12px;border-top:1px dashed var(--ag-border);display:flex;flex-direction:column;gap:6px}
.quota-list{display:flex;flex-direction:column;gap:10px}
.quota-pool-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:10px}
.quota-supplier-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:10px}
.quota-detail-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:8px}
.quota-footer-links{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding-top:2px}
.quota-row{min-width:0;overflow:hidden;padding:10px 12px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-surface);display:flex;flex-direction:column;gap:6px}
.quota-row-top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}
.quota-name-wrap{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.quota-name{font-size:12px;font-weight:600;color:var(--ag-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.q-meter{display:flex;flex-direction:column;gap:4px}
.q-meter-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.q-meter-lbl{display:inline-flex;align-items:center;gap:5px;font-size:11px;line-height:15px;font-weight:500;color:var(--ag-fg);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.q-meter-meta{display:inline-flex;align-items:baseline;gap:8px;flex:none;white-space:nowrap}
.q-meter-reset{font-size:10.5px;line-height:14px;color:var(--ag-muted)}
.q-meter-pct{font:600 11.5px/15px ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums;min-width:34px;text-align:right}
.q-meter-pct.ok{color:var(--ag-ok-fg)}.q-meter-pct.warn{color:var(--ag-warn-fg)}.q-meter-pct.bad{color:var(--ag-bad-fg)}
.quota-bar-wrap{display:flex;align-items:center;gap:8px;min-width:0}
.quota-bar{position:relative;flex:none;display:block;width:100%;height:6px;border-radius:999px;background:color-mix(in srgb,var(--ag-fg) 11%,transparent);overflow:hidden}
.quota-bar-wrap .quota-bar{flex:1 1 auto;width:auto;min-width:0}
.quota-fill{display:block;height:100%;border-radius:999px;min-width:0;transition:width .25s ease;background:var(--ag-ok)}
.quota-fill.warn{background:var(--ag-warn)}
.quota-fill.bad{background:var(--ag-bad)}
.quota-fill.disabled{background:color-mix(in srgb,var(--ag-fg) 24%,transparent)}
.quota-group-card{padding:10px 12px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-surface);display:flex;flex-direction:column;gap:8px;min-width:0}
.quota-group-head{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;flex-wrap:nowrap}
.quota-group-title-wrap{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}
.quota-group-title{font-size:13px;line-height:20px;font-weight:600;color:var(--ag-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.quota-group-models{font-size:10.5px;color:var(--ag-muted);line-height:14px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.quota-acc-row{display:flex;flex-direction:column;gap:6px;padding:7px 0;border-top:1px solid var(--ag-border)}
.quota-acc-row:first-of-type{border-top:0;padding-top:2px}
.quota-window-row{display:flex;flex-direction:column;gap:5px;padding-top:6px;border-top:1px solid color-mix(in srgb,var(--ag-fg) 6%,transparent)}
.quota-window-row:first-of-type{border-top:0;padding-top:2px}
.quota-window-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.quota-window-lbl{font-size:11px;font-weight:500;color:var(--ag-fg);display:flex;align-items:center;gap:5px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.quota-hint{font-size:10.5px;color:var(--ag-muted);line-height:15px}
.quota-tick{position:absolute;top:0;bottom:0;width:1px;background:color-mix(in srgb,var(--ag-fg) 42%,transparent);pointer-events:none;z-index:2}
.quota-tick.hard{background:color-mix(in srgb,var(--ag-bad) 75%,transparent)}
.quota-tick.soft{background:color-mix(in srgb,var(--ag-warn) 80%,transparent)}
.quota-pct{flex:none;white-space:nowrap;font:600 11.5px/16px ui-monospace,Consolas,monospace;min-width:34px;text-align:right;font-variant-numeric:tabular-nums}
.quota-pct.ok{color:var(--ag-ok-fg)}.quota-pct.warn{color:var(--ag-warn-fg)}.quota-pct.bad{color:var(--ag-bad-fg)}
.quota-row-meta{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:10.5px;color:var(--ag-muted);flex-wrap:wrap}
.quota-buckets{padding:10px 12px;border-radius:12px;border:1px solid var(--ag-border);background:var(--ag-elevated);display:flex;flex-direction:column;gap:8px}
.supplier-quota{margin-top:2px;padding-top:10px;border-top:1px solid var(--ag-border);display:flex;flex-direction:column;gap:8px}
.supplier-quota-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.prov-quota-strip{display:flex;flex-wrap:wrap;gap:5px;align-items:center}
.quota-warn{padding:6px 9px;border-radius:8px;background:color-mix(in srgb,var(--ag-warn) 12%,transparent);border:1px solid color-mix(in srgb,var(--ag-warn) 32%,transparent);color:var(--ag-warn-fg);font-size:11px;line-height:15px;word-break:break-word}
.is-dimmed{opacity:.52;transition:opacity .15s ease}
#rolesCard{container:roles / inline-size}
.roles-list{display:grid;grid-template-columns:minmax(0,1fr);gap:8px}
.roles-hint{grid-column:1 / -1}
@container roles (max-width: 559px){
  #rolesCard > .head{flex-wrap:wrap;gap:6px 8px}
  #rolesCard > .head .btns{flex-wrap:wrap;white-space:normal}
  #rolesCard .tier-row{flex-wrap:wrap;gap:4px 8px}
}
@container roles (min-width: 560px){
  .roles-list{grid-template-columns:repeat(2,minmax(0,1fr))}
  .role-card.is-full,.role-card.is-medium,.role-card.is-solo-md{grid-column:1 / -1}
}
@container roles (min-width: 1000px){
  .role-card.is-medium,.role-card.is-solo-md{grid-column:auto}
  .role-card.is-solo{grid-column:1 / -1}
}
.role-card{padding:10px 12px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-surface);display:flex;flex-direction:column;gap:8px;min-width:0}
.role-card-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.role-card-title{display:flex;align-items:center;gap:6px;min-width:0;flex-wrap:wrap}
.role-title-txt{font-size:12.5px;font-weight:600;color:var(--ag-fg)}
.role-desc{font-size:11px;color:var(--ag-muted);line-height:15px}
.role-esc-btn.has-esc{color:var(--ag-accent-fg)}
.role-landing-preview{container:landing / inline-size;display:flex;flex-direction:column;gap:4px;min-width:0}
.role-landing-lbl{font-size:10.5px;line-height:14px;color:var(--ag-muted)}
.role-landing-strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-radius:6px;border:1px solid var(--ag-border);background:var(--ag-elevated);overflow:hidden}
.role-landing-seg{padding:5px 7px;min-width:0;overflow:hidden;display:flex;flex-direction:column;gap:2px;border-left:1px solid var(--ag-border)}
.role-landing-seg:first-child{border-left:0}
.role-landing-seg.is-escalated{background:color-mix(in srgb,var(--ag-accent) 8%,transparent)}
.role-landing-seg.is-escalated .role-landing-model{color:var(--ag-accent-fg);font-weight:550}
.role-landing-seg-top{display:flex;align-items:center;justify-content:space-between;gap:4px;font-size:10.5px;line-height:14px;color:var(--ag-muted);min-width:0}
.role-landing-tier{white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}
.role-landing-eff{white-space:nowrap;font-variant-numeric:tabular-nums;flex:none}
.role-landing-model{font-size:11.5px;line-height:16px;color:var(--ag-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@container landing (max-width: 579px){
  .role-landing-strip{grid-template-columns:repeat(2,minmax(0,1fr))}
  .role-landing-seg:nth-child(3){border-left:0}
  .role-landing-seg:nth-child(n+3){border-top:1px solid var(--ag-border)}
}
@media (max-width: 639px){
  .role-landing-strip{grid-template-columns:repeat(2,minmax(0,1fr))}
  .role-landing-seg:nth-child(3){border-left:0}
  .role-landing-seg:nth-child(n+3){border-top:1px solid var(--ag-border)}
}
.role-effort-strip{display:flex;align-items:center;justify-content:space-between;gap:7px;flex-wrap:wrap}
.role-effort-bounds{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}
.effort-bound-wrap{display:inline-flex;align-items:center;gap:4px}
.effort-bound-lbl{font-size:10.5px;color:var(--ag-muted);white-space:nowrap}
.esc-drawer{margin-top:2px;padding:8px 9px;border-radius:8px;border:1px dashed var(--ag-border-strong);background:var(--ag-elevated);display:flex;flex-direction:column;gap:5px}
.esc-drawer .tier-label{flex:0 0 38%;max-width:190px;min-width:0;white-space:normal}
.preset-row{display:flex;align-items:center;gap:5px;flex-wrap:wrap}
.tag{font-size:10px;line-height:15px;padding:0 6px;border-radius:5px;border:1px solid var(--ag-border);background:var(--ag-surface);color:var(--ag-muted);white-space:nowrap;font-variant-numeric:tabular-nums;flex:none}
.tag.local,.tag.ok{color:var(--ag-ok-fg);border-color:color-mix(in srgb,var(--ag-ok) 32%,transparent);background:color-mix(in srgb,var(--ag-ok) 8%,transparent)}
.tag.shared{color:var(--ag-muted)}
.tag.override,.tag.warn,.tag.quota-fb{color:var(--ag-warn-fg);border-color:color-mix(in srgb,var(--ag-warn) 38%,transparent);background:color-mix(in srgb,var(--ag-warn) 10%,transparent)}
.tag.bad{color:var(--ag-bad-fg);border-color:color-mix(in srgb,var(--ag-bad) 36%,transparent);background:color-mix(in srgb,var(--ag-bad) 9%,transparent)}
.tag.custom,.tag.accent{color:var(--ag-accent-fg);border-color:color-mix(in srgb,var(--ag-accent) 34%,transparent);background:color-mix(in srgb,var(--ag-accent) 9%,transparent)}
.tag.effort{color:var(--ag-muted);font-size:10px;line-height:14px;padding:0 5px}
.classifier-head{display:flex;align-items:center;justify-content:flex-start;gap:8px;min-height:24px}
.classifier-head.role-fb-head{flex-wrap:wrap;gap:6px 8px}
.classifier-head.role-fb-head .btn{max-width:100%;overflow:hidden;text-overflow:ellipsis}
#swarmClassifierBox .tier-row,#swarmQuotaFallbackBox .tier-row{flex-wrap:wrap;gap:6px 8px}
#swarmClassifierBox .seg,#swarmQuotaFallbackBox .seg{flex:1 1 auto}
#swarmClassifierBox .seg-btn,#swarmQuotaFallbackBox .seg-btn{flex:1 1 auto;text-align:center}
.role-fb-row{display:flex;flex-direction:column;gap:5px;padding:8px 10px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-surface)}
.sim-box{display:flex;flex-direction:column;gap:8px}
.sim-result{padding:8px 10px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-surface);display:flex;flex-direction:column;gap:4px;font-size:11px;line-height:16px}
.sim-result-badges{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
@keyframes agSpin{to{transform:rotate(360deg)}}
@keyframes agShimmer{0%{background-position:200% 0}100%{background-position:-200% 0}}
@keyframes agFadeSlide{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}
.ag-spinner{display:inline-block;width:12px;height:12px;border-radius:50%;border:2px solid color-mix(in srgb,var(--ag-accent) 28%,transparent);border-top-color:var(--ag-accent);animation:agSpin .75s linear infinite;flex:none;vertical-align:-2px}
.auto-drawer-enter{animation:agFadeSlide .18s ease-out}
.auto-loading-card{padding:10px 12px;border-radius:8px;border:1px solid color-mix(in srgb,var(--ag-accent) 32%,transparent);background:color-mix(in srgb,var(--ag-accent) 6%,var(--ag-surface));display:flex;flex-direction:column;gap:8px;animation:agFadeSlide .18s ease-out}
.auto-loading-top{display:flex;align-items:center;justify-content:space-between;gap:8px}
.auto-loading-title{display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:600;color:var(--ag-fg);min-width:0}
.auto-loading-elapsed{font:600 11px/15px ui-monospace,Consolas,monospace;color:var(--ag-accent-fg);font-variant-numeric:tabular-nums;white-space:nowrap;flex:none}
.auto-progress{height:4px;border-radius:999px;background:color-mix(in srgb,var(--ag-fg) 10%,transparent);overflow:hidden}
.auto-progress-bar{height:100%;width:100%;border-radius:999px;background:linear-gradient(90deg,transparent 0%,color-mix(in srgb,var(--ag-accent) 35%,transparent) 25%,var(--ag-accent) 50%,color-mix(in srgb,var(--ag-accent) 35%,transparent) 75%,transparent 100%);background-size:200% 100%;animation:agShimmer 1.35s linear infinite}
.auto-steps{display:flex;flex-wrap:wrap;gap:5px}
.auto-step{font-size:10.5px;line-height:15px;padding:1px 7px;border-radius:999px;border:1px solid var(--ag-border);color:var(--ag-muted);background:var(--ag-surface);transition:all .18s ease}
.auto-step.done{color:var(--ag-ok-fg);border-color:color-mix(in srgb,var(--ag-ok) 35%,transparent);background:color-mix(in srgb,var(--ag-ok) 10%,transparent)}
.auto-step.active{color:var(--ag-accent-fg);border-color:color-mix(in srgb,var(--ag-accent) 42%,transparent);background:color-mix(in srgb,var(--ag-accent) 12%,transparent);font-weight:500}
.auto-skeleton-list{display:flex;flex-direction:column;gap:6px}
.auto-skeleton{height:46px;border-radius:8px;border:1px solid var(--ag-border);background:linear-gradient(90deg,var(--ag-surface) 25%,color-mix(in srgb,var(--ag-fg) 7%,var(--ag-surface)) 50%,var(--ag-surface) 75%);background-size:200% 100%;animation:agShimmer 1.4s ease-in-out infinite}
.auto-plan-list{display:flex;flex-direction:column;gap:6px;margin-top:2px;transition:opacity .18s ease}
.auto-plan-list.is-stale{opacity:.42;pointer-events:none}
.auto-plan-item{padding:7px 9px;border-radius:8px;border:1px solid var(--ag-border);background:var(--ag-surface);display:flex;flex-direction:column;gap:5px;animation:agFadeSlide .2s ease-out}
.auto-plan-top{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.auto-plan-role{font-size:11.5px;font-weight:600;color:var(--ag-fg);display:inline-flex;align-items:center;gap:5px}
.auto-plan-controls{display:inline-flex;align-items:center;gap:5px;flex-wrap:wrap;justify-content:flex-end;max-width:100%}
.auto-plan-val{font-size:11px;font-family:ui-monospace,Consolas,monospace;color:var(--ag-ok-fg);word-break:break-all}
.auto-plan-reason{font-size:11px;line-height:15px;color:var(--ag-muted)}
.auto-sub-rows{display:flex;flex-direction:column;gap:4px;padding-top:2px}
.auto-sub-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.auto-sub-lbl{font-size:11px;color:var(--ag-muted);white-space:nowrap}
.auto-fb-chips{display:flex;flex-wrap:wrap;gap:5px;align-items:center;padding-top:2px}
.auto-fb-chip{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;line-height:16px;padding:1px 6px;border-radius:6px;border:1px solid var(--ag-border-strong);background:var(--ag-elevated);color:var(--ag-fg);font-family:ui-monospace,Consolas,monospace}
.auto-fb-chip button{appearance:none;border:0;background:transparent;color:var(--ag-muted);cursor:pointer;padding:0 2px;font-size:12px;line-height:1}
.auto-fb-chip button:hover{color:var(--ag-bad-fg)}
.log-list{display:flex;flex-direction:column;gap:0;flex:1 1 220px;min-height:220px;height:0;max-height:none;margin:0 -6px;overflow-y:auto;overflow-x:hidden;padding:0;border-radius:0;border:0;background:transparent}
.log-empty{flex:1 1 220px;min-height:220px;display:flex;align-items:center;justify-content:center;text-align:center}
.log-item{display:flex;flex-direction:column;gap:3px;padding:7px 6px;border-radius:6px;border-bottom:1px solid var(--ag-border);font-size:11px;line-height:15px;transition:background-color .12s ease}
.log-item:last-child{border-bottom:0}
.log-item:hover{background:var(--ag-surface-hover)}
.log-top{display:flex;align-items:center;justify-content:space-between;gap:6px;min-width:0}
.log-main{display:flex;align-items:center;gap:5px;min-width:0;flex-wrap:wrap}
.log-name{font-size:12px;font-weight:600;color:var(--ag-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px}
.log-role-badge{display:inline-flex;align-items:center;font-size:10px;line-height:14px;padding:0 5px;border-radius:999px;font-weight:500;white-space:nowrap;border:1px solid transparent}
.log-role-badge.role-worker{color:color-mix(in srgb,#3b82f6 65%,var(--ag-fg));background:color-mix(in srgb,#3b82f6 12%,transparent);border-color:color-mix(in srgb,#3b82f6 26%,transparent)}
.log-role-badge.role-verifier{color:color-mix(in srgb,#f59e0b 65%,var(--ag-fg));background:color-mix(in srgb,#f59e0b 14%,transparent);border-color:color-mix(in srgb,#f59e0b 30%,transparent)}
.log-role-badge.role-researcher{color:color-mix(in srgb,#8b5cf6 65%,var(--ag-fg));background:color-mix(in srgb,#8b5cf6 12%,transparent);border-color:color-mix(in srgb,#8b5cf6 26%,transparent)}
.log-role-badge.role-muted{color:var(--ag-muted);background:var(--ag-surface);border-color:var(--ag-border)}
.log-role-badge.role-custom{color:var(--ag-ok-fg);background:color-mix(in srgb,var(--ag-ok) 12%,transparent);border-color:color-mix(in srgb,var(--ag-ok) 28%,transparent)}
.log-meta{color:var(--ag-muted);font-size:10.5px;white-space:nowrap;font-variant-numeric:tabular-nums;flex:none}
.log-route{color:var(--ag-muted);font-size:11px;line-height:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,Consolas,monospace}
.tier-list{display:flex;flex-direction:column;gap:5px;padding:2px 0}
.tier-row{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:26px}
.tier-label{font-size:11.5px;color:var(--ag-muted);flex:none;min-width:72px}
.tier-picker{position:relative;flex:1 1 140px;min-width:0;display:flex}
.tier-picker::after{content:'';position:absolute;right:10px;top:50%;width:6px;height:6px;margin-top:-4px;border-right:1.5px solid var(--ag-muted);border-bottom:1.5px solid var(--ag-muted);transform:rotate(45deg);pointer-events:none}
.tier-trigger{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tier-picker .tier-trigger{display:block;width:100%;text-align:left;padding-right:24px}
.tier-menu{display:flex;flex-direction:column;gap:2px;margin-top:3px;padding:4px;border-radius:8px;border:1px solid var(--ag-border-strong);background:var(--ag-elevated);max-height:240px;overflow-y:auto;overflow-x:hidden;box-shadow:var(--ag-shadow)}
.tier-opt{appearance:none;border:0;background:transparent;color:var(--ag-fg);text-align:left;padding:5px 8px;border-radius:5px;font-size:11.5px;line-height:1.4;min-height:26px;flex:none;width:100%;box-sizing:border-box;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tier-opt:hover{background:var(--ag-surface-hover)}
.tier-opt.active{background:color-mix(in srgb,var(--ag-ok) 15%,transparent);color:var(--ag-ok-fg);font-weight:500}
.hybrid-actions{display:flex;gap:6px;flex-wrap:wrap;padding-top:3px}
.prov-card{padding:14px 16px;border-radius:12px;border:1px solid var(--ag-border);background:var(--ag-elevated);box-shadow:0 1px 2px color-mix(in srgb,var(--ag-fg) 4%,transparent);display:flex;flex-direction:column;gap:8px;min-width:0}
.prov-card-head{display:flex;align-items:center;justify-content:space-between;gap:6px 8px;flex-wrap:wrap}
.prov-card-title{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 240px;flex-wrap:wrap}
.prov-card-name{flex:0 1 auto;font-size:13px;line-height:20px;font-weight:600;color:var(--ag-fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;max-width:100%}
.prov-card-head .btns{margin-left:auto}
.prov-url{font:11px/16px ui-monospace,Consolas,monospace;color:var(--ag-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.prov-divider{border:0;border-top:1px solid var(--ag-border);margin:0}
.prov-card-foot{display:flex;flex-direction:column;gap:6px;min-width:0}
.chip-list{display:flex;flex-wrap:wrap;gap:5px;align-items:center;max-width:100%}
.chip{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;border:1px solid var(--ag-border);background:var(--ag-surface);font-size:11px;line-height:16px;max-width:100%;min-width:0}
.chip-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px}
.chip-meta{font-size:10px;color:var(--ag-muted);flex:none}
.chip-btn{appearance:none;border:0;background:transparent;color:var(--ag-muted);cursor:pointer;font-size:10.5px;padding:0 2px;line-height:14px;border-radius:4px;flex:none}
.chip-btn:hover{color:var(--ag-fg);background:var(--ag-surface-hover)}
.chip-btn.active{color:var(--ag-ok-fg);font-weight:600}
.drawer{padding:11px 12px;border-radius:10px;border:1px solid var(--ag-border-strong);background:var(--ag-elevated);display:flex;flex-direction:column;gap:8px;box-shadow:var(--ag-shadow)}
.field{display:flex;flex-direction:column;gap:3px;min-width:0}
.field-label{font-size:11px;color:var(--ag-muted);font-weight:500}
.field-row{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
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
.sep-line{border:0;border-top:1px dashed var(--ag-border);margin:2px 0}
.empty-box{padding:18px 12px;text-align:center;border-radius:12px;border:1px dashed var(--ag-border-strong);background:var(--ag-elevated);display:flex;flex-direction:column;gap:5px;align-items:center}
:is(button):focus-visible{outline:2px solid color-mix(in srgb,var(--ag-accent) 60%,transparent);outline-offset:1px}
@media (prefers-reduced-motion: reduce){
  .btn,.tab-btn,.seg-btn,.switch,.pill,.pill::after,.quota-fill{transition:none!important}
}
</style></head><body><main class="app">
<header class="topbar">
  <div class="brand">
    <span id="connDot" class="dot"></span>
    <h1 id="panelTitle">供应商模型控制台</h1>
    <span id="connBadge" class="conn">…</span>
    <span id="headerPortPill" class="port-pill">50110</span>
  </div>
  <div class="topbar-right">
    <button id="headerRefreshBtn" type="button" class="btn">热刷新原生模型</button>
    <span id="ver" class="muted"></span>
  </div>
</header>
<div class="tab-bar-wrap">
  <nav id="consoleTabs" class="tab-bar" role="tablist">
    <button id="tabBtnOverview" type="button" class="tab-btn active" role="tab" aria-selected="true" data-tab="overview">概览与额度</button>
    <button id="tabBtnRouting" type="button" class="tab-btn" role="tab" aria-selected="false" data-tab="routing">蜂群智能路由</button>
    <button id="tabBtnProviders" type="button" class="tab-btn" role="tab" aria-selected="false" data-tab="providers">供应商管理</button>
  </nav>
  <button id="resetLayoutBtn" type="button" class="btn btn-xs btn-ghost">重置布局</button>
</div>
<div id="tabOverview" class="tab-panel" role="tabpanel">
  <div id="overviewGrid" class="bento-grid">
    <section class="card bento-card" id="hybridSec" data-card-id="gateway" data-default-cols="12" draggable="true">
      <div class="head"><div class="head-left"><span class="bento-grip" title="拖拽调整卡片顺序">⋮⋮</span><h2 id="hybridTitle">原生混合网关 (OAuth + 第三方共存)</h2><span id="hybridBadge" class="conn">…</span></div><div class="btns"><span id="hybridActions" class="btns"></span><button type="button" class="bento-span-btn" data-span-for="gateway" title="切换卡片宽度">⤡</button></div></div>
      <div id="hybridBox" class="muted">读取状态中…</div>
      <div id="hybridNote" class="muted note-line"></div>
    </section>
    <section id="quotaSec" class="bento-section section-head">
      <div class="section-head-left">
        <span id="quotaTitle" class="section-head-title">模型额度</span>
        <span id="quotaUpdatedBadge" class="tag">—</span>
      </div>
      <div id="quotaToggleBar" class="btns">
        <button id="quotaRefreshBtn" type="button" class="btn btn-xs">刷新额度</button>
      </div>
    </section>
    <div id="quotaBox" class="quota-contents"></div>
    <div id="quotaExtrasBox" class="bento-section" hidden></div>
    <section class="card bento-card" id="healthSec" data-card-id="health" data-default-cols="12" draggable="true">
      <div class="head"><div class="head-left"><span class="bento-grip" title="拖拽调整卡片顺序">⋮⋮</span><h2 id="healthTitle">模型状态</h2></div><div class="btns"><button id="probeAll" type="button" class="btn">全部测速</button><button id="resetHealth" type="button" class="btn">重置状态</button><button type="button" class="bento-span-btn" data-span-for="health" title="切换卡片宽度">⤡</button></div></div>
      <div id="probeNote" class="muted note-line"></div>
      <div id="healthList" class="health-grid"></div>
    </section>
  </div>
</div>
<div id="tabRouting" class="tab-panel" role="tabpanel" hidden>
  <section id="routingSec" class="tab-panel">
    <div id="routingNote" class="muted note-line"></div>
    <div id="routingGrid" class="bento-grid">
      <div class="card bento-card" id="rolesCard" data-card-id="roles" data-default-cols="12" draggable="true">
        <div class="head">
          <div class="head-left"><span class="bento-grip" title="拖拽调整卡片顺序">⋮⋮</span><h2 id="rolesTitle">蜂群分角色模型路由</h2></div>
          <div class="btns"><button id="autoAssignSwarmBtn" type="button" class="btn">✨ 智能自动分配</button><button id="addCustomRoleBtn" type="button" class="btn primary">+ 添加自定义角色</button><button type="button" class="bento-span-btn" data-span-for="roles" title="切换卡片宽度">⤡</button></div>
        </div>
        <div id="autoAssignWrap"></div>
        <div id="customRoleFormWrap"></div>
        <div id="rolesList" class="roles-list muted">读取状态中…</div>
      </div>
      <div class="card bento-card" id="swarmClassifierBox" data-card-id="classifier" data-default-cols="4" draggable="true"></div>
      <div class="card bento-card" id="routingSimCard" data-card-id="simulator" data-default-cols="4" draggable="true">
        <div id="simFormWrap" class="sim-box"></div>
      </div>
      <div class="card bento-card" id="swarmQuotaFallbackBox" data-card-id="quota-linkage" data-default-cols="4" draggable="true"></div>
      <div class="card bento-card" id="routingLogCard" data-card-id="routing-log" data-default-cols="4" draggable="true">
        <div id="routingLogBox"></div>
      </div>
    </div>
  </section>
</div>
<div id="tabProviders" class="tab-panel" role="tabpanel" hidden>
  <section id="providersSec" class="tab-panel">
    <div class="section-head">
      <div class="section-head-left">
        <h2 id="providersTitle" class="section-head-title">供应商与模型管理</h2>
        <span id="providersCountTag" class="tag" hidden>0</span>
      </div>
      <button id="addProviderBtn" type="button" class="btn primary">+ 添加供应商</button>
    </div>
    <div id="providerNote" class="muted note-line"></div>
    <div id="providerFormWrap"></div>
    <div id="providerList" class="prov-grid muted">读取状态中…</div>
  </section>
</div>
</main><script>
const { locale, t, diagnostic } = ${localeExpression(preferredLocale)}
document.documentElement.lang = locale
document.title = t('供应商模型控制台')
for (const [selector, label] of Object.entries({"#panelTitle": "供应商模型控制台", "#headerRefreshBtn": "热刷新原生模型", "#tabBtnOverview": "概览与额度", "#tabBtnRouting": "蜂群智能路由", "#tabBtnProviders": "供应商管理", "#resetLayoutBtn": "重置布局", "#hybridTitle": "原生混合网关 (OAuth + 第三方共存)", "#hybridBox": "读取状态中…", "#quotaTitle": "模型额度", "#quotaRefreshBtn": "刷新额度", "#quotaBox": "读取状态中…", "#rolesTitle": "蜂群分角色模型路由", "#autoAssignSwarmBtn": "✨ 智能自动分配", "#addCustomRoleBtn": "+ 添加自定义角色", "#rolesList": "读取状态中…", "#providersTitle": "供应商与模型管理", "#addProviderBtn": "+ 添加供应商", "#providerList": "读取状态中…", "#healthTitle": "模型状态", "#probeAll": "全部测速", "#resetHealth": "重置状态"})) {
  const node = document.querySelector(selector)
  node.textContent = t(label)
  if (selector.endsWith('Title')) node.title = node.textContent
}
const token = new URLSearchParams(location.search).get('token') || ''
const ALL_PROTOCOLS = ['openai-responses', 'openai', 'anthropic', 'gemini']
const ALL_EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const BUILTIN_ROLES = ['worker', 'verifier', 'researcher', 'monitor', 'narrator']
const RESERVED_ROLE_IDS = new Set(['worker', 'verifier', 'researcher', 'monitor', 'narrator', 'all', 'coordinator'])
const CUSTOM_ROLE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
const EFFORT_SUFFIX_RE = /-(?:off|minimal|low|medium|high|xhigh|max)$/i
const SOFT_QUOTA_THRESHOLDS = [0, 0.25, 0.35, 0.5]
const HARD_QUOTA_THRESHOLDS = [0, 0.1, 0.2, 0.3]
const DEFAULT_ROLE_EFFORT_UI = {
  worker: { mode: 'auto', minEffort: '', maxEffort: '' },
  verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
  researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
  monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
  narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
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
const NATIVE_MODEL_EFFORTS_UI = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-helium': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-helium': ['low', 'medium', 'high'],
  'gemini-3.1-pro': ['low', 'medium', 'high'],
  'gemini-3-pro': ['low', 'medium', 'high'],
  'gemini-3-flash': ['minimal', 'low', 'medium', 'high'],
  'gemini-2.5-pro': ['low', 'medium', 'high'],
  'gemini-2.5-flash': ['off', 'minimal', 'low', 'medium', 'high'],
  'claude-opus-5-5': ['low', 'medium', 'high'],
  'claude-sonnet-5-5': ['low', 'medium', 'high'],
  'claude-sonnet-4-6': ['low', 'medium', 'high'],
  'claude-opus-4-6': ['low', 'medium', 'high'],
  'claude-opus-5-6': ['low', 'medium', 'high'],
  'claude-sonnet-4-5': ['low', 'medium', 'high'],
  'claude-opus-4-5': ['low', 'medium', 'high'],
  'gpt-oss-120b': ['low', 'medium', 'high'],
}
const COMPLEXITY_EFFORT_PREFS_UI = {
  low: ['low', 'minimal', 'off', 'medium', 'high', 'xhigh', 'max'],
  medium: ['medium', 'high', 'low', 'minimal', 'xhigh', 'max', 'off'],
  high: ['high', 'xhigh', 'medium', 'max', 'low', 'minimal', 'off'],
  max: ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'off'],
}
const CUSTOM_ROLE_PRESETS = [
  {
    id: 'architect',
    label: '架构师',
    description: '负责系统架构设计、模块边界、技术方案与跨文件重构规划',
    keywords: ['architect', 'architecture', 'design', 'rfc', '架构', '技术方案', '设计'],
  },
  {
    id: 'chore',
    label: '文档/轻改',
    description: '负责文档更新、文案微调、注释补充、格式化与小改动',
    keywords: ['chore', 'docs', 'readme', 'typo', 'copy', 'comment', '文档', '文案', '轻改', '错别字'],
  },
  {
    id: 'security',
    label: '安全审计',
    description: '负责安全漏洞排查、鉴权权限审计、注入风险与敏感数据检查',
    keywords: ['security', 'audit', 'vuln', 'xss', 'auth', '安全', '审计', '漏洞', '权限'],
  },
]
let activeTab = 'overview'
let probing = false
let lastSig = ''
let lastProvidersSig = ''
let openTierPicker = ''
let openHybridAdvanced = false
let openPortEditor = false
let hybridPortDraft = ''
let openQuotaBuckets = false
let openAllQuotaModels = false
let openPerModelQuota = false
let openOtherSupplierQuotas = {}
let lastSupplierQuotas = null
let lastHealthSig = ''
let lastRoutingLogSig = ''
let openRoleEscalation = {}
let openRoleFallbacks = false
let openRoutingLog = true
let routingLogEntries = null
let routingLogLoading = false
let routingLogError = ''
let confirmDeleteRoleId = ''
let customRoleForm = null
let autoAssignState = null
let simInitialized = false
let simRunning = false
let simResult = null
let simError = ''
let lastHybridData = null
let lastCatalogData = []
let lastHealthData = {}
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
async function postApi(path, body, opts) {
  const headers = { 'content-type': 'application/json' }
  if (token) headers['x-sidecar-token'] = token
  const reqOpts = { method: 'POST', headers, body: JSON.stringify(body || {}) }
  if (opts && opts.signal) reqOpts.signal = opts.signal
  const res = await fetch(path, reqOpts)
  if (!res.ok) throw new Error('HTTP ' + res.status)
  return res.json()
}
function el(tag, cls, text) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text !== undefined) node.textContent = String(text)
  return node
}
function setRoutingNote(msg, isErr) {
  const n = document.getElementById('routingNote')
  if (n) {
    n.className = (isErr ? 'err' : 'muted') + ' note-line'
    n.textContent = msg || ''
  }
}
function setHybridNote(msg) {
  const n = document.getElementById('hybridNote')
  if (n) n.textContent = msg || ''
}
function switchTab(tabName) {
  const valid = ['overview', 'routing', 'providers'].includes(tabName) ? tabName : 'overview'
  activeTab = valid
  const map = { overview: 'tabOverview', routing: 'tabRouting', providers: 'tabProviders' }
  const btnMap = { overview: 'tabBtnOverview', routing: 'tabBtnRouting', providers: 'tabBtnProviders' }
  for (const [k, panelId] of Object.entries(map)) {
    const panel = document.getElementById(panelId)
    if (panel) panel.hidden = k !== valid
    const btn = document.getElementById(btnMap[k])
    if (btn) {
      btn.className = 'tab-btn' + (k === valid ? ' active' : '')
      btn.setAttribute('aria-selected', k === valid ? 'true' : 'false')
    }
  }
  const resetBtn = document.getElementById('resetLayoutBtn')
  if (resetBtn) resetBtn.hidden = valid === 'providers'
  if (valid === 'routing') {
    ensureSimForm()
    if (routingLogEntries === null && !routingLogLoading) void fetchRoutingLog()
  }
  // Cards in a hidden panel measure 0px, so their row spans can only be computed once shown.
  // Measure now as well: a webview may starve animation frames, and unspanned cards overlap.
  if (valid !== 'providers') syncBentoMasonry(valid)
  scheduleBentoMasonry()
}
function formatCompactTokens(num) {
  const n = Number(num)
  if (!Number.isFinite(n) || n <= 0) return ''
  if (n >= 1000000) return (n % 1000000 === 0 ? (n / 1000000) : (n / 1000000).toFixed(1)) + 'M'
  if (n >= 1000) return Math.round(n / 1000) + 'K'
  return String(n)
}
function formatEffortBadge(effort) {
  const e = String(effort || '').trim().toLowerCase()
  if (!e) return ''
  if (e === 'xhigh') return 'XHigh'
  return e.charAt(0).toUpperCase() + e.slice(1)
}
function formatEffortRangeBadge(entry) {
  if (!entry || entry.mode !== 'auto') return t("固定")
  const lo = formatEffortBadge(entry.minEffort)
  const hi = formatEffortBadge(entry.maxEffort)
  if (lo && hi) return t("自动 ({0})", lo === hi ? lo : (lo + '–' + hi))
  if (lo) return t("自动 ({0})", lo + '+')
  if (hi) return t("自动 ({0})", '≤' + hi)
  return t("自动档")
}
function formatShortModel(modelId) {
  const s = String(modelId || '').trim()
  if (!s) return ''
  const afterColon = s.includes('::') ? s.split('::').slice(1).join('::') : s
  return afterColon.replace(/^gemini-4-/, '').replace(/^gemini-/, '').replace(/^claude-/, '')
}
function formatRelativeTime(isoStr) {
  if (!isoStr) return '—'
  const ms = Date.parse(isoStr)
  if (!Number.isFinite(ms)) return '—'
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (diffSec < 45) return t("刚刚")
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return t("{0} 分钟前", diffMin)
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return t("{0} 小时前", diffHr)
  return t("{0} 天前", Math.floor(diffHr / 24))
}
function formatResetCountdown(isoStr, resetPassed) {
  if (resetPassed) return t("已重置")
  if (!isoStr) return ''
  const ms = Date.parse(isoStr)
  if (!Number.isFinite(ms)) return ''
  const diffMs = ms - Date.now()
  if (diffMs <= 0) return t("已重置")
  const mins = Math.floor(diffMs / 60000)
  if (mins < 1) return t("即将重置")
  if (mins < 60) return t("{0}分钟后重置", mins)
  const hrs = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hrs < 24) return t("{0}时{1}分后重置", hrs, remMins)
  const days = Math.floor(hrs / 24)
  const remHrs = hrs % 24
  return t("{0}天{1}时后重置", days, remHrs)
}
function getEffectiveNativeQuota(h) {
  if (h?.nativeQuota && Number(h.nativeQuota.modelCount) > 0) return h.nativeQuota
  if (h?.gatewayStatus?.nativeQuota && Number(h.gatewayStatus.nativeQuota.modelCount) > 0) return h.gatewayStatus.nativeQuota
  return h?.nativeQuota || h?.gatewayStatus?.nativeQuota || null
}
function lookupQuotaForModel(nq, modelId) {
  const id = String(modelId || '').trim()
  if (!id || id === '__follow_main__') return null
  if (id.includes('::')) return { isThirdParty: true }
  if (resolveSupplierModel(id)) return { isThirdParty: true }
  const isKnownNative = NATIVE_SWARM_MODELS.some(pair => pair[0] === id) || /^(?:gemini|claude)-/i.test(id)
  if (nq?.byModelId && nq.byModelId[id]) {
    return { ...nq.byModelId[id], found: true, isThirdParty: false }
  }
  const baseId = id.replace(EFFORT_SUFFIX_RE, '')
  if (Array.isArray(nq?.models)) {
    const fam = nq.models.find(m => m.baseModelId === baseId || (Array.isArray(m.modelIds) && m.modelIds.includes(id)))
    if (fam) {
      return {
        displayName: fam.displayName,
        remainingFraction: fam.remainingFraction,
        resetTime: fam.resetTime,
        resetPassed: fam.resetPassed,
        available: fam.available,
        state: fam.state,
        bindingWindow: fam.bindingWindow || '',
        pool: fam.pool || '',
        found: true,
        isThirdParty: false,
      }
    }
  }
  if (!isKnownNative) return { isThirdParty: true }
  return { found: false, isThirdParty: false }
}
function quotaSeverity(frac, available, hardTh, softTh) {
  if (available === false) return 'bad'
  if (typeof frac !== 'number' || !Number.isFinite(frac)) return 'ok'
  if (frac <= hardTh) return 'bad'
  if (softTh > hardTh && frac <= softTh) return 'warn'
  return 'ok'
}
function formatAvailabilityLabel(state, available) {
  if (state === 'MODEL_AVAILABILITY_STATE_CONGESTED') return { text: t("拥堵"), cls: 'bad' }
  if (state === 'MODEL_AVAILABILITY_STATE_HIGH_TRAFFIC') return { text: t("高负载"), cls: 'warn' }
  if (available === false) return { text: t("不可用"), cls: 'bad' }
  return { text: t("正常"), cls: 'ok' }
}
function readNormalizedRoleEffort(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const role of BUILTIN_ROLES) {
    const def = DEFAULT_ROLE_EFFORT_UI[role]
    const entry = src[role] && typeof src[role] === 'object' && !Array.isArray(src[role]) ? src[role] : {}
    const mode = (entry.mode === 'auto' || entry.mode === 'fixed') ? entry.mode : def.mode
    let minEffort = ALL_EFFORTS.includes(String(entry.minEffort || '').toLowerCase()) ? String(entry.minEffort).toLowerCase() : ''
    let maxEffort = ALL_EFFORTS.includes(String(entry.maxEffort || '').toLowerCase()) ? String(entry.maxEffort).toLowerCase() : ''
    if (minEffort && maxEffort && ALL_EFFORTS.indexOf(minEffort) > ALL_EFFORTS.indexOf(maxEffort)) {
      maxEffort = minEffort
    }
    out[role] = { mode, minEffort, maxEffort }
  }
  return out
}
function readNormalizedRoleEscalation(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const role of BUILTIN_ROLES) {
    const entry = src[role] && typeof src[role] === 'object' && !Array.isArray(src[role]) ? src[role] : {}
    out[role] = {
      lowModel: typeof entry.lowModel === 'string' ? entry.lowModel.trim() : '',
      highModel: typeof entry.highModel === 'string' ? entry.highModel.trim() : '',
      maxModel: typeof entry.maxModel === 'string' ? entry.maxModel.trim() : '',
    }
  }
  return out
}
function readNormalizedQuotaFallback(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const threshold = typeof src.threshold === 'number' && Number.isFinite(src.threshold) ? src.threshold : 0.2
  let softThreshold = typeof src.softThreshold === 'number' && Number.isFinite(src.softThreshold) ? src.softThreshold : 0.35
  const hardEnabled = src.hardEnabled !== false
  if (hardEnabled && softThreshold > 0 && softThreshold < threshold) softThreshold = threshold
  const act = String(src.softAction || 'downshift_effort').trim().toLowerCase()
  const softAction = ['none', 'downshift_effort', 'use_low_model'].includes(act) ? act : 'downshift_effort'
  const chain = Array.isArray(src.fallbackChain) ? src.fallbackChain.map(s => String(s || '').trim()).filter(Boolean).slice(0, 6) : []
  return {
    enabled: src.enabled !== false,
    softThreshold,
    softAction,
    hardEnabled,
    threshold,
    fallbackModel: String(src.fallbackModel || '').trim(),
    fallbackChain: chain,
    respectRoleEffort: src.respectRoleEffort !== false,
    roleFallbacks: src.roleFallbacks && typeof src.roleFallbacks === 'object' ? src.roleFallbacks : {},
  }
}
// With the hard stage off only true exhaustion still counts as critical.
function effectiveHardThreshold(qf) {
  return qf.hardEnabled ? qf.threshold : 0
}
function readRoleFallback(qf, roleId) {
  const src = Object.hasOwn(qf.roleFallbacks, roleId) ? qf.roleFallbacks[roleId] : null
  return {
    model: String(src?.model || ''),
    effort: {
      mode: ['auto', 'fixed'].includes(src?.effort?.mode) ? src.effort.mode : 'inherit',
      minEffort: String(src?.effort?.minEffort || ''),
      maxEffort: String(src?.effort?.maxEffort || ''),
    },
  }
}
// Pools come first: many models share one pool, so listing each model repeats the same figure.
function buildLowQuotaSummary(nq, qf) {
  if (!qf.enabled || (!qf.hardEnabled && qf.softThreshold <= 0)) return ''
  const limit = Math.max(effectiveHardThreshold(qf), qf.softThreshold)
  const format = list => list
    .sort((a, b) => a.frac - b.frac)
    .map(item => item.name + ' (' + Math.round(item.frac * 100) + '%)')
  const groups = Array.isArray(nq?.groups) ? nq.groups : []
  if (groups.length) {
    return format(groups
      .filter(g => typeof g.effectiveRemaining === 'number' && g.effectiveRemaining <= limit)
      .map(g => ({ name: formatQuotaGroupTitle(g.groupName), frac: g.effectiveRemaining }))).join('、')
  }
  let low = []
  if (Array.isArray(nq?.models) && nq.models.length) {
    low = nq.models
      .filter(m => !m.disabled && m.recommended !== false)
      .map(m => ({ name: m.displayName || m.baseModelId, frac: m.resetPassed ? 1 : m.remainingFraction, blocked: m.available === false }))
      .filter(m => (m.blocked && qf.hardEnabled) || (typeof m.frac === 'number' && m.frac <= limit))
  } else if (Array.isArray(nq?.lowQuotaModels)) {
    low = nq.lowQuotaModels
      .filter(m => !/^tab_|-(?:sonar|tiered|worker-agy|image)$/i.test(String(m.modelId || '')))
      .map(m => ({ name: String(m.modelId || ''), frac: m.remainingFraction }))
  }
  const names = format(low.map(m => ({ name: m.name, frac: Number(m.frac) || 0 })))
  return names.slice(0, 4).join('、') + (names.length > 4 ? ' +' + (names.length - 4) : '')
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
      if (res && res.ok === false && res.error) setHybridNote(t("更新失败：") + res.error)
      await tick(true)
    } catch (e) {
      setHybridNote(t("开关更新失败：") + e.message)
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
      if (res && res.ok === false && res.error) setRoutingNote(t("更新失败：") + res.error, true)
      await tick(true)
    } catch (e) {
      setRoutingNote(t("开关更新失败：") + e.message, true)
    } finally {
      btn.disabled = false
    }
  })
  return btn
}
function makeSwarmQuotaFallbackSwitch(field, title, note, checked, currentQuotaFallback) {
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
        swarmQuotaFallback: {
          ...currentQuotaFallback,
          [field]: !checked,
        },
      })
      if (res && res.ok === false && res.error) setRoutingNote(t("更新失败：") + res.error, true)
      await tick(true)
    } catch (e) {
      setRoutingNote(t("开关更新失败：") + e.message, true)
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
  if (currentVal && !seen.has(currentVal)) opts.push({ value: currentVal, label: currentVal })
  return opts
}
function buildEffortBoundOptions() {
  const opts = [{ value: '', label: t("不限") }]
  for (const eff of ALL_EFFORTS) opts.push({ value: eff, label: formatEffortBadge(eff) })
  return opts
}
function buildQuotaFallbackModelOptions(catalog, gw, currentVal, emptyLabel) {
  const opts = [{ value: '', label: emptyLabel || t("自动选择（最佳健康第三方模型）") }]
  const seen = new Set([''])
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
  }
  if (currentVal && !seen.has(currentVal)) opts.push({ value: currentVal, label: currentVal })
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
  if (currentVal && !seen.has(currentVal)) opts.push({ value: currentVal, label: currentVal })
  return opts
}
function buildSwarmWorkerOptions(catalog, gw, currentVal, roleKind = 'worker', customEmptyLabel = '') {
  const opts = []
  const seen = new Set()
  if (customEmptyLabel) {
    opts.push({ value: '', label: customEmptyLabel })
    seen.add('')
  } else if (roleKind === 'verifier' || roleKind === 'researcher' || roleKind === 'custom') {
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
  if (currentVal && !seen.has(currentVal)) opts.push({ value: currentVal, label: currentVal })
  return opts
}
function captureMenuScroll(root) {
  if (!root || typeof root.querySelector !== 'function') return { menuFor: '', top: 0 }
  const m = root.querySelector('.tier-menu')
  return { menuFor: m?.dataset?.menuFor || '', top: Number(m?.scrollTop || 0) }
}
function restoreMenuScroll(root, saved) {
  if (!root || !saved?.menuFor || !saved.top || typeof root.querySelector !== 'function') return
  const m = root.querySelector('.tier-menu')
  if (m && m.dataset?.menuFor === saved.menuFor) m.scrollTop = saved.top
}
function captureScrollTop(root, selector) {
  if (!root || typeof root.querySelector !== 'function') return 0
  return Number(root.querySelector(selector)?.scrollTop || 0)
}
function restoreScrollTop(root, selector, top) {
  if (!top || !root || typeof root.querySelector !== 'function') return
  const node = root.querySelector(selector)
  if (node) node.scrollTop = top
}
async function triggerHotRefresh(btn, targetNoteFn) {
  if (btn) btn.disabled = true
  targetNoteFn(t("刷新中…"))
  try {
    const res = await postApi('/api/hybrid/refresh-models', {})
    targetNoteFn(res?.nativeRefresh?.refreshed
      ? t("已热刷新原生模型列表")
      : t("网关目录已重载（未检测到可刷新的 AGY 窗口）"))
    await tick(true)
  } catch (e) {
    targetNoteFn(t("刷新失败：") + e.message)
  } finally {
    if (btn) btn.disabled = false
  }
}

function formatQuotaGroupTitle(rawName) {
  const s = String(rawName || '').trim()
  if (/^gemini\\s+models$/i.test(s)) return t("Gemini 模型")
  if (/claude\\s+and\\s+gpt\\s+models/i.test(s)) return t("Claude 和 GPT 模型")
  return s || t("原生模型额度")
}
function formatQuotaWindowLabel(b) {
  const w = String(b?.window || '').trim().toLowerCase()
  const bid = String(b?.bucketId || '').trim().toLowerCase()
  const dname = String(b?.displayName || '').trim()
  if (w === 'weekly' || /weekly/.test(bid) || /weekly/i.test(dname)) return t("周限额")
  if (w === '5h' || /5h/.test(bid) || /five\\s*hour|5h/i.test(dname)) return t("5 小时限额")
  return dname || b?.bucketId || ''
}
function formatBindingWindowShort(win) {
  const s = String(win || '').trim().toLowerCase()
  if (s === 'weekly' || /week/.test(s)) return t("周限额")
  if (s === '5h' || /5h|five/.test(s)) return t("5 小时限额")
  return ''
}
function appendQuotaThresholdTicks(bar, qf) {
  if (!qf.enabled) return
  const hardPct = Math.round(qf.threshold * 100)
  const softPct = Math.round(qf.softThreshold * 100)
  if (qf.hardEnabled && qf.threshold > 0 && qf.threshold < 1) {
    const hardTick = el('span', 'quota-tick hard')
    hardTick.style.left = hardPct + '%'
    hardTick.title = t("硬阈值 {0}%", hardPct)
    bar.appendChild(hardTick)
  }
  if (qf.softThreshold > effectiveHardThreshold(qf) && qf.softThreshold < 1) {
    const softTick = el('span', 'quota-tick soft')
    softTick.style.left = softPct + '%'
    softTick.title = t("软阈值 {0}%", softPct)
    bar.appendChild(softTick)
  }
}
function getSupplierQuotaEntry(providerId) {
  const entry = lastSupplierQuotas?.providers?.[providerId]
  return entry && entry.supported === true ? entry : null
}
function isSupplierQuotaStale(entry) {
  const at = Number(entry?.fetchedAt) || 0
  return !at || Date.now() - at > 6 * 60 * 1000
}
function toPercent(frac) {
  return typeof frac === 'number' && Number.isFinite(frac) ? Math.round(Math.min(1, Math.max(0, frac)) * 100) : null
}
function supplierQuotaSeverity(frac, hasCredits, exhausted, qf) {
  if (exhausted) return 'bad'
  const sev = quotaSeverity(frac, true, effectiveHardThreshold(qf), qf.softThreshold)
  return hasCredits && sev === 'bad' ? 'warn' : sev
}
function formatSupplierWindowLabel(name) {
  return String(name || '').split('·').map(raw => {
    const part = raw.trim()
    const m = /^(\\d+)\\s*(hours?|days?)$/i.exec(part)
    if (m) return /^h/i.test(m[2]) ? t("{0} 小时", m[1]) : t("{0} 天", m[1])
    if (/^month(?:ly)?$/i.test(part)) return t("月度")
    return part
  }).filter(Boolean).join(' · ')
}
function resolveSupplierModel(modelVal, catalog = lastCatalogData, gw = lastHybridData?.gatewayStatus) {
  const val = String(modelVal || '').trim()
  if (!val) return null
  const hashIdx = val.indexOf('#')
  const withoutHash = hashIdx > 0 ? val.slice(0, hashIdx) : val
  const entries = Array.isArray(gw?.entries) ? gw.entries : []
  const providers = Array.isArray(catalog) ? catalog : []

  const slot = entries.find(e =>
    e.modelId === val || e.baseModelId === val || e.ref === val
    || e.modelId === withoutHash || e.baseModelId === withoutHash || e.ref === withoutHash
  )
  if (slot?.providerId && slot.model) return { providerId: slot.providerId, model: slot.model }

  if (withoutHash.includes('::')) {
    const idx = withoutHash.indexOf('::')
    const pid = withoutHash.slice(0, idx)
    const rawMod = withoutHash.slice(idx + 2)
    const strippedMod = rawMod.replace(EFFORT_SUFFIX_RE, '')
    const prov = providers.find(p => p && p.id && String(p.id).toLowerCase() === pid.toLowerCase()) || null
    if (prov && Array.isArray(prov.models)) {
      const exact = prov.models.find(m => m === rawMod)
        || prov.models.find(m => String(m).toLowerCase() === rawMod.toLowerCase())
      if (exact) return { providerId: prov.id, model: exact }
      if (strippedMod && strippedMod !== rawMod) {
        const strippedHit = prov.models.find(m => m === strippedMod)
          || prov.models.find(m => String(m).toLowerCase() === strippedMod.toLowerCase())
        if (strippedHit) return { providerId: prov.id, model: strippedHit }
      }
    }
    const slotByProv = entries.find(e =>
      e.providerId && String(e.providerId).toLowerCase() === pid.toLowerCase()
      && (e.model === rawMod || (strippedMod && e.model === strippedMod))
    )
    if (slotByProv?.providerId && slotByProv.model) {
      return { providerId: slotByProv.providerId, model: slotByProv.model }
    }
    return { providerId: prov?.id || pid, model: rawMod }
  }

  const base = withoutHash.replace(EFFORT_SUFFIX_RE, '')
  const withoutHashLower = withoutHash.toLowerCase()
  const baseLower = base.toLowerCase()
  for (const p of providers) {
    if (!p || !p.id || !Array.isArray(p.models)) continue
    const suffix = '--' + String(p.id).toLowerCase()
    for (const [cand, candLower] of [[withoutHash, withoutHashLower], [base, baseLower]]) {
      if (!candLower.endsWith(suffix) || cand.length <= suffix.length) continue
      const prefix = cand.slice(0, cand.length - suffix.length)
      const prefixLower = prefix.toLowerCase()
      const hit = p.models.find(m => m === prefix)
        || p.models.find(m => String(m).toLowerCase() === prefixLower)
      if (hit) return { providerId: p.id, model: hit, disambiguated: true }
    }
  }

  for (const p of providers) {
    if (!p || !p.id || !Array.isArray(p.models)) continue
    const model = p.models.find(m => m === withoutHash || m === base)
      || p.models.find(m => {
        const ml = String(m).toLowerCase()
        return ml === withoutHashLower || ml === baseLower
      })
    if (model) return { providerId: p.id, model }
  }
  return null
}
function lookupSupplierQuotaForModel(modelVal) {
  const ref = resolveSupplierModel(modelVal)
  const entry = ref ? getSupplierQuotaEntry(ref.providerId) : null
  if (!entry || isSupplierQuotaStale(entry)) return null
  return entry.byModel?.[ref.model] || entry.byModel?.[ref.model.replace(EFFORT_SUFFIX_RE, '')] || null
}
const LAYOUT_STORAGE_KEY = 'agy_supplier_console_layout_v1'
const BENTO_COL_PRESETS = [4, 6, 8, 12]
const BENTO_MIN_COLS = { gateway: 12, roles: 8, health: 6 }
const BENTO_SCROLLABLE_CARDS = new Set(['health', 'roles', 'routing-log'])
function minBentoColsFor(cardId) {
  return BENTO_MIN_COLS[cardId] || 4
}
function bentoAllowedPresets(cardId, isMd) {
  const minC = minBentoColsFor(cardId)
  if (isMd) return snapBentoCols(minC, true) >= 12 ? [12] : [minC, 12]
  const seen = new Set()
  const out = []
  for (const p of BENTO_COL_PRESETS) {
    if (p < minC) continue
    const s = snapBentoCols(p, false)
    if (seen.has(s)) continue
    seen.add(s)
    out.push(p)
  }
  return out
}
const BENTO_ROW_UNIT = 8
const BENTO_ROW_GAP = 12
let bentoDragState = null
let bentoResizing = false
let endBentoResize = null
let bentoForceTickPending = false
let bentoMasonryFrame = 0
const bentoPackedRows = { overview: null, routing: null }
const bentoObservedCards = new WeakSet()
const bentoResizeObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(() => scheduleBentoMasonry()) : null
// Class edits work on tokens, not regexes: this script lives in a template literal, where an
// unescaped regex word boundary is served as a backspace character and silently never matches.
function dropClasses(node, ...names) {
  const cur = String(node.className || '')
  const next = cur.split(' ').filter(c => c && !names.includes(c)).join(' ')
  if (next !== cur) node.className = next
}
function addClass(node, name) {
  const cur = String(node.className || '')
  if (!cur.split(' ').includes(name)) node.className = (cur + ' ' + name).trim()
}
function observeBentoCard(card) {
  if (!bentoResizeObserver || !card || bentoObservedCards.has(card)) return
  bentoObservedCards.add(card)
  bentoResizeObserver.observe(card)
}
function snapBentoCols(n, md) {
  if (md) return n >= 8 ? 12 : 6
  return n >= 10 ? 12 : n >= 8 ? 8 : n >= 5 ? 6 : 4
}
// Returns rows of { i, span }; every row's spans add up to exactly 12
function packBentoRows(cols) {
  const rows = []
  let row = []
  let sum = 0
  cols.forEach((c, i) => {
    if (sum + c > 12) { rows.push(row); row = []; sum = 0 }
    row.push(i)
    sum += c
  })
  if (row.length) rows.push(row)
  // 3 + 1 reads as an orphan: rebalance to 2 + 2
  for (let k = 1; k < rows.length; k++) {
    if (rows[k].length === 1 && cols[rows[k][0]] < 12 && rows[k - 1].length === 3) rows[k].unshift(rows[k - 1].pop())
  }
  return rows.map(r => {
    const full = r.reduce((s, i) => s + cols[i], 0) === 12
    return r.map(i => ({ i, span: full ? cols[i] : 12 / r.length }))
  })
}
function isQuotaCardId(id) {
  const s = String(id || '')
  return s === 'native-quota' || s.startsWith('native-') || s.startsWith('sq:')
}
function collectBentoSections(tab) {
  if (tab !== 'overview') return []
  const out = []
  for (const id of ['quotaSec', 'quotaExtrasBox']) {
    const node = document.getElementById(id)
    if (node) out.push(node)
  }
  return out
}
function syncBentoMasonry(tab) {
  const cards = collectBentoCards(tab).filter(c => c.style)
  const sections = collectBentoSections(tab).filter(s => s.style)
  const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 0
  if (vw && vw < 640) {
    for (const card of cards) {
      if (card.style.gridRowEnd) card.style.gridRowEnd = ''
      if (card.style.minHeight) card.style.minHeight = ''
      if (!BENTO_SCROLLABLE_CARDS.has(card.dataset?.cardId || '') && card.style.height) card.style.height = ''
    }
    for (const sec of sections) {
      if (sec.style.gridRowEnd) sec.style.gridRowEnd = ''
    }
    return
  }
  // Clear row-equalization min-height (and non-scrollable saved height) before measuring natural heights
  const savedNonScrollHeight = new Map()
  for (const card of cards) {
    if (card.style.minHeight) card.style.minHeight = ''
    if (!BENTO_SCROLLABLE_CARDS.has(card.dataset?.cardId || '') && card.style.height) {
      savedNonScrollHeight.set(card, card.style.height)
      card.style.height = ''
    }
  }
  // Read every height before writing any span, so the pass costs at most one reflow
  const cardHeights = new Map()
  for (const card of cards) {
    const h = Math.ceil(card.offsetHeight || card.getBoundingClientRect?.().height || 0)
    cardHeights.set(card, h)
    if (!(h > 0) && savedNonScrollHeight.has(card)) {
      card.style.height = savedNonScrollHeight.get(card)
    }
  }
  const secHeights = sections.map(s => (s.hidden ? 0 : Math.ceil(s.offsetHeight || s.getBoundingClientRect?.().height || 0)))
  const isMd = Boolean(vw && vw >= 640 && vw < 920)
  const packed = bentoPackedRows[tab]?.[isMd ? 'md' : 'desk']
  const rows = (Array.isArray(packed) && packed.length) ? packed : cards.map(c => [c])
  const seen = new Set()
  const applyRow = row => {
    let rowMax = 0
    for (const card of row) {
      if (!card?.style) continue
      seen.add(card)
      const h = cardHeights.get(card) || 0
      if (!(h > 0)) continue
      const floor = Number(card.dataset?.minCustomHeight || 0)
      const eff = floor > 0 ? Math.max(h, floor) : h
      if (eff > rowMax) rowMax = eff
    }
    if (!(rowMax > 0)) return
    const span = Math.max(1, Math.ceil((rowMax + BENTO_ROW_GAP) / BENTO_ROW_UNIT))
    const pxH = span * BENTO_ROW_UNIT - BENTO_ROW_GAP
    const rowEnd = 'span ' + span
    for (const card of row) {
      if (!card?.style) continue
      const h = cardHeights.get(card) || 0
      if (!(h > 0)) continue
      const nextMinH = pxH > h ? (pxH + 'px') : ''
      if (card.style.minHeight !== nextMinH) card.style.minHeight = nextMinH
      if (card.style.gridRowEnd !== rowEnd) card.style.gridRowEnd = rowEnd
    }
  }
  for (const row of rows) applyRow(row)
  for (const card of cards) {
    if (!seen.has(card)) applyRow([card])
  }
  sections.forEach((sec, i) => {
    const h = secHeights[i]
    if (!(h > 0)) return
    const rowEnd = 'span ' + Math.max(1, Math.ceil((h + BENTO_ROW_GAP) / BENTO_ROW_UNIT))
    if (sec.style.gridRowEnd !== rowEnd) sec.style.gridRowEnd = rowEnd
  })
}
function scheduleBentoMasonry() {
  const run = () => {
    bentoMasonryFrame = 0
    syncBentoMasonry('overview')
    syncBentoMasonry('routing')
  }
  if (typeof requestAnimationFrame !== 'function') return run()
  if (!bentoMasonryFrame) bentoMasonryFrame = requestAnimationFrame(run)
}
function clearBentoDragState() {
  bentoDragState = null
  const cards = typeof document.querySelectorAll === 'function'
    ? document.querySelectorAll('.bento-card.dragging, .bento-card.drag-over')
    : [...collectBentoCards('overview'), ...collectBentoCards('routing')]
  for (const card of [...cards]) dropClasses(card, 'dragging', 'drag-over')
}
function markBentoDropTarget(tab, target) {
  for (const card of collectBentoCards(tab)) {
    if (card !== target) dropClasses(card, 'drag-over')
  }
  if (target) addClass(target, 'drag-over')
}
function findNearestBentoCard(tab, x, y, excludeId) {
  let best = null
  let bestDist = Infinity
  for (const card of collectBentoCards(tab)) {
    if (card.dataset?.cardId === excludeId || typeof card.getBoundingClientRect !== 'function') continue
    const r = card.getBoundingClientRect()
    if (!r.width || !r.height) continue
    const dx = Math.max(r.left - x, 0, x - r.right)
    const dy = Math.max(r.top - y, 0, y - r.bottom)
    const dist = dx * dx + dy * dy
    if (dist < bestDist) {
      bestDist = dist
      best = { card, place: y > r.bottom || (y >= r.top && x > r.right) ? 'after' : 'before' }
    }
  }
  return best
}
function normalizeBentoCols(raw, fallback = 4) {
  if (raw === 'full') return 12
  if (raw === '2' || raw === 2) return 8
  if (raw === '1' || raw === 1) return 4
  const n = Number(raw)
  if (Number.isFinite(n) && n >= 3 && n <= 12) return Math.round(n)
  return fallback
}
function normalizeBentoHeight(raw) {
  const n = Number(raw)
  if (Number.isFinite(n) && n >= 130 && n <= 1000) return Math.round(n)
  return null
}
function normalizeBentoTabState(raw) {
  const order = Array.isArray(raw?.order) ? raw.order.map(String) : []
  const cols = {}
  const heights = {}
  if (raw?.spans && typeof raw.spans === 'object') {
    for (const [k, v] of Object.entries(raw.spans)) cols[k] = normalizeBentoCols(v, 4)
  }
  if (raw?.cols && typeof raw.cols === 'object') {
    for (const [k, v] of Object.entries(raw.cols)) {
      const n = normalizeBentoCols(v, 0)
      if (n >= 3 && n <= 12) cols[k] = n
    }
  }
  if (raw?.heights && typeof raw.heights === 'object') {
    for (const [k, v] of Object.entries(raw.heights)) {
      const h = normalizeBentoHeight(v)
      if (h !== null) heights[k] = h
    }
  }
  return { order, cols, heights }
}
function readBentoLayoutState() {
  try {
    if (typeof localStorage === 'undefined' || !localStorage) {
      return { overview: { order: [], cols: {}, heights: {} }, routing: { order: [], cols: {}, heights: {} } }
    }
    const raw = localStorage.getItem(LAYOUT_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : null
    return {
      overview: normalizeBentoTabState(parsed?.overview),
      routing: normalizeBentoTabState(parsed?.routing),
    }
  } catch {
    return { overview: { order: [], cols: {}, heights: {} }, routing: { order: [], cols: {}, heights: {} } }
  }
}
let bentoLayout = readBentoLayoutState()
let bentoLayoutHydrated = false
let bentoLayoutRev = 0
let bentoLayoutSavedRev = 0
let bentoLayoutPushing = false
function cacheBentoLayout() {
  try {
    if (typeof localStorage !== 'undefined' && localStorage) {
      localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify(bentoLayout))
    }
  } catch {}
}
function saveBentoLayout() {
  cacheBentoLayout()
  bentoLayoutRev++
  void pushBentoLayout()
}
// One request at a time, always ending on the newest revision, so rapid changes cannot land out
// of order. A failed request leaves the revision unsaved and the next poll retries it.
async function pushBentoLayout() {
  if (bentoLayoutPushing) return
  bentoLayoutPushing = true
  try {
    while (bentoLayoutSavedRev !== bentoLayoutRev) {
      const rev = bentoLayoutRev
      await postApi('/api/console/layout', bentoLayout)
      bentoLayoutSavedRev = rev
    }
  } catch {
  } finally {
    bentoLayoutPushing = false
  }
}
function hasCustomBentoLayout(layout) {
  return ['overview', 'routing'].some(tab => {
    const s = layout?.[tab]
    return Boolean(s && (s.order.length || Object.keys(s.cols).length || Object.keys(s.heights).length))
  })
}
// The saved layout is adopted once per page load. After that this page is the source of truth, so
// a status response that was already in flight can never undo a newer drag.
function hydrateBentoLayout(raw) {
  if (bentoLayoutHydrated) {
    if (bentoLayoutSavedRev !== bentoLayoutRev) void pushBentoLayout()
    return
  }
  if (!raw) return
  bentoLayoutHydrated = true
  if (bentoLayoutRev > 0) return
  const saved = { overview: normalizeBentoTabState(raw.overview), routing: normalizeBentoTabState(raw.routing) }
  if (hasCustomBentoLayout(saved)) {
    bentoLayout = saved
    cacheBentoLayout()
    applyBentoLayout('overview')
    applyBentoLayout('routing')
  } else if (hasCustomBentoLayout(bentoLayout)) {
    saveBentoLayout()
  }
}
function getBentoGrid(tab) {
  return document.getElementById(tab === 'routing' ? 'routingGrid' : 'overviewGrid')
}
function collectBentoCards(tab) {
  const grid = getBentoGrid(tab)
  if (!grid) return []
  if (typeof grid.querySelectorAll === 'function') {
    const found = grid.querySelectorAll('.bento-card')
    if (found && found.length) return [...found]
  }
  const out = []
  const walk = node => {
    for (const ch of (node?.children || [])) {
      if (ch.dataset?.cardId) out.push(ch)
      else if (ch.className === 'quota-contents' || ch.id === 'quotaBox') walk(ch)
    }
  }
  walk(grid)
  if (tab === 'overview') {
    const qBox = document.getElementById('quotaBox')
    if (qBox) walk(qBox)
  }
  return out
}
function setStyleVar(style, prop, val) {
  if (!style) return
  if (typeof style.setProperty === 'function') style.setProperty(prop, String(val))
  else style[prop] = String(val)
}
function applyBentoLayout(tab, liveColsOverride = null) {
  const state = bentoLayout[tab] || { order: [], cols: {}, heights: {} }
  const cards = collectBentoCards(tab)
  if (!cards.length) return
  const orderMap = new Map(state.order.map((id, i) => [id, i]))
  const baseIdx = state.order.length + 1
  const items = cards.map((card, domIdx) => {
    const id = card.dataset?.cardId || ''
    const defaultCols = normalizeBentoCols(card.dataset?.defaultCols || card.dataset?.defaultSpan, 4)
    const rawCol = liveColsOverride && Object.hasOwn(liveColsOverride, id) ? liveColsOverride[id] : state.cols?.[id]
    const effCols = normalizeBentoCols(rawCol, defaultCols)
    const effColsMd = Math.min(6, Math.max(3, Math.round(effCols / 2)))
    const effHeight = normalizeBentoHeight(state.heights?.[id])
    const sortRank = orderMap.has(id) ? orderMap.get(id) : (baseIdx + domIdx)
    return { card, id, effCols, effColsMd, effHeight, sortRank, domIdx }
  })
  items.sort((a, b) => (a.sortRank - b.sortRank) || (a.domIdx - b.domIdx))

  const segments = []
  if (tab === 'overview') {
    let firstQ = -1
    let lastQ = -1
    items.forEach((it, idx) => {
      if (isQuotaCardId(it.id)) {
        if (firstQ === -1) firstQ = idx
        lastQ = idx
      }
    })
    const quotaSec = document.getElementById('quotaSec')
    const quotaExtras = document.getElementById('quotaExtrasBox')
    observeBentoCard(quotaSec)
    observeBentoCard(quotaExtras)
    if (quotaSec?.style) quotaSec.style.order = String(firstQ !== -1 ? (firstQ * 10 - 5) : (items.length * 10 + 5))
    if (quotaExtras?.style) quotaExtras.style.order = String(lastQ !== -1 ? (lastQ * 10 + 5) : (items.length * 10 + 10))
    if (firstQ !== -1) {
      if (firstQ > 0) segments.push(items.slice(0, firstQ))
      segments.push(items.slice(firstQ, lastQ + 1))
      if (lastQ + 1 < items.length) segments.push(items.slice(lastQ + 1))
    } else {
      segments.push(items)
    }
  } else {
    segments.push(items)
  }

  const deskCardRows = []
  const mdCardRows = []
  for (const seg of segments) {
    const deskRows = packBentoRows(seg.map(it => snapBentoCols(Math.max(it.effCols, minBentoColsFor(it.id)), false)))
    const mdRows = packBentoRows(seg.map(it => snapBentoCols(Math.max(it.effCols, minBentoColsFor(it.id)), true)))
    for (const it of seg) it.segLen = seg.length
    for (const r of deskRows) {
      deskCardRows.push(r.map(({ i }) => seg[i].card))
      for (const { i, span } of r) seg[i].fillDesk = span
    }
    for (const r of mdRows) {
      mdCardRows.push(r.map(({ i }) => seg[i].card))
      for (const { i, span } of r) seg[i].fillMd = Math.max(3, Math.min(6, Math.round(span / 2)))
    }
  }
  bentoPackedRows[tab] = { desk: deskCardRows, md: mdCardRows }
  const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 0
  const isMd = Boolean(vw && vw >= 640 && vw < 920)

  items.forEach((it, idx) => {
    const { card, id, effCols, effColsMd, effHeight, fillDesk, fillMd, segLen } = it
    const isScrollable = BENTO_SCROLLABLE_CARDS.has(id)
    dropClasses(card, 'span-2', 'span-full')
    if (!bentoDragState) dropClasses(card, 'dragging', 'drag-over')
    if (!bentoResizing) dropClasses(card, 'resizing')
    if (effHeight !== null) addClass(card, 'has-custom-height')
    else dropClasses(card, 'has-custom-height')
    if (effHeight !== null && isScrollable) addClass(card, 'is-scrollable')
    else dropClasses(card, 'is-scrollable')
    if (card.dataset) {
      if (effHeight !== null && !isScrollable) card.dataset.minCustomHeight = String(effHeight)
      else delete card.dataset.minCustomHeight
      card.dataset.fillDesk = String(fillDesk || 12)
      card.dataset.fillMd = String(fillMd || 6)
      card.dataset.segLen = String(segLen || 1)
    }
    observeBentoCard(card)
    if (card.style) {
      setStyleVar(card.style, '--bento-cols', effCols)
      setStyleVar(card.style, '--bento-cols-md', effColsMd)
      setStyleVar(card.style, '--bento-fill', fillDesk || 12)
      setStyleVar(card.style, '--bento-fill-md', fillMd || 6)
      card.style.height = effHeight !== null ? (effHeight + 'px') : ''
      card.style.order = String(idx * 10)
    }
    const spanBtn = typeof card.querySelector === 'function' ? card.querySelector('.bento-span-btn') : null
    if (spanBtn) {
      const allowed = bentoAllowedPresets(id, isMd)
      spanBtn.hidden = (segLen || 1) <= 1 || allowed.length <= 1
      const activeFill = isMd ? ((fillMd || 6) * 2) : (fillDesk || effCols)
      spanBtn.textContent = activeFill >= 8 ? '⤡' : '⤢'
      spanBtn.title = t("切换卡片宽度 ({0}/12)", activeFill)
    }
  })
  syncBentoMasonry(tab)
  scheduleBentoMasonry()
}
function syncBentoSpanButtons(tab) {
  const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 0
  const isMd = Boolean(vw && vw >= 640 && vw < 920)
  for (const card of collectBentoCards(tab)) {
    const spanBtn = typeof card.querySelector === 'function' ? card.querySelector('.bento-span-btn') : null
    if (!spanBtn) continue
    const id = card.dataset?.cardId || ''
    const segLen = Number(card.dataset?.segLen || 1)
    const allowed = bentoAllowedPresets(id, isMd)
    spanBtn.hidden = segLen <= 1 || allowed.length <= 1
    const fillDesk = Number(card.dataset?.fillDesk || 12)
    const fillMd = Number(card.dataset?.fillMd || 6)
    const activeFill = isMd ? (fillMd * 2) : fillDesk
    spanBtn.textContent = activeFill >= 8 ? '⤡' : '⤢'
    spanBtn.title = t("切换卡片宽度 ({0}/12)", activeFill)
  }
}
function toggleBentoSpan(tab, cardId, defaultCols) {
  if (!bentoLayout[tab]) bentoLayout[tab] = { order: [], cols: {}, heights: {} }
  const def = normalizeBentoCols(defaultCols, 4)
  const cur = normalizeBentoCols(bentoLayout[tab].cols?.[cardId], def)
  const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 0
  const isMd = Boolean(vw && vw >= 640 && vw < 920)
  const presets = bentoAllowedPresets(cardId, isMd)
  const curSnap = snapBentoCols(Math.max(cur, minBentoColsFor(cardId)), isMd)
  const next = presets.find(p => snapBentoCols(p, isMd) > curSnap) || presets[0] || def
  bentoLayout[tab].cols[cardId] = next
  saveBentoLayout()
  applyBentoLayout(tab)
}
function reorderBentoCard(tab, fromId, toId, place = '') {
  if (!fromId || !toId || fromId === toId) return
  const cards = collectBentoCards(tab)
  const existing = cards.map(c => c.dataset?.cardId).filter(Boolean)
  if (!bentoLayout[tab]) bentoLayout[tab] = { order: [], cols: {}, heights: {} }
  const order = [...bentoLayout[tab].order]
  for (const id of existing) {
    if (!order.includes(id)) order.push(id)
  }
  const fromIdx = order.indexOf(fromId)
  const toIdx = order.indexOf(toId)
  if (fromIdx === -1 || toIdx === -1) return
  order.splice(fromIdx, 1)
  // Card-on-card drops take over the target's slot; gap drops say which side of the target they mean
  order.splice(place ? order.indexOf(toId) + (place === 'after' ? 1 : 0) : toIdx, 0, fromId)
  bentoLayout[tab].order = order
  saveBentoLayout()
  applyBentoLayout(tab)
}
function resetBentoLayout(tab) {
  bentoLayout[tab] = { order: [], cols: {}, heights: {} }
  saveBentoLayout()
  applyBentoLayout(tab)
}
function resetBentoCardSize(tab, cardId) {
  if (!bentoLayout[tab]) return
  delete bentoLayout[tab].cols[cardId]
  delete bentoLayout[tab].heights[cardId]
  saveBentoLayout()
  applyBentoLayout(tab)
}
function ensureBentoChrome(cardEl, tab, cardId, defaultCols) {
  if (!cardEl) return
  observeBentoCard(cardEl)
  const defCols = normalizeBentoCols(defaultCols, 4)
  const head = typeof cardEl.querySelector === 'function' ? (cardEl.querySelector('.head') || cardEl.querySelector('.classifier-head')) : null
  if (head) {
    const existingGrip = typeof head.querySelector === 'function' ? head.querySelector('.bento-grip') : null
    if (!existingGrip) {
      const grip = el('span', 'bento-grip', '⋮⋮')
      grip.title = t("拖拽调整卡片顺序")
      if (typeof head.prepend === 'function') head.prepend(grip)
      else head.appendChild(grip)
    }
    const existingSpan = typeof head.querySelector === 'function' ? head.querySelector('.bento-span-btn') : null
    if (!existingSpan) {
      const spanBtn = el('button', 'bento-span-btn', defCols >= 8 ? '⤡' : '⤢')
      spanBtn.type = 'button'
      spanBtn.dataset.spanFor = cardId
      spanBtn.title = t("切换卡片宽度 ({0}/12)", defCols)
      spanBtn.addEventListener('click', e => {
        e.stopPropagation?.()
        toggleBentoSpan(tab, cardId, defCols)
      })
      const rightBtns = typeof head.querySelector === 'function' ? head.querySelector('.btns') : null
      if (rightBtns) rightBtns.appendChild(spanBtn)
      else head.appendChild(spanBtn)
    } else if (existingSpan.dataset?.spanWired !== '1') {
      if (!existingSpan.dataset) existingSpan.dataset = {}
      existingSpan.dataset.spanWired = '1'
      existingSpan.addEventListener('click', e => {
        e.stopPropagation?.()
        toggleBentoSpan(tab, cardId, defCols)
      })
    }
  }
  const existingHandle = typeof cardEl.querySelector === 'function' ? cardEl.querySelector('.bento-resize-handle') : null
  if (!existingHandle) {
    const handle = el('div', 'bento-resize-handle')
    handle.title = t("拖拽调整卡片宽高（双击还原）")
    const onDown = e => {
      e.preventDefault?.()
      e.stopPropagation?.()
      endBentoResize?.()
      bentoResizing = true
      cardEl.draggable = false
      addClass(cardEl, 'resizing')
      const grid = getBentoGrid(tab)
      const gridRect = grid?.getBoundingClientRect ? grid.getBoundingClientRect() : { width: 960 }
      const cardRect = cardEl.getBoundingClientRect ? cardEl.getBoundingClientRect() : { width: 320, height: 220 }
      // Same breakpoints as the CSS media queries, which look at the viewport and not the grid
      const viewportWidth = (typeof window !== 'undefined' && window.innerWidth) || gridRect.width
      const gridCols = viewportWidth < 640 ? 1 : (viewportWidth < 920 ? 6 : 12)
      const colUnit = Math.max(40, (gridRect.width + 12) / gridCols)
      const startX = e.clientX || 0
      const startY = e.clientY || 0
      let nextCols = normalizeBentoCols(bentoLayout[tab]?.cols?.[cardId], defCols)
      let nextHeight = normalizeBentoHeight(bentoLayout[tab]?.heights?.[cardId])
      let movedW = false
      let movedH = false
      const isScrollable = BENTO_SCROLLABLE_CARDS.has(cardId)
      const readDispCols = () => {
        if (gridCols === 1) return 12
        const fromDs = gridCols === 6
          ? (Number(cardEl.dataset?.fillMd) * 2)
          : Number(cardEl.dataset?.fillDesk)
        return Number.isFinite(fromDs) && fromDs > 0
          ? fromDs
          : snapBentoCols(Math.max(nextCols, minBentoColsFor(cardId)), gridCols === 6)
      }
      const hud = el('div', 'bento-resize-hud', t("{0}/12 列", readDispCols()))
      cardEl.appendChild(hud)
      const onMove = ev => {
        const dx = (ev.clientX || 0) - startX
        const dy = (ev.clientY || 0) - startY
        if (Math.abs(dx) >= 12 && gridCols >= 6) {
          movedW = true
          const rawCols = Math.round((cardRect.width + dx + 12) / colUnit)
          nextCols = Math.max(3, Math.min(12, gridCols === 6 ? rawCols * 2 : rawCols))
          applyBentoLayout(tab, { [cardId]: nextCols })
        }
        if (Math.abs(dy) >= 8) {
          movedH = true
          nextHeight = Math.max(130, Math.min(1000, Math.round((cardRect.height + dy) / 10) * 10))
          if (isScrollable) {
            if (cardEl.style) cardEl.style.height = nextHeight + 'px'
            addClass(cardEl, 'has-custom-height')
            addClass(cardEl, 'is-scrollable')
          } else {
            if (cardEl.dataset) cardEl.dataset.minCustomHeight = String(nextHeight)
            addClass(cardEl, 'has-custom-height')
          }
        }
        scheduleBentoMasonry()
        const dispCols = readDispCols()
        hud.textContent = movedH && nextHeight !== null ? t("{0}/12 列 · {1}px", dispCols, nextHeight) : t("{0}/12 列", dispCols)
      }
      const onUp = () => {
        document.removeEventListener('pointermove', onMove)
        document.removeEventListener('mousemove', onMove)
        document.removeEventListener('pointerup', onUp)
        document.removeEventListener('mouseup', onUp)
        document.removeEventListener('pointercancel', onUp)
        endBentoResize = null
        bentoResizing = false
        hud.remove?.()
        dropClasses(cardEl, 'resizing')
        cardEl.draggable = true
        if (!bentoLayout[tab]) bentoLayout[tab] = { order: [], cols: {}, heights: {} }
        if (movedW) bentoLayout[tab].cols[cardId] = nextCols
        if (movedH && nextHeight !== null) bentoLayout[tab].heights[cardId] = nextHeight
        if (movedW || movedH) {
          saveBentoLayout()
          applyBentoLayout(tab)
        }
      }
      endBentoResize = onUp
      document.addEventListener('pointercancel', onUp)
      document.addEventListener('pointermove', onMove)
      document.addEventListener('mousemove', onMove)
      document.addEventListener('pointerup', onUp)
      document.addEventListener('mouseup', onUp)
    }
    handle.addEventListener('pointerdown', onDown)
    handle.addEventListener('dblclick', e => {
      e.preventDefault?.()
      e.stopPropagation?.()
      resetBentoCardSize(tab, cardId)
    })
    cardEl.appendChild(handle)
  }
}
function wireBentoCard(cardEl, tab, cardId, defaultCols) {
  if (!cardEl) return
  if (!cardEl.dataset) cardEl.dataset = {}
  const defCols = normalizeBentoCols(defaultCols, 4)
  cardEl.dataset.cardId = cardId
  cardEl.dataset.defaultCols = String(defCols)
  cardEl.draggable = true
  ensureBentoChrome(cardEl, tab, cardId, defCols)
  if (cardEl.dataset.bentoWired === '1') return
  cardEl.dataset.bentoWired = '1'
  cardEl.addEventListener('dragstart', e => {
    const targetTag = String(e.target?.tagName || '').toLowerCase()
    if (['input', 'textarea', 'button', 'select', 'code'].includes(targetTag)) {
      e.preventDefault?.()
      return
    }
    bentoDragState = { tab, cardId }
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move'
      try { e.dataTransfer.setData('text/plain', cardId) } catch {}
    }
    addClass(cardEl, 'dragging')
  })
  cardEl.addEventListener('dragover', e => {
    if (!bentoDragState || bentoDragState.tab !== tab || bentoDragState.cardId === cardId) return
    e.preventDefault?.()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    markBentoDropTarget(tab, cardEl)
  })
  cardEl.addEventListener('dragleave', () => dropClasses(cardEl, 'drag-over'))
  cardEl.addEventListener('drop', e => {
    e.preventDefault?.()
    const fromId = bentoDragState?.cardId || ''
    if (bentoDragState?.tab === tab && fromId && fromId !== cardId) {
      reorderBentoCard(tab, fromId, cardId)
    }
    // The browser may never send dragend once the drop has moved the source card
    clearBentoDragState()
  })
  cardEl.addEventListener('dragend', clearBentoDragState)
}
function wireBentoGrid(tab) {
  const grid = getBentoGrid(tab)
  if (!grid) return
  if (typeof MutationObserver === 'function' && !grid.dataset?.bentoMutObserved) {
    if (grid.dataset) grid.dataset.bentoMutObserved = '1'
    try {
      const mo = new MutationObserver(() => scheduleBentoMasonry())
      mo.observe(grid, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] })
    } catch {}
  }
  const overCard = e => Boolean(e.target?.closest?.('.bento-card'))
  grid.addEventListener('dragover', e => {
    if (bentoDragState?.tab !== tab || overCard(e)) return
    e.preventDefault?.()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
    markBentoDropTarget(tab, findNearestBentoCard(tab, e.clientX, e.clientY, bentoDragState.cardId)?.card)
  })
  grid.addEventListener('dragleave', e => {
    if (bentoDragState && !grid.contains?.(e.relatedTarget)) markBentoDropTarget(tab, null)
  })
  grid.addEventListener('drop', e => {
    // A drop on a card was already handled (and the state cleared) by that card
    if (bentoDragState?.tab === tab && !overCard(e)) {
      e.preventDefault?.()
      const fromId = bentoDragState.cardId
      const near = findNearestBentoCard(tab, e.clientX, e.clientY, fromId)
      if (near) reorderBentoCard(tab, fromId, near.card.dataset.cardId, near.place)
    }
    clearBentoDragState()
  })
}
function wireBentoWindowGuards() {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  const release = () => {
    if (bentoDragState || document.querySelector('.bento-card.dragging, .bento-card.drag-over')) clearBentoDragState()
  }
  for (const type of ['dragend', 'drop', 'pointerup', 'mouseup']) window.addEventListener(type, release)
  window.addEventListener('blur', () => {
    release()
    endBentoResize?.()
  })
  window.addEventListener('keydown', e => { if (e.key === 'Escape') release() })
  window.addEventListener('resize', () => {
    syncBentoSpanButtons('overview')
    syncBentoSpanButtons('routing')
    scheduleBentoMasonry()
  })
}
function slugifyCardId(raw) {
  return String(raw || 'default').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'default'
}
function nativePoolCardId(groupName) {
  const s = String(groupName || '').toLowerCase()
  if (s.includes('gemini')) return 'native-gemini'
  if (s.includes('claude') || s.includes('gpt') || s.includes('3p')) return 'native-3p'
  return 'native-' + slugifyCardId(s)
}
function buildQuotaMeter(label, opts) {
  const { resetText = '', resetTitle = '', pct = null, pctText = '—', sev = 'ok', disabled = false, disabledTag = '', ticks = null } = opts || {}
  const meter = el('div', 'q-meter')
  const head = el('div', 'q-meter-head')
  const lbl = el('span', 'q-meter-lbl', label)
  if (disabledTag) lbl.appendChild(el('span', 'tag bad', disabledTag))
  const meta = el('span', 'q-meter-meta')
  if (resetText) {
    const rEl = el('span', 'q-meter-reset', resetText)
    if (resetTitle) rEl.title = String(resetTitle)
    meta.appendChild(rEl)
  }
  meta.appendChild(el('span', 'q-meter-pct ' + (disabled ? '' : sev), pctText))
  head.append(lbl, meta)
  const bar = el('div', 'quota-bar')
  const fill = el('div', 'quota-fill' + (disabled ? ' disabled' : (sev === 'ok' ? '' : ' ' + sev)))
  const widthPct = disabled ? 0 : (pct !== null ? pct : 0)
  fill.style.width = widthPct + '%'
  fill.style.minWidth = (!disabled && widthPct > 0 && widthPct < 2) ? '3px' : '0'
  bar.appendChild(fill)
  if (typeof ticks === 'function' && !disabled) ticks(bar)
  meter.append(head, bar)
  return meter
}
function buildSupplierAccountRow(acc, qf, opts) {
  const row = el('div', 'quota-acc-row')
  if (!opts?.hideTop) {
    const top = el('div', 'quota-window-top')
    top.appendChild(el('span', 'quota-window-lbl', [acc.plan, acc.pinTag].filter(Boolean).join(' · ') || acc.kind || '—'))
    if (acc.balance?.raw) top.appendChild(el('span', 'tag' + (acc.hasPositiveBalance ? ' ok' : ''), acc.balance.raw))
    row.appendChild(top)
  }
  if (acc.error) row.appendChild(el('div', 'muted', acc.error))
  for (const w of (Array.isArray(acc.windows) ? acc.windows : [])) {
    const resetPassed = Boolean(w.resetPassed) || (Boolean(w.resetsAt) && Date.parse(w.resetsAt) <= Date.now())
    const reset = formatResetCountdown(w.resetsAt, resetPassed)
    const frac = resetPassed ? 1 : w.remainingFraction
    const pct = toPercent(frac)
    const sev = supplierQuotaSeverity(frac, acc.hasPositiveBalance, false, qf)
    row.appendChild(buildQuotaMeter(formatSupplierWindowLabel(w.name), {
      resetText: reset,
      resetTitle: String(w.resetsAt || ''),
      pct,
      pctText: pct === null ? '—' : (resetPassed ? t("已重置 {0}%", pct) : (pct + '%')),
      sev,
      ticks: !acc.hasPositiveBalance ? bar => appendQuotaThresholdTicks(bar, qf) : null,
    }))
  }
  return row
}
function buildSupplierChannelCard(c, qf, providerMeta) {
  const isBento = Boolean(providerMeta)
  const card = el('div', isBento ? 'card bento-card' : 'quota-group-card')
  const head = el('div', 'head')
  const nameWrap = el('div', 'head-left')
  const accounts = Array.isArray(c.accounts) ? c.accounts : []
  const singleAcc = isBento && accounts.length === 1 && !(c.accountCount > 1) ? accounts[0] : null
  const singleHasWindows = Boolean(singleAcc && Array.isArray(singleAcc.windows) && singleAcc.windows.length > 0)
  const isBalanceOnly = Boolean(singleAcc && !singleHasWindows && singleAcc.balance?.raw)
  const titleText = isBento ? (providerMeta.label + ' · ' + (c.displayName || c.upstreamProvider)) : (c.displayName || c.upstreamProvider)
  if (isBento) {
    const grip = el('span', 'bento-grip', '⋮⋮')
    grip.title = t("拖拽调整卡片顺序")
    const titleWrap = el('div', 'quota-group-title-wrap')
    const titleEl = el('div', 'quota-group-title', titleText)
    titleEl.title = titleText
    titleWrap.appendChild(titleEl)
    let subText = ''
    if (c.accountCount > 1) {
      subText = t("{0} 个账号", c.accountCount)
    } else if (singleAcc) {
      const baseSub = [singleAcc.plan, singleAcc.pinTag].filter(Boolean).join(' · ') || singleAcc.kind || ''
      subText = (singleHasWindows && singleAcc.balance?.raw)
        ? [baseSub, singleAcc.balance.raw].filter(Boolean).join(' · ')
        : baseSub
    }
    if (subText) {
      const subEl = el('div', 'quota-group-models', subText)
      subEl.title = subText
      titleWrap.appendChild(subEl)
    }
    nameWrap.append(grip, titleWrap)
  } else {
    const titleEl = el('span', 'quota-group-title', titleText)
    titleEl.title = titleText
    nameWrap.appendChild(titleEl)
    if (c.accountCount > 1) nameWrap.appendChild(el('span', 'tag', t("{0} 个账号", c.accountCount)))
  }
  head.appendChild(nameWrap)
  const right = el('div', 'btns')
  if (isBento && providerMeta?.stale) right.appendChild(el('span', 'tag warn', t("缓存过期")))
  const pct = toPercent(c.bestRemaining)
  let pillText = pct === null ? '' : pct + '%'
  if (c.exhausted) pillText = t("已耗尽 0%")
  else if (c.hasCreditBalance) pillText = pct === null ? c.balanceSummary : pillText + ' · Credits'
  if (pillText && !isBalanceOnly) {
    right.appendChild(el('span', 'tag ' + supplierQuotaSeverity(c.bestRemaining, c.hasCreditBalance, c.exhausted, qf), pillText))
  }
  if (isBento) {
    const spanBtn = el('button', 'bento-span-btn', '⤢')
    spanBtn.type = 'button'
    spanBtn.title = t("切换单列/宽卡")
    right.appendChild(spanBtn)
  }
  head.appendChild(right)
  card.appendChild(head)
  if (isBalanceOnly) {
    const balRow = el('div', 'quota-acc-row')
    const top = el('div', 'quota-window-top')
    top.append(
      el('span', 'quota-window-lbl', t("余额")),
      el('span', 'tag' + (singleAcc.hasPositiveBalance ? ' ok' : ''), singleAcc.balance.raw),
    )
    balRow.appendChild(top)
    if (singleAcc.error) balRow.appendChild(el('div', 'muted', singleAcc.error))
    card.appendChild(balRow)
  } else if (singleAcc) {
    card.appendChild(buildSupplierAccountRow(singleAcc, qf, { hideTop: true }))
  } else {
    for (const acc of accounts) card.appendChild(buildSupplierAccountRow(acc, qf))
  }
  if (isBento) {
    const cid = 'sq:' + providerMeta.providerId + ':' + slugifyCardId(c.upstreamProvider)
    wireBentoCard(card, 'overview', cid, '1')
  }
  return card
}
function buildSupplierQuotaCards(qf) {
  const supported = Object.entries(lastSupplierQuotas?.providers || {})
    .filter(([, e]) => e?.supported === true && Array.isArray(e.channels) && e.channels.length > 0)
  const otherSupplierCount = supported.filter(([, e]) => e.channels.some(c => c.configured !== true)).length
  const cards = []
  const extraToggles = []
  const extraDrawers = []
  for (const [providerId, entry] of supported) {
    const stale = isSupplierQuotaStale(entry)
    const label = entry.kind === 'magpie' ? 'Magpie' : (entry.providerName || providerId)
    const togglePrefix = otherSupplierCount > 1 ? ((entry.providerName || label) + ' · ') : ''
    const configuredChannels = entry.channels
      .filter(c => c.configured === true)
      .slice()
      .sort((a, b) => {
        const ac = Number(a?.accountCount) || 1
        const bc = Number(b?.accountCount) || 1
        if (ac !== bc) return ac - bc
        return String(a?.displayName || a?.upstreamProvider || '').localeCompare(String(b?.displayName || b?.upstreamProvider || ''))
      })
    for (const c of configuredChannels) {
      cards.push(buildSupplierChannelCard(c, qf, { providerId, label, stale }))
    }
    const otherChannels = entry.channels.filter(c => c.configured !== true)
    if (otherChannels.length) {
      const isOpen = Boolean(openOtherSupplierQuotas[providerId])
      const toggle = el('button', 'btn btn-xs', isOpen
        ? '▾ ' + togglePrefix + t("收起其他渠道")
        : '▸ ' + togglePrefix + t("显示其他渠道 (+{0})", otherChannels.length))
      toggle.type = 'button'
      toggle.dataset.action = 'toggleOtherSupplierQuotas:' + providerId
      toggle.addEventListener('click', () => {
        openOtherSupplierQuotas[providerId] = !openOtherSupplierQuotas[providerId]
        renderQuotaPanel(lastHybridData)
      })
      extraToggles.push(toggle)
      if (isOpen) {
        const oGrid = el('div', 'quota-detail-grid')
        for (const c of otherChannels) oGrid.appendChild(buildSupplierChannelCard(c, qf))
        extraDrawers.push(oGrid)
      }
    }
  }
  return { cards, extraToggles, extraDrawers }
}
function buildSupplierQuotaNodes(qf) {
  const { cards, extraToggles, extraDrawers } = buildSupplierQuotaCards(qf)
  return [...cards, ...extraToggles, ...extraDrawers]
}
function buildSupplierRoleBadge(q, qf) {
  const pct = toPercent(q.remainingFraction)
  if (pct === null && !q.hasCreditBalance) return null
  const text = pct === null
    ? t("余额") + ' ' + (q.balanceSummary || '')
    : t("额度 {0}%", pct) + (q.hasCreditBalance ? ' · ' + t("余额") : '')
  const tag = el('span', 'tag ' + supplierQuotaSeverity(q.remainingFraction, q.hasCreditBalance, q.exhausted, qf), text.trim())
  const tipParts = [q.displayName || q.upstreamProvider]
  if (q.accountCount > 1) tipParts.push(t("{0} 个账号", q.accountCount))
  if (q.balanceSummary) tipParts.push(q.balanceSummary)
  if (q.resetTime) tipParts.push(formatResetCountdown(q.resetTime, false) + ' (' + q.resetTime + ')')
  tag.title = tipParts.filter(Boolean).join(' · ')
  return tag
}
function buildProviderQuotaStrip(entry) {
  const channels = (Array.isArray(entry.channels) ? entry.channels : []).filter(c => c.configured === true)
  if (!channels.length) return null
  const qf = readNormalizedQuotaFallback(lastHybridData?.hybridConfig?.swarmQuotaFallback)
  const strip = el('div', 'prov-quota-strip')
  for (const c of channels) {
    const pct = toPercent(c.bestRemaining)
    const amount = pct === null ? (c.balanceSummary || '—') : pct + '%' + (c.hasCreditBalance ? ' · credits' : '')
    const tag = el('span', 'tag ' + supplierQuotaSeverity(c.bestRemaining, c.hasCreditBalance, c.exhausted, qf), c.upstreamProvider + ' ' + amount)
    tag.title = [c.displayName, c.balanceSummary].filter(Boolean).join(' · ')
    strip.appendChild(tag)
  }
  if (isSupplierQuotaStale(entry)) strip.appendChild(el('span', 'tag warn', t("缓存过期")))
  return strip
}
function renderQuotaPanel(h) {
  const box = document.getElementById('quotaBox')
  const badge = document.getElementById('quotaUpdatedBadge')
  const toggleBar = document.getElementById('quotaToggleBar')
  const extrasBox = document.getElementById('quotaExtrasBox')
  const refreshBtn = document.getElementById('quotaRefreshBtn')
  if (!box) return
  const cfg = h?.hybridConfig || {}
  const qf = readNormalizedQuotaFallback(cfg.swarmQuotaFallback)
  const nq = getEffectiveNativeQuota(h)
  const models = Array.isArray(nq?.models) ? nq.models : []
  const buckets = Array.isArray(nq?.buckets) ? nq.buckets : []
  const rawGroups = Array.isArray(nq?.groups) ? nq.groups : []
  const groups = rawGroups.length > 0 ? rawGroups : (() => {
    if (!buckets.length) return []
    const byName = new Map()
    for (const b of buckets) {
      const gName = String(b.groupName || b.displayName || b.bucketId || 'default')
      if (!byName.has(gName)) byName.set(gName, { groupName: gName, modelNames: [], buckets: [], effectiveRemaining: null })
      byName.get(gName).buckets.push(b)
    }
    for (const g of byName.values()) {
      const fracs = g.buckets
        .filter(b => !b.disabled && typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction))
        .map(b => Math.min(1, Math.max(0, b.resetPassed ? 1 : b.remainingFraction)))
      if (fracs.length) g.effectiveRemaining = Math.min(...fracs)
    }
    return [...byName.values()]
  })()
  if (badge) {
    if (nq?.updatedAt) {
      badge.textContent = formatRelativeTime(nq.updatedAt) + (nq.stale ? ' · ' + t("缓存过期") : '')
      badge.className = 'tag' + (nq.stale ? ' warn' : ' ok')
      badge.title = String(nq.updatedAt)
    } else {
      badge.textContent = t("未缓存")
      badge.className = 'tag'
      badge.title = ''
    }
  }
  const sup = buildSupplierQuotaCards(qf)
  const syncExtras = (extraToggles, extraDrawers) => {
    if (toggleBar) {
      const items = [...extraToggles]
      if (refreshBtn) items.push(refreshBtn)
      toggleBar.replaceChildren(...items)
    }
    if (extrasBox) {
      extrasBox.hidden = !extraDrawers.length
      extrasBox.replaceChildren(...extraDrawers)
    }
  }
  if (!models.length && !buckets.length && !groups.length) {
    const empty = el('div', 'card bento-card')
    const eHead = el('div', 'head')
    const eLeft = el('div', 'head-left')
    const grip = el('span', 'bento-grip', '⋮⋮')
    grip.title = t("拖拽调整卡片顺序")
    const eTitle = el('span', 'quota-group-title', t("原生模型额度"))
    eTitle.title = eTitle.textContent
    eLeft.append(grip, eTitle)
    eHead.appendChild(eLeft)
    empty.append(
      eHead,
      el('div', 'sw-title', t("暂无原生模型额度缓存")),
      el('div', 'muted', t("点击右上角「刷新额度」或在 Antigravity 模型选择器刷新一次，网关会自动捕获原生额度。")),
    )
    wireBentoCard(empty, 'overview', 'native-quota', '1')
    box.replaceChildren(empty, ...sup.cards)
    syncExtras(sup.extraToggles, sup.extraDrawers)
    applyBentoLayout('overview')
    return
  }
  const cards = []
  const extraToggles = []
  const extraDrawers = []
  const appendThresholdTicks = bar => appendQuotaThresholdTicks(bar, qf)
  const buildQuotaRow = (m) => {
    const row = el('div', 'quota-row')
    const top = el('div', 'quota-row-top')
    const nameWrap = el('div', 'quota-name-wrap')
    const displayName = m.displayName || m.baseModelId
    const nameEl = el('span', 'quota-name', displayName)
    nameEl.title = (Array.isArray(m.modelIds) && m.modelIds.length ? m.modelIds.join(', ') : m.baseModelId)
    nameWrap.appendChild(nameEl)
    if (Array.isArray(m.supportedEfforts) && m.supportedEfforts.length) {
      nameWrap.appendChild(el('span', 'tag effort', t("{0} 档", m.supportedEfforts.length)))
    }
    const bwLabel = formatBindingWindowShort(m.bindingWindow)
    if (bwLabel) {
      nameWrap.appendChild(el('span', 'tag', bwLabel))
    }
    const availInfo = m.disabled
      ? { text: t("已禁用"), cls: 'bad' }
      : formatAvailabilityLabel(m.state, m.available)
    top.append(nameWrap, el('span', 'tag ' + availInfo.cls, availInfo.text))
    row.appendChild(top)

    const frac = typeof m.remainingFraction === 'number' && Number.isFinite(m.remainingFraction)
      ? Math.min(1, Math.max(0, m.resetPassed ? 1 : m.remainingFraction))
      : null
    const pct = frac !== null ? Math.round(frac * 100) : null
    const sev = m.disabled ? 'bad' : quotaSeverity(frac, m.available, effectiveHardThreshold(qf), qf.softThreshold)

    const barWrap = el('div', 'quota-bar-wrap')
    const bar = el('div', 'quota-bar')
    const fill = el('div', 'quota-fill' + (sev === 'ok' ? '' : ' ' + sev))
    fill.style.width = (pct !== null ? pct : 0) + '%'
    bar.appendChild(fill)
    appendThresholdTicks(bar)
    const pctText = pct === null ? '—' : (m.resetPassed ? t("已重置 {0}%", pct) : (pct + '%'))
    barWrap.append(bar, el('span', 'quota-pct ' + sev, pctText))
    row.appendChild(barWrap)

    const meta = el('div', 'quota-row-meta')
    const resetLabel = formatResetCountdown(m.resetTime, m.resetPassed)
    meta.appendChild(el('span', '', m.baseModelId))
    if (resetLabel) {
      const resetEl = el('span', '', resetLabel)
      if (m.resetTime) resetEl.title = String(m.resetTime)
      meta.appendChild(resetEl)
    }
    row.appendChild(meta)
    return row
  }

  const flaggedPrimary = models.filter(m => m.recommended !== false)
  const primaryModels = flaggedPrimary.length > 0 ? flaggedPrimary : models
  const otherModels = flaggedPrimary.length > 0 ? models.filter(m => m.recommended === false) : []

  const appendOtherModelsToggle = (container) => {
    if (!otherModels.length) return
    const oWrap = el('div', 'quota-buckets')
    const oToggle = el('button', 'btn btn-xs', openAllQuotaModels
      ? '▾ ' + t("收起内部/旧版模型")
      : '▸ ' + t("显示内部/旧版模型 (+{0})", otherModels.length))
    oToggle.type = 'button'
    oToggle.dataset.action = 'toggleAllQuotaModels'
    oToggle.style.alignSelf = 'flex-start'
    oToggle.addEventListener('click', () => {
      openAllQuotaModels = !openAllQuotaModels
      renderQuotaPanel(lastHybridData)
    })
    oWrap.appendChild(oToggle)
    if (openAllQuotaModels) {
      const oGrid = el('div', 'quota-detail-grid')
      for (const m of otherModels) oGrid.appendChild(buildQuotaRow(m))
      oWrap.appendChild(oGrid)
    }
    container.appendChild(oWrap)
  }

  if (groups.length > 0) {
    for (const g of groups) {
      const card = el('div', 'card bento-card')
      const head = el('div', 'head')
      const titleLeft = el('div', 'head-left')
      const grip = el('span', 'bento-grip', '⋮⋮')
      grip.title = t("拖拽调整卡片顺序")
      const titleWrap = el('div', 'quota-group-title-wrap')
      const gTitleText = 'Google · ' + formatQuotaGroupTitle(g.groupName)
      const gTitleEl = el('div', 'quota-group-title', gTitleText)
      gTitleEl.title = gTitleText
      titleWrap.appendChild(gTitleEl)
      if (Array.isArray(g.modelNames) && g.modelNames.length) {
        const modelsText = g.modelNames.join(' · ')
        const modelsEl = el('div', 'quota-group-models', modelsText)
        modelsEl.title = modelsText
        titleWrap.appendChild(modelsEl)
      }
      titleLeft.append(grip, titleWrap)
      head.appendChild(titleLeft)
      const right = el('div', 'btns')
      const effFrac = typeof g.effectiveRemaining === 'number' && Number.isFinite(g.effectiveRemaining)
        ? Math.min(1, Math.max(0, g.effectiveRemaining))
        : null
      if (effFrac !== null) {
        const effPct = Math.round(effFrac * 100)
        const effSev = quotaSeverity(effFrac, true, effectiveHardThreshold(qf), qf.softThreshold)
        const pillText = effPct === 0 ? t("已耗尽 0%") : t("剩余 {0}%", effPct)
        right.appendChild(el('span', 'tag ' + effSev, pillText))
      }
      const spanBtn = el('button', 'bento-span-btn', '⤢')
      spanBtn.type = 'button'
      spanBtn.title = t("切换单列/宽卡")
      right.appendChild(spanBtn)
      head.appendChild(right)
      card.appendChild(head)

      for (const b of (Array.isArray(g.buckets) ? g.buckets : [])) {
        const wRow = el('div', 'quota-window-row')
        const bReset = formatResetCountdown(b.resetTime, b.resetPassed)
        const frac = typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
          ? Math.min(1, Math.max(0, b.resetPassed ? 1 : b.remainingFraction))
          : null
        const pct = frac !== null ? Math.round(frac * 100) : null
        const sev = b.disabled ? 'bad' : quotaSeverity(frac, true, effectiveHardThreshold(qf), qf.softThreshold)
        const pctText = b.disabled
          ? '—'
          : (pct === null ? '—' : (b.resetPassed ? t("已重置 {0}%", pct) : (pct + '%')))
        wRow.appendChild(buildQuotaMeter(formatQuotaWindowLabel(b), {
          resetText: b.disabled ? '' : bReset,
          resetTitle: b.resetTime ? String(b.resetTime) : '',
          pct,
          pctText,
          sev,
          disabled: Boolean(b.disabled),
          disabledTag: b.disabled ? t("受周限额限制") : '',
          ticks: !b.disabled ? appendThresholdTicks : null,
        }))
        card.appendChild(wRow)
      }
      wireBentoCard(card, 'overview', nativePoolCardId(g.groupName), '1')
      cards.push(card)
    }

    if (primaryModels.length || otherModels.length) {
      const mToggle = el('button', 'btn btn-xs', openPerModelQuota
        ? '▾ ' + t("收起单模型明细")
        : '▸ ' + t("按单模型查看 ({0})", primaryModels.length))
      mToggle.type = 'button'
      mToggle.dataset.action = 'togglePerModelQuota'
      mToggle.addEventListener('click', () => {
        openPerModelQuota = !openPerModelQuota
        renderQuotaPanel(lastHybridData)
      })
      extraToggles.push(mToggle)
      if (openPerModelQuota) {
        const mWrap = el('div', 'quota-buckets')
        const mGrid = el('div', 'quota-detail-grid')
        for (const m of primaryModels) mGrid.appendChild(buildQuotaRow(m))
        mWrap.appendChild(mGrid)
        appendOtherModelsToggle(mWrap)
        extraDrawers.push(mWrap)
      }
    }
  } else {
    const fbCard = el('div', 'card bento-card span-2')
    const fbHead = el('div', 'head')
    const fbLeft = el('div', 'head-left')
    const grip = el('span', 'bento-grip', '⋮⋮')
    grip.title = t("拖拽调整卡片顺序")
    const fbTitle = el('span', 'quota-group-title', t("原生模型额度"))
    fbTitle.title = fbTitle.textContent
    fbLeft.append(grip, fbTitle)
    const spanBtn = el('button', 'bento-span-btn', '⤡')
    spanBtn.type = 'button'
    spanBtn.title = t("切换单列/宽卡")
    fbHead.append(fbLeft, spanBtn)
    fbCard.appendChild(fbHead)
    const mGrid = el('div', 'quota-detail-grid')
    for (const m of primaryModels) mGrid.appendChild(buildQuotaRow(m))
    fbCard.appendChild(mGrid)
    fbCard.appendChild(el('div', 'quota-hint', t("点击 Antigravity 底部「查看用量」后将自动同步周限额与 5 小时限额双窗口配额池")))
    appendOtherModelsToggle(fbCard)
    wireBentoCard(fbCard, 'overview', 'native-quota', 12)
    cards.push(fbCard)
  }
  box.replaceChildren(...cards, ...sup.cards)
  syncExtras([...extraToggles, ...sup.extraToggles], [...extraDrawers, ...sup.extraDrawers])
  applyBentoLayout('overview')
}

function buildRoleQuotaBadge(nq, modelVal, qf) {
  const val = String(modelVal || '').trim()
  if (!val || val === '__follow_main__') return null
  const q = lookupQuotaForModel(nq, val)
  if (!q) return null
  if (!q.found) {
    const supplierQuota = lookupSupplierQuotaForModel(val)
    const supplierBadge = supplierQuota ? buildSupplierRoleBadge(supplierQuota, qf) : null
    if (supplierBadge) return supplierBadge
  }
  if (q.isThirdParty) {
    const ref = resolveSupplierModel(val)
    const entry = ref ? getSupplierQuotaEntry(ref.providerId) : null
    if (entry && isSupplierQuotaStale(entry)) return el('span', 'tag', t("第三方"))
    const tag = el('span', 'tag', t("第三方 · 未上报额度"))
    tag.title = t("该模型未上报供应商额度，仅做健康检查，不会按额度自动兜底")
    return tag
  }
  if (!q.found) return el('span', 'tag', t("原生"))
  if (q.available === false) {
    const tag = el('span', 'tag bad', t("拥堵"))
    if (q.resetTime) tag.title = formatResetCountdown(q.resetTime, q.resetPassed) + ' · ' + q.resetTime
    return tag
  }
  if (typeof q.remainingFraction === 'number' && Number.isFinite(q.remainingFraction)) {
    const frac = q.resetPassed ? 1 : q.remainingFraction
    const pct = Math.round(frac * 100)
    const sev = quotaSeverity(frac, q.available, effectiveHardThreshold(qf), qf.softThreshold)
    const txt = q.resetPassed ? t("已重置 {0}%", pct) : t("额度 {0}%", pct)
    const tag = el('span', 'tag ' + sev, txt)
    const tipParts = []
    if (q.displayName) tipParts.push(q.displayName)
    const bwTip = formatBindingWindowShort(q.bindingWindow)
    if (bwTip) tipParts.push(bwTip)
    if (q.resetTime) tipParts.push(formatResetCountdown(q.resetTime, q.resetPassed) + ' (' + q.resetTime + ')')
    if (tipParts.length) tag.title = tipParts.join(' · ')
    return tag
  }
  return el('span', 'tag', t("原生"))
}

function buildEscalationSummary(esc) {
  if (!esc || typeof esc !== 'object') return ''
  const parts = []
  if (esc.lowModel) parts.push(t("低") + '→' + formatShortModel(esc.lowModel))
  if (esc.highModel) parts.push(t("高") + '→' + formatShortModel(esc.highModel))
  if (esc.maxModel) parts.push(t("极高") + '→' + formatShortModel(esc.maxModel))
  return parts.join(' · ')
}

function canonicalizeEffortsUi(rawEfforts) {
  if (!Array.isArray(rawEfforts) || rawEfforts.length === 0) return []
  const seen = new Set()
  for (const item of rawEfforts) {
    const raw = typeof item === 'string' ? item : item?.thinkingSuffix
    const norm = String(raw || '').trim().toLowerCase()
    if (ALL_EFFORTS.includes(norm)) seen.add(norm)
  }
  return ALL_EFFORTS.filter(e => seen.has(e))
}

function isModelNameCollidingUi(modelName, efforts, catalog, nq) {
  const targetLower = String(modelName || '').trim().toLowerCase()
  if (!targetLower) return false
  let count = 0
  for (const p of (Array.isArray(catalog) ? catalog : [])) {
    if (!p || !p.id || !Array.isArray(p.models)) continue
    if (p.models.some(m => String(m || '').trim().toLowerCase() === targetLower)) {
      count++
      if (count > 1) return true
    }
  }
  const nativeIdsLower = new Set(NATIVE_SWARM_MODELS.map(pair => String(pair[0]).toLowerCase()))
  if (nq?.byModelId && typeof nq.byModelId === 'object' && !Array.isArray(nq.byModelId)) {
    for (const k of Object.keys(nq.byModelId)) nativeIdsLower.add(k.toLowerCase())
  }
  if (nativeIdsLower.has(targetLower) || Object.prototype.hasOwnProperty.call(NATIVE_MODEL_EFFORTS_UI, targetLower)) {
    return true
  }
  for (const eff of (Array.isArray(efforts) ? efforts : [])) {
    if (nativeIdsLower.has(targetLower + '-' + eff)) return true
  }
  return false
}

function getSupportedEffortsForModelUi(modelId, catalog, gw, nq) {
  const raw = String(modelId || '').trim()
  if (!raw) return []
  const entries = Array.isArray(gw?.entries) ? gw.entries : []
  const providers = Array.isArray(catalog) ? catalog : []
  const resolved = resolveSupplierModel(raw, providers, gw)
  const stripped = raw.replace(EFFORT_SUFFIX_RE, '')
  if (resolved) {
    const tpProvider = providers.find(p => p && p.id === resolved.providerId) || null
    const tpModel = resolved.model
    if (tpProvider && tpModel) {
      const meta = tpProvider.modelMeta?.[tpModel] || tpProvider.meta || null
      if (meta?.supportsThinking === false) return []
      const efforts = canonicalizeEffortsUi(tpProvider.modelEfforts?.[tpModel] || meta?.reasoningEfforts || tpProvider.reasoningEfforts)
      if (efforts.length > 0) return efforts
    }
    const resolvedRef = resolved.providerId + '::' + resolved.model
    const slotEfforts = canonicalizeEffortsUi(
      entries
        .filter(e => (e.providerId === resolved.providerId && e.model === resolved.model) || e.ref === resolvedRef)
        .map(e => e.effort || e.thinkingSuffix)
    )
    if (slotEfforts.length > 0) return slotEfforts
    if (tpProvider && tpModel) return []
  }

  const grouped = nq?.groupedModels
  if (grouped && typeof grouped === 'object' && !Array.isArray(grouped)) {
    const cands = [raw, stripped, raw.replace(/^google::/i, ''), stripped.replace(/^google::/i, '')]
    for (const key of cands) {
      const entry = key ? grouped[key] : null
      const list = Array.isArray(entry) ? entry : entry?.supportedThinkingLevels
      const efforts = canonicalizeEffortsUi(list)
      if (efforts.length > 0) return efforts
    }
    const lowerSet = new Set(cands.map(c => c.toLowerCase()).filter(Boolean))
    for (const [k, entry] of Object.entries(grouped)) {
      if (!lowerSet.has(k.toLowerCase())) continue
      const list = Array.isArray(entry) ? entry : entry?.supportedThinkingLevels
      const efforts = canonicalizeEffortsUi(list)
      if (efforts.length > 0) return efforts
    }
  }

  const siblingEfforts = []
  const byModelId = nq?.byModelId
  if (byModelId && typeof byModelId === 'object' && !Array.isArray(byModelId) && stripped) {
    const keysLower = new Set(Object.keys(byModelId).map(k => k.toLowerCase()))
    const baseLower = stripped.toLowerCase()
    for (const eff of ALL_EFFORTS) {
      if (keysLower.has(baseLower + '-' + eff)) siblingEfforts.push(eff)
    }
  }

  const staticKeyCandidates = [
    stripped.toLowerCase(),
    raw.toLowerCase(),
    stripped.replace(/^google::/i, '').toLowerCase(),
    raw.replace(/^google::/i, '').toLowerCase(),
  ]
  let staticEfforts = []
  for (const key of staticKeyCandidates) {
    if (key && Object.prototype.hasOwnProperty.call(NATIVE_MODEL_EFFORTS_UI, key)) {
      staticEfforts = NATIVE_MODEL_EFFORTS_UI[key].slice()
      break
    }
  }
  if (siblingEfforts.length >= 2 && staticEfforts.length > 0) {
    return canonicalizeEffortsUi(siblingEfforts.concat(staticEfforts))
  }
  if (siblingEfforts.length >= 2) return siblingEfforts
  return staticEfforts
}

function snapComplexityToEffortUi(complexity, supportedEfforts, minEffort, maxEffort) {
  const supported = canonicalizeEffortsUi(supportedEfforts)
  if (supported.length === 0) return ''
  if (supported.length === 1) return supported[0]
  const minE = ALL_EFFORTS.includes(String(minEffort || '').trim().toLowerCase()) ? String(minEffort).trim().toLowerCase() : ''
  let maxE = ALL_EFFORTS.includes(String(maxEffort || '').trim().toLowerCase()) ? String(maxEffort).trim().toLowerCase() : ''
  if (minE && maxE && ALL_EFFORTS.indexOf(minE) > ALL_EFFORTS.indexOf(maxE)) maxE = minE
  const minRank = minE ? ALL_EFFORTS.indexOf(minE) : 0
  const maxRank = maxE ? ALL_EFFORTS.indexOf(maxE) : ALL_EFFORTS.length - 1
  const candidates = supported.filter(e => {
    const r = ALL_EFFORTS.indexOf(e)
    return r >= minRank && r <= maxRank
  })
  if (candidates.length === 0) {
    const atOrAboveMin = supported.find(e => ALL_EFFORTS.indexOf(e) >= minRank)
    if (atOrAboveMin) return atOrAboveMin
    for (let i = supported.length - 1; i >= 0; i--) {
      if (ALL_EFFORTS.indexOf(supported[i]) <= maxRank) return supported[i]
    }
    return supported[supported.length - 1]
  }
  if (candidates.length === 1) return candidates[0]
  const prefs = COMPLEXITY_EFFORT_PREFS_UI[complexity] || COMPLEXITY_EFFORT_PREFS_UI.medium
  for (const cand of prefs) {
    if (candidates.includes(cand)) return cand
  }
  return candidates[0]
}

function resolveEffectiveModelForComplexity(complexity, primaryModel, escalation, effortCfg, catalog, gw, nq) {
  const primary = String(primaryModel || '').trim()
  if (!primary) return ''
  const esc = escalation && typeof escalation === 'object' ? escalation : {}
  let chosen = primary
  if (complexity === 'low' && esc.lowModel) chosen = String(esc.lowModel).trim()
  else if (complexity === 'max' && esc.maxModel) chosen = String(esc.maxModel).trim()
  else if (complexity === 'max' && esc.highModel) chosen = String(esc.highModel).trim()
  else if (complexity === 'high' && esc.highModel) chosen = String(esc.highModel).trim()

  if (!effortCfg || effortCfg.mode !== 'auto') return chosen
  const supported = getSupportedEffortsForModelUi(chosen, catalog, gw, nq)
  if (supported.length < 2) return chosen
  const snapped = snapComplexityToEffortUi(complexity, supported, effortCfg.minEffort, effortCfg.maxEffort)
  if (!snapped) return chosen

  const hashIdx = chosen.indexOf('#')
  const withoutHash = hashIdx > 0 ? chosen.slice(0, hashIdx) : chosen
  const entries = Array.isArray(gw?.entries) ? gw.entries : []
  const resolved = resolveSupplierModel(chosen, catalog, gw)
  const resolvedRef = resolved ? (resolved.providerId + '::' + resolved.model) : ''
  const slot = entries.find(e =>
    e.modelId === chosen || e.baseModelId === chosen || e.ref === chosen
    || e.ref === withoutHash || e.modelId === withoutHash || e.baseModelId === withoutHash
    || (resolved && ((e.providerId === resolved.providerId && e.model === resolved.model) || e.ref === resolvedRef))
  )
  if (slot) {
    const refParts = String(slot.ref || '').includes('::') ? String(slot.ref).split('::').slice(1).join('::').split('#')[0] : ''
    const base = slot.baseModelId || slot.model || refParts || (resolved ? resolved.model : (withoutHash.includes('::') ? withoutHash.split('::').slice(1).join('::') : withoutHash).replace(EFFORT_SUFFIX_RE, ''))
    const snappedSlot = entries.find(e =>
      (e.ref === slot.ref || (resolved && e.providerId === resolved.providerId && e.model === resolved.model))
      && (e.effort || e.thinkingSuffix) === snapped
    ) || entries.find(e => e.baseModelId === base && (e.effort || e.thinkingSuffix) === snapped)
    return snappedSlot?.modelId || (base + '-' + snapped)
  }
  if (resolved) {
    const needsDisambig = Boolean(resolved.disambiguated) || isModelNameCollidingUi(resolved.model, supported, catalog, nq)
    const base = needsDisambig ? (resolved.model + '--' + resolved.providerId) : resolved.model
    return base + '-' + snapped
  }
  if (withoutHash.includes('::')) {
    const afterColon = withoutHash.split('::').slice(1).join('::')
    const base = afterColon.replace(EFFORT_SUFFIX_RE, '')
    return base + '-' + snapped
  }
  const baseModel = withoutHash.replace(EFFORT_SUFFIX_RE, '')
  const byModelId = nq?.byModelId
  if (byModelId && typeof byModelId === 'object' && !Array.isArray(byModelId)) {
    const baseLower = baseModel.toLowerCase()
    const siblings = []
    for (const key of Object.keys(byModelId)) {
      const kLower = key.toLowerCase()
      if (!kLower.startsWith(baseLower + '-')) continue
      const suffix = kLower.slice(baseLower.length + 1)
      if (ALL_EFFORTS.includes(suffix)) siblings.push({ key, effort: suffix })
    }
    if (siblings.length > 0) {
      const exact = siblings.find(s => s.effort === snapped)
      if (exact) return exact.key
      if (siblings.length >= 2) {
        const targetRank = ALL_EFFORTS.indexOf(snapped)
        siblings.sort((a, b) => Math.abs(ALL_EFFORTS.indexOf(a.effort) - targetRank) - Math.abs(ALL_EFFORTS.indexOf(b.effort) - targetRank))
        return siblings[0].key
      }
    }
  }
  return baseModel + '-' + snapped
}

function hasRoleEscalation(esc) {
  return Boolean(esc && typeof esc === 'object' && (
    String(esc.lowModel || '').trim()
    || String(esc.highModel || '').trim()
    || String(esc.maxModel || '').trim()
  ))
}

function computeRoleLandingPreview(primaryModel, escalation, effortCfg, catalog, gw, nq) {
  const primary = String(primaryModel || '').trim()
  if (!primary || primary === '__follow_main__') return null
  if (effortCfg?.mode !== 'auto' && !hasRoleEscalation(escalation)) return null
  const tiers = [
    ['low', t("低")],
    ['medium', t("中")],
    ['high', t("高")],
    ['max', t("极高")],
  ]
  return tiers.map(([complexity, label]) => ({
    complexity,
    label,
    model: resolveEffectiveModelForComplexity(complexity, primary, escalation, effortCfg, catalog, gw, nq),
  }))
}

function buildRoleLandingPreviewNode(primaryModel, escalation, effortCfg, catalog, gw, nq) {
  const preview = computeRoleLandingPreview(primaryModel, escalation, effortCfg, catalog, gw, nq)
  if (!preview) return null
  const esc = escalation && typeof escalation === 'object' ? escalation : {}
  const row = el('div', 'role-landing-preview')
  row.appendChild(el('div', 'role-landing-lbl', t("实际落地：")))
  const strip = el('div', 'role-landing-strip')
  preview.forEach(item => {
    const isEsc = (item.complexity === 'low' && Boolean(String(esc.lowModel || '').trim()))
      || (item.complexity === 'high' && Boolean(String(esc.highModel || '').trim()))
      || (item.complexity === 'max' && Boolean(String(esc.maxModel || esc.highModel || '').trim()))
    const seg = el('div', 'role-landing-seg' + (isEsc ? ' is-escalated' : ''))
    seg.title = item.label + ' → ' + item.model
    const sr = el('span', 'role-landing-item sr-only', item.label + ' → ' + formatShortModel(item.model))
    sr.title = seg.title
    const effMatch = EFFORT_SUFFIX_RE.exec(String(item.model || ''))
    const effText = effMatch ? formatEffortBadge(effMatch[0].slice(1)) : ''
    let cleanModel = formatShortModel(item.model).replace(EFFORT_SUFFIX_RE, '')
    const slashIdx = cleanModel.lastIndexOf('/')
    if (slashIdx >= 0) cleanModel = cleanModel.slice(slashIdx + 1)
    const top = el('div', 'role-landing-seg-top')
    top.setAttribute?.('aria-hidden', 'true')
    top.appendChild(el('span', 'role-landing-tier', item.label))
    if (effText) top.appendChild(el('span', 'role-landing-eff', effText))
    const modelEl = el('div', 'role-landing-model', cleanModel || formatShortModel(item.model))
    modelEl.setAttribute?.('aria-hidden', 'true')
    seg.append(sr, top, modelEl)
    strip.appendChild(seg)
  })
  row.appendChild(strip)
  row.title = preview.map(p => p.label + ' → ' + p.model).join(' · ')
  return row
}

function openCustomRoleEditor(existing = null) {
  if (existing) {
    customRoleForm = {
      mode: 'edit',
      id: existing.id,
      label: existing.label || existing.id,
      description: existing.description || '',
      keywords: Array.isArray(existing.keywords) ? existing.keywords.join(', ') : '',
      model: existing.model || '',
      effort: {
        mode: existing.effort?.mode === 'fixed' ? 'fixed' : 'auto',
        minEffort: existing.effort?.minEffort || '',
        maxEffort: existing.effort?.maxEffort || '',
      },
      escalation: {
        lowModel: existing.escalation?.lowModel || '',
        highModel: existing.escalation?.highModel || '',
        maxModel: existing.escalation?.maxModel || '',
      },
      fallbackModel: existing.fallbackModel || '',
      openPicker: '',
      error: '',
      busy: false,
    }
  } else {
    customRoleForm = {
      mode: 'add',
      id: '',
      label: '',
      description: '',
      keywords: '',
      model: '',
      effort: { mode: 'auto', minEffort: '', maxEffort: '' },
      escalation: { lowModel: '', highModel: '', maxModel: '' },
      fallbackModel: '',
      openPicker: '',
      error: '',
      busy: false,
    }
  }
  renderCustomRoleForm()
}
function closeCustomRoleEditor() {
  customRoleForm = null
  const wrap = document.getElementById('customRoleFormWrap')
  if (wrap) wrap.replaceChildren()
}
function renderCustomRoleForm() {
  const wrap = document.getElementById('customRoleFormWrap')
  if (!wrap) return
  if (!customRoleForm) {
    wrap.replaceChildren()
    return
  }
  const f = customRoleForm
  const cfg = lastHybridData?.hybridConfig || {}
  const gw = lastHybridData?.gatewayStatus || {}
  const existingRoles = Array.isArray(cfg.swarmCustomRoles) ? cfg.swarmCustomRoles : []
  const box = el('div', 'drawer')
  const head = el('div', 'head')
  head.appendChild(el('div', 'sw-title', f.mode === 'edit' ? t("编辑自定义角色") : t("添加自定义角色")))
  const closeBtn = el('button', 'btn btn-xs', t("关闭表单"))
  closeBtn.type = 'button'
  closeBtn.addEventListener('click', closeCustomRoleEditor)
  head.appendChild(closeBtn)
  box.appendChild(head)

  if (f.mode === 'add') {
    const presetRow = el('div', 'preset-row')
    presetRow.appendChild(el('span', 'muted', t("快捷预设：")))
    for (const p of CUSTOM_ROLE_PRESETS) {
      const pBtn = el('button', 'btn btn-xs', p.id + ' ' + p.label)
      pBtn.type = 'button'
      pBtn.addEventListener('click', () => {
        f.id = p.id
        f.label = p.label
        f.description = p.description
        f.keywords = p.keywords.join(', ')
        f.error = ''
        renderCustomRoleForm()
      })
      presetRow.appendChild(pBtn)
    }
    box.appendChild(presetRow)
  }

  const grid = el('div', 'field-grid')
  const idField = el('div', 'field')
  idField.appendChild(el('label', 'field-label', t("角色 ID (slug)")))
  const idInp = el('input', 'ws-input')
  idInp.type = 'text'
  idInp.value = f.id
  idInp.placeholder = 'architect'
  idInp.disabled = f.mode === 'edit'
  idInp.addEventListener('input', () => { f.id = idInp.value })
  idField.appendChild(idInp)

  const lblField = el('div', 'field')
  lblField.appendChild(el('label', 'field-label', t("显示名称")))
  const lblInp = el('input', 'ws-input')
  lblInp.type = 'text'
  lblInp.value = f.label
  lblInp.placeholder = t("例如 架构师")
  lblInp.addEventListener('input', () => { f.label = lblInp.value })
  lblField.appendChild(lblInp)
  grid.append(idField, lblField)
  box.appendChild(grid)

  const descField = el('div', 'field')
  descField.appendChild(el('label', 'field-label', t("职责描述（用于语义评估）")))
  const descInp = el('textarea', 'ws-input')
  descInp.value = f.description
  descInp.placeholder = t("描述该角色负责的任务类型，语义评估器据此归类")
  descInp.addEventListener('input', () => { f.description = descInp.value })
  descField.appendChild(descInp)
  box.appendChild(descField)

  const kwField = el('div', 'field')
  kwField.appendChild(el('label', 'field-label', t("关键词（逗号分隔）")))
  const kwInp = el('input', 'ws-input')
  kwInp.type = 'text'
  kwInp.value = f.keywords
  kwInp.placeholder = 'architect, design, 架构, 方案'
  kwInp.addEventListener('input', () => { f.keywords = kwInp.value })
  kwField.appendChild(kwInp)
  box.appendChild(kwField)

  const addDrawerPicker = (pickerKey, labelText, curVal, opts, onPick) => {
    const row = el('div', 'tier-row')
    row.appendChild(el('span', 'tier-label', labelText))
    const pWrap = el('div', 'tier-picker')
    const active = opts.find(o => o.value === curVal) || opts[0]
    const trig = el('button', 'btn tier-trigger', active.label)
    trig.type = 'button'
    trig.title = active.label
    trig.addEventListener('click', () => {
      f.openPicker = f.openPicker === pickerKey ? '' : pickerKey
      renderCustomRoleForm()
    })
    pWrap.appendChild(trig)
    row.appendChild(pWrap)
    box.appendChild(row)
    if (f.openPicker === pickerKey) {
      const menu = el('div', 'tier-menu')
      menu.dataset.menuFor = pickerKey
      for (const opt of opts) {
        const b = el('button', 'tier-opt' + (opt.value === curVal ? ' active' : ''), opt.label)
        b.type = 'button'
        b.addEventListener('click', () => {
          f.openPicker = ''
          onPick(opt.value)
          renderCustomRoleForm()
        })
        menu.appendChild(b)
      }
      box.appendChild(menu)
    }
  }

  addDrawerPicker('model', t("主路由模型"), f.model, buildSwarmWorkerOptions(lastCatalogData, gw, f.model, 'custom'), val => { f.model = val })

  const effRow = el('div', 'tier-row')
  effRow.appendChild(el('span', 'tier-label', t("思考档位策略")))
  const effSeg = el('div', 'seg seg-xs')
  for (const [mVal, mLbl] of [['auto', t("自动")], ['fixed', t("固定")]]) {
    const b = el('button', 'seg-btn' + (f.effort.mode === mVal ? ' active' : ''), mLbl)
    b.type = 'button'
    b.addEventListener('click', () => {
      f.effort.mode = mVal
      renderCustomRoleForm()
    })
    effSeg.appendChild(b)
  }
  effRow.appendChild(effSeg)
  box.appendChild(effRow)

  if (f.effort.mode === 'auto') {
    const boundOpts = buildEffortBoundOptions()
    addDrawerPicker('minEffort', t("档位下限"), f.effort.minEffort, boundOpts, val => { f.effort.minEffort = val })
    addDrawerPicker('maxEffort', t("档位上限"), f.effort.maxEffort, boundOpts, val => { f.effort.maxEffort = val })
  }

  box.appendChild(el('div', 'muted', t("跨模型升降档（可选，留空沿用主路由模型）")))
  const escEmpty = t("不切换（沿用主模型）")
  addDrawerPicker('lowModel', t("低复杂度降档 (low)"), f.escalation.lowModel, buildSwarmWorkerOptions(lastCatalogData, gw, f.escalation.lowModel, 'custom', escEmpty), val => { f.escalation.lowModel = val })
  addDrawerPicker('highModel', t("高复杂度 (high)"), f.escalation.highModel, buildSwarmWorkerOptions(lastCatalogData, gw, f.escalation.highModel, 'custom', escEmpty), val => { f.escalation.highModel = val })
  addDrawerPicker('maxModel', t("极高复杂度升档 (max)"), f.escalation.maxModel, buildSwarmWorkerOptions(lastCatalogData, gw, f.escalation.maxModel, 'custom', escEmpty), val => { f.escalation.maxModel = val })
  addDrawerPicker('fallbackModel', t("专属兜底模型（可选）"), f.fallbackModel, buildQuotaFallbackModelOptions(lastCatalogData, gw, f.fallbackModel, t("跟随全局兜底策略")), val => { f.fallbackModel = val })

  if (f.error) box.appendChild(el('div', 'err', f.error))

  const foot = el('div', 'btns')
  const saveBtn = el('button', 'btn primary', f.busy ? t("保存中…") : t("保存角色"))
  saveBtn.type = 'button'
  saveBtn.disabled = f.busy
  saveBtn.addEventListener('click', async () => {
    const cleanId = String(f.id || '').trim().toLowerCase()
    if (!CUSTOM_ROLE_ID_RE.test(cleanId)) {
      f.error = t("角色 ID 须以小写字母开头，仅含小写字母/数字/-/_（2–32 位）")
      renderCustomRoleForm()
      return
    }
    if (RESERVED_ROLE_IDS.has(cleanId)) {
      f.error = t("角色 ID 不能与内置角色或保留词冲突")
      renderCustomRoleForm()
      return
    }
    if (f.mode === 'add' && existingRoles.some(r => r.id === cleanId)) {
      f.error = t("角色 ID 已存在：{0}", cleanId)
      renderCustomRoleForm()
      return
    }
    let minE = f.effort.minEffort
    let maxE = f.effort.maxEffort
    if (minE && maxE && ALL_EFFORTS.indexOf(minE) > ALL_EFFORTS.indexOf(maxE)) maxE = minE
    const kwList = String(f.keywords || '').split(/[\\n,，]/).map(s => s.trim()).filter(Boolean)
    const entry = {
      id: cleanId,
      label: String(f.label || '').trim().slice(0, 40) || cleanId,
      description: String(f.description || '').trim().slice(0, 240),
      keywords: [...new Set(kwList)].slice(0, 24),
      model: String(f.model || '').trim(),
      effort: { mode: f.effort.mode, minEffort: minE, maxEffort: maxE },
      escalation: {
        lowModel: String(f.escalation.lowModel || '').trim(),
        highModel: String(f.escalation.highModel || '').trim(),
        maxModel: String(f.escalation.maxModel || '').trim(),
      },
      fallbackModel: String(f.fallbackModel || '').trim(),
    }
    const nextList = f.mode === 'edit'
      ? existingRoles.map(r => (r.id === cleanId ? entry : r))
      : [...existingRoles, entry]
    f.busy = true
    renderCustomRoleForm()
    try {
      const res = await postApi('/api/hybrid/config', { swarmCustomRoles: nextList })
      if (res && res.ok === false) {
        f.busy = false
        f.error = t("保存失败：") + (res.error || 'unknown')
        renderCustomRoleForm()
        return
      }
      setRoutingNote(t("已保存自定义角色：{0}", entry.label), false)
      closeCustomRoleEditor()
      await tick(true)
    } catch (e) {
      f.busy = false
      f.error = t("保存失败：") + e.message
      renderCustomRoleForm()
    }
  })
  const cancelBtn = el('button', 'btn', t("取消"))
  cancelBtn.type = 'button'
  cancelBtn.addEventListener('click', closeCustomRoleEditor)
  foot.append(saveBtn, cancelBtn)
  box.appendChild(foot)
  wrap.replaceChildren(box)
}

function stopAutoAssignTimer(st) {
  if (st && st.timerId) {
    clearInterval(st.timerId)
    st.timerId = null
  }
}
function syncAutoAssignTriggerBtn() {
  const btn = document.getElementById('autoAssignSwarmBtn')
  if (!btn) return
  const busy = Boolean(autoAssignState && (autoAssignState.loading || autoAssignState.applying))
  if (busy) {
    btn.replaceChildren(el('span', 'ag-spinner'), el('span', '', ' ' + t("评估中…")))
  } else {
    btn.textContent = t("✨ 智能自动分配")
  }
}
${inferModelTierRank.toString()}
${pickAutoAssignEvaluator.toString()}
function getThirdPartyHealthMap() {
  if (!lastHealthData || typeof lastHealthData !== 'object') return {}
  return lastHealthData.models && typeof lastHealthData.models === 'object' ? lastHealthData.models : lastHealthData
}
function pickPreviewAutoEvaluator() {
  const healthMap = getThirdPartyHealthMap()
  const list = []
  for (const p of (lastCatalogData || [])) {
    for (const m of (p.models || [])) {
      const clean = String(m || '').trim()
      if (!clean) continue
      const ref = p.id + '::' + clean
      const h = healthMap[ref] || null
      const ewma = Number(h?.ewmaMs || h?.latencyMs || 0)
      list.push({
        ref,
        label: p.name + ' / ' + clean,
        ...inferModelTierRank(clean),
        status: String(h?.status || 'unknown'),
        cooldownUntil: Number(h?.cooldownUntil) || 0,
        ewmaMs: ewma > 0 ? Math.round(ewma) : null,
      })
    }
  }
  return pickAutoAssignEvaluator(list)
}
function resolveEvaluatorEfforts(val) {
  if (val === 'heuristic') return []
  let targetRef = val
  if (!targetRef || targetRef === 'auto') {
    const autoPick = pickPreviewAutoEvaluator()
    targetRef = autoPick ? autoPick.ref : ''
  }
  if (!targetRef) return []
  for (const p of (lastCatalogData || [])) {
    const effMap = p.modelEfforts && typeof p.modelEfforts === 'object' ? p.modelEfforts : {}
    for (const m of (p.models || [])) {
      const clean = String(m || '').trim()
      if (p.id + '::' + clean === targetRef) {
        return Array.isArray(effMap[clean]) ? effMap[clean] : []
      }
    }
  }
  return []
}
function resolveActiveEvaluatorDisplay(val, reasoning) {
  if (val === 'heuristic') return t("本地规则")
  let base = ''
  if (!val || val === 'auto') {
    const autoPick = pickPreviewAutoEvaluator()
    base = autoPick ? autoPick.label : t("本地规则")
  } else {
    for (const p of (lastCatalogData || [])) {
      for (const m of (p.models || [])) {
        const ref = p.id + '::' + String(m || '').trim()
        if (ref === val) { base = p.name + ' / ' + String(m || '').trim(); break }
      }
      if (base) break
    }
    if (!base) base = String(val).replace(/^[^:]+::/, '')
  }
  const r = String(reasoning || '').trim().toLowerCase()
  if (r && r !== 'auto') {
    const badge = formatEffortBadge(r)
    if (badge) return base + ' (' + badge + ')'
  }
  return base
}
// Aborting the fetch only drops the browser side; the cancel route stops the evaluator request itself.
function abortAutoAssignRequest(st) {
  stopAutoAssignTimer(st)
  try { st.abortCtrl?.abort?.() } catch {}
  st.abortCtrl = null
  if (st.requestId) {
    postApi('/api/hybrid/auto-assign-swarm/cancel', { requestId: st.requestId }).catch(() => {})
    st.requestId = ''
  }
}
function formatAutoAssignFallbackReason(r) {
  const arg = (r.fallbackReasonArgs || [])[0] ?? ''
  switch (r.fallbackReasonKey) {
    case 'no_evaluator': return t("没有健康可用的第三方评估模型")
    case 'evaluator_not_found': return t("指定的评估模型不存在：{0}", arg)
    case 'evaluator_cooling_down': return t("指定的评估模型正在冷却：{0}", arg)
    case 'timeout': return t("评估超时（{0} 秒）", arg)
    case 'invalid_output': return t("评估模型未返回有效方案")
    case 'request_failed': return t("评估请求失败：{0}", diagnostic(arg))
    default: return String(r.fallbackReason || '')
  }
}
// Only the fields this drawer shows. Everything else keeps its saved value through the server-side merge.
function buildAutoAssignPatch(plan) {
  const roles = plan.swarmRoleModels || {}
  const esc = plan.swarmRoleEscalation?.worker || {}
  const chain = plan.swarmQuotaFallback?.fallbackChain || []
  const effort = {}
  for (const role of ['worker', 'verifier', 'researcher', 'monitor', 'narrator']) {
    const src = plan.swarmRoleEffort?.[role]
    if (!src) continue
    effort[role] = { mode: src.mode === 'fixed' ? 'fixed' : 'auto' }
    if (src.minEffort) effort[role].minEffort = src.minEffort
    if (src.maxEffort) effort[role].maxEffort = src.maxEffort
  }
  return {
    defaultSwarmWorkerModel: String(plan.defaultSwarmWorkerModel || ''),
    swarmRoleModels: {
      verifier: String(roles.verifier || ''),
      researcher: String(roles.researcher || ''),
      monitor: String(roles.monitor || ''),
      narrator: String(roles.narrator || ''),
    },
    swarmRoleEffort: effort,
    swarmRoleEscalation: {
      worker: { lowModel: String(esc.lowModel || ''), highModel: String(esc.highModel || ''), maxModel: String(esc.maxModel || '') },
    },
    swarmQuotaFallback: { fallbackModel: chain[0] || '', fallbackChain: [...chain] },
    swarmRoleClassifier: { model: String(plan.swarmRoleClassifier?.model || '') },
  }
}
function closeAutoAssignDrawer() {
  if (autoAssignState) abortAutoAssignRequest(autoAssignState)
  autoAssignState = null
  syncAutoAssignTriggerBtn()
  const wrap = document.getElementById('autoAssignWrap')
  if (wrap) wrap.replaceChildren()
}
function formatAutoAssignModel(val, fallbackEmpty) {
  const s = String(val || '').trim()
  if (!s) return fallbackEmpty || t("跟随主会话（默认）")
  if (s === '__follow_main__') return t("跟随主会话")
  const nativeHit = NATIVE_SWARM_MODELS.find(p => p[0] === s)
  if (nativeHit) return t("原生") + ' / ' + nativeHit[1]
  return s
}
function cancelAutoAssignEvaluation() {
  if (!autoAssignState || !autoAssignState.loading) return
  abortAutoAssignRequest(autoAssignState)
  autoAssignState.loading = false
  syncAutoAssignTriggerBtn()
  renderAutoAssignDrawer()
}
async function runAutoAssignEvaluation() {
  if (!autoAssignState) return
  const st = autoAssignState
  if (st.loading) abortAutoAssignRequest(st)
  const reqId = (st.reqId || 0) + 1
  st.reqId = reqId
  st.loading = true
  st.startedAt = Date.now()
  st.error = ''
  st.activeEvalDisplay = resolveActiveEvaluatorDisplay(st.evaluatorModel, st.evaluatorReasoning)
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null
  st.abortCtrl = ctrl
  st.requestId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12).padEnd(8, '0')
  syncAutoAssignTriggerBtn()
  renderAutoAssignDrawer()

  st.timerId = setInterval(() => {
    if (!autoAssignState || autoAssignState.reqId !== reqId || !autoAssignState.loading) return
    const sec = ((Date.now() - st.startedAt) / 1000).toFixed(1)
    const elapsedEl = document.getElementById('autoAssignElapsed')
    if (elapsedEl) elapsedEl.textContent = t("已耗时 {0}s", sec)
    if (Date.now() - st.startedAt >= 900) {
      const s1 = document.getElementById('autoStep1')
      const s2 = document.getElementById('autoStep2')
      if (s1 && s1.className !== 'auto-step done') s1.className = 'auto-step done'
      if (s2 && s2.className !== 'auto-step active') s2.className = 'auto-step active'
    }
  }, 100)

  try {
    const res = await postApi('/api/hybrid/auto-assign-swarm', {
      evaluatorModel: st.evaluatorModel || 'auto',
      evaluatorReasoning: st.evaluatorReasoning || 'auto',
      requestId: st.requestId,
      locale,
    }, ctrl ? { signal: ctrl.signal } : undefined)
    if (autoAssignState !== st || st.reqId !== reqId || !st.loading) return
    stopAutoAssignTimer(st)
    st.abortCtrl = null
    st.requestId = ''
    st.loading = false
    if (!res || res.ok === false) {
      st.error = t("评估失败：") + (res?.error || 'unknown')
    } else {
      st.result = res
      st.draftPlan = res.plan ? JSON.parse(JSON.stringify(res.plan)) : null
      st.openPlanPicker = ''
    }
  } catch (e) {
    if (autoAssignState !== st || st.reqId !== reqId || !st.loading) return
    stopAutoAssignTimer(st)
    st.abortCtrl = null
    st.requestId = ''
    st.loading = false
    if (e?.name !== 'AbortError') {
      st.error = t("评估失败：") + (e?.message || e)
    }
  }
  syncAutoAssignTriggerBtn()
  renderAutoAssignDrawer()
}
function openAutoAssignDrawer() {
  closeCustomRoleEditor()
  if (autoAssignState) {
    closeAutoAssignDrawer()
    return
  }
  autoAssignState = {
    evaluatorModel: 'auto',
    evaluatorReasoning: 'auto',
    openPicker: false,
    openPlanPicker: '',
    loading: false,
    applying: false,
    startedAt: 0,
    timerId: null,
    abortCtrl: null,
    requestId: '',
    reqId: 0,
    activeEvalDisplay: '',
    error: '',
    result: null,
    draftPlan: null,
  }
  // Evaluating with a model sends the inventory and routing to that provider, so wait for an explicit start.
  renderAutoAssignDrawer()
}
function renderAutoAssignDrawer() {
  const wrap = document.getElementById('autoAssignWrap')
  if (!wrap) return
  if (!autoAssignState) {
    wrap.replaceChildren()
    return
  }
  const st = autoAssignState
  const cfg = lastHybridData?.hybridConfig || {}
  const healthMap = getThirdPartyHealthMap()
  const autoPick = pickPreviewAutoEvaluator()
  const box = el('div', 'drawer auto-drawer-enter')
  const head = el('div', 'head')
  head.appendChild(el('div', 'sw-title', t("智能模型评估与自动分配")))
  const closeBtn = el('button', 'btn btn-xs', t("关闭表单"))
  closeBtn.type = 'button'
  closeBtn.addEventListener('click', closeAutoAssignDrawer)
  head.appendChild(closeBtn)
  box.appendChild(head)
  box.appendChild(el('div', 'muted', t("参考当前已有的第三方与原生模型（能力分层、延迟与健康状态），自动评估并推荐一套无倒挂的蜂群路由方案")))

  const evalOpts = [
    {
      value: 'auto',
      label: autoPick
        ? t("自动选择 · 默认：{0}", autoPick.label)
        : t("自动选择 · 无健康模型时使用本地规则"),
    },
    { value: 'heuristic', label: t("仅本地智能规则（毫秒级）") },
  ]
  const seenEval = new Set(['auto', 'heuristic'])
  for (const p of (lastCatalogData || [])) {
    for (const m of (p.models || [])) {
      const clean = String(m || '').trim()
      if (!clean) continue
      const ref = p.id + '::' + clean
      if (seenEval.has(ref)) continue
      seenEval.add(ref)
      const h = healthMap[ref]
      const ewma = Number(h?.ewmaMs || h?.latencyMs || 0)
      const latSuffix = ewma > 0 ? (' · ~' + (ewma / 1000).toFixed(1) + 's') : ''
      evalOpts.push({ value: ref, label: p.name + ' / ' + clean + latSuffix })
    }
  }
  const activeEval = evalOpts.find(o => o.value === st.evaluatorModel) || evalOpts[0]
  const evalRow = el('div', 'tier-row')
  evalRow.appendChild(el('span', 'tier-label', t("用于本次评估的模型")))
  const evalRight = el('div', 'btns')
  const evalPicker = el('div', 'tier-picker')
  const evalTrig = el('button', 'btn tier-trigger', activeEval.label)
  evalTrig.type = 'button'
  evalTrig.title = activeEval.label
  evalTrig.disabled = st.loading || st.applying
  evalTrig.addEventListener('click', () => {
    st.openPicker = !st.openPicker
    renderAutoAssignDrawer()
  })
  evalPicker.appendChild(evalTrig)
  const startBtn = el('button', 'btn btn-xs primary', st.loading ? t("评估中…") : (st.result ? t("重新评估") : t("开始评估")))
  startBtn.type = 'button'
  startBtn.dataset.action = 'autoAssignStart'
  startBtn.disabled = st.loading || st.applying
  startBtn.addEventListener('click', () => {
    st.openPicker = false
    void runAutoAssignEvaluation()
  })
  evalRight.append(evalPicker, startBtn)
  if (!st.loading && st.evaluatorModel !== 'heuristic') {
    const localBtn = el('button', 'btn btn-xs', t("本地规则秒出"))
    localBtn.type = 'button'
    localBtn.dataset.action = 'autoAssignLocal'
    localBtn.disabled = st.applying
    localBtn.addEventListener('click', () => {
      st.evaluatorModel = 'heuristic'
      st.openPicker = false
      void runAutoAssignEvaluation()
    })
    evalRight.appendChild(localBtn)
  }
  evalRow.appendChild(evalRight)
  box.appendChild(evalRow)
  if (!st.loading && !st.result && st.evaluatorModel !== 'heuristic') {
    box.appendChild(el('div', 'muted', t("开始评估会把模型清单、延迟与当前路由配置发送给所选评估模型；本地规则不会发送任何数据")))
  }

  if (st.openPicker) {
    const menu = el('div', 'tier-menu')
    menu.dataset.menuFor = 'autoAssignEvaluator'
    for (const opt of evalOpts) {
      const b = el('button', 'tier-opt' + (opt.value === st.evaluatorModel ? ' active' : ''), opt.label)
      b.type = 'button'
      b.addEventListener('click', () => {
        st.evaluatorModel = opt.value
        const nextEfforts = resolveEvaluatorEfforts(opt.value)
        if (st.evaluatorReasoning !== 'auto' && nextEfforts.length && !nextEfforts.includes(st.evaluatorReasoning)) {
          st.evaluatorReasoning = 'auto'
        }
        st.openPicker = false
        renderAutoAssignDrawer()
      })
      menu.appendChild(b)
    }
    box.appendChild(menu)
  }

  const supportedEvalEfforts = resolveEvaluatorEfforts(st.evaluatorModel)
  if (st.evaluatorModel !== 'heuristic' && supportedEvalEfforts.length > 0) {
    const effRow = el('div', 'tier-row')
    effRow.appendChild(el('span', 'tier-label', t("评估推理深度")))
    const effBtns = el('div', 'btns')
    const effChoices = [{ value: 'auto', label: t("自动 (轻量)") }, ...supportedEvalEfforts.map(e => ({ value: e, label: formatEffortBadge(e) || e }))]
    for (const ec of effChoices) {
      const active = (st.evaluatorReasoning || 'auto') === ec.value
      const eb = el('button', 'btn btn-xs' + (active ? ' primary' : ''), ec.label)
      eb.type = 'button'
      eb.disabled = st.loading || st.applying
      eb.addEventListener('click', () => {
        st.evaluatorReasoning = ec.value
        st.openPicker = false
        renderAutoAssignDrawer()
      })
      effBtns.appendChild(eb)
    }
    effRow.appendChild(effBtns)
    box.appendChild(effRow)
  }

  if (st.loading) {
    const loadCard = el('div', 'auto-loading-card')
    const top = el('div', 'auto-loading-top')
    const titleWrap = el('div', 'auto-loading-title')
    titleWrap.append(
      el('span', 'ag-spinner'),
      el('span', '', st.evaluatorModel === 'heuristic'
        ? t("正在运行本地智能规则…")
        : t("正在使用 {0} 评估方案…", st.activeEvalDisplay || resolveActiveEvaluatorDisplay(st.evaluatorModel))),
    )
    const secInit = st.startedAt ? ((Date.now() - st.startedAt) / 1000).toFixed(1) : '0.0'
    const elapsedEl = el('span', 'auto-loading-elapsed', t("已耗时 {0}s", secInit))
    elapsedEl.id = 'autoAssignElapsed'
    top.append(titleWrap, elapsedEl)
    loadCard.appendChild(top)

    const prog = el('div', 'auto-progress')
    prog.appendChild(el('div', 'auto-progress-bar'))
    loadCard.appendChild(prog)

    const steps = el('div', 'auto-steps')
    const passedStep1 = st.startedAt && (Date.now() - st.startedAt) >= 900
    const s1 = el('span', 'auto-step ' + (passedStep1 ? 'done' : 'active'), t("1. 盘点可用模型与延迟"))
    s1.id = 'autoStep1'
    const s2 = el('span', 'auto-step ' + (passedStep1 ? 'active' : ''), t("2. 调用模型评估"))
    s2.id = 'autoStep2'
    const s3 = el('span', 'auto-step', t("3. 白名单与防倒挂校验"))
    s3.id = 'autoStep3'
    steps.append(s1, s2, s3)
    loadCard.appendChild(steps)

    const loadActs = el('div', 'btns')
    if (st.evaluatorModel !== 'heuristic') {
      const fastBtn = el('button', 'btn btn-xs', t("改用本地规则（秒出）"))
      fastBtn.type = 'button'
      fastBtn.addEventListener('click', () => {
        st.evaluatorModel = 'heuristic'
        st.openPicker = false
        void runAutoAssignEvaluation()
      })
      loadActs.appendChild(fastBtn)
    }
    const abortBtn = el('button', 'btn btn-xs', t("取消评估"))
    abortBtn.type = 'button'
    abortBtn.dataset.action = 'autoAssignCancel'
    abortBtn.addEventListener('click', cancelAutoAssignEvaluation)
    loadActs.appendChild(abortBtn)
    loadCard.appendChild(loadActs)
    box.appendChild(loadCard)

    if (!st.result) {
      const skelList = el('div', 'auto-skeleton-list')
      for (let i = 0; i < 4; i++) skelList.appendChild(el('div', 'auto-skeleton'))
      box.appendChild(skelList)
    }
  }
  if (st.error) {
    box.appendChild(el('div', 'err', st.error))
  }

  if (st.result && st.result.plan) {
    if (!st.draftPlan) st.draftPlan = JSON.parse(JSON.stringify(st.result.plan))
    const r = st.result
    const origPlan = r.plan
    const plan = st.draftPlan
    const gw = lastHybridData?.gatewayStatus || {}
    const reasons = r.reasons || {}
    const isEdited = JSON.stringify(plan) !== JSON.stringify(origPlan)

    const badges = el('div', 'sim-result-badges')
    badges.appendChild(el('span', 'tag ' + (r.method === 'llm' ? 'ok' : 'accent'), r.method === 'llm' ? t("模型评估") : t("本地规则")))
    if (r.evaluatorLabel) {
      const effText = r.evaluatorReasoning ? (' (' + (formatEffortBadge(r.evaluatorReasoning) || r.evaluatorReasoning) + ')') : ''
      badges.appendChild(el('span', 'tag', r.evaluatorLabel + effText))
    }
    if (r.latencyMs) badges.appendChild(el('span', 'tag', (r.latencyMs >= 1000 ? ((r.latencyMs / 1000).toFixed(1) + 's') : (r.latencyMs + 'ms'))))
    if (r.inventory) {
      badges.appendChild(el('span', 'tag', t("已盘点 {0} 个第三方模型 · {1} 个原生模型族", r.inventory.thirdPartyModelCount || 0, r.inventory.nativeFamilyCount || 0)))
    }
    if (isEdited) badges.appendChild(el('span', 'tag accent', t("已手动修改")))
    box.appendChild(badges)

    const fallbackReason = r.method !== 'llm' ? formatAutoAssignFallbackReason(r) : ''
    if (fallbackReason) {
      box.appendChild(el('div', 'muted', t("模型评估不可用，已自动回退本地规则：{0}", fallbackReason)))
    }
    if (Array.isArray(r.adjustments) && r.adjustments.length > 0) {
      box.appendChild(el('div', 'muted', t("已自动修正 {0} 处无效或倒挂模型", r.adjustments.length)))
    }
    if (r.summary) {
      box.appendChild(el('div', 'sim-result', r.summary))
    }
    box.appendChild(el('div', 'muted', t("可点击各项直接微调，确认后一键应用")))

    const curRoles = cfg.swarmRoleModels || {}
    const curEscW = cfg.swarmRoleEscalation?.worker || {}
    const curFb = Array.isArray(cfg.swarmQuotaFallback?.fallbackChain) ? cfg.swarmQuotaFallback.fallbackChain : []
    const curClf = String(cfg.swarmRoleClassifier?.model || '')

    if (!plan.swarmRoleModels) plan.swarmRoleModels = { verifier: '', researcher: '', monitor: '', narrator: '' }
    if (!plan.swarmRoleEffort) plan.swarmRoleEffort = {}
    if (!plan.swarmRoleEscalation) plan.swarmRoleEscalation = {}
    if (!plan.swarmRoleEscalation.worker) plan.swarmRoleEscalation.worker = { lowModel: '', highModel: '', maxModel: '' }
    if (!plan.swarmQuotaFallback) plan.swarmQuotaFallback = { fallbackModel: '', fallbackChain: [] }
    if (!Array.isArray(plan.swarmQuotaFallback.fallbackChain)) plan.swarmQuotaFallback.fallbackChain = []
    if (!plan.swarmRoleClassifier) plan.swarmRoleClassifier = { model: '' }

    const renderInlinePickerMenu = (pickerId, opts, currentVal, onSelect) => {
      if (st.openPlanPicker !== pickerId) return null
      const menu = el('div', 'tier-menu')
      menu.dataset.menuFor = 'autoPlan:' + pickerId
      for (const opt of opts) {
        const b = el('button', 'tier-opt' + (opt.value === currentVal ? ' active' : ''), opt.label)
        b.type = 'button'
        b.addEventListener('click', () => {
          st.openPlanPicker = ''
          onSelect(opt.value)
          renderAutoAssignDrawer()
        })
        menu.appendChild(b)
      }
      return menu
    }

    const list = el('div', 'auto-plan-list' + (st.loading ? ' is-stale' : ''))

    const addEditableRoleCard = ({ key, title, roleKind, curModelVal, liveModelVal, origModelVal, onModelChange, reason }) => {
      const opts = buildSwarmWorkerOptions(lastCatalogData, gw, curModelVal, roleKind)
      const activeOpt = opts.find(o => o.value === curModelVal) || { value: curModelVal, label: formatAutoAssignModel(curModelVal) }
      if (!plan.swarmRoleEffort[key]) plan.swarmRoleEffort[key] = { mode: (key === 'monitor' || key === 'narrator') ? 'fixed' : 'auto' }
      const planEffort = plan.swarmRoleEffort[key]
      const effMode = planEffort.mode === 'fixed' ? 'fixed' : 'auto'
      const liveEffMode = cfg.swarmRoleEffort?.[key]?.mode || effMode
      const origEffMode = origPlan.swarmRoleEffort?.[key]?.mode || effMode
      const changedLive = String(liveModelVal || '') !== String(curModelVal || '') || liveEffMode !== effMode
      const editedLocal = String(origModelVal || '') !== String(curModelVal || '') || origEffMode !== effMode

      const card = el('div', 'auto-plan-item')
      const top = el('div', 'auto-plan-top')
      const roleSpan = el('span', 'auto-plan-role', title)
      if (editedLocal) roleSpan.appendChild(el('span', 'tag accent', t("已手动修改")))
      else if (changedLive) roleSpan.appendChild(el('span', 'tag warn', t("变更")))

      const ctrls = el('div', 'auto-plan-controls')
      const trig = el('button', 'btn btn-xs tier-trigger', activeOpt.label)
      trig.type = 'button'
      trig.title = activeOpt.label
      trig.disabled = st.applying
      trig.addEventListener('click', () => {
        st.openPlanPicker = st.openPlanPicker === key ? '' : key
        renderAutoAssignDrawer()
      })
      const modeBtn = el('button', 'btn btn-xs', effMode === 'fixed' ? t("固定") : t("自动"))
      modeBtn.type = 'button'
      modeBtn.disabled = st.applying
      modeBtn.addEventListener('click', () => {
        planEffort.mode = effMode === 'fixed' ? 'auto' : 'fixed'
        renderAutoAssignDrawer()
      })
      ctrls.append(trig, modeBtn)
      if (planEffort.minEffort || planEffort.maxEffort) {
        ctrls.appendChild(el('span', 'tag', (formatEffortBadge(planEffort.minEffort) || '…') + ' – ' + (formatEffortBadge(planEffort.maxEffort) || '…')))
      }
      top.append(roleSpan, ctrls)
      card.appendChild(top)
      const menu = renderInlinePickerMenu(key, opts, curModelVal, val => {
        // The evaluator's effort bounds were validated for its own model choice only
        delete planEffort.minEffort
        delete planEffort.maxEffort
        onModelChange(val)
      })
      if (menu) card.appendChild(menu)
      if (reason) card.appendChild(el('div', 'auto-plan-reason', reason))
      list.appendChild(card)
    }

    addEditableRoleCard({
      key: 'worker',
      title: t("默认力工 (worker)"),
      roleKind: 'worker',
      curModelVal: String(plan.defaultSwarmWorkerModel || ''),
      liveModelVal: cfg.defaultSwarmWorkerModel,
      origModelVal: origPlan.defaultSwarmWorkerModel,
      onModelChange: val => { plan.defaultSwarmWorkerModel = val },
      reason: reasons.worker,
    })

    // Worker escalation card (low / high / max individually editable)
    {
      const planEscW = plan.swarmRoleEscalation.worker
      const origEscW = origPlan.swarmRoleEscalation?.worker || {}
      const escEdited = String(origEscW.lowModel || '') !== String(planEscW.lowModel || '')
        || String(origEscW.highModel || '') !== String(planEscW.highModel || '')
        || String(origEscW.maxModel || '') !== String(planEscW.maxModel || '')
      const escChanged = String(curEscW.lowModel || '') !== String(planEscW.lowModel || '')
        || String(curEscW.highModel || '') !== String(planEscW.highModel || '')
        || String(curEscW.maxModel || '') !== String(planEscW.maxModel || '')

      const card = el('div', 'auto-plan-item')
      const top = el('div', 'auto-plan-top')
      const roleSpan = el('span', 'auto-plan-role', t("默认力工 (worker) · 升降档"))
      if (escEdited) roleSpan.appendChild(el('span', 'tag accent', t("已手动修改")))
      else if (escChanged) roleSpan.appendChild(el('span', 'tag warn', t("变更")))
      top.appendChild(roleSpan)
      card.appendChild(top)

      const subRows = el('div', 'auto-sub-rows')
      for (const [field, pickerId, lbl, emptyLbl] of [
        ['lowModel', 'workerLow', t("低 (low)"), t("同模型自动降档")],
        ['highModel', 'workerHigh', t("高 (high)"), t("不切换（沿用主模型）")],
        ['maxModel', 'workerMax', t("极高 (max)"), t("同模型自动升档")],
      ]) {
        const curVal = String(planEscW[field] || '')
        const opts = buildSwarmWorkerOptions(lastCatalogData, gw, curVal, 'custom', emptyLbl)
        const activeOpt = opts.find(o => o.value === curVal) || opts[0]
        const sRow = el('div', 'auto-sub-row')
        sRow.appendChild(el('span', 'auto-sub-lbl', lbl))
        const trig = el('button', 'btn btn-xs tier-trigger', activeOpt.label)
        trig.type = 'button'
        trig.title = activeOpt.label
        trig.disabled = st.applying
        trig.addEventListener('click', () => {
          st.openPlanPicker = st.openPlanPicker === pickerId ? '' : pickerId
          renderAutoAssignDrawer()
        })
        sRow.appendChild(trig)
        subRows.appendChild(sRow)
        const menu = renderInlinePickerMenu(pickerId, opts, curVal, val => { planEscW[field] = val })
        if (menu) subRows.appendChild(menu)
      }
      card.appendChild(subRows)
      if (reasons.workerEscalation) card.appendChild(el('div', 'auto-plan-reason', reasons.workerEscalation))
      list.appendChild(card)
    }

    addEditableRoleCard({
      key: 'verifier',
      title: t("审查/验收 (verifier)"),
      roleKind: 'verifier',
      curModelVal: String(plan.swarmRoleModels.verifier || ''),
      liveModelVal: curRoles.verifier,
      origModelVal: origPlan.swarmRoleModels?.verifier,
      onModelChange: val => { plan.swarmRoleModels.verifier = val },
      reason: reasons.verifier,
    })
    addEditableRoleCard({
      key: 'researcher',
      title: t("调研/规划 (researcher)"),
      roleKind: 'researcher',
      curModelVal: String(plan.swarmRoleModels.researcher || ''),
      liveModelVal: curRoles.researcher,
      origModelVal: origPlan.swarmRoleModels?.researcher,
      onModelChange: val => { plan.swarmRoleModels.researcher = val },
      reason: reasons.researcher,
    })
    addEditableRoleCard({
      key: 'monitor',
      title: t("监控 (monitor)"),
      roleKind: 'monitor',
      curModelVal: String(plan.swarmRoleModels.monitor || ''),
      liveModelVal: curRoles.monitor,
      origModelVal: origPlan.swarmRoleModels?.monitor,
      onModelChange: val => { plan.swarmRoleModels.monitor = val },
      reason: reasons.monitor,
    })
    addEditableRoleCard({
      key: 'narrator',
      title: t("解说 (narrator)"),
      roleKind: 'narrator',
      curModelVal: String(plan.swarmRoleModels.narrator || ''),
      liveModelVal: curRoles.narrator,
      origModelVal: origPlan.swarmRoleModels?.narrator,
      onModelChange: val => { plan.swarmRoleModels.narrator = val },
      reason: reasons.narrator,
    })

    // Editable fallbackChain card
    {
      const chain = plan.swarmQuotaFallback.fallbackChain
      const origChain = Array.isArray(origPlan.swarmQuotaFallback?.fallbackChain) ? origPlan.swarmQuotaFallback.fallbackChain : []
      const fbEdited = JSON.stringify(origChain) !== JSON.stringify(chain)
      const fbChanged = JSON.stringify(curFb) !== JSON.stringify(chain)

      const card = el('div', 'auto-plan-item')
      const top = el('div', 'auto-plan-top')
      const roleSpan = el('span', 'auto-plan-role', t("配额兜底链"))
      if (fbEdited) roleSpan.appendChild(el('span', 'tag accent', t("已手动修改")))
      else if (fbChanged) roleSpan.appendChild(el('span', 'tag warn', t("变更")))
      top.appendChild(roleSpan)
      if (chain.length < 6) {
        const addBtn = el('button', 'btn btn-xs', t("+ 添加兜底"))
        addBtn.type = 'button'
        addBtn.disabled = st.applying
        addBtn.addEventListener('click', () => {
          st.openPlanPicker = st.openPlanPicker === 'fallbackAdd' ? '' : 'fallbackAdd'
          renderAutoAssignDrawer()
        })
        top.appendChild(addBtn)
      }
      card.appendChild(top)

      const chips = el('div', 'auto-fb-chips')
      if (chain.length === 0) {
        chips.appendChild(el('span', 'muted', '—'))
      } else {
        chain.forEach((mId, idx) => {
          const chip = el('span', 'auto-fb-chip')
          chip.appendChild(el('span', '', (idx + 1) + '. ' + formatShortModel(mId)))
          const rmBtn = el('button', '', '×')
          rmBtn.type = 'button'
          rmBtn.disabled = st.applying
          rmBtn.addEventListener('click', () => {
            plan.swarmQuotaFallback.fallbackChain = chain.filter((_, i) => i !== idx)
            plan.swarmQuotaFallback.fallbackModel = plan.swarmQuotaFallback.fallbackChain[0] || ''
            renderAutoAssignDrawer()
          })
          chip.appendChild(rmBtn)
          chips.appendChild(chip)
        })
      }
      card.appendChild(chips)

      if (st.openPlanPicker === 'fallbackAdd') {
        const allFbOpts = buildSwarmWorkerOptions(lastCatalogData, gw, '', 'custom', '')
          .filter(o => o.value && o.value !== '__follow_main__' && !chain.includes(o.value))
        const menu = renderInlinePickerMenu('fallbackAdd', allFbOpts, '', val => {
          if (val && !chain.includes(val) && chain.length < 6) {
            plan.swarmQuotaFallback.fallbackChain = [...chain, val]
            plan.swarmQuotaFallback.fallbackModel = plan.swarmQuotaFallback.fallbackChain[0] || ''
          }
        })
        if (menu) card.appendChild(menu)
      }
      if (reasons.quotaFallback) card.appendChild(el('div', 'auto-plan-reason', reasons.quotaFallback))
      list.appendChild(card)
    }

    // Editable Hook classifier model card
    {
      const planClf = String(plan.swarmRoleClassifier.model || '')
      const origClf = String(origPlan.swarmRoleClassifier?.model || '')
      const clfOpts = buildClassifierModelOptions(lastCatalogData, planClf)
      const activeClf = clfOpts.find(o => o.value === planClf) || clfOpts[0]
      const clfEdited = origClf !== planClf
      const clfChanged = curClf !== planClf

      const card = el('div', 'auto-plan-item')
      const top = el('div', 'auto-plan-top')
      const roleSpan = el('span', 'auto-plan-role', t("Hook 评估用模型"))
      if (clfEdited) roleSpan.appendChild(el('span', 'tag accent', t("已手动修改")))
      else if (clfChanged) roleSpan.appendChild(el('span', 'tag warn', t("变更")))
      const trig = el('button', 'btn btn-xs tier-trigger', activeClf.label)
      trig.type = 'button'
      trig.title = activeClf.label
      trig.disabled = st.applying
      trig.addEventListener('click', () => {
        st.openPlanPicker = st.openPlanPicker === 'classifier' ? '' : 'classifier'
        renderAutoAssignDrawer()
      })
      top.append(roleSpan, trig)
      card.appendChild(top)
      const menu = renderInlinePickerMenu('classifier', clfOpts, planClf, val => { plan.swarmRoleClassifier.model = val })
      if (menu) card.appendChild(menu)
      if (reasons.classifier) card.appendChild(el('div', 'auto-plan-reason', reasons.classifier))
      list.appendChild(card)
    }

    box.appendChild(list)

    const foot = el('div', 'btns')
    const applyBtn = el('button', 'btn primary', st.applying ? t("应用中…") : t("一键应用此方案"))
    applyBtn.type = 'button'
    applyBtn.dataset.action = 'autoAssignApply'
    applyBtn.disabled = st.applying || st.loading
    applyBtn.addEventListener('click', async () => {
      st.applying = true
      st.error = ''
      syncAutoAssignTriggerBtn()
      renderAutoAssignDrawer()
      try {
        const saveRes = await postApi('/api/hybrid/config', buildAutoAssignPatch(plan))
        if (saveRes && saveRes.ok === false) {
          st.applying = false
          st.error = t("保存失败：") + (saveRes.error || 'unknown')
          syncAutoAssignTriggerBtn()
          renderAutoAssignDrawer()
          return
        }
        setRoutingNote(t("已应用智能自动分配方案"), false)
        closeAutoAssignDrawer()
        await tick(true)
      } catch (e) {
        st.applying = false
        st.error = t("保存失败：") + (e?.message || e)
        syncAutoAssignTriggerBtn()
        renderAutoAssignDrawer()
      }
    })
    foot.appendChild(applyBtn)
    if (isEdited) {
      const resetDraftBtn = el('button', 'btn', t("还原推荐"))
      resetDraftBtn.type = 'button'
      resetDraftBtn.disabled = st.applying || st.loading
      resetDraftBtn.addEventListener('click', () => {
        st.draftPlan = JSON.parse(JSON.stringify(origPlan))
        st.openPlanPicker = ''
        renderAutoAssignDrawer()
      })
      foot.appendChild(resetDraftBtn)
    }
    const cancelBtn = el('button', 'btn', t("取消"))
    cancelBtn.type = 'button'
    cancelBtn.addEventListener('click', closeAutoAssignDrawer)
    foot.appendChild(cancelBtn)
    box.appendChild(foot)
  }

  wrap.replaceChildren(box)
}

function ensureSimForm() {
  const wrap = document.getElementById('simFormWrap')
  if (!wrap || simInitialized) return
  simInitialized = true
  const head = el('div', 'head')
  const simTitle = el('h2', '', t("路由模拟测试"))
  simTitle.title = simTitle.textContent
  head.appendChild(simTitle)
  wrap.appendChild(head)
  const nameField = el('div', 'field')
  nameField.appendChild(el('label', 'field-label', t("工蜂名 (name)")))
  const nameInp = el('input', 'ws-input')
  nameInp.id = 'simNameInput'
  nameInp.type = 'text'
  nameInp.placeholder = 'arch-reviewer'
  nameField.appendChild(nameInp)
  const briefField = el('div', 'field')
  briefField.appendChild(el('label', 'field-label', t("任务描述 (brief)")))
  const briefInp = el('textarea', 'ws-input')
  briefInp.id = 'simBriefInput'
  briefInp.placeholder = t("输入任务描述以预览角色识别、升降档与配额联动结果")
  briefField.appendChild(briefInp)
  const actRow = el('div', 'btns')
  const runBtn = el('button', 'btn primary', t("模拟测试"))
  runBtn.id = 'simRunBtn'
  runBtn.type = 'button'
  runBtn.addEventListener('click', async () => {
    const nVal = String(nameInp.value || '').trim()
    const bVal = String(briefInp.value || '').trim()
    if (!nVal && !bVal) {
      simError = t("请至少输入工蜂名或任务描述")
      simResult = null
      renderSimResult()
      return
    }
    simRunning = true
    simError = ''
    runBtn.disabled = true
    runBtn.textContent = t("评估中…")
    try {
      const res = await postApi('/api/hybrid/test-role-classify', { name: nVal, brief: bVal })
      if (res && res.ok) {
        simResult = res
        simError = ''
      } else {
        simResult = null
        simError = res?.error || 'unknown'
      }
    } catch (e) {
      simResult = null
      simError = e.message
    } finally {
      simRunning = false
      runBtn.disabled = false
      runBtn.textContent = t("模拟测试")
      renderSimResult()
    }
  })
  actRow.appendChild(runBtn)
  const resBox = el('div')
  resBox.id = 'simResultBox'
  wrap.append(nameField, briefField, actRow, resBox)
  ensureBentoChrome(document.getElementById('routingSimCard'), 'routing', 'simulator', 4)
  renderSimResult()
}

function renderSimResult() {
  const box = document.getElementById('simResultBox')
  if (!box) return
  if (simError) {
    box.replaceChildren(el('div', 'err', t("模拟失败：") + simError))
    return
  }
  if (!simResult) {
    box.replaceChildren()
    return
  }
  const r = simResult
  const card = el('div', 'sim-result')
  const badges = el('div', 'sim-result-badges')
  const roleText = r.roleLabel ? (r.roleLabel + ' (' + r.role + ')') : r.role
  badges.appendChild(el('span', 'tag ' + (r.isCustomRole ? 'custom' : 'local'), r.complexity ? (roleText + ' · ' + r.complexity) : roleText))
  if (r.escalated === 'up') badges.appendChild(el('span', 'tag accent', t("升档")))
  else if (r.escalated === 'down') badges.appendChild(el('span', 'tag', t("降档")))
  if (r.snappedEffort) badges.appendChild(el('span', 'tag effort', formatEffortBadge(r.snappedEffort)))
  const qa = r.quotaAction || (r.quotaFallback ? 'fallback' : 'none')
  if (qa === 'fallback') badges.appendChild(el('span', 'tag quota-fb', t("配额兜底")))
  else if (qa === 'soft_effort_downshift') badges.appendChild(el('span', 'tag warn', t("配额降档")))
  else if (qa === 'soft_model_stepdown') badges.appendChild(el('span', 'tag warn', t("配额降配")))
  if (r.method) badges.appendChild(el('span', 'tag', r.method + (r.latencyMs ? ' · ' + Math.round(r.latencyMs) + 'ms' : '')))
  card.appendChild(badges)
  const routeParts = []
  if (r.escalationFrom && r.escalated) routeParts.push(r.escalationFrom + ' → ')
  if (r.originalModel && qa !== 'none') routeParts.push(r.originalModel + ' → ')
  card.appendChild(el('div', 'log-route', routeParts.join('') + (r.targetModel || t("跟随主会话"))))
  if (r.originalModel && r.quotaRemaining !== null && r.quotaRemaining !== undefined && qa !== 'none') {
    card.appendChild(el('div', 'muted', t("原定 {0} 剩余 {1}%", r.originalModel, Math.round(r.quotaRemaining * 100))))
  }
  if (r.reason) card.appendChild(el('div', 'muted', r.reason))
  box.replaceChildren(card)
}

function renderRoutingLog() {
  const box = document.getElementById('routingLogBox')
  if (!box) return
  const routingLogSig = JSON.stringify([routingLogEntries, routingLogLoading, routingLogError])
  if (routingLogSig === lastRoutingLogSig) return
  lastRoutingLogSig = routingLogSig
  const prevLogScrollTop = captureScrollTop(box, '.log-list')
  const nodes = []
  const logHead = el('div', 'head')
  const headLeft = el('div', 'head-left')
  const grip = el('span', 'bento-grip', '⋮⋮')
  grip.title = t("拖拽调整卡片顺序")
  const titleEl = el('h2', '', t("路由记录"))
  titleEl.id = 'routingLogTitle'
  titleEl.title = titleEl.textContent
  headLeft.append(grip, titleEl)
  if (Array.isArray(routingLogEntries)) {
    const countEl = el('span', 'conn', String(routingLogEntries.length))
    countEl.id = 'routingLogCount'
    headLeft.appendChild(countEl)
  }
  const headRight = el('div', 'btns')
  const logRefreshBtn = el('button', 'btn btn-xs', routingLogLoading ? t("刷新中…") : t("刷新"))
  logRefreshBtn.type = 'button'
  logRefreshBtn.disabled = routingLogLoading
  logRefreshBtn.dataset.action = 'refreshRoutingLog'
  logRefreshBtn.addEventListener('click', () => {
    if (!routingLogLoading) void fetchRoutingLog()
  })
  const spanBtn = el('button', 'bento-span-btn', '⤢')
  spanBtn.type = 'button'
  spanBtn.dataset.spanFor = 'routing-log'
  spanBtn.title = t("切换卡片宽度")
  headRight.append(logRefreshBtn, spanBtn)
  logHead.append(headLeft, headRight)
  nodes.push(logHead)
  if (routingLogError) {
    nodes.push(el('div', 'err', t("加载路由记录失败：") + routingLogError))
  } else if (!Array.isArray(routingLogEntries)) {
    nodes.push(el('div', 'muted', t("读取状态中…")))
  } else if (!routingLogEntries.length) {
    nodes.push(el('div', 'log-empty muted', t("暂无路由记录")))
  } else {
    const logList = el('div', 'log-list')
    for (const entry of routingLogEntries.slice(0, 30)) {
      const item = el('div', 'log-item')
      const workerName = String(entry?.workerName || 'worker')
      const role = String(entry?.role || 'worker')
      const roleLabel = String(entry?.roleLabel || '')
      const isCustomRole = Boolean(entry?.isCustomRole)
      const complexity = String(entry?.complexity || '').trim()
      const escalated = String(entry?.escalated || '').trim()
      const escalationFrom = String(entry?.escalationFrom || '').trim()
      const snappedEffort = String(entry?.snappedEffort || '').trim()
      const quotaFallback = Boolean(entry?.quotaFallback)
      const quotaAction = String(entry?.quotaAction || (quotaFallback ? 'fallback' : 'none'))
      const originalModel = String(entry?.originalModel || '').trim()
      const quotaRemaining = typeof entry?.quotaRemaining === 'number' && Number.isFinite(entry.quotaRemaining)
        ? entry.quotaRemaining
        : null
      const method = String(entry?.method || '')
      const resolvedModel = String(entry?.resolvedModel || '')
      const latencyMs = Number(entry?.latencyMs)
      const reason = String(entry?.reason || '')
      const classifierModel = String(entry?.classifierModel || '')
      const explicitModel = String(entry?.explicitModel || '')
      const overwritten = Boolean(entry?.overwritten)
      const at = String(entry?.at || '')

      const top = el('div', 'log-top')
      const left = el('div', 'log-main')
      left.appendChild(el('span', 'log-name', workerName))
      if (overwritten) {
        const dot = el('span', 'dot ok')
        dot.title = t("覆写")
        left.appendChild(dot)
      }
      const roleDisplay = roleLabel || role
      const roleKey = role.toLowerCase()
      const roleTone = isCustomRole
        ? 'role-custom'
        : (roleKey === 'worker' ? 'role-worker'
          : (roleKey === 'verifier' ? 'role-verifier'
            : (roleKey === 'researcher' ? 'role-researcher' : 'role-muted')))
      left.appendChild(el('span', 'log-role-badge ' + roleTone, roleDisplay))
      if (complexity) left.appendChild(el('span', 'tag effort', complexity))
      if (escalated === 'up') {
        const et = el('span', 'tag accent', t("升档"))
        if (escalationFrom) et.title = escalationFrom
        left.appendChild(et)
      } else if (escalated === 'down') {
        const et = el('span', 'tag', t("降档"))
        if (escalationFrom) et.title = escalationFrom
        left.appendChild(et)
      }
      if (snappedEffort) left.appendChild(el('span', 'tag effort', formatEffortBadge(snappedEffort)))
      let fallbackNote = ''
      if (quotaAction !== 'none' || quotaFallback) {
        if (originalModel && quotaRemaining !== null) {
          fallbackNote = t("原定 {0} 剩余 {1}%", originalModel, Math.round(quotaRemaining * 100))
        } else if (originalModel) {
          fallbackNote = t("原定 {0}", originalModel)
        }
        const badgeTxt = quotaAction === 'soft_effort_downshift'
          ? t("配额降档")
          : (quotaAction === 'soft_model_stepdown' ? t("配额降配") : t("配额兜底"))
        const fbTag = el('span', 'tag quota-fb', badgeTxt)
        if (fallbackNote) fbTag.title = fallbackNote
        left.appendChild(fbTag)
      }
      const metaParts = []
      if (method) metaParts.push(method)
      if (Number.isFinite(latencyMs) && latencyMs >= 0) {
        metaParts.push(latencyMs >= 1000 ? (latencyMs / 1000).toFixed(1) + 's' : Math.round(latencyMs) + 'ms')
      }
      top.append(left, el('span', 'log-meta', metaParts.join(' · ')))
      const routeText = (quotaAction !== 'none' || quotaFallback) && originalModel
        ? (originalModel + ' → ' + (resolvedModel || t("跟随主会话")))
        : (resolvedModel || t("跟随主会话"))
      const routeLine = el('div', 'log-route', routeText)
      const titleParts = []
      if (overwritten) titleParts.push(t("覆写"))
      if (fallbackNote) titleParts.push(fallbackNote)
      if (escalationFrom && escalated) titleParts.push('escalation: ' + escalationFrom)
      if (snappedEffort) titleParts.push('effort: ' + snappedEffort)
      if (complexity) titleParts.push('complexity: ' + complexity)
      if (reason) titleParts.push(reason)
      if (classifierModel) titleParts.push('classifier: ' + classifierModel)
      if (explicitModel) titleParts.push('explicit: ' + explicitModel)
      if (at) titleParts.push(at)
      item.title = titleParts.join(' | ')
      item.append(top, routeLine)
      logList.appendChild(item)
    }
    nodes.push(logList)
  }
  box.replaceChildren(...nodes)
  ensureBentoChrome(document.getElementById('routingLogCard'), 'routing', 'routing-log', 4)
  restoreScrollTop(box, '.log-list', prevLogScrollTop)
}

function renderRoutingPanel(h, catalog) {
  const rolesBox = document.getElementById('rolesList')
  const classifierBox = document.getElementById('swarmClassifierBox')
  const quotaBox = document.getElementById('swarmQuotaFallbackBox')
  if (!rolesBox && !classifierBox && !quotaBox) return
  const savedRolesScroll = captureMenuScroll(rolesBox)
  const savedClassifierScroll = captureMenuScroll(classifierBox)
  const savedQuotaScroll = captureMenuScroll(quotaBox)

  const cfg = h?.hybridConfig || {}
  const gw = h?.gatewayStatus || {}
  const nq = getEffectiveNativeQuota(h)
  const swarmRoles = (cfg.swarmRoleModels && typeof cfg.swarmRoleModels === 'object') ? cfg.swarmRoleModels : {}
  const swarmEffortAll = readNormalizedRoleEffort(cfg.swarmRoleEffort)
  const swarmEscAll = readNormalizedRoleEscalation(cfg.swarmRoleEscalation)
  const customRoles = Array.isArray(cfg.swarmCustomRoles) ? cfg.swarmCustomRoles : []
  const qf = readNormalizedQuotaFallback(cfg.swarmQuotaFallback)
  const effortBoundOpts = buildEffortBoundOptions()
  const swarmHint = t("未显式指定 model 的 /swarm 成员按角色自动路由（支持第三方全档位与原生模型；主控跟随主会话选择器，显式指定的 model 优先保留）")

  const saveConfigPatch = async patch => {
    try {
      const res = await postApi('/api/hybrid/config', patch)
      if (res && res.ok === false && res.error) setRoutingNote(t("更新失败：") + res.error, true)
      await tick(true)
    } catch (e) {
      setRoutingNote(t("更新失败：") + e.message, true)
    }
  }

  const saveBuiltinRoleEffort = async (roleKey, patchEntry) => {
    const merged = { ...swarmEffortAll[roleKey], ...patchEntry }
    if (merged.minEffort && merged.maxEffort) {
      const minIdx = ALL_EFFORTS.indexOf(merged.minEffort)
      const maxIdx = ALL_EFFORTS.indexOf(merged.maxEffort)
      if (minIdx > maxIdx) {
        if (Object.hasOwn(patchEntry, 'maxEffort') && !Object.hasOwn(patchEntry, 'minEffort')) merged.minEffort = merged.maxEffort
        else merged.maxEffort = merged.minEffort
      }
    }
    await saveConfigPatch({ swarmRoleEffort: { [roleKey]: merged } })
  }
  const saveCustomRoleUpdate = async (roleId, updater) => {
    const nextList = customRoles.map(r => (r.id === roleId ? updater({ ...r, effort: { ...(r.effort || {}) }, escalation: { ...(r.escalation || {}) } }) : r))
    await saveConfigPatch({ swarmCustomRoles: nextList })
  }

  const builtinRoleLabels = {
    worker: t("默认力工 (worker)"),
    verifier: t("审查/验收 (verifier)"),
    researcher: t("调研/规划 (researcher)"),
    monitor: t("监控 (monitor)"),
    narrator: t("解说 (narrator)"),
  }

  if (rolesBox) {
    const roleSpecs = [
      { key: 'worker', isCustom: false, label: builtinRoleLabels.worker, val: String(cfg.defaultSwarmWorkerModel || ''), effort: swarmEffortAll.worker, escalation: swarmEscAll.worker },
      { key: 'verifier', isCustom: false, label: builtinRoleLabels.verifier, val: String(swarmRoles.verifier || ''), effort: swarmEffortAll.verifier, escalation: swarmEscAll.verifier },
      { key: 'researcher', isCustom: false, label: builtinRoleLabels.researcher, val: String(swarmRoles.researcher || ''), effort: swarmEffortAll.researcher, escalation: swarmEscAll.researcher },
      { key: 'monitor', isCustom: false, label: builtinRoleLabels.monitor, val: String(swarmRoles.monitor || ''), effort: swarmEffortAll.monitor, escalation: swarmEscAll.monitor },
      { key: 'narrator', isCustom: false, label: builtinRoleLabels.narrator, val: String(swarmRoles.narrator || ''), effort: swarmEffortAll.narrator, escalation: swarmEscAll.narrator },
      ...customRoles.map(r => ({
        key: r.id,
        isCustom: true,
        raw: r,
        label: r.label || r.id,
        description: r.description || '',
        val: String(r.model || ''),
        effort: {
          mode: r.effort?.mode === 'fixed' ? 'fixed' : 'auto',
          minEffort: r.effort?.minEffort || '',
          maxEffort: r.effort?.maxEffort || '',
        },
        escalation: {
          lowModel: r.escalation?.lowModel || '',
          highModel: r.escalation?.highModel || '',
          maxModel: r.escalation?.maxModel || '',
        },
      })),
    ]

    const roleNodes = []
    for (const spec of roleSpecs) {
      const pickerId = spec.key === 'worker' ? 'swarmWorker' : (spec.isCustom ? 'swarmCustom:' + spec.key : 'swarmRole:' + spec.key)
      const roleOpts = buildSwarmWorkerOptions(catalog, gw, spec.val, spec.isCustom ? 'custom' : spec.key)
      const roleActive = roleOpts.find(o => o.value === spec.val) || roleOpts[0]
      const hasConfiguredModel = Boolean(spec.val && spec.val !== '__follow_main__')
      const card = el('div', 'role-card')
      card.dataset.role = spec.key

      const head = el('div', 'role-card-head')
      const titleWrap = el('div', 'role-card-title')
      const titleEl = el('span', 'role-title-txt', spec.label)
      titleEl.title = swarmHint
      titleWrap.appendChild(titleEl)
      if (spec.isCustom) {
        titleWrap.appendChild(el('span', 'tag custom', t("自定义")))
        titleWrap.appendChild(el('span', 'tag', spec.key))
      }
      const qBadge = buildRoleQuotaBadge(nq, spec.val, qf)
      if (qBadge) titleWrap.appendChild(qBadge)
      if (hasConfiguredModel) {
        titleWrap.appendChild(el('span', 'tag effort', formatEffortRangeBadge(spec.effort)))
      }
      head.appendChild(titleWrap)
      if (spec.isCustom) {
        const cBtns = el('div', 'btns')
        const editBtn = el('button', 'btn btn-xs', t("编辑"))
        editBtn.type = 'button'
        editBtn.addEventListener('click', () => {
          confirmDeleteRoleId = ''
          openCustomRoleEditor(spec.raw)
        })
        const isConf = confirmDeleteRoleId === spec.key
        const delBtn = el('button', 'btn btn-xs' + (isConf ? ' danger' : ''), isConf ? t("确认删除?") : t("删除"))
        delBtn.type = 'button'
        delBtn.addEventListener('click', () => {
          if (confirmDeleteRoleId !== spec.key) {
            confirmDeleteRoleId = spec.key
            renderRoutingPanel(lastHybridData, lastCatalogData)
            return
          }
          confirmDeleteRoleId = ''
          delBtn.disabled = true
          void saveConfigPatch({
            swarmCustomRoles: customRoles.filter(r => r.id !== spec.key),
            // Otherwise a role created later under the same id would pick up the old override
            ...(Object.hasOwn(qf.roleFallbacks, spec.key)
              ? { swarmQuotaFallback: { roleFallbacks: { [spec.key]: readRoleFallback({ roleFallbacks: {} }, spec.key) } } }
              : {}),
          })
        })
        cBtns.append(editBtn, delBtn)
        head.appendChild(cBtns)
      }
      card.appendChild(head)
      if (spec.isCustom && spec.description) card.appendChild(el('div', 'role-desc', spec.description))

      const modelRow = el('div', 'tier-row')
      modelRow.appendChild(el('span', 'tier-label', t("主路由模型")))
      const picker = el('div', 'tier-picker')
      const trig = el('button', 'btn tier-trigger', roleActive.label)
      trig.type = 'button'
      trig.dataset.picker = pickerId
      trig.title = (spec.val || roleActive.label) + ' · ' + swarmHint
      trig.addEventListener('click', () => {
        openTierPicker = openTierPicker === pickerId ? '' : pickerId
        renderRoutingPanel(lastHybridData, lastCatalogData)
      })
      picker.appendChild(trig)
      modelRow.appendChild(picker)
      card.appendChild(modelRow)

      if (openTierPicker === pickerId) {
        const menu = el('div', 'tier-menu')
        menu.dataset.menuFor = pickerId
        for (const opt of roleOpts) {
          const optBtn = el('button', 'tier-opt' + (opt.value === spec.val ? ' active' : ''), opt.label)
          optBtn.type = 'button'
          optBtn.addEventListener('click', () => {
            optBtn.disabled = true
            openTierPicker = ''
            if (spec.isCustom) {
              void saveCustomRoleUpdate(spec.key, r => ({ ...r, model: opt.value }))
            } else if (spec.key === 'worker') {
              void saveConfigPatch({ defaultSwarmWorkerModel: opt.value })
            } else {
              void saveConfigPatch({
                swarmRoleModels: {
                  verifier: String(swarmRoles.verifier || ''),
                  researcher: String(swarmRoles.researcher || ''),
                  monitor: String(swarmRoles.monitor || ''),
                  narrator: String(swarmRoles.narrator || ''),
                  [spec.key]: opt.value,
                },
              })
            }
          })
          menu.appendChild(optBtn)
        }
        card.appendChild(menu)
      }

      const escSummary = buildEscalationSummary(spec.escalation)
      const isEscOpen = Boolean(openRoleEscalation[spec.key])
      const strip = el('div', 'role-effort-strip')
      const leftControls = el('div', 'role-effort-bounds')
      if (hasConfiguredModel) {
        const modeSeg = el('div', 'seg seg-xs')
        for (const [modeVal, modeLabel] of [['auto', t("自动")], ['fixed', t("固定")]]) {
          const modeBtn = el('button', 'seg-btn' + (spec.effort.mode === modeVal ? ' active' : ''), modeLabel)
          modeBtn.type = 'button'
          modeBtn.dataset.effortMode = spec.key + ':' + modeVal
          modeBtn.addEventListener('click', () => {
            if (spec.effort.mode === modeVal) return
            modeBtn.disabled = true
            if (spec.isCustom) {
              void saveCustomRoleUpdate(spec.key, r => ({ ...r, effort: { ...r.effort, mode: modeVal } }))
            } else {
              void saveBuiltinRoleEffort(spec.key, { mode: modeVal })
            }
          })
          modeSeg.appendChild(modeBtn)
        }
        leftControls.appendChild(modeSeg)
        if (spec.effort.mode === 'auto') {
          for (const [boundField, boundLabel, curVal] of [
            ['minEffort', t("下限"), spec.effort.minEffort],
            ['maxEffort', t("上限"), spec.effort.maxEffort],
          ]) {
            const bPickerId = (boundField === 'minEffort' ? 'swarmEffortMin:' : 'swarmEffortMax:') + spec.key
            const bWrap = el('span', 'effort-bound-wrap')
            bWrap.appendChild(el('span', 'effort-bound-lbl', boundLabel))
            const activeBound = effortBoundOpts.find(o => o.value === curVal) || effortBoundOpts[0]
            const bTrig = el('button', 'btn btn-xs', activeBound.label)
            bTrig.type = 'button'
            bTrig.dataset.picker = bPickerId
            bTrig.addEventListener('click', () => {
              openTierPicker = openTierPicker === bPickerId ? '' : bPickerId
              renderRoutingPanel(lastHybridData, lastCatalogData)
            })
            bWrap.appendChild(bTrig)
            leftControls.appendChild(bWrap)
          }
        }
      }
      strip.appendChild(leftControls)

      const escCount = ['lowModel', 'highModel', 'maxModel'].filter(k => Boolean(String(spec.escalation?.[k] || '').trim())).length
      const escBtn = el('button', 'btn btn-xs role-esc-btn' + (isEscOpen || escCount ? ' has-esc' : ''))
      escBtn.type = 'button'
      escBtn.dataset.action = 'toggleEscalation:' + spec.key
      escBtn.title = escSummary ? (t("跨模型升降档") + ' · ' + escSummary) : t("跨模型升降档")
      escBtn.appendChild(document.createTextNode(t("跨模型升降档") + (escCount ? (' · ' + escCount) : '')))
      if (escSummary) escBtn.appendChild(el('span', 'sr-only', ' · ' + escSummary))
      escBtn.addEventListener('click', () => {
        openRoleEscalation[spec.key] = !openRoleEscalation[spec.key]
        renderRoutingPanel(lastHybridData, lastCatalogData)
      })
      strip.appendChild(escBtn)
      card.appendChild(strip)
      let hasLandingStrip = false
      if (hasConfiguredModel && (spec.effort.mode === 'auto' || Boolean(escSummary))) {
        const previewNode = buildRoleLandingPreviewNode(spec.val, spec.escalation, spec.effort, catalog, gw, nq)
        if (previewNode) {
          hasLandingStrip = true
          card.appendChild(previewNode)
        }
      }
      const hasOpenMenu = openTierPicker === pickerId
        || openTierPicker === ('swarmEffortMin:' + spec.key)
        || openTierPicker === ('swarmEffortMax:' + spec.key)
        || openTierPicker.startsWith('swarmEsc:' + spec.key + ':')
      const roleLayoutKind = spec.key === 'worker'
        ? 'full'
        : ((hasLandingStrip || isEscOpen || hasOpenMenu) ? 'medium' : 'compact')
      addClass(card, 'is-' + roleLayoutKind)
      card._roleLayoutKind = roleLayoutKind

      if (hasConfiguredModel && spec.effort.mode === 'auto') {
        for (const [boundField, curVal] of [['minEffort', spec.effort.minEffort], ['maxEffort', spec.effort.maxEffort]]) {
          const bPickerId = (boundField === 'minEffort' ? 'swarmEffortMin:' : 'swarmEffortMax:') + spec.key
          if (openTierPicker === bPickerId) {
            const menu = el('div', 'tier-menu')
            menu.dataset.menuFor = bPickerId
            for (const opt of effortBoundOpts) {
              const optBtn = el('button', 'tier-opt' + (opt.value === curVal ? ' active' : ''), opt.label)
              optBtn.type = 'button'
              optBtn.addEventListener('click', () => {
                optBtn.disabled = true
                openTierPicker = ''
                if (spec.isCustom) {
                  void saveCustomRoleUpdate(spec.key, r => {
                    const ne = { ...r.effort, [boundField]: opt.value }
                    if (ne.minEffort && ne.maxEffort && ALL_EFFORTS.indexOf(ne.minEffort) > ALL_EFFORTS.indexOf(ne.maxEffort)) {
                      if (boundField === 'maxEffort') ne.minEffort = ne.maxEffort
                      else ne.maxEffort = ne.minEffort
                    }
                    return { ...r, effort: ne }
                  })
                } else {
                  void saveBuiltinRoleEffort(spec.key, { [boundField]: opt.value })
                }
              })
              menu.appendChild(optBtn)
            }
            card.appendChild(menu)
          }
        }
      }

      if (isEscOpen) {
        const escBox = el('div', 'esc-drawer')
        const escEmpty = t("不切换（沿用主模型）")
        for (const [escKey, escLabel] of [
          ['lowModel', t("低复杂度降档 (low)")],
          ['highModel', t("高复杂度 (high)")],
          ['maxModel', t("极高复杂度升档 (max)")],
        ]) {
          const ePickerId = 'swarmEsc:' + spec.key + ':' + escKey
          const curVal = String(spec.escalation[escKey] || '')
          const eOpts = buildSwarmWorkerOptions(lastCatalogData, gw, curVal, 'custom', escEmpty)
          const eActive = eOpts.find(o => o.value === curVal) || eOpts[0]
          const eRow = el('div', 'tier-row')
          eRow.appendChild(el('span', 'tier-label', escLabel))
          const ePick = el('div', 'tier-picker')
          const eTrig = el('button', 'btn btn-xs tier-trigger', eActive.label)
          eTrig.type = 'button'
          eTrig.title = eActive.label
          eTrig.dataset.picker = ePickerId
          eTrig.addEventListener('click', () => {
            openTierPicker = openTierPicker === ePickerId ? '' : ePickerId
            renderRoutingPanel(lastHybridData, lastCatalogData)
          })
          ePick.appendChild(eTrig)
          eRow.appendChild(ePick)
          escBox.appendChild(eRow)
          if (openTierPicker === ePickerId) {
            const menu = el('div', 'tier-menu')
            menu.dataset.menuFor = ePickerId
            for (const opt of eOpts) {
              const optBtn = el('button', 'tier-opt' + (opt.value === curVal ? ' active' : ''), opt.label)
              optBtn.type = 'button'
              optBtn.addEventListener('click', () => {
                optBtn.disabled = true
                openTierPicker = ''
                if (spec.isCustom) {
                  void saveCustomRoleUpdate(spec.key, r => ({ ...r, escalation: { ...r.escalation, [escKey]: opt.value } }))
                } else {
                  void saveConfigPatch({ swarmRoleEscalation: { [spec.key]: { [escKey]: opt.value } } })
                }
              })
              menu.appendChild(optBtn)
            }
            escBox.appendChild(menu)
          }
        }
        card.appendChild(escBox)
      }
      roleNodes.push(card)
    }
    const markSoloRoles = (cardsList, isFullFn, soloCls) => {
      let col = 0
      let prev = null
      for (const c of cardsList) {
        if (isFullFn(c._roleLayoutKind)) {
          if (col === 1 && prev) addClass(prev, soloCls)
          col = 0
          prev = null
        } else {
          col = (col + 1) % 2
          prev = c
        }
      }
      if (col === 1 && prev) addClass(prev, soloCls)
    }
    markSoloRoles(roleNodes, k => k === 'full', 'is-solo')
    markSoloRoles(roleNodes, k => k === 'full' || k === 'medium', 'is-solo-md')
    roleNodes.push(el('div', 'muted roles-hint', swarmHint))
    rolesBox.replaceChildren(...roleNodes)
    restoreMenuScroll(rolesBox, savedRolesScroll)
  }

  if (classifierBox) {
    const classifierCfg = (cfg.swarmRoleClassifier && typeof cfg.swarmRoleClassifier === 'object') ? cfg.swarmRoleClassifier : {}
    const classifierEnabled = classifierCfg.enabled !== false
    const overrideExplicit = Boolean(classifierCfg.overrideExplicitModel)
    const classifierModelVal = String(classifierCfg.model || '')
    const classifierHint = t("未指定时自动选择当前最快的健康第三方模型进行语义分类；模型不可用时自动回退本地启发式规则")
    const nodes = []
    const head = el('div', 'classifier-head')
    const clfTitle = el('h2', '', t("智能角色语义评估"))
    clfTitle.title = clfTitle.textContent
    head.append(
      clfTitle,
      el('span', 'tag' + (classifierEnabled ? ' local' : ''), classifierEnabled ? t("已开启") : t("未开启")),
    )
    nodes.push(
      head,
      makeSwarmClassifierSwitch('enabled', t("启用第三方模型语义评估"), t("评估 worker 的 name + brief 以自动识别角色（模型不可用时自动回退本地启发式规则）"), classifierEnabled, classifierCfg),
      makeSwarmClassifierSwitch('overrideExplicitModel', t("拦截并覆写已指定的模型"), t("开启后，即使调用方显式传入了 model 参数也会被拦截，并按分类得到的角色改写为对应路由模型"), overrideExplicit, classifierCfg),
    )
    const classifierOpts = buildClassifierModelOptions(catalog, classifierModelVal)
    const activeOpt = classifierOpts.find(o => o.value === classifierModelVal) || classifierOpts[0]
    const row = el('div', 'tier-row')
    row.appendChild(el('span', 'tier-label', t("评估用模型")))
    const picker = el('div', 'tier-picker')
    const trig = el('button', 'btn tier-trigger', activeOpt.label)
    trig.type = 'button'
    trig.title = activeOpt.label
    trig.dataset.picker = 'swarmRoleClassifierModel'
    trig.addEventListener('click', () => {
      openTierPicker = openTierPicker === 'swarmRoleClassifierModel' ? '' : 'swarmRoleClassifierModel'
      renderRoutingPanel(lastHybridData, lastCatalogData)
    })
    picker.appendChild(trig)
    row.appendChild(picker)
    nodes.push(row)
    if (openTierPicker === 'swarmRoleClassifierModel') {
      const menu = el('div', 'tier-menu')
      menu.dataset.menuFor = 'swarmRoleClassifierModel'
      for (const opt of classifierOpts) {
        const b = el('button', 'tier-opt' + (opt.value === classifierModelVal ? ' active' : ''), opt.label)
        b.type = 'button'
        b.addEventListener('click', () => {
          b.disabled = true
          openTierPicker = ''
          void saveConfigPatch({
            swarmRoleClassifier: {
              enabled: classifierCfg.enabled !== false,
              model: opt.value,
              timeoutMs: Number(classifierCfg.timeoutMs) || 4500,
              overrideExplicitModel: Boolean(classifierCfg.overrideExplicitModel),
            },
          })
        })
        menu.appendChild(b)
      }
      nodes.push(menu)
    }
    nodes.push(el('div', 'muted', classifierHint))
    classifierBox.replaceChildren(...nodes)
    ensureBentoChrome(classifierBox, 'routing', 'classifier', 4)
    restoreMenuScroll(classifierBox, savedClassifierScroll)
  }

  if (quotaBox) {
    const qNodes = []
    const qHead = el('div', 'classifier-head')
    const qTitle = el('h2', '', t("配额感知联动"))
    qTitle.title = qTitle.textContent
    qHead.append(
      qTitle,
      el('span', 'tag' + (qf.enabled ? ' local' : ''), qf.enabled ? t("已开启") : t("未开启")),
    )
    qNodes.push(
      qHead,
      makeSwarmQuotaFallbackSwitch('enabled', t("配额感知联动与自动兜底"), t("当原生模型剩余配额低于软/硬阈值时，自动提前降档或切换第三方兜底模型"), qf.enabled, qf),
    )

    const softRow = el('div', 'tier-row')
    softRow.appendChild(el('span', 'tier-label', t("软阈值（提前降档/降配）")))
    const softSeg = el('div', 'seg seg-xs')
    for (const sVal of SOFT_QUOTA_THRESHOLDS) {
      const active = Math.abs(qf.softThreshold - sVal) < 0.001
      const label = sVal === 0 ? t("关闭") : Math.round(sVal * 100) + '%'
      const b = el('button', 'seg-btn' + (active ? ' active' : ''), label)
      b.type = 'button'
      b.dataset.softThreshold = String(sVal)
      b.addEventListener('click', () => {
        b.disabled = true
        void saveConfigPatch({ swarmQuotaFallback: { ...qf, softThreshold: sVal } })
      })
      softSeg.appendChild(b)
    }
    softRow.appendChild(softSeg)
    qNodes.push(softRow)

    const actRow = el('div', 'tier-row' + (qf.enabled && qf.softThreshold <= 0 ? ' is-dimmed' : ''))
    actRow.appendChild(el('span', 'tier-label', t("软阈值动作")))
    const actSeg = el('div', 'seg seg-xs')
    for (const [aVal, aLbl] of [
      ['downshift_effort', t("自动降思考档")],
      ['use_low_model', t("切角色低配模型")],
      ['none', t("不处理")],
    ]) {
      const b = el('button', 'seg-btn' + (qf.softAction === aVal ? ' active' : ''), aLbl)
      b.type = 'button'
      b.dataset.softAction = aVal
      b.addEventListener('click', () => {
        b.disabled = true
        void saveConfigPatch({ swarmQuotaFallback: { ...qf, softAction: aVal } })
      })
      actSeg.appendChild(b)
    }
    actRow.appendChild(actSeg)
    qNodes.push(actRow)

    const hardRow = el('div', 'tier-row')
    hardRow.appendChild(el('span', 'tier-label', t("硬阈值（切换兜底模型）")))
    const hardSeg = el('div', 'seg seg-xs')
    const hardOffBtn = el('button', 'seg-btn' + (qf.hardEnabled ? '' : ' active'), t("关闭"))
    hardOffBtn.type = 'button'
    hardOffBtn.dataset.hardDisabled = '1'
    hardOffBtn.addEventListener('click', () => {
      hardOffBtn.disabled = true
      void saveConfigPatch({ swarmQuotaFallback: { ...qf, hardEnabled: false } })
    })
    hardSeg.appendChild(hardOffBtn)
    for (const hVal of HARD_QUOTA_THRESHOLDS) {
      const active = qf.hardEnabled && Math.abs(qf.threshold - hVal) < 0.001
      const b = el('button', 'seg-btn' + (active ? ' active' : ''), Math.round(hVal * 100) + '%')
      b.type = 'button'
      b.dataset.quotaThreshold = String(hVal)
      if (hVal === 0) b.title = t("仅耗尽 (0%) 时切换")
      b.addEventListener('click', () => {
        b.disabled = true
        void saveConfigPatch({ swarmQuotaFallback: { ...qf, hardEnabled: true, threshold: hVal } })
      })
      hardSeg.appendChild(b)
    }
    hardRow.appendChild(hardSeg)
    qNodes.push(hardRow)
    const fallbackStart = qNodes.length

    const fbOpts = buildQuotaFallbackModelOptions(catalog, gw, qf.fallbackModel)
    const activeFb = fbOpts.find(o => o.value === qf.fallbackModel) || fbOpts[0]
    const fbRow = el('div', 'tier-row')
    fbRow.appendChild(el('span', 'tier-label', t("第三方兜底模型")))
    const fbPicker = el('div', 'tier-picker')
    const fbTrig = el('button', 'btn tier-trigger', activeFb.label)
    fbTrig.type = 'button'
    fbTrig.title = activeFb.label
    fbTrig.dataset.picker = 'swarmQuotaFallbackModel'
    fbTrig.addEventListener('click', () => {
      openTierPicker = openTierPicker === 'swarmQuotaFallbackModel' ? '' : 'swarmQuotaFallbackModel'
      renderRoutingPanel(lastHybridData, lastCatalogData)
    })
    fbPicker.appendChild(fbTrig)
    fbRow.appendChild(fbPicker)
    qNodes.push(fbRow)
    if (openTierPicker === 'swarmQuotaFallbackModel') {
      const menu = el('div', 'tier-menu')
      menu.dataset.menuFor = 'swarmQuotaFallbackModel'
      for (const opt of fbOpts) {
        const b = el('button', 'tier-opt' + (opt.value === qf.fallbackModel ? ' active' : ''), opt.label)
        b.type = 'button'
        b.addEventListener('click', () => {
          b.disabled = true
          openTierPicker = ''
          void saveConfigPatch({ swarmQuotaFallback: { ...qf, fallbackModel: opt.value } })
        })
        menu.appendChild(b)
      }
      qNodes.push(menu)
    }

    const chainRow = el('div', 'field')
    chainRow.appendChild(el('span', 'field-label', t("备用兜底链（按顺序顺延，最多 6 个）")))
    const chainChips = el('div', 'chip-list')
    for (const cm of qf.fallbackChain) {
      const chip = el('span', 'chip')
      chip.appendChild(el('span', 'chip-text', formatShortModel(cm) || cm))
      chip.title = cm
      const rm = el('button', 'chip-btn', '×')
      rm.type = 'button'
      rm.addEventListener('click', () => {
        void saveConfigPatch({ swarmQuotaFallback: { ...qf, fallbackChain: qf.fallbackChain.filter(x => x !== cm) } })
      })
      chip.appendChild(rm)
      chainChips.appendChild(chip)
    }
    if (qf.fallbackChain.length < 6) {
      const addChainBtn = el('button', 'btn btn-xs', t("+ 添加备用"))
      addChainBtn.type = 'button'
      addChainBtn.addEventListener('click', () => {
        openTierPicker = openTierPicker === 'swarmQuotaChainAdd' ? '' : 'swarmQuotaChainAdd'
        renderRoutingPanel(lastHybridData, lastCatalogData)
      })
      chainChips.appendChild(addChainBtn)
    }
    chainRow.appendChild(chainChips)
    qNodes.push(chainRow)
    if (openTierPicker === 'swarmQuotaChainAdd') {
      const chainOpts = buildQuotaFallbackModelOptions(catalog, gw, '', t("取消选择")).filter(o => o.value && !qf.fallbackChain.includes(o.value))
      const menu = el('div', 'tier-menu')
      menu.dataset.menuFor = 'swarmQuotaChainAdd'
      for (const opt of chainOpts) {
        const b = el('button', 'tier-opt', opt.label)
        b.type = 'button'
        b.addEventListener('click', () => {
          b.disabled = true
          openTierPicker = ''
          void saveConfigPatch({ swarmQuotaFallback: { ...qf, fallbackChain: [...qf.fallbackChain, opt.value].slice(0, 6) } })
        })
        menu.appendChild(b)
      }
      qNodes.push(menu)
    }

    const fallbackRoles = [
      ...BUILTIN_ROLES.map(key => ({ key, label: builtinRoleLabels[key], ownFallback: '' })),
      ...customRoles.map(r => ({ key: r.id, label: r.label || r.id, ownFallback: String(r.fallbackModel || '') })),
    ]
    const overrideCount = fallbackRoles.filter(({ key }) => {
      const fb = readRoleFallback(qf, key)
      return fb.model || fb.effort.mode !== 'inherit'
    }).length
    const rfHead = el('div', 'classifier-head role-fb-head')
    const rfToggle = el('button', 'btn btn-xs', (openRoleFallbacks ? '▾ ' : '▸ ') + t("分角色兜底（模型与档位）"))
    rfToggle.type = 'button'
    rfToggle.title = rfToggle.textContent
    rfToggle.dataset.action = 'toggleRoleFallbacks'
    rfToggle.addEventListener('click', () => {
      openRoleFallbacks = !openRoleFallbacks
      renderRoutingPanel(lastHybridData, lastCatalogData)
    })
    rfHead.append(rfToggle, el('span', 'tag' + (overrideCount ? ' accent' : ''), t("已配置 {0} 个", overrideCount)))
    qNodes.push(rfHead)
    if (openRoleFallbacks) {
      qNodes.push(el('div', 'muted', t("触发兜底时优先使用角色自己的模型与档位；「沿用」跟随角色思考档位策略，「固定」保持所选变体")))
      for (const role of fallbackRoles) {
        const fb = readRoleFallback(qf, role.key)
        const saveRoleFallback = next => saveConfigPatch({ swarmQuotaFallback: { roleFallbacks: { [role.key]: next } } })
        const row = el('div', 'role-fb-row')
        row.dataset.roleFallback = role.key
        // The trigger goes into its host; an open menu is appended to the row, below the controls
        const addPicker = (host, pickerId, opts, curVal, onPick) => {
          const active = opts.find(o => o.value === curVal) || opts[0]
          const trig = el('button', 'btn btn-xs tier-trigger', active.label)
          trig.type = 'button'
          trig.title = curVal || active.label
          trig.dataset.picker = pickerId
          trig.addEventListener('click', () => {
            openTierPicker = openTierPicker === pickerId ? '' : pickerId
            renderRoutingPanel(lastHybridData, lastCatalogData)
          })
          host.appendChild(trig)
          if (openTierPicker !== pickerId) return null
          const menu = el('div', 'tier-menu')
          menu.dataset.menuFor = pickerId
          for (const opt of opts) {
            const b = el('button', 'tier-opt' + (opt.value === curVal ? ' active' : ''), opt.label)
            b.type = 'button'
            b.addEventListener('click', () => {
              b.disabled = true
              openTierPicker = ''
              void onPick(opt.value)
            })
            menu.appendChild(b)
          }
          return menu
        }

        const modelRow = el('div', 'tier-row')
        modelRow.appendChild(el('span', 'tier-label', role.label))
        const modelPicker = el('div', 'tier-picker')
        const emptyLabel = role.ownFallback ? t("角色专属兜底：{0}", formatShortModel(role.ownFallback)) : t("跟随全局兜底")
        const menus = [addPicker(modelPicker, 'roleFb:' + role.key, buildSwarmWorkerOptions(catalog, gw, fb.model, 'custom', emptyLabel), fb.model, model => saveRoleFallback({ model }))]
        modelRow.appendChild(modelPicker)

        const effortRow = el('div', 'role-effort-bounds')
        const modeSeg = el('div', 'seg seg-xs')
        for (const [mode, label] of [['inherit', t("沿用")], ['auto', t("自动")], ['fixed', t("固定")]]) {
          const b = el('button', 'seg-btn' + (fb.effort.mode === mode ? ' active' : ''), label)
          b.type = 'button'
          b.dataset.roleFallbackMode = role.key + ':' + mode
          b.addEventListener('click', () => {
            if (fb.effort.mode === mode) return
            b.disabled = true
            void saveRoleFallback({ effort: { mode } })
          })
          modeSeg.appendChild(b)
        }
        effortRow.appendChild(modeSeg)
        if (fb.effort.mode === 'auto') {
          for (const [field, other, label] of [['minEffort', 'maxEffort', t("下限")], ['maxEffort', 'minEffort', t("上限")]]) {
            const bWrap = el('span', 'effort-bound-wrap')
            bWrap.appendChild(el('span', 'effort-bound-lbl', label))
            menus.push(addPicker(bWrap, 'roleFb:' + role.key + ':' + field, effortBoundOpts, fb.effort[field], value => {
              const effort = { ...fb.effort, [field]: value }
              // Crossing the other bound moves it along, so the value just picked always wins
              if (effort.minEffort && effort.maxEffort && ALL_EFFORTS.indexOf(effort.minEffort) > ALL_EFFORTS.indexOf(effort.maxEffort)) effort[other] = value
              return saveRoleFallback({ effort })
            }))
            effortRow.appendChild(bWrap)
          }
        }
        row.append(modelRow, effortRow, ...menus.filter(Boolean))
        qNodes.push(row)
      }
    }

    qNodes.push(
      makeSwarmQuotaFallbackSwitch('respectRoleEffort', t("兜底模型沿用角色自动思考档位"), t("触发配额兜底后，继续按当前角色的复杂度与上下限档位对齐第三方模型"), qf.respectRoleEffort, qf),
    )

    // Inactive settings stay clickable so they can be prepared before switching the stage back on
    const dimFrom = !qf.enabled ? 2 : (qf.hardEnabled ? qNodes.length : fallbackStart)
    for (const node of qNodes.slice(dimFrom)) node.className += ' is-dimmed'

    const lowSummary = buildLowQuotaSummary(nq, qf)
    if (lowSummary) {
      const byPool = Array.isArray(nq?.groups) && nq.groups.length > 0
      const warnBox = el('div', 'quota-warn', byPool ? t("当前低配额：{0}", lowSummary) : t("当前低配额原生模型：{0}", lowSummary))
      if (nq?.updatedAt) warnBox.title = String(nq.updatedAt)
      qNodes.push(warnBox)
    }
    quotaBox.replaceChildren(...qNodes)
    ensureBentoChrome(quotaBox, 'routing', 'quota-linkage', 4)
    restoreMenuScroll(quotaBox, savedQuotaScroll)
  }

  ensureSimForm()
  renderRoutingLog()
}

function renderHybrid(h, catalog) {
  const box = document.getElementById('hybridBox')
  const badge = document.getElementById('hybridBadge')
  const portPill = document.getElementById('headerPortPill')
  lastHybridData = h
  lastCatalogData = catalog || []
  if (box && badge) {
    const savedScroll = captureMenuScroll(box)
    if (!h) {
      badge.className = 'conn'
      badge.textContent = t("已停止（网关）")
      box.replaceChildren(el('div', 'muted', t("网关模块尚未就绪")))
    } else {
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
      if (portPill) portPill.textContent = String(port) + ' · ' + modeSuffix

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

      const makeKpi = (label, valueText, dotCls, title, extraEl) => {
        const kpi = el('div', 'gw-kpi')
        kpi.title = String(title || valueText || '')
        const lblEl = el('span', 'gw-kpi-lbl', label)
        lblEl.title = label
        kpi.appendChild(lblEl)
        const valWrap = el('span', 'gw-kpi-val')
        if (dotCls) valWrap.appendChild(el('span', 'dot ' + dotCls))
        const txtEl = el('span', 'gw-kpi-txt', valueText)
        txtEl.title = String(title || valueText || '')
        valWrap.appendChild(txtEl)
        if (extraEl) valWrap.appendChild(extraEl)
        kpi.appendChild(valWrap)
        return kpi
      }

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
          if (inp) { inp.focus?.(); inp.select?.() }
        }
      })

      const strip = el('div', 'gw-strip')
      const kpis = el('div', 'gw-kpis')
      kpis.append(
        makeKpi(t("自动托管"), autoText, autoDot, (boot?.notes || []).join(', ') || autoText),
        makeKpi(t("网关端口"), String(port) + ' · ' + modeSuffix, running ? 'ok' : '', String(port) + ' · ' + modeSuffix, portEditBtn),
        makeKpi(t("上游链路"), formatHybridUpstream(upstreamRaw, upstreamMode), running ? 'ok' : '', upstreamRaw || 'Google'),
        makeKpi(t("活跃槽位"), t("{0} 个 (M1500+)", slotCount), slotCount > 0 ? 'ok' : ''),
        makeKpi(t("公共元信息库"), metaText, metaDot, pubMeta.updatedAt || metaText),
      )
      strip.appendChild(kpis)
      const hybridActions = document.getElementById('hybridActions')
      const advToggle = el('button', 'btn btn-xs', openHybridAdvanced ? t("收起高级选项") : t("高级与手动管理"))
      advToggle.type = 'button'
      advToggle.addEventListener('click', () => {
        openHybridAdvanced = !openHybridAdvanced
        renderHybrid(lastHybridData, lastCatalogData)
      })
      if (hybridActions) hybridActions.replaceChildren(advToggle)
      else strip.appendChild(advToggle)

      const nodes = [strip]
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
        portInput.addEventListener('input', () => { hybridPortDraft = portInput.value })
        const portApplyBtn = el('button', 'btn primary', t("应用"))
        portApplyBtn.type = 'button'
        const portCancelBtn = el('button', 'btn', t("取消"))
        portCancelBtn.type = 'button'
        const submitPort = async () => {
          const nextPort = Number(String(portInput.value || '').trim())
          if (!Number.isInteger(nextPort) || nextPort < 1024 || nextPort > 65535) {
            setHybridNote(t("端口号需在 1024–65535 之间"))
            return
          }
          portApplyBtn.disabled = true
          portCancelBtn.disabled = true
          portInput.disabled = true
          setHybridNote(t("切换中…"))
          try {
            const res = await postApi('/api/hybrid/config', { port: nextPort })
            if (res && res.ok === false) setHybridNote(t("更新失败：") + (res.error || 'unknown'))
            else if (res?.running || res?.hybridConfig?.enabled === false) {
              openPortEditor = false
              hybridPortDraft = ''
              setHybridNote(t("已切换端口至 {0}", nextPort))
            } else {
              hybridPortDraft = String(nextPort)
              setHybridNote(t("端口 {0} 启动失败：{1}", nextPort, res?.startError || 'unknown'))
            }
            await tick(true)
          } catch (e) {
            setHybridNote(t("更新失败：") + e.message)
          } finally {
            portApplyBtn.disabled = false
            portCancelBtn.disabled = false
            portInput.disabled = false
          }
        }
        portInput.addEventListener('keydown', e => {
          if (e.key === 'Enter') { e.preventDefault(); void submitPort() }
          else if (e.key === 'Escape') {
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
      if (!running && h.startError) nodes.push(el('div', 'err', t("网关启动失败：{0}", h.startError)))
      if (h.available === false) nodes.push(el('div', 'muted', t("网关模块尚未就绪")))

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
        for (const [tierKey, tierLabel] of [['flashLite', 'flashLite'], ['flash', 'flash'], ['pro', 'pro']]) {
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
                  await postApi('/api/hybrid/config', {
                    tieredModelIds: {
                      flashLite: String(tiers.flashLite || ''),
                      flash: String(tiers.flash || ''),
                      pro: String(tiers.pro || ''),
                      [tierKey]: opt.value,
                    },
                  })
                  await tick(true)
                } catch (e) {
                  setHybridNote(t("更新失败：") + e.message)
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
          setHybridNote(t("正在处理后台守护…"))
          try {
            const action = isInstalled ? 'uninstall' : 'install'
            const res = await postApi('/api/hybrid/launchd', { action, configureShell: true })
            setHybridNote(res?.ok
              ? (action === 'install' ? t("已安装并启动后台守护 (LaunchAgent)") : t("已卸载后台守护 (LaunchAgent)"))
              : (t("守护进程操作失败：") + (res?.error || 'unknown')))
            await tick(true)
          } catch (e) {
            setHybridNote(t("守护进程操作失败：") + e.message)
          } finally {
            daemonBtn.disabled = false
          }
        })
        daemonActions.appendChild(daemonBtn)

        const refreshMetaBtn = el('button', 'btn', t("刷新公共元信息库"))
        refreshMetaBtn.type = 'button'
        refreshMetaBtn.addEventListener('click', async () => {
          refreshMetaBtn.disabled = true
          setHybridNote(t("刷新元信息中…"))
          try {
            const res = await postApi('/api/hybrid/refresh-metadata', {})
            setHybridNote(res?.ok
              ? t("已刷新公共元信息库（{0} 条）", Number(res.count || 0).toLocaleString())
              : (t("刷新失败：") + (res?.error || 'unknown')))
            await tick(true)
          } catch (e) {
            setHybridNote(t("刷新失败：") + e.message)
          } finally {
            refreshMetaBtn.disabled = false
          }
        })
        daemonActions.appendChild(refreshMetaBtn)
        adv.appendChild(daemonActions)
        nodes.push(adv)
      }
      box.replaceChildren(...nodes)
      restoreMenuScroll(box, savedScroll)
    }
  }
  renderQuotaPanel(h)
  renderRoutingPanel(h, catalog)
}

async function fetchRoutingLog() {
  routingLogLoading = true
  routingLogError = ''
  renderRoutingLog()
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
    renderRoutingLog()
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
  if (!providerForm) { wrap.replaceChildren(); return }
  const f = providerForm
  const prevDiscoverScrollTop = captureScrollTop(wrap, '.discover-grid')
  const box = el('div', 'drawer')
  const head = el('div', 'head')
  const titleText = f.mode === 'add' ? t("添加供应商") : (f.mode === 'override' ? t("覆写共享供应商") : t("编辑供应商"))
  head.appendChild(el('div', 'sw-title', titleText))
  const closeBtn = el('button', 'btn btn-xs', t("关闭表单"))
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
    b.addEventListener('click', () => { f.protocol = proto; renderProviderForm() })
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
  toggleKeyBtn.addEventListener('click', () => { f.showKey = !f.showKey; renderProviderForm() })
  keyRow.append(keyInp, toggleKeyBtn)
  keyField.appendChild(keyRow)
  if (f.hasExistingKey && f.apiKeyPreview) keyField.appendChild(el('div', 'muted', t("当前密钥：{0}", f.apiKeyPreview)))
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
    if (e.key === 'Enter') { e.preventDefault(); addModelsToForm(modelInp.value) }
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
      filterInp.addEventListener('input', () => { f.discoverFilter = filterInp.value; renderProviderForm() })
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
        } else f.models.push(m)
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
      metaBtn.addEventListener('click', () => { f.activeMetaModel = f.activeMetaModel === m ? '' : m; renderProviderForm() })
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
        const res = await postApi('/api/providers/autofill-meta', { model: targetModel, protocol: f.protocol, providerName: f.name })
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
  if (f.formNote) box.appendChild(el('div', f.formNoteIsErr ? 'err' : 'ok-note', f.formNote))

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
      if (res?.ok) { f.formNote = t("连接成功 · {0}ms", res.latencyMs || 0); f.formNoteIsErr = false }
      else { f.formNote = t("连接失败：") + (res?.error || 'unknown'); f.formNoteIsErr = true }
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
  restoreScrollTop(wrap, '.discover-grid', prevDiscoverScrollTop)
}

function renderProviders(providers) {
  const box = document.getElementById('providerList')
  const countTag = document.getElementById('providersCountTag')
  if (!box) return
  lastProvidersData = Array.isArray(providers) ? providers : []
  if (countTag) {
    countTag.textContent = String(lastProvidersData.length)
    countTag.hidden = lastProvidersData.length === 0
  }
  if (!lastProvidersData.length) {
    const empty = el('div', 'empty-box')
    empty.appendChild(el('div', 'muted', t("暂无已配置的供应商，点击右上角「+ 添加供应商」直接新增，无需手动编辑 JSON。")))
    box.replaceChildren(empty)
    return
  }
  const nodes = lastProvidersData.map(p => {
    const card = el('div', 'prov-card')
    const head = el('div', 'prov-card-head')
    const titleWrap = el('div', 'prov-card-title')
    const pName = el('span', 'prov-card-name', p.name)
    pName.title = p.name
    titleWrap.appendChild(pName)
    titleWrap.appendChild(el('span', 'tag', p.protocol))
    const srcLabel = p.source === 'shared' ? t("共享") : (p.source === 'override' ? t("本地覆写") : t("本地"))
    titleWrap.appendChild(el('span', 'tag ' + (p.source || 'local'), srcLabel))
    const actions = el('div', 'btns')
    const editBtn = el('button', 'btn btn-xs', t("编辑"))
    editBtn.type = 'button'
    editBtn.addEventListener('click', () => { confirmDeleteId = ''; openProviderForm(p) })
    const testBtn = el('button', 'btn btn-xs', t("测试"))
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
    const delBtn = el('button', 'btn btn-xs ' + (isConfirming ? 'danger' : 'btn-ghost'), delLabel)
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
    const quotaEntry = getSupplierQuotaEntry(p.id)
    actions.append(editBtn, testBtn)
    if (quotaEntry) {
      const quotaBtn = el('button', 'btn btn-xs', t("查额度"))
      quotaBtn.type = 'button'
      quotaBtn.dataset.action = 'refreshSupplierQuota:' + p.id
      quotaBtn.addEventListener('click', async () => {
        quotaBtn.disabled = true
        quotaBtn.textContent = t("查询中…")
        const note = document.getElementById('providerNote')
        try {
          const res = await postApi('/api/suppliers/quotas/refresh', { force: true })
          const failure = res?.ok ? res.supplierQuotas?.providers?.[p.id]?.error : (res?.error || 'unknown')
          note.textContent = p.name + ' · ' + (failure ? t("额度查询失败：") + failure : t("额度已刷新"))
          await tick(true)
        } catch (e) {
          note.textContent = t("额度查询失败：") + e.message
        } finally {
          quotaBtn.disabled = false
          quotaBtn.textContent = t("查额度")
        }
      })
      actions.appendChild(quotaBtn)
    }
    actions.appendChild(delBtn)
    head.append(titleWrap, actions)
    card.appendChild(head)
    const urlInfo = (p.baseUrl || '') + ' · ' + (p.hasApiKey ? p.apiKeyPreview : t("无密钥"))
    const urlEl = el('div', 'prov-url', urlInfo)
    urlEl.title = urlInfo
    card.appendChild(urlEl)
    card.appendChild(el('hr', 'prov-divider'))
    const foot = el('div', 'prov-card-foot')
    const quotaStrip = quotaEntry ? buildProviderQuotaStrip(quotaEntry) : null
    if (quotaStrip) foot.appendChild(quotaStrip)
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
    foot.appendChild(chips)
    card.appendChild(foot)
    return card
  })
  box.replaceChildren(...nodes)
}

function renderHealth(d) {
  const box = document.getElementById('healthList')
  if (!box) return
  const health = d.health || {}
  const now = Date.now()
  const groups = []
  for (const p of (d.catalog || [])) {
    const grp = el('div', 'health-group')
    const pHead = el('div', 'prov-title')
    pHead.append(el('span', '', p.name), el('span', 'tag', p.protocol))
    grp.appendChild(pHead)
    const rowsWrap = el('div', 'health-rows')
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
      const mSpan = el('span', '', m)
      mSpan.title = m
      nameWrap.append(el('span', 'dot ' + (dotCls || '')), mSpan)
      if (h?.lastError) row.title = diagnostic(h.lastError)
      const right = el('div', 'btns')
      right.appendChild(el('span', 'badge' + (dotCls ? ' ' + dotCls : ''), statusText))
      const pBtn = el('button', 'btn btn-xs', t("测速"))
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
      rowsWrap.appendChild(row)
    }
    grp.appendChild(rowsWrap)
    groups.push(grp)
  }
  box.replaceChildren(...(groups.length ? groups : [el('div', 'muted', t("暂无外接模型"))]))
}

function pickFields(src, keys) {
  return keys.map(k => src?.[k] ?? null)
}
// Lists only what the panels display. Hashing the raw gateway status would rebuild the DOM on
// every poll, because uptimeMs and the request counters never stop changing.
function buildHybridSig(h) {
  if (!h) return null
  const gw = h.gatewayStatus || {}
  return [
    pickFields(h, ['running', 'mode', 'port', 'available', 'startError', 'hybridConfig', 'publicMetadata']),
    pickFields(h.launchd, ['supported', 'installed', 'loaded', 'plistPath']),
    pickFields(h.daemon, ['kind', 'supported', 'installed', 'loaded', 'unitPath']),
    pickFields(h.zshrc, ['configured', 'url']),
    pickFields(h.bootstrap, ['liveActivated', 'notes']),
    pickFields(gw, ['upstreamMode', 'activeUpstreamUrl', 'upstreamUrl', 'slotCount', 'activeSlots', 'publicMetadata']),
    (Array.isArray(gw.entries) ? gw.entries : []).map(e => pickFields(e, ['modelId', 'baseModelId', 'ref', 'providerId', 'providerName', 'model', 'effort'])),
    Array.isArray(gw.slots) ? gw.slots.length : 0,
    getEffectiveNativeQuota(h),
  ]
}
function buildHealthSig(d) {
  return [
    d.catalog,
    Object.entries(d.health || {}).map(([ref, h]) => [ref, ...pickFields(h, ['status', 'ewmaMs', 'cooldownUntil', 'lastError'])]),
  ]
}

async function tick(force = false) {
  syncTheme()
  try {
    const [d, hybridData, provData] = await Promise.all([
      fetch('/api/status', { cache: 'no-store' }).then(r => r.json()),
      fetch('/api/hybrid/status', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch('/api/providers', { cache: 'no-store' }).then(r => r.ok ? r.json() : null).catch(() => null),
    ])
    // Rebuilding cards mid-gesture would detach the one being dragged or resized; the next poll catches up
    if (bentoDragState || bentoResizing) {
      if (force) bentoForceTickPending = true
      return
    }
    if (bentoForceTickPending) {
      bentoForceTickPending = false
      force = true
    }
    hydrateBentoLayout(d.consoleLayout)
    const nowMin = Math.floor(Date.now() / 60000)
    const providers = Array.isArray(provData?.providers) ? provData.providers : []
    lastHealthData = d.health || {}
    lastSupplierQuotas = d.supplierQuotas || null
    lastHybridData = hybridData
    const supplierQuotaSig = lastSupplierQuotas?.providers || null
    const provSig = JSON.stringify([providers, confirmDeleteId, supplierQuotaSig, hybridData?.hybridConfig?.swarmQuotaFallback, nowMin])
    if (force || provSig !== lastProvidersSig) {
      lastProvidersSig = provSig
      renderProviders(providers)
    }
    if (!force && openPortEditor) return
    const healthSig = JSON.stringify([buildHealthSig(d), nowMin])
    if (force || healthSig !== lastHealthSig) {
      lastHealthSig = healthSig
      renderHealth(d)
    }
    const sig = JSON.stringify([d.version, d.commit, d.catalog, buildHybridSig(hybridData), supplierQuotaSig, openTierPicker, openHybridAdvanced, openPortEditor, openQuotaBuckets, openAllQuotaModels, openPerModelQuota, openOtherSupplierQuotas, openRoleEscalation, openRoleFallbacks, nowMin])
    if (!force && sig === lastSig) return
    lastSig = sig

    if (!force && openTierPicker) {
      lastHybridData = hybridData
      lastCatalogData = d.catalog || []
    } else {
      renderHybrid(hybridData, d.catalog)
    }
    const verEl = document.getElementById('ver')
    if (verEl) {
      const verTxt = 'v' + (d.version || '') + (d.commit ? ' · ' + d.commit : '')
      verEl.textContent = verTxt
      verEl.title = verTxt
    }
    const running = Boolean(hybridData?.running)
    const connDot = document.getElementById('connDot')
    const connBadge = document.getElementById('connBadge')
    connDot.className = 'dot ' + (running ? 'ok' : 'warn')
    connBadge.className = 'conn ' + (running ? 'ok' : 'warn')
    connBadge.textContent = running ? t("运行中") : t("已停止（网关）")
  } catch (e) {
    lastSig = ''
    document.getElementById('connDot').className = 'dot bad'
    document.getElementById('connBadge').className = 'conn bad'
    document.getElementById('connBadge').textContent = t("错误")
    document.getElementById('hybridBox').replaceChildren(el('div', 'err', t("状态读取失败：") + (e?.message || e)))
  }
}

for (const btnId of ['tabBtnOverview', 'tabBtnRouting', 'tabBtnProviders']) {
  const b = document.getElementById(btnId)
  if (b) b.addEventListener('click', () => switchTab(b.dataset.tab))
}
const resetLayoutBtn = document.getElementById('resetLayoutBtn')
if (resetLayoutBtn) {
  resetLayoutBtn.addEventListener('click', () => {
    if (activeTab === 'providers') return
    resetBentoLayout(activeTab === 'routing' ? 'routing' : 'overview')
  })
}
for (const [elId, tab, cardId, defCols] of [
  ['hybridSec', 'overview', 'gateway', 12],
  ['healthSec', 'overview', 'health', 12],
  ['rolesCard', 'routing', 'roles', 12],
  ['swarmClassifierBox', 'routing', 'classifier', 4],
  ['routingSimCard', 'routing', 'simulator', 4],
  ['swarmQuotaFallbackBox', 'routing', 'quota-linkage', 4],
  ['routingLogCard', 'routing', 'routing-log', 4],
]) {
  wireBentoCard(document.getElementById(elId), tab, cardId, defCols)
}
wireBentoGrid('overview')
wireBentoGrid('routing')
wireBentoWindowGuards()
applyBentoLayout('overview')
applyBentoLayout('routing')
document.getElementById('headerRefreshBtn').addEventListener('click', () => {
  void triggerHotRefresh(document.getElementById('headerRefreshBtn'), activeTab === 'routing' ? setRoutingNote : setHybridNote)
})
document.getElementById('quotaRefreshBtn').addEventListener('click', () => {
  void triggerHotRefresh(document.getElementById('quotaRefreshBtn'), setHybridNote)
})
document.getElementById('autoAssignSwarmBtn').addEventListener('click', () => {
  confirmDeleteRoleId = ''
  openAutoAssignDrawer()
})
document.getElementById('addCustomRoleBtn').addEventListener('click', () => {
  confirmDeleteRoleId = ''
  closeAutoAssignDrawer()
  openCustomRoleEditor(null)
})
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

  const supplierQuotaService = createSupplierQuotaService()
  // Saving a provider can change its endpoint and which channels count as configured.
  const refreshSupplierQuotasInBackground = () => {
    supplierQuotaService.refresh({ force: true }).catch(err => {
      console.error('[agy-supplier] supplier quota refresh failed:', err?.message || err)
    })
  }
  const status = () => {
    const providers = loadCatalog()
    const pub = publicCatalog(providers)
    return {
      version: resolvePluginVersion(),
      commit: resolveGitShortSha(),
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
      registerConsoleStateRoutes(app, { status, supplierQuotaService, hybridController })
      app.api('/api/hybrid/status', () => hybridController.getStatus(), 'GET')
      app.api('/api/hybrid/config', data => hybridController.updateConfig(data), 'POST')
      app.api('/api/hybrid/refresh-metadata', () => hybridController.refreshPublicMetadata(), 'POST')
      app.api('/api/hybrid/launchd', data => hybridController.manageLaunchd(data), 'POST')
      app.api('/api/hybrid/routing-log', () => readHybridRoutingLog(), 'GET')
      app.api('/api/hybrid/test-role-classify', data => runRoleClassifyPreview(data, {
        getHybridConfig: () => hybridController.getConfig(),
        providers: loadCatalog(),
      }), 'POST')
      const autoAssignRequests = createAutoAssignRequests()
      app.api('/api/hybrid/auto-assign-swarm/cancel', data => autoAssignRequests.cancel(data), 'POST')
      app.api('/api/hybrid/auto-assign-swarm', data => autoAssignRequests.start(data, {
        getHybridConfig: () => hybridController.getConfig(),
        getHybridStatus: () => hybridController.getStatus(),
        getSupplierQuotas: () => supplierQuotaService.snapshot(),
        providers: loadCatalog(),
        locale: preferredLocale,
      }), 'POST')
      app.api('/api/providers', () => listManagedProviders(), 'GET')
      app.api('/api/providers', async data => {
        const res = saveLocalProvider(data)
        if (res.ok) {
          refreshSupplierQuotasInBackground()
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

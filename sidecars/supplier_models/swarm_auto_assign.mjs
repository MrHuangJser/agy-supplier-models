import { loadHealthStore } from './health.mjs'
import { findModel, loadCatalog, modelReasoningEfforts, streamCompletion } from './provider.mjs'
import { pickDefaultEffort } from './slot_registry.mjs'
import {
  DEFAULT_CLASSIFIER_TIMEOUT_MS,
  FOLLOW_MAIN_SENTINEL,
  NATIVE_QUOTA_STALE_MS,
  inferQuotaPoolForBucket,
  inferQuotaPoolForModel,
  reconcileQuotaWithBuckets,
} from './swarm_role_classifier.mjs'

export const DEFAULT_AUTO_ASSIGN_TIMEOUT_MS = 35_000
export const MAX_AUTO_ASSIGN_TIMEOUT_MS = 90_000

export function resolveClassifierTimeoutBudgetMs(currentConfig) {
  const raw = Number(currentConfig?.swarmRoleClassifier?.timeoutMs)
  if (Number.isFinite(raw)) {
    return Math.min(8000, Math.max(1000, Math.round(raw)))
  }
  return DEFAULT_CLASSIFIER_TIMEOUT_MS
}

function formatTimeoutSeconds(ms) {
  return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`
}

function lookupNativeQuotaEntry(models, modelId) {
  if (!models || typeof models !== 'object' || Array.isArray(models)) return null
  const raw = String(modelId || '').trim()
  if (!raw) return null
  if (models[raw] && typeof models[raw] === 'object') return models[raw]
  const rawLower = raw.toLowerCase()
  const matchedKey = Object.keys(models).find(k => k.toLowerCase() === rawLower)
  if (matchedKey && models[matchedKey] && typeof models[matchedKey] === 'object') return models[matchedKey]
  const stripped = stripEffortSuffix(raw)
  if (stripped && stripped !== raw) {
    if (models[stripped] && typeof models[stripped] === 'object') return models[stripped]
    const strippedLower = stripped.toLowerCase()
    const strippedKey = Object.keys(models).find(k => k.toLowerCase() === strippedLower)
    if (strippedKey && models[strippedKey] && typeof models[strippedKey] === 'object') return models[strippedKey]
  }
  return null
}

function createNativeExhaustionChecker(nativeQuota, now = Date.now()) {
  const models = nativeQuota?.models && typeof nativeQuota.models === 'object' && !Array.isArray(nativeQuota.models)
    ? nativeQuota.models
    : null
  const buckets = Array.isArray(nativeQuota?.buckets) ? nativeQuota.buckets : []
  const updatedMs = nativeQuota?.updatedAt ? Date.parse(nativeQuota.updatedAt) : NaN
  const cacheIsFresh = nativeQuota?.stale !== true
    && Number.isFinite(updatedMs)
    && (now - updatedMs <= NATIVE_QUOTA_STALE_MS)
  const isEffective = (resetTime, resetPassedFlag) => {
    const resetMs = typeof resetTime === 'string' && resetTime ? Date.parse(resetTime) : NaN
    const hasValidReset = Number.isFinite(resetMs)
    const resetPassed = hasValidReset ? resetMs <= now : resetPassedFlag === true
    if (resetPassed) return false
    if (cacheIsFresh) return true
    return hasValidReset && resetMs > now
  }

  return modelId => {
    if (!models && buckets.length === 0) return false
    const id = String(modelId || '').trim()
    if (!id) return false
    const entry = lookupNativeQuotaEntry(models, id)
    const pool = inferQuotaPoolForModel(id, entry)
    if (pool && buckets.length > 0) {
      for (const b of buckets) {
        if (!b || typeof b !== 'object' || b.disabled === true) continue
        if (inferQuotaPoolForBucket(b) !== pool) continue
        if (!isEffective(b.resetTime, b.resetPassed)) continue
        if (b.available === false) return true
        if (typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction) && b.remainingFraction <= 0) {
          return true
        }
      }
    }
    if (entry && typeof entry === 'object' && isEffective(entry.resetTime, entry.resetPassed)) {
      if (entry.disabled === true || entry.available === false) return true
      if (typeof entry.remainingFraction === 'number' && Number.isFinite(entry.remainingFraction) && entry.remainingFraction <= 0) {
        return true
      }
    }
    return false
  }
}

// Enforce cross-pool diversity and exhausted-native avoidance strictly for fallbackChain.
function buildDiverseFallbackChain(candidates, {
  workerModel = '',
  metaOf,
  isNativeExhausted = () => false,
  maxLen = 6,
} = {}) {
  const unique = []
  const seen = new Set()
  for (const raw of candidates) {
    const id = String(raw || '').trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  if (unique.length === 0) return []

  const workerMeta = workerModel ? metaOf(workerModel) : null
  const workerNativePool = workerMeta?.source === 'native' ? (inferQuotaPoolForModel(workerModel) || '') : ''
  const isNative = id => metaOf(id)?.source === 'native'
  const isExhausted = id => isNative(id) && isNativeExhausted(id)
  const isSameNativePoolAsWorker = id => Boolean(workerNativePool && isNative(id) && (inferQuotaPoolForModel(id) || '') === workerNativePool)

  const healthyCrossPool = []
  const healthySameWorkerPool = []
  for (const id of unique) {
    if (isExhausted(id)) continue
    else if (id === workerModel || isSameNativePoolAsWorker(id)) healthySameWorkerPool.push(id)
    else healthyCrossPool.push(id)
  }

  // Keep non-worker items ahead of workerModel inside the same-pool bucket.
  healthySameWorkerPool.sort((a, b) => (a === workerModel ? 1 : 0) - (b === workerModel ? 1 : 0))

  const result = []
  const resultSet = new Set()
  const nativePoolCounts = new Map()
  const push = (id, { enforcePoolCap = true } = {}) => {
    if (!id || resultSet.has(id) || result.length >= maxLen) return false
    if (enforcePoolCap && isNative(id)) {
      const pool = inferQuotaPoolForModel(id) || ''
      if (pool && (nativePoolCounts.get(pool) || 0) >= 1) return false
    }
    result.push(id)
    resultSet.add(id)
    if (isNative(id)) {
      const pool = inferQuotaPoolForModel(id) || ''
      if (pool) nativePoolCounts.set(pool, (nativePoolCounts.get(pool) || 0) + 1)
    }
    return true
  }

  for (const id of healthyCrossPool) push(id, { enforcePoolCap: true })
  for (const id of healthySameWorkerPool) {
    if (id === workerModel && result.length > 0) continue
    push(id, { enforcePoolCap: true })
  }
  // Only allow a second model from the same native pool when fewer than 2 total candidates exist.
  if (result.length < 2) {
    for (const id of [...healthyCrossPool, ...healthySameWorkerPool]) {
      if (result.length >= 2) break
      if (id === workerModel && healthyCrossPool.length > 0) continue
      push(id, { enforcePoolCap: false })
    }
  }
  // Never repopulate explicitly exhausted native models; return [] if nothing usable exists.
  // Ensure workerModel is never first if another healthy cross-pool candidate exists.
  if (result[0] === workerModel && result.length > 1) {
    const swapIdx = result.findIndex((id, i) => i > 0 && id !== workerModel && !isExhausted(id))
    if (swapIdx > 0) {
      const [picked] = result.splice(swapIdx, 1)
      result.unshift(picked)
    }
  }

  return result
}

const SWARM_BUILTIN_ROLES = ['worker', 'verifier', 'researcher', 'monitor', 'narrator']
const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const EFFORT_SUFFIX_RE = /-(?:off|minimal|low|medium|high|xhigh|max)$/i

export const NATIVE_SWARM_CATALOG = Object.freeze([
  // Top-tier Gemini 4 flagship (strongest for deepest long-horizon engineering)
  { id: 'gemini-4-carbon-low', family: 'gemini-carbon', familyTier: 'flagship', roleNote: 'top Gemini 4 flagship for deepest long-horizon engineering', label: 'Gemini Carbon (Low)', effort: 'low', tier: 'flagship', rank: 95 },
  { id: 'gemini-4-carbon-medium', family: 'gemini-carbon', familyTier: 'flagship', roleNote: 'top Gemini 4 flagship for deepest long-horizon engineering', label: 'Gemini Carbon (Medium)', effort: 'medium', tier: 'flagship', rank: 98 },
  { id: 'gemini-4-carbon-high', family: 'gemini-carbon', familyTier: 'flagship', roleNote: 'top Gemini 4 flagship for deepest long-horizon engineering', label: 'Gemini Carbon (High)', effort: 'high', tier: 'flagship', rank: 100 },
  // Frontier Gemini 4 coding-agent flagship (sweet-spot planner between Carbon & Helium/Hydrogen)
  { id: 'gemini-4-neon-low', family: 'gemini-neon', familyTier: 'flagship', roleNote: 'frontier coding-agent flagship, faster & 32% leaner than Carbon', label: 'Gemini Neon (Low)', effort: 'low', tier: 'flagship', rank: 92 },
  { id: 'gemini-4-neon-medium', family: 'gemini-neon', familyTier: 'flagship', roleNote: 'frontier coding-agent flagship, faster & 32% leaner than Carbon', label: 'Gemini Neon (Medium)', effort: 'medium', tier: 'flagship', rank: 95 },
  { id: 'gemini-4-neon-high', family: 'gemini-neon', familyTier: 'flagship', roleNote: 'frontier coding-agent flagship, faster & 32% leaner than Carbon', label: 'Gemini Neon (High)', effort: 'high', tier: 'flagship', rank: 97 },
  { id: 'gemini-4-neon-xhigh', family: 'gemini-neon', familyTier: 'flagship', roleNote: 'frontier coding-agent flagship, faster & 32% leaner than Carbon', label: 'Gemini Neon (XHigh)', effort: 'xhigh', tier: 'flagship', rank: 99 },
  // Next-gen fast high-efficiency executor (official Orchestrator default executor)
  { id: 'gemini-helium-low', family: 'gemini-helium', familyTier: 'strong', roleNote: 'next-gen fast high-efficiency executor (default Orchestrator executor)', label: 'Gemini Helium (Low)', effort: 'low', tier: 'fast', rank: 72 },
  { id: 'gemini-helium-medium', family: 'gemini-helium', familyTier: 'strong', roleNote: 'next-gen fast high-efficiency executor (default Orchestrator executor)', label: 'Gemini Helium (Medium)', effort: 'medium', tier: 'balanced', rank: 79 },
  { id: 'gemini-helium-high', family: 'gemini-helium', familyTier: 'strong', roleNote: 'next-gen fast high-efficiency executor (default Orchestrator executor)', label: 'Gemini Helium (High)', effort: 'high', tier: 'strong', rank: 86 },
  { id: 'gemini-helium-xhigh', family: 'gemini-helium', familyTier: 'strong', roleNote: 'next-gen fast high-efficiency executor (default Orchestrator executor)', label: 'Gemini Helium (XHigh)', effort: 'xhigh', tier: 'strong', rank: 89 },
  // Everyday fast executor (Hydrogen, fallback executor when Helium unavailable)
  { id: 'gemini-4-hydrogen-low', family: 'gemini-hydrogen', familyTier: 'fast', roleNote: 'everyday fast lightweight executor (fallback for Helium)', label: 'Gemini Hydrogen (Low)', effort: 'low', tier: 'fast', rank: 66 },
  { id: 'gemini-4-hydrogen-medium', family: 'gemini-hydrogen', familyTier: 'fast', roleNote: 'everyday fast lightweight executor (fallback for Helium)', label: 'Gemini Hydrogen (Medium)', effort: 'medium', tier: 'fast', rank: 73 },
  { id: 'gemini-4-hydrogen-high', family: 'gemini-hydrogen', familyTier: 'fast', roleNote: 'everyday fast lightweight executor (fallback for Helium)', label: 'Gemini Hydrogen (High)', effort: 'high', tier: 'balanced', rank: 80 },
  { id: 'gemini-4-hydrogen-xhigh', family: 'gemini-hydrogen', familyTier: 'fast', roleNote: 'everyday fast lightweight executor (fallback for Helium)', label: 'Gemini Hydrogen (XHigh)', effort: 'xhigh', tier: 'balanced', rank: 83 },
  // Native Anthropic partner models
  { id: 'claude-opus-5-5-low', family: 'claude-opus-native', familyTier: 'flagship', roleNote: 'native Anthropic flagship reasoning model', label: 'Claude Opus 5.5 (Low)', effort: 'low', tier: 'flagship', rank: 92 },
  { id: 'claude-opus-5-5-medium', family: 'claude-opus-native', familyTier: 'flagship', roleNote: 'native Anthropic flagship reasoning model', label: 'Claude Opus 5.5 (Medium)', effort: 'medium', tier: 'flagship', rank: 95 },
  { id: 'claude-opus-5-5-high', family: 'claude-opus-native', familyTier: 'flagship', roleNote: 'native Anthropic flagship reasoning model', label: 'Claude Opus 5.5 (High)', effort: 'high', tier: 'flagship', rank: 98 },
  { id: 'claude-sonnet-5-5-low', family: 'claude-sonnet-native', familyTier: 'strong', roleNote: 'native Anthropic balanced coding model', label: 'Claude Sonnet 5.5 (Low)', effort: 'low', tier: 'strong', rank: 80 },
  { id: 'claude-sonnet-5-5-medium', family: 'claude-sonnet-native', familyTier: 'strong', roleNote: 'native Anthropic balanced coding model', label: 'Claude Sonnet 5.5 (Medium)', effort: 'medium', tier: 'strong', rank: 85 },
  { id: 'claude-sonnet-5-5-high', family: 'claude-sonnet-native', familyTier: 'strong', roleNote: 'native Anthropic balanced coding model', label: 'Claude Sonnet 5.5 (High)', effort: 'high', tier: 'strong', rank: 88 },
])

function stripEffortSuffix(id) {
  return String(id || '').trim().replace(EFFORT_SUFFIX_RE, '')
}

function inferModelFamilyGroup(modelName) {
  const s = String(modelName || '').toLowerCase()
  if (/claude|opus|sonnet|haiku|fable/.test(s)) return 'claude'
  if (/gpt|codex|astra|o1|o3|o4/.test(s)) return 'openai'
  if (/deepseek/.test(s)) return 'deepseek'
  if (/gemini|neon|helium|hydrogen|carbon/.test(s)) return 'gemini'
  if (/qwen/.test(s)) return 'qwen'
  if (/glm/.test(s)) return 'glm'
  if (/kimi|moonshot/.test(s)) return 'kimi'
  return 'other'
}

// Serialized into the side panel: keep this function self-contained.
export function inferModelTierRank(modelName) {
  const s = String(modelName || '').toLowerCase()
  let tier = 'balanced'
  let baseRank = 74

  // 1. Explicit lightweight / fast sub-tiers first (must run before broad gpt-6 / gpt-5 / codex prefixes)
  if (/(?:^|[^a-z])luna(?:[^a-z]|$)/.test(s)) {
    tier = 'fast'
    baseRank = /gpt-?6/.test(s) ? 68 : 66
  } else if (/haiku/.test(s)) {
    tier = 'fast'
    baseRank = /5[._-]5/.test(s) ? 68 : 64
  } else if (/flash/.test(s)) {
    tier = 'fast'
    baseRank = /deepseek.*flash/.test(s) ? 72 : 65
  } else if (/hydrogen/.test(s)) {
    tier = 'fast'
    baseRank = 70
  } else if (/(?:^|[^a-z])(?:mini|nano|lite|fast|small)(?:[^a-z]|$)/.test(s)) {
    tier = 'fast'
    baseRank = /(?:codex|(?:^|[^a-z0-9])o[34])/.test(s) ? 68 : 64
  // 2. Explicit balanced sub-tiers (e.g. OpenAI Terra visual/efficient tier)
  } else if (/(?:^|[^a-z])terra(?:[^a-z]|$)/.test(s)) {
    tier = 'balanced'
    baseRank = /gpt-?6/.test(s) ? 78 : 75
  // 3. Explicit strong workhorse sub-tiers (OpenAI Sol, Anthropic Sonnet, Google Helium)
  } else if (/(?:^|[^a-z])sol(?:[^a-z]|$)/.test(s)) {
    tier = 'strong'
    baseRank = /gpt-?6/.test(s) ? 88 : 85
  } else if (/sonnet/.test(s)) {
    tier = 'strong'
    baseRank = /5[._-]6/.test(s) ? 89 : (/5[._-]5/.test(s) ? 87 : (/sonnet[-_.]?5/.test(s) ? 85 : 83))
  } else if (/helium/.test(s)) {
    tier = 'strong'
    baseRank = 86
  // 4. Flagship / frontier tiers (Anthropic Fable/Opus, OpenAI Astra/Cyber/Codex/GPT-5+/o1/o3, Gemini Carbon/Neon)
  } else if (/(?:^|[^a-z])fable(?:[^a-z]|$)/.test(s)) {
    tier = 'flagship'
    baseRank = 100
  } else if (/opus/.test(s)) {
    tier = 'flagship'
    baseRank = /5[._-]6/.test(s) ? 99 : (/5[._-]5/.test(s) ? 97 : (/opus[-_.]?5/.test(s) ? 95 : 93))
  } else if (/(?:^|[^a-z])astra(?:[^a-z]|$)/.test(s)) {
    tier = 'flagship'
    baseRank = /6[._-][3-9]/.test(s) ? 99 : (/6[._-]2/.test(s) ? 97 : 96)
  } else if (/(?:(?:^|[^a-z])cyber(?:[^a-z]|$)|gpt-?6|gpt-?5|codex|(?:^|[^a-z0-9])o[13](?:[^a-z0-9]|$))/.test(s)) {
    tier = 'flagship'
    baseRank = /gpt-?6/.test(s) ? 97 : (/(?:5[._-][3-9]|codex|(?:^|[^a-z])pro(?:[^a-z]|$)|(?:^|[^a-z0-9])o3)/.test(s) ? 95 : 93)
  } else if (/(?:gemini-4-carbon|(?:^|[^a-z])carbon(?:[^a-z]|$))/.test(s)) {
    tier = 'flagship'
    baseRank = 99
  } else if (/(?:gemini-4-neon|(?:^|[^a-z])neon(?:[^a-z]|$))/.test(s)) {
    tier = 'flagship'
    baseRank = 97
  // 5. Other strong third-party models
  } else if (/(?:deepseek-r|deepseek-v|qwen.*max|qwen.*coder|(?:^|[^a-z])pro(?:[^a-z]|$)|glm-5|kimi.*pro)/.test(s)) {
    tier = 'strong'
    baseRank = 86
  }
  return { tier, baseRank }
}

export function inferModelCapabilityProfile(modelName, efforts = []) {
  const { tier, baseRank } = inferModelTierRank(modelName)
  const normalizedEfforts = Array.isArray(efforts)
    ? efforts.map(e => String(e || '').trim().toLowerCase()).filter(e => EFFORT_ORDER.includes(e))
    : []

  return {
    tier,
    baseRank,
    familyGroup: inferModelFamilyGroup(modelName),
    efforts: normalizedEfforts,
  }
}

function pickEffortVariant(variants, preferredOrder) {
  if (!Array.isArray(variants) || variants.length === 0) return null
  for (const eff of preferredOrder) {
    const hit = variants.find(v => v.effort === eff)
    if (hit) return hit
  }
  return variants[0]
}

function resolveHealthMap(healthStore) {
  if (healthStore && typeof healthStore === 'object') {
    if (healthStore.models && typeof healthStore.models === 'object') return healthStore.models
    return healthStore
  }
  try {
    const loaded = loadHealthStore()
    return loaded?.models && typeof loaded.models === 'object' ? loaded.models : (loaded || {})
  } catch {
    return {}
  }
}

const NATIVE_MODEL_IDS_LOWER = new Set(NATIVE_SWARM_CATALOG.map(item => item.id.toLowerCase()))

function catalogModelEfforts(provider, model) {
  if (provider?.modelMeta?.[model]?.supportsThinking === false) return []
  return modelReasoningEfforts(provider, model)
}

// Gateway model IDs for when live entries are missing. Same rules as syncCatalog() in slot_registry.mjs:
// colliding names get `--providerId`, and only models with 2+ efforts get an effort suffix.
function buildCanonicalVariants(providers) {
  const specs = new Map()
  const modelCounts = new Map()
  for (const provider of providers) {
    if (!provider || !provider.id || !Array.isArray(provider.models)) continue
    for (const rawModel of provider.models) {
      const model = String(rawModel || '').trim()
      const ref = `${provider.id}::${model}`
      if (!model || specs.has(ref)) continue
      const key = model.toLowerCase()
      modelCounts.set(key, (modelCounts.get(key) || 0) + 1)
      specs.set(ref, { provider, model, key, efforts: catalogModelEfforts(provider, model) })
    }
  }

  const variantsByRef = new Map()
  for (const [ref, { provider, model, key, efforts }] of specs) {
    const collides = modelCounts.get(key) > 1
      || NATIVE_MODEL_IDS_LOWER.has(key)
      || (efforts.length >= 2 && efforts.some(eff => NATIVE_MODEL_IDS_LOWER.has(`${key}-${eff}`)))
    const baseId = collides ? `${model}--${provider.id}` : model
    if (efforts.length < 2) {
      variantsByRef.set(ref, [{ id: baseId, effort: efforts[0] || '', defaultEffort: efforts[0] || '' }])
      continue
    }
    const defaultEffort = pickDefaultEffort(efforts, provider.modelMeta?.[model]?.defaultEffort)
    variantsByRef.set(ref, [defaultEffort, ...efforts.filter(eff => eff !== defaultEffort)]
      .map(effort => ({ id: `${baseId}-${effort}`, effort, defaultEffort })))
  }
  return variantsByRef
}

export function collectAvailableModelInventory({
  providers,
  gatewayEntries = [],
  healthStore,
  now = Date.now(),
} = {}) {
  const resolvedProviders = Array.isArray(providers) ? providers : loadCatalog()
  const healthMap = resolveHealthMap(healthStore)

  const gwByRef = new Map()
  for (const e of (Array.isArray(gatewayEntries) ? gatewayEntries : [])) {
    const ref = String(e?.ref || '').trim()
    if (!ref) continue
    if (!gwByRef.has(ref)) gwByRef.set(ref, [])
    gwByRef.get(ref).push({
      id: String(e.modelId || e.baseModelId || ref).trim(),
      effort: String(e.effort || '').trim().toLowerCase(),
      defaultEffort: String(e.defaultEffort || '').trim().toLowerCase(),
    })
  }

  const canonicalVariants = buildCanonicalVariants(resolvedProviders)
  const thirdPartyModels = []
  const validModelIds = new Set()
  const validThirdPartyRefs = new Set()
  const modelIdMeta = new Map()

  for (const prov of resolvedProviders) {
    if (!prov || !prov.id || !Array.isArray(prov.models)) continue
    for (const rawModel of prov.models) {
      const model = String(rawModel || '').trim()
      if (!model) continue
      const ref = `${prov.id}::${model}`
      if (validThirdPartyRefs.has(ref)) continue
      validThirdPartyRefs.add(ref)

      const health = healthMap[ref] || null
      const cooldownUntil = Number(health?.cooldownUntil) || 0
      const coolingDown = cooldownUntil > now
      const status = String(health?.status || 'unknown')
      const ewmaMs = Number.isFinite(Number(health?.ewmaMs)) && Number(health.ewmaMs) > 0
        ? Math.round(Number(health.ewmaMs))
        : (Number.isFinite(Number(health?.latencyMs)) && Number(health.latencyMs) > 0
            ? Math.round(Number(health.latencyMs))
            : null)

      const efforts = catalogModelEfforts(prov, model)
      const profile = inferModelCapabilityProfile(model, efforts)
      const variants = gwByRef.get(ref) || canonicalVariants.get(ref) || []

      const uniqueVariants = []
      const seenVar = new Set()
      for (const v of variants) {
        if (!v.id || seenVar.has(v.id)) continue
        seenVar.add(v.id)
        uniqueVariants.push(v)
        validModelIds.add(v.id)
        modelIdMeta.set(v.id, {
          id: v.id,
          source: 'third_party',
          ref,
          providerId: prov.id,
          providerName: prov.name || prov.id,
          model,
          effort: v.effort,
          supportedEfforts: efforts,
          tier: profile.tier,
          baseRank: profile.baseRank,
          familyGroup: profile.familyGroup,
          ewmaMs,
          status,
          coolingDown,
        })
      }

      const modelMeta = prov.modelMeta && typeof prov.modelMeta === 'object' ? prov.modelMeta[model] : null
      thirdPartyModels.push({
        ref,
        providerId: prov.id,
        providerName: prov.name || prov.id,
        protocol: prov.protocol || 'openai',
        model,
        label: `${prov.name || prov.id} / ${model}`,
        tier: profile.tier,
        baseRank: profile.baseRank,
        familyGroup: profile.familyGroup,
        efforts,
        variants: uniqueVariants,
        contextWindow: Number(modelMeta?.contextWindow) || null,
        status,
        ewmaMs,
        coolingDown,
        available: !coolingDown && status !== 'error',
      })
    }
  }

  const nativeModels = []
  const nativeFamilies = new Map()

  for (const item of NATIVE_SWARM_CATALOG) {
    validModelIds.add(item.id)
    const entry = {
      id: item.id,
      family: item.family,
      label: item.label,
      effort: item.effort,
      tier: item.tier,
      baseRank: item.rank,
      familyGroup: inferModelFamilyGroup(item.id),
      available: true,
    }
    nativeModels.push(entry)
    modelIdMeta.set(item.id, {
      ...entry,
      source: 'native',
      supportedEfforts: NATIVE_SWARM_CATALOG.filter(x => x.family === item.family).map(x => x.effort),
    })

    const famKey = item.family
    if (!nativeFamilies.has(famKey)) {
      nativeFamilies.set(famKey, {
        family: famKey,
        familyGroup: entry.familyGroup,
        tier: item.familyTier || entry.tier,
        roleNote: item.roleNote || '',
        available: true,
        variants: [],
      })
    }
    nativeFamilies.get(famKey).variants.push(entry)
  }

  return {
    thirdPartyModels,
    nativeModels,
    nativeFamilies: [...nativeFamilies.values()],
    validModelIds,
    validThirdPartyRefs,
    modelIdMeta,
    summary: {
      thirdPartyModelCount: thirdPartyModels.length,
      thirdPartyVariantCount: thirdPartyModels.reduce((sum, m) => sum + m.variants.length, 0),
      availableThirdPartyCount: thirdPartyModels.filter(m => m.available).length,
      nativeFamilyCount: nativeFamilies.size,
      nativeVariantCount: nativeModels.length,
    },
  }
}

// Shared by the backend and the side panel so both name the same evaluator.
// Serialized into the side panel: keep this function self-contained.
export function pickAutoAssignEvaluator(candidates, now = Date.now()) {
  const tierOrder = { flagship: 4, strong: 3, balanced: 2, fast: 1 }
  const usable = (Array.isArray(candidates) ? candidates : []).filter(c => c && c.ref
    && !c.coolingDown && !(Number(c.cooldownUntil) > now) && c.status !== 'error')
  usable.sort((a, b) => {
    const tierDiff = (tierOrder[b.tier] || 0) - (tierOrder[a.tier] || 0)
    if (tierDiff !== 0) return tierDiff
    const latencyDiff = (a.ewmaMs ?? 10_000) - (b.ewmaMs ?? 10_000)
    const rankDiff = (b.baseRank || 0) - (a.baseRank || 0)
    // Any flagship is strong enough, so take the fastest; below that tier capability matters more.
    return a.tier === 'flagship' ? (latencyDiff || rankDiff) : (rankDiff || latencyDiff)
  })
  return usable[0] || null
}

function toEvaluator(model, providers) {
  let target = null
  try {
    target = findModel(model.ref, providers)
  } catch {
    const prov = providers.find(p => p?.id === model.providerId)
    if (!prov) return null
    target = { ...prov, model: model.model }
  }
  return { ref: model.ref, label: model.label, tier: model.tier, ewmaMs: model.ewmaMs, target }
}

// An explicit choice is used as-is or reported as unusable, never swapped for another provider.
function resolveAutoAssignEvaluator(inventory, providers, preferredModel = 'auto') {
  const models = inventory.thirdPartyModels
  const pref = String(preferredModel || '').trim()
  if (pref && pref.toLowerCase() !== 'auto') {
    const stripped = stripEffortSuffix(pref)
    let chosen = models.find(m => m.ref === pref)
    if (!chosen) {
      const matches = models.filter(m => m.model === pref || m.model === stripped || m.variants.some(v => v.id === pref))
      if (matches.length === 1) chosen = matches[0]
    }
    if (!chosen) return { picked: null, reasonKey: 'evaluator_not_found', reasonArgs: [pref] }
    if (chosen.coolingDown) return { picked: null, reasonKey: 'evaluator_cooling_down', reasonArgs: [chosen.label] }
    return { picked: toEvaluator(chosen, providers), reasonKey: 'no_evaluator', reasonArgs: [] }
  }
  const best = pickAutoAssignEvaluator(models)
  return { picked: best ? toEvaluator(best, providers) : null, reasonKey: 'no_evaluator', reasonArgs: [] }
}

export function pickAutoAssignEvaluatorModel(providers, {
  preferredModel = '',
  healthStore,
  now = Date.now(),
} = {}) {
  const resolvedProviders = Array.isArray(providers) ? providers : loadCatalog()
  const inventory = collectAvailableModelInventory({ providers: resolvedProviders, healthStore, now })
  return resolveAutoAssignEvaluator(inventory, resolvedProviders, preferredModel).picked
}

function getTierRank(tier) {
  if (tier === 'flagship') return 4
  if (tier === 'strong') return 3
  if (tier === 'balanced') return 2
  return 1
}

function pickBestNativeVariant(inventory, preferredFamilies, effortOrder) {
  for (const famName of preferredFamilies) {
    const fam = inventory.nativeFamilies.find(f => f.family === famName)
    if (!fam || !fam.available) continue
    const hit = pickEffortVariant(fam.variants, effortOrder)
    if (hit) return hit
  }
  return null
}

function pickBestThirdPartyVariant(inventory, {
  preferTiers = ['flagship', 'strong', 'balanced', 'fast'],
  effortOrder = ['high', 'xhigh', 'max', 'medium', 'low', ''],
  excludeFamilyGroups = [],
  preferFastLatency = false,
  healthyOnly = false,
  accept = () => true,
} = {}) {
  const excluded = new Set(excludeFamilyGroups)
  const eligible = inventory.thirdPartyModels.filter(accept)
  const pool = eligible.filter(m => m.available)
  const effectivePool = pool.length || healthyOnly ? pool : eligible.filter(m => !m.coolingDown)
  if (effectivePool.length === 0) return null

  const tierPriority = tier => {
    const idx = preferTiers.indexOf(tier)
    return idx === -1 ? preferTiers.length + 1 : idx
  }

  const sortModels = list => [...list].sort((a, b) => {
    const tDiff = tierPriority(a.tier) - tierPriority(b.tier)
    if (tDiff !== 0) return tDiff
    if (preferFastLatency) {
      const aLat = a.ewmaMs ?? 15_000
      const bLat = b.ewmaMs ?? 15_000
      if (aLat !== bLat) return aLat - bLat
    }
    if (b.baseRank !== a.baseRank) return b.baseRank - a.baseRank
    const aLat = a.ewmaMs ?? 15_000
    const bLat = b.ewmaMs ?? 15_000
    return aLat - bLat
  })

  const nonExcluded = effectivePool.filter(m => !excluded.has(m.familyGroup))
  const chosen = sortModels(nonExcluded.length ? nonExcluded : effectivePool)[0]
  if (!chosen) return null
  const variant = pickEffortVariant(chosen.variants, effortOrder)
  if (!variant) return null
  return {
    ...variant,
    modelObj: chosen,
  }
}

const LIGHT_EFFORT_ORDER = ['low', 'medium', 'minimal', 'off', 'high', 'xhigh', 'max', '']
const LIGHT_TIERS = new Set(['fast', 'balanced'])

// Model for monitor/narrator: a flagship is only acceptable when nothing else exists in either pool.
function pickLightSupportVariant(inventory) {
  const nativeVariants = inventory.nativeFamilies
    .filter(f => f.available)
    .flatMap(f => f.variants)
    .sort((a, b) => a.baseRank - b.baseRank)
  const thirdPartyLight = accept => pickBestThirdPartyVariant(inventory, {
    preferTiers: ['fast', 'balanced', 'strong', 'flagship'],
    effortOrder: LIGHT_EFFORT_ORDER,
    preferFastLatency: true,
    healthyOnly: true,
    accept,
  })
  return thirdPartyLight(m => LIGHT_TIERS.has(m.tier))
    || nativeVariants.find(v => v.tier !== 'flagship')
    || thirdPartyLight(m => m.tier !== 'flagship')
    || thirdPartyLight(() => true)
    || nativeVariants[0]
    || null
}

function isLighterThan(candidate, primary) {
  return Boolean(candidate && primary)
    && candidate.baseRank < primary.baseRank
    && getTierRank(candidate.tier) <= getTierRank(primary.tier)
}

// Low-complexity model for this specific worker, or '' when nothing is strictly lighter.
function pickLighterWorkerModel(inventory, workerMeta) {
  if (!workerMeta) return ''
  const thirdParty = pickBestThirdPartyVariant(inventory, {
    preferTiers: ['fast', 'balanced'],
    effortOrder: LIGHT_EFFORT_ORDER,
    preferFastLatency: true,
    healthyOnly: true,
    accept: m => LIGHT_TIERS.has(m.tier) && isLighterThan(m, workerMeta),
  })
  if (thirdParty) return thirdParty.id
  for (const family of ['gemini-hydrogen', 'gemini-helium']) {
    if (family === workerMeta.family) continue
    const variant = pickBestNativeVariant(inventory, [family], ['low', 'medium'])
    if (isLighterThan(variant, workerMeta)) return variant.id
  }
  return ''
}

export function buildHeuristicSwarmAssignment({
  inventory,
  currentConfig = {},
  nativeQuota = null,
  locale = 'zh-CN',
  now = Date.now(),
} = {}) {
  const isEn = String(locale || '').toLowerCase().startsWith('en')
  const isVi = String(locale || '').toLowerCase().startsWith('vi')
  const pickText = (zh, en, vi) => (isEn ? en : (isVi ? vi : zh))
  const isNativeExhausted = createNativeExhaustionChecker(nativeQuota, now)
  const classifierTimeoutMs = resolveClassifierTimeoutBudgetMs(currentConfig)
  const classifierLatencyBudgetMs = Math.max(1000, classifierTimeoutMs - 1000)
  const classifierTimeoutLabel = formatTimeoutSeconds(classifierTimeoutMs)
  const classifierTimeoutViLabel = classifierTimeoutLabel.replace(/s$/, ' giây')

  // 1. Worker primary: prefer native high-efficiency executor Helium (official Orchestrator executor), then Hydrogen / Sonnet / Neon / Carbon
  const nativeWorker = pickBestNativeVariant(
    inventory,
    ['gemini-helium', 'gemini-hydrogen', 'claude-sonnet-native', 'gemini-neon', 'gemini-carbon'],
    ['high', 'medium', 'low'],
  )
  const thirdPartyWorker = pickBestThirdPartyVariant(inventory, {
    preferTiers: ['strong', 'flagship', 'balanced', 'fast'],
    effortOrder: ['high', 'medium', 'max', 'xhigh', 'low', ''],
    preferFastLatency: true,
  })
  const workerChoice = nativeWorker || thirdPartyWorker
  const workerModel = workerChoice?.id || ''
  const workerFamilyGroup = workerChoice?.familyGroup || workerChoice?.modelObj?.familyGroup || ''
  const workerRank = workerChoice?.baseRank || workerChoice?.modelObj?.baseRank || 80

  // 2. Worker escalation: lowModel (must be strictly cheaper/lighter than primary) & maxModel (strongest flagship)
  const workerLowModel = pickLighterWorkerModel(inventory, inventory.modelIdMeta.get(workerModel))
  const nativeMax = pickBestNativeVariant(
    inventory,
    ['gemini-carbon', 'gemini-neon', 'claude-opus-native'],
    ['high', 'xhigh', 'medium'],
  )
  const thirdPartyMax = pickBestThirdPartyVariant(inventory, {
    preferTiers: ['flagship', 'strong'],
    effortOrder: ['high', 'max', 'xhigh', 'medium', ''],
    healthyOnly: Boolean(nativeMax),
  })
  let workerMaxModel = ''
  if (nativeMax && nativeMax.baseRank > workerRank && nativeMax.id !== workerModel) {
    workerMaxModel = nativeMax.id
  } else if (thirdPartyMax && thirdPartyMax.modelObj.baseRank > workerRank && thirdPartyMax.id !== workerModel) {
    workerMaxModel = thirdPartyMax.id
  }

  // 3. Verifier: prefer flagship from a different family than worker for cross-family code review
  const nativeVerifier = pickBestNativeVariant(
    inventory,
    ['claude-opus-native', 'gemini-carbon', 'gemini-neon', 'claude-sonnet-native'],
    ['high', 'medium'],
  )
  const thirdPartyVerifier = pickBestThirdPartyVariant(inventory, {
    preferTiers: ['flagship', 'strong'],
    effortOrder: ['high', 'xhigh', 'max', 'medium', ''],
    excludeFamilyGroups: workerFamilyGroup ? [workerFamilyGroup] : [],
    healthyOnly: Boolean(nativeVerifier),
  })
  const verifierModel = thirdPartyVerifier?.id || nativeVerifier?.id || FOLLOW_MAIN_SENTINEL

  // 4. Researcher: prefer flagship / strong analytical model
  const nativeResearcher = pickBestNativeVariant(
    inventory,
    ['gemini-carbon', 'gemini-neon', 'claude-opus-native', 'gemini-helium'],
    ['high', 'medium'],
  )
  const thirdPartyResearcher = pickBestThirdPartyVariant(inventory, {
    preferTiers: ['flagship', 'strong'],
    effortOrder: ['high', 'medium', 'xhigh', 'max', ''],
    healthyOnly: Boolean(nativeResearcher),
  })
  const researcherModel = thirdPartyResearcher?.id || nativeResearcher?.id || ''

  // 5. Monitor & Narrator: always lightweight/low-cost so they never burn flagship main-session quota
  const lightSupport = pickLightSupportVariant(inventory)
  const monitorModel = lightSupport?.id || ''
  const narratorModel = lightSupport?.id || ''

  // 6. Quota fallback chain: healthy third-party models ordered flagship -> strong -> fast, then diverse non-exhausted native
  const rawFallbackCandidates = []
  const sortedThirdPartyForFallback = [...inventory.thirdPartyModels]
    .filter(m => !m.coolingDown && m.status !== 'error')
    .sort((a, b) => {
      if (b.baseRank !== a.baseRank) return b.baseRank - a.baseRank
      return (a.ewmaMs ?? 15_000) - (b.ewmaMs ?? 15_000)
    })
  for (const m of sortedThirdPartyForFallback) {
    const v = pickEffortVariant(m.variants, ['high', 'max', 'medium', 'xhigh', 'low', ''])
    if (v) rawFallbackCandidates.push(v.id)
  }
  const workerMetaForFb = inventory.modelIdMeta.get(workerModel)
  const workerNativePool = workerMetaForFb?.source === 'native' ? (inferQuotaPoolForModel(workerModel) || '') : ''
  const nativeFallbackOrder = workerNativePool === 'gemini'
    ? ['claude-sonnet-native', 'claude-opus-native', 'gemini-neon', 'gemini-carbon']
    : ['gemini-neon', 'gemini-carbon', 'claude-sonnet-native', 'claude-opus-native']
  for (const famName of nativeFallbackOrder) {
    const v = pickBestNativeVariant(inventory, [famName], ['high', 'medium'])
    if (v && v.family !== nativeWorker?.family) rawFallbackCandidates.push(v.id)
  }
  if (rawFallbackCandidates.length < 2) {
    for (const famName of nativeFallbackOrder) {
      const v = pickBestNativeVariant(inventory, [famName], ['high', 'medium'])
      if (v) rawFallbackCandidates.push(v.id)
    }
  }
  const fallbackChain = buildDiverseFallbackChain(rawFallbackCandidates, {
    workerModel,
    metaOf: id => inventory.modelIdMeta.get(id),
    isNativeExhausted,
    maxLen: 6,
  })

  // 7. Classifier model (PreToolUse hook uses configured timeoutMs -> pick fastest healthy third-party model within budget!)
  const classifierCandidates = [...inventory.thirdPartyModels]
    .filter(m => !m.coolingDown && m.status !== 'error' && m.healthStatus !== 'error')
    .sort((a, b) => {
      const aFast = a.tier === 'fast' ? 0 : 1
      const bFast = b.tier === 'fast' ? 0 : 1
      // Prefer models within (timeoutMs - 1s) headroom, or explicitly fast-tier models
      const aLat = a.ewmaMs ?? (aFast === 0 ? 3000 : 10000)
      const bLat = b.ewmaMs ?? (bFast === 0 ? 3000 : 10000)
      const aWithinBudget = aLat <= classifierLatencyBudgetMs ? 0 : 1
      const bWithinBudget = bLat <= classifierLatencyBudgetMs ? 0 : 1
      if (aWithinBudget !== bWithinBudget) return aWithinBudget - bWithinBudget
      if (aLat !== bLat) return aLat - bLat
      return aFast - bFast
    })
  const classifierModel = classifierCandidates[0]?.ref || ''

  // Only what the preview drawer shows. Anything omitted here (effort bounds, thresholds, switches,
  // other roles' escalation, custom roles, role fallbacks) keeps its saved value when the plan is applied.
  const plan = {
    defaultSwarmWorkerModel: workerModel,
    swarmRoleModels: {
      verifier: verifierModel,
      researcher: researcherModel,
      monitor: monitorModel,
      narrator: narratorModel,
    },
    swarmRoleEffort: {
      worker: { mode: 'auto' },
      verifier: { mode: 'auto' },
      researcher: { mode: 'auto' },
      monitor: { mode: 'fixed' },
      narrator: { mode: 'fixed' },
    },
    swarmRoleEscalation: {
      worker: { lowModel: workerLowModel, highModel: '', maxModel: workerMaxModel },
    },
    swarmQuotaFallback: { fallbackModel: fallbackChain[0] || '', fallbackChain },
    swarmRoleClassifier: { model: classifierModel },
  }

  const reasons = {
    worker: nativeWorker
      ? pickText(
          `选用综合性价比高的原生主力模型 ${workerModel}，开启自动思考档位按复杂度弹性调节`,
          `Selected high-value native workhorse ${workerModel} with auto effort scaling`,
          `Chọn mô hình gốc chủ lực ${workerModel} kèm tự động điều chỉnh mức suy luận`,
        )
      : pickText(
          `选用当前健康可用的主力第三方模型 ${workerModel || '跟随主会话'} 并开启自动思考档位`,
          `Selected healthy third-party workhorse ${workerModel || 'Follow Main Session'} with auto effort`,
          `Chọn mô hình bên thứ ba chủ lực ${workerModel || 'Theo phiên chính'} kèm tự động điều chỉnh mức suy luận`,
        ),
    workerEscalation: pickText(
      `低复杂度降档至 ${workerLowModel || '同模型自动降档'}（避免小任务倒挂消耗贵模型），极高复杂度升档至 ${workerMaxModel || '同模型最高档'}`,
      `Downshift low complexity to ${workerLowModel || 'same-model low effort'} and escalate max complexity to ${workerMaxModel || 'same-model max effort'}`,
      `Hạ độ phức tạp thấp xuống ${workerLowModel || 'cùng mô hình mức thấp'} và nâng độ phức tạp cực cao lên ${workerMaxModel || 'cùng mô hình mức cao nhất'}`,
    ),
    verifier: pickText(
      `选用高推理能力且与默认力工互补的模型 ${verifierModel}，做异构交叉审查更稳妥`,
      `Assigned strong reasoning model ${verifierModel} (cross-family where available) for independent code review`,
      `Chọn mô hình suy luận mạnh ${verifierModel} khác dòng để kiểm duyệt chéo độc lập`,
    ),
    researcher: pickText(
      `选用强综合分析与长上下文模型 ${researcherModel || '跟随默认力工'} 负责调研与方案设计`,
      `Assigned analytical model ${researcherModel || 'Follow Default Worker'} for research and architecture planning`,
      `Chọn mô hình phân tích mạnh ${researcherModel || 'Theo Worker mặc định'} cho nghiên cứu và lập kế hoạch`,
    ),
    monitor: pickText(
      `监控仅定时检查停滞，固定轻量低耗模型 ${monitorModel || '跟随主会话'}，避免消耗高阶主会话资源`,
      `Stall monitor uses lightweight fixed model ${monitorModel || 'Follow Main Session'} to avoid wasting flagship capacity`,
      `Giám sát dùng mô hình nhẹ cố định ${monitorModel || 'Theo phiên chính'} để tránh lãng phí mô hình cao cấp`,
    ),
    narrator: pickText(
      `解说仅维护面板摘要，固定轻量低耗模型 ${narratorModel || '跟随主会话'}`,
      `Narrator uses lightweight fixed model ${narratorModel || 'Follow Main Session'} for overview summaries`,
      `Thuyết minh dùng mô hình nhẹ cố định ${narratorModel || 'Theo phiên chính'} cho tóm tắt bảng`,
    ),
    quotaFallback: fallbackChain.length
      ? pickText(
          `按能力与健康度自动排布 ${fallbackChain.length} 个兜底模型，避免主模型受限时无模型可切`,
          `Populated ${fallbackChain.length} healthy fallback models by capability and health`,
          `Tự động sắp xếp ${fallbackChain.length} mô hình dự phòng khỏe mạnh theo năng lực và độ ổn định`,
        )
      : pickText(
          '当前暂无额外第三方模型可加入兜底链，建议至少配置一个第三方供应商',
          'No additional third-party models available for the fallback chain yet',
          'Chưa có thêm mô hình bên thứ ba cho chuỗi dự phòng',
        ),
    classifier: classifierModel
      ? pickText(
          `评估 Hook 有 ${classifierTimeoutLabel} 超时预算，选用当前延迟更低且健康的第三方模型（避开慢模型导致频繁超时回退）`,
          `PreToolUse hook has a ${classifierTimeoutLabel} budget; picked the fastest healthy third-party model to avoid timeout fallbacks`,
          `Hook phân loại giới hạn ${classifierTimeoutViLabel}; chọn mô hình bên thứ ba phản hồi nhanh nhất để tránh hết giờ`,
        )
      : pickText(
          '暂无健康第三方模型，评估器将自动使用本地启发式规则',
          'No healthy third-party model found; classifier will use local heuristics',
          'Không có mô hình bên thứ ba khỏe mạnh; bộ phân loại sẽ dùng quy tắc cục bộ',
        ),
  }

  const summary = pickText(
    `基于当前 ${inventory.summary.thirdPartyModelCount} 个第三方模型与 ${inventory.summary.nativeFamilyCount} 个原生模型族的能力分层及延迟画像，已生成防倒挂、带异构审查与兜底链的蜂群分配方案。`,
    `Evaluated ${inventory.summary.thirdPartyModelCount} third-party models and ${inventory.summary.nativeFamilyCount} native families by capability tier, latency, and health to produce a balanced Swarm routing plan.`,
    `Đã đánh giá ${inventory.summary.thirdPartyModelCount} mô hình bên thứ ba và ${inventory.summary.nativeFamilyCount} dòng mô hình gốc theo năng lực, độ trễ và sức khỏe để tạo cấu hình định tuyến Swarm tối ưu.`,
  )

  return { plan, reasons, summary }
}

function buildAutoAssignPrompts({ inventory, currentConfig, locale = 'zh-CN' }) {
  const langLabel = String(locale || '').toLowerCase().startsWith('en')
    ? 'English'
    : (String(locale || '').toLowerCase().startsWith('vi') ? 'Vietnamese' : 'Simplified Chinese (简体中文)')
  const classifierTimeoutLabel = formatTimeoutSeconds(resolveClassifierTimeoutBudgetMs(currentConfig))

  const healthyThirdParty = inventory.thirdPartyModels.filter(m => !m.coolingDown && m.status !== 'error')
  const promptThirdParty = healthyThirdParty.length ? healthyThirdParty : inventory.thirdPartyModels
  const thirdPartySummary = promptThirdParty.map(m => ({
    ref: m.ref,
    provider: m.providerName,
    model: m.model,
    tier: m.tier,
    variants: m.variants.map(v => v.id),
    ewmaMs: m.ewmaMs,
    status: m.status,
    coolingDown: m.coolingDown,
    contextWindow: m.contextWindow || undefined,
  }))

  const nativeSummary = inventory.nativeFamilies.map(f => ({
    family: f.family,
    tier: f.tier,
    role: f.roleNote || undefined,
    variants: f.variants.map(v => v.id),
  }))

  const system = [
    'You are a concise Swarm routing architect. Given the user\'s real available third-party and native models (capability tier, latency ewmaMs, health, context window), output ONLY one compact JSON object (no markdown fences, no extra text). Do NOT assume or speculate about billing/quota.',
    'Rules:',
    '1. Every model ID MUST be copied verbatim from `availableThirdParty[].variants` or `availableNative[].variants`. `""` is allowed only for workerLow/workerHigh/workerMax, `"__follow_main__"` only for verifier/researcher. Never invent IDs. Do NOT pick any model with `coolingDown: true` or `status: "error"`.',
    `2. \`classifierModel\` MUST be a third-party \`ref\` (\`providerId::model\`) from \`availableThirdParty\` with lowest healthy latency (PreToolUse hook timeout is ${classifierTimeoutLabel}).`,
    '3. Never invert cost/tier: `workerLow` MUST be lighter/faster than `worker` (or `""`). `workerMax` MUST be flagship (or `""`).',
    '4. `verifier` should prefer a strong/flagship model from a different family than `worker`.',
    '5. `monitor` and `narrator` must use cheap/fast models (fixed effort), never a flagship.',
    '6. `fallbackChain`: 1-6 healthy model IDs ordered by capability & reliability.',
    `7. Write \`summary\` (<= 45 chars) and each \`reasons\` value (<= 28 chars, focus on capability/role fit/latency) concisely in ${langLabel}.`,
    'JSON format:',
    '{"summary":"...","worker":"<id>","workerLow":"<id|>","workerHigh":"<id|>","workerMax":"<id|>","verifier":"<id>","researcher":"<id>","monitor":"<id>","narrator":"<id>","fallbackChain":["<id>"],"classifierModel":"<ref|>","reasons":{"worker":"...","workerEscalation":"...","verifier":"...","researcher":"...","monitor":"...","narrator":"...","quotaFallback":"...","classifier":"..."}}',
  ].join('\n')

  const user = JSON.stringify({
    availableThirdParty: thirdPartySummary,
    availableNative: nativeSummary,
    current: {
      worker: currentConfig?.defaultSwarmWorkerModel || '',
      roles: currentConfig?.swarmRoleModels || {},
      workerEsc: currentConfig?.swarmRoleEscalation?.worker || {},
      fallbackChain: currentConfig?.swarmQuotaFallback?.fallbackChain || [],
      classifier: currentConfig?.swarmRoleClassifier?.model || '',
    },
  })

  return { system, user }
}

function parseJsonObjectFromLlm(rawText) {
  const raw = String(rawText || '').trim()
  if (!raw) return null
  const unfenced = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  try {
    const parsed = JSON.parse(unfenced)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {}
  const first = unfenced.indexOf('{')
  const last = unfenced.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try {
      const parsed = JSON.parse(unfenced.slice(first, last + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {}
  }
  return null
}

const asObject = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})

function nearestEffort(effort, supportedEfforts) {
  if (supportedEfforts.includes(effort)) return effort
  const idx = EFFORT_ORDER.indexOf(effort)
  let closest = ''
  let bestDist = Infinity
  for (const candidate of supportedEfforts) {
    const dist = Math.abs(EFFORT_ORDER.indexOf(candidate) - idx)
    if (dist < bestDist) {
      bestDist = dist
      closest = candidate
    }
  }
  return closest
}

// Bounds the evaluator set explicitly, snapped to what the model supports. Unset bounds are omitted so the saved ones survive.
function resolveEffortBounds(src, supportedEfforts, currentEntry) {
  const snap = value => {
    const effort = String(value || '').trim().toLowerCase()
    return EFFORT_ORDER.includes(effort) && supportedEfforts.length >= 2 ? nearestEffort(effort, supportedEfforts) : ''
  }
  const inverted = (min, max) => Boolean(min && max) && EFFORT_ORDER.indexOf(min) > EFFORT_ORDER.indexOf(max)
  const minEffort = snap(src.minEffort)
  let maxEffort = snap(src.maxEffort)
  if (inverted(minEffort, maxEffort)) maxEffort = minEffort
  if (inverted(minEffort || currentEntry.minEffort, maxEffort || currentEntry.maxEffort)) return {}
  return { ...(minEffort ? { minEffort } : {}), ...(maxEffort ? { maxEffort } : {}) }
}

// Returns null when the output assigns no real model to any role; the caller then uses the heuristic baseline.
export function sanitizeLlmAssignment(parsed, { inventory, baseline, currentConfig = {}, nativeQuota = null, now = Date.now() }) {
  const rawPlan = Object.keys(asObject(parsed?.plan)).length ? parsed.plan : asObject(parsed)
  const basePlan = baseline.plan
  const adjustments = []
  const metaOf = id => inventory.modelIdMeta.get(id)
  const isNativeExhausted = createNativeExhaustionChecker(nativeQuota, now)
  const isModelHealthy = id => {
    const meta = metaOf(id)
    if (!meta) return false
    if (meta.source === 'third_party') return !meta.coolingDown && meta.status !== 'error'
    return meta.available !== false
  }
  const isRefHealthy = ref => {
    const m = inventory.thirdPartyModels.find(x => x.ref === ref)
    return Boolean(m && !m.coolingDown && m.status !== 'error' && m.healthStatus !== 'error')
  }

  const resolveModelId = val => {
    const s = String(val ?? '').trim()
    if (!s || inventory.validModelIds.has(s)) return s
    // A bare model name shared by several providers does not identify one of them
    const byRef = inventory.thirdPartyModels.find(m => m.ref === s)
    const byName = byRef ? [byRef] : inventory.thirdPartyModels.filter(m => m.model === s)
    if (byName.length === 1 && byName[0].variants[0]?.id) return byName[0].variants[0].id
    adjustments.push(`dropped invalid model id: ${s}`)
    return null
  }

  let validRoleCount = 0
  const replaced = new Set() // plan items whose final value is not the evaluator's own choice
  const resolveRoleModel = (role, val, fallback, { allowFollowMain = false } = {}) => {
    if (allowFollowMain && String(val ?? '').trim() === FOLLOW_MAIN_SENTINEL) return FOLLOW_MAIN_SENTINEL
    const id = resolveModelId(val)
    if (!id) {
      replaced.add(role)
      return fallback
    }
    if (!isModelHealthy(id) && fallback && isModelHealthy(fallback)) {
      adjustments.push(`rejected unhealthy model on ${role} (${id} -> ${fallback})`)
      replaced.add(role)
      return fallback
    }
    validRoleCount++
    return id
  }

  const rawRoles = asObject(rawPlan.swarmRoleModels)
  const workerModel = resolveRoleModel('worker', rawPlan.defaultSwarmWorkerModel ?? rawPlan.worker, basePlan.defaultSwarmWorkerModel)
  const swarmRoleModels = {}
  for (const role of ['verifier', 'researcher', 'monitor', 'narrator']) {
    swarmRoleModels[role] = resolveRoleModel(role, rawRoles[role] ?? rawPlan[role], basePlan.swarmRoleModels[role], {
      allowFollowMain: role === 'verifier' || role === 'researcher',
    })
  }
  if (validRoleCount === 0) return null

  // Guard monitor/narrator from burning flagship models; the baseline is only a flagship when nothing else exists
  for (const role of ['monitor', 'narrator']) {
    const chosenId = swarmRoleModels[role]
    const baseId = basePlan.swarmRoleModels[role]
    if (chosenId !== baseId && metaOf(chosenId)?.tier === 'flagship' && metaOf(baseId) && metaOf(baseId).tier !== 'flagship') {
      adjustments.push(`prevented flagship waste on ${role} (${chosenId} -> ${baseId})`)
      swarmRoleModels[role] = baseId
      replaced.add(role)
    }
  }

  const rawEfforts = asObject(rawPlan.swarmRoleEffort)
  const swarmRoleEffort = {}
  for (const role of SWARM_BUILTIN_ROLES) {
    const src = asObject(rawEfforts[role])
    const roleModel = role === 'worker' ? workerModel : (swarmRoleModels[role] || workerModel)
    swarmRoleEffort[role] = {
      mode: src.mode === 'auto' || src.mode === 'fixed' ? src.mode : basePlan.swarmRoleEffort[role].mode,
      ...resolveEffortBounds(src, metaOf(roleModel)?.supportedEfforts || [], asObject(currentConfig?.swarmRoleEffort?.[role])),
    }
  }

  // Worker escalation: every rank check runs against the worker actually chosen above, not the baseline's worker
  const workerMeta = metaOf(workerModel)
  const rawEsc = asObject(asObject(rawPlan.swarmRoleEscalation).worker)
  const baseEsc = basePlan.swarmRoleEscalation.worker
  const isLowOk = id => id !== workerModel && isLighterThan(metaOf(id), workerMeta)
  const isUpperOk = id => id !== workerModel && Boolean(metaOf(id) && workerMeta) && metaOf(id).baseRank >= workerMeta.baseRank
  // An explicit "" means no switch; a missing or invalid value uses the fallback
  const resolveEscalation = (val, fallback) => (val === undefined || val === null ? fallback : (resolveModelId(val) ?? fallback))

  const safeLow = pickLighterWorkerModel(inventory, workerMeta)
  let lowModel = resolveEscalation(rawEsc.lowModel ?? rawPlan.workerLow, safeLow)
  if (lowModel && !isModelHealthy(lowModel)) {
    adjustments.push(`rejected unhealthy lowModel (${lowModel} -> ${safeLow || 'none'})`)
    lowModel = safeLow
  } else if (lowModel && !isLowOk(lowModel)) {
    if (lowModel !== workerModel) adjustments.push(`prevented lowModel inversion (${lowModel} >= ${workerModel})`)
    lowModel = lowModel === workerModel ? '' : safeLow
  }
  let highModel = resolveEscalation(rawEsc.highModel ?? rawPlan.workerHigh, '')
  if (highModel && !isModelHealthy(highModel)) {
    adjustments.push(`dropped unhealthy highModel (${highModel})`)
    highModel = ''
  } else if (highModel && !isUpperOk(highModel)) {
    if (highModel !== workerModel) adjustments.push(`dropped highModel weaker than worker (${highModel} < ${workerModel})`)
    highModel = ''
  }
  const safeMax = isUpperOk(baseEsc.maxModel) ? baseEsc.maxModel : ''
  let maxModel = resolveEscalation(rawEsc.maxModel ?? rawPlan.workerMax, safeMax)
  if (maxModel && !isModelHealthy(maxModel)) {
    adjustments.push(`rejected unhealthy maxModel (${maxModel} -> ${safeMax || 'none'})`)
    maxModel = safeMax
  } else if (maxModel && !isUpperOk(maxModel)) {
    if (maxModel !== workerModel) adjustments.push(`dropped maxModel weaker than worker (${maxModel} < ${workerModel})`)
    maxModel = maxModel === workerModel ? '' : safeMax
  }

  const rawEscValues = [rawEsc.lowModel ?? rawPlan.workerLow, rawEsc.highModel ?? rawPlan.workerHigh, rawEsc.maxModel ?? rawPlan.workerMax]
  if ([lowModel, highModel, maxModel].some((id, i) => id !== String(rawEscValues[i] ?? '').trim())) replaced.add('workerEscalation')

  const rawFb = asObject(rawPlan.swarmQuotaFallback)
  const rawChain = [rawFb.fallbackChain, rawPlan.fallbackChain].find(Array.isArray) || []
  const resolvedChain = [...new Set(rawChain.map(resolveModelId).filter(Boolean))]
  const healthyInChain = resolvedChain.filter(isModelHealthy)
  const baseHasHealthy = basePlan.swarmQuotaFallback.fallbackChain.some(isModelHealthy)
  let cleanedChain = resolvedChain
  if (healthyInChain.length !== resolvedChain.length && (healthyInChain.length > 0 || baseHasHealthy)) {
    for (const id of resolvedChain) {
      if (!isModelHealthy(id)) adjustments.push(`dropped unhealthy fallback model: ${id}`)
    }
    cleanedChain = healthyInChain
  }
  const nonExhaustedInChain = cleanedChain.filter(id => !(metaOf(id)?.source === 'native' && isNativeExhausted(id)))
  const baseHasNonExhausted = basePlan.swarmQuotaFallback.fallbackChain.some(id => !(metaOf(id)?.source === 'native' && isNativeExhausted(id)))
  if (nonExhaustedInChain.length !== cleanedChain.length && (nonExhaustedInChain.length > 0 || baseHasNonExhausted)) {
    for (const id of cleanedChain) {
      if (metaOf(id)?.source === 'native' && isNativeExhausted(id)) {
        adjustments.push(`dropped exhausted native fallback model: ${id}`)
      }
    }
    cleanedChain = nonExhaustedInChain
  }
  let diversifiedChain = cleanedChain.length
    ? buildDiverseFallbackChain(cleanedChain, { workerModel, metaOf, isNativeExhausted, maxLen: 6 })
    : []
  const hasHealthyNonWorkerBase = basePlan.swarmQuotaFallback.fallbackChain.some(
    id => id !== workerModel && isModelHealthy(id) && !(metaOf(id)?.source === 'native' && isNativeExhausted(id)),
  )
  if (!diversifiedChain.length || (diversifiedChain[0] === workerModel && hasHealthyNonWorkerBase)) {
    const hadRawChain = cleanedChain.length > 0
    const mergedCandidates = [...cleanedChain, ...basePlan.swarmQuotaFallback.fallbackChain]
    diversifiedChain = buildDiverseFallbackChain(mergedCandidates, { workerModel, metaOf, isNativeExhausted, maxLen: 6 })
    replaced.add('quotaFallback')
    if (hadRawChain) adjustments.push('adjusted fallbackChain for cross-pool diversity against chosen worker')
  } else if (diversifiedChain.length !== cleanedChain.length || diversifiedChain[0] !== cleanedChain[0]) {
    adjustments.push('adjusted fallbackChain for cross-pool diversity')
  }
  const fallbackChain = diversifiedChain

  const resolveClassifierRef = val => {
    const s = String(val ?? '').trim()
    let matched = ''
    if (inventory.validThirdPartyRefs.has(s)) {
      matched = s
    } else if (s) {
      const stripped = stripEffortSuffix(s)
      const hits = inventory.thirdPartyModels.filter(m => m.model === s || m.model === stripped || m.variants.some(v => v.id === s))
      if (hits.length === 1) matched = hits[0].ref
    }
    if (matched) {
      if (!isRefHealthy(matched)) {
        adjustments.push(`rejected unhealthy classifier ref (${matched} -> ${basePlan.swarmRoleClassifier.model || 'none'})`)
        replaced.add('classifier')
        return basePlan.swarmRoleClassifier.model
      }
      return matched
    }
    if (s) adjustments.push(`dropped invalid classifier ref: ${s}`)
    replaced.add('classifier')
    return basePlan.swarmRoleClassifier.model
  }

  const plan = {
    defaultSwarmWorkerModel: workerModel,
    swarmRoleModels,
    swarmRoleEffort,
    swarmRoleEscalation: { worker: { lowModel, highModel, maxModel } },
    swarmQuotaFallback: { fallbackModel: fallbackChain[0] || '', fallbackChain },
    swarmRoleClassifier: { model: resolveClassifierRef(asObject(rawPlan.swarmRoleClassifier).model ?? rawPlan.classifierModel) },
  }

  // A reason has to describe the final value: the evaluator's text for its own choices, the baseline's for baseline values
  const rawReasons = asObject(parsed?.reasons)
  const reasonFor = (key, pick) => {
    if (rawReasons[key] && !replaced.has(key)) return String(rawReasons[key]).trim()
    return JSON.stringify(pick(plan)) === JSON.stringify(pick(basePlan)) ? baseline.reasons[key] : ''
  }
  const reasons = {
    worker: reasonFor('worker', p => p.defaultSwarmWorkerModel),
    workerEscalation: reasonFor('workerEscalation', p => p.swarmRoleEscalation.worker),
    verifier: reasonFor('verifier', p => p.swarmRoleModels.verifier),
    researcher: reasonFor('researcher', p => p.swarmRoleModels.researcher),
    monitor: reasonFor('monitor', p => p.swarmRoleModels.monitor),
    narrator: reasonFor('narrator', p => p.swarmRoleModels.narrator),
    quotaFallback: reasonFor('quotaFallback', p => p.swarmQuotaFallback.fallbackChain),
    classifier: reasonFor('classifier', p => p.swarmRoleClassifier.model),
  }

  return { plan, reasons, summary: String(parsed?.summary || baseline.summary).trim(), adjustments }
}

async function runWithTimeout(taskFn, timeoutMs, externalSignal) {
  const controller = new AbortController()
  let timer = null
  let onAbort = null
  const interrupted = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(Object.assign(new Error(`auto-assign timeout after ${timeoutMs}ms`), { code: 'AUTO_ASSIGN_TIMEOUT' }))
    }, timeoutMs)
    onAbort = () => {
      controller.abort()
      reject(Object.assign(new Error('auto-assign aborted'), { name: 'AbortError' }))
    }
    if (externalSignal?.aborted) onAbort()
    else externalSignal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    if (controller.signal.aborted) return await interrupted
    return await Promise.race([taskFn(controller.signal), interrupted])
  } finally {
    clearTimeout(timer)
    externalSignal?.removeEventListener('abort', onAbort)
  }
}

export function resolveEvaluatorReasoning(requested, supportedEfforts = []) {
  const allowed = Array.isArray(supportedEfforts)
    ? supportedEfforts.map(e => String(e || '').trim().toLowerCase()).filter(e => EFFORT_ORDER.includes(e))
    : []
  const req = String(requested || '').trim().toLowerCase()
  if (req && req !== 'auto' && EFFORT_ORDER.includes(req)) {
    return allowed.length === 0 ? req : nearestEffort(req, allowed)
  }
  if (allowed.includes('low')) return 'low'
  if (allowed.includes('off')) return 'off'
  return allowed[0] || ''
}

// The console localizes fallbackReasonKey itself; this text is for logs and other API callers.
function describeFallbackReason(key, args, locale) {
  const isZh = String(locale || 'zh').toLowerCase().startsWith('zh')
  const arg = args[0] ?? ''
  switch (key) {
    case 'no_evaluator': return isZh ? '没有健康可用的第三方评估模型' : 'no healthy third-party evaluator model'
    case 'evaluator_not_found': return isZh ? `指定的评估模型不存在：${arg}` : `evaluator model not found: ${arg}`
    case 'evaluator_cooling_down': return isZh ? `指定的评估模型正在冷却：${arg}` : `evaluator model is cooling down: ${arg}`
    case 'timeout': return isZh ? `评估超时（${arg} 秒）` : `evaluation timed out (${arg}s)`
    case 'invalid_output': return isZh ? '评估模型未返回有效方案' : 'evaluator returned no valid plan'
    case 'request_failed': return isZh ? `评估请求失败：${arg}` : `evaluator request failed: ${arg}`
    default: return ''
  }
}

const abortedResult = () => ({ ok: false, aborted: true, error: 'aborted' })

export async function generateSwarmAutoAssignment({
  evaluatorModel = 'auto',
  evaluatorReasoning = 'auto',
  currentConfig = {},
  providers,
  gatewayEntries = [],
  healthStore,
  nativeQuota,
  supplierQuotas,
  dataDir,
  locale = 'zh-CN',
  fetchImpl,
  streamCompletionImpl = streamCompletion,
  timeoutMs = undefined,
  signal = undefined,
  now = Date.now(),
} = {}) {
  if (signal?.aborted) return abortedResult()
  const startedAt = Date.now()
  const elapsed = () => Math.max(0, Date.now() - startedAt)

  const resolvedProviders = Array.isArray(providers) ? providers : loadCatalog()
  const inventory = collectAvailableModelInventory({
    providers: resolvedProviders,
    gatewayEntries,
    healthStore,
    now,
  })
  const baseline = buildHeuristicSwarmAssignment({ inventory, currentConfig, nativeQuota, locale, now })

  const wantHeuristicOnly = String(evaluatorModel || '').trim().toLowerCase() === 'heuristic'
  const { picked, reasonKey, reasonArgs } = wantHeuristicOnly
    ? { picked: null, reasonKey: '', reasonArgs: [] }
    : resolveAutoAssignEvaluator(inventory, resolvedProviders, evaluatorModel)

  let method = 'heuristic'
  let fallbackReasonKey = ''
  let fallbackReasonArgs = []
  const fallBack = (key, ...args) => {
    fallbackReasonKey = key
    fallbackReasonArgs = args
  }
  let finalResult = { ...baseline, adjustments: [] }
  const usedEvaluatorRef = picked?.ref || ''
  const usedEvaluatorLabel = picked?.label || ''
  let usedEvaluatorReasoning = ''

  if (!wantHeuristicOnly) {
    if (!picked?.target) {
      fallBack(reasonKey, ...reasonArgs)
    } else {
      let timeoutSeconds = 0
      try {
        const evalEfforts = modelReasoningEfforts(picked.target, picked.target.model)
        const evalReasoning = resolveEvaluatorReasoning(evaluatorReasoning, evalEfforts)
        usedEvaluatorReasoning = evalReasoning

        const defaultTimeoutForEffort = (evalReasoning === 'high' || evalReasoning === 'xhigh' || evalReasoning === 'max')
          ? 60_000
          : (evalReasoning === 'medium' ? 45_000 : DEFAULT_AUTO_ASSIGN_TIMEOUT_MS)
        const effectiveTimeout = Math.min(
          MAX_AUTO_ASSIGN_TIMEOUT_MS,
          Math.max(3000, Math.round(Number(timeoutMs) || defaultTimeoutForEffort)),
        )
        timeoutSeconds = Math.round(effectiveTimeout / 1000)
        const maxOutTokens = (evalReasoning === 'high' || evalReasoning === 'xhigh' || evalReasoning === 'max')
          ? 2400
          : (evalReasoning === 'medium' ? 1400 : 700)
        const { system, user } = buildAutoAssignPrompts({ inventory, currentConfig, locale })
        const effectiveFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch

        const rawOutput = await runWithTimeout(upstreamSignal => streamCompletionImpl({
          ref: picked.target,
          system,
          messages: [{ role: 'user', content: user }],
          reasoning: evalReasoning,
          maxOutputTokens: maxOutTokens,
          fetchImpl: effectiveFetch,
          signal: upstreamSignal,
          providers: resolvedProviders,
        }), effectiveTimeout, signal)

        const parsed = parseJsonObjectFromLlm(rawOutput)
        const sanitized = parsed
          ? sanitizeLlmAssignment(parsed, { inventory, baseline, currentConfig, nativeQuota, now })
          : null
        if (sanitized) {
          method = 'llm'
          finalResult = sanitized
        } else {
          fallBack('invalid_output')
        }
      } catch (err) {
        if (signal?.aborted) return abortedResult()
        if (err?.code === 'AUTO_ASSIGN_TIMEOUT') fallBack('timeout', timeoutSeconds)
        else fallBack('request_failed', String(err?.message || err || 'unknown').slice(0, 180))
      }
    }
  }

  return {
    ok: true,
    method,
    evaluatorModel: usedEvaluatorRef,
    evaluatorLabel: usedEvaluatorLabel,
    evaluatorReasoning: usedEvaluatorReasoning,
    latencyMs: elapsed(),
    fallbackReason: describeFallbackReason(fallbackReasonKey, fallbackReasonArgs, locale),
    fallbackReasonKey,
    fallbackReasonArgs,
    adjustments: finalResult.adjustments || [],
    inventory: {
      ...inventory.summary,
      thirdPartyModels: inventory.thirdPartyModels.map(m => ({
        ref: m.ref,
        label: m.label,
        tier: m.tier,
        ewmaMs: m.ewmaMs,
        available: m.available,
      })),
      nativeFamilies: inventory.nativeFamilies.map(f => ({
        family: f.family,
        tier: f.tier,
        available: f.available,
      })),
    },
    summary: finalResult.summary,
    plan: finalResult.plan,
    reasons: finalResult.reasons,
  }
}

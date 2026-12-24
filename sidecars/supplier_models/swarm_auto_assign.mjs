import { loadHealthStore } from './health.mjs'
import { findModel, loadCatalog, modelReasoningEfforts, streamCompletion } from './provider.mjs'
import {
  DEFAULT_CLASSIFIER_TIMEOUT_MS,
  FOLLOW_MAIN_SENTINEL,
} from './swarm_role_classifier.mjs'

export const DEFAULT_AUTO_ASSIGN_TIMEOUT_MS = 35_000
export const MAX_AUTO_ASSIGN_TIMEOUT_MS = 90_000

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

export function inferModelCapabilityProfile(modelName, efforts = []) {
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

      const efforts = modelReasoningEfforts(prov, model)
      const profile = inferModelCapabilityProfile(model, efforts)

      let variants = gwByRef.get(ref) || []
      if (variants.length === 0) {
        if (efforts.length > 0) {
          variants = efforts.map(eff => ({
            id: `${model}-${eff}`,
            effort: eff,
            defaultEffort: efforts[efforts.length - 1],
          }))
        } else {
          variants = [{ id: model, effort: '', defaultEffort: '' }]
        }
      }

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
          tier: profile.tier,
          baseRank: profile.baseRank,
          familyGroup: profile.familyGroup,
          ewmaMs,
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
    modelIdMeta.set(item.id, { ...entry, source: 'native' })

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

export function pickAutoAssignEvaluatorModel(providers, {
  preferredModel = '',
  healthStore,
  now = Date.now(),
} = {}) {
  const resolvedProviders = Array.isArray(providers) ? providers : loadCatalog()
  if (!Array.isArray(resolvedProviders) || resolvedProviders.length === 0) return null
  const inv = collectAvailableModelInventory({
    providers: resolvedProviders,
    healthStore,
    now,
  })

  const pref = String(preferredModel || '').trim()
  if (pref && pref !== 'auto') {
    const exact = inv.thirdPartyModels.find(m => m.ref === pref || m.model === pref || stripEffortSuffix(pref) === m.model)
    if (exact) {
      try {
        return {
          ref: exact.ref,
          label: exact.label,
          tier: exact.tier,
          ewmaMs: exact.ewmaMs,
          target: findModel(exact.ref, resolvedProviders),
        }
      } catch {
        const prov = resolvedProviders.find(p => p.id === exact.providerId)
        if (prov) {
          return {
            ref: exact.ref,
            label: exact.label,
            tier: exact.tier,
            ewmaMs: exact.ewmaMs,
            target: { ...prov, model: exact.model },
          }
        }
      }
    }
  }

  // Prefer the strongest healthy third-party model for one-off global architecture evaluation
  const candidates = inv.thirdPartyModels
    .filter(m => !m.coolingDown)
    .sort((a, b) => {
      const aErr = a.status === 'error' ? 1 : 0
      const bErr = b.status === 'error' ? 1 : 0
      if (aErr !== bErr) return aErr - bErr
      if (b.baseRank !== a.baseRank) return b.baseRank - a.baseRank
      const aLat = a.ewmaMs ?? 10_000
      const bLat = b.ewmaMs ?? 10_000
      return aLat - bLat
    })

  const best = candidates[0] || inv.thirdPartyModels[0]
  if (!best) return null
  try {
    return {
      ref: best.ref,
      label: best.label,
      tier: best.tier,
      ewmaMs: best.ewmaMs,
      target: findModel(best.ref, resolvedProviders),
    }
  } catch {
    const prov = resolvedProviders.find(p => p.id === best.providerId)
    if (!prov) return null
    return {
      ref: best.ref,
      label: best.label,
      tier: best.tier,
      ewmaMs: best.ewmaMs,
      target: { ...prov, model: best.model },
    }
  }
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
} = {}) {
  const excluded = new Set(excludeFamilyGroups)
  const pool = inventory.thirdPartyModels.filter(m => m.available)
  const effectivePool = pool.length ? pool : inventory.thirdPartyModels.filter(m => !m.coolingDown)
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

export function buildHeuristicSwarmAssignment({
  inventory,
  currentConfig = {},
  locale = 'zh-CN',
} = {}) {
  const isEn = String(locale || '').toLowerCase().startsWith('en')
  const isVi = String(locale || '').toLowerCase().startsWith('vi')
  const pickText = (zh, en, vi) => (isEn ? en : (isVi ? vi : zh))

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
  const fastThirdPartyLow = pickBestThirdPartyVariant(inventory, {
    preferTiers: ['fast', 'balanced'],
    effortOrder: ['low', 'medium', 'off', ''],
    preferFastLatency: true,
  })
  const nativeLow = pickBestNativeVariant(
    inventory,
    ['gemini-hydrogen', 'gemini-helium'],
    ['low', 'medium'],
  )
  let workerLowModel = ''
  if (fastThirdPartyLow && fastThirdPartyLow.modelObj.baseRank < workerRank && fastThirdPartyLow.id !== workerModel) {
    workerLowModel = fastThirdPartyLow.id
  } else if (nativeLow && nativeLow.baseRank < workerRank && nativeLow.id !== workerModel && nativeLow.family !== nativeWorker?.family) {
    workerLowModel = nativeLow.id
  }

  const nativeMax = pickBestNativeVariant(
    inventory,
    ['gemini-carbon', 'gemini-neon', 'claude-opus-native'],
    ['high', 'xhigh', 'medium'],
  )
  const thirdPartyMax = pickBestThirdPartyVariant(inventory, {
    preferTiers: ['flagship', 'strong'],
    effortOrder: ['high', 'max', 'xhigh', 'medium', ''],
  })
  let workerMaxModel = ''
  if (nativeMax && nativeMax.baseRank > workerRank && nativeMax.id !== workerModel) {
    workerMaxModel = nativeMax.id
  } else if (thirdPartyMax && thirdPartyMax.modelObj.baseRank > workerRank && thirdPartyMax.id !== workerModel) {
    workerMaxModel = thirdPartyMax.id
  }

  // 3. Verifier: prefer flagship from a different family than worker for cross-family code review
  const thirdPartyVerifier = pickBestThirdPartyVariant(inventory, {
    preferTiers: ['flagship', 'strong'],
    effortOrder: ['high', 'xhigh', 'max', 'medium', ''],
    excludeFamilyGroups: workerFamilyGroup ? [workerFamilyGroup] : [],
  })
  const nativeVerifier = pickBestNativeVariant(
    inventory,
    ['claude-opus-native', 'gemini-carbon', 'gemini-neon', 'claude-sonnet-native'],
    ['high', 'medium'],
  )
  const verifierModel = thirdPartyVerifier?.id || nativeVerifier?.id || FOLLOW_MAIN_SENTINEL

  // 4. Researcher: prefer flagship / strong analytical model
  const thirdPartyResearcher = pickBestThirdPartyVariant(inventory, {
    preferTiers: ['flagship', 'strong'],
    effortOrder: ['high', 'medium', 'xhigh', 'max', ''],
  })
  const nativeResearcher = pickBestNativeVariant(
    inventory,
    ['gemini-carbon', 'gemini-neon', 'claude-opus-native', 'gemini-helium'],
    ['high', 'medium'],
  )
  const researcherModel = thirdPartyResearcher?.id || nativeResearcher?.id || ''

  // 5. Monitor & Narrator: always lightweight/low-cost so they never burn flagship main-session quota
  const lightSupport = fastThirdPartyLow || nativeLow
  const monitorModel = lightSupport?.id || ''
  const narratorModel = lightSupport?.id || ''

  // 6. Quota fallback chain: all healthy third-party models ordered flagship -> strong -> fast, then secondary native
  const fallbackChain = []
  const seenFb = new Set()
  const addFallback = id => {
    const s = String(id || '').trim()
    if (!s || seenFb.has(s) || fallbackChain.length >= 6) return
    seenFb.add(s)
    fallbackChain.push(s)
  }

  const sortedThirdPartyForFallback = [...inventory.thirdPartyModels]
    .filter(m => !m.coolingDown)
    .sort((a, b) => {
      if (b.baseRank !== a.baseRank) return b.baseRank - a.baseRank
      return (a.ewmaMs ?? 15_000) - (b.ewmaMs ?? 15_000)
    })
  for (const m of sortedThirdPartyForFallback) {
    const v = pickEffortVariant(m.variants, ['high', 'max', 'medium', 'xhigh', 'low', ''])
    if (v) addFallback(v.id)
  }
  const altNativeFb = pickBestNativeVariant(
    inventory,
    ['claude-sonnet-native', 'claude-opus-native', 'gemini-neon', 'gemini-carbon'],
    ['high', 'medium'],
  )
  if (altNativeFb && altNativeFb.family !== nativeWorker?.family) {
    addFallback(altNativeFb.id)
  }

  // 7. Classifier model (PreToolUse hook has 4.5s timeout -> pick fastest healthy third-party model!)
  const classifierCandidates = [...inventory.thirdPartyModels]
    .filter(m => !m.coolingDown)
    .sort((a, b) => {
      const aErr = a.status === 'error' ? 1 : 0
      const bErr = b.status === 'error' ? 1 : 0
      if (aErr !== bErr) return aErr - bErr
      const aFast = a.tier === 'fast' ? 0 : 1
      const bFast = b.tier === 'fast' ? 0 : 1
      // Prefer fast latency models under 8s, or explicitly fast-tier models
      const aLat = a.ewmaMs ?? (aFast === 0 ? 3000 : 10000)
      const bLat = b.ewmaMs ?? (bFast === 0 ? 3000 : 10000)
      const aWithinBudget = aLat <= 8000 ? 0 : 1
      const bWithinBudget = bLat <= 8000 ? 0 : 1
      if (aWithinBudget !== bWithinBudget) return aWithinBudget - bWithinBudget
      if (aLat !== bLat) return aLat - bLat
      return aFast - bFast
    })
  const classifierModel = classifierCandidates[0]?.ref || ''

  const currentEffort = currentConfig?.swarmRoleEffort || {}
  const currentEsc = currentConfig?.swarmRoleEscalation || {}
  const currentCustomRoles = Array.isArray(currentConfig?.swarmCustomRoles) ? currentConfig.swarmCustomRoles : []
  const currentQuota = currentConfig?.swarmQuotaFallback || {}
  const currentClassifier = currentConfig?.swarmRoleClassifier || {}

  const plan = {
    defaultSwarmWorkerModel: workerModel,
    swarmRoleModels: {
      verifier: verifierModel,
      researcher: researcherModel,
      monitor: monitorModel,
      narrator: narratorModel,
    },
    swarmRoleEffort: {
      worker: { mode: 'auto', minEffort: '', maxEffort: '' },
      verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
      researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
      monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
      narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
    },
    swarmRoleEscalation: {
      worker: {
        lowModel: workerLowModel,
        highModel: '',
        maxModel: workerMaxModel,
      },
      verifier: { lowModel: '', highModel: '', maxModel: '' },
      researcher: { lowModel: '', highModel: '', maxModel: '' },
      monitor: { lowModel: '', highModel: '', maxModel: '' },
      narrator: { lowModel: '', highModel: '', maxModel: '' },
    },
    swarmQuotaFallback: {
      enabled: true,
      softThreshold: Number.isFinite(Number(currentQuota.softThreshold)) ? Number(currentQuota.softThreshold) : 0.35,
      softAction: currentQuota.softAction || 'downshift_effort',
      threshold: Number.isFinite(Number(currentQuota.threshold)) ? Number(currentQuota.threshold) : 0.2,
      fallbackModel: fallbackChain[0] || '',
      fallbackChain,
      respectRoleEffort: currentQuota.respectRoleEffort !== false,
      roleFallbacks: currentQuota.roleFallbacks && typeof currentQuota.roleFallbacks === 'object'
        ? { ...currentQuota.roleFallbacks }
        : {},
    },
    swarmRoleClassifier: {
      enabled: true,
      model: classifierModel,
      timeoutMs: Number(currentClassifier.timeoutMs) || DEFAULT_CLASSIFIER_TIMEOUT_MS,
      overrideExplicitModel: Boolean(currentClassifier.overrideExplicitModel),
    },
    ...(currentCustomRoles.length ? { swarmCustomRoles: currentCustomRoles } : {}),
  }

  // Keep user's explicit non-empty custom role models untouched in heuristic mode
  void currentEffort
  void currentEsc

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
          `评估 Hook 有 4.5s 超时预算，选用当前延迟更低且健康的第三方模型（避开 >10s 慢模型导致频繁超时回退）`,
          `PreToolUse hook has a 4.5s budget; picked the fastest healthy third-party model to avoid timeout fallbacks`,
          `Hook phân loại giới hạn 4.5 giây; chọn mô hình bên thứ ba phản hồi nhanh nhất để tránh hết giờ`,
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

  const thirdPartySummary = inventory.thirdPartyModels.map(m => ({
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
    '1. Every model ID MUST be copied verbatim from `availableThirdParty[].variants` or `availableNative[].variants` (or `""` / `"__follow_main__"`). Never invent IDs.',
    '2. `classifierModel` MUST be a third-party `ref` (`providerId::model`) from `availableThirdParty` with lowest healthy latency (PreToolUse hook timeout is 4.5s).',
    '3. Never invert cost/tier: `workerLow` MUST be lighter/faster than `worker` (or `""`). `workerMax` MUST be flagship (or `""`).',
    '4. `verifier` should prefer a strong/flagship model from a different family than `worker`.',
    '5. `monitor` and `narrator` must use cheap/fast models (fixed effort).',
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

function sanitizeLlmAssignment(parsed, { inventory, baseline, currentConfig }) {
  const rawPlan = parsed?.plan && typeof parsed.plan === 'object' ? parsed.plan : parsed
  if (!rawPlan || typeof rawPlan !== 'object') return null

  const adjustments = []
  const validateModel = (val, fallback, { allowFollowMain = false, allowEmpty = true } = {}) => {
    const s = String(val ?? '').trim()
    if (!s) return allowEmpty ? '' : fallback
    if (allowFollowMain && s === FOLLOW_MAIN_SENTINEL) return FOLLOW_MAIN_SENTINEL
    if (inventory.validModelIds.has(s)) return s
    // Try stripping effort suffix or resolving by ref
    const byRef = inventory.thirdPartyModels.find(m => m.ref === s || m.model === s)
    if (byRef?.variants?.[0]?.id) return byRef.variants[0].id
    adjustments.push(`dropped invalid model id: ${s}`)
    return fallback
  }

  const validateClassifierRef = (val, fallback) => {
    const s = String(val ?? '').trim()
    if (!s) return ''
    if (inventory.validThirdPartyRefs.has(s)) return s
    const stripped = stripEffortSuffix(s)
    const hit = inventory.thirdPartyModels.find(m => m.model === s || m.model === stripped || m.variants.some(v => v.id === s))
    if (hit) return hit.ref
    adjustments.push(`dropped invalid classifier ref: ${s}`)
    return fallback
  }

  const basePlan = baseline.plan
  const rawWorkerVal = rawPlan.defaultSwarmWorkerModel !== undefined ? rawPlan.defaultSwarmWorkerModel : rawPlan.worker
  const workerModel = validateModel(rawWorkerVal, basePlan.defaultSwarmWorkerModel, { allowEmpty: true })
  const rawRoles = rawPlan.swarmRoleModels && typeof rawPlan.swarmRoleModels === 'object' ? rawPlan.swarmRoleModels : {}
  const swarmRoleModels = {
    verifier: validateModel(rawRoles.verifier !== undefined ? rawRoles.verifier : rawPlan.verifier, basePlan.swarmRoleModels.verifier, { allowFollowMain: true }),
    researcher: validateModel(rawRoles.researcher !== undefined ? rawRoles.researcher : rawPlan.researcher, basePlan.swarmRoleModels.researcher, { allowFollowMain: true }),
    monitor: validateModel(rawRoles.monitor !== undefined ? rawRoles.monitor : rawPlan.monitor, basePlan.swarmRoleModels.monitor, { allowFollowMain: false }),
    narrator: validateModel(rawRoles.narrator !== undefined ? rawRoles.narrator : rawPlan.narrator, basePlan.swarmRoleModels.narrator, { allowFollowMain: false }),
  }

  // Guard monitor/narrator from burning flagship models when a lighter baseline exists
  for (const lightRole of ['monitor', 'narrator']) {
    const chosenId = swarmRoleModels[lightRole]
    const baseId = basePlan.swarmRoleModels[lightRole]
    if (!chosenId || !baseId || chosenId === baseId) continue
    const chosenMeta = inventory.modelIdMeta.get(chosenId)
    const baseMeta = inventory.modelIdMeta.get(baseId)
    if (chosenMeta?.tier === 'flagship' && baseMeta && baseMeta.tier !== 'flagship') {
      adjustments.push(`prevented flagship waste on ${lightRole} (${chosenId} -> ${baseId})`)
      swarmRoleModels[lightRole] = baseId
    }
  }

  const rawEfforts = rawPlan.swarmRoleEffort && typeof rawPlan.swarmRoleEffort === 'object' ? rawPlan.swarmRoleEffort : {}
  const swarmRoleEffort = {}
  for (const role of SWARM_BUILTIN_ROLES) {
    const src = rawEfforts[role] && typeof rawEfforts[role] === 'object' ? rawEfforts[role] : {}
    const fb = basePlan.swarmRoleEffort[role]
    const mode = src.mode === 'auto' || src.mode === 'fixed' ? src.mode : fb.mode
    const minEffort = EFFORT_ORDER.includes(String(src.minEffort || '').toLowerCase()) ? String(src.minEffort).toLowerCase() : ''
    let maxEffort = EFFORT_ORDER.includes(String(src.maxEffort || '').toLowerCase()) ? String(src.maxEffort).toLowerCase() : ''
    if (minEffort && maxEffort && EFFORT_ORDER.indexOf(minEffort) > EFFORT_ORDER.indexOf(maxEffort)) {
      maxEffort = minEffort
    }
    swarmRoleEffort[role] = { mode, minEffort, maxEffort }
  }

  const rawEsc = rawPlan.swarmRoleEscalation && typeof rawPlan.swarmRoleEscalation === 'object' ? rawPlan.swarmRoleEscalation : {}
  const swarmRoleEscalation = {}
  for (const role of SWARM_BUILTIN_ROLES) {
    const src = rawEsc[role] && typeof rawEsc[role] === 'object' ? rawEsc[role] : {}
    const fb = basePlan.swarmRoleEscalation[role]
    const rawLow = src.lowModel !== undefined ? src.lowModel : (role === 'worker' ? rawPlan.workerLow : '')
    const rawHigh = src.highModel !== undefined ? src.highModel : (role === 'worker' ? rawPlan.workerHigh : '')
    const rawMax = src.maxModel !== undefined ? src.maxModel : (role === 'worker' ? rawPlan.workerMax : '')
    let lowModel = validateModel(rawLow, fb.lowModel)
    const highModel = validateModel(rawHigh, fb.highModel)
    let maxModel = validateModel(rawMax, fb.maxModel)

    // Guard against obvious cost/tier inversion on worker escalation
    if (role === 'worker' && lowModel && workerModel) {
      const primaryMeta = inventory.modelIdMeta.get(workerModel)
      const lowMeta = inventory.modelIdMeta.get(lowModel)
      if (primaryMeta && lowMeta && (getTierRank(lowMeta.tier) > getTierRank(primaryMeta.tier) || lowMeta.baseRank >= primaryMeta.baseRank)) {
        adjustments.push(`prevented lowModel inversion (${lowModel} > ${workerModel})`)
        lowModel = fb.lowModel
      }
      if (lowModel === workerModel) lowModel = ''
    }
    if (role === 'worker' && maxModel && maxModel === workerModel) {
      maxModel = ''
    }
    swarmRoleEscalation[role] = { lowModel, highModel, maxModel }
  }

  const rawFb = rawPlan.swarmQuotaFallback && typeof rawPlan.swarmQuotaFallback === 'object' ? rawPlan.swarmQuotaFallback : {}
  const rawChain = Array.isArray(rawFb.fallbackChain)
    ? rawFb.fallbackChain
    : (Array.isArray(rawPlan.fallbackChain) ? rawPlan.fallbackChain : [])
  const cleanedChain = []
  const seenFb = new Set()
  for (const item of rawChain) {
    const valid = validateModel(item, '', { allowEmpty: true })
    if (valid && !seenFb.has(valid) && cleanedChain.length < 6) {
      seenFb.add(valid)
      cleanedChain.push(valid)
    }
  }
  const finalChain = cleanedChain.length ? cleanedChain : basePlan.swarmQuotaFallback.fallbackChain
  const validSoftActions = new Set(['none', 'downshift_effort', 'use_low_model'])
  const softAction = validSoftActions.has(String(rawFb.softAction || '').toLowerCase())
    ? String(rawFb.softAction).toLowerCase()
    : basePlan.swarmQuotaFallback.softAction
  const thresholdNum = Number(rawFb.threshold)
  const threshold = Number.isFinite(thresholdNum) ? Math.round(Math.min(0.5, Math.max(0.05, thresholdNum)) * 1000) / 1000 : basePlan.swarmQuotaFallback.threshold
  const softNum = Number(rawFb.softThreshold)
  const softThreshold = Number.isFinite(softNum)
    ? Math.round(Math.min(0.8, Math.max(threshold, softNum)) * 1000) / 1000
    : basePlan.swarmQuotaFallback.softThreshold

  const swarmQuotaFallback = {
    enabled: rawFb.enabled !== false,
    softThreshold,
    softAction,
    threshold,
    fallbackModel: finalChain[0] || '',
    fallbackChain: finalChain,
    respectRoleEffort: rawFb.respectRoleEffort !== false,
    roleFallbacks: basePlan.swarmQuotaFallback.roleFallbacks,
  }

  const rawClf = rawPlan.swarmRoleClassifier && typeof rawPlan.swarmRoleClassifier === 'object' ? rawPlan.swarmRoleClassifier : {}
  const rawClfModel = rawClf.model !== undefined ? rawClf.model : rawPlan.classifierModel
  const clfTimeout = Number(rawClf.timeoutMs)
  const swarmRoleClassifier = {
    enabled: rawClf.enabled !== false,
    model: validateClassifierRef(rawClfModel, basePlan.swarmRoleClassifier.model),
    timeoutMs: Number.isFinite(clfTimeout) ? Math.min(8000, Math.max(1000, Math.round(clfTimeout))) : basePlan.swarmRoleClassifier.timeoutMs,
    overrideExplicitModel: typeof rawClf.overrideExplicitModel === 'boolean'
      ? rawClf.overrideExplicitModel
      : Boolean(currentConfig?.swarmRoleClassifier?.overrideExplicitModel),
  }

  const rawReasons = parsed?.reasons && typeof parsed.reasons === 'object' ? parsed.reasons : {}
  const reasons = {
    worker: String(rawReasons.worker || baseline.reasons.worker).trim(),
    workerEscalation: String(rawReasons.workerEscalation || baseline.reasons.workerEscalation).trim(),
    verifier: String(rawReasons.verifier || baseline.reasons.verifier).trim(),
    researcher: String(rawReasons.researcher || baseline.reasons.researcher).trim(),
    monitor: String(rawReasons.monitor || baseline.reasons.monitor).trim(),
    narrator: String(rawReasons.narrator || baseline.reasons.narrator).trim(),
    quotaFallback: String(rawReasons.quotaFallback || baseline.reasons.quotaFallback).trim(),
    classifier: String(rawReasons.classifier || baseline.reasons.classifier).trim(),
  }

  const summary = String(parsed?.summary || baseline.summary).trim()
  const plan = {
    defaultSwarmWorkerModel: workerModel,
    swarmRoleModels,
    swarmRoleEffort,
    swarmRoleEscalation,
    swarmQuotaFallback,
    swarmRoleClassifier,
    ...(basePlan.swarmCustomRoles ? { swarmCustomRoles: basePlan.swarmCustomRoles } : {}),
  }

  return { plan, reasons, summary, adjustments }
}

async function runWithTimeout(taskFn, timeoutMs) {
  const controller = new AbortController()
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error(`auto-assign timeout after ${timeoutMs}ms`))
    }, timeoutMs)
  })
  try {
    return await Promise.race([taskFn(controller.signal), timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export function resolveEvaluatorReasoning(requested, supportedEfforts = []) {
  const allowed = Array.isArray(supportedEfforts)
    ? supportedEfforts.map(e => String(e || '').trim().toLowerCase()).filter(e => EFFORT_ORDER.includes(e))
    : []
  const req = String(requested || '').trim().toLowerCase()
  if (req && req !== 'auto' && EFFORT_ORDER.includes(req)) {
    if (allowed.length === 0 || allowed.includes(req)) return req
    const reqIdx = EFFORT_ORDER.indexOf(req)
    let closest = allowed[0]
    let bestDist = Infinity
    for (const candidate of allowed) {
      const dist = Math.abs(EFFORT_ORDER.indexOf(candidate) - reqIdx)
      if (dist < bestDist) {
        bestDist = dist
        closest = candidate
      }
    }
    return closest
  }
  if (allowed.includes('low')) return 'low'
  if (allowed.includes('off')) return 'off'
  return allowed[0] || ''
}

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
  now = Date.now(),
} = {}) {
  const startedAt = Date.now()
  const elapsed = () => Math.max(0, Date.now() - startedAt)

  const resolvedProviders = Array.isArray(providers) ? providers : loadCatalog()
  const inventory = collectAvailableModelInventory({
    providers: resolvedProviders,
    gatewayEntries,
    healthStore,
    now,
  })
  const baseline = buildHeuristicSwarmAssignment({ inventory, currentConfig, locale })

  const wantHeuristicOnly = String(evaluatorModel || '').trim().toLowerCase() === 'heuristic'
  const picked = wantHeuristicOnly
    ? null
    : pickAutoAssignEvaluatorModel(resolvedProviders, {
        preferredModel: evaluatorModel,
        healthStore,
        now,
      })

  let method = 'heuristic'
  let fallbackReason = ''
  let finalResult = { ...baseline, adjustments: [] }
  const usedEvaluatorRef = picked?.ref || ''
  const usedEvaluatorLabel = picked?.label || ''
  let usedEvaluatorReasoning = ''

  if (!wantHeuristicOnly) {
    if (!picked?.target) {
      fallbackReason = 'no available third-party evaluator model'
    } else {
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
        const maxOutTokens = (evalReasoning === 'high' || evalReasoning === 'xhigh' || evalReasoning === 'max')
          ? 2400
          : (evalReasoning === 'medium' ? 1400 : 700)
        const { system, user } = buildAutoAssignPrompts({ inventory, currentConfig, locale })
        const effectiveFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch

        const rawOutput = await runWithTimeout(signal => streamCompletionImpl({
          ref: picked.target,
          system,
          messages: [{ role: 'user', content: user }],
          reasoning: evalReasoning,
          maxOutputTokens: maxOutTokens,
          fetchImpl: effectiveFetch,
          signal,
          providers: resolvedProviders,
        }), effectiveTimeout)

        const parsed = parseJsonObjectFromLlm(rawOutput)
        const sanitized = parsed
          ? sanitizeLlmAssignment(parsed, { inventory, baseline, currentConfig })
          : null
        if (sanitized) {
          method = 'llm'
          finalResult = sanitized
        } else {
          fallbackReason = 'invalid evaluator JSON output'
        }
      } catch (err) {
        fallbackReason = String(err?.message || err || 'evaluator request failed').slice(0, 180)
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
    fallbackReason,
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

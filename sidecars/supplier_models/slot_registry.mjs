import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { modelReasoningEfforts } from './provider.mjs'

export const SLOT_MIN = 2000 // MODEL_PLACEHOLDER_M1000
export const SLOT_PREFERRED_MIN = 2500 // MODEL_PLACEHOLDER_M1500
export const SLOT_MAX = 2650 // MODEL_PLACEHOLDER_M1650
export const FORBIDDEN_ENUMS = new Set([0, 326, 1021])

const CANONICAL_EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const DEFAULT_EFFORT_PRIORITY = ['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'off']

export const DEFAULT_SLOTS_FILE = join(
  homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  'agy-supplier-models',
  'model-slots.json',
)

const PLACEHOLDER_RE = /^MODEL_PLACEHOLDER_M(\d+)$/

export function placeholderNameForEnum(enumNum) {
  const n = Number(enumNum)
  if (!Number.isInteger(n) || n < 1000) return null
  return `MODEL_PLACEHOLDER_M${n - 1000}`
}

export function enumForPlaceholderName(name) {
  if (typeof name !== 'string') return null
  const match = name.trim().match(PLACEHOLDER_RE)
  if (!match) return null
  return 1000 + Number(match[1])
}

export function parseModelEnumValue(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    if (/^\d+$/.test(trimmed)) return Number(trimmed)
    return enumForPlaceholderName(trimmed)
  }
  return null
}

function isValidSlot(enumNum) {
  return (
    Number.isInteger(enumNum)
    && enumNum >= SLOT_MIN
    && enumNum <= SLOT_MAX
    && !FORBIDDEN_ENUMS.has(enumNum)
  )
}

function loadSlotsFile(storePath) {
  try {
    const raw = JSON.parse(readFileSync(storePath, 'utf8'))
    const slotsObj = raw && typeof raw === 'object' && raw.slots && typeof raw.slots === 'object'
      ? raw.slots
      : {}
    const out = {}
    const seen = new Set()
    for (const [ref, val] of Object.entries(slotsObj)) {
      const enumNum = parseModelEnumValue(val)
      if (!ref || !isValidSlot(enumNum) || seen.has(enumNum)) continue
      out[ref] = enumNum
      seen.add(enumNum)
    }
    return out
  } catch {
    return {}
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

function normalizeUsedEnums(usedUpstreamEnums) {
  const out = new Set(FORBIDDEN_ENUMS)
  if (!usedUpstreamEnums) return out
  for (const item of usedUpstreamEnums) {
    const parsed = parseModelEnumValue(item)
    if (parsed !== null) out.add(parsed)
  }
  return out
}

function canonicalizeEfforts(rawEfforts) {
  if (!Array.isArray(rawEfforts) || rawEfforts.length === 0) return []
  const unique = new Set()
  for (const item of rawEfforts) {
    const val = String(item || '').trim().toLowerCase()
    if (val) unique.add(val)
  }
  const ordered = CANONICAL_EFFORT_ORDER.filter(e => unique.has(e))
  for (const val of unique) {
    if (!ordered.includes(val)) ordered.push(val)
  }
  return ordered
}

export function pickDefaultEffort(efforts, explicitDefaultEffort = '') {
  if (!Array.isArray(efforts) || efforts.length === 0) return ''
  const explicit = typeof explicitDefaultEffort === 'string'
    ? explicitDefaultEffort.trim().toLowerCase()
    : ''
  if (explicit && efforts.includes(explicit)) return explicit
  for (const candidate of DEFAULT_EFFORT_PRIORITY) {
    if (efforts.includes(candidate)) return candidate
  }
  return efforts[efforts.length - 1] || ''
}

function* candidateSlots() {
  for (let slot = SLOT_PREFERRED_MIN; slot <= SLOT_MAX; slot++) yield slot
  for (let slot = SLOT_MIN; slot < SLOT_PREFERRED_MIN; slot++) yield slot
}

export function createSlotRegistry({
  storePath = process.env.AGY_SUPPLIER_SLOTS_FILE || DEFAULT_SLOTS_FILE,
} = {}) {
  let persistedSlots = loadSlotsFile(storePath)
  let entries = []
  let byModelId = new Map()
  let byBaseModelId = new Map()
  let bySlotKey = new Map()
  let byRef = new Map()
  let byEnumNum = new Map()
  let byEnumName = new Map()

  function save() {
    const payload = {
      version: 1,
      slots: { ...persistedSlots },
    }
    writeJsonAtomic(storePath, payload)
    return payload
  }

  function reloadFromDisk() {
    persistedSlots = loadSlotsFile(storePath)
    return { ...persistedSlots }
  }

  function syncCatalog(providers = [], usedUpstreamEnums = new Set(), usedUpstreamModelIds = new Set()) {
    const reserved = normalizeUsedEnums(usedUpstreamEnums)
    const upstreamIdsLower = new Set()
    if (usedUpstreamModelIds) {
      for (const id of usedUpstreamModelIds) {
        const s = String(id || '').trim().toLowerCase()
        if (s) upstreamIdsLower.add(s)
      }
    }

    const baseSpecs = []
    const seenBaseRefs = new Set()
    const modelCounts = new Map()

    for (const provider of Array.isArray(providers) ? providers : []) {
      if (!provider || !provider.id || !Array.isArray(provider.models)) continue
      for (const rawModel of provider.models) {
        const model = String(rawModel || '').trim()
        if (!model) continue
        const ref = `${provider.id}::${model}`
        if (seenBaseRefs.has(ref)) continue
        seenBaseRefs.add(ref)
        const meta = provider.modelMeta && typeof provider.modelMeta[model] === 'object' && !Array.isArray(provider.modelMeta[model])
          ? provider.modelMeta[model]
          : {}
        const rawEfforts = meta?.supportsThinking === false
          ? []
          : modelReasoningEfforts(provider, model)
        const efforts = canonicalizeEfforts(rawEfforts)
        const modelLower = model.toLowerCase()
        modelCounts.set(modelLower, (modelCounts.get(modelLower) || 0) + 1)
        baseSpecs.push({ provider, model, modelLower, ref, meta, efforts })
      }
    }

    const activeItems = []
    const seenSlotKeys = new Set()

    for (const spec of baseSpecs) {
      const { provider, model, modelLower, ref, meta, efforts } = spec
      let hasCollision = (modelCounts.get(modelLower) || 0) > 1 || upstreamIdsLower.has(modelLower)
      if (!hasCollision && efforts.length >= 2) {
        for (const effort of efforts) {
          if (upstreamIdsLower.has(`${modelLower}-${effort}`)) {
            hasCollision = true
            break
          }
        }
      }

      const baseModelId = hasCollision ? `${model}--${provider.id}` : model
      const legacyBaseModelId = `supplier::${provider.id}/${model}`

      if (efforts.length >= 2) {
        const defaultEffort = pickDefaultEffort(efforts, meta?.defaultEffort)
        const orderedEfforts = [defaultEffort, ...efforts.filter(e => e !== defaultEffort)]
        for (const effort of orderedEfforts) {
          const slotKey = `${ref}#${effort}`
          seenSlotKeys.add(slotKey)
          activeItems.push({
            provider,
            model,
            ref,
            baseModelId,
            modelId: `${baseModelId}-${effort}`,
            legacyBaseModelId,
            legacyModelId: `${legacyBaseModelId}-${effort}`,
            slotKey,
            effort,
            defaultEffort,
            efforts: [...efforts],
            meta,
          })
        }
      } else {
        const singleEffort = efforts[0] || ''
        const slotKey = ref
        seenSlotKeys.add(slotKey)
        activeItems.push({
          provider,
          model,
          ref,
          baseModelId,
          modelId: baseModelId,
          legacyBaseModelId,
          legacyModelId: legacyBaseModelId,
          slotKey,
          effort: singleEffort,
          defaultEffort: singleEffort,
          efforts: [...efforts],
          meta,
        })
      }
    }

    const claimed = new Set()
    const assigned = new Map()
    let dirty = false

    // Pass 1: keep existing persisted slots for active slotKeys when still valid and non-colliding.
    for (const item of activeItems) {
      const existing = persistedSlots[item.slotKey]
      if (isValidSlot(existing) && !reserved.has(existing) && !claimed.has(existing)) {
        assigned.set(item.slotKey, existing)
        claimed.add(existing)
      }
    }

    // Track slots currently held by inactive persisted keys so we prefer fresh slots first.
    const inactiveHeld = new Map()
    for (const [slotKey, enumNum] of Object.entries(persistedSlots)) {
      if (!seenSlotKeys.has(slotKey) && isValidSlot(enumNum) && !reserved.has(enumNum) && !claimed.has(enumNum)) {
        inactiveHeld.set(enumNum, slotKey)
      }
    }

    function allocateSlot() {
      // First pass: prefer 2500..2650 then spill into 2000..2499, avoiding inactive persisted slots.
      for (const slot of candidateSlots()) {
        if (!reserved.has(slot) && !claimed.has(slot) && !inactiveHeld.has(slot)) {
          return slot
        }
      }
      // Second pass: reclaim lowest-priority inactive persisted slot if slot space is tight.
      for (const slot of candidateSlots()) {
        if (!reserved.has(slot) && !claimed.has(slot)) {
          const evictedKey = inactiveHeld.get(slot)
          if (evictedKey) {
            delete persistedSlots[evictedKey]
            inactiveHeld.delete(slot)
          }
          return slot
        }
      }
      return null
    }

    // Pass 2: allocate unused slot (2500..2650 first, then 2000..2499) for new or colliding slotKeys.
    for (const item of activeItems) {
      if (assigned.has(item.slotKey)) continue
      const slot = allocateSlot()
      if (slot === null) continue
      assigned.set(item.slotKey, slot)
      claimed.add(slot)
      if (persistedSlots[item.slotKey] !== slot) {
        persistedSlots[item.slotKey] = slot
        dirty = true
      }
    }

    // Rebuild lookup indices.
    const nextEntries = []
    const nextByModelId = new Map()
    const nextByBaseModelId = new Map()
    const nextBySlotKey = new Map()
    const nextByRef = new Map()
    const nextByEnumNum = new Map()
    const nextByEnumName = new Map()

    for (const item of activeItems) {
      const enumNum = assigned.get(item.slotKey)
      if (enumNum === undefined) continue
      const enumName = placeholderNameForEnum(enumNum)
      const entry = {
        modelId: item.modelId,
        baseModelId: item.baseModelId,
        legacyModelId: item.legacyModelId,
        legacyBaseModelId: item.legacyBaseModelId,
        ref: item.ref,
        slotKey: item.slotKey,
        effort: item.effort,
        defaultEffort: item.defaultEffort,
        efforts: item.efforts,
        enumNum,
        enumName,
        provider: item.provider,
        model: item.model,
        meta: item.meta,
      }
      nextEntries.push(entry)
      nextByModelId.set(entry.modelId, entry)
      if (entry.legacyModelId) nextByModelId.set(entry.legacyModelId, entry)
      nextBySlotKey.set(entry.slotKey, entry)
      if (!nextByBaseModelId.has(entry.baseModelId) || entry.effort === entry.defaultEffort) {
        nextByBaseModelId.set(entry.baseModelId, entry)
      }
      if (entry.legacyBaseModelId && (!nextByBaseModelId.has(entry.legacyBaseModelId) || entry.effort === entry.defaultEffort)) {
        nextByBaseModelId.set(entry.legacyBaseModelId, entry)
      }
      if (!nextByRef.has(entry.ref) || entry.effort === entry.defaultEffort) {
        nextByRef.set(entry.ref, entry)
      }
      nextByEnumNum.set(entry.enumNum, entry)
      if (enumName) nextByEnumName.set(enumName, entry)
    }

    entries = nextEntries
    byModelId = nextByModelId
    byBaseModelId = nextByBaseModelId
    bySlotKey = nextBySlotKey
    byRef = nextByRef
    byEnumNum = nextByEnumNum
    byEnumName = nextByEnumName

    if (dirty) {
      save()
    }

    return [...entries]
  }

  function resolveByModelId(modelId) {
    if (typeof modelId !== 'string' || !modelId) return null
    return byModelId.get(modelId) || byBaseModelId.get(modelId) || null
  }

  function resolveByRef(ref) {
    if (typeof ref !== 'string' || !ref) return null
    return bySlotKey.get(ref) || byRef.get(ref) || null
  }

  function resolveByEnum(enumNumOrName) {
    if (typeof enumNumOrName === 'number') {
      return byEnumNum.get(enumNumOrName) || null
    }
    if (typeof enumNumOrName === 'string') {
      const trimmed = enumNumOrName.trim()
      if (!trimmed) return null
      const direct = byEnumName.get(trimmed)
      if (direct) return direct
      const parsed = parseModelEnumValue(trimmed)
      if (parsed !== null) return byEnumNum.get(parsed) || null
    }
    return null
  }

  function listEntries() {
    return [...entries]
  }

  function getPersistedSlots() {
    return { ...persistedSlots }
  }

  return {
    storePath,
    syncCatalog,
    resolveByModelId,
    resolveByRef,
    resolveByEnum,
    listEntries,
    getPersistedSlots,
    reloadFromDisk,
    save,
  }
}

import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadHealthStore } from './health.mjs'
import { findModel, loadCatalog, modelReasoningEfforts, resolveModelRef, streamCompletion } from './provider.mjs'
import { createSlotRegistry } from './slot_registry.mjs'
import { lookupSupplierModelQuota, readSupplierQuotaCache } from './supplier_quota.mjs'

export const VALID_SWARM_ROLES = ['worker', 'verifier', 'researcher', 'monitor', 'narrator']
export const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
export const VALID_COMPLEXITIES = ['low', 'medium', 'high', 'max']
export const FOLLOW_MAIN_SENTINEL = '__follow_main__'
export const DEFAULT_CLASSIFIER_CACHE_TTL_MS = 5 * 60 * 1000
export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 4500
export const MAX_ROUTING_LOG_ENTRIES = 20
export const MAX_CLASSIFIER_CACHE_ENTRIES = 64
export const NATIVE_QUOTA_STALE_MS = 60 * 60 * 1000

const VALID_EFFORT_SET = new Set(EFFORT_ORDER)
const VALID_COMPLEXITY_SET = new Set(VALID_COMPLEXITIES)

export const DEFAULT_SWARM_ROLE_EFFORT = Object.freeze({
  worker: Object.freeze({ mode: 'auto', minEffort: '', maxEffort: '' }),
  verifier: Object.freeze({ mode: 'auto', minEffort: '', maxEffort: '' }),
  researcher: Object.freeze({ mode: 'auto', minEffort: '', maxEffort: '' }),
  monitor: Object.freeze({ mode: 'fixed', minEffort: '', maxEffort: '' }),
  narrator: Object.freeze({ mode: 'fixed', minEffort: '', maxEffort: '' }),
})

export const DEFAULT_SWARM_ROLE_ESCALATION = Object.freeze({
  worker: Object.freeze({ lowModel: '', highModel: '', maxModel: '' }),
  verifier: Object.freeze({ lowModel: '', highModel: '', maxModel: '' }),
  researcher: Object.freeze({ lowModel: '', highModel: '', maxModel: '' }),
  monitor: Object.freeze({ lowModel: '', highModel: '', maxModel: '' }),
  narrator: Object.freeze({ lowModel: '', highModel: '', maxModel: '' }),
})

export const VALID_SOFT_QUOTA_ACTIONS = Object.freeze(['none', 'downshift_effort', 'use_low_model'])
const VALID_SOFT_QUOTA_ACTION_SET = new Set(VALID_SOFT_QUOTA_ACTIONS)
const RESERVED_ROLE_IDS = new Set([...VALID_SWARM_ROLES, 'all', 'coordinator'])
const CUSTOM_ROLE_ID_RE = /^[a-z][a-z0-9_-]{1,31}$/
const MAX_CUSTOM_ROLES = 20
const MAX_CUSTOM_ROLE_KEYWORDS = 24
const MAX_FALLBACK_CHAIN = 6

export const DEFAULT_SWARM_QUOTA_FALLBACK = Object.freeze({
  enabled: true,
  softThreshold: 0.35,
  softAction: 'downshift_effort',
  hardEnabled: true,
  threshold: 0.2,
  fallbackModel: '',
  fallbackChain: Object.freeze([]),
  respectRoleEffort: true,
  roleFallbacks: Object.freeze({}),
})

// How the effort of a role's fallback model is chosen: 'inherit' follows roleEffort + respectRoleEffort,
// 'auto' snaps complexity within its own bounds, 'fixed' keeps the configured variant as is.
const VALID_FALLBACK_EFFORT_MODES = new Set(['inherit', 'auto', 'fixed'])
const FIXED_EFFORT_POLICY = Object.freeze({ mode: 'fixed', minEffort: '', maxEffort: '' })

export const NATIVE_MODEL_EFFORTS = Object.freeze({
  'gemini-4-neon': Object.freeze(['low', 'medium', 'high', 'xhigh']),
  'gemini-4-carbon': Object.freeze(['low', 'medium', 'high']),
  'gemini-helium': Object.freeze(['low', 'medium', 'high', 'xhigh']),
  'gemini-4-hydrogen': Object.freeze(['low', 'medium', 'high', 'xhigh']),
  'gemini-4-helium': Object.freeze(['low', 'medium', 'high']),
  'gemini-3.1-pro': Object.freeze(['low', 'medium', 'high']),
  'gemini-3-pro': Object.freeze(['low', 'medium', 'high']),
  'gemini-3-flash': Object.freeze(['minimal', 'low', 'medium', 'high']),
  'gemini-2.5-pro': Object.freeze(['low', 'medium', 'high']),
  'gemini-2.5-flash': Object.freeze(['off', 'minimal', 'low', 'medium', 'high']),
  'claude-opus-5-5': Object.freeze(['low', 'medium', 'high']),
  'claude-sonnet-5-5': Object.freeze(['low', 'medium', 'high']),
  'claude-sonnet-4-6': Object.freeze(['low', 'medium', 'high']),
  'claude-opus-4-6': Object.freeze(['low', 'medium', 'high']),
  'claude-opus-5-6': Object.freeze(['low', 'medium', 'high']),
  'claude-sonnet-4-5': Object.freeze(['low', 'medium', 'high']),
  'claude-opus-4-5': Object.freeze(['low', 'medium', 'high']),
  'gpt-oss-120b': Object.freeze(['low', 'medium', 'high']),
})

const COMPLEXITY_EFFORT_PREFS = Object.freeze({
  low: Object.freeze(['low', 'minimal', 'off', 'medium', 'high', 'xhigh', 'max']),
  medium: Object.freeze(['medium', 'high', 'low', 'minimal', 'xhigh', 'max', 'off']),
  high: Object.freeze(['high', 'xhigh', 'medium', 'max', 'low', 'minimal', 'off']),
  max: Object.freeze(['max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'off']),
})

const MONITOR_ROLE_RE = /^monitor(?:-\d+)?$/i
const NARRATOR_ROLE_RE = /^narrator(?:-\d+)?$/i
const FAST_MODEL_NAME_RE = /(?:^|[\/._-])(?:flash|mini|lite|fast|haiku)(?:$|[\/._-])/i
const EFFORT_SUFFIX_RE = /-(?:off|minimal|low|medium|high|xhigh|max)$/i

const HEURISTIC_KEYWORDS = Object.freeze({
  verifier: Object.freeze([
    'verifier', 'verify', 'review', 'reviewer', 'pr-review', 'code-review',
    'auditor', 'audit', 'qa', 'checker', 'test-runner', 'regression',
    '审查', '评审', '验收', '核对', '复核', '质检', '测试验证',
  ]),
  researcher: Object.freeze([
    'researcher', 'research', 'scout', 'explorer', 'explore',
    'investigate', 'investigator', 'analyst', 'analyze', 'planner',
    'architect', 'read-only', 'disassemble',
    '调研', '排查', '分析', '探索', '逆向', '方案设计', '只读',
  ]),
  worker: Object.freeze([
    'worker', 'dev', 'coder', 'fixer', 'implement', 'refactor',
    'builder', 'editor', 'writer', 'patch',
    '开发', '实现', '修复', '重构', '编码', '改造', '力工',
  ]),
})

const COMPLEXITY_KEYWORDS = Object.freeze({
  max: Object.freeze([
    'reverse engineer', 'reverse-engineer', 'disassemble', 'race condition',
    'concurrency', 'concurrent', 'deadlock', 'root cause', 'root-cause',
    'memory leak', 'corruption', 'protocol reverse', 'binary', 'kernel',
    'high-risk', 'architecture', 'architect',
    '逆向', '反汇编', '并发', '竞态', '死锁', '根治', '根因', '内存泄漏', '架构', '底层协议', '高风险',
  ]),
  high: Object.freeze([
    'refactor', 'review', 'audit', 'security', 'cross-module', 'multi-file',
    'migration', 'migrate', 'performance', 'optimize', 'design', 'deep',
    'redesign', 'regression', 'integration',
    '重构', '审查', '评审', '审计', '安全', '跨模块', '多文件', '迁移', '性能', '优化', '深入',
  ]),
  low: Object.freeze([
    'readme', 'docs', 'doc', 'documentation', 'typo', 'copy', 'comment',
    'changelog', 'smoke', 'ping', 'lookup', 'simple', 'trivial', 'minor',
    'rename', 'formatting', 'format', 'lint fix', 'status check',
    '文案', '注释', '文档', '简单', '微调', '错别字', '顺手', '查一下', '轻改动',
  ]),
})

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

function effortRank(effort) {
  return EFFORT_ORDER.indexOf(effort)
}

function normalizeEffortBound(value) {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return VALID_EFFORT_SET.has(s) ? s : ''
}

function normalizeComplexity(value, fallback = 'medium') {
  const s = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return VALID_COMPLEXITY_SET.has(s) ? s : fallback
}

function normalizeRoleEffortEntry(raw, fallback) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rawMode = typeof input.mode === 'string' ? input.mode.trim().toLowerCase() : ''
  const mode = rawMode === 'auto' || rawMode === 'fixed' ? rawMode : fallback.mode
  let minEffort = normalizeEffortBound(input.minEffort)
  let maxEffort = normalizeEffortBound(input.maxEffort)
  if (minEffort && maxEffort && effortRank(minEffort) > effortRank(maxEffort)) {
    maxEffort = minEffort
  }
  return { mode, minEffort, maxEffort }
}

function normalizeSwarmRoleEffort(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const role of VALID_SWARM_ROLES) {
    out[role] = normalizeRoleEffortEntry(input[role], DEFAULT_SWARM_ROLE_EFFORT[role])
  }
  return out
}

function normalizeEscalationEntry(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    lowModel: typeof input.lowModel === 'string' ? input.lowModel.trim() : '',
    highModel: typeof input.highModel === 'string' ? input.highModel.trim() : '',
    maxModel: typeof input.maxModel === 'string' ? input.maxModel.trim() : '',
  }
}

export function normalizeSwarmRoleEscalation(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const role of VALID_SWARM_ROLES) {
    out[role] = normalizeEscalationEntry(input[role])
  }
  return out
}

export function normalizeSwarmCustomRoles(raw) {
  if (!Array.isArray(raw)) return []
  const seenIds = new Set()
  const out = []
  for (const item of raw) {
    if (out.length >= MAX_CUSTOM_ROLES) break
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const id = typeof item.id === 'string' ? item.id.trim().toLowerCase() : ''
    if (!id || !CUSTOM_ROLE_ID_RE.test(id) || RESERVED_ROLE_IDS.has(id) || seenIds.has(id)) continue
    seenIds.add(id)
    const rawLabel = typeof item.label === 'string' ? item.label.trim() : ''
    const label = (rawLabel || id).slice(0, 40)
    const description = typeof item.description === 'string' ? item.description.trim().slice(0, 240) : ''
    const rawKeywords = Array.isArray(item.keywords) ? item.keywords : []
    const kwSeen = new Set()
    const keywords = []
    for (const kw of rawKeywords) {
      if (keywords.length >= MAX_CUSTOM_ROLE_KEYWORDS) break
      const cleaned = typeof kw === 'string' ? kw.trim() : String(kw ?? '').trim()
      if (!cleaned) continue
      const kwKey = cleaned.toLowerCase()
      if (kwSeen.has(kwKey)) continue
      kwSeen.add(kwKey)
      keywords.push(cleaned)
    }
    const model = typeof item.model === 'string' ? item.model.trim() : ''
    const effort = normalizeRoleEffortEntry(item.effort, { mode: 'auto', minEffort: '', maxEffort: '' })
    const escalation = normalizeEscalationEntry(item.escalation)
    const fallbackModel = typeof item.fallbackModel === 'string' ? item.fallbackModel.trim() : ''
    out.push({
      id,
      label,
      description,
      keywords,
      model,
      effort,
      escalation,
      fallbackModel,
    })
  }
  return out
}

// Keeps only the valid fields that are present, so a partial patch never resets what it leaves out.
export function pickSwarmRoleFallbacksPatch(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const [roleId, value] of Object.entries(input)) {
    const isRole = VALID_SWARM_ROLES.includes(roleId) || (CUSTOM_ROLE_ID_RE.test(roleId) && !RESERVED_ROLE_IDS.has(roleId))
    if (!isRole || !value || typeof value !== 'object' || Array.isArray(value)) continue
    const entry = {}
    if (typeof value.model === 'string') entry.model = value.model.trim()
    if (value.effort && typeof value.effort === 'object' && !Array.isArray(value.effort)) {
      const effort = {}
      const mode = String(value.effort.mode ?? '').trim().toLowerCase()
      if (VALID_FALLBACK_EFFORT_MODES.has(mode)) effort.mode = mode
      if (typeof value.effort.minEffort === 'string') effort.minEffort = normalizeEffortBound(value.effort.minEffort)
      if (typeof value.effort.maxEffort === 'string') effort.maxEffort = normalizeEffortBound(value.effort.maxEffort)
      if (Object.keys(effort).length) entry.effort = effort
    }
    if (Object.keys(entry).length) out[roleId] = entry
  }
  return out
}

// Entries equal to the defaults are kept: dropping them would let a later merge bring back the
// override the user has just cleared.
export function normalizeSwarmRoleFallbacks(raw) {
  return Object.fromEntries(Object.entries(pickSwarmRoleFallbacksPatch(raw)).map(([roleId, entry]) => {
    const { mode = 'inherit', minEffort = '', maxEffort = '' } = entry.effort || {}
    const inverted = minEffort && maxEffort && effortRank(minEffort) > effortRank(maxEffort)
    return [roleId, { model: entry.model || '', effort: { mode, minEffort, maxEffort: inverted ? minEffort : maxEffort } }]
  }))
}

export function mergeSwarmQuotaFallback(current, patch) {
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {}
  const incoming = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  const roleFallbacks = normalizeSwarmRoleFallbacks(base.roleFallbacks)
  for (const [roleId, entry] of Object.entries(pickSwarmRoleFallbacksPatch(incoming.roleFallbacks))) {
    const prev = Object.hasOwn(roleFallbacks, roleId) ? roleFallbacks[roleId] : {}
    roleFallbacks[roleId] = { ...prev, ...entry, effort: { ...prev.effort, ...entry.effort } }
  }
  return { ...base, ...incoming, roleFallbacks }
}

export function normalizeSwarmQuotaFallback(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rawThreshold = input.threshold !== undefined ? Number(input.threshold) : NaN
  const threshold = Number.isFinite(rawThreshold)
    ? Math.min(0.95, Math.max(0, Math.round(rawThreshold * 1000) / 1000))
    : DEFAULT_SWARM_QUOTA_FALLBACK.threshold
  const rawSoft = input.softThreshold !== undefined ? Number(input.softThreshold) : NaN
  let softThreshold = Number.isFinite(rawSoft)
    ? Math.min(0.95, Math.max(0, Math.round(rawSoft * 1000) / 1000))
    : DEFAULT_SWARM_QUOTA_FALLBACK.softThreshold
  const hardEnabled = input.hardEnabled !== undefined ? Boolean(input.hardEnabled) : DEFAULT_SWARM_QUOTA_FALLBACK.hardEnabled
  if (hardEnabled && softThreshold > 0 && softThreshold < threshold) {
    softThreshold = threshold
  }
  const rawSoftAction = typeof input.softAction === 'string' ? input.softAction.trim().toLowerCase() : ''
  const softAction = VALID_SOFT_QUOTA_ACTION_SET.has(rawSoftAction)
    ? rawSoftAction
    : DEFAULT_SWARM_QUOTA_FALLBACK.softAction
  const rawChain = Array.isArray(input.fallbackChain) ? input.fallbackChain : []
  const chainSeen = new Set()
  const fallbackChain = []
  for (const item of rawChain) {
    if (fallbackChain.length >= MAX_FALLBACK_CHAIN) break
    const cleaned = typeof item === 'string' ? item.trim() : ''
    if (!cleaned || chainSeen.has(cleaned)) continue
    chainSeen.add(cleaned)
    fallbackChain.push(cleaned)
  }
  return {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : DEFAULT_SWARM_QUOTA_FALLBACK.enabled,
    softThreshold,
    softAction,
    hardEnabled,
    threshold,
    fallbackModel: typeof input.fallbackModel === 'string' ? input.fallbackModel.trim() : '',
    fallbackChain,
    respectRoleEffort: input.respectRoleEffort !== undefined
      ? Boolean(input.respectRoleEffort)
      : DEFAULT_SWARM_QUOTA_FALLBACK.respectRoleEffort,
    roleFallbacks: normalizeSwarmRoleFallbacks(input.roleFallbacks),
  }
}

function canonicalizeEfforts(rawEfforts) {
  if (!Array.isArray(rawEfforts) || rawEfforts.length === 0) return []
  const seen = new Set()
  for (const item of rawEfforts) {
    const raw = typeof item === 'string' ? item : item?.thinkingSuffix
    const norm = normalizeEffortBound(raw)
    if (norm) seen.add(norm)
  }
  return EFFORT_ORDER.filter(e => seen.has(e))
}

export function stripEffortSuffix(modelId) {
  const raw = String(modelId || '').trim()
  if (!raw) return ''
  return raw.replace(EFFORT_SUFFIX_RE, '')
}

function extractEffortSuffix(modelId) {
  const raw = String(modelId || '').trim().toLowerCase()
  const match = raw.match(EFFORT_SUFFIX_RE)
  return match ? match[0].slice(1) : ''
}

export function resolveSwarmDataDir(dataDir) {
  const explicit = typeof dataDir === 'string' ? dataDir.trim() : ''
  if (explicit) return explicit
  const envDataDir = String(process.env.AGY_SUPPLIER_DATA_DIR || '').trim()
  if (envDataDir) return envDataDir
  const hybridConfigPath = String(process.env.AGY_SUPPLIER_HYBRID_CONFIG || '').trim()
  if (hybridConfigPath) {
    try { return dirname(hybridConfigPath) } catch {}
  }
  const pluginData = String(process.env.PLUGIN_DATA || '').trim()
  if (pluginData) return pluginData
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models')
}

export function resolveClassifierCachePath(dataDir) {
  return join(resolveSwarmDataDir(dataDir), 'swarm-role-classifier-cache.json')
}

export function resolveRoutingLogPath(dataDir) {
  return join(resolveSwarmDataDir(dataDir), 'swarm-routing-log.json')
}

export function resolveNativeQuotaCachePath(dataDir) {
  return join(resolveSwarmDataDir(dataDir), 'native-quota-cache.json')
}

export function readNativeQuotaCache(dataDir) {
  try {
    const raw = JSON.parse(readFileSync(resolveNativeQuotaCachePath(dataDir), 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { version: 1, updatedAt: '', models: {}, groupedModels: {}, buckets: [], recommendedModelIds: [] }
    }
    return {
      version: 1,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      models: raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models) ? raw.models : {},
      groupedModels: raw.groupedModels && typeof raw.groupedModels === 'object' && !Array.isArray(raw.groupedModels)
        ? raw.groupedModels
        : {},
      buckets: Array.isArray(raw.buckets) ? raw.buckets : [],
      recommendedModelIds: Array.isArray(raw.recommendedModelIds) ? raw.recommendedModelIds : [],
    }
  } catch {
    return { version: 1, updatedAt: '', models: {}, groupedModels: {}, buckets: [], recommendedModelIds: [] }
  }
}

export function readSwarmRoutingLog(dataDir) {
  try {
    const raw = JSON.parse(readFileSync(resolveRoutingLogPath(dataDir), 'utf8'))
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : [])
    return list
      .filter(item => item && typeof item === 'object' && !Array.isArray(item))
      .slice(-MAX_ROUTING_LOG_ENTRIES)
  } catch {
    return []
  }
}

export function appendSwarmRoutingLog(entry, dataDir) {
  try {
    if (!entry || typeof entry !== 'object') return readSwarmRoutingLog(dataDir)
    const existing = readSwarmRoutingLog(dataDir)
    const next = [...existing, { ...entry }].slice(-MAX_ROUTING_LOG_ENTRIES)
    writeJsonAtomic(resolveRoutingLogPath(dataDir), next)
    return next
  } catch {
    return []
  }
}

function readClassifierCacheEntries(dataDir, now = Date.now(), allowedRoles = null) {
  try {
    const allowedSet = allowedRoles instanceof Set
      ? allowedRoles
      : new Set(Array.isArray(allowedRoles) ? allowedRoles : VALID_SWARM_ROLES)
    const raw = JSON.parse(readFileSync(resolveClassifierCachePath(dataDir), 'utf8'))
    const rawEntries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object'
      ? raw.entries
      : {}
    const fresh = {}
    for (const [key, val] of Object.entries(rawEntries)) {
      if (!val || typeof val !== 'object') continue
      const cachedAt = Number(val.cachedAt) || 0
      if (!cachedAt || now - cachedAt > DEFAULT_CLASSIFIER_CACHE_TTL_MS) continue
      const roleId = String(val.role || '').toLowerCase()
      if (!allowedSet.has(roleId)) continue
      fresh[key] = {
        role: roleId,
        complexity: normalizeComplexity(val.complexity, 'medium'),
        reason: typeof val.reason === 'string' ? val.reason : '',
        classifierModel: typeof val.classifierModel === 'string' ? val.classifierModel : '',
        cachedAt,
      }
    }
    return fresh
  } catch {
    return {}
  }
}

function writeClassifierCacheEntry(cacheKey, entry, dataDir, allowedRoles = null) {
  try {
    const allowedSet = allowedRoles instanceof Set
      ? allowedRoles
      : new Set(Array.isArray(allowedRoles) ? allowedRoles : VALID_SWARM_ROLES)
    if (!cacheKey || !entry || !allowedSet.has(entry.role)) return
    const now = Date.now()
    const entries = readClassifierCacheEntries(dataDir, now, allowedSet)
    entries[cacheKey] = {
      role: entry.role,
      complexity: normalizeComplexity(entry.complexity, 'medium'),
      reason: String(entry.reason || '').slice(0, 200),
      classifierModel: String(entry.classifierModel || ''),
      cachedAt: now,
    }
    const keys = Object.keys(entries)
    if (keys.length > MAX_CLASSIFIER_CACHE_ENTRIES) {
      keys.sort((a, b) => (entries[a]?.cachedAt || 0) - (entries[b]?.cachedAt || 0))
      for (const oldKey of keys.slice(0, keys.length - MAX_CLASSIFIER_CACHE_ENTRIES)) {
        delete entries[oldKey]
      }
    }
    writeJsonAtomic(resolveClassifierCachePath(dataDir), { version: 1, entries })
  } catch {}
}

function normalizeRoutingShape(routing) {
  if (!routing || typeof routing !== 'object') {
    return {
      defaultWorker: '',
      roles: { verifier: '', researcher: '', monitor: '', narrator: '' },
      customRoles: [],
      roleEffort: normalizeSwarmRoleEffort({}),
      roleEscalation: normalizeSwarmRoleEscalation({}),
      quotaFallback: normalizeSwarmQuotaFallback({}),
      classifier: {
        enabled: true,
        model: '',
        timeoutMs: DEFAULT_CLASSIFIER_TIMEOUT_MS,
        overrideExplicitModel: false,
      },
    }
  }
  const rawDefault = routing.defaultWorker !== undefined
    ? routing.defaultWorker
    : routing.defaultSwarmWorkerModel
  const rawRoles = routing.roles && typeof routing.roles === 'object' && !Array.isArray(routing.roles)
    ? routing.roles
    : (routing.swarmRoleModels && typeof routing.swarmRoleModels === 'object' && !Array.isArray(routing.swarmRoleModels)
      ? routing.swarmRoleModels
      : {})
  const rawCustomRoles = routing.customRoles || routing.swarmCustomRoles || []
  const rawRoleEffort = routing.roleEffort || routing.swarmRoleEffort || {}
  const rawRoleEscalation = routing.roleEscalation || routing.swarmRoleEscalation || {}
  const rawQuotaFallback = routing.quotaFallback || routing.swarmQuotaFallback || {}
  const rawClassifier = routing.classifier || routing.swarmRoleClassifier || {}
  const rawTimeout = Number(rawClassifier?.timeoutMs)
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(8000, Math.max(1000, Math.round(rawTimeout)))
    : DEFAULT_CLASSIFIER_TIMEOUT_MS
  return {
    defaultWorker: typeof rawDefault === 'string' ? rawDefault.trim() : '',
    roles: {
      verifier: typeof rawRoles.verifier === 'string' ? rawRoles.verifier.trim() : '',
      researcher: typeof rawRoles.researcher === 'string' ? rawRoles.researcher.trim() : '',
      monitor: typeof rawRoles.monitor === 'string' ? rawRoles.monitor.trim() : '',
      narrator: typeof rawRoles.narrator === 'string' ? rawRoles.narrator.trim() : '',
    },
    customRoles: normalizeSwarmCustomRoles(rawCustomRoles),
    roleEffort: normalizeSwarmRoleEffort(rawRoleEffort),
    roleEscalation: normalizeSwarmRoleEscalation(rawRoleEscalation),
    quotaFallback: normalizeSwarmQuotaFallback(rawQuotaFallback),
    classifier: {
      enabled: rawClassifier?.enabled !== undefined ? Boolean(rawClassifier.enabled) : true,
      model: typeof rawClassifier?.model === 'string' ? rawClassifier.model.trim() : '',
      timeoutMs,
      overrideExplicitModel: rawClassifier?.overrideExplicitModel !== undefined
        ? Boolean(rawClassifier.overrideExplicitModel)
        : false,
    },
  }
}

function findCustomRole(role, normalized) {
  if (!role || !Array.isArray(normalized?.customRoles)) return null
  return normalized.customRoles.find(r => r.id === role) || null
}

function hasAnyEscalation(normalized) {
  for (const role of ['worker', 'verifier', 'researcher']) {
    const esc = normalized.roleEscalation?.[role]
    if (esc && (esc.lowModel || esc.highModel || esc.maxModel)) return true
  }
  for (const cr of normalized.customRoles || []) {
    const esc = cr?.escalation
    if (esc && (esc.lowModel || esc.highModel || esc.maxModel)) return true
  }
  return false
}

export function resolveRoleTarget(role, routing) {
  const normalized = normalizeRoutingShape(routing)
  const defaultRaw = normalized.defaultWorker
  const defaultTarget = defaultRaw === FOLLOW_MAIN_SENTINEL ? '' : defaultRaw
  const roles = normalized.roles

  const customRole = findCustomRole(role, normalized)
  if (customRole) {
    if (customRole.model === FOLLOW_MAIN_SENTINEL) return ''
    return customRole.model || defaultTarget
  }

  if (role === 'monitor') {
    const m = roles.monitor
    return m && m !== FOLLOW_MAIN_SENTINEL ? m : ''
  }
  if (role === 'narrator') {
    const m = roles.narrator
    return m && m !== FOLLOW_MAIN_SENTINEL ? m : ''
  }
  if (role === 'verifier') {
    const m = roles.verifier
    if (m === FOLLOW_MAIN_SENTINEL) return ''
    return m || defaultTarget
  }
  if (role === 'researcher') {
    const m = roles.researcher
    if (m === FOLLOW_MAIN_SENTINEL) return ''
    return m || defaultTarget
  }
  return defaultTarget
}

export function hasDifferentiatedRoleTargets(routing) {
  const normalized = normalizeRoutingShape(routing)
  if (normalized.customRoles.length > 0) return true
  if (hasAnyEscalation(normalized)) return true
  const defaultTarget = resolveRoleTarget('worker', normalized)
  const verifierTarget = resolveRoleTarget('verifier', normalized)
  const researcherTarget = resolveRoleTarget('researcher', normalized)
  return verifierTarget !== defaultTarget || researcherTarget !== defaultTarget
}

export function resolveEscalatedTarget({
  role = '',
  complexity = 'medium',
  primaryModel = '',
  escalation = null,
} = {}) {
  const primary = String(primaryModel || '').trim()
  const esc = normalizeEscalationEntry(escalation)
  const comp = normalizeComplexity(complexity, 'medium')
  if (comp === 'low' && esc.lowModel) {
    return esc.lowModel !== primary
      ? { model: esc.lowModel, escalated: 'down', escalationFrom: primary }
      : { model: primary, escalated: '', escalationFrom: '' }
  }
  if (comp === 'max' && esc.maxModel) {
    return esc.maxModel !== primary
      ? { model: esc.maxModel, escalated: 'up', escalationFrom: primary }
      : { model: primary, escalated: '', escalationFrom: '' }
  }
  if (comp === 'max' && esc.highModel) {
    return esc.highModel !== primary
      ? { model: esc.highModel, escalated: 'up', escalationFrom: primary }
      : { model: primary, escalated: '', escalationFrom: '' }
  }
  if (comp === 'high' && esc.highModel) {
    return esc.highModel !== primary
      ? { model: esc.highModel, escalated: 'up', escalationFrom: primary }
      : { model: primary, escalated: '', escalationFrom: '' }
  }
  return { model: primary, escalated: '', escalationFrom: '' }
}

function resolvePreferredModel(providers, preferredModel) {
  const value = String(preferredModel || '').trim()
  if (!value || !Array.isArray(providers) || providers.length === 0) return null

  const hashIdx = value.indexOf('#')
  const withoutHash = hashIdx > 0 ? value.slice(0, hashIdx) : value

  try {
    const p = resolveModelRef(withoutHash, providers)
    return { ref: `${p.id}::${p.model}`, target: p }
  } catch {}
  if (withoutHash.includes('::')) {
    try {
      const p = findModel(withoutHash, providers)
      return { ref: `${p.id}::${p.model}`, target: p }
    } catch {}
  }

  // Handle legacy supplier::providerId/model(-effort) format
  if (withoutHash.startsWith('supplier::')) {
    const rest = withoutHash.slice('supplier::'.length)
    const slashIdx = rest.indexOf('/')
    if (slashIdx > 0) {
      const provId = rest.slice(0, slashIdx)
      const modPart = rest.slice(slashIdx + 1)
      const refCandidate = `${provId}::${modPart}`
      try {
        const p = findModel(refCandidate, providers)
        return { ref: `${p.id}::${p.model}`, target: p }
      } catch {}
      const strippedMod = stripEffortSuffix(modPart)
      if (strippedMod && strippedMod !== modPart) {
        try {
          const p = findModel(`${provId}::${strippedMod}`, providers)
          return { ref: `${p.id}::${p.model}`, target: p }
        } catch {}
      }
    }
  }

  const lower = withoutHash.toLowerCase()
  for (const provider of providers) {
    if (!provider || !Array.isArray(provider.models)) continue
    for (const model of provider.models) {
      const ref = `${provider.id}::${model}`
      const modelLower = String(model).toLowerCase()
      const refLower = ref.toLowerCase()
      if (refLower === lower || modelLower === lower) {
        try {
          return { ref, target: findModel(ref, providers) }
        } catch {}
      }
      if (lower.startsWith(`${modelLower}-`) || lower.startsWith(`${modelLower}--`)) {
        const suffix = lower.slice(modelLower.length)
        const provLower = String(provider.id).toLowerCase()
        if (
          /^(?:-(?:off|minimal|low|medium|high|xhigh|max)){1,2}$/.test(suffix)
          || suffix === `--${provLower}`
          || (suffix.startsWith(`--${provLower}-`) && /^-(?:off|minimal|low|medium|high|xhigh|max)$/.test(suffix.slice(provLower.length + 2)))
        ) {
          try {
            return { ref, target: findModel(ref, providers) }
          } catch {}
        }
      }
    }
  }

  if (EFFORT_SUFFIX_RE.test(withoutHash)) {
    const stripped = stripEffortSuffix(withoutHash)
    if (stripped && stripped !== withoutHash) {
      try {
        const p = resolveModelRef(stripped, providers)
        return { ref: `${p.id}::${p.model}`, target: p }
      } catch {}
    }
  }

  return null
}

function buildReadOnlySlotRegistry(providers) {
  if (!Array.isArray(providers) || providers.length === 0) return null
  let tmpDir = ''
  try {
    tmpDir = mkdtempSync(join(tmpdir(), 'agy-swarm-slots-'))
    const slotRegistry = createSlotRegistry({ storePath: join(tmpDir, 'model-slots.json') })
    slotRegistry.syncCatalog(providers)
    return slotRegistry
  } catch {
    return null
  } finally {
    if (tmpDir) {
      try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}
    }
  }
}

function extractGroupedEfforts(groupEntry) {
  if (!groupEntry) return []
  if (Array.isArray(groupEntry)) return canonicalizeEfforts(groupEntry)
  if (typeof groupEntry === 'object' && Array.isArray(groupEntry.supportedThinkingLevels)) {
    return canonicalizeEfforts(groupEntry.supportedThinkingLevels)
  }
  return []
}

function lookupNativeGroupedEfforts(raw, stripped, nativeCache) {
  const grouped = nativeCache?.groupedModels
  if (!grouped || typeof grouped !== 'object' || Array.isArray(grouped)) return []
  const candidates = [raw, stripped, raw.replace(/^google::/i, ''), stripped.replace(/^google::/i, '')]
  for (const key of candidates) {
    if (key && grouped[key]) {
      const efforts = extractGroupedEfforts(grouped[key])
      if (efforts.length > 0) return efforts
    }
  }
  const lowerSet = new Set(candidates.map(c => c.toLowerCase()).filter(Boolean))
  for (const [k, v] of Object.entries(grouped)) {
    if (lowerSet.has(k.toLowerCase())) {
      const efforts = extractGroupedEfforts(v)
      if (efforts.length > 0) return efforts
    }
  }
  return []
}

function lookupNativeSiblingEfforts(stripped, nativeCache) {
  const models = nativeCache?.models
  if (!models || typeof models !== 'object' || Array.isArray(models) || !stripped) return []
  const found = []
  const keysLower = new Set(Object.keys(models).map(k => k.toLowerCase()))
  const baseLower = stripped.toLowerCase()
  for (const effort of EFFORT_ORDER) {
    if (keysLower.has(`${baseLower}-${effort}`)) found.push(effort)
  }
  return found.length >= 2 ? found : []
}

function lookupStaticNativeEfforts(raw, stripped) {
  const candidates = [
    stripped.toLowerCase(),
    raw.toLowerCase(),
    stripped.replace(/^google::/i, '').toLowerCase(),
    raw.replace(/^google::/i, '').toLowerCase(),
  ]
  for (const key of candidates) {
    if (key && Object.prototype.hasOwnProperty.call(NATIVE_MODEL_EFFORTS, key)) {
      return [...NATIVE_MODEL_EFFORTS[key]]
    }
  }
  return []
}

export function getSupportedEffortsForModel(modelId, { providers = [], nativeCache = null } = {}) {
  const raw = String(modelId || '').trim()
  if (!raw) return []

  // 1. Third-party providers take precedence when the model belongs to the catalog
  const thirdParty = resolvePreferredModel(providers, raw)
  if (thirdParty?.target) {
    const meta = thirdParty.target.meta || thirdParty.target.modelMeta?.[thirdParty.target.model]
    if (meta?.supportsThinking === false) return []
    return canonicalizeEfforts(modelReasoningEfforts(thirdParty.target, thirdParty.target.model))
  }

  const stripped = stripEffortSuffix(raw)

  // 2. Native groupedModels from real-time native-quota-cache.json
  const groupedEfforts = lookupNativeGroupedEfforts(raw, stripped, nativeCache)
  if (groupedEfforts.length > 0) return groupedEfforts

  // 3. Sibling variants observed in nativeCache.models (merged with static known efforts if groupedModels is absent)
  const siblingEfforts = lookupNativeSiblingEfforts(stripped, nativeCache)
  const staticEfforts = lookupStaticNativeEfforts(raw, stripped)
  if (siblingEfforts.length > 0 && staticEfforts.length > 0) {
    return canonicalizeEfforts([...siblingEfforts, ...staticEfforts])
  }
  if (siblingEfforts.length > 0) return siblingEfforts

  // 4. Static known native Google / Antigravity model table
  return staticEfforts
}

function getFilteredEffortCandidates(supportedEfforts, { minEffort = '', maxEffort = '' } = {}) {
  const supported = canonicalizeEfforts(supportedEfforts)
  if (supported.length === 0) return { supported: [], candidates: [], minRank: 0, maxRank: EFFORT_ORDER.length - 1 }
  let minE = normalizeEffortBound(minEffort)
  let maxE = normalizeEffortBound(maxEffort)
  if (minE && maxE && effortRank(minE) > effortRank(maxE)) {
    maxE = minE
  }
  const minRank = minE ? effortRank(minE) : 0
  const maxRank = maxE ? effortRank(maxE) : EFFORT_ORDER.length - 1
  const candidates = supported.filter(e => {
    const r = effortRank(e)
    return r >= minRank && r <= maxRank
  })
  return { supported, candidates, minRank, maxRank }
}

export function snapComplexityToEffort(complexity, supportedEfforts, { minEffort = '', maxEffort = '' } = {}) {
  const { supported, candidates, minRank, maxRank } = getFilteredEffortCandidates(supportedEfforts, { minEffort, maxEffort })
  if (supported.length === 0) return ''
  if (supported.length === 1) return supported[0]

  if (candidates.length === 0) {
    // Bounds don't overlap model's efforts: prefer closest >= minRank, else highest <= maxRank
    const atOrAboveMin = supported.find(e => effortRank(e) >= minRank)
    if (atOrAboveMin) return atOrAboveMin
    for (let i = supported.length - 1; i >= 0; i--) {
      if (effortRank(supported[i]) <= maxRank) return supported[i]
    }
    return supported[supported.length - 1]
  }
  if (candidates.length === 1) return candidates[0]

  const normComplexity = normalizeComplexity(complexity, 'medium')
  const prefs = COMPLEXITY_EFFORT_PREFS[normComplexity] || COMPLEXITY_EFFORT_PREFS.medium
  for (const candidate of prefs) {
    if (candidates.includes(candidate)) return candidate
  }
  return candidates[0]
}

function resolveNativeVariant(baseModel, snapped, rawModel, nativeCache) {
  const reconstructed = `${baseModel}-${snapped}`
  const models = nativeCache?.models
  if (!models || typeof models !== 'object' || Array.isArray(models)) {
    return reconstructed
  }
  const keys = Object.keys(models)
  const baseLower = baseModel.toLowerCase()
  const siblingEntries = []
  for (const key of keys) {
    const kLower = key.toLowerCase()
    if (!kLower.startsWith(`${baseLower}-`)) continue
    const suffix = kLower.slice(baseLower.length + 1)
    if (VALID_EFFORT_SET.has(suffix)) {
      siblingEntries.push({ key, effort: suffix })
    }
  }
  if (siblingEntries.length < 2) {
    const exact = siblingEntries.find(e => e.effort === snapped)
    return exact ? exact.key : reconstructed
  }
  const exact = siblingEntries.find(e => e.effort === snapped)
  if (exact) return exact.key
  // Fallback to closest sibling available in nativeCache.models
  const targetRank = effortRank(snapped)
  siblingEntries.sort((a, b) => Math.abs(effortRank(a.effort) - targetRank) - Math.abs(effortRank(b.effort) - targetRank))
  return siblingEntries[0]?.key || rawModel
}

export function applyEffortToModel(rawModel, {
  complexity = 'medium',
  roleEffort = null,
  providers = [],
  nativeCache = null,
} = {}) {
  const value = String(rawModel || '').trim()
  if (!value) return ''

  const mode = typeof roleEffort?.mode === 'string' ? roleEffort.mode.trim().toLowerCase() : 'auto'
  const isFixed = mode === 'fixed'
  const minEffort = roleEffort?.minEffort || ''
  const maxEffort = roleEffort?.maxEffort || ''

  // Check third-party catalog first
  const thirdParty = resolvePreferredModel(providers, value)
  if (thirdParty?.target) {
    const slotRegistry = buildReadOnlySlotRegistry(providers)
    if (isFixed) {
      if (slotRegistry) {
        const direct = slotRegistry.resolveByRef(value) || slotRegistry.resolveByModelId(value)
        if (direct?.modelId) return direct.modelId
        const explicitSuffix = extractEffortSuffix(value)
        if (explicitSuffix) {
          const byHash = slotRegistry.resolveByRef(`${thirdParty.ref}#${explicitSuffix}`)
          if (byHash?.modelId) return byHash.modelId
        }
        const byRef = slotRegistry.resolveByRef(thirdParty.ref)
        if (byRef?.modelId) return byRef.modelId
      }
      return value
    }

    const supported = getSupportedEffortsForModel(value, { providers, nativeCache })
    if (supported.length < 2) {
      if (slotRegistry) {
        const entry = slotRegistry.resolveByRef(thirdParty.ref) || slotRegistry.resolveByModelId(value)
        if (entry?.modelId) return entry.modelId
      }
      return value
    }
    const snapped = snapComplexityToEffort(complexity, supported, { minEffort, maxEffort })
    if (snapped && slotRegistry) {
      const snappedEntry = slotRegistry.resolveByRef(`${thirdParty.ref}#${snapped}`)
      if (snappedEntry?.modelId) return snappedEntry.modelId
    }
    if (snapped) {
      const base = slotRegistry?.resolveByRef(thirdParty.ref)?.baseModelId || thirdParty.target.model
      return `${base}-${snapped}`
    }
    return value
  }

  // Native (non-third-party) model
  if (isFixed) return value

  const baseModel = stripEffortSuffix(value)
  const supported = getSupportedEffortsForModel(value, { providers, nativeCache })
  if (supported.length < 2) return value

  const snapped = snapComplexityToEffort(complexity, supported, { minEffort, maxEffort })
  if (!snapped) return value
  return resolveNativeVariant(baseModel, snapped, value, nativeCache)
}

export function downshiftEffortForQuota(modelId, {
  roleEffort = null,
  providers = [],
  nativeCache = null,
} = {}) {
  const raw = String(modelId || '').trim()
  if (!raw) return { modelId: raw, downshifted: false, fromEffort: '', toEffort: '' }

  const supported = getSupportedEffortsForModel(raw, { providers, nativeCache })
  if (supported.length < 2) {
    return { modelId: raw, downshifted: false, fromEffort: '', toEffort: '' }
  }

  const thirdParty = resolvePreferredModel(providers, raw)
  const slotRegistry = thirdParty?.target ? buildReadOnlySlotRegistry(providers) : null

  let currentEffort = extractEffortSuffix(raw)
  if (!currentEffort) {
    if (thirdParty?.target && slotRegistry) {
      const entry = slotRegistry.resolveByRef(thirdParty.ref) || slotRegistry.resolveByModelId(raw)
      currentEffort = normalizeEffortBound(entry?.defaultEffort || entry?.effort || '')
    } else if (!thirdParty?.target) {
      const stripped = stripEffortSuffix(raw)
      const grouped = nativeCache?.groupedModels
      const groupEntry = grouped?.[stripped] || grouped?.[raw]
      currentEffort = normalizeEffortBound(groupEntry?.defaultThinkingSuffix || '')
    }
    if (!currentEffort) currentEffort = supported[supported.length - 1]
  }

  const { minRank, maxRank } = getFilteredEffortCandidates(supported, {
    minEffort: roleEffort?.minEffort || '',
    maxEffort: roleEffort?.maxEffort || '',
  })
  const curRank = effortRank(currentEffort)
  const lowerCandidates = supported.filter(e => {
    const r = effortRank(e)
    return r < curRank && r >= minRank && r <= maxRank
  })
  if (lowerCandidates.length === 0) {
    return { modelId: raw, downshifted: false, fromEffort: currentEffort, toEffort: currentEffort }
  }

  const nextEffort = lowerCandidates[lowerCandidates.length - 1]
  let targetId = raw
  if (thirdParty?.target) {
    if (slotRegistry) {
      const snappedEntry = slotRegistry.resolveByRef(`${thirdParty.ref}#${nextEffort}`)
      if (snappedEntry?.modelId) targetId = snappedEntry.modelId
    }
    if (targetId === raw) {
      const base = slotRegistry?.resolveByRef(thirdParty.ref)?.baseModelId || thirdParty.target.model
      targetId = `${base}-${nextEffort}`
    }
  } else {
    const base = stripEffortSuffix(raw)
    const targetCandidate = `${base}-${nextEffort}`
    const models = nativeCache?.models
    if (models && typeof models === 'object' && !Array.isArray(models)) {
      const targetLower = targetCandidate.toLowerCase()
      const exactKey = Object.keys(models).find(k => k.toLowerCase() === targetLower)
      targetId = exactKey || targetCandidate
    } else {
      targetId = targetCandidate
    }
  }

  return {
    modelId: targetId,
    downshifted: targetId !== raw,
    fromEffort: currentEffort,
    toEffort: nextEffort,
  }
}

export function shouldSkipClassification(routing, { providers = [], nativeCache = null } = {}) {
  if (hasDifferentiatedRoleTargets(routing)) return false
  const normalized = normalizeRoutingShape(routing)
  const defaultTarget = resolveRoleTarget('worker', normalized)
  if (!defaultTarget) return true

  const supported = getSupportedEffortsForModel(defaultTarget, { providers, nativeCache })
  if (supported.length < 2) return true

  for (const role of ['worker', 'verifier', 'researcher']) {
    const policy = normalized.roleEffort[role]
    if (policy?.mode !== 'auto') continue
    const { candidates } = getFilteredEffortCandidates(supported, {
      minEffort: policy.minEffort,
      maxEffort: policy.maxEffort,
    })
    if (candidates.length >= 2) return false
  }
  return true
}

function resolveHealthMap(healthStore) {
  if (healthStore && typeof healthStore === 'object' && !Array.isArray(healthStore)) {
    return healthStore
  }
  if (typeof healthStore === 'string' && healthStore.trim()) {
    try { return loadHealthStore(healthStore) } catch { return {} }
  }
  try { return loadHealthStore() } catch { return {} }
}

export function pickClassifierModel(providers, { preferredModel = '', healthStore } = {}) {
  if (!Array.isArray(providers) || providers.length === 0) return null

  const preferred = String(preferredModel || '').trim()
  if (preferred) {
    return resolvePreferredModel(providers, preferred)
  }

  const healthMap = resolveHealthMap(healthStore)
  const now = Date.now()
  const candidates = []
  let idx = 0
  for (const provider of providers) {
    if (!provider || !provider.id || !Array.isArray(provider.models)) continue
    for (const model of provider.models) {
      const modelStr = String(model || '').trim()
      if (!modelStr) continue
      const ref = `${provider.id}::${modelStr}`
      const health = healthMap[ref]
      const cooldownUntil = Number(health?.cooldownUntil) || 0
      if (cooldownUntil > now) {
        idx += 1
        continue
      }
      const isError = health?.status === 'error'
      const isFastName = FAST_MODEL_NAME_RE.test(modelStr)
      const ewma = Number(health?.ewmaMs)
      const ewmaMs = Number.isFinite(ewma) && ewma > 0 ? ewma : Infinity
      candidates.push({
        provider,
        model: modelStr,
        ref,
        isError,
        isFastName,
        ewmaMs,
        idx,
      })
      idx += 1
    }
  }

  if (candidates.length === 0) return null

  candidates.sort((a, b) => {
    if (a.isError !== b.isError) return a.isError ? 1 : -1
    if (a.isFastName !== b.isFastName) return a.isFastName ? -1 : 1
    if (a.ewmaMs !== b.ewmaMs) return a.ewmaMs - b.ewmaMs
    return a.idx - b.idx
  })

  const best = candidates[0]
  try {
    const target = findModel(best.ref, providers)
    return { ref: best.ref, target }
  } catch {
    return {
      ref: best.ref,
      target: { ...best.provider, model: best.model },
    }
  }
}

export function inferQuotaPoolForModel(modelId, entry = null) {
  const id = String(modelId || '').trim()
  if (/^tab_/i.test(id)) return ''
  const provider = typeof entry?.modelProvider === 'string' ? entry.modelProvider.trim().toUpperCase() : ''
  if (provider === 'MODEL_PROVIDER_ANTHROPIC' || provider === 'MODEL_PROVIDER_OPENAI') return '3p'
  if (/^(?:claude|gpt|o[134]|codex)/i.test(id)) return '3p'
  if (provider === 'MODEL_PROVIDER_GOOGLE') return 'gemini'
  if (/^(?:gemini|orchestrator)/i.test(id)) return 'gemini'
  return ''
}

export function inferQuotaPoolForBucket(bucket) {
  if (!bucket || typeof bucket !== 'object') return ''
  // Per-model buckets apply only to their specific model, not the entire pool.
  if (String(bucket.modelId || bucket.model || '').trim()) return ''
  const bucketId = String(bucket.bucketId || '').trim()
  const groupName = String(bucket.groupName || '').trim()
  if (!groupName && EFFORT_SUFFIX_RE.test(bucketId)) return ''
  const txt = `${bucketId} ${groupName}`
  if (/(?:^|[\s_-])3p(?:$|[\s_-])|claude|gpt|anthropic|openai/i.test(txt)) return '3p'
  if (/gemini/i.test(txt)) return 'gemini'
  return ''
}

export function reconcileQuotaWithBuckets(modelId, entry, buckets, now = Date.now()) {
  const pool = inferQuotaPoolForModel(modelId, entry)
  const rawResetTime = typeof entry?.resetTime === 'string' ? entry.resetTime : ''
  const rawResetMs = rawResetTime ? Date.parse(rawResetTime) : NaN
  const modelResetPassed = Number.isFinite(rawResetMs) && rawResetMs <= now
  const rawRemaining = typeof entry?.remainingFraction === 'number' && Number.isFinite(entry.remainingFraction)
    ? entry.remainingFraction
    : null

  const bucketList = Array.isArray(buckets) ? buckets : []
  const matchingBuckets = []
  if (pool && bucketList.length > 0) {
    for (const b of bucketList) {
      if (!b || typeof b !== 'object' || b.disabled) continue
      if (inferQuotaPoolForBucket(b) !== pool) continue
      const bResetTime = typeof b.resetTime === 'string' ? b.resetTime : ''
      const bResetMs = bResetTime ? Date.parse(bResetTime) : NaN
      const bResetPassed = Number.isFinite(bResetMs) && bResetMs <= now
      if (bResetPassed) continue
      const bRem = typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
        ? b.remainingFraction
        : null
      if (bRem === null) continue
      matchingBuckets.push({
        bucketId: typeof b.bucketId === 'string' ? b.bucketId : '',
        window: typeof b.window === 'string' ? b.window : '',
        displayName: typeof b.displayName === 'string' ? b.displayName : '',
        remainingFraction: bRem,
        resetTime: bResetTime,
      })
    }
  }

  let remainingFraction = modelResetPassed
    ? (matchingBuckets.length > 0 ? 1 : rawRemaining)
    : rawRemaining
  let resetTime = rawResetTime
  let bindingWindow = ''
  let bindingBucketId = ''
  let overriddenByBucket = false

  for (const b of matchingBuckets) {
    if (remainingFraction === null || b.remainingFraction < remainingFraction) {
      remainingFraction = b.remainingFraction
      if (b.resetTime) resetTime = b.resetTime
      bindingWindow = b.window
      bindingBucketId = b.bucketId
      overriddenByBucket = true
    } else if (b.remainingFraction === remainingFraction) {
      if (b.resetTime && (!resetTime || modelResetPassed || !overriddenByBucket)) {
        resetTime = b.resetTime
      }
      if (!bindingBucketId) {
        bindingWindow = b.window
        bindingBucketId = b.bucketId
      }
    }
  }

  return {
    remainingFraction,
    resetTime,
    bindingWindow,
    bindingBucketId,
    pool,
    overriddenByBucket,
  }
}

export function checkNativeModelQuota(modelId, {
  quotaCache = null,
  threshold = 0.2,
  softThreshold = 0,
  hardEnabled = true,
  now = Date.now(),
  providers = [],
} = {}) {
  const raw = String(modelId || '').trim()
  if (!raw) {
    return { checked: false, low: false, softLow: false, remainingFraction: null, resetTime: '', available: true, state: '', reason: 'empty model' }
  }
  if (Array.isArray(providers) && providers.length > 0 && resolvePreferredModel(providers, raw)) {
    return { checked: false, low: false, softLow: false, remainingFraction: null, resetTime: '', available: true, state: '', reason: 'third-party model' }
  }
  const models = quotaCache?.models && typeof quotaCache.models === 'object' && !Array.isArray(quotaCache.models)
    ? quotaCache.models
    : null
  const buckets = Array.isArray(quotaCache?.buckets) ? quotaCache.buckets : []
  if (!models && buckets.length === 0) {
    return { checked: false, low: false, softLow: false, remainingFraction: null, resetTime: '', available: true, state: '', reason: 'no quota cache' }
  }

  let entry = null
  if (models) {
    const stripped = stripEffortSuffix(raw)
    entry = models[raw] || null
    if (!entry) {
      const rawLower = raw.toLowerCase()
      const matchedKey = Object.keys(models).find(k => k.toLowerCase() === rawLower)
      if (matchedKey) entry = models[matchedKey]
    }
    if (!entry && stripped && stripped !== raw) {
      entry = models[stripped] || null
      if (!entry) {
        const strippedLower = stripped.toLowerCase()
        const matchedKey = Object.keys(models).find(k => k.toLowerCase() === strippedLower)
        if (matchedKey) entry = models[matchedKey]
      }
    }
  }

  const reconciled = reconcileQuotaWithBuckets(raw, entry, buckets, now)
  const hasBucketSignal = reconciled.overriddenByBucket || (reconciled.bindingBucketId && reconciled.remainingFraction !== null)
  if ((!entry || typeof entry !== 'object') && !hasBucketSignal) {
    return { checked: false, low: false, softLow: false, remainingFraction: null, resetTime: '', available: true, state: '', reason: 'model not in quota cache' }
  }

  const resetTime = typeof reconciled.resetTime === 'string' ? reconciled.resetTime : ''
  const resetMs = resetTime ? Date.parse(resetTime) : NaN
  const hasValidReset = Number.isFinite(resetMs)
  const remaining = typeof reconciled.remainingFraction === 'number' && Number.isFinite(reconciled.remainingFraction)
    ? reconciled.remainingFraction
    : null
  const state = typeof entry?.state === 'string' ? entry.state : ''

  if (!reconciled.overriddenByBucket && hasValidReset && resetMs <= now) {
    return {
      checked: true,
      low: false,
      softLow: false,
      remainingFraction: remaining,
      resetTime,
      available: true,
      state,
      reason: 'quota reset time passed',
    }
  }

  const updatedMs = quotaCache.updatedAt ? Date.parse(quotaCache.updatedAt) : NaN
  const cacheIsFresh = Number.isFinite(updatedMs) && (now - updatedMs <= NATIVE_QUOTA_STALE_MS)
  if (!cacheIsFresh && !(hasValidReset && resetMs > now)) {
    return {
      checked: false,
      low: false,
      softLow: false,
      remainingFraction: remaining,
      resetTime,
      available: true,
      state,
      reason: 'quota cache stale',
    }
  }

  const rawThreshold = Number(threshold)
  const effectiveThreshold = Number.isFinite(rawThreshold)
    ? Math.min(0.95, Math.max(0, rawThreshold))
    : DEFAULT_SWARM_QUOTA_FALLBACK.threshold
  const rawSoft = Number(softThreshold)
  const effectiveSoftThreshold = Number.isFinite(rawSoft)
    ? Math.min(0.95, Math.max(0, rawSoft))
    : 0

  const srcTag = reconciled.bindingBucketId
    ? ` (${reconciled.bindingWindow ? `${reconciled.bindingWindow}: ` : ''}${reconciled.bindingBucketId})`
    : ''

  const hardOn = hardEnabled !== false
  if (hardOn && entry?.available === false) {
    return {
      checked: true,
      low: true,
      softLow: false,
      remainingFraction: remaining,
      resetTime,
      available: false,
      state,
      reason: state ? `unavailable (${state})` : 'model unavailable',
    }
  }
  if (hardOn && remaining !== null && remaining <= effectiveThreshold) {
    return {
      checked: true,
      low: true,
      softLow: false,
      remainingFraction: remaining,
      resetTime,
      available: entry?.available !== false,
      state,
      reason: `remaining ${Math.round(remaining * 100)}%${srcTag} <= threshold ${Math.round(effectiveThreshold * 100)}%`,
    }
  }
  if (effectiveSoftThreshold > (hardOn ? effectiveThreshold : 0) && remaining !== null && remaining <= effectiveSoftThreshold) {
    return {
      checked: true,
      low: false,
      softLow: true,
      remainingFraction: remaining,
      resetTime,
      available: entry?.available !== false,
      state,
      reason: `remaining ${Math.round(remaining * 100)}%${srcTag} <= soft threshold ${Math.round(effectiveSoftThreshold * 100)}%`,
    }
  }
  return {
    checked: true,
    low: false,
    softLow: false,
    remainingFraction: remaining,
    resetTime,
    available: entry?.available !== false,
    state,
    reason: 'quota healthy',
  }
}

// Third-party counterpart of checkNativeModelQuota. Returns null when the supplier publishes no
// fresh quota for this model; an account holding credits is never low, whatever its windows say.
function checkSupplierModelQuota(modelId, { providers, supplierQuotaCache, threshold = 0, softThreshold = 0, hardEnabled = true, now = Date.now() } = {}) {
  if (!supplierQuotaCache) return null
  const target = resolvePreferredModel(providers, modelId)?.target
  if (!target) return null
  const q = lookupSupplierModelQuota(target.model, target.id, { quotaCache: supplierQuotaCache, now })
  if (!q.found || q.stale) return null
  const remaining = typeof q.remainingFraction === 'number' && Number.isFinite(q.remainingFraction)
    ? q.remainingFraction
    : null
  const metered = !q.hasCreditBalance && remaining !== null
  const hardOn = hardEnabled !== false
  const low = hardOn && (q.exhausted || (metered && remaining <= threshold))
  return {
    exhausted: q.exhausted,
    low,
    softLow: !low && metered && softThreshold > (hardOn ? threshold : 0) && remaining <= softThreshold,
    remainingFraction: remaining,
  }
}

function resolveFallbackEffortPolicy({ fallbackEffort = null, roleEffort = null, respectRoleEffort = true } = {}) {
  if (fallbackEffort?.mode === 'fixed') return FIXED_EFFORT_POLICY
  if (fallbackEffort?.mode === 'auto') {
    return { mode: 'auto', minEffort: fallbackEffort.minEffort || '', maxEffort: fallbackEffort.maxEffort || '' }
  }
  return respectRoleEffort !== false && roleEffort?.mode === 'auto' ? roleEffort : FIXED_EFFORT_POLICY
}

export function pickThirdPartyFallbackModel(providers, {
  preferredModel = '',
  healthStore,
  complexity = 'medium',
  roleEffort = null,
  respectRoleEffort = true,
  fallbackEffortPolicy = null,
  supplierQuotaCache = null,
  dataDir = '',
  quotaThreshold = 0,
  excludeRefs = [],
  requireUsable = false,
  now = Date.now(),
} = {}) {
  if (!Array.isArray(providers) || providers.length === 0) return null

  const healthMap = resolveHealthMap(healthStore)
  const isCooling = ref => (Number(healthMap[ref]?.cooldownUntil) || 0) > now
  const effectiveSupplierCache = supplierQuotaCache || (dataDir ? readSupplierQuotaCache(dataDir) : null)
  const excluded = new Set(excludeRefs)

  const candidates = []
  let idx = 0
  for (const provider of providers) {
    if (!provider || !provider.id || !Array.isArray(provider.models)) continue
    for (const model of provider.models) {
      const modelStr = String(model || '').trim()
      if (!modelStr) continue
      const ref = `${provider.id}::${modelStr}`
      if (excluded.has(ref)) continue
      const health = healthMap[ref]
      const cooling = isCooling(ref)
      const quota = checkSupplierModelQuota(ref, {
        providers,
        supplierQuotaCache: effectiveSupplierCache,
        threshold: quotaThreshold,
        now,
      })
      const quotaExhausted = Boolean(quota?.exhausted)
      const quotaLow = Boolean(quota?.low)
      const isError = health?.status === 'error'
      const ewma = Number(health?.ewmaMs)
      const ewmaMs = Number.isFinite(ewma) && ewma > 0 ? ewma : Infinity
      candidates.push({ provider, model: modelStr, ref, cooling, quotaExhausted, quotaLow, isError, ewmaMs, idx })
      idx += 1
    }
  }
  if (candidates.length === 0) return null

  const healthyNonCooldown = candidates.filter(c => !c.cooling)
  healthyNonCooldown.sort((a, b) => {
    if (a.quotaExhausted !== b.quotaExhausted) return a.quotaExhausted ? 1 : -1
    if (a.isError !== b.isError) return a.isError ? 1 : -1
    if (a.quotaLow !== b.quotaLow) return a.quotaLow ? 1 : -1
    if (a.ewmaMs !== b.ewmaMs) return a.ewmaMs - b.ewmaMs
    return a.idx - b.idx
  })

  const usable = healthyNonCooldown.filter(c => !c.quotaExhausted)
  if (requireUsable && usable.length === 0) return null

  let chosenRef = ''
  let chosenRaw = ''
  const preferred = String(preferredModel || '').trim()
  if (preferred) {
    const resolved = resolvePreferredModel(providers, preferred)
    if (resolved && !excluded.has(resolved.ref)) {
      if (usable.length === 0 || usable.some(c => c.ref === resolved.ref)) {
        chosenRef = resolved.ref
        chosenRaw = preferred
      }
    }
  }

  if (!chosenRef) {
    const best = healthyNonCooldown[0] || candidates[0]
    chosenRef = best.ref
    chosenRaw = best.ref
  }

  const effectivePolicy = resolveFallbackEffortPolicy({ fallbackEffort: fallbackEffortPolicy, roleEffort, respectRoleEffort })
  const shouldSnap = effectivePolicy.mode === 'auto'
  const modelId = applyEffortToModel(chosenRaw, {
    complexity,
    roleEffort: effectivePolicy,
    providers,
  })
  const snappedEffort = shouldSnap ? extractEffortSuffix(modelId) : ''
  return {
    ref: chosenRef,
    modelId,
    snappedEffort,
  }
}

function containsKeyword(text, keyword) {
  if (!text || !keyword) return false
  if (/[^\x00-\x7f]/.test(keyword)) {
    return text.includes(keyword)
  }
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, 'i')
  return re.test(text)
}

function tasksToText(tasks) {
  if (!tasks) return ''
  if (typeof tasks === 'string') return tasks
  if (Array.isArray(tasks)) {
    return tasks
      .map(item => {
        if (typeof item === 'string') return item
        if (item && typeof item === 'object') {
          try { return JSON.stringify(item) } catch { return String(item) }
        }
        return String(item ?? '')
      })
      .join('\n')
  }
  if (typeof tasks === 'object') {
    try { return JSON.stringify(tasks) } catch { return String(tasks) }
  }
  return ''
}

function heuristicClassifyComplexity(nameLower, combinedLower, role) {
  if (role === 'monitor' || role === 'narrator') return 'low'
  const text = `${nameLower}\n${combinedLower}`
  for (const kw of COMPLEXITY_KEYWORDS.max) {
    if (containsKeyword(text, kw.toLowerCase())) return 'max'
  }
  for (const kw of COMPLEXITY_KEYWORDS.high) {
    if (containsKeyword(text, kw.toLowerCase())) return 'high'
  }
  for (const kw of COMPLEXITY_KEYWORDS.low) {
    if (containsKeyword(text, kw.toLowerCase())) return 'low'
  }
  return 'medium'
}

export function heuristicClassifyRole({ name = '', brief = '', tasks = [], workspace = '', customRoles = [] } = {}) {
  const workerName = String(name || '').trim()
  if (MONITOR_ROLE_RE.test(workerName)) {
    return { role: 'monitor', complexity: 'low', reason: 'heuristic: exact monitor name' }
  }
  if (NARRATOR_ROLE_RE.test(workerName)) {
    return { role: 'narrator', complexity: 'low', reason: 'heuristic: exact narrator name' }
  }

  const nameLower = workerName.toLowerCase()
  const tasksText = tasksToText(tasks)
  const combinedLower = `${String(brief || '')}\n${tasksText}`.toLowerCase()

  const normCustomRoles = normalizeSwarmCustomRoles(customRoles)
  const customRoleIds = new Set(normCustomRoles.map(r => r.id))

  const scores = { worker: 0, verifier: 0, researcher: 0 }
  const matched = { worker: [], verifier: [], researcher: [] }

  for (const role of ['verifier', 'researcher', 'worker']) {
    for (const kw of HEURISTIC_KEYWORDS[role]) {
      const kwLower = kw.toLowerCase()
      if (containsKeyword(nameLower, kwLower)) {
        scores[role] += 3
        matched[role].push(`name:${kw}`)
      }
      if (containsKeyword(combinedLower, kwLower)) {
        scores[role] += 1
        matched[role].push(`text:${kw}`)
      }
    }
  }

  for (const cr of normCustomRoles) {
    scores[cr.id] = 0
    matched[cr.id] = []
    const termSeen = new Set()
    const terms = [cr.id, ...cr.keywords]
    for (const term of terms) {
      const termLower = term.toLowerCase()
      if (!termLower || termSeen.has(termLower)) continue
      termSeen.add(termLower)
      if (containsKeyword(nameLower, termLower)) {
        scores[cr.id] += 3
        matched[cr.id].push(`name:${term}`)
      }
      if (containsKeyword(combinedLower, termLower)) {
        scores[cr.id] += 1
        matched[cr.id].push(`text:${term}`)
      }
    }
  }

  const allRoleKeys = ['worker', 'verifier', 'researcher', ...normCustomRoles.map(r => r.id)]
  const maxScore = Math.max(...allRoleKeys.map(r => scores[r] || 0))
  if (maxScore > 0) {
    const topRoles = allRoleKeys.filter(r => scores[r] === maxScore)
    if (topRoles.length === 1) {
      const role = topRoles[0]
      return {
        role,
        complexity: heuristicClassifyComplexity(nameLower, combinedLower, role),
        reason: `heuristic: score ${scores[role]} (${matched[role].slice(0, 3).join(', ')})`,
      }
    }
    // On tie between a custom role with score > 0 and generic worker, prefer the specific custom role.
    // Also prefer a custom role whose exact id matched in the worker name over partial built-in keyword matches.
    const topCustom = topRoles.filter(r => customRoleIds.has(r))
    if (topCustom.length > 0) {
      if (topRoles.every(r => r === 'worker' || customRoleIds.has(r))) {
        const role = topCustom[0]
        return {
          role,
          complexity: heuristicClassifyComplexity(nameLower, combinedLower, role),
          reason: `heuristic: custom role tie-break score ${scores[role]} (${matched[role].slice(0, 3).join(', ')})`,
        }
      }
      const exactIdMatch = topCustom.find(id => matched[id].includes(`name:${id}`))
      if (exactIdMatch) {
        return {
          role: exactIdMatch,
          complexity: heuristicClassifyComplexity(nameLower, combinedLower, exactIdMatch),
          reason: `heuristic: custom role id tie-break score ${scores[exactIdMatch]} (${matched[exactIdMatch].slice(0, 3).join(', ')})`,
        }
      }
    }
  }

  const saysReadOnly = /(?:read[- ]?only|do not modify|don't modify|no edits?|只读|不要修改|勿改)/i.test(combinedLower)
  const saysReviewOrVerify = /(?:(?:^|[^a-z0-9])review(?:$|[^a-z0-9])|verify|run\s+tests?|审查|评审|验收|测试验证)/i.test(combinedLower)
  const strippedForEdit = combinedLower.replace(/(?:do not modify|don't modify|no edits?|without editing|只读|不要修改|勿改)/gi, '')
  const saysEdit = /(?:edit|modify|implement|write|patch|refactor|开发|实现|修复|重构|修改)/i.test(strippedForEdit)

  if (saysReadOnly && !saysReviewOrVerify) {
    return {
      role: 'researcher',
      complexity: heuristicClassifyComplexity(nameLower, combinedLower, 'researcher'),
      reason: 'heuristic: read-only instruction without review/verify',
    }
  }
  if (saysReviewOrVerify && !saysEdit) {
    return {
      role: 'verifier',
      complexity: heuristicClassifyComplexity(nameLower, combinedLower, 'verifier'),
      reason: 'heuristic: review/verify instruction without editing',
    }
  }
  return {
    role: 'worker',
    complexity: heuristicClassifyComplexity(nameLower, combinedLower, 'worker'),
    reason: 'heuristic: default worker',
  }
}

export function parseClassifierResponse(rawText, { customRoles = [] } = {}) {
  const text = String(rawText || '').trim()
  if (!text) return null
  const unfenced = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()

  const validRoles = new Set([
    ...VALID_SWARM_ROLES,
    ...normalizeSwarmCustomRoles(customRoles).map(r => r.id),
  ])

  const tryParse = candidate => {
    try {
      const parsed = JSON.parse(candidate)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      const role = String(parsed.role || '').trim().toLowerCase()
      if (!validRoles.has(role)) return null
      const defaultComplexity = role === 'monitor' || role === 'narrator' ? 'low' : 'medium'
      const complexity = normalizeComplexity(parsed.complexity, defaultComplexity)
      const reason = String(parsed.reason || '').trim().slice(0, 200) || 'llm semantic classification'
      return { role, complexity, reason }
    } catch {
      return null
    }
  }

  const direct = tryParse(unfenced)
  if (direct) return direct

  const objMatch = unfenced.match(/\{[\s\S]*?\}/)
  if (objMatch) {
    const extracted = tryParse(objMatch[0])
    if (extracted) return extracted
  }

  const roleAlternation = [...validRoles]
    .map(r => r.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')
  const roleMatch = unfenced.match(new RegExp(`"role"\\s*:\\s*"(${roleAlternation})"`, 'i'))
  if (roleMatch) {
    const role = roleMatch[1].toLowerCase()
    const compMatch = unfenced.match(/"complexity"\s*:\s*"(low|medium|high|max)"/i)
    const defaultComplexity = role === 'monitor' || role === 'narrator' ? 'low' : 'medium'
    const complexity = normalizeComplexity(compMatch?.[1], defaultComplexity)
    const reasonMatch = unfenced.match(/"reason"\s*:\s*"([^"]*)"/i)
    const reason = (reasonMatch?.[1] || '').trim().slice(0, 200) || 'llm semantic classification'
    return { role, complexity, reason }
  }

  return null
}

function buildClassifierSystemPrompt(routing) {
  const normalized = normalizeRoutingShape(routing)
  const defaultTarget = resolveRoleTarget('worker', normalized) || 'main/follow'
  const builtInDistinct = ['verifier', 'researcher', 'monitor', 'narrator']
    .filter(role => resolveRoleTarget(role, normalized) !== resolveRoleTarget('worker', normalized))
  const customLines = normalized.customRoles.map(cr => {
    const kwSuffix = cr.keywords.length > 0 ? ` [keywords: ${cr.keywords.join(', ')}]` : ''
    const descPart = cr.description || 'user-defined custom role'
    return `- ${cr.id} (${cr.label}): ${descPart}${kwSuffix}`
  })
  const customDistinct = normalized.customRoles
    .filter(cr => resolveRoleTarget(cr.id, normalized) !== resolveRoleTarget('worker', normalized))
    .map(cr => cr.id)
  const distinctRoles = [...builtInDistinct, ...customDistinct]
  return [
    'You classify a swarm worker along two dimensions in a single JSON object: role and complexity.',
    'Roles (pick one):',
    '- worker: implements, edits, fixes, refactors, or builds code/files.',
    '- verifier: reviews, audits, verifies code/PRs/diffs, runs tests, QA, regression checks.',
    '- researcher: read-only investigation, exploration, analysis, planning, architecture, reverse-engineering without edits.',
    '- monitor: watches status/logs/CI continuously.',
    '- narrator: summarizes or narrates progress reports.',
    ...customLines,
    'Complexity (pick one):',
    '- low: trivial/quick (docs/README/copy tweaks, simple lookup, single command check, small mechanical edits, monitor/narrator).',
    '- medium: standard (single-module feature/bugfix, unit tests, standard PR review, normal research summary).',
    '- high: complex (multi-file refactor, cross-module design, deep PR/security review, thorough architecture analysis).',
    '- max: extreme (hard root-cause debugging, binary/protocol reverse engineering, subtle concurrency/race conditions, high-risk core changes).',
    `Roles with distinct configured routes: ${distinctRoles.length ? distinctRoles.join(', ') : 'none'} (default worker route: ${defaultTarget}).`,
    'Prefer roles with distinct configured routes when the worker fits them.',
    'Output ONE single-line JSON object only, no code fences or extra text (reason <= 8 words): {"role":"verifier","complexity":"high","reason":"short reason"}',
  ].join('\n')
}

function buildClassifierUserPrompt({ name, brief, tasks, workspace }) {
  const lines = [`Name: ${String(name || '').trim() || '(unnamed)'}`]
  const cleanBrief = String(brief || '').trim()
  if (cleanBrief) lines.push(`Brief: ${cleanBrief.slice(0, 1500)}`)
  if (Array.isArray(tasks) && tasks.length > 0) {
    const preview = tasksToText(tasks).slice(0, 1000)
    lines.push(`Tasks (${tasks.length}): ${preview}`)
  } else {
    const tasksText = tasksToText(tasks)
    if (tasksText && tasksText !== '[]') lines.push(`Tasks: ${tasksText.slice(0, 1000)}`)
  }
  const cleanWorkspace = String(workspace || '').trim()
  if (cleanWorkspace) {
    lines.push(`Workspace: ${cleanWorkspace.slice(0, 300)}`)
  } else {
    lines.push('Workspace: inherit')
  }
  return lines.join('\n')
}

async function runWithTimeout(factory, timeoutMs) {
  const controller = new AbortController()
  let timer = null
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try { controller.abort(new Error('Classifier timeout')) } catch {}
      reject(new Error(`classifier timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  })
  try {
    return await Promise.race([
      factory(controller.signal),
      timeoutPromise,
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function classifySwarmRole({
  name = '',
  brief = '',
  tasks = [],
  workspace = '',
  routing,
  classifierConfig,
  providers,
  healthStore,
  dataDir,
  fetchImpl,
  bypassCache = false,
  nativeCache = null,
} = {}) {
  const startedAt = Date.now()
  const elapsed = () => Math.max(0, Date.now() - startedAt)

  const workerName = String(name || '').trim()
  if (MONITOR_ROLE_RE.test(workerName)) {
    return {
      role: 'monitor',
      complexity: 'low',
      method: 'exact',
      reason: 'exact monitor role name',
      classifierModel: '',
      latencyMs: elapsed(),
    }
  }
  if (NARRATOR_ROLE_RE.test(workerName)) {
    return {
      role: 'narrator',
      complexity: 'low',
      method: 'exact',
      reason: 'exact narrator role name',
      classifierModel: '',
      latencyMs: elapsed(),
    }
  }

  const normalizedRouting = normalizeRoutingShape(routing)
  const effectiveProviders = Array.isArray(providers) ? providers : (() => {
    try { return loadCatalog() } catch { return [] }
  })()
  const effectiveNativeCache = nativeCache || readNativeQuotaCache(dataDir)

  if (shouldSkipClassification(normalizedRouting, { providers: effectiveProviders, nativeCache: effectiveNativeCache })) {
    return {
      role: 'worker',
      complexity: 'medium',
      method: 'uniform-skip',
      reason: 'all worker roles map to the same target with no auto effort range',
      classifierModel: '',
      latencyMs: elapsed(),
    }
  }

  const allowedRoles = new Set([
    ...VALID_SWARM_ROLES,
    ...normalizedRouting.customRoles.map(r => r.id),
  ])

  const effortSignature = VALID_SWARM_ROLES
    .map(r => {
      const p = normalizedRouting.roleEffort[r]
      return `${r}:${p.mode}:${p.minEffort}:${p.maxEffort}`
    })
    .join(',')

  const escalationSignature = VALID_SWARM_ROLES
    .map(r => {
      const e = normalizedRouting.roleEscalation[r]
      return `${r}:${e.lowModel}:${e.highModel}:${e.maxModel}`
    })
    .join(',')

  const customRolesSignature = JSON.stringify(normalizedRouting.customRoles)
  const qf = normalizedRouting.quotaFallback
  const quotaSignature = `${qf.enabled}:${qf.softThreshold}:${qf.softAction}:${qf.hardEnabled}:${qf.threshold}:${qf.fallbackModel}:${qf.fallbackChain.join(',')}:${qf.respectRoleEffort}`

  const activeRoleSignature = [
    normalizedRouting.defaultWorker,
    normalizedRouting.roles.verifier,
    normalizedRouting.roles.researcher,
    normalizedRouting.roles.monitor,
    normalizedRouting.roles.narrator,
    effortSignature,
    escalationSignature,
    customRolesSignature,
    quotaSignature,
  ].join('|')

  const safeBrief = String(brief || '').slice(0, 1500)
  const safeTasksJson = JSON.stringify(Array.isArray(tasks) ? tasks : (tasks || []))
  const safeWorkspace = String(workspace || '').trim()
  const cacheKey = createHash('sha256')
    .update(`${workerName}\n${safeBrief}\n${safeTasksJson}\n${safeWorkspace}\n${activeRoleSignature}`)
    .digest('hex')

  const effectiveClassifier = classifierConfig || normalizedRouting.classifier
  const llmEnabled = effectiveClassifier?.enabled !== false

  if (llmEnabled && !bypassCache) {
    const cached = readClassifierCacheEntries(dataDir, Date.now(), allowedRoles)[cacheKey]
    if (cached) {
      return {
        role: cached.role,
        complexity: cached.complexity,
        method: 'cache',
        reason: cached.reason || 'cached role classification',
        classifierModel: cached.classifierModel || '',
        latencyMs: elapsed(),
      }
    }
  }

  let llmErrorReason = ''
  let classifierModel = ''

  if (llmEnabled) {
    try {
      const preferredModel = typeof effectiveClassifier?.model === 'string' ? effectiveClassifier.model.trim() : ''
      const picked = pickClassifierModel(effectiveProviders, { preferredModel, healthStore })
      if (!picked?.target) {
        llmErrorReason = 'no third-party classifier model available'
      } else {
        classifierModel = picked.ref
        const rawTimeout = Number(effectiveClassifier?.timeoutMs)
        const timeoutMs = Number.isFinite(rawTimeout)
          ? Math.min(8000, Math.max(1000, Math.round(rawTimeout)))
          : DEFAULT_CLASSIFIER_TIMEOUT_MS
        const systemPrompt = buildClassifierSystemPrompt(normalizedRouting)
        const userPrompt = buildClassifierUserPrompt({
          name: workerName,
          brief: safeBrief,
          tasks,
          workspace: safeWorkspace,
        })
        const effectiveFetch = typeof fetchImpl === 'function' ? fetchImpl : fetch

        const rawOutput = await runWithTimeout(signal => streamCompletion({
          ref: picked.target,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
          reasoning: 'off',
          maxOutputTokens: 256,
          fetchImpl: effectiveFetch,
          signal,
          providers: effectiveProviders,
        }), timeoutMs)

        const parsed = parseClassifierResponse(rawOutput, { customRoles: normalizedRouting.customRoles })
        if (parsed) {
          writeClassifierCacheEntry(cacheKey, {
            role: parsed.role,
            complexity: parsed.complexity,
            reason: parsed.reason,
            classifierModel,
          }, dataDir, allowedRoles)
          return {
            role: parsed.role,
            complexity: parsed.complexity,
            method: 'llm',
            reason: parsed.reason,
            classifierModel,
            latencyMs: elapsed(),
          }
        }
        llmErrorReason = 'invalid classifier output'
      }
    } catch (err) {
      llmErrorReason = String(err?.message || err || 'classifier request failed').slice(0, 160)
    }
  }

  const heuristic = heuristicClassifyRole({
    name: workerName,
    brief: safeBrief,
    tasks,
    workspace: safeWorkspace,
    customRoles: normalizedRouting.customRoles,
  })
  return {
    role: heuristic.role,
    complexity: heuristic.complexity,
    method: 'heuristic',
    reason: llmErrorReason ? `${heuristic.reason} [llm fallback: ${llmErrorReason}]` : heuristic.reason,
    classifierModel,
    latencyMs: elapsed(),
  }
}

function checkCandidateQuota(modelId, { quotaCache, threshold, softThreshold, hardEnabled = true, now, providers, rawFallbackId = '' }) {
  let check = checkNativeModelQuota(modelId, { quotaCache, threshold, softThreshold, hardEnabled, now, providers })
  if (!check.checked && rawFallbackId && rawFallbackId !== modelId) {
    const origCheck = checkNativeModelQuota(rawFallbackId, { quotaCache, threshold, softThreshold, hardEnabled, now, providers })
    if (origCheck.checked) check = origCheck
  }
  return check
}

function resolveCandidateWithPolicy(candidate, { complexity, roleEffort, respectRoleEffort, providers, nativeCache }) {
  const shouldSnap = respectRoleEffort !== false && roleEffort?.mode === 'auto'
  const effectivePolicy = shouldSnap
    ? roleEffort
    : { mode: 'fixed', minEffort: '', maxEffort: '' }
  const modelId = applyEffortToModel(candidate, {
    complexity,
    roleEffort: effectivePolicy,
    providers,
    nativeCache,
  })
  const supported = getSupportedEffortsForModel(candidate, { providers, nativeCache })
  const snappedEffort = shouldSnap && supported.length >= 2
    ? extractEffortSuffix(modelId)
    : ''
  return { modelId, snappedEffort }
}

export async function resolveSwarmRouteDecision({
  name = '',
  brief = '',
  tasks = [],
  workspace = '',
  explicitModel = '',
  routing,
  providers,
  healthStore,
  dataDir,
  fetchImpl,
  bypassCache = false,
  nativeCache = null,
  quotaCache = null,
  supplierQuotaCache = null,
  now = Date.now(),
} = {}) {
  const normalizedRouting = normalizeRoutingShape(routing)
  const cleanExplicit = String(explicitModel || '').trim()
  if (cleanExplicit && !normalizedRouting.classifier.overrideExplicitModel) {
    return {
      role: '',
      roleLabel: '',
      isCustomRole: false,
      complexity: '',
      method: 'explicit-skip',
      reason: 'explicit model preserved',
      classifierModel: '',
      latencyMs: 0,
      rawTargetModel: cleanExplicit,
      escalated: '',
      escalationFrom: '',
      snappedEffort: '',
      quotaAction: 'none',
      quotaFallback: false,
      quotaAdjusted: false,
      originalModel: cleanExplicit,
      quotaRemaining: null,
      resolvedModel: '',
      overwritten: false,
    }
  }

  const effectiveProviders = Array.isArray(providers) ? providers : (() => {
    try { return loadCatalog() } catch { return [] }
  })()
  const effectiveQuotaCache = quotaCache || nativeCache || readNativeQuotaCache(dataDir)
  const effectiveNativeCache = nativeCache || effectiveQuotaCache
  const effectiveSupplierCache = supplierQuotaCache || readSupplierQuotaCache(resolveSwarmDataDir(dataDir))

  const classification = await classifySwarmRole({
    name,
    brief,
    tasks,
    workspace,
    routing: normalizedRouting,
    classifierConfig: normalizedRouting.classifier,
    providers: effectiveProviders,
    healthStore,
    dataDir,
    fetchImpl,
    bypassCache,
    nativeCache: effectiveNativeCache,
  })

  const customRole = findCustomRole(classification.role, normalizedRouting)
  const isCustomRole = Boolean(customRole)
  const roleLabel = customRole ? (customRole.label || customRole.id) : classification.role
  const rawTargetModel = resolveRoleTarget(classification.role, normalizedRouting)
  const roleEffort = customRole
    ? customRole.effort
    : (normalizedRouting.roleEffort[classification.role] || DEFAULT_SWARM_ROLE_EFFORT[classification.role] || { mode: 'auto', minEffort: '', maxEffort: '' })
  const roleEscalation = customRole
    ? customRole.escalation
    : (normalizedRouting.roleEscalation[classification.role] || DEFAULT_SWARM_ROLE_ESCALATION[classification.role] || { lowModel: '', highModel: '', maxModel: '' })

  if (!rawTargetModel) {
    return {
      role: classification.role,
      roleLabel,
      isCustomRole,
      complexity: classification.complexity,
      method: classification.method,
      reason: classification.reason,
      classifierModel: classification.classifierModel || '',
      latencyMs: classification.latencyMs,
      rawTargetModel: '',
      escalated: '',
      escalationFrom: '',
      snappedEffort: '',
      quotaAction: 'none',
      quotaFallback: false,
      quotaAdjusted: false,
      originalModel: '',
      quotaRemaining: null,
      resolvedModel: '',
      overwritten: false,
    }
  }

  const escResult = resolveEscalatedTarget({
    role: classification.role,
    complexity: classification.complexity,
    primaryModel: rawTargetModel,
    escalation: roleEscalation,
  })
  const escalated = escResult.escalated
  const escalationFrom = escResult.escalationFrom
  const chosenTarget = escResult.model || rawTargetModel

  const candidateModel = applyEffortToModel(chosenTarget, {
    complexity: classification.complexity,
    roleEffort,
    providers: effectiveProviders,
    nativeCache: effectiveNativeCache,
  })
  const supportedForCandidate = getSupportedEffortsForModel(chosenTarget, {
    providers: effectiveProviders,
    nativeCache: effectiveNativeCache,
  })
  let snappedEffort = roleEffort?.mode === 'auto' && supportedForCandidate.length >= 2
    ? extractEffortSuffix(candidateModel)
    : ''

  let resolvedModel = candidateModel
  let quotaAction = 'none'
  let quotaFallback = false
  let quotaAdjusted = false
  let originalModel = candidateModel
  let quotaRemaining = null

  const qf = normalizedRouting.quotaFallback
  if (qf.enabled !== false && candidateModel) {
    const checkSupplier = modelId => checkSupplierModelQuota(modelId, {
      providers: effectiveProviders,
      supplierQuotaCache: effectiveSupplierCache,
      threshold: qf.threshold,
      softThreshold: qf.softThreshold,
      hardEnabled: qf.hardEnabled !== false,
      now,
    })
    const originalThirdParty = resolvePreferredModel(effectiveProviders, chosenTarget)
      || resolvePreferredModel(effectiveProviders, candidateModel)
    const supplierCheck = originalThirdParty ? checkSupplier(originalThirdParty.ref) : null
    const quotaCheck = supplierCheck || checkCandidateQuota(candidateModel, {
      quotaCache: effectiveQuotaCache,
      threshold: qf.threshold,
      softThreshold: qf.softThreshold,
      hardEnabled: qf.hardEnabled !== false,
      now,
      providers: effectiveProviders,
      rawFallbackId: chosenTarget,
    })

    if (quotaCheck.low) {
      // A merely low original is only worth leaving for a model that is not low itself.
      const originalExhausted = supplierCheck
        ? supplierCheck.exhausted
        : (quotaCheck.available === false || quotaCheck.remainingFraction <= 0)
      const isSupplierBlocked = ref => {
        const check = checkSupplier(ref)
        return Boolean(check && (check.exhausted || (check.low && !originalExhausted)))
      }
      const healthMap = resolveHealthMap(healthStore)
      const isCoolingRef = ref => (Number(healthMap[ref]?.cooldownUntil) || 0) > now
      const roleFallback = Object.hasOwn(qf.roleFallbacks, classification.role) ? qf.roleFallbacks[classification.role] : null
      const fallbackPolicy = resolveFallbackEffortPolicy({
        fallbackEffort: roleFallback?.effort,
        roleEffort,
        respectRoleEffort: qf.respectRoleEffort,
      })
      const explicitCandidates = []
      const seenCand = new Set()
      for (const cand of [roleFallback?.model || customRole?.fallbackModel, qf.fallbackModel, ...(qf.fallbackChain || [])]) {
        const clean = typeof cand === 'string' ? cand.trim() : ''
        if (!clean || seenCand.has(clean)) continue
        seenCand.add(clean)
        explicitCandidates.push(clean)
      }

      let pickedModelId = ''
      let pickedSnappedEffort = ''

      for (const cand of explicitCandidates) {
        const thirdParty = resolvePreferredModel(effectiveProviders, cand)
        if (thirdParty) {
          if (thirdParty.ref === originalThirdParty?.ref) continue
          if (isCoolingRef(thirdParty.ref) || isSupplierBlocked(thirdParty.ref)) continue
          const resolved = resolveCandidateWithPolicy(cand, {
            complexity: classification.complexity,
            roleEffort: fallbackPolicy,
            respectRoleEffort: true,
            providers: effectiveProviders,
            nativeCache: effectiveNativeCache,
          })
          pickedModelId = resolved.modelId
          pickedSnappedEffort = resolved.snappedEffort
          break
        }
        // Native explicit fallback candidate: skip if also hard-low/unavailable
        const resolved = resolveCandidateWithPolicy(cand, {
          complexity: classification.complexity,
          roleEffort: fallbackPolicy,
          respectRoleEffort: true,
          providers: effectiveProviders,
          nativeCache: effectiveNativeCache,
        })
        if (resolved.modelId === candidateModel) continue
        const candCheck = checkCandidateQuota(resolved.modelId, {
          quotaCache: effectiveQuotaCache,
          threshold: qf.threshold,
          softThreshold: qf.softThreshold,
          hardEnabled: qf.hardEnabled !== false,
          now,
          providers: effectiveProviders,
          rawFallbackId: cand,
        })
        if (candCheck.low) continue
        pickedModelId = resolved.modelId
        pickedSnappedEffort = resolved.snappedEffort
        break
      }

      if (!pickedModelId) {
        const autoPicked = pickThirdPartyFallbackModel(effectiveProviders, {
          preferredModel: '',
          healthStore,
          complexity: classification.complexity,
          fallbackEffortPolicy: fallbackPolicy,
          supplierQuotaCache: effectiveSupplierCache,
          quotaThreshold: qf.threshold,
          excludeRefs: originalThirdParty ? [originalThirdParty.ref] : [],
          requireUsable: Boolean(originalThirdParty),
          now,
        })
        const worthSwitching = !originalThirdParty || !autoPicked || !isSupplierBlocked(autoPicked.ref)
        if (autoPicked?.modelId && worthSwitching) {
          pickedModelId = autoPicked.modelId
          pickedSnappedEffort = autoPicked.snappedEffort || ''
        }
      }

      if (pickedModelId) {
        quotaAction = 'fallback'
        quotaFallback = true
        quotaAdjusted = true
        originalModel = candidateModel
        quotaRemaining = quotaCheck.remainingFraction
        resolvedModel = pickedModelId
        snappedEffort = pickedSnappedEffort
      }
    } else if (quotaCheck.softLow && qf.softAction !== 'none') {
      let steppedByModel = false
      if (qf.softAction === 'use_low_model' && roleEscalation.lowModel) {
        const lowCand = roleEscalation.lowModel
        const lowThirdParty = resolvePreferredModel(effectiveProviders, lowCand)
        const healthMap = resolveHealthMap(healthStore)
        const isCoolingRef = ref => (Number(healthMap[ref]?.cooldownUntil) || 0) > now
        if (lowThirdParty) {
          // With the hard stage off nothing is ever `low`, so exhaustion has to be ruled out on its own
          const lowSupplierCheck = checkSupplier(lowThirdParty.ref)
          if (!isCoolingRef(lowThirdParty.ref) && !lowSupplierCheck?.low && !lowSupplierCheck?.exhausted) {
            const resolved = resolveCandidateWithPolicy(lowCand, {
              complexity: classification.complexity,
              roleEffort,
              respectRoleEffort: qf.respectRoleEffort,
              providers: effectiveProviders,
              nativeCache: effectiveNativeCache,
            })
            if (resolved.modelId && resolved.modelId !== candidateModel) {
              quotaAction = 'soft_model_stepdown'
              quotaFallback = true
              quotaAdjusted = true
              originalModel = candidateModel
              quotaRemaining = quotaCheck.remainingFraction
              resolvedModel = resolved.modelId
              snappedEffort = resolved.snappedEffort
              steppedByModel = true
            }
          }
        } else {
          const resolved = resolveCandidateWithPolicy(lowCand, {
            complexity: classification.complexity,
            roleEffort,
            respectRoleEffort: qf.respectRoleEffort,
            providers: effectiveProviders,
            nativeCache: effectiveNativeCache,
          })
          if (resolved.modelId && resolved.modelId !== candidateModel) {
            const lowCheck = checkCandidateQuota(resolved.modelId, {
              quotaCache: effectiveQuotaCache,
              threshold: qf.threshold,
              softThreshold: qf.softThreshold,
              hardEnabled: qf.hardEnabled !== false,
              now,
              providers: effectiveProviders,
              rawFallbackId: lowCand,
            })
            const strictlyHealthier = !lowCheck.low && lowCheck.available !== false && (
              lowCheck.remainingFraction === null
              || quotaCheck.remainingFraction === null
              || lowCheck.remainingFraction > quotaCheck.remainingFraction
            )
            if (strictlyHealthier) {
              quotaAction = 'soft_model_stepdown'
              quotaFallback = true
              quotaAdjusted = true
              originalModel = candidateModel
              quotaRemaining = quotaCheck.remainingFraction
              resolvedModel = resolved.modelId
              snappedEffort = resolved.snappedEffort
              steppedByModel = true
            }
          }
        }
      }

      if (!steppedByModel) {
        const down = downshiftEffortForQuota(candidateModel, {
          roleEffort,
          providers: effectiveProviders,
          nativeCache: effectiveNativeCache,
        })
        if (down.downshifted && down.modelId !== candidateModel) {
          quotaAction = 'soft_effort_downshift'
          quotaFallback = false
          quotaAdjusted = true
          originalModel = candidateModel
          quotaRemaining = quotaCheck.remainingFraction
          resolvedModel = down.modelId
          snappedEffort = down.toEffort
        }
      }
    }
  }

  const overwritten = Boolean(resolvedModel && (!cleanExplicit || resolvedModel !== cleanExplicit))

  return {
    role: classification.role,
    roleLabel,
    isCustomRole,
    complexity: classification.complexity,
    method: classification.method,
    reason: classification.reason,
    classifierModel: classification.classifierModel || '',
    latencyMs: classification.latencyMs,
    rawTargetModel,
    escalated,
    escalationFrom,
    snappedEffort,
    quotaAction,
    quotaFallback,
    quotaAdjusted,
    originalModel,
    quotaRemaining,
    resolvedModel,
    overwritten,
  }
}

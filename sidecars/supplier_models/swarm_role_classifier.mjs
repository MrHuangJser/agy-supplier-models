import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { loadHealthStore } from './health.mjs'
import { findModel, loadCatalog, resolveModelRef, streamCompletion } from './provider.mjs'

export const VALID_SWARM_ROLES = ['worker', 'verifier', 'researcher', 'monitor', 'narrator']
export const FOLLOW_MAIN_SENTINEL = '__follow_main__'
export const DEFAULT_CLASSIFIER_CACHE_TTL_MS = 5 * 60 * 1000
export const DEFAULT_CLASSIFIER_TIMEOUT_MS = 4500
export const MAX_ROUTING_LOG_ENTRIES = 20
export const MAX_CLASSIFIER_CACHE_ENTRIES = 64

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

function readClassifierCacheEntries(dataDir, now = Date.now()) {
  try {
    const raw = JSON.parse(readFileSync(resolveClassifierCachePath(dataDir), 'utf8'))
    const rawEntries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object'
      ? raw.entries
      : {}
    const fresh = {}
    for (const [key, val] of Object.entries(rawEntries)) {
      if (!val || typeof val !== 'object') continue
      const cachedAt = Number(val.cachedAt) || 0
      if (!cachedAt || now - cachedAt > DEFAULT_CLASSIFIER_CACHE_TTL_MS) continue
      if (!VALID_SWARM_ROLES.includes(String(val.role || '').toLowerCase())) continue
      fresh[key] = {
        role: String(val.role).toLowerCase(),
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

function writeClassifierCacheEntry(cacheKey, entry, dataDir) {
  try {
    if (!cacheKey || !entry || !VALID_SWARM_ROLES.includes(entry.role)) return
    const now = Date.now()
    const entries = readClassifierCacheEntries(dataDir, now)
    entries[cacheKey] = {
      role: entry.role,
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
  return {
    defaultWorker: typeof rawDefault === 'string' ? rawDefault.trim() : '',
    roles: {
      verifier: typeof rawRoles.verifier === 'string' ? rawRoles.verifier.trim() : '',
      researcher: typeof rawRoles.researcher === 'string' ? rawRoles.researcher.trim() : '',
      monitor: typeof rawRoles.monitor === 'string' ? rawRoles.monitor.trim() : '',
      narrator: typeof rawRoles.narrator === 'string' ? rawRoles.narrator.trim() : '',
    },
  }
}

export function resolveRoleTarget(role, routing) {
  const normalized = normalizeRoutingShape(routing)
  const defaultRaw = normalized.defaultWorker
  const defaultTarget = defaultRaw === FOLLOW_MAIN_SENTINEL ? '' : defaultRaw
  const roles = normalized.roles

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
  const defaultTarget = resolveRoleTarget('worker', routing)
  const verifierTarget = resolveRoleTarget('verifier', routing)
  const researcherTarget = resolveRoleTarget('researcher', routing)
  return verifierTarget !== defaultTarget || researcherTarget !== defaultTarget
}

function resolvePreferredModel(providers, preferredModel) {
  const value = String(preferredModel || '').trim()
  if (!value || !Array.isArray(providers) || providers.length === 0) return null

  try {
    const p = resolveModelRef(value, providers)
    return { ref: `${p.id}::${p.model}`, target: p }
  } catch {}
  if (value.includes('::')) {
    try {
      const p = findModel(value, providers)
      return { ref: `${p.id}::${p.model}`, target: p }
    } catch {}
  }

  const lower = value.toLowerCase()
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
        if (
          /^(?:-(?:off|minimal|low|medium|high|xhigh|max)){1,2}$/.test(suffix)
          || suffix === `--${String(provider.id).toLowerCase()}`
          || /^--[a-z0-9_-]+-(?:off|minimal|low|medium|high|xhigh|max)$/.test(suffix)
        ) {
          try {
            return { ref, target: findModel(ref, providers) }
          } catch {}
        }
      }
    }
  }

  if (EFFORT_SUFFIX_RE.test(value)) {
    const stripped = value.replace(EFFORT_SUFFIX_RE, '')
    if (stripped && stripped !== value) {
      try {
        const p = resolveModelRef(stripped, providers)
        return { ref: `${p.id}::${p.model}`, target: p }
      } catch {}
    }
  }

  return null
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

export function heuristicClassifyRole({ name = '', brief = '', tasks = [] } = {}) {
  const workerName = String(name || '').trim()
  if (MONITOR_ROLE_RE.test(workerName)) {
    return { role: 'monitor', reason: 'heuristic: exact monitor name' }
  }
  if (NARRATOR_ROLE_RE.test(workerName)) {
    return { role: 'narrator', reason: 'heuristic: exact narrator name' }
  }

  const nameLower = workerName.toLowerCase()
  const tasksText = tasksToText(tasks)
  const combinedLower = `${String(brief || '')}\n${tasksText}`.toLowerCase()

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

  const maxScore = Math.max(scores.worker, scores.verifier, scores.researcher)
  if (maxScore > 0) {
    const topRoles = ['worker', 'verifier', 'researcher'].filter(r => scores[r] === maxScore)
    if (topRoles.length === 1) {
      const role = topRoles[0]
      return {
        role,
        reason: `heuristic: score ${scores[role]} (${matched[role].slice(0, 3).join(', ')})`,
      }
    }
  }

  const saysReadOnly = /(?:read[- ]?only|do not modify|don't modify|no edits?|只读|不要修改|勿改)/i.test(combinedLower)
  const saysReviewOrVerify = /(?:(?:^|[^a-z0-9])review(?:$|[^a-z0-9])|verify|run\s+tests?|审查|评审|验收|测试验证)/i.test(combinedLower)
  const strippedForEdit = combinedLower.replace(/(?:do not modify|don't modify|no edits?|without editing|只读|不要修改|勿改)/gi, '')
  const saysEdit = /(?:edit|modify|implement|write|patch|refactor|开发|实现|修复|重构|修改)/i.test(strippedForEdit)

  if (saysReadOnly && !saysReviewOrVerify) {
    return { role: 'researcher', reason: 'heuristic: read-only instruction without review/verify' }
  }
  if (saysReviewOrVerify && !saysEdit) {
    return { role: 'verifier', reason: 'heuristic: review/verify instruction without editing' }
  }
  return { role: 'worker', reason: 'heuristic: default worker' }
}

export function parseClassifierResponse(rawText) {
  const text = String(rawText || '').trim()
  if (!text) return null
  const unfenced = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim()

  const tryParse = candidate => {
    try {
      const parsed = JSON.parse(candidate)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
      const role = String(parsed.role || '').trim().toLowerCase()
      if (!VALID_SWARM_ROLES.includes(role)) return null
      const reason = String(parsed.reason || '').trim().slice(0, 200) || 'llm semantic classification'
      return { role, reason }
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

  const roleMatch = unfenced.match(/"role"\s*:\s*"(worker|verifier|researcher|monitor|narrator)"/i)
  if (roleMatch) {
    const role = roleMatch[1].toLowerCase()
    const reasonMatch = unfenced.match(/"reason"\s*:\s*"([^"]*)"/i)
    const reason = (reasonMatch?.[1] || '').trim().slice(0, 200) || 'llm semantic classification'
    return { role, reason }
  }

  return null
}

function buildClassifierSystemPrompt(routing) {
  const normalized = normalizeRoutingShape(routing)
  const defaultTarget = resolveRoleTarget('worker', normalized) || 'main/follow'
  const distinctRoles = ['verifier', 'researcher', 'monitor', 'narrator']
    .filter(role => resolveRoleTarget(role, normalized) !== resolveRoleTarget('worker', normalized))
  return [
    'You classify a swarm worker into exactly one role: worker, verifier, researcher, monitor, or narrator.',
    'Roles:',
    '- worker: implements, edits, fixes, refactors, or builds code/files.',
    '- verifier: reviews, audits, verifies code/PRs/diffs, runs tests, QA, regression checks.',
    '- researcher: read-only investigation, exploration, analysis, planning, architecture, reverse-engineering without edits.',
    '- monitor: watches status/logs/CI continuously.',
    '- narrator: summarizes or narrates progress reports.',
    `Roles with distinct configured routes: ${distinctRoles.length ? distinctRoles.join(', ') : 'none'} (default worker route: ${defaultTarget}).`,
    'Prefer roles with distinct configured routes when the worker fits them.',
    'Output ONE single-line JSON object only, no code fences or extra text (reason <= 8 words): {"role":"verifier","reason":"short reason"}',
  ].join('\n')
}

function buildClassifierUserPrompt({ name, brief, tasks, workspace }) {
  const lines = [`Name: ${String(name || '').trim() || '(unnamed)'}`]
  const cleanBrief = String(brief || '').trim()
  if (cleanBrief) lines.push(`Brief: ${cleanBrief.slice(0, 1500)}`)
  const tasksText = tasksToText(tasks)
  if (tasksText && tasksText !== '[]') lines.push(`Tasks: ${tasksText.slice(0, 1000)}`)
  if (workspace) lines.push(`Workspace: ${String(workspace).trim().slice(0, 300)}`)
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
} = {}) {
  const startedAt = Date.now()
  const elapsed = () => Math.max(0, Date.now() - startedAt)

  const workerName = String(name || '').trim()
  if (MONITOR_ROLE_RE.test(workerName)) {
    return {
      role: 'monitor',
      method: 'exact',
      reason: 'exact monitor role name',
      classifierModel: '',
      latencyMs: elapsed(),
    }
  }
  if (NARRATOR_ROLE_RE.test(workerName)) {
    return {
      role: 'narrator',
      method: 'exact',
      reason: 'exact narrator role name',
      classifierModel: '',
      latencyMs: elapsed(),
    }
  }
  if (!hasDifferentiatedRoleTargets(routing)) {
    return {
      role: 'worker',
      method: 'uniform-skip',
      reason: 'all worker roles map to the same target',
      classifierModel: '',
      latencyMs: elapsed(),
    }
  }

  const normalizedRouting = normalizeRoutingShape(routing)
  const activeRoleSignature = [
    normalizedRouting.defaultWorker,
    normalizedRouting.roles.verifier,
    normalizedRouting.roles.researcher,
    normalizedRouting.roles.monitor,
    normalizedRouting.roles.narrator,
  ].join('|')

  const safeBrief = String(brief || '').slice(0, 1500)
  const safeTasksJson = JSON.stringify(Array.isArray(tasks) ? tasks : (tasks || []))
  const cacheKey = createHash('sha256')
    .update(`${workerName}\n${safeBrief}\n${safeTasksJson}\n${activeRoleSignature}`)
    .digest('hex')

  const llmEnabled = classifierConfig?.enabled !== false

  if (llmEnabled && !bypassCache) {
    const cached = readClassifierCacheEntries(dataDir)[cacheKey]
    if (cached) {
      return {
        role: cached.role,
        method: 'cache',
        reason: cached.reason || 'cached role classification',
        classifierModel: cached.classifierModel || '',
        latencyMs: elapsed(),
      }
    }
  }

  let llmErrorReason = ''
  let classifierModel = ''
  let effectiveProviders = []

  if (llmEnabled) {
    try {
      effectiveProviders = Array.isArray(providers) ? providers : loadCatalog()
      const preferredModel = typeof classifierConfig?.model === 'string' ? classifierConfig.model.trim() : ''
      const picked = pickClassifierModel(effectiveProviders, { preferredModel, healthStore })
      if (!picked?.target) {
        llmErrorReason = 'no third-party classifier model available'
      } else {
        classifierModel = picked.ref
        const rawTimeout = Number(classifierConfig?.timeoutMs)
        const timeoutMs = Number.isFinite(rawTimeout)
          ? Math.min(8000, Math.max(1000, Math.round(rawTimeout)))
          : DEFAULT_CLASSIFIER_TIMEOUT_MS
        const systemPrompt = buildClassifierSystemPrompt(normalizedRouting)
        const userPrompt = buildClassifierUserPrompt({ name: workerName, brief: safeBrief, tasks, workspace })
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

        const parsed = parseClassifierResponse(rawOutput)
        if (parsed) {
          writeClassifierCacheEntry(cacheKey, {
            role: parsed.role,
            reason: parsed.reason,
            classifierModel,
          }, dataDir)
          return {
            role: parsed.role,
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

  const heuristic = heuristicClassifyRole({ name: workerName, brief: safeBrief, tasks })
  return {
    role: heuristic.role,
    method: 'heuristic',
    reason: llmErrorReason ? `${heuristic.reason} [llm fallback: ${llmErrorReason}]` : heuristic.reason,
    classifierModel,
    latencyMs: elapsed(),
  }
}

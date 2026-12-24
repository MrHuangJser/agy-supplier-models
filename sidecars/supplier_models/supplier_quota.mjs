import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const SUPPLIER_QUOTA_CACHE_TTL_MS = 2 * 60 * 1000
export const SUPPLIER_QUOTA_UNSUPPORTED_TTL_MS = 30 * 60 * 1000
export const SUPPLIER_QUOTA_CACHE_FILENAME = 'supplier-quota-cache.json'

const EFFORT_SUFFIX_RE = /-(?:off|minimal|low|medium|high|xhigh|max)$/i

function defaultDataDir() {
  if (process.env.AGY_SUPPLIER_DATA_DIR) return process.env.AGY_SUPPLIER_DATA_DIR
  if (process.env.AGY_SUPPLIER_HYBRID_CONFIG) return dirname(process.env.AGY_SUPPLIER_HYBRID_CONFIG)
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models')
}

export function resolveSupplierQuotaCachePath(dataDir) {
  const dir = dataDir || defaultDataDir()
  return join(dir, SUPPLIER_QUOTA_CACHE_FILENAME)
}

export function readSupplierQuotaCache(dataDir) {
  const filePath = resolveSupplierQuotaCachePath(dataDir)
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      return { updatedAt: 0, providers: {} }
    }
    return {
      updatedAt: Number(parsed.updatedAt) || 0,
      providers: parsed.providers && typeof parsed.providers === 'object' ? parsed.providers : {},
    }
  } catch {
    return { updatedAt: 0, providers: {} }
  }
}

export function writeSupplierQuotaCache(dataDir, cache) {
  const filePath = resolveSupplierQuotaCachePath(dataDir)
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  const payload = JSON.stringify(cache, null, 2)
  writeFileSync(tmpPath, payload, 'utf8')
  renameSync(tmpPath, filePath)
  return filePath
}

function maskEmailToken(token) {
  const atIdx = token.indexOf('@')
  if (atIdx <= 0) return token.slice(0, 20)
  const local = token.slice(0, atIdx)
  const domain = token.slice(atIdx + 1)
  if (!domain) return `${local.slice(0, 2)}***`
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2)
  return `${visible}***@${domain}`
}

export function maskUserIdentity(raw) {
  const text = String(raw || '').trim()
  if (!text) return ''
  const parts = text.split(/\s*·\s*/)
  const maskedParts = parts.map((part) => {
    const trimmed = part.trim()
    if (!trimmed) return ''
    if (trimmed.includes('@')) return maskEmailToken(trimmed)
    return trimmed.slice(0, 20)
  }).filter(Boolean)
  return maskedParts.join(' · ')
}

export function extractPinTag(pin) {
  const text = String(pin || '').trim()
  if (!text) return ''
  const slashIdx = text.lastIndexOf('/')
  const suffix = slashIdx >= 0 ? text.slice(slashIdx + 1) : text
  if (!suffix) return ''
  const short = suffix.length > 6 ? suffix.slice(0, 4) : suffix.slice(0, 6)
  return `#${short}`
}

export function resolveSupplierQuotaOrigin(baseUrl) {
  const raw = String(baseUrl || '').trim()
  if (!raw) return ''
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    return ''
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
  let pathname = parsed.pathname.replace(/\/+$/, '')
  const suffixes = [
    '/v1/chat/completions',
    '/v1/responses',
    '/v1/messages',
    '/v1',
    '/responses',
  ]
  for (const suffix of suffixes) {
    if (pathname.endsWith(suffix)) {
      pathname = pathname.slice(0, -suffix.length).replace(/\/+$/, '')
      break
    }
  }
  return `${parsed.origin}${pathname}`
}

export function parseBalanceValue(balance) {
  if (balance === null || balance === undefined || balance === '') return null
  const raw = String(balance).trim()
  if (!raw) return null
  const numMatch = raw.match(/([+-]?\d+(?:,\d{3})*(?:\.\d+)?)/)
  if (!numMatch) {
    return { raw, amount: null, unit: '', hasPositiveBalance: false }
  }
  const amount = Number(numMatch[1].replace(/,/g, ''))
  if (!Number.isFinite(amount)) {
    return { raw, amount: null, unit: '', hasPositiveBalance: false }
  }
  const before = raw.slice(0, numMatch.index).trim()
  const after = raw.slice(numMatch.index + numMatch[0].length).trim()
  const unit = after || before || ''
  return {
    raw,
    amount,
    unit,
    hasPositiveBalance: amount > 0,
  }
}

function inferUpstreamPrefixFromModel(modelId) {
  const m = String(modelId || '').trim().toLowerCase()
  if (!m) return ''
  const withoutProvider = m.includes('::') ? m.slice(m.lastIndexOf('::') + 2) : m
  const slashIdx = withoutProvider.indexOf('/')
  if (slashIdx > 0) {
    return withoutProvider.slice(0, slashIdx)
  }
  if (withoutProvider.startsWith('deepseek-')) return 'deepseek'
  if (withoutProvider.startsWith('glm-')) return 'zhipu'
  if (withoutProvider.startsWith('claude-')) return 'claude'
  if (withoutProvider.startsWith('gpt-') || /^o[134](?:[-_.]|$)/.test(withoutProvider)) return 'codex'
  if (withoutProvider.startsWith('gemini-')) return 'gemini'
  return ''
}

function normalizeWindow(w, now) {
  const name = String(w?.name || '').trim()
  const usedNum = Number(w?.used)
  const remNum = Number(w?.remaining)
  let remaining = Number.isFinite(remNum)
    ? Math.max(0, Math.min(100, remNum))
    : (Number.isFinite(usedNum) ? Math.max(0, Math.min(100, 100 - usedNum)) : null)
  const used = Number.isFinite(usedNum)
    ? Math.max(0, Math.min(100, usedNum))
    : (remaining !== null ? Math.max(0, Math.min(100, 100 - remaining)) : null)
  const resetsAt = typeof w?.resetsAt === 'string' ? w.resetsAt : ''
  const resetMs = resetsAt ? Date.parse(resetsAt) : Number.NaN
  const resetPassed = Number.isFinite(resetMs) ? resetMs <= now : false
  return {
    name,
    used,
    remaining,
    remainingFraction: remaining !== null ? remaining / 100 : null,
    resetsAt,
    resetPassed,
    credits: Boolean(w?.credits),
  }
}

export function parseMagpieQuotasPayload(payload, configuredModels = [], now = Date.now()) {
  const items = Array.isArray(payload?.data) ? payload.data : []
  const configuredPrefixes = new Set()
  for (const modelId of configuredModels || []) {
    const prefix = inferUpstreamPrefixFromModel(modelId)
    if (prefix) configuredPrefixes.add(prefix)
  }

  const groupMap = new Map()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const upstreamProvider = String(item.provider || '').trim().toLowerCase()
    if (!upstreamProvider) continue

    const rawWindows = Array.isArray(item.windows) ? item.windows : []
    const windows = rawWindows.map(w => normalizeWindow(w, now))
    const parsedBalance = parseBalanceValue(item.balance)

    const activeWindows = windows.filter(w => !w.resetPassed && typeof w.remainingFraction === 'number')
    let effectiveRemaining = null
    if (activeWindows.length > 0) {
      effectiveRemaining = Math.min(...activeWindows.map(w => w.remainingFraction))
    } else if (windows.length > 0) {
      effectiveRemaining = 1
    }

    const hasPositiveBalance = Boolean(parsedBalance?.hasPositiveBalance)
    const account = {
      userMasked: maskUserIdentity(item.user),
      pinTag: extractPinTag(item.pin),
      plan: String(item.plan || '').trim(),
      kind: String(item.kind || '').trim(),
      balance: parsedBalance,
      hasPositiveBalance,
      windows,
      effectiveRemaining,
      readAt: typeof item.readAt === 'string' ? item.readAt : '',
      error: item.error ? String(item.error) : '',
    }

    let group = groupMap.get(upstreamProvider)
    if (!group) {
      group = {
        upstreamProvider,
        displayName: String(item.name || upstreamProvider).trim() || upstreamProvider,
        configured: configuredPrefixes.has(upstreamProvider),
        accounts: [],
      }
      groupMap.set(upstreamProvider, group)
    }
    group.accounts.push(account)
  }

  const channels = []
  const channelByUpstream = new Map()

  for (const group of groupMap.values()) {
    group.accounts.sort((a, b) => {
      const aRem = a.effectiveRemaining !== null ? a.effectiveRemaining : -1
      const bRem = b.effectiveRemaining !== null ? b.effectiveRemaining : -1
      if (bRem !== aRem) return bRem - aRem
      if (a.hasPositiveBalance !== b.hasPositiveBalance) return a.hasPositiveBalance ? -1 : 1
      const aBal = a.balance?.amount ?? 0
      const bBal = b.balance?.amount ?? 0
      return bBal - aBal
    })

    const finiteRem = group.accounts
      .map(a => a.effectiveRemaining)
      .filter(v => typeof v === 'number' && Number.isFinite(v))
    const bestRemaining = finiteRem.length > 0 ? Math.max(...finiteRem) : null
    const hasCreditBalance = group.accounts.some(a => a.hasPositiveBalance)
    const accountCount = group.accounts.length
    const exhausted = accountCount > 0 && !hasCreditBalance && bestRemaining !== null && bestRemaining <= 0

    let earliestResetTime = ''
    let earliestResetMs = Number.POSITIVE_INFINITY
    for (const acc of group.accounts) {
      for (const w of acc.windows) {
        if (w.resetPassed || !w.resetsAt) continue
        const ms = Date.parse(w.resetsAt)
        if (Number.isFinite(ms) && ms > now && ms < earliestResetMs) {
          earliestResetMs = ms
          earliestResetTime = w.resetsAt
        }
      }
    }

    const bestBalanceAcc = group.accounts.find(a => a.balance?.raw)
    const balanceSummary = bestBalanceAcc ? bestBalanceAcc.balance.raw : ''
    const bestAccount = group.accounts[0] || null

    const channel = {
      upstreamProvider: group.upstreamProvider,
      displayName: group.displayName,
      configured: group.configured,
      accountCount,
      bestRemaining,
      hasCreditBalance,
      balanceSummary,
      exhausted,
      earliestResetTime,
      accounts: group.accounts,
      _bestWindows: bestAccount ? bestAccount.windows : [],
    }
    channels.push(channel)
    channelByUpstream.set(group.upstreamProvider, channel)
  }

  channels.sort((a, b) => {
    if (a.configured !== b.configured) return a.configured ? -1 : 1
    return a.upstreamProvider.localeCompare(b.upstreamProvider)
  })

  const byModel = {}
  for (const modelId of configuredModels || []) {
    const key = String(modelId || '').trim()
    if (!key) continue
    const prefix = inferUpstreamPrefixFromModel(key)
    const channel = prefix ? channelByUpstream.get(prefix) : null
    if (!channel) continue
    byModel[key] = {
      upstreamProvider: channel.upstreamProvider,
      displayName: channel.displayName,
      remainingFraction: channel.bestRemaining,
      hasCreditBalance: channel.hasCreditBalance,
      balanceSummary: channel.balanceSummary,
      resetTime: channel.earliestResetTime,
      exhausted: channel.exhausted,
      windows: channel._bestWindows,
      accountCount: channel.accountCount,
    }
  }

  const publicChannels = channels.map(({ _bestWindows, ...rest }) => rest)
  return { channels: publicChannels, byModel }
}

function configuredModelsForProvider(provider) {
  const models = []
  if (Array.isArray(provider?.models)) {
    for (const m of provider.models) {
      if (typeof m === 'string' && m.trim()) models.push(m.trim())
      else if (m && typeof m === 'object' && typeof m.id === 'string' && m.id.trim()) models.push(m.id.trim())
    }
  }
  if (typeof provider?.model === 'string' && provider.model.trim() && !models.includes(provider.model.trim())) {
    models.push(provider.model.trim())
  }
  return models
}

export async function probeSupplierQuota(provider, { fetchImpl = fetch, timeoutMs = 4500, now = Date.now() } = {}) {
  const providerId = String(provider?.id || '').trim()
  const providerName = String(provider?.name || providerId).trim()
  const origin = resolveSupplierQuotaOrigin(provider?.baseUrl || provider?.url || '')
  if (!origin) {
    return {
      ok: true,
      supported: false,
      kind: 'unsupported',
      fetchedAt: now,
      providerId,
      providerName,
      channels: [],
      byModel: {},
    }
  }

  const endpoint = `${origin}/v1/magpie/quotas`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const headers = { Accept: 'application/json' }
  if (provider?.apiKey) {
    headers.Authorization = `Bearer ${provider.apiKey}`
  }

  try {
    const res = await fetchImpl(endpoint, { method: 'GET', headers, signal: controller.signal })
    clearTimeout(timer)
    if (res.status === 404 || res.status === 405 || res.status === 501) {
      return {
        ok: true,
        supported: false,
        kind: 'unsupported',
        fetchedAt: now,
        providerId,
        providerName,
        channels: [],
        byModel: {},
      }
    }
    if (!res.ok) {
      return {
        ok: false,
        supported: null,
        error: `HTTP ${res.status}`,
        fetchedAt: now,
        providerId,
        providerName,
      }
    }
    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase()
    if (contentType && !contentType.includes('json')) {
      return {
        ok: true,
        supported: false,
        kind: 'unsupported',
        fetchedAt: now,
        providerId,
        providerName,
        channels: [],
        byModel: {},
      }
    }
    let payload
    try {
      payload = await res.json()
    } catch {
      return {
        ok: true,
        supported: false,
        kind: 'unsupported',
        fetchedAt: now,
        providerId,
        providerName,
        channels: [],
        byModel: {},
      }
    }
    if (!payload || !Array.isArray(payload.data)) {
      return {
        ok: true,
        supported: false,
        kind: 'unsupported',
        fetchedAt: now,
        providerId,
        providerName,
        channels: [],
        byModel: {},
      }
    }
    const configured = configuredModelsForProvider(provider)
    const { channels, byModel } = parseMagpieQuotasPayload(payload, configured, now)
    return {
      ok: true,
      supported: true,
      kind: 'magpie',
      fetchedAt: now,
      providerId,
      providerName,
      channels,
      byModel,
    }
  } catch (err) {
    clearTimeout(timer)
    return {
      ok: false,
      supported: null,
      error: err?.name === 'AbortError' ? 'timeout' : String(err?.message || err || 'unknown error'),
      fetchedAt: now,
      providerId,
      providerName,
    }
  }
}

export async function refreshSupplierQuotas(
  providers,
  { dataDir, force = false, fetchImpl = fetch, timeoutMs = 4500, now = Date.now() } = {},
) {
  const existing = readSupplierQuotaCache(dataDir)
  const nextProviders = { ...existing.providers }
  const enabled = (Array.isArray(providers) ? providers : []).filter(p => p && p.id && p.enabled !== false)

  const toProbe = []
  for (const provider of enabled) {
    const prev = nextProviders[provider.id]
    if (!force && prev && typeof prev.fetchedAt === 'number') {
      const ttl = prev.supported === false ? SUPPLIER_QUOTA_UNSUPPORTED_TTL_MS : SUPPLIER_QUOTA_CACHE_TTL_MS
      if (now - prev.fetchedAt < ttl) {
        continue
      }
    }
    toProbe.push(provider)
  }

  const results = await Promise.allSettled(
    toProbe.map(provider => probeSupplierQuota(provider, { fetchImpl, timeoutMs, now })),
  )

  for (let i = 0; i < toProbe.length; i++) {
    const provider = toProbe[i]
    const settled = results[i]
    if (settled.status !== 'fulfilled') continue
    const res = settled.value
    if (res.ok) {
      nextProviders[provider.id] = res
    } else {
      const prev = nextProviders[provider.id]
      if (prev && prev.supported === true) {
        nextProviders[provider.id] = {
          ...prev,
          error: res.error,
          lastAttemptAt: now,
        }
      } else {
        nextProviders[provider.id] = {
          ok: false,
          supported: prev?.supported ?? null,
          kind: prev?.kind || 'unknown',
          error: res.error,
          fetchedAt: now,
          providerId: provider.id,
          providerName: res.providerName,
          channels: prev?.channels || [],
          byModel: prev?.byModel || {},
        }
      }
    }
  }

  const updated = {
    updatedAt: now,
    providers: nextProviders,
  }
  writeSupplierQuotaCache(dataDir, updated)

  let supportedCount = 0
  for (const entry of Object.values(nextProviders)) {
    if (entry?.supported === true) supportedCount += 1
  }
  return {
    updatedAt: updated.updatedAt,
    providers: nextProviders,
    supportedCount,
  }
}

function stripModelDecorations(modelId) {
  let clean = String(modelId || '').trim()
  let explicitProvider = ''
  if (clean.includes('::')) {
    const idx = clean.indexOf('::')
    explicitProvider = clean.slice(0, idx).trim()
    clean = clean.slice(idx + 2).trim()
  }
  const base = clean.replace(EFFORT_SUFFIX_RE, '')
  return { explicitProvider, rawModel: clean, baseModel: base }
}

export function lookupSupplierModelQuota(modelId, providerId, { quotaCache, now = Date.now() } = {}) {
  const { explicitProvider, rawModel, baseModel } = stripModelDecorations(modelId)
  const targetProviderId = String(providerId || explicitProvider || '').trim()
  const providersMap = quotaCache?.providers && typeof quotaCache.providers === 'object' ? quotaCache.providers : {}

  const candidateIds = targetProviderId
    ? (providersMap[targetProviderId] ? [targetProviderId] : [])
    : Object.keys(providersMap)

  for (const pid of candidateIds) {
    const entry = providersMap[pid]
    if (!entry || entry.supported !== true) continue
    const stale = typeof entry.fetchedAt === 'number'
      ? (now - entry.fetchedAt) > SUPPLIER_QUOTA_CACHE_TTL_MS * 3
      : true

    const byModel = entry.byModel && typeof entry.byModel === 'object' ? entry.byModel : {}
    const direct = byModel[rawModel] || byModel[baseModel]
    if (direct) {
      return {
        found: true,
        providerId: pid,
        upstreamProvider: direct.upstreamProvider,
        remainingFraction: direct.remainingFraction,
        hasCreditBalance: Boolean(direct.hasCreditBalance),
        balanceSummary: direct.balanceSummary || '',
        exhausted: Boolean(direct.exhausted),
        resetTime: direct.resetTime || '',
        stale,
        accountCount: direct.accountCount || 0,
      }
    }

    const prefix = inferUpstreamPrefixFromModel(baseModel)
    if (prefix && Array.isArray(entry.channels)) {
      const ch = entry.channels.find(c => c.upstreamProvider === prefix)
      if (ch) {
        return {
          found: true,
          providerId: pid,
          upstreamProvider: ch.upstreamProvider,
          remainingFraction: ch.bestRemaining,
          hasCreditBalance: Boolean(ch.hasCreditBalance),
          balanceSummary: ch.balanceSummary || '',
          exhausted: Boolean(ch.exhausted),
          resetTime: ch.earliestResetTime || '',
          stale,
          accountCount: ch.accountCount || 0,
        }
      }
    }
  }

  return { found: false }
}

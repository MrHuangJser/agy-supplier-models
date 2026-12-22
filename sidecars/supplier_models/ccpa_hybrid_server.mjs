import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import tls from 'node:tls'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import {
  buildSupplierGroupedModels as defaultBuildSupplierGroupedModels,
  decodeCcpaGenerateRequest as defaultDecodeCcpaGenerateRequest,
  findCollidingBaseModelIds,
  formatHistoryForProtocol as defaultFormatHistoryForProtocol,
} from './ccpa_codec.mjs'
import {
  sanitizeTieredModelIds,
  validateFetchAvailableModelsMutation,
  validateListExperimentsMutation,
  validateQuotaSummaryMutation,
} from './ccpa_proto_guard.mjs'
import { defaultHealthStore, isCoolingDown, loadHealthStore, recordFailure, recordSuccess } from './health.mjs'
import { defaultLocalConfigPath } from './i18n.mjs'
import {
  DEFAULT_METADATA_CACHE_PATH,
  isCatalogCacheStale,
  loadCachedCatalogIndex,
  refreshPublicMetadataCatalog,
} from './model_metadata_catalog.mjs'
import { findModel, loadCatalog, resolveModelRef } from './provider.mjs'
import { createSlotRegistry, parseModelEnumValue, SLOT_MAX, SLOT_MIN } from './slot_registry.mjs'

export const DEFAULT_HYBRID_PORT = 50110
export const DEFAULT_HYBRID_CONFIG_PATH = join(
  homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  'agy-supplier-models',
  'hybrid-config.json',
)

const DEFAULT_SHARED_STORE = join(
  homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  'agy-powertools',
  'ai-providers.json',
)

export const DEFAULT_HYBRID_CONFIG = Object.freeze({
  enabled: true,
  port: DEFAULT_HYBRID_PORT,
  host: '127.0.0.1',
  upstreamUrl: 'auto',
  agarmorUrl: 'http://127.0.0.1:50100',
  googleUpstreamUrl: 'https://daily-cloudcode-pa.googleapis.com',
  apiUpstreamUrl: 'https://generativelanguage.googleapis.com',
  exposeToSubagent: true,
  disableLegacyCdpWhenActive: true,
  groupDisplayName: 'Third-Party Suppliers',
  tieredModelIds: Object.freeze({ flashLite: '', flash: '', pro: '' }),
  swarmSuggestedRefs: Object.freeze([]),
  defaultSwarmWorkerModel: '',
  swarmRoleModels: Object.freeze({ verifier: '', researcher: '', monitor: '', narrator: '' }),
  swarmRoleClassifier: Object.freeze({
    enabled: true,
    model: '',
    timeoutMs: 4500,
    overrideExplicitModel: false,
  }),
  proxyUrl: '',
})

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const RETRYABLE_NET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
])

let cachedDefaultCodecPromise = null
async function loadDefaultCodec() {
  if (!cachedDefaultCodecPromise) {
    cachedDefaultCodecPromise = import('./ccpa_codec.mjs')
  }
  return cachedDefaultCodecPromise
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

function normalizeHybridConfig(raw = {}) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rawPort = Number(input.port)
  const port = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535
    ? rawPort
    : DEFAULT_HYBRID_CONFIG.port
  const rawTiered = input.tieredModelIds && typeof input.tieredModelIds === 'object' && !Array.isArray(input.tieredModelIds)
    ? input.tieredModelIds
    : {}
  const rawSwarmRoles = input.swarmRoleModels && typeof input.swarmRoleModels === 'object' && !Array.isArray(input.swarmRoleModels)
    ? input.swarmRoleModels
    : {}
  const rawSwarmClassifier = input.swarmRoleClassifier && typeof input.swarmRoleClassifier === 'object' && !Array.isArray(input.swarmRoleClassifier)
    ? input.swarmRoleClassifier
    : {}
  const rawClassifierTimeout = Number(rawSwarmClassifier.timeoutMs)
  const classifierTimeoutMs = Number.isFinite(rawClassifierTimeout)
    ? Math.min(8000, Math.max(1000, Math.round(rawClassifierTimeout)))
    : DEFAULT_HYBRID_CONFIG.swarmRoleClassifier.timeoutMs
  const swarmSuggestedRefs = Array.isArray(input.swarmSuggestedRefs)
    ? [...new Set(input.swarmSuggestedRefs.map(s => String(s || '').trim()).filter(Boolean))]
    : []
  return {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : DEFAULT_HYBRID_CONFIG.enabled,
    port,
    host: typeof input.host === 'string' && input.host.trim() ? input.host.trim() : DEFAULT_HYBRID_CONFIG.host,
    upstreamUrl: typeof input.upstreamUrl === 'string' && input.upstreamUrl.trim()
      ? input.upstreamUrl.trim().replace(/\/+$/, '')
      : DEFAULT_HYBRID_CONFIG.upstreamUrl,
    agarmorUrl: typeof input.agarmorUrl === 'string' && input.agarmorUrl.trim()
      ? input.agarmorUrl.trim().replace(/\/+$/, '')
      : DEFAULT_HYBRID_CONFIG.agarmorUrl,
    googleUpstreamUrl: typeof input.googleUpstreamUrl === 'string' && input.googleUpstreamUrl.trim()
      ? input.googleUpstreamUrl.trim().replace(/\/+$/, '')
      : DEFAULT_HYBRID_CONFIG.googleUpstreamUrl,
    apiUpstreamUrl: typeof input.apiUpstreamUrl === 'string' && input.apiUpstreamUrl.trim()
      ? input.apiUpstreamUrl.trim().replace(/\/+$/, '')
      : DEFAULT_HYBRID_CONFIG.apiUpstreamUrl,
    exposeToSubagent: input.exposeToSubagent !== undefined
      ? Boolean(input.exposeToSubagent)
      : DEFAULT_HYBRID_CONFIG.exposeToSubagent,
    disableLegacyCdpWhenActive: input.disableLegacyCdpWhenActive !== undefined
      ? Boolean(input.disableLegacyCdpWhenActive)
      : DEFAULT_HYBRID_CONFIG.disableLegacyCdpWhenActive,
    groupDisplayName: typeof input.groupDisplayName === 'string' && input.groupDisplayName.trim()
      ? input.groupDisplayName.trim()
      : DEFAULT_HYBRID_CONFIG.groupDisplayName,
    tieredModelIds: {
      flashLite: typeof rawTiered.flashLite === 'string' ? rawTiered.flashLite.trim() : '',
      flash: typeof rawTiered.flash === 'string' ? rawTiered.flash.trim() : '',
      pro: typeof rawTiered.pro === 'string' ? rawTiered.pro.trim() : '',
    },
    swarmSuggestedRefs,
    defaultSwarmWorkerModel: typeof input.defaultSwarmWorkerModel === 'string'
      ? input.defaultSwarmWorkerModel.trim()
      : '',
    swarmRoleModels: {
      verifier: typeof rawSwarmRoles.verifier === 'string' ? rawSwarmRoles.verifier.trim() : '',
      researcher: typeof rawSwarmRoles.researcher === 'string' ? rawSwarmRoles.researcher.trim() : '',
      monitor: typeof rawSwarmRoles.monitor === 'string' ? rawSwarmRoles.monitor.trim() : '',
      narrator: typeof rawSwarmRoles.narrator === 'string' ? rawSwarmRoles.narrator.trim() : '',
    },
    swarmRoleClassifier: {
      enabled: rawSwarmClassifier.enabled !== undefined
        ? Boolean(rawSwarmClassifier.enabled)
        : DEFAULT_HYBRID_CONFIG.swarmRoleClassifier.enabled,
      model: typeof rawSwarmClassifier.model === 'string' ? rawSwarmClassifier.model.trim() : '',
      timeoutMs: classifierTimeoutMs,
      overrideExplicitModel: rawSwarmClassifier.overrideExplicitModel !== undefined
        ? Boolean(rawSwarmClassifier.overrideExplicitModel)
        : DEFAULT_HYBRID_CONFIG.swarmRoleClassifier.overrideExplicitModel,
    },
    proxyUrl: typeof input.proxyUrl === 'string' ? input.proxyUrl.trim() : '',
  }
}

export function loadHybridConfig(configPath = process.env.AGY_SUPPLIER_HYBRID_CONFIG || DEFAULT_HYBRID_CONFIG_PATH) {
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'))
    return normalizeHybridConfig(parsed)
  } catch {
    return normalizeHybridConfig({})
  }
}

export function saveHybridConfig(patch, configPath = process.env.AGY_SUPPLIER_HYBRID_CONFIG || DEFAULT_HYBRID_CONFIG_PATH) {
  const current = loadHybridConfig(configPath)
  const incoming = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
  const merged = normalizeHybridConfig({
    ...current,
    ...incoming,
    tieredModelIds: {
      ...current.tieredModelIds,
      ...(incoming.tieredModelIds && typeof incoming.tieredModelIds === 'object' ? incoming.tieredModelIds : {}),
    },
    swarmRoleModels: {
      ...current.swarmRoleModels,
      ...(incoming.swarmRoleModels && typeof incoming.swarmRoleModels === 'object' ? incoming.swarmRoleModels : {}),
    },
    swarmRoleClassifier: {
      ...current.swarmRoleClassifier,
      ...(incoming.swarmRoleClassifier && typeof incoming.swarmRoleClassifier === 'object' && !Array.isArray(incoming.swarmRoleClassifier)
        ? incoming.swarmRoleClassifier
        : {}),
    },
  })
  writeJsonAtomic(configPath, merged)
  return merged
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.endsWith('.localhost')
}

function matchesNoProxy(hostname) {
  const raw = process.env.NO_PROXY || process.env.no_proxy || ''
  if (!raw.trim()) return false
  const host = String(hostname || '').toLowerCase()
  for (const part of raw.split(',')) {
    const rule = part.trim().toLowerCase()
    if (!rule) continue
    if (rule === '*') return true
    const cleanRule = rule.replace(/:\d+$/, '')
    if (cleanRule.startsWith('.')) {
      if (host.endsWith(cleanRule) || host === cleanRule.slice(1)) return true
    } else if (host === cleanRule || host.endsWith(`.${cleanRule}`)) {
      return true
    }
  }
  return false
}

export function resolveEffectiveProxyUrl(targetUrl, explicitProxyUrl = '') {
  const urlObj = typeof targetUrl === 'string' ? new URL(targetUrl) : targetUrl
  if (isLoopbackHost(urlObj.hostname) || matchesNoProxy(urlObj.hostname)) return ''
  if (explicitProxyUrl && String(explicitProxyUrl).trim()) return String(explicitProxyUrl).trim()
  if (urlObj.protocol === 'https:') {
    return (
      process.env.HTTPS_PROXY
      || process.env.https_proxy
      || process.env.HTTP_PROXY
      || process.env.http_proxy
      || ''
    ).trim()
  }
  return (process.env.HTTP_PROXY || process.env.http_proxy || '').trim()
}

function proxyAuthHeader(proxyUrlObj) {
  if (!proxyUrlObj.username && !proxyUrlObj.password) return null
  const cred = `${decodeURIComponent(proxyUrlObj.username)}:${decodeURIComponent(proxyUrlObj.password)}`
  return `Basic ${Buffer.from(cred, 'utf8').toString('base64')}`
}

function openConnectTunnel(targetUrlObj, proxyUrlStr, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const proxyUrlObj = new URL(proxyUrlStr)
    const targetPort = Number(targetUrlObj.port) || 443
    const authority = `${targetUrlObj.hostname}:${targetPort}`
    const headers = { host: authority }
    const auth = proxyAuthHeader(proxyUrlObj)
    if (auth) headers['proxy-authorization'] = auth

    const proxyTransport = proxyUrlObj.protocol === 'https:' ? https : http
    const connectReq = proxyTransport.request({
      hostname: proxyUrlObj.hostname,
      port: Number(proxyUrlObj.port) || (proxyUrlObj.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: authority,
      headers,
      timeout: timeoutMs,
    })

    let settled = false
    const fail = err => {
      if (settled) return
      settled = true
      try { connectReq.destroy() } catch {}
      reject(err)
    }

    connectReq.once('connect', (res, socket, head) => {
      if (settled) {
        socket.destroy()
        return
      }
      if (res.statusCode !== 200) {
        socket.destroy()
        fail(new Error(`Proxy CONNECT failed with HTTP ${res.statusCode}`))
        return
      }
      if (head && head.length) socket.unshift(head)
      const tlsSocket = tls.connect({
        socket,
        servername: targetUrlObj.hostname,
      })
      tlsSocket.once('error', err => fail(err))
      tlsSocket.once('secureConnect', () => {
        if (settled) {
          tlsSocket.destroy()
          return
        }
        settled = true
        resolve(tlsSocket)
      })
    })

    connectReq.once('timeout', () => fail(new Error('Proxy CONNECT timed out')))
    connectReq.once('error', fail)
    connectReq.end()
  })
}

async function createUpstreamRequest(targetUrlStr, { method, headers, proxyUrl = '', timeoutMs = 120_000 }) {
  const targetUrlObj = new URL(targetUrlStr)
  const effectiveProxy = resolveEffectiveProxyUrl(targetUrlObj, proxyUrl)
  const cleanHeaders = {}
  for (const [k, v] of Object.entries(headers || {})) {
    const lower = k.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'host') continue
    if (v !== undefined) cleanHeaders[lower] = v
  }
  cleanHeaders.host = targetUrlObj.host

  if (effectiveProxy && targetUrlObj.protocol === 'https:') {
    const tlsSocket = await openConnectTunnel(targetUrlObj, effectiveProxy, Math.min(timeoutMs, 15_000))
    const req = https.request({
      hostname: targetUrlObj.hostname,
      port: Number(targetUrlObj.port) || 443,
      path: `${targetUrlObj.pathname}${targetUrlObj.search}`,
      method,
      headers: cleanHeaders,
      agent: false,
      createConnection: () => tlsSocket,
      timeout: timeoutMs,
    })
    return req
  }

  if (effectiveProxy && targetUrlObj.protocol === 'http:') {
    const proxyUrlObj = new URL(effectiveProxy)
    const auth = proxyAuthHeader(proxyUrlObj)
    if (auth) cleanHeaders['proxy-authorization'] = auth
    const proxyTransport = proxyUrlObj.protocol === 'https:' ? https : http
    return proxyTransport.request({
      hostname: proxyUrlObj.hostname,
      port: Number(proxyUrlObj.port) || (proxyUrlObj.protocol === 'https:' ? 443 : 80),
      path: targetUrlObj.toString(),
      method,
      headers: cleanHeaders,
      timeout: timeoutMs,
    })
  }

  const transport = targetUrlObj.protocol === 'https:' ? https : http
  return transport.request({
    hostname: targetUrlObj.hostname,
    port: Number(targetUrlObj.port) || (targetUrlObj.protocol === 'https:' ? 443 : 80),
    path: `${targetUrlObj.pathname}${targetUrlObj.search}`,
    method,
    headers: cleanHeaders,
    timeout: timeoutMs,
  })
}

function readRequestBody(req, maxBytes = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function decompressBody(buffer, contentEncoding = '') {
  const enc = String(contentEncoding || '').trim().toLowerCase()
  if (!enc || enc === 'identity') return buffer
  if (enc === 'gzip' || enc === 'x-gzip') return gunzipSync(buffer)
  if (enc === 'deflate') return inflateSync(buffer)
  if (enc === 'br') return brotliDecompressSync(buffer)
  return buffer
}

function filterResponseHeaders(rawHeaders, { stripContentLength = false, stripContentEncoding = false } = {}) {
  const out = {}
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    const lower = k.toLowerCase()
    if (HOP_BY_HOP_HEADERS.has(lower)) continue
    if (stripContentLength && lower === 'content-length') continue
    if (stripContentEncoding && lower === 'content-encoding') continue
    if (v !== undefined) out[lower] = v
  }
  return out
}

function isRetryableError(err) {
  if (!err) return false
  if (err.code && RETRYABLE_NET_CODES.has(err.code)) return true
  const msg = String(err.message || '')
  return /socket hang up|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE/i.test(msg)
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function forwardBuffered(targetUrlStr, { method, headers, bodyBuf, proxyUrl = '', retries = 2, timeoutMs = 60_000 }) {
  const reqHeaders = { ...headers }
  // Request uncompressed payloads for endpoints whose JSON we mutate.
  delete reqHeaders['accept-encoding']
  reqHeaders['accept-encoding'] = 'identity'
  if (bodyBuf && bodyBuf.length > 0) {
    reqHeaders['content-length'] = String(bodyBuf.length)
  } else {
    delete reqHeaders['content-length']
  }

  let lastErr = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const result = await new Promise((resolve, reject) => {
        let settled = false
        const finishErr = err => {
          if (settled) return
          settled = true
          reject(err)
        }
        createUpstreamRequest(targetUrlStr, { method, headers: reqHeaders, proxyUrl, timeoutMs })
          .then(upstreamReq => {
            upstreamReq.once('error', finishErr)
            upstreamReq.once('timeout', () => {
              const err = new Error('Upstream request timed out')
              err.code = 'ETIMEDOUT'
              upstreamReq.destroy(err)
            })
            upstreamReq.once('response', upstreamRes => {
              const chunks = []
              upstreamRes.on('data', chunk => chunks.push(chunk))
              upstreamRes.on('error', finishErr)
              upstreamRes.on('end', () => {
                if (settled) return
                settled = true
                resolve({
                  statusCode: upstreamRes.statusCode || 502,
                  headers: upstreamRes.headers || {},
                  body: Buffer.concat(chunks),
                })
              })
            })
            if (bodyBuf && bodyBuf.length > 0) upstreamReq.end(bodyBuf)
            else upstreamReq.end()
          })
          .catch(finishErr)
      })
      return result
    } catch (err) {
      lastErr = err
      if (attempt < retries && isRetryableError(err)) {
        await sleep(150 * (attempt + 1))
        continue
      }
      throw err
    }
  }
  throw lastErr
}

async function pipeForward(req, res, targetUrlStr, bodyBuf, { proxyUrl = '', timeoutMs = 300_000 } = {}) {
  const reqHeaders = { ...req.headers }
  if (bodyBuf !== null && bodyBuf !== undefined) {
    if (bodyBuf.length > 0) reqHeaders['content-length'] = String(bodyBuf.length)
    else delete reqHeaders['content-length']
  }

  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }

    createUpstreamRequest(targetUrlStr, {
      method: req.method || 'GET',
      headers: reqHeaders,
      proxyUrl,
      timeoutMs,
    })
      .then(upstreamReq => {
        let upstreamRes = null
        const abortUpstream = () => {
          if (!res.writableEnded) {
            try { upstreamReq.destroy() } catch {}
            try { upstreamRes?.destroy() } catch {}
          }
        }
        res.once('close', abortUpstream)

        upstreamReq.once('timeout', () => {
          upstreamReq.destroy(new Error('Upstream stream timed out'))
        })

        upstreamReq.once('error', err => {
          res.off('close', abortUpstream)
          if (!res.headersSent) {
            sendCcpaError(res, 502, 'UNAVAILABLE', `Upstream forward error: ${err.message}`)
          } else if (!res.writableEnded) {
            res.end()
          }
          finish()
        })

        upstreamReq.once('response', uRes => {
          upstreamRes = uRes
          const outHeaders = filterResponseHeaders(uRes.headers)
          if (!res.headersSent) {
            res.writeHead(uRes.statusCode || 502, outHeaders)
          }
          uRes.pipe(res)
          uRes.once('end', () => {
            res.off('close', abortUpstream)
            finish()
          })
          uRes.once('error', () => {
            res.off('close', abortUpstream)
            if (!res.writableEnded) res.end()
            finish()
          })
        })

        if (bodyBuf !== null && bodyBuf !== undefined) {
          if (bodyBuf.length > 0) upstreamReq.end(bodyBuf)
          else upstreamReq.end()
        } else {
          req.pipe(upstreamReq)
        }
      })
      .catch(err => {
        if (!res.headersSent) {
          sendCcpaError(res, 502, 'UNAVAILABLE', `Upstream connection failed: ${err.message}`)
        } else if (!res.writableEnded) {
          res.end()
        }
        finish()
      })
  })
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(statusCode, {
    ...extraHeaders,
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
  })
  res.end(body)
}

function sendCcpaError(res, code, status, message) {
  sendJson(res, code, {
    error: {
      code,
      status,
      message: String(message || 'Internal error'),
    },
  })
}

function probeHttpAlive(urlStr, timeoutMs = 500) {
  return new Promise(resolve => {
    let settled = false
    const finish = ok => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    try {
      const u = new URL(urlStr)
      const transport = u.protocol === 'https:' ? https : http
      const req = transport.request(
        {
          hostname: u.hostname,
          port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
          path: `${u.pathname}${u.search}`,
          method: 'GET',
          timeout: timeoutMs,
        },
        res => {
          res.resume()
          finish(res.statusCode === 200)
        },
      )
      req.once('timeout', () => {
        req.destroy()
        finish(false)
      })
      req.once('error', () => finish(false))
      req.end()
    } catch {
      finish(false)
    }
  })
}

function collectUpstreamEnums(modelsObj, excludedKeys = null) {
  const used = new Set()
  if (!modelsObj || typeof modelsObj !== 'object') return used
  for (const [modelId, details] of Object.entries(modelsObj)) {
    if (modelId.startsWith('supplier::') || excludedKeys?.has(modelId)) continue
    if (!details || typeof details !== 'object') continue
    const parsed = parseModelEnumValue(details.model)
    if (parsed !== null) used.add(parsed)
  }
  return used
}

function collectUpstreamModelIds(modelsObj, excludedKeys = null) {
  const used = new Set()
  if (!modelsObj || typeof modelsObj !== 'object') return used
  for (const modelId of Object.keys(modelsObj)) {
    if (modelId.startsWith('supplier::') || excludedKeys?.has(modelId)) continue
    used.add(modelId)
  }
  return used
}

function resolveTieredValue(rawValue, slotRegistry, providers) {
  const val = String(rawValue || '').trim()
  if (!val) return ''
  const byId = slotRegistry.resolveByModelId(val)
  if (byId) return byId.modelId
  const byRef = slotRegistry.resolveByRef(val)
  if (byRef) return byRef.modelId
  const byEnum = slotRegistry.resolveByEnum(val)
  if (byEnum) return byEnum.modelId
  try {
    const found = resolveModelRef(val, providers)
    if (found) {
      const entry = slotRegistry.resolveByRef(`${found.id}::${found.model}`)
      if (entry) return entry.modelId
    }
  } catch {}
  return val
}

const MAX_SUPPLIER_DIAGNOSTICS = 3

function redactDiagPreview(raw, maxLen = 120) {
  const s = String(raw ?? '')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|pk|ghp|gho|glpat|xox[baprs]|AIza)[A-Za-z0-9._-]{8,}/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s
}

function summarizeRawPartForDiag(part) {
  if (!part || typeof part !== 'object') return { keys: [] }
  const out = { keys: Object.keys(part) }
  if (typeof part.text === 'string') {
    out.textLen = part.text.length
    if (part.thought === true) out.thought = true
    out.preview120 = redactDiagPreview(part.text, 120)
  }
  const inlineData = part.inlineData || part.inline_data
  if (inlineData && typeof inlineData === 'object') {
    out.inlineData = {
      mimeType: String(inlineData.mimeType || inlineData.mime_type || ''),
      dataLen: String(inlineData.data || '').length,
    }
  }
  const fc = part.functionCall || part.function_call
  if (fc && typeof fc === 'object') {
    out.functionCall = {
      id: fc.id ? String(fc.id) : '',
      name: fc.name ? String(fc.name) : '',
      argsKeys: fc.args && typeof fc.args === 'object' ? Object.keys(fc.args) : [],
    }
  }
  const fr = part.functionResponse || part.function_response
  if (fr && typeof fr === 'object') {
    const resp = fr.response
    const hasResponse = resp !== undefined && resp !== null
    let serialized = ''
    try {
      serialized = typeof resp === 'string' ? resp : (hasResponse ? JSON.stringify(resp) : '')
    } catch {
      serialized = String(resp)
    }
    const frParts = Array.isArray(fr.parts) ? fr.parts : []
    out.functionResponse = {
      keys: Object.keys(fr),
      id: fr.id ? String(fr.id) : '',
      name: fr.name ? String(fr.name) : '',
      hasResponse,
      responseKeys: hasResponse && typeof resp === 'object' && !Array.isArray(resp) ? Object.keys(resp) : [],
      partsCount: frParts.length,
      ...(frParts.length ? {
        partsSample: frParts.slice(0, 4).map(fp => {
          if (!fp || typeof fp !== 'object') return { keys: [] }
          const fpInline = fp.inlineData || fp.inline_data
          const fpFile = fp.fileData || fp.file_data
          return {
            keys: Object.keys(fp),
            ...(typeof fp.text === 'string' ? { textLen: fp.text.length, preview120: redactDiagPreview(fp.text, 120) } : {}),
            ...(fpInline && typeof fpInline === 'object' ? {
              mimeType: String(fpInline.mimeType || fpInline.mime_type || ''),
              dataLen: String(fpInline.data || '').length,
              displayName: fpInline.displayName || fpInline.display_name || undefined,
            } : {}),
            ...(fpFile && typeof fpFile === 'object' ? {
              fileMimeType: String(fpFile.mimeType || fpFile.mime_type || ''),
              fileUriLen: String(fpFile.fileUri || fpFile.file_uri || '').length,
            } : {}),
          }
        }),
      } : {}),
      serializedLen: serialized.length,
      preview120: redactDiagPreview(serialized, 120),
    }
  }
  return out
}

function summarizeProtocolMessageForDiag(msg) {
  if (!msg || typeof msg !== 'object') return {}
  const contentText = typeof msg.content === 'string'
    ? msg.content
    : (Array.isArray(msg.content) ? JSON.stringify(msg.content) : '')
  const outputText = typeof msg.output === 'string'
    ? msg.output
    : (msg.output !== undefined && msg.output !== null ? JSON.stringify(msg.output) : '')
  const out = {}
  if (msg.type) out.type = String(msg.type)
  if (msg.role) out.role = String(msg.role)
  if (msg.call_id) out.call_id = String(msg.call_id)
  if (msg.tool_call_id) out.tool_call_id = String(msg.tool_call_id)
  if (msg.name) out.name = String(msg.name)
  if (Array.isArray(msg.tool_calls)) {
    out.toolCalls = msg.tool_calls.map(tc => ({ id: tc?.id || '', name: tc?.function?.name || '' }))
  }
  if (msg.type === 'function_call' && typeof msg.arguments === 'string') {
    out.argumentsLen = msg.arguments.length
  }
  if (msg.output !== undefined) {
    out.outputLen = outputText.length
    out.preview120 = redactDiagPreview(outputText, 120)
  } else if (contentText) {
    out.contentLen = contentText.length
    out.preview120 = redactDiagPreview(contentText, 120)
  }
  return out
}

function sliceEdges(list, headCount = 2, tailCount = 10) {
  if (!Array.isArray(list)) return []
  if (list.length <= headCount + tailCount) return list.map((item, idx) => ({ idx, item }))
  return [
    ...list.slice(0, headCount).map((item, idx) => ({ idx, item })),
    ...list.slice(list.length - tailCount).map((item, offset) => ({ idx: list.length - tailCount + offset, item })),
  ]
}

function buildSupplierDiagnosticRecord({ endpoint, requestedModel, entry, target, ccpaBody, codec }) {
  const reqObj = ccpaBody?.request && typeof ccpaBody.request === 'object' ? ccpaBody.request : (ccpaBody || {})
  const rawContents = Array.isArray(reqObj.contents) ? reqObj.contents : []
  const turns = sliceEdges(rawContents, 2, 10).map(({ idx, item }) => {
    const parts = Array.isArray(item?.parts) ? item.parts : []
    return {
      idx,
      role: String(item?.role || ''),
      partsCount: parts.length,
      parts: parts.slice(0, 12).map(summarizeRawPartForDiag),
    }
  })

  let protocolMessages = []
  let protocolMessagesCount = 0
  try {
    const decodeFn = typeof codec?.decodeCcpaGenerateRequest === 'function'
      ? codec.decodeCcpaGenerateRequest
      : defaultDecodeCcpaGenerateRequest
    const formatFn = typeof codec?.formatHistoryForProtocol === 'function'
      ? codec.formatHistoryForProtocol
      : defaultFormatHistoryForProtocol
    const decoded = decodeFn(ccpaBody)
    const encoded = formatFn(decoded, target?.protocol || entry?.provider?.protocol || 'openai')
    if (Array.isArray(encoded)) {
      protocolMessagesCount = encoded.length
      protocolMessages = sliceEdges(encoded, 2, 12).map(({ idx, item }) => ({
        idx,
        ...summarizeProtocolMessageForDiag(item),
      }))
    }
  } catch {}

  return {
    ts: new Date().toISOString(),
    endpoint,
    requestedModel: String(requestedModel || ''),
    resolvedModelId: entry?.modelId || '',
    ref: entry?.ref || '',
    protocol: target?.protocol || entry?.provider?.protocol || '',
    effort: entry?.effort || '',
    contentsCount: rawContents.length,
    turns,
    protocolMessagesCount,
    protocolMessages,
    returnedToolCalls: [],
    finishReason: '',
    usage: null,
    durationMs: 0,
  }
}

function clearConflictingFlagOneofs(flag) {
  for (const key of ['floatValue', 'intValue', 'stringValue', 'int32ListValue', 'stringListValue']) {
    if (key !== 'boolValue' && Object.prototype.hasOwnProperty.call(flag, key)) {
      delete flag[key]
    }
  }
}

function mergeJsonModelListString(rawJson, suggestedIds) {
  const parsed = JSON.parse(rawJson)
  if (Array.isArray(parsed)) {
    for (const id of suggestedIds) {
      if (!parsed.includes(id)) parsed.push(id)
    }
    return JSON.stringify(parsed)
  }
  if (parsed && typeof parsed === 'object') {
    const arrField = Array.isArray(parsed.modelIds)
      ? 'modelIds'
      : Array.isArray(parsed.models)
        ? 'models'
        : null
    if (arrField) {
      for (const id of suggestedIds) {
        if (!parsed[arrField].includes(id)) parsed[arrField].push(id)
      }
      return JSON.stringify(parsed)
    }
  }
  return null
}

function patchExperimentsPayload(resp, { exposeToSubagent, swarmSuggestedRefs, slotRegistry }) {
  if (!resp || typeof resp !== 'object') return resp
  let listKey = null
  if (Array.isArray(resp.flags)) listKey = 'flags'

  if (!listKey && exposeToSubagent) {
    resp.flags = []
    listKey = 'flags'
  }
  if (!listKey) return resp

  const items = resp[listKey]
  const findItem = targetName => items.find(
    it => it && typeof it === 'object' && (it.name === targetName || it.key === targetName || it.id === targetName),
  )

  if (exposeToSubagent) {
    const existing = findItem('enable-subagent-dropdown-models')
    if (existing) {
      clearConflictingFlagOneofs(existing)
      existing.boolValue = true
    } else {
      items.push({
        name: 'enable-subagent-dropdown-models',
        boolValue: true,
      })
    }
  }

  if (Array.isArray(swarmSuggestedRefs) && swarmSuggestedRefs.length > 0) {
    const suggestedIds = []
    for (const refOrId of swarmSuggestedRefs) {
      const entry = slotRegistry.resolveByRef(refOrId) || slotRegistry.resolveByModelId(refOrId)
      if (entry && !suggestedIds.includes(entry.modelId)) {
        suggestedIds.push(entry.modelId)
      }
    }
    if (suggestedIds.length > 0) {
      const swarmFlag = findItem('native-swarm-suggested-models')
      if (swarmFlag) {
        if (
          swarmFlag.stringListValue
          && typeof swarmFlag.stringListValue === 'object'
          && !Array.isArray(swarmFlag.stringListValue)
        ) {
          if (!Array.isArray(swarmFlag.stringListValue.values)) {
            swarmFlag.stringListValue.values = []
          }
          for (const id of suggestedIds) {
            if (!swarmFlag.stringListValue.values.includes(id)) {
              swarmFlag.stringListValue.values.push(id)
            }
          }
        } else if (typeof swarmFlag.stringValue === 'string') {
          try {
            const merged = mergeJsonModelListString(swarmFlag.stringValue, suggestedIds)
            if (merged !== null) swarmFlag.stringValue = merged
          } catch {}
        }
      } else {
        items.push({
          name: 'native-swarm-suggested-models',
          stringListValue: { values: [...suggestedIds] },
        })
      }
    }
  }

  return resp
}

export function createCcpaHybridServer(options = {}) {
  const configPath = options.configPath || process.env.AGY_SUPPLIER_HYBRID_CONFIG || DEFAULT_HYBRID_CONFIG_PATH
  const localStore = options.localStore || defaultLocalConfigPath()
  const sharedStore = options.sharedStore || process.env.AGY_SUPPLIER_SHARED_STORE || DEFAULT_SHARED_STORE
  const healthStorePath = options.healthStorePath || defaultHealthStore()
  const probeTtlMs = Number.isFinite(options.probeTtlMs) ? options.probeTtlMs : 5_000
  const fetchImpl = options.fetchImpl
  const injectedCodec = options.codec || null
  const providersLoader = typeof options.providersLoader === 'function'
    ? options.providersLoader
    : () => loadCatalog({ localStore, sharedStore })
  const shouldWatchFiles = options.watchFiles !== undefined
    ? Boolean(options.watchFiles)
    : typeof options.providersLoader !== 'function'
  const metadataCachePath = options.metadataCachePath
    ?? (process.env.AGY_SUPPLIER_METADATA_CACHE !== undefined
      ? process.env.AGY_SUPPLIER_METADATA_CACHE
      : DEFAULT_METADATA_CACHE_PATH)
  const disableMetadataRefresh = Boolean(options.disableMetadataRefresh)
  const shouldAutoRefreshMetadata = !disableMetadataRefresh && (
    options.enableMetadataRefresh !== undefined
      ? Boolean(options.enableMetadataRefresh)
      : typeof options.providersLoader !== 'function'
  )
  const metadataFetchImpl = typeof options.metadataFetchImpl === 'function' ? options.metadataFetchImpl : undefined
  const metadataSources = options.metadataSources
  const metadataRefreshTimeoutMs = Number.isFinite(options.metadataRefreshTimeoutMs)
    ? options.metadataRefreshTimeoutMs
    : undefined

  const configOverrides = {
    ...(options.config && typeof options.config === 'object' ? options.config : {}),
    ...(options.port !== undefined ? { port: options.port } : {}),
    ...(options.host !== undefined ? { host: options.host } : {}),
    ...(options.upstreamUrl !== undefined ? { upstreamUrl: options.upstreamUrl } : {}),
    ...(options.agarmorUrl !== undefined ? { agarmorUrl: options.agarmorUrl } : {}),
    ...(options.googleUpstreamUrl !== undefined ? { googleUpstreamUrl: options.googleUpstreamUrl } : {}),
    ...(options.apiUpstreamUrl !== undefined ? { apiUpstreamUrl: options.apiUpstreamUrl } : {}),
    ...(options.proxyUrl !== undefined ? { proxyUrl: options.proxyUrl } : {}),
  }

  function computeConfig() {
    const disk = options.configPath ? loadHybridConfig(configPath) : (options.config ? normalizeHybridConfig({}) : loadHybridConfig(configPath))
    return normalizeHybridConfig({
      ...disk,
      ...configOverrides,
      tieredModelIds: {
        ...disk.tieredModelIds,
        ...(configOverrides.tieredModelIds || {}),
      },
      swarmRoleClassifier: {
        ...disk.swarmRoleClassifier,
        ...(configOverrides.swarmRoleClassifier && typeof configOverrides.swarmRoleClassifier === 'object' && !Array.isArray(configOverrides.swarmRoleClassifier)
          ? configOverrides.swarmRoleClassifier
          : {}),
      },
    })
  }

  let cfg = computeConfig()
  const slotRegistry = createSlotRegistry({ storePath: options.slotsPath })
  let currentProviders = []
  let lastUsedUpstreamEnums = new Set()
  let lastUsedUpstreamModelIds = new Set()
  let lastInjectedModelIds = new Set()
  let lastInjectedBaseIds = new Set()
  let lastProbe = { checkedAt: 0, alive: false }
  let upstreamMode = cfg.upstreamUrl === 'auto' ? 'google-direct' : 'custom'
  let activeUpstreamUrl = cfg.upstreamUrl === 'auto' ? cfg.googleUpstreamUrl : cfg.upstreamUrl
  let running = false
  let boundPort = cfg.port
  let startedAt = 0
  let watchers = []
  let watchTimer = null
  let metadataRefreshPromise = null

  function getPublicMetadataStatus() {
    const index = loadCachedCatalogIndex(metadataCachePath)
    if (!index) {
      return {
        cached: false,
        updatedAt: null,
        count: 0,
        stale: true,
      }
    }
    return {
      cached: true,
      updatedAt: index.updatedAt || null,
      count: index.entries && typeof index.entries === 'object' ? Object.keys(index.entries).length : 0,
      stale: isCatalogCacheStale(index),
    }
  }

  function triggerPublicMetadataRefresh({ force = false } = {}) {
    if (disableMetadataRefresh) return null
    if (!force && !isCatalogCacheStale(loadCachedCatalogIndex(metadataCachePath))) {
      return null
    }
    if (metadataRefreshPromise) return metadataRefreshPromise
    metadataRefreshPromise = Promise.resolve()
      .then(() => refreshPublicMetadataCatalog({
        cachePath: metadataCachePath,
        force,
        ...(metadataFetchImpl ? { fetchImpl: metadataFetchImpl } : {}),
        ...(metadataSources ? { sources: metadataSources } : {}),
        ...(metadataRefreshTimeoutMs ? { timeoutMs: metadataRefreshTimeoutMs } : {}),
      }))
      .then(result => {
        if (result?.ok && !result.cached && (result.counts?.total || 0) > 0 && running) {
          try { reloadCatalog() } catch {}
        }
        return result
      })
      .catch(() => null)
      .finally(() => {
        metadataRefreshPromise = null
      })
    return metadataRefreshPromise
  }

  const lastSupplierDiagnostics = []
  const pushSupplierDiagnostic = record => {
    lastSupplierDiagnostics.push(record)
    if (lastSupplierDiagnostics.length > MAX_SUPPLIER_DIAGNOSTICS) {
      lastSupplierDiagnostics.splice(0, lastSupplierDiagnostics.length - MAX_SUPPLIER_DIAGNOSTICS)
    }
  }

  const stats = {
    totalRequests: 0,
    fetchAvailableModelsCalls: 0,
    quotaSummaryCalls: 0,
    listExperimentsCalls: 0,
    supplierStreamRequests: 0,
    supplierStreamSuccess: 0,
    supplierStreamErrors: 0,
    upstreamStreamRequests: 0,
    supplierUnaryRequests: 0,
    supplierUnarySuccess: 0,
    supplierUnaryErrors: 0,
    upstreamUnaryRequests: 0,
    passthroughRequests: 0,
    catalogReloads: 0,
    mutationErrors: 0,
  }
  let lastMutationError = null

  function recordMutationFailure(endpoint, errors = []) {
    const normalized = (Array.isArray(errors) ? errors : [errors]).map(e => String(e || 'unknown error')).filter(Boolean)
    const finalErrors = normalized.length > 0 ? normalized : ['unknown mutation error']
    stats.mutationErrors += 1
    lastMutationError = {
      endpoint: String(endpoint),
      at: new Date().toISOString(),
      errors: finalErrors,
    }
    try {
      console.error(`[ccpa-hybrid] fail-safe passthrough on ${endpoint}: ${finalErrors.join('; ')}`)
    } catch {}
  }

  function sendRawPassthrough(res, upstream) {
    const outHeaders = filterResponseHeaders(upstream.headers, {
      stripContentLength: true,
    })
    outHeaders['content-length'] = String(upstream.body.length)
    res.writeHead(upstream.statusCode, outHeaders)
    res.end(upstream.body)
  }

  async function getCodec() {
    if (injectedCodec) return injectedCodec
    return loadDefaultCodec()
  }

  function syncProvidersCatalog(
    usedEnums = lastUsedUpstreamEnums,
    usedModelIds = lastUsedUpstreamModelIds,
  ) {
    currentProviders = providersLoader() || []
    return slotRegistry.syncCatalog(currentProviders, usedEnums, usedModelIds)
  }

  async function resolveUpstreamBase(pathname) {
    const isInternal = pathname.startsWith('/v1internal')
    if (cfg.upstreamUrl && cfg.upstreamUrl !== 'auto') {
      upstreamMode = 'custom'
      activeUpstreamUrl = cfg.upstreamUrl
      return isInternal ? cfg.upstreamUrl : (options.apiUpstreamUrl ? cfg.apiUpstreamUrl : cfg.upstreamUrl)
    }

    const now = Date.now()
    if (!lastProbe.checkedAt || now - lastProbe.checkedAt >= probeTtlMs) {
      const alive = await probeHttpAlive(`${cfg.agarmorUrl}/__agarmor_alive`, 500)
      lastProbe = { checkedAt: now, alive }
    }

    if (lastProbe.alive) {
      upstreamMode = 'agarmor'
      activeUpstreamUrl = cfg.agarmorUrl
      return cfg.agarmorUrl
    }

    upstreamMode = 'google-direct'
    activeUpstreamUrl = cfg.googleUpstreamUrl
    return isInternal ? cfg.googleUpstreamUrl : cfg.apiUpstreamUrl
  }

  function resolveSupplierEntry(requestedModel) {
    if (!slotRegistry.listEntries().length) {
      syncProvidersCatalog(lastUsedUpstreamEnums)
    }
    if (requestedModel === undefined || requestedModel === null || requestedModel === '') return null
    return (
      slotRegistry.resolveByModelId(requestedModel)
      || slotRegistry.resolveByEnum(requestedModel)
      || slotRegistry.resolveByRef(requestedModel)
      || null
    )
  }

  function resolveTargetForEntry(entry) {
    const target = findModel(entry.ref, currentProviders)
    return {
      ...target,
      ref: entry.ref,
      modelId: entry.modelId,
      baseModelId: entry.baseModelId,
      effort: entry.effort || '',
      enumNum: entry.enumNum,
      enumName: entry.enumName,
      meta: target.meta || entry.meta || {},
    }
  }

  function getStatus() {
    const entries = slotRegistry.listEntries()
    const healthSnapshot = loadHealthStore(healthStorePath)
    return {
      ok: true,
      running,
      port: boundPort,
      host: cfg.host,
      url: `http://${cfg.host}:${boundPort}`,
      pid: process.pid,
      startedAt,
      uptimeMs: startedAt ? Math.max(0, Date.now() - startedAt) : 0,
      upstreamMode,
      activeUpstreamUrl,
      agarmorAlive: lastProbe.alive,
      agarmorUrl: cfg.agarmorUrl,
      googleUpstreamUrl: cfg.googleUpstreamUrl,
      slotCount: entries.length,
      slotRange: [SLOT_MIN, SLOT_MAX],
      entries: entries.map(e => ({
        modelId: e.modelId,
        baseModelId: e.baseModelId,
        ref: e.ref,
        effort: e.effort || '',
        defaultEffort: e.defaultEffort || '',
        enumNum: e.enumNum,
        enumName: e.enumName,
        providerId: e.provider.id,
        providerName: e.provider.name,
        protocol: e.provider.protocol,
        model: e.model,
        coolingDown: isCoolingDown(e.ref, healthStorePath).cooling,
        health: healthSnapshot[e.ref] || null,
      })),
      config: {
        ...cfg,
        tieredModelIds: { ...cfg.tieredModelIds },
        swarmRoleModels: { ...cfg.swarmRoleModels },
        swarmRoleClassifier: { ...cfg.swarmRoleClassifier },
        swarmSuggestedRefs: [...cfg.swarmSuggestedRefs],
      },
      stats: { ...stats },
      lastMutationError: lastMutationError
        ? { endpoint: lastMutationError.endpoint, at: lastMutationError.at, errors: [...lastMutationError.errors] }
        : null,
      publicMetadata: getPublicMetadataStatus(),
      lastSupplierDiagnostics: lastSupplierDiagnostics.map(d => ({ ...d })),
    }
  }

  function reloadCatalog() {
    cfg = computeConfig()
    lastProbe = { checkedAt: 0, alive: false }
    syncProvidersCatalog(lastUsedUpstreamEnums)
    stats.catalogReloads += 1
    return getStatus()
  }

  async function handleFetchAvailableModels(req, res, reqUrl) {
    stats.fetchAvailableModelsCalls += 1
    const bodyBuf = await readRequestBody(req)
    const base = await resolveUpstreamBase(reqUrl.pathname)
    const targetUrl = `${base}${reqUrl.pathname}${reqUrl.search}`
    const upstream = await forwardBuffered(targetUrl, {
      method: req.method || 'POST',
      headers: req.headers,
      bodyBuf,
      proxyUrl: cfg.proxyUrl,
    })

    if (upstream.statusCode < 200 || upstream.statusCode >= 300) {
      res.writeHead(upstream.statusCode, filterResponseHeaders(upstream.headers))
      res.end(upstream.body)
      return
    }

    let parsed
    try {
      const decoded = decompressBody(upstream.body, upstream.headers['content-encoding'])
      parsed = JSON.parse(decoded.toString('utf8'))
    } catch {
      res.writeHead(upstream.statusCode, filterResponseHeaders(upstream.headers))
      res.end(upstream.body)
      return
    }

    let injectedIds = []
    try {
      const prevInjected = new Set([...lastInjectedModelIds, ...lastInjectedBaseIds])
      const isInjectedKey = key => typeof key === 'string' && (key.startsWith('supplier::') || prevInjected.has(key))

      const usedEnums = collectUpstreamEnums(parsed.models, prevInjected)
      const usedModelIds = collectUpstreamModelIds(parsed.models, prevInjected)
      lastUsedUpstreamEnums = usedEnums
      lastUsedUpstreamModelIds = usedModelIds
      const entries = syncProvidersCatalog(usedEnums, usedModelIds)
      const codec = await getCodec()

      if (!parsed.models || typeof parsed.models !== 'object' || Array.isArray(parsed.models)) {
        parsed.models = {}
      }
      for (const key of Object.keys(parsed.models)) {
        if (isInjectedKey(key)) delete parsed.models[key]
      }

      const collidingBaseIds = findCollidingBaseModelIds(entries)
      injectedIds = entries.map(e => e.modelId)
      for (const entry of entries) {
        parsed.models[entry.modelId] = codec.buildSupplierModelDetails(entry, {
          exposeToSubagent: Boolean(cfg.exposeToSubagent),
          disambiguate: Boolean(entry.disambiguate) || collidingBaseIds.has(entry.baseModelId || entry.modelId || entry.ref),
          metadataCachePath,
        })
      }

      const baseGroupedModels = {}
      if (parsed.groupedModels && typeof parsed.groupedModels === 'object' && !Array.isArray(parsed.groupedModels)) {
        for (const [key, val] of Object.entries(parsed.groupedModels)) {
          if (!isInjectedKey(key)) {
            baseGroupedModels[key] = val
          }
        }
      }
      const buildGrouped = typeof codec.buildSupplierGroupedModels === 'function'
        ? codec.buildSupplierGroupedModels
        : defaultBuildSupplierGroupedModels
      const supplierGrouped = buildGrouped(entries, { metadataCachePath })
      parsed.groupedModels = {
        ...baseGroupedModels,
        ...supplierGrouped,
      }

      if (!Array.isArray(parsed.agentModelSorts)) {
        parsed.agentModelSorts = []
      }
      let recommendedSort = parsed.agentModelSorts.find(
        s => s && typeof s === 'object' && String(s.displayName || '').toLowerCase() === 'recommended',
      )
      if (!recommendedSort) {
        recommendedSort = {
          displayName: 'Recommended',
          groups: [{ displayName: '', modelIds: [] }],
        }
        parsed.agentModelSorts.push(recommendedSort)
      }
      if (!Array.isArray(recommendedSort.groups)) {
        recommendedSort.groups = []
      }
      if (recommendedSort.groups.length > 1) {
        recommendedSort.groups = recommendedSort.groups.filter(
          (g, idx) => idx === 0 || !(g && typeof g === 'object' && g.displayName === cfg.groupDisplayName),
        )
      }
      if (recommendedSort.groups.length === 0 || !recommendedSort.groups[0] || typeof recommendedSort.groups[0] !== 'object') {
        recommendedSort.groups[0] = { displayName: '', modelIds: [] }
      }
      if (!Array.isArray(recommendedSort.groups[0].modelIds)) {
        recommendedSort.groups[0].modelIds = []
      }
      const baseModelIds = recommendedSort.groups[0].modelIds.filter(
        id => !isInjectedKey(id),
      )
      const seenModelIds = new Set(baseModelIds)
      const mergedModelIds = [...baseModelIds]
      for (const entry of entries) {
        if (!seenModelIds.has(entry.modelId)) {
          seenModelIds.add(entry.modelId)
          mergedModelIds.push(entry.modelId)
        }
      }
      recommendedSort.groups[0].modelIds = mergedModelIds

      lastInjectedModelIds = new Set(entries.map(e => e.modelId))
      lastInjectedBaseIds = new Set(entries.map(e => e.baseModelId).filter(Boolean))

      const tierCfg = cfg.tieredModelIds || {}
      const hasTierOverride = Boolean(tierCfg.flashLite || tierCfg.flash || tierCfg.pro)
      if (hasTierOverride || parsed.tieredModelIds !== undefined) {
        const resolvedOverrides = hasTierOverride
          ? Object.fromEntries(
              ['flashLite', 'flash', 'pro'].map(tierKey => [
                tierKey,
                resolveTieredValue(tierCfg[tierKey], slotRegistry, currentProviders),
              ]),
            )
          : null
        const nextTiered = sanitizeTieredModelIds(parsed.tieredModelIds, resolvedOverrides)
        if (Object.keys(nextTiered).length > 0) {
          parsed.tieredModelIds = nextTiered
        } else {
          delete parsed.tieredModelIds
        }
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err)
      recordMutationFailure('/v1internal:fetchAvailableModels', [`mutation threw: ${msg}`])
      sendRawPassthrough(res, upstream)
      return
    }

    const validation = validateFetchAvailableModelsMutation(parsed, injectedIds)
    if (!validation.ok) {
      recordMutationFailure('/v1internal:fetchAvailableModels', validation.errors)
      sendRawPassthrough(res, upstream)
      return
    }

    const outHeaders = filterResponseHeaders(upstream.headers, {
      stripContentLength: true,
      stripContentEncoding: true,
    })
    sendJson(res, upstream.statusCode, parsed, outHeaders)
  }

  async function handleRetrieveUserQuotaSummary(req, res, reqUrl) {
    stats.quotaSummaryCalls += 1
    const bodyBuf = await readRequestBody(req)
    const base = await resolveUpstreamBase(reqUrl.pathname)
    const targetUrl = `${base}${reqUrl.pathname}${reqUrl.search}`
    const upstream = await forwardBuffered(targetUrl, {
      method: req.method || 'POST',
      headers: req.headers,
      bodyBuf,
      proxyUrl: cfg.proxyUrl,
    })

    if (upstream.statusCode < 200 || upstream.statusCode >= 300) {
      res.writeHead(upstream.statusCode, filterResponseHeaders(upstream.headers))
      res.end(upstream.body)
      return
    }

    let parsed
    try {
      const decoded = decompressBody(upstream.body, upstream.headers['content-encoding'])
      parsed = JSON.parse(decoded.toString('utf8'))
    } catch {
      res.writeHead(upstream.statusCode, filterResponseHeaders(upstream.headers))
      res.end(upstream.body)
      return
    }

    let injectedIds = []
    try {
      if (!slotRegistry.listEntries().length) {
        syncProvidersCatalog(lastUsedUpstreamEnums)
      }
      if (!parsed.modelAvailabilities || typeof parsed.modelAvailabilities !== 'object' || Array.isArray(parsed.modelAvailabilities)) {
        parsed.modelAvailabilities = {}
      }
      const entries = slotRegistry.listEntries()
      injectedIds = entries.map(e => e.modelId)
      for (const entry of entries) {
        parsed.modelAvailabilities[entry.modelId] = {
          state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL',
          explanation: '',
        }
        if (entry.baseModelId && entry.baseModelId !== entry.modelId) {
          parsed.modelAvailabilities[entry.baseModelId] = {
            state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL',
            explanation: '',
          }
        }
      }
    } catch (err) {
      const msg = err && err.message ? err.message : String(err)
      recordMutationFailure('/v1internal:retrieveUserQuotaSummary', [`mutation threw: ${msg}`])
      sendRawPassthrough(res, upstream)
      return
    }

    const validation = validateQuotaSummaryMutation(parsed, injectedIds)
    if (!validation.ok) {
      recordMutationFailure('/v1internal:retrieveUserQuotaSummary', validation.errors)
      sendRawPassthrough(res, upstream)
      return
    }

    const outHeaders = filterResponseHeaders(upstream.headers, {
      stripContentLength: true,
      stripContentEncoding: true,
    })
    sendJson(res, upstream.statusCode, parsed, outHeaders)
  }

  async function handleListExperiments(req, res, reqUrl) {
    stats.listExperimentsCalls += 1
    const bodyBuf = await readRequestBody(req)
    const base = await resolveUpstreamBase(reqUrl.pathname)
    const targetUrl = `${base}${reqUrl.pathname}${reqUrl.search}`
    const upstream = await forwardBuffered(targetUrl, {
      method: req.method || 'POST',
      headers: req.headers,
      bodyBuf,
      proxyUrl: cfg.proxyUrl,
    })

    if (upstream.statusCode < 200 || upstream.statusCode >= 300) {
      res.writeHead(upstream.statusCode, filterResponseHeaders(upstream.headers))
      res.end(upstream.body)
      return
    }

    let parsed
    try {
      const decoded = decompressBody(upstream.body, upstream.headers['content-encoding'])
      parsed = JSON.parse(decoded.toString('utf8'))
    } catch {
      res.writeHead(upstream.statusCode, filterResponseHeaders(upstream.headers))
      res.end(upstream.body)
      return
    }

    try {
      if (!slotRegistry.listEntries().length) {
        syncProvidersCatalog(lastUsedUpstreamEnums)
      }
      patchExperimentsPayload(parsed, {
        exposeToSubagent: Boolean(cfg.exposeToSubagent),
        swarmSuggestedRefs: cfg.swarmSuggestedRefs,
        slotRegistry,
      })
    } catch (err) {
      const msg = err && err.message ? err.message : String(err)
      recordMutationFailure('/v1internal:listExperiments', [`mutation threw: ${msg}`])
      sendRawPassthrough(res, upstream)
      return
    }

    const validation = validateListExperimentsMutation(parsed)
    if (!validation.ok) {
      recordMutationFailure('/v1internal:listExperiments', validation.errors)
      sendRawPassthrough(res, upstream)
      return
    }

    const outHeaders = filterResponseHeaders(upstream.headers, {
      stripContentLength: true,
      stripContentEncoding: true,
    })
    sendJson(res, upstream.statusCode, parsed, outHeaders)
  }

  async function handleStreamGenerateContent(req, res, reqUrl) {
    const bodyBuf = await readRequestBody(req)
    let body = null
    try {
      body = JSON.parse(bodyBuf.toString('utf8'))
    } catch {}

    const requestedModel = body?.model ?? body?.request?.model
    const entry = resolveSupplierEntry(requestedModel)
    if (!entry) {
      stats.upstreamStreamRequests += 1
      const base = await resolveUpstreamBase(reqUrl.pathname)
      await pipeForward(req, res, `${base}${reqUrl.pathname}${reqUrl.search}`, bodyBuf, {
        proxyUrl: cfg.proxyUrl,
      })
      return
    }

    stats.supplierStreamRequests += 1
    const started = Date.now()
    const ac = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) ac.abort()
    }
    res.once('close', onClose)
    req.once('aborted', onClose)

    const ensureSseHeaders = () => {
      if (!res.headersSent) {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          'x-accel-buffering': 'no',
        })
      }
    }

    let diagRecord = null
    try {
      const target = resolveTargetForEntry(entry)
      const codec = await getCodec()
      diagRecord = buildSupplierDiagnosticRecord({
        endpoint: 'stream',
        requestedModel,
        entry,
        target,
        ccpaBody: body,
        codec,
      })
      pushSupplierDiagnostic(diagRecord)
      const streamResult = await codec.streamCcpaThroughSupplier({
        target,
        ccpaBody: body,
        signal: ac.signal,
        fetchImpl,
        effortOverride: entry.effort || '',
        onChunk: frame => {
          if (ac.signal.aborted || res.writableEnded) return
          ensureSseHeaders()
          res.write(frame)
        },
      })
      if (diagRecord) {
        diagRecord.durationMs = Date.now() - started
        diagRecord.finishReason = String(streamResult?.finishReason || '')
        diagRecord.usage = streamResult?.usage || null
        diagRecord.returnedToolCalls = Array.isArray(streamResult?.toolCalls)
          ? streamResult.toolCalls.map(tc => ({
              id: tc?.id ? String(tc.id) : '',
              name: tc?.name ? String(tc.name) : '',
              argsKeys: tc?.arguments && typeof tc.arguments === 'object' ? Object.keys(tc.arguments) : [],
            }))
          : []
      }
      ensureSseHeaders()
      if (!res.writableEnded) res.end()
      stats.supplierStreamSuccess += 1
      try { recordSuccess(entry.ref, Date.now() - started, healthStorePath) } catch {}
    } catch (err) {
      const message = String(err?.message || err || 'Supplier stream failed')
      if (diagRecord) {
        diagRecord.durationMs = Date.now() - started
        diagRecord.error = redactDiagPreview(message, 200)
      }
      if (!ac.signal.aborted) {
        stats.supplierStreamErrors += 1
        try { recordFailure(entry.ref, message, healthStorePath) } catch {}
      }
      if (!res.headersSent) {
        sendCcpaError(res, 502, 'UNAVAILABLE', message)
      } else if (!res.writableEnded) {
        const errFrame = `data: ${JSON.stringify({ error: { code: 502, status: 'UNAVAILABLE', message } })}\n\n`
        res.write(errFrame)
        res.end()
      }
    } finally {
      res.off('close', onClose)
      req.off('aborted', onClose)
    }
  }

  async function handleGenerateContent(req, res, reqUrl) {
    const bodyBuf = await readRequestBody(req)
    let body = null
    try {
      body = JSON.parse(bodyBuf.toString('utf8'))
    } catch {}

    const requestedModel = body?.model ?? body?.request?.model
    const entry = resolveSupplierEntry(requestedModel)
    if (!entry) {
      stats.upstreamUnaryRequests += 1
      const base = await resolveUpstreamBase(reqUrl.pathname)
      await pipeForward(req, res, `${base}${reqUrl.pathname}${reqUrl.search}`, bodyBuf, {
        proxyUrl: cfg.proxyUrl,
      })
      return
    }

    stats.supplierUnaryRequests += 1
    const started = Date.now()
    const ac = new AbortController()
    const onClose = () => {
      if (!res.writableEnded) ac.abort()
    }
    res.once('close', onClose)
    req.once('aborted', onClose)

    let diagRecord = null
    try {
      const target = resolveTargetForEntry(entry)
      const codec = await getCodec()
      diagRecord = buildSupplierDiagnosticRecord({
        endpoint: 'unary',
        requestedModel,
        entry,
        target,
        ccpaBody: body,
        codec,
      })
      pushSupplierDiagnostic(diagRecord)
      const payload = await codec.completeCcpaThroughSupplier({
        target,
        ccpaBody: body,
        signal: ac.signal,
        fetchImpl,
        effortOverride: entry.effort || '',
      })
      if (diagRecord) {
        diagRecord.durationMs = Date.now() - started
        const parts = payload?.response?.candidates?.[0]?.content?.parts
        diagRecord.finishReason = String(payload?.response?.candidates?.[0]?.finishReason || '')
        diagRecord.usage = payload?.response?.usageMetadata || null
        diagRecord.returnedToolCalls = Array.isArray(parts)
          ? parts
              .filter(p => p?.functionCall?.name)
              .map(p => ({
                id: p.functionCall.id ? String(p.functionCall.id) : '',
                name: String(p.functionCall.name),
                argsKeys: p.functionCall.args && typeof p.functionCall.args === 'object' ? Object.keys(p.functionCall.args) : [],
              }))
          : []
      }
      stats.supplierUnarySuccess += 1
      try { recordSuccess(entry.ref, Date.now() - started, healthStorePath) } catch {}
      if (!res.writableEnded) {
        sendJson(res, 200, payload)
      }
    } catch (err) {
      const message = String(err?.message || err || 'Supplier completion failed')
      if (diagRecord) {
        diagRecord.durationMs = Date.now() - started
        diagRecord.error = redactDiagPreview(message, 200)
      }
      if (!ac.signal.aborted) {
        stats.supplierUnaryErrors += 1
        try { recordFailure(entry.ref, message, healthStorePath) } catch {}
      }
      if (!res.headersSent) {
        sendCcpaError(res, 502, 'UNAVAILABLE', message)
      } else if (!res.writableEnded) {
        res.end()
      }
    } finally {
      res.off('close', onClose)
      req.off('aborted', onClose)
    }
  }

  async function handleRequest(req, res) {
    stats.totalRequests += 1
    const method = (req.method || 'GET').toUpperCase()
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const pathname = reqUrl.pathname

    try {
      // Control routes
      if (method === 'GET' && pathname === '/__supplier_hybrid_alive') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('ok')
        return
      }
      if (method === 'GET' && pathname === '/__supplier_hybrid_status') {
        await resolveUpstreamBase('/v1internal:fetchAvailableModels')
        sendJson(res, 200, getStatus())
        return
      }
      if (method === 'POST' && pathname === '/__supplier_hybrid_reload') {
        reloadCatalog()
        const refreshParam = String(reqUrl.searchParams.get('refreshMetadata') || '').trim().toLowerCase()
        const forceRefreshMetadata = refreshParam === '1' || refreshParam === 'true' || refreshParam === 'yes'
        if (forceRefreshMetadata) {
          void triggerPublicMetadataRefresh({ force: true })
        } else if (shouldAutoRefreshMetadata && isCatalogCacheStale(loadCachedCatalogIndex(metadataCachePath))) {
          void triggerPublicMetadataRefresh({ force: false })
        }
        await resolveUpstreamBase('/v1internal:fetchAvailableModels')
        sendJson(res, 200, getStatus())
        return
      }

      // 5 Native CCPA hybrid handlers
      if (method === 'POST' && pathname === '/v1internal:fetchAvailableModels') {
        await handleFetchAvailableModels(req, res, reqUrl)
        return
      }
      if (method === 'POST' && pathname === '/v1internal:retrieveUserQuotaSummary') {
        await handleRetrieveUserQuotaSummary(req, res, reqUrl)
        return
      }
      if (method === 'POST' && pathname === '/v1internal:listExperiments') {
        await handleListExperiments(req, res, reqUrl)
        return
      }
      if (method === 'POST' && pathname === '/v1internal:streamGenerateContent') {
        await handleStreamGenerateContent(req, res, reqUrl)
        return
      }
      if (method === 'POST' && pathname === '/v1internal:generateContent') {
        await handleGenerateContent(req, res, reqUrl)
        return
      }

      // All other paths -> transparent streaming passthrough
      stats.passthroughRequests += 1
      const base = await resolveUpstreamBase(pathname)
      await pipeForward(req, res, `${base}${pathname}${reqUrl.search}`, null, {
        proxyUrl: cfg.proxyUrl,
      })
    } catch (err) {
      if (!res.headersSent) {
        sendCcpaError(res, 502, 'UNAVAILABLE', err?.message || 'Gateway error')
      } else if (!res.writableEnded) {
        res.end()
      }
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(err => {
      if (!res.headersSent) {
        sendCcpaError(res, 500, 'INTERNAL', err?.message || 'Unhandled gateway error')
      } else if (!res.writableEnded) {
        res.end()
      }
    })
  })

  function setupWatchers() {
    teardownWatchers()
    if (!shouldWatchFiles) return
    const filesToWatch = [sharedStore, localStore, configPath].filter(Boolean)
    const dirMap = new Map()
    for (const filePath of filesToWatch) {
      const dir = dirname(filePath)
      const name = basename(filePath)
      if (!dirMap.has(dir)) dirMap.set(dir, new Set())
      dirMap.get(dir).add(name)
    }

    const scheduleReload = () => {
      if (watchTimer) clearTimeout(watchTimer)
      watchTimer = setTimeout(() => {
        watchTimer = null
        try { reloadCatalog() } catch {}
      }, 200)
      watchTimer.unref?.()
    }

    for (const [dir, names] of dirMap.entries()) {
      if (!existsSync(dir)) continue
      try {
        const w = watch(dir, (_eventType, filename) => {
          if (!filename || names.has(String(filename))) {
            scheduleReload()
          }
        })
        w.on('error', () => {})
        w.unref?.()
        watchers.push(w)
      } catch {}
    }
  }

  function teardownWatchers() {
    if (watchTimer) {
      clearTimeout(watchTimer)
      watchTimer = null
    }
    for (const w of watchers) {
      try { w.close() } catch {}
    }
    watchers = []
  }

  async function start() {
    if (running) {
      return { port: boundPort, host: cfg.host, url: `http://${cfg.host}:${boundPort}` }
    }
    cfg = computeConfig()
    syncProvidersCatalog(lastUsedUpstreamEnums)
    await new Promise((resolve, reject) => {
      const onErr = err => {
        server.off('listening', onListen)
        reject(err)
      }
      const onListen = () => {
        server.off('error', onErr)
        const addr = server.address()
        boundPort = typeof addr === 'object' && addr ? addr.port : cfg.port
        running = true
        startedAt = Date.now()
        resolve()
      }
      server.once('error', onErr)
      server.once('listening', onListen)
      server.listen(cfg.port, cfg.host)
    })
    setupWatchers()
    if (shouldAutoRefreshMetadata) {
      void triggerPublicMetadataRefresh({ force: false })
    }
    return { port: boundPort, host: cfg.host, url: `http://${cfg.host}:${boundPort}` }
  }

  async function stop() {
    teardownWatchers()
    if (!running) return
    running = false
    await new Promise(resolve => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
  }

  return {
    start,
    stop,
    reloadCatalog,
    getStatus,
    slotRegistry,
    server,
    get port() {
      return boundPort
    },
    get url() {
      return `http://${cfg.host}:${boundPort}`
    },
  }
}

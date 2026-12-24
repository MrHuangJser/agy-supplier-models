import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, describe, it } from 'node:test'

const prevHybridMetadataCacheEnv = process.env.AGY_SUPPLIER_METADATA_CACHE
process.env.AGY_SUPPLIER_METADATA_CACHE = join(tmpdir(), `agy-hybrid-no-cache-${process.pid}.json`)

after(() => {
  if (prevHybridMetadataCacheEnv === undefined) delete process.env.AGY_SUPPLIER_METADATA_CACHE
  else process.env.AGY_SUPPLIER_METADATA_CACHE = prevHybridMetadataCacheEnv
})
import {
  createCcpaHybridServer,
  DEFAULT_HYBRID_PORT,
  loadHybridConfig,
  resolveEffectiveProxyUrl,
  saveHybridConfig,
} from '../ccpa_hybrid_server.mjs'
import { loadHealthStore } from '../health.mjs'
import {
  ensureZshrcCloudCodeUrl,
  generateLaunchAgentPlist,
  getZshrcCloudCodeStatus,
  probeHybridServer,
  removeZshrcCloudCodeUrl,
} from '../hybrid_daemon.mjs'
import {
  createSlotRegistry,
  enumForPlaceholderName,
  FORBIDDEN_ENUMS,
  placeholderNameForEnum,
  SLOT_MAX,
  SLOT_MIN,
  SLOT_PREFERRED_MIN,
} from '../slot_registry.mjs'

const cleanups = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()
    try { await fn() } catch {}
  }
})

function makeTmpDir() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-hybrid-test-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function startMockHttpServer(handler) {
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks)
      Promise.resolve(handler(req, res, bodyBuf)).catch(err => {
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: err.message }))
        } else if (!res.writableEnded) {
          res.end()
        }
      })
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  cleanups.push(() => new Promise(resolve => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  }))
  return { server, port, url: `http://127.0.0.1:${port}` }
}

function httpRequest(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr)
    const payload = body === null || body === undefined
      ? null
      : (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
    const reqHeaders = { ...headers }
    if (payload !== null && !reqHeaders['content-type']) {
      reqHeaders['content-type'] = 'application/json'
    }
    const req = http.request(
      {
        hostname: u.hostname,
        port: Number(u.port),
        path: `${u.pathname}${u.search}`,
        method,
        headers: reqHeaders,
      },
      res => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try { json = JSON.parse(text) } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json })
        })
      },
    )
    req.on('error', reject)
    if (payload !== null) req.end(payload)
    else req.end()
  })
}

const SAMPLE_PROVIDERS = [
  {
    id: 'soul',
    name: 'Soul Gateway',
    protocol: 'openai-responses',
    baseUrl: 'https://codes.soulapp-inc.cn/bce/responses',
    apiKey: 'sk-test-soul',
    models: ['deepseek-v4.1-flash-1214', 'qwen-3.5-coder'],
    modelMeta: {
      'deepseek-v4.1-flash-1214': {
        contextWindow: 1000000,
        maxOutputTokens: 250000,
        supportsImages: true,
        displayName: 'DeepSeek V4.1 Flash',
      },
    },
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: 'sk-test-or',
    models: ['kimi-k2.5'],
  },
]

function createMockCodec(overrides = {}) {
  return {
    buildSupplierModelDetails(entry, { exposeToSubagent = true, disambiguate = false } = {}) {
      const base = entry.meta?.displayName || entry.model
      const label = disambiguate ? `${base} (${entry.provider.name})` : base
      const effortSuffix = entry.effort && entry.efforts?.length >= 2 ? ` (${entry.effort})` : ''
      return {
        model: entry.enumName,
        displayName: `${label}${effortSuffix}`,
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        maxTokens: entry.meta?.contextWindow ?? 200000,
        maxOutputTokens: entry.meta?.maxOutputTokens ?? 16384,
        supportsImages: entry.meta?.supportsImages ?? true,
        supportsThinking: entry.effort !== 'off',
        quotaInfo: { remainingFraction: 1.0 },
      }
    },
    async streamCcpaThroughSupplier({ target, ccpaBody, onChunk, effortOverride }) {
      const promptText = ccpaBody?.request?.contents?.[0]?.parts?.[0]?.text || ''
      const effortTag = effortOverride ? `[${effortOverride}] ` : ''
      onChunk(`data: ${JSON.stringify({
        response: {
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'thinking...', thought: true }] } }],
        },
      })}\n\n`)
      onChunk(`data: ${JSON.stringify({
        response: {
          candidates: [{
            index: 0,
            content: { role: 'model', parts: [{ text: `${effortTag}reply from ${target.model}: ${promptText}` }] },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 8, totalTokenCount: 20 },
        },
      })}\n\n`)
      return {
        text: `${effortTag}reply from ${target.model}: ${promptText}`,
        reasoning: 'thinking...',
        toolCalls: [],
        usage: { promptTokens: 12, completionTokens: 8, thoughtsTokens: 2, cachedTokens: 0, totalTokens: 20 },
        finishReason: 'STOP',
      }
    },
    async completeCcpaThroughSupplier({ target, ccpaBody, effortOverride }) {
      const promptText = ccpaBody?.request?.contents?.[0]?.parts?.[0]?.text || ''
      const effortTag = effortOverride ? `[${effortOverride}] ` : ''
      return {
        response: {
          candidates: [{
            index: 0,
            content: { role: 'model', parts: [{ text: `${effortTag}unary ${target.model}: ${promptText}` }] },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4, totalTokenCount: 9 },
          modelVersion: target.model,
        },
      }
    },
    ...overrides,
  }
}

describe('slot_registry', () => {
  it('converts enum numbers and placeholder names symmetrically', () => {
    assert.equal(SLOT_MIN, 2000)
    assert.equal(SLOT_PREFERRED_MIN, 2500)
    assert.equal(SLOT_MAX, 2650)
    assert.equal(placeholderNameForEnum(2000), 'MODEL_PLACEHOLDER_M1000')
    assert.equal(placeholderNameForEnum(2500), 'MODEL_PLACEHOLDER_M1500')
    assert.equal(placeholderNameForEnum(2650), 'MODEL_PLACEHOLDER_M1650')
    assert.equal(placeholderNameForEnum(999), null)
    assert.equal(enumForPlaceholderName('MODEL_PLACEHOLDER_M1000'), 2000)
    assert.equal(enumForPlaceholderName('MODEL_PLACEHOLDER_M1500'), 2500)
    assert.equal(enumForPlaceholderName('MODEL_PLACEHOLDER_M1650'), 2650)
    assert.equal(enumForPlaceholderName('MODEL_GEMINI_2_5_PRO'), null)
  })

  it('expands multi-effort models, avoids upstream collisions & forbidden enums, persists slots, and resolves bare/variant ids', () => {
    const dir = makeTmpDir()
    const storePath = join(dir, 'model-slots.json')

    const providersWithPlain = [
      ...SAMPLE_PROVIDERS,
      {
        id: 'plain',
        name: 'Plain Gateway',
        protocol: 'openai',
        baseUrl: 'https://plain.example.com/v1',
        apiKey: 'sk-plain',
        models: ['gpt-4o', 'no-think-custom'],
        modelMeta: {
          'no-think-custom': { supportsThinking: false },
        },
      },
    ]

    // Pre-populate a colliding slot (2500) and a forbidden enum (1021) in disk file
    writeFileSync(storePath, JSON.stringify({
      version: 1,
      slots: {
        'soul::deepseek-v4.1-flash-1214#max': 2500,
        'plain::gpt-4o': 1021, // forbidden + out of range -> must reallocate
      },
    }), 'utf8')

    const reg1 = createSlotRegistry({ storePath })
    // Upstream already uses 2500 (integer) and MODEL_PLACEHOLDER_M1501 (2501 string)
    const entries1 = reg1.syncCatalog(providersWithPlain, new Set([2500, 'MODEL_PLACEHOLDER_M1501', 0, 326, 1021]))
    // 5 (deepseek) + 5 (qwen-3.5) + 3 (kimi-k2.5) + 1 (gpt-4o) + 1 (no-think-custom) = 15
    assert.equal(entries1.length, 15)

    const seenEnums = new Set()
    for (const entry of entries1) {
      assert.ok(entry.enumNum >= SLOT_MIN && entry.enumNum <= SLOT_MAX)
      assert.ok(!FORBIDDEN_ENUMS.has(entry.enumNum))
      assert.notEqual(entry.enumNum, 2500)
      assert.notEqual(entry.enumNum, 2501)
      assert.equal(seenEnums.has(entry.enumNum), false)
      seenEnums.add(entry.enumNum)
    }

    // Default effort ('max', highest supported) emitted first for deepseek, followed by canonical ascending remainder
    const dsEntries = entries1.filter(e => e.ref === 'soul::deepseek-v4.1-flash-1214')
    assert.deepEqual(dsEntries.map(e => e.effort), ['max', 'minimal', 'low', 'medium', 'high'])
    assert.deepEqual(dsEntries[0].efforts, ['minimal', 'low', 'medium', 'high', 'max'])
    assert.equal(dsEntries[0].defaultEffort, 'max')
    assert.equal(dsEntries[0].modelId, 'deepseek-v4.1-flash-1214-max')
    assert.equal(dsEntries[0].baseModelId, 'deepseek-v4.1-flash-1214')
    assert.equal(dsEntries[0].legacyModelId, 'supplier::soul/deepseek-v4.1-flash-1214-max')
    assert.equal(dsEntries[0].legacyBaseModelId, 'supplier::soul/deepseek-v4.1-flash-1214')
    assert.equal(dsEntries[0].slotKey, 'soul::deepseek-v4.1-flash-1214#max')
    assert.equal(dsEntries[0].enumNum, 2502)
    assert.equal(dsEntries[0].enumName, 'MODEL_PLACEHOLDER_M1502')

    // Kimi K2.5 supports ['low', 'medium', 'high'] -> highest ('high') emitted first
    const kimiEntries = entries1.filter(e => e.ref === 'openrouter::kimi-k2.5')
    assert.deepEqual(kimiEntries.map(e => e.effort), ['high', 'low', 'medium'])
    assert.equal(kimiEntries[0].defaultEffort, 'high')

    // Non-reasoning models remain single plain entries without effort suffix
    const gpt4oEntry = entries1.find(e => e.ref === 'plain::gpt-4o')
    assert.equal(gpt4oEntry.modelId, 'gpt-4o')
    assert.equal(gpt4oEntry.baseModelId, 'gpt-4o')
    assert.equal(gpt4oEntry.legacyModelId, 'supplier::plain/gpt-4o')
    assert.equal(gpt4oEntry.legacyBaseModelId, 'supplier::plain/gpt-4o')
    assert.equal(gpt4oEntry.slotKey, 'plain::gpt-4o')
    assert.equal(gpt4oEntry.effort, '')
    assert.deepEqual(gpt4oEntry.efforts, [])

    const noThinkEntry = entries1.find(e => e.ref === 'plain::no-think-custom')
    assert.equal(noThinkEntry.modelId, 'no-think-custom')
    assert.equal(noThinkEntry.effort, '')
    assert.deepEqual(noThinkEntry.efforts, [])

    // Verify atomic file persistence keyed by slotKey
    const saved = JSON.parse(readFileSync(storePath, 'utf8'))
    assert.equal(saved.version, 1)
    assert.equal(saved.slots['soul::deepseek-v4.1-flash-1214#max'], 2502)
    assert.equal(saved.slots['plain::gpt-4o'], gpt4oEntry.enumNum)

    // Reload registry in fresh instance -> keeps exact persisted slots even if 2500 is now free
    const reg2 = createSlotRegistry({ storePath })
    const entries2 = reg2.syncCatalog(providersWithPlain, new Set())
    assert.equal(entries2[0].enumNum, 2502)
    assert.equal(entries2.find(e => e.ref === 'plain::gpt-4o')?.enumNum, gpt4oEntry.enumNum)

    // Exact clean variant, bare clean baseModelId, legacy supplier:: IDs, ref#effort, and bare ref resolution
    assert.equal(reg2.resolveByModelId('deepseek-v4.1-flash-1214-max')?.enumNum, 2502)
    assert.equal(reg2.resolveByModelId('deepseek-v4.1-flash-1214')?.modelId, 'deepseek-v4.1-flash-1214-max')
    assert.equal(reg2.resolveByModelId('deepseek-v4.1-flash-1214-low')?.effort, 'low')
    assert.equal(reg2.resolveByModelId('supplier::soul/deepseek-v4.1-flash-1214-max')?.enumNum, 2502)
    assert.equal(reg2.resolveByModelId('supplier::soul/deepseek-v4.1-flash-1214')?.modelId, 'deepseek-v4.1-flash-1214-max')
    assert.equal(reg2.resolveByModelId('supplier::soul/deepseek-v4.1-flash-1214-low')?.effort, 'low')
    assert.equal(reg2.resolveByRef('soul::deepseek-v4.1-flash-1214')?.modelId, 'deepseek-v4.1-flash-1214-max')
    assert.equal(reg2.resolveByRef('soul::deepseek-v4.1-flash-1214#low')?.modelId, 'deepseek-v4.1-flash-1214-low')
    assert.equal(reg2.resolveByEnum(2502)?.modelId, 'deepseek-v4.1-flash-1214-max')
    assert.equal(reg2.resolveByEnum(gpt4oEntry.enumName)?.ref, 'plain::gpt-4o')
    assert.equal(reg2.listEntries().length, 15)

    // Explicit meta.defaultEffort override is respected; highest effort applies when omitted (e.g. qwen4 -> xhigh)
    const reg3 = createSlotRegistry({ storePath: join(dir, 'explicit-slots.json') })
    const entries3 = reg3.syncCatalog([
      {
        id: 'soul',
        name: 'Soul',
        protocol: 'openai-responses',
        baseUrl: 'https://soul.example.com/responses',
        apiKey: 'sk',
        models: ['deepseek-v4.1-flash-1214', 'qwen4-35b-a3b'],
        modelMeta: {
          'deepseek-v4.1-flash-1214': {
            reasoningEfforts: ['off', 'low', 'high', 'max'],
            defaultEffort: 'low',
          },
        },
      },
    ])
    const dsCustom = entries3.filter(e => e.ref === 'soul::deepseek-v4.1-flash-1214')
    assert.deepEqual(dsCustom.map(e => e.effort), ['low', 'off', 'high', 'max'])
    assert.equal(dsCustom[0].defaultEffort, 'low')
    assert.equal(reg3.resolveByModelId('deepseek-v4.1-flash-1214')?.modelId, 'deepseek-v4.1-flash-1214-low')

    const qwen4Custom = entries3.filter(e => e.ref === 'soul::qwen4-35b-a3b')
    assert.deepEqual(qwen4Custom.map(e => e.effort), ['xhigh', 'off', 'low', 'high'])
    assert.equal(qwen4Custom[0].defaultEffort, 'xhigh')
    assert.equal(reg3.resolveByModelId('qwen4-35b-a3b')?.modelId, 'qwen4-35b-a3b-xhigh')
  })

  it('disambiguates colliding modelIds with --providerId while keeping slotKeys stable and legacy lookup compatible', () => {
    const dir = makeTmpDir()
    const storePath = join(dir, 'collision-slots.json')
    const reg = createSlotRegistry({ storePath })

    const providers = [
      {
        id: 'prov_a',
        name: 'Provider A',
        protocol: 'openai-responses',
        baseUrl: 'https://a.example.com/responses',
        apiKey: 'sk-a',
        models: ['deepseek-v4.1-flash-1214', 'gpt-4o', 'gemini-3-pro'],
      },
      {
        id: 'prov_b',
        name: 'Provider B',
        protocol: 'openai',
        baseUrl: 'https://b.example.com/v1',
        apiKey: 'sk-b',
        models: ['GPT-4O'], // case-insensitive collision with prov_a gpt-4o
      },
    ]

    // Upstream already owns 'gemini-3-pro-high' -> forces prov_a's gemini-3-pro to disambiguate
    const entries = reg.syncCatalog(providers, new Set(), new Set(['gemini-3-pro-high']))

    const dsHigh = entries.find(e => e.slotKey === 'prov_a::deepseek-v4.1-flash-1214#high')
    assert.equal(dsHigh.baseModelId, 'deepseek-v4.1-flash-1214')
    assert.equal(dsHigh.modelId, 'deepseek-v4.1-flash-1214-high')

    const gptA = entries.find(e => e.slotKey === 'prov_a::gpt-4o')
    const gptB = entries.find(e => e.slotKey === 'prov_b::GPT-4O')
    assert.equal(gptA.baseModelId, 'gpt-4o--prov_a')
    assert.equal(gptA.modelId, 'gpt-4o--prov_a')
    assert.equal(gptB.baseModelId, 'GPT-4O--prov_b')
    assert.equal(gptB.modelId, 'GPT-4O--prov_b')

    const gemHigh = entries.find(e => e.slotKey === 'prov_a::gemini-3-pro#high')
    assert.equal(gemHigh.baseModelId, 'gemini-3-pro--prov_a')
    assert.equal(gemHigh.modelId, 'gemini-3-pro--prov_a-high')
    assert.equal(gemHigh.legacyModelId, 'supplier::prov_a/gemini-3-pro-high')

    // Both clean disambiguated IDs and legacy supplier:: IDs resolve cleanly
    assert.equal(reg.resolveByModelId('gpt-4o--prov_a')?.slotKey, 'prov_a::gpt-4o')
    assert.equal(reg.resolveByModelId('supplier::prov_a/gpt-4o')?.slotKey, 'prov_a::gpt-4o')
    assert.equal(reg.resolveByModelId('gemini-3-pro--prov_a-high')?.slotKey, 'prov_a::gemini-3-pro#high')
    assert.equal(reg.resolveByModelId('supplier::prov_a/gemini-3-pro-high')?.slotKey, 'prov_a::gemini-3-pro#high')
    assert.equal(reg.resolveByModelId('supplier::prov_a/gemini-3-pro')?.slotKey, 'prov_a::gemini-3-pro#high')
  })

  it('allocates 2500..2650 first and spills into 2000..2499 when >151 variants exist', () => {
    const dir = makeTmpDir()
    const storePath = join(dir, 'spill-slots.json')
    const models = Array.from({ length: 160 }, (_, idx) => `gpt-4o-v${idx}`)
    const reg = createSlotRegistry({ storePath })
    const entries = reg.syncCatalog([{
      id: 'bulk',
      name: 'Bulk',
      protocol: 'openai',
      baseUrl: 'https://bulk.example.com/v1',
      apiKey: 'sk',
      models,
      reasoningEfforts: [],
    }])
    assert.equal(entries.length, 160)
    // First 151 entries fill 2500..2650
    assert.equal(entries[0].enumNum, 2500)
    assert.equal(entries[150].enumNum, 2650)
    // 152nd entry spills into 2000 (MODEL_PLACEHOLDER_M1000)
    assert.equal(entries[151].enumNum, 2000)
    assert.equal(entries[151].enumName, 'MODEL_PLACEHOLDER_M1000')
    assert.equal(entries[159].enumNum, 2008)
  })
})

describe('ccpa_hybrid_server', () => {
  it('merges fetchAvailableModels, retrieveUserQuotaSummary, and listExperiments cleanly', async () => {
    const dir = makeTmpDir()
    const mockUpstream = await startMockHttpServer((req, res) => {
      if (req.url === '/v1internal:fetchAvailableModels') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          models: {
            'google::gemini-3-pro': {
              model: 'MODEL_PLACEHOLDER_M1500', // collides with 2500 -> suppliers must avoid M1500
              displayName: 'Gemini 3 Pro',
              modelProvider: 'MODEL_PROVIDER_GOOGLE',
            },
            'google::gemini-2.5-flash': {
              model: 1020,
              displayName: 'Gemini 2.5 Flash',
              modelProvider: 'MODEL_PROVIDER_GOOGLE',
            },
            'supplier::stale/old-model': {
              model: 'MODEL_PLACEHOLDER_M1599',
              displayName: 'Stale Old Model',
            },
          },
          groupedModels: {
            'google::gemini-3-pro': {
              displayName: 'Gemini 3 Pro',
              supportedThinkingLevels: [{ thinkingSuffix: 'high', thinkingDisplayName: 'High' }],
              defaultThinkingSuffix: 'high',
            },
            'supplier::stale/old-model': {
              displayName: 'Stale Old Model',
              supportedThinkingLevels: [],
              defaultThinkingSuffix: '',
            },
          },
          agentModelSorts: [
            {
              displayName: 'Recommended',
              groups: [
                {
                  displayName: '',
                  modelIds: ['google::gemini-3-pro', 'google::gemini-2.5-flash', 'supplier::stale/old-model'],
                },
                {
                  displayName: 'Third-Party Suppliers',
                  modelIds: ['supplier::stale/old-model'],
                },
              ],
            },
          ],
          tieredModelIds: {
            flashLite: ['google::gemini-2.5-flash'],
            flash: ['google::gemini-2.5-flash'],
            pro: ['google::gemini-3-pro'],
          },
        }))
        return
      }
      if (req.url === '/v1internal:retrieveUserQuotaSummary') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          modelAvailabilities: {
            'google::gemini-3-pro': { state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL', explanation: '' },
          },
        }))
        return
      }
      if (req.url === '/v1internal:listExperiments') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          flags: [
            { name: 'enable-subagent-dropdown-models', boolValue: false },
            { name: 'native-swarm-suggested-models', stringValue: JSON.stringify(['google::gemini-3-pro']) },
          ],
        }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: mockUpstream.url,
      slotsPath: join(dir, 'slots.json'),
      healthStorePath: join(dir, 'health.json'),
      configPath: join(dir, 'hybrid-config.json'),
      providersLoader: () => SAMPLE_PROVIDERS,
      codec: createMockCodec(),
      config: {
        exposeToSubagent: true,
        groupDisplayName: 'Third-Party Suppliers',
        tieredModelIds: {
          flash: 'soul::deepseek-v4.1-flash-1214',
        },
        swarmSuggestedRefs: ['openrouter::kimi-k2.5'],
      },
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    // 1. Control routes
    const alive = await httpRequest(`${hybrid.url}/__supplier_hybrid_alive`)
    assert.equal(alive.status, 200)
    assert.equal(alive.text, 'ok')

    const probed = await probeHybridServer(hybrid.port)
    assert.equal(probed.alive, true)
    // 5 (deepseek-v4.1-flash-1214) + 5 (qwen-3.5-coder) + 3 (kimi-k2.5) = 13 thinking-level variants
    assert.equal(probed.status.slotCount, 13)

    // 2. fetchAvailableModels
    const fetched = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      headers: { authorization: 'Bearer oauth-token-123' },
      body: { project: 'proj-1' },
    })
    assert.equal(fetched.status, 200)
    assert.ok(fetched.json.models['google::gemini-3-pro'])
    assert.equal('supplier::stale/old-model' in fetched.json.models, false)
    assert.ok(fetched.json.models['deepseek-v4.1-flash-1214-max'])
    assert.ok(fetched.json.models['deepseek-v4.1-flash-1214-low'])
    // 2500 was claimed by google::gemini-3-pro -> deepseek-max collided with 2500 and reallocated to M1513
    // while all other variants preserved their existing slots without churning.
    const dsMaxDetails = fetched.json.models['deepseek-v4.1-flash-1214-max']
    const dsMinDetails = fetched.json.models['deepseek-v4.1-flash-1214-minimal']
    const qwenMaxDetails = fetched.json.models['qwen-3.5-coder-max']
    const kimiHighDetails = fetched.json.models['kimi-k2.5-high']
    assert.notEqual(dsMaxDetails.model, 'MODEL_PLACEHOLDER_M1500')
    assert.equal(dsMaxDetails.model, 'MODEL_PLACEHOLDER_M1513')
    assert.equal(dsMinDetails.model, 'MODEL_PLACEHOLDER_M1501')
    assert.equal(qwenMaxDetails.model, 'MODEL_PLACEHOLDER_M1505')
    assert.equal(kimiHighDetails.model, 'MODEL_PLACEHOLDER_M1510')
    assert.equal(dsMaxDetails.modelProvider, 'MODEL_PROVIDER_GOOGLE')
    assert.equal(dsMaxDetails.maxTokens, 1000000)

    // groupedModels preserves Google groups, strips stale supplier:: groups, and adds active supplier groups
    assert.ok(fetched.json.groupedModels['google::gemini-3-pro'])
    assert.equal('supplier::stale/old-model' in fetched.json.groupedModels, false)
    assert.deepEqual(fetched.json.groupedModels['deepseek-v4.1-flash-1214'], {
      displayName: 'DeepSeek V4.1 Flash',
      supportedThinkingLevels: [
        { thinkingSuffix: 'minimal', thinkingDisplayName: 'Minimal' },
        { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
        { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
        { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
        { thinkingSuffix: 'max', thinkingDisplayName: 'Max' },
      ],
      defaultThinkingSuffix: 'max',
    })
    assert.deepEqual(fetched.json.groupedModels['kimi-k2.5'], {
      displayName: 'kimi-k2.5',
      supportedThinkingLevels: [
        { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
        { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
        { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
      ],
      defaultThinkingSuffix: 'high',
    })

    const expectedVariantOrder = [
      'deepseek-v4.1-flash-1214-max',
      'deepseek-v4.1-flash-1214-minimal',
      'deepseek-v4.1-flash-1214-low',
      'deepseek-v4.1-flash-1214-medium',
      'deepseek-v4.1-flash-1214-high',
      'qwen-3.5-coder-max',
      'qwen-3.5-coder-off',
      'qwen-3.5-coder-low',
      'qwen-3.5-coder-medium',
      'qwen-3.5-coder-high',
      'kimi-k2.5-high',
      'kimi-k2.5-low',
      'kimi-k2.5-medium',
    ]

    const recommendedSort = fetched.json.agentModelSorts.find(
      s => String(s.displayName || '').toLowerCase() === 'recommended',
    )
    assert.ok(recommendedSort)
    assert.equal(recommendedSort.groups.length, 1)
    assert.deepEqual(recommendedSort.groups[0].modelIds, [
      'google::gemini-3-pro',
      'google::gemini-2.5-flash',
      ...expectedVariantOrder,
    ])

    // Tiered override resolved bare ref to defaultEffort ('max') variant and preserved flashLite & pro
    assert.deepEqual(fetched.json.tieredModelIds.flashLite, ['google::gemini-2.5-flash'])
    assert.deepEqual(fetched.json.tieredModelIds.flash, ['deepseek-v4.1-flash-1214-max'])
    assert.deepEqual(fetched.json.tieredModelIds.pro, ['google::gemini-3-pro'])

    // Calling fetchAvailableModels a second time must keep groups[0] deduplicated without stale groups
    const fetched2 = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      body: { project: 'proj-1' },
    })
    assert.equal(fetched2.status, 200)
    const recommendedSort2 = fetched2.json.agentModelSorts.find(
      s => String(s.displayName || '').toLowerCase() === 'recommended',
    )
    assert.equal(recommendedSort2.groups.length, 1)
    assert.deepEqual(recommendedSort2.groups[0].modelIds, [
      'google::gemini-3-pro',
      'google::gemini-2.5-flash',
      ...expectedVariantOrder,
    ])

    // 3. retrieveUserQuotaSummary injects OPERATIONAL for every variant modelId AND baseModelId
    const quota = await httpRequest(`${hybrid.url}/v1internal:retrieveUserQuotaSummary`, {
      method: 'POST',
      body: {},
    })
    assert.equal(quota.status, 200)
    assert.equal(
      quota.json.modelAvailabilities['google::gemini-3-pro'].state,
      'MODEL_AVAILABILITY_STATE_OPERATIONAL',
    )
    assert.equal(
      quota.json.modelAvailabilities['deepseek-v4.1-flash-1214-high'].state,
      'MODEL_AVAILABILITY_STATE_OPERATIONAL',
    )
    assert.equal(
      quota.json.modelAvailabilities['deepseek-v4.1-flash-1214-low'].state,
      'MODEL_AVAILABILITY_STATE_OPERATIONAL',
    )
    assert.equal(
      quota.json.modelAvailabilities['deepseek-v4.1-flash-1214'].state,
      'MODEL_AVAILABILITY_STATE_OPERATIONAL',
    )
    assert.equal(
      quota.json.modelAvailabilities['kimi-k2.5-high'].state,
      'MODEL_AVAILABILITY_STATE_OPERATIONAL',
    )
    assert.equal(
      quota.json.modelAvailabilities['kimi-k2.5'].state,
      'MODEL_AVAILABILITY_STATE_OPERATIONAL',
    )

    // 4. listExperiments
    const exp = await httpRequest(`${hybrid.url}/v1internal:listExperiments`, {
      method: 'POST',
      body: {},
    })
    assert.equal(exp.status, 200)
    const subagentFlag = exp.json.flags.find(f => f.name === 'enable-subagent-dropdown-models')
    assert.equal(subagentFlag.boolValue, true)
    const swarmFlag = exp.json.flags.find(f => f.name === 'native-swarm-suggested-models')
    assert.deepEqual(JSON.parse(swarmFlag.stringValue), [
      'google::gemini-3-pro',
      'kimi-k2.5-high',
    ])
  })

  it('creates Recommended sort with groups[0].modelIds when upstream agentModelSorts is absent or empty', async () => {
    const dir = makeTmpDir()
    let mode = 'absent'
    const mockUpstream = await startMockHttpServer((req, res) => {
      if (req.url === '/v1internal:fetchAvailableModels') {
        res.writeHead(200, { 'content-type': 'application/json' })
        const payload = {
          models: {
            'google::gemini-3-pro': {
              model: 1020,
              displayName: 'Gemini 3 Pro',
              modelProvider: 'MODEL_PROVIDER_GOOGLE',
            },
          },
          ...(mode === 'empty' ? { agentModelSorts: [] } : {}),
        }
        res.end(JSON.stringify(payload))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: mockUpstream.url,
      slotsPath: join(dir, 'slots.json'),
      healthStorePath: join(dir, 'health.json'),
      configPath: join(dir, 'hybrid-config.json'),
      providersLoader: () => SAMPLE_PROVIDERS,
      codec: createMockCodec(),
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    const expectedSupplierIds = [
      'deepseek-v4.1-flash-1214-max',
      'deepseek-v4.1-flash-1214-minimal',
      'deepseek-v4.1-flash-1214-low',
      'deepseek-v4.1-flash-1214-medium',
      'deepseek-v4.1-flash-1214-high',
      'qwen-3.5-coder-max',
      'qwen-3.5-coder-off',
      'qwen-3.5-coder-low',
      'qwen-3.5-coder-medium',
      'qwen-3.5-coder-high',
      'kimi-k2.5-high',
      'kimi-k2.5-low',
      'kimi-k2.5-medium',
    ]

    // Case 1: agentModelSorts absent
    const resAbsent = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      body: {},
    })
    assert.equal(resAbsent.status, 200)
    assert.equal(resAbsent.json.agentModelSorts.length, 1)
    assert.equal(resAbsent.json.agentModelSorts[0].displayName, 'Recommended')
    assert.equal(resAbsent.json.agentModelSorts[0].groups.length, 1)
    assert.deepEqual(resAbsent.json.agentModelSorts[0].groups[0].modelIds, expectedSupplierIds)

    // Case 2: agentModelSorts empty array
    mode = 'empty'
    const resEmpty = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      body: {},
    })
    assert.equal(resEmpty.status, 200)
    assert.equal(resEmpty.json.agentModelSorts.length, 1)
    assert.equal(resEmpty.json.agentModelSorts[0].displayName, 'Recommended')
    assert.equal(resEmpty.json.agentModelSorts[0].groups.length, 1)
    assert.deepEqual(resEmpty.json.agentModelSorts[0].groups[0].modelIds, expectedSupplierIds)
  })

  it('routes streamGenerateContent and generateContent between Google upstream and supplier codec', async () => {
    const dir = makeTmpDir()
    const healthStorePath = join(dir, 'health.json')
    const seenAuthHeaders = []

    const mockUpstream = await startMockHttpServer((req, res, bodyBuf) => {
      seenAuthHeaders.push({ url: req.url, auth: req.headers.authorization })
      if (req.url === '/v1internal:streamGenerateContent?alt=sse') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'hello from google' }] } }] } })}\n\n`)
        res.end()
        return
      }
      if (req.url === '/v1internal:generateContent') {
        const parsed = JSON.parse(bodyBuf.toString('utf8'))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          response: {
            candidates: [{ content: { role: 'model', parts: [{ text: `google unary ${parsed.model}` }] } }],
          },
        }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ passthrough: req.url }))
    })

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: mockUpstream.url,
      slotsPath: join(dir, 'slots.json'),
      healthStorePath,
      configPath: join(dir, 'hybrid-config.json'),
      providersLoader: () => SAMPLE_PROVIDERS,
      codec: createMockCodec(),
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    // Google model stream -> piped verbatim with Authorization intact
    const googleStream = await httpRequest(`${hybrid.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { authorization: 'Bearer google-oauth-secret' },
      body: {
        model: 'google::gemini-3-pro',
        request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      },
    })
    assert.equal(googleStream.status, 200)
    assert.match(googleStream.headers['content-type'], /text\/event-stream/)
    assert.ok(googleStream.text.includes('hello from google'))
    assert.equal(seenAuthHeaders[0].auth, 'Bearer google-oauth-secret')

    // Supplier model stream -> routed to codec via clean modelId with clean SSE frames and NO [DONE]
    const supplierStream = await httpRequest(`${hybrid.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { authorization: 'Bearer google-oauth-secret' },
      body: {
        model: 'deepseek-v4.1-flash-1214',
        request: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] },
      },
    })
    assert.equal(supplierStream.status, 200)
    assert.match(supplierStream.headers['content-type'], /text\/event-stream/)
    assert.ok(supplierStream.text.includes('thinking...'))
    assert.ok(supplierStream.text.includes('reply from deepseek-v4.1-flash-1214: ping'))
    assert.ok(!supplierStream.text.includes('[DONE]'))
    // Upstream should NOT have received the supplier request
    assert.equal(seenAuthHeaders.length, 1)

    // Legacy supplier:: modelId continues routing cleanly for existing sessions
    const legacySupplierStream = await httpRequest(`${hybrid.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      body: {
        model: 'supplier::soul/deepseek-v4.1-flash-1214-low',
        request: { contents: [{ role: 'user', parts: [{ text: 'legacy-ping' }] }] },
      },
    })
    assert.equal(legacySupplierStream.status, 200)
    assert.ok(legacySupplierStream.text.includes('[low] reply from deepseek-v4.1-flash-1214: legacy-ping'))
    assert.equal(seenAuthHeaders.length, 1)

    // Supplier model unary generateContent (also tested by enum name MODEL_PLACEHOLDER_M1500)
    const supplierUnary = await httpRequest(`${hybrid.url}/v1internal:generateContent`, {
      method: 'POST',
      body: {
        model: 'MODEL_PLACEHOLDER_M1500',
        request: { contents: [{ role: 'user', parts: [{ text: 'unary-ping' }] }] },
      },
    })
    assert.equal(supplierUnary.status, 200)
    assert.equal(
      supplierUnary.json.response.candidates[0].content.parts[0].text,
      '[max] unary deepseek-v4.1-flash-1214: unary-ping',
    )

    // Google model unary generateContent -> forwarded verbatim
    const googleUnary = await httpRequest(`${hybrid.url}/v1internal:generateContent`, {
      method: 'POST',
      headers: { authorization: 'Bearer google-unary-token' },
      body: {
        model: 'google::gemini-2.5-flash',
        request: { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] },
      },
    })
    assert.equal(googleUnary.status, 200)
    assert.equal(
      googleUnary.json.response.candidates[0].content.parts[0].text,
      'google unary google::gemini-2.5-flash',
    )
    assert.equal(seenAuthHeaders[1].auth, 'Bearer google-unary-token')

    // Health store recorded supplier successes
    const health = loadHealthStore(healthStorePath)
    assert.equal(health['soul::deepseek-v4.1-flash-1214']?.status, 'ok')
    assert.equal(health['soul::deepseek-v4.1-flash-1214']?.okCount, 3)
  })

  it('handles supplier errors cleanly before headers and mid-stream', async () => {
    const dir = makeTmpDir()
    const healthStorePath = join(dir, 'health.json')
    let mode = 'pre-header'

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: 'http://127.0.0.1:9',
      slotsPath: join(dir, 'slots.json'),
      healthStorePath,
      configPath: join(dir, 'hybrid-config.json'),
      providersLoader: () => SAMPLE_PROVIDERS,
      codec: createMockCodec({
        async streamCcpaThroughSupplier({ onChunk }) {
          if (mode === 'pre-header') {
            throw new Error('HTTP 429: rate limit exceeded')
          }
          onChunk(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }] } })}\n\n`)
          throw new Error('upstream reset mid-stream')
        },
      }),
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    const preErr = await httpRequest(`${hybrid.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      body: { model: 'supplier::soul/deepseek-v4.1-flash-1214', request: { contents: [] } },
    })
    assert.equal(preErr.status, 502)
    assert.equal(preErr.json.error.status, 'UNAVAILABLE')
    assert.match(preErr.json.error.message, /429/)

    mode = 'mid-stream'
    const midErr = await httpRequest(`${hybrid.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      body: { model: 'supplier::soul/deepseek-v4.1-flash-1214', request: { contents: [] } },
    })
    assert.equal(midErr.status, 200)
    assert.ok(midErr.text.includes('partial'))
    assert.ok(midErr.text.includes('upstream reset mid-stream'))
    assert.ok(!midErr.text.includes('[DONE]'))

    const health = loadHealthStore(healthStorePath)
    assert.equal(health['soul::deepseek-v4.1-flash-1214']?.errorCount, 2)
  })

  it('auto-detects agarmor via /__agarmor_alive and falls back to googleUpstreamUrl when offline', async () => {
    const dir = makeTmpDir()
    let agarmorOnline = true
    const hits = { agarmor: 0, google: 0 }

    const mockAgarmor = await startMockHttpServer((req, res) => {
      if (req.url === '/__agarmor_alive') {
        res.writeHead(agarmorOnline ? 200 : 503)
        res.end(agarmorOnline ? 'ok' : 'down')
        return
      }
      hits.agarmor += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ via: 'agarmor' }))
    })

    const mockGoogle = await startMockHttpServer((req, res) => {
      hits.google += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ via: 'google-direct' }))
    })

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: 'auto',
      agarmorUrl: mockAgarmor.url,
      googleUpstreamUrl: mockGoogle.url,
      apiUpstreamUrl: mockGoogle.url,
      probeTtlMs: 20,
      slotsPath: join(dir, 'slots.json'),
      healthStorePath: join(dir, 'health.json'),
      configPath: join(dir, 'hybrid-config.json'),
      providersLoader: () => SAMPLE_PROVIDERS,
      codec: createMockCodec(),
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    // Status immediately after start (before any proxied request) must detect agarmor
    const initialStatus = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
    assert.equal(initialStatus.status, 200)
    assert.equal(initialStatus.json.upstreamMode, 'agarmor')
    assert.equal(initialStatus.json.agarmorAlive, true)
    assert.equal(initialStatus.json.activeUpstreamUrl, mockAgarmor.url)

    // Reload while agarmor is online must re-probe and still report agarmor
    const reloadedOnline = await httpRequest(`${hybrid.url}/__supplier_hybrid_reload`, { method: 'POST' })
    assert.equal(reloadedOnline.status, 200)
    assert.equal(reloadedOnline.json.upstreamMode, 'agarmor')
    assert.equal(reloadedOnline.json.agarmorAlive, true)

    const r1 = await httpRequest(`${hybrid.url}/v1internal:loadCodeAssist`, {
      method: 'POST',
      body: {},
    })
    assert.equal(r1.status, 200)
    assert.equal(r1.json.via, 'agarmor')
    assert.equal(hybrid.getStatus().upstreamMode, 'agarmor')
    assert.equal(hits.agarmor, 1)

    // Bring agarmor down and trigger reload to bust probe cache -> immediately reflects google-direct
    agarmorOnline = false
    const reloaded = await httpRequest(`${hybrid.url}/__supplier_hybrid_reload`, { method: 'POST' })
    assert.equal(reloaded.status, 200)
    assert.equal(reloaded.json.upstreamMode, 'google-direct')
    assert.equal(reloaded.json.agarmorAlive, false)

    const r2 = await httpRequest(`${hybrid.url}/v1internal:loadCodeAssist`, {
      method: 'POST',
      body: {},
    })
    assert.equal(r2.status, 200)
    assert.equal(r2.json.via, 'google-direct')
    assert.equal(hybrid.getStatus().upstreamMode, 'google-direct')
    assert.equal(hits.google, 1)
  })

  it('persists hybrid config, bypasses proxy for loopback, and manages zshrc/plist helpers', () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const initial = loadHybridConfig(cfgPath)
    assert.equal(initial.port, DEFAULT_HYBRID_PORT)
    assert.equal(initial.upstreamUrl, 'auto')

    const saved = saveHybridConfig({
      exposeToSubagent: false,
      tieredModelIds: { pro: 'soul::deepseek-v4.1-flash-1214' },
    }, cfgPath)
    assert.equal(saved.exposeToSubagent, false)
    assert.equal(saved.tieredModelIds.pro, 'soul::deepseek-v4.1-flash-1214')
    assert.equal(loadHybridConfig(cfgPath).tieredModelIds.pro, 'soul::deepseek-v4.1-flash-1214')

    // Proxy bypass for localhost vs external Google host
    assert.equal(resolveEffectiveProxyUrl('http://127.0.0.1:50100/__agarmor_alive', 'http://127.0.0.1:7890'), '')
    assert.equal(
      resolveEffectiveProxyUrl('https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels', 'http://127.0.0.1:7890'),
      'http://127.0.0.1:7890',
    )

    // LaunchAgent plist generation
    const plist = generateLaunchAgentPlist({ port: 50110, nodePath: '/usr/local/bin/node', scriptPath: '/app/hybrid_daemon.mjs' })
    assert.ok(plist.includes('<string>com.agy.supplier-hybrid-proxy</string>'))
    assert.ok(plist.includes('<string>50110</string>'))
    assert.ok(plist.includes('<key>KeepAlive</key>'))

    // ~/.zshrc CLOUD_CODE_URL helpers (tested on temp file)
    const zshrcPath = join(dir, '.zshrc')
    writeFileSync(zshrcPath, 'export PATH="$HOME/bin:$PATH"\n', 'utf8')
    assert.equal(getZshrcCloudCodeStatus({ zshrcPath }).configured, false)

    ensureZshrcCloudCodeUrl(50110, { zshrcPath })
    const st1 = getZshrcCloudCodeStatus({ zshrcPath, expectedPort: 50110 })
    assert.equal(st1.configured, true)
    assert.equal(st1.managed, true)
    assert.equal(st1.url, 'http://127.0.0.1:50110')
    assert.equal(st1.matchesPort, true)

    // Updating port replaces block idempotently without duplicating markers
    ensureZshrcCloudCodeUrl(50115, { zshrcPath })
    const raw = readFileSync(zshrcPath, 'utf8')
    assert.equal(raw.match(/# >>> agy-supplier-models hybrid gateway >>>/g)?.length, 1)
    assert.equal(getZshrcCloudCodeStatus({ zshrcPath, expectedPort: 50115 }).matchesPort, true)

    removeZshrcCloudCodeUrl({ zshrcPath })
    assert.equal(getZshrcCloudCodeStatus({ zshrcPath }).configured, false)
    assert.ok(readFileSync(zshrcPath, 'utf8').includes('export PATH='))
  })

  it('propagates client abort to supplier codec stream', async () => {
    const dir = makeTmpDir()
    let aborted = false
    let releaseStream = null
    const startedPromise = new Promise(resolve => { releaseStream = resolve })

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: 'http://127.0.0.1:9',
      slotsPath: join(dir, 'slots.json'),
      healthStorePath: join(dir, 'health.json'),
      configPath: join(dir, 'hybrid-config.json'),
      providersLoader: () => SAMPLE_PROVIDERS,
      codec: createMockCodec({
        async streamCcpaThroughSupplier({ signal, onChunk }) {
          onChunk(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'first' }] } }] } })}\n\n`)
          releaseStream()
          await new Promise(resolve => {
            if (signal?.aborted) {
              aborted = true
              resolve()
              return
            }
            signal?.addEventListener('abort', () => {
              aborted = true
              resolve()
            }, { once: true })
          })
          return { text: 'first', reasoning: '', toolCalls: [], usage: null, finishReason: 'STOP' }
        },
      }),
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    const req = http.request({
      hostname: '127.0.0.1',
      port: hybrid.port,
      path: '/v1internal:streamGenerateContent?alt=sse',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
    })
    req.on('error', () => {})
    req.end(JSON.stringify({
      model: 'supplier::soul/deepseek-v4.1-flash-1214',
      request: { contents: [{ role: 'user', parts: [{ text: 'abort me' }] }] },
    }))

    await startedPromise
    await new Promise(r => setTimeout(r, 20))
    req.destroy()
    await new Promise(r => setTimeout(r, 50))
    assert.equal(aborted, true)
  })

  it('end-to-end native thinking levels: groupedModels, non-reasoning plain models, collision disambiguation, and upstream reasoning routing', async () => {
    const dir = makeTmpDir()
    const capturedSupplierRequests = []

    const mockSupplierUpstream = await startMockHttpServer((req, res, bodyBuf) => {
      const parsed = JSON.parse(bodyBuf.toString('utf8'))
      capturedSupplierRequests.push({ url: req.url, body: parsed })
      if (req.url === '/bce/responses') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: `effort=${parsed.reasoning?.effort || 'none'}` })}\n\n`)
        res.end(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } })}\n\n`)
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `effort=${parsed.reasoning_effort || 'none'}` }, finish_reason: 'stop' }] })}\n\n`)
      res.end('data: [DONE]\n\n')
    })

    const mockGoogleUpstream = await startMockHttpServer((req, res) => {
      if (req.url === '/v1internal:fetchAvailableModels') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          models: {
            'google::gemini-3-pro': { model: 1020, displayName: 'Gemini 3 Pro', modelProvider: 'MODEL_PROVIDER_GOOGLE' },
          },
          agentModelSorts: [{ displayName: 'Recommended', groups: [{ displayName: '', modelIds: ['google::gemini-3-pro'] }] }],
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const providers = [
      {
        id: 'soul_bce',
        name: 'Soul BCE',
        protocol: 'openai-responses',
        baseUrl: `${mockSupplierUpstream.url}/bce/responses`,
        apiKey: 'sk-soul',
        models: ['deepseek-v4.1-flash-1214', 'gpt-4o'],
        modelMeta: {
          'deepseek-v4.1-flash-1214': {
            displayName: 'DeepSeek V4.1 Flash 1214',
            contextWindow: 1000000,
          },
        },
      },
      {
        id: 'soul_chat',
        name: 'Soul Chat',
        protocol: 'openai',
        baseUrl: `${mockSupplierUpstream.url}/v1`,
        apiKey: 'sk-chat',
        models: ['qwen4-35b-a3b', 'gpt-4o'],
      },
    ]

    // Use real ccpa_codec.mjs (no mock codec)
    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: mockGoogleUpstream.url,
      slotsPath: join(dir, 'e2e-slots.json'),
      healthStorePath: join(dir, 'e2e-health.json'),
      configPath: join(dir, 'e2e-config.json'),
      providersLoader: () => providers,
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    const fetched = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      body: {},
    })
    assert.equal(fetched.status, 200)

    // Multi-effort models populate groupedModels with highest supported effort as default; plain non-reasoning gpt-4o does NOT
    assert.deepEqual(fetched.json.groupedModels['deepseek-v4.1-flash-1214'], {
      displayName: 'DeepSeek V4.1 Flash 1214',
      supportedThinkingLevels: [
        { thinkingSuffix: 'minimal', thinkingDisplayName: 'Minimal' },
        { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
        { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
        { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
        { thinkingSuffix: 'max', thinkingDisplayName: 'Max' },
      ],
      defaultThinkingSuffix: 'max',
    })
    assert.deepEqual(fetched.json.groupedModels['qwen4-35b-a3b'], {
      displayName: 'qwen4-35b-a3b',
      supportedThinkingLevels: [
        { thinkingSuffix: 'off', thinkingDisplayName: 'Off' },
        { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
        { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
        { thinkingSuffix: 'xhigh', thinkingDisplayName: 'Extra High' },
      ],
      defaultThinkingSuffix: 'xhigh',
    })
    assert.equal('gpt-4o--soul_bce' in fetched.json.groupedModels, false)
    assert.equal('gpt-4o--soul_chat' in fetched.json.groupedModels, false)

    // Recommended group lists the highest-effort variant FIRST among each model's siblings
    const e2eRecommendedIds = fetched.json.agentModelSorts[0].groups[0].modelIds
    assert.equal(e2eRecommendedIds.find(id => id.startsWith('deepseek-v4.1-flash-1214-')), 'deepseek-v4.1-flash-1214-max')
    assert.equal(e2eRecommendedIds.find(id => id.startsWith('qwen4-35b-a3b-')), 'qwen4-35b-a3b-xhigh')

    // Verify dropdown UI fixes & 1M inferred context on real ModelDetails
    const dsHigh = fetched.json.models['deepseek-v4.1-flash-1214-high']
    const qwenOff = fetched.json.models['qwen4-35b-a3b-off']
    const gpt4oSoul = fetched.json.models['gpt-4o--soul_bce']
    const gpt4oChat = fetched.json.models['gpt-4o--soul_chat']
    assert.equal(dsHigh.displayName, 'DeepSeek V4.1 Flash 1214 (High)')
    assert.equal(dsHigh.maxTokens, 1000000)
    assert.equal(dsHigh.maxOutputTokens, 200000)
    assert.equal(Number.isInteger(dsHigh.thinkingLevel), true)
    assert.equal(dsHigh.thinkingLevel, 4)
    assert.equal('tagTitle' in dsHigh, false)
    assert.equal(dsHigh.tagDescription, 'Soul BCE · openai-responses · 1M ctx')
    assert.match(dsHigh.iconDetails.uri, /^data:image\/svg\+xml;base64,/)
    assert.match(dsHigh.iconDetails.darkUri, /^data:image\/svg\+xml;base64,/)
    assert.equal(qwenOff.displayName, 'qwen4-35b-a3b (Off)')
    assert.equal(qwenOff.maxTokens, 1000000)
    assert.equal(qwenOff.maxOutputTokens, 65536)
    assert.equal(qwenOff.tagDescription, 'Soul Chat · openai · 1M ctx')
    assert.equal(qwenOff.supportsThinking, false)
    assert.equal('thinkingLevel' in qwenOff, false)
    // Colliding gpt-4o across two providers is disambiguated both in modelId (--providerId) and displayName
    assert.equal(gpt4oSoul.displayName, 'gpt-4o (Soul BCE)')
    assert.equal(gpt4oChat.displayName, 'gpt-4o (Soul Chat)')

    // Route -low (clean ID) vs -high (legacy supplier:: ID) for deepseek-v4.1-flash-1214
    const lowStream = await httpRequest(`${hybrid.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      body: {
        model: 'deepseek-v4.1-flash-1214-low',
        request: { contents: [{ role: 'user', parts: [{ text: 'test low' }] }] },
      },
    })
    assert.equal(lowStream.status, 200)
    assert.ok(lowStream.text.includes('effort=low'))
    assert.deepEqual(capturedSupplierRequests[0].body.reasoning, { effort: 'low', summary: 'auto' })

    const highStream = await httpRequest(`${hybrid.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      body: {
        model: 'supplier::soul_bce/deepseek-v4.1-flash-1214-high',
        request: { contents: [{ role: 'user', parts: [{ text: 'test high' }] }] },
      },
    })
    assert.equal(highStream.status, 200)
    assert.ok(highStream.text.includes('effort=high'))
    assert.deepEqual(capturedSupplierRequests[1].body.reasoning, { effort: 'high', summary: 'auto' })

    // Route -off vs -xhigh for qwen4-35b-a3b on openai protocol using clean IDs
    const offStream = await httpRequest(`${hybrid.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      body: {
        model: 'qwen4-35b-a3b-off',
        request: { contents: [{ role: 'user', parts: [{ text: 'test off' }] }] },
      },
    })
    assert.equal(offStream.status, 200)
    assert.equal(capturedSupplierRequests[2].body.reasoning_effort, 'off')

    const xhighStream = await httpRequest(`${hybrid.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      body: {
        model: 'qwen4-35b-a3b-xhigh',
        request: { contents: [{ role: 'user', parts: [{ text: 'test xhigh' }] }] },
      },
    })
    assert.equal(xhighStream.status, 200)
    assert.equal(capturedSupplierRequests[3].body.reasoning_effort, 'xhigh')

    // Verify lastSupplierDiagnostics ring buffer (capped at last 3 requests) on /__supplier_hybrid_status
    const statusAfter = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
    assert.equal(statusAfter.status, 200)
    assert.equal(Array.isArray(statusAfter.json.lastSupplierDiagnostics), true)
    assert.equal(statusAfter.json.lastSupplierDiagnostics.length, 3)
    assert.equal(statusAfter.json.lastSupplierDiagnostics[2].requestedModel, 'qwen4-35b-a3b-xhigh')
    assert.equal(statusAfter.json.lastSupplierDiagnostics[2].protocol, 'openai')
    assert.equal(statusAfter.json.lastSupplierDiagnostics[2].protocolMessagesCount, 1)
  })

  it('records redacted lastSupplierDiagnostics with functionResponse and encoded function_call_output without leaking secrets', async () => {
    const dir = makeTmpDir()
    const capturedBodies = []
    const mockSupplierUpstream = await startMockHttpServer((req, res, bodyBuf) => {
      capturedBodies.push(JSON.parse(bodyBuf.toString('utf8')))
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Observed tool output OK' })}\n\n`)
      res.end(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } } })}\n\n`)
    })

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: 'http://127.0.0.1:9',
      slotsPath: join(dir, 'diag-slots.json'),
      healthStorePath: join(dir, 'diag-health.json'),
      configPath: join(dir, 'diag-config.json'),
      providersLoader: () => [{
        id: 'soul_bce',
        name: 'Soul BCE',
        protocol: 'openai-responses',
        baseUrl: `${mockSupplierUpstream.url}/bce/responses`,
        apiKey: 'sk-super-secret-live-key-9999',
        models: ['deepseek-v4.1-flash-1214'],
      }],
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    const res = await httpRequest(`${hybrid.url}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      body: {
        model: 'deepseek-v4.1-flash-1214-low',
        request: {
          contents: [
            { role: 'user', parts: [{ text: 'Run echo with Bearer secret_token_1234567890' }] },
            { role: 'model', parts: [{ functionCall: { id: 'call_live_1', name: 'run_command', args: { CommandLine: 'echo ok' } } }] },
            { role: 'model', parts: [{ functionResponse: { id: 'call_live_1', name: 'run_command', response: { output: 'SECRET sk-live-secret-token-abcdef1234 and ok' } } }] },
          ],
        },
      },
    })
    assert.equal(res.status, 200)
    assert.ok(res.text.includes('Observed tool output OK'))

    // Verify upstream actually received function_call_output for the role="model" functionResponse
    assert.equal(capturedBodies.length, 1)
    assert.equal(capturedBodies[0].input.length, 3)
    assert.equal(capturedBodies[0].input[1].type, 'function_call')
    assert.equal(capturedBodies[0].input[2].type, 'function_call_output')
    assert.equal(capturedBodies[0].input[2].call_id, 'call_live_1')

    // Verify diagnostics captured both raw turn and encoded function_call_output, with secrets redacted
    const st = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
    assert.equal(st.status, 200)
    const rawJson = JSON.stringify(st.json.lastSupplierDiagnostics)
    assert.equal(rawJson.includes('sk-super-secret-live-key-9999'), false)
    assert.equal(rawJson.includes('sk-live-secret-token-abcdef1234'), false)
    assert.equal(rawJson.includes('secret_token_1234567890'), false)
    assert.equal(rawJson.includes('[REDACTED]'), true)

    const diag = st.json.lastSupplierDiagnostics[0]
    assert.equal(diag.turns[2].role, 'model')
    assert.equal(diag.turns[2].parts[0].functionResponse.id, 'call_live_1')
    assert.equal(diag.protocolMessagesCount, 3)
    assert.equal(diag.protocolMessages[2].type, 'function_call_output')
    assert.equal(diag.protocolMessages[2].call_id, 'call_live_1')
    assert.ok(diag.protocolMessages[2].outputLen > 10)
  })

  it('refreshes public metadata catalog in background on start and reload?refreshMetadata=1 and exposes status summary', async () => {
    const dir = makeTmpDir()
    const metadataCachePath = join(dir, 'public-model-catalog-cache.json')
    let fetchHits = 0
    const mockMetadataFetch = async () => {
      fetchHits += 1
      return new Response(JSON.stringify({
        anthropic: {
          id: 'anthropic',
          models: {
            'claude-opus-4.6': {
              id: 'claude-opus-4.6',
              canonical_model_id: 'anthropic/claude-opus-4.6',
              reasoning: true,
              reasoning_options: [{ type: 'effort', values: ['none', 'low', 'medium', 'high', 'max'], default: 'medium' }],
              modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
              limit: { context: 1000000, output: 128000 },
            },
          },
        },
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const mockUpstream = await startMockHttpServer((req, res) => {
      if (req.url === '/v1internal:fetchAvailableModels') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ models: {}, agentModelSorts: [] }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: mockUpstream.url,
      slotsPath: join(dir, 'meta-slots.json'),
      healthStorePath: join(dir, 'meta-health.json'),
      configPath: join(dir, 'meta-config.json'),
      metadataCachePath,
      enableMetadataRefresh: true,
      metadataFetchImpl: mockMetadataFetch,
      metadataSources: { modelsDev: 'https://models.dev/api.json', openRouter: '', litellm: '' },
      providersLoader: () => [{
        id: 'anth',
        name: 'Anthropic',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-anth',
        models: ['claude-opus-4-6'],
      }],
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    // Wait briefly for non-blocking background refresh to populate cache and trigger reloadCatalog
    for (let i = 0; i < 30; i++) {
      if (hybrid.getStatus().publicMetadata.cached) break
      await new Promise(r => setTimeout(r, 20))
    }

    const st = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
    assert.equal(st.status, 200)
    assert.equal(st.json.publicMetadata.cached, true)
    assert.equal(st.json.publicMetadata.stale, false)
    assert.ok(st.json.publicMetadata.count >= 1)
    assert.ok(typeof st.json.publicMetadata.updatedAt === 'string')
    assert.equal(fetchHits, 1)
    assert.ok(st.json.stats.catalogReloads >= 1)

    // fetchAvailableModels reflects public metadata (1M context, 128k output, PDF support),
    // while keeping highest effort ('max') as default instead of downgrading to public cache's 'medium'
    const fetched = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      body: {},
    })
    assert.equal(fetched.status, 200)
    const variantKey = Object.keys(fetched.json.models).find(k => k.startsWith('claude-opus-4-6'))
    assert.ok(variantKey)
    assert.equal(fetched.json.models[variantKey].maxTokens, 1000000)
    assert.equal(fetched.json.models[variantKey].maxOutputTokens, 128000)
    assert.equal(fetched.json.models[variantKey].supportedMimeTypes['application/pdf'], true)
    assert.equal(fetched.json.groupedModels['claude-opus-4-6'].defaultThinkingSuffix, 'max')
    assert.equal(fetched.json.agentModelSorts[0].groups[0].modelIds[0], 'claude-opus-4-6-max')

    // Regular reload when cache is fresh does NOT refetch; ?refreshMetadata=1 forces a background refetch
    await httpRequest(`${hybrid.url}/__supplier_hybrid_reload`, { method: 'POST' })
    await new Promise(r => setTimeout(r, 30))
    assert.equal(fetchHits, 1)

    await httpRequest(`${hybrid.url}/__supplier_hybrid_reload?refreshMetadata=1`, { method: 'POST' })
    for (let i = 0; i < 30; i++) {
      if (fetchHits >= 2) break
      await new Promise(r => setTimeout(r, 20))
    }
    assert.equal(fetchHits, 2)
  })

  it('normalizes, clamps, merges, and persists swarmRoleEffort and swarmQuotaFallback', () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const defaults = loadHybridConfig(cfgPath)
    assert.deepEqual(defaults.swarmRoleEffort, {
      worker: { mode: 'auto', minEffort: '', maxEffort: '' },
      verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
      researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
      monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
      narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
    })
    assert.deepEqual(defaults.swarmQuotaFallback, {
      enabled: true,
      softThreshold: 0.35,
      softAction: 'downshift_effort',
      hardEnabled: true,
      threshold: 0.2,
      fallbackModel: '',
      fallbackChain: [],
      respectRoleEffort: true,
      roleFallbacks: {},
    })

    // Inverted min > max clamps maxEffort = minEffort; invalid mode/effort fallback cleanly; threshold clamps 0..0.95
    const saved = saveHybridConfig({
      swarmRoleEffort: {
        worker: { mode: 'auto', minEffort: 'high', maxEffort: 'low' },
        verifier: { mode: 'bogus', minEffort: 'invalid', maxEffort: 'xhigh' },
        monitor: { mode: 'auto', minEffort: 'minimal', maxEffort: 'medium' },
      },
      swarmQuotaFallback: {
        enabled: false,
        threshold: 1.5,
        fallbackModel: '  soul::deepseek-v4.1-flash-1214  ',
        respectRoleEffort: false,
      },
    }, cfgPath)
    assert.deepEqual(saved.swarmRoleEffort.worker, { mode: 'auto', minEffort: 'high', maxEffort: 'high' })
    assert.deepEqual(saved.swarmRoleEffort.verifier, { mode: 'auto', minEffort: '', maxEffort: 'xhigh' })
    assert.deepEqual(saved.swarmRoleEffort.monitor, { mode: 'auto', minEffort: 'minimal', maxEffort: 'medium' })
    assert.deepEqual(saved.swarmRoleEffort.narrator, { mode: 'fixed', minEffort: '', maxEffort: '' })
    assert.deepEqual(saved.swarmQuotaFallback, {
      enabled: false,
      softThreshold: 0.95,
      softAction: 'downshift_effort',
      hardEnabled: true,
      threshold: 0.95,
      fallbackModel: 'soul::deepseek-v4.1-flash-1214',
      fallbackChain: [],
      respectRoleEffort: false,
      roleFallbacks: {},
    })

    // Partial merge preserves untouched role keys and clamps negative threshold to 0
    const merged = saveHybridConfig({
      swarmRoleEffort: {
        worker: { maxEffort: 'max' },
      },
      swarmQuotaFallback: {
        threshold: -0.5,
      },
    }, cfgPath)
    assert.deepEqual(merged.swarmRoleEffort.worker, { mode: 'auto', minEffort: 'high', maxEffort: 'max' })
    assert.deepEqual(merged.swarmRoleEffort.monitor, { mode: 'auto', minEffort: 'minimal', maxEffort: 'medium' })
    assert.equal(merged.swarmQuotaFallback.threshold, 0)
    assert.equal(merged.swarmQuotaFallback.fallbackModel, 'soul::deepseek-v4.1-flash-1214')
    assert.equal(merged.swarmQuotaFallback.enabled, false)
    assert.deepEqual(loadHybridConfig(cfgPath).swarmRoleEffort, merged.swarmRoleEffort)
    assert.deepEqual(loadHybridConfig(cfgPath).swarmQuotaFallback, merged.swarmQuotaFallback)
  })

  it('persists native-quota-cache.json from fetchAvailableModels and retrieveUserQuotaSummary and exposes nativeQuota on status', async () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const nativeCachePath = join(dir, 'native-quota-cache.json')
    const futureReset = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString()
    const pastReset = new Date(Date.now() - 60 * 60 * 1000).toISOString()

    saveHybridConfig({
      swarmQuotaFallback: {
        enabled: true,
        threshold: 0.2,
        fallbackModel: 'soul::deepseek-v4.1-flash-1214',
        respectRoleEffort: true,
      },
    }, cfgPath)

    const mockUpstream = await startMockHttpServer((req, res) => {
      if (req.url === '/v1internal:fetchAvailableModels') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          models: {
            'gemini-4-neon-high': {
              model: 1030,
              displayName: 'Gemini 4 Neon High',
              quotaInfo: { remainingFraction: 0.12, resetTime: futureReset },
            },
            'gemini-4-carbon-high': {
              model: 1031,
              displayName: 'Gemini 4 Carbon High',
              quotaInfo: { remainingFraction: 0.85, resetTime: futureReset },
            },
            'gemini-4-helium-high': {
              model: 1032,
              displayName: 'Gemini 4 Helium High',
              quotaInfo: { remainingFraction: 0.05, resetTime: pastReset },
            },
            'supplier::stale/ignored': {
              model: 'MODEL_PLACEHOLDER_M1599',
              displayName: 'Stale',
              quotaInfo: { remainingFraction: 0.01, resetTime: futureReset },
            },
          },
          groupedModels: {
            'gemini-4-neon': {
              displayName: 'Gemini 4 Neon',
              supportedThinkingLevels: [
                { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
                { thinkingSuffix: 'medium', thinkingDisplayName: 'Medium' },
                { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
                { thinkingSuffix: 'xhigh', thinkingDisplayName: 'Extra High' },
              ],
              defaultThinkingSuffix: 'high',
            },
          },
        }))
        return
      }
      if (req.url === '/v1internal:retrieveUserQuotaSummary') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          modelAvailabilities: {
            'gemini-4-neon-high': { state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL', explanation: '' },
            'gemini-4-carbon-high': { state: 'MODEL_AVAILABILITY_STATE_CONGESTED', explanation: 'congested' },
          },
          buckets: [
            { modelId: 'gemini-4-neon-high', remainingFraction: 0.15, resetTime: futureReset },
          ],
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: mockUpstream.url,
      slotsPath: join(dir, 'slots.json'),
      healthStorePath: join(dir, 'health.json'),
      configPath: cfgPath,
      providersLoader: () => SAMPLE_PROVIDERS,
      codec: createMockCodec(),
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    const fetched = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, { method: 'POST', body: {} })
    assert.equal(fetched.status, 200)

    const cacheAfterFetch = JSON.parse(readFileSync(nativeCachePath, 'utf8'))
    assert.equal(cacheAfterFetch.models['gemini-4-neon-high'].remainingFraction, 0.12)
    assert.equal(cacheAfterFetch.models['gemini-4-neon-high'].resetTime, futureReset)
    assert.equal(cacheAfterFetch.models['gemini-4-neon-high'].disabled, false)
    assert.deepEqual(cacheAfterFetch.groupedModels['gemini-4-neon'], {
      displayName: 'Gemini 4 Neon',
      supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh'],
      defaultThinkingSuffix: 'high',
    })
    // Third-party and stale supplier:: models must NEVER leak into native-quota-cache.json
    assert.equal('supplier::stale/ignored' in cacheAfterFetch.models, false)
    assert.equal('deepseek-v4.1-flash-1214-max' in cacheAfterFetch.models, false)

    const quotaRes = await httpRequest(`${hybrid.url}/v1internal:retrieveUserQuotaSummary`, { method: 'POST', body: {} })
    assert.equal(quotaRes.status, 200)
    assert.equal(quotaRes.json.modelAvailabilities['deepseek-v4.1-flash-1214-max'].state, 'MODEL_AVAILABILITY_STATE_OPERATIONAL')

    const cacheAfterSummary = JSON.parse(readFileSync(nativeCachePath, 'utf8'))
    assert.equal(cacheAfterSummary.models['gemini-4-neon-high'].available, true)
    assert.equal(cacheAfterSummary.models['gemini-4-neon-high'].remainingFraction, 0.15)
    assert.equal(cacheAfterSummary.models['gemini-4-carbon-high'].available, false)
    assert.equal('deepseek-v4.1-flash-1214-max' in cacheAfterSummary.models, false)

    const st = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
    assert.equal(st.status, 200)
    assert.equal(st.json.stats.mutationErrors, 0)
    assert.equal(st.json.config.swarmQuotaFallback.threshold, 0.2)
    assert.equal(st.json.config.swarmRoleEffort.worker.mode, 'auto')
    assert.equal(st.json.nativeQuota.modelCount, 3)
    assert.ok(typeof st.json.nativeQuota.updatedAt === 'string')
    const lowIds = st.json.nativeQuota.lowQuotaModels.map(m => m.modelId)
    // neon (0.15 <= 0.2) and carbon (available: false) are included; helium (expired resetTime) is excluded
    assert.deepEqual(lowIds.sort(), ['gemini-4-carbon-high', 'gemini-4-neon-high'])
    assert.equal(st.json.nativeQuota.stale, false)
    assert.ok(Array.isArray(st.json.nativeQuota.models))
    assert.ok(Array.isArray(st.json.nativeQuota.buckets))
    assert.ok(st.json.nativeQuota.byModelId && typeof st.json.nativeQuota.byModelId === 'object')
    assert.equal(st.json.nativeQuota.byModelId['gemini-4-neon-high'].displayName, 'Gemini 4 Neon High')
    assert.equal(st.json.nativeQuota.byModelId['gemini-4-carbon-high'].state, 'MODEL_AVAILABILITY_STATE_CONGESTED')
  })

  it('normalizes, clamps, merges, and persists swarmCustomRoles, swarmRoleEscalation, and upgraded swarmQuotaFallback', async () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const defaults = loadHybridConfig(cfgPath)
    assert.deepEqual(defaults.swarmCustomRoles, [])
    assert.deepEqual(defaults.swarmRoleEscalation, {
      worker: { lowModel: '', highModel: '', maxModel: '' },
      verifier: { lowModel: '', highModel: '', maxModel: '' },
      researcher: { lowModel: '', highModel: '', maxModel: '' },
      monitor: { lowModel: '', highModel: '', maxModel: '' },
      narrator: { lowModel: '', highModel: '', maxModel: '' },
    })

    const saved = saveHybridConfig({
      swarmCustomRoles: [
        { id: 'worker', label: 'Reserved Built-in' }, // rejected: reserved
        { id: 'all', label: 'Reserved All' }, // rejected: reserved
        { id: 'coordinator', label: 'Reserved Coord' }, // rejected: reserved
        { id: 'Bad Slug!', label: 'Invalid' }, // rejected: bad slug
        {
          id: '  Sec-Audit  ',
          label: '  Security Auditor  '.padEnd(60, 'X'),
          description: '  Audits auth & crypto  ',
          keywords: ['security', 'auth', 'SECURITY', '', 'cve', ...Array.from({ length: 30 }, (_, i) => `kw${i}`)],
          model: '  gemini-4-neon-high  ',
          effort: { mode: 'auto', minEffort: 'high', maxEffort: 'low' },
          escalation: { lowModel: '  gemini-4-hydrogen-low  ', highModel: '', maxModel: '  claude-opus-4-6-high  ' },
          fallbackModel: '  soul::deepseek-v4.1-flash-1214  ',
        },
        { id: 'sec-audit', label: 'Duplicate' }, // rejected: duplicate
        { id: 'docs_writer', label: '' }, // label falls back to id
      ],
      swarmRoleEscalation: {
        worker: { lowModel: ' gemini-4-hydrogen-low ', highModel: ' gemini-4-neon-high ', maxModel: ' claude-opus-4-6-high ' },
        researcher: { maxModel: ' gemini-4-neon-xhigh ' },
      },
      swarmQuotaFallback: {
        enabled: true,
        softThreshold: 0.15, // < threshold 0.3 -> clamps to 0.3
        softAction: 'use_low_model',
        threshold: 0.3,
        fallbackModel: 'soul::deepseek-v4.1-flash-1214',
        fallbackChain: [' m1 ', 'm2', 'm1', '', 'm3', 'm4', 'm5', 'm6', 'm7'],
        respectRoleEffort: true,
      },
    }, cfgPath)

    assert.equal(saved.swarmCustomRoles.length, 2)
    assert.equal(saved.swarmCustomRoles[0].id, 'sec-audit')
    assert.equal(saved.swarmCustomRoles[0].label.length, 40)
    assert.equal(saved.swarmCustomRoles[0].description, 'Audits auth & crypto')
    assert.equal(saved.swarmCustomRoles[0].keywords.length, 24)
    assert.equal(saved.swarmCustomRoles[0].keywords[0], 'security')
    assert.equal(saved.swarmCustomRoles[0].model, 'gemini-4-neon-high')
    assert.deepEqual(saved.swarmCustomRoles[0].effort, { mode: 'auto', minEffort: 'high', maxEffort: 'high' })
    assert.deepEqual(saved.swarmCustomRoles[0].escalation, {
      lowModel: 'gemini-4-hydrogen-low',
      highModel: '',
      maxModel: 'claude-opus-4-6-high',
    })
    assert.equal(saved.swarmCustomRoles[0].fallbackModel, 'soul::deepseek-v4.1-flash-1214')
    assert.equal(saved.swarmCustomRoles[1].label, 'docs_writer')

    assert.deepEqual(saved.swarmRoleEscalation.worker, {
      lowModel: 'gemini-4-hydrogen-low',
      highModel: 'gemini-4-neon-high',
      maxModel: 'claude-opus-4-6-high',
    })
    assert.deepEqual(saved.swarmRoleEscalation.researcher, {
      lowModel: '',
      highModel: '',
      maxModel: 'gemini-4-neon-xhigh',
    })
    assert.deepEqual(saved.swarmQuotaFallback, {
      enabled: true,
      softThreshold: 0.3,
      softAction: 'use_low_model',
      hardEnabled: true,
      threshold: 0.3,
      fallbackModel: 'soul::deepseek-v4.1-flash-1214',
      fallbackChain: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6'],
      respectRoleEffort: true,
      roleFallbacks: {},
    })

    // softThreshold: 0 disables soft stage; invalid softAction falls back; partial escalation merge preserves untouched roles
    const merged = saveHybridConfig({
      swarmRoleEscalation: { verifier: { highModel: 'gemini-4-carbon-high' } },
      swarmQuotaFallback: { softThreshold: 0, softAction: 'invalid_action' },
    }, cfgPath)
    assert.equal(merged.swarmQuotaFallback.softThreshold, 0)
    assert.equal(merged.swarmQuotaFallback.softAction, 'downshift_effort')
    assert.equal(merged.swarmRoleEscalation.worker.maxModel, 'claude-opus-4-6-high')
    assert.equal(merged.swarmRoleEscalation.verifier.highModel, 'gemini-4-carbon-high')

    // Exposed via /__supplier_hybrid_status config snapshot
    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: 'http://127.0.0.1:9',
      slotsPath: join(dir, 'slots.json'),
      healthStorePath: join(dir, 'health.json'),
      configPath: cfgPath,
      providersLoader: () => SAMPLE_PROVIDERS,
      codec: createMockCodec(),
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())
    const st = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
    assert.equal(st.status, 200)
    assert.equal(st.json.config.swarmCustomRoles.length, 2)
    assert.equal(st.json.config.swarmRoleEscalation.verifier.highModel, 'gemini-4-carbon-high')
    assert.equal(st.json.config.swarmQuotaFallback.fallbackChain.length, 6)
  })

  it('captures RetrieveUserQuotaSummaryResponse groups/buckets and exposes grouped models[] and byModelId in nativeQuota', async () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const futureSoon = new Date(Date.now() + 30 * 60 * 1000).toISOString()
    const futureLater = new Date(Date.now() + 4 * 60 * 60 * 1000).toISOString()
    const pastReset = new Date(Date.now() - 10 * 60 * 1000).toISOString()

    const mockUpstream = await startMockHttpServer((req, res) => {
      if (req.url === '/v1internal:fetchAvailableModels') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          models: {
            'gemini-4-neon-low': {
              model: 1030,
              displayName: 'Gemini Neon (Low)',
              quotaInfo: { remainingFraction: 0.6, resetTime: futureLater },
              disabled: false,
            },
            'gemini-4-neon-high': {
              model: 1031,
              displayName: 'Gemini Neon (High)',
              quotaInfo: { remainingFraction: 0.28, resetTime: futureSoon },
              disabled: false,
            },
            'gemini-4-neon-xhigh': {
              model: 1032,
              displayName: 'Gemini Neon (Extra High)',
              quotaInfo: { remainingFraction: 0.05, resetTime: futureSoon },
              disabled: true, // disabled variant should not drag down active remainingFraction
            },
            'gemini-4-helium-high': {
              model: 1033,
              displayName: 'Gemini Helium (High)',
              quotaInfo: { remainingFraction: 0.02, resetTime: pastReset },
              disabled: false,
            },
          },
          groupedModels: {
            'gemini-4-neon': {
              displayName: 'Gemini Neon',
              supportedThinkingLevels: [
                { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
                { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
                { thinkingSuffix: 'xhigh', thinkingDisplayName: 'Extra High' },
              ],
              defaultThinkingSuffix: 'high',
            },
          },
        }))
        return
      }
      if (req.url === '/v1internal:retrieveUserQuotaSummary') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          modelAvailabilities: {
            'gemini-4-neon-low': { state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL', explanation: '' },
            'gemini-4-neon-high': { state: 'MODEL_AVAILABILITY_STATE_HIGH_TRAFFIC', explanation: 'busy' },
            'gemini-4-neon-xhigh': { state: 'MODEL_AVAILABILITY_STATE_CONGESTED', explanation: 'very busy' },
          },
          groups: [
            {
              displayName: 'Gemini Pro Pool',
              buckets: [
                { bucketId: 'b-5h', displayName: '5h Window', window: '5h', remainingFraction: 0.3, remainingAmount: 15, resetTime: futureSoon },
                { bucketId: 'b-5h', displayName: '5h Window', window: '5h', remainingFraction: 0.3, resetTime: futureSoon }, // duplicate
                { bucketId: 'b-day', displayName: 'Daily', window: '24h', remainingFraction: 0.0, resetTime: pastReset }, // expired, still returned with resetPassed: true
              ],
            },
          ],
          buckets: [
            { bucketId: 'b-top', modelId: 'gemini-4-helium-high', displayName: 'Helium Bucket', remainingFraction: 0.45, resetTime: futureLater },
          ],
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: mockUpstream.url,
      slotsPath: join(dir, 'slots.json'),
      healthStorePath: join(dir, 'health.json'),
      configPath: cfgPath,
      providersLoader: () => SAMPLE_PROVIDERS,
      codec: createMockCodec(),
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, { method: 'POST', body: {} })
    await httpRequest(`${hybrid.url}/v1internal:retrieveUserQuotaSummary`, { method: 'POST', body: {} })

    const st = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
    const nq = st.json.nativeQuota
    assert.equal(nq.stale, false)
    assert.equal(nq.modelCount, 4)

    // Deduplicated buckets from groups[] + top-level buckets[], preserving expired buckets with resetPassed: true
    assert.equal(nq.buckets.length, 3)
    const b5h = nq.buckets.find(b => b.bucketId === 'b-5h')
    assert.equal(b5h.groupName, 'Gemini Pro Pool')
    assert.equal(b5h.window, '5h')
    assert.equal(b5h.remainingFraction, 0.3)
    assert.equal(b5h.remainingAmount, 15)
    assert.equal(b5h.resetPassed, false)

    const bDay = nq.buckets.find(b => b.bucketId === 'b-day')
    assert.equal(bDay.resetPassed, true)

    const bTop = nq.buckets.find(b => b.bucketId === 'b-top')
    assert.equal(bTop.displayName, 'Helium Bucket')
    assert.equal(bTop.resetPassed, false)

    // Grouped models[] excludes injected supplier models and aggregates correctly
    assert.equal(nq.models.length, 2)
    const neon = nq.models.find(m => m.baseModelId === 'gemini-4-neon')
    assert.equal(neon.displayName, 'Gemini Neon')
    assert.deepEqual(neon.modelIds, ['gemini-4-neon-high', 'gemini-4-neon-low', 'gemini-4-neon-xhigh'])
    assert.deepEqual(neon.supportedEfforts, ['low', 'high', 'xhigh'])
    assert.equal(neon.remainingFraction, 0.28) // lowest among non-disabled variants
    assert.equal(neon.resetTime, futureSoon)
    assert.equal(neon.resetPassed, false)
    assert.equal(neon.available, false)
    assert.equal(neon.state, 'MODEL_AVAILABILITY_STATE_CONGESTED') // worst state
    assert.equal(neon.disabled, false)

    const helium = nq.models.find(m => m.baseModelId === 'gemini-4-helium')
    assert.equal(helium.displayName, 'Gemini Helium') // stripped '(High)' suffix
    assert.equal(helium.remainingFraction, 0.3) // reconciled with active Gemini Pro Pool b-5h (0.3 < 0.45)
    assert.equal(helium.resetPassed, false)

    // byModelId lookup
    assert.equal(nq.byModelId['gemini-4-neon-high'].displayName, 'Gemini Neon (High)')
    assert.equal(nq.byModelId['gemini-4-neon-high'].remainingFraction, 0.28)
    assert.equal(nq.byModelId['gemini-4-neon-high'].state, 'MODEL_AVAILABILITY_STATE_HIGH_TRAFFIC')
    assert.equal(nq.byModelId['deepseek-v4.1-flash-1214-max'], undefined)
  })

  it('reconciles dual-window pool buckets (gemini/3p weekly + 5h) with model quotas and exposes groups[]', async () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const future2d = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString()
    const future3h = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString()
    const future4d = new Date(Date.now() + 4 * 24 * 60 * 60 * 1000).toISOString()
    const pastReset = new Date(Date.now() - 60 * 60 * 1000).toISOString()
    let expiredMode = false

    const mockUpstream = await startMockHttpServer((req, res) => {
      if (req.url === '/v1internal:fetchAvailableModels') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          models: {
            'gemini-4-neon-high': {
              model: 1040,
              displayName: 'Gemini Neon (High)',
              modelProvider: 'MODEL_PROVIDER_GOOGLE',
              quotaInfo: { remainingFraction: 0.9445, resetTime: future3h },
              disabled: false,
            },
            'claude-opus-5-5-high': {
              model: 1041,
              displayName: 'Claude Opus 5.5 (High)',
              modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
              quotaInfo: { remainingFraction: 1, resetTime: future3h },
              disabled: false,
            },
            'claude-sonnet-5-5-high': {
              model: 1042,
              displayName: 'Claude Sonnet 5.5 (High)',
              modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
              quotaInfo: { remainingFraction: 1, resetTime: future3h },
              disabled: false,
            },
          },
          agentModelSorts: [
            {
              displayName: 'Recommended',
              groups: [{ modelIds: ['gemini-4-neon-high', 'claude-opus-5-5-high', 'claude-sonnet-5-5-high'] }],
            },
          ],
        }))
        return
      }
      if (req.url === '/v1internal:retrieveUserQuotaSummary') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          groups: [
            {
              displayName: 'Claude and GPT models',
              buckets: [
                { bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, resetTime: '', disabled: true },
                { bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0, resetTime: expiredMode ? pastReset : future4d, disabled: false },
              ],
            },
            {
              displayName: 'Gemini Models',
              buckets: [
                { bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.9445, resetTime: future3h, disabled: false },
                { bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.1137, resetTime: future2d, disabled: false },
              ],
            },
          ],
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: mockUpstream.url,
      slotsPath: join(dir, 'slots.json'),
      healthStorePath: join(dir, 'health.json'),
      configPath: cfgPath,
      providersLoader: () => SAMPLE_PROVIDERS,
      codec: createMockCodec(),
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, { method: 'POST', body: {} })
    await httpRequest(`${hybrid.url}/v1internal:retrieveUserQuotaSummary`, { method: 'POST', body: {} })

    const st = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
    const nq = st.json.nativeQuota

    // groups[] ordered gemini first, 3p second; buckets ordered weekly before 5h
    assert.equal(nq.groups.length, 2)
    assert.equal(nq.groups[0].pool, 'gemini')
    assert.equal(nq.groups[0].groupName, 'Gemini Models')
    assert.equal(nq.groups[0].effectiveRemaining, 0.1137)
    assert.deepEqual(nq.groups[0].buckets.map(b => b.bucketId), ['gemini-weekly', 'gemini-5h'])
    assert.deepEqual(nq.groups[0].modelNames, ['Gemini Neon'])

    assert.equal(nq.groups[1].pool, '3p')
    assert.equal(nq.groups[1].groupName, 'Claude and GPT models')
    assert.equal(nq.groups[1].effectiveRemaining, 0)
    assert.deepEqual(nq.groups[1].buckets.map(b => b.bucketId), ['3p-weekly', '3p-5h'])
    assert.deepEqual(nq.groups[1].modelNames, ['Claude Opus 5.5', 'Claude Sonnet 5.5'])

    // Models & byModelId reconciled against active pool buckets
    assert.equal(nq.byModelId['claude-opus-5-5-high'].remainingFraction, 0)
    assert.equal(nq.byModelId['claude-opus-5-5-high'].bindingWindow, 'weekly')
    assert.equal(nq.byModelId['claude-opus-5-5-high'].pool, '3p')
    assert.equal(nq.byModelId['claude-opus-5-5-high'].resetTime, future4d)
    assert.equal(nq.byModelId['gemini-4-neon-high'].remainingFraction, 0.1137)
    assert.equal(nq.byModelId['gemini-4-neon-high'].bindingWindow, 'weekly')

    const claudeOpus = nq.models.find(m => m.baseModelId === 'claude-opus-5-5')
    assert.equal(claudeOpus.remainingFraction, 0)
    assert.equal(claudeOpus.bindingWindow, 'weekly')

    const lowIds = nq.lowQuotaModels.map(m => m.modelId)
    assert.ok(lowIds.includes('claude-opus-5-5-high'))
    assert.ok(lowIds.includes('claude-sonnet-5-5-high'))
    assert.ok(lowIds.includes('gemini-4-neon-high'))

    // Expired 0% weekly bucket must NOT falsely lock Claude
    expiredMode = true
    await httpRequest(`${hybrid.url}/v1internal:retrieveUserQuotaSummary`, { method: 'POST', body: {} })
    const stExpired = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
    assert.equal(stExpired.json.nativeQuota.byModelId['claude-opus-5-5-high'].remainingFraction, 1)
    assert.ok(!stExpired.json.nativeQuota.lowQuotaModels.some(m => m.modelId === 'claude-opus-5-5-high'))
  })

  it('persists hardEnabled and reports no low-quota models while the hard stage is off', async () => {
    const resetTime = new Date(Date.now() + 24 * 3600_000).toISOString()
    for (const [patch, expectedLow] of [
      [{}, ['claude-opus-5-5-high', 'gemini-4-neon-high']],
      [{ threshold: 0 }, ['claude-opus-5-5-high']],
      [{ hardEnabled: false, threshold: 0.3, softThreshold: 0.25 }, []],
      [{ enabled: false }, []],
    ]) {
      const dir = makeTmpDir()
      const cfgPath = join(dir, 'hybrid-config.json')
      saveHybridConfig({ swarmQuotaFallback: patch }, cfgPath)
      // A later unrelated save must not switch the stage back on or clamp the soft threshold
      saveHybridConfig({ swarmQuotaFallback: { respectRoleEffort: false } }, cfgPath)
      const saved = loadHybridConfig(cfgPath).swarmQuotaFallback
      assert.equal(saved.hardEnabled, patch.hardEnabled ?? true)
      assert.equal(saved.softThreshold, patch.softThreshold ?? 0.35)

      writeFileSync(join(dir, 'native-quota-cache.json'), JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        models: {
          'claude-opus-5-5-high': { remainingFraction: 0, resetTime, available: true },
          'gemini-4-neon-high': { remainingFraction: 0.09, resetTime, available: true },
        },
      }))
      const hybrid = createCcpaHybridServer({
        port: 0,
        upstreamUrl: 'http://127.0.0.1:9',
        slotsPath: join(dir, 'slots.json'),
        healthStorePath: join(dir, 'health.json'),
        configPath: cfgPath,
        providersLoader: () => SAMPLE_PROVIDERS,
        codec: createMockCodec(),
      })
      await hybrid.start()
      cleanups.push(() => hybrid.stop())
      const { json } = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
      assert.equal(json.config.swarmQuotaFallback.hardEnabled, patch.hardEnabled ?? true)
      assert.equal(json.nativeQuota.modelCount, 2)
      assert.deepEqual(json.nativeQuota.lowQuotaModels.map(m => m.modelId), expectedLow, JSON.stringify(patch))
    }
  })
})

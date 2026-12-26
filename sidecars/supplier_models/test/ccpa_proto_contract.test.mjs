import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, afterEach, describe, it } from 'node:test'

const __dirname = dirname(fileURLToPath(import.meta.url))

const prevHybridMetadataCacheEnv = process.env.AGY_SUPPLIER_METADATA_CACHE
process.env.AGY_SUPPLIER_METADATA_CACHE = join(tmpdir(), `agy-proto-contract-nocache-${process.pid}.json`)

after(() => {
  if (prevHybridMetadataCacheEnv === undefined) delete process.env.AGY_SUPPLIER_METADATA_CACHE
  else process.env.AGY_SUPPLIER_METADATA_CACHE = prevHybridMetadataCacheEnv
})

import { buildSupplierGroupedModels, buildSupplierModelDetails } from '../ccpa_codec.mjs'
import { createCcpaHybridServer } from '../ccpa_hybrid_server.mjs'
import {
  FORBIDDEN_MODEL_ENUMS,
  sanitizeTieredModelIds,
  validateFetchAvailableModelsMutation,
  validateListExperimentsMutation,
  validateQuotaSummaryMutation,
} from '../ccpa_proto_guard.mjs'

const SCHEMA = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'ccpa_v1internal_schema.json'), 'utf8'),
)

const cleanups = []

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()
    try { await fn() } catch {}
  }
})

function makeTmpDir() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-proto-contract-'))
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

// ---------------------------------------------------------------------------
// Strict recursive protojson schema validator driven by language_server FDPs
// ---------------------------------------------------------------------------

function resolveMessageName(name) {
  return SCHEMA.messageAliases?.[name] || name
}

function assertScalarMatchesKind(value, kind, path, extra = {}) {
  switch (kind) {
    case 'string':
      assert.equal(typeof value, 'string', `${path}: expected string, got ${typeof value}`)
      break
    case 'bool':
      assert.equal(typeof value, 'boolean', `${path}: expected bool, got ${typeof value}`)
      break
    case 'int32':
      assert.equal(typeof value, 'number', `${path}: expected int32 number, got ${typeof value}`)
      assert.ok(Number.isInteger(value), `${path}: expected int32 integer, got ${value}`)
      assert.ok(value >= -2147483648 && value <= 2147483647, `${path}: int32 out of range (${value})`)
      break
    case 'uint32':
      assert.equal(typeof value, 'number', `${path}: expected uint32 number, got ${typeof value}`)
      assert.ok(Number.isInteger(value), `${path}: expected uint32 integer, got ${value}`)
      assert.ok(value >= 0 && value <= 4294967295, `${path}: uint32 out of range (${value})`)
      break
    case 'int64':
    case 'uint64':
      if (typeof value === 'number') {
        assert.ok(Number.isInteger(value), `${path}: expected integer for ${kind}, got ${value}`)
      } else {
        assert.match(String(value), /^-?\d+$/, `${path}: expected integer string for ${kind}`)
      }
      break
    case 'float':
    case 'double':
      assert.equal(typeof value, 'number', `${path}: expected ${kind} number, got ${typeof value}`)
      assert.ok(Number.isFinite(value), `${path}: expected finite ${kind}, got ${value}`)
      break
    case 'enum': {
      if (extra.messageType === 'Model') {
        const forbiddenNums = new Set(extra.forbiddenEnums || [0, 326, 1021])
        const isValidModel = (val) => {
          if (typeof val === 'number') {
            return Number.isInteger(val) && val >= 1 && val <= 9999 && !forbiddenNums.has(val)
          }
          if (typeof val !== 'string') return false
          const trimmed = val.trim()
          if (/^\d+$/.test(trimmed)) {
            const n = Number(trimmed)
            return n >= 1 && n <= 9999 && !forbiddenNums.has(n)
          }
          const m = trimmed.match(/^MODEL_PLACEHOLDER_M(\d+)$/)
          if (m) {
            const n = 1000 + Number(m[1])
            return n >= 1000 && n <= 2650 && !forbiddenNums.has(n)
          }
          if (extra.enumValues && Object.prototype.hasOwnProperty.call(extra.enumValues, trimmed)) {
            const n = extra.enumValues[trimmed]
            return !forbiddenNums.has(n)
          }
          return /^MODEL_[A-Z0-9_]+$/.test(trimmed)
        }
        assert.ok(
          isValidModel(value),
          `${path}: invalid/forbidden Model enum ${JSON.stringify(value)}`,
        )
        break
      }
      if (extra.enumValues) {
        const valid = (typeof value === 'string' && value in extra.enumValues)
          || (typeof value === 'number' && Number.isInteger(value))
        assert.ok(valid, `${path}: invalid ${extra.messageType || 'enum'} value ${JSON.stringify(value)}`)
        break
      }
      const validFallback = typeof value === 'string' || typeof value === 'number'
      assert.ok(validFallback, `${path}: invalid enum value ${JSON.stringify(value)}`)
      break
    }
    default:
      break
  }
}

function assertMessageMatchesSchema(obj, messageName, path = messageName, depth = 0) {
  assert.ok(depth < 20, `${path}: recursion depth exceeded`)
  const resolvedName = resolveMessageName(messageName)
  const msgDef = SCHEMA.messages[resolvedName]
  assert.ok(msgDef, `${path}: unknown message type ${resolvedName}`)
  assert.equal(obj !== null && typeof obj === 'object' && !Array.isArray(obj), true, `${path}: expected JSON object`)

  if (resolvedName === 'CheckpointConfig') {
    for (const [key, value] of Object.entries(obj)) {
      const fieldDef = msgDef[key]
      assert.ok(fieldDef, `${path}.${key}: unknown CheckpointConfig field`)
      assertScalarMatchesKind(value, fieldDef.kind, `${path}.${key}`, fieldDef)
    }
    return
  }

  // Enforce oneof exclusivity where defined in proto
  const oneofSeen = new Map()
  for (const [key, value] of Object.entries(obj)) {
    const fieldDef = msgDef[key]
    assert.ok(fieldDef, `${path}.${key}: unknown field on ${resolvedName} (would be rejected or dropped by protojson)`)
    if (!fieldDef.oneof || fieldDef.oneof.startsWith('_')) continue
    if (oneofSeen.has(fieldDef.oneof)) {
      assert.fail(`${path}: multiple fields set for oneof '${fieldDef.oneof}': ${oneofSeen.get(fieldDef.oneof)} and ${key}`)
    }
    oneofSeen.set(fieldDef.oneof, key)
  }

  for (const [key, value] of Object.entries(obj)) {
    const fieldDef = msgDef[key]
    const fieldPath = `${path}.${key}`

    if (fieldDef.kind === 'map') {
      assert.equal(Array.isArray(value), false, `${fieldPath}: map field must not be an array`)
      assert.equal(typeof value === 'object' && value !== null, true, `${fieldPath}: expected map object`)
      for (const [mk, mv] of Object.entries(value)) {
        assertScalarMatchesKind(mk, fieldDef.mapKey, `${fieldPath}<key:${mk}>`)
        if (fieldDef.mapValue.kind === 'message') {
          assertMessageMatchesSchema(mv, fieldDef.mapValue.messageType, `${fieldPath}[${JSON.stringify(mk)}]`, depth + 1)
          if (
            resolvedName === 'ModelDetails'
            && key === 'modelExperiments'
            && mk === 'CASCADE_USE_EXPERIMENT_CHECKPOINTER'
            && mv && typeof mv.stringValue === 'string'
          ) {
            let parsedCheckpoint
            try {
              parsedCheckpoint = JSON.parse(mv.stringValue)
            } catch (err) {
              assert.fail(`${fieldPath}.experiments.${mk}.stringValue: malformed JSON (${err.message})`)
            }
            assertMessageMatchesSchema(parsedCheckpoint, 'CheckpointConfig', `${fieldPath}.experiments.${mk}.stringValue`, depth + 1)
          }
        } else {
          assertScalarMatchesKind(mv, fieldDef.mapValue.kind, `${fieldPath}[${JSON.stringify(mk)}]`)
        }
      }
      continue
    }

    if (fieldDef.repeated) {
      assert.equal(Array.isArray(value), true, `${fieldPath}: repeated ${fieldDef.kind} MUST be an array, got ${typeof value}`)
      for (let i = 0; i < value.length; i += 1) {
        const item = value[i]
        if (fieldDef.kind === 'message') {
          assertMessageMatchesSchema(item, fieldDef.messageType, `${fieldPath}[${i}]`, depth + 1)
        } else {
          assertScalarMatchesKind(item, fieldDef.kind, `${fieldPath}[${i}]`, fieldDef)
        }
      }
    } else if (fieldDef.kind === 'message') {
      assert.equal(Array.isArray(value), false, `${fieldPath}: singular message must not be an array`)
      assertMessageMatchesSchema(value, fieldDef.messageType, fieldPath, depth + 1)
    } else {
      assert.equal(Array.isArray(value), false, `${fieldPath}: singular ${fieldDef.kind} must not be an array`)
      assertScalarMatchesKind(value, fieldDef.kind, fieldPath, fieldDef)
    }
  }
}

function validateFullResponseAgainstSchema(endpoint, payload) {
  if (endpoint === 'fetchAvailableModels') {
    assertMessageMatchesSchema(payload, 'FetchAvailableModelsResponse')
  } else if (endpoint === 'retrieveUserQuotaSummary') {
    assertMessageMatchesSchema(payload, 'RetrieveUserQuotaSummaryResponse')
  } else if (endpoint === 'listExperiments') {
    assertMessageMatchesSchema(payload, 'ListExperimentsResponse')
  }
}

describe('ccpa_proto_contract: schema fixture ground truth', () => {
  it('locks critical language_server proto constraints (repeated TieredModelConfig, int32 thinkingLevel, Flag oneof, CheckpointConfig)', () => {
    assert.equal(SCHEMA.messages.TieredModelConfig.flashLite.repeated, true)
    assert.equal(SCHEMA.messages.TieredModelConfig.flash.repeated, true)
    assert.equal(SCHEMA.messages.TieredModelConfig.pro.repeated, true)
    assert.equal(SCHEMA.messages.TieredModelConfig.flashLite.kind, 'string')

    assert.equal(SCHEMA.messages.ModelDetails.thinkingLevel.kind, 'int32')
    assert.equal(SCHEMA.messages.ModelDetails.thinkingBudget.kind, 'int32')
    assert.equal(SCHEMA.messages.ModelDetails.maxTokens.kind, 'int32')
    assert.equal(SCHEMA.messages.ModelDetails.maxOutputTokens.kind, 'int32')

    assert.equal(SCHEMA.messages.Flag.stringListValue.jsonName, 'stringListValue')
    assert.equal(SCHEMA.messages.Flag.stringListValue.messageType, 'StringList')
    assert.equal(SCHEMA.messages.StringList.values.repeated, true)
    assert.equal(SCHEMA.messages.StringList.values.kind, 'string')
    assert.equal('jsonValue' in SCHEMA.messages.Flag, false)

    assert.equal(SCHEMA.messages.ModelExperiments.experiments.kind, 'map')
    assert.equal(SCHEMA.messages.ModelExperiments.experiments.mapValue.messageType, 'ExperimentValue')
    assert.equal(SCHEMA.messages.ExperimentValue.stringValue.kind, 'string')

    assert.equal(SCHEMA.messages.ListExperimentsResponse.flags.repeated, true)
    assert.equal('experiments' in SCHEMA.messages.ListExperimentsResponse, false)

    assert.equal(SCHEMA.messages.RetrieveUserQuotaSummaryResponse.modelAvailabilities.kind, 'map')
    assert.equal(
      SCHEMA.messages.RetrieveUserQuotaSummaryResponse.modelAvailabilities.mapValue.messageType,
      'QuotaSummaryModelAvailability',
    )
    assert.equal(SCHEMA.messages.QuotaSummaryModelAvailability.state.kind, 'enum')
  })

  it('sanitizeTieredModelIds normalizes scalar, mixed, blank, duplicate, and override values into strict string[]', () => {
    assert.deepEqual(
      sanitizeTieredModelIds({ flashLite: 'google::flash', flash: ['a', ' a ', '', 123], pro: 'p1' }),
      { flashLite: ['google::flash'], flash: ['a'], pro: ['p1'] },
    )
    assert.deepEqual(
      sanitizeTieredModelIds({ flashLite: 'old', flash: ['f1'], pro: 'old-pro' }, {
        flashLite: 'new-lite',
        flash: ['override-f'],
        pro: '',
      }),
      { flashLite: ['new-lite'], flash: ['override-f'], pro: ['old-pro'] },
    )
  })
})

describe('ccpa_proto_contract: real merged responses match language_server schema', () => {
  it('validates REAL mult-effort, 1M context, 3-tier override, swarm refs, and quota outputs against extracted schema', async () => {
    const dir = makeTmpDir()
    const mockUpstream = await startMockHttpServer((req, res) => {
      if (req.url === '/v1internal:fetchAvailableModels') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          models: {
            'google::gemini-3-pro': {
              model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
              displayName: 'Gemini 3 Pro',
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              modelProvider: 'MODEL_PROVIDER_GOOGLE',
              supportsImages: true,
              supportsThinking: true,
              thinkingBudget: 16384,
              thinkingLevel: 4,
              maxTokens: 1000000,
              maxOutputTokens: 65536,
              quotaInfo: { remainingFraction: 1 },
              iconDetails: { uri: 'data:image/svg+xml;base64,AA==', darkUri: 'data:image/svg+xml;base64,AA==' },
            },
            'google::gemini-2.5-flash': {
              model: 'MODEL_GOOGLE_GEMINI_2_5_FLASH',
              displayName: 'Gemini 2.5 Flash',
              apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
              modelProvider: 'MODEL_PROVIDER_GOOGLE',
              maxTokens: 1000000,
              maxOutputTokens: 65536,
              quotaInfo: { remainingFraction: 0.9 },
            },
          },
          groupedModels: {
            'google::gemini-3-pro': {
              displayName: 'Gemini 3 Pro',
              supportedThinkingLevels: [{ thinkingSuffix: 'high', thinkingDisplayName: 'High' }],
              defaultThinkingSuffix: 'high',
            },
          },
          agentModelSorts: [
            {
              displayName: 'Recommended',
              groups: [
                { displayName: '', modelIds: ['google::gemini-3-pro', 'google::gemini-2.5-flash'] },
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
            'google::gemini-3-pro': {
              state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL',
              explanation: '',
            },
          },
        }))
        return
      }
      if (req.url === '/v1internal:listExperiments') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          experimentIds: [101, 202],
          flags: [
            { name: 'enable-subagent-dropdown-models', boolValue: false },
            { name: 'native-swarm-suggested-models', stringValue: JSON.stringify(['google::gemini-3-pro']) },
            { name: 'existing-string-list-flag', stringListValue: { values: ['keep-a', 'keep-b'], values2: undefined } },
          ],
        }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })

    const providers = [
      {
        id: 'soul_bce',
        name: 'Soul BCE',
        protocol: 'openai-responses',
        baseUrl: 'https://codes.soulapp-inc.cn/bce/responses',
        apiKey: 'sk-test-1',
        models: ['deepseek-v4.1-flash-1214', 'qwen4-35b-a3b', 'gpt-4o'],
        modelMeta: {
          'deepseek-v4.1-flash-1214': {
            displayName: 'DeepSeek V4.1 Flash',
            contextWindow: 1_000_000,
            maxOutputTokens: 250_000,
            supportsImages: true,
          },
          'qwen4-35b-a3b': {
            displayName: 'Qwen 4 35B',
            contextWindow: 1_000_000,
            maxOutputTokens: 65_536,
          },
        },
      },
      {
        id: 'openrouter',
        name: 'OpenRouter',
        protocol: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: 'sk-test-2',
        models: ['kimi-k2.5'],
      },
    ]

    // Use REAL ccpa_codec (no mock codec)
    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: mockUpstream.url,
      slotsPath: join(dir, 'slots.json'),
      healthStorePath: join(dir, 'health.json'),
      configPath: join(dir, 'config.json'),
      providersLoader: () => providers,
      config: {
        exposeToSubagent: true,
        groupDisplayName: 'Third-Party Suppliers',
        tieredModelIds: {
          flashLite: 'google::gemini-2.5-flash',
          flash: 'soul_bce::deepseek-v4.1-flash-1214',
          pro: 'soul_bce::qwen4-35b-a3b',
        },
        swarmSuggestedRefs: ['openrouter::kimi-k2.5', 'soul_bce::deepseek-v4.1-flash-1214'],
      },
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    const fetched = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, {
      method: 'POST',
      body: { project: 'proj-1' },
    })
    assert.equal(fetched.status, 200)
    validateFullResponseAgainstSchema('fetchAvailableModels', fetched.json)

    // Confirm tieredModelIds overrides actually applied for all 3 tiers as arrays
    assert.deepEqual(fetched.json.tieredModelIds.flashLite, ['google::gemini-2.5-flash'])
    assert.deepEqual(fetched.json.tieredModelIds.flash, ['deepseek-v4.1-flash-1214-max'])
    assert.deepEqual(fetched.json.tieredModelIds.pro, ['qwen4-35b-a3b-xhigh'])
    assert.equal(fetched.json.models['deepseek-v4.1-flash-1214-max'].maxTokens, 1_000_000)
    assert.equal(fetched.json.models['deepseek-v4.1-flash-1214-max'].thinkingLevel, 6)
    assert.equal(fetched.json.models['deepseek-v4.1-flash-1214-max'].modelProvider, 'MODEL_PROVIDER_GOOGLE')

    const quota = await httpRequest(`${hybrid.url}/v1internal:retrieveUserQuotaSummary`, {
      method: 'POST',
      body: { project: 'proj-1' },
    })
    assert.equal(quota.status, 200)
    validateFullResponseAgainstSchema('retrieveUserQuotaSummary', quota.json)

    const exp = await httpRequest(`${hybrid.url}/v1internal:listExperiments`, {
      method: 'POST',
      body: { project: 'proj-1' },
    })
    assert.equal(exp.status, 200)
    validateFullResponseAgainstSchema('listExperiments', exp.json)

    const subagentFlag = exp.json.flags.find(f => f.name === 'enable-subagent-dropdown-models')
    assert.equal(subagentFlag.boolValue, true)

    const swarmFlag = exp.json.flags.find(f => f.name === 'native-swarm-suggested-models')
    assert.deepEqual(JSON.parse(swarmFlag.stringValue), [
      'google::gemini-3-pro',
      'kimi-k2.5-high',
      'deepseek-v4.1-flash-1214-max',
    ])
  })
})

describe('ccpa_proto_guard: direct rejection of invalid protojson mutations', () => {
  const validInjectedDetails = () => buildSupplierModelDetails({
    modelId: 'deepseek-v4.1-flash-1214-max',
    baseModelId: 'deepseek-v4.1-flash-1214',
    ref: 'soul_bce::deepseek-v4.1-flash-1214',
    effort: 'max',
    defaultEffort: 'max',
    efforts: ['minimal', 'low', 'medium', 'high', 'max'],
    enumNum: 2500,
    enumName: 'MODEL_PLACEHOLDER_M1500',
    provider: { id: 'soul_bce', name: 'Soul BCE', protocol: 'openai-responses' },
    model: 'deepseek-v4.1-flash-1214',
    meta: { contextWindow: 1_000_000, maxOutputTokens: 250_000 },
  })

  it('rejects scalar tieredModelIds, string thinkingLevel, forbidden enum model ids, and malformed CheckpointConfig JSON', () => {
    const base = {
      models: { 'deepseek-v4.1-flash-1214-max': validInjectedDetails() },
      tieredModelIds: { flashLite: ['google::flash'], flash: ['deepseek-v4.1-flash-1214-max'], pro: ['google::pro'] },
      agentModelSorts: [{ displayName: 'Recommended', groups: [{ displayName: '', modelIds: ['deepseek-v4.1-flash-1214-max'] }] }],
      groupedModels: {
        'deepseek-v4.1-flash-1214': {
          displayName: 'DeepSeek V4.1 Flash',
          supportedThinkingLevels: [{ thinkingSuffix: 'max', thinkingDisplayName: 'Max' }],
          defaultThinkingSuffix: 'max',
        },
      },
    }
    assert.equal(validateFetchAvailableModelsMutation(base, ['deepseek-v4.1-flash-1214-max']).ok, true)

    // 1. Scalar tieredModelIds.flashLite
    const badTiered = {
      ...base,
      tieredModelIds: { ...base.tieredModelIds, flashLite: 'foo' },
    }
    const r1 = validateFetchAvailableModelsMutation(badTiered, ['deepseek-v4.1-flash-1214-max'])
    assert.equal(r1.ok, false)
    assert.ok(r1.errors.some(e => /tieredModelIds\.flashLite.*repeated string array/i.test(e)), r1.errors.join('; '))

    // 2. String thinkingLevel = "HIGH"
    const badLevel = {
      ...base,
      models: {
        'deepseek-v4.1-flash-1214-max': {
          ...validInjectedDetails(),
          thinkingLevel: 'HIGH',
        },
      },
    }
    const r2 = validateFetchAvailableModelsMutation(badLevel, ['deepseek-v4.1-flash-1214-max'])
    assert.equal(r2.ok, false)
    assert.ok(r2.errors.some(e => /thinkingLevel/i.test(e)), r2.errors.join('; '))

    // 3. Forbidden model enum values: MODEL_UNSPECIFIED / 0 / 326 / 1021
    for (const forbidden of ['MODEL_UNSPECIFIED', 0, 326, 1021, 'MODEL_PLACEHOLDER_M21', 'MODEL_GOOGLE_GEMINI_INTERNAL_BYOM']) {
      const badModel = {
        ...base,
        models: {
          'deepseek-v4.1-flash-1214-max': {
            ...validInjectedDetails(),
            model: forbidden,
          },
        },
      }
      const r = validateFetchAvailableModelsMutation(badModel, ['deepseek-v4.1-flash-1214-max'])
      assert.equal(r.ok, false, `expected forbidden model ${forbidden} to fail guard`)
      assert.ok(r.errors.some(e => /\.model/i.test(e)), r.errors.join('; '))
    }

    // 4. Malformed CASCADE_USE_EXPERIMENT_CHECKPOINTER JSON
    const badCheckpoint = {
      ...base,
      models: {
        'deepseek-v4.1-flash-1214-max': {
          ...validInjectedDetails(),
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: '{not-json' },
            },
          },
        },
      },
    }
    const r4 = validateFetchAvailableModelsMutation(badCheckpoint, ['deepseek-v4.1-flash-1214-max'])
    assert.equal(r4.ok, false)
    assert.ok(r4.errors.some(e => /CASCADE_USE_EXPERIMENT_CHECKPOINTER.*malformed/i.test(e)), r4.errors.join('; '))

    // 5. Wrong type inside CheckpointConfig JSON
    const badCheckpointType = {
      ...base,
      models: {
        'deepseek-v4.1-flash-1214-max': {
          ...validInjectedDetails(),
          modelExperiments: {
            experiments: {
              CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
                stringValue: JSON.stringify({
                  strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL',
                  max_token_limit: 'not-a-number',
                  enabled: 'yes',
                }),
              },
            },
          },
        },
      },
    }
    const r5 = validateFetchAvailableModelsMutation(badCheckpointType, ['deepseek-v4.1-flash-1214-max'])
    assert.equal(r5.ok, false)
    assert.ok(r5.errors.some(e => /max_token_limit/i.test(e)))
    assert.ok(r5.errors.some(e => /enabled/i.test(e)))
  })

  it('rejects invalid quota summary and listExperiments mutations', () => {
    assert.equal(
      validateQuotaSummaryMutation({
        modelAvailabilities: {
          'm1': { state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL', explanation: '' },
        },
      }, ['m1']).ok,
      true,
    )
    const badQuota = validateQuotaSummaryMutation({
      modelAvailabilities: {
        'm1': { state: 'BOGUS_STATE', explanation: '' },
      },
    }, ['m1'])
    assert.equal(badQuota.ok, false)
    assert.ok(badQuota.errors.some(e => /state/i.test(e)))

    const badFlags = validateListExperimentsMutation({
      flags: [
        { name: 'enable-subagent-dropdown-models', boolValue: true, stringValue: 'conflict' },
        { name: 'native-swarm-suggested-models', jsonValue: '["x"]' },
      ],
    })
    assert.equal(badFlags.ok, false)
    assert.ok(badFlags.errors.some(e => /unknown ListExperimentsResponse\.Flag field/i.test(e)))
    assert.ok(badFlags.errors.some(e => /multiple oneof value fields/i.test(e)))
  })

  it('allows empty or whitespace-only stringValue for native-swarm-suggested-models while still rejecting malformed or non-array JSON', () => {
    for (const emptyVal of ['', '   ', '\n\t ']) {
      const res = validateListExperimentsMutation({
        flags: [{ name: 'native-swarm-suggested-models', stringValue: emptyVal }],
      })
      assert.equal(res.ok, true, `expected ${JSON.stringify(emptyVal)} to pass, got: ${res.errors.join('; ')}`)
    }

    const malformed = validateListExperimentsMutation({
      flags: [{ name: 'native-swarm-suggested-models', stringValue: '["unclosed' }],
    })
    assert.equal(malformed.ok, false)
    assert.ok(malformed.errors.some(e => /malformed JSON for native-swarm-suggested-models/i.test(e)), malformed.errors.join('; '))

    const nonArray = validateListExperimentsMutation({
      flags: [{ name: 'native-swarm-suggested-models', stringValue: '{"a":1}' }],
    })
    assert.equal(nonArray.ok, false)
    assert.ok(nonArray.errors.some(e => /must be a JSON string array/i.test(e)), nonArray.errors.join('; '))
  })
})

describe('ccpa_proto_contract: Fail-Safe Passthrough Circuit Breaker', () => {
  const ORIGINAL_UPSTREAM_FETCH = {
    models: {
      'google::gemini-3-pro': {
        model: 'MODEL_GOOGLE_GEMINI_2_5_PRO',
        displayName: 'Gemini 3 Pro',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        modelProvider: 'MODEL_PROVIDER_GOOGLE',
        maxTokens: 1000000,
        maxOutputTokens: 65536,
        quotaInfo: { remainingFraction: 1 },
      },
    },
    groupedModels: {},
    agentModelSorts: [
      { displayName: 'Recommended', groups: [{ displayName: '', modelIds: ['google::gemini-3-pro'] }] },
    ],
    tieredModelIds: {
      flashLite: ['google::gemini-2.5-flash'],
      flash: ['google::gemini-2.5-pro'],
      pro: ['google::gemini-3-pro'],
    },
  }

  const SAMPLE_PROVIDER = [
    {
      id: 'soul',
      name: 'Soul Gateway',
      protocol: 'openai-responses',
      baseUrl: 'https://codes.soulapp-inc.cn/bce/responses',
      apiKey: 'sk-test',
      models: ['deepseek-v4.1-flash-1214'],
    },
  ]

  for (const testCase of [
    {
      name: 'string thinkingLevel = "HIGH"',
      details: entry => ({ ...buildSupplierModelDetails(entry), thinkingLevel: 'HIGH' }),
      errorRe: /thinkingLevel/i,
    },
    {
      name: 'forbidden model = "MODEL_UNSPECIFIED"',
      details: entry => ({ ...buildSupplierModelDetails(entry), model: 'MODEL_UNSPECIFIED' }),
      errorRe: /\.model/i,
    },
    {
      name: 'forbidden model = 326',
      details: entry => ({ ...buildSupplierModelDetails(entry), model: 326 }),
      errorRe: /\.model/i,
    },
    {
      name: 'forbidden model = 1021',
      details: entry => ({ ...buildSupplierModelDetails(entry), model: 1021 }),
      errorRe: /\.model/i,
    },
    {
      name: 'malformed CASCADE_USE_EXPERIMENT_CHECKPOINTER JSON',
      details: entry => ({
        ...buildSupplierModelDetails(entry),
        modelExperiments: {
          experiments: {
            CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: '{"strategy": broken' },
          },
        },
      }),
      errorRe: /CASCADE_USE_EXPERIMENT_CHECKPOINTER/i,
    },
  ]) {
    it(`returns original untouched upstream fetchAvailableModels bytes when codec emits ${testCase.name}`, async () => {
      const dir = makeTmpDir()
      const upstreamBodyText = JSON.stringify(ORIGINAL_UPSTREAM_FETCH)
      const mockUpstream = await startMockHttpServer((req, res) => {
        if (req.url === '/v1internal:fetchAvailableModels') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(upstreamBodyText)
          return
        }
        res.writeHead(404)
        res.end('')
      })

      const brokenCodec = {
        buildSupplierModelDetails(entry) {
          return testCase.details(entry)
        },
        buildSupplierGroupedModels: () => ({}),
      }

      const hybrid = createCcpaHybridServer({
        port: 0,
        upstreamUrl: mockUpstream.url,
        slotsPath: join(dir, 'slots.json'),
        healthStorePath: join(dir, 'health.json'),
        configPath: join(dir, 'config.json'),
        providersLoader: () => SAMPLE_PROVIDER,
        codec: brokenCodec,
        config: {
          tieredModelIds: { flash: 'soul::deepseek-v4.1-flash-1214' },
        },
      })
      await hybrid.start()
      cleanups.push(() => hybrid.stop())

      const res = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, {
        method: 'POST',
        body: { project: 'proj-1' },
      })
      assert.equal(res.status, 200)
      // Transparent pass-through: exact original bytes from Google upstream!
      assert.equal(res.text, upstreamBodyText)
      assert.deepEqual(res.json, ORIGINAL_UPSTREAM_FETCH)

      const status = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
      assert.equal(status.status, 200)
      assert.equal(status.json.stats.mutationErrors, 1)
      assert.ok(status.json.lastMutationError)
      assert.equal(status.json.lastMutationError.endpoint, '/v1internal:fetchAvailableModels')
      assert.equal(typeof status.json.lastMutationError.at, 'string')
      assert.ok(status.json.lastMutationError.errors.some(e => testCase.errorRe.test(e)), status.json.lastMutationError.errors.join('; '))
    })
  }

  it('returns original untouched upstream bytes when mutation throws and also protects quotaSummary & listExperiments endpoints', async () => {
    const dir = makeTmpDir()
    const originalFetchText = JSON.stringify(ORIGINAL_UPSTREAM_FETCH)
    const originalQuotaText = JSON.stringify({
      modelAvailabilities: {
        'google::gemini-3-pro': { state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL', explanation: '' },
      },
    })
    const originalExpText = JSON.stringify({
      experiments: [{ name: 'legacy-bad-shape' }],
      flags: [{ name: 'native-swarm-suggested-models', jsonValue: '["google::gemini-3-pro"]' }],
    })

    const mockUpstream = await startMockHttpServer((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      if (req.url === '/v1internal:fetchAvailableModels') res.end(originalFetchText)
      else if (req.url === '/v1internal:retrieveUserQuotaSummary') res.end(originalQuotaText)
      else if (req.url === '/v1internal:listExperiments') res.end(originalExpText)
      else {
        res.writeHead(404)
        res.end('')
      }
    })

    let throwInFetch = true
    const togglingCodec = {
      buildSupplierModelDetails(entry) {
        if (throwInFetch) throw new Error('boom in codec')
        return buildSupplierModelDetails(entry)
      },
      buildSupplierGroupedModels: () => ({}),
    }

    const hybrid = createCcpaHybridServer({
      port: 0,
      upstreamUrl: mockUpstream.url,
      slotsPath: join(dir, 'slots.json'),
      healthStorePath: join(dir, 'health.json'),
      configPath: join(dir, 'config.json'),
      providersLoader: () => SAMPLE_PROVIDER,
      codec: togglingCodec,
      config: {
        exposeToSubagent: true,
        swarmSuggestedRefs: ['soul::deepseek-v4.1-flash-1214'],
      },
    })
    await hybrid.start()
    cleanups.push(() => hybrid.stop())

    // 1. fetchAvailableModels throws -> untouched upstream passthrough
    const r1 = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, { method: 'POST', body: {} })
    assert.equal(r1.status, 200)
    assert.equal(r1.text, originalFetchText)

    // 2. retrieveUserQuotaSummary succeeds -> valid guarded response
    const r2 = await httpRequest(`${hybrid.url}/v1internal:retrieveUserQuotaSummary`, { method: 'POST', body: {} })
    assert.equal(r2.status, 200)
    validateFullResponseAgainstSchema('retrieveUserQuotaSummary', r2.json)
    assert.ok(r2.json.modelAvailabilities['deepseek-v4.1-flash-1214-max'])

    // 3. listExperiments with schema-violating upstream flags -> untouched upstream passthrough
    const r3 = await httpRequest(`${hybrid.url}/v1internal:listExperiments`, { method: 'POST', body: {} })
    assert.equal(r3.status, 200)
    assert.equal(r3.text, originalExpText)

    const status = await httpRequest(`${hybrid.url}/__supplier_hybrid_status`)
    assert.equal(status.json.stats.mutationErrors, 2)
    assert.equal(status.json.lastMutationError.endpoint, '/v1internal:listExperiments')
    assert.ok(status.json.lastMutationError.errors.length > 0)

    // Now fix codec to succeed -> fetch works cleanly
    throwInFetch = false
    const r4 = await httpRequest(`${hybrid.url}/v1internal:fetchAvailableModels`, { method: 'POST', body: {} })
    assert.equal(r4.status, 200)
    assert.ok(r4.json.models['deepseek-v4.1-flash-1214-max'])
    validateFullResponseAgainstSchema('fetchAvailableModels', r4.json)
  })
})

import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_CACHE_TTL_MS,
  DEFAULT_METADATA_CACHE_PATH,
  PUBLIC_METADATA_SOURCES,
  buildUnifiedCatalogIndex,
  isCatalogCacheStale,
  loadCachedCatalogIndex,
  lookupPublicModelMetadata,
  parseLitellmPayload,
  parseModelsDevPayload,
  parseOpenRouterPayload,
  refreshPublicMetadataCatalog,
} from '../model_metadata_catalog.mjs'

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'agy-meta-catalog-'))
}

function makeJsonResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    async json() {
      return data
    },
  }
}

test('exported constants match expected defaults', () => {
  assert.equal(DEFAULT_CACHE_TTL_MS, 24 * 60 * 60 * 1000)
  assert.match(
    DEFAULT_METADATA_CACHE_PATH.replace(/\\/g, '/'),
    /\.gemini\/antigravity\/plugin_data\/agy-supplier-models\/public-model-catalog-cache\.json$/,
  )
  assert.equal(PUBLIC_METADATA_SOURCES.modelsDev, 'https://models.dev/api.json')
  assert.equal(PUBLIC_METADATA_SOURCES.openRouter, 'https://openrouter.ai/api/v1/models')
  assert.equal(
    PUBLIC_METADATA_SOURCES.litellm,
    'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json',
  )
})

test('parseModelsDevPayload handles effort, toggle, toggle+effort, budget_tokens, none->off, and provider priority', () => {
  const payload = {
    vercel: {
      id: 'vercel',
      models: {
        'gpt-6-luna': {
          id: 'gpt-6-luna',
          reasoning: true,
          modalities: { input: ['text'], output: ['text'] },
          limit: { context: 128000, output: 16384 },
        },
      },
    },
    openai: {
      id: 'openai',
      models: {
        'gpt-6-luna': {
          id: 'gpt-6-luna',
          canonical_model_id: 'openai/gpt-6-luna',
          description: 'Should be stripped from compact entry',
          cost: { input: 2.5, output: 15 },
          reasoning: true,
          reasoning_options: [
            { type: 'effort', values: ['none', 'low', 'medium', 'high', 'xhigh', 'max'] },
          ],
          modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
          limit: { context: 1050000, input: 922000, output: 128000 },
        },
        'gpt-4o-mini': {
          id: 'gpt-4o-mini',
          reasoning: false,
          modalities: { input: ['text', 'image'], output: ['text'] },
          limit: { context: 128000, output: 16384 },
        },
      },
    },
    anthropic: {
      id: 'anthropic',
      models: {
        'claude-opus-4-6': {
          id: 'claude-opus-4-6',
          canonical_model_id: 'anthropic/claude-opus-4-6',
          reasoning: true,
          reasoning_options: [
            { type: 'toggle' },
            { type: 'effort', values: ['high', 'low', 'medium', 'max'] },
            { type: 'budget_tokens', min: 1024 },
          ],
          modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
          limit: { context: 1000000, output: 128000 },
        },
      },
    },
    adaption: {
      id: 'adaption',
      models: {
        'toggle-only-model': {
          id: 'toggle-only-model',
          reasoning: true,
          reasoning_options: [{ type: 'toggle' }],
          modalities: { input: ['text'], output: ['text'] },
          limit: { context: 64000, output: 8192 },
        },
        'budget-only-model': {
          id: 'budget-only-model',
          reasoning: true,
          reasoning_options: [{ type: 'budget_tokens', min: 1024 }],
          modalities: { input: ['text'], output: ['text'] },
          limit: { context: 128000, output: 32768 },
        },
        'budget-and-toggle-model': {
          id: 'budget-and-toggle-model',
          reasoning: true,
          reasoning_options: [{ type: 'toggle' }, { type: 'budget_tokens', min: 1024 }],
          modalities: { input: ['text'], output: ['text'] },
          limit: { context: 200000, output: 32768 },
        },
      },
    },
  }

  const parsed = parseModelsDevPayload(payload)

  // First-party openai wins over proxy vercel for bare key 'gpt-6-luna'
  assert.deepEqual(parsed['gpt-6-luna'], {
    contextWindow: 1050000,
    maxOutputTokens: 128000,
    supportsImages: true,
    supportsPdf: true,
    supportsThinking: true,
    reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    source: 'models.dev',
  })
  assert.deepEqual(parsed['openai/gpt-6-luna'], parsed['gpt-6-luna'])
  assert.equal('description' in parsed['gpt-6-luna'], false)
  assert.equal('cost' in parsed['gpt-6-luna'], false)

  // toggle + effort adds 'off' and sorts canonically
  assert.deepEqual(parsed['claude-opus-4-6'].reasoningEfforts, ['off', 'low', 'medium', 'high', 'max'])
  assert.equal(parsed['claude-opus-4-6'].supportsPdf, true)

  // toggle only -> ['off', 'high']
  assert.deepEqual(parsed['toggle-only-model'].reasoningEfforts, ['off', 'high'])
  // budget_tokens only -> ['low', 'medium', 'high', 'max']
  assert.deepEqual(parsed['budget-only-model'].reasoningEfforts, ['low', 'medium', 'high', 'max'])
  // toggle + budget_tokens -> ['off', 'low', 'medium', 'high', 'max']
  assert.deepEqual(parsed['budget-and-toggle-model'].reasoningEfforts, ['off', 'low', 'medium', 'high', 'max'])

  // Non-reasoning model has supportsThinking: false and no reasoningEfforts
  assert.equal(parsed['gpt-4o-mini'].supportsThinking, false)
  assert.equal(parsed['gpt-4o-mini'].reasoningEfforts, undefined)
})

test('parseOpenRouterPayload normalizes efforts, top_provider, file->pdf, default_effort, and canonical_slug', () => {
  const payload = {
    data: [
      {
        id: 'anthropic/claude-opus-5.6',
        canonical_slug: 'anthropic/claude-opus-5.6-20261221',
        context_length: 900000,
        top_provider: { context_length: 1000000, max_completion_tokens: 128000 },
        architecture: { input_modalities: ['text', 'image', 'file'] },
        supported_parameters: ['reasoning', 'reasoning_effort', 'temperature'],
        reasoning: {
          mandatory: true,
          supported_efforts: ['max', 'xhigh', 'high', 'medium', 'low'],
          default_effort: 'medium',
        },
        pricing: { prompt: '0.00001', completion: '0.00005' },
      },
      {
        id: 'openai/gpt-6.2-cyber',
        context_length: 1050000,
        top_provider: { context_length: 1050000, max_completion_tokens: 128000 },
        architecture: { input_modalities: ['text'] },
        supported_parameters: ['include_reasoning', 'reasoning'],
        reasoning: {
          mandatory: false,
          supported_efforts: ['high', 'low', 'medium'],
          default_effort: 'high',
        },
      },
      {
        id: 'openai/gpt-6.2-cyber:free',
        context_length: 32000,
        top_provider: { context_length: 32000, max_completion_tokens: 4096 },
        architecture: { input_modalities: ['text'] },
        supported_parameters: ['temperature'],
      },
    ],
  }

  const parsed = parseOpenRouterPayload(payload)

  assert.deepEqual(parsed['anthropic/claude-opus-5.6'], {
    contextWindow: 1000000,
    maxOutputTokens: 128000,
    supportsImages: true,
    supportsPdf: true,
    supportsThinking: true,
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    defaultEffort: 'medium',
    source: 'openrouter',
  })
  assert.deepEqual(parsed['claude-opus-5.6'], parsed['anthropic/claude-opus-5.6'])
  assert.deepEqual(parsed['anthropic/claude-opus-5.6-20261221'], parsed['anthropic/claude-opus-5.6'])
  assert.equal('pricing' in parsed['claude-opus-5.6'], false)

  // mandatory: false keeps explicit supported_efforts clean without injecting 'off'
  assert.deepEqual(parsed['gpt-6.2-cyber'].reasoningEfforts, ['low', 'medium', 'high'])
  assert.equal(parsed['gpt-6.2-cyber'].defaultEffort, 'high')
  // :free variant does NOT overwrite bare key
  assert.equal(parsed['gpt-6.2-cyber'].contextWindow, 1050000)
  assert.equal(parsed['openai/gpt-6.2-cyber:free'].contextWindow, 32000)
})

test('parseLitellmPayload handles reasoning_effort_levels, boolean flags, mode filtering, and sample_spec', () => {
  const payload = {
    sample_spec: {
      max_input_tokens: 'max input tokens',
      max_output_tokens: 'max output tokens',
      supports_reasoning: true,
    },
    'text-embedding-3-large': {
      mode: 'embedding',
      max_input_tokens: 8191,
    },
    'openai/gpt-5.2': {
      mode: 'chat',
      max_input_tokens: 400000,
      max_output_tokens: 128000,
      supports_vision: true,
      supports_pdf_input: true,
      supports_reasoning: true,
      supports_none_reasoning_effort: true,
      supports_minimal_reasoning_effort: true,
      supports_xhigh_reasoning_effort: true,
      supports_max_reasoning_effort: false,
      default_reasoning_effort: 'medium',
    },
    'deepseek/deepseek-r2': {
      mode: 'chat',
      max_input_tokens: 131072,
      max_tokens: 32768,
      supports_vision: false,
      supports_pdf_input: false,
      supports_reasoning: true,
      reasoning_effort_levels: ['none', 'low', 'medium', 'high', 'max'],
      default_reasoning_effort: 'high',
    },
    'legacy-chat-model': {
      mode: 'chat',
      max_tokens: 65536,
      supports_reasoning: true,
      supports_max_reasoning_effort: true,
    },
  }

  const parsed = parseLitellmPayload(payload)

  assert.equal(parsed.sample_spec, undefined)
  assert.equal(parsed['text-embedding-3-large'], undefined)

  assert.deepEqual(parsed['gpt-5.2'], {
    contextWindow: 400000,
    maxOutputTokens: 128000,
    supportsImages: true,
    supportsPdf: true,
    supportsThinking: true,
    reasoningEfforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'medium',
    source: 'litellm',
  })

  assert.deepEqual(parsed['deepseek-r2'], {
    contextWindow: 131072,
    maxOutputTokens: 32768,
    supportsImages: false,
    supportsPdf: false,
    supportsThinking: true,
    reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
    defaultEffort: 'high',
    source: 'litellm',
  })

  assert.deepEqual(parsed['legacy-chat-model'], {
    contextWindow: 65536,
    supportsThinking: true,
    reasoningEfforts: ['low', 'medium', 'high', 'max'],
    source: 'litellm',
  })
})

test('buildUnifiedCatalogIndex merges with models.dev > openrouter > litellm priority and fills missing fields', () => {
  const modelsDev = {
    'openai/gpt-5.2': {
      contextWindow: 400000,
      maxOutputTokens: 128000,
      supportsImages: true,
      supportsThinking: true,
      reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
      source: 'models.dev',
    },
    'gpt-5.2': {
      contextWindow: 400000,
      maxOutputTokens: 128000,
      supportsImages: true,
      supportsThinking: true,
      reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
      source: 'models.dev',
    },
    'vercel/gpt-5.2': {
      contextWindow: 400000,
      maxOutputTokens: 128000,
      supportsImages: true,
      supportsThinking: true,
      reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
      source: 'models.dev',
    },
    'azure/gpt-5.2': {
      contextWindow: 200000,
      maxOutputTokens: 64000,
      supportsImages: true,
      supportsThinking: true,
      reasoningEfforts: ['low', 'medium', 'high'],
      source: 'models.dev',
    },
  }

  const openRouter = {
    'gpt-5.2': {
      contextWindow: 300000,
      maxOutputTokens: 64000,
      defaultEffort: 'medium',
      reasoningEfforts: ['low', 'medium', 'high'],
      source: 'openrouter',
    },
    'openrouter-only': {
      contextWindow: 256000,
      supportsImages: false,
      source: 'openrouter',
    },
  }

  const litellm = {
    'gpt-5.2': {
      contextWindow: 128000,
      supportsPdf: true,
      defaultEffort: 'high',
      source: 'litellm',
    },
    'openrouter-only': {
      maxOutputTokens: 32768,
      supportsPdf: true,
      source: 'litellm',
    },
    'litellm-only': {
      contextWindow: 64000,
      maxOutputTokens: 8192,
      source: 'litellm',
    },
  }

  const index = buildUnifiedCatalogIndex({
    modelsDev,
    openRouter,
    litellm,
    updatedAt: '2026-12-22T00:00:00.000Z',
  })

  assert.equal(index.version, 1)
  assert.equal(index.updatedAt, '2026-12-22T00:00:00.000Z')

  // Priority: models.dev wins for overlapping fields; openrouter fills defaultEffort; litellm fills supportsPdf
  assert.deepEqual(index.entries['gpt-5.2'], {
    contextWindow: 400000,
    maxOutputTokens: 128000,
    supportsImages: true,
    supportsPdf: true,
    supportsThinking: true,
    reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
    defaultEffort: 'medium',
    source: 'models.dev',
  })

  // OpenRouter > LiteLLM
  assert.deepEqual(index.entries['openrouter-only'], {
    contextWindow: 256000,
    maxOutputTokens: 32768,
    supportsImages: false,
    supportsPdf: true,
    source: 'openrouter',
  })

  // LiteLLM fallback
  assert.deepEqual(index.entries['litellm-only'], {
    contextWindow: 64000,
    maxOutputTokens: 8192,
    source: 'litellm',
  })

  // Compactness: redundant proxy alias identical to bare key is pruned, while first-party & divergent proxy kept
  assert.equal(index.entries['vercel/gpt-5.2'], undefined)
  assert.ok(index.entries['openai/gpt-5.2'])
  assert.equal(index.entries['azure/gpt-5.2'].contextWindow, 200000)
})

test('lookupPublicModelMetadata performs multi-stage normalization and fuzzy version/date matching', () => {
  const index = buildUnifiedCatalogIndex({
    modelsDev: {
      'openai/gpt-5.2': {
        contextWindow: 400000,
        maxOutputTokens: 128000,
        supportsImages: true,
        supportsPdf: false,
        supportsThinking: true,
        reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        source: 'models.dev',
      },
      'gpt-5.2': {
        contextWindow: 400000,
        maxOutputTokens: 128000,
        supportsImages: true,
        supportsPdf: false,
        supportsThinking: true,
        reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
        defaultEffort: 'medium',
        source: 'models.dev',
      },
      'anthropic/claude-opus-4-6': {
        contextWindow: 1000000,
        maxOutputTokens: 128000,
        supportsImages: true,
        supportsPdf: true,
        supportsThinking: true,
        reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
        source: 'models.dev',
      },
      'claude-opus-4-6': {
        contextWindow: 1000000,
        maxOutputTokens: 128000,
        supportsImages: true,
        supportsPdf: true,
        supportsThinking: true,
        reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
        source: 'models.dev',
      },
      'deepseek-v4': {
        contextWindow: 163840,
        maxOutputTokens: 65536,
        supportsImages: false,
        supportsPdf: false,
        supportsThinking: true,
        reasoningEfforts: ['off', 'low', 'medium', 'high'],
        source: 'models.dev',
      },
      'qwen3.7-flash': {
        contextWindow: 262144,
        maxOutputTokens: 32768,
        supportsImages: true,
        supportsPdf: false,
        supportsThinking: true,
        reasoningEfforts: ['off', 'high'],
        source: 'models.dev',
      },
    },
  })

  // 1. Exact lowercase + providerName prefix
  const exact = lookupPublicModelMetadata('GPT-5.2', { index, providerName: 'OpenAI' })
  assert.equal(exact.matchedKey, 'openai/gpt-5.2')
  assert.equal(exact.contextWindow, 400000)
  assert.deepEqual(exact.supportedMimeTypes, {
    'image/png': true,
    'image/jpeg': true,
    'image/webp': true,
    'image/gif': true,
  })

  // Returned array is cloned (mutating it does not pollute cache)
  exact.reasoningEfforts.push('max')
  assert.deepEqual(
    lookupPublicModelMetadata('gpt-5.2', { index }).reasoningEfforts,
    ['off', 'low', 'medium', 'high', 'xhigh'],
  )

  // 2. Date suffix + provider prefix: openai/gpt-5.2-20260101 -> openai/gpt-5.2
  const datedOpenai = lookupPublicModelMetadata('openai/gpt-5.2-20260101', { index })
  assert.equal(datedOpenai.matchedKey, 'openai/gpt-5.2')
  assert.equal(datedOpenai.maxOutputTokens, 128000)

  // 3. Dot <-> hyphen version equivalence: claude-opus-4.6 vs claude-opus-4-6
  const claudeDot = lookupPublicModelMetadata('claude-opus-4.6', { index })
  assert.equal(claudeDot.matchedKey, 'claude-opus-4-6')
  assert.equal(claudeDot.supportsPdf, true)
  assert.equal(claudeDot.supportedMimeTypes['application/pdf'], true)

  const claudeDated = lookupPublicModelMetadata('anthropic/claude-opus-4.6-20260501:thinking', { index })
  assert.equal(claudeDated.matchedKey, 'anthropic/claude-opus-4-6')

  // 4. Progressive stripping + minor version + tier fallback:
  //    deepseek-v4.1-flash-1214 -> deepseek-v4.1-flash -> deepseek-v4-flash -> deepseek-v4
  const deepseekFuzzy = lookupPublicModelMetadata('deepseek-v4.1-flash-1214', { index })
  assert.equal(deepseekFuzzy.matchedKey, 'deepseek-v4')
  assert.equal(deepseekFuzzy.contextWindow, 163840)
  assert.deepEqual(deepseekFuzzy.supportedMimeTypes, {})

  // 4b. When deepseek-v4-flash DOES exist, prefer deepseek-v4-flash over deepseek-v4
  const indexWithFlash = buildUnifiedCatalogIndex({
    modelsDev: {
      'deepseek-v4': { contextWindow: 163840, source: 'models.dev' },
      'deepseek-v4-flash': { contextWindow: 131072, source: 'models.dev' },
    },
  })
  const deepseekFlashHit = lookupPublicModelMetadata('deepseek-v4.1-flash-1214', { index: indexWithFlash })
  assert.equal(deepseekFlashHit.matchedKey, 'deepseek-v4-flash')
  assert.equal(deepseekFlashHit.contextWindow, 131072)

  // 5. Letter-digit boundary & tag stripping: qwen-3-7-flash-preview:free -> qwen3.7-flash
  const qwenHit = lookupPublicModelMetadata('my-relay/qwen-3-7-flash-preview:free', { index })
  assert.equal(qwenHit.matchedKey, 'qwen3.7-flash')

  // 6. Unknown model returns null
  assert.equal(lookupPublicModelMetadata('totally-unknown-model-xyz', { index }), null)
  assert.equal(lookupPublicModelMetadata('', { index }), null)
  assert.equal(lookupPublicModelMetadata(null, { index }), null)
})

test('disk cache atomic save/load, mtime invalidation, corruption safety, and staleness check', async () => {
  const dir = makeTempDir()
  const cachePath = join(dir, 'nested', 'catalog-cache.json')
  try {
    // Missing file returns null without throwing
    assert.equal(loadCachedCatalogIndex(cachePath), null)
    assert.equal(lookupPublicModelMetadata('gpt-5.2', { cachePath }), null)

    // Corrupt JSON returns null without throwing
    const corruptPath = join(dir, 'corrupt.json')
    writeFileSync(corruptPath, '{not-valid-json', 'utf8')
    assert.equal(loadCachedCatalogIndex(corruptPath), null)

    // Invalid schema returns null
    const badSchemaPath = join(dir, 'bad-schema.json')
    writeFileSync(badSchemaPath, JSON.stringify({ version: 99, entries: 'nope' }), 'utf8')
    assert.equal(loadCachedCatalogIndex(badSchemaPath), null)

    // Refresh populates disk atomically and reads back synchronously
    let fetchCalls = 0
    const fakeFetch = async url => {
      fetchCalls += 1
      if (url === PUBLIC_METADATA_SOURCES.modelsDev) {
        return makeJsonResponse({
          openai: {
            id: 'openai',
            models: {
              'gpt-5.2': {
                id: 'gpt-5.2',
                reasoning: true,
                reasoning_options: [{ type: 'effort', values: ['none', 'low', 'medium', 'high'] }],
                modalities: { input: ['text', 'image'], output: ['text'] },
                limit: { context: 400000, output: 128000 },
              },
            },
          },
        })
      }
      if (url === PUBLIC_METADATA_SOURCES.openRouter) {
        return makeJsonResponse({
          data: [
            {
              id: 'openai/gpt-5.2',
              context_length: 400000,
              top_provider: { max_completion_tokens: 128000 },
              reasoning: { supported_efforts: ['low', 'medium', 'high'], default_effort: 'medium' },
            },
          ],
        })
      }
      return makeJsonResponse({})
    }

    const res1 = await refreshPublicMetadataCatalog({ cachePath, fetchImpl: fakeFetch })
    assert.equal(res1.ok, true)
    assert.equal(res1.cached, false)
    assert.equal(fetchCalls, 3)
    assert.deepEqual(res1.errors, {})

    // Verify no leftover .tmp files in directory
    const files = readdirSync(join(dir, 'nested'))
    assert.deepEqual(files, ['catalog-cache.json'])

    // Subsequent call without force uses disk cache without hitting network
    const res2 = await refreshPublicMetadataCatalog({ cachePath, fetchImpl: fakeFetch })
    assert.equal(res2.ok, true)
    assert.equal(res2.cached, true)
    assert.equal(fetchCalls, 3)

    // Sync lookup directly from cachePath
    const hit = lookupPublicModelMetadata('gpt-5.2', { cachePath })
    assert.equal(hit.contextWindow, 400000)
    assert.equal(hit.defaultEffort, 'medium')

    // mtime cache returns exact same object reference when file unchanged
    const loadedA = loadCachedCatalogIndex(cachePath)
    const loadedB = loadCachedCatalogIndex(cachePath)
    assert.strictEqual(loadedA, loadedB)

    // External update with new mtime invalidates in-memory mtime cache
    const updatedIndex = buildUnifiedCatalogIndex({
      modelsDev: {
        'gpt-5.2': { contextWindow: 512000, source: 'models.dev' },
      },
      updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString(),
    })
    writeFileSync(cachePath, JSON.stringify(updatedIndex), 'utf8')
    const futureTime = new Date(Date.now() + 5000)
    utimesSync(cachePath, futureTime, futureTime)

    const loadedC = loadCachedCatalogIndex(cachePath)
    assert.notStrictEqual(loadedC, loadedA)
    assert.equal(loadedC.entries['gpt-5.2'].contextWindow, 512000)

    // Staleness detection
    assert.equal(isCatalogCacheStale(loadedC, DEFAULT_CACHE_TTL_MS), true)
    assert.equal(isCatalogCacheStale(res1.index, DEFAULT_CACHE_TTL_MS), false)
    assert.equal(isCatalogCacheStale(null), true)
    assert.equal(isCatalogCacheStale({ version: 1, updatedAt: new Date().toISOString(), entries: {} }), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('refreshPublicMetadataCatalog handles partial failure (500 + timeout) gracefully and preserves cache on total failure', async () => {
  const dir = makeTempDir()
  const cachePath = join(dir, 'partial-cache.json')
  try {
    // models.dev succeeds, openRouter returns 500, litellm hangs past timeoutMs
    const partialFetch = (url, opts) => {
      if (url === PUBLIC_METADATA_SOURCES.modelsDev) {
        return Promise.resolve(makeJsonResponse({
          deepseek: {
            id: 'deepseek',
            models: {
              'deepseek-v4': {
                id: 'deepseek-v4',
                reasoning: true,
                reasoning_options: [{ type: 'toggle' }],
                modalities: { input: ['text'], output: ['text'] },
                limit: { context: 163840, output: 65536 },
              },
            },
          },
        }))
      }
      if (url === PUBLIC_METADATA_SOURCES.openRouter) {
        return Promise.resolve(makeJsonResponse({ error: 'internal' }, 500))
      }
      // Hang until aborted (testing timeoutMs enforcement)
      return new Promise((_, reject) => {
        opts?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
      })
    }

    const partial = await refreshPublicMetadataCatalog({
      cachePath,
      fetchImpl: partialFetch,
      timeoutMs: 60,
      force: true,
    })

    assert.equal(partial.ok, true)
    assert.equal(partial.counts.modelsDev > 0, true)
    assert.equal(partial.counts.openRouter, 0)
    assert.equal(partial.counts.litellm, 0)
    assert.match(partial.errors.openRouter, /HTTP 500/)
    assert.match(partial.errors.litellm, /Timeout|Aborted/i)

    const hit = lookupPublicModelMetadata('deepseek-v4', { cachePath })
    assert.equal(hit.contextWindow, 163840)
    assert.deepEqual(hit.reasoningEfforts, ['off', 'high'])

    // Now simulate total failure: must return ok: false and NOT clobber existing disk cache
    const failingFetch = async () => makeJsonResponse({ error: 'down' }, 503)
    const totalFail = await refreshPublicMetadataCatalog({
      cachePath,
      fetchImpl: failingFetch,
      force: true,
    })

    assert.equal(totalFail.ok, false)
    assert.ok(totalFail.errors.modelsDev)
    assert.ok(totalFail.errors.openRouter)
    assert.ok(totalFail.errors.litellm)
    assert.equal(totalFail.index?.entries?.['deepseek-v4']?.contextWindow, 163840)

    // Disk cache remains intact
    const stillThere = lookupPublicModelMetadata('deepseek-v4', { cachePath })
    assert.equal(stillThere.contextWindow, 163840)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

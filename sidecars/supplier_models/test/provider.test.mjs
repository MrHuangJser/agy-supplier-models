import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  buildRequestBody,
  cleanImages,
  completeTurn,
  endpointFor,
  extractDelta,
  extractError,
  extractReasoning,
  extractUsage,
  findModel,
  formatProtocolMessages,
  loadCatalog,
  modelReasoningEfforts,
  normalizeMessages,
  publicCatalog,
  reasoningBudget,
  streamCompletion,
  streamTurnWithTools,
  turnBodyFor,
} from '../provider.mjs'

const prevMetadataCacheEnv = process.env.AGY_SUPPLIER_METADATA_CACHE
process.env.AGY_SUPPLIER_METADATA_CACHE = path.join(os.tmpdir(), `agy-prov-no-cache-${process.pid}.json`)

let server
let baseUrl = ''
let handler = (_req, res) => { res.writeHead(404); res.end() }

before(async () => {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => handler(req, res, body))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  await new Promise(resolve => server.close(resolve))
  if (prevMetadataCacheEnv === undefined) delete process.env.AGY_SUPPLIER_METADATA_CACHE
  else process.env.AGY_SUPPLIER_METADATA_CACHE = prevMetadataCacheEnv
})

const mkProviders = (protocol, url = `${baseUrl}/v1`, models = ['m1']) => [
  { id: 'p1', name: 'TestProv', protocol, baseUrl: url, apiKey: 'sk-test-secret-1234', models },
]

describe('provider.mjs catalog and endpoint normalization', () => {
  it('merges local over shared store and replaces models without unioning', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-prov-'))
    const shared = path.join(tmp, 'shared.json')
    const local = path.join(tmp, 'local.json')
    fs.writeFileSync(shared, JSON.stringify({
      providers: [
        { id: 'a', name: 'SharedA', protocol: 'openai', baseUrl: 'https://shared.example/v1', apiKey: 'k1', models: ['old1', 'old2'] },
        { id: 'b', name: 'SharedB', protocol: 'gemini', baseUrl: 'https://gem.example/v1beta', apiKey: 'k2', models: ['g1'] },
      ],
    }))
    fs.writeFileSync(local, JSON.stringify({
      providers: [
        { id: 'a', name: 'LocalA', protocol: 'openai', baseUrl: 'https://local.example/v1', apiKey: 'k_local', models: ['new1'] },
      ],
    }))
    const catalog = loadCatalog({ localStore: local, sharedStore: shared })
    assert.equal(catalog.length, 2)
    const a = catalog.find(p => p.id === 'a')
    assert.equal(a.name, 'LocalA')
    assert.equal(a.baseUrl, 'https://local.example/v1')
    assert.equal(a.apiKey, 'k_local')
    assert.deepEqual(a.models, ['new1'])
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('supports :: inside model names in findModel and publicCatalog', () => {
    const ps = mkProviders('openai', `${baseUrl}/v1`, ['org::model:v1'])
    const pub = publicCatalog(ps)
    assert.equal(pub[0].models[0].ref, 'p1::org::model:v1')
    const found = findModel('p1::org::model:v1', ps)
    assert.equal(found.model, 'org::model:v1')
  })

  it('normalizes endpoint URLs without duplicating paths', () => {
    assert.equal(endpointFor({ protocol: 'openai', baseUrl: 'https://api.ex.com', model: 'm' }).url, 'https://api.ex.com/v1/chat/completions')
    assert.equal(endpointFor({ protocol: 'openai', baseUrl: 'https://api.ex.com/v1', model: 'm' }).url, 'https://api.ex.com/v1/chat/completions')
    assert.equal(endpointFor({ protocol: 'openai', baseUrl: 'https://api.ex.com/v1/chat/completions', model: 'm' }).url, 'https://api.ex.com/v1/chat/completions')
    assert.equal(endpointFor({ protocol: 'openai-responses', baseUrl: 'https://api.ex.com/v1/responses', model: 'm' }).url, 'https://api.ex.com/v1/responses')
    assert.equal(endpointFor({ protocol: 'anthropic', baseUrl: 'https://api.ex.com/v1/messages', model: 'm' }).url, 'https://api.ex.com/v1/messages')
    assert.equal(
      endpointFor({ protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent', model: 'gemini-2.5-pro' }).url,
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    )
  })

  it('preserves modelMeta from shared ai-providers.json and applies per-model maxTokens fallback', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-meta-'))
    const shared = path.join(tmp, 'ai-providers.json')
    const local = path.join(tmp, 'config.json')
    fs.writeFileSync(shared, JSON.stringify({
      providers: [{
        id: 'pt', name: 'PowerTools', protocol: 'openai', baseUrl: 'https://api.ex.com/v1', apiKey: 'k',
        maxTokens: 8192,
        models: ['m1', 'm2', 'm3'],
        modelMeta: {
          m1: { maxTokens: 4096, displayName: 'Model One' },
          m3: { maxTokens: 0 },
        },
      }],
    }))
    const catalog = loadCatalog({ localStore: local, sharedStore: shared })
    const m1 = findModel('pt::m1', catalog)
    const m2 = findModel('pt::m2', catalog)
    const m3 = findModel('pt::m3', catalog)
    assert.equal(m1.maxTokens, 4096)
    assert.equal(m1.meta.displayName, 'Model One')
    assert.equal(m2.maxTokens, 8192)
    assert.equal(m3.maxTokens, undefined)

    fs.writeFileSync(local, JSON.stringify({
      providers: [{
        id: 'pt', name: 'PowerTools', protocol: 'openai', baseUrl: 'https://api.ex.com/v1', apiKey: 'k',
        maxTokens: 0,
        models: ['m2'],
      }],
    }))
    const overridden = loadCatalog({ localStore: local, sharedStore: shared })
    assert.equal(findModel('pt::m2', overridden).maxTokens, undefined)
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('filters shared providers and specific model refs via excludeSharedIds, excludeSharedAll, and excludeRefs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-prov-filter-'))
    const shared = path.join(tmp, 'shared.json')
    const local = path.join(tmp, 'local.json')
    fs.writeFileSync(shared, JSON.stringify({
      providers: [
        { id: 's1', name: 'S1', protocol: 'openai', baseUrl: 'https://s1.example/v1', apiKey: 'k1', models: ['m1', 'm2'] },
        { id: 's2', name: 'S2', protocol: 'gemini', baseUrl: 'https://s2.example/v1beta', apiKey: 'k2', models: ['g1'] },
      ],
    }))
    fs.writeFileSync(local, JSON.stringify({
      excludeSharedIds: ['s2'],
      excludeRefs: ['s1::m1', 'l1::drop'],
      providers: [
        { id: 'l1', name: 'L1', protocol: 'openai', baseUrl: 'https://l1.example/v1', apiKey: 'k3', models: ['keep', 'drop'] },
      ],
    }))
    const filtered = loadCatalog({ localStore: local, sharedStore: shared })
    assert.deepEqual(filtered.map(p => `${p.id}:${p.models.join(',')}`), ['s1:m2', 'l1:keep'])

    fs.writeFileSync(local, JSON.stringify({
      excludeSharedAll: true,
      providers: [
        { id: 'l1', name: 'L1', protocol: 'openai', baseUrl: 'https://l1.example/v1', apiKey: 'k3', models: ['keep'] },
      ],
    }))
    const localOnly = loadCatalog({ localStore: local, sharedStore: shared })
    assert.deepEqual(localOnly.map(p => `${p.id}:${p.models.join(',')}`), ['l1:keep'])
    fs.rmSync(tmp, { recursive: true, force: true })
  })
})

describe('provider.mjs request building and message normalization', () => {
  it('normalizes messages for anthropic and gemini to start with user and alternate', () => {
    const msgs = [
      { role: 'assistant', content: 'stale assistant' },
      { role: 'user', content: 'u1' },
      { role: 'user', content: 'u2' },
      { role: 'assistant', content: 'a1' },
    ]
    const norm = normalizeMessages(msgs, 'anthropic')
    assert.deepEqual(norm, [
      { role: 'user', content: 'u1\n\nu2' },
      { role: 'assistant', content: 'a1' },
    ])
  })

  it('builds protocol-specific bodies properly (including responses summary and optional openai max_tokens)', () => {
    assert.equal(reasoningBudget('xhigh'), 24576)
    const oai = buildRequestBody({ protocol: 'openai', model: 'o3' }, [{ role: 'user', content: 'hi' }], 'sys', 'high')
    assert.equal('max_tokens' in oai, false)
    assert.equal(oai.reasoning_effort, 'high')

    const resp = buildRequestBody({ protocol: 'openai-responses', model: 'gpt-5' }, [{ role: 'user', content: 'hi' }], 'sys', 'high')
    assert.deepEqual(resp.reasoning, { effort: 'high', summary: 'auto' })

    const anth = buildRequestBody({ protocol: 'anthropic', model: 'claude-4' }, [{ role: 'user', content: 'hi' }], 'sys', 'xhigh')
    assert.deepEqual(anth.thinking, { type: 'enabled', budget_tokens: 24576 })
    assert.equal(anth.max_tokens, 28672)
    assert.equal(anth.temperature, 1)

    const gem = buildRequestBody({ protocol: 'gemini', model: 'gemini-2.5' }, [{ role: 'user', content: 'hi' }], 'sys', 'medium')
    assert.deepEqual(gem.generationConfig.thinkingConfig, { thinkingBudget: 8192, includeThoughts: true })
  })

  it('exposes per-model reasoningEfforts from modelMeta and inference, and sanitizes unsupported effort on request', () => {
    const inferred = publicCatalog([{
      id: 'p1', name: 'P1', protocol: 'openai', baseUrl: 'https://api.ex.com/v1', apiKey: 'k',
      models: ['qwen4-35b-a3b', 'dm-auto-model/text.L1', 'kimi-k31', 'deepseek-v4.1-flash'],
    }])
    assert.deepEqual(inferred[0].models.map(m => [m.model, m.reasoningEfforts]), [
      ['qwen4-35b-a3b', ['off', 'low', 'high', 'xhigh']],
      ['dm-auto-model/text.L1', []],
      ['kimi-k31', ['low', 'medium', 'high']],
      ['deepseek-v4.1-flash', ['minimal', 'low', 'medium', 'high', 'max']],
    ])

    const explicit = publicCatalog([{
      id: 'p2', name: 'P2', protocol: 'openai', baseUrl: 'https://api.ex.com/v1', apiKey: 'k',
      models: ['custom-q', 'dsh-style', 'no-think'],
      modelMeta: {
        'custom-q': { reasoningEfforts: ['off', 'low', 'xhigh'] },
        'dsh-style': { reasoningEfforts: { off: null, minimal: 'minimal', high: 'high', max: 'max' } },
        'no-think': { reasoningEfforts: false },
      },
    }])
    assert.deepEqual(explicit[0].models.map(m => [m.model, m.reasoningEfforts]), [
      ['custom-q', ['off', 'low', 'xhigh']],
      ['dsh-style', ['minimal', 'high', 'max']],
      ['no-think', []],
    ])

    const qwenBody = buildRequestBody(
      { protocol: 'openai', model: 'qwen4-35b-a3b', meta: { reasoningEfforts: ['off', 'low', 'high', 'xhigh'] } },
      [{ role: 'user', content: 'hi' }],
      '',
      'medium',
    )
    assert.equal(qwenBody.reasoning_effort, 'high')

    const offBody = buildRequestBody(
      { protocol: 'openai', model: 'qwen4-35b-a3b', meta: { reasoningEfforts: ['off', 'low', 'high', 'xhigh'] } },
      [{ role: 'user', content: 'hi' }],
      '',
      'off',
    )
    assert.equal(offBody.reasoning_effort, 'off')

    const noThinkBody = buildRequestBody(
      { protocol: 'openai', model: 'dm-auto-model/text.L1', meta: { reasoningEfforts: [] } },
      [{ role: 'user', content: 'hi' }],
      '',
      'high',
    )
    assert.equal('reasoning_effort' in noThinkBody, false)
  })
})

describe('provider.mjs streaming, reasoning, and error handling', () => {
  it('streams OpenAI with UTF-8 split, BOM, CRLF, and reasoning_content', async () => {
    handler = (req, res) => {
      assert.equal(req.url, '/v1/chat/completions')
      res.writeHead(200, { 'content-type': 'Text/Event-Stream; charset=utf-8' })
      const bomAndFirst = Buffer.concat([
        Buffer.from('\uFEFFdata: {"choices":[{"delta":{"reasoning_content":"先想"}}]}\r\n\r\n'),
      ])
      const textChunk = Buffer.from('data: {"choices":[{"delta":{"content":"你好世界"}}]}\r\n\r\n')
      res.write(bomAndFirst)
      res.write(textChunk.subarray(0, 42))
      res.write(textChunk.subarray(42))
      res.end('data: {"choices":[{"delta":{"content":"!"}}]}\nevent: done')
    }
    let r = ''
    const full = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
      onReasoning: d => { r += d },
    })
    assert.equal(r, '先想')
    assert.equal(full, '你好世界!')
  })

  it('splits inline <think>...</think> across chunks for OpenAI', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"nk>step1</th"}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"content":"ink>\\nfinal answer"}}]}\n\n')
      res.end('data: [DONE]\n\n')
    }
    let r = '', d = ''
    const full = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
      onReasoning: x => { r += x },
      onDelta: x => { d += x },
    })
    assert.equal(r, 'step1')
    assert.equal(d, 'final answer')
    assert.equal(full, 'final answer')
  })

  it('does not duplicate output_text on OpenAI Responses SSE response.completed and extracts non-streaming reasoning', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"response.reasoning_summary_text.delta","delta":"thought1"}\n\n')
      res.write('data: {"type":"response.output_text.delta","delta":"Hello "}\n\n')
      res.write('data: {"type":"response.output_text.delta","delta":"World"}\n\n')
      res.end('data: {"type":"response.completed","output_text":"Hello World"}\n\n')
    }
    let r = ''
    const full = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai-responses'),
      onReasoning: x => { r += x },
    })
    assert.equal(r, 'thought1')
    assert.equal(full, 'Hello World')

    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        output_text: 'resp answer',
        output: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'ns thought' }] }],
      }))
    }
    let r2 = ''
    const full2 = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai-responses'),
      onReasoning: x => { r2 += x },
    })
    assert.equal(r2, 'ns thought')
    assert.equal(full2, 'resp answer')
  })

  it('rejects incomplete Responses before dispatching tools or reporting success', async () => {
    const opts = {
      providers: mkProviders('openai-responses'), ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
    }
    for (const isStreaming of [false, true]) {
      handler = (_req, res) => {
        const response = {
          status: 'incomplete', incomplete_details: { reason: 'content_filter' },
          output: [{ type: 'function_call', name: 'read_file', arguments: '{}' }],
          output_text: 'Partial answer',
        }
        if (isStreaming) {
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Partial answer' })}\n\n`)
          res.end(`data: ${JSON.stringify({ type: 'response.incomplete', response })}\n\n`)
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify(response))
        }
      }
      await assert.rejects(streamTurnWithTools(opts), /在响应完成前已停止/)
      await assert.rejects(streamCompletion(opts), /在响应完成前已停止/)
    }
  })

  it('rejects truncated Responses tool calls while preserving text-only continuation', async () => {
    const opts = {
      providers: mkProviders('openai-responses'), ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
    }
    for (const isStreaming of [false, true]) {
      for (const hasToolCall of [true, false]) {
        handler = (_req, res) => {
          const tool = { type: 'function_call', id: 'fc1', call_id: 'call1', name: 'read_file', arguments: '{' }
          const response = {
            status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
            output: hasToolCall && !isStreaming ? [tool] : [], output_text: 'Partial text',
          }
          if (isStreaming) {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Partial text' })}\n\n`)
            if (hasToolCall) res.write(`data: ${JSON.stringify({ type: 'response.output_item.added', item: tool })}\n\n`)
            res.end(`data: ${JSON.stringify({ type: 'response.incomplete', response })}\n\n`)
          } else {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(response))
          }
        }
        if (hasToolCall) {
          await assert.rejects(streamTurnWithTools(opts), /未完成工具调用/)
        } else {
          const result = await streamTurnWithTools(opts)
          assert.equal(result.finishReason, 'max_output_tokens')
          assert.equal(result.text, 'Partial text')
          assert.deepEqual(result.toolCalls, [])
        }
      }
    }
  })

  it('extracts Anthropic non-streaming thinking and rejects SSE error events', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        content: [
          { type: 'thinking', thinking: 'deep thought' },
          { type: 'text', text: 'claude answer' },
        ],
      }))
    }
    let r = ''
    const full = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('anthropic'),
      onReasoning: x => { r += x },
    })
    assert.equal(r, 'deep thought')
    assert.equal(full, 'claude answer')

    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n')
    }
    await assert.rejects(streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('anthropic'),
    }), /Overloaded/)
  })

  it('supports Gemini non-streaming JSON arrays and rejects HTTP 200 error payloads', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify([
        { candidates: [{ content: { parts: [{ thought: true, text: 'gem think' }] } }] },
        { candidates: [{ content: { parts: [{ text: 'gem answer' }] } }] },
      ]))
    }
    let r = ''
    const full = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('gemini', `${baseUrl}/v1beta`),
      onReasoning: x => { r += x },
    })
    assert.equal(r, 'gem think')
    assert.equal(full, 'gem answer')

    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'insufficient_quota' } }))
    }
    await assert.rejects(streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
    }), /insufficient_quota/)
  })

  it('throws on empty response and extracts generic relay errors', async () => {
    assert.equal(extractError({ protocol: 'openai' }, { code: 429, msg: 'rate limited' }), 'rate limited')
    assert.equal(extractDelta({ protocol: 'openai-responses' }, { type: 'response.completed', output_text: 'dup' }, { streaming: true }), '')
    assert.equal(extractReasoning({ protocol: 'anthropic' }, { content: [{ type: 'thinking', thinking: 't' }] }), 't')

    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: [DONE]\n\n')
    }
    await assert.rejects(streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
    }), /空内容/)
  })

  it('aborts in-flight stream cleanly', async () => {
    const ac = new AbortController()
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"part1"}}]}\n\n')
      setTimeout(() => ac.abort(new Error('用户停止生成')), 25)
    }
    let partial = ''
    await assert.rejects(streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
      signal: ac.signal,
      onDelta: d => { partial += d },
    }))
    assert.equal(partial, 'part1')
  })

  it('streams tool_calls + text/reasoning deltas in streamTurnWithTools across all 4 protocols', async () => {
    const toolDef = [{ name: 'web_search', description: 'search', parameters: { type: 'object', properties: { query: { type: 'string' } } } }]

    // 1. OpenAI SSE split tool_calls
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"reasoning_content":"think","tool_calls":[{"index":0,"id":"c1","function":{"name":"web_","arguments":"{\\"qu"}}]}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"search","arguments":"ery\\":\\"ai\\"}"}}]}}]}\n\n')
      res.end('data: [DONE]\n\n')
    }
    let rOai = ''
    const oai = await streamTurnWithTools({
      ref: 'p1::m1', messages: [{ role: 'user', content: 'hi' }], tools: toolDef,
      providers: mkProviders('openai'), onReasoning: d => { rOai += d },
    })
    assert.equal(rOai, 'think')
    assert.deepEqual(oai.toolCalls, [{ id: 'c1', name: 'web_search', arguments: { query: 'ai' } }])

    // 2. OpenAI Responses SSE function_call_arguments.delta
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"response.output_item.added","item":{"id":"it1","type":"function_call","call_id":"rc1","name":"web_search","arguments":""}}\n\n')
      res.write('data: {"type":"response.function_call_arguments.delta","item_id":"it1","delta":"{\\"query\\":\\"node\\"}"}\n\n')
      res.end('data: {"type":"response.completed"}\n\n')
    }
    const resp = await streamTurnWithTools({
      ref: 'p1::m1', messages: [{ role: 'user', content: 'hi' }], tools: toolDef,
      providers: mkProviders('openai-responses'),
    })
    assert.deepEqual(resp.toolCalls, [{ id: 'rc1', name: 'web_search', arguments: { query: 'node' } }])

    // 3. Anthropic SSE input_json_delta
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu1","name":"web_search","input":{}}}\n\n')
      res.write('data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"query\\":\\"claude\\"}"}}\n\n')
      res.end('data: {"type":"content_block_stop","index":0}\n\n')
    }
    const anth = await streamTurnWithTools({
      ref: 'p1::m1', messages: [{ role: 'user', content: 'hi' }], tools: toolDef,
      providers: mkProviders('anthropic'),
    })
    assert.deepEqual(anth.toolCalls, [{ id: 'tu1', name: 'web_search', arguments: { query: 'claude' } }])

    // 4. Gemini SSE functionCall
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"gp"},{"functionCall":{"name":"web_search","args":{"query":"gem"}}}]}}]}\n\n')
    }
    const gem = await streamTurnWithTools({
      ref: 'p1::m1', messages: [{ role: 'user', content: 'hi' }], tools: toolDef,
      providers: mkProviders('gemini', `${baseUrl}/v1beta`),
    })
    assert.equal(gem.reasoning, 'gp')
    assert.deepEqual(gem.toolCalls, [{ id: 'gem_fc_0', name: 'web_search', arguments: { query: 'gem' } }])
  })

  it('serializes multimodal image attachments cleanly across all 4 protocols and filters invalid URLs', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    assert.equal(cleanImages([png, 'data:image/png;base64,   ', 'javascript:alert(1)', 'https://evil.test/x.png']).length, 1)
    const msgs = [{ role: 'user', content: 'describe this', images: [png] }]

    const oai = formatProtocolMessages(msgs, 'openai')
    assert.deepEqual(oai[0].content, [
      { type: 'text', text: 'describe this' },
      { type: 'image_url', image_url: { url: png } },
    ])

    const resp = formatProtocolMessages(msgs, 'openai-responses')
    assert.deepEqual(resp[0].content, [
      { type: 'input_text', text: 'describe this' },
      { type: 'input_image', image_url: png },
    ])

    const anth = formatProtocolMessages(msgs, 'anthropic')
    assert.deepEqual(anth[0].content, [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      { type: 'text', text: 'describe this' },
    ])

    const gem = formatProtocolMessages(msgs, 'gemini')
    assert.deepEqual(gem[0].parts, [
      { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
      { text: 'describe this' },
    ])
  })

  it('emits onToolDelta progress while streaming large OpenAI tool_calls arguments', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"write_file","arguments":"{\\"path\\":\\"demo.html\\","}}]}}]}\n\n')
      res.write('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"content\\":\\"<html>AAA</html>\\"}"}}]}}]}\n\n')
      res.end('data: [DONE]\n\n')
    }
    const progress = []
    const res = await streamTurnWithTools({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'build demo' }],
      tools: [{ name: 'write_file', description: 'write', parameters: { type: 'object' } }],
      providers: mkProviders('openai'),
      onToolDelta: info => progress.push(info),
    })
    assert.equal(res.toolCalls[0].name, 'write_file')
    assert.equal(progress.length, 2)
    assert.ok(progress[1].argsChars > progress[0].argsChars)
  })

  it('detects SSE : keepalive comments and enforces keepaliveTimeoutMs when upstream sends only keepalives', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': keepalive\n\n')
      res.write(': keepalive\n\n')
      res.write('data: {"choices":[{"delta":{"content":"finally"}}]}\n\n')
      res.end('data: [DONE]\n\n')
    }
    let connected = 0
    const keepalives = []
    const res = await streamTurnWithTools({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
      onConnected: () => { connected++ },
      onKeepalive: info => keepalives.push(info),
    })
    assert.equal(connected, 1)
    assert.equal(keepalives.length, 2)
    assert.equal(res.text, 'finally')

    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': keepalive\n\n')
      setTimeout(() => {
        res.write(': keepalive\n\n')
        res.end()
      }, 30)
    }
    await assert.rejects(
      streamTurnWithTools({
        ref: 'p1::m1',
        messages: [{ role: 'user', content: 'hi' }],
        providers: mkProviders('openai'),
        keepaliveTimeoutMs: 10,
      }),
      /保活心跳/,
    )
  })
})

describe('provider.mjs rich modelMeta, usage reporting, and multimodal/tool options', () => {
  it('preserves rich modelMeta and prioritizes maxOutputTokens without ever sending contextWindow as output limit', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sup-rich-meta-'))
    const shared = path.join(tmp, 'ai-providers.json')
    const local = path.join(tmp, 'config.json')
    fs.writeFileSync(shared, JSON.stringify({
      providers: [{
        id: 'soul',
        name: 'Soul BCE',
        protocol: 'openai-responses',
        baseUrl: 'https://codes.soulapp-inc.cn/bce/responses',
        apiKey: 'sk-soul',
        maxTokens: 8192,
        models: ['deepseek-v4.1-flash-1214', 'ctx-only-model'],
        modelMeta: {
          'deepseek-v4.1-flash-1214': {
            contextWindow: 1000000,
            maxOutputTokens: 250000,
            supportsImages: true,
            supportsThinking: true,
            thinkingBudget: 16384,
            supportedMimeTypes: { 'image/png': true, 'image/jpeg': true },
            displayName: 'DeepSeek V4.1 Flash',
            tagTitle: 'Soul BCE',
            description: '1M context model',
          },
          'ctx-only-model': {
            maxContextTokens: 1000000,
          },
        },
      }],
    }))
    const catalog = loadCatalog({ localStore: local, sharedStore: shared })
    const ds = findModel('soul::deepseek-v4.1-flash-1214', catalog)
    assert.equal(ds.contextWindow, 1000000)
    assert.equal(ds.maxOutputTokens, 250000)
    assert.equal(ds.meta.displayName, 'DeepSeek V4.1 Flash')
    assert.equal(ds.meta.tagTitle, 'Soul BCE')
    assert.equal(ds.meta.thinkingBudget, 16384)
    assert.equal(ds.meta.supportsImages, true)
    assert.equal(ds.meta.supportsThinking, true)
    assert.deepEqual(ds.meta.supportedMimeTypes, { 'image/png': true, 'image/jpeg': true })

    // Verify endpointFor preserves https://codes.soulapp-inc.cn/bce/responses verbatim
    assert.equal(endpointFor(ds).url, 'https://codes.soulapp-inc.cn/bce/responses')

    // maxOutputTokens takes precedence over provider.maxTokens
    const dsBody = buildRequestBody(ds, [{ role: 'user', content: 'hi' }])
    assert.equal(dsBody.max_output_tokens, 250000)

    // contextWindow is NEVER accidentally sent as max_output_tokens
    const ctxOnly = findModel('soul::ctx-only-model', catalog)
    assert.equal(ctxOnly.contextWindow, 1000000)
    assert.equal(ctxOnly.maxOutputTokens, undefined)
    const ctxBody = buildRequestBody(ctxOnly, [{ role: 'user', content: 'hi' }])
    assert.equal(ctxBody.max_output_tokens, 8192)
    assert.notEqual(ctxBody.max_output_tokens, 1000000)

    // publicCatalog exposes rich metadata
    const pub = publicCatalog(catalog)
    const dsPub = pub[0].models.find(m => m.model === 'deepseek-v4.1-flash-1214')
    assert.equal(dsPub.contextWindow, 1000000)
    assert.equal(dsPub.maxOutputTokens, 250000)
    assert.equal(dsPub.displayName, 'DeepSeek V4.1 Flash')
    assert.equal(dsPub.supportsImages, true)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('reports normalized token usage across all 4 protocols in streamTurnWithTools, streamCompletion, and completeTurn', async () => {
    // 1. OpenAI (streaming + includeUsage)
    let capturedBody = null
    handler = (_req, res, body) => {
      capturedBody = JSON.parse(body)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"hello"}}]}\n\n')
      res.write('data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45,"total_tokens":165,"prompt_tokens_details":{"cached_tokens":30},"completion_tokens_details":{"reasoning_tokens":15}}}\n\n')
      res.end('data: [DONE]\n\n')
    }
    const oaiUsages = []
    const oaiTurn = await streamTurnWithTools({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
      includeUsage: true,
      onUsage: u => oaiUsages.push(u),
    })
    assert.deepEqual(capturedBody.stream_options, { include_usage: true })
    assert.deepEqual(oaiTurn.usage, {
      promptTokens: 120,
      completionTokens: 30,
      thoughtsTokens: 15,
      cachedTokens: 30,
      totalTokens: 165,
    })
    assert.equal(oaiUsages.length, 1)

    let scUsage = null
    const scText = await streamCompletion({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai'),
      includeUsage: true,
      onUsage: u => { scUsage = u },
    })
    assert.equal(scText, 'hello')
    assert.equal(scUsage.totalTokens, 165)

    // 2. OpenAI Responses (response.completed)
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"response.output_text.delta","delta":"ok"}\n\n')
      res.end('data: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":200,"output_tokens":80,"total_tokens":280,"input_tokens_details":{"cached_tokens":50},"output_tokens_details":{"reasoning_tokens":25}}}}\n\n')
    }
    const respTurn = await streamTurnWithTools({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('openai-responses'),
    })
    assert.deepEqual(respTurn.usage, {
      promptTokens: 200,
      completionTokens: 55,
      thoughtsTokens: 25,
      cachedTokens: 50,
      totalTokens: 280,
    })

    // 3. Anthropic (message_start + message_delta merge including cache_read + cache_creation)
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":310,"cache_read_input_tokens":100,"cache_creation_input_tokens":50,"output_tokens":1}}}\n\n')
      res.write('data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n')
      res.write('data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n')
      res.write('data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}\n\n')
      res.end('data: {"type":"message_stop"}\n\n')
    }
    const anthTurn = await streamTurnWithTools({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('anthropic'),
    })
    assert.deepEqual(anthTurn.usage, {
      promptTokens: 460,
      completionTokens: 42,
      thoughtsTokens: 0,
      cachedTokens: 100,
      totalTokens: 502,
    })

    // 4. Gemini (usageMetadata in non-streaming completeTurn)
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 500,
          candidatesTokenCount: 90,
          thoughtsTokenCount: 40,
          cachedContentTokenCount: 150,
          totalTokenCount: 630,
        },
      }))
    }
    const gemTurn = await completeTurn({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'hi' }],
      providers: mkProviders('gemini', `${baseUrl}/v1beta`),
    })
    assert.deepEqual(gemTurn.usage, {
      promptTokens: 500,
      completionTokens: 90,
      thoughtsTokens: 40,
      cachedTokens: 150,
      totalTokens: 630,
    })

    // Sanity check direct extractUsage helper (including reasoning subtraction & Anthropic cache carry-forward)
    assert.equal(extractUsage({ protocol: 'openai' }, { choices: [] }), null)

    assert.deepEqual(
      extractUsage({ protocol: 'openai' }, {
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 400,
          completion_tokens_details: { reasoning_tokens: 350 },
        },
      }),
      {
        promptTokens: 1000,
        completionTokens: 50,
        thoughtsTokens: 350,
        cachedTokens: 0,
        totalTokens: 1400,
      },
    )

    assert.deepEqual(
      extractUsage({ protocol: 'openai-responses' }, {
        response: {
          usage: {
            input_tokens: 100,
            output_tokens: 20,
            output_tokens_details: { reasoning_tokens: 30 },
          },
        },
      }),
      {
        promptTokens: 100,
        completionTokens: 0,
        thoughtsTokens: 30,
        cachedTokens: 0,
        totalTokens: 120,
      },
    )

    const anthStart = extractUsage({ protocol: 'anthropic' }, {
      type: 'message_start',
      message: {
        usage: {
          input_tokens: 500,
          cache_read_input_tokens: 10000,
          cache_creation_input_tokens: 2000,
          output_tokens: 2,
        },
      },
    })
    assert.deepEqual(anthStart, {
      promptTokens: 12500,
      completionTokens: 2,
      thoughtsTokens: 0,
      cachedTokens: 10000,
      totalTokens: 12502,
    })
    const anthDelta = extractUsage({ protocol: 'anthropic' }, {
      type: 'message_delta',
      usage: {
        output_tokens: 120,
        cache_read_input_tokens: 10500,
      },
    }, anthStart)
    assert.deepEqual(anthDelta, {
      promptTokens: 13000,
      completionTokens: 120,
      thoughtsTokens: 0,
      cachedTokens: 10500,
      totalTokens: 13120,
    })
  })

  it('supports maxImages override, allowAllMedia, toolChoice, and responseFormat in turnBodyFor', () => {
    const png = 'data:image/png;base64,iVBORw0KGgo='
    const pdf = 'data:application/pdf;base64,JVBERi0xLjQ='
    const sixPngs = Array.from({ length: 6 }, () => png)

    // Default cap remains 4 for legacy callers
    assert.equal(cleanImages(sixPngs).length, 4)
    assert.equal(cleanImages(sixPngs, { maxImages: 16 }).length, 6)
    assert.equal(cleanImages([pdf]).length, 0)
    assert.equal(cleanImages([pdf], { allowAllMedia: true }).length, 1)

    const tools = [{ name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: {} } }]
    const responseFormat = {
      responseMimeType: 'application/json',
      responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
    }

    const oaiBody = turnBodyFor({ protocol: 'openai', model: 'gpt-4o' }, [{ role: 'user', content: 'hi' }], '', '', tools, true, {
      toolChoice: { name: 'lookup' },
      responseFormat,
      includeUsage: true,
    })
    assert.deepEqual(oaiBody.tool_choice, { type: 'function', function: { name: 'lookup' } })
    assert.equal(oaiBody.response_format.type, 'json_schema')
    assert.deepEqual(oaiBody.stream_options, { include_usage: true })

    const respBody = turnBodyFor({ protocol: 'openai-responses', model: 'gpt-5' }, [{ role: 'user', content: 'hi' }], '', '', tools, true, {
      toolChoice: 'required',
      responseFormat,
    })
    assert.equal(respBody.tool_choice, 'required')
    assert.equal(respBody.text.format.type, 'json_schema')

    const anthBody = turnBodyFor({ protocol: 'anthropic', model: 'claude-4' }, [{ role: 'user', content: 'hi' }], '', '', tools, true, {
      toolChoice: 'required',
    })
    assert.deepEqual(anthBody.tool_choice, { type: 'any' })

    const gemBody = turnBodyFor({ protocol: 'gemini', model: 'gemini-2.5' }, [{ role: 'user', content: 'hi' }], '', '', tools, true, {
      toolChoice: { name: 'lookup' },
      responseFormat,
    })
    assert.deepEqual(gemBody.toolConfig, { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['lookup'] } })
    assert.equal(gemBody.generationConfig.responseMimeType, 'application/json')
  })

  it('tracks parallel openai-responses function_call deltas by output_index and preserves streamed arguments when response.completed omits them', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // Item 0 has no item.id (only call_id + output_index); delta arrives with output_index only
      res.write('data: {"type":"response.output_item.added","output_index":0,"item":{"type":"function_call","call_id":"call_idx_0","name":"read_file","arguments":""}}\n\n')
      res.write('data: {"type":"response.function_call_arguments.delta","output_index":0,"delta":"{\\"path\\":\\"a.txt\\"}"}\n\n')
      // Item 1 has item.id; response.completed omits arguments -> must preserve streamed arguments
      res.write('data: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_idx_1","name":"read_file","arguments":""}}\n\n')
      res.write('data: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":1,"delta":"{\\"path\\":\\"b.txt\\"}"}\n\n')
      res.end('data: {"type":"response.completed","response":{"status":"completed","output":[{"type":"function_call","call_id":"call_idx_0","name":"read_file","arguments":""},{"id":"fc_1","type":"function_call","call_id":"call_idx_1","name":"read_file","arguments":""}]}}\n\n')
    }

    const res = await streamTurnWithTools({
      ref: 'p1::m1',
      messages: [{ role: 'user', content: 'read both' }],
      tools: [{ name: 'read_file', description: 'read', parameters: { type: 'object' } }],
      providers: mkProviders('openai-responses'),
    })
    assert.deepEqual(res.toolCalls, [
      { id: 'call_idx_0', name: 'read_file', arguments: { path: 'a.txt' } },
      { id: 'call_idx_1', name: 'read_file', arguments: { path: 'b.txt' } },
    ])
  })

  it('resolves modelReasoningEfforts with priority explicit modelMeta > provider > public catalog cache > inference fallback', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-prov-meta-cache-'))
    const cachePath = path.join(tmp, 'public-catalog.json')
    fs.writeFileSync(cachePath, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      entries: {
        'gpt-5.2': {
          contextWindow: 400000,
          maxOutputTokens: 128000,
          supportsImages: true,
          supportsThinking: true,
          reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
          defaultEffort: 'medium',
          source: 'models.dev',
        },
        'custom-no-think': {
          contextWindow: 128000,
          supportsThinking: false,
          source: 'models.dev',
        },
      },
    }), 'utf8')

    // 1. Public cache overrides inferReasoningEfforts fallback (gpt-5 inferred is minimal..high; public is off,low,medium,high,xhigh)
    assert.deepEqual(
      modelReasoningEfforts({ id: 'p', name: 'OpenAI', protocol: 'openai' }, 'gpt-5.2', { metadataCachePath: cachePath }),
      ['off', 'low', 'medium', 'high', 'xhigh'],
    )
    // 2. Public cache supportsThinking=false returns [] instead of default inferred efforts
    assert.deepEqual(
      modelReasoningEfforts({ id: 'p', name: 'Custom', protocol: 'openai' }, 'custom-no-think', { metadataCachePath: cachePath }),
      [],
    )
    // 3. Explicit provider.reasoningEfforts overrides public cache
    assert.deepEqual(
      modelReasoningEfforts({ id: 'p', name: 'OpenAI', protocol: 'openai', reasoningEfforts: ['low', 'high'] }, 'gpt-5.2', { metadataCachePath: cachePath }),
      ['low', 'high'],
    )
    // 4. Explicit modelMeta.reasoningEfforts overrides both provider and public cache
    assert.deepEqual(
      modelReasoningEfforts({
        id: 'p',
        name: 'OpenAI',
        protocol: 'openai',
        reasoningEfforts: ['low', 'high'],
        modelMeta: { 'gpt-5.2': { reasoningEfforts: ['minimal', 'max'] } },
      }, 'gpt-5.2', { metadataCachePath: cachePath }),
      ['minimal', 'max'],
    )
    // 5. Missing/corrupt cache safely falls back to inferReasoningEfforts without throwing
    assert.deepEqual(
      modelReasoningEfforts({ id: 'p', name: 'OpenAI', protocol: 'openai' }, 'gpt-5.2', { metadataCachePath: path.join(tmp, 'missing.json') }),
      ['minimal', 'low', 'medium', 'high'],
    )

    fs.rmSync(tmp, { recursive: true, force: true })
  })
})

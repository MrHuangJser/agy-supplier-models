import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

const prevCodecMetadataCacheEnv = process.env.AGY_SUPPLIER_METADATA_CACHE
process.env.AGY_SUPPLIER_METADATA_CACHE = join(tmpdir(), `agy-codec-no-cache-${process.pid}.json`)
import {
  buildCcpaResponseEnvelope,
  buildSupplierGroupedModels,
  buildSupplierIconDetails,
  buildSupplierModelDetails,
  completeCcpaThroughSupplier,
  decodeCcpaGenerateRequest,
  encodeCcpaSseFrame,
  findCollidingBaseModelIds,
  formatHistoryForProtocol,
  inferModelContextLimits,
  normalizeProtoSchema,
  resolveEffectiveReasoning,
  resolveModelIconFamily,
  streamCcpaThroughSupplier,
} from '../ccpa_codec.mjs'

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
  if (prevCodecMetadataCacheEnv === undefined) delete process.env.AGY_SUPPLIER_METADATA_CACHE
  else process.env.AGY_SUPPLIER_METADATA_CACHE = prevCodecMetadataCacheEnv
})

describe('ccpa_codec.mjs protobuf enum & schema decoding', () => {
  it('converts numeric protobuf schema types (1..6) recursively to lowercase JSON Schema strings', () => {
    const protoSchema = {
      type: 6,
      properties: {
        query: { type: 1, description: 'Search text' },
        score: { type: 2 },
        limit: { type: 3 },
        exact: { type: 4 },
        tags: { type: 5, items: { type: 1 } },
        nested: {
          type: 'OBJECT',
          properties: {
            flag: { type: 'BOOLEAN' },
            union: { anyOf: [{ type: 1 }, { type: 3 }] },
          },
          additionalProperties: { type: 2 },
        },
      },
      required: ['query'],
    }
    const normalized = normalizeProtoSchema(protoSchema)
    assert.deepEqual(normalized, {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search text' },
        score: { type: 'number' },
        limit: { type: 'integer' },
        exact: { type: 'boolean' },
        tags: { type: 'array', items: { type: 'string' } },
        nested: {
          type: 'object',
          properties: {
            flag: { type: 'boolean' },
            union: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
          },
          additionalProperties: { type: 'number' },
        },
      },
      required: ['query'],
    })
  })

  it('converts protojson stringified int64 limits and numeric bounds recursively and drops invalid values', () => {
    const schema = {
      type: 6,
      minProperties: '1',
      maxProperties: '5',
      properties: {
        name: {
          type: 1,
          minLength: '1',
          maxLength: '256',
        },
        tags: {
          type: 5,
          minItems: '0',
          maxItems: '10',
          items: {
            type: 1,
            minLength: '2',
            maxLength: 'not-a-number',
          },
        },
        score: {
          type: 2,
          minimum: '0',
          maximum: '100.5',
          exclusiveMinimum: '-1.5',
          exclusiveMaximum: '200',
          multipleOf: '0.5',
        },
        badNumbers: {
          type: 2,
          minLength: '-1',
          maxLength: '1.5',
          minItems: '',
          maxItems: 'abc',
          minProperties: null,
          maxProperties: true,
          minimum: 'NaN',
          maximum: 'Infinity',
          exclusiveMinimum: '',
          exclusiveMaximum: false,
          multipleOf: '0',
        },
      },
      additionalProperties: {
        type: 1,
        minLength: '3',
      },
      $defs: {
        BoundedList: {
          type: 5,
          minItems: '1',
          maxItems: '8',
          prefixItems: [{ type: 1, minLength: '1' }],
        },
      },
      definitions: {
        BoundedObj: {
          type: 6,
          minProperties: '2',
          maxProperties: '4',
          oneOf: [{ type: 6, minProperties: '1' }],
          allOf: [{ type: 6, maxProperties: '3' }],
        },
      },
    }

    assert.deepEqual(normalizeProtoSchema(schema), {
      type: 'object',
      minProperties: 1,
      maxProperties: 5,
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
        },
        tags: {
          type: 'array',
          minItems: 0,
          maxItems: 10,
          items: {
            type: 'string',
            minLength: 2,
          },
        },
        score: {
          type: 'number',
          minimum: 0,
          maximum: 100.5,
          exclusiveMinimum: -1.5,
          exclusiveMaximum: 200,
          multipleOf: 0.5,
        },
        badNumbers: {
          type: 'number',
        },
      },
      additionalProperties: {
        type: 'string',
        minLength: 3,
      },
      $defs: {
        BoundedList: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          prefixItems: [{ type: 'string', minLength: 1 }],
        },
      },
      definitions: {
        BoundedObj: {
          type: 'object',
          minProperties: 2,
          maxProperties: 4,
          oneOf: [{ type: 'object', minProperties: 1 }],
          allOf: [{ type: 'object', maxProperties: 3 }],
        },
      },
    })
  })

  it('sanitizes Gemini-specific keywords (nullable, propertyOrdering, example, empty format/enum, null values, required)', () => {
    const schema = {
      type: 6,
      nullable: true,
      propertyOrdering: ['title', 'count', 'meta'],
      example: { title: 'demo' },
      format: '',
      description: null,
      default: null,
      properties: {
        title: {
          nullable: true,
          type: 1,
          format: '   ',
          pattern: null,
          default: null,
          example: 'hello',
        },
        count: {
          type: 3,
          nullable: false,
          format: 'int64',
          enum: [],
        },
        status: {
          type: 1,
          enum: ['open', 'closed'],
        },
        meta: {
          type: 6,
          properties: null,
          required: null,
          items: null,
          enum: null,
          format: null,
        },
        choice: {
          anyOf: [
            { type: 1, nullable: true, minLength: '1' },
            { type: 5, items: { type: 4, nullable: true }, minItems: '1' },
          ],
        },
      },
      required: ['title', 'title', 'ghostProp', '', 123],
    }

    assert.deepEqual(normalizeProtoSchema(schema), {
      type: 'object',
      properties: {
        title: {
          type: ['string', 'null'],
        },
        count: {
          type: 'integer',
          format: 'int64',
        },
        status: {
          type: 'string',
          enum: ['open', 'closed'],
        },
        meta: {
          type: 'object',
        },
        choice: {
          anyOf: [
            { type: ['string', 'null'], minLength: 1 },
            { type: 'array', items: { type: ['boolean', 'null'] }, minItems: 1 },
          ],
        },
      },
      required: ['title'],
    })

    // Object with required but no properties preserves unique non-empty strings
    assert.deepEqual(normalizeProtoSchema({ type: 6, required: ['a', 'b', 'a', ''] }), {
      type: 'object',
      required: ['a', 'b'],
    })
  })

  it('normalizes full Antigravity-style read_file tool schema into strictly valid JSON Schema', () => {
    const req = {
      request: {
        contents: [{ role: 'user', parts: [{ text: 'read package.json' }] }],
        tools: [{
          functionDeclarations: [{
            name: 'read_file',
            description: 'Read a file from disk',
            parameters: {
              type: 6,
              propertyOrdering: ['Path', 'StartLine', 'EndLine', 'ByteOffset'],
              properties: {
                Path: {
                  type: 1,
                  description: 'Absolute file path',
                  minLength: '1',
                  maxLength: '4096',
                  format: '',
                },
                StartLine: {
                  type: 3,
                  nullable: true,
                  minimum: '1',
                },
                EndLine: {
                  type: 3,
                  nullable: true,
                  minimum: '1',
                },
                ByteOffset: {
                  type: 3,
                  minimum: '0',
                },
              },
              required: ['Path'],
            },
          }],
        }],
      },
    }

    const decoded = decodeCcpaGenerateRequest(req)
    assert.equal(decoded.tools.length, 1)
    assert.deepEqual(decoded.tools[0], {
      name: 'read_file',
      description: 'Read a file from disk',
      parameters: {
        type: 'object',
        properties: {
          Path: {
            type: 'string',
            description: 'Absolute file path',
            minLength: 1,
            maxLength: 4096,
          },
          StartLine: {
            type: ['integer', 'null'],
            minimum: 1,
          },
          EndLine: {
            type: ['integer', 'null'],
            minimum: 1,
          },
          ByteOffset: {
            type: 'integer',
            minimum: 0,
          },
        },
        required: ['Path'],
      },
    })
    assert.equal(typeof decoded.tools[0].parameters.properties.Path.minLength, 'number')
    assert.equal('propertyOrdering' in decoded.tools[0].parameters, false)
    assert.equal('nullable' in decoded.tools[0].parameters.properties.StartLine, false)
    assert.equal('format' in decoded.tools[0].parameters.properties.Path, false)
  })

  it('decodes numeric thinkingLevel (> 4) and numeric toolConfig.functionCallingConfig.mode', () => {
    const req = {
      model: 'supplier::soul/deepseek-v4.1-flash-1214',
      project: 'proj-1',
      requestId: 'req-abc',
      userPromptId: 'prompt-1',
      request: {
        sessionId: 'sess-99',
        systemInstruction: { parts: [{ text: 'You are helpful.' }, { text: 'Be concise.' }] },
        contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
        tools: [{
          functionDeclarations: [{
            name: 'read_file',
            description: 'Read a file',
            parameters: {
              type: 6,
              properties: { path: { type: 1 }, lineCount: { type: 3 } },
              required: ['path'],
            },
          }],
        }],
        toolConfig: {
          functionCallingConfig: { mode: 2, allowedFunctionNames: ['read_file'] },
        },
        generationConfig: {
          maxOutputTokens: 32768,
          thinkingConfig: { thinkingLevel: 5, includeThoughts: true },
        },
      },
    }

    const decoded = decodeCcpaGenerateRequest(req)
    assert.equal(decoded.system, 'You are helpful.\nBe concise.')
    assert.equal(decoded.reasoningEffort, 'xhigh')
    assert.equal(decoded.maxOutputTokens, 32768)
    assert.deepEqual(decoded.toolChoice, { name: 'read_file' })
    assert.equal(decoded.model, 'supplier::soul/deepseek-v4.1-flash-1214')
    assert.equal(decoded.project, 'proj-1')
    assert.equal(decoded.userPromptId, 'prompt-1')
    assert.equal(decoded.sessionId, 'sess-99')
    assert.deepEqual(decoded.tools, [{
      name: 'read_file',
      description: 'Read a file',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, lineCount: { type: 'integer' } },
        required: ['path'],
      },
    }])

    // Also test unwrapped body, mode=1 (AUTO), mode=3 (NONE), thinkingLevel=6 (max), thinkingBudget
    const dAuto = decodeCcpaGenerateRequest({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      toolConfig: { functionCallingConfig: { mode: 1 } },
      generationConfig: { thinkingConfig: { thinkingLevel: 6 } },
    })
    assert.equal(dAuto.toolChoice, 'auto')
    assert.equal(dAuto.reasoningEffort, 'max')

    const dNone = decodeCcpaGenerateRequest({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      toolConfig: { functionCallingConfig: { mode: 3 } },
      generationConfig: { thinkingConfig: { thinkingBudget: 8192 } },
    })
    assert.equal(dNone.toolChoice, 'none')
    assert.equal(dNone.reasoningEffort, 'medium')
  })
})

describe('ccpa_codec.mjs multi-turn tool trajectories & multimodal conversion', () => {
  it('assigns deterministic call_ids and matches functionResponse by id first then FIFO by name across all protocols', () => {
    const ccpaBody = {
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Read a.txt and b.txt and check status' }] },
          {
            role: 'model',
            parts: [
              { text: 'Let me read both files.', thought: true },
              { text: 'Checking files now.' },
              { functionCall: { name: 'read_file', args: { path: 'a.txt' } } },
              { functionCall: { name: 'read_file', args: { path: 'b.txt' } } },
              { functionCall: { id: 'explicit_id_9', name: 'git_status', args: {} } },
            ],
          },
          {
            role: 'user',
            parts: [
              { functionResponse: { name: 'read_file', response: { content: 'AAA' } } },
              { functionResponse: { id: 'explicit_id_9', name: 'git_status', response: { clean: true } } },
              { functionResponse: { name: 'read_file', response: { content: 'BBB' } } },
            ],
          },
        ],
      },
    }

    const decoded = decodeCcpaGenerateRequest(ccpaBody)
    assert.deepEqual(
      decoded.protocolHistory[1].toolCalls.map(tc => [tc.id, tc.name]),
      [
        ['call_1_0', 'read_file'],
        ['call_1_1', 'read_file'],
        ['explicit_id_9', 'git_status'],
      ],
    )
    assert.deepEqual(
      decoded.protocolHistory[2].toolResults.map(tr => [tr.id, tr.name]),
      [
        ['call_1_0', 'read_file'],
        ['explicit_id_9', 'git_status'],
        ['call_1_1', 'read_file'],
      ],
    )

    // 1. openai-responses -> function_call + function_call_output
    const respInput = formatHistoryForProtocol(decoded, 'openai-responses')
    assert.deepEqual(respInput, [
      { role: 'user', content: 'Read a.txt and b.txt and check status' },
      { role: 'assistant', content: 'Checking files now.' },
      { type: 'function_call', call_id: 'call_1_0', name: 'read_file', arguments: '{"path":"a.txt"}' },
      { type: 'function_call', call_id: 'call_1_1', name: 'read_file', arguments: '{"path":"b.txt"}' },
      { type: 'function_call', call_id: 'explicit_id_9', name: 'git_status', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1_0', output: '{"content":"AAA"}' },
      { type: 'function_call_output', call_id: 'explicit_id_9', output: '{"clean":true}' },
      { type: 'function_call_output', call_id: 'call_1_1', output: '{"content":"BBB"}' },
    ])

    // 2. openai -> assistant tool_calls + role: 'tool'
    const oaiMsgs = formatHistoryForProtocol(decoded, 'openai')
    assert.equal(oaiMsgs[1].role, 'assistant')
    assert.equal(oaiMsgs[1].tool_calls.length, 3)
    assert.equal(oaiMsgs[1].tool_calls[0].id, 'call_1_0')
    assert.equal(oaiMsgs[1].tool_calls[2].id, 'explicit_id_9')
    assert.deepEqual(
      oaiMsgs.slice(2).map(m => [m.role, m.tool_call_id, m.content]),
      [
        ['tool', 'call_1_0', '{"content":"AAA"}'],
        ['tool', 'explicit_id_9', '{"clean":true}'],
        ['tool', 'call_1_1', '{"content":"BBB"}'],
      ],
    )

    // 3. anthropic -> tool_use + tool_result
    const anthMsgs = formatHistoryForProtocol(decoded, 'anthropic')
    assert.equal(anthMsgs[1].role, 'assistant')
    assert.deepEqual(
      anthMsgs[1].content.filter(b => b.type === 'tool_use').map(b => [b.id, b.name]),
      [['call_1_0', 'read_file'], ['call_1_1', 'read_file'], ['explicit_id_9', 'git_status']],
    )
    assert.equal(anthMsgs[2].role, 'user')
    assert.deepEqual(
      anthMsgs[2].content.map(b => [b.type, b.tool_use_id]),
      [['tool_result', 'call_1_0'], ['tool_result', 'explicit_id_9'], ['tool_result', 'call_1_1']],
    )

    // 4. gemini -> direct contents passthrough
    const gemContents = formatHistoryForProtocol(decoded, 'gemini')
    assert.equal(gemContents.length, 3)
    assert.equal(gemContents[1].role, 'model')
    assert.equal(gemContents[1].parts[0].thought, true)
  })

  it('converts multimodal inlineData image to openai-responses input_image data URL', () => {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const decoded = decodeCcpaGenerateRequest({
      request: {
        contents: [{
          role: 'user',
          parts: [
            { text: 'What is in this screenshot?' },
            { inlineData: { mimeType: 'image/png', data: pngBase64 } },
          ],
        }],
      },
    })

    const respInput = formatHistoryForProtocol(decoded, 'openai-responses')
    assert.deepEqual(respInput, [{
      role: 'user',
      content: [
        { type: 'input_text', text: 'What is in this screenshot?' },
        { type: 'input_image', image_url: `data:image/png;base64,${pngBase64}` },
      ],
    }])
  })

  it('preserves Antigravity role="model" functionResponse turns (single & parallel) across all 4 protocols', () => {
    const ccpaBody = {
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Check files and board' }] },
          {
            role: 'model',
            parts: [
              { text: 'Running two tools in parallel.', thought: true },
              { functionCall: { id: 'call_00_abc', name: 'run_command', args: { CommandLine: 'echo HI' } }, thoughtSignature: 'sig1' },
              { functionCall: { id: 'call_01_def', name: 'read_board', args: { since: 50 } } },
            ],
          },
          {
            // Real Antigravity language_server emits role: "model" for functionResponse turns!
            role: 'model',
            parts: [
              { functionResponse: { id: 'call_00_abc', name: 'run_command', response: { output: 'HI\n' } } },
              { functionResponse: { id: 'call_01_def', name: 'read_board', response: { output: '{"head":69}' } } },
            ],
          },
        ],
      },
    }

    const decoded = decodeCcpaGenerateRequest(ccpaBody)
    assert.equal(decoded.protocolHistory[2].toolResults.length, 2)

    // 1. openai-responses MUST emit function_call_output for role="model" functionResponse turns
    const respInput = formatHistoryForProtocol(decoded, 'openai-responses')
    assert.deepEqual(respInput, [
      { role: 'user', content: 'Check files and board' },
      { type: 'function_call', call_id: 'call_00_abc', name: 'run_command', arguments: '{"CommandLine":"echo HI"}' },
      { type: 'function_call', call_id: 'call_01_def', name: 'read_board', arguments: '{"since":50}' },
      { type: 'function_call_output', call_id: 'call_00_abc', output: '{"output":"HI\\n"}' },
      { type: 'function_call_output', call_id: 'call_01_def', output: '{"output":"{\\"head\\":69}"}' },
    ])

    // 2. openai Chat Completions MUST emit role="tool" messages
    const oaiMsgs = formatHistoryForProtocol(decoded, 'openai')
    assert.equal(oaiMsgs.length, 4)
    assert.equal(oaiMsgs[1].role, 'assistant')
    assert.equal(oaiMsgs[1].tool_calls.length, 2)
    assert.deepEqual(
      oaiMsgs.slice(2).map(m => [m.role, m.tool_call_id, m.name, m.content]),
      [
        ['tool', 'call_00_abc', 'run_command', '{"output":"HI\\n"}'],
        ['tool', 'call_01_def', 'read_board', '{"output":"{\\"head\\":69}"}'],
      ],
    )

    // 3. anthropic MUST emit tool_result blocks under role="user"
    const anthMsgs = formatHistoryForProtocol(decoded, 'anthropic')
    assert.equal(anthMsgs.length, 3)
    assert.equal(anthMsgs[1].role, 'assistant')
    assert.equal(anthMsgs[2].role, 'user')
    assert.deepEqual(
      anthMsgs[2].content,
      [
        { type: 'tool_result', tool_use_id: 'call_00_abc', content: '{"output":"HI\\n"}' },
        { type: 'tool_result', tool_use_id: 'call_01_def', content: '{"output":"{\\"head\\":69}"}' },
      ],
    )

    // 4. gemini normalizes role="model" functionResponse turn to role="user" for standard Gemini endpoints
    const gemContents = formatHistoryForProtocol(decoded, 'gemini')
    assert.equal(gemContents[1].role, 'model')
    assert.equal(gemContents[2].role, 'user')
  })

  it('extracts functionResponse.parts (base64 text, inline image, fileData) and disambiguates repeated call_ids across turns', () => {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const textBase64 = Buffer.from('hello from parts blob', 'utf8').toString('base64')
    const ccpaBody = {
      request: {
        contents: [
          { role: 'user', parts: [{ text: 'Inspect screenshot and logs' }] },
          { role: 'model', parts: [{ functionCall: { id: 'call_0', name: 'read_file', args: { path: 'a.log' } } }] },
          {
            role: 'model',
            parts: [{
              functionResponse: {
                id: 'call_0',
                name: 'read_file',
                response: {},
                parts: [
                  { inlineData: { mimeType: 'text/plain', data: textBase64 } },
                  { inlineData: { mimeType: 'image/png', data: pngBase64 } },
                  { fileData: { mimeType: 'application/pdf', fileUri: 'gs://bucket/report.pdf' } },
                ],
              },
            }],
          },
          // Second turn reuses identical call_id "call_0" -> must be disambiguated consistently for call + output
          { role: 'model', parts: [{ functionCall: { id: 'call_0', name: 'read_file', args: { path: 'b.log' } } }] },
          { role: 'model', parts: [{ functionResponse: { id: 'call_0', name: 'read_file', response: { output: 'second file' } } }] },
        ],
      },
    }

    const decoded = decodeCcpaGenerateRequest(ccpaBody)
    const respInput = formatHistoryForProtocol(decoded, 'openai-responses')

    assert.equal(respInput[1].type, 'function_call')
    assert.equal(respInput[1].call_id, 'call_0')
    assert.equal(respInput[2].type, 'function_call_output')
    assert.equal(respInput[2].call_id, 'call_0')
    assert.equal(respInput[2].output, 'hello from parts blob\n[fileData application/pdf: gs://bucket/report.pdf]')
    // Inline image from functionResponse.parts attached as follow-up user input_image
    assert.deepEqual(respInput[3], {
      role: 'user',
      content: [{ type: 'input_image', image_url: `data:image/png;base64,${pngBase64}` }],
    })
    // Disambiguated second call_0 matches across function_call and function_call_output
    assert.equal(respInput[4].type, 'function_call')
    assert.equal(respInput[5].type, 'function_call_output')
    assert.notEqual(respInput[4].call_id, 'call_0')
    assert.equal(respInput[4].call_id, respInput[5].call_id)
    assert.equal(respInput[5].output, '{"output":"second file"}')

    // Anthropic embeds inline images directly inside tool_result content blocks
    const anthMsgs = formatHistoryForProtocol(decoded, 'anthropic')
    const firstToolResult = anthMsgs[2].content[0]
    assert.equal(firstToolResult.type, 'tool_result')
    assert.equal(firstToolResult.tool_use_id, 'call_0')
    assert.ok(Array.isArray(firstToolResult.content))
    assert.equal(firstToolResult.content[0].type, 'text')
    assert.equal(firstToolResult.content[1].type, 'image')
    assert.equal(firstToolResult.content[1].source.media_type, 'image/png')
  })
})

describe('ccpa_codec.mjs ModelDetails & SSE/unary streaming through supplier', () => {
  it('builds complete v1internal.ModelDetails for deepseek-v4.1-flash-1214 (1M context, 250K output)', () => {
    const details = buildSupplierModelDetails({
      modelId: 'supplier::soul/deepseek-v4.1-flash-1214',
      ref: 'soul::deepseek-v4.1-flash-1214',
      enumNum: 2500,
      enumName: 'MODEL_PLACEHOLDER_M1500',
      provider: {
        id: 'soul',
        name: 'Soul BCE',
        protocol: 'openai-responses',
        baseUrl: 'https://codes.soulapp-inc.cn/bce/responses',
        models: ['deepseek-v4.1-flash-1214'],
      },
      model: 'deepseek-v4.1-flash-1214',
      meta: {
        contextWindow: 1000000,
        maxOutputTokens: 250000,
        supportsImages: true,
        supportsThinking: true,
        thinkingBudget: 16384,
        displayName: 'DeepSeek V4.1 Flash',
        tagTitle: 'Soul BCE',
        recommended: true,
      },
    })

    assert.equal(details.model, 'MODEL_PLACEHOLDER_M1500')
    assert.equal(details.displayName, 'DeepSeek V4.1 Flash')
    assert.equal(details.apiProvider, 'API_PROVIDER_GOOGLE_GEMINI')
    assert.equal(details.modelProvider, 'MODEL_PROVIDER_GOOGLE')
    assert.equal(details.maxTokens, 1000000)
    // Capped to maxTokens - checkpointMaxTokenLimit (1M - 800k = 200k) so language_server's
    // ClampCheckpointConfigForModelInfo keeps the full 800k checkpoint denominator intact.
    assert.equal(details.maxOutputTokens, 200000)
    assert.equal(details.supportsImages, true)
    assert.equal(details.supportsThinking, true)
    assert.equal(details.thinkingBudget, 16384)
    assert.equal(details.supportsRawThinking, true)
    assert.equal(details.supportsThoughtCirculation, true)
    assert.equal(details.supportedMimeTypes['image/png'], true)
    assert.equal(details.disabled, false)
    assert.equal(details.recommended, true)
    assert.equal(details.tagTitle, 'Soul BCE')
    assert.equal(details.tagDescription, 'Soul BCE · openai-responses · 1M ctx')
    assert.match(details.iconDetails.uri, /^data:image\/svg\+xml;base64,/)
    assert.match(details.iconDetails.darkUri, /^data:image\/svg\+xml;base64,/)
    assert.notEqual(details.iconDetails.uri, details.iconDetails.darkUri)
    assert.deepEqual(details.quotaInfo, { remainingFraction: 1.0 })

    // Default entry without meta.tagTitle or meta.displayName: omits tagTitle, uses concise model name and inferred context
    const nonSubagent = buildSupplierModelDetails({
      enumName: 'MODEL_PLACEHOLDER_M1501',
      provider: { id: 'p', name: 'OpenAI Relay', protocol: 'openai-responses' },
      model: 'gpt-5',
      meta: {},
    }, { exposeToSubagent: false })
    assert.equal(nonSubagent.modelProvider, 'MODEL_PROVIDER_OPENAI')
    assert.equal(nonSubagent.displayName, 'gpt-5')
    assert.equal(nonSubagent.maxTokens, 400000)
    assert.equal(nonSubagent.maxOutputTokens, 128000)
    assert.equal('tagTitle' in nonSubagent, false)
    assert.equal(nonSubagent.tagDescription, 'OpenAI Relay · openai-responses · 400K ctx')
    assert.match(nonSubagent.iconDetails.uri, /^data:image\/svg\+xml;base64,/)
  })

  it('infers 1M context window and output limits when modelMeta is absent', () => {
    assert.deepEqual(inferModelContextLimits('deepseek-v4.1-flash-1214', 'openai-responses'), {
      contextWindow: 1_000_000,
      maxOutputTokens: 250_000,
    })
    assert.deepEqual(inferModelContextLimits('qwen4-35b-a3b', 'openai-responses'), {
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
    })
    assert.deepEqual(inferModelContextLimits('gemini-2.5-pro'), {
      contextWindow: 1_000_000,
      maxOutputTokens: 65_536,
    })
    assert.deepEqual(inferModelContextLimits('gpt-4.1-mini'), {
      contextWindow: 1_000_000,
      maxOutputTokens: 32_768,
    })
    assert.deepEqual(inferModelContextLimits('claude-sonnet-4'), {
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
    })
    assert.deepEqual(inferModelContextLimits('gpt-5-codex'), {
      contextWindow: 400_000,
      maxOutputTokens: 128_000,
    })
    assert.deepEqual(inferModelContextLimits('o3-mini'), {
      contextWindow: 400_000,
      maxOutputTokens: 128_000,
    })
    assert.deepEqual(inferModelContextLimits('qwen-3.5-coder'), {
      contextWindow: 200_000,
      maxOutputTokens: 16_384,
    })

    const dsWithoutMeta = buildSupplierModelDetails({
      modelId: 'deepseek-v4.1-flash-1214',
      enumName: 'MODEL_PLACEHOLDER_M1500',
      provider: { id: 'soul_bce', name: 'Soul BCE', protocol: 'openai-responses' },
      model: 'deepseek-v4.1-flash-1214',
      meta: {},
    })
    assert.equal(dsWithoutMeta.maxTokens, 1_000_000)
    assert.equal(dsWithoutMeta.maxOutputTokens, 200_000)
    assert.equal(dsWithoutMeta.tagDescription, 'Soul BCE · openai-responses · 1M ctx')

    const qwen4WithoutMeta = buildSupplierModelDetails({
      modelId: 'qwen4-35b-a3b',
      enumName: 'MODEL_PLACEHOLDER_M1501',
      provider: { id: 'qwen4', name: 'qwen4', protocol: 'openai-responses' },
      model: 'qwen4-35b-a3b',
      meta: {},
    })
    assert.equal(qwen4WithoutMeta.maxTokens, 1_000_000)
    assert.equal(qwen4WithoutMeta.maxOutputTokens, 65_536)
    assert.equal(qwen4WithoutMeta.tagDescription, 'qwen4 · openai-responses · 1M ctx')
  })

  it('builds thinking-level variants, groupedModels, collision disambiguation, and family SVG icons', () => {
    const soulProvider = {
      id: 'soul_bce',
      name: 'Soul BCE',
      protocol: 'openai-responses',
      models: ['deepseek-v4.1-flash-1214', 'qwen4-35b-a3b', 'gpt-4o'],
      modelMeta: {
        'deepseek-v4.1-flash-1214': {
          displayName: 'DeepSeek V4.1 Flash 1214',
          contextWindow: 1000000,
        },
      },
    }
    const openrouterProvider = {
      id: 'openrouter',
      name: 'OpenRouter',
      protocol: 'openai',
      models: ['gpt-4o', 'qwen4-35b-a3b'],
    }

    const dsEfforts = ['minimal', 'low', 'medium', 'high', 'max']
    const dsHighEntry = {
      modelId: 'deepseek-v4.1-flash-1214-high',
      baseModelId: 'deepseek-v4.1-flash-1214',
      ref: 'soul_bce::deepseek-v4.1-flash-1214',
      effort: 'high',
      defaultEffort: 'max',
      efforts: dsEfforts,
      enumNum: 2500,
      enumName: 'MODEL_PLACEHOLDER_M1500',
      provider: soulProvider,
      model: 'deepseek-v4.1-flash-1214',
      meta: soulProvider.modelMeta['deepseek-v4.1-flash-1214'],
    }
    const dsMinEntry = {
      ...dsHighEntry,
      modelId: 'deepseek-v4.1-flash-1214-minimal',
      effort: 'minimal',
      enumNum: 2501,
      enumName: 'MODEL_PLACEHOLDER_M1501',
    }

    const qwenEfforts = ['off', 'low', 'high', 'xhigh']
    const qwenOffEntry = {
      modelId: 'qwen4-35b-a3b--soul_bce-off',
      baseModelId: 'qwen4-35b-a3b--soul_bce',
      ref: 'soul_bce::qwen4-35b-a3b',
      effort: 'off',
      defaultEffort: 'xhigh',
      efforts: qwenEfforts,
      enumNum: 2502,
      enumName: 'MODEL_PLACEHOLDER_M1502',
      provider: soulProvider,
      model: 'qwen4-35b-a3b',
      meta: {},
    }
    const qwenXhighEntry = {
      ...qwenOffEntry,
      modelId: 'qwen4-35b-a3b--soul_bce-xhigh',
      effort: 'xhigh',
      enumNum: 2503,
      enumName: 'MODEL_PLACEHOLDER_M1503',
    }
    const qwenOrHighEntry = {
      modelId: 'qwen4-35b-a3b--openrouter-high',
      baseModelId: 'qwen4-35b-a3b--openrouter',
      ref: 'openrouter::qwen4-35b-a3b',
      effort: 'high',
      defaultEffort: 'xhigh',
      efforts: qwenEfforts,
      enumNum: 2504,
      enumName: 'MODEL_PLACEHOLDER_M1504',
      provider: openrouterProvider,
      model: 'qwen4-35b-a3b',
      meta: {},
    }
    const gpt4oSoulEntry = {
      modelId: 'gpt-4o--soul_bce',
      baseModelId: 'gpt-4o--soul_bce',
      ref: 'soul_bce::gpt-4o',
      effort: '',
      defaultEffort: '',
      efforts: [],
      enumNum: 2505,
      enumName: 'MODEL_PLACEHOLDER_M1505',
      provider: soulProvider,
      model: 'gpt-4o',
      meta: {},
    }
    const gpt4oOrEntry = {
      modelId: 'gpt-4o--openrouter',
      baseModelId: 'gpt-4o--openrouter',
      ref: 'openrouter::gpt-4o',
      effort: '',
      defaultEffort: '',
      efforts: [],
      enumNum: 2506,
      enumName: 'MODEL_PLACEHOLDER_M1506',
      provider: openrouterProvider,
      model: 'gpt-4o',
      meta: {},
    }

    const allEntries = [
      dsHighEntry,
      dsMinEntry,
      qwenOffEntry,
      qwenXhighEntry,
      qwenOrHighEntry,
      gpt4oSoulEntry,
      gpt4oOrEntry,
    ]
    const colliding = findCollidingBaseModelIds(allEntries)
    assert.equal(colliding.has('deepseek-v4.1-flash-1214'), false)
    assert.equal(colliding.has('qwen4-35b-a3b--soul_bce'), true)
    assert.equal(colliding.has('qwen4-35b-a3b--openrouter'), true)
    assert.equal(colliding.has('gpt-4o--soul_bce'), true)
    assert.equal(colliding.has('gpt-4o--openrouter'), true)

    const dsHighDetails = buildSupplierModelDetails(dsHighEntry)
    assert.equal(dsHighDetails.displayName, 'DeepSeek V4.1 Flash 1214 (High)')
    assert.equal(dsHighDetails.supportsThinking, true)
    assert.equal(dsHighDetails.thinkingBudget, 16384)
    assert.equal(dsHighDetails.thinkingLevel, 4)
    assert.equal('tagTitle' in dsHighDetails, false)
    assert.equal(dsHighDetails.tagDescription, 'Soul BCE · openai-responses · 1M ctx')

    const dsMinDetails = buildSupplierModelDetails(dsMinEntry)
    assert.equal(dsMinDetails.displayName, 'DeepSeek V4.1 Flash 1214 (Minimal)')
    assert.equal(dsMinDetails.thinkingBudget, 1024)
    assert.equal(dsMinDetails.thinkingLevel, 1)

    const qwenOffDetails = buildSupplierModelDetails(qwenOffEntry, { disambiguate: true })
    assert.equal(qwenOffDetails.displayName, 'qwen4-35b-a3b (Soul BCE) (Off)')
    assert.equal(qwenOffDetails.supportsThinking, false)
    assert.equal(qwenOffDetails.thinkingBudget, 0)
    assert.equal('thinkingLevel' in qwenOffDetails, false)

    const qwenXhighDetails = buildSupplierModelDetails(qwenXhighEntry, { disambiguate: true })
    assert.equal(qwenXhighDetails.displayName, 'qwen4-35b-a3b (Soul BCE) (Extra High)')
    assert.equal(qwenXhighDetails.supportsThinking, true)
    assert.equal(qwenXhighDetails.thinkingBudget, 24576)
    assert.equal(qwenXhighDetails.thinkingLevel, 5)

    const gpt4oSoulDetails = buildSupplierModelDetails(gpt4oSoulEntry, { disambiguate: true })
    assert.equal(gpt4oSoulDetails.displayName, 'gpt-4o (Soul BCE)')
    assert.equal(gpt4oSoulDetails.supportsThinking, false)

    // Grouped models: canonical ascending order, highest default effort, no entry for non-reasoning gpt-4o, colliding models disambiguated
    const grouped = buildSupplierGroupedModels(allEntries)
    assert.deepEqual(grouped['deepseek-v4.1-flash-1214'], {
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
    assert.deepEqual(grouped['qwen4-35b-a3b--soul_bce'], {
      displayName: 'qwen4-35b-a3b (Soul BCE)',
      supportedThinkingLevels: [
        { thinkingSuffix: 'off', thinkingDisplayName: 'Off' },
        { thinkingSuffix: 'low', thinkingDisplayName: 'Low' },
        { thinkingSuffix: 'high', thinkingDisplayName: 'High' },
        { thinkingSuffix: 'xhigh', thinkingDisplayName: 'Extra High' },
      ],
      defaultThinkingSuffix: 'xhigh',
    })
    assert.equal(grouped['qwen4-35b-a3b--openrouter'].displayName, 'qwen4-35b-a3b (OpenRouter)')
    assert.equal(grouped['qwen4-35b-a3b--openrouter'].defaultThinkingSuffix, 'xhigh')
    assert.equal('gpt-4o--soul_bce' in grouped, false)
    assert.equal('gpt-4o--openrouter' in grouped, false)

    // When entry.defaultEffort is absent, buildSupplierGroupedModels falls back to the highest supported effort
    const fallbackGrouped = buildSupplierGroupedModels([
      {
        baseModelId: 'kimi-k2.5',
        efforts: ['low', 'medium', 'high'],
        provider: openrouterProvider,
        model: 'kimi-k2.5',
        meta: {},
      },
    ])
    assert.equal(fallbackGrouped['kimi-k2.5'].defaultThinkingSuffix, 'high')

    // Family SVG icon resolution
    assert.equal(resolveModelIconFamily('deepseek-v4.1-flash-1214'), 'deepseek')
    assert.equal(resolveModelIconFamily('qwen4-35b-a3b'), 'qwen')
    assert.equal(resolveModelIconFamily('gpt-5-codex'), 'openai')
    assert.equal(resolveModelIconFamily('o3-mini'), 'openai')
    assert.equal(resolveModelIconFamily('claude-sonnet-4'), 'claude')
    assert.equal(resolveModelIconFamily('kimi-k2.5'), 'kimi')
    assert.equal(resolveModelIconFamily('glm-4.5-air'), 'glm')
    assert.equal(resolveModelIconFamily('custom-local-model', { protocol: 'openai' }), 'generic')
    assert.equal(resolveModelIconFamily('custom-anthropic-model', { protocol: 'anthropic' }), 'claude')

    for (const modelName of ['deepseek-v4', 'qwen4-35b-a3b', 'gpt-5', 'claude-4', 'kimi-k2.5', 'glm-5', 'unknown-model']) {
      const icon = buildSupplierIconDetails(modelName)
      assert.match(icon.uri, /^data:image\/svg\+xml;base64,/)
      assert.match(icon.darkUri, /^data:image\/svg\+xml;base64,/)
      const decodedLight = Buffer.from(icon.uri.split(',')[1], 'base64').toString('utf8')
      const decodedDark = Buffer.from(icon.darkUri.split(',')[1], 'base64').toString('utf8')
      assert.ok(decodedLight.startsWith('<svg '))
      assert.ok(decodedDark.startsWith('<svg '))
      assert.notEqual(decodedLight, decodedDark)
    }
  })

  it('honors effortOverride in streamCcpaThroughSupplier and completeCcpaThroughSupplier (including off)', async () => {
    const capturedBodies = []
    const mockFetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(init.body))
      return new Response(JSON.stringify({
        status: 'completed',
        output_text: 'OK',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
        choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const responsesTarget = {
      id: 'soul',
      name: 'Soul BCE',
      protocol: 'openai-responses',
      baseUrl: 'https://codes.soulapp-inc.cn/bce/responses',
      apiKey: 'sk-test',
      model: 'deepseek-v4.1-flash-1214',
    }
    const ccpaWithHigh = {
      request: {
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: 4 } },
      },
    }

    // Stream override: low overrides client's high
    await streamCcpaThroughSupplier({
      target: responsesTarget,
      ccpaBody: ccpaWithHigh,
      effortOverride: 'low',
      fetchImpl: mockFetch,
    })
    assert.deepEqual(capturedBodies[0].reasoning, { effort: 'low', summary: 'auto' })

    // Unary override: off omits reasoning on openai-responses
    await completeCcpaThroughSupplier({
      target: responsesTarget,
      ccpaBody: ccpaWithHigh,
      effortOverride: 'off',
      fetchImpl: mockFetch,
    })
    assert.equal('reasoning' in capturedBodies[1], false)

    // OpenAI chat completions: qwen4 supports 'off' -> sends reasoning_effort: 'off'
    const qwenOpenAiTarget = {
      id: 'soul',
      name: 'Soul BCE',
      protocol: 'openai',
      baseUrl: 'https://codes.soulapp-inc.cn/v1',
      apiKey: 'sk-test',
      model: 'qwen4-35b-a3b',
    }
    await streamCcpaThroughSupplier({
      target: qwenOpenAiTarget,
      ccpaBody: ccpaWithHigh,
      effortOverride: 'off',
      fetchImpl: mockFetch,
    })
    assert.equal(capturedBodies[2].reasoning_effort, 'off')

    // OpenAI chat completions: deepseek-v4 does not include 'off' -> omits reasoning_effort when off
    const dsOpenAiTarget = {
      ...qwenOpenAiTarget,
      model: 'deepseek-v4.1-flash-1214',
    }
    await streamCcpaThroughSupplier({
      target: dsOpenAiTarget,
      ccpaBody: ccpaWithHigh,
      effortOverride: 'off',
      fetchImpl: mockFetch,
    })
    assert.equal('reasoning_effort' in capturedBodies[3], false)
  })

  it('streams mock openai-responses server (reasoning + text + function_call + usage) to exact v1internal SSE frames without [DONE]', async () => {
    let capturedUpstreamBody = null
    let capturedUrl = ''
    handler = (req, res, body) => {
      capturedUrl = req.url
      capturedUpstreamBody = JSON.parse(body)
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      res.write('data: {"type":"response.reasoning_summary_text.delta","delta":"Step 1: inspect"}\n\n')
      res.write('data: {"type":"response.output_text.delta","delta":"Checking "}\n\n')
      res.write('data: {"type":"response.output_text.delta","delta":"file."}\n\n')
      res.write('data: {"type":"response.output_item.added","item":{"id":"fc_item_1","type":"function_call","call_id":"call_resp_1","name":"read_file","arguments":""}}\n\n')
      res.write('data: {"type":"response.function_call_arguments.delta","item_id":"fc_item_1","delta":"{\\"path\\":\\"README.md\\"}"}\n\n')
      res.end('data: {"type":"response.completed","response":{"status":"completed","output":[{"id":"fc_item_1","type":"function_call","call_id":"call_resp_1","name":"read_file","arguments":"{\\"path\\":\\"README.md\\"}"}],"usage":{"input_tokens":400,"output_tokens":120,"total_tokens":520,"input_tokens_details":{"cached_tokens":64},"output_tokens_details":{"reasoning_tokens":32}}}}\n\n')
    }

    const target = {
      id: 'soul',
      name: 'Soul BCE',
      protocol: 'openai-responses',
      baseUrl: `${baseUrl}/bce/responses`,
      apiKey: 'sk-test',
      model: 'deepseek-v4.1-flash-1214',
      meta: {
        contextWindow: 1000000,
        maxOutputTokens: 250000,
      },
    }

    const ccpaBody = {
      model: 'supplier::soul/deepseek-v4.1-flash-1214',
      requestId: 'trace-xyz-1',
      request: {
        systemInstruction: { parts: [{ text: 'System prompt' }] },
        contents: [{ role: 'user', parts: [{ text: 'Read README.md' }] }],
        tools: [{
          functionDeclarations: [{
            name: 'read_file',
            description: 'Reads a file',
            parameters: { type: 6, properties: { path: { type: 1 } }, required: ['path'] },
          }],
        }],
        generationConfig: {
          thinkingConfig: { thinkingLevel: 4, includeThoughts: true },
        },
      },
    }

    const frames = []
    const summary = await streamCcpaThroughSupplier({
      target,
      ccpaBody,
      onChunk: frame => frames.push(frame),
    })

    // Verify upstream request
    assert.equal(capturedUrl, '/bce/responses')
    assert.equal(capturedUpstreamBody.max_output_tokens, 250000)
    assert.equal(capturedUpstreamBody.instructions, 'System prompt')
    assert.equal(capturedUpstreamBody.tools[0].parameters.type, 'object')
    assert.equal(capturedUpstreamBody.tools[0].parameters.properties.path.type, 'string')

    // Verify clean EOF: NO [DONE] frame emitted
    assert.equal(frames.some(f => f.includes('[DONE]')), false)
    assert.equal(frames.length, 4)

    const parsedFrames = frames.map(f => {
      assert.ok(f.startsWith('data: ') && f.endsWith('\n\n'))
      return JSON.parse(f.slice(6).trim())
    })

    // Frame 0: thought delta
    assert.deepEqual(parsedFrames[0].response.candidates[0].content.parts, [
      { text: 'Step 1: inspect', thought: true },
    ])
    // Frame 1 & 2: text deltas
    assert.deepEqual(parsedFrames[1].response.candidates[0].content.parts, [{ text: 'Checking ' }])
    assert.deepEqual(parsedFrames[2].response.candidates[0].content.parts, [{ text: 'file.' }])
    // Frame 3: final functionCall + finishReason + usageMetadata + traceId
    const finalFrame = parsedFrames[3]
    assert.equal(finalFrame.traceId, 'trace-xyz-1')
    assert.equal(finalFrame.response.modelVersion, 'deepseek-v4.1-flash-1214')
    assert.equal(finalFrame.response.candidates[0].finishReason, 'STOP')
    assert.deepEqual(finalFrame.response.candidates[0].content.parts, [{
      functionCall: {
        id: 'call_resp_1',
        name: 'read_file',
        args: { path: 'README.md' },
      },
    }])
    assert.deepEqual(finalFrame.response.usageMetadata, {
      promptTokenCount: 400,
      candidatesTokenCount: 88,
      totalTokenCount: 520,
      thoughtsTokenCount: 32,
      cachedContentTokenCount: 64,
    })

    // Return summary
    assert.equal(summary.text, 'Checking file.')
    assert.equal(summary.reasoning, 'Step 1: inspect')
    assert.equal(summary.finishReason, 'STOP')
    assert.deepEqual(summary.toolCalls, [{ id: 'call_resp_1', name: 'read_file', arguments: { path: 'README.md' } }])
    assert.equal(summary.usage.totalTokens, 520)
  })

  it('executes unary completeCcpaThroughSupplier using custom fetchImpl and builds v1internal.GenerateContentResponse', async () => {
    const mockFetch = async () => new Response(JSON.stringify({
      status: 'completed',
      output_text: 'Unary OK',
      output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'quick check' }] },
        { type: 'message', content: [{ type: 'output_text', text: 'Unary OK' }] },
      ],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })

    const target = {
      id: 'soul',
      name: 'Soul BCE',
      protocol: 'openai-responses',
      baseUrl: 'https://codes.soulapp-inc.cn/bce/responses',
      apiKey: 'sk-test',
      model: 'deepseek-v4.1-flash-1214',
    }

    const envelope = await completeCcpaThroughSupplier({
      target,
      ccpaBody: {
        requestId: 'unary-1',
        request: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] },
      },
      fetchImpl: mockFetch,
    })

    assert.equal(envelope.traceId, 'unary-1')
    assert.equal(envelope.response.candidates[0].finishReason, 'STOP')
    assert.deepEqual(envelope.response.candidates[0].content.parts, [
      { text: 'quick check', thought: true },
      { text: 'Unary OK' },
    ])
    assert.deepEqual(envelope.response.usageMetadata, {
      promptTokenCount: 10,
      candidatesTokenCount: 5,
      totalTokenCount: 15,
    })

    // Verify encodeCcpaSseFrame + buildCcpaResponseEnvelope directly
    const frame = encodeCcpaSseFrame(buildCcpaResponseEnvelope({ parts: [{ text: 'hi' }], finishReason: 'length' }))
    assert.ok(frame.startsWith('data: ') && frame.endsWith('\n\n'))
    assert.equal(JSON.parse(frame.slice(6)).response.candidates[0].finishReason, 'MAX_TOKENS')
  })

  it('merges public model metadata cache cleanly (explicit meta > public cache > inferred) and guards coarse deepseek-v4/qwen4 fallbacks', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-codec-pub-meta-'))
    const cachePath = join(tmp, 'public-catalog.json')
    writeFileSync(cachePath, JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      entries: {
        'anthropic/claude-opus-4.6': {
          contextWindow: 1000000,
          maxOutputTokens: 128000,
          supportsImages: true,
          supportsPdf: true,
          supportsThinking: true,
          reasoningEfforts: ['off', 'low', 'medium', 'high', 'max'],
          defaultEffort: 'medium',
          source: 'models.dev',
        },
        'openai/o1-text-only': {
          contextWindow: 256000,
          maxOutputTokens: 32768,
          supportsImages: false,
          supportsPdf: false,
          supportsThinking: true,
          source: 'models.dev',
        },
        // Coarse family entry with smaller maxOutputTokens and supportsImages=false
        'deepseek/deepseek-v4': {
          contextWindow: 512000,
          maxOutputTokens: 64000,
          supportsImages: false,
          supportsThinking: true,
          reasoningEfforts: ['low', 'high'],
          defaultEffort: 'high',
          source: 'models.dev',
        },
      },
    }), 'utf8')

    // 1. Direct match from public cache overrides inferred limits (200k/64k -> 1M/128k), adds application/pdf,
    //    and MUST NOT let publicMeta.defaultEffort='medium' downgrade defaultThinkingSuffix below highest ('max')
    const claudeEntry = {
      modelId: 'claude-opus-4-6-max',
      baseModelId: 'claude-opus-4-6',
      ref: 'anth::claude-opus-4-6',
      effort: 'max',
      defaultEffort: 'max',
      efforts: ['off', 'low', 'medium', 'high', 'max'],
      enumName: 'MODEL_PLACEHOLDER_M1510',
      provider: { id: 'anth', name: 'Anthropic', protocol: 'anthropic' },
      model: 'claude-opus-4-6',
      meta: {},
    }
    const claudeDetails = buildSupplierModelDetails(claudeEntry, { metadataCachePath: cachePath })
    assert.equal(claudeDetails.maxTokens, 1000000)
    assert.equal(claudeDetails.maxOutputTokens, 128000)
    assert.equal(claudeDetails.supportsImages, true)
    assert.equal(claudeDetails.supportedMimeTypes['image/png'], true)
    assert.equal(claudeDetails.supportedMimeTypes['application/pdf'], true)

    const grouped = buildSupplierGroupedModels([claudeEntry], { metadataCachePath: cachePath })
    assert.equal(grouped['claude-opus-4-6'].defaultThinkingSuffix, 'max')

    // Explicit user meta.defaultEffort still overrides when valid and supported; invalid values fall back to highest
    const groupedExplicit = buildSupplierGroupedModels([
      { ...claudeEntry, meta: { defaultEffort: 'low' } },
    ], { metadataCachePath: cachePath })
    assert.equal(groupedExplicit['claude-opus-4-6'].defaultThinkingSuffix, 'low')

    const groupedInvalidExplicit = buildSupplierGroupedModels([
      { ...claudeEntry, defaultEffort: '', meta: { defaultEffort: 'nonexistent' } },
    ], { metadataCachePath: cachePath })
    assert.equal(groupedInvalidExplicit['claude-opus-4-6'].defaultThinkingSuffix, 'max')

    // 2. Direct text-only public match sets supportsImages=false and empty supportedMimeTypes
    const textOnlyDetails = buildSupplierModelDetails({
      modelId: 'o1-text-only',
      enumName: 'MODEL_PLACEHOLDER_M1511',
      provider: { id: 'oai', name: 'OpenAI', protocol: 'openai' },
      model: 'o1-text-only',
      meta: {},
    }, { metadataCachePath: cachePath })
    assert.equal(textOnlyDetails.maxTokens, 256000)
    assert.equal(textOnlyDetails.maxOutputTokens, 32768)
    assert.equal(textOnlyDetails.supportsImages, false)
    assert.deepEqual(textOnlyDetails.supportedMimeTypes, {})

    // 3. Explicit modelMeta overrides public cache completely
    const overriddenDetails = buildSupplierModelDetails({
      ...claudeEntry,
      meta: {
        contextWindow: 500000,
        maxOutputTokens: 32000,
        supportsImages: false,
        supportedMimeTypes: { 'text/plain': true },
      },
    }, { metadataCachePath: cachePath })
    assert.equal(overriddenDetails.maxTokens, 500000)
    assert.equal(overriddenDetails.maxOutputTokens, 32000)
    assert.equal(overriddenDetails.supportsImages, false)
    assert.deepEqual(overriddenDetails.supportedMimeTypes, { 'text/plain': true })

    // 4. Coarse fallback for deepseek-v4.1-flash-1214 -> deepseek-v4 MUST NOT regress supportsImages or shrink 1M/250k inferred limits
    const dsDetails = buildSupplierModelDetails({
      modelId: 'deepseek-v4.1-flash-1214-high',
      enumName: 'MODEL_PLACEHOLDER_M1512',
      provider: { id: 'soul', name: 'Soul BCE', protocol: 'openai-responses' },
      model: 'deepseek-v4.1-flash-1214',
      meta: {},
    }, { metadataCachePath: cachePath })
    assert.equal(dsDetails.maxTokens, 1000000)
    assert.equal(dsDetails.maxOutputTokens, 200000)
    assert.equal(dsDetails.supportsImages, true)
    assert.equal(dsDetails.supportedMimeTypes['image/png'], true)

    rmSync(tmp, { recursive: true, force: true })
  })

  it('attaches modelExperiments CASCADE_USE_EXPERIMENT_CHECKPOINTER for 1M and 200k models', () => {
    const parseCheckpointer = details => {
      const raw = details?.modelExperiments?.experiments?.CASCADE_USE_EXPERIMENT_CHECKPOINTER?.stringValue
      assert.equal(typeof raw, 'string')
      return JSON.parse(raw)
    }

    // 1. 1M deepseek-v4.1-flash-1214 (maxTokens=1_000_000, maxOutputTokens=250_000 -> reserve=200_000, limit=800_000)
    const ds1m = buildSupplierModelDetails({
      modelId: 'deepseek-v4.1-flash-1214',
      enumName: 'MODEL_PLACEHOLDER_M1500',
      provider: { id: 'soul_bce', name: 'Soul BCE', protocol: 'openai-responses' },
      model: 'deepseek-v4.1-flash-1214',
      meta: {},
    })
    assert.deepEqual(parseCheckpointer(ds1m), {
      strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL',
      max_token_limit: 800_000,
      token_threshold: 50_000,
      max_overhead_ratio: 0.15,
      enabled: true,
      max_output_tokens: 32_768,
      use_last_planner_model: true,
      use_model_reported_token_count: true,
    })

    // 2. 1M qwen4-35b-a3b (maxTokens=1_000_000, maxOutputTokens=65_536 -> reserve=65_536, limit=min(800_000, 934_464)=800_000)
    const qwen1m = buildSupplierModelDetails({
      modelId: 'qwen4-35b-a3b',
      enumName: 'MODEL_PLACEHOLDER_M1501',
      provider: { id: 'qwen4', name: 'qwen4', protocol: 'openai-responses' },
      model: 'qwen4-35b-a3b',
      meta: {},
    })
    assert.deepEqual(parseCheckpointer(qwen1m), {
      strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL',
      max_token_limit: 800_000,
      token_threshold: 50_000,
      max_overhead_ratio: 0.15,
      enabled: true,
      max_output_tokens: 32_768,
      use_last_planner_model: true,
      use_model_reported_token_count: true,
    })

    // 3. 200k claude-sonnet-4 (maxTokens=200_000, maxOutputTokens=64_000 -> reserve=64_000, limit=136_000, threshold=34_000)
    const claude200k = buildSupplierModelDetails({
      modelId: 'claude-sonnet-4',
      enumName: 'MODEL_PLACEHOLDER_M1502',
      provider: { id: 'anth', name: 'Anthropic', protocol: 'anthropic' },
      model: 'claude-sonnet-4',
      meta: {},
    })
    assert.deepEqual(parseCheckpointer(claude200k), {
      strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL',
      max_token_limit: 136_000,
      token_threshold: 34_000,
      max_overhead_ratio: 0.15,
      enabled: true,
      max_output_tokens: 32_768,
      use_last_planner_model: true,
      use_model_reported_token_count: true,
    })

    // 4. Default 200k / 16384 output model (reserve=40_000, limit=160_000, threshold=40_000, max_output_tokens=16_384)
    const default200k = buildSupplierModelDetails({
      modelId: 'qwen-3.5-coder',
      enumName: 'MODEL_PLACEHOLDER_M1503',
      provider: { id: 'oai', name: 'OpenAI', protocol: 'openai' },
      model: 'qwen-3.5-coder',
      meta: {},
    })
    assert.deepEqual(parseCheckpointer(default200k), {
      strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL',
      max_token_limit: 160_000,
      token_threshold: 40_000,
      max_overhead_ratio: 0.15,
      enabled: true,
      max_output_tokens: 16_384,
      use_last_planner_model: true,
      use_model_reported_token_count: true,
    })
  })

  it('caps reported ModelDetails.maxOutputTokens so language_server clamp preserves full 80% checkpoint limit (fixes 655.4k bug)', async () => {
    const parseCheckpointer = details => JSON.parse(
      details.modelExperiments.experiments.CASCADE_USE_EXPERIMENT_CHECKPOINTER.stringValue,
    )

    // 1. deepseek-v4.1-flash-1214 with models.dev 1,048,576 ctx / 393,216 maxOutputTokens:
    //    checkpointMaxTokenLimit = floor(1_048_576 * 0.8) = 838_860 (838.9k).
    //    Previously reporting 393,216 caused language_server to clamp 838,860 down to 655,360 (655.4k).
    const dsDetails = buildSupplierModelDetails({
      modelId: 'deepseek-v4.1-flash-1214',
      enumName: 'MODEL_PLACEHOLDER_M1500',
      provider: { id: 'soul_bce', name: 'Soul BCE', protocol: 'openai-responses' },
      model: 'deepseek-v4.1-flash-1214',
      meta: {
        contextWindow: 1_048_576,
        maxOutputTokens: 393_216,
      },
    })
    const dsCheckpoint = parseCheckpointer(dsDetails)
    assert.equal(dsDetails.maxTokens, 1_048_576)
    assert.equal(dsCheckpoint.max_token_limit, 838_860)
    assert.equal(dsDetails.maxOutputTokens, 209_716)
    assert.ok(dsDetails.maxTokens - dsDetails.maxOutputTokens >= dsCheckpoint.max_token_limit)
    assert.equal(Math.min(dsCheckpoint.max_token_limit, dsDetails.maxTokens - dsDetails.maxOutputTokens), 838_860)

    // 2. qwen4-35b-a3b with 1,000,000 ctx / 262,144 maxOutputTokens:
    //    checkpointMaxTokenLimit = 800,000 must survive language_server's clamp intact.
    const qwenDetails = buildSupplierModelDetails({
      modelId: 'qwen4-35b-a3b',
      enumName: 'MODEL_PLACEHOLDER_M1501',
      provider: { id: 'qwen4', name: 'qwen4', protocol: 'openai-responses' },
      model: 'qwen4-35b-a3b',
      meta: {
        contextWindow: 1_000_000,
        maxOutputTokens: 262_144,
      },
    })
    const qwenCheckpoint = parseCheckpointer(qwenDetails)
    assert.equal(qwenDetails.maxTokens, 1_000_000)
    assert.equal(qwenCheckpoint.max_token_limit, 800_000)
    assert.equal(qwenDetails.maxOutputTokens, 200_000)
    assert.ok(qwenDetails.maxTokens - qwenDetails.maxOutputTokens >= qwenCheckpoint.max_token_limit)
    assert.equal(Math.min(qwenCheckpoint.max_token_limit, qwenDetails.maxTokens - qwenDetails.maxOutputTokens), 800_000)

    // 3. Upstream request payload still sends full meta.maxOutputTokens (393,216), unaffected by ModelDetails cap.
    let capturedUpstreamBody = null
    await completeCcpaThroughSupplier({
      target: {
        id: 'soul_bce',
        name: 'Soul BCE',
        protocol: 'openai-responses',
        baseUrl: 'https://codes.soulapp-inc.cn/bce/responses',
        apiKey: 'sk-test',
        model: 'deepseek-v4.1-flash-1214',
        meta: {
          contextWindow: 1_048_576,
          maxOutputTokens: 393_216,
        },
      },
      ccpaBody: {
        request: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }] },
      },
      fetchImpl: async (_url, init) => {
        capturedUpstreamBody = JSON.parse(init.body)
        return new Response(JSON.stringify({
          status: 'completed',
          output_text: 'OK',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    assert.equal(capturedUpstreamBody.max_output_tokens, 393_216)
  })

  it('normalizes role="context" and role="developer" to "user" in formatHistoryForProtocol(..., "gemini")', () => {
    const decoded = decodeCcpaGenerateRequest({
      request: {
        contents: [
          { role: 'developer', parts: [{ text: 'Developer instructions' }] },
          { role: 'context', parts: [{ text: '# Resuming from a compaction' }] },
          { role: 'assistant', parts: [{ text: 'Understood.' }] },
          { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_file', args: {} } }] },
          { role: 'model', parts: [{ functionResponse: { id: 'c1', name: 'read_file', response: { ok: true } } }] },
          { role: 'user', parts: [{ text: 'Next step' }] },
        ],
      },
    })
    const gem = formatHistoryForProtocol(decoded, 'gemini')
    assert.deepEqual(gem.map(c => c.role), ['user', 'user', 'model', 'model', 'user', 'user'])
  })

  it('decodes requestType and caps high/xhigh/max reasoning effort on checkpoint requests', async () => {
    const decoded = decodeCcpaGenerateRequest({
      requestType: 'Checkpoint',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'summarize' }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: 6 } },
      },
    })
    assert.equal(decoded.requestType, 'checkpoint')
    assert.equal(decoded.reasoningEffort, 'max')

    // Model supporting medium -> capped to medium
    const dsWithMedium = { protocol: 'openai-responses', model: 'deepseek-v4.1-flash-1214' }
    assert.equal(resolveEffectiveReasoning(dsWithMedium, 'max', 'high', { requestType: 'checkpoint' }), 'medium')
    assert.equal(resolveEffectiveReasoning(dsWithMedium, 'xhigh', '', { requestType: 'checkpoint' }), 'medium')
    assert.equal(resolveEffectiveReasoning(dsWithMedium, 'high', 'max', { requestType: 'agent' }), 'max')
    assert.equal(resolveEffectiveReasoning(dsWithMedium, 'low', 'low', { requestType: 'checkpoint' }), 'low')

    // Model without medium (e.g. DeepSeek V4 with ['off','low','high','max'] or qwen4 ['off','low','high','xhigh']) -> capped to low
    const dsNoMedium = {
      protocol: 'openai-responses',
      model: 'deepseek-v4.1-flash-1214',
      meta: { reasoningEfforts: ['off', 'low', 'high', 'max'] },
    }
    assert.equal(resolveEffectiveReasoning(dsNoMedium, 'high', 'max', { requestType: 'checkpoint' }), 'low')
    assert.equal(resolveEffectiveReasoning(dsNoMedium, 'high', 'high', { requestType: 'checkpoint' }), 'low')
    const qwen4 = { protocol: 'openai-responses', model: 'qwen4-35b-a3b' }
    assert.equal(resolveEffectiveReasoning(qwen4, 'xhigh', 'xhigh', { requestType: 'checkpoint' }), 'low')

    // End-to-end check in streamCcpaThroughSupplier and completeCcpaThroughSupplier
    const capturedBodies = []
    const mockFetch = async (_url, init) => {
      capturedBodies.push(JSON.parse(init.body))
      return new Response(JSON.stringify({
        status: 'completed',
        output_text: 'Summary OK',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Summary OK' }] }],
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const checkpointBody = {
      requestType: 'checkpoint',
      request: {
        contents: [{ role: 'user', parts: [{ text: 'summarize trajectory' }] }],
        generationConfig: { thinkingConfig: { thinkingLevel: 5 } },
      },
    }
    await streamCcpaThroughSupplier({
      target: { ...dsWithMedium, id: 'soul', name: 'Soul BCE', baseUrl: 'https://codes.soulapp-inc.cn/bce/responses', apiKey: 'k' },
      ccpaBody: checkpointBody,
      effortOverride: 'high',
      fetchImpl: mockFetch,
    })
    assert.deepEqual(capturedBodies[0].reasoning, { effort: 'medium', summary: 'auto' })

    await completeCcpaThroughSupplier({
      target: { ...dsNoMedium, id: 'soul', name: 'Soul BCE', baseUrl: 'https://codes.soulapp-inc.cn/bce/responses', apiKey: 'k' },
      ccpaBody: checkpointBody,
      effortOverride: 'max',
      fetchImpl: mockFetch,
    })
    assert.deepEqual(capturedBodies[1].reasoning, { effort: 'low', summary: 'auto' })
  })
})

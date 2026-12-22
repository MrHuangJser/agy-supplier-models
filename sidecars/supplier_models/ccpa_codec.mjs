import { DEFAULT_METADATA_CACHE_PATH, lookupPublicModelMetadata } from './model_metadata_catalog.mjs'
import { sanitizeTieredModelIds } from './ccpa_proto_guard.mjs'
import {
  completeTurn,
  modelReasoningEfforts,
  reasoningBudget,
  streamTurnWithTools,
} from './provider.mjs'
import { pickDefaultEffort } from './slot_registry.mjs'

export { sanitizeTieredModelIds }

export const EFFORT_DISPLAY_NAMES = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
}

export const EFFORT_TO_GEMINI_LEVEL = {
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

const PROTO_SCHEMA_TYPE_NUM = {
  1: 'string',
  2: 'number',
  3: 'integer',
  4: 'boolean',
  5: 'array',
  6: 'object',
  7: 'null',
}

const PROTO_SCHEMA_TYPE_STR = {
  STRING: 'string',
  NUMBER: 'number',
  INTEGER: 'integer',
  BOOLEAN: 'boolean',
  ARRAY: 'array',
  OBJECT: 'object',
  NULL: 'null',
}

const PROTO_TOOL_MODE_NUM = {
  0: undefined,
  1: 'auto',
  2: 'required',
  3: 'none',
  4: 'auto',
}

const PROTO_TOOL_MODE_STR = {
  MODE_UNSPECIFIED: undefined,
  AUTO: 'auto',
  ANY: 'required',
  NONE: 'none',
  VALIDATED: 'auto',
}

const PROTO_THINKING_LEVEL_NUM = {
  0: '',
  1: 'minimal',
  2: 'low',
  3: 'medium',
  4: 'high',
  5: 'xhigh',
  6: 'max',
}

const PROTO_THINKING_LEVEL_STR = {
  THINKING_LEVEL_UNSPECIFIED: '',
  OFF: 'off',
  NONE: 'off',
  MINIMAL: 'minimal',
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  XHIGH: 'xhigh',
  VERY_HIGH: 'xhigh',
  ULTRA: 'max',
  MAX: 'max',
}

function positiveInt(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined
}

function normalizeSchemaType(rawType) {
  if (rawType === undefined || rawType === null) return undefined
  if (typeof rawType === 'number') {
    return PROTO_SCHEMA_TYPE_NUM[rawType]
  }
  const s = String(rawType).trim()
  if (!s) return undefined
  if (/^\d+$/.test(s)) {
    return PROTO_SCHEMA_TYPE_NUM[Number(s)]
  }
  const upper = s.toUpperCase()
  if (upper === 'TYPE_UNSPECIFIED') return undefined
  return PROTO_SCHEMA_TYPE_STR[upper] || s.toLowerCase()
}

const SCHEMA_KEY_ALIASES = {
  min_length: 'minLength',
  max_length: 'maxLength',
  min_items: 'minItems',
  max_items: 'maxItems',
  min_properties: 'minProperties',
  max_properties: 'maxProperties',
  exclusive_minimum: 'exclusiveMinimum',
  exclusive_maximum: 'exclusiveMaximum',
  multiple_of: 'multipleOf',
  any_of: 'anyOf',
  one_of: 'oneOf',
  all_of: 'allOf',
  prefix_items: 'prefixItems',
  additional_properties: 'additionalProperties',
  additional_items: 'additionalItems',
  pattern_properties: 'patternProperties',
  property_ordering: 'propertyOrdering',
}

const NON_NEG_INT_SCHEMA_KEYS = new Set([
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
])

const NUMERIC_SCHEMA_KEYS = new Set([
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
])

const STRIPPED_SCHEMA_KEYS = new Set([
  'nullable',
  'propertyOrdering',
  'example',
])

const SCHEMA_MAP_KEYS = new Set([
  'properties',
  '$defs',
  'definitions',
  'patternProperties',
  'dependentSchemas',
])

const SUBSCHEMA_KEYS = new Set([
  'items',
  'additionalItems',
  'additionalProperties',
  'contains',
  'not',
  'if',
  'then',
  'else',
])

const SCHEMA_ARRAY_KEYS = new Set([
  'anyOf',
  'oneOf',
  'allOf',
  'prefixItems',
])

function parseSchemaNonNegInt(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return undefined
  let raw = value
  if (typeof raw === 'string') {
    raw = raw.trim()
    if (!raw) return undefined
  } else if (typeof raw !== 'number') {
    return undefined
  }
  const n = Number(raw)
  return Number.isFinite(n) && Number.isInteger(n) && n >= 0 ? n : undefined
}

function parseSchemaNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return undefined
  let raw = value
  if (typeof raw === 'string') {
    raw = raw.trim()
    if (!raw) return undefined
  } else if (typeof raw !== 'number') {
    return undefined
  }
  const n = Number(raw)
  return Number.isFinite(n) ? n : undefined
}

export function normalizeProtoSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map(item => normalizeProtoSchema(item))

  const out = {}
  let isNullable = false
  let rawRequired

  for (const [rawKey, val] of Object.entries(schema)) {
    const key = SCHEMA_KEY_ALIASES[rawKey] || rawKey

    if (key === 'nullable') {
      if (val === true) isNullable = true
      continue
    }
    if (STRIPPED_SCHEMA_KEYS.has(key)) {
      continue
    }
    if (val === null || val === undefined) {
      continue
    }
    if (key === 'type') {
      if (Array.isArray(val)) {
        const mapped = [...new Set(val.map(normalizeSchemaType).filter(Boolean))]
        if (mapped.length) out.type = mapped
      } else {
        const mapped = normalizeSchemaType(val)
        if (mapped) out.type = mapped
      }
      continue
    }
    if (NON_NEG_INT_SCHEMA_KEYS.has(key)) {
      const parsed = parseSchemaNonNegInt(val)
      if (parsed !== undefined) out[key] = parsed
      continue
    }
    if (NUMERIC_SCHEMA_KEYS.has(key)) {
      const parsed = parseSchemaNumber(val)
      if (parsed !== undefined && (key !== 'multipleOf' || parsed > 0)) {
        out[key] = parsed
      }
      continue
    }
    if (key === 'format') {
      if (typeof val === 'string') {
        const trimmed = val.trim()
        if (trimmed) out.format = trimmed
      }
      continue
    }
    if (key === 'pattern') {
      if (typeof val === 'string' && val.length > 0) {
        out.pattern = val
      }
      continue
    }
    if (key === 'enum') {
      if (Array.isArray(val)) {
        const cleaned = val.filter(item => item !== undefined)
        if (cleaned.length > 0) out.enum = cleaned
      }
      continue
    }
    if (key === 'required') {
      rawRequired = val
      continue
    }
    if (SCHEMA_MAP_KEYS.has(key)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        const mapOut = {}
        for (const [propName, propSchema] of Object.entries(val)) {
          if (propSchema === null || propSchema === undefined) continue
          if (typeof propSchema === 'object') {
            mapOut[propName] = normalizeProtoSchema(propSchema)
          } else if (typeof propSchema === 'boolean') {
            mapOut[propName] = propSchema
          }
        }
        out[key] = mapOut
      }
      continue
    }
    if (SUBSCHEMA_KEYS.has(key)) {
      if (typeof val === 'object') {
        out[key] = normalizeProtoSchema(val)
      } else if (typeof val === 'boolean') {
        out[key] = val
      }
      continue
    }
    if (SCHEMA_ARRAY_KEYS.has(key)) {
      if (Array.isArray(val)) {
        const items = val
          .filter(item => item !== null && item !== undefined)
          .map(item => (typeof item === 'object' ? normalizeProtoSchema(item) : item))
        if (items.length > 0) out[key] = items
      }
      continue
    }
    out[key] = val
  }

  if (!out.type && out.properties && typeof out.properties === 'object') {
    out.type = 'object'
  }

  if (isNullable && out.type) {
    if (typeof out.type === 'string' && out.type !== 'null' && out.type !== 'object') {
      out.type = [out.type, 'null']
    } else if (Array.isArray(out.type) && !out.type.includes('null') && !(out.type.length === 1 && out.type[0] === 'object')) {
      out.type = [...out.type, 'null']
    }
  }

  if (Array.isArray(rawRequired)) {
    const hasProps = Boolean(out.properties && typeof out.properties === 'object')
    const seen = new Set()
    const cleanedRequired = []
    for (const item of rawRequired) {
      if (typeof item !== 'string' || !item.length) continue
      if (hasProps && !Object.prototype.hasOwnProperty.call(out.properties, item)) continue
      if (seen.has(item)) continue
      seen.add(item)
      cleanedRequired.push(item)
    }
    if (cleanedRequired.length > 0) {
      out.required = cleanedRequired
    }
  }

  return out
}

function normalizeToolMode(rawMode) {
  if (rawMode === undefined || rawMode === null) return undefined
  if (typeof rawMode === 'number') return PROTO_TOOL_MODE_NUM[rawMode]
  const s = String(rawMode).trim()
  if (!s) return undefined
  if (/^\d+$/.test(s)) return PROTO_TOOL_MODE_NUM[Number(s)]
  const upper = s.toUpperCase()
  if (upper in PROTO_TOOL_MODE_STR) return PROTO_TOOL_MODE_STR[upper]
  const lower = s.toLowerCase()
  if (lower === 'auto' || lower === 'none' || lower === 'required') return lower
  return undefined
}

function mapThinkingLevelToEffort(rawLevel) {
  if (rawLevel === undefined || rawLevel === null) return ''
  if (typeof rawLevel === 'number') {
    if (rawLevel in PROTO_THINKING_LEVEL_NUM) return PROTO_THINKING_LEVEL_NUM[rawLevel]
    return rawLevel > 6 ? 'max' : ''
  }
  const s = String(rawLevel).trim()
  if (!s) return ''
  if (/^\d+$/.test(s)) return mapThinkingLevelToEffort(Number(s))
  const upper = s.toUpperCase()
  if (upper in PROTO_THINKING_LEVEL_STR) return PROTO_THINKING_LEVEL_STR[upper]
  return ''
}

function mapThinkingBudgetToEffort(budget) {
  const n = Number(budget)
  if (!Number.isFinite(n)) return ''
  if (n === 0) return 'off'
  if (n < 0) return ''
  if (n <= 1536) return 'minimal'
  if (n <= 4096) return 'low'
  if (n <= 12288) return 'medium'
  if (n <= 20480) return 'high'
  if (n <= 28672) return 'xhigh'
  return 'max'
}

function resolveThinkingEffort(thinkingConfig) {
  if (!thinkingConfig || typeof thinkingConfig !== 'object') return ''
  const rawLevel = thinkingConfig.thinkingLevel ?? thinkingConfig.thinking_level
  const fromLevel = mapThinkingLevelToEffort(rawLevel)
  if (fromLevel) return fromLevel
  const rawBudget = thinkingConfig.thinkingBudget ?? thinkingConfig.thinking_budget
  if (rawBudget !== undefined && rawBudget !== null) {
    return mapThinkingBudgetToEffort(rawBudget)
  }
  return ''
}

function extractSystemText(systemInstruction) {
  if (!systemInstruction) return ''
  if (typeof systemInstruction === 'string') return systemInstruction
  if (Array.isArray(systemInstruction)) {
    return systemInstruction
      .map(item => (typeof item === 'string' ? item : String(item?.text || '')))
      .filter(Boolean)
      .join('\n')
  }
  if (Array.isArray(systemInstruction.parts)) {
    return systemInstruction.parts
      .map(p => (typeof p === 'string' ? p : String(p?.text || '')))
      .filter(Boolean)
      .join('\n')
  }
  if (typeof systemInstruction.text === 'string') return systemInstruction.text
  return ''
}

function serializeToolResponse(response) {
  if (typeof response === 'string') return response
  if (response === undefined || response === null) return ''
  try {
    return JSON.stringify(response)
  } catch {
    return String(response)
  }
}

function isTextLikeMimeType(mimeType) {
  const m = String(mimeType || '').trim().toLowerCase()
  return (
    m.startsWith('text/')
    || m === 'application/json'
    || m === 'application/xml'
    || m === 'application/javascript'
    || m === 'application/x-ndjson'
    || m.endsWith('+json')
    || m.endsWith('+xml')
  )
}

function extractFunctionResponsePayload(fr) {
  const hasResponse = fr?.response !== undefined && fr?.response !== null
  const response = hasResponse ? fr.response : {}
  const isEmptyResponseObj = (
    !hasResponse
    || (typeof response === 'object' && !Array.isArray(response) && Object.keys(response).length === 0)
  )
  const baseText = isEmptyResponseObj ? '' : serializeToolResponse(response)

  const partTexts = []
  const partImages = []
  const rawParts = Array.isArray(fr?.parts) ? fr.parts : []
  for (const fp of rawParts) {
    if (!fp || typeof fp !== 'object') continue
    if (typeof fp.text === 'string' && fp.text.length > 0) {
      partTexts.push(fp.text)
    }
    const inlineData = fp.inlineData || fp.inline_data
    if (inlineData && typeof inlineData === 'object') {
      const mimeType = String(inlineData.mimeType || inlineData.mime_type || '').trim().toLowerCase()
      const rawData = String(inlineData.data || '').replace(/\s+/g, '')
      const displayName = String(inlineData.displayName || inlineData.display_name || '').trim()
      if (mimeType && rawData) {
        if (isTextLikeMimeType(mimeType)) {
          try {
            const decodedText = Buffer.from(rawData, 'base64').toString('utf8')
            if (decodedText) partTexts.push(decodedText)
          } catch {}
        } else if (mimeType.startsWith('image/')) {
          const parsedImg = parseInlineMedia(inlineData)
          if (parsedImg) partImages.push(parsedImg)
        } else {
          partTexts.push(`[inlineData ${mimeType}${displayName ? `: ${displayName}` : ''}]`)
        }
      }
    }
    const fileData = fp.fileData || fp.file_data
    if (fileData && typeof fileData === 'object') {
      const mimeType = String(fileData.mimeType || fileData.mime_type || '').trim()
      const fileUri = String(fileData.fileUri || fileData.file_uri || '').trim()
      const displayName = String(fileData.displayName || fileData.display_name || '').trim()
      if (fileUri || displayName) {
        partTexts.push(`[fileData${mimeType ? ` ${mimeType}` : ''}: ${fileUri || displayName}]`)
      }
    }
  }

  let content = baseText
  if (partTexts.length > 0) {
    const joinedParts = partTexts.join('\n')
    content = content ? `${content}\n${joinedParts}` : joinedParts
  } else if (!content && hasResponse) {
    content = serializeToolResponse(response)
  }

  return { response, content, images: partImages }
}

function parseInlineMedia(inlineData) {
  if (!inlineData || typeof inlineData !== 'object') return null
  const rawMime = String(inlineData.mimeType || inlineData.mime_type || '').trim().toLowerCase()
  const base64 = String(inlineData.data || '').replace(/\s+/g, '')
  if (!rawMime || !base64) return null
  const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
  return {
    mimeType,
    base64,
    dataUrl: `data:${mimeType};base64,${base64}`,
  }
}

export function decodeCcpaGenerateRequest(body) {
  const root = body && typeof body === 'object' ? body : {}
  const req = root.request && typeof root.request === 'object' ? root.request : root

  const system = extractSystemText(req.systemInstruction ?? req.system_instruction)
  const generationConfig = req.generationConfig || req.generation_config || {}
  const thinkingConfig = generationConfig.thinkingConfig || generationConfig.thinking_config || null
  const reasoningEffort = resolveThinkingEffort(thinkingConfig)
  const maxOutputTokens = positiveInt(generationConfig.maxOutputTokens ?? generationConfig.max_output_tokens)

  const responseMimeType = generationConfig.responseMimeType ?? generationConfig.response_mime_type
  const rawRespSchema = generationConfig.responseSchema ?? generationConfig.response_schema
  const responseFormat = (responseMimeType || rawRespSchema)
    ? {
        ...(responseMimeType ? { responseMimeType: String(responseMimeType) } : {}),
        ...(rawRespSchema ? { responseSchema: normalizeProtoSchema(rawRespSchema) } : {}),
      }
    : undefined

  // Flatten and normalize tools
  const tools = []
  const rawTools = Array.isArray(req.tools) ? req.tools : []
  for (const toolEntry of rawTools) {
    if (!toolEntry || typeof toolEntry !== 'object') continue
    const decls = toolEntry.functionDeclarations || toolEntry.function_declarations
    if (Array.isArray(decls)) {
      for (const decl of decls) {
        if (!decl?.name) continue
        const rawParams = decl.parameters ?? decl.parametersJsonSchema ?? decl.parameters_json_schema
        const parameters = rawParams ? normalizeProtoSchema(rawParams) : { type: 'object', properties: {} }
        tools.push({
          name: String(decl.name),
          description: String(decl.description || ''),
          parameters,
        })
      }
    } else if (toolEntry.name) {
      const rawParams = toolEntry.parameters ?? toolEntry.parametersJsonSchema
      tools.push({
        name: String(toolEntry.name),
        description: String(toolEntry.description || ''),
        parameters: rawParams ? normalizeProtoSchema(rawParams) : { type: 'object', properties: {} },
      })
    }
  }

  // Tool config -> toolChoice
  const rawToolConfig = req.toolConfig || req.tool_config
  const fnCfg = rawToolConfig?.functionCallingConfig || rawToolConfig?.function_calling_config
  let toolChoice
  if (fnCfg && typeof fnCfg === 'object') {
    const mode = normalizeToolMode(fnCfg.mode)
    const allowed = Array.isArray(fnCfg.allowedFunctionNames || fnCfg.allowed_function_names)
      ? (fnCfg.allowedFunctionNames || fnCfg.allowed_function_names).map(String).filter(Boolean)
      : []
    if (mode === 'required' && allowed.length === 1) {
      toolChoice = { name: allowed[0] }
    } else if (mode) {
      toolChoice = mode
    }
  }

  // Convert contents with deterministic call_id matching (by id first, then FIFO by function name),
  // disambiguating duplicate call_ids if an upstream provider reuses IDs across turns.
  const rawContents = Array.isArray(req.contents) ? req.contents : []
  const pendingByName = new Map()
  const pendingByRawId = new Map()
  const seenCallIds = new Set()
  const protocolHistory = []
  const messages = []

  const enqueueCallId = (name, rawId, turnIdx, callIdx) => {
    let uniqueId = rawId
    if (seenCallIds.has(uniqueId)) {
      let suffix = 1
      let candidate = `${rawId}__t${turnIdx}_${callIdx}`
      while (seenCallIds.has(candidate)) {
        suffix += 1
        candidate = `${rawId}__t${turnIdx}_${callIdx}_${suffix}`
      }
      uniqueId = candidate
    }
    seenCallIds.add(uniqueId)
    const nameQ = pendingByName.get(name) || []
    nameQ.push(uniqueId)
    pendingByName.set(name, nameQ)
    const idQ = pendingByRawId.get(rawId) || []
    idQ.push(uniqueId)
    pendingByRawId.set(rawId, idQ)
    return uniqueId
  }

  const consumeCallId = (name, explicitId, fallbackId) => {
    const nameQ = name ? pendingByName.get(name) : null
    if (explicitId) {
      const rawIdStr = String(explicitId)
      const idQ = pendingByRawId.get(rawIdStr)
      const resolvedId = idQ && idQ.length ? idQ.shift() : rawIdStr
      if (nameQ && nameQ.length) {
        const idx = nameQ.indexOf(resolvedId)
        if (idx !== -1) nameQ.splice(idx, 1)
      }
      return resolvedId
    }
    if (nameQ && nameQ.length) {
      const resolvedId = nameQ.shift()
      for (const idQ of pendingByRawId.values()) {
        const idx = idQ.indexOf(resolvedId)
        if (idx !== -1) {
          idQ.splice(idx, 1)
          break
        }
      }
      return resolvedId
    }
    return fallbackId
  }

  for (let turnIdx = 0; turnIdx < rawContents.length; turnIdx += 1) {
    const entry = rawContents[turnIdx]
    if (!entry || typeof entry !== 'object') continue
    const rawRole = String(entry.role || 'user').toLowerCase()
    const role = rawRole === 'model' || rawRole === 'assistant' ? 'assistant' : 'user'
    const parts = Array.isArray(entry.parts) ? entry.parts : []

    const textParts = []
    const thoughtParts = []
    let thoughtSignature = ''
    const images = []
    const toolCalls = []
    const toolResults = []

    let callIdx = 0
    let respIdx = 0

    for (const part of parts) {
      if (!part || typeof part !== 'object') continue

      if (part.thoughtSignature || part.thought_signature) {
        thoughtSignature = String(part.thoughtSignature || part.thought_signature)
      }

      const inlineData = part.inlineData || part.inline_data
      if (inlineData) {
        const parsed = parseInlineMedia(inlineData)
        if (parsed) images.push(parsed)
      }

      const fc = part.functionCall || part.function_call
      if (fc && fc.name) {
        const rawId = fc.id ? String(fc.id) : `call_${turnIdx}_${callIdx}`
        const name = String(fc.name)
        const id = enqueueCallId(name, rawId, turnIdx, callIdx)
        callIdx += 1
        const args = fc.args && typeof fc.args === 'object' ? fc.args : {}
        toolCalls.push({ id, name, arguments: args })
        continue
      }

      const fr = part.functionResponse || part.function_response
      if (fr && (fr.name || fr.id)) {
        const name = String(fr.name || '')
        const id = consumeCallId(name, fr.id, `call_resp_${turnIdx}_${respIdx}`)
        respIdx += 1
        const { response, content, images: frImages } = extractFunctionResponsePayload(fr)
        toolResults.push({
          id,
          name,
          response,
          content,
          ...(frImages.length ? { images: frImages } : {}),
        })
        continue
      }

      if (typeof part.text === 'string' && part.text.length > 0) {
        if (part.thought === true) {
          thoughtParts.push(part.text)
        } else {
          textParts.push(part.text)
        }
      }
    }

    const text = textParts.join('')
    const thoughts = thoughtParts.join('')

    if (!text && !thoughts && !images.length && !toolCalls.length && !toolResults.length) continue

    protocolHistory.push({
      role,
      text,
      thoughts,
      ...(thoughtSignature ? { thoughtSignature } : {}),
      images,
      toolCalls,
      toolResults,
    })

    if (text || images.length) {
      messages.push({
        role,
        content: text,
        ...(images.length ? { images: images.map(img => img.dataUrl) } : {}),
      })
    }
  }

  return {
    system,
    messages,
    protocolHistory,
    tools,
    toolChoice,
    generationConfig,
    thinkingConfig,
    reasoningEffort,
    maxOutputTokens,
    responseFormat,
    rawRequest: req,
    model: root.model ?? req.model,
    project: root.project ?? req.project,
    requestId: root.requestId ?? root.request_id,
    requestType: String(root.requestType ?? root.request_type ?? req.requestType ?? req.request_type ?? '').trim().toLowerCase(),
    userPromptId: root.userPromptId ?? root.user_prompt_id,
    sessionId: req.sessionId ?? req.session_id ?? root.sessionId,
  }
}

export function formatHistoryForProtocol(decoded, protocol) {
  const history = Array.isArray(decoded?.protocolHistory) ? decoded.protocolHistory : []

  if (protocol === 'gemini') {
    const rawContents = decoded?.rawRequest?.contents
    if (Array.isArray(rawContents) && rawContents.length) {
      return rawContents.map(c => {
        const parts = Array.isArray(c?.parts) ? c.parts : []
        const hasFuncResp = parts.some(p => p && (p.functionResponse || p.function_response))
        const hasFuncCall = parts.some(p => p && (p.functionCall || p.function_call))
        const rawRole = String(c?.role || 'user').trim().toLowerCase()
        let role = (rawRole === 'model' || rawRole === 'assistant') ? 'model' : 'user'
        if (hasFuncResp && !hasFuncCall && role === 'model') {
          role = 'user'
        }
        return { ...c, role }
      })
    }
    return history.map(turn => {
      const parts = []
      if (turn.thoughts) parts.push({ text: turn.thoughts, thought: true })
      for (const img of turn.images) parts.push({ inlineData: { mimeType: img.mimeType, data: img.base64 } })
      if (turn.text) parts.push({ text: turn.text })
      for (const tc of turn.toolCalls) {
        parts.push({ functionCall: { id: tc.id, name: tc.name, args: tc.arguments || {} } })
      }
      for (const tr of turn.toolResults) {
        parts.push({ functionResponse: { id: tr.id, name: tr.name, response: tr.response ?? { output: tr.content } } })
      }
      const hasOnlyToolResults = turn.toolResults.length > 0 && turn.toolCalls.length === 0 && !turn.thoughts && !turn.text
      const role = hasOnlyToolResults ? 'user' : (turn.role === 'assistant' ? 'model' : 'user')
      return { role, parts }
    })
  }

  if (protocol === 'openai-responses') {
    const input = []
    for (const turn of history) {
      const toolResultImages = turn.toolResults.flatMap(tr => (Array.isArray(tr.images) ? tr.images : []))
      if (turn.role === 'assistant') {
        if (turn.text) {
          input.push({ role: 'assistant', content: turn.text })
        }
        for (const tc of turn.toolCalls) {
          input.push({
            type: 'function_call',
            call_id: tc.id,
            name: tc.name,
            arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
          })
        }
        // Antigravity language_server sends functionResponse turns with role: "model".
        // Always emit function_call_output regardless of entry role!
        for (const tr of turn.toolResults) {
          input.push({
            type: 'function_call_output',
            call_id: tr.id,
            output: tr.content,
          })
        }
        const attachedImages = [...turn.images, ...toolResultImages]
        if (attachedImages.length) {
          input.push({
            role: 'user',
            content: attachedImages.map(img => ({ type: 'input_image', image_url: img.dataUrl })),
          })
        }
      } else {
        for (const tr of turn.toolResults) {
          input.push({
            type: 'function_call_output',
            call_id: tr.id,
            output: tr.content,
          })
        }
        const allImages = [...turn.images, ...toolResultImages]
        if (allImages.length) {
          const content = []
          if (turn.text) content.push({ type: 'input_text', text: turn.text })
          for (const img of allImages) {
            content.push({ type: 'input_image', image_url: img.dataUrl })
          }
          input.push({ role: 'user', content })
        } else if (turn.text) {
          input.push({ role: 'user', content: turn.text })
        }
      }
    }
    return input
  }

  if (protocol === 'openai') {
    const out = []
    for (const turn of history) {
      const toolResultImages = turn.toolResults.flatMap(tr => (Array.isArray(tr.images) ? tr.images : []))
      if (turn.role === 'assistant') {
        if (turn.toolCalls.length) {
          out.push({
            role: 'assistant',
            content: turn.text || null,
            tool_calls: turn.toolCalls.map(tc => ({
              id: tc.id,
              type: 'function',
              function: {
                name: tc.name,
                arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
              },
            })),
          })
        } else if (turn.text) {
          out.push({ role: 'assistant', content: turn.text })
        }
        // Always emit tool results even when Antigravity marks the functionResponse turn role: "model".
        for (const tr of turn.toolResults) {
          out.push({
            role: 'tool',
            tool_call_id: tr.id,
            ...(tr.name ? { name: tr.name } : {}),
            content: tr.content,
          })
        }
        const attachedImages = [...turn.images, ...toolResultImages]
        if (attachedImages.length) {
          out.push({
            role: 'user',
            content: attachedImages.map(img => ({ type: 'image_url', image_url: { url: img.dataUrl } })),
          })
        }
      } else {
        for (const tr of turn.toolResults) {
          out.push({
            role: 'tool',
            tool_call_id: tr.id,
            ...(tr.name ? { name: tr.name } : {}),
            content: tr.content,
          })
        }
        const allImages = [...turn.images, ...toolResultImages]
        if (allImages.length) {
          const content = []
          if (turn.text) content.push({ type: 'text', text: turn.text })
          for (const img of allImages) {
            content.push({ type: 'image_url', image_url: { url: img.dataUrl } })
          }
          out.push({ role: 'user', content })
        } else if (turn.text) {
          out.push({ role: 'user', content: turn.text })
        }
      }
    }
    return out
  }

  // anthropic: alternating user/assistant with content block arrays
  const out = []
  const pushAnthropic = (role, blocks) => {
    if (!blocks.length) return
    if (!out.length && role === 'assistant') return
    const prev = out[out.length - 1]
    if (prev && prev.role === role) {
      prev.content = [...prev.content, ...blocks]
    } else {
      out.push({ role, content: [...blocks] })
    }
  }

  const buildAnthropicToolResultBlock = tr => {
    const trImages = Array.isArray(tr.images) ? tr.images : []
    if (!trImages.length) {
      return {
        type: 'tool_result',
        tool_use_id: tr.id,
        content: tr.content,
      }
    }
    const contentBlocks = []
    if (tr.content) contentBlocks.push({ type: 'text', text: tr.content })
    for (const img of trImages) {
      contentBlocks.push({
        type: 'image',
        source: { type: 'base64', media_type: img.mimeType, data: img.base64 },
      })
    }
    return {
      type: 'tool_result',
      tool_use_id: tr.id,
      content: contentBlocks,
    }
  }

  for (const turn of history) {
    if (turn.role === 'assistant') {
      const assistantBlocks = []
      if (turn.text) assistantBlocks.push({ type: 'text', text: turn.text })
      for (const tc of turn.toolCalls) {
        assistantBlocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {},
        })
      }
      pushAnthropic('assistant', assistantBlocks)

      // Anthropic requires tool_result blocks inside a user turn; emit them even if CCPA role was "model".
      const userBlocks = []
      for (const tr of turn.toolResults) {
        userBlocks.push(buildAnthropicToolResultBlock(tr))
      }
      for (const img of turn.images) {
        userBlocks.push({
          type: 'image',
          source: { type: 'base64', media_type: img.mimeType, data: img.base64 },
        })
      }
      pushAnthropic('user', userBlocks)
    } else {
      const blocks = []
      for (const tr of turn.toolResults) {
        blocks.push(buildAnthropicToolResultBlock(tr))
      }
      for (const img of turn.images) {
        blocks.push({
          type: 'image',
          source: { type: 'base64', media_type: img.mimeType, data: img.base64 },
        })
      }
      if (turn.text) blocks.push({ type: 'text', text: turn.text })
      pushAnthropic('user', blocks)
    }
  }
  return out
}

export function normalizeFinishReason(reason) {
  if (!reason) return ''
  const raw = String(reason).trim()
  if (!raw) return ''
  const lower = raw.toLowerCase()
  if (lower === 'stop' || lower === 'end_turn' || lower === 'completed' || lower === 'tool_calls' || lower === 'tool_use' || lower === 'function_call') {
    return 'STOP'
  }
  if (lower === 'length' || lower === 'max_tokens' || lower === 'max_output_tokens') {
    return 'MAX_TOKENS'
  }
  if (lower === 'content_filter' || lower === 'safety') {
    return 'SAFETY'
  }
  if (lower === 'recitation') {
    return 'RECITATION'
  }
  if (lower === 'malformed_function_call') {
    return 'MALFORMED_FUNCTION_CALL'
  }
  if (/^[A-Z0-9_]+$/.test(raw)) return raw
  return 'STOP'
}

function toCcpaUsageMetadata(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const num = v => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0
  }
  const promptTokenCount = num(usage.promptTokenCount ?? usage.promptTokens)
  const candidatesTokenCount = num(usage.candidatesTokenCount ?? usage.completionTokens)
  const thoughtsTokenCount = num(usage.thoughtsTokenCount ?? usage.thoughtsTokens)
  const cachedContentTokenCount = num(usage.cachedContentTokenCount ?? usage.cachedTokens)
  const totalTokenCount = num(usage.totalTokenCount ?? usage.totalTokens)
    || (promptTokenCount + candidatesTokenCount + thoughtsTokenCount)
  return {
    promptTokenCount,
    candidatesTokenCount,
    totalTokenCount,
    ...(thoughtsTokenCount ? { thoughtsTokenCount } : {}),
    ...(cachedContentTokenCount ? { cachedContentTokenCount } : {}),
  }
}

export function encodeCcpaSseFrame(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`
}

export function buildCcpaResponseEnvelope({ parts = [], finishReason, usage, modelVersion, traceId } = {}) {
  const normalizedFinish = normalizeFinishReason(finishReason)
  const usageMetadata = toCcpaUsageMetadata(usage)
  const candidate = {
    index: 0,
    content: {
      role: 'model',
      parts: Array.isArray(parts) ? parts : [],
    },
    ...(normalizedFinish ? { finishReason: normalizedFinish } : {}),
  }
  const response = {
    candidates: [candidate],
    ...(usageMetadata ? { usageMetadata } : {}),
    ...(modelVersion ? { modelVersion } : {}),
  }
  return {
    response,
    ...(traceId ? { traceId } : {}),
  }
}

export function mapModelProvider(provider, model = '') {
  const protocol = String(provider?.protocol || '').toLowerCase()
  const m = String(model || '').toLowerCase()
  if (protocol === 'anthropic' || /claude/.test(m)) return 'MODEL_PROVIDER_ANTHROPIC'
  if (protocol === 'gemini' || /gemini/.test(m)) return 'MODEL_PROVIDER_GOOGLE'
  if (protocol === 'openai' || protocol === 'openai-responses') return 'MODEL_PROVIDER_OPENAI'
  return 'MODEL_PROVIDER_GOOGLE'
}

function normalizeMimeMap(raw, supportsImages) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const out = {}
    for (const [k, v] of Object.entries(raw)) {
      if (k && typeof v === 'boolean') out[String(k).toLowerCase()] = v
    }
    if (Object.keys(out).length) return out
  }
  if (Array.isArray(raw) && raw.length) {
    const out = {}
    for (const item of raw) {
      const k = String(item || '').trim().toLowerCase()
      if (k) out[k] = true
    }
    if (Object.keys(out).length) return out
  }
  return supportsImages
    ? { 'image/png': true, 'image/jpeg': true, 'image/webp': true, 'image/gif': true }
    : {}
}

function svgDataUri(svg) {
  return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`
}

const FAMILY_SVG_BUILDERS = {
  deepseek: color => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none"><path d="M4.5 13.5c0-4.2 3.3-7.5 7.5-7.5 2.7 0 5.1 1.4 6.4 3.6l1.8-.9c-.4 2.2-1.4 4-3.1 5.2 1 .4 1.9.3 2.4.1-1.3 2.7-4.1 4.5-7.5 4.5-4.2 0-7.5-2.1-7.5-5Z" fill="${color}"/><circle cx="10.2" cy="11.2" r="1.2" fill="#FFFFFF"/></svg>`,
  qwen: color => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none"><path d="M12 2.5 14.8 8.2 21 9.5 16.6 14 17.6 20.2 12 17.3 6.4 20.2 7.4 14 3 9.5 9.2 8.2 12 2.5Z" stroke="${color}" stroke-width="1.8" stroke-linejoin="round"/><circle cx="12" cy="12" r="2.6" fill="${color}"/></svg>`,
  openai: color => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none"><polygon points="12,3 19.8,7.5 19.8,16.5 12,21 4.2,16.5 4.2,7.5" stroke="${color}" stroke-width="1.8" stroke-linejoin="round"/><path d="M12 3v9m7.8-4.5L12 12m7.8 4.5L12 12m0 9v-9m-7.8 4.5L12 12M4.2 7.5 12 12" stroke="${color}" stroke-width="1.4" stroke-linecap="round"/><circle cx="12" cy="12" r="2.2" fill="${color}"/></svg>`,
  claude: color => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4" stroke="${color}" stroke-width="2.1" stroke-linecap="round"/></svg>`,
  kimi: color => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none"><path d="M15.8 4.4A8.2 8.2 0 1 0 19.6 16a6.6 6.6 0 0 1-3.8-11.6Z" fill="${color}"/><path d="M17.5 4.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7.7-1.8Z" fill="${color}"/></svg>`,
  glm: color => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none"><rect x="3.5" y="3.5" width="17" height="17" rx="4" stroke="${color}" stroke-width="1.8"/><path d="M8 8.2h8l-8 7.6h8" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  generic: color => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="24" height="24" fill="none"><rect x="6" y="6" width="12" height="12" rx="2.5" stroke="${color}" stroke-width="1.8"/><path d="M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3" stroke="${color}" stroke-width="1.6" stroke-linecap="round"/><path d="M12 9.2l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2Z" fill="${color}"/></svg>`,
}

const FAMILY_COLORS = {
  deepseek: { light: '#4D6BFE', dark: '#7B93FF' },
  qwen: { light: '#615CED', dark: '#9A95FF' },
  openai: { light: '#18181B', dark: '#F4F4F5' },
  claude: { light: '#D97757', dark: '#E89274' },
  kimi: { light: '#2563EB', dark: '#60A5FA' },
  glm: { light: '#3B5BDB', dark: '#748FFC' },
  generic: { light: '#4B5563', dark: '#D1D5DB' },
}

const FAMILY_ICON_DETAILS = Object.fromEntries(
  Object.entries(FAMILY_SVG_BUILDERS).map(([family, buildSvg]) => {
    const colors = FAMILY_COLORS[family]
    return [
      family,
      Object.freeze({
        uri: svgDataUri(buildSvg(colors.light)),
        darkUri: svgDataUri(buildSvg(colors.dark)),
      }),
    ]
  }),
)

export function resolveModelIconFamily(model = '', provider = {}) {
  const m = String(model || '').trim().toLowerCase()
  const proto = String(provider?.protocol || '').trim().toLowerCase()
  if (/deepseek/.test(m)) return 'deepseek'
  if (/qwen/.test(m)) return 'qwen'
  if (/kimi|moonshot/.test(m)) return 'kimi'
  if (/(?:^|[\/_-])glm(?:[-_.\d]|$)|chatglm/.test(m)) return 'glm'
  if (/claude/.test(m)) return 'claude'
  if (/(?:^|[\/_-])(?:gpt|o[134](?:[-_.]|$)|chatgpt|openai)/.test(m)) return 'openai'
  if (proto === 'anthropic') return 'claude'
  return 'generic'
}

export function buildSupplierIconDetails(model = '', provider = {}, meta = {}) {
  if (meta?.iconDetails && typeof meta.iconDetails === 'object' && typeof meta.iconDetails.uri === 'string' && meta.iconDetails.uri.trim()) {
    const uri = meta.iconDetails.uri.trim()
    const darkUri = typeof meta.iconDetails.darkUri === 'string' && meta.iconDetails.darkUri.trim()
      ? meta.iconDetails.darkUri.trim()
      : uri
    return { uri, darkUri }
  }
  const family = resolveModelIconFamily(model, provider)
  const icon = FAMILY_ICON_DETAILS[family] || FAMILY_ICON_DETAILS.generic
  return { uri: icon.uri, darkUri: icon.darkUri }
}

export function inferModelContextLimits(model, protocol = '') {
  const m = String(model || '').trim()
  if (/(?:^|[\/_-])deepseek[-_.]?v4/i.test(m)) {
    return { contextWindow: 1_000_000, maxOutputTokens: 250_000 }
  }
  if (/(?:^|[\/_-])qwen[-_.]?4\b/i.test(m)) {
    return { contextWindow: 1_000_000, maxOutputTokens: 65_536 }
  }
  if (/(?:^|[\/_-])gemini[-_.]?[234]/i.test(m)) {
    return { contextWindow: 1_000_000, maxOutputTokens: 65_536 }
  }
  if (/(?:^|[\/_-])gpt-4\.1/i.test(m)) {
    return { contextWindow: 1_000_000, maxOutputTokens: 32_768 }
  }
  if (/(?:^|[\/_-])claude[-_.]?(?:3\.7|4|sonnet-4|opus-4|sonnet-5|opus-5)/i.test(m)) {
    return { contextWindow: 200_000, maxOutputTokens: 64_000 }
  }
  if (/(?:^|[\/_-])(?:gpt-5|o[34](?:[-_.]|$))/i.test(m)) {
    return { contextWindow: 400_000, maxOutputTokens: 128_000 }
  }
  return { contextWindow: 200_000, maxOutputTokens: 16_384 }
}

function formatContextWindow(tokens) {
  const n = positiveInt(tokens)
  if (!n) return ''
  if (n >= 1_000_000) {
    const m = n / 1_000_000
    return `${Number.isInteger(m) ? m : m.toFixed(1).replace(/\.0$/, '')}M ctx`
  }
  if (n >= 1_000) {
    return `${Math.round(n / 1_000)}K ctx`
  }
  return `${n} ctx`
}

function rawBaseDisplayNameForEntry(entry) {
  const provider = entry?.provider || {}
  const model = String(entry?.model || '')
  const meta = entry?.meta || provider?.modelMeta?.[model] || {}
  const explicit = typeof meta?.displayName === 'string' ? meta.displayName.trim() : ''
  return explicit || model || String(provider.name || '')
}

export function findCollidingBaseModelIds(entries = []) {
  const labelToBases = new Map()
  const modelToBases = new Map()
  const seenBases = new Set()

  if (!Array.isArray(entries)) return new Set()
  for (const entry of entries) {
    if (!entry) continue
    const baseKey = entry.baseModelId || entry.modelId || entry.ref
    if (!baseKey || seenBases.has(baseKey)) continue
    seenBases.add(baseKey)

    const labelKey = rawBaseDisplayNameForEntry(entry).toLowerCase()
    if (labelKey) {
      const set = labelToBases.get(labelKey) || new Set()
      set.add(baseKey)
      labelToBases.set(labelKey, set)
    }

    const modelKey = String(entry.model || '').trim().toLowerCase()
    if (modelKey) {
      const set = modelToBases.get(modelKey) || new Set()
      set.add(baseKey)
      modelToBases.set(modelKey, set)
    }
  }

  const colliding = new Set()
  for (const set of labelToBases.values()) {
    if (set.size > 1) {
      for (const baseKey of set) colliding.add(baseKey)
    }
  }
  for (const set of modelToBases.values()) {
    if (set.size > 1) {
      for (const baseKey of set) colliding.add(baseKey)
    }
  }
  return colliding
}

function resolveBaseDisplayName(entry, { disambiguate = false } = {}) {
  const provider = entry?.provider || {}
  const base = rawBaseDisplayNameForEntry(entry)
  if (disambiguate) {
    const suffix = String(provider.name || provider.id || '').trim()
    if (suffix && !base.toLowerCase().includes(suffix.toLowerCase())) {
      return `${base} (${suffix})`
    }
  }
  return base
}

function resolvePublicMeta(model, provider = {}, options = {}) {
  if (!model) return null
  try {
    const cachePath = options?.metadataCachePath !== undefined
      ? options.metadataCachePath
      : (process.env.AGY_SUPPLIER_METADATA_CACHE !== undefined
        ? process.env.AGY_SUPPLIER_METADATA_CACHE
        : DEFAULT_METADATA_CACHE_PATH)
    return lookupPublicModelMetadata(String(model), {
      ...(options?.catalogIndex !== undefined ? { index: options.catalogIndex } : {}),
      cachePath,
      providerName: provider?.name,
      protocol: provider?.protocol,
    })
  } catch {
    return null
  }
}

function normalizeModelMatchBase(raw) {
  let s = String(raw || '').trim().toLowerCase()
  const slash = s.lastIndexOf('/')
  if (slash >= 0) s = s.slice(slash + 1)
  s = s.replace(/_+/g, '-').replace(/(\d)\.(\d)/g, '$1-$2')
  s = s
    .replace(/:[a-z0-9._-]+$/i, '')
    .replace(/@[a-z0-9._-]+$/i, '')
    .replace(/[-_](?:20\d{2}[-_]?(?:0[1-9]|1[0-2])[-_]?(?:0[1-9]|[12]\d|3[01]))$/, '')
    .replace(/[-_](?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/, '')
    .replace(/[-_](?:preview|latest|beta|alpha|experimental|exp|stable|rc\d*)$/i, '')
  return s
}

function isDirectPublicMatch(model, publicMeta) {
  if (!publicMeta?.matchedKey) return false
  const a = normalizeModelMatchBase(model)
  const b = normalizeModelMatchBase(publicMeta.matchedKey)
  if (!a || !b) return false
  return a === b || a.replace(/([a-z])-(\d)/g, '$1$2') === b.replace(/([a-z])-(\d)/g, '$1$2')
}

export function buildSupplierModelDetails(
  entry,
  {
    exposeToSubagent = true,
    disambiguate = Boolean(entry?.disambiguate),
    metadataCachePath,
    catalogIndex,
  } = {},
) {
  const provider = entry?.provider || {}
  const model = String(entry?.model || '')
  const meta = entry?.meta || provider?.modelMeta?.[model] || {}
  const lookupOpts = {
    ...(metadataCachePath !== undefined ? { metadataCachePath } : {}),
    ...(catalogIndex !== undefined ? { catalogIndex } : {}),
  }
  const publicMeta = resolvePublicMeta(model, provider, lookupOpts)
  const directPublicMatch = isDirectPublicMatch(model, publicMeta)
  const isProtectedHighCapFamily = /(?:^|[\/_-])(?:deepseek[-_.]?v4|qwen[-_.]?4\b)/i.test(model)

  const baseDisplayName = resolveBaseDisplayName(entry, { disambiguate })
  const efforts = Array.isArray(entry?.efforts) ? entry.efforts : []
  const isEffortVariant = Boolean(entry?.effort && efforts.length >= 2)

  const supportsImages = meta?.supportsImages !== undefined
    ? Boolean(meta.supportsImages)
    : (publicMeta && typeof publicMeta.supportsImages === 'boolean' && (directPublicMatch || (!isProtectedHighCapFamily && publicMeta.supportsImages === true))
      ? publicMeta.supportsImages
      : true)

  let displayName = baseDisplayName
  let supportsThinking
  let thinkingBudget
  let thinkingLevel

  if (isEffortVariant) {
    const effort = String(entry.effort).trim().toLowerCase()
    const effortDisplay = EFFORT_DISPLAY_NAMES[effort] || entry.effort
    displayName = `${baseDisplayName} (${effortDisplay})`
    supportsThinking = effort !== 'off'
    thinkingBudget = effort === 'off' ? 0 : (reasoningBudget(effort) || 8192)
    thinkingLevel = effort === 'off' ? undefined : EFFORT_TO_GEMINI_LEVEL[effort]
  } else {
    supportsThinking = meta?.supportsThinking !== undefined
      ? Boolean(meta.supportsThinking)
      : (publicMeta && typeof publicMeta.supportsThinking === 'boolean' && directPublicMatch
        ? publicMeta.supportsThinking
        : (modelReasoningEfforts(provider, model, lookupOpts).length > 0))
    thinkingBudget = meta?.thinkingBudget !== undefined && Number.isFinite(Number(meta.thinkingBudget))
      ? Math.max(0, Math.floor(Number(meta.thinkingBudget)))
      : 10000
  }

  const inferred = inferModelContextLimits(model, provider?.protocol || '')
  const explicitContextWindow = positiveInt(meta?.contextWindow ?? meta?.maxContextTokens ?? meta?.maxInputTokens)
  const publicContextWindow = positiveInt(publicMeta?.contextWindow)
  const knownContextWindow = explicitContextWindow
    ?? (publicContextWindow !== undefined
      ? (isProtectedHighCapFamily && !directPublicMatch ? Math.max(publicContextWindow, inferred.contextWindow) : publicContextWindow)
      : inferred.contextWindow)
  // Clamp maxTokens to proto int32 non-negative range so protojson.Unmarshal never rejects.
  const maxTokens = Math.min(2_147_483_647, Math.max(0, Math.floor(knownContextWindow)))

  const explicitMaxOutputTokens = positiveInt(
    meta?.maxOutputTokens ?? meta?.max_output_tokens ?? provider?.maxOutputTokens ?? provider?.maxTokens,
  )
  const publicMaxOutputTokens = positiveInt(publicMeta?.maxOutputTokens)
  const maxOutputTokens = explicitMaxOutputTokens
    ?? (publicMaxOutputTokens !== undefined
      ? (isProtectedHighCapFamily && !directPublicMatch ? Math.max(publicMaxOutputTokens, inferred.maxOutputTokens) : publicMaxOutputTokens)
      : inferred.maxOutputTokens)

  let resolvedRawMimeTypes = meta?.supportedMimeTypes
  if (resolvedRawMimeTypes === undefined && publicMeta?.supportedMimeTypes && Object.keys(publicMeta.supportedMimeTypes).length > 0) {
    if (directPublicMatch) {
      resolvedRawMimeTypes = publicMeta.supportedMimeTypes
    } else if (supportsImages) {
      resolvedRawMimeTypes = {
        'image/png': true,
        'image/jpeg': true,
        'image/webp': true,
        'image/gif': true,
        ...publicMeta.supportedMimeTypes,
      }
    }
  }

  const explicitTagTitle = typeof meta?.tagTitle === 'string' ? meta.tagTitle.trim() : ''
  const explicitTagDescription = typeof meta?.tagDescription === 'string' ? meta.tagDescription.trim() : ''
  const tagDescriptionParts = [
    provider.name,
    provider.protocol,
    formatContextWindow(maxTokens),
  ].filter(Boolean)
  const tagDescription = explicitTagDescription || tagDescriptionParts.join(' · ')
  const iconDetails = buildSupplierIconDetails(model, provider, meta)
  const reserve = Math.max(Math.min(maxOutputTokens, 200_000), 40_000)
  const checkpointMaxTokenLimit = Math.max(32_000, Math.min(Math.floor(maxTokens * 0.8), maxTokens - reserve))
  const checkpointTokenThreshold = Math.min(50_000, Math.max(8_000, Math.floor(checkpointMaxTokenLimit * 0.25)))
  const checkpointMaxOutputTokens = Math.min(maxOutputTokens, 32_768)
  const reportedMaxOutputTokens = Math.min(maxOutputTokens, Math.max(0, maxTokens - checkpointMaxTokenLimit))
  const safeThinkingBudget = Number.isInteger(thinkingBudget) && thinkingBudget >= 0 && thinkingBudget <= 2_147_483_647
    ? thinkingBudget
    : 0
  const safeThinkingLevel = Number.isInteger(thinkingLevel) && thinkingLevel > 0 && thinkingLevel <= 2_147_483_647
    ? thinkingLevel
    : undefined

  return {
    model: entry.enumName,
    displayName,
    apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
    modelProvider: exposeToSubagent ? 'MODEL_PROVIDER_GOOGLE' : mapModelProvider(provider, model),
    maxTokens,
    maxOutputTokens: Math.max(0, Math.min(2_147_483_647, Math.floor(reportedMaxOutputTokens))),
    supportsImages: Boolean(supportsImages),
    supportsThinking: Boolean(supportsThinking),
    thinkingBudget: safeThinkingBudget,
    ...(safeThinkingLevel !== undefined ? { thinkingLevel: safeThinkingLevel } : {}),
    supportsRawThinking: true,
    supportsThoughtCirculation: true,
    supportedMimeTypes: normalizeMimeMap(resolvedRawMimeTypes, Boolean(supportsImages)),
    disabled: false,
    recommended: Boolean(meta?.recommended),
    description: typeof meta?.description === 'string' && meta.description
      ? meta.description
      : `Third-party supplier model via ${provider.name} (${provider.protocol})`,
    ...(explicitTagTitle ? { tagTitle: explicitTagTitle } : {}),
    ...(tagDescription ? { tagDescription } : {}),
    iconDetails,
    quotaInfo: { remainingFraction: 1.0 },
    modelExperiments: {
      experiments: {
        CASCADE_USE_EXPERIMENT_CHECKPOINTER: {
          stringValue: JSON.stringify({
            strategy: 'CHECKPOINT_STRATEGY_SAME_MODEL',
            max_token_limit: Math.max(0, Math.min(4_294_967_295, Math.floor(checkpointMaxTokenLimit))),
            token_threshold: Math.max(0, Math.min(4_294_967_295, Math.floor(checkpointTokenThreshold))),
            max_overhead_ratio: 0.15,
            enabled: true,
            max_output_tokens: Math.max(0, Math.min(4_294_967_295, Math.floor(checkpointMaxOutputTokens))),
            use_last_planner_model: true,
            use_model_reported_token_count: true,
          }),
        },
      },
    },
  }
}

export function buildSupplierGroupedModels(entries = [], _options = {}) {
  const grouped = {}
  if (!Array.isArray(entries)) return grouped

  const collidingBaseIds = findCollidingBaseModelIds(entries)

  for (const entry of entries) {
    if (!entry || !entry.baseModelId) continue
    const efforts = Array.isArray(entry.efforts) ? entry.efforts : []
    if (efforts.length < 2) continue
    if (Object.prototype.hasOwnProperty.call(grouped, entry.baseModelId)) continue

    const baseDisplayName = resolveBaseDisplayName(entry, {
      disambiguate: Boolean(entry.disambiguate) || collidingBaseIds.has(entry.baseModelId),
    })

    const meta = entry.meta || entry.provider?.modelMeta?.[entry.model] || {}
    const explicitDefault = typeof meta?.defaultEffort === 'string'
      ? meta.defaultEffort.trim().toLowerCase()
      : ''
    const entryDefault = typeof entry.defaultEffort === 'string'
      ? entry.defaultEffort.trim().toLowerCase()
      : ''
    const defaultThinkingSuffix = (explicitDefault && efforts.includes(explicitDefault))
      ? explicitDefault
      : (entryDefault && efforts.includes(entryDefault))
        ? entryDefault
        : pickDefaultEffort(efforts)

    grouped[entry.baseModelId] = {
      displayName: baseDisplayName,
      supportedThinkingLevels: efforts.map(effort => ({
        thinkingSuffix: effort,
        thinkingDisplayName: EFFORT_DISPLAY_NAMES[effort] || effort,
      })),
      defaultThinkingSuffix,
    }
  }

  return grouped
}

const CHECKPOINT_CAPPED_EFFORTS = new Set(['high', 'xhigh', 'max'])
const CHECKPOINT_SAFE_EFFORT_ORDER = ['medium', 'low', 'minimal', 'off']

export function resolveEffectiveReasoning(target, decodedReasoningEffort, effortOverride, { requestType } = {}) {
  const override = typeof effortOverride === 'string' ? effortOverride.trim().toLowerCase() : ''
  let effective
  if (!override) {
    effective = typeof decodedReasoningEffort === 'string' ? decodedReasoningEffort.trim().toLowerCase() : ''
  } else if (override === 'off') {
    const supported = modelReasoningEfforts(target, target?.model)
    effective = supported.includes('off') ? 'off' : ''
  } else {
    effective = override
  }

  const normalizedRequestType = String(requestType || '').trim().toLowerCase()
  if (normalizedRequestType === 'checkpoint' && CHECKPOINT_CAPPED_EFFORTS.has(effective)) {
    const supported = target ? modelReasoningEfforts(target, target?.model) : null
    if (Array.isArray(supported) && supported.length > 0) {
      return CHECKPOINT_SAFE_EFFORT_ORDER.find(e => supported.includes(e)) || ''
    }
    return Array.isArray(supported) ? '' : 'medium'
  }

  return effective
}

function computeEffectiveMaxOutputTokens(target, decoded) {
  const reqMax = positiveInt(decoded?.maxOutputTokens)
  const targetMax = positiveInt(
    target?.meta?.maxOutputTokens ?? target?.meta?.max_output_tokens ?? target?.maxOutputTokens ?? target?.maxTokens,
  )
  if (reqMax && targetMax) return Math.min(reqMax, targetMax)
  return reqMax || targetMax
}

export async function streamCcpaThroughSupplier({ target, ccpaBody, signal, onChunk, fetchImpl, effortOverride } = {}) {
  const decoded = decodeCcpaGenerateRequest(ccpaBody)
  const protocolMessages = formatHistoryForProtocol(decoded, target.protocol)
  const modelVersion = target.model
  const traceId = decoded.requestId || decoded.userPromptId || undefined
  const maxOutputTokens = computeEffectiveMaxOutputTokens(target, decoded)
  const effectiveReasoning = resolveEffectiveReasoning(target, decoded.reasoningEffort, effortOverride, {
    requestType: decoded.requestType,
  })

  const result = await streamTurnWithTools({
    ref: target,
    messages: protocolMessages,
    system: decoded.system,
    reasoning: effectiveReasoning,
    tools: decoded.tools,
    toolChoice: decoded.toolChoice,
    responseFormat: decoded.responseFormat,
    maxOutputTokens,
    temperature: decoded.generationConfig?.temperature,
    topP: decoded.generationConfig?.topP,
    topK: decoded.generationConfig?.topK,
    stopSequences: decoded.generationConfig?.stopSequences,
    maxImages: 16,
    allowAllMedia: true,
    includeUsage: true,
    signal,
    ...(fetchImpl ? { fetchImpl } : {}),
    onReasoning: delta => {
      if (!delta) return
      onChunk?.(encodeCcpaSseFrame(buildCcpaResponseEnvelope({
        parts: [{ text: delta, thought: true }],
        modelVersion,
      })))
    },
    onDelta: delta => {
      if (!delta) return
      onChunk?.(encodeCcpaSseFrame(buildCcpaResponseEnvelope({
        parts: [{ text: delta }],
        modelVersion,
      })))
    },
  })

  const finalParts = (result.toolCalls || []).map(tc => ({
    functionCall: {
      id: tc.id,
      name: tc.name,
      args: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {},
    },
  }))

  const finishReason = normalizeFinishReason(result.finishReason) || 'STOP'

  onChunk?.(encodeCcpaSseFrame(buildCcpaResponseEnvelope({
    parts: finalParts,
    finishReason,
    usage: result.usage,
    modelVersion,
    traceId,
  })))

  return {
    text: result.text || '',
    reasoning: result.reasoning || '',
    toolCalls: result.toolCalls || [],
    usage: result.usage || null,
    finishReason,
  }
}

export async function completeCcpaThroughSupplier({ target, ccpaBody, signal, fetchImpl, effortOverride } = {}) {
  const decoded = decodeCcpaGenerateRequest(ccpaBody)
  const protocolMessages = formatHistoryForProtocol(decoded, target.protocol)
  const modelVersion = target.model
  const traceId = decoded.requestId || decoded.userPromptId || undefined
  const maxOutputTokens = computeEffectiveMaxOutputTokens(target, decoded)
  const effectiveReasoning = resolveEffectiveReasoning(target, decoded.reasoningEffort, effortOverride, {
    requestType: decoded.requestType,
  })

  const result = await completeTurn({
    ref: target,
    messages: protocolMessages,
    system: decoded.system,
    reasoning: effectiveReasoning,
    tools: decoded.tools,
    toolChoice: decoded.toolChoice,
    responseFormat: decoded.responseFormat,
    maxOutputTokens,
    temperature: decoded.generationConfig?.temperature,
    topP: decoded.generationConfig?.topP,
    topK: decoded.generationConfig?.topK,
    stopSequences: decoded.generationConfig?.stopSequences,
    maxImages: 16,
    allowAllMedia: true,
    signal,
    ...(fetchImpl ? { fetchImpl } : {}),
  })

  const parts = []
  if (result.reasoning) parts.push({ text: result.reasoning, thought: true })
  if (result.text) parts.push({ text: result.text })
  for (const tc of result.toolCalls || []) {
    parts.push({
      functionCall: {
        id: tc.id,
        name: tc.name,
        args: tc.arguments && typeof tc.arguments === 'object' ? tc.arguments : {},
      },
    })
  }

  const finishReason = normalizeFinishReason(result.finishReason) || 'STOP'

  return buildCcpaResponseEnvelope({
    parts,
    finishReason,
    usage: result.usage,
    modelVersion,
    traceId,
  })
}

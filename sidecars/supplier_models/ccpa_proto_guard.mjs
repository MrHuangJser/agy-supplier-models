// Zero-dependency runtime protobuf contract guard for CCPA v1internal mutations.
// Prevents a single wrong protojson field type or repeated flag from bricking
// language_server's protojson.Unmarshal across all Antigravity models.

export const TIERED_MODEL_KEYS = Object.freeze(['flashLite', 'flash', 'pro'])

export const FORBIDDEN_MODEL_ENUMS = Object.freeze(new Set([0, 326, 1021]))

export const VALID_API_PROVIDERS = Object.freeze(new Set([
  'API_PROVIDER_UNSPECIFIED',
  'API_PROVIDER_INTERNAL',
  'API_PROVIDER_GOOGLE_VERTEX',
  'API_PROVIDER_GOOGLE_GEMINI',
  'API_PROVIDER_ANTHROPIC_VERTEX',
  'API_PROVIDER_GOOGLE_EVERGREEN',
  'API_PROVIDER_OPENAI_VERTEX',
  'API_PROVIDER_OPENAI_RESPONSES_VERTEX',
]))

export const VALID_MODEL_PROVIDERS = Object.freeze(new Set([
  'MODEL_PROVIDER_UNSPECIFIED',
  'MODEL_PROVIDER_ANTIGRAVITY',
  'MODEL_PROVIDER_OPENAI',
  'MODEL_PROVIDER_ANTHROPIC',
  'MODEL_PROVIDER_GOOGLE',
  'MODEL_PROVIDER_XAI',
  'MODEL_PROVIDER_DEEPSEEK',
  'MODEL_PROVIDER_GLM',
  'MODEL_PROVIDER_KIMI',
]))

export const VALID_AVAILABILITY_STATES = Object.freeze(new Set([
  'MODEL_AVAILABILITY_STATE_UNSPECIFIED',
  'MODEL_AVAILABILITY_STATE_OPERATIONAL',
  'MODEL_AVAILABILITY_STATE_HIGH_TRAFFIC',
  'MODEL_AVAILABILITY_STATE_CONGESTED',
]))

export const VALID_CHECKPOINT_STRATEGIES = Object.freeze(new Set([
  'CHECKPOINT_STRATEGY_UNSPECIFIED',
  'CHECKPOINT_STRATEGY_SAME_MODEL',
  'CHECKPOINT_STRATEGY_SINGLE_PROMPT',
  'CHECKPOINT_STRATEGY_CHECKPOINT_MODEL',
]))

export const FLAG_VALUE_ONEOF_FIELDS = Object.freeze([
  'boolValue',
  'floatValue',
  'intValue',
  'stringValue',
  'int32ListValue',
  'stringListValue',
])

const KNOWN_FLAG_FIELDS = new Set(['name', ...FLAG_VALUE_ONEOF_FIELDS, 'flagId'])

const KNOWN_MODEL_DETAILS_FIELDS = new Set([
  'displayName',
  'supportsImages',
  'supportsThinking',
  'thinkingBudget',
  'minThinkingBudget',
  'recommended',
  'maxTokens',
  'maxOutputTokens',
  'tokenizerType',
  'quotaInfo',
  'betaWarningMessage',
  'beta',
  'disabled',
  'description',
  'model',
  'apiProvider',
  'modelProvider',
  'supportsCumulativeContext',
  'tabJumpPrintLineRange',
  'supportsEstimateTokenCounter',
  'isInternal',
  'addCursorToFindReplaceTarget',
  'promptTemplaterType',
  'toolFormatterType',
  'supportsRawThinking',
  'supportsVideo',
  'supportsPdf',
  'requiresLeadInGeneration',
  'tagTitle',
  'tagDescription',
  'requiresNoXmlToolExamples',
  'supportedMimeTypes',
  'requiresImageOutputOutsideFunctionResponses',
  'preview',
  'thinkingLevel',
  'toolResponseKey',
  'modelExperiments',
  'supportsThoughtCirculation',
  'vertexModelId',
  'supportsDeferredToolLoading',
  'modelUrl',
  'supportsAdaptiveThinking',
  'ignoreExperimentNames',
  'beyondModelInfo',
  'supportsModelInfoOverride',
  'modelExperimentIds',
  'iconDetails',
  'supportsMidConversationDeveloperInstructions',
])

const CHECKPOINT_CONFIG_FIELD_KINDS = Object.freeze({
  maxOverheadRatio: 'float',
  maxTokenLimit: 'uint32',
  maxOutputTokens: 'uint32',
  checkpointModel: 'model_enum',
  maxUserRequests: 'int32',
  maxUserRequestBytes: 'int32',
  maxUserRequestMediaTokens: 'int32',
  maxSubagentSnapshots: 'int32',
  retryConfig: 'object',
  enableFallback: 'bool',
  strategy: 'checkpoint_strategy',
  sessionSummaryPromptOverride: 'string',
  useLastPlannerModel: 'bool',
  includeArtifactSnapshots: 'bool',
  includeSubagentSnapshots: 'bool',
  includeRunningTaskSnapshots: 'bool',
  checkpointPromptOverride: 'string',
  continuationPromptOverride: 'string',
  conversationLogsPromptOverride: 'string',
  maxArtifactSectionBytes: 'int32',
  failOnInvalidOutput: 'bool',
  mediaTokensPerSecond: 'int64',
  useModelReportedTokenCount: 'bool',
  contextWindow: 'string',
  stepCompactionConfig: 'object',
  enabled: 'bool',
  disableIntentOnlyCheckpoint: 'bool',
  includeConversationLog: 'bool',
  tokenThreshold: 'uint32',
  isSync: 'bool',
  fullAsync: 'bool',
  movingWindowSize: 'uint32',
  includeLastUserMessage: 'bool',
})

const CHECKPOINT_CONFIG_PROTO_TO_JSON = Object.freeze({
  max_overhead_ratio: 'maxOverheadRatio',
  max_token_limit: 'maxTokenLimit',
  max_output_tokens: 'maxOutputTokens',
  checkpoint_model: 'checkpointModel',
  max_user_requests: 'maxUserRequests',
  max_user_request_bytes: 'maxUserRequestBytes',
  max_user_request_media_tokens: 'maxUserRequestMediaTokens',
  max_subagent_snapshots: 'maxSubagentSnapshots',
  retry_config: 'retryConfig',
  enable_fallback: 'enableFallback',
  strategy: 'strategy',
  session_summary_prompt_override: 'sessionSummaryPromptOverride',
  use_last_planner_model: 'useLastPlannerModel',
  include_artifact_snapshots: 'includeArtifactSnapshots',
  include_subagent_snapshots: 'includeSubagentSnapshots',
  include_running_task_snapshots: 'includeRunningTaskSnapshots',
  checkpoint_prompt_override: 'checkpointPromptOverride',
  continuation_prompt_override: 'continuationPromptOverride',
  conversation_logs_prompt_override: 'conversationLogsPromptOverride',
  max_artifact_section_bytes: 'maxArtifactSectionBytes',
  fail_on_invalid_output: 'failOnInvalidOutput',
  media_tokens_per_second: 'mediaTokensPerSecond',
  use_model_reported_token_count: 'useModelReportedTokenCount',
  context_window: 'contextWindow',
  step_compaction_config: 'stepCompactionConfig',
  enabled: 'enabled',
  disable_intent_only_checkpoint: 'disableIntentOnlyCheckpoint',
  include_conversation_log: 'includeConversationLog',
  token_threshold: 'tokenThreshold',
  is_sync: 'isSync',
  full_async: 'fullAsync',
  moving_window_size: 'movingWindowSize',
  include_last_user_message: 'includeLastUserMessage',
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidPlaceholderEnumString(value) {
  if (typeof value !== 'string') return false
  const match = value.trim().match(/^MODEL_PLACEHOLDER_M(\d+)$/)
  if (!match) return false
  const enumNum = 1000 + Number(match[1])
  return Number.isInteger(enumNum)
    && enumNum >= 1000
    && enumNum <= 2650
    && !FORBIDDEN_MODEL_ENUMS.has(enumNum)
}

function isValidModelEnum(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value)
      && value >= 1000
      && value <= 2650
      && !FORBIDDEN_MODEL_ENUMS.has(value)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return false
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed)
      return Number.isInteger(n)
        && n >= 1000
        && n <= 2650
        && !FORBIDDEN_MODEL_ENUMS.has(n)
    }
    return isValidPlaceholderEnumString(trimmed)
  }
  return false
}

function checkInt(value, path, errors, { min = 0, max = 2147483647, kind = 'int32' } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    errors.push(`${path}: expected integer (${kind}), got ${typeof value} (${JSON.stringify(value)})`)
    return false
  }
  if (value < min || value > max) {
    errors.push(`${path}: integer ${value} out of range [${min}, ${max}]`)
    return false
  }
  return true
}

function checkFiniteNumber(value, path, errors, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(`${path}: expected finite number, got ${typeof value} (${JSON.stringify(value)})`)
    return false
  }
  if (value < min || value > max) {
    errors.push(`${path}: number ${value} out of range [${min}, ${max}]`)
    return false
  }
  return true
}

function validateCheckpointConfigJson(rawJson, path, errors) {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    errors.push(`${path}: expected JSON string for CheckpointConfig, got ${typeof rawJson}`)
    return
  }
  let parsed
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    errors.push(`${path}: malformed CheckpointConfig JSON (${err.message})`)
    return
  }
  if (!isPlainObject(parsed)) {
    errors.push(`${path}: CheckpointConfig JSON must decode to an object`)
    return
  }
  for (const [rawKey, value] of Object.entries(parsed)) {
    const key = CHECKPOINT_CONFIG_PROTO_TO_JSON[rawKey] || rawKey
    const kind = CHECKPOINT_CONFIG_FIELD_KINDS[key]
    const fieldPath = `${path}.${rawKey}`
    if (!kind) {
      errors.push(`${fieldPath}: unknown CheckpointConfig field`)
      continue
    }
    if (kind === 'float') {
      checkFiniteNumber(value, fieldPath, errors)
    } else if (kind === 'uint32') {
      checkInt(value, fieldPath, errors, { min: 0, max: 4294967295, kind: 'uint32' })
    } else if (kind === 'int32') {
      checkInt(value, fieldPath, errors, { min: -2147483648, max: 2147483647, kind: 'int32' })
    } else if (kind === 'int64') {
      if (typeof value === 'number') {
        checkInt(value, fieldPath, errors, { min: -9007199254740991, max: 9007199254740991, kind: 'int64' })
      } else if (typeof value !== 'string' || !/^-?\d+$/.test(value.trim())) {
        errors.push(`${fieldPath}: expected int64 number or integer string, got ${typeof value}`)
      }
    } else if (kind === 'bool') {
      if (typeof value !== 'boolean') {
        errors.push(`${fieldPath}: expected boolean, got ${typeof value}`)
      }
    } else if (kind === 'string') {
      if (typeof value !== 'string') {
        errors.push(`${fieldPath}: expected string, got ${typeof value}`)
      }
    } else if (kind === 'checkpoint_strategy') {
      const valid = (typeof value === 'string' && VALID_CHECKPOINT_STRATEGIES.has(value))
        || (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 3)
      if (!valid) {
        errors.push(`${fieldPath}: invalid CheckpointStrategy enum value ${JSON.stringify(value)}`)
      }
    } else if (kind === 'model_enum') {
      if (!isValidModelEnum(value)) {
        errors.push(`${fieldPath}: invalid Model enum value ${JSON.stringify(value)}`)
      }
    } else if (kind === 'object') {
      if (!isPlainObject(value)) {
        errors.push(`${fieldPath}: expected object, got ${typeof value}`)
      }
    }
  }
}

function validateQuotaInfo(quotaInfo, path, errors) {
  if (!isPlainObject(quotaInfo)) {
    errors.push(`${path}: expected QuotaInfo object, got ${Array.isArray(quotaInfo) ? 'array' : typeof quotaInfo}`)
    return
  }
  for (const key of Object.keys(quotaInfo)) {
    if (key !== 'remainingFraction' && key !== 'resetTime') {
      errors.push(`${path}.${key}: unknown QuotaInfo field`)
    }
  }
  if (quotaInfo.remainingFraction !== undefined) {
    checkFiniteNumber(quotaInfo.remainingFraction, `${path}.remainingFraction`, errors, { min: 0, max: 1 })
  }
  if (quotaInfo.resetTime !== undefined && !isPlainObject(quotaInfo.resetTime)) {
    errors.push(`${path}.resetTime: expected Timestamp object`)
  }
}

function validateIconDetails(iconDetails, path, errors) {
  if (!isPlainObject(iconDetails)) {
    errors.push(`${path}: expected IconDetails object, got ${typeof iconDetails}`)
    return
  }
  for (const key of Object.keys(iconDetails)) {
    if (key !== 'uri' && key !== 'darkUri') {
      errors.push(`${path}.${key}: unknown IconDetails field`)
    }
  }
  if (iconDetails.uri !== undefined && typeof iconDetails.uri !== 'string') {
    errors.push(`${path}.uri: expected string, got ${typeof iconDetails.uri}`)
  }
  if (iconDetails.darkUri !== undefined && typeof iconDetails.darkUri !== 'string') {
    errors.push(`${path}.darkUri: expected string, got ${typeof iconDetails.darkUri}`)
  }
}

function validateModelExperiments(modelExperiments, path, errors) {
  if (!isPlainObject(modelExperiments)) {
    errors.push(`${path}: expected ModelExperiments object, got ${typeof modelExperiments}`)
    return
  }
  for (const key of Object.keys(modelExperiments)) {
    if (key !== 'experiments') {
      errors.push(`${path}.${key}: unknown ModelExperiments field`)
    }
  }
  if (modelExperiments.experiments === undefined) return
  if (!isPlainObject(modelExperiments.experiments)) {
    errors.push(`${path}.experiments: expected map<string, ExperimentValue> object, got ${typeof modelExperiments.experiments}`)
    return
  }
  for (const [expKey, expValRaw] of Object.entries(modelExperiments.experiments)) {
    const expPath = `${path}.experiments.${expKey}`
    if (!isPlainObject(expValRaw)) {
      errors.push(`${expPath}: expected ExperimentValue object, got ${typeof expValRaw}`)
      continue
    }
    const expVal = expValRaw
    const valueFields = ['boolValue', 'floatValue', 'intValue', 'stringValue'].filter(k => expVal[k] !== undefined)
    for (const k of Object.keys(expVal)) {
      if (!['boolValue', 'floatValue', 'intValue', 'stringValue'].includes(k)) {
        errors.push(`${expPath}.${k}: unknown ExperimentValue field`)
      }
    }
    if (valueFields.length > 1) {
      errors.push(`${expPath}: multiple oneof ExperimentValue fields set (${valueFields.join(', ')})`)
    }
    if (expVal.boolValue !== undefined && typeof expVal.boolValue !== 'boolean') {
      errors.push(`${expPath}.boolValue: expected boolean, got ${typeof expVal.boolValue}`)
    }
    if (expVal.floatValue !== undefined) {
      checkFiniteNumber(expVal.floatValue, `${expPath}.floatValue`, errors)
    }
    if (expVal.intValue !== undefined) {
      if (typeof expVal.intValue === 'number') {
        checkInt(expVal.intValue, `${expPath}.intValue`, errors, { min: -9007199254740991, max: 9007199254740991, kind: 'int64' })
      } else if (typeof expVal.intValue !== 'string' || !/^-?\d+$/.test(expVal.intValue.trim())) {
        errors.push(`${expPath}.intValue: expected int64 number or integer string, got ${typeof expVal.intValue}`)
      }
    }
    if (expVal.stringValue !== undefined && typeof expVal.stringValue !== 'string') {
      errors.push(`${expPath}.stringValue: expected string, got ${typeof expVal.stringValue}`)
    }
    if (expKey === 'CASCADE_USE_EXPERIMENT_CHECKPOINTER') {
      if (expVal.stringValue === undefined) {
        errors.push(`${expPath}.stringValue: required for CASCADE_USE_EXPERIMENT_CHECKPOINTER`)
      } else {
        validateCheckpointConfigJson(expVal.stringValue, `${expPath}.stringValue`, errors)
      }
    }
  }
}

function validateInjectedModelDetails(modelId, details, errors) {
  const path = `models[${JSON.stringify(modelId)}]`
  if (!isPlainObject(details)) {
    errors.push(`${path}: expected ModelDetails object, got ${Array.isArray(details) ? 'array' : typeof details}`)
    return
  }

  for (const key of Object.keys(details)) {
    if (!KNOWN_MODEL_DETAILS_FIELDS.has(key)) {
      errors.push(`${path}.${key}: unknown ModelDetails field (would break protojson or be silently dropped)`)
    }
  }

  if (details.model === undefined) {
    errors.push(`${path}.model: missing required model enum`)
  } else if (!isValidModelEnum(details.model)) {
    errors.push(`${path}.model: invalid or forbidden Model enum ${JSON.stringify(details.model)} (must be MODEL_PLACEHOLDER_M* in 1000..2650, excluding 0/326/1021)`)
  }

  if (details.displayName !== undefined && typeof details.displayName !== 'string') {
    errors.push(`${path}.displayName: expected string, got ${typeof details.displayName}`)
  }
  if (details.apiProvider !== undefined) {
    const ok = (typeof details.apiProvider === 'string' && VALID_API_PROVIDERS.has(details.apiProvider))
      || (typeof details.apiProvider === 'number' && Number.isInteger(details.apiProvider))
    if (!ok) {
      errors.push(`${path}.apiProvider: invalid APIProvider enum ${JSON.stringify(details.apiProvider)}`)
    }
  }
  if (details.modelProvider !== undefined) {
    const ok = (typeof details.modelProvider === 'string' && VALID_MODEL_PROVIDERS.has(details.modelProvider))
      || (typeof details.modelProvider === 'number' && Number.isInteger(details.modelProvider))
    if (!ok) {
      errors.push(`${path}.modelProvider: invalid ModelProvider enum ${JSON.stringify(details.modelProvider)}`)
    }
  }

  for (const intField of ['maxTokens', 'maxOutputTokens', 'thinkingBudget', 'minThinkingBudget']) {
    if (details[intField] !== undefined) {
      const min = intField === 'minThinkingBudget' ? -2147483648 : 0
      checkInt(details[intField], `${path}.${intField}`, errors, { min, max: 2147483647, kind: 'int32' })
    }
  }

  if (details.thinkingLevel !== undefined) {
    if (!Number.isInteger(details.thinkingLevel) || details.thinkingLevel < 0 || details.thinkingLevel > 2147483647) {
      errors.push(`${path}.thinkingLevel: expected non-negative int32 integer or omitted, got ${typeof details.thinkingLevel} (${JSON.stringify(details.thinkingLevel)})`)
    }
  }

  for (const boolField of [
    'supportsImages',
    'supportsThinking',
    'recommended',
    'beta',
    'disabled',
    'supportsCumulativeContext',
    'tabJumpPrintLineRange',
    'supportsEstimateTokenCounter',
    'isInternal',
    'addCursorToFindReplaceTarget',
    'supportsRawThinking',
    'supportsVideo',
    'supportsPdf',
    'requiresLeadInGeneration',
    'requiresNoXmlToolExamples',
    'requiresImageOutputOutsideFunctionResponses',
    'preview',
    'supportsThoughtCirculation',
    'supportsDeferredToolLoading',
    'supportsAdaptiveThinking',
    'supportsModelInfoOverride',
    'supportsMidConversationDeveloperInstructions',
  ]) {
    if (details[boolField] !== undefined && typeof details[boolField] !== 'boolean') {
      errors.push(`${path}.${boolField}: expected boolean, got ${typeof details[boolField]}`)
    }
  }

  for (const strField of [
    'tokenizerType',
    'betaWarningMessage',
    'description',
    'tagTitle',
    'tagDescription',
    'toolResponseKey',
    'vertexModelId',
    'modelUrl',
  ]) {
    if (details[strField] !== undefined && typeof details[strField] !== 'string') {
      errors.push(`${path}.${strField}: expected string, got ${typeof details[strField]}`)
    }
  }

  if (details.supportedMimeTypes !== undefined) {
    if (!isPlainObject(details.supportedMimeTypes)) {
      errors.push(`${path}.supportedMimeTypes: expected map<string, bool>, got ${Array.isArray(details.supportedMimeTypes) ? 'array' : typeof details.supportedMimeTypes}`)
    } else {
      for (const [mime, val] of Object.entries(details.supportedMimeTypes)) {
        if (!mime || typeof val !== 'boolean') {
          errors.push(`${path}.supportedMimeTypes[${JSON.stringify(mime)}]: expected boolean value`)
        }
      }
    }
  }

  if (details.quotaInfo !== undefined) {
    validateQuotaInfo(details.quotaInfo, `${path}.quotaInfo`, errors)
  }
  if (details.iconDetails !== undefined) {
    validateIconDetails(details.iconDetails, `${path}.iconDetails`, errors)
  }
  if (details.modelExperiments !== undefined) {
    validateModelExperiments(details.modelExperiments, `${path}.modelExperiments`, errors)
  }
  for (const arrField of ['ignoreExperimentNames', 'modelExperimentIds']) {
    if (details[arrField] !== undefined) {
      if (!Array.isArray(details[arrField]) || details[arrField].some(item => typeof item !== 'string')) {
        errors.push(`${path}.${arrField}: expected repeated string array`)
      }
    }
  }
}

function normalizeTierList(raw) {
  const out = []
  const seen = new Set()
  const pushValue = value => {
    if (typeof value !== 'string') return
    const trimmed = value.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  if (Array.isArray(raw)) {
    for (const item of raw) pushValue(item)
  } else if (typeof raw === 'string') {
    pushValue(raw)
  }
  return out
}

export function sanitizeTieredModelIds(rawTiered, resolvedOverrides = null) {
  const rawObj = isPlainObject(rawTiered) ? rawTiered : {}
  const overrideObj = isPlainObject(resolvedOverrides) ? resolvedOverrides : {}
  const out = {}
  for (const tierKey of TIERED_MODEL_KEYS) {
    const baseList = normalizeTierList(rawObj[tierKey])
    const overrideList = normalizeTierList(overrideObj[tierKey])
    const merged = overrideList.length > 0 ? overrideList : baseList
    if (merged.length > 0) {
      out[tierKey] = merged
    }
  }
  return out
}

function validateTieredModelIds(tiered, errors) {
  if (tiered === undefined || tiered === null) return
  const path = 'tieredModelIds'
  if (!isPlainObject(tiered)) {
    errors.push(`${path}: expected TieredModelConfig object, got ${Array.isArray(tiered) ? 'array' : typeof tiered}`)
    return
  }
  for (const [key, val] of Object.entries(tiered)) {
    if (!TIERED_MODEL_KEYS.includes(key)) {
      errors.push(`${path}.${key}: unknown TieredModelConfig field`)
      continue
    }
    if (!Array.isArray(val)) {
      errors.push(`${path}.${key}: expected repeated string array, got ${typeof val} (${JSON.stringify(val)})`)
      continue
    }
    for (let i = 0; i < val.length; i += 1) {
      const item = val[i]
      if (typeof item !== 'string' || !item.trim()) {
        errors.push(`${path}.${key}[${i}]: expected non-empty string, got ${typeof item} (${JSON.stringify(item)})`)
      }
    }
  }
}

function validateAgentModelSorts(sorts, errors) {
  if (sorts === undefined || sorts === null) return
  const path = 'agentModelSorts'
  if (!Array.isArray(sorts)) {
    errors.push(`${path}: expected repeated ModelSort array, got ${typeof sorts}`)
    return
  }
  for (let i = 0; i < sorts.length; i += 1) {
    const sort = sorts[i]
    const sortPath = `${path}[${i}]`
    if (!isPlainObject(sort)) {
      errors.push(`${sortPath}: expected ModelSort object`)
      continue
    }
    for (const key of Object.keys(sort)) {
      if (key !== 'displayName' && key !== 'groups') {
        errors.push(`${sortPath}.${key}: unknown ModelSort field`)
      }
    }
    if (sort.displayName !== undefined && typeof sort.displayName !== 'string') {
      errors.push(`${sortPath}.displayName: expected string, got ${typeof sort.displayName}`)
    }
    if (sort.groups !== undefined) {
      if (!Array.isArray(sort.groups)) {
        errors.push(`${sortPath}.groups: expected repeated ModelGroup array, got ${typeof sort.groups}`)
      } else {
        for (let g = 0; g < sort.groups.length; g += 1) {
          const group = sort.groups[g]
          const groupPath = `${sortPath}.groups[${g}]`
          if (!isPlainObject(group)) {
            errors.push(`${groupPath}: expected ModelGroup object`)
            continue
          }
          for (const key of Object.keys(group)) {
            if (key !== 'displayName' && key !== 'modelIds') {
              errors.push(`${groupPath}.${key}: unknown ModelGroup field`)
            }
          }
          if (group.displayName !== undefined && typeof group.displayName !== 'string') {
            errors.push(`${groupPath}.displayName: expected string, got ${typeof group.displayName}`)
          }
          if (group.modelIds !== undefined) {
            if (!Array.isArray(group.modelIds) || group.modelIds.some(id => typeof id !== 'string')) {
              errors.push(`${groupPath}.modelIds: expected repeated string array`)
            }
          }
        }
      }
    }
  }
}

function validateGroupedModels(grouped, errors) {
  if (grouped === undefined || grouped === null) return
  const path = 'groupedModels'
  if (!isPlainObject(grouped)) {
    errors.push(`${path}: expected map<string, ModelVariantList> object, got ${Array.isArray(grouped) ? 'array' : typeof grouped}`)
    return
  }
  for (const [key, variantRaw] of Object.entries(grouped)) {
    const vPath = `${path}[${JSON.stringify(key)}]`
    if (!isPlainObject(variantRaw)) {
      errors.push(`${vPath}: expected ModelVariantList object`)
      continue
    }
    for (const fieldKey of Object.keys(variantRaw)) {
      if (!['displayName', 'supportedThinkingLevels', 'defaultThinkingSuffix'].includes(fieldKey)) {
        errors.push(`${vPath}.${fieldKey}: unknown ModelVariantList field`)
      }
    }
    if (variantRaw.displayName !== undefined && typeof variantRaw.displayName !== 'string') {
      errors.push(`${vPath}.displayName: expected string, got ${typeof variantRaw.displayName}`)
    }
    if (variantRaw.defaultThinkingSuffix !== undefined && typeof variantRaw.defaultThinkingSuffix !== 'string') {
      errors.push(`${vPath}.defaultThinkingSuffix: expected string, got ${typeof variantRaw.defaultThinkingSuffix}`)
    }
    if (variantRaw.supportedThinkingLevels !== undefined) {
      if (!Array.isArray(variantRaw.supportedThinkingLevels)) {
        errors.push(`${vPath}.supportedThinkingLevels: expected repeated SupportedThinkingLevel array`)
      } else {
        for (let i = 0; i < variantRaw.supportedThinkingLevels.length; i += 1) {
          const lvl = variantRaw.supportedThinkingLevels[i]
          const lPath = `${vPath}.supportedThinkingLevels[${i}]`
          if (!isPlainObject(lvl)) {
            errors.push(`${lPath}: expected SupportedThinkingLevel object`)
            continue
          }
          for (const fk of Object.keys(lvl)) {
            if (fk !== 'thinkingSuffix' && fk !== 'thinkingDisplayName') {
              errors.push(`${lPath}.${fk}: unknown SupportedThinkingLevel field`)
            }
          }
          if (typeof lvl.thinkingSuffix !== 'string') {
            errors.push(`${lPath}.thinkingSuffix: expected string, got ${typeof lvl.thinkingSuffix}`)
          }
          if (typeof lvl.thinkingDisplayName !== 'string') {
            errors.push(`${lPath}.thinkingDisplayName: expected string, got ${typeof lvl.thinkingDisplayName}`)
          }
        }
      }
    }
  }
}

export function validateFetchAvailableModelsMutation(payload, injectedModelIds = []) {
  const errors = []
  if (!isPlainObject(payload)) {
    return { ok: false, errors: ['fetchAvailableModels payload must be a JSON object'] }
  }

  const idList = injectedModelIds instanceof Set
    ? [...injectedModelIds]
    : (Array.isArray(injectedModelIds) ? injectedModelIds : [...(injectedModelIds || [])])

  if (payload.models !== undefined && !isPlainObject(payload.models)) {
    errors.push('models: expected map<string, ModelDetails> object')
  } else {
    const models = isPlainObject(payload.models) ? payload.models : {}
    for (const modelId of idList) {
      if (typeof modelId !== 'string' || !modelId) {
        errors.push(`models: invalid injected modelId ${JSON.stringify(modelId)}`)
        continue
      }
      if (!Object.prototype.hasOwnProperty.call(models, modelId)) {
        errors.push(`models[${JSON.stringify(modelId)}]: injected model missing from models map`)
        continue
      }
      validateInjectedModelDetails(modelId, models[modelId], errors)
    }
  }

  validateTieredModelIds(payload.tieredModelIds, errors)
  validateAgentModelSorts(payload.agentModelSorts, errors)
  validateGroupedModels(payload.groupedModels, errors)

  return { ok: errors.length === 0, errors }
}

export function validateQuotaSummaryMutation(payload, injectedModelIds = []) {
  const errors = []
  if (!isPlainObject(payload)) {
    return { ok: false, errors: ['retrieveUserQuotaSummary payload must be a JSON object'] }
  }
  if (payload.modelAvailabilities !== undefined && !isPlainObject(payload.modelAvailabilities)) {
    errors.push('modelAvailabilities: expected map<string, QuotaSummaryModelAvailability> object')
    return { ok: false, errors }
  }
  const availabilities = isPlainObject(payload.modelAvailabilities) ? payload.modelAvailabilities : {}
  const idList = injectedModelIds instanceof Set
    ? [...injectedModelIds]
    : (Array.isArray(injectedModelIds) ? injectedModelIds : [...(injectedModelIds || [])])

  for (const modelId of idList) {
    if (typeof modelId !== 'string' || !modelId) {
      errors.push(`modelAvailabilities: invalid injected modelId ${JSON.stringify(modelId)}`)
      continue
    }
    if (!Object.prototype.hasOwnProperty.call(availabilities, modelId)) {
      errors.push(`modelAvailabilities[${JSON.stringify(modelId)}]: injected model availability missing`)
    }
  }

  for (const [modelId, entry] of Object.entries(availabilities)) {
    const path = `modelAvailabilities[${JSON.stringify(modelId)}]`
    if (!isPlainObject(entry)) {
      errors.push(`${path}: expected QuotaSummaryModelAvailability object`)
      continue
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'state' && key !== 'explanation') {
        errors.push(`${path}.${key}: unknown QuotaSummaryModelAvailability field`)
      }
    }
    if (entry.state !== undefined) {
      const ok = (typeof entry.state === 'string' && VALID_AVAILABILITY_STATES.has(entry.state))
        || (typeof entry.state === 'number' && Number.isInteger(entry.state) && entry.state >= 0 && entry.state <= 3)
      if (!ok) {
        errors.push(`${path}.state: invalid ModelAvailabilityState enum ${JSON.stringify(entry.state)}`)
      }
    }
    if (entry.explanation !== undefined && typeof entry.explanation !== 'string') {
      errors.push(`${path}.explanation: expected string, got ${typeof entry.explanation}`)
    }
  }

  return { ok: errors.length === 0, errors }
}

function validateFlagItem(flag, path, errors) {
  if (!isPlainObject(flag)) {
    errors.push(`${path}: expected ListExperimentsResponse.Flag object`)
    return
  }
  for (const key of Object.keys(flag)) {
    if (!KNOWN_FLAG_FIELDS.has(key)) {
      errors.push(`${path}.${key}: unknown ListExperimentsResponse.Flag field`)
    }
  }
  if (typeof flag.name !== 'string') {
    errors.push(`${path}.name: expected string, got ${typeof flag.name}`)
  }
  const setValueFields = FLAG_VALUE_ONEOF_FIELDS.filter(f => flag[f] !== undefined)
  if (setValueFields.length > 1) {
    errors.push(`${path}: multiple oneof value fields set (${setValueFields.join(', ')})`)
  }
  if (flag.boolValue !== undefined && typeof flag.boolValue !== 'boolean') {
    errors.push(`${path}.boolValue: expected boolean, got ${typeof flag.boolValue}`)
  }
  if (flag.floatValue !== undefined) {
    checkFiniteNumber(flag.floatValue, `${path}.floatValue`, errors)
  }
  if (flag.intValue !== undefined) {
    if (typeof flag.intValue === 'number') {
      checkInt(flag.intValue, `${path}.intValue`, errors, { min: -9007199254740991, max: 9007199254740991, kind: 'int64' })
    } else if (typeof flag.intValue !== 'string' || !/^-?\d+$/.test(flag.intValue.trim())) {
      errors.push(`${path}.intValue: expected int64 number or integer string, got ${typeof flag.intValue}`)
    }
  }
  if (flag.stringValue !== undefined && typeof flag.stringValue !== 'string') {
    errors.push(`${path}.stringValue: expected string, got ${typeof flag.stringValue}`)
  }
  if (flag.flagId !== undefined) {
    checkInt(flag.flagId, `${path}.flagId`, errors, { min: -2147483648, max: 2147483647, kind: 'int32' })
  }
  if (flag.stringListValue !== undefined) {
    const slv = flag.stringListValue
    const slvPath = `${path}.stringListValue`
    if (!isPlainObject(slv)) {
      errors.push(`${slvPath}: expected StringList object { values: string[] }, got ${Array.isArray(slv) ? 'array' : typeof slv}`)
    } else {
      for (const k of Object.keys(slv)) {
        if (k !== 'values') errors.push(`${slvPath}.${k}: unknown StringList field`)
      }
      if (slv.values !== undefined) {
        if (!Array.isArray(slv.values) || slv.values.some(v => typeof v !== 'string')) {
          errors.push(`${slvPath}.values: expected repeated string array`)
        }
      }
    }
  }
  if (flag.int32ListValue !== undefined) {
    const ilv = flag.int32ListValue
    const ilvPath = `${path}.int32ListValue`
    if (!isPlainObject(ilv)) {
      errors.push(`${ilvPath}: expected Int32List object { values: int32[] }, got ${typeof ilv}`)
    } else {
      for (const k of Object.keys(ilv)) {
        if (k !== 'values') errors.push(`${ilvPath}.${k}: unknown Int32List field`)
      }
      if (ilv.values !== undefined) {
        if (!Array.isArray(ilv.values)) {
          errors.push(`${ilvPath}.values: expected repeated int32 array`)
        } else {
          for (let i = 0; i < ilv.values.length; i += 1) {
            checkInt(ilv.values[i], `${ilvPath}.values[${i}]`, errors, { min: -2147483648, max: 2147483647, kind: 'int32' })
          }
        }
      }
    }
  }
  if (flag.name === 'native-swarm-suggested-models' && typeof flag.stringValue === 'string' && flag.stringValue.trim() !== '') {
    try {
      const parsed = JSON.parse(flag.stringValue)
      if (!Array.isArray(parsed) || parsed.some(x => typeof x !== 'string')) {
        errors.push(`${path}.stringValue: native-swarm-suggested-models must be a JSON string array`)
      }
    } catch (err) {
      errors.push(`${path}.stringValue: malformed JSON for native-swarm-suggested-models (${err.message})`)
    }
  }
}

export function validateListExperimentsMutation(payload) {
  const errors = []
  if (!isPlainObject(payload)) {
    return { ok: false, errors: ['listExperiments payload must be a JSON object'] }
  }
  for (const key of Object.keys(payload)) {
    if (!['experimentIds', 'flags', 'filteredFlags', 'debugString'].includes(key)) {
      errors.push(`${key}: unknown ListExperimentsResponse field`)
    }
  }
  if (payload.experimentIds !== undefined) {
    if (!Array.isArray(payload.experimentIds)) {
      errors.push('experimentIds: expected repeated int32 array')
    } else {
      for (let i = 0; i < payload.experimentIds.length; i += 1) {
        checkInt(payload.experimentIds[i], `experimentIds[${i}]`, errors, { min: -2147483648, max: 2147483647, kind: 'int32' })
      }
    }
  }
  if (payload.debugString !== undefined && typeof payload.debugString !== 'string') {
    errors.push(`debugString: expected string, got ${typeof payload.debugString}`)
  }
  if (payload.filteredFlags !== undefined) {
    if (!Array.isArray(payload.filteredFlags)) {
      errors.push('filteredFlags: expected repeated FilteredFlag array')
    } else {
      for (let i = 0; i < payload.filteredFlags.length; i += 1) {
        const f = payload.filteredFlags[i]
        const p = `filteredFlags[${i}]`
        if (!isPlainObject(f)) {
          errors.push(`${p}: expected FilteredFlag object`)
          continue
        }
        for (const k of Object.keys(f)) {
          if (k !== 'name' && k !== 'reason') errors.push(`${p}.${k}: unknown FilteredFlag field`)
        }
        if (f.name !== undefined && typeof f.name !== 'string') errors.push(`${p}.name: expected string`)
        if (f.reason !== undefined && typeof f.reason !== 'string') errors.push(`${p}.reason: expected string`)
      }
    }
  }
  if (payload.flags !== undefined) {
    if (!Array.isArray(payload.flags)) {
      errors.push('flags: expected repeated Flag array')
    } else {
      for (let i = 0; i < payload.flags.length; i += 1) {
        validateFlagItem(payload.flags[i], `flags[${i}]`, errors)
      }
    }
  }
  return { ok: errors.length === 0, errors }
}

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { defaultHealthStore } from '../sidecars/supplier_models/health.mjs'
import {
  appendSwarmRoutingLog,
  classifySwarmRole,
  resolveRoleTarget,
  resolveSwarmDataDir,
} from '../sidecars/supplier_models/swarm_role_classifier.mjs'

const ALLOW_ONLY = JSON.stringify({ decision: 'allow' })
const DEFAULT_CLASSIFIER_TIMEOUT_MS = 4500

function pickAllowOutput(explicitModel, resolvedModel) {
  if (resolvedModel && (!explicitModel || resolvedModel !== explicitModel)) {
    return JSON.stringify({ decision: 'allow', overwrite: { model: resolvedModel } })
  }
  return ALLOW_ONLY
}

async function readStdinText() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function resolveHybridConfigPath() {
  if (process.env.AGY_SUPPLIER_HYBRID_CONFIG) {
    return process.env.AGY_SUPPLIER_HYBRID_CONFIG
  }
  const dataDir = process.env.PLUGIN_DATA
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models')
  return join(dataDir, 'hybrid-config.json')
}

function normalizeClassifierConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rawTimeout = Number(input.timeoutMs)
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(8000, Math.max(1000, Math.round(rawTimeout)))
    : DEFAULT_CLASSIFIER_TIMEOUT_MS
  return {
    enabled: input.enabled !== undefined ? Boolean(input.enabled) : true,
    model: typeof input.model === 'string' ? input.model.trim() : '',
    timeoutMs,
    overrideExplicitModel: input.overrideExplicitModel !== undefined ? Boolean(input.overrideExplicitModel) : false,
  }
}

function readSwarmRoutingConfig() {
  try {
    const raw = readFileSync(resolveHybridConfigPath(), 'utf8')
    const cfg = JSON.parse(raw)
    const roles = cfg?.swarmRoleModels && typeof cfg.swarmRoleModels === 'object' && !Array.isArray(cfg.swarmRoleModels)
      ? cfg.swarmRoleModels
      : {}
    return {
      defaultWorker: typeof cfg?.defaultSwarmWorkerModel === 'string' ? cfg.defaultSwarmWorkerModel.trim() : '',
      roles: {
        verifier: typeof roles.verifier === 'string' ? roles.verifier.trim() : '',
        researcher: typeof roles.researcher === 'string' ? roles.researcher.trim() : '',
        monitor: typeof roles.monitor === 'string' ? roles.monitor.trim() : '',
        narrator: typeof roles.narrator === 'string' ? roles.narrator.trim() : '',
      },
      classifier: normalizeClassifierConfig(cfg?.swarmRoleClassifier),
    }
  } catch {
    return {
      defaultWorker: '',
      roles: { verifier: '', researcher: '', monitor: '', narrator: '' },
      classifier: normalizeClassifierConfig({}),
    }
  }
}

function resolveDataDirForLog() {
  if (process.env.AGY_SUPPLIER_DATA_DIR) return process.env.AGY_SUPPLIER_DATA_DIR
  if (process.env.AGY_SUPPLIER_HYBRID_CONFIG) {
    try { return dirname(process.env.AGY_SUPPLIER_HYBRID_CONFIG) } catch {}
  }
  return resolveSwarmDataDir()
}

async function loadProvidersForHook() {
  try {
    const { loadCatalog } = await import(new URL('../sidecars/supplier_models/provider.mjs', import.meta.url))
    const catalogOpts = {}
    if (!process.env.AGY_SUPPLIER_LOCAL_STORE && process.env.PLUGIN_DATA) {
      catalogOpts.localStore = join(process.env.PLUGIN_DATA, 'config.json')
    }
    const providers = loadCatalog(catalogOpts)
    return Array.isArray(providers) ? providers : []
  } catch {
    return []
  }
}

async function resolveConfiguredModel(rawModel, providers) {
  if (!rawModel) return ''
  if (!Array.isArray(providers) || providers.length === 0) return rawModel

  let tmpDir = ''
  try {
    const { createSlotRegistry } = await import(new URL('../sidecars/supplier_models/slot_registry.mjs', import.meta.url))
    // Keep slot resolution strictly read-only so the hook never mutates live model-slots.json.
    tmpDir = mkdtempSync(join(tmpdir(), 'agy-swarm-hook-'))
    const slotRegistry = createSlotRegistry({ storePath: join(tmpDir, 'model-slots.json') })
    slotRegistry.syncCatalog(providers)

    const entry = slotRegistry.resolveByRef(rawModel) || slotRegistry.resolveByModelId(rawModel)
    if (entry?.modelId) return entry.modelId
  } catch {
    // Fall back cleanly to the configured string.
  } finally {
    if (tmpDir) {
      try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}
    }
  }
  return rawModel
}

async function main() {
  let payload
  try {
    const stdinText = await readStdinText()
    if (!stdinText || !stdinText.trim()) {
      process.stdout.write(`${ALLOW_ONLY}\n`)
      return
    }
    payload = JSON.parse(stdinText)
  } catch {
    process.stdout.write(`${ALLOW_ONLY}\n`)
    return
  }

  const toolName = String(payload?.toolCall?.name ?? payload?.tool_name ?? payload?.toolName ?? '').trim()
  const args = payload?.toolCall?.args ?? payload?.tool_input ?? payload?.args
  if (toolName !== 'swarm' || !args || typeof args !== 'object' || Array.isArray(args)) {
    process.stdout.write(`${ALLOW_ONLY}\n`)
    return
  }

  const action = String(args.action || '').trim().toLowerCase()
  if (action !== 'add') {
    process.stdout.write(`${ALLOW_ONLY}\n`)
    return
  }

  const routing = readSwarmRoutingConfig()
  const explicitModel = String(args.model || '').trim()
  if (explicitModel && !routing.classifier.overrideExplicitModel) {
    process.stdout.write(`${ALLOW_ONLY}\n`)
    return
  }

  const workerName = String(args.name || '').trim()
  const providers = await loadProvidersForHook()
  const healthStorePath = defaultHealthStore()
  const dataDir = resolveDataDirForLog()

  const classification = await classifySwarmRole({
    name: workerName,
    brief: args.brief,
    tasks: args.tasks,
    workspace: args.workspace,
    routing,
    classifierConfig: routing.classifier,
    providers,
    healthStore: healthStorePath,
    dataDir,
  })

  const configured = resolveRoleTarget(classification.role, routing)
  const resolvedModel = await resolveConfiguredModel(configured, providers)
  const overwritten = Boolean(resolvedModel && (!explicitModel || resolvedModel !== explicitModel))

  appendSwarmRoutingLog({
    at: new Date().toISOString(),
    workerName,
    role: classification.role,
    method: classification.method,
    classifierModel: classification.classifierModel || '',
    latencyMs: classification.latencyMs,
    explicitModel,
    resolvedModel,
    overwritten,
    reason: classification.reason || '',
  }, dataDir)

  process.stdout.write(`${pickAllowOutput(explicitModel, resolvedModel)}\n`)
}

main()
  .catch(() => {
    process.stdout.write(`${ALLOW_ONLY}\n`)
  })
  .finally(() => {
    process.exitCode = 0
  })

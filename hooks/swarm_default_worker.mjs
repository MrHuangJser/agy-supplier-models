import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const ALLOW_ONLY = JSON.stringify({ decision: 'allow' })
const FOLLOW_MAIN_SENTINEL = '__follow_main__'
const MONITOR_ROLE_RE = /^monitor(?:-\d+)?$/i
const NARRATOR_ROLE_RE = /^narrator(?:-\d+)?$/i
const VERIFIER_ROLE_RE = /^(?:verifier|verify|reviewer|review|code-review(?:er)?|auditor|qa|checker)(?:-\d+)?$/i
const RESEARCHER_ROLE_RE = /^(?:researcher|research|explorer|explore|investigator|analyst|planner|architect)(?:-\d+)?$/i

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
    }
  } catch {
    return {
      defaultWorker: '',
      roles: { verifier: '', researcher: '', monitor: '', narrator: '' },
    }
  }
}

function pickModelForWorker(workerName, routing) {
  const name = String(workerName || '').trim()
  if (MONITOR_ROLE_RE.test(name)) {
    const m = routing.roles.monitor
    return m && m !== FOLLOW_MAIN_SENTINEL ? m : ''
  }
  if (NARRATOR_ROLE_RE.test(name)) {
    const m = routing.roles.narrator
    return m && m !== FOLLOW_MAIN_SENTINEL ? m : ''
  }
  if (VERIFIER_ROLE_RE.test(name)) {
    const m = routing.roles.verifier
    if (m === FOLLOW_MAIN_SENTINEL) return ''
    if (m) return m
  } else if (RESEARCHER_ROLE_RE.test(name)) {
    const m = routing.roles.researcher
    if (m === FOLLOW_MAIN_SENTINEL) return ''
    if (m) return m
  }
  const fallback = routing.defaultWorker
  return fallback && fallback !== FOLLOW_MAIN_SENTINEL ? fallback : ''
}

async function resolveConfiguredModel(rawModel) {
  let tmpDir = ''
  try {
    const [{ loadCatalog }, { createSlotRegistry }] = await Promise.all([
      import(new URL('../sidecars/supplier_models/provider.mjs', import.meta.url)),
      import(new URL('../sidecars/supplier_models/slot_registry.mjs', import.meta.url)),
    ])
    const catalogOpts = {}
    if (!process.env.AGY_SUPPLIER_LOCAL_STORE && process.env.PLUGIN_DATA) {
      catalogOpts.localStore = join(process.env.PLUGIN_DATA, 'config.json')
    }
    const providers = loadCatalog(catalogOpts)
    if (!Array.isArray(providers) || providers.length === 0) return rawModel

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

  const explicitModel = String(args.model || '').trim()
  if (explicitModel) {
    process.stdout.write(`${ALLOW_ONLY}\n`)
    return
  }

  const workerName = String(args.name || '').trim()
  const routing = readSwarmRoutingConfig()
  const configured = pickModelForWorker(workerName, routing)
  if (!configured) {
    process.stdout.write(`${ALLOW_ONLY}\n`)
    return
  }

  const resolvedModel = await resolveConfiguredModel(configured)
  process.stdout.write(`${JSON.stringify({ decision: 'allow', overwrite: { model: resolvedModel } })}\n`)
}

main()
  .catch(() => {
    process.stdout.write(`${ALLOW_ONLY}\n`)
  })
  .finally(() => {
    process.exitCode = 0
  })

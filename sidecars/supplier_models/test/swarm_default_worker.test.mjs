import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DEFAULT_HYBRID_CONFIG, loadHybridConfig, saveHybridConfig } from '../ccpa_hybrid_server.mjs'
import {
  appendSwarmRoutingLog,
  applyEffortToModel,
  checkNativeModelQuota,
  classifySwarmRole,
  DEFAULT_SWARM_ROLE_ESCALATION,
  downshiftEffortForQuota,
  EFFORT_ORDER,
  FOLLOW_MAIN_SENTINEL,
  getSupportedEffortsForModel,
  hasDifferentiatedRoleTargets,
  heuristicClassifyRole,
  inferQuotaPoolForBucket,
  inferQuotaPoolForModel,
  NATIVE_MODEL_EFFORTS,
  normalizeSwarmCustomRoles,
  normalizeSwarmQuotaFallback,
  normalizeSwarmRoleEscalation,
  parseClassifierResponse,
  pickClassifierModel,
  pickThirdPartyFallbackModel,
  readNativeQuotaCache,
  readSwarmRoutingLog,
  reconcileQuotaWithBuckets,
  resolveClassifierCachePath,
  resolveEscalatedTarget,
  resolveNativeQuotaCachePath,
  resolveRoleTarget,
  resolveRoutingLogPath,
  resolveSwarmRouteDecision,
  shouldSkipClassification,
  snapComplexityToEffort,
  stripEffortSuffix,
  VALID_COMPLEXITIES,
  VALID_SOFT_QUOTA_ACTIONS,
} from '../swarm_role_classifier.mjs'
import { parseMagpieQuotasPayload, writeSupplierQuotaCache } from '../supplier_quota.mjs'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..', '..')
const HOOK_SCRIPT = join(REPO_ROOT, 'hooks', 'swarm_default_worker.mjs')
const HOOKS_JSON = join(REPO_ROOT, 'hooks.json')

const cleanups = []

afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop()
    try { fn() } catch {}
  }
})

function makeTmpDir() {
  const dir = mkdtempSync(join(tmpdir(), 'agy-swarm-hook-test-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runHook(stdinPayload, envOverrides = {}) {
  const input = typeof stdinPayload === 'string' ? stdinPayload : JSON.stringify(stdinPayload)
  const stdout = execFileSync(process.execPath, [HOOK_SCRIPT], {
    cwd: REPO_ROOT,
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...envOverrides,
    },
  })
  return JSON.parse(stdout.trim())
}

async function runHookAsync(stdinPayload, envOverrides = {}) {
  const input = typeof stdinPayload === 'string' ? stdinPayload : JSON.stringify(stdinPayload)
  // Spawn child with input piped via stdin without blocking the test process event loop (so in-process mock server responds).
  const stdout = await new Promise((resolveOut, rejectOut) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        ...envOverrides,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const chunks = []
    let stderr = ''
    child.stdout.on('data', c => chunks.push(c))
    child.stderr.on('data', c => { stderr += c.toString('utf8') })
    child.on('error', rejectOut)
    child.on('close', code => {
      if (code !== 0) {
        rejectOut(new Error(`hook exited ${code}: ${stderr}`))
        return
      }
      resolveOut(Buffer.concat(chunks).toString('utf8'))
    })
    child.stdin.end(input, 'utf8')
  })
  return JSON.parse(stdout.trim())
}

describe('hooks.json + hooks/swarm_default_worker.mjs', () => {
  it('ships valid plugin root hooks.json targeting swarm PreToolUse', () => {
    const parsed = JSON.parse(readFileSync(HOOKS_JSON, 'utf8'))
    const hookSpec = parsed['swarm-default-worker-model']
    assert.ok(hookSpec && Array.isArray(hookSpec.PreToolUse))
    assert.equal(hookSpec.PreToolUse.length, 1)
    assert.equal(hookSpec.PreToolUse[0].matcher, 'swarm')
    assert.equal(hookSpec.PreToolUse[0].hooks[0].type, 'command')
    assert.equal(hookSpec.PreToolUse[0].hooks[0].command, 'node ./hooks/swarm_default_worker.mjs')
    assert.ok(hookSpec.PreToolUse[0].hooks[0].timeout >= 10)
  })

  it('persists and trims defaultSwarmWorkerModel in hybrid-config.json', () => {
    assert.equal(DEFAULT_HYBRID_CONFIG.defaultSwarmWorkerModel, '')
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')

    assert.equal(loadHybridConfig(cfgPath).defaultSwarmWorkerModel, '')
    const saved = saveHybridConfig({ defaultSwarmWorkerModel: '  soul::deepseek-v4.1-flash-1214  ' }, cfgPath)
    assert.equal(saved.defaultSwarmWorkerModel, 'soul::deepseek-v4.1-flash-1214')
    assert.equal(loadHybridConfig(cfgPath).defaultSwarmWorkerModel, 'soul::deepseek-v4.1-flash-1214')

    const cleared = saveHybridConfig({ defaultSwarmWorkerModel: '   ' }, cfgPath)
    assert.equal(cleared.defaultSwarmWorkerModel, '')
  })

  it('overwrites swarm add without explicit model and resolves ref/baseModelId via catalog + slot_registry', () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const localStorePath = join(dir, 'config.json')
    const sharedStorePath = join(dir, 'missing-shared.json')
    const metadataCachePath = join(dir, 'no-metadata-cache.json')

    writeFileSync(localStorePath, JSON.stringify({
      providers: [
        {
          id: 'soul',
          name: 'Soul Gateway',
          protocol: 'openai-responses',
          baseUrl: 'https://codes.soulapp-inc.cn/bce/responses',
          apiKey: 'sk-test',
          models: ['deepseek-v4.1-flash-1214'],
        },
      ],
    }), 'utf8')

    // 1. Configured as provider ref -> auto effort snaps 'Implement feature X' (medium) to -medium
    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'soul::deepseek-v4.1-flash-1214',
    }), 'utf8')

    const env = {
      AGY_SUPPLIER_HYBRID_CONFIG: cfgPath,
      AGY_SUPPLIER_LOCAL_STORE: localStorePath,
      AGY_SUPPLIER_SHARED_STORE: sharedStorePath,
      AGY_SUPPLIER_METADATA_CACHE: metadataCachePath,
    }

    const resFromRef = runHook({
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'toolu_1',
        name: 'swarm',
        args: { action: 'add', name: 'coder', brief: 'Implement feature X' },
      },
    }, env)
    assert.deepEqual(resFromRef, {
      decision: 'allow',
      overwrite: { model: 'deepseek-v4.1-flash-1214-medium' },
    })

    // 1b. With mode: 'fixed', provider ref resolves to default-effort variant modelId (-max)
    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'soul::deepseek-v4.1-flash-1214',
      swarmRoleEffort: { worker: { mode: 'fixed' } },
    }), 'utf8')
    const resFromRefFixed = runHook({
      hookEventName: 'PreToolUse',
      toolCall: {
        id: 'toolu_1b',
        name: 'swarm',
        args: { action: 'add', name: 'coder', brief: 'Implement feature X' },
      },
    }, env)
    assert.deepEqual(resFromRefFixed, {
      decision: 'allow',
      overwrite: { model: 'deepseek-v4.1-flash-1214-max' },
    })

    // 2. Configured as bare baseModelId with mode: 'fixed' -> resolved to default-effort variant modelId
    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'deepseek-v4.1-flash-1214',
      swarmRoleEffort: { verifier: { mode: 'fixed' } },
    }), 'utf8')
    const resFromBase = runHook({
      toolCall: {
        name: 'swarm',
        args: { action: 'add', name: 'reviewer', brief: 'Review diff' },
      },
    }, env)
    assert.deepEqual(resFromBase, {
      decision: 'allow',
      overwrite: { model: 'deepseek-v4.1-flash-1214-max' },
    })

    // 3. Unknown/custom model string not in catalog -> falls back cleanly to raw configured string
    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'custom-unlisted-model-v1',
    }), 'utf8')
    const resFallback = runHook({
      toolCall: {
        name: 'swarm',
        args: { action: 'add', name: 'tester', brief: 'Run tests' },
      },
    }, env)
    assert.deepEqual(resFallback, {
      decision: 'allow',
      overwrite: { model: 'custom-unlisted-model-v1' },
    })
  })

  it('preserves explicit model argument without overwrite', () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'deepseek-v4.1-flash-1214-max',
    }), 'utf8')

    const res = runHook({
      toolCall: {
        name: 'swarm',
        args: {
          action: 'add',
          name: 'coder',
          model: 'gemini-4-neon-high',
          brief: 'Use explicit model',
        },
      },
    }, {
      AGY_SUPPLIER_HYBRID_CONFIG: cfgPath,
      AGY_SUPPLIER_LOCAL_STORE: join(dir, 'missing-local.json'),
      AGY_SUPPLIER_SHARED_STORE: join(dir, 'missing-shared.json'),
    })
    assert.deepEqual(res, { decision: 'allow' })
  })

  it('skips support roles (monitor, monitor-1, narrator, narrator-2)', () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'deepseek-v4.1-flash-1214-max',
    }), 'utf8')
    const env = {
      AGY_SUPPLIER_HYBRID_CONFIG: cfgPath,
      AGY_SUPPLIER_LOCAL_STORE: join(dir, 'missing-local.json'),
      AGY_SUPPLIER_SHARED_STORE: join(dir, 'missing-shared.json'),
    }

    for (const name of ['monitor', 'monitor-1', 'Monitor', 'narrator', 'narrator-2', 'NARRATOR-10']) {
      const res = runHook({
        toolCall: {
          name: 'swarm',
          args: { action: 'add', name, brief: 'Support role' },
        },
      }, env)
      assert.deepEqual(res, { decision: 'allow' }, `Expected support role ${name} to be skipped`)
    }
  })

  it('leaves non-add swarm actions and non-swarm tools untouched', () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'deepseek-v4.1-flash-1214-max',
    }), 'utf8')
    const env = {
      AGY_SUPPLIER_HYBRID_CONFIG: cfgPath,
      AGY_SUPPLIER_LOCAL_STORE: join(dir, 'missing-local.json'),
      AGY_SUPPLIER_SHARED_STORE: join(dir, 'missing-shared.json'),
    }

    assert.deepEqual(runHook({
      toolCall: { name: 'swarm', args: { action: 'status' } },
    }, env), { decision: 'allow' })

    assert.deepEqual(runHook({
      toolCall: { name: 'swarm', args: { action: 'models' } },
    }, env), { decision: 'allow' })

    assert.deepEqual(runHook({
      toolCall: { name: 'run_command', args: { CommandLine: 'ls' } },
    }, env), { decision: 'allow' })
  })

  it('returns clean allow with exit 0 when defaultSwarmWorkerModel is empty, config is missing, or stdin is invalid', () => {
    const dir = makeTmpDir()
    const emptyCfgPath = join(dir, 'empty-hybrid.json')
    writeFileSync(emptyCfgPath, JSON.stringify({ defaultSwarmWorkerModel: '' }), 'utf8')

    const payload = {
      toolCall: { name: 'swarm', args: { action: 'add', name: 'coder', brief: 'Work' } },
    }

    assert.deepEqual(runHook(payload, { AGY_SUPPLIER_HYBRID_CONFIG: emptyCfgPath }), { decision: 'allow' })
    assert.deepEqual(runHook(payload, { AGY_SUPPLIER_HYBRID_CONFIG: join(dir, 'nonexistent.json') }), { decision: 'allow' })
    assert.deepEqual(runHook('', { AGY_SUPPLIER_HYBRID_CONFIG: emptyCfgPath }), { decision: 'allow' })
    assert.deepEqual(runHook('{invalid json', { AGY_SUPPLIER_HYBRID_CONFIG: emptyCfgPath }), { decision: 'allow' })

    // Also verifies PLUGIN_DATA fallback when AGY_SUPPLIER_HYBRID_CONFIG is unset
    const pluginDataDir = makeTmpDir()
    writeFileSync(join(pluginDataDir, 'hybrid-config.json'), JSON.stringify({
      defaultSwarmWorkerModel: 'my-plugin-data-model',
    }), 'utf8')
    const resPluginData = runHook(payload, {
      AGY_SUPPLIER_HYBRID_CONFIG: '',
      PLUGIN_DATA: pluginDataDir,
      AGY_SUPPLIER_LOCAL_STORE: join(pluginDataDir, 'missing-local.json'),
      AGY_SUPPLIER_SHARED_STORE: join(pluginDataDir, 'missing-shared.json'),
    })
    assert.deepEqual(resPluginData, {
      decision: 'allow',
      overwrite: { model: 'my-plugin-data-model' },
    })
  })

  it('persists swarmRoleModels and routes verifier, researcher, monitor, narrator, and __follow_main__ accurately', () => {
    assert.deepEqual(DEFAULT_HYBRID_CONFIG.swarmRoleModels, {
      verifier: '',
      researcher: '',
      monitor: '',
      narrator: '',
    })

    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const saved = saveHybridConfig({
      defaultSwarmWorkerModel: 'gsds/deepseek-v4.1-flash-1214-max',
      swarmRoleModels: {
        verifier: '  magpie-3/claude/claude-opus-5-6-high  ',
        researcher: ' gemini-4-neon-low ',
        monitor: ' gemini-4-hydrogen-low ',
        narrator: ' gemini-4-hydrogen-medium ',
      },
      swarmRoleEffort: {
        worker: { mode: 'fixed' },
        verifier: { mode: 'fixed' },
        researcher: { mode: 'fixed' },
        monitor: { mode: 'fixed' },
        narrator: { mode: 'fixed' },
      },
    }, cfgPath)
    assert.deepEqual(saved.swarmRoleModels, {
      verifier: 'magpie-3/claude/claude-opus-5-6-high',
      researcher: 'gemini-4-neon-low',
      monitor: 'gemini-4-hydrogen-low',
      narrator: 'gemini-4-hydrogen-medium',
    })

    const env = {
      AGY_SUPPLIER_HYBRID_CONFIG: cfgPath,
      AGY_SUPPLIER_LOCAL_STORE: join(dir, 'missing-local.json'),
      AGY_SUPPLIER_SHARED_STORE: join(dir, 'missing-shared.json'),
    }

    // Verifier family -> verifier model
    for (const name of ['verifier', 'verifier-1', 'reviewer', 'code-reviewer', 'auditor', 'qa-2']) {
      assert.deepEqual(runHook({
        toolCall: { name: 'swarm', args: { action: 'add', name, brief: 'Verify' } },
      }, env), { decision: 'allow', overwrite: { model: 'magpie-3/claude/claude-opus-5-6-high' } })
    }

    // Researcher family -> researcher native model
    for (const name of ['researcher', 'explorer', 'planner-1', 'architect', 'investigator']) {
      assert.deepEqual(runHook({
        toolCall: { name: 'swarm', args: { action: 'add', name, brief: 'Explore' } },
      }, env), { decision: 'allow', overwrite: { model: 'gemini-4-neon-low' } })
    }

    // Monitor & narrator explicitly configured -> routed
    assert.deepEqual(runHook({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'monitor', brief: 'Watch' } },
    }, env), { decision: 'allow', overwrite: { model: 'gemini-4-hydrogen-low' } })
    assert.deepEqual(runHook({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'narrator-2', brief: 'Narrate' } },
    }, env), { decision: 'allow', overwrite: { model: 'gemini-4-hydrogen-medium' } })

    // Regular worker -> defaultSwarmWorkerModel
    assert.deepEqual(runHook({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'frontend', brief: 'Build UI' } },
    }, env), { decision: 'allow', overwrite: { model: 'gsds/deepseek-v4.1-flash-1214-max' } })

    // Explicit model always overrides role config
    assert.deepEqual(runHook({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'verifier', model: 'gemini-4-neon-xhigh', brief: 'Verify' } },
    }, env), { decision: 'allow' })

    // __follow_main__ skips fallback to defaultSwarmWorkerModel
    saveHybridConfig({ swarmRoleModels: { verifier: '__follow_main__' } }, cfgPath)
    assert.deepEqual(runHook({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'verifier', brief: 'Verify on main' } },
    }, env), { decision: 'allow' })
    // Other role keys stay intact after partial merge
    assert.equal(loadHybridConfig(cfgPath).swarmRoleModels.monitor, 'gemini-4-hydrogen-low')
  })

  it('normalizes, clamps, and persists swarmRoleClassifier config cleanly', () => {
    assert.deepEqual(DEFAULT_HYBRID_CONFIG.swarmRoleClassifier, {
      enabled: true,
      model: '',
      timeoutMs: 4500,
      overrideExplicitModel: false,
    })

    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')

    const saved = saveHybridConfig({
      swarmRoleClassifier: {
        enabled: false,
        model: '  soul::deepseek-v4.1-flash-1214  ',
        timeoutMs: 99999,
        overrideExplicitModel: true,
      },
    }, cfgPath)
    assert.deepEqual(saved.swarmRoleClassifier, {
      enabled: false,
      model: 'soul::deepseek-v4.1-flash-1214',
      timeoutMs: 8000,
      overrideExplicitModel: true,
    })

    // Partial merge preserves unspecified keys & clamps lower bound
    const merged = saveHybridConfig({
      swarmRoleClassifier: {
        enabled: true,
        timeoutMs: 200,
      },
    }, cfgPath)
    assert.deepEqual(merged.swarmRoleClassifier, {
      enabled: true,
      model: 'soul::deepseek-v4.1-flash-1214',
      timeoutMs: 1000,
      overrideExplicitModel: true,
    })

    assert.deepEqual(loadHybridConfig(cfgPath).swarmRoleClassifier, merged.swarmRoleClassifier)
  })

  it('computes hasDifferentiatedRoleTargets and resolveRoleTarget accurately', () => {
    assert.equal(hasDifferentiatedRoleTargets({
      defaultWorker: 'm-default',
      roles: { verifier: '', researcher: '', monitor: '', narrator: '' },
    }), false)

    assert.equal(hasDifferentiatedRoleTargets({
      defaultWorker: 'm-default',
      roles: { verifier: 'm-default', researcher: 'm-default', monitor: '', narrator: '' },
    }), false)

    assert.equal(hasDifferentiatedRoleTargets({
      defaultWorker: 'm-default',
      roles: { verifier: FOLLOW_MAIN_SENTINEL, researcher: '', monitor: '', narrator: '' },
    }), true)

    assert.equal(hasDifferentiatedRoleTargets({
      defaultWorker: '',
      roles: { verifier: '', researcher: 'm-research', monitor: '', narrator: '' },
    }), true)

    assert.equal(hasDifferentiatedRoleTargets({
      defaultWorker: FOLLOW_MAIN_SENTINEL,
      roles: { verifier: '', researcher: '', monitor: 'm-monitor', narrator: 'm-narrator' },
    }), false)

    const routing = {
      defaultWorker: 'm-default',
      roles: {
        verifier: FOLLOW_MAIN_SENTINEL,
        researcher: 'm-research',
        monitor: '',
        narrator: FOLLOW_MAIN_SENTINEL,
      },
    }
    assert.equal(resolveRoleTarget('worker', routing), 'm-default')
    assert.equal(resolveRoleTarget('verifier', routing), '')
    assert.equal(resolveRoleTarget('researcher', routing), 'm-research')
    assert.equal(resolveRoleTarget('monitor', routing), '')
    assert.equal(resolveRoleTarget('narrator', routing), '')
  })

  it('auto-picks fastest healthy third-party model while skipping cooldown models', () => {
    const providers = [
      {
        id: 'p_slow',
        name: 'Slow',
        protocol: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9999/responses',
        apiKey: 'sk',
        models: ['big-model-pro'],
      },
      {
        id: 'p_cool',
        name: 'Cooling',
        protocol: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9999/responses',
        apiKey: 'sk',
        models: ['fast-mini-flash'],
      },
      {
        id: 'p_fast',
        name: 'Fast',
        protocol: 'openai-responses',
        baseUrl: 'http://127.0.0.1:9999/responses',
        apiKey: 'sk',
        models: ['deepseek-v4.1-flash'],
      },
    ]

    const now = Date.now()
    const healthStore = {
      'p_cool::fast-mini-flash': { status: 'cooldown', cooldownUntil: now + 60_000, ewmaMs: 50 },
      'p_slow::big-model-pro': { status: 'ok', cooldownUntil: 0, ewmaMs: 9000 },
      'p_fast::deepseek-v4.1-flash': { status: 'ok', cooldownUntil: 0, ewmaMs: 800 },
    }

    const picked = pickClassifierModel(providers, { healthStore })
    assert.equal(picked?.ref, 'p_fast::deepseek-v4.1-flash')

    // Preferred model overrides auto-pick
    const preferred = pickClassifierModel(providers, {
      preferredModel: 'p_slow::big-model-pro',
      healthStore,
    })
    assert.equal(preferred?.ref, 'p_slow::big-model-pro')

    // Bare model name / effort-suffixed identifier also resolves
    const preferredBare = pickClassifierModel(providers, {
      preferredModel: 'deepseek-v4.1-flash-low',
      healthStore,
    })
    assert.equal(preferredBare?.ref, 'p_fast::deepseek-v4.1-flash')
  })

  it('heuristically classifies English and Chinese worker briefs cleanly', () => {
    assert.equal(heuristicClassifyRole({ name: 'monitor-2', brief: 'watch' }).role, 'monitor')
    assert.equal(heuristicClassifyRole({ name: 'narrator', brief: 'summarize' }).role, 'narrator')
    assert.equal(heuristicClassifyRole({ name: 'helper', brief: 'Read-only investigation of ctx cache; do not modify files' }).role, 'researcher')
    assert.equal(heuristicClassifyRole({ name: 'alpha', brief: 'Review PR and verify tests pass without editing' }).role, 'verifier')
    assert.equal(heuristicClassifyRole({ name: 'beta', brief: '请只读排查缓存命中率问题，不要修改代码' }).role, 'researcher')
    assert.equal(heuristicClassifyRole({ name: 'gamma', brief: '请对提交做代码审查与验收核对' }).role, 'verifier')
    assert.equal(heuristicClassifyRole({ name: 'delta', brief: '实现新的认证模块并修复边界问题' }).role, 'worker')
    assert.equal(heuristicClassifyRole({ name: 'epsilon', brief: 'Do some general work' }).role, 'worker')
  })

  it('classifies workers via mock LLM server, caches hits, supports uniform-skip, and falls back on timeout/errors', async () => {
    const dir = makeTmpDir()
    const seenRequests = []
    const roleMap = {
      'pr4-reviewer': { role: 'verifier', reason: 'reviews pull request diff' },
      'ctx-655k-scout': { role: 'researcher', reason: 'read-only scout of context window' },
      'auth-builder': { role: 'worker', reason: 'implements authentication module' },
    }

    let mode = 'ok'
    const mockServer = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        seenRequests.push(body)
        if (mode === 'error500') {
          res.writeHead(500, { 'content-type': 'text/plain' })
          res.end('upstream internal error')
          return
        }
        if (mode === 'timeout') {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200, { 'content-type': 'text/event-stream' })
              res.end('data: {"type":"response.completed","response":{"status":"completed"}}\n\n')
            }
          }, 2500)
          return
        }
        const userText = JSON.stringify(body.input || '')
        let chosen = { role: 'worker', reason: 'general worker' }
        for (const [key, val] of Object.entries(roleMap)) {
          if (userText.includes(key)) {
            chosen = val
            break
          }
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        const delta = `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: JSON.stringify(chosen) })}\n\n`
        const done = `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`
        res.end(delta + done)
      })
    })
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise(resolve => mockServer.close(resolve)))
    const port = mockServer.address().port

    const providers = [
      {
        id: 'mock_cls',
        name: 'Mock Classifier',
        protocol: 'openai-responses',
        baseUrl: `http://127.0.0.1:${port}/responses`,
        apiKey: 'sk-mock',
        models: ['deepseek-v4.1-flash'],
      },
    ]
    const routing = {
      defaultWorker: 'deepseek-v4.1-flash-1214-max',
      roles: {
        verifier: 'magpie-3/claude/claude-opus-5-6-high',
        researcher: 'gemini-4-neon-low',
        monitor: '',
        narrator: '',
      },
    }

    // 0. Exact monitor/narrator -> 0 HTTP calls
    const exactRes = await classifySwarmRole({
      name: 'monitor-1',
      brief: 'anything',
      routing,
      classifierConfig: { enabled: true, model: '', timeoutMs: 2000, overrideExplicitModel: false },
      providers,
      dataDir: dir,
    })
    assert.equal(exactRes.role, 'monitor')
    assert.equal(exactRes.method, 'exact')
    assert.equal(seenRequests.length, 0)

    // 1. Uniform-skip -> 0 HTTP calls when all roles map to same target
    const uniformRes = await classifySwarmRole({
      name: 'pr4-reviewer',
      brief: 'Review PR',
      routing: {
        defaultWorker: 'same-model',
        roles: { verifier: '', researcher: '', monitor: '', narrator: '' },
      },
      classifierConfig: { enabled: true, model: '', timeoutMs: 2000, overrideExplicitModel: false },
      providers,
      dataDir: dir,
    })
    assert.equal(uniformRes.role, 'worker')
    assert.equal(uniformRes.method, 'uniform-skip')
    assert.equal(seenRequests.length, 0)

    // 2. LLM semantic classification on creative names (name doesn't match regexes)
    const verifyRes = await classifySwarmRole({
      name: 'pr4-reviewer',
      brief: 'Check pull request #4 diff and report issues only',
      routing,
      classifierConfig: { enabled: true, model: '', timeoutMs: 2500, overrideExplicitModel: false },
      providers,
      dataDir: dir,
    })
    assert.equal(verifyRes.role, 'verifier')
    assert.equal(verifyRes.method, 'llm')
    assert.equal(verifyRes.classifierModel, 'mock_cls::deepseek-v4.1-flash')
    assert.equal(seenRequests.length, 1)

    const scoutRes = await classifySwarmRole({
      name: 'ctx-655k-scout',
      brief: 'Investigate the 655k context window limit across branches',
      routing,
      classifierConfig: { enabled: true, model: '', timeoutMs: 2500, overrideExplicitModel: false },
      providers,
      dataDir: dir,
    })
    assert.equal(scoutRes.role, 'researcher')
    assert.equal(scoutRes.method, 'llm')
    assert.equal(seenRequests.length, 2)

    const builderRes = await classifySwarmRole({
      name: 'auth-builder',
      brief: 'Implement OAuth token refresh flow and unit tests',
      routing,
      classifierConfig: { enabled: true, model: '', timeoutMs: 2500, overrideExplicitModel: false },
      providers,
      dataDir: dir,
    })
    assert.equal(builderRes.role, 'worker')
    assert.equal(builderRes.method, 'llm')
    assert.equal(seenRequests.length, 3)

    // 3. Cache hit within 5m TTL -> 0 additional HTTP calls
    const cachedRes = await classifySwarmRole({
      name: 'pr4-reviewer',
      brief: 'Check pull request #4 diff and report issues only',
      routing,
      classifierConfig: { enabled: true, model: '', timeoutMs: 2500, overrideExplicitModel: false },
      providers,
      dataDir: dir,
    })
    assert.equal(cachedRes.role, 'verifier')
    assert.equal(cachedRes.method, 'cache')
    assert.equal(seenRequests.length, 3)

    // bypassCache forces fresh LLM call
    const bypassRes = await classifySwarmRole({
      name: 'pr4-reviewer',
      brief: 'Check pull request #4 diff and report issues only',
      routing,
      classifierConfig: { enabled: true, model: '', timeoutMs: 2500, overrideExplicitModel: false },
      providers,
      dataDir: dir,
      bypassCache: true,
    })
    assert.equal(bypassRes.role, 'verifier')
    assert.equal(bypassRes.method, 'llm')
    assert.equal(seenRequests.length, 4)

    // 4. HTTP 500 -> graceful heuristic fallback
    mode = 'error500'
    const errFallback = await classifySwarmRole({
      name: 'pr4-reviewer',
      brief: 'Review PR diff and verify tests without editing',
      routing,
      classifierConfig: { enabled: true, model: '', timeoutMs: 2000, overrideExplicitModel: false },
      providers,
      dataDir: dir,
    })
    assert.equal(errFallback.role, 'verifier')
    assert.equal(errFallback.method, 'heuristic')
    assert.ok(errFallback.reason.includes('llm fallback'))

    // 5. Timeout -> graceful heuristic fallback within configured timeout
    mode = 'timeout'
    const t0 = Date.now()
    const timeoutFallback = await classifySwarmRole({
      name: 'ctx-scout-unlisted',
      brief: 'Read-only exploration of architecture; do not modify files',
      routing,
      classifierConfig: { enabled: true, model: '', timeoutMs: 1000, overrideExplicitModel: false },
      providers,
      dataDir: dir,
    })
    const dt = Date.now() - t0
    assert.equal(timeoutFallback.role, 'researcher')
    assert.equal(timeoutFallback.method, 'heuristic')
    assert.ok(dt >= 900 && dt < 2200, `expected ~1000ms timeout fallback, got ${dt}ms`)

    assert.equal(resolveClassifierCachePath(dir), join(dir, 'swarm-role-classifier-cache.json'))
    assert.equal(resolveRoutingLogPath(dir), join(dir, 'swarm-routing-log.json'))
  })

  it('routes creative worker names through mock LLM classifier in hook subprocess, honors overrideExplicitModel, and writes routing log', async () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const localStorePath = join(dir, 'config.json')

    let requestCount = 0
    const mockServer = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        requestCount += 1
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        const userText = JSON.stringify(body.input || '')
        const chosen = userText.includes('pr4-reviewer')
          ? { role: 'verifier', reason: 'PR review task' }
          : userText.includes('ctx-655k-scout')
            ? { role: 'researcher', reason: 'exploration task' }
            : { role: 'worker', reason: 'implementation task' }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: JSON.stringify(chosen) })}\n\n`
          + `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
        )
      })
    })
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise(resolve => mockServer.close(resolve)))
    const port = mockServer.address().port

    writeFileSync(localStorePath, JSON.stringify({
      providers: [
        {
          id: 'mock_cls',
          name: 'Mock',
          protocol: 'openai-responses',
          baseUrl: `http://127.0.0.1:${port}/responses`,
          apiKey: 'sk-test',
          models: ['deepseek-v4.1-flash'],
        },
        {
          id: 'magpie',
          name: 'Magpie',
          protocol: 'openai-responses',
          baseUrl: 'https://codes.soulapp-inc.cn/bce/responses',
          apiKey: 'sk-test',
          models: ['claude/claude-opus-5-6'],
        },
      ],
    }), 'utf8')

    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'deepseek-v4.1-flash-1214-max',
      swarmRoleModels: {
        verifier: 'magpie::claude/claude-opus-5-6',
        researcher: 'gemini-4-neon-low',
        monitor: '',
        narrator: '',
      },
      swarmRoleClassifier: {
        enabled: true,
        model: 'mock_cls::deepseek-v4.1-flash',
        timeoutMs: 2500,
        overrideExplicitModel: false,
      },
      swarmRoleEffort: {
        worker: { mode: 'fixed' },
        verifier: { mode: 'fixed' },
        researcher: { mode: 'fixed' },
        monitor: { mode: 'fixed' },
        narrator: { mode: 'fixed' },
      },
    }), 'utf8')

    const env = {
      AGY_SUPPLIER_HYBRID_CONFIG: cfgPath,
      AGY_SUPPLIER_LOCAL_STORE: localStorePath,
      AGY_SUPPLIER_SHARED_STORE: join(dir, 'missing-shared.json'),
      AGY_SUPPLIER_HEALTH_STORE: join(dir, 'health.json'),
      AGY_SUPPLIER_DATA_DIR: dir,
    }

    // 1. Creative name routed via LLM classifier to verifier model
    const r1 = await runHookAsync({
      toolCall: {
        name: 'swarm',
        args: { action: 'add', name: 'pr4-reviewer', brief: 'Review PR #4 for quality issues' },
      },
    }, env)
    assert.deepEqual(r1, { decision: 'allow', overwrite: { model: 'claude/claude-opus-5-6-max' } })
    assert.equal(requestCount, 1)

    // 2. Second invocation with same input hits disk cache -> 0 new HTTP calls
    const r2 = await runHookAsync({
      toolCall: {
        name: 'swarm',
        args: { action: 'add', name: 'pr4-reviewer', brief: 'Review PR #4 for quality issues' },
      },
    }, env)
    assert.deepEqual(r2, { decision: 'allow', overwrite: { model: 'claude/claude-opus-5-6-max' } })
    assert.equal(requestCount, 1)

    // 3. overrideExplicitModel: false preserves explicit model with 0 HTTP calls
    const rExplicitProtected = await runHookAsync({
      toolCall: {
        name: 'swarm',
        args: { action: 'add', name: 'ctx-655k-scout', model: 'gemini-4-neon-xhigh', brief: 'Scout codebase' },
      },
    }, env)
    assert.deepEqual(rExplicitProtected, { decision: 'allow' })
    assert.equal(requestCount, 1)

    // 4. overrideExplicitModel: true intercepts and rewrites explicit model even for creative name
    const cfgWithOverride = JSON.parse(readFileSync(cfgPath, 'utf8'))
    cfgWithOverride.swarmRoleClassifier.overrideExplicitModel = true
    writeFileSync(cfgPath, JSON.stringify(cfgWithOverride), 'utf8')

    const rExplicitOverwritten = await runHookAsync({
      toolCall: {
        name: 'swarm',
        args: { action: 'add', name: 'ctx-655k-scout', model: 'gemini-4-neon-xhigh', brief: 'Investigate context window' },
      },
    }, env)
    assert.deepEqual(rExplicitOverwritten, { decision: 'allow', overwrite: { model: 'gemini-4-neon-low' } })
    assert.equal(requestCount, 2)

    // 5. Routing log persisted with rolling entries
    const log = readSwarmRoutingLog(dir)
    assert.equal(log.length, 3)
    assert.equal(log[0].workerName, 'pr4-reviewer')
    assert.equal(log[0].role, 'verifier')
    assert.equal(log[0].method, 'llm')
    assert.equal(log[0].resolvedModel, 'claude/claude-opus-5-6-max')
    assert.equal(log[0].overwritten, true)
    assert.equal(log[1].method, 'cache')
    assert.equal(log[2].workerName, 'ctx-655k-scout')
    assert.equal(log[2].role, 'researcher')
    assert.equal(log[2].explicitModel, 'gemini-4-neon-xhigh')
    assert.equal(log[2].resolvedModel, 'gemini-4-neon-low')
    assert.equal(log[2].overwritten, true)

    // 6. Rolling cap at 20 entries
    for (let i = 0; i < 25; i++) {
      appendSwarmRoutingLog({ at: String(i), workerName: `w-${i}`, role: 'worker', method: 'heuristic' }, dir)
    }
    const capped = readSwarmRoutingLog(dir)
    assert.equal(capped.length, 20)
    assert.equal(capped[capped.length - 1].workerName, 'w-24')
  })

  it('falls back to heuristic classifier with exit 0 when LLM endpoint returns 500 in hook subprocess', () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const localStorePath = join(dir, 'config.json')

    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'base-model',
      swarmRoleModels: {
        verifier: 'verifier-model',
        researcher: 'researcher-model',
        monitor: '',
        narrator: '',
      },
      swarmRoleClassifier: {
        enabled: true,
        model: 'mock_cls::bad-model',
        timeoutMs: 2000,
        overrideExplicitModel: false,
      },
    }), 'utf8')

    writeFileSync(localStorePath, JSON.stringify({
      providers: [
        {
          id: 'mock_cls',
          name: 'Bad',
          protocol: 'openai-responses',
          baseUrl: 'http://127.0.0.1:1/responses',
          apiKey: 'sk-test',
          models: ['bad-model'],
        },
      ],
    }), 'utf8')

    const res = runHook({
      toolCall: {
        name: 'swarm',
        args: { action: 'add', name: 'tester-42', brief: '请对新提交做代码审查与验收核对' },
      },
    }, {
      AGY_SUPPLIER_HYBRID_CONFIG: cfgPath,
      AGY_SUPPLIER_LOCAL_STORE: localStorePath,
      AGY_SUPPLIER_SHARED_STORE: join(dir, 'missing-shared.json'),
      AGY_SUPPLIER_HEALTH_STORE: join(dir, 'health.json'),
      AGY_SUPPLIER_DATA_DIR: dir,
    })

    assert.deepEqual(res, { decision: 'allow', overwrite: { model: 'verifier-model' } })
    const log = readSwarmRoutingLog(dir)
    assert.equal(log.length, 1)
    assert.equal(log[0].role, 'verifier')
    assert.equal(log[0].method, 'heuristic')
  })

  it('snaps complexity to supported efforts across DeepSeek, Qwen4, Gemini Neon, and Carbon/Claude with bounds', () => {
    assert.deepEqual(EFFORT_ORDER, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    assert.deepEqual(VALID_COMPLEXITIES, ['low', 'medium', 'high', 'max'])
    assert.equal(stripEffortSuffix('gemini-4-neon-high'), 'gemini-4-neon')
    assert.equal(stripEffortSuffix('deepseek-v4.1-flash-1214-xhigh'), 'deepseek-v4.1-flash-1214')
    assert.equal(stripEffortSuffix('gpt-4o'), 'gpt-4o')
    assert.ok(NATIVE_MODEL_EFFORTS['gemini-4-neon'].includes('xhigh'))

    // DeepSeek: ['off', 'low', 'high', 'max']
    const ds = ['off', 'low', 'high', 'max']
    assert.equal(snapComplexityToEffort('low', ds), 'low')
    assert.equal(snapComplexityToEffort('medium', ds), 'high')
    assert.equal(snapComplexityToEffort('high', ds), 'high')
    assert.equal(snapComplexityToEffort('max', ds), 'max')
    assert.equal(snapComplexityToEffort('low', ds, { minEffort: 'high', maxEffort: 'max' }), 'high')
    assert.equal(snapComplexityToEffort('max', ds, { minEffort: 'off', maxEffort: 'low' }), 'low')

    // Qwen4: ['off', 'low', 'high', 'xhigh']
    const q4 = ['off', 'low', 'high', 'xhigh']
    assert.equal(snapComplexityToEffort('low', q4), 'low')
    assert.equal(snapComplexityToEffort('medium', q4), 'high')
    assert.equal(snapComplexityToEffort('high', q4), 'high')
    assert.equal(snapComplexityToEffort('max', q4), 'xhigh')
    assert.equal(snapComplexityToEffort('max', q4, { minEffort: 'low', maxEffort: 'high' }), 'high')

    // Gemini Neon: ['low', 'medium', 'high', 'xhigh']
    const neon = ['low', 'medium', 'high', 'xhigh']
    assert.equal(snapComplexityToEffort('low', neon), 'low')
    assert.equal(snapComplexityToEffort('medium', neon), 'medium')
    assert.equal(snapComplexityToEffort('high', neon), 'high')
    assert.equal(snapComplexityToEffort('max', neon), 'xhigh')
    assert.equal(snapComplexityToEffort('low', neon, { minEffort: 'medium', maxEffort: 'high' }), 'medium')
    assert.equal(snapComplexityToEffort('max', neon, { minEffort: 'medium', maxEffort: 'high' }), 'high')

    // Gemini Carbon / Claude: ['low', 'medium', 'high']
    const carbon = ['low', 'medium', 'high']
    assert.equal(snapComplexityToEffort('low', carbon), 'low')
    assert.equal(snapComplexityToEffort('medium', carbon), 'medium')
    assert.equal(snapComplexityToEffort('high', carbon), 'high')
    assert.equal(snapComplexityToEffort('max', carbon), 'high')

    // Non-overlapping bounds pick closest (>= min first, else <= max)
    assert.equal(snapComplexityToEffort('low', carbon, { minEffort: 'xhigh', maxEffort: 'max' }), 'high')
    assert.equal(snapComplexityToEffort('high', ['medium', 'high', 'max'], { minEffort: 'off', maxEffort: 'minimal' }), 'medium')
    // Inverted min > max normalizes to maxEffort = minEffort
    assert.equal(snapComplexityToEffort('low', neon, { minEffort: 'high', maxEffort: 'low' }), 'high')
  })

  it('resolves --providerId suffixes to the named provider when two providers share a model name', () => {
    const provider = (id, reasoningEfforts) => ({
      id,
      name: id,
      protocol: 'openai-responses',
      baseUrl: `https://${id.toLowerCase()}.example.com/responses`,
      apiKey: 'sk',
      models: ['gpt-6-terra'],
      modelMeta: { 'gpt-6-terra': { reasoningEfforts } },
    })
    const providers = [provider('provA', ['low', 'medium']), provider('provB', ['high', 'max'])]
    const efforts = (modelId, list = providers) => getSupportedEffortsForModel(modelId, { providers: list })

    for (const list of [providers, [...providers].reverse()]) {
      assert.deepEqual(efforts('gpt-6-terra--provb-max', list), ['high', 'max'])
      assert.deepEqual(efforts('gpt-6-terra--prova-low', list), ['low', 'medium'])
      assert.deepEqual(efforts('gpt-6-terra--provb', list), ['high', 'max'])
    }
    // An id that is a prefix of another one, or that no provider has, must not match
    assert.deepEqual(efforts('gpt-6-terra--prov-b-max', [provider('prov', ['low']), provider('prov-b', ['high', 'max'])]), ['high', 'max'])
    assert.deepEqual(efforts('gpt-6-terra--provc-max'), [])
  })

  it('classifies EN/ZH complexity heuristically and applies effort snapping to native and third-party models', () => {
    assert.equal(heuristicClassifyRole({ name: 'monitor-1', brief: 'watch' }).complexity, 'low')
    assert.equal(heuristicClassifyRole({ name: 'narrator', brief: 'report' }).complexity, 'low')
    assert.equal(heuristicClassifyRole({ name: 'docs', brief: 'Fix README typo and update copy' }).complexity, 'low')
    assert.equal(heuristicClassifyRole({ name: '文案', brief: '顺手微调注释文案错别字' }).complexity, 'low')
    assert.equal(heuristicClassifyRole({ name: 'coder', brief: 'Implement user profile endpoint' }).complexity, 'medium')
    assert.equal(heuristicClassifyRole({ name: 'rev', brief: 'Deep security review and audit' }).complexity, 'high')
    assert.equal(heuristicClassifyRole({ name: 're', brief: '请对二进制协议做逆向排查竞态死锁根治' }).complexity, 'max')

    const providers = [
      {
        id: 'soul',
        name: 'Soul',
        protocol: 'openai-responses',
        baseUrl: 'https://soul.example.com/responses',
        apiKey: 'sk',
        models: ['deepseek-v4.1-flash-1214', 'gpt-4o'],
        modelMeta: {
          'deepseek-v4.1-flash-1214': { reasoningEfforts: ['off', 'low', 'high', 'max'] },
          'gpt-4o': { supportsThinking: false },
        },
      },
    ]

    assert.deepEqual(getSupportedEffortsForModel('deepseek-v4.1-flash-1214', { providers }), ['off', 'low', 'high', 'max'])
    assert.deepEqual(getSupportedEffortsForModel('gpt-4o', { providers }), [])
    assert.deepEqual(getSupportedEffortsForModel('gemini-4-neon-high', { providers }), ['low', 'medium', 'high', 'xhigh'])
    assert.deepEqual(
      getSupportedEffortsForModel('custom-native-x-high', {
        providers,
        nativeCache: { groupedModels: { 'custom-native-x': { supportedThinkingLevels: ['low', 'high'] } } },
      }),
      ['low', 'high'],
    )

    // Third-party auto vs fixed vs non-reasoning
    assert.equal(
      applyEffortToModel('soul::deepseek-v4.1-flash-1214', { complexity: 'low', roleEffort: { mode: 'auto', minEffort: '', maxEffort: '' }, providers }),
      'deepseek-v4.1-flash-1214-low',
    )
    assert.equal(
      applyEffortToModel('soul::deepseek-v4.1-flash-1214', { complexity: 'max', roleEffort: { mode: 'auto', minEffort: 'low', maxEffort: 'high' }, providers }),
      'deepseek-v4.1-flash-1214-high',
    )
    assert.equal(
      applyEffortToModel('deepseek-v4.1-flash-1214-low', { complexity: 'max', roleEffort: { mode: 'fixed', minEffort: '', maxEffort: '' }, providers }),
      'deepseek-v4.1-flash-1214-low',
    )
    assert.equal(
      applyEffortToModel('soul::gpt-4o', { complexity: 'max', roleEffort: { mode: 'auto', minEffort: '', maxEffort: '' }, providers }),
      'gpt-4o',
    )

    // Native auto vs fixed
    assert.equal(
      applyEffortToModel('gemini-4-neon-high', { complexity: 'low', roleEffort: { mode: 'auto', minEffort: '', maxEffort: '' }, providers }),
      'gemini-4-neon-low',
    )
    assert.equal(
      applyEffortToModel('gemini-4-neon-high', { complexity: 'max', roleEffort: { mode: 'auto', minEffort: '', maxEffort: '' }, providers }),
      'gemini-4-neon-xhigh',
    )
    assert.equal(
      applyEffortToModel('gemini-4-neon-low', { complexity: 'max', roleEffort: { mode: 'fixed', minEffort: '', maxEffort: '' }, providers }),
      'gemini-4-neon-low',
    )
    // Unknown gateway-prefixed string stays untouched
    assert.equal(
      applyEffortToModel('magpie-3/claude/claude-opus-5-6-high', { complexity: 'low', roleEffort: { mode: 'auto', minEffort: '', maxEffort: '' }, providers }),
      'magpie-3/claude/claude-opus-5-6-high',
    )

    // shouldSkipClassification: do NOT uniform-skip when auto role has >= 2 selectable efforts
    assert.equal(
      shouldSkipClassification({
        defaultWorker: 'gemini-4-neon-high',
        roles: { verifier: '', researcher: '', monitor: '', narrator: '' },
        roleEffort: { worker: { mode: 'auto', minEffort: '', maxEffort: '' } },
      }, { providers }),
      false,
    )
    assert.equal(
      shouldSkipClassification({
        defaultWorker: 'gemini-4-neon-high',
        roles: { verifier: '', researcher: '', monitor: '', narrator: '' },
        roleEffort: {
          worker: { mode: 'fixed', minEffort: '', maxEffort: '' },
          verifier: { mode: 'fixed', minEffort: '', maxEffort: '' },
          researcher: { mode: 'fixed', minEffort: '', maxEffort: '' },
        },
      }, { providers }),
      true,
    )
    assert.equal(
      shouldSkipClassification({
        defaultWorker: 'gemini-4-neon-high',
        roles: { verifier: '', researcher: '', monitor: '', narrator: '' },
        roleEffort: {
          worker: { mode: 'auto', minEffort: 'high', maxEffort: 'high' },
          verifier: { mode: 'fixed', minEffort: '', maxEffort: '' },
          researcher: { mode: 'fixed', minEffort: '', maxEffort: '' },
        },
      }, { providers }),
      true,
    )
  })

  it('performs 2D LLM evaluation with workspace/tasks context and falls back on low/unavailable native quota', async () => {
    const dir = makeTmpDir()
    const seenBodies = []
    const mockServer = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        seenBodies.push(body)
        const text = JSON.stringify(body.input || '')
        const chosen = text.includes('readme-tweaker')
          ? { role: 'worker', complexity: 'low', reason: 'simple doc tweak' }
          : text.includes('race-hunter')
            ? { role: 'researcher', complexity: 'max', reason: 'concurrency deadlock debugging' }
            : { role: 'verifier', complexity: 'high', reason: 'security review' }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: JSON.stringify(chosen) })}\n\n`
          + `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
        )
      })
    })
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise(resolve => mockServer.close(resolve)))
    const port = mockServer.address().port

    const providers = [
      {
        id: 'soul',
        name: 'Soul',
        protocol: 'openai-responses',
        baseUrl: `http://127.0.0.1:${port}/responses`,
        apiKey: 'sk',
        models: ['deepseek-v4.1-flash-1214', 'qwen4-35b-a3b'],
        modelMeta: {
          'deepseek-v4.1-flash-1214': { reasoningEfforts: ['off', 'low', 'high', 'max'] },
          'qwen4-35b-a3b': { reasoningEfforts: ['off', 'low', 'high', 'xhigh'] },
        },
      },
    ]

    const futureReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString()
    const pastReset = new Date(Date.now() - 3600 * 1000).toISOString()
    const staleAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
    const nowIso = new Date().toISOString()

    // Direct checkNativeModelQuota tests
    const quotaCache = {
      version: 1,
      updatedAt: nowIso,
      models: {
        'gemini-4-neon-low': { remainingFraction: 0.12, resetTime: futureReset, available: true },
        'gemini-4-neon-xhigh': { remainingFraction: 0.12, resetTime: futureReset, available: true },
        'gemini-4-carbon-high': { remainingFraction: 0.9, resetTime: futureReset, available: false, state: 'MODEL_AVAILABILITY_STATE_EXHAUSTED' },
        'gemini-4-helium-high': { remainingFraction: 0.05, resetTime: pastReset, available: true },
        'gemini-4-hydrogen-high': { remainingFraction: 0.6, resetTime: futureReset, available: true },
      },
    }
    assert.equal(checkNativeModelQuota('gemini-4-neon-low', { quotaCache, threshold: 0.2, providers }).low, true)
    assert.equal(checkNativeModelQuota('gemini-4-carbon-high', { quotaCache, threshold: 0.2, providers }).low, true)
    assert.equal(checkNativeModelQuota('gemini-4-helium-high', { quotaCache, threshold: 0.2, providers }).low, false)
    assert.equal(checkNativeModelQuota('gemini-4-hydrogen-high', { quotaCache, threshold: 0.2, providers }).low, false)
    assert.equal(checkNativeModelQuota('deepseek-v4.1-flash-1214-low', { quotaCache, threshold: 0.2, providers }).low, false)
    assert.equal(
      checkNativeModelQuota('gemini-4-neon-low', {
        quotaCache: { version: 1, updatedAt: staleAt, models: { 'gemini-4-neon-low': { remainingFraction: 0.01, resetTime: '' } } },
        threshold: 0.2,
        providers,
      }).low,
      false,
    )

    // pickThirdPartyFallbackModel skips cooling down preferred model
    const pickedSkipCooldown = pickThirdPartyFallbackModel(providers, {
      preferredModel: 'soul::deepseek-v4.1-flash-1214',
      healthStore: { 'soul::deepseek-v4.1-flash-1214': { cooldownUntil: Date.now() + 60_000 } },
      complexity: 'max',
      roleEffort: { mode: 'auto', minEffort: '', maxEffort: '' },
      respectRoleEffort: true,
    })
    assert.equal(pickedSkipCooldown.modelId, 'qwen4-35b-a3b-xhigh')
    assert.equal(pickedSkipCooldown.snappedEffort, 'xhigh')

    // resolveSwarmRouteDecision: uniform target with auto effort STILL calls LLM for 2D complexity
    const uniformAutoDecision = await resolveSwarmRouteDecision({
      name: 'readme-tweaker',
      brief: 'Fix README typo',
      tasks: ['docs/a.md', 'docs/b.md'],
      workspace: 'share',
      routing: {
        defaultWorker: 'soul::deepseek-v4.1-flash-1214',
        roles: { verifier: '', researcher: '', monitor: '', narrator: '' },
        roleEffort: { worker: { mode: 'auto', minEffort: '', maxEffort: '' } },
        classifier: { enabled: true, model: 'soul::deepseek-v4.1-flash-1214', timeoutMs: 2500 },
      },
      providers,
      dataDir: dir,
      quotaCache,
    })
    assert.equal(uniformAutoDecision.role, 'worker')
    assert.equal(uniformAutoDecision.complexity, 'low')
    assert.equal(uniformAutoDecision.method, 'llm')
    assert.equal(uniformAutoDecision.resolvedModel, 'deepseek-v4.1-flash-1214-low')
    assert.equal(uniformAutoDecision.snappedEffort, 'low')
    assert.equal(uniformAutoDecision.quotaFallback, false)
    const firstUserPrompt = JSON.stringify(seenBodies[0].input)
    assert.ok(firstUserPrompt.includes('Tasks (2)'))
    assert.ok(firstUserPrompt.includes('Workspace: share'))

    // resolveSwarmRouteDecision: low-quota native researcher falls back to third-party with complexity snapping
    const fallbackDecision = await resolveSwarmRouteDecision({
      name: 'race-hunter',
      brief: 'Find subtle race condition and deadlock',
      workspace: 'inherit',
      routing: {
        defaultWorker: 'soul::deepseek-v4.1-flash-1214',
        roles: { verifier: 'gemini-4-carbon-high', researcher: 'gemini-4-neon-low', monitor: '', narrator: '' },
        roleEffort: { researcher: { mode: 'auto', minEffort: '', maxEffort: '' } },
        quotaFallback: { enabled: true, threshold: 0.2, fallbackModel: 'soul::deepseek-v4.1-flash-1214', respectRoleEffort: true },
        classifier: { enabled: true, model: 'soul::deepseek-v4.1-flash-1214', timeoutMs: 2500 },
      },
      providers,
      dataDir: dir,
      quotaCache,
    })
    assert.equal(fallbackDecision.role, 'researcher')
    assert.equal(fallbackDecision.complexity, 'max')
    assert.equal(fallbackDecision.quotaFallback, true)
    assert.equal(fallbackDecision.originalModel, 'gemini-4-neon-xhigh')
    assert.equal(fallbackDecision.quotaRemaining, 0.12)
    assert.equal(fallbackDecision.resolvedModel, 'deepseek-v4.1-flash-1214-max')
    assert.equal(fallbackDecision.snappedEffort, 'max')

    // resolveSwarmRouteDecision: healthy native model stays native with dynamic effort snapping
    const healthyNativeDecision = await resolveSwarmRouteDecision({
      name: 'race-hunter',
      brief: 'Find subtle race condition and deadlock',
      routing: {
        defaultWorker: 'soul::deepseek-v4.1-flash-1214',
        roles: { verifier: '', researcher: 'gemini-4-hydrogen-low', monitor: '', narrator: '' },
        roleEffort: { researcher: { mode: 'auto', minEffort: '', maxEffort: '' } },
        quotaFallback: { enabled: true, threshold: 0.2, fallbackModel: 'soul::deepseek-v4.1-flash-1214', respectRoleEffort: true },
        classifier: { enabled: true, model: 'soul::deepseek-v4.1-flash-1214', timeoutMs: 2500 },
      },
      providers,
      dataDir: dir,
      quotaCache,
    })
    assert.equal(healthyNativeDecision.quotaFallback, false)
    assert.equal(healthyNativeDecision.resolvedModel, 'gemini-4-hydrogen-xhigh')
    assert.equal(healthyNativeDecision.snappedEffort, 'xhigh')
  })

  it('executes hook subprocess end-to-end for dynamic effort snapping and low-quota third-party fallback', async () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const localStorePath = join(dir, 'config.json')
    const futureReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString()
    const pastReset = new Date(Date.now() - 3600 * 1000).toISOString()

    writeFileSync(localStorePath, JSON.stringify({
      providers: [
        {
          id: 'soul',
          name: 'Soul',
          protocol: 'openai-responses',
          baseUrl: 'http://127.0.0.1:1/responses',
          apiKey: 'sk-test',
          models: ['deepseek-v4.1-flash-1214'],
          modelMeta: {
            'deepseek-v4.1-flash-1214': { reasoningEfforts: ['off', 'low', 'high', 'max'] },
          },
        },
      ],
    }), 'utf8')

    writeFileSync(resolveNativeQuotaCachePath(dir), JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      models: {
        'gemini-4-neon-xhigh': { remainingFraction: 0.08, resetTime: futureReset, available: true },
        'gemini-4-helium-high': { remainingFraction: 0.05, resetTime: pastReset, available: true },
      },
      groupedModels: {
        'gemini-4-neon': { supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh'], defaultThinkingSuffix: 'high' },
      },
    }), 'utf8')
    assert.equal(readNativeQuotaCache(dir).models['gemini-4-neon-xhigh'].remainingFraction, 0.08)

    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'soul::deepseek-v4.1-flash-1214',
      swarmRoleModels: {
        verifier: 'gemini-4-neon-high',
        researcher: 'gemini-4-helium-low',
        monitor: '',
        narrator: '',
      },
      swarmRoleEffort: {
        worker: { mode: 'auto', minEffort: '', maxEffort: '' },
        verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
        researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
        monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
        narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
      },
      swarmQuotaFallback: {
        enabled: true,
        threshold: 0.2,
        fallbackModel: 'soul::deepseek-v4.1-flash-1214',
        respectRoleEffort: true,
      },
      swarmRoleClassifier: { enabled: false },
    }), 'utf8')

    const env = {
      AGY_SUPPLIER_HYBRID_CONFIG: cfgPath,
      AGY_SUPPLIER_LOCAL_STORE: localStorePath,
      AGY_SUPPLIER_SHARED_STORE: join(dir, 'missing-shared.json'),
      AGY_SUPPLIER_HEALTH_STORE: join(dir, 'health.json'),
      AGY_SUPPLIER_DATA_DIR: dir,
    }

    // 1. Dynamic effort snapping on worker: docs typo -> -low
    const rLow = await runHookAsync({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'helper', brief: 'Fix README typo' } },
    }, env)
    assert.deepEqual(rLow, { decision: 'allow', overwrite: { model: 'deepseek-v4.1-flash-1214-low' } })

    // 2. Low-quota native verifier (snaps to neon-xhigh -> 8% <= 20%) falls back to deepseek-max
    const rFallback = await runHookAsync({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'auditor', brief: 'Review concurrency race condition' } },
    }, env)
    assert.deepEqual(rFallback, { decision: 'allow', overwrite: { model: 'deepseek-v4.1-flash-1214-max' } })

    // 3. Expired resetTime on native researcher keeps native model (snapped to high)
    const rExpired = await runHookAsync({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'scout', brief: 'Deep architecture analysis' } },
    }, env)
    assert.deepEqual(rExpired, { decision: 'allow', overwrite: { model: 'gemini-4-helium-high' } })

    const log = readSwarmRoutingLog(dir)
    assert.equal(log.length, 3)
    assert.equal(log[0].complexity, 'low')
    assert.equal(log[0].snappedEffort, 'low')
    assert.equal(log[0].quotaFallback, false)

    assert.equal(log[1].role, 'verifier')
    assert.equal(log[1].complexity, 'max')
    assert.equal(log[1].quotaFallback, true)
    assert.equal(log[1].originalModel, 'gemini-4-neon-xhigh')
    assert.equal(log[1].quotaRemaining, 0.08)
    assert.equal(log[1].resolvedModel, 'deepseek-v4.1-flash-1214-max')
    assert.equal(log[1].snappedEffort, 'max')

    assert.equal(log[2].role, 'researcher')
    assert.equal(log[2].quotaFallback, false)
    assert.equal(log[2].resolvedModel, 'gemini-4-helium-high')
  })

  it('supports custom roles in LLM prompt, validation, cache invalidation, heuristic tie-break, and route resolution', async () => {
    const dir = makeTmpDir()
    assert.deepEqual(VALID_SOFT_QUOTA_ACTIONS, ['none', 'downshift_effort', 'use_low_model'])
    assert.ok(DEFAULT_SWARM_ROLE_ESCALATION.worker)

    const customRoles = normalizeSwarmCustomRoles([
      {
        id: 'sec-audit',
        label: 'Security Auditor',
        description: 'Audits auth, tokens, and CVE risks',
        keywords: ['security', 'auth', 'cve'],
        model: 'gemini-4-neon-high',
        effort: { mode: 'auto', minEffort: 'medium', maxEffort: 'xhigh' },
        escalation: { lowModel: 'gemini-4-hydrogen-low', highModel: '', maxModel: 'claude-opus-4-6-high' },
        fallbackModel: 'soul::qwen4-35b-a3b',
      },
      {
        id: 'follow-main-role',
        label: 'Follow Main',
        keywords: ['coordinator-helper'],
        model: FOLLOW_MAIN_SENTINEL,
      },
      {
        id: 'inherit-worker',
        label: 'Inherit Worker',
        keywords: ['helper-x'],
        model: '',
      },
    ])
    assert.equal(customRoles.length, 3)

    // Custom role prevents uniform-skip even when all built-in roles share one model
    assert.equal(hasDifferentiatedRoleTargets({ defaultWorker: 'm1', customRoles }), true)
    assert.equal(shouldSkipClassification({
      defaultWorker: 'm1',
      roleEffort: { worker: { mode: 'fixed' }, verifier: { mode: 'fixed' }, researcher: { mode: 'fixed' } },
      customRoles,
    }), false)

    // Escalation alone also prevents uniform-skip
    const escOnly = normalizeSwarmRoleEscalation({ worker: { maxModel: 'claude-opus-4-6-high' } })
    assert.equal(hasDifferentiatedRoleTargets({ defaultWorker: 'm1', roleEscalation: escOnly }), true)
    assert.equal(shouldSkipClassification({
      defaultWorker: 'm1',
      roleEffort: { worker: { mode: 'fixed' }, verifier: { mode: 'fixed' }, researcher: { mode: 'fixed' } },
      roleEscalation: escOnly,
    }), false)

    // resolveRoleTarget for custom roles
    const routing = { defaultWorker: 'soul::deepseek-v4.1-flash-1214', customRoles }
    assert.equal(resolveRoleTarget('sec-audit', routing), 'gemini-4-neon-high')
    assert.equal(resolveRoleTarget('follow-main-role', routing), '')
    assert.equal(resolveRoleTarget('inherit-worker', routing), 'soul::deepseek-v4.1-flash-1214')

    // parseClassifierResponse validates custom role IDs (JSON and regex fallback)
    assert.equal(parseClassifierResponse('{"role":"sec-audit","complexity":"high","reason":"auth check"}', { customRoles })?.role, 'sec-audit')
    assert.equal(parseClassifierResponse('role="sec-audit" "role":"sec-audit" "complexity":"max"', { customRoles })?.role, 'sec-audit')
    assert.equal(parseClassifierResponse('{"role":"unknown-role","complexity":"high"}', { customRoles }), null)

    // Heuristic matching + tie-break over generic 'worker'
    assert.equal(
      heuristicClassifyRole({ name: 'sec-audit-1', brief: 'check stuff', customRoles }).role,
      'sec-audit',
    )
    // Both 'worker' (name:+3 -> wait, use text:+1 tie: 'implement' (+1 worker) vs 'auth' (+1 sec-audit))
    assert.equal(
      heuristicClassifyRole({ name: 'alpha', brief: 'implement auth fix', customRoles }).role,
      'sec-audit',
    )

    // Mock LLM server: verify system prompt includes custom roles and cache invalidates on config change
    const seenSystems = []
    const mockServer = http.createServer((req, res) => {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        seenSystems.push(JSON.stringify(body.instructions || body.input || ''))
        const chosen = { role: 'sec-audit', complexity: 'high', reason: 'token audit' }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.end(
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: JSON.stringify(chosen) })}\n\n`
          + `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed' } })}\n\n`,
        )
      })
    })
    await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise(resolve => mockServer.close(resolve)))
    const port = mockServer.address().port

    const providers = [
      {
        id: 'soul',
        name: 'Soul',
        protocol: 'openai-responses',
        baseUrl: `http://127.0.0.1:${port}/responses`,
        apiKey: 'sk',
        models: ['deepseek-v4.1-flash-1214', 'qwen4-35b-a3b'],
        modelMeta: {
          'deepseek-v4.1-flash-1214': { reasoningEfforts: ['off', 'low', 'high', 'max'] },
          'qwen4-35b-a3b': { reasoningEfforts: ['off', 'low', 'high', 'xhigh'] },
        },
      },
    ]

    const d1 = await resolveSwarmRouteDecision({
      name: 'gatekeeper',
      brief: 'Review OAuth token signing',
      routing: { ...routing, classifier: { enabled: true, model: 'soul::deepseek-v4.1-flash-1214', timeoutMs: 2500 } },
      providers,
      dataDir: dir,
    })
    assert.equal(d1.role, 'sec-audit')
    assert.equal(d1.roleLabel, 'Security Auditor')
    assert.equal(d1.isCustomRole, true)
    assert.equal(d1.method, 'llm')
    assert.equal(d1.resolvedModel, 'gemini-4-neon-high')
    assert.ok(seenSystems[0].includes('sec-audit (Security Auditor)'))
    assert.ok(seenSystems[0].includes('keywords: security, auth, cve'))

    // Same config hits cache
    const d2 = await resolveSwarmRouteDecision({
      name: 'gatekeeper',
      brief: 'Review OAuth token signing',
      routing: { ...routing, classifier: { enabled: true, model: 'soul::deepseek-v4.1-flash-1214', timeoutMs: 2500 } },
      providers,
      dataDir: dir,
    })
    assert.equal(d2.method, 'cache')
    assert.equal(d2.role, 'sec-audit')
    assert.equal(seenSystems.length, 1)

    // Changing custom role config invalidates cache key
    const updatedCustom = customRoles.map(r => r.id === 'sec-audit' ? { ...r, description: 'Updated desc' } : r)
    const d3 = await resolveSwarmRouteDecision({
      name: 'gatekeeper',
      brief: 'Review OAuth token signing',
      routing: { defaultWorker: routing.defaultWorker, customRoles: updatedCustom, classifier: { enabled: true, model: 'soul::deepseek-v4.1-flash-1214', timeoutMs: 2500 } },
      providers,
      dataDir: dir,
    })
    assert.equal(d3.method, 'llm')
    assert.equal(seenSystems.length, 2)
  })

  it('performs cross-model escalation/de-escalation with effort snapping and 2-stage quota linkage', async () => {
    // 1. Direct resolveEscalatedTarget unit checks
    const esc = { lowModel: 'gemini-4-hydrogen-low', highModel: 'gemini-4-neon-high', maxModel: 'claude-opus-4-6-high' }
    assert.deepEqual(resolveEscalatedTarget({ role: 'worker', complexity: 'low', primaryModel: 'soul::deepseek', escalation: esc }), {
      model: 'gemini-4-hydrogen-low',
      escalated: 'down',
      escalationFrom: 'soul::deepseek',
    })
    assert.deepEqual(resolveEscalatedTarget({ role: 'worker', complexity: 'medium', primaryModel: 'soul::deepseek', escalation: esc }), {
      model: 'soul::deepseek',
      escalated: '',
      escalationFrom: '',
    })
    assert.deepEqual(resolveEscalatedTarget({ role: 'worker', complexity: 'high', primaryModel: 'soul::deepseek', escalation: esc }), {
      model: 'gemini-4-neon-high',
      escalated: 'up',
      escalationFrom: 'soul::deepseek',
    })
    assert.deepEqual(resolveEscalatedTarget({ role: 'worker', complexity: 'max', primaryModel: 'soul::deepseek', escalation: esc }), {
      model: 'claude-opus-4-6-high',
      escalated: 'up',
      escalationFrom: 'soul::deepseek',
    })
    assert.deepEqual(resolveEscalatedTarget({ role: 'worker', complexity: 'max', primaryModel: 'soul::deepseek', escalation: { highModel: 'gemini-4-neon-high' } }), {
      model: 'gemini-4-neon-high',
      escalated: 'up',
      escalationFrom: 'soul::deepseek',
    })

    // 2. Direct downshiftEffortForQuota unit checks
    const down1 = downshiftEffortForQuota('gemini-4-neon-xhigh', { roleEffort: { mode: 'auto', minEffort: '', maxEffort: '' } })
    assert.deepEqual(down1, { modelId: 'gemini-4-neon-high', downshifted: true, fromEffort: 'xhigh', toEffort: 'high' })
    const downBound = downshiftEffortForQuota('gemini-4-neon-high', { roleEffort: { mode: 'auto', minEffort: 'high', maxEffort: 'xhigh' } })
    assert.equal(downBound.downshifted, false)
    const downCustomEfforts = downshiftEffortForQuota('custom-xhigh', {
      nativeCache: { groupedModels: { custom: { supportedThinkingLevels: ['low', 'medium', 'xhigh'] } } },
    })
    assert.deepEqual(downCustomEfforts, { modelId: 'custom-medium', downshifted: true, fromEffort: 'xhigh', toEffort: 'medium' })

    // 3. 2-stage quota linkage in resolveSwarmRouteDecision
    const dir = makeTmpDir()
    const futureReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString()
    const nowIso = new Date().toISOString()
    const providers = [
      {
        id: 'soul',
        name: 'Soul',
        protocol: 'openai-responses',
        baseUrl: 'http://127.0.0.1:1/responses',
        apiKey: 'sk',
        models: ['deepseek-v4.1-flash-1214', 'qwen4-35b-a3b'],
        modelMeta: {
          'deepseek-v4.1-flash-1214': { reasoningEfforts: ['off', 'low', 'high', 'max'] },
          'qwen4-35b-a3b': { reasoningEfforts: ['off', 'low', 'high', 'xhigh'] },
        },
      },
    ]
    const quotaCache = {
      version: 1,
      updatedAt: nowIso,
      models: {
        'gemini-4-neon-high': { remainingFraction: 0.30, resetTime: futureReset, available: true }, // soft-low (0.2 < 0.30 <= 0.4)
        'gemini-4-neon-xhigh': { remainingFraction: 0.30, resetTime: futureReset, available: true },
        'gemini-4-hydrogen-high': { remainingFraction: 0.75, resetTime: futureReset, available: true }, // healthier
        'gemini-4-carbon-high': { remainingFraction: 0.08, resetTime: futureReset, available: true }, // hard-low
        'gemini-4-helium-high': { remainingFraction: 0.80, resetTime: futureReset, available: true }, // healthy native fallback
      },
    }

    // 3a. Soft threshold with downshift_effort
    const softEffort = await resolveSwarmRouteDecision({
      name: 'reviewer',
      brief: 'Deep security review',
      routing: {
        defaultWorker: 'gemini-4-neon-high',
        roleEffort: { verifier: { mode: 'auto', minEffort: 'low', maxEffort: 'xhigh' } },
        quotaFallback: { enabled: true, softThreshold: 0.4, softAction: 'downshift_effort', threshold: 0.2 },
        classifier: { enabled: false },
      },
      providers,
      dataDir: dir,
      quotaCache,
    })
    assert.equal(softEffort.quotaAction, 'soft_effort_downshift')
    assert.equal(softEffort.quotaFallback, false)
    assert.equal(softEffort.quotaAdjusted, true)
    assert.equal(softEffort.originalModel, 'gemini-4-neon-high')
    assert.equal(softEffort.resolvedModel, 'gemini-4-neon-medium')
    assert.equal(softEffort.snappedEffort, 'medium')

    // 3b. Soft threshold with use_low_model -> switches to healthier escalation.lowModel
    const softModel = await resolveSwarmRouteDecision({
      name: 'reviewer',
      brief: 'Deep security review',
      routing: {
        defaultWorker: 'gemini-4-neon-high',
        roleEffort: { verifier: { mode: 'auto', minEffort: 'low', maxEffort: 'xhigh' } },
        roleEscalation: { verifier: { lowModel: 'gemini-4-hydrogen-low', highModel: '', maxModel: '' } },
        quotaFallback: { enabled: true, softThreshold: 0.4, softAction: 'use_low_model', threshold: 0.2 },
        classifier: { enabled: false },
      },
      providers,
      dataDir: dir,
      quotaCache,
    })
    assert.equal(softModel.quotaAction, 'soft_model_stepdown')
    assert.equal(softModel.quotaFallback, true)
    assert.equal(softModel.quotaAdjusted, true)
    assert.equal(softModel.originalModel, 'gemini-4-neon-high')
    assert.equal(softModel.resolvedModel, 'gemini-4-hydrogen-high')

    // 3c. Soft threshold with use_low_model when lowModel is NOT healthier -> falls back to downshift_effort
    const softModelFallbackEffort = await resolveSwarmRouteDecision({
      name: 'reviewer',
      brief: 'Deep security review',
      routing: {
        defaultWorker: 'gemini-4-neon-high',
        roleEffort: { verifier: { mode: 'auto', minEffort: 'low', maxEffort: 'xhigh' } },
        roleEscalation: { verifier: { lowModel: 'gemini-4-carbon-high', highModel: '', maxModel: '' } },
        quotaFallback: { enabled: true, softThreshold: 0.4, softAction: 'use_low_model', threshold: 0.2 },
        classifier: { enabled: false },
      },
      providers,
      dataDir: dir,
      quotaCache,
    })
    assert.equal(softModelFallbackEffort.quotaAction, 'soft_effort_downshift')
    assert.equal(softModelFallbackEffort.resolvedModel, 'gemini-4-neon-medium')

    // 3d. Hard threshold fallback priority: customRole.fallbackModel -> global fallbackModel -> fallbackChain (skipping low/cooldown) -> auto third-party
    const roleFallback = await resolveSwarmRouteDecision({
      name: 'sec-audit-1',
      brief: 'Check concurrency race condition',
      routing: {
        defaultWorker: 'soul::deepseek-v4.1-flash-1214',
        customRoles: [{
          id: 'sec-audit',
          label: 'Sec Audit',
          keywords: ['sec-audit'],
          model: 'gemini-4-carbon-high',
          effort: { mode: 'fixed', minEffort: '', maxEffort: '' },
          fallbackModel: 'gemini-4-helium-high',
        }],
        quotaFallback: {
          enabled: true,
          threshold: 0.2,
          fallbackModel: 'soul::deepseek-v4.1-flash-1214',
          fallbackChain: ['soul::qwen4-35b-a3b'],
        },
        classifier: { enabled: false },
      },
      providers,
      dataDir: dir,
      quotaCache,
    })
    assert.equal(roleFallback.role, 'sec-audit')
    assert.equal(roleFallback.isCustomRole, true)
    assert.equal(roleFallback.quotaAction, 'fallback')
    assert.equal(roleFallback.quotaFallback, true)
    assert.equal(roleFallback.resolvedModel, 'gemini-4-helium-high')

    // When global fallback is cooling down and first chain item is low-quota native, pick second healthy chain item
    const chainFallback = await resolveSwarmRouteDecision({
      name: 'reviewer',
      brief: 'Review PR',
      routing: {
        defaultWorker: 'gemini-4-carbon-high',
        roleEffort: { verifier: { mode: 'fixed' } },
        quotaFallback: {
          enabled: true,
          threshold: 0.2,
          fallbackModel: 'soul::deepseek-v4.1-flash-1214',
          fallbackChain: ['gemini-4-carbon-high', 'soul::qwen4-35b-a3b'],
        },
        classifier: { enabled: false },
      },
      providers,
      healthStore: { 'soul::deepseek-v4.1-flash-1214': { cooldownUntil: Date.now() + 60_000 } },
      dataDir: dir,
      quotaCache,
    })
    assert.equal(chainFallback.quotaAction, 'fallback')
    assert.equal(chainFallback.resolvedModel, 'qwen4-35b-a3b-xhigh')

    // Escalation + auto effort snapping on escalated model
    const escDecision = await resolveSwarmRouteDecision({
      name: 'coder',
      brief: 'Fix README typo',
      routing: {
        defaultWorker: 'soul::deepseek-v4.1-flash-1214',
        roleEffort: { worker: { mode: 'auto', minEffort: '', maxEffort: '' } },
        roleEscalation: { worker: { lowModel: 'gemini-4-hydrogen-high', highModel: '', maxModel: 'gemini-4-helium-low' } },
        classifier: { enabled: false },
      },
      providers,
      dataDir: dir,
      quotaCache,
    })
    assert.equal(escDecision.complexity, 'low')
    assert.equal(escDecision.escalated, 'down')
    assert.equal(escDecision.escalationFrom, 'soul::deepseek-v4.1-flash-1214')
    assert.equal(escDecision.resolvedModel, 'gemini-4-hydrogen-low')
    assert.equal(escDecision.snappedEffort, 'low')

    // normalizeSwarmQuotaFallback unit check
    const normQf = normalizeSwarmQuotaFallback({ softThreshold: 0.1, threshold: 0.25, softAction: 'bogus', fallbackChain: ['a', 'b', 'a'] })
    assert.equal(normQf.softThreshold, 0.25)
    assert.equal(normQf.softAction, 'downshift_effort')
    assert.deepEqual(normQf.fallbackChain, ['a', 'b'])
  })

  it('executes hook subprocess end-to-end with custom role, cross-model escalation, and soft/hard quota linkage', async () => {
    const dir = makeTmpDir()
    const cfgPath = join(dir, 'hybrid-config.json')
    const localStorePath = join(dir, 'config.json')
    const futureReset = new Date(Date.now() + 2 * 3600 * 1000).toISOString()

    writeFileSync(localStorePath, JSON.stringify({
      providers: [
        {
          id: 'soul',
          name: 'Soul',
          protocol: 'openai-responses',
          baseUrl: 'http://127.0.0.1:1/responses',
          apiKey: 'sk-test',
          models: ['deepseek-v4.1-flash-1214'],
          modelMeta: {
            'deepseek-v4.1-flash-1214': { reasoningEfforts: ['off', 'low', 'high', 'max'] },
          },
        },
      ],
    }), 'utf8')

    writeFileSync(resolveNativeQuotaCachePath(dir), JSON.stringify({
      version: 1,
      updatedAt: new Date().toISOString(),
      models: {
        'gemini-4-neon-high': { remainingFraction: 0.3, resetTime: futureReset, available: true },
        'gemini-4-carbon-high': { remainingFraction: 0.05, resetTime: futureReset, available: true },
      },
      groupedModels: {
        'gemini-4-neon': { supportedThinkingLevels: ['low', 'medium', 'high', 'xhigh'], defaultThinkingSuffix: 'high' },
      },
    }), 'utf8')

    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'gemini-4-neon-high',
      swarmRoleEffort: {
        worker: { mode: 'auto', minEffort: '', maxEffort: '' },
        verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
        researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
        monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
        narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
      },
      swarmRoleEscalation: {
        worker: { lowModel: 'gemini-4-hydrogen-high', highModel: '', maxModel: 'gemini-4-carbon-high' },
      },
      swarmCustomRoles: [
        {
          id: 'perf-guru',
          label: 'Perf Guru',
          description: 'Performance profiling',
          keywords: ['perf-guru', 'flamegraph'],
          model: 'gemini-4-carbon-high',
          effort: { mode: 'fixed', minEffort: '', maxEffort: '' },
          fallbackModel: 'soul::deepseek-v4.1-flash-1214',
        },
      ],
      swarmQuotaFallback: {
        enabled: true,
        softThreshold: 0.4,
        softAction: 'downshift_effort',
        threshold: 0.2,
        fallbackModel: '',
        fallbackChain: [],
        respectRoleEffort: true,
      },
      swarmRoleClassifier: { enabled: false },
    }), 'utf8')

    const env = {
      AGY_SUPPLIER_HYBRID_CONFIG: cfgPath,
      AGY_SUPPLIER_LOCAL_STORE: localStorePath,
      AGY_SUPPLIER_SHARED_STORE: join(dir, 'missing-shared.json'),
      AGY_SUPPLIER_HEALTH_STORE: join(dir, 'health.json'),
      AGY_SUPPLIER_DATA_DIR: dir,
    }

    // 1. Custom role hits hard-low native model -> falls back to customRole.fallbackModel
    const rCustom = await runHookAsync({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'perf-guru-1', brief: 'Profile flamegraph' } },
    }, env)
    assert.deepEqual(rCustom, { decision: 'allow', overwrite: { model: 'deepseek-v4.1-flash-1214-max' } })

    // 2. Worker with low complexity -> de-escalated to gemini-4-hydrogen-low
    const rLowEsc = await runHookAsync({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'coder', brief: 'Fix README typo' } },
    }, env)
    assert.deepEqual(rLowEsc, { decision: 'allow', overwrite: { model: 'gemini-4-hydrogen-low' } })

    // 3. Worker with high complexity -> neon-high is soft-low (0.3 <= 0.4) -> downshifted to neon-medium
    const rSoft = await runHookAsync({
      toolCall: { name: 'swarm', args: { action: 'add', name: 'coder', brief: 'Multi-file refactor of user settings tab' } },
    }, env)
    assert.deepEqual(rSoft, { decision: 'allow', overwrite: { model: 'gemini-4-neon-medium' } })

    const log = readSwarmRoutingLog(dir)
    assert.equal(log.length, 3)
    assert.equal(log[0].role, 'perf-guru')
    assert.equal(log[0].roleLabel, 'Perf Guru')
    assert.equal(log[0].isCustomRole, true)
    assert.equal(log[0].quotaAction, 'fallback')
    assert.equal(log[0].quotaAdjusted, true)
    assert.equal(log[0].quotaFallback, true)

    assert.equal(log[1].escalated, 'down')
    assert.equal(log[1].escalationFrom, 'gemini-4-neon-high')
    assert.equal(log[1].resolvedModel, 'gemini-4-hydrogen-low')

    assert.equal(log[2].quotaAction, 'soft_effort_downshift')
    assert.equal(log[2].quotaAdjusted, true)
    assert.equal(log[2].quotaFallback, false)
    assert.equal(log[2].originalModel, 'gemini-4-neon-high')
    assert.equal(log[2].resolvedModel, 'gemini-4-neon-medium')
  })

  it('reconciles pool buckets (3p-weekly = 0 / gemini-weekly = 11%) in checkNativeModelQuota and triggers fallback', async () => {
    const dir = makeTmpDir()
    const future2d = new Date(Date.now() + 2 * 24 * 3600 * 1000).toISOString()
    const future3h = new Date(Date.now() + 3 * 3600 * 1000).toISOString()
    const future4d = new Date(Date.now() + 4 * 24 * 3600 * 1000).toISOString()
    const pastReset = new Date(Date.now() - 3600 * 1000).toISOString()

    assert.equal(inferQuotaPoolForModel('claude-opus-5-5-high'), '3p')
    assert.equal(inferQuotaPoolForModel('gpt-oss-120b'), '3p')
    assert.equal(inferQuotaPoolForModel('gemini-4-neon-high'), 'gemini')
    assert.equal(inferQuotaPoolForModel('tab_flash_lite_preview'), '')
    assert.equal(inferQuotaPoolForBucket({ bucketId: '3p-weekly', groupName: 'Claude and GPT models' }), '3p')
    assert.equal(inferQuotaPoolForBucket({ bucketId: 'gemini-weekly', groupName: 'Gemini Models' }), 'gemini')

    const buckets = [
      { groupName: 'Gemini Models', bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.1137, resetTime: future2d, disabled: false },
      { groupName: 'Gemini Models', bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9445, resetTime: future3h, disabled: false },
      { groupName: 'Claude and GPT models', bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0, resetTime: future4d, disabled: false },
      { groupName: 'Claude and GPT models', bucketId: '3p-5h', window: '5h', remainingFraction: 1, resetTime: '', disabled: true },
    ]
    const quotaCache = {
      version: 1,
      updatedAt: new Date().toISOString(),
      models: {
        'claude-opus-5-5-high': { remainingFraction: 1, resetTime: future3h, available: true, modelProvider: 'MODEL_PROVIDER_ANTHROPIC' },
        'gemini-4-neon-high': { remainingFraction: 0.9445, resetTime: future3h, available: true, modelProvider: 'MODEL_PROVIDER_GOOGLE' },
        'tab_flash_lite_preview': { remainingFraction: 1, resetTime: future3h, available: true },
      },
      buckets,
    }

    const recClaude = reconcileQuotaWithBuckets('claude-opus-5-5-high', quotaCache.models['claude-opus-5-5-high'], buckets)
    assert.equal(recClaude.remainingFraction, 0)
    assert.equal(recClaude.bindingWindow, 'weekly')
    assert.equal(recClaude.bindingBucketId, '3p-weekly')
    assert.equal(recClaude.overriddenByBucket, true)

    const claudeCheck = checkNativeModelQuota('claude-opus-5-5-high', { quotaCache, threshold: 0.2, providers: [] })
    assert.equal(claudeCheck.checked, true)
    assert.equal(claudeCheck.low, true)
    assert.equal(claudeCheck.remainingFraction, 0)
    assert.ok(claudeCheck.reason.includes('3p-weekly'))

    // Even when modelId is NOT yet in quotaCache.models, pool bucket still catches it
    const unknownClaudeCheck = checkNativeModelQuota('claude-sonnet-5-5-high', { quotaCache, threshold: 0.2, providers: [] })
    assert.equal(unknownClaudeCheck.checked, true)
    assert.equal(unknownClaudeCheck.low, true)
    assert.equal(unknownClaudeCheck.remainingFraction, 0)

    // Internal tab_ model stays uncoupled from gemini-weekly
    const tabCheck = checkNativeModelQuota('tab_flash_lite_preview', { quotaCache, threshold: 0.2, providers: [] })
    assert.equal(tabCheck.low, false)

    // Expired 0% bucket must NOT falsely lock Claude
    const expiredCache = {
      ...quotaCache,
      buckets: [
        { groupName: 'Claude and GPT models', bucketId: '3p-weekly', window: 'weekly', remainingFraction: 0, resetTime: pastReset, disabled: false },
      ],
    }
    const expiredCheck = checkNativeModelQuota('claude-opus-5-5-high', { quotaCache: expiredCache, threshold: 0.2, providers: [] })
    assert.equal(expiredCheck.low, false)
    assert.equal(expiredCheck.remainingFraction, 1)

    // readNativeQuotaCache preserves buckets & recommendedModelIds
    writeFileSync(resolveNativeQuotaCachePath(dir), JSON.stringify({
      ...quotaCache,
      recommendedModelIds: ['claude-opus-5-5-high', 'gemini-4-neon-high'],
    }), 'utf8')
    const diskCache = readNativeQuotaCache(dir)
    assert.equal(diskCache.buckets.length, 4)
    assert.deepEqual(diskCache.recommendedModelIds, ['claude-opus-5-5-high', 'gemini-4-neon-high'])

    // End-to-end route decision falls back to third-party when 3p-weekly is 0%
    const providers = [{
      id: 'soul',
      name: 'Soul',
      protocol: 'openai-responses',
      baseUrl: 'http://127.0.0.1:1/responses',
      apiKey: 'sk-test',
      models: ['deepseek-v4.1-flash-1214'],
    }]
    const fbDecision = await resolveSwarmRouteDecision({
      name: 'reviewer',
      brief: 'Review code carefully',
      routing: {
        defaultWorker: 'claude-opus-5-5-high',
        roles: { verifier: 'claude-opus-5-5-high', researcher: '', monitor: '', narrator: '' },
        quotaFallback: { enabled: true, threshold: 0.2, fallbackModel: 'soul::deepseek-v4.1-flash-1214', respectRoleEffort: false },
        classifier: { enabled: false },
      },
      providers,
      dataDir: dir,
      quotaCache,
    })
    assert.equal(fbDecision.quotaFallback, true)
    assert.equal(fbDecision.quotaRemaining, 0)
    assert.ok(fbDecision.resolvedModel.startsWith('deepseek-v4.1-flash-1214'))
  })

  describe('third-party supplier quotas', () => {
    const CLAUDE = 'magpie::claude/claude-opus-5-6'
    const CODEX = 'magpie::codex/gpt-6.3-astra'
    const ZHIPU = 'magpie::zhipu/glm-5.4'
    const providers = [{
      id: 'magpie',
      name: 'Magpie',
      protocol: 'openai-responses',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'sk-test',
      models: [CLAUDE, CODEX, ZHIPU].map(ref => ref.split('::')[1]),
      modelMeta: { 'claude/claude-opus-5-6': { reasoningEfforts: ['low', 'medium', 'high'] } },
    }]
    const resetsAt = new Date(Date.now() + 48 * 3600 * 1000).toISOString()
    // Each value is a remaining percentage, or [percentage, balance]
    const quotas = (channels, fetchedAt = Date.now()) => {
      const data = Object.entries(channels).map(([provider, value]) => {
        const [remaining, balance] = [value].flat()
        return { provider, balance, windows: [{ name: '7 days', remaining, resetsAt }] }
      })
      const parsed = parseMagpieQuotasPayload({ data }, providers[0].models)
      return { updatedAt: fetchedAt, providers: { magpie: { supported: true, fetchedAt, ...parsed } } }
    }
    const route = (supplierQuotaCache, { quotaFallback = {}, ...routing } = {}, extra = {}) => resolveSwarmRouteDecision({
      name: 'feature-dev',
      brief: 'Implement the feature',
      routing: {
        defaultWorker: CLAUDE,
        roleEffort: { worker: { mode: 'fixed' } },
        classifier: { enabled: false },
        quotaFallback: { enabled: true, threshold: 0.2, softThreshold: 0.35, ...quotaFallback },
        ...routing,
      },
      providers,
      healthStore: {},
      dataDir: makeTmpDir(),
      quotaCache: { models: {}, buckets: [] },
      supplierQuotaCache,
      ...extra,
    })

    it('skips exhausted channels when picking a fallback but keeps credit-backed ones usable', () => {
      const pick = (channels, opts = {}, fetchedAt) => pickThirdPartyFallbackModel(providers, {
        healthStore: {},
        supplierQuotaCache: quotas(channels, fetchedAt),
        ...opts,
      }).ref

      assert.equal(pick({ claude: 0, codex: [0, '39916.66 credits'], zhipu: 0 }), CODEX)
      assert.equal(pick({ claude: 0, codex: 0, zhipu: 99 }, { preferredModel: CLAUDE }), ZHIPU)
      assert.equal(pick({ claude: 0, codex: [0, '5 credits'], zhipu: 99 }, { preferredModel: CODEX }), CODEX)
      assert.equal(pick({ claude: 0, codex: 0, zhipu: 0 }, { preferredModel: ZHIPU }), ZHIPU)
      assert.equal(pick({ claude: 0, codex: 50, zhipu: 99 }, {}, Date.now() - 3600 * 1000), CLAUDE, 'stale quotas are ignored')

      const dir = makeTmpDir()
      writeSupplierQuotaCache(dir, quotas({ claude: 0, codex: 0, zhipu: 99 }))
      assert.equal(pickThirdPartyFallbackModel(providers, { healthStore: {}, dataDir: dir }).ref, ZHIPU)
    })

    it('falls back when the primary third-party model is out of quota', async () => {
      const dir = makeTmpDir()
      writeSupplierQuotaCache(dir, quotas({ claude: 0, codex: 0, zhipu: 99 }))
      const auto = await route(null, {}, { dataDir: dir })
      assert.equal(auto.quotaAction, 'fallback')
      assert.equal(auto.quotaFallback, true)
      assert.equal(auto.quotaAdjusted, true)
      assert.equal(auto.quotaRemaining, 0)
      assert.ok(auto.originalModel.startsWith('claude/claude-opus-5-6'), auto.originalModel)
      assert.ok(auto.resolvedModel.startsWith('zhipu/glm-5.4'), auto.resolvedModel)

      // Configured fallbacks are honoured in order, passing over the original and exhausted channels
      const chained = await route(quotas({ claude: 10, codex: 0, zhipu: 99 }), {
        quotaFallback: { fallbackModel: CLAUDE, fallbackChain: [CODEX, ZHIPU] },
      })
      assert.equal(chained.quotaRemaining, 0.1)
      assert.ok(chained.resolvedModel.startsWith('zhipu/glm-5.4'), chained.resolvedModel)

      // A native primary must not fall back onto an exhausted third-party model either
      const native = await route(quotas({ claude: 0, codex: 0, zhipu: 99 }), {
        defaultWorker: 'gemini-4-neon-high',
        quotaFallback: { fallbackModel: CLAUDE },
      }, {
        quotaCache: { updatedAt: new Date().toISOString(), models: { 'gemini-4-neon-high': { remainingFraction: 0.05, resetTime: resetsAt } } },
      })
      assert.equal(native.quotaFallback, true)
      assert.ok(native.resolvedModel.startsWith('zhipu/glm-5.4'), native.resolvedModel)
    })

    it('stays on the primary when it is usable or nothing better exists', async () => {
      for (const [label, cache, routing] of [
        ['healthy', quotas({ claude: 74, codex: 50, zhipu: 99 })],
        ['credit-backed', quotas({ claude: [0, '12 credits'], codex: 50, zhipu: 99 })],
        ['stale quota', quotas({ claude: 0, codex: 50, zhipu: 99 }, Date.now() - 3600 * 1000)],
        ['all exhausted', quotas({ claude: 0, codex: 0, zhipu: 0 })],
        ['low, others lower', quotas({ claude: 15, codex: 5, zhipu: 0 })],
        ['linkage disabled', quotas({ claude: 0, codex: 50, zhipu: 99 }), { quotaFallback: { enabled: false } }],
      ]) {
        const decision = await route(cache, routing)
        assert.equal(decision.quotaAction, 'none', label)
        assert.ok(decision.resolvedModel.startsWith('claude/claude-opus-5-6'), `${label}: ${decision.resolvedModel}`)
      }
    })

    it('uses the per-role fallback model and effort policy before the global fallback', async () => {
      const CLAUDE_HIGH = 'claude/claude-opus-5-6-high'
      const cache = quotas({ claude: 74, codex: 0, zhipu: 99 })
      const fallBack = async (roleFallback, { supplierQuotas = cache, quotaFallback = {}, ...routing } = {}, extra) => {
        const decision = await route(supplierQuotas, {
          defaultWorker: CODEX,
          roleEffort: { worker: { mode: 'auto', minEffort: '', maxEffort: '' } },
          quotaFallback: { fallbackModel: ZHIPU, roleFallbacks: { worker: roleFallback }, ...quotaFallback },
          ...routing,
        }, extra)
        assert.equal(decision.quotaAction, 'fallback')
        return decision.resolvedModel
      }

      // The task is classified as medium complexity
      assert.equal(await fallBack({ model: CLAUDE_HIGH, effort: { mode: 'fixed' } }), CLAUDE_HIGH)
      assert.equal(await fallBack({ model: CLAUDE_HIGH, effort: { mode: 'auto', minEffort: 'low', maxEffort: 'low' } }), 'claude/claude-opus-5-6-low')
      assert.equal(await fallBack({ model: CLAUDE_HIGH }), 'claude/claude-opus-5-6-medium')
      assert.equal(await fallBack({ model: CLAUDE_HIGH }, { quotaFallback: { respectRoleEffort: false, roleFallbacks: { worker: { model: CLAUDE_HIGH } } } }), CLAUDE_HIGH)

      // An exhausted role fallback, or one set for another role, leaves the global fallback in charge
      assert.match(await fallBack({ model: CLAUDE_HIGH }, { supplierQuotas: quotas({ claude: 0, codex: 0, zhipu: 99 }) }), /^zhipu\/glm-5\.4/)
      assert.match(await fallBack({}, { quotaFallback: { roleFallbacks: { verifier: { model: CLAUDE_HIGH } } } }), /^zhipu\/glm-5\.4/)

      // The effort policy also covers models the role did not name: global and auto-picked fallbacks
      assert.equal(await fallBack({ effort: { mode: 'auto', minEffort: 'low', maxEffort: 'low' } }, { quotaFallback: { fallbackModel: CLAUDE_HIGH } }), 'claude/claude-opus-5-6-low')
      assert.equal(pickThirdPartyFallbackModel(providers, {
        healthStore: {},
        preferredModel: CLAUDE_HIGH,
        roleEffort: { mode: 'auto' },
        fallbackEffortPolicy: { mode: 'fixed' },
      }).modelId, CLAUDE_HIGH)

      // A native primary goes through the same path
      assert.equal(await fallBack({ model: CLAUDE_HIGH, effort: { mode: 'fixed' } }, { defaultWorker: 'gemini-4-neon-high' }, {
        quotaCache: {
          updatedAt: new Date().toISOString(),
          models: { 'gemini-4-neon-medium': { remainingFraction: 0.05, resetTime: resetsAt } },
        },
      }), CLAUDE_HIGH)

      // customRole.fallbackModel still applies until roleFallbacks names a model for that role
      const custom = {
        customRoles: [{ id: 'gatekeeper', label: 'Gatekeeper', model: CODEX, effort: { mode: 'fixed' }, fallbackModel: CLAUDE_HIGH }],
      }
      const asGatekeeper = roleFallbacks => fallBack(null, { ...custom, quotaFallback: { fallbackModel: '', roleFallbacks } }, { name: 'gatekeeper' })
      assert.equal(await asGatekeeper({}), CLAUDE_HIGH)
      assert.equal(await asGatekeeper({ gatekeeper: { model: '', effort: { mode: 'inherit' } } }), CLAUDE_HIGH)
      assert.match(await asGatekeeper({ gatekeeper: { model: ZHIPU } }), /^zhipu\/glm-5\.4/)
    })

    it('normalizes roleFallbacks and merges them per role when saving', () => {
      assert.deepEqual(normalizeSwarmQuotaFallback({}).roleFallbacks, {})
      assert.deepEqual(normalizeSwarmQuotaFallback({
        roleFallbacks: {
          worker: { model: ' m1 ', effort: { mode: 'AUTO', minEffort: 'high', maxEffort: 'low' } },
          architect: { effort: { mode: 'bogus', minEffort: 'nope' } },
          verifier: 'm2',
          coordinator: { model: 'm3' },
          'Bad Slug!': { model: 'm4' },
        },
      }).roleFallbacks, {
        worker: { model: 'm1', effort: { mode: 'auto', minEffort: 'high', maxEffort: 'high' } },
        architect: { model: '', effort: { mode: 'inherit', minEffort: '', maxEffort: '' } },
      })

      const cfgPath = join(makeTmpDir(), 'hybrid-config.json')
      const save = roleFallbacks => saveHybridConfig({ swarmQuotaFallback: { roleFallbacks } }, cfgPath)
      save({ worker: { model: 'm1', effort: { mode: 'auto', minEffort: 'low' } } })
      save({ verifier: { model: 'm2' } })
      save({ worker: { effort: { maxEffort: 'high' } } })
      saveHybridConfig({ swarmQuotaFallback: { threshold: 0.3 } }, cfgPath)
      const { swarmQuotaFallback } = loadHybridConfig(cfgPath)
      assert.equal(swarmQuotaFallback.threshold, 0.3)
      assert.deepEqual(swarmQuotaFallback.roleFallbacks, {
        worker: { model: 'm1', effort: { mode: 'auto', minEffort: 'low', maxEffort: 'high' } },
        verifier: { model: 'm2', effort: { mode: 'inherit', minEffort: '', maxEffort: '' } },
      })
    })

    it('applies the soft action between the soft and hard thresholds', async () => {
      const cache = quotas({ claude: 30, codex: 50, zhipu: 99 })
      const roleEffort = { worker: { mode: 'auto', minEffort: '', maxEffort: '' } }
      const down = await route(cache, { roleEffort, quotaFallback: { softAction: 'downshift_effort' } })
      assert.equal(down.quotaAction, 'soft_effort_downshift')
      assert.equal(down.quotaRemaining, 0.3)
      assert.equal(down.originalModel, 'claude/claude-opus-5-6-medium')
      assert.equal(down.resolvedModel, 'claude/claude-opus-5-6-low')

      const step = await route(cache, {
        roleEscalation: { worker: { lowModel: ZHIPU } },
        quotaFallback: { softAction: 'use_low_model' },
      })
      assert.equal(step.quotaAction, 'soft_model_stepdown')
      assert.ok(step.resolvedModel.startsWith('zhipu/glm-5.4'), step.resolvedModel)
    })

    describe('switching quota stages off', () => {
      const auto = { roleEffort: { worker: { mode: 'auto', minEffort: '', maxEffort: '' } } }
      const nativeQuota = (base, entry) => ({
        quotaCache: {
          updatedAt: new Date().toISOString(),
          models: Object.fromEntries(['low', 'medium', 'high'].map(e => [`${base}-${e}`, { resetTime: resetsAt, available: true, ...entry }])),
        },
      })
      const healthy = quotas({ claude: 90, codex: 90, zhipu: 90 })
      const viaGemini = (entry, quotaFallback) => route(healthy, { ...auto, defaultWorker: 'gemini-4-neon-high', quotaFallback }, nativeQuota('gemini-4-neon', entry))
      const viaClaude = (claude, quotaFallback, routing = {}) => route(quotas({ claude, codex: 90, zhipu: 90 }), { ...auto, ...routing, quotaFallback })
      const CONGESTED = { remainingFraction: 0, available: false, state: 'MODEL_AVAILABILITY_STATE_CONGESTED' }

      it('hardEnabled: false never falls back, while the soft stage runs on its own threshold', async () => {
        assert.equal(normalizeSwarmQuotaFallback({}).hardEnabled, true)
        const norm = normalizeSwarmQuotaFallback({ hardEnabled: false, threshold: 0.3, softThreshold: 0.25 })
        assert.deepEqual([norm.hardEnabled, norm.threshold, norm.softThreshold], [false, 0.3, 0.25])

        assert.equal((await viaGemini(CONGESTED, {})).quotaAction, 'fallback', 'the hard stage is on by default')
        assert.equal((await viaClaude(0, {})).quotaAction, 'fallback')

        const off = { hardEnabled: false, threshold: 0.3, softThreshold: 0 }
        for (const decision of [await viaGemini(CONGESTED, off), await viaClaude(0, off)]) {
          assert.equal(decision.quotaAction, 'none')
          assert.equal(decision.quotaFallback, false)
          assert.equal(decision.resolvedModel, decision.originalModel)
        }

        const softOnly = { ...off, softThreshold: 0.25 }
        for (const [remaining, action] of [[0, 'soft_effort_downshift'], [24, 'soft_effort_downshift'], [28, 'none']]) {
          const native = await viaGemini({ remainingFraction: remaining / 100 }, softOnly)
          const thirdParty = await viaClaude(remaining, softOnly)
          assert.equal(native.quotaAction, action, `native ${remaining}%`)
          assert.equal(thirdParty.quotaAction, action, `third-party ${remaining}%`)
          assert.equal(native.quotaFallback || thirdParty.quotaFallback, false)
        }
        const check = checkNativeModelQuota('gemini-4-neon-high', {
          ...nativeQuota('gemini-4-neon', { remainingFraction: 0.1 }), threshold: 0.3, softThreshold: 0.25, hardEnabled: false,
        })
        assert.deepEqual([check.checked, check.low, check.softLow], [true, false, true])
      })

      it('hardEnabled: false does not step down onto an exhausted low model', async () => {
        const quotaFallback = { hardEnabled: false, softThreshold: 0.25, softAction: 'use_low_model' }
        const routing = { ...auto, roleEscalation: { worker: { lowModel: ZHIPU } }, quotaFallback }
        assert.equal((await route(quotas({ claude: 20, codex: 90, zhipu: 90 }), routing)).quotaAction, 'soft_model_stepdown')
        assert.equal((await route(quotas({ claude: 20, codex: 90, zhipu: 0 }), routing)).quotaAction, 'soft_effort_downshift')
      })

      it('threshold: 0 only falls back once a model is exhausted', async () => {
        const quotaFallback = { hardEnabled: true, threshold: 0, softThreshold: 0, fallbackModel: ZHIPU }
        const gemini = await viaGemini({ remainingFraction: 0.09 }, quotaFallback)
        assert.equal(gemini.quotaAction, 'none')
        assert.equal(gemini.resolvedModel, gemini.originalModel)

        const claude = await route(healthy, { ...auto, defaultWorker: 'claude-opus-5-5-high', quotaFallback }, nativeQuota('claude-opus-5-5', { remainingFraction: 0 }))
        assert.equal(claude.quotaAction, 'fallback')
        assert.match(claude.resolvedModel, /^zhipu\/glm-5\.4/)
        assert.equal((await viaClaude(9, quotaFallback)).quotaAction, 'none')
        assert.equal((await viaClaude(0, quotaFallback)).quotaAction, 'fallback')
      })

      it('enabled: false ignores native and third-party quotas alike', async () => {
        const quotaFallback = { enabled: false, hardEnabled: true, threshold: 0.3, softThreshold: 0.5 }
        for (const decision of [
          await viaGemini(CONGESTED, quotaFallback),
          await viaGemini({ remainingFraction: 0.4 }, quotaFallback),
          await viaClaude(0, quotaFallback),
          await viaClaude(40, quotaFallback),
        ]) {
          assert.equal(decision.quotaAction, 'none')
          assert.equal(decision.quotaAdjusted, false)
          assert.equal(decision.quotaRemaining, null)
          assert.equal(decision.resolvedModel, decision.originalModel)
        }
      })
    })
  })
})

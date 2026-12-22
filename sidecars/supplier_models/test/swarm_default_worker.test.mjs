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
  classifySwarmRole,
  FOLLOW_MAIN_SENTINEL,
  hasDifferentiatedRoleTargets,
  heuristicClassifyRole,
  pickClassifierModel,
  readSwarmRoutingLog,
  resolveClassifierCachePath,
  resolveRoleTarget,
  resolveRoutingLogPath,
} from '../swarm_role_classifier.mjs'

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

    // 1. Configured as provider ref -> resolved to default-effort variant modelId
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
      overwrite: { model: 'deepseek-v4.1-flash-1214-max' },
    })

    // 2. Configured as bare baseModelId -> resolved to default-effort variant modelId
    writeFileSync(cfgPath, JSON.stringify({
      defaultSwarmWorkerModel: 'deepseek-v4.1-flash-1214',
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
})

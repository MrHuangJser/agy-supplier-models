import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DEFAULT_HYBRID_CONFIG, loadHybridConfig, saveHybridConfig } from '../ccpa_hybrid_server.mjs'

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

describe('hooks.json + hooks/swarm_default_worker.mjs', () => {
  it('ships valid plugin root hooks.json targeting swarm PreToolUse', () => {
    const parsed = JSON.parse(readFileSync(HOOKS_JSON, 'utf8'))
    const hookSpec = parsed['swarm-default-worker-model']
    assert.ok(hookSpec && Array.isArray(hookSpec.PreToolUse))
    assert.equal(hookSpec.PreToolUse.length, 1)
    assert.equal(hookSpec.PreToolUse[0].matcher, 'swarm')
    assert.equal(hookSpec.PreToolUse[0].hooks[0].type, 'command')
    assert.equal(hookSpec.PreToolUse[0].hooks[0].command, 'node ./hooks/swarm_default_worker.mjs')
    assert.equal(hookSpec.PreToolUse[0].hooks[0].timeout, 3)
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
})

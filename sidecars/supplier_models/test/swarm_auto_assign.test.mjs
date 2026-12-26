import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  buildHeuristicSwarmAssignment,
  collectAvailableModelInventory,
  generateSwarmAutoAssignment,
  inferModelCapabilityProfile,
  NATIVE_SWARM_CATALOG,
  pickAutoAssignEvaluator,
  pickAutoAssignEvaluatorModel,
  resolveClassifierTimeoutBudgetMs,
  resolveEvaluatorReasoning,
  sanitizeLlmAssignment,
} from '../swarm_auto_assign.mjs'
import { createSlotRegistry } from '../slot_registry.mjs'
import { createAutoAssignRequests, renderSidePanel, runSwarmAutoAssign } from '../main.mjs'

const SAMPLE_PROVIDERS = [
  {
    id: 'prov_magpie',
    name: 'Magpie',
    protocol: 'openai-responses',
    baseUrl: 'https://magpie.example/v1',
    apiKey: 'sk-test',
    models: [
      'magpie-3/claude/claude-opus-5-6',
      'codex/gpt-6.3-astra',
      'gsds/deepseek-v4.1-flash-1214',
    ],
    modelMeta: {
      'magpie-3/claude/claude-opus-5-6': {
        contextWindow: 200000,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      'codex/gpt-6.3-astra': {
        contextWindow: 200000,
        reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      'gsds/deepseek-v4.1-flash-1214': {
        contextWindow: 1000000,
        reasoningEfforts: ['off', 'low', 'high', 'max'],
      },
    },
  },
]

const SAMPLE_HEALTH = {
  'prov_magpie::magpie-3/claude/claude-opus-5-6': { status: 'ok', ewmaMs: 17410, cooldownUntil: 0 },
  'prov_magpie::codex/gpt-6.3-astra': { status: 'ok', ewmaMs: 5266, cooldownUntil: 0 },
  'prov_magpie::gsds/deepseek-v4.1-flash-1214': { status: 'ok', ewmaMs: 3200, cooldownUntil: 0 },
}

const SAMPLE_NATIVE_QUOTA = {
  models: {
    'gemini-4-neon-high': { remainingFraction: 0.9, disabled: false },
    'gemini-4-neon-xhigh': { remainingFraction: 0.9, disabled: false },
    'gemini-helium-high': { remainingFraction: 0.9, disabled: false },
    'gemini-helium-low': { remainingFraction: 0.9, disabled: false },
    'gemini-4-carbon-low': { remainingFraction: 0.9, disabled: false },
    'claude-opus-5-5-high': { remainingFraction: 1, disabled: false },
    'claude-sonnet-5-5-high': { remainingFraction: 1, disabled: false },
  },
}

describe('swarm_auto_assign.mjs', () => {
  it('inventories third-party + native models and produces a balanced, non-inverted heuristic plan', () => {
    const inv = collectAvailableModelInventory({
      providers: SAMPLE_PROVIDERS,
      healthStore: SAMPLE_HEALTH,
      nativeQuota: SAMPLE_NATIVE_QUOTA,
      supplierQuotas: { updatedAt: 0, providers: {} },
    })

    assert.equal(inv.summary.thirdPartyModelCount, 3)
    assert.ok(inv.summary.nativeFamilyCount >= 4)

    const { plan, reasons, summary } = buildHeuristicSwarmAssignment({
      inventory: inv,
      currentConfig: {},
      locale: 'zh-CN',
    })

    assert.equal(plan.defaultSwarmWorkerModel, 'gemini-helium-high')
    // Low complexity must step down to lightweight fast model, never Opus or Carbon
    assert.equal(plan.swarmRoleEscalation.worker.lowModel, 'gsds/deepseek-v4.1-flash-1214-low')
    assert.equal(plan.swarmRoleEscalation.worker.maxModel, 'gemini-4-carbon-high')
    // Verifier picks a cross-family flagship model (not gemini)
    assert.ok(
      plan.swarmRoleModels.verifier.includes('claude-opus') || plan.swarmRoleModels.verifier.includes('gpt-6.3-astra'),
      `unexpected verifier: ${plan.swarmRoleModels.verifier}`,
    )
    // Monitor & narrator use lightweight fixed models so they don't burn flagship quota
    assert.equal(plan.swarmRoleModels.monitor, 'gsds/deepseek-v4.1-flash-1214-low')
    assert.equal(plan.swarmRoleModels.narrator, 'gsds/deepseek-v4.1-flash-1214-low')
    assert.equal(plan.swarmRoleEffort.monitor.mode, 'fixed')
    assert.equal(plan.swarmRoleEffort.narrator.mode, 'fixed')
    // Fallback chain is populated with healthy models
    assert.ok(plan.swarmQuotaFallback.fallbackChain.length >= 3)
    assert.equal(plan.swarmQuotaFallback.fallbackModel, plan.swarmQuotaFallback.fallbackChain[0])
    // Hook classifier avoids the slow 17.4s Opus model and picks a fast model
    assert.equal(plan.swarmRoleClassifier.model, 'prov_magpie::gsds/deepseek-v4.1-flash-1214')
    assert.ok(summary.length > 10)
    assert.ok(reasons.worker && reasons.quotaFallback && reasons.classifier)
  })

  it('prefers the strongest healthy third-party model as the one-off evaluator when evaluatorModel=auto', () => {
    const picked = pickAutoAssignEvaluatorModel(SAMPLE_PROVIDERS, {
      preferredModel: 'auto',
      healthStore: SAMPLE_HEALTH,
      supplierQuotas: { updatedAt: 0, providers: {} },
    })
    assert.ok(picked)
    assert.equal(picked.tier, 'flagship')
    // Between flagship Opus (17.4s) and flagship GPT-6.3-astra (5.2s), picks faster flagship
    assert.equal(picked.ref, 'prov_magpie::codex/gpt-6.3-astra')

    const explicit = pickAutoAssignEvaluatorModel(SAMPLE_PROVIDERS, {
      preferredModel: 'prov_magpie::magpie-3/claude/claude-opus-5-6',
      healthStore: SAMPLE_HEALTH,
      supplierQuotas: { updatedAt: 0, providers: {} },
    })
    assert.equal(explicit?.ref, 'prov_magpie::magpie-3/claude/claude-opus-5-6')
  })

  it('uses LLM evaluator output, strips hallucinated IDs, and blocks inverted lowModel', async () => {
    const mockLlmOutput = JSON.stringify({
      summary: 'LLM 深度评估完成',
      plan: {
        defaultSwarmWorkerModel: 'gemini-helium-high',
        swarmRoleModels: {
          verifier: 'codex/gpt-6.3-astra-high',
          researcher: 'nonexistent/hallucinated-model-999',
          monitor: 'gsds/deepseek-v4.1-flash-1214-low',
          narrator: 'gemini-4-carbon-low',
        },
        swarmRoleEffort: {
          worker: { mode: 'auto', minEffort: '', maxEffort: '' },
          verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
          researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
          monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
          narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
        },
        swarmRoleEscalation: {
          worker: {
            // Deliberately inverted (flagship > strong): must be caught and corrected
            lowModel: 'magpie-3/claude/claude-opus-5-6-high',
            highModel: '',
            maxModel: 'gemini-4-neon-xhigh',
          },
        },
        swarmQuotaFallback: {
          enabled: true,
          softThreshold: 0.35,
          softAction: 'downshift_effort',
          threshold: 0.2,
          fallbackChain: ['codex/gpt-6.3-astra-high', 'fake/model', 'gsds/deepseek-v4.1-flash-1214-max'],
        },
        swarmRoleClassifier: {
          enabled: true,
          model: 'prov_magpie::gsds/deepseek-v4.1-flash-1214',
          timeoutMs: 4500,
          overrideExplicitModel: false,
        },
      },
      reasons: {
        worker: 'Helium 主力编码',
        verifier: 'GPT-6.3 异构审查',
      },
    })

    const res = await generateSwarmAutoAssignment({
      evaluatorModel: 'auto',
      providers: SAMPLE_PROVIDERS,
      healthStore: SAMPLE_HEALTH,
      nativeQuota: SAMPLE_NATIVE_QUOTA,
      supplierQuotas: { updatedAt: 0, providers: {} },
      streamCompletionImpl: async () => mockLlmOutput,
    })

    assert.equal(res.ok, true)
    assert.equal(res.method, 'llm')
    assert.equal(res.summary, 'LLM 深度评估完成')
    assert.equal(res.plan.swarmRoleModels.verifier, 'codex/gpt-6.3-astra-high')
    // Hallucinated researcher model replaced cleanly with valid baseline choice
    assert.notEqual(res.plan.swarmRoleModels.researcher, 'nonexistent/hallucinated-model-999')
    // Flagship Gemini Carbon must not be wasted on lightweight narrator when a fast model exists
    assert.equal(res.plan.swarmRoleModels.narrator, 'gsds/deepseek-v4.1-flash-1214-low')
    // Inverted lowModel corrected away from flagship Opus
    assert.equal(res.plan.swarmRoleEscalation.worker.lowModel, 'gsds/deepseek-v4.1-flash-1214-low')
    assert.equal(res.plan.swarmRoleEscalation.worker.maxModel, 'gemini-4-neon-xhigh')
    // Fake fallback dropped while valid ones preserved
    assert.deepEqual(res.plan.swarmQuotaFallback.fallbackChain, [
      'codex/gpt-6.3-astra-high',
      'gsds/deepseek-v4.1-flash-1214-max',
    ])
    assert.ok(res.adjustments.length >= 2)
  })

  it('falls back cleanly to local heuristics when LLM evaluator errors or times out', async () => {
    const res = await runSwarmAutoAssign(
      { evaluatorModel: 'auto', locale: 'zh-CN' },
      {
        getHybridConfig: async () => ({ defaultSwarmWorkerModel: 'gemini-helium-high' }),
        providers: SAMPLE_PROVIDERS,
        healthStore: SAMPLE_HEALTH,
        nativeQuota: SAMPLE_NATIVE_QUOTA,
        getSupplierQuotas: async () => ({ updatedAt: 0, providers: {} }),
        streamCompletionImpl: async () => { throw new Error('HTTP 429 rate limited') },
      },
    )

    assert.equal(res.ok, true)
    assert.equal(res.method, 'heuristic')
    assert.match(res.fallbackReason, /429/)
    assert.equal(res.plan.defaultSwarmWorkerModel, 'gemini-helium-high')
    assert.ok(res.plan.swarmQuotaFallback.fallbackChain.length >= 2)
  })

  it('renders the auto-assign button and drawer mount point in the console HTML', () => {
    const html = renderSidePanel('zh-CN')
    assert.ok(html.includes('id="autoAssignSwarmBtn"'))
    assert.ok(html.includes('id="autoAssignWrap"'))
    assert.ok(html.includes('/api/hybrid/auto-assign-swarm'))
    assert.ok(html.includes('evaluatorReasoning'))
  })

  it('honors explicit evaluatorReasoning and snaps unsupported levels safely', async () => {
    assert.equal(resolveEvaluatorReasoning('auto', ['low', 'medium', 'high']), 'low')
    assert.equal(resolveEvaluatorReasoning('high', ['low', 'medium', 'high']), 'high')
    assert.equal(resolveEvaluatorReasoning('off', ['low', 'medium', 'high']), 'low')

    let seenReasoning = null
    const res = await generateSwarmAutoAssignment({
      evaluatorModel: 'prov_magpie::codex/gpt-6.3-astra',
      evaluatorReasoning: 'high',
      providers: SAMPLE_PROVIDERS,
      healthStore: SAMPLE_HEALTH,
      nativeQuota: SAMPLE_NATIVE_QUOTA,
      supplierQuotas: { updatedAt: 0, providers: {} },
      streamCompletionImpl: async opts => {
        seenReasoning = opts.reasoning
        return JSON.stringify({
          summary: '高推理深度评估完成',
          worker: 'gemini-helium-high',
          verifier: 'claude-opus-5-5-high',
          researcher: 'magpie-3/claude/claude-opus-5-6-high',
          monitor: 'gsds/deepseek-v4.1-flash-1214-low',
          narrator: 'gsds/deepseek-v4.1-flash-1214-low',
          fallbackChain: ['codex/gpt-6.3-astra-high'],
          classifierModel: 'prov_magpie::gsds/deepseek-v4.1-flash-1214',
        })
      },
    })
    assert.equal(seenReasoning, 'high')
    assert.equal(res.method, 'llm')
    assert.equal(res.evaluatorReasoning, 'high')
    assert.equal(res.plan.defaultSwarmWorkerModel, 'gemini-helium-high')
  })

  it('does not use live quota balances as an allocation factor', () => {
    const lowQuota = {
      models: {
        'gemini-helium-high': { remainingFraction: 0.05, disabled: false, modelProvider: 'MODEL_PROVIDER_GOOGLE' },
        'claude-sonnet-5-5-high': { remainingFraction: 1, disabled: false, modelProvider: 'MODEL_PROVIDER_ANTHROPIC' },
      },
      buckets: [
        { bucketId: 'gemini-weekly', displayName: 'Gemini Weekly', window: 'weekly', remainingFraction: 0.05 },
      ],
    }

    const inv = collectAvailableModelInventory({
      providers: SAMPLE_PROVIDERS,
      healthStore: SAMPLE_HEALTH,
      nativeQuota: lowQuota,
      supplierQuotas: { updatedAt: 0, providers: {} },
    })

    assert.equal(inv.quotaBasis, undefined)
    const { plan } = buildHeuristicSwarmAssignment({ inventory: inv, currentConfig: {}, locale: 'zh-CN' })
    // Allocation stays deterministic based on capability tier & health regardless of quota snapshot
    assert.equal(plan.defaultSwarmWorkerModel, 'gemini-helium-high')
  })

  it('ranks Gemini 4 Carbon as top flagship above Neon, Helium, and Hydrogen and never picks Carbon for light roles', () => {
    const carbonProf = inferModelCapabilityProfile('gemini-4-carbon-high')
    const neonProf = inferModelCapabilityProfile('gemini-4-neon-high')
    const heliumProf = inferModelCapabilityProfile('gemini-helium-high')
    const hydrogenProf = inferModelCapabilityProfile('gemini-4-hydrogen-low')

    assert.equal(carbonProf.tier, 'flagship')
    assert.equal(neonProf.tier, 'flagship')
    assert.equal(heliumProf.tier, 'strong')
    assert.equal(hydrogenProf.tier, 'fast')
    assert.ok(carbonProf.baseRank > neonProf.baseRank)
    assert.ok(neonProf.baseRank > heliumProf.baseRank)
    assert.ok(heliumProf.baseRank > hydrogenProf.baseRank)

    const byId = new Map(NATIVE_SWARM_CATALOG.map(x => [x.id, x]))
    assert.equal(byId.get('gemini-4-carbon-high')?.tier, 'flagship')
    assert.ok(byId.get('gemini-4-carbon-high').rank > byId.get('gemini-4-neon-xhigh').rank)
    assert.ok(byId.get('gemini-4-neon-high').rank > byId.get('gemini-helium-high').rank)
    assert.ok(byId.get('gemini-helium-high').rank > byId.get('gemini-4-hydrogen-high').rank)

    // Even with zero third-party models, native-only heuristic must pick Hydrogen (never Carbon) for light roles
    const nativeOnlyInv = collectAvailableModelInventory({ providers: [], healthStore: {} })
    const { plan } = buildHeuristicSwarmAssignment({ inventory: nativeOnlyInv, currentConfig: {}, locale: 'zh-CN' })
    assert.equal(plan.defaultSwarmWorkerModel, 'gemini-helium-high')
    assert.equal(plan.swarmRoleEscalation.worker.lowModel, 'gemini-4-hydrogen-low')
    assert.equal(plan.swarmRoleEscalation.worker.maxModel, 'gemini-4-carbon-high')
    assert.equal(plan.swarmRoleModels.monitor, 'gemini-4-hydrogen-low')
    assert.equal(plan.swarmRoleModels.narrator, 'gemini-4-hydrogen-low')
  })

  it('accurately ranks OpenAI/Codex (Astra > Codex/5.x > Sol > Terra > Luna/Mini) and Claude (Fable > Opus > Sonnet > Haiku)', () => {
    // OpenAI / Codex gradient
    const astra63 = inferModelCapabilityProfile('codex/gpt-6.3-astra')
    const astra62 = inferModelCapabilityProfile('us.openai.gpt-6.2-astra')
    const codex53 = inferModelCapabilityProfile('gpt-5.3-codex')
    const sol62 = inferModelCapabilityProfile('us.openai.gpt-6.2-sol')
    const terra61 = inferModelCapabilityProfile('us.openai.gpt-6.1-terra')
    const luna6 = inferModelCapabilityProfile('us.openai.gpt-6-luna')
    const codexMini = inferModelCapabilityProfile('gpt-5-codex-mini')

    assert.equal(astra63.tier, 'flagship')
    assert.equal(astra62.tier, 'flagship')
    assert.equal(codex53.tier, 'flagship')
    assert.equal(sol62.tier, 'strong')
    assert.equal(terra61.tier, 'balanced')
    assert.equal(luna6.tier, 'fast')
    assert.equal(codexMini.tier, 'fast')
    assert.ok(astra63.baseRank > astra62.baseRank)
    assert.ok(astra62.baseRank > codex53.baseRank)
    assert.ok(codex53.baseRank > sol62.baseRank)
    assert.ok(sol62.baseRank > terra61.baseRank)
    assert.ok(terra61.baseRank > luna6.baseRank)

    // Claude / Anthropic gradient
    const fable52 = inferModelCapabilityProfile('claude-fable-5-2')
    const opus56 = inferModelCapabilityProfile('magpie-3/claude/claude-opus-5-6')
    const opus55 = inferModelCapabilityProfile('claude-opus-5-5')
    const opus46 = inferModelCapabilityProfile('claude-opus-4-6')
    const sonnet56 = inferModelCapabilityProfile('claude-sonnet-5-6')
    const sonnet55 = inferModelCapabilityProfile('claude-sonnet-5-5')
    const haiku55 = inferModelCapabilityProfile('claude-haiku-5-5')

    assert.equal(fable52.tier, 'flagship')
    assert.equal(fable52.familyGroup, 'claude')
    assert.equal(opus56.tier, 'flagship')
    assert.equal(opus55.tier, 'flagship')
    assert.equal(sonnet56.tier, 'strong')
    assert.equal(sonnet55.tier, 'strong')
    assert.equal(haiku55.tier, 'fast')
    assert.ok(fable52.baseRank > opus56.baseRank)
    assert.ok(opus56.baseRank > opus55.baseRank)
    assert.ok(opus55.baseRank > opus46.baseRank)
    assert.ok(opus46.baseRank > sonnet56.baseRank)
    assert.ok(sonnet56.baseRank > sonnet55.baseRank)
    assert.ok(sonnet55.baseRank > haiku55.baseRank)
  })

  const provider = (id, models, extra = {}) => ({
    id, name: id.toUpperCase(), protocol: 'openai', baseUrl: `https://${id}.example/v1`, apiKey: 'sk-test',
    models: Object.keys(models),
    modelMeta: Object.fromEntries(Object.entries(models).map(([m, reasoningEfforts]) => [m, { reasoningEfforts }])),
    ...extra,
  })
  const LMH = ['low', 'medium', 'high']
  const evaluate = (output, options = {}) => generateSwarmAutoAssignment({
    providers: SAMPLE_PROVIDERS,
    healthStore: SAMPLE_HEALTH,
    streamCompletionImpl: async () => (typeof output === 'string' ? output : JSON.stringify(output)),
    ...options,
  })

  it('limits the plan to previewed fields for both heuristic and LLM results', async () => {
    const currentConfig = {
      swarmCustomRoles: [{ id: 'architect', label: 'Architect' }],
      swarmQuotaFallback: { enabled: false, roleFallbacks: { worker: { model: 'm1' } } },
      swarmRoleClassifier: { enabled: false },
    }
    const llm = await evaluate({
      worker: 'gemini-helium-high',
      swarmRoleEscalation: { verifier: { lowModel: 'gemini-4-hydrogen-low' } },
      swarmQuotaFallback: { enabled: true, threshold: 0.5, softThreshold: 0.8, softAction: 'none', respectRoleEffort: false, roleFallbacks: {}, fallbackChain: ['codex/gpt-6.3-astra-high'] },
      swarmRoleClassifier: { enabled: true, timeoutMs: 8000, overrideExplicitModel: true, model: 'prov_magpie::codex/gpt-6.3-astra' },
      swarmCustomRoles: [],
    }, { currentConfig })
    const heuristic = await evaluate('', { currentConfig, evaluatorModel: 'heuristic' })
    assert.equal(llm.method, 'llm')
    assert.equal(heuristic.method, 'heuristic')
    for (const { plan } of [llm, heuristic]) {
      assert.deepEqual(Object.keys(plan).sort(), ['defaultSwarmWorkerModel', 'swarmQuotaFallback', 'swarmRoleClassifier', 'swarmRoleEffort', 'swarmRoleEscalation', 'swarmRoleModels'])
      assert.deepEqual(Object.keys(plan.swarmRoleEscalation), ['worker'])
      assert.deepEqual(Object.keys(plan.swarmQuotaFallback).sort(), ['fallbackChain', 'fallbackModel'])
      assert.deepEqual(Object.keys(plan.swarmRoleClassifier), ['model'])
      for (const entry of Object.values(plan.swarmRoleEffort)) assert.deepEqual(Object.keys(entry), ['mode'])
    }
  })

  it('treats empty or model-free LLM output as invalid and falls back to the heuristic plan', async () => {
    const baseline = await evaluate('', { evaluatorModel: 'heuristic' })
    for (const output of [{}, { plan: {} }, [], 'not json', { summary: 'ok', reasons: { worker: 'x' } }, { worker: '', verifier: '' }, { worker: 'made/up', monitor: 'nope' }]) {
      const res = await evaluate(output)
      assert.equal(res.method, 'heuristic', JSON.stringify(output))
      assert.equal(res.fallbackReasonKey, 'invalid_output')
      assert.deepEqual(res.plan, baseline.plan)
    }
  })

  it('fills roles missing from a partial LLM answer from the baseline, with matching reasons', async () => {
    const baseline = await evaluate('', { evaluatorModel: 'heuristic' })
    const res = await evaluate({
      verifier: 'claude-opus-5-5-high', researcher: '', narrator: 'gemini-4-carbon-high',
      reasons: { verifier: 'cross-family', narrator: 'Carbon narrates' },
    })
    assert.equal(res.method, 'llm')
    assert.equal(res.plan.swarmRoleModels.verifier, 'claude-opus-5-5-high')
    assert.equal(res.plan.defaultSwarmWorkerModel, baseline.plan.defaultSwarmWorkerModel)
    for (const role of ['researcher', 'monitor', 'narrator']) {
      assert.ok(res.plan.swarmRoleModels[role])
      assert.equal(res.plan.swarmRoleModels[role], baseline.plan.swarmRoleModels[role])
    }
    assert.deepEqual(res.plan.swarmRoleClassifier, baseline.plan.swarmRoleClassifier)
    assert.equal(res.reasons.verifier, 'cross-family')
    assert.equal(res.reasons.narrator, baseline.reasons.narrator, 'a replaced choice must not keep the reason for the dropped model')
  })

  it('never puts a flagship on monitor/narrator while a lighter model exists in either pool', async () => {
    for (const model of ['claude-opus-5-6', 'gpt-6.3-astra']) {
      const providers = [provider('solo', { [model]: LMH })]
      const heuristic = await evaluate('', { providers, healthStore: {}, evaluatorModel: 'heuristic' })
      const llm = await evaluate({ worker: 'gemini-helium-high', monitor: `${model}-low`, narrator: 'gemini-4-carbon-low' }, { providers, healthStore: {} })
      assert.equal(llm.method, 'llm')
      for (const { plan } of [heuristic, llm]) {
        assert.equal(plan.swarmRoleModels.monitor, 'gemini-4-hydrogen-low')
        assert.equal(plan.swarmRoleModels.narrator, 'gemini-4-hydrogen-low')
      }
    }

    // Nothing but flagships anywhere: the only case where one is acceptable
    const inv = collectAvailableModelInventory({ providers: [provider('solo', { 'gpt-6.3-astra': LMH })], healthStore: {} })
    inv.nativeFamilies = inv.nativeFamilies.filter(f => f.tier === 'flagship')
    const { plan } = buildHeuristicSwarmAssignment({ inventory: inv })
    assert.equal(plan.swarmRoleModels.monitor, 'gpt-6.3-astra-low')
  })

  it('checks worker escalation ranks against the worker actually chosen', async () => {
    const flash = [provider('ds', { 'deepseek-v4.1-flash': LMH })]
    const run = (output, providers = flash) => evaluate(output, { providers, healthStore: {} })

    // Hydrogen-low (66): neither the inverted pick nor the Flash (72) replacement is lighter
    const cleared = await run({ worker: 'gemini-4-hydrogen-low', workerLow: 'gemini-4-carbon-high' })
    assert.equal(cleared.method, 'llm')
    assert.equal(cleared.plan.swarmRoleEscalation.worker.lowModel, '')
    const terra = await run({ worker: 'gemini-4-hydrogen-low', workerLow: 'gemini-4-carbon-high' }, [provider('oa', { 'gpt-6.1-terra': LMH })])
    assert.equal(terra.plan.swarmRoleEscalation.worker.lowModel, '')
    const lighter = await run({ worker: 'gemini-4-hydrogen-low', workerLow: 'gemini-4-carbon-high' }, [provider('cl', { 'claude-haiku-4-5': LMH })])
    assert.equal(lighter.plan.swarmRoleEscalation.worker.lowModel, 'claude-haiku-4-5-low')

    const inv = collectAvailableModelInventory({ providers: flash, healthStore: {} })
    const rank = id => inv.modelIdMeta.get(id).baseRank
    const ids = [...inv.validModelIds]
    for (const worker of ids) {
      for (const other of [undefined, ...ids]) {
        const { plan } = await run({ worker, workerLow: other, workerHigh: other, workerMax: other })
        const { lowModel, highModel, maxModel } = plan.swarmRoleEscalation.worker
        const label = `worker=${worker} other=${other}`
        if (lowModel) assert.ok(rank(lowModel) < rank(worker), `low ${lowModel} ${label}`)
        if (highModel) assert.ok(rank(highModel) >= rank(worker), `high ${highModel} ${label}`)
        if (maxModel) assert.ok(rank(maxModel) >= rank(worker), `max ${maxModel} ${label}`)
      }
    }
  })

  it('builds the same model IDs as the gateway slot registry when live entries are missing', async () => {
    const providers = [
      provider('prov-a', { 'gpt-6-terra': LMH, 'one-effort': ['high'], 'plain-model': [], 'claude-opus-5-5': LMH }),
      provider('prov-b', { 'GPT-6-Terra': LMH, 'plain-model': [], 'only-b': ['off', 'low', 'max'] }),
    ]
    providers[1].modelMeta['only-b'].supportsThinking = false
    const dir = mkdtempSync(join(tmpdir(), 'agy-auto-assign-'))
    try {
      const entries = createSlotRegistry({ storePath: join(dir, 'slots.json') })
        .syncCatalog(providers, new Set(), new Set(NATIVE_SWARM_CATALOG.map(x => x.id)))
      const inv = collectAvailableModelInventory({ providers, healthStore: {} })
      const ours = inv.thirdPartyModels.flatMap(m => m.variants.map(v => `${m.ref} ${v.id} ${v.effort}`))
      assert.deepEqual(ours, entries.map(e => `${e.ref} ${e.modelId} ${e.effort}`))
      for (const id of ['gpt-6-terra--prov-a-low', 'GPT-6-Terra--prov-b-low', 'one-effort', 'plain-model--prov-b', 'only-b', 'claude-opus-5-5--prov-a-high']) {
        assert.ok(inv.validModelIds.has(id), id)
      }
      assert.equal(inv.modelIdMeta.get('claude-opus-5-5-high').source, 'native')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // A cooling provider must not be reached through the healthy provider's identical model name
    const healthStore = { 'prov-a::gpt-6-terra': { status: 'cooldown', cooldownUntil: Date.now() + 60_000 } }
    const { plan } = await evaluate('', { providers, healthStore, evaluatorModel: 'heuristic' })
    assert.equal(plan.swarmRoleModels.monitor, 'GPT-6-Terra--prov-b-low')
  })

  it('snaps evaluator effort bounds to the target model and leaves saved bounds alone otherwise', async () => {
    const run = async (worker, swarmRoleEffort, currentConfig = {}) => {
      const res = await evaluate({ plan: { defaultSwarmWorkerModel: worker, swarmRoleEffort } }, { currentConfig })
      assert.equal(res.method, 'llm')
      return res.plan.swarmRoleEffort
    }
    const bounds = async (worker, minEffort, maxEffort, current) => (await run(worker, { worker: { mode: 'auto', minEffort, maxEffort } }, { swarmRoleEffort: { worker: current } })).worker
    assert.deepEqual(await bounds('gemini-4-hydrogen-high', 'low', 'max'), { mode: 'auto', minEffort: 'low', maxEffort: 'xhigh' })
    assert.deepEqual(await bounds('gemini-4-carbon-high', 'max', 'low'), { mode: 'auto', minEffort: 'high', maxEffort: 'high' })
    assert.deepEqual(await bounds('gemini-4-carbon-high', 'turbo', ''), { mode: 'auto' })
    // A lone bound that contradicts the saved one is dropped instead of dragging the saved one along
    assert.deepEqual(await bounds('gemini-4-carbon-high', 'high', '', { mode: 'auto', minEffort: '', maxEffort: 'low' }), { mode: 'auto' })
    // Follow-main has no known model to validate against
    const followMain = await evaluate({ worker: 'gemini-helium-high', verifier: '__follow_main__', swarmRoleEffort: { verifier: { mode: 'auto', maxEffort: 'max' } } })
    assert.deepEqual(followMain.plan.swarmRoleEffort.verifier, { mode: 'auto' })
  })

  it('auto mode never calls a cooling or failing evaluator and falls back locally', async () => {
    let calls = 0
    const until = Date.now() + 60_000
    const healthStore = Object.fromEntries(Object.keys(SAMPLE_HEALTH).map((ref, i) => [ref, i ? { status: 'cooldown', cooldownUntil: until } : { status: 'error', cooldownUntil: 0 }]))
    assert.equal(pickAutoAssignEvaluatorModel(SAMPLE_PROVIDERS, { preferredModel: 'auto', healthStore }), null)
    const res = await evaluate({}, { healthStore, streamCompletionImpl: async () => { calls++; return '{}' } })
    assert.equal(calls, 0)
    assert.equal(res.ok, true)
    assert.equal(res.method, 'heuristic')
    assert.equal(res.fallbackReasonKey, 'no_evaluator')
    assert.ok(res.plan.defaultSwarmWorkerModel)
  })

  it('reports an unusable explicit evaluator instead of calling another provider', async () => {
    let calls = 0
    const streamCompletionImpl = async () => { calls++; return '{}' }
    const unknown = await evaluate({}, { evaluatorModel: 'prov_gone::gpt-6.3-astra', locale: 'en', streamCompletionImpl })
    assert.deepEqual([unknown.method, unknown.evaluatorModel, unknown.fallbackReasonKey, unknown.fallbackReasonArgs], ['heuristic', '', 'evaluator_not_found', ['prov_gone::gpt-6.3-astra']])
    assert.equal(unknown.fallbackReason, 'evaluator model not found: prov_gone::gpt-6.3-astra')

    const ref = 'prov_magpie::codex/gpt-6.3-astra'
    const healthStore = { ...SAMPLE_HEALTH, [ref]: { status: 'cooldown', cooldownUntil: Date.now() + 60_000 } }
    const cooling = await evaluate({}, { evaluatorModel: ref, healthStore, streamCompletionImpl })
    assert.equal(cooling.fallbackReasonKey, 'evaluator_cooling_down')
    assert.match(cooling.fallbackReason, /正在冷却/)

    // A bare name served by two providers does not say which one the user meant
    const twins = [provider('a', { 'gpt-6.3-astra': LMH }), provider('b', { 'gpt-6.3-astra': LMH })]
    const ambiguous = await evaluate({}, { evaluatorModel: 'gpt-6.3-astra', providers: twins, healthStore: {}, streamCompletionImpl })
    assert.equal(ambiguous.fallbackReasonKey, 'evaluator_not_found')
    assert.equal(calls, 0)
  })

  it('takes the fastest healthy flagship, but ranks capability first below that tier', () => {
    const c = (ref, tier, baseRank, ewmaMs, extra = {}) => ({ ref, tier, baseRank, ewmaMs, status: 'ok', ...extra })
    const pick = list => pickAutoAssignEvaluator(list)?.ref
    assert.equal(pick([c('astra63', 'flagship', 99, 20_000), c('astra62', 'flagship', 97, 200), c('flash', 'fast', 72, 50)]), 'astra62')
    assert.equal(pick([c('sonnet', 'strong', 89, 9000), c('sol', 'strong', 85, 100)]), 'sonnet')
    assert.equal(pick([c('cooling', 'flagship', 99, 1, { cooldownUntil: Date.now() + 60_000 }), c('flash', 'fast', 72, 50)]), 'flash')
    assert.equal(pick([]), undefined)

    const providers = [provider('oa', { 'gpt-6.3-astra': LMH, 'gpt-6.2-astra': LMH })]
    const healthStore = { 'oa::gpt-6.3-astra': { status: 'ok', ewmaMs: 20_000 }, 'oa::gpt-6.2-astra': { status: 'ok', ewmaMs: 200 } }
    assert.equal(pickAutoAssignEvaluatorModel(providers, { healthStore }).ref, 'oa::gpt-6.2-astra')
  })

  it('cancelling a request closes the upstream connection', async () => {
    let onRequest
    let onClosed
    const requested = new Promise(resolve => { onRequest = resolve })
    const closed = new Promise(resolve => { onClosed = resolve })
    let upstreamCalls = 0
    const server = http.createServer((req, res) => {
      upstreamCalls++
      res.on('close', onClosed)
      req.resume()
      onRequest()
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const providers = [provider('slow', { 'gpt-6.3-astra': LMH }, { baseUrl: `http://127.0.0.1:${server.address().port}/v1` })]
      const requests = createAutoAssignRequests()
      const options = { providers, healthStore: {} }
      const pending = requests.start({ requestId: 'request-0001' }, options)
      await requested
      assert.deepEqual(requests.cancel({ requestId: 'request-0001' }), { ok: true, cancelled: true })
      assert.deepEqual(await pending, { ok: false, aborted: true, error: 'aborted' })
      await closed

      // A cancel that overtakes its own start request still wins
      assert.deepEqual(requests.cancel({ requestId: 'request-0002' }), { ok: true, cancelled: false })
      assert.equal((await requests.start({ requestId: 'request-0002' }, options)).aborted, true)
      assert.equal(upstreamCalls, 1)
      assert.equal(requests.cancel({ requestId: '../x' }).ok, false)
    } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    }
  })

  it('reports a timeout with its own reason key and aborts the evaluator', async () => {
    let upstreamSignal
    const res = await evaluate({}, {
      timeoutMs: 3000,
      streamCompletionImpl: ({ signal }) => { upstreamSignal = signal; return new Promise(() => {}) },
    })
    assert.equal(res.method, 'heuristic')
    assert.deepEqual([res.fallbackReasonKey, res.fallbackReasonArgs], ['timeout', [3]])
    assert.equal(upstreamSignal.aborted, true)
  })

  it('keeps plugin.json and sidecar package.json versions synchronized', () => {
    const pluginManifest = JSON.parse(readFileSync(new URL('../../../plugin.json', import.meta.url), 'utf8'))
    const sidecarPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.ok(pluginManifest.version && sidecarPkg.version)
    assert.equal(pluginManifest.version, sidecarPkg.version)
  })

  it('rejects coolingDown and errored models in sanitizeLlmAssignment across roles, escalation, fallbackChain, and classifier', () => {
    const now = 1_700_000_000_000
    const healthStore = {
      'prov_magpie::magpie-3/claude/claude-opus-5-6': { status: 'cooldown', ewmaMs: 1200, cooldownUntil: now + 60_000 },
      'prov_magpie::codex/gpt-6.3-astra': { status: 'error', ewmaMs: 900, cooldownUntil: 0 },
      'prov_magpie::gsds/deepseek-v4.1-flash-1214': { status: 'ok', ewmaMs: 1500, cooldownUntil: 0 },
    }
    const inventory = collectAvailableModelInventory({
      providers: SAMPLE_PROVIDERS,
      healthStore,
      now,
    })
    const baseline = buildHeuristicSwarmAssignment({ inventory, currentConfig: {}, locale: 'en', now })

    const sanitized = sanitizeLlmAssignment({
      worker: 'gemini-helium-high',
      verifier: 'magpie-3/claude/claude-opus-5-6-high',
      researcher: 'codex/gpt-6.3-astra-high',
      monitor: 'gsds/deepseek-v4.1-flash-1214-low',
      narrator: 'gsds/deepseek-v4.1-flash-1214-low',
      workerLow: 'codex/gpt-6.3-astra-low',
      workerMax: 'magpie-3/claude/claude-opus-5-6-high',
      fallbackChain: [
        'magpie-3/claude/claude-opus-5-6-high',
        'codex/gpt-6.3-astra-high',
        'gsds/deepseek-v4.1-flash-1214-high',
      ],
      classifierModel: 'prov_magpie::magpie-3/claude/claude-opus-5-6',
    }, { inventory, baseline, currentConfig: {}, now })

    assert.ok(sanitized)
    assert.equal(sanitized.plan.swarmRoleModels.verifier, baseline.plan.swarmRoleModels.verifier)
    assert.equal(sanitized.plan.swarmRoleModels.researcher, baseline.plan.swarmRoleModels.researcher)
    assert.equal(sanitized.plan.swarmRoleEscalation.worker.lowModel, 'gsds/deepseek-v4.1-flash-1214-low')
    assert.equal(sanitized.plan.swarmRoleEscalation.worker.maxModel, baseline.plan.swarmRoleEscalation.worker.maxModel)
    assert.deepEqual(sanitized.plan.swarmQuotaFallback.fallbackChain, ['gsds/deepseek-v4.1-flash-1214-high'])
    assert.equal(sanitized.plan.swarmRoleClassifier.model, 'prov_magpie::gsds/deepseek-v4.1-flash-1214')
    assert.ok(sanitized.adjustments.some(a => a.includes('verifier')))
    assert.ok(sanitized.adjustments.some(a => a.includes('researcher')))
    assert.ok(sanitized.adjustments.some(a => a.includes('lowModel')))
    assert.ok(sanitized.adjustments.some(a => a.includes('maxModel')))
    assert.ok(sanitized.adjustments.some(a => a.includes('fallback model')))
    assert.ok(sanitized.adjustments.some(a => a.includes('classifier')))
  })

  it('excludes cooling-down models from LLM prompt when healthy third-party models exist', async () => {
    const now = Date.now()
    const healthStore = {
      ...SAMPLE_HEALTH,
      'prov_magpie::magpie-3/claude/claude-opus-5-6': { status: 'cooldown', ewmaMs: 1200, cooldownUntil: now + 60_000 },
    }
    let seenSystem = ''
    let seenUser = null
    await generateSwarmAutoAssignment({
      evaluatorModel: 'prov_magpie::codex/gpt-6.3-astra',
      currentConfig: { swarmRoleClassifier: { timeoutMs: 6000 } },
      providers: SAMPLE_PROVIDERS,
      healthStore,
      now,
      streamCompletionImpl: async ({ system, messages }) => {
        seenSystem = system
        seenUser = JSON.parse(messages[0].content)
        return JSON.stringify({
          worker: 'gemini-helium-high',
          verifier: 'codex/gpt-6.3-astra-high',
          researcher: 'gemini-4-carbon-high',
          monitor: 'gsds/deepseek-v4.1-flash-1214-low',
          narrator: 'gsds/deepseek-v4.1-flash-1214-low',
          fallbackChain: ['codex/gpt-6.3-astra-high'],
          classifierModel: 'prov_magpie::gsds/deepseek-v4.1-flash-1214',
        })
      },
    })

    assert.match(seenSystem, /coolingDown: true/)
    assert.match(seenSystem, /timeout is 6s/)
    assert.ok(!seenUser.availableThirdParty.some(m => m.ref === 'prov_magpie::magpie-3/claude/claude-opus-5-6'))
  })

  it('unifies classifier latency budget and reason text with currentConfig.swarmRoleClassifier.timeoutMs', () => {
    assert.equal(resolveClassifierTimeoutBudgetMs({}), 4500)
    assert.equal(resolveClassifierTimeoutBudgetMs({ swarmRoleClassifier: { timeoutMs: 6000 } }), 6000)
    assert.equal(resolveClassifierTimeoutBudgetMs({ swarmRoleClassifier: { timeoutMs: 3000 } }), 3000)
    assert.equal(resolveClassifierTimeoutBudgetMs({ swarmRoleClassifier: { timeoutMs: 500 } }), 1000)
    assert.equal(resolveClassifierTimeoutBudgetMs({ swarmRoleClassifier: { timeoutMs: 12000 } }), 8000)

    const providers = [
      provider('p', { 'fast-slow': LMH, 'strong-mid': LMH }),
    ]
    const healthStore = {
      'p::fast-slow': { status: 'ok', ewmaMs: 4200, cooldownUntil: 0 },
      'p::strong-mid': { status: 'ok', ewmaMs: 2500, cooldownUntil: 0 },
    }
    const inventory = collectAvailableModelInventory({ providers, healthStore })

    const res3s = buildHeuristicSwarmAssignment({
      inventory,
      currentConfig: { swarmRoleClassifier: { timeoutMs: 3000 } },
      locale: 'en',
    })
    assert.match(res3s.reasons.classifier, /3s/)

    const res6s = buildHeuristicSwarmAssignment({
      inventory,
      currentConfig: { swarmRoleClassifier: { timeoutMs: 6000 } },
      locale: 'zh-CN',
    })
    assert.match(res6s.reasons.classifier, /6s/)

    // Verify 2000ms budget (timeoutMs=3000 -> 2000ms headroom) ranks 1800ms ahead of 3500ms
    const tightInv = collectAvailableModelInventory({
      providers: [provider('t', { 'claude-haiku-4-5': LMH, 'claude-sonnet-5-5': LMH })],
      healthStore: {
        't::claude-haiku-4-5': { status: 'ok', ewmaMs: 3500, cooldownUntil: 0 },
        't::claude-sonnet-5-5': { status: 'ok', ewmaMs: 1800, cooldownUntil: 0 },
      },
    })
    const tightPlan = buildHeuristicSwarmAssignment({
      inventory: tightInv,
      currentConfig: { swarmRoleClassifier: { timeoutMs: 3000 } },
      locale: 'en',
    })
    assert.equal(tightPlan.plan.swarmRoleClassifier.model, 't::claude-sonnet-5-5')
  })

  it('skips 0%-exhausted native 3p pool and enforces cross-pool diversity in fallbackChain only', () => {
    const now = Date.parse('2026-12-26T00:00:00Z')
    const exhausted3pQuota = {
      updatedAt: '2026-12-25T23:55:00Z',
      models: {
        'gemini-helium-high': { remainingFraction: 0.9, disabled: false, modelProvider: 'MODEL_PROVIDER_GOOGLE' },
        'claude-opus-5-5-high': { remainingFraction: 0, disabled: false, modelProvider: 'MODEL_PROVIDER_ANTHROPIC' },
        'claude-sonnet-5-5-high': { remainingFraction: 0, disabled: false, modelProvider: 'MODEL_PROVIDER_ANTHROPIC' },
      },
      buckets: [
        { bucketId: '3p-weekly', displayName: '3P Weekly', window: 'weekly', remainingFraction: 0, resetTime: '2027-01-01T00:00:00Z' },
        { bucketId: 'gemini-weekly', displayName: 'Gemini Weekly', window: 'weekly', remainingFraction: 0.85, resetTime: '2027-01-01T00:00:00Z' },
      ],
    }

    // Primary role assignments stay 100% identical with or without exhausted quota
    const inv = collectAvailableModelInventory({ providers: SAMPLE_PROVIDERS, healthStore: SAMPLE_HEALTH, nativeQuota: exhausted3pQuota, now })
    const noQuotaPlan = buildHeuristicSwarmAssignment({ inventory: inv, currentConfig: {}, locale: 'en', now })
    const withQuotaPlan = buildHeuristicSwarmAssignment({ inventory: inv, currentConfig: {}, nativeQuota: exhausted3pQuota, locale: 'en', now })

    assert.equal(withQuotaPlan.plan.defaultSwarmWorkerModel, noQuotaPlan.plan.defaultSwarmWorkerModel)
    assert.deepEqual(withQuotaPlan.plan.swarmRoleModels, noQuotaPlan.plan.swarmRoleModels)
    assert.deepEqual(withQuotaPlan.plan.swarmRoleEscalation, noQuotaPlan.plan.swarmRoleEscalation)

    // In fallbackChain, exhausted 3p native models are skipped
    assert.ok(!withQuotaPlan.plan.swarmQuotaFallback.fallbackChain.some(id => id.startsWith('claude-opus-5-5') || id.startsWith('claude-sonnet-5-5')))

    // Native-only inventory with exhausted 3p pool: fallbackChain skips claude-*-5-5 and avoids workerModel at index 0
    const nativeOnlyInv = collectAvailableModelInventory({ providers: [], healthStore: {}, nativeQuota: exhausted3pQuota, now })
    const nativeOnlyPlan = buildHeuristicSwarmAssignment({ inventory: nativeOnlyInv, currentConfig: {}, nativeQuota: exhausted3pQuota, locale: 'en', now })
    assert.equal(nativeOnlyPlan.plan.defaultSwarmWorkerModel, 'gemini-helium-high')
    assert.ok(!nativeOnlyPlan.plan.swarmQuotaFallback.fallbackChain.some(id => id.startsWith('claude-opus-5-5') || id.startsWith('claude-sonnet-5-5')))
    assert.notEqual(nativeOnlyPlan.plan.swarmQuotaFallback.fallbackChain[0], 'gemini-helium-high')

    // sanitizeLlmAssignment drops exhausted native fallback models and enforces at most 1 per native pool
    const sanitized = sanitizeLlmAssignment({
      worker: 'gemini-helium-high',
      verifier: 'codex/gpt-6.3-astra-high',
      researcher: 'gemini-4-carbon-high',
      monitor: 'gsds/deepseek-v4.1-flash-1214-low',
      narrator: 'gsds/deepseek-v4.1-flash-1214-low',
      fallbackChain: [
        'gemini-helium-high',
        'claude-opus-5-5-high',
        'gemini-4-neon-high',
        'gemini-4-carbon-high',
        'codex/gpt-6.3-astra-high',
      ],
      classifierModel: 'prov_magpie::gsds/deepseek-v4.1-flash-1214',
    }, { inventory: inv, baseline: withQuotaPlan, currentConfig: {}, nativeQuota: exhausted3pQuota, now })

    assert.ok(sanitized)
    assert.equal(sanitized.plan.swarmQuotaFallback.fallbackChain[0], 'codex/gpt-6.3-astra-high')
    assert.ok(!sanitized.plan.swarmQuotaFallback.fallbackChain.includes('claude-opus-5-5-high'))
    assert.ok(sanitized.plan.swarmQuotaFallback.fallbackChain.filter(id => id.startsWith('gemini-')).length <= 1)
    assert.ok(sanitized.adjustments.some(a => a.includes('exhausted native fallback model')))
  })

  it('ignores inactive disabled sub-buckets, honors freshness/resetPassed, and never repopulates 0%-exhausted pools or leaves workerModel first', () => {
    const now = Date.parse('2026-12-26T00:00:00Z')
    const freshUpdatedAt = '2026-12-25T23:55:00Z'
    const nativeOnlyInv = collectAvailableModelInventory({ providers: [], healthStore: {}, now })

    // Real Antigravity dual-window: disabled 3p-5h sub-bucket + healthy 3p-weekly must NOT mark Claude exhausted
    const dualWindowPlan = buildHeuristicSwarmAssignment({
      inventory: nativeOnlyInv,
      currentConfig: {},
      nativeQuota: {
        updatedAt: freshUpdatedAt,
        stale: false,
        buckets: [
          { bucketId: '3p-5h', displayName: '3P 5h', window: '5h', remainingFraction: 1, resetTime: '', disabled: true },
          { bucketId: '3p-weekly', displayName: '3P Weekly', window: 'weekly', remainingFraction: 0.8, resetTime: '2027-01-01T00:00:00Z', disabled: false },
          { bucketId: 'gemini-weekly', displayName: 'Gemini Weekly', window: 'weekly', remainingFraction: 0.9, resetTime: '2027-01-01T00:00:00Z', disabled: false },
        ],
      },
      locale: 'en',
      now,
    })
    assert.ok(dualWindowPlan.plan.swarmQuotaFallback.fallbackChain.some(id => id.startsWith('claude-')))

    // Expired 3p-weekly (resetTime <= now) must NOT mark Claude exhausted even if remainingFraction is 0
    const expiredBucketPlan = buildHeuristicSwarmAssignment({
      inventory: nativeOnlyInv,
      currentConfig: {},
      nativeQuota: {
        updatedAt: freshUpdatedAt,
        stale: false,
        buckets: [
          { bucketId: '3p-5h', remainingFraction: 1, resetTime: '', disabled: true },
          { bucketId: '3p-weekly', remainingFraction: 0, resetTime: '2026-12-25T23:59:00Z', disabled: false },
        ],
      },
      locale: 'en',
      now,
    })
    assert.ok(expiredBucketPlan.plan.swarmQuotaFallback.fallbackChain.some(id => id.startsWith('claude-')))

    // Stale nativeQuota (stale: true or updatedAt > 60m old) without future resetTime must NOT mark native models exhausted
    for (const staleQuota of [
      {
        updatedAt: freshUpdatedAt,
        stale: true,
        models: { 'claude-opus-5-5-high': { remainingFraction: 0, available: false } },
        buckets: [{ bucketId: '3p-weekly', remainingFraction: 0, resetTime: '' }],
      },
      {
        updatedAt: '2026-12-25T22:00:00Z', // 2h old > NATIVE_QUOTA_STALE_MS (60m)
        stale: false,
        models: { 'claude-sonnet-5-5-high': { remainingFraction: 0, available: false } },
        buckets: [{ bucketId: '3p-weekly', remainingFraction: 0 }],
      },
    ]) {
      const stalePlan = buildHeuristicSwarmAssignment({
        inventory: nativeOnlyInv,
        currentConfig: {},
        nativeQuota: staleQuota,
        locale: 'en',
        now,
      })
      assert.ok(stalePlan.plan.swarmQuotaFallback.fallbackChain.some(id => id.startsWith('claude-')))
    }

    // resetPassed beats available: false on model entries
    const resetPassedEntryPlan = buildHeuristicSwarmAssignment({
      inventory: nativeOnlyInv,
      currentConfig: {},
      nativeQuota: {
        updatedAt: freshUpdatedAt,
        stale: false,
        models: {
          'claude-sonnet-5-5-high': { available: false, remainingFraction: 0, resetTime: '2026-12-25T23:50:00Z' },
          'claude-opus-5-5-high': { available: false, remainingFraction: 0, resetTime: '2026-12-25T23:50:00Z' },
        },
        buckets: [],
      },
      locale: 'en',
      now,
    })
    assert.ok(resetPassedEntryPlan.plan.swarmQuotaFallback.fallbackChain.some(id => id.startsWith('claude-')))

    // Fresh active available: false bucket on 3p-weekly skips claude-*-5-5 in native-only fallbackChain
    const unavailBucketPlan = buildHeuristicSwarmAssignment({
      inventory: nativeOnlyInv,
      currentConfig: {},
      nativeQuota: { updatedAt: freshUpdatedAt, buckets: [{ bucketId: '3p-weekly', available: false }] },
      locale: 'en',
      now,
    })
    assert.ok(!unavailBucketPlan.plan.swarmQuotaFallback.fallbackChain.some(id => id.startsWith('claude-')))

    // Both native pools explicitly at 0% with valid future resetTime and no third-party models -> empty fallbackChain
    const allExhaustedPlan = buildHeuristicSwarmAssignment({
      inventory: nativeOnlyInv,
      currentConfig: {},
      nativeQuota: {
        buckets: [
          { bucketId: '3p-weekly', remainingFraction: 0, resetTime: '2027-01-01T00:00:00Z' },
          { bucketId: 'gemini-weekly', remainingFraction: 0, resetTime: '2027-01-01T00:00:00Z' },
        ],
      },
      locale: 'en',
      now,
    })
    assert.deepEqual(allExhaustedPlan.plan.swarmQuotaFallback.fallbackChain, [])

    // sanitizeLlmAssignment: rawChain = [worker] re-diversifies against final workerModel using healthy baseline
    const inv = collectAvailableModelInventory({ providers: SAMPLE_PROVIDERS, healthStore: SAMPLE_HEALTH, now })
    const baseline = buildHeuristicSwarmAssignment({ inventory: inv, currentConfig: {}, locale: 'en', now })
    const firstBaseFb = baseline.plan.swarmQuotaFallback.fallbackChain[0]

    const chainOnlyWorker = sanitizeLlmAssignment({
      worker: firstBaseFb,
      verifier: 'claude-opus-5-5-high',
      researcher: 'gemini-4-carbon-high',
      monitor: 'gsds/deepseek-v4.1-flash-1214-low',
      narrator: 'gsds/deepseek-v4.1-flash-1214-low',
      fallbackChain: [firstBaseFb],
      classifierModel: 'prov_magpie::gsds/deepseek-v4.1-flash-1214',
    }, { inventory: inv, baseline, currentConfig: {}, now })
    assert.ok(chainOnlyWorker)
    assert.notEqual(chainOnlyWorker.plan.swarmQuotaFallback.fallbackChain[0], firstBaseFb)

    // sanitizeLlmAssignment: missing rawChain when worker equals baseline fallbackChain[0] also re-diversifies
    const noRawChain = sanitizeLlmAssignment({
      worker: firstBaseFb,
      verifier: 'claude-opus-5-5-high',
      researcher: 'gemini-4-carbon-high',
      monitor: 'gsds/deepseek-v4.1-flash-1214-low',
      narrator: 'gsds/deepseek-v4.1-flash-1214-low',
      classifierModel: 'prov_magpie::gsds/deepseek-v4.1-flash-1214',
    }, { inventory: inv, baseline, currentConfig: {}, now })
    assert.ok(noRawChain)
    assert.notEqual(noRawChain.plan.swarmQuotaFallback.fallbackChain[0], firstBaseFb)
  })

  it('avoids a sole errored third-party model for verifier/researcher and never pins errored models into swarmRoleClassifier.model', () => {
    const now = Date.parse('2026-12-26T00:00:00Z')
    const soloErrored = [provider('p', { 'custom/gpt-6.3-astra': LMH })]
    const healthStore = { 'p::custom/gpt-6.3-astra': { status: 'error', ewmaMs: 1200, cooldownUntil: 0 } }
    const inv = collectAvailableModelInventory({ providers: soloErrored, healthStore, now })
    const baseline = buildHeuristicSwarmAssignment({ inventory: inv, currentConfig: {}, locale: 'en', now })
    const baselineZh = buildHeuristicSwarmAssignment({ inventory: inv, currentConfig: {}, locale: 'zh-CN', now })

    assert.ok(!baseline.plan.swarmRoleModels.verifier.includes('gpt-6.3-astra'))
    assert.ok(!baseline.plan.swarmRoleModels.researcher.includes('gpt-6.3-astra'))
    assert.equal(baseline.plan.swarmRoleClassifier.model, '')
    assert.match(baseline.reasons.classifier, /no healthy third-party model/i)
    assert.match(baselineZh.reasons.classifier, /暂无健康第三方模型/)

    const sanitized = sanitizeLlmAssignment({
      worker: 'gemini-helium-high',
      verifier: 'custom/gpt-6.3-astra-high',
      researcher: 'custom/gpt-6.3-astra-high',
      monitor: 'gemini-4-hydrogen-low',
      narrator: 'gemini-4-hydrogen-low',
      fallbackChain: ['custom/gpt-6.3-astra-high'],
      classifierModel: 'p::custom/gpt-6.3-astra',
    }, { inventory: inv, baseline, currentConfig: {}, now })

    assert.ok(sanitized)
    assert.equal(sanitized.plan.swarmRoleModels.verifier, baseline.plan.swarmRoleModels.verifier)
    assert.equal(sanitized.plan.swarmRoleModels.researcher, baseline.plan.swarmRoleModels.researcher)
    assert.ok(!sanitized.plan.swarmRoleModels.verifier.includes('gpt-6.3-astra'))
    assert.ok(!sanitized.plan.swarmRoleModels.researcher.includes('gpt-6.3-astra'))
    assert.equal(sanitized.plan.swarmRoleClassifier.model, '')
    assert.match(sanitized.reasons.classifier, /no healthy third-party model/i)
    assert.ok(sanitized.adjustments.some(a => a.includes('rejected unhealthy classifier ref')))
  })
})

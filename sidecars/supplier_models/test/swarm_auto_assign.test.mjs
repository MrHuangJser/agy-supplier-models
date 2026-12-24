import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import {
  buildHeuristicSwarmAssignment,
  collectAvailableModelInventory,
  generateSwarmAutoAssignment,
  inferModelCapabilityProfile,
  NATIVE_SWARM_CATALOG,
  pickAutoAssignEvaluatorModel,
  resolveEvaluatorReasoning,
} from '../swarm_auto_assign.mjs'
import { renderSidePanel, runSwarmAutoAssign } from '../main.mjs'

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

  it('keeps plugin.json and sidecar package.json versions synchronized', () => {
    const pluginManifest = JSON.parse(readFileSync(new URL('../../../plugin.json', import.meta.url), 'utf8'))
    const sidecarPkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    assert.ok(pluginManifest.version && sidecarPkg.version)
    assert.equal(pluginManifest.version, sidecarPkg.version)
  })
})

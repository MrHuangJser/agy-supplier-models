import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  isCoolingDown,
  loadHealthStore,
  normalizeFamily,
  parseCooldownUntil,
  pickFallbackModel,
  recordFailure,
  recordSuccess,
  resetHealth,
} from '../health.mjs'
import {
  autofillModelMetadata,
  buildNativeQuotaSummaryFromDisk,
  createHybridController,
  createSupplierQuotaService,
  deleteLocalProvider,
  discoverProviderModels,
  listManagedProviders,
  maskApiKey,
  normalizeNativeQuotaForAutoAssign,
  pickHybridConfigPatch,
  readHybridRoutingLog,
  registerConsoleStateRoutes,
  renderSidePanel,
  resolveGitShortSha,
  runRoleClassifyPreview,
  runSwarmAutoAssign,
  saveLocalProvider,
  SIDE_PANEL_HTML,
  testProviderConnection,
} from '../main.mjs'
import {
  activateNativeCloudCodeUrl,
  autoBootstrapHybrid,
  ensureBackgroundDaemonInstalled,
  ensureShellCloudCodeUrl,
  ensureZshrcCloudCodeUrl,
  generateLaunchAgentPlist,
  generateSystemdUnit,
  getShellCloudCodeStatus,
  readHybridAutoBootstrap,
  removeShellCloudCodeUrl,
  resolveDaemonNodePath,
  SHELL_MARKER_END,
  SHELL_MARKER_START,
  triggerNativeModelRefresh,
  writeHybridAutoBootstrap,
} from '../hybrid_daemon.mjs'
import { loadHybridConfig, saveHybridConfig } from '../ccpa_hybrid_server.mjs'
import { probeModel } from '../provider.mjs'
import { parseMagpieQuotasPayload, readSupplierQuotaCache } from '../supplier_quota.mjs'
import { generateSwarmAutoAssignment, pickAutoAssignEvaluatorModel } from '../swarm_auto_assign.mjs'

describe('health.mjs circuit breaker, EWMA latency, fallback, and lean v2.0 native console UI', () => {
  let server
  let baseUrl = ''

  before(async () => {
    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}')
        if (parsed.model === 'kimi-k3.1-pro') {
          res.writeHead(503, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            error: {
              code: 503,
              message: '无可用账号: 最早恢复=2026-11-29 01:41:44',
              type: 'no_available_account',
            },
          }))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }))
      })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${server.address().port}`
  })

  after(async () => {
    await new Promise(resolve => server.close(resolve))
  })

  it('parses Chinese cooldown timestamps, Retry-After, and consecutive failures', () => {
    const now = Date.parse('2026-11-29T00:10:00')
    const ts1 = parseCooldownUntil('HTTP 503: 无可用账号，最早恢复=2026-11-29 01:41:44', now)
    assert.equal(ts1, Date.parse('2026-11-29T01:41:44'))

    const ts2 = parseCooldownUntil('HTTP 429 retry-after: 45', now)
    assert.equal(ts2, now + 45_000)

    const ts3 = parseCooldownUntil('HTTP 503 overloaded', now)
    assert.equal(ts3, now + 300_000)

    assert.equal(parseCooldownUntil('invalid JSON body', now), 0)
  })

  it('tracks EWMA latency, prefers same-family healthy fallback, and supports resetHealth', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hlth-'))
    const store = path.join(tmp, 'health.json')

    recordSuccess('p2::kimi-k31', 1000, store)
    recordSuccess('p2::kimi-k31', 500, store)
    const entry = loadHealthStore(store)['p2::kimi-k31']
    assert.equal(entry.status, 'ok')
    assert.equal(entry.ewmaMs, 850)
    assert.equal(entry.okCount, 2)

    recordFailure('p1::kimi-k3.1-pro', 'HTTP 503: no_available_account', store)
    assert.equal(isCoolingDown('p1::kimi-k3.1-pro', store).cooling, true)

    assert.equal(normalizeFamily('kimi-k3.1-pro'), 'kimi')
    assert.equal(normalizeFamily('kimi-k31'), 'kimi')

    const providers = [
      { id: 'p1', name: 'WB', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k1', models: ['kimi-k3.1-pro', 'glm-5.3'] },
      { id: 'p2', name: 'BD', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k2', models: ['kimi-k31'] },
    ]
    const fb = pickFallbackModel('p1::kimi-k3.1-pro', providers, { storePath: store })
    assert.equal(fb.ref, 'p2::kimi-k31')

    resetHealth('p1::kimi-k3.1-pro', store)
    assert.equal(isCoolingDown('p1::kimi-k3.1-pro', store).cooling, false)
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('probes models via probeModel and updates health store latency & cooldown', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-probe-'))
    const store = path.join(tmp, 'health.json')
    const providers = [
      { id: 'p1', name: 'WB', protocol: 'openai', baseUrl: `${baseUrl}/v1`, apiKey: 'k1', models: ['kimi-k3.1-pro', 'glm-5.3'] },
    ]

    const okProbe = await probeModel('p1::glm-5.3', { providers, healthStore: store })
    assert.equal(okProbe.ok, true)
    const badProbe = await probeModel('p1::kimi-k3.1-pro', { providers, healthStore: store })
    assert.equal(badProbe.ok, false)

    const snapshot = loadHealthStore(store)
    assert.equal(snapshot['p1::glm-5.3'].status, 'ok')
    assert.ok(snapshot['p1::glm-5.3'].ewmaMs >= 0)
    assert.equal(snapshot['p1::kimi-k3.1-pro'].status, 'cooldown')
    assert.equal(isCoolingDown('p1::kimi-k3.1-pro', store).cooling, true)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('renders lean 3-card v2.0 native console HTML safely with zero legacy sections', () => {
    assert.equal(SIDE_PANEL_HTML.includes('.innerHTML'), false)
    assert.equal(SIDE_PANEL_HTML.includes('<select'), false)
    assert.ok(SIDE_PANEL_HTML.includes('/preload.js'))
    assert.ok(SIDE_PANEL_HTML.includes('x-sidecar-token'))

    // 1. Native Hybrid Gateway card
    assert.ok(SIDE_PANEL_HTML.includes('hybridSec'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/hybrid/status'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/hybrid/config'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/hybrid/refresh-models'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/hybrid/refresh-metadata'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/hybrid/launchd'))
    assert.ok(SIDE_PANEL_HTML.includes('原生混合网关 (OAuth + 第三方共存)'))
    assert.ok(SIDE_PANEL_HTML.includes('自动托管'))
    assert.ok(SIDE_PANEL_HTML.includes('公共元信息库'))
    assert.ok(SIDE_PANEL_HTML.includes('刷新公共元信息库'))
    assert.ok(SIDE_PANEL_HTML.includes('exposeToSubagent'))
    assert.ok(SIDE_PANEL_HTML.includes('defaultSwarmWorkerModel'))
    assert.ok(SIDE_PANEL_HTML.includes('默认蜂群力工模型'))
    assert.ok(SIDE_PANEL_HTML.includes('跟随主会话（默认）'))
    assert.ok(SIDE_PANEL_HTML.includes('PreToolUse'))
    assert.ok(SIDE_PANEL_HTML.includes('flashLite'))
    assert.ok(SIDE_PANEL_HTML.includes('热刷新原生模型'))
    assert.ok(SIDE_PANEL_HTML.includes('hybridPortInput'))
    assert.ok(SIDE_PANEL_HTML.includes('修改端口'))
    assert.ok(SIDE_PANEL_HTML.includes('高级与手动管理'))
    assert.ok(SIDE_PANEL_HTML.includes('安装后台守护 (LaunchAgent)'))

    // 2. Providers & Models Manager card
    assert.ok(SIDE_PANEL_HTML.includes('providersSec'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/providers'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/providers/delete'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/providers/discover-models'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/providers/test'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/providers/autofill-meta'))
    assert.ok(SIDE_PANEL_HTML.includes('+ 添加供应商'))
    assert.ok(SIDE_PANEL_HTML.includes('拉取模型'))
    assert.ok(SIDE_PANEL_HTML.includes('自动填充元信息'))
    assert.ok(SIDE_PANEL_HTML.includes('保存并刷新 AGY'))

    // 3. Model Status & Latency card
    assert.ok(SIDE_PANEL_HTML.includes('healthSec'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/probe'))
    assert.ok(SIDE_PANEL_HTML.includes('/api/health/reset'))
    assert.ok(SIDE_PANEL_HTML.includes('模型状态'))
    assert.ok(SIDE_PANEL_HTML.includes('全部测速'))
    assert.ok(SIDE_PANEL_HTML.includes('重置状态'))

    // Legacy CDP / mix / orchestrator / worktree / SSH / sessions sections MUST be absent
    for (const forbidden of [
      '交叉复核',
      '工具轮次上限',
      '外接执行与权限',
      '协作记录',
      'disableLegacyCdpWhenActive',
      '/api/mix',
      '/api/ssh/push',
      '/api/workspace',
      '/api/session/merge-worktree',
      'orchBox',
      'sessionList',
      'onWorkspaceChange',
    ]) {
      assert.equal(SIDE_PANEL_HTML.includes(forbidden), false, `Legacy marker should be removed: ${forbidden}`)
    }

    // Localized English & Vietnamese bundles include v2.0 strings
    const enHtml = renderSidePanel('en')
    const viHtml = renderSidePanel('vi')
    assert.ok(enHtml.includes('Native Hybrid Gateway (OAuth + Third-Party Coexistence)'))
    assert.ok(enHtml.includes('Default Swarm Worker Model'))
    assert.ok(enHtml.includes('Follow Main Session (Default)'))
    assert.ok(enHtml.includes('Hot-Refresh Native Models'))
    assert.ok(enHtml.includes('Edit Port'))
    assert.ok(enHtml.includes('Public Metadata Cache'))
    assert.ok(enHtml.includes('Refresh Metadata Cache'))
    assert.ok(enHtml.includes('Providers & Models'))
    assert.ok(enHtml.includes('+ Add Provider'))
    assert.ok(enHtml.includes('Fetch Models'))
    assert.ok(enHtml.includes('Auto-fill Meta'))
    assert.ok(enHtml.includes('Save & Refresh AGY'))
    assert.ok(viHtml.includes('Cổng lai gốc (OAuth + Bên thứ ba song song)'))
    assert.ok(viHtml.includes('Mô hình mặc định cho Worker Swarm'))
    assert.ok(viHtml.includes('Theo phiên chính (Mặc định)'))
    assert.ok(viHtml.includes('Làm mới nóng mô hình gốc'))
    assert.ok(viHtml.includes('Đổi cổng'))
    assert.ok(viHtml.includes('Kho thông số công khai'))
    assert.ok(viHtml.includes('Quản lý nhà cung cấp & Mô hình'))
    assert.ok(viHtml.includes('+ Thêm nhà cung cấp'))
  })

  it('orchestrates hybrid gateway fallback, daemon coexistence, config updates, native refresh, metadata refresh, and launchd cleanly', async () => {
    let configState = {
      enabled: true,
      port: 50110,
      upstreamUrl: 'http://127.0.0.1:50100',
      exposeToSubagent: true,
      tieredModelIds: { flashLite: '', flash: '', pro: '' },
      swarmSuggestedRefs: [],
      defaultSwarmWorkerModel: '',
    }
    let daemonAlive = true
    let launchdInstalled = false
    let zshrcConfigured = false
    let inProcessStarts = 0
    let inProcessStops = 0
    let inProcessReloads = 0
    const reloadCalls = []
    let refreshCalls = 0
    let metaRefreshCalls = 0

    const fakeDeps = {
      serverMod: {
        DEFAULT_HYBRID_PORT: 50110,
        loadHybridConfig: () => ({ ...configState }),
        saveHybridConfig: patch => {
          configState = { ...configState, ...patch }
          return { ...configState }
        },
        createCcpaHybridServer: ({ port }) => ({
          port,
          url: `http://127.0.0.1:${port}`,
          async start() { inProcessStarts++ },
          async stop() { inProcessStops++ },
          reloadCatalog() { inProcessReloads++ },
          getStatus() {
            return {
              running: true,
              port,
              upstreamUrl: configState.upstreamUrl,
              slotCount: 3,
              publicMetadata: { cached: true, count: 10827, stale: false, updatedAt: '2026-12-22T00:00:00Z' },
            }
          },
        }),
      },
      daemonMod: {
        probeHybridServer: async port => daemonAlive
          ? {
            alive: true,
            status: {
              running: true,
              port,
              upstreamUrl: configState.upstreamUrl,
              slotCount: 2,
              publicMetadata: { cached: true, count: 10827, stale: false, updatedAt: '2026-12-22T00:00:00Z' },
            },
          }
          : { alive: false, status: null },
        getLaunchdStatus: () => ({ supported: true, installed: launchdInstalled, loaded: daemonAlive, plistPath: '/tmp/test.plist' }),
        installLaunchAgent: async () => { launchdInstalled = true; daemonAlive = true; return { ok: true } },
        uninstallLaunchAgent: async () => { launchdInstalled = false; daemonAlive = false; return { ok: true } },
        getZshrcCloudCodeStatus: () => ({ configured: zshrcConfigured, url: zshrcConfigured ? 'http://127.0.0.1:50110' : '' }),
        ensureZshrcCloudCodeUrl: async () => { zshrcConfigured = true; return { ok: true } },
        removeZshrcCloudCodeUrl: async () => { zshrcConfigured = false; return { ok: true } },
        triggerNativeModelRefresh: async () => {
          refreshCalls++
          return { ok: true, method: 'ls-api', refreshed: true, status: 200 }
        },
      },
    }

    const fakeFetch = async (url, opts) => {
      if (String(url).includes('/__supplier_hybrid_reload') && opts?.method === 'POST') {
        reloadCalls.push(url)
        return { ok: true, status: 200, async json() { return { ok: true, slots: 3 } } }
      }
      return { ok: false, status: 404, async json() { return {} } }
    }

    const controller = createHybridController({
      loadDeps: async () => fakeDeps,
      loadCatalogMod: async () => ({
        loadCachedCatalogIndex: () => ({ updatedAt: '2026-12-22T00:00:00Z', entries: { a: {}, b: {} } }),
        isCatalogCacheStale: () => false,
        refreshPublicMetadataCatalog: async () => {
          metaRefreshCalls++
          return { ok: true, counts: { total: 10827 }, updatedAt: '2026-12-22T08:00:00Z', errors: {} }
        },
      }),
      fetchImpl: fakeFetch,
      configWatchDir: '',
      log: () => {},
    })

    // 1. Boot when external daemon is already listening -> must NOT start in-process server
    const booted = await controller.boot()
    assert.equal(booted.running, true)
    assert.equal(booted.mode, 'daemon')
    assert.equal(booted.publicMetadata.count, 10827)
    assert.equal(inProcessStarts, 0)

    // 2. Update tier routing & defaultSwarmWorkerModel config -> posts reload
    const afterCfg = await controller.updateConfig({
      exposeToSubagent: false,
      tieredModelIds: { flashLite: 'p1::glm-5.3', flash: '', pro: 'p1::kimi-k3.1-pro' },
      defaultSwarmWorkerModel: '  deepseek-v4.1-flash-1214  ',
    })
    assert.equal(afterCfg.ok, true)
    assert.equal(afterCfg.hybridConfig.exposeToSubagent, false)
    assert.equal(afterCfg.hybridConfig.tieredModelIds.pro, 'p1::kimi-k3.1-pro')
    assert.equal(afterCfg.hybridConfig.defaultSwarmWorkerModel, 'deepseek-v4.1-flash-1214')
    assert.equal(reloadCalls.length, 1)

    // 3. Hot-refresh native models -> reloads hybrid server AND invokes daemonMod.triggerNativeModelRefresh
    const refreshed = await controller.refreshModels()
    assert.equal(refreshed.ok, true)
    assert.equal(refreshed.reload.ok, true)
    assert.equal(refreshed.nativeRefresh.refreshed, true)
    assert.equal(refreshCalls, 1)
    assert.equal(reloadCalls.length, 2)

    // 4. Refresh public metadata cache -> calls catalog refresh & reloads gateway
    const metaRefreshed = await controller.refreshPublicMetadata()
    assert.equal(metaRefreshed.ok, true)
    assert.equal(metaRefreshed.count, 10827)
    assert.equal(metaRefreshCalls, 1)
    assert.equal(reloadCalls.length, 3)

    // 5. Uninstall daemon -> falls back to in-process server if enabled=true
    const uninst = await controller.manageLaunchd({ action: 'uninstall', configureShell: true })
    assert.equal(uninst.ok, true)
    assert.equal(launchdInstalled, false)
    assert.equal(zshrcConfigured, false)
    assert.equal(inProcessStarts, 1)
    assert.equal(uninst.status.mode, 'in-process')

    // 6. Install daemon -> stops in-process server first to avoid EADDRINUSE, then installs LaunchAgent + zshrc
    const inst = await controller.manageLaunchd({ action: 'install', configureShell: true })
    assert.equal(inst.ok, true)
    assert.equal(inProcessStops, 1)
    assert.equal(launchdInstalled, true)
    assert.equal(zshrcConfigured, true)
    assert.equal(inst.status.mode, 'daemon')

    // 7. Pick config patch sanitizes ports, strings, and types
    assert.deepEqual(
      pickHybridConfigPatch({ enabled: true, autoBootstrap: false, port: 80, upstreamUrl: ' http://127.0.0.1:50100 ', exposeToSubagent: false, defaultSwarmWorkerModel: '  deepseek-v4.1-flash-1214  ' }),
      { enabled: true, autoBootstrap: false, upstreamUrl: 'http://127.0.0.1:50100', exposeToSubagent: false, defaultSwarmWorkerModel: 'deepseek-v4.1-flash-1214' },
    )
    assert.deepEqual(pickHybridConfigPatch({ defaultSwarmWorkerModel: '   ' }), { defaultSwarmWorkerModel: '' })
    assert.deepEqual(pickHybridConfigPatch({ defaultSwarmWorkerModel: 123 }), {})
    assert.deepEqual(
      pickHybridConfigPatch({ swarmRoleModels: { verifier: ' gemini-4-neon-high ', monitor: ' gemini-4-hydrogen-low ', ignored: 'x' } }),
      { swarmRoleModels: { verifier: 'gemini-4-neon-high', monitor: 'gemini-4-hydrogen-low' } },
    )
    assert.deepEqual(pickHybridConfigPatch({ port: 50112 }), { port: 50112 })

    // 8. Port update validates range and restarts in-process server onto new port
    const badPortRes = await controller.updateConfig({ port: 80 })
    assert.equal(badPortRes.ok, false)
    assert.equal(badPortRes.error, 'invalid_port')
    daemonAlive = false
    launchdInstalled = false
    const portChangedRes = await controller.updateConfig({ port: 38110 })
    assert.equal(portChangedRes.ok, true)
    assert.equal(portChangedRes.port, 38110)
    assert.equal(portChangedRes.running, true)
    assert.equal(portChangedRes.mode, 'in-process')
    assert.equal(configState.port, 38110)
    assert.equal(inProcessStarts, 2)

    await controller.stop()
  })

  it('supports local provider CRUD, API key masking/preservation, shared overrides, and modelMeta persistence', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-prov-crud-'))
    const localStore = path.join(tmp, 'config.json')
    const sharedStore = path.join(tmp, 'shared-providers.json')

    // Pre-populate local store with unrelated fields that MUST be preserved
    fs.writeFileSync(localStore, JSON.stringify({
      locale: 'en',
      excludeSharedAll: false,
      excludeRefs: ['shared1::old-model'],
      providers: [],
    }, null, 2))

    // Pre-populate shared store
    fs.writeFileSync(sharedStore, JSON.stringify({
      providers: [
        {
          id: 'shared1',
          name: 'Shared Relay',
          protocol: 'openai',
          baseUrl: 'https://shared.example.com/v1',
          apiKey: 'sk-shared-secret9999',
          models: ['gpt-4o', 'old-model'],
        },
      ],
    }, null, 2))

    // 1. Masking helper
    assert.equal(maskApiKey(''), '')
    assert.equal(maskApiKey('abc'), '****')
    assert.equal(maskApiKey('sk-proj-abcdef1234'), 'sk-...1234')
    assert.equal(maskApiKey('AIzaSyD99887766'), 'AIz...7766')

    // 2. Listing shows shared provider with masked preview and NO raw apiKey
    const initialList = listManagedProviders({ localStore, sharedStore })
    assert.equal(initialList.ok, true)
    assert.equal(initialList.providers.length, 1)
    assert.equal(initialList.providers[0].source, 'shared')
    assert.equal(initialList.providers[0].hasApiKey, true)
    assert.equal(initialList.providers[0].apiKeyPreview, 'sk-...9999')
    assert.equal('apiKey' in initialList.providers[0], false)

    // 3. Create new local provider with modelMeta
    const created = saveLocalProvider({
      name: 'My OpenAI',
      protocol: 'openai-responses',
      baseUrl: `${baseUrl}/v1/`,
      apiKey: 'sk-live-secret4321',
      models: ['gpt-5.2', 'glm-5.3'],
      modelMeta: {
        'gpt-5.2': {
          displayName: 'GPT 5.2 Turbo',
          contextWindow: 1000000,
          maxOutputTokens: 250000,
          supportsImages: true,
          supportsThinking: true,
          reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
        },
      },
    }, { localStore, sharedStore })
    assert.equal(created.ok, true)
    assert.match(created.savedId, /^prov_/)
    assert.equal(created.provider.source, 'local')
    assert.equal(created.provider.apiKeyPreview, 'sk-...4321')
    assert.equal(created.provider.modelMeta['gpt-5.2'].contextWindow, 1000000)
    assert.equal(created.provider.modelMeta['gpt-5.2'].maxOutputTokens, 250000)
    assert.equal(created.provider.modelMeta['gpt-5.2'].supportsImages, true)
    assert.deepEqual(created.provider.modelMeta['gpt-5.2'].reasoningEfforts, ['low', 'medium', 'high', 'xhigh'])

    // Verify unrelated local config.json fields are preserved
    const rawDisk1 = JSON.parse(fs.readFileSync(localStore, 'utf8'))
    assert.equal(rawDisk1.locale, 'en')
    assert.deepEqual(rawDisk1.excludeRefs, ['shared1::old-model'])

    // 4. Edit existing provider with empty apiKey + keepExistingApiKey: true -> preserves secret on disk
    const edited = saveLocalProvider({
      id: created.savedId,
      name: 'My OpenAI Renamed',
      protocol: 'openai',
      baseUrl: `${baseUrl}/v1`,
      apiKey: '',
      keepExistingApiKey: true,
      models: ['glm-5.3'],
    }, { localStore, sharedStore })
    assert.equal(edited.ok, true)
    assert.equal(edited.provider.name, 'My OpenAI Renamed')
    assert.equal(edited.provider.apiKeyPreview, 'sk-...4321')
    const rawDisk2 = JSON.parse(fs.readFileSync(localStore, 'utf8'))
    assert.equal(rawDisk2.providers.find(p => p.id === created.savedId).apiKey, 'sk-live-secret4321')

    // 5. Override shared provider locally (keeping shared key automatically)
    const overridden = saveLocalProvider({
      id: 'shared1',
      name: 'Shared Relay Custom',
      protocol: 'openai',
      baseUrl: 'https://shared.example.com/v1',
      apiKey: '',
      keepExistingApiKey: true,
      models: ['gpt-4o'],
    }, { localStore, sharedStore })
    assert.equal(overridden.ok, true)
    assert.equal(overridden.provider.source, 'override')
    assert.equal(overridden.provider.apiKeyPreview, 'sk-...9999')

    // 6. Delete override -> reverts to shared; delete shared -> adds to excludeSharedIds
    const reverted = deleteLocalProvider({ id: 'shared1', source: 'override' }, { localStore, sharedStore })
    assert.equal(reverted.ok, true)
    assert.equal(reverted.action, 'reverted_override')
    assert.equal(reverted.providers.find(p => p.id === 'shared1').source, 'shared')

    const hidden = deleteLocalProvider({ id: 'shared1', source: 'shared' }, { localStore, sharedStore })
    assert.equal(hidden.ok, true)
    assert.equal(hidden.action, 'excluded_shared')
    assert.equal(hidden.providers.find(p => p.id === 'shared1'), undefined)

    // 7. Inline & saved testProviderConnection
    const inlineOk = await testProviderConnection({
      protocol: 'openai',
      baseUrl: `${baseUrl}/v1`,
      apiKey: 'k-inline',
      model: 'glm-5.3',
    }, { localStore, sharedStore })
    assert.equal(inlineOk.ok, true)
    assert.equal(typeof inlineOk.latencyMs, 'number')

    const savedOk = await testProviderConnection({ ref: `${created.savedId}::glm-5.3` }, { localStore, sharedStore })
    assert.equal(savedOk.ok, true)

    // 8. discoverProviderModels (OpenAI & Gemini + stored providerId key lookup)
    const seenHeaders = []
    const discOpenai = await discoverProviderModels({
      protocol: 'openai-responses',
      baseUrl: 'https://relay.example.com/v1',
      providerId: created.savedId,
    }, {
      localStore,
      sharedStore,
      fetchImpl: async (url, opts) => {
        seenHeaders.push({ url, headers: opts.headers })
        return { ok: true, status: 200, async json() { return { data: [{ id: 'gpt-5.2' }, { id: 'o4-mini' }] } } }
      },
    })
    assert.equal(discOpenai.ok, true)
    assert.deepEqual(discOpenai.models, ['gpt-5.2', 'o4-mini'])
    assert.equal(seenHeaders[0].url, 'https://relay.example.com/v1/models')
    assert.equal(seenHeaders[0].headers.authorization, 'Bearer sk-live-secret4321')

    const discGemini = await discoverProviderModels({
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      apiKey: 'gem-key',
    }, {
      fetchImpl: async (url, opts) => {
        seenHeaders.push({ url, headers: opts.headers })
        return { ok: true, status: 200, async json() { return { models: [{ name: 'models/gemini-2.5-pro' }] } } }
      },
    })
    assert.equal(discGemini.ok, true)
    assert.deepEqual(discGemini.models, ['gemini-2.5-pro'])
    assert.equal(seenHeaders[1].url, 'https://generativelanguage.googleapis.com/v1beta/models')
    assert.equal(seenHeaders[1].headers['x-goog-api-key'], 'gem-key')

    // 9. autofillModelMetadata uses catalog module when available and falls back cleanly when missing
    const autoCatalog = await autofillModelMetadata(
      { model: 'gpt-5.2', protocol: 'openai-responses' },
      {
        loadCatalogMod: async () => ({
          loadCachedCatalogIndex: () => ({ updatedAt: Date.now(), entries: {} }),
          isCatalogCacheStale: () => false,
          lookupPublicModelMetadata: () => ({
            matchedKey: 'openai/gpt-5.2',
            source: 'models.dev',
            contextWindow: 1050000,
            maxOutputTokens: 128000,
            supportsImages: true,
            supportsThinking: true,
            reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh'],
          }),
        }),
      },
    )
    assert.equal(autoCatalog.ok, true)
    assert.equal(autoCatalog.source, 'models.dev')
    assert.equal(autoCatalog.meta.contextWindow, 1050000)
    assert.deepEqual(autoCatalog.meta.reasoningEfforts, ['off', 'low', 'medium', 'high', 'xhigh'])

    const autoFallback = await autofillModelMetadata(
      { model: 'deepseek-v4.1-flash', protocol: 'openai' },
      { loadCatalogMod: async () => null },
    )
    assert.equal(autoFallback.ok, true)
    assert.equal(autoFallback.source, 'inferred')
    assert.equal(autoFallback.meta.contextWindow, 131072)
    assert.equal(autoFallback.meta.supportsThinking, true)

    // 10. Delete local provider
    const delLocal = deleteLocalProvider({ id: created.savedId, source: 'local' }, { localStore, sharedStore })
    assert.equal(delLocal.ok, true)
    assert.equal(delLocal.action, 'deleted_local')
    assert.equal(delLocal.providers.length, 0)

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('handles activateNativeCloudCodeUrl, triggerNativeModelRefresh, autoBootstrapHybrid, shell markers, and cross-platform daemon helpers', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-boot-'))
    const cfgPath = path.join(tmp, 'hybrid-config.json')
    const zshrcPath = path.join(tmp, '.zshrc')
    const bashrcPath = path.join(tmp, '.bashrc')

    // 1. activateNativeCloudCodeUrl sends SetCloudCodeURL followed by GetUserStatus with exact headers
    const calls = []
    const mockFetch = async (url, opts) => {
      calls.push({ url, method: opts.method, headers: opts.headers, body: JSON.parse(opts.body) })
      return { ok: true, status: 200, async json() { return {} } }
    }
    const act = await activateNativeCloudCodeUrl(50110, {
      lsAddress: '127.0.0.1:41234',
      csrfToken: 'csrf-tok-xyz',
      fetchImpl: mockFetch,
    })
    assert.equal(act.ok, true)
    assert.equal(act.setUrlOk, true)
    assert.equal(act.refreshed, true)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].url, 'http://127.0.0.1:41234/exa.language_server_pb.LanguageServerService/SetCloudCodeURL')
    assert.equal(calls[0].headers['Connect-Protocol-Version'], '1')
    assert.equal(calls[0].headers['Content-Type'], 'application/json')
    assert.equal(calls[0].headers['x-codeium-csrf-token'], 'csrf-tok-xyz')
    assert.deepEqual(calls[0].body, { url: 'http://127.0.0.1:50110' })
    assert.equal(calls[1].url, 'http://127.0.0.1:41234/exa.language_server_pb.LanguageServerService/GetUserStatus')
    assert.deepEqual(calls[1].body, { forceRefresh: true })

    // 1b. triggerNativeModelRefresh sends GetUserStatus({ forceRefresh: true }) directly with zero CDP
    calls.length = 0
    const refRes = await triggerNativeModelRefresh({
      lsAddress: '127.0.0.1:41234',
      csrfToken: 'csrf-tok-xyz',
      fetchImpl: mockFetch,
    })
    assert.equal(refRes.ok, true)
    assert.equal(refRes.method, 'ls-api')
    assert.equal(refRes.refreshed, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'http://127.0.0.1:41234/exa.language_server_pb.LanguageServerService/GetUserStatus')
    assert.equal(calls[0].body.forceRefresh, true)

    // Missing credentials skips safely
    const skippedAct = await activateNativeCloudCodeUrl(50110, { lsAddress: '', csrfToken: '', env: {} })
    assert.equal(skippedAct.ok, false)
    assert.equal(skippedAct.skipped, true)
    const skippedRef = await triggerNativeModelRefresh({ lsAddress: '', csrfToken: '', env: {} })
    assert.equal(skippedRef.ok, false)
    assert.equal(skippedRef.refreshed, false)

    // 2. Shell marker migration & idempotency across ~/.zshrc and Linux ~/.bashrc
    fs.writeFileSync(zshrcPath, 'export PATH="$HOME/bin:$PATH"\n', 'utf8')
    fs.writeFileSync(bashrcPath, 'export EDITOR=vim\n', 'utf8')
    ensureZshrcCloudCodeUrl(50110, { zshrcPath })
    ensureShellCloudCodeUrl(50112, { shellFiles: [zshrcPath, bashrcPath] })
    const zshContent = fs.readFileSync(zshrcPath, 'utf8')
    const bashContent = fs.readFileSync(bashrcPath, 'utf8')
    assert.ok(zshContent.includes(SHELL_MARKER_START))
    assert.ok(zshContent.includes(SHELL_MARKER_END))
    assert.equal(zshContent.includes('# >>> agy-supplier-models hybrid gateway >>>'), false)
    assert.equal(zshContent.match(/export CLOUD_CODE_URL=/g)?.length, 1)
    assert.equal(bashContent.match(/export CLOUD_CODE_URL=http:\/\/127\.0\.0\.1:50112/g)?.length, 1)
    const shellSt = getShellCloudCodeStatus({ shellFiles: [zshrcPath, bashrcPath], expectedPort: 50112 })
    assert.equal(shellSt.configured, true)
    assert.equal(shellSt.managed, true)
    assert.equal(shellSt.matchesPort, true)
    removeShellCloudCodeUrl({ shellFiles: [zshrcPath, bashrcPath] })
    assert.equal(getShellCloudCodeStatus({ shellFiles: [zshrcPath, bashrcPath] }).configured, false)

    // 3. Linux systemd unit generation
    const unit = generateSystemdUnit({ port: 50110, nodePath: '/usr/bin/node', scriptPath: '/opt/hybrid_daemon.mjs', logPath: '/tmp/h.log', home: '/home/dev' })
    assert.ok(unit.includes('ExecStart="/usr/bin/node" "/opt/hybrid_daemon.mjs" run --port 50110'))
    assert.ok(unit.includes('Restart=always'))
    assert.ok(unit.includes('WantedBy=default.target'))

    // 4. ensureBackgroundDaemonInstalled falls back to detached when OS service fails
    let detachedCalled = 0
    let probeChecks = 0
    const ensured = await ensureBackgroundDaemonInstalled({
      port: 50110,
      platform: 'linux',
      probeImpl: async () => (++probeChecks >= 2 ? { alive: true, status: { running: true } } : { alive: false, status: null }),
      installSystemdImpl: async () => ({ ok: false, error: 'no systemd bus' }),
      spawnDetachedImpl: async () => { detachedCalled++; return { ok: true, pid: 99999 } },
      waitMs: 500,
    })
    assert.equal(ensured.ok, true)
    assert.equal(ensured.mode, 'detached')
    assert.equal(detachedCalled, 1)

    // 5. autoBootstrapHybrid executes all 3 steps when enabled & autoBootstrap !== false
    let daemonCalls = 0
    let shellCalls = 0
    calls.length = 0
    const bootRes = await autoBootstrapHybrid({
      hybridConfig: { enabled: true, autoBootstrap: true, port: 50110 },
      configPath: cfgPath,
      lsAddress: '127.0.0.1:41234',
      csrfToken: 'csrf-tok-xyz',
      fetchImpl: mockFetch,
      probeImpl: async () => ({ alive: false, status: null }),
      ensureDaemonImpl: async () => { daemonCalls++; return { ok: true, daemonInstalled: true, daemonStarted: true, mode: 'launchd', notes: ['launchd_ok'] } },
      ensureShellImpl: async () => { shellCalls++; return { ok: true, updated: true } },
    })
    assert.equal(bootRes.ok, true)
    assert.equal(bootRes.skipped, false)
    assert.equal(bootRes.daemonInstalled, true)
    assert.equal(bootRes.daemonStarted, true)
    assert.equal(bootRes.shellConfigured, true)
    assert.equal(bootRes.liveActivated, true)
    assert.equal(bootRes.fallbackInProcess, false)
    assert.equal(daemonCalls, 1)
    assert.equal(shellCalls, 1)
    assert.equal(calls.length, 2)

    // 6. autoBootstrapHybrid respects autoBootstrap: false (persisted in hybrid-config.json)
    writeHybridAutoBootstrap(false, cfgPath)
    assert.equal(readHybridAutoBootstrap(cfgPath), false)
    const skippedBoot = await autoBootstrapHybrid({
      hybridConfig: { enabled: true, port: 50110 },
      configPath: cfgPath,
      lsAddress: '127.0.0.1:41234',
      csrfToken: 'csrf-tok-xyz',
      fetchImpl: mockFetch,
      ensureDaemonImpl: async () => { throw new Error('should not run when autoBootstrap is false') },
      ensureShellImpl: async () => { throw new Error('should not run when autoBootstrap is false') },
    })
    assert.equal(skippedBoot.ok, true)
    assert.equal(skippedBoot.skipped, true)
    assert.equal(skippedBoot.reason, 'auto_bootstrap_disabled')

    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('injects ELECTRON_RUN_AS_NODE=1 for Electron Helper binaries and avoids exit status 13 on top-level await', async () => {
    const helperBin = '/Applications/Antigravity.app/Contents/Frameworks/Antigravity Helper.app/Contents/MacOS/Antigravity Helper'
    const helperPlist = generateLaunchAgentPlist({ port: 50110, nodePath: helperBin, scriptPath: '/app/hybrid_daemon.mjs' })
    assert.ok(helperPlist.includes('<key>ELECTRON_RUN_AS_NODE</key>'))
    assert.ok(helperPlist.includes('<string>1</string>'))

    const nodePlist = generateLaunchAgentPlist({ port: 50110, nodePath: '/usr/local/bin/node', scriptPath: '/app/hybrid_daemon.mjs' })
    assert.equal(nodePlist.includes('ELECTRON_RUN_AS_NODE'), false)

    const helperUnit = generateSystemdUnit({ port: 50110, nodePath: '/opt/Antigravity/antigravity', scriptPath: '/opt/hybrid_daemon.mjs', logPath: '/tmp/h.log', home: '/home/dev' })
    assert.ok(helperUnit.includes('Environment=ELECTRON_RUN_AS_NODE=1'))

    // Prefer standalone node >= 20 from PATH over Electron Helper for persistent daemons
    const resolvedStandalone = resolveDaemonNodePath({
      nodePath: helperBin,
      env: { PATH: '/old/bin:/good/bin' },
      platform: 'darwin',
      existsSyncImpl: p => p === '/old/bin/node' || p === '/good/bin/node',
      execFileSyncImpl: bin => (bin === '/old/bin/node' ? 'v18.20.5\n' : 'v22.22.2\n'),
    })
    assert.equal(resolvedStandalone, '/good/bin/node')

    // Fall back to Electron Helper when no standalone node >= 20 exists in PATH
    const resolvedFallback = resolveDaemonNodePath({
      nodePath: helperBin,
      env: { PATH: '/old/bin' },
      platform: 'darwin',
      existsSyncImpl: p => p === '/old/bin/node',
      execFileSyncImpl: () => 'v18.20.5\n',
    })
    assert.equal(resolvedFallback, helperBin)

    // Regression: top-level await over waitForHybridAlive must not drain the event loop and exit with code 13
    const daemonUrl = new URL('../hybrid_daemon.mjs', import.meta.url).href
    const stdout = execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      `import { ensureBackgroundDaemonInstalled } from ${JSON.stringify(daemonUrl)};
let checks = 0;
const res = await ensureBackgroundDaemonInstalled({
  port: 50110,
  platform: 'darwin',
  probeImpl: async () => (++checks >= 3 ? { alive: true, status: { running: true } } : { alive: false, status: null }),
  installLaunchAgentImpl: async () => ({ ok: true }),
  waitMs: 1000,
});
console.log(JSON.stringify({ ok: res.ok, mode: res.mode, checks }));`,
    ], { encoding: 'utf8', timeout: 5000 })
    const parsed = JSON.parse(stdout.trim())
    assert.equal(parsed.ok, true)
    assert.equal(parsed.mode, 'launchd')
    assert.equal(parsed.checks, 3)

    // Regression: refreshModels re-applies SetCloudCodeURL via activateNativeCloudCodeUrl when available
    let activateCalls = 0
    let fallbackRefreshCalls = 0
    const controller = createHybridController({
      loadDeps: async () => ({
        serverMod: {
          DEFAULT_HYBRID_PORT: 50110,
          loadHybridConfig: () => ({ enabled: true, port: 50110, host: '127.0.0.1' }),
        },
        daemonMod: {
          readHybridAutoBootstrap: () => true,
          probeHybridServer: async () => ({ alive: true, status: { running: true, port: 50110 } }),
          activateNativeCloudCodeUrl: async port => {
            activateCalls++
            assert.equal(port, 50110)
            return { ok: true, refreshed: true, status: 200 }
          },
          triggerNativeModelRefresh: async () => {
            fallbackRefreshCalls++
            return { ok: true, method: 'ls-api', refreshed: true, status: 200 }
          },
        },
      }),
      fetchImpl: async () => ({ ok: true, status: 200, async json() { return { ok: true } } }),
      configWatchDir: '',
      log: () => {},
    })
    const refreshed = await controller.refreshModels()
    assert.equal(refreshed.ok, true)
    assert.equal(refreshed.nativeRefresh.refreshed, true)
    assert.equal(activateCalls, 1)
    assert.equal(fallbackRefreshCalls, 0)
  })

  it('surfaces in-process startError (EACCES/EADDRINUSE) and clears it once started cleanly', async () => {
    let configState = {
      enabled: true,
      autoBootstrap: true,
      port: 50110,
      host: '127.0.0.1',
      upstreamUrl: 'http://127.0.0.1:50100',
    }
    let startErrorToThrow = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    let inProcessStarts = 0

    const fakeDeps = {
      serverMod: {
        DEFAULT_HYBRID_PORT: 50110,
        loadHybridConfig: () => ({ ...configState }),
        saveHybridConfig: patch => {
          configState = { ...configState, ...patch }
          return { ...configState }
        },
        createCcpaHybridServer: ({ port }) => ({
          port,
          async start() {
            inProcessStarts++
            if (startErrorToThrow) throw startErrorToThrow
          },
          async stop() {},
          reloadCatalog() {},
          getStatus() {
            return { running: true, port, upstreamUrl: configState.upstreamUrl, slotCount: 1 }
          },
        }),
      },
      daemonMod: {
        probeHybridServer: async () => ({ alive: false, status: null }),
        getLaunchdStatus: () => ({ supported: true, installed: false, loaded: false, plistPath: '/tmp/test.plist' }),
      },
    }

    const controller = createHybridController({
      loadDeps: async () => fakeDeps,
      fetchImpl: async () => ({ ok: true, status: 200, async json() { return { ok: true } } }),
      configWatchDir: '',
      log: () => {},
    })

    // 1. EACCES during in-process start surfaces in status.startError
    const booted = await controller.boot()
    assert.equal(booted.running, false)
    assert.equal(booted.mode, 'stopped')
    assert.match(booted.startError, /^EACCES:/)
    assert.equal(inProcessStarts, 1)

    // 2. EADDRINUSE (no daemon responding) surfaces EADDRINUSE
    startErrorToThrow = Object.assign(new Error('address already in use'), { code: 'EADDRINUSE' })
    const addrInUse = await controller.updateConfig({})
    assert.equal(addrInUse.running, false)
    assert.equal(addrInUse.mode, 'stopped')
    assert.match(addrInUse.startError, /^EADDRINUSE:/)

    // 3. Clean start clears startError and enters in-process mode
    startErrorToThrow = null
    const recovered = await controller.updateConfig({})
    assert.equal(recovered.running, true)
    assert.equal(recovered.mode, 'in-process')
    assert.equal(recovered.startError, '')

    await controller.stop()
  })

  it('restarts installed daemon via ensureBackgroundDaemonInstalled on port change and refreshes lastBootstrap', async () => {
    let configState = {
      enabled: true,
      autoBootstrap: true,
      port: 50110,
      host: '127.0.0.1',
      upstreamUrl: 'http://127.0.0.1:50100',
    }
    let daemonAlive = true
    const ensureDaemonPorts = []
    const installLaunchPorts = []
    const uninstallCalls = []

    const fakeDeps = {
      serverMod: {
        DEFAULT_HYBRID_PORT: 50110,
        loadHybridConfig: () => ({ ...configState }),
        saveHybridConfig: patch => {
          configState = { ...configState, ...patch }
          return { ...configState }
        },
        createCcpaHybridServer: ({ port }) => ({
          port,
          async start() { throw new Error('in-process server must not collide with installed daemon') },
          async stop() {},
          getStatus() { return { running: true, port, slotCount: 1 } },
        }),
      },
      daemonMod: {
        probeHybridServer: async port => daemonAlive
          ? { alive: true, status: { running: true, port, slotCount: 2 } }
          : { alive: false, status: null },
        autoBootstrapHybrid: async () => ({
          ok: true,
          skipped: false,
          port: configState.port,
          daemonInstalled: true,
          daemonStarted: true,
          daemonMode: 'launchd',
          shellConfigured: false,
          liveActivated: false,
          fallbackInProcess: false,
          notes: ['launchd_installed_and_started'],
        }),
        getBackgroundDaemonStatus: () => ({ kind: 'launchd', supported: true, installed: daemonAlive, loaded: daemonAlive }),
        ensureBackgroundDaemonInstalled: async ({ port } = {}) => {
          ensureDaemonPorts.push(port)
          daemonAlive = true
          return { ok: true, mode: 'launchd', port }
        },
        installLaunchAgent: async ({ port } = {}) => {
          installLaunchPorts.push(port)
          daemonAlive = true
          return { ok: true, port }
        },
        uninstallBackgroundDaemon: async () => {
          uninstallCalls.push(true)
          daemonAlive = false
          return { ok: true }
        },
        ensureShellCloudCodeUrl: async port => ({ ok: true, port }),
        activateNativeCloudCodeUrl: async port => ({ ok: true, port }),
      },
    }

    const controller = createHybridController({
      loadDeps: async () => fakeDeps,
      fetchImpl: async () => ({ ok: true, status: 200, async json() { return { ok: true } } }),
      configWatchDir: '',
      log: () => {},
    })

    const booted = await controller.boot()
    assert.equal(booted.running, true)
    assert.equal(booted.mode, 'daemon')
    assert.equal(booted.bootstrap.liveActivated, false)

    // Port change on an installed daemon delegates to ensureBackgroundDaemonInstalled({ port: newPort })
    // (avoiding direct installLaunchAgent startup race on macOS) and refreshes lastBootstrap
    const daemonPortChange = await controller.updateConfig({ port: 38120 })
    assert.equal(daemonPortChange.ok, true)
    assert.equal(daemonPortChange.port, 38120)
    assert.equal(daemonPortChange.running, true)
    assert.equal(daemonPortChange.mode, 'daemon')
    assert.deepEqual(ensureDaemonPorts, [38120])
    assert.deepEqual(installLaunchPorts, [])
    if (process.platform !== 'darwin') {
      assert.equal(uninstallCalls.length, 1)
    }
    assert.equal(daemonPortChange.bootstrap.shellConfigured, true)
    assert.equal(daemonPortChange.bootstrap.liveActivated, true)
    assert.deepEqual(daemonPortChange.bootstrap.notes, ['launchd_installed_and_started'])

    await controller.stop()
  })

  it('normalizes swarmRoleClassifier patches, renders Smart Role Classifier UI in ZH/EN/VI, covers full NATIVE_SWARM_MODELS, and wires routing-log / classify endpoints', async () => {
    // 1. pickHybridConfigPatch normalizes and clamps swarmRoleClassifier
    assert.deepEqual(
      pickHybridConfigPatch({
        swarmRoleClassifier: {
          enabled: false,
          model: '  soul::deepseek-v4.1-flash-1214  ',
          timeoutMs: 500,
          overrideExplicitModel: true,
          ignoredField: 'x',
        },
      }),
      {
        swarmRoleClassifier: {
          enabled: false,
          model: 'soul::deepseek-v4.1-flash-1214',
          timeoutMs: 1000,
          overrideExplicitModel: true,
        },
      },
    )
    assert.deepEqual(
      pickHybridConfigPatch({ swarmRoleClassifier: { timeoutMs: 99999 } }),
      { swarmRoleClassifier: { timeoutMs: 8000 } },
    )
    assert.deepEqual(
      pickHybridConfigPatch({ swarmRoleClassifier: { timeoutMs: '3200', model: '   ' } }),
      { swarmRoleClassifier: { timeoutMs: 3200, model: '' } },
    )
    assert.deepEqual(pickHybridConfigPatch({ swarmRoleClassifier: { timeoutMs: 'not-a-number', enabled: 'yes' } }), {})
    assert.deepEqual(pickHybridConfigPatch({ swarmRoleClassifier: [] }), {})

    // 2. Smart Role Classifier UI controls rendered in ZH / EN / VI with zero innerHTML / <select>
    assert.equal(SIDE_PANEL_HTML.includes('.innerHTML'), false)
    assert.equal(SIDE_PANEL_HTML.includes('<select'), false)
    for (const marker of [
      'swarmRoleClassifier',
      'swarmClassifierBox',
      '启用第三方模型语义评估',
      '拦截并覆写已指定的模型',
      '评估用模型',
      '自动选择（最快健康第三方模型）',
      '最近路由记录',
      '/api/hybrid/routing-log',
    ]) {
      assert.ok(SIDE_PANEL_HTML.includes(marker), `Missing zh marker: ${marker}`)
    }

    const enHtml = renderSidePanel('en')
    for (const marker of [
      'Smart Role Classifier',
      'Enable Third-Party Model Semantic Classifier',
      'Intercept & Override Explicit Model',
      'Classifier Model',
      'Auto (fastest healthy third-party model)',
      'Recent Routing Log',
      'No routing history yet',
    ]) {
      assert.ok(enHtml.includes(marker), `Missing en marker: ${marker}`)
    }

    const viHtml = renderSidePanel('vi')
    for (const marker of [
      'Phân loại vai trò thông minh',
      'Bật phân loại ngữ nghĩa bằng mô hình bên thứ ba',
      'Chặn và ghi đè mô hình đã chỉ định',
      'Mô hình phân loại',
      'Tự động (mô hình bên thứ ba khỏe nhanh nhất)',
      'Nhật ký định tuyến gần đây',
      'Chưa có lịch sử định tuyến',
    ]) {
      assert.ok(viHtml.includes(marker), `Missing vi marker: ${marker}`)
    }

    // 3. Full NATIVE_SWARM_MODELS coverage
    for (const nativeId of [
      'gemini-4-neon-low',
      'gemini-4-neon-medium',
      'gemini-4-neon-high',
      'gemini-4-neon-xhigh',
      'gemini-4-carbon-low',
      'gemini-4-carbon-medium',
      'gemini-4-carbon-high',
      'gemini-4-hydrogen-low',
      'gemini-4-hydrogen-medium',
      'gemini-4-hydrogen-high',
      'gemini-4-hydrogen-xhigh',
      'gemini-helium-low',
      'gemini-helium-medium',
      'gemini-helium-high',
      'gemini-helium-xhigh',
      'claude-opus-5-5-low',
      'claude-opus-5-5-medium',
      'claude-opus-5-5-high',
      'claude-sonnet-5-5-low',
      'claude-sonnet-5-5-medium',
      'claude-sonnet-5-5-high',
    ]) {
      assert.ok(SIDE_PANEL_HTML.includes(nativeId), `Missing native swarm model: ${nativeId}`)
    }

    // 4. readHybridRoutingLog and runRoleClassifyPreview behave cleanly with and without classifier module
    const emptyLog = await readHybridRoutingLog({ loadClassifierMod: async () => null })
    assert.deepEqual(emptyLog, { ok: true, entries: [] })

    const missingClassify = await runRoleClassifyPreview({ name: 'reviewer', brief: 'Check code' }, {
      loadClassifierMod: async () => null,
    })
    assert.equal(missingClassify.ok, false)
    assert.equal(missingClassify.error, 'classifier_unavailable')

    let seenCall = null
    const preview = await runRoleClassifyPreview(
      { name: 'qa-reviewer', brief: 'Audit PR diff for regressions' },
      {
        providers: [{ id: 'p1', name: 'P1', models: ['glm-5.3'] }],
        getHybridConfig: async () => ({
          defaultSwarmWorkerModel: 'p1::glm-5.3',
          swarmRoleModels: { verifier: 'p1::kimi-k3.1-pro', researcher: '__follow_main__' },
          swarmRoleClassifier: { enabled: true, model: 'p1::glm-5.3', timeoutMs: 3500, overrideExplicitModel: false },
        }),
        loadClassifierMod: async () => ({
          classifySwarmRole: async args => {
            seenCall = args
            return { role: 'verifier', method: 'llm', reason: 'code audit brief', classifierModel: 'p1::glm-5.3', latencyMs: 142 }
          },
        }),
      },
    )
    assert.equal(preview.ok, true)
    assert.equal(preview.role, 'verifier')
    assert.equal(preview.method, 'llm')
    assert.equal(preview.reason, 'code audit brief')
    assert.equal(preview.classifierModel, 'p1::glm-5.3')
    assert.equal(preview.latencyMs, 142)
    assert.equal(preview.targetModel, 'p1::kimi-k3.1-pro')
    assert.equal(seenCall.bypassCache, true)
    assert.equal(seenCall.classifierConfig.timeoutMs, 3500)
    assert.equal(seenCall.routing.defaultWorker, 'p1::glm-5.3')
    assert.equal(seenCall.routing.roles.verifier, 'p1::kimi-k3.1-pro')

    // 5. Controller updateConfig persists swarmRoleClassifier and normalizes defaults
    let configState = {
      enabled: true,
      autoBootstrap: false,
      port: 50110,
      host: '127.0.0.1',
      upstreamUrl: 'http://127.0.0.1:50100',
    }
    const savedPatches = []
    const controller = createHybridController({
      loadDeps: async () => ({
        serverMod: {
          DEFAULT_HYBRID_PORT: 50110,
          loadHybridConfig: () => ({ ...configState }),
          saveHybridConfig: patch => {
            savedPatches.push(patch)
            configState = {
              ...configState,
              ...patch,
              ...(patch.swarmRoleClassifier
                ? { swarmRoleClassifier: { ...(configState.swarmRoleClassifier || {}), ...patch.swarmRoleClassifier } }
                : {}),
            }
            return { ...configState }
          },
        },
        daemonMod: {
          probeHybridServer: async () => ({ alive: true, status: { running: true, port: 50110, slotCount: 1 } }),
        },
      }),
      fetchImpl: async () => ({ ok: true, status: 200, async json() { return { ok: true } } }),
      configWatchDir: '',
      log: () => {},
    })
    const upd = await controller.updateConfig({
      swarmRoleClassifier: { enabled: false, model: ' p1::glm-5.3 ', timeoutMs: 12000, overrideExplicitModel: true },
    })
    assert.equal(upd.ok, true)
    assert.deepEqual(upd.hybridConfig.swarmRoleClassifier, {
      enabled: false,
      model: 'p1::glm-5.3',
      timeoutMs: 8000,
      overrideExplicitModel: true,
    })
    assert.deepEqual(savedPatches[0].swarmRoleClassifier, {
      enabled: false,
      model: 'p1::glm-5.3',
      timeoutMs: 8000,
      overrideExplicitModel: true,
    })
    await controller.stop()
  })

  it('normalizes swarmRoleEffort and swarmQuotaFallback patches, previews 2D routing decisions, and renders controls in ZH/EN/VI', async () => {
    // 1. pickHybridConfigPatch normalizes & clamps swarmRoleEffort
    assert.deepEqual(
      pickHybridConfigPatch({
        swarmRoleEffort: {
          worker: { mode: 'auto', minEffort: ' HIGH ', maxEffort: 'low' },
          verifier: { mode: 'invalid', minEffort: 'unknown', maxEffort: 'xhigh' },
          monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
          unknownRole: { mode: 'auto', minEffort: 'low', maxEffort: 'high' },
        },
      }),
      {
        swarmRoleEffort: {
          worker: { minEffort: 'high', maxEffort: 'high', mode: 'auto' },
          verifier: { minEffort: '', maxEffort: 'xhigh' },
          monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
        },
      },
    )
    assert.deepEqual(pickHybridConfigPatch({ swarmRoleEffort: [] }), {})

    // 2. pickHybridConfigPatch normalizes & clamps swarmQuotaFallback
    assert.deepEqual(
      pickHybridConfigPatch({
        swarmQuotaFallback: {
          enabled: false,
          threshold: 1.5,
          fallbackModel: '  p1::deepseek-v4.1-flash-1214  ',
          respectRoleEffort: false,
          extra: 'ignored',
        },
      }),
      {
        swarmQuotaFallback: {
          enabled: false,
          threshold: 0.95,
          fallbackModel: 'p1::deepseek-v4.1-flash-1214',
          respectRoleEffort: false,
        },
      },
    )
    assert.deepEqual(
      pickHybridConfigPatch({ swarmQuotaFallback: { threshold: -0.2 } }),
      { swarmQuotaFallback: { threshold: 0 } },
    )
    assert.deepEqual(
      pickHybridConfigPatch({ swarmQuotaFallback: { threshold: '0.3', fallbackModel: '   ' } }),
      { swarmQuotaFallback: { threshold: 0.3, fallbackModel: '' } },
    )
    assert.deepEqual(
      pickHybridConfigPatch({ swarmQuotaFallback: { threshold: 'bad', enabled: 'yes' } }),
      {},
    )
    assert.deepEqual(pickHybridConfigPatch({ swarmQuotaFallback: null }), {})

    // 3. Controller readConfig/updateConfig deep-merges partial swarmRoleEffort and swarmQuotaFallback
    let configState = {
      enabled: true,
      autoBootstrap: false,
      port: 50110,
      host: '127.0.0.1',
      upstreamUrl: 'http://127.0.0.1:50100',
    }
    const savedPatches = []
    const controller = createHybridController({
      loadDeps: async () => ({
        serverMod: {
          DEFAULT_HYBRID_PORT: 50110,
          loadHybridConfig: () => ({ ...configState }),
          saveHybridConfig: patch => {
            savedPatches.push(patch)
            configState = { ...configState, ...patch }
            return { ...configState }
          },
        },
        daemonMod: {
          probeHybridServer: async () => ({ alive: true, status: { running: true, port: 50110, slotCount: 1 } }),
        },
      }),
      fetchImpl: async () => ({ ok: true, status: 200, async json() { return { ok: true } } }),
      configWatchDir: '',
      log: () => {},
    })

    const initial = await controller.getConfig()
    assert.deepEqual(initial.swarmRoleEffort, {
      worker: { mode: 'auto', minEffort: '', maxEffort: '' },
      verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
      researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
      monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
      narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
    })
    assert.deepEqual(initial.swarmQuotaFallback, {
      enabled: true,
      softThreshold: 0.35,
      softAction: 'downshift_effort',
      hardEnabled: true,
      threshold: 0.2,
      fallbackModel: '',
      fallbackChain: [],
      respectRoleEffort: true,
      roleFallbacks: {},
    })

    const afterEffort = await controller.updateConfig({
      swarmRoleEffort: { worker: { minEffort: 'low', maxEffort: 'high' } },
      swarmQuotaFallback: { threshold: 0.3, fallbackModel: ' p1::glm-5.3 ' },
    })
    assert.equal(afterEffort.ok, true)
    assert.deepEqual(afterEffort.hybridConfig.swarmRoleEffort.worker, { mode: 'auto', minEffort: 'low', maxEffort: 'high' })
    assert.deepEqual(afterEffort.hybridConfig.swarmRoleEffort.verifier, { mode: 'auto', minEffort: '', maxEffort: '' })
    assert.deepEqual(afterEffort.hybridConfig.swarmRoleEffort.monitor, { mode: 'fixed', minEffort: '', maxEffort: '' })
    assert.deepEqual(afterEffort.hybridConfig.swarmQuotaFallback, {
      enabled: true,
      softThreshold: 0.35,
      softAction: 'downshift_effort',
      hardEnabled: true,
      threshold: 0.3,
      fallbackModel: 'p1::glm-5.3',
      fallbackChain: [],
      respectRoleEffort: true,
      roleFallbacks: {},
    })

    // Partial update raising minEffort above existing maxEffort clamps maxEffort >= minEffort
    const afterClamp = await controller.updateConfig({
      swarmRoleEffort: { worker: { minEffort: 'xhigh' } },
    })
    assert.deepEqual(afterClamp.hybridConfig.swarmRoleEffort.worker, { mode: 'auto', minEffort: 'xhigh', maxEffort: 'xhigh' })
    await controller.stop()

    // 4. runRoleClassifyPreview uses resolveSwarmRouteDecision when exported
    let decisionArgs = null
    const preview2d = await runRoleClassifyPreview(
      { name: 'diff-checker', brief: 'Review minor typo fix', explicitModel: 'gemini-4-neon-high' },
      {
        providers: [{ id: 'p1', name: 'P1', models: ['deepseek-v4.1-flash-1214'] }],
        getHybridConfig: async () => ({
          defaultSwarmWorkerModel: 'gemini-4-neon-high',
          swarmRoleModels: { verifier: 'gemini-4-neon-high' },
          swarmRoleEffort: { verifier: { mode: 'auto', minEffort: 'low', maxEffort: 'high' } },
          swarmQuotaFallback: { enabled: true, threshold: 0.2, fallbackModel: '', respectRoleEffort: true },
          swarmRoleClassifier: { enabled: true, model: '', timeoutMs: 4500, overrideExplicitModel: false },
        }),
        loadClassifierMod: async () => ({
          resolveSwarmRouteDecision: async args => {
            decisionArgs = args
            return {
              role: 'verifier',
              complexity: 'low',
              snappedEffort: 'low',
              quotaFallback: true,
              originalModel: 'gemini-4-neon-high',
              quotaRemaining: 0.12,
              method: 'llm',
              reason: 'simple diff check',
              classifierModel: 'p1::deepseek-v4.1-flash-1214',
              latencyMs: 310,
              rawTargetModel: 'gemini-4-neon-high',
              resolvedModel: 'deepseek-v4.1-flash-1214-low',
              overwritten: false,
            }
          },
        }),
      },
    )
    assert.equal(preview2d.ok, true)
    assert.equal(preview2d.role, 'verifier')
    assert.equal(preview2d.complexity, 'low')
    assert.equal(preview2d.snappedEffort, 'low')
    assert.equal(preview2d.quotaFallback, true)
    assert.equal(preview2d.originalModel, 'gemini-4-neon-high')
    assert.equal(preview2d.quotaRemaining, 0.12)
    assert.equal(preview2d.targetModel, 'deepseek-v4.1-flash-1214-low')
    assert.equal(decisionArgs.bypassCache, true)
    assert.equal(decisionArgs.explicitModel, 'gemini-4-neon-high')
    assert.deepEqual(decisionArgs.routing.roleEffort.verifier, { mode: 'auto', minEffort: 'low', maxEffort: 'high' })
    assert.equal(decisionArgs.routing.quotaFallback.threshold, 0.2)

    // 5. renderSidePanel renders effort mode/bounds, quota fallback, and routing-log badges in ZH/EN/VI with zero .innerHTML / <select>
    for (const [lang, markers] of [
      ['zh-CN', [
        'swarmQuotaFallbackBox',
        'swarmRoleEffort',
        'swarmQuotaFallback',
        'swarmQuotaFallbackModel',
        'dataset.effortMode',
        'dataset.quotaThreshold',
        'dataset.softThreshold',
        'dataset.softAction',
        '自动',
        '固定',
        '下限',
        '上限',
        '不限',
        '自动档',
        '配额感知联动与自动兜底',
        '软阈值（提前降档/降配）',
        '硬阈值（切换兜底模型）',
        '第三方兜底模型',
        '兜底模型沿用角色自动思考档位',
        '当前低配额原生模型：{0}',
        '配额兜底',
        '配额降档',
        '配额降配',
        '原定 {0} 剩余 {1}%',
      ]],
      ['en', [
        'Auto',
        'Fixed',
        'Min',
        'Max',
        'Any',
        'Auto effort',
        'Quota-Aware Linkage & Auto-Fallback',
        'Soft Threshold (pre-fallback)',
        'Hard Threshold (fallback)',
        'Third-Party Fallback Model',
        'Keep Role Auto-Effort on Fallback',
        'Low-quota native models: {0}',
        'Quota Fallback',
        'Quota Effort↓',
        'Quota Model↓',
        'Original {0} at {1}% quota',
      ]],
      ['vi', [
        'Tự động',
        'Cố định',
        'Tối thiểu',
        'Tối đa',
        'Không giới hạn',
        'Tự động mức',
        'Liên kết hạn mức & Tự dự phòng',
        'Ngưỡng mềm (giảm trước)',
        'Ngưỡng cứng (dự phòng)',
        'Mô hình dự phòng bên thứ ba',
        'Giữ mức suy luận tự động của vai trò khi dự phòng',
        'Mô hình gốc hạn mức thấp: {0}',
        'Dự phòng hạn mức',
        'Hạ mức HM',
        'Hạ model HM',
        'Gốc {0} còn {1}% hạn mức',
      ]],
    ]) {
      const html = renderSidePanel(lang)
      assert.equal(html.includes('.innerHTML'), false, `${lang} must not use .innerHTML`)
      assert.equal(html.includes('<select'), false, `${lang} must not use <select>`)
      for (const marker of markers) {
        assert.ok(html.includes(marker), `Missing ${lang} marker: ${marker}`)
      }
    }

    // 6. Execute renderHybrid() in a minimal DOM sandbox to catch runtime typos in effort, quota fallback, and routing-log rendering
    const { createContext, runInContext } = await import('node:vm')
    const zhHtml = renderSidePanel('zh-CN')
    const script = /<script>\n([\s\S]*?)\n<\/script>/.exec(zhHtml)[1].split(/\ntick\(/)[0]
    const nodes = new Map()
    const makeNode = (tag = 'div') => ({
      tag,
      className: '',
      textContent: '',
      title: '',
      type: '',
      style: {},
      hidden: false,
      disabled: false,
      dataset: {},
      children: [],
      attrs: {},
      setAttribute(k, v) { this.attrs[k] = v },
      append(...cs) { this.children.push(...cs) },
      appendChild(c) { this.children.push(c) },
      replaceChildren(...cs) { this.children = [...cs] },
      addEventListener() {},
      querySelector() { return null },
    })
    const doc = {
      documentElement: {},
      createElement: tag => makeNode(tag),
      createTextNode: text => ({ textContent: String(text) }),
      querySelector: sel => {
        if (!nodes.has(sel)) nodes.set(sel, makeNode())
        return nodes.get(sel)
      },
      getElementById: id => doc.querySelector('#' + id),
    }
    const ctx = createContext({
      document: doc,
      window: {},
      navigator: { language: 'zh-CN' },
      localStorage: { getItem: () => null },
      location: { search: '' },
      URLSearchParams,
      URL,
      fetch: async () => ({ ok: true, async json() { return {} } }),
    })
    runInContext(script, ctx)
    const collectText = node => {
      if (!node) return ''
      const own = typeof node.textContent === 'string' ? node.textContent : ''
      const kids = Array.isArray(node.children) ? node.children.map(collectText).join(' ') : ''
      return (own + ' ' + kids).trim()
    }
    const collectTitles = node => {
      if (!node) return []
      const arr = node.title ? [node.title] : []
      if (Array.isArray(node.children)) {
        for (const c of node.children) arr.push(...collectTitles(c))
      }
      return arr
    }
    runInContext(`
      openRoutingLog = true;
      routingLogEntries = [{
        workerName: 'diff-checker',
        role: 'verifier',
        complexity: 'low',
        snappedEffort: 'low',
        quotaFallback: true,
        originalModel: 'gemini-4-neon-high',
        quotaRemaining: 0.12,
        method: 'llm',
        resolvedModel: 'deepseek-v4.1-flash-1214-low',
        latencyMs: 245,
        reason: 'small diff check',
      }];
      renderHybrid({
        running: true,
        mode: 'daemon',
        port: 50110,
        hybridConfig: {
          enabled: true,
          autoBootstrap: true,
          defaultSwarmWorkerModel: 'deepseek-v4.1-flash-1214-high',
          swarmRoleModels: { verifier: 'gemini-4-neon-high', researcher: '', monitor: 'gemini-4-hydrogen-low', narrator: '' },
          swarmRoleEffort: {
            worker: { mode: 'auto', minEffort: 'low', maxEffort: 'high' },
            verifier: { mode: 'auto', minEffort: 'medium', maxEffort: 'xhigh' },
            researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
            monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
            narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
          },
          swarmQuotaFallback: { enabled: true, threshold: 0.2, fallbackModel: '', respectRoleEffort: true },
        },
        gatewayStatus: {
          slotCount: 1,
          entries: [{ modelId: 'deepseek-v4.1-flash-1214-low', providerId: 'p1', providerName: 'P1', model: 'deepseek-v4.1-flash-1214', effort: 'low' }],
          nativeQuota: {
            updatedAt: '2026-12-24T04:00:00Z',
            modelCount: 12,
            lowQuotaModels: [{ modelId: 'gemini-4-neon-xhigh', remainingFraction: 0.12, resetTime: '2026-12-26T21:53:09Z' }],
          },
        },
      }, [{ id: 'p1', name: 'P1', models: ['deepseek-v4.1-flash-1214'] }]);
    `, ctx)
    const renderedRolesText = collectText(nodes.get('#rolesList'))
    const renderedQuotaFbText = collectText(nodes.get('#swarmQuotaFallbackBox'))
    const renderedLogText = collectText(nodes.get('#routingLogBox'))
    const renderedLogTitles = collectTitles(nodes.get('#routingLogBox')).join(' | ')
    assert.ok(renderedRolesText.includes('自动 (Low–High)'), `Missing effort range badge in: ${renderedRolesText}`)
    assert.ok(renderedRolesText.includes('自动 (Medium–XHigh)'), `Missing verifier effort range badge in: ${renderedRolesText}`)
    assert.ok(renderedQuotaFbText.includes('gemini-4-neon-xhigh (12%)'), `Missing low-quota warning badge in: ${renderedQuotaFbText}`)
    assert.ok(renderedLogText.includes('路由记录'), `Missing clean routing log title in: ${renderedLogText}`)
    assert.ok(!renderedLogText.includes('最近路由记录'), `Legacy toggle title should be replaced: ${renderedLogText}`)
    assert.ok(!renderedLogText.includes('▾') && !renderedLogText.includes('▸'), `Legacy fold arrow should be removed: ${renderedLogText}`)
    assert.ok(renderedLogText.includes('verifier') && renderedLogText.includes('low'), `Missing role/complexity badges in: ${renderedLogText}`)
    assert.ok(renderedLogText.includes('配额兜底'), `Missing quota fallback badge in: ${renderedLogText}`)
    assert.ok(renderedLogText.includes('gemini-4-neon-high → deepseek-v4.1-flash-1214-low'), `Missing fallback route text in: ${renderedLogText}`)
    assert.ok(renderedLogTitles.includes('原定 gemini-4-neon-high 剩余 12%'), `Missing fallback tooltip in: ${renderedLogTitles}`)
  })

  it('supports swarmCustomRoles, swarmRoleEscalation, 2-stage swarmQuotaFallback, disk nativeQuota fallback, and 3-tab dashboard UI', async () => {
    // 1. pickHybridConfigPatch validates custom role slugs, reserved IDs, effort clamping, escalation, and 2-stage quota fallback
    const patched = pickHybridConfigPatch({
      swarmCustomRoles: [
        {
          id: 'architect',
          label: ' 架构师 ',
          description: ' 系统架构与技术方案设计 ',
          keywords: ['architect', 'design', 'architect', '架构'],
          model: ' gemini-4-neon-high ',
          effort: { mode: 'auto', minEffort: 'high', maxEffort: 'low' },
          escalation: { lowModel: 'deepseek-v4.1-flash-1214-low', highModel: '', maxModel: 'gemini-4-neon-xhigh' },
          fallbackModel: ' p1::glm-5.3 ',
        },
        { id: 'worker', label: 'Collision built-in' },
        { id: 'coordinator', label: 'Collision reserved' },
        { id: 'all', label: 'Collision all' },
        { id: 'Bad Slug!', label: 'Invalid slug' },
        { id: 'architect', label: 'Duplicate id' },
      ],
      swarmRoleEscalation: {
        worker: { lowModel: ' deepseek-v4.1-flash-1214-low ', maxModel: ' gemini-4-neon-xhigh ' },
        ignoredRole: { lowModel: 'x' },
      },
      swarmQuotaFallback: {
        enabled: true,
        softThreshold: 0.15,
        softAction: 'use_low_model',
        threshold: 0.25,
        fallbackChain: [' p1::glm-5.3 ', 'p2::kimi-k3', 'p1::glm-5.3', 'm3', 'm4', 'm5', 'm6', 'm7'],
      },
    })
    assert.equal(patched.swarmCustomRoles.length, 1)
    assert.deepEqual(patched.swarmCustomRoles[0], {
      id: 'architect',
      label: '架构师',
      description: '系统架构与技术方案设计',
      keywords: ['architect', 'design', '架构'],
      model: 'gemini-4-neon-high',
      effort: { mode: 'auto', minEffort: 'high', maxEffort: 'high' },
      escalation: { lowModel: 'deepseek-v4.1-flash-1214-low', highModel: '', maxModel: 'gemini-4-neon-xhigh' },
      fallbackModel: 'p1::glm-5.3',
    })
    assert.deepEqual(patched.swarmRoleEscalation, {
      worker: { lowModel: 'deepseek-v4.1-flash-1214-low', maxModel: 'gemini-4-neon-xhigh' },
    })
    assert.equal(patched.swarmQuotaFallback.softThreshold, 0.25)
    assert.equal(patched.swarmQuotaFallback.threshold, 0.25)
    assert.equal(patched.swarmQuotaFallback.softAction, 'use_low_model')
    assert.deepEqual(patched.swarmQuotaFallback.fallbackChain, ['p1::glm-5.3', 'p2::kimi-k3', 'm3', 'm4', 'm5', 'm6'])

    // softThreshold: 0 explicitly disables soft stage
    const softOff = pickHybridConfigPatch({ swarmQuotaFallback: { softThreshold: 0, threshold: 0.2 } })
    assert.equal(softOff.swarmQuotaFallback.softThreshold, 0)
    assert.equal(softOff.swarmQuotaFallback.threshold, 0.2)

    // 2. Controller deep-merges swarmRoleEscalation & preserves custom roles & clamps partial softThreshold
    let configState = { enabled: true, autoBootstrap: false, port: 50110, upstreamUrl: '' }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-disk-'))
    const futureReset = new Date(Date.now() + 2 * 3600_000).toISOString()
    const pastReset = new Date(Date.now() - 3600_000).toISOString()
    fs.writeFileSync(path.join(tmp, 'native-quota-cache.json'), JSON.stringify({
      updatedAt: new Date().toISOString(),
      groupedModels: {
        'gemini-4-neon': { displayName: 'Gemini Neon' },
      },
      models: {
        'gemini-4-neon-high': { displayName: 'Gemini Neon (High)', remainingFraction: 0.12, resetTime: futureReset, available: true, state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL' },
        'gemini-4-neon-low': { displayName: 'Gemini Neon (Low)', remainingFraction: 0.32, resetTime: futureReset, available: false, state: 'MODEL_AVAILABILITY_STATE_CONGESTED' },
        'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', remainingFraction: 0.05, resetTime: pastReset, available: true, state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL' },
        'supplier::p1::glm-5.3': { displayName: 'Ignored Supplier', remainingFraction: 0.01, resetTime: futureReset },
      },
      buckets: [
        { groupName: 'Pro', bucketId: 'b1', displayName: 'Weekly Pro', window: '7d', remainingFraction: 0.12, resetTime: futureReset, disabled: false },
      ],
    }, null, 2))

    const diskSummary = buildNativeQuotaSummaryFromDisk(tmp, { threshold: 0.2 })
    assert.equal(diskSummary.modelCount, 3)
    assert.equal(diskSummary.stale, false)
    assert.equal(diskSummary.byModelId['supplier::p1::glm-5.3'], undefined)
    assert.equal(diskSummary.byModelId['claude-opus-5-5-high'].resetPassed, true)
    assert.equal(diskSummary.byModelId['claude-opus-5-5-high'].remainingFraction, 1)
    assert.equal(diskSummary.models.length, 2)
    assert.equal(diskSummary.buckets.length, 1)
    const neonFam = diskSummary.models.find(m => m.baseModelId === 'gemini-4-neon')
    assert.equal(neonFam.displayName, 'Gemini Neon')
    assert.equal(neonFam.remainingFraction, 0.12)
    assert.equal(neonFam.state, 'MODEL_AVAILABILITY_STATE_CONGESTED')

    const controller = createHybridController({
      loadDeps: async () => ({
        serverMod: {
          DEFAULT_HYBRID_PORT: 50110,
          loadHybridConfig: () => ({ ...configState }),
          saveHybridConfig: patch => {
            configState = { ...configState, ...patch }
            return { ...configState }
          },
        },
        daemonMod: {
          probeHybridServer: async () => ({ alive: true, status: { running: true, port: 50110, slotCount: 1 } }),
        },
      }),
      fetchImpl: async () => ({ ok: true, status: 200, async json() { return { ok: true } } }),
      configWatchDir: tmp,
      log: () => {},
    })
    const st = await controller.getStatus()
    assert.equal(st.nativeQuota.modelCount, 3)
    assert.equal(st.nativeQuota.models.length, 2)
    assert.equal(st.nativeQuota.buckets.length, 1)

    await controller.updateConfig({ swarmRoleEscalation: { worker: { lowModel: 'deepseek-v4.1-flash-1214-low' } } })
    const updEsc = await controller.updateConfig({ swarmRoleEscalation: { worker: { maxModel: 'gemini-4-neon-xhigh' } } })
    assert.deepEqual(updEsc.hybridConfig.swarmRoleEscalation.worker, {
      lowModel: 'deepseek-v4.1-flash-1214-low',
      highModel: '',
      maxModel: 'gemini-4-neon-xhigh',
    })
    await controller.stop()
    fs.rmSync(tmp, { recursive: true, force: true })

    // 3. runRoleClassifyPreview passes customRoles & roleEscalation and surfaces escalation + quotaAction fields
    let seenArgs = null
    const sim = await runRoleClassifyPreview(
      { name: 'system-arch', brief: 'Design multi-module caching layer' },
      {
        providers: [],
        getHybridConfig: async () => ({
          defaultSwarmWorkerModel: 'deepseek-v4.1-flash-1214-high',
          swarmCustomRoles: [{
            id: 'architect',
            label: '架构师',
            description: '架构设计',
            keywords: ['arch'],
            model: 'gemini-4-neon-high',
            effort: { mode: 'auto', minEffort: 'medium', maxEffort: 'xhigh' },
            escalation: { lowModel: '', highModel: 'gemini-4-neon-xhigh', maxModel: '' },
            fallbackModel: '',
          }],
          swarmRoleEscalation: { worker: { lowModel: 'deepseek-v4.1-flash-1214-low', highModel: '', maxModel: '' } },
          swarmQuotaFallback: { enabled: true, softThreshold: 0.35, softAction: 'downshift_effort', threshold: 0.2, fallbackModel: '', fallbackChain: [], respectRoleEffort: true },
        }),
        loadClassifierMod: async () => ({
          resolveSwarmRouteDecision: async args => {
            seenArgs = args
            return {
              role: 'architect',
              roleLabel: '架构师',
              isCustomRole: true,
              complexity: 'high',
              escalated: 'up',
              escalationFrom: 'gemini-4-neon-high',
              snappedEffort: 'high',
              quotaAction: 'soft_effort_downshift',
              quotaFallback: false,
              quotaAdjusted: true,
              originalModel: 'gemini-4-neon-xhigh',
              quotaRemaining: 0.28,
              resolvedModel: 'gemini-4-neon-high',
              method: 'llm',
              latencyMs: 188,
              reason: 'architecture task',
            }
          },
        }),
      },
    )
    assert.equal(sim.ok, true)
    assert.equal(sim.role, 'architect')
    assert.equal(sim.roleLabel, '架构师')
    assert.equal(sim.isCustomRole, true)
    assert.equal(sim.escalated, 'up')
    assert.equal(sim.escalationFrom, 'gemini-4-neon-high')
    assert.equal(sim.quotaAction, 'soft_effort_downshift')
    assert.equal(sim.quotaAdjusted, true)
    assert.equal(sim.quotaFallback, false)
    assert.equal(sim.targetModel, 'gemini-4-neon-high')
    assert.equal(seenArgs.routing.customRoles.length, 1)
    assert.equal(seenArgs.routing.roleEscalation.worker.lowModel, 'deepseek-v4.1-flash-1214-low')

    // 4. Static checks + 3-tab VM DOM rendering of quotas, buckets, tabs, custom roles, escalation summary, and soft/hard badges
    assert.equal(SIDE_PANEL_HTML.includes('.innerHTML'), false)
    assert.equal(SIDE_PANEL_HTML.includes('<select'), false)
    for (const marker of ['tabBtnOverview', 'tabBtnRouting', 'tabBtnProviders', 'quotaSec', 'quotaBox', 'customRoleFormWrap', 'simFormWrap', 'routingLogBox']) {
      assert.ok(SIDE_PANEL_HTML.includes(marker), `Missing 3-tab marker: ${marker}`)
    }
    const { createContext, runInContext } = await import('node:vm')
    const script = /<script>\n([\s\S]*?)\n<\/script>/.exec(renderSidePanel('zh-CN'))[1].split(/\ntick\(/)[0]
    const nodes = new Map()
    const makeNode = (tag = 'div') => ({
      tag, className: '', textContent: '', title: '', type: '', style: {}, hidden: false, disabled: false, dataset: {}, children: [], attrs: {},
      setAttribute(k, v) { this.attrs[k] = v },
      append(...cs) { this.children.push(...cs) },
      appendChild(c) { this.children.push(c) },
      replaceChildren(...cs) { this.children = [...cs] },
      addEventListener() {},
      querySelector() { return null },
    })
    const doc = {
      documentElement: {},
      createElement: tag => makeNode(tag),
      createTextNode: text => ({ textContent: String(text) }),
      querySelector: sel => { if (!nodes.has(sel)) nodes.set(sel, makeNode()); return nodes.get(sel) },
      getElementById: id => doc.querySelector('#' + id),
    }
    const ctx = createContext({
      document: doc, window: {}, navigator: { language: 'zh-CN' },
      localStorage: { getItem: () => null }, location: { search: '' },
      URLSearchParams, URL,
      fetch: async () => ({ ok: true, async json() { return { entries: [] } } }),
    })
    runInContext(script, ctx)
    const collectText = node => !node ? '' : ((node.textContent || '') + ' ' + (node.children || []).map(collectText).join(' ')).trim()

    runInContext(`
      openQuotaBuckets = true;
      openRoutingLog = true;
      routingLogEntries = [
        { workerName: 'arch-1', role: 'architect', roleLabel: '架构师', isCustomRole: true, complexity: 'high', escalated: 'up', escalationFrom: 'gemini-4-neon-high', snappedEffort: 'high', quotaAction: 'soft_effort_downshift', quotaAdjusted: true, originalModel: 'gemini-4-neon-xhigh', quotaRemaining: 0.28, resolvedModel: 'gemini-4-neon-high', method: 'llm', latencyMs: 120 },
        { workerName: 'doc-1', role: 'worker', complexity: 'low', escalated: 'down', escalationFrom: 'gemini-4-neon-high', quotaAction: 'soft_model_stepdown', quotaFallback: true, originalModel: 'gemini-4-neon-low', quotaRemaining: 0.30, resolvedModel: 'deepseek-v4.1-flash-1214-low', method: 'heuristic', latencyMs: 3 },
      ];
      switchTab('routing');
      renderHybrid({
        running: true, mode: 'daemon', port: 50110,
        nativeQuota: {
          updatedAt: new Date().toISOString(),
          modelCount: 2,
          stale: false,
          models: [
            { baseModelId: 'gemini-4-neon', displayName: 'Gemini Neon', modelIds: ['gemini-4-neon-high'], supportedEfforts: ['low', 'medium', 'high', 'xhigh'], remainingFraction: 0.12, resetTime: new Date(Date.now() + 7200000).toISOString(), resetPassed: false, available: true, state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL', disabled: false },
            { baseModelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', modelIds: ['claude-opus-5-5-high'], supportedEfforts: ['low', 'medium', 'high'], remainingFraction: 1, resetTime: '', resetPassed: true, available: true, state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL', disabled: false },
          ],
          buckets: [
            { groupName: 'Pro', bucketId: 'b1', displayName: 'Weekly Pro', window: '7d', remainingFraction: 0.12, resetTime: '', resetPassed: false, disabled: false },
          ],
          byModelId: { 'gemini-4-neon-high': { displayName: 'Gemini Neon (High)', remainingFraction: 0.12, resetTime: '', resetPassed: false, available: true, state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL' } },
        },
        hybridConfig: {
          enabled: true, autoBootstrap: true,
          defaultSwarmWorkerModel: 'gemini-4-neon-high',
          swarmRoleModels: {},
          swarmRoleEscalation: { worker: { lowModel: 'deepseek-v4.1-flash-1214-low', highModel: '', maxModel: 'gemini-4-neon-xhigh' } },
          swarmCustomRoles: [{ id: 'architect', label: '架构师', description: '架构规划', keywords: ['arch'], model: 'gemini-4-neon-high', effort: { mode: 'auto', minEffort: 'medium', maxEffort: 'xhigh' }, escalation: { lowModel: '', highModel: '', maxModel: '' }, fallbackModel: '' }],
          swarmQuotaFallback: { enabled: true, softThreshold: 0.35, softAction: 'downshift_effort', threshold: 0.2, fallbackModel: '', fallbackChain: [], respectRoleEffort: true },
        },
        gatewayStatus: { slotCount: 1, entries: [] },
      }, []);
    `, ctx)

    assert.equal(nodes.get('#tabOverview').hidden, true)
    assert.equal(nodes.get('#tabRouting').hidden, false)
    assert.equal(nodes.get('#tabProviders').hidden, true)
    runInContext(`switchTab('providers');`, ctx)
    assert.equal(nodes.get('#tabProviders').hidden, false)
    assert.equal(nodes.get('#tabRouting').hidden, true)

    const quotaTxt = collectText(nodes.get('#quotaBox'))
    assert.ok(quotaTxt.includes('Google · Pro') && quotaTxt.includes('12%'), `Missing synthesized pool card: ${quotaTxt}`)
    const toggleTxt = collectText(nodes.get('#quotaToggleBar'))
    assert.ok(toggleTxt.includes('按单模型查看 (2)'), `Missing per-model toggle: ${toggleTxt}`)

    const rolesTxt = collectText(nodes.get('#rolesList'))
    assert.ok(rolesTxt.includes('架构师') && rolesTxt.includes('自定义'), `Missing custom role card: ${rolesTxt}`)
    assert.ok(rolesTxt.includes('额度 12%'), `Missing inline quota badge on role card: ${rolesTxt}`)
    assert.ok(rolesTxt.includes('低→deepseek-v4.1-flash-1214-low') && rolesTxt.includes('极高→neon-xhigh'), `Missing escalation summary badge: ${rolesTxt}`)

    const logTxt = collectText(nodes.get('#routingLogBox'))
    assert.ok(logTxt.includes('升档') && logTxt.includes('配额降档'), `Missing escalation/soft downshift badges: ${logTxt}`)
    assert.ok(logTxt.includes('降档') && logTxt.includes('配额降配'), `Missing stepdown/soft model badges: ${logTxt}`)

    // 5. Dual-window pool group cards (Gemini Models + Claude and GPT models) & reconciled per-model view
    runInContext(`
      openPerModelQuota = true;
      renderHybrid({
        running: true, mode: 'daemon', port: 50110,
        nativeQuota: {
          updatedAt: new Date().toISOString(),
          modelCount: 2,
          stale: false,
          groups: [
            {
              pool: 'gemini',
              groupName: 'Gemini Models',
              effectiveRemaining: 0.1137,
              modelNames: ['Gemini Neon', 'Gemini Carbon'],
              buckets: [
                { groupName: 'Gemini Models', bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0.1137, resetTime: new Date(Date.now() + 2 * 24 * 3600000).toISOString(), resetPassed: false, disabled: false },
                { groupName: 'Gemini Models', bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.9445, resetTime: new Date(Date.now() + 3 * 3600000).toISOString(), resetPassed: false, disabled: false },
              ],
            },
            {
              pool: '3p',
              groupName: 'Claude and GPT models',
              effectiveRemaining: 0,
              modelNames: ['Claude Opus 5.5', 'Claude Sonnet 5.5'],
              buckets: [
                { groupName: 'Claude and GPT models', bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 0, resetTime: new Date(Date.now() + 4 * 24 * 3600000).toISOString(), resetPassed: false, disabled: false },
                { groupName: 'Claude and GPT models', bucketId: '3p-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 1, resetTime: '', resetPassed: false, disabled: true },
              ],
            },
          ],
          models: [
            { baseModelId: 'gemini-4-neon', displayName: 'Gemini Neon', modelIds: ['gemini-4-neon-high'], supportedEfforts: ['low', 'medium', 'high'], remainingFraction: 0.1137, bindingWindow: 'weekly', pool: 'gemini', resetTime: '', resetPassed: false, available: true, state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL', disabled: false, recommended: true },
            { baseModelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5', modelIds: ['claude-opus-5-5-high'], supportedEfforts: ['low', 'medium', 'high'], remainingFraction: 0, bindingWindow: 'weekly', pool: '3p', resetTime: '', resetPassed: false, available: true, state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL', disabled: false, recommended: true },
          ],
          buckets: [],
          byModelId: {
            'gemini-4-neon-high': { displayName: 'Gemini Neon (High)', remainingFraction: 0.1137, bindingWindow: 'weekly', pool: 'gemini', resetTime: '', resetPassed: false, available: true, state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL' },
            'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', remainingFraction: 0, bindingWindow: 'weekly', pool: '3p', resetTime: '', resetPassed: false, available: true, state: 'MODEL_AVAILABILITY_STATE_OPERATIONAL' },
          },
        },
        hybridConfig: {
          enabled: true, autoBootstrap: true,
          defaultSwarmWorkerModel: 'claude-opus-5-5-high',
          swarmRoleModels: {},
          swarmQuotaFallback: { enabled: true, softThreshold: 0.35, softAction: 'downshift_effort', threshold: 0.2, fallbackModel: '', fallbackChain: [], respectRoleEffort: true },
        },
        gatewayStatus: { slotCount: 1, entries: [] },
      }, []);
    `, ctx)

    const dualTxt = collectText(nodes.get('#quotaBox'))
    assert.ok(dualTxt.includes('Gemini 模型') && dualTxt.includes('周限额') && dualTxt.includes('11%'), `Missing Gemini weekly pool: ${dualTxt}`)
    assert.ok(dualTxt.includes('5 小时限额') && dualTxt.includes('94%'), `Missing Gemini 5h pool: ${dualTxt}`)
    assert.ok(dualTxt.includes('Claude 和 GPT 模型') && dualTxt.includes('已耗尽 0%'), `Missing 3P exhausted pool: ${dualTxt}`)
    assert.ok(dualTxt.includes('受周限额限制'), `Missing blocked-by-weekly tag on 3p-5h: ${dualTxt}`)
    assert.ok(dualTxt.includes('Claude Opus 5.5') && dualTxt.includes('0%'), `Missing reconciled per-model Claude 0%: ${dualTxt}`)
    const dualRolesTxt = collectText(nodes.get('#rolesList'))
    assert.ok(dualRolesTxt.includes('额度 0%'), `Missing reconciled Claude 0% inline role badge: ${dualRolesTxt}`)
  })
})

const MAGPIE_PROVIDER = {
  id: 'magpie',
  name: 'magpie',
  protocol: 'openai-responses',
  baseUrl: 'http://magpie.test/v1',
  apiKey: 'sk-magpie',
  models: ['claude/claude-opus-5-6', 'codex/gpt-6.3-astra', 'zhipu/glm-5.4'],
}

function magpiePayload(now = Date.now()) {
  const at = hours => new Date(now + hours * 3600_000).toISOString()
  return {
    data: [
      {
        provider: 'claude', name: 'Claude Code', plan: 'pro', user: 'alice.bob@example.com', pin: 'claude/76c65a88811f054a',
        windows: [{ name: '5 hours', used: 5, remaining: 95, resetsAt: at(3) }, { name: '7 days', used: 26, remaining: 74, resetsAt: at(60) }],
      },
      {
        provider: 'codex', name: 'ChatGPT', plan: 'prolite', balance: '39916.66 credits', pin: 'codex/65723414f5dc7160',
        windows: [{ name: '7 days', used: 100, remaining: 0, resetsAt: at(60), credits: true }],
      },
      {
        provider: 'codex', name: 'ChatGPT', plan: 'prolite', pin: 'codex/13e57a2e7104c420',
        windows: [{ name: '7 days', used: 79, remaining: 21, resetsAt: at(60) }],
      },
      {
        provider: 'zhipu', name: 'Zhipu GLM', plan: 'pro', pin: 'zhipu/823d4fa613',
        windows: [{ name: 'MCP · Month', used: 1, remaining: 99, resetsAt: at(400) }],
      },
      { provider: 'deepseek', name: 'DeepSeek', balance: '¥32.99', windows: [], pin: 'deepseek/9eceb8c012' },
    ],
  }
}

function magpieQuotas(now = Date.now()) {
  const { channels, byModel } = parseMagpieQuotasPayload(magpiePayload(now), MAGPIE_PROVIDER.models, now)
  return {
    updatedAt: now,
    providers: {
      magpie: { ok: true, supported: true, kind: 'magpie', fetchedAt: now, providerId: 'magpie', providerName: 'magpie', channels, byModel },
    },
  }
}

const jsonResponse = body => ({ ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => body })

const EMPTY_TAB = { order: [], cols: {}, heights: {} }
const EMPTY_LAYOUT = { version: 1, overview: EMPTY_TAB, routing: EMPTY_TAB }

async function loadConsole(fetchImpl = async () => jsonResponse({}), globals = {}) {
  const { createContext, runInContext } = await import('node:vm')
  const nodes = new Map()
  const findByClass = (node, cls) => {
    for (const child of node.children || []) {
      if (String(child.className || '').split(' ').includes(cls)) return child
      const hit = findByClass(child, cls)
      if (hit) return hit
    }
    return null
  }
  const makeNode = (tag = 'div') => ({
    tag, className: '', textContent: '', title: '', style: {}, dataset: {}, children: [], attrs: {}, listeners: {}, scrollTop: 0,
    setAttribute(k, v) { this.attrs[k] = v },
    append(...cs) { this.children.push(...cs) },
    appendChild(c) { this.children.push(c) },
    replaceChildren(...cs) { this.children = [...cs] },
    addEventListener(type, fn) { this.listeners[type] = fn },
    querySelector(sel) { return findByClass(this, sel.replace(/^\./, '')) },
  })
  const byId = id => {
    if (!nodes.has(id)) nodes.set(id, makeNode())
    return nodes.get(id)
  }
  const ctx = createContext({
    document: {
      documentElement: {},
      createElement: makeNode,
      createTextNode: text => ({ textContent: String(text) }),
      querySelector: sel => byId(sel.replace(/^#/, '')),
      getElementById: byId,
    },
    window: {}, navigator: { language: 'zh-CN' }, localStorage: { getItem: () => null }, location: { search: '' },
    URLSearchParams, URL, fetch: fetchImpl, ...globals,
  })
  const script = /<script>\n([\s\S]*?)\n<\/script>/.exec(renderSidePanel('zh-CN'))[1].split(/\ntick\(/)[0]
  const run = code => runInContext(code, ctx)
  run(script)
  const text = node => ((node.textContent || '') + ' ' + (node.children || []).map(text).join(' ')).trim()
  const find = (node, pred) => {
    if (pred(node)) return node
    for (const child of node.children || []) {
      const hit = find(child, pred)
      if (hit) return hit
    }
    return null
  }
  return { byId, run, ctx, text, find }
}

describe('console polling stability & third-party supplier quotas', () => {
  it('keeps .log-list and its scroll position across polls, and ignores volatile gateway counters', async () => {
    let polls = 0
    let logFetches = 0
    let nativeRemaining = 0.8
    let offline = false
    let logEntries = [{ workerName: 'w1', role: 'worker', resolvedModel: 'm1' }, { workerName: 'w2', role: 'worker', resolvedModel: 'm2' }]
    const updatedAt = new Date().toISOString()
    const { byId, run, text } = await loadConsole(async url => {
      if (offline) throw new Error('offline')
      if (url === '/api/hybrid/routing-log') {
        logFetches++
        return jsonResponse({ entries: logEntries })
      }
      if (url === '/api/status') return jsonResponse({ version: '2.0.0', catalog: [], health: {} })
      if (url === '/api/providers') return jsonResponse({ providers: [] })
      polls++
      return jsonResponse({
        running: true, mode: 'daemon', port: 50110, hybridConfig: { enabled: true },
        nativeQuota: { updatedAt, modelCount: 1, models: [{ baseModelId: 'gemini-4-neon', displayName: 'Gemini Neon', remainingFraction: nativeRemaining, available: true }] },
        gatewayStatus: {
          uptimeMs: polls * 3000, slotCount: 1, entries: [{ modelId: 'm1', model: 'm1', health: { okCount: polls } }],
          stats: { totalRequests: polls, passthroughRequests: polls, fetchAvailableModelsCalls: polls, quotaSummaryCalls: polls },
          lastSupplierDiagnostics: [{ at: polls }],
        },
      })
    })
    // Pin the minute so relative-time refreshes cannot rebuild the panels mid-test.
    run('const pinnedNow = Date.now(); Date.now = () => pinnedNow')

    await run('fetchRoutingLog()')
    await run('tick(true)')
    const log = byId('routingLogBox').querySelector('.log-list')
    log.scrollTop = 120
    const firstRow = byId('hybridBox').children[0]

    await run('tick(false)')
    await run('tick(false)')
    assert.equal(polls, 3)
    assert.equal(byId('hybridBox').children[0], firstRow, 'changing counters alone must not rebuild the panel')

    nativeRemaining = 0.5
    await run('tick(false)')
    assert.notEqual(byId('hybridBox').children[0], firstRow, 'a displayed change must still render')
    assert.ok(text(byId('quotaBox')).includes('50%'))
    assert.equal(byId('routingLogBox').querySelector('.log-list'), log, 'log list must survive unrelated re-renders')
    assert.equal(log.scrollTop, 120)
    assert.equal(logFetches, 1, 'polling must not refetch the routing log')

    logEntries = [...logEntries, { workerName: 'w3', role: 'worker', resolvedModel: 'm3' }]
    await run('fetchRoutingLog()')
    const rebuilt = byId('routingLogBox').querySelector('.log-list')
    assert.notEqual(rebuilt, log)
    assert.ok(text(rebuilt).includes('w3'))
    assert.equal(rebuilt.scrollTop, 120)

    // The error shown after a failed poll clears on the next successful one, even if nothing else changed
    offline = true
    await run('tick(false)')
    assert.ok(text(byId('hybridBox')).includes('offline'))
    offline = false
    await run('tick(false)')
    assert.equal(text(byId('hybridBox')).includes('offline'), false)
  })

  it('preserves .discover-grid scroll when the provider form re-renders', async () => {
    const { byId, run } = await loadConsole()
    run(`openProviderForm(null); providerForm.discoveredModels = ['a', 'b', 'c']; renderProviderForm()`)
    byId('providerFormWrap').querySelector('.discover-grid').scrollTop = 64
    run('renderProviderForm()')
    assert.equal(byId('providerFormWrap').querySelector('.discover-grid').scrollTop, 64)
  })

  it('serves supplierQuotas without blocking, dedupes probes, and refreshes on demand', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-supplier-quota-'))
    try {
      const probes = []
      let respond = () => jsonResponse(magpiePayload())
      let release
      const gate = new Promise(resolve => { release = resolve })
      const service = createSupplierQuotaService({
        dataDir: dir,
        loadProviders: () => [MAGPIE_PROVIDER],
        fetchImpl: async url => {
          probes.push(url)
          await gate
          return respond()
        },
        log: () => {},
      })
      const routes = new Map()
      let nativeRefreshes = 0
      registerConsoleStateRoutes({ api: (route, handler, method) => routes.set(`${method} ${route}`, handler) }, {
        status: () => ({ version: 'test' }),
        supplierQuotaService: service,
        hybridController: { refreshModels: async () => { nativeRefreshes++; return { ok: true } } },
        consoleLayoutPath: path.join(dir, 'console-layout.json'),
      })
      const getState = routes.get('GET /api/state')

      // The probe is still pending here, so a blocking handler could not have returned
      assert.deepEqual(getState(), { version: 'test', supplierQuotas: { updatedAt: 0, providers: {} }, consoleLayout: EMPTY_LAYOUT })
      getState()
      routes.get('GET /api/status')()
      await new Promise(resolve => setImmediate(resolve))
      assert.deepEqual(probes, ['http://magpie.test/v1/magpie/quotas'])
      release()
      await service.refresh({ force: false })
      assert.equal(probes.length, 1)
      assert.equal(getState().supplierQuotas.providers.magpie.supported, true)

      const refreshed = await routes.get('POST /api/suppliers/quotas/refresh')({})
      assert.equal(refreshed.ok, true)
      assert.equal(refreshed.supplierQuotas.providers.magpie.byModel['claude/claude-opus-5-6'].remainingFraction, 0.74)
      assert.equal(probes.length, 2)
      assert.equal(readSupplierQuotaCache(dir).providers.magpie.supported, true)
      assert.equal(fs.readFileSync(path.join(dir, 'supplier-quota-cache.json'), 'utf8').includes('alice.bob'), false)

      const both = await routes.get('POST /api/hybrid/refresh-models')({})
      assert.equal(both.ok, true)
      assert.equal(nativeRefreshes, 1)
      assert.equal(probes.length, 3)
      assert.equal(both.supplierQuotas.providers.magpie.supported, true)

      // An expired entry whose latest attempt just failed is not retried on every poll
      const cachePath = path.join(dir, 'supplier-quota-cache.json')
      const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'))
      cache.providers.magpie.fetchedAt = Date.now() - 3600_000
      fs.writeFileSync(cachePath, JSON.stringify(cache))
      respond = () => ({ ok: false, status: 500 })
      getState()
      await service.refresh({ force: false })
      assert.equal(probes.length, 4)
      getState()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(probes.length, 4)
      assert.equal(getState().supplierQuotas.providers.magpie.error, 'HTTP 500')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('updates and clears one role fallback without touching the others', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-role-fallback-'))
    const cfgPath = path.join(dir, 'hybrid-config.json')
    try {
      saveHybridConfig({ autoBootstrap: false }, cfgPath)
      const controller = createHybridController({
        loadDeps: async () => ({
          serverMod: { loadHybridConfig: () => loadHybridConfig(cfgPath), saveHybridConfig: patch => saveHybridConfig(patch, cfgPath) },
          daemonMod: { probeHybridServer: async () => ({ alive: true, status: { running: true } }) },
        }),
        fetchImpl: async () => jsonResponse({ ok: true }),
        configWatchDir: '',
        log: () => {},
      })
      const update = async roleFallbacks => {
        const res = await controller.updateConfig({ swarmQuotaFallback: { roleFallbacks } })
        return res.hybridConfig.swarmQuotaFallback.roleFallbacks
      }
      await update({ worker: { model: 'm1' } })
      const both = await update({ verifier: { model: 'm2', effort: { mode: 'fixed' } } })
      assert.equal(both.worker.model, 'm1')
      assert.deepEqual(both.verifier, { model: 'm2', effort: { mode: 'fixed', minEffort: '', maxEffort: '' } })

      // Clearing has to survive both merges: the controller's and saveHybridConfig's
      const cleared = await update({ verifier: { model: '', effort: { mode: 'inherit' } } })
      assert.equal(cleared.worker.model, 'm1')
      assert.deepEqual(cleared.verifier, { model: '', effort: { mode: 'inherit', minEffort: '', maxEffort: '' } })
      assert.deepEqual(loadHybridConfig(cfgPath).swarmQuotaFallback.roleFallbacks, cleared)
      await controller.stop()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  const AUTO_CATALOG = [{ id: 'p', name: 'P', models: ['gpt-6.3-astra', 'gpt-6.2-astra'], modelEfforts: {} }]
  const loadAutoAssign = async respond => {
    const posts = []
    const page = await loadConsole(async (url, opts) => {
      if (opts?.method !== 'POST') return jsonResponse({})
      const post = { url, body: JSON.parse(opts.body), signal: opts.signal }
      posts.push(post)
      return jsonResponse(await respond(post))
    }, { setInterval, clearInterval, AbortController })
    page.ctx.catalog = AUTO_CATALOG
    page.run('lastCatalogData = catalog; tick = async () => {}')
    const wrap = page.byId('autoAssignWrap')
    const action = name => page.find(wrap, n => n.dataset?.action === name)
    return { ...page, posts, wrap, action }
  }

  it('applies an auto-assign plan without touching settings the preview does not show', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-auto-apply-'))
    const cfgPath = path.join(dir, 'hybrid-config.json')
    try {
      saveHybridConfig({
        autoBootstrap: false,
        swarmRoleEffort: { worker: { mode: 'auto', minEffort: 'low', maxEffort: 'high' }, verifier: { mode: 'auto', minEffort: 'medium', maxEffort: '' } },
        swarmRoleEscalation: { verifier: { lowModel: 'v-low', highModel: '', maxModel: 'v-max' }, researcher: { lowModel: '', highModel: 'r-high', maxModel: '' } },
        swarmCustomRoles: [{ id: 'architect', label: 'Old label' }],
        swarmQuotaFallback: { enabled: false, softThreshold: 0.6, softAction: 'use_low_model', threshold: 0.1, respectRoleEffort: false, fallbackChain: ['old'], roleFallbacks: { worker: { model: 'old-fallback' } } },
        swarmRoleClassifier: { enabled: false, model: 'old::clf', timeoutMs: 7000, overrideExplicitModel: true },
      }, cfgPath)
      const controller = createHybridController({
        loadDeps: async () => ({
          serverMod: { loadHybridConfig: () => loadHybridConfig(cfgPath), saveHybridConfig: patch => saveHybridConfig(patch, cfgPath) },
          daemonMod: { probeHybridServer: async () => ({ alive: true, status: { running: true } }) },
        }),
        fetchImpl: async () => jsonResponse({ ok: true }),
        configWatchDir: '',
        log: () => {},
      })
      const { posts, run, action } = await loadAutoAssign(async ({ url, body }) => {
        if (url === '/api/hybrid/auto-assign-swarm') {
          return generateSwarmAutoAssignment({ ...body, providers: [], healthStore: {}, currentConfig: loadHybridConfig(cfgPath) })
        }
        return controller.updateConfig(body)
      })
      run('openAutoAssignDrawer(); autoAssignState.evaluatorModel = "heuristic"')
      await run('runAutoAssignEvaluation()')

      // Saved elsewhere while the preview is open: applying must not replay the older snapshot
      await controller.updateConfig({
        swarmCustomRoles: [{ id: 'architect', label: 'New label' }],
        swarmQuotaFallback: { roleFallbacks: { worker: { model: 'new-fallback' } } },
      })
      const before = loadHybridConfig(cfgPath)
      await action('autoAssignApply').listeners.click()
      const after = loadHybridConfig(cfgPath)

      const patch = posts.find(p => p.url === '/api/hybrid/config').body
      assert.deepEqual(Object.keys(patch.swarmRoleEscalation), ['worker'])
      assert.deepEqual(Object.keys(patch.swarmQuotaFallback).sort(), ['fallbackChain', 'fallbackModel'])
      assert.deepEqual(Object.keys(patch.swarmRoleClassifier), ['model'])
      assert.equal('swarmCustomRoles' in patch, false)

      assert.equal(after.defaultSwarmWorkerModel, 'gemini-helium-high')
      assert.equal(after.swarmRoleEscalation.worker.maxModel, 'gemini-4-carbon-high')
      assert.notDeepEqual(after.swarmQuotaFallback.fallbackChain, ['old'])
      const { fallbackModel: m1, fallbackChain: c1, ...quotaBefore } = before.swarmQuotaFallback
      const { fallbackModel: m2, fallbackChain: c2, ...quotaAfter } = after.swarmQuotaFallback
      assert.deepEqual(quotaAfter, quotaBefore)
      assert.equal(quotaAfter.enabled, false)
      assert.equal(quotaAfter.roleFallbacks.worker.model, 'new-fallback')
      assert.deepEqual(after.swarmRoleClassifier, { ...before.swarmRoleClassifier, model: '' })
      assert.deepEqual([after.swarmRoleClassifier.enabled, after.swarmRoleClassifier.timeoutMs, after.swarmRoleClassifier.overrideExplicitModel], [false, 7000, true])
      assert.deepEqual(after.swarmCustomRoles, before.swarmCustomRoles)
      assert.equal(after.swarmCustomRoles[0].label, 'New label')
      for (const role of ['verifier', 'researcher', 'monitor', 'narrator']) {
        assert.deepEqual(after.swarmRoleEscalation[role], before.swarmRoleEscalation[role])
      }
      for (const role of ['worker', 'verifier']) assert.deepEqual(after.swarmRoleEffort[role], before.swarmRoleEffort[role])
      await controller.stop()
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('waits for an explicit start, and cancelling also cancels on the server', async () => {
    const { posts, run, action } = await loadAutoAssign(({ url }) => (url.endsWith('/cancel') ? { ok: true } : new Promise(() => {})))
    const urls = () => posts.map(p => p.url.replace('/api/hybrid/auto-assign-swarm', 'eval'))
    run('openAutoAssignDrawer()')
    assert.deepEqual(urls(), [], 'opening the drawer must not contact an evaluator')

    action('autoAssignStart').listeners.click()
    assert.deepEqual(urls(), ['eval'])
    action('autoAssignCancel').listeners.click()
    assert.deepEqual(urls(), ['eval', 'eval/cancel'])
    assert.ok(posts[0].body.requestId.length >= 8)
    assert.equal(posts[1].body.requestId, posts[0].body.requestId)
    assert.equal(posts[0].signal.aborted, true)

    action('autoAssignStart').listeners.click()
    assert.notEqual(posts[2].body.requestId, posts[0].body.requestId)
    run('closeAutoAssignDrawer()')
    assert.deepEqual(urls().slice(2), ['eval', 'eval/cancel'])

    run('openAutoAssignDrawer()')
    action('autoAssignLocal').listeners.click()
    assert.equal(posts.at(-1).body.evaluatorModel, 'heuristic')
    run('closeAutoAssignDrawer()')
  })

  it('names the same auto evaluator as the backend and localizes fallback reasons', async () => {
    const { ctx, run } = await loadAutoAssign(() => ({}))
    const until = Date.now() + 60_000
    for (const health of [
      {},
      { 'p::gpt-6.3-astra': { status: 'ok', ewmaMs: 20_000 }, 'p::gpt-6.2-astra': { status: 'ok', ewmaMs: 200 } },
      { 'p::gpt-6.3-astra': { status: 'cooldown', cooldownUntil: until }, 'p::gpt-6.2-astra': { status: 'cooldown', cooldownUntil: until } },
    ]) {
      ctx.health = health
      const shown = run('lastHealthData = health; pickPreviewAutoEvaluator()')?.ref
      assert.equal(shown, pickAutoAssignEvaluatorModel(AUTO_CATALOG, { healthStore: health })?.ref)
    }

    const { createContext, runInContext } = await import('node:vm')
    const expected = { 'zh-CN': '评估超时（35 秒）', en: 'evaluation timed out (35s)', vi: 'đánh giá hết thời gian chờ (35 giây)' }
    for (const [lang, want] of Object.entries(expected)) {
      const node = () => ({ style: {}, dataset: {}, children: [], append() {}, appendChild() {}, addEventListener() {}, setAttribute() {} })
      const page = createContext({
        document: { documentElement: {}, createElement: node, querySelector: node, getElementById: node },
        window: {}, navigator: { language: lang }, localStorage: { getItem: () => null }, location: { search: '' }, URLSearchParams,
      })
      runInContext(/<script>\n([\s\S]*?)\n<\/script>/.exec(renderSidePanel(lang))[1].split(/\ntick\(/)[0], page)
      assert.equal(runInContext(`formatAutoAssignFallbackReason({ fallbackReasonKey: 'timeout', fallbackReasonArgs: [35], fallbackReason: 'raw' })`, page), want)
    }
  })

  it('defines every locale message key once', () => {
    for (const lang of ['en', 'vi']) {
      const src = fs.readFileSync(new URL(`../i18n-${lang}.mjs`, import.meta.url), 'utf8')
      for (const block of src.split(/^export const /m).slice(1)) {
        const keys = [...block.matchAll(/^ {2}("(?:\\.|[^"\\])*"):/gm)].map(m => m[1])
        assert.deepEqual(keys.filter((k, i) => keys.indexOf(k) !== i), [], lang)
      }
    }
  })

  it('resolves the short SHA in linked worktrees and refuses refs outside refs/', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-git-sha-')))
    try {
      const repo = path.join(root, 'repo')
      const linked = path.join(root, 'linked')
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
      const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
      fs.mkdirSync(repo)
      git('init', '-q')
      git('commit', '-q', '--allow-empty', '-m', 'one')
      git('worktree', 'add', '-q', '-b', 'feat/linked-1.0', linked)
      git('-C', linked, 'commit', '-q', '--allow-empty', '-m', 'two')
      const mainSha = git('rev-parse', 'HEAD').slice(0, 7)
      const linkedSha = git('rev-parse', 'feat/linked-1.0').slice(0, 7)
      assert.notEqual(mainSha, linkedSha)

      const dotGit = path.join(linked, '.git')
      const absolute = path.join(repo, '.git', 'worktrees', 'linked')
      for (const gitdir of [absolute, path.relative(linked, absolute)]) {
        fs.writeFileSync(dotGit, `gitdir: ${gitdir}\n`)
        assert.equal(resolveGitShortSha(linked), linkedSha, gitdir)
      }
      assert.equal(resolveGitShortSha(repo), mainSha)
      git('pack-refs', '--all')
      assert.equal(resolveGitShortSha(linked), linkedSha, 'packed refs in the common dir')
      assert.equal(resolveGitShortSha(repo), mainSha)

      fs.writeFileSync(path.join(root, 'secret'), 'a'.repeat(40))
      for (const ref of ['refs/../../../secret', 'refs/heads/../../../../secret', '../../secret', path.join(root, 'secret')]) {
        fs.writeFileSync(path.join(repo, '.git', 'HEAD'), `ref: ${ref}\n`)
        assert.equal(resolveGitShortSha(repo), '', ref)
      }
      assert.equal(resolveGitShortSha(root), '')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('renders the per-role fallback section and a pool-based low-quota banner', async () => {
    const posts = []
    const { byId, run, ctx, text, find } = await loadConsole(async (url, opts) => {
      if (opts?.method === 'POST') posts.push(JSON.parse(opts.body))
      return jsonResponse({ ok: true })
    })
    const model = (id, name, recommended = true) => ({ baseModelId: id, displayName: name, modelIds: [id], remainingFraction: 0.11, available: true, recommended })
    ctx.hybrid = {
      running: true, mode: 'daemon', port: 50110,
      nativeQuota: {
        updatedAt: new Date().toISOString(), modelCount: 3,
        groups: [
          { pool: 'gemini', groupName: 'Gemini Models', effectiveRemaining: 0.11, buckets: [] },
          { pool: '3p', groupName: 'Claude and GPT models', effectiveRemaining: 0, buckets: [] },
          { pool: '', groupName: 'Healthy Pool', effectiveRemaining: 0.9, buckets: [] },
        ],
        models: [model('gemini-4-neon', 'Gemini Neon'), model('gemini-4-carbon', 'Gemini Carbon'), model('tab_flash', 'Internal Tab', false)],
      },
      hybridConfig: {
        swarmCustomRoles: [{ id: 'architect', label: '架构师', fallbackModel: 'magpie::zhipu/glm-5.4' }],
        swarmQuotaFallback: {
          enabled: true, threshold: 0.2, softThreshold: 0.35,
          roleFallbacks: {
            worker: { model: 'magpie::claude/claude-opus-5-6', effort: { mode: 'auto', minEffort: 'low', maxEffort: 'high' } },
            verifier: { model: '', effort: { mode: 'fixed', minEffort: '', maxEffort: '' } },
            narrator: { model: '', effort: { mode: 'inherit', minEffort: '', maxEffort: '' } },
          },
        },
      },
      gatewayStatus: { entries: [] },
    }
    ctx.catalog = [MAGPIE_PROVIDER]
    const render = () => run('renderHybrid(hybrid, catalog)')
    render()
    const box = byId('swarmQuotaFallbackBox')
    const byData = (key, value) => find(box, n => n.dataset?.[key] === value)

    assert.ok(text(box).includes('已配置 2 个'), text(box))
    assert.equal(byData('roleFallback', 'worker'), null, 'collapsed by default')
    byData('action', 'toggleRoleFallbacks').listeners.click()
    for (const role of ['worker', 'verifier', 'researcher', 'monitor', 'narrator', 'architect']) {
      assert.ok(byData('roleFallback', role), `Missing fallback row: ${role}`)
    }
    const pickerLabel = id => byData('picker', id)?.textContent
    assert.equal(pickerLabel('roleFb:worker'), 'magpie::claude/claude-opus-5-6')
    assert.equal(pickerLabel('roleFb:worker:minEffort'), 'Low')
    assert.equal(pickerLabel('roleFb:worker:maxEffort'), 'High')
    assert.equal(pickerLabel('roleFb:researcher'), '跟随全局兜底')
    assert.equal(pickerLabel('roleFb:architect'), '角色专属兜底：zhipu/glm-5.4')
    assert.equal(byData('picker', 'roleFb:verifier:minEffort'), null, 'bounds only show in auto mode')
    assert.equal(byData('roleFallbackMode', 'verifier:fixed').className, 'seg-btn active')
    assert.equal(byData('roleFallbackMode', 'monitor:inherit').className, 'seg-btn active')

    byData('roleFallbackMode', 'monitor:auto').listeners.click()
    byData('picker', 'roleFb:monitor').listeners.click()
    find(byData('menuFor', 'roleFb:monitor'), n => n.textContent === 'magpie / zhipu/glm-5.4').listeners.click()
    byData('picker', 'roleFb:worker:minEffort').listeners.click()
    find(byData('menuFor', 'roleFb:worker:minEffort'), n => n.textContent === 'Max').listeners.click()
    assert.deepEqual(posts.map(p => p.swarmQuotaFallback.roleFallbacks), [
      { monitor: { effort: { mode: 'auto' } } },
      { monitor: { model: 'zhipu/glm-5.4' } },
      { worker: { effort: { mode: 'auto', minEffort: 'max', maxEffort: 'max' } } },
    ])

    const banner = () => text(box.querySelector('.quota-warn'))
    assert.equal(banner(), '当前低配额：Claude 和 GPT 模型 (0%)、Gemini 模型 (11%)')
    ctx.hybrid.nativeQuota.groups = []
    render()
    assert.equal(banner(), '当前低配额原生模型：Gemini Neon (11%)、Gemini Carbon (11%)')
    ctx.hybrid.nativeQuota.models = []
    ctx.hybrid.nativeQuota.lowQuotaModels = [{ modelId: 'tab_flash', remainingFraction: 0 }, { modelId: 'gemini-4-neon-high', remainingFraction: 0.1 }]
    render()
    assert.equal(banner(), '当前低配额原生模型：gemini-4-neon-high (10%)')
  })

  it('lets every quota stage be switched off, dimming what no longer applies', async () => {
    const posts = []
    const { byId, run, ctx, text, find } = await loadConsole(async (url, opts) => {
      if (opts?.method === 'POST') posts.push(JSON.parse(opts.body))
      return jsonResponse({ ok: true })
    })
    ctx.catalog = [MAGPIE_PROVIDER]
    const box = byId('swarmQuotaFallbackBox')
    const byData = (key, value) => find(box, n => n.dataset?.[key] === value)
    const pool = (name, id, effectiveRemaining) => ({
      pool: id, groupName: name, effectiveRemaining,
      buckets: [{ bucketId: `${id}-weekly`, window: 'weekly', remainingFraction: effectiveRemaining }],
    })
    const render = swarmQuotaFallback => {
      ctx.hybrid = {
        running: true, mode: 'daemon', port: 50110, gatewayStatus: { entries: [] },
        nativeQuota: {
          updatedAt: new Date().toISOString(), modelCount: 2, models: [],
          groups: [pool('Gemini Models', 'gemini', 0.28), pool('Claude and GPT models', '3p', 0.1)],
        },
        hybridConfig: { swarmQuotaFallback },
      }
      run('renderHybrid(hybrid, catalog)')
      const dimmed = label => {
        // The master switch's own description also names the fallback model, so take the last match
        const row = box.children.filter(n => text(n).includes(label)).at(-1)
        assert.ok(row, `Missing row: ${label}`)
        return row.className.split(' ').includes('is-dimmed')
      }
      const warn = box.querySelector('.quota-warn')
      return {
        dimmed: ['配额感知联动与自动兜底', '软阈值（提前降档/降配）', '软阈值动作', '硬阈值（切换兜底模型）', '第三方兜底模型', '备用兜底链', '分角色兜底', '兜底模型沿用角色自动思考档位'].map(l => Number(dimmed(l))).join(''),
        hardTick: Boolean(byId('quotaBox').querySelector('.hard')),
        softTick: Boolean(byId('quotaBox').querySelector('.soft')),
        warn: warn ? text(warn) : '',
      }
    }
    const active = () => byData('hardDisabled', '1').className.includes('active')
      ? 'off'
      : find(box, n => n.dataset?.quotaThreshold !== undefined && n.className.includes('active'))?.textContent
    const both = '当前低配额：Claude 和 GPT 模型 (10%)、Gemini 模型 (28%)'
    const claudeOnly = '当前低配额：Claude 和 GPT 模型 (10%)'

    assert.deepEqual(render({}), { dimmed: '00000000', hardTick: true, softTick: true, warn: both })
    assert.equal(active(), '20%')
    const hardSeg = find(box, n => n.className === 'seg seg-xs' && n.children[0]?.dataset.hardDisabled === '1')
    assert.deepEqual(hardSeg.children.map(b => b.textContent), ['关闭', '0%', '10%', '20%', '30%'])
    assert.equal(byData('quotaThreshold', '0').title, '仅耗尽 (0%) 时切换')
    assert.equal(byData('softThreshold', '0').textContent, '关闭')

    // Soft 25% below a stored 30% hard threshold stays 25% once the hard stage is off
    assert.deepEqual(render({ hardEnabled: false, threshold: 0.3, softThreshold: 0.25 }), { dimmed: '00001111', hardTick: false, softTick: true, warn: claudeOnly })
    assert.equal(active(), 'off')
    assert.equal(byData('softThreshold', '0.25').className, 'seg-btn active')
    byData('quotaThreshold', '0').listeners.click()

    assert.deepEqual(render({ hardEnabled: false, softThreshold: 0 }), { dimmed: '00101111', hardTick: false, softTick: false, warn: '' })
    assert.deepEqual(render({ threshold: 0, softThreshold: 0 }), { dimmed: '00100000', hardTick: false, softTick: false, warn: '' })
    assert.equal(active(), '0%')
    assert.deepEqual(render({ enabled: false }), { dimmed: '01111111', hardTick: false, softTick: false, warn: '' })
    byData('hardDisabled', '1').listeners.click()

    assert.deepEqual(posts.map(p => [p.swarmQuotaFallback.hardEnabled, p.swarmQuotaFallback.threshold, p.swarmQuotaFallback.softThreshold]), [[true, 0, 0.25], [false, 0.2, 0.35]])
  })

  it('saves hardEnabled through the config API without clamping the soft threshold', async () => {
    const off = { hardEnabled: false, threshold: 0.3, softThreshold: 0.25 }
    assert.deepEqual(pickHybridConfigPatch({ swarmQuotaFallback: off }).swarmQuotaFallback, off)
    assert.equal(pickHybridConfigPatch({ swarmQuotaFallback: { ...off, hardEnabled: true } }).swarmQuotaFallback.softThreshold, 0.3)
    assert.equal('swarmQuotaFallback' in pickHybridConfigPatch({ swarmQuotaFallback: { hardEnabled: 'no' } }), false)

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hard-off-'))
    const cfgPath = path.join(dir, 'hybrid-config.json')
    const controller = createHybridController({
      loadDeps: async () => ({
        serverMod: { loadHybridConfig: () => loadHybridConfig(cfgPath), saveHybridConfig: patch => saveHybridConfig(patch, cfgPath) },
        daemonMod: { probeHybridServer: async () => ({ alive: true, status: { running: true } }) },
      }),
      fetchImpl: async () => jsonResponse({ ok: true }),
      configWatchDir: '',
      log: () => {},
    })
    try {
      await controller.updateConfig({ swarmQuotaFallback: off })
      const { hybridConfig } = await controller.updateConfig({ swarmQuotaFallback: { softAction: 'none' } })
      for (const { hardEnabled, threshold, softThreshold } of [hybridConfig.swarmQuotaFallback, loadHybridConfig(cfgPath).swarmQuotaFallback]) {
        assert.deepEqual({ hardEnabled, threshold, softThreshold }, off)
      }

      fs.writeFileSync(path.join(dir, 'native-quota-cache.json'), JSON.stringify({
        updatedAt: new Date().toISOString(),
        models: { 'gemini-4-neon-high': { remainingFraction: 0, available: false } },
      }))
      assert.equal(buildNativeQuotaSummaryFromDisk(dir).lowQuotaModels.length, 1)
      assert.deepEqual(buildNativeQuotaSummaryFromDisk(dir, { hardEnabled: false }).lowQuotaModels, [])
    } finally {
      await controller.stop()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('renders Magpie channels, provider-card quota pills, and live role quota badges', async () => {
    const { byId, run, ctx, text, find } = await loadConsole()
    ctx.quotas = magpieQuotas()
    ctx.provider = { ...MAGPIE_PROVIDER, source: 'local' }
    run(`
      lastSupplierQuotas = quotas
      const hybrid = {
        running: true, mode: 'daemon', port: 50110, gatewayStatus: { entries: [] },
        hybridConfig: {
          defaultSwarmWorkerModel: 'claude/claude-opus-5-6',
          swarmRoleModels: { verifier: 'magpie::codex/gpt-6.3-astra', researcher: 'zhipu/glm-5.4-high' },
        },
      }
      renderHybrid(hybrid, [provider])
      renderProviders([provider])
    `)

    const quotaText = () => text(byId('quotaBox'))
    const extrasText = () => text(byId('quotaToggleBar')) + ' ' + text(byId('quotaExtrasBox'))
    // Supplier quotas show as independent Bento cards even while no native quota has been captured
    for (const expected of ['暂无原生模型额度缓存', 'Magpie · Claude Code', '74%', '5 小时', '7 天', 'pro · #76c6', '2 个账号', '21% · Credits', '39916.66 credits', 'Magpie · Zhipu GLM', 'MCP · 月度']) {
      assert.ok(quotaText().includes(expected), `Missing "${expected}" in: ${quotaText()}`)
    }
    assert.ok(extrasText().includes('显示其他渠道 (+1)'), `Missing other channels toggle in: ${extrasText()}`)
    assert.equal(quotaText().includes('DeepSeek'), false)
    assert.equal(quotaText().includes('@'), false, 'account emails must not be shown')
    find(byId('quotaToggleBar'), n => n.dataset?.action === 'toggleOtherSupplierQuotas:magpie').listeners.click()
    assert.ok(extrasText().includes('DeepSeek') && extrasText().includes('¥32.99') && extrasText().includes('收起其他渠道'))
    const cardIds = byId('quotaBox').children.map(c => c.dataset?.cardId).filter(Boolean)
    assert.ok(cardIds.includes('sq:magpie:claude') && cardIds.includes('sq:magpie:codex') && cardIds.includes('sq:magpie:zhipu'), `Missing Magpie bento cardIds: ${cardIds.join(',')}`)
    run(`toggleBentoSpan('overview', 'sq:magpie:claude', '4'); reorderBentoCard('overview', 'sq:magpie:zhipu', 'sq:magpie:claude');`)
    assert.equal(byId('quotaBox').children.find(c => c.dataset?.cardId === 'sq:magpie:claude').style['--bento-cols'], '6', 'span toggle should cycle 4 -> 6 cols')
    run(`bentoLayout.overview.cols['sq:magpie:claude'] = 8; bentoLayout.overview.heights['sq:magpie:claude'] = 260; applyBentoLayout('overview');`)
    const resizedClaude = byId('quotaBox').children.find(c => c.dataset?.cardId === 'sq:magpie:claude')
    assert.equal(resizedClaude.style['--bento-cols'], '8')
    assert.equal(resizedClaude.style.height, '260px')
    assert.ok(resizedClaude.className.includes('has-custom-height'))
    run(`resetBentoLayout('overview');`)
    assert.equal(byId('quotaBox').children.find(c => c.dataset?.cardId === 'sq:magpie:claude').style['--bento-cols'], '4', 'resetBentoLayout should restore default 4 cols')
    assert.equal(byId('quotaBox').children.find(c => c.dataset?.cardId === 'sq:magpie:claude').style.height, '', 'resetBentoLayout should clear custom height')
    assert.ok(!byId('quotaBox').children.find(c => c.dataset?.cardId === 'sq:magpie:claude').className.includes('has-custom-height'))
    run('renderHybrid(hybrid, [provider])')
    assert.ok(extrasText().includes('DeepSeek'), 'expanded channels must stay open across re-renders')

    const roleTag = (role, label) => {
      const card = byId('rolesList').children.find(c => c.dataset.role === role)
      const tag = find(card, n => n.textContent === label)
      assert.ok(tag, `Missing "${label}" on ${role}: ${text(card)}`)
      return tag.className
    }
    assert.equal(roleTag('worker', '额度 74%'), 'tag ok')
    assert.equal(roleTag('verifier', '额度 21% · 余额'), 'tag warn')
    assert.equal(roleTag('researcher', '额度 99%'), 'tag ok')

    const strip = byId('providerList').querySelector('.prov-quota-strip')
    assert.deepEqual(strip.children.map(c => c.textContent), ['claude 74%', 'codex 21% · credits', 'zhipu 99%'])
    assert.ok(text(byId('providerList')).includes('查额度'))

    // An exhausted channel is red; an outdated one no longer claims a live figure
    ctx.quotas.providers.magpie.byModel['claude/claude-opus-5-6'] = { upstreamProvider: 'claude', remainingFraction: 0, exhausted: true, hasCreditBalance: false }
    run('renderHybrid(hybrid, [provider])')
    assert.equal(roleTag('worker', '额度 0%'), 'tag bad')
    ctx.quotas.providers.magpie.fetchedAt = Date.now() - 3600_000
    run('renderHybrid(hybrid, [provider])')
    assert.equal(roleTag('worker', '第三方'), 'tag')
    assert.ok(quotaText().includes('缓存过期'))
  })

  it('renders effective landing-model preview line and unreported-quota badge on role cards', async () => {
    const { byId, run, ctx, text, find } = await loadConsole()
    const freshQuotas = magpieQuotas()
    delete freshQuotas.providers.magpie.byModel['claude/claude-opus-5-6']
    ctx.quotas = freshQuotas
    ctx.provider = { ...MAGPIE_PROVIDER, source: 'local' }
    run(`
      lastSupplierQuotas = quotas
      const hybrid = {
        running: true, mode: 'daemon', port: 50110, gatewayStatus: { entries: [] },
        hybridConfig: {
          defaultSwarmWorkerModel: 'gemini-helium-high',
          swarmRoleModels: {
            verifier: 'claude-opus-5-5-high',
            researcher: 'claude/claude-opus-5-6',
            monitor: 'gemini-4-hydrogen-low',
            narrator: 'magpie::codex/gpt-6.3-astra',
          },
          swarmRoleEffort: {
            worker: { mode: 'auto', minEffort: '', maxEffort: '' },
            verifier: { mode: 'auto', minEffort: 'medium', maxEffort: 'high' },
            researcher: { mode: 'fixed', minEffort: '', maxEffort: '' },
            monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
            narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
          },
          swarmRoleEscalation: {
            worker: {
              lowModel: 'gemini-4-hydrogen-medium',
              highModel: 'gemini-4-neon-high',
              maxModel: 'gemini-4-carbon-high',
            },
          },
        },
      }
      renderHybrid(hybrid, [provider])
    `)

    const roleCard = role => byId('rolesList').children.find(c => c.dataset.role === role)
    const workerPreview = roleCard('worker').querySelector('.role-landing-preview')
    assert.ok(workerPreview, 'worker in auto mode should render .role-landing-preview')
    const workerTxt = text(workerPreview)
    assert.ok(workerTxt.includes('实际落地：'), `Missing prefix in: ${workerTxt}`)
    assert.ok(workerTxt.includes('低 → hydrogen-low'), `Missing low landing in: ${workerTxt}`)
    assert.ok(workerTxt.includes('中 → helium-medium'), `Missing medium landing in: ${workerTxt}`)
    assert.ok(workerTxt.includes('高 → neon-high'), `Missing high landing in: ${workerTxt}`)
    assert.ok(workerTxt.includes('极高 → carbon-high'), `Missing max landing in: ${workerTxt}`)
    assert.ok(workerPreview.title.includes('gemini-4-hydrogen-low') && workerPreview.title.includes('gemini-4-carbon-high'), `Missing full model IDs in tooltip: ${workerPreview.title}`)

    const verifierPreview = roleCard('verifier').querySelector('.role-landing-preview')
    assert.ok(verifierPreview, 'verifier in auto mode should render .role-landing-preview')
    const verifierTxt = text(verifierPreview)
    assert.ok(verifierTxt.includes('低 → opus-5-5-medium'), `verifier low should clamp to medium: ${verifierTxt}`)
    assert.ok(verifierTxt.includes('中 → opus-5-5-medium'), `verifier medium should land on medium: ${verifierTxt}`)
    assert.ok(verifierTxt.includes('高 → opus-5-5-high'), `verifier high should land on high: ${verifierTxt}`)
    assert.ok(verifierTxt.includes('极高 → opus-5-5-high'), `verifier max should clamp to high: ${verifierTxt}`)

    assert.equal(roleCard('monitor').querySelector('.role-landing-preview'), null, 'fixed-mode role should not render landing preview')

    const unreportedTag = find(roleCard('researcher'), n => n.textContent === '第三方 · 未上报额度')
    assert.ok(unreportedTag, `Expected unreported-quota badge on researcher: ${text(roleCard('researcher'))}`)
    assert.equal(unreportedTag.className, 'tag')
    assert.ok(unreportedTag.title.includes('健康检查'), `Expected explanatory tooltip, got: ${unreportedTag.title}`)

    const reportedTag = find(roleCard('narrator'), n => n.textContent === '额度 21% · 余额')
    assert.ok(reportedTag, `Expected live quota badge on narrator: ${text(roleCard('narrator'))}`)
    assert.equal(reportedTag.className, 'tag warn')

    // Regression: buildNativeQuotaSummaryFromDisk preserves groupedModels; preview does case-insensitive lookup
    // and never outputs provider::model#high-medium for third-party refs with missing/incomplete gateway entries.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-grouped-preview-'))
    try {
      fs.writeFileSync(path.join(tmpDir, 'native-quota-cache.json'), JSON.stringify({
        updatedAt: new Date().toISOString(),
        models: {},
        groupedModels: { 'Gemini-Helium': ['medium', 'high'] },
      }))
      const diskSummary = buildNativeQuotaSummaryFromDisk(tmpDir)
      assert.deepEqual(diskSummary.groupedModels, { 'Gemini-Helium': ['medium', 'high'] })
      ctx.diskSummary = diskSummary
      ctx.tpProvider = {
        id: 'magpie',
        models: ['claude/claude-opus-5-6'],
        modelMeta: { 'claude/claude-opus-5-6': { reasoningEfforts: ['low', 'medium', 'high'] } },
      }
      run(`
        const hybridReg = {
          running: true, mode: 'daemon', port: 50110,
          gatewayStatus: { entries: [{ ref: 'magpie::claude/claude-opus-5-6', providerId: 'magpie', model: 'claude/claude-opus-5-6', thinkingSuffix: 'high', modelId: 'claude/claude-opus-5-6-high' }] },
          nativeQuota: diskSummary,
          hybridConfig: {
            defaultSwarmWorkerModel: 'gemini-helium-high',
            swarmRoleModels: {
              verifier: 'magpie::claude/claude-opus-5-6#high',
              researcher: 'magpie::claude/claude-opus-5-6',
            },
            swarmRoleEffort: {
              worker: { mode: 'auto', minEffort: '', maxEffort: '' },
              verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
              researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
            },
          },
        }
        renderHybrid(hybridReg, [tpProvider])
      `)
      const heliumTxt = text(roleCard('worker').querySelector('.role-landing-preview'))
      assert.ok(heliumTxt.includes('低 → helium-medium'), `groupedModels case-insensitive lookup should clamp low to medium: ${heliumTxt}`)
      const verifierRefPreview = roleCard('verifier').querySelector('.role-landing-preview')
      assert.ok(verifierRefPreview.title.includes('claude/claude-opus-5-6-medium'), `Expected slot-style modelId in tooltip, got: ${verifierRefPreview.title}`)
      assert.equal(verifierRefPreview.title.includes('#'), false, `Tooltip must never leak #effort suffix: ${verifierRefPreview.title}`)
      assert.equal(verifierRefPreview.title.includes('magpie::'), false, `Tooltip must never leak provider:: prefix: ${verifierRefPreview.title}`)
      const researcherRefPreview = roleCard('researcher').querySelector('.role-landing-preview')
      assert.ok(researcherRefPreview.title.includes('claude/claude-opus-5-6-low'), `Expected clean low slot id: ${researcherRefPreview.title}`)
      assert.equal(researcherRefPreview.title.includes('magpie::'), false, `Tooltip must never leak provider:: prefix: ${researcherRefPreview.title}`)

      // Regression: public catalog modelEfforts + gateway entries with e.effort (real ccpa_hybrid_server shape)
      ctx.realTpProvider = {
        id: 'magpie',
        models: ['claude/claude-opus-5-6'],
        modelMeta: {},
        modelEfforts: { 'claude/claude-opus-5-6': ['low', 'medium', 'high'] },
      }
      run(`
        const hybridRealShape = {
          running: true, mode: 'daemon', port: 50110,
          gatewayStatus: {
            entries: [
              { ref: 'magpie::claude/claude-opus-5-6', providerId: 'magpie', model: 'claude/claude-opus-5-6', effort: 'low', baseModelId: 'claude/claude-opus-5-6', modelId: 'claude/claude-opus-5-6-low' },
              { ref: 'magpie::claude/claude-opus-5-6', providerId: 'magpie', model: 'claude/claude-opus-5-6', effort: 'medium', baseModelId: 'claude/claude-opus-5-6', modelId: 'claude/claude-opus-5-6-medium' },
              { ref: 'magpie::claude/claude-opus-5-6', providerId: 'magpie', model: 'claude/claude-opus-5-6', effort: 'high', baseModelId: 'claude/claude-opus-5-6', modelId: 'claude/claude-opus-5-6-high' },
            ],
          },
          hybridConfig: {
            swarmRoleModels: { verifier: 'claude/claude-opus-5-6-high' },
            swarmRoleEffort: { verifier: { mode: 'auto', minEffort: 'medium', maxEffort: 'high' } },
          },
        }
        renderHybrid(hybridRealShape, [realTpProvider])
      `)
      const realShapeTxt = text(roleCard('verifier').querySelector('.role-landing-preview'))
      assert.ok(realShapeTxt.includes('低 → claude/claude-opus-5-6-medium'), `modelEfforts + e.effort should clamp low to medium: ${realShapeTxt}`)
      assert.ok(realShapeTxt.includes('中 → claude/claude-opus-5-6-medium'), `modelEfforts + e.effort should land medium on medium: ${realShapeTxt}`)
      assert.ok(realShapeTxt.includes('高 → claude/claude-opus-5-6-high'), `modelEfforts + e.effort should land high on high: ${realShapeTxt}`)

      // Regression: getStatus() merges disk groupedModels even when gateway nativeQuota has models + modelCount
      const statusCtrl = createHybridController({
        loadDeps: async () => ({
          serverMod: { loadHybridConfig: () => ({ swarmQuotaFallback: {} }), saveHybridConfig: p => p },
          daemonMod: {
            probeHybridServer: async () => ({
              alive: true,
              status: {
                running: true,
                nativeQuota: { modelCount: 1, models: [{ baseModelId: 'gemini-helium', modelIds: ['gemini-helium-high'] }] },
              },
            }),
          },
        }),
        fetchImpl: async () => jsonResponse({ ok: true }),
        configWatchDir: tmpDir,
        log: () => {},
      })
      try {
        const statusRes = await statusCtrl.getStatus()
        assert.deepEqual(statusRes.nativeQuota.groupedModels, { 'Gemini-Helium': ['medium', 'high'] })
      } finally {
        await statusCtrl.stop()
      }

      // Regression: runSwarmAutoAssign forwards hybridStatus.nativeQuota (including buckets & byModelId -> models)
      const depletedRes = await runSwarmAutoAssign(
        { evaluatorModel: 'heuristic' },
        {
          providers: [],
          healthStore: {},
          getHybridStatus: async () => ({
            nativeQuota: {
              updatedAt: new Date().toISOString(),
              stale: false,
              buckets: [{ bucketId: '3p-weekly', remainingFraction: 0 }],
              byModelId: { 'claude-opus-5-5-high': { remainingFraction: 0, available: false, disabled: true } },
            },
          }),
        },
      )
      assert.equal(depletedRes.ok, true)
      const depletedChain = depletedRes.plan?.swarmQuotaFallback?.fallbackChain || []
      assert.ok(depletedChain.length > 0, `Expected non-empty fallbackChain: ${JSON.stringify(depletedRes.plan?.swarmQuotaFallback)}`)
      assert.equal(
        String(depletedChain[0] || '').startsWith('claude-'),
        false,
        `Depleted 3p-weekly bucket must not be first fallback: ${JSON.stringify(depletedChain)}`,
      )
      // Explicit nativeQuota override (e.g. null) is preserved
      const overrideRes = await runSwarmAutoAssign(
        { evaluatorModel: 'heuristic' },
        {
          providers: [],
          healthStore: {},
          nativeQuota: null,
          getHybridStatus: async () => ({
            nativeQuota: { buckets: [{ bucketId: '3p-weekly', remainingFraction: 0 }] },
          }),
        },
      )
      assert.equal(overrideRes.ok, true)
      const overrideChain = overrideRes.plan?.swarmQuotaFallback?.fallbackChain || []
      assert.ok(overrideChain.length > 0, `Expected non-empty override fallbackChain: ${JSON.stringify(overrideRes.plan?.swarmQuotaFallback)}`)
      assert.equal(
        String(overrideChain[0] || '').startsWith('claude-'),
        true,
        `Explicit nativeQuota: null should allow claude as first fallback: ${JSON.stringify(overrideChain)}`,
      )

      // Regression: normalizeNativeQuotaForAutoAssign preserves updatedAt/stale and lets per-variant available override family aggregate
      const normalized = normalizeNativeQuotaForAutoAssign({
        updatedAt: '2026-12-26T00:00:00Z',
        stale: true,
        models: [
          {
            baseModelId: 'claude-opus-5-5',
            modelIds: ['claude-opus-5-5-high', 'claude-opus-5-5-xhigh'],
            available: false,
            disabled: false,
            remainingFraction: 0.8,
          },
        ],
        byModelId: {
          'claude-opus-5-5-high': { available: true, remainingFraction: 0.8 },
          'claude-opus-5-5-xhigh': { available: false, remainingFraction: 0.8 },
        },
        buckets: [],
      })
      assert.equal(normalized.updatedAt, '2026-12-26T00:00:00Z')
      assert.equal(normalized.stale, true)
      assert.equal(normalized.models['claude-opus-5-5-high'].available, true, 'healthy variant must not be poisoned by family aggregate available: false')
      assert.equal(normalized.models['claude-opus-5-5-xhigh'].available, false, 'unavailable variant keeps available: false')

      // End-to-end: runSwarmAutoAssign must NOT drop claude-opus-5-5-high when only sibling -xhigh is unavailable
      const siblingUnavailRes = await runSwarmAutoAssign(
        { evaluatorModel: 'heuristic' },
        {
          providers: [],
          healthStore: {},
          getHybridStatus: async () => ({
            nativeQuota: {
              updatedAt: new Date().toISOString(),
              stale: false,
              models: [
                {
                  baseModelId: 'claude-opus-5-5',
                  modelIds: ['claude-opus-5-5-high', 'claude-opus-5-5-xhigh'],
                  available: false,
                  disabled: false,
                  remainingFraction: 0.8,
                },
                {
                  baseModelId: 'claude-sonnet-5-5',
                  modelIds: ['claude-sonnet-5-5-high'],
                  available: false,
                  disabled: false,
                  remainingFraction: 0,
                },
              ],
              byModelId: {
                'claude-opus-5-5-high': { available: true, remainingFraction: 0.8 },
                'claude-opus-5-5-xhigh': { available: false, remainingFraction: 0.8 },
                'claude-sonnet-5-5-high': { available: false, remainingFraction: 0 },
              },
              buckets: [
                { bucketId: '3p-5h', remainingFraction: 1, resetTime: '', disabled: true },
                { bucketId: '3p-weekly', remainingFraction: 0.8, resetTime: '2027-01-01T00:00:00Z', disabled: false },
              ],
            },
          }),
        },
      )
      assert.equal(siblingUnavailRes.ok, true)
      assert.equal(
        siblingUnavailRes.plan?.swarmQuotaFallback?.fallbackChain?.[0],
        'claude-opus-5-5-high',
        `Healthy claude-opus-5-5-high must not be dropped when sibling -xhigh is unavailable: ${JSON.stringify(siblingUnavailRes.plan?.swarmQuotaFallback?.fallbackChain)}`,
      )

      // Regression: frontend preview & quota badge parity for --providerId, provider::model-effort, colliding refs & fixed-mode escalation
      ctx.parityProviders = [
        {
          id: 'provA',
          models: ['gpt-6.3-astra'],
          modelMeta: {},
          modelEfforts: { 'gpt-6.3-astra': ['low', 'high'] },
        },
        {
          id: 'provB',
          models: ['gpt-6.3-astra', 'claude-sonnet-4-6'],
          modelMeta: {},
          modelEfforts: {
            'gpt-6.3-astra': ['low', 'medium', 'high', 'xhigh'],
            'claude-sonnet-4-6': ['low', 'medium', 'high'],
          },
        },
        {
          id: 'magpie',
          models: ['claude/claude-opus-5-6'],
          modelMeta: {},
          modelEfforts: { 'claude/claude-opus-5-6': ['low', 'medium', 'high'] },
        },
      ]
      ctx.parityQuotas = {
        providers: {
          provB: {
            supported: true,
            fetchedAt: Date.now(),
            byModel: {
              'claude-sonnet-4-6': {
                upstreamProvider: 'claude',
                remainingFraction: 0.75,
                exhausted: false,
                hasCreditBalance: false,
              },
            },
          },
        },
      }
      run(`
        lastSupplierQuotas = parityQuotas
        const hybridParity = {
          running: true, mode: 'daemon', port: 50110,
          gatewayStatus: { entries: [] },
          hybridConfig: {
            defaultSwarmWorkerModel: 'gpt-6.3-astra--provB-high',
            swarmRoleModels: {
              verifier: 'claude-sonnet-4-6--provB-high',
              researcher: 'magpie::claude/claude-opus-5-6-high',
              monitor: 'provB::gpt-6.3-astra',
              narrator: 'gemini-4-hydrogen-medium',
            },
            swarmRoleEffort: {
              worker: { mode: 'auto', minEffort: '', maxEffort: '' },
              verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
              researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
              monitor: { mode: 'auto', minEffort: '', maxEffort: '' },
              narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
            },
            swarmRoleEscalation: {
              narrator: { lowModel: 'gemini-4-hydrogen-low', highModel: '', maxModel: 'gemini-4-carbon-high' },
            },
          },
        }
        renderHybrid(hybridParity, parityProviders)
      `)
      const disambigWorkerPreview = roleCard('worker').querySelector('.role-landing-preview')
      assert.ok(disambigWorkerPreview, 'disambiguated --provB model should render preview')
      assert.ok(disambigWorkerPreview.title.includes('gpt-6.3-astra--provB-low'), `Expected provB low disambiguated id: ${disambigWorkerPreview.title}`)
      assert.ok(disambigWorkerPreview.title.includes('gpt-6.3-astra--provB-medium'), `Expected provB medium disambiguated id (provB has medium, provA does not): ${disambigWorkerPreview.title}`)
      assert.ok(disambigWorkerPreview.title.includes('gpt-6.3-astra--provB-xhigh'), `Expected provB xhigh disambiguated id: ${disambigWorkerPreview.title}`)

      const disambigClaudeCard = roleCard('verifier')
      assert.equal(find(disambigClaudeCard, n => n.textContent === '原生'), null, 'claude-sonnet-4-6--provB-high must never be badged as 原生')
      const provBQuotaTag = find(disambigClaudeCard, n => n.textContent === '额度 75%')
      assert.ok(provBQuotaTag, `Expected provB Magpie quota badge 额度 75%, got: ${text(disambigClaudeCard)}`)
      const disambigClaudePreview = disambigClaudeCard.querySelector('.role-landing-preview')
      assert.ok(disambigClaudePreview.title.includes('claude-sonnet-4-6--provB-low') && disambigClaudePreview.title.includes('claude-sonnet-4-6--provB-high'), `Expected disambiguated claude preview: ${disambigClaudePreview.title}`)

      const noHashRefPreview = roleCard('researcher').querySelector('.role-landing-preview')
      assert.ok(noHashRefPreview, 'magpie::claude/claude-opus-5-6-high (without #) should render preview')
      assert.ok(
        noHashRefPreview.title.includes('claude/claude-opus-5-6-low')
        && noHashRefPreview.title.includes('claude/claude-opus-5-6-medium')
        && noHashRefPreview.title.includes('claude/claude-opus-5-6-high'),
        `Expected clean snapped efforts for provider::model-effort without #: ${noHashRefPreview.title}`,
      )

      const collidingRefPreview = roleCard('monitor').querySelector('.role-landing-preview')
      assert.ok(collidingRefPreview, 'colliding provB::gpt-6.3-astra with empty gw.entries should render preview')
      assert.ok(
        collidingRefPreview.title.includes('gpt-6.3-astra--provB-low')
        && collidingRefPreview.title.includes('gpt-6.3-astra--provB-medium')
        && collidingRefPreview.title.includes('gpt-6.3-astra--provB-xhigh'),
        `Colliding provider::model with empty gw.entries must preserve --provB: ${collidingRefPreview.title}`,
      )

      const fixedWithEscPreview = roleCard('narrator').querySelector('.role-landing-preview')
      assert.ok(fixedWithEscPreview, 'fixed-mode role with cross-model escalation should render .role-landing-preview')
      assert.ok(
        fixedWithEscPreview.title.includes('gemini-4-hydrogen-low')
        && fixedWithEscPreview.title.includes('gemini-4-hydrogen-medium')
        && fixedWithEscPreview.title.includes('gemini-4-carbon-high'),
        `Fixed-mode escalated preview mismatch: ${fixedWithEscPreview.title}`,
      )

      // Regression: magpie::claude/claude-opus-5-6-high with live gw.entries snaps to exact slot modelId
      run(`
        renderHybrid({
          running: true, mode: 'daemon', port: 50110,
          gatewayStatus: {
            entries: [
              { ref: 'magpie::claude/claude-opus-5-6', providerId: 'magpie', model: 'claude/claude-opus-5-6', effort: 'low', baseModelId: 'claude/claude-opus-5-6', modelId: 'claude/claude-opus-5-6-low' },
              { ref: 'magpie::claude/claude-opus-5-6', providerId: 'magpie', model: 'claude/claude-opus-5-6', effort: 'medium', baseModelId: 'claude/claude-opus-5-6', modelId: 'claude/claude-opus-5-6-medium' },
              { ref: 'magpie::claude/claude-opus-5-6', providerId: 'magpie', model: 'claude/claude-opus-5-6', effort: 'high', baseModelId: 'claude/claude-opus-5-6', modelId: 'claude/claude-opus-5-6-high' },
            ],
          },
          hybridConfig: {
            swarmRoleModels: { researcher: 'magpie::claude/claude-opus-5-6-high' },
            swarmRoleEffort: { researcher: { mode: 'auto', minEffort: '', maxEffort: '' } },
          },
        }, parityProviders)
      `)
      const noHashLivePreview = roleCard('researcher').querySelector('.role-landing-preview')
      assert.ok(
        noHashLivePreview.title.includes('claude/claude-opus-5-6-low')
        && noHashLivePreview.title.includes('claude/claude-opus-5-6-medium')
        && noHashLivePreview.title.includes('claude/claude-opus-5-6-high'),
        `Expected snapped slot modelIds for magpie::model-effort with live entries: ${noHashLivePreview.title}`,
      )

      // Regression: third-party catalog model named claude-* shows unreported-quota badge (not native)
      ctx.claudeCustomProvider = {
        id: 'acme',
        models: ['claude-custom-high'],
        modelMeta: {},
      }
      run(`
        lastSupplierQuotas = { providers: {} }
        renderHybrid({
          running: true, mode: 'daemon', port: 50110,
          gatewayStatus: { entries: [] },
          hybridConfig: { swarmRoleModels: { researcher: 'claude-custom-high' } },
        }, [claudeCustomProvider])
      `)
      const customUnreported = find(roleCard('researcher'), n => n.textContent === '第三方 · 未上报额度')
      assert.ok(customUnreported, `claude-custom-high from catalog should show unreported-quota badge: ${text(roleCard('researcher'))}`)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('bento CSS keeps .quota-bar flex:none and all 5 Tab 2 cards expose drag/width/resize chrome', async () => {
    const mainSrc = fs.readFileSync(new URL('../main.mjs', import.meta.url), 'utf8')
    assert.match(mainSrc, /\.quota-bar\{[^}]*flex:none[^}]*height:6px/, '.quota-bar must use flex:none and explicit height so flex-column never collapses it to 0px')
    assert.match(mainSrc, /\.bento-grid\{[^}]*repeat\(12,minmax\(0,1fr\)\)/, '.bento-grid must use 12-column responsive grid')
    assert.match(mainSrc, /\.bento-resize-handle\{/, 'CSS must define .bento-resize-handle')
    for (const id of ['rolesCard', 'swarmClassifierBox', 'swarmQuotaFallbackBox', 'routingSimCard', 'routingLogCard']) {
      assert.ok(mainSrc.includes(`id="${id}"`), `Missing Tab 2 card #${id}`)
    }
    assert.ok(mainSrc.includes(`ensureBentoChrome(classifierBox, 'routing', 'classifier', 4)`))
    assert.ok(mainSrc.includes(`ensureBentoChrome(quotaBox, 'routing', 'quota-linkage', 4)`))
    assert.ok(mainSrc.includes(`ensureBentoChrome(document.getElementById('routingSimCard'), 'routing', 'simulator', 4)`))
    assert.ok(mainSrc.includes(`ensureBentoChrome(document.getElementById('routingLogCard'), 'routing', 'routing-log', 4)`))
  })

  const ROUTING_CARDS = { roles: 'rolesCard', classifier: 'swarmClassifierBox', 'quota-linkage': 'swarmQuotaFallbackBox', simulator: 'routingSimCard', 'routing-log': 'routingLogCard' }
  const loadRoutingBento = async (fetchImpl, globals) => {
    const page = await loadConsole(fetchImpl, globals)
    const cards = Object.fromEntries(Object.entries(ROUTING_CARDS).map(([id, elId]) => [id, page.byId(elId)]))
    for (const card of Object.values(cards)) card.className = 'card bento-card'
    page.byId('routingGrid').children = Object.values(cards)
    return { ...page, cards, grid: page.byId('routingGrid') }
  }

  it('serves a browser script that parses and has no regex escapes eaten by the template literal', async () => {
    const { Script } = await import('node:vm')
    for (const lang of ['zh-CN', 'en', 'vi']) {
      const html = renderSidePanel(lang)
      const script = /<script>\n([\s\S]*?)\n<\/script>/.exec(html)[1]
      assert.doesNotThrow(() => new Script(script))
      assert.equal(script.includes('\b'), false, 'an unescaped \\b reaches the browser as a backspace character')
      assert.equal(html.includes('.innerHTML'), false)
      assert.equal(html.includes('<select'), false)
    }
  })

  it('bento CSS packs cards on fine 8px rows and lets the gateway KPIs wrap without clipping', () => {
    const css = /<style>([\s\S]*?)<\/style>/.exec(renderSidePanel('zh-CN'))[1]
    const grid = /\n\.bento-grid\{([^}]*)\}/.exec(css)[1]
    for (const decl of ['grid-auto-rows:8px', 'grid-auto-flow:dense', 'column-gap:12px', 'row-gap:0', 'align-items:start']) {
      assert.ok(grid.split(';').includes(decl), `.bento-grid must declare ${decl}`)
    }
    const card = /\n\.bento-card\{([^}]*)\}/.exec(css)[1].split(';')
    assert.ok(card.includes('align-self:start') && card.includes('margin-bottom:12px'))
    const narrow = /@media \(max-width: 639px\)\{([\s\S]*?)\n\}/.exec(css)[1]
    assert.match(narrow, /\.bento-grid\{[^}]*grid-auto-rows:auto;row-gap:12px/)
    assert.match(narrow, /\.bento-card\{[^}]*grid-row-end:auto!important;margin-bottom:0/)
    assert.match(css, /\.gw-strip\{[^}]*flex-wrap:wrap[^}]*gap:8px 14px/)
    assert.match(css, /#hybridSec:not\(\.has-custom-height\)\{overflow:visible\}/)
    assert.match(css, /#hybridSec\.has-custom-height > #hybridBox\{flex:1 1 auto;min-height:0;overflow-y:auto\}/)
  })

  it('per-model quota rows keep the percentage inside the card and show the model id once', async () => {
    const css = /<style>([\s\S]*?)<\/style>/.exec(renderSidePanel('zh-CN'))[1]
    assert.match(css, /\n\.quota-bar\{[^}]*flex:none[^}]*width:100%/, 'vertical .q-meter bars stay full width')
    assert.match(css, /\n\.quota-bar-wrap \.quota-bar\{flex:1 1 auto;width:auto;min-width:0\}/, 'bars beside a percentage must shrink')
    assert.match(css, /\n\.quota-pct\{flex:none;white-space:nowrap/)

    const { byId, run, ctx, text, find } = await loadConsole()
    const base = { remainingFraction: 1, available: true }
    ctx.hybrid = {
      running: true,
      nativeQuota: {
        updatedAt: new Date().toISOString(), modelCount: 2, groups: [],
        models: [
          { ...base, baseModelId: 'tab_flash_lite_preview', displayName: 'Tab Flash' },
          { ...base, baseModelId: 'gemini-4-neon', displayName: 'Gemini Neon', resetTime: new Date(Date.now() + 7200_000).toISOString() },
        ],
      },
      gatewayStatus: { entries: [] },
    }
    run('renderHybrid(hybrid, [])')
    const footer = name => find(byId('quotaBox'), n => n.className === 'quota-row' && text(n).includes(name)).querySelector('.quota-row-meta').children
    assert.deepEqual(footer('Tab Flash').map(c => c.textContent), ['tab_flash_lite_preview'])
    assert.equal(footer('Gemini Neon').length, 2, 'a known reset time is still shown')
  })

  it('syncBentoMasonry spans measured heights, skips unmeasurable cards, and only writes changes', async () => {
    const observed = []
    const frames = []
    let onResize
    const { run, ctx, cards } = await loadRoutingBento(undefined, {
      ResizeObserver: class { constructor(cb) { onResize = cb } observe(node) { observed.push(node) } },
      requestAnimationFrame: cb => frames.push(cb),
    })
    const flush = () => { for (const cb of frames.splice(0)) cb() }
    flush()
    const { roles, classifier, simulator } = cards
    let writes = 0
    let rowEnd = ''
    Object.defineProperty(roles.style, 'gridRowEnd', { get: () => rowEnd, set: v => { writes++; rowEnd = v } })
    roles.offsetHeight = 300
    classifier.offsetHeight = 0
    classifier.style.gridRowEnd = 'span 9'
    simulator.getBoundingClientRect = () => ({ height: 100.2 })
    run(`syncBentoMasonry('routing'); syncBentoMasonry('routing')`)
    assert.equal(rowEnd, 'span 39') // ceil((300 + 12) / 8)
    assert.equal(writes, 1, 'an unchanged span must not be rewritten')
    assert.equal(classifier.style.gridRowEnd, 'span 9', 'a hidden card keeps its last span')
    assert.equal(simulator.style.gridRowEnd, 'span 15') // ceil((101 + 12) / 8)

    // Content growth is picked up through the observer, coalesced into one frame
    run(`applyBentoLayout('routing'); applyBentoLayout('routing')`)
    flush()
    assert.equal(observed.filter(n => n === roles).length, 1, 'each card is observed once')
    roles.offsetHeight = 301
    onResize()
    onResize()
    assert.equal(frames.length, 1)
    flush()
    assert.equal(rowEnd, 'span 40')

    classifier.offsetHeight = 60
    run(`switchTab('routing')`)
    flush()
    assert.equal(classifier.style.gridRowEnd, 'span 9', 'span 9 = ceil((60 + 12) / 8)')
    classifier.offsetHeight = 61
    run(`switchTab('routing')`)
    assert.equal(classifier.style.gridRowEnd, 'span 10', 'showing a tab re-measures it without waiting for a frame')

    ctx.window.innerWidth = 500
    run(`syncBentoMasonry('routing')`)
    assert.equal(rowEnd, '', 'single-column mode uses auto rows')
    assert.equal(classifier.style.gridRowEnd, '')
  })

  it('clears .dragging and .drag-over without dragend, and pauses poll rebuilds during a gesture', async () => {
    const windowListeners = {}
    let version = '1'
    const { byId, run, cards } = await loadRoutingBento(
      async url => jsonResponse(url === '/api/status' ? { version, catalog: [], health: {} } : {}),
      { window: { addEventListener: (type, fn) => { windowListeners[type] = fn } } },
    )
    const classes = () => Object.values(cards).map(c => c.className)
    const clean = Object.values(cards).map(() => 'card bento-card')
    const order = id => Number(cards[id].style.order)
    const { roles, classifier, simulator } = cards
    const startDrag = () => {
      simulator.listeners.dragstart({ target: { tagName: 'DIV' } })
      classifier.listeners.dragover({})
      roles.listeners.dragover({})
      assert.equal(simulator.className, 'card bento-card dragging')
      assert.equal(classifier.className, 'card bento-card', 'only the current target is highlighted')
      assert.equal(roles.className, 'card bento-card drag-over')
    }

    startDrag()
    roles.listeners.drop({})
    assert.deepEqual(classes(), clean, 'drop alone must clear every card')
    assert.equal(run('bentoDragState'), null)
    assert.ok(order('simulator') < order('roles'))

    for (const [type, event] of [['dragend'], ['drop'], ['pointerup'], ['mouseup'], ['blur'], ['keydown', { key: 'Escape' }]]) {
      startDrag()
      windowListeners[type](event || {})
      assert.deepEqual(classes(), clean, `window ${type} must clear every card`)
      assert.equal(run('bentoDragState'), null)
    }

    startDrag()
    run('clearBentoDragState()')
    assert.deepEqual(classes(), clean)
    simulator.className = 'card bento-card dragging drag-over resizing'
    run(`applyBentoLayout('routing')`)
    assert.deepEqual(classes(), clean, 'applyBentoLayout must heal stale classes')

    await run('tick(true)')
    assert.equal(byId('ver').textContent, 'v1')
    version = '2'
    startDrag()
    await run('tick(true)')
    assert.equal(byId('ver').textContent, 'v1', 'no rebuild while dragging')
    run('clearBentoDragState(); bentoResizing = true')
    await run('tick(false)')
    assert.equal(byId('ver').textContent, 'v1', 'no rebuild while resizing')
    run('bentoResizing = false')
    await run('tick(false)')
    assert.equal(byId('ver').textContent, 'v2', 'the next poll catches up')
  })

  it('validates, clamps and persists the console layout to disk', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-console-layout-'))
    const consoleLayoutPath = path.join(dir, 'data', 'console-layout.json')
    try {
      const routesFor = layoutPath => {
        const routes = new Map()
        registerConsoleStateRoutes({ api: (route, handler, method) => routes.set(`${method} ${route}`, handler) }, {
          status: () => ({}), supplierQuotaService: { snapshot: () => ({}) }, hybridController: {}, consoleLayoutPath: layoutPath,
        })
        return routes
      }
      const routes = routesFor(consoleLayoutPath)
      const post = routes.get('POST /api/console/layout')
      assert.deepEqual(routes.get('GET /api/status')().consoleLayout, EMPTY_LAYOUT)

      const many = Array.from({ length: 500 }, (_, i) => `card-${i}`)
      const res = await post({
        version: 9, junk: 'x',
        overview: { order: ['health', 'health', 7, '', 'x'.repeat(500), 'gateway'], cols: { health: 99, gateway: 1, a: 7.6, b: 'wide', c: null }, heights: { health: 5000, gateway: 10, a: 260.4 } },
        routing: { order: many, cols: Object.fromEntries(many.map(id => [id, 4])), heights: [] },
      })
      assert.equal(res.ok, true)
      assert.deepEqual(res.consoleLayout.overview, { order: ['health', 'gateway'], cols: { health: 12, gateway: 3, a: 8 }, heights: { health: 1000, gateway: 130, a: 260 } })
      assert.equal(res.consoleLayout.routing.order.length, 200)
      assert.equal(Object.keys(res.consoleLayout.routing.cols).length, 200)
      assert.deepEqual(Object.keys(res.consoleLayout).sort(), ['overview', 'routing', 'version'])
      assert.deepEqual(JSON.parse(fs.readFileSync(consoleLayoutPath, 'utf8')), res.consoleLayout)
      assert.deepEqual(fs.readdirSync(path.dirname(consoleLayoutPath)), ['console-layout.json'], 'no temp file left behind')

      // A restarted sidecar serves the same layout
      for (const route of ['GET /api/status', 'GET /api/state']) {
        assert.deepEqual(routesFor(consoleLayoutPath).get(route)().consoleLayout, res.consoleLayout)
      }
      for (const bad of [undefined, null, [], 'x', {}, { overview: [] }]) assert.equal((await post(bad)).ok, false)
      assert.deepEqual(routes.get('GET /api/status')().consoleLayout, res.consoleLayout, 'a malformed request must not wipe the layout')

      const partial = await post({ routing: EMPTY_TAB })
      assert.deepEqual(partial.consoleLayout, { ...res.consoleLayout, routing: EMPTY_TAB })
      fs.writeFileSync(consoleLayoutPath, '{broken')
      assert.deepEqual(routes.get('GET /api/status')().consoleLayout, EMPTY_LAYOUT)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  const layoutServer = ({ consoleLayout, stored = null }) => {
    const srv = { consoleLayout, posts: [], failPosts: false, cache: stored && JSON.stringify(stored) }
    srv.fetch = async (url, opts) => {
      if (url === '/api/console/layout') {
        if (srv.failPosts) throw new Error('offline')
        srv.posts.push(JSON.parse(opts.body))
        return jsonResponse({ ok: true })
      }
      return jsonResponse(url === '/api/status' ? { version: '1', catalog: [], health: {}, consoleLayout: srv.consoleLayout } : {})
    }
    srv.globals = { localStorage: { getItem: () => srv.cache, setItem: (_, v) => { srv.cache = v } } }
    return srv
  }
  const settle = () => new Promise(resolve => setImmediate(resolve))

  it('hydrates the layout from disk once, then never lets a poll undo a local change', async () => {
    const saved = { version: 1, overview: EMPTY_TAB, routing: { order: ['simulator', 'roles'], cols: { roles: 6 }, heights: { roles: 300 } } }
    const srv = layoutServer({ consoleLayout: saved, stored: { routing: { order: ['roles'], cols: { roles: 12 } } } })
    const { run, cards } = await loadRoutingBento(srv.fetch, srv.globals)
    assert.equal(cards.roles.style['--bento-cols'], undefined)
    await run('tick(true)')
    assert.equal(cards.roles.style['--bento-cols'], '6', 'the layout on disk wins over localStorage')
    assert.equal(cards.roles.style.height, '300px')
    assert.ok(Number(cards.simulator.style.order) < Number(cards.roles.style.order))
    assert.deepEqual(JSON.parse(srv.cache).routing, saved.routing)
    assert.equal(srv.posts.length, 0, 'adopting the saved layout must not write it back')

    run(`bentoLayout.routing.cols.roles = 10; saveBentoLayout(); bentoLayout.routing.cols.roles = 11; saveBentoLayout()`)
    await settle()
    assert.equal(srv.posts.at(-1).routing.cols.roles, 11, 'the newest change is the last one written')
    await run('tick(true)') // the server still answers with the old layout
    assert.equal(run('bentoLayout.routing.cols.roles'), 11)

    // A failed save is retried by the next poll
    srv.failPosts = true
    run(`resetBentoLayout('routing')`)
    await settle()
    srv.failPosts = false
    const before = srv.posts.length
    await run('tick(false)')
    await settle()
    assert.equal(srv.posts.length, before + 1)
    assert.deepEqual(srv.posts.at(-1).routing, EMPTY_TAB)
    await run('tick(false)')
    await settle()
    assert.equal(srv.posts.length, before + 1, 'a saved layout is not posted again')
  })

  it('keeps a change made before hydration and migrates a localStorage layout to disk once', async () => {
    const early = layoutServer({ consoleLayout: { ...EMPTY_LAYOUT, routing: { ...EMPTY_TAB, cols: { roles: 6 } } } })
    const a = await loadRoutingBento(early.fetch, early.globals)
    a.run(`toggleBentoSpan('routing', 'roles', 8)`)
    await a.run('tick(true)')
    assert.equal(a.run('bentoLayout.routing.cols.roles'), 12)

    const old = layoutServer({ consoleLayout: EMPTY_LAYOUT, stored: { routing: { order: [], cols: { roles: 5 }, heights: {} } } })
    const b = await loadRoutingBento(old.fetch, old.globals)
    await b.run('tick(true)')
    await b.run('tick(true)')
    await settle()
    assert.deepEqual(old.posts.map(p => p.routing.cols), [{ roles: 5 }])

    const fresh = layoutServer({ consoleLayout: EMPTY_LAYOUT })
    const c = await loadRoutingBento(fresh.fetch, fresh.globals)
    await c.run('tick(true)')
    await settle()
    assert.equal(fresh.posts.length, 0, 'a default layout is not written')
  })

  it('corner resize counts columns by viewport width, like the CSS breakpoints', async () => {
    for (const [innerWidth, expected] of [[940, 9], [900, 10]]) {
      const listeners = {}
      const { run, ctx, grid, cards } = await loadRoutingBento(undefined, { window: { innerWidth } })
      Object.assign(ctx.document, { addEventListener: (type, fn) => { listeners[type] = fn }, removeEventListener() {} })
      // The grid is narrower than 920px in both cases; only the viewport crosses the breakpoint
      grid.getBoundingClientRect = () => ({ width: 900 })
      cards.roles.getBoundingClientRect = () => ({ width: 600, height: 200 })
      cards.roles.querySelector('.bento-resize-handle').listeners.pointerdown({ clientX: 0, clientY: 0 })
      listeners.pointermove({ clientX: 90, clientY: 0 })
      listeners.pointerup({})
      assert.equal(run('bentoLayout.routing.cols.roles'), expected, `viewport ${innerWidth}`)
      assert.equal(run('bentoResizing'), false)
    }
  })

  it('dropping on an empty grid gap reorders next to the nearest card', async () => {
    const { run, grid, cards } = await loadRoutingBento()
    const rect = (left, top, width, height) => () => ({ left, top, width, height, right: left + width, bottom: top + height })
    cards.roles.getBoundingClientRect = rect(0, 0, 300, 100)
    cards.classifier.getBoundingClientRect = rect(312, 0, 300, 400)
    cards['quota-linkage'].getBoundingClientRect = rect(0, 412, 300, 100)
    cards.simulator.getBoundingClientRect = rect(0, 524, 612, 100)
    const sorted = () => Object.keys(cards).sort((a, b) => cards[a].style.order - cards[b].style.order)
    const gapEvent = { target: grid, clientX: 100, clientY: 160, preventDefault() { this.prevented = true } }

    cards.simulator.listeners.dragstart({ target: { tagName: 'DIV' } })
    grid.listeners.dragover(gapEvent)
    assert.ok(gapEvent.prevented, 'the gap must accept drops')
    assert.equal(cards.roles.className, 'card bento-card drag-over')
    grid.listeners.drop(gapEvent)
    assert.deepEqual(sorted(), ['roles', 'simulator', 'classifier', 'quota-linkage', 'routing-log'], 'a drop below a card lands after it')
    assert.ok(Object.values(cards).every(c => c.className === 'card bento-card'))
    assert.equal(run('bentoDragState'), null)
  })

  it('packs every bento row to 12 cols across default, hostile, and medium layouts without schema migration', async () => {
    const { run, byId } = await loadConsole()
    const samples = [
      [12],
      [4],
      [4, 4],
      [4, 4, 4],
      [4, 4, 4, 4],
      [8, 4, 4, 4, 4],
      [7, 5, 3, 9, 4],
      [6, 6, 6],
      [12, 4, 4, 4, 4],
      [8, 8, 4],
    ]
    for (const raw of samples) {
      for (const md of [false, true]) {
        const snapped = raw.map(n => run(`snapBentoCols(${n}, ${md})`))
        const packed = run(`packBentoRows(${JSON.stringify(snapped)})`)
        assert.ok(packed.length >= 1)
        for (const row of packed) {
          const total = row.reduce((s, cell) => s + cell.span, 0)
          assert.equal(total, 12, `Row spans must sum to 12 for raw=${JSON.stringify(raw)} md=${md}: ${JSON.stringify(row)}`)
        }
      }
    }

    // 3+1 orphan rebalancing produces 2+2 (6+6, 6+6)
    assert.deepEqual(
      JSON.parse(JSON.stringify(run('packBentoRows([4, 4, 4, 4])'))),
      [[{ i: 0, span: 6 }, { i: 1, span: 6 }], [{ i: 2, span: 6 }, { i: 3, span: 6 }]],
    )

    // Hostile saved layout (roles:8, health:5, gateway:7) still fills 100% of every row
    const { cards: rCards } = await loadRoutingBento()
    const routingPage = await loadRoutingBento()
    routingPage.run(`
      bentoLayout.routing.cols = { roles: 8, classifier: 4, simulator: 4, 'quota-linkage': 4, 'routing-log': 4 }
      applyBentoLayout('routing')
    `)
    assert.equal(routingPage.cards.roles.style['--bento-cols'], '8', 'requested cols preserved')
    assert.equal(routingPage.cards.roles.style['--bento-fill'], '8')
    assert.equal(routingPage.cards.roles.style['--bento-fill-md'], '6', '8-col card fills 6/6 on medium viewport (zero 66.7% void)')
    assert.equal(rCards.roles.dataset.defaultCols, '12')

    // Reset Layout button hides on Tab 3 and reappears on Overview / Routing
    run(`switchTab('providers')`)
    assert.equal(byId('resetLayoutBtn').hidden, true)
    run(`switchTab('routing')`)
    assert.equal(byId('resetLayoutBtn').hidden, false)
  })

  it('prevents stale saved heights on non-scrollable cards from clipping while equalizing row bottoms', async () => {
    const { byId, run, ctx } = await loadConsole()
    ctx.quotas = magpieQuotas()
    ctx.provider = { ...MAGPIE_PROVIDER, source: 'local' }
    run(`
      lastSupplierQuotas = quotas
      bentoLayout.overview.heights = { 'sq:magpie:codex': 140 }
      renderHybrid({ running: true, mode: 'daemon', port: 50110, gatewayStatus: { entries: [] }, hybridConfig: {} }, [provider])
    `)
    const codex = byId('quotaBox').children.find(c => c.dataset?.cardId === 'sq:magpie:codex')
    const claude = byId('quotaBox').children.find(c => c.dataset?.cardId === 'sq:magpie:claude')
    const zhipu = byId('quotaBox').children.find(c => c.dataset?.cardId === 'sq:magpie:zhipu')
    const nativeEmpty = byId('quotaBox').children.find(c => c.dataset?.cardId === 'native-quota')
    assert.ok(codex && claude && zhipu && nativeEmpty)
    // Simulate real measurable browser heights where codex natural height (190px) > stale saved 140px
    nativeEmpty.offsetHeight = 150
    claude.offsetHeight = 240
    codex.offsetHeight = 190
    zhipu.offsetHeight = 170
    run(`syncBentoMasonry('overview')`)
    assert.equal(codex.style.height, '', 'stale 140px height on non-scrollable quota card must be cleared so it never clips')
    assert.equal(codex.className.includes('is-scrollable'), false)
    assert.equal(nativeEmpty.style.minHeight, '244px', 'shorter card in row equalizes to rounded 8px grid height (exact 12px row gap)')
    assert.equal(claude.style.gridRowEnd, nativeEmpty.style.gridRowEnd, 'cards in same row share gridRowEnd')

    // Minimum col constraints, active presets, and hiding ineffective width buttons
    assert.deepEqual(JSON.parse(JSON.stringify(run(`bentoAllowedPresets('gateway', false)`))), [12])
    assert.deepEqual(JSON.parse(JSON.stringify(run(`bentoAllowedPresets('roles', false)`))), [8, 12])
    assert.deepEqual(JSON.parse(JSON.stringify(run(`bentoAllowedPresets('roles', true)`))), [12])
    assert.deepEqual(JSON.parse(JSON.stringify(run(`bentoAllowedPresets('sq:magpie:claude', true)`))), [4, 12])
    assert.equal(claude.querySelector('.bento-span-btn').hidden, false, 'multi-card quota segment shows span button')
    const fakeGwSpan = ctx.document.createElement('button')
    fakeGwSpan.className = 'bento-span-btn'
    byId('hybridSec').appendChild(fakeGwSpan)
    byId('overviewGrid').children.push(byId('hybridSec'))
    run(`applyBentoLayout('overview')`)
    assert.equal(fakeGwSpan.hidden, true, 'gateway is isolated & min 12 cols so span button hides')

    // Overview section headers sit directly around quota cards
    const firstQuotaOrder = Math.min(...byId('quotaBox').children.map(c => Number(c.style.order)))
    const lastQuotaOrder = Math.max(...byId('quotaBox').children.map(c => Number(c.style.order)))
    assert.equal(Number(byId('quotaSec').style.order), firstQuotaOrder - 5)
    assert.equal(Number(byId('quotaExtrasBox').style.order), lastQuotaOrder + 5)
    assert.equal(byId('quotaExtrasBox').hidden, true)
  })

  it('renders redesigned CSS tokens, hover-only chrome, 4-segment landing strip, solo role packing, and flat Tab 3 providers', async () => {
    const css = /<style>([\s\S]*?)<\/style>/.exec(renderSidePanel('zh-CN'))[1]
    assert.match(css, /\nbody\{padding:0;overflow-x:clip/)
    assert.match(css, /\.bento-grip,\.bento-span-btn,\.bento-resize-handle\{opacity:0/)
    assert.match(css, /\.tier-picker::after\{content:'';[^}]*transform:rotate\(45deg\)/)
    assert.match(css, /\.switch\{[^}]*width:calc\(100% \+ 14px\)/)
    assert.match(css, /#rolesCard\{container:roles \/ inline-size\}/)
    assert.match(css, /\.role-landing-preview\{container:landing \/ inline-size/)
    assert.match(css, /@container landing \(max-width: 579px\)\{/)
    assert.match(css, /\.gw-kpis\{display:grid/)
    assert.match(css, /\.role-landing-strip\{display:grid;grid-template-columns:repeat\(4,minmax\(0,1fr\)\)/)

    const { byId, run, ctx, find } = await loadConsole()
    ctx.provider = { ...MAGPIE_PROVIDER, source: 'local' }
    run(`
      renderHybrid({
        running: true, mode: 'daemon', port: 50110,
        gatewayStatus: { entries: [] },
        hybridConfig: {
          defaultSwarmWorkerModel: 'gemini-4-neon-high',
          swarmRoleModels: { verifier: 'gemini-4-carbon-high', researcher: '', monitor: 'gemini-4-hydrogen-low', narrator: 'gemini-4-hydrogen-low' },
          swarmRoleEffort: {
            worker: { mode: 'auto', minEffort: '', maxEffort: '' },
            verifier: { mode: 'auto', minEffort: '', maxEffort: '' },
            researcher: { mode: 'auto', minEffort: '', maxEffort: '' },
            monitor: { mode: 'fixed', minEffort: '', maxEffort: '' },
            narrator: { mode: 'fixed', minEffort: '', maxEffort: '' },
          },
          swarmRoleEscalation: { worker: { lowModel: 'gemini-4-hydrogen-low', highModel: '', maxModel: 'gemini-4-carbon-high' } },
          swarmCustomRoles: [{ id: 'architect', label: '架构师', description: '架构', keywords: ['arch'], model: 'gemini-4-neon-high', effort: { mode: 'auto', minEffort: '', maxEffort: '' }, escalation: { lowModel: '', highModel: '', maxModel: '' }, fallbackModel: '' }],
        },
      }, [provider])
      renderProviders([provider])
    `)
    const workerCard = byId('rolesList').children.find(c => c.dataset?.role === 'worker')
    const strip = workerCard.querySelector('.role-landing-strip')
    assert.equal(strip.children.length, 4, '4-segment landing strip')
    assert.ok(strip.children[0].className.includes('is-escalated'), 'low tier escalated segment highlighted')
    assert.equal(strip.children[1].className.includes('is-escalated'), false, 'medium tier not escalated')
    assert.ok(strip.children[3].className.includes('is-escalated'), 'max tier escalated segment highlighted')
    const escBtn = find(workerCard, n => n.dataset?.action === 'toggleEscalation:worker')
    assert.ok(escBtn.className.includes('role-esc-btn') && escBtn.className.includes('has-esc'))

    // Tab 3 provider count badge and empty box
    assert.equal(byId('providersCountTag').textContent, '1')
    assert.equal(byId('providersCountTag').hidden, false)
    run('renderProviders([])')
    assert.equal(byId('providersCountTag').hidden, true)
    assert.equal(byId('providerList').children[0].className, 'empty-box')
  })
})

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
  createHybridController,
  deleteLocalProvider,
  discoverProviderModels,
  listManagedProviders,
  maskApiKey,
  pickHybridConfigPatch,
  readHybridRoutingLog,
  renderSidePanel,
  runRoleClassifyPreview,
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
import { probeModel } from '../provider.mjs'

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
})

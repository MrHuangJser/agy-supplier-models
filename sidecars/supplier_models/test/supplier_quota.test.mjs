import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  SUPPLIER_QUOTA_CACHE_TTL_MS,
  SUPPLIER_QUOTA_UNSUPPORTED_TTL_MS,
  lookupSupplierModelQuota,
  maskUserIdentity,
  parseMagpieQuotasPayload,
  probeSupplierQuota,
  readSupplierQuotaCache,
  refreshSupplierQuotas,
  resolveSupplierQuotaOrigin,
} from '../supplier_quota.mjs'

const NOW = Date.parse('2026-12-24T04:00:00Z')

const LIVE_MAGPIE_PAYLOAD = {
  data: [
    {
      provider: 'claude',
      name: 'Claude Code',
      kind: 'subscription',
      plan: 'pro',
      user: 'alice.bob@example.com',
      windows: [
        { name: '5 hours', used: 5, remaining: 95, resetsAt: '2026-12-24T07:50:00Z' },
        { name: '7 days', used: 26, remaining: 74, resetsAt: '2026-12-26T15:00:00Z' },
      ],
      readAt: '2026-12-24T03:25:11Z',
      pin: 'claude/76c65a88811f054a',
    },
    {
      provider: 'codex',
      name: 'ChatGPT',
      kind: 'subscription',
      plan: 'prolite',
      balance: '39916.66 credits',
      windows: [
        { name: '7 days', used: 100, remaining: 0, resetsAt: '2026-12-26T21:59:51Z', credits: true },
      ],
      pin: 'codex/65723414f5dc7160',
    },
    {
      provider: 'codex',
      name: 'ChatGPT',
      kind: 'subscription',
      plan: 'prolite',
      windows: [{ name: '7 days', used: 79, remaining: 21, resetsAt: '2026-12-26T21:59:49Z' }],
      pin: 'codex/13e57a2e7104c420',
    },
    {
      provider: 'codex',
      name: 'ChatGPT',
      kind: 'subscription',
      plan: 'prolite',
      windows: [{ name: '7 days', used: 100, remaining: 0, resetsAt: '2026-12-20T00:00:00Z' }],
      pin: 'codex/expired123456',
    },
    {
      provider: 'zhipu',
      name: 'Zhipu GLM',
      kind: 'plan',
      plan: 'pro',
      windows: [
        { name: 'MCP · Month', used: 1, remaining: 99, resetsAt: '2027-01-12T05:05:31.982Z' },
        { name: '5 hours', used: 1, remaining: 99, resetsAt: '2026-12-24T07:13:33.961Z' },
      ],
      pin: 'zhipu/823d4fa613',
    },
    {
      provider: 'deepseek',
      name: 'DeepSeek',
      kind: 'balance',
      balance: '¥32.99',
      windows: [],
      pin: 'deepseek/9eceb8c012',
    },
  ],
}

let tempDirs = []
function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'supplier-quota-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  tempDirs = []
})

describe('supplier_quota helpers', () => {
  it('masks raw email identities and preserves org suffixes safely', () => {
    assert.equal(maskUserIdentity('alice.bob@example.com'), 'al***@example.com')
    assert.equal(maskUserIdentity('a@example.com · Acme'), 'a***@example.com · Acme')
    assert.ok(!maskUserIdentity('alice.bob@example.com').includes('alice.bob'))
  })

  it('resolves supplier quota origin while preserving non-v1 prefixes', () => {
    assert.equal(resolveSupplierQuotaOrigin('http://203.0.113.10:28425/v1'), 'http://203.0.113.10:28425')
    assert.equal(resolveSupplierQuotaOrigin('http://203.0.113.10:28425/v1/responses'), 'http://203.0.113.10:28425')
    assert.equal(resolveSupplierQuotaOrigin('https://gateway.example.com/bce/v1/chat/completions'), 'https://gateway.example.com/bce')
    assert.equal(resolveSupplierQuotaOrigin('https://gateway.example.com/bce/'), 'https://gateway.example.com/bce')
    assert.equal(resolveSupplierQuotaOrigin('not-a-url'), '')
  })
})

describe('parseMagpieQuotasPayload', () => {
  it('parses multi-account Magpie payload, credit balances, and expired resetsAt', () => {
    const configured = ['claude/claude-opus-5-6', 'codex/gpt-6.3-astra', 'zhipu/glm-5.4']
    const { channels, byModel } = parseMagpieQuotasPayload(LIVE_MAGPIE_PAYLOAD, configured, NOW)

    // Configured channels come first, sorted alphabetically
    assert.deepEqual(
      channels.map(c => c.upstreamProvider),
      ['claude', 'codex', 'zhipu', 'deepseek'],
    )
    assert.equal(channels[0].configured, true)
    assert.equal(channels[3].configured, false)

    // Claude: min(0.95, 0.74) = 0.74, masked email
    const claude = channels[0]
    assert.equal(claude.bestRemaining, 0.74)
    assert.equal(claude.exhausted, false)
    assert.equal(claude.accounts[0].userMasked, 'al***@example.com')
    assert.equal(claude.accounts[0].pinTag, '#76c6')

    // Codex: 3 accounts — expired resets to 1, credit account has positive balance, third has 0.21
    const codex = channels[1]
    assert.equal(codex.accountCount, 3)
    assert.equal(codex.hasCreditBalance, true)
    assert.equal(codex.exhausted, false)
    assert.equal(codex.bestRemaining, 1)
    assert.equal(codex.balanceSummary, '39916.66 credits')

    // DeepSeek: balance-only
    const deepseek = channels[3]
    assert.equal(deepseek.bestRemaining, null)
    assert.equal(deepseek.hasCreditBalance, true)
    assert.equal(deepseek.balanceSummary, '¥32.99')
    assert.equal(deepseek.exhausted, false)

    // byModel entries
    assert.equal(byModel['claude/claude-opus-5-6'].remainingFraction, 0.74)
    assert.equal(byModel['codex/gpt-6.3-astra'].hasCreditBalance, true)
    assert.equal(byModel['zhipu/glm-5.4'].remainingFraction, 0.99)
  })
})

describe('probeSupplierQuota & refreshSupplierQuotas', () => {
  it('handles HTTP 200 Magpie, HTTP 404 negative cache, and preserves prior cache on 500', async () => {
    const dir = makeTempDir()
    const providers = [
      { id: 'magpie', name: 'Magpie', baseUrl: 'http://203.0.113.10:28425/v1', apiKey: 'k1', models: ['claude/claude-opus-5-6'] },
      { id: 'bce', name: 'Soul BCE', baseUrl: 'https://gateway.example.com/bce/v1', apiKey: 'k2', models: ['gpt-5'] },
    ]

    let calls = []
    const fetchMock = async (url) => {
      calls.push(url)
      if (url.includes('203.0.113.10')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => LIVE_MAGPIE_PAYLOAD }
      }
      return { ok: false, status: 404, headers: new Headers({ 'content-type': 'text/plain' }) }
    }

    const res1 = await refreshSupplierQuotas(providers, { dataDir: dir, fetchImpl: fetchMock, now: NOW })
    assert.equal(res1.supportedCount, 1)
    assert.equal(res1.providers.magpie.supported, true)
    assert.equal(res1.providers.bce.supported, false)
    assert.equal(calls.length, 2)

    // Within TTL: no new fetches
    calls = []
    await refreshSupplierQuotas(providers, { dataDir: dir, fetchImpl: fetchMock, now: NOW + 1000 })
    assert.equal(calls.length, 0)

    // After supported TTL but within unsupported TTL: only probe magpie
    const fetch500 = async (url) => {
      calls.push(url)
      return { ok: false, status: 500 }
    }
    const res2 = await refreshSupplierQuotas(providers, {
      dataDir: dir,
      fetchImpl: fetch500,
      now: NOW + SUPPLIER_QUOTA_CACHE_TTL_MS + 1000,
    })
    assert.equal(calls.length, 1)
    assert.ok(calls[0].includes('203.0.113.10'))
    // Preserves previous supported channels on 500
    assert.equal(res2.providers.magpie.supported, true)
    assert.equal(res2.providers.magpie.error, 'HTTP 500')
    assert.ok(res2.providers.magpie.channels.length > 0)

    // force: true probes both again
    calls = []
    await refreshSupplierQuotas(providers, {
      dataDir: dir,
      force: true,
      fetchImpl: fetchMock,
      now: NOW + SUPPLIER_QUOTA_CACHE_TTL_MS + 2000,
    })
    assert.equal(calls.length, 2)

    // After unsupported TTL, bce is eligible again
    const disk = readSupplierQuotaCache(dir)
    assert.equal(disk.providers.magpie.supported, true)
    assert.ok(SUPPLIER_QUOTA_UNSUPPORTED_TTL_MS > SUPPLIER_QUOTA_CACHE_TTL_MS)
  })

  it('probeSupplierQuota returns ok: false on network timeout', async () => {
    const res = await probeSupplierQuota(
      { id: 'slow', name: 'Slow', baseUrl: 'http://example.com/v1', apiKey: 'k' },
      {
        fetchImpl: () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        now: NOW,
      },
    )
    assert.equal(res.ok, false)
    assert.equal(res.error, 'timeout')
  })
})

describe('lookupSupplierModelQuota', () => {
  it('resolves effort suffixes and credit balance fallback', () => {
    const parsed = parseMagpieQuotasPayload(
      {
        data: [
          LIVE_MAGPIE_PAYLOAD.data[0],
          LIVE_MAGPIE_PAYLOAD.data[1], // 0% remaining + 39916.66 credits
          LIVE_MAGPIE_PAYLOAD.data[4],
        ],
      },
      ['claude/claude-opus-5-6', 'codex/gpt-6.3-astra', 'zhipu/glm-5.4'],
      NOW,
    )
    const quotaCache = {
      updatedAt: NOW,
      providers: {
        magpie: {
          ok: true,
          supported: true,
          fetchedAt: NOW,
          channels: parsed.channels,
          byModel: parsed.byModel,
        },
      },
    }

    const claude = lookupSupplierModelQuota('claude/claude-opus-5-6-max', 'magpie', { quotaCache, now: NOW })
    assert.equal(claude.found, true)
    assert.equal(claude.remainingFraction, 0.74)
    assert.equal(claude.exhausted, false)

    const codex = lookupSupplierModelQuota('magpie::codex/gpt-6.3-astra-high', undefined, { quotaCache, now: NOW })
    assert.equal(codex.found, true)
    assert.equal(codex.hasCreditBalance, true)
    assert.equal(codex.exhausted, false)
    assert.equal(codex.balanceSummary, '39916.66 credits')

    const zhipu = lookupSupplierModelQuota('zhipu/glm-5.4-low', 'magpie', { quotaCache, now: NOW })
    assert.equal(zhipu.found, true)
    assert.equal(zhipu.remainingFraction, 0.99)

    const missing = lookupSupplierModelQuota('unknown/model', 'magpie', { quotaCache, now: NOW })
    assert.equal(missing.found, false)
  })
})

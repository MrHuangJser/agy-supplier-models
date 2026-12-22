import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createContext, runInContext } from 'node:vm'
import { it } from 'node:test'
import { createLocale, readPreferredLocale } from '../i18n.mjs'
import { EN, EN_DIAGNOSTICS } from '../i18n-en.mjs'
import { VI, VI_DIAGNOSTICS } from '../i18n-vi.mjs'
import { renderSidePanel } from '../main.mjs'

function loadPanel(preference, browserLanguage, savedUiLang = '') {
  const html = renderSidePanel(preference)
  const nodes = new Map()
  const createElement = () => ({
    children: [],
    append(...children) { this.children.push(...children) },
    appendChild(child) { this.append(child) },
    addEventListener() {},
  })
  const document = {
    createElement,
    documentElement: {},
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, createElement())
      return nodes.get(selector)
    },
    getElementById(id) { return this.querySelector('#' + id) },
  }
  const localStorage = {
    getItem: key => (key === 'agy-powertools-language' && savedUiLang ? savedUiLang : null),
  }
  // Register the real panel controls without starting the polling loop.
  const script = /<script>\n([\s\S]*?)\n<\/script>/.exec(html)[1].split(/\ntick\(/)[0]
  const context = createContext({ document, window: {}, navigator: { language: browserLanguage }, localStorage, location: { search: '' }, URLSearchParams })
  runInContext(script, context)
  return { html, document, nodes }
}

it('preserves Simplified Chinese headings and 3-card controls as default fallback', () => {
  const { document, nodes } = loadPanel(undefined, 'de-DE')
  assert.equal(document.documentElement.lang, 'zh-CN')
  assert.equal(document.title, '供应商模型控制台')
  assert.equal(nodes.get('#panelTitle').textContent, '供应商模型控制台')
  assert.equal(nodes.get('#hybridTitle').textContent, '原生混合网关 (OAuth + 第三方共存)')
  assert.equal(nodes.get('#hybridBox').textContent, '读取状态中…')
  assert.equal(nodes.get('#providersTitle').textContent, '供应商与模型管理')
  assert.equal(nodes.get('#addProviderBtn').textContent, '+ 添加供应商')
  assert.equal(nodes.get('#healthTitle').textContent, '模型状态')
  assert.equal(nodes.get('#probeAll').textContent, '全部测速')
  assert.equal(nodes.get('#resetHealth').textContent, '重置状态')
})

it('renders English UI automatically when browser or config locale is en', () => {
  const { document, nodes } = loadPanel(undefined, 'en-US')
  assert.equal(document.documentElement.lang, 'en')
  assert.equal(document.title, 'Supplier Models Console')
  assert.equal(nodes.get('#panelTitle').textContent, 'Supplier Models Console')
  assert.equal(nodes.get('#hybridTitle').textContent, 'Native Hybrid Gateway (OAuth + Third-Party Coexistence)')
  assert.equal(nodes.get('#providersTitle').textContent, 'Providers & Models')
  assert.equal(nodes.get('#addProviderBtn').textContent, '+ Add Provider')
  assert.equal(nodes.get('#healthTitle').textContent, 'Model Status')
  assert.equal(nodes.get('#probeAll').textContent, 'Probe All')
  assert.equal(nodes.get('#resetHealth').textContent, 'Reset Status')
  assert.equal(loadPanel('en', 'zh-CN').nodes.get('#panelTitle').textContent, 'Supplier Models Console')
  assert.equal(loadPanel('zh-CN', 'en-US').nodes.get('#panelTitle').textContent, '供应商模型控制台')
  assert.equal(loadPanel(undefined, 'zh-CN', 'en').document.documentElement.lang, 'en')
})

it('uses the saved locale before the browser, and falls back safely', async () => {
  // Use an isolated config fixture, never the real plugin data directory.
  const config = new URL('./fixtures/locale-config.json', import.meta.url)
  assert.equal(JSON.parse(await readFile(config, 'utf8')).locale, 'vi')
  const saved = readPreferredLocale(config)
  assert.equal(loadPanel(saved, 'zh-CN').document.documentElement.lang, 'vi')
  assert.equal(loadPanel(undefined, 'vi-VN').nodes.get('#probeAll').textContent, 'Đo tốc độ tất cả mô hình')
  assert.equal(loadPanel('zh-CN', 'vi-VN').nodes.get('#probeAll').textContent, '全部测速')
  assert.equal(loadPanel('fr-FR', 'vi-VN').document.documentElement.lang, 'vi')
  assert.equal(loadPanel('fr-FR', 'de-DE').document.documentElement.lang, 'zh-CN')
  assert.equal(readPreferredLocale(new URL('./missing-fixture', import.meta.url)), '')
  assert.ok(!renderSidePanel('</script><script>untrusted()</script>').includes('untrusted()'))
})

it('has 100% key parity across main.mjs t() calls, EN, and VI catalogs', async () => {
  const mainSource = await readFile(new URL('../main.mjs', import.meta.url), 'utf8')
  const usedKeys = new Set()
  for (const m of mainSource.matchAll(/\bt\(\s*(["'])((?:\\.|(?!\1).)*)\1/g)) {
    usedKeys.add(m[2])
  }
  const initLabelsMatch = mainSource.match(/Object\.entries\((\{[^\n]+\})\)/)
  assert.ok(initLabelsMatch, 'initial label map should exist in main.mjs')
  for (const label of Object.values(JSON.parse(initLabelsMatch[1]))) {
    usedKeys.add(label)
  }

  for (const key of usedKeys) {
    assert.ok(Object.hasOwn(EN, key), `Missing EN translation for key: ${key}`)
    assert.ok(Object.hasOwn(VI, key), `Missing VI translation for key: ${key}`)
  }
  assert.deepEqual(Object.keys(EN).sort(), Object.keys(VI).sort(), 'EN and VI message keys must match')
  assert.deepEqual(Object.keys(EN_DIAGNOSTICS).sort(), Object.keys(VI_DIAGNOSTICS).sort(), 'EN and VI diagnostic keys must match')
})

it('translates display diagnostics cleanly in en and vi without placeholder typos or stray quotes', () => {
  const zh = createLocale('zh-CN')
  const en = createLocale('en')
  const vi = createLocale('vi')
  const source = '供应商流式响应空闲超时（90 秒无新数据）'
  assert.equal(zh.diagnostic(source), source)
  assert.equal(en.diagnostic(source), 'Supplier stream idle timeout (90s without new data)')
  assert.equal(vi.diagnostic(source), 'Luồng phản hồi của nhà cung cấp đã hết thời gian chờ (90 giây không có dữ liệu mới)')
  assert.equal(en.diagnostic('Unknown upstream error'), 'Unknown upstream error')
  assert.equal(en.t('{0} 个 (M1500+)', 5), '5 (M1500+)')
  assert.equal(vi.t('{0} 条', '10,827'), '10,827 mục')

  for (const [name, dict] of [['EN', EN], ['EN_DIAG', EN_DIAGNOSTICS], ['VI', VI], ['VI_DIAG', VI_DIAGNOSTICS]]) {
    for (const [key, val] of Object.entries(dict)) {
      assert.equal(val.includes('}}'), false, `${name}[${key}] has stray double brace: ${val}`)
      assert.equal(/^'.*'$/.test(val), false, `${name}[${key}] has accidental wrapping quotes: ${val}`)
    }
  }
})

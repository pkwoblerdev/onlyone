'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.join(__dirname, '..')
const WidgetsSlot = require(path.join(ROOT, 'src', 'renderer', 'widgets-slot.js'))

function makeDomStub() {
  function makeEl(tag) {
    return {
      tagName: String(tag).toUpperCase(),
      className: '',
      attributes: {},
      children: [],
      dataset: {},
      style: {},
      value: '',
      hidden: false,
      _text: '',
      _html: '',
      listeners: {},
      setAttribute(k, v) { this.attributes[k] = String(v) },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null },
      removeAttribute(k) { delete this.attributes[k] },
      appendChild(child) { this.children.push(child); return child },
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn) },
      set textContent(v) { this._text = String(v ?? '') },
      get textContent() { return this._text },
      set innerHTML(v) { this._html = String(v ?? ''); if (!v) this.children = [] },
      get innerHTML() { return this._html },
      contentWindow: { postMessage() {} }
    }
  }
  return {
    doc: {
      createElement: makeEl,
      documentElement: { dataset: { theme: 'dark' } }
    },
    makeEl
  }
}

function findAll(node, pred, out = []) {
  if (!node) return out
  if (pred(node)) out.push(node)
  for (const child of node.children || []) findAll(child, pred, out)
  return out
}

let passed = 0
let failed = 0
const pending = []

function test(name, fn) {
  pending.push((async () => {
    try {
      await fn()
      console.log(`  ok  ${name}`)
      passed++
    } catch (err) {
      console.error(`FAIL ${name}: ${err.stack || err.message}`)
      failed++
    }
  })())
}

test('renders cache hit %, $/ход, and harness profile with — fallback when telemetry is missing', () => {
  const { doc, makeEl } = makeDomStub()
  const container = makeEl('aside')
  const slot = WidgetsSlot.create({ container, document: doc, t: s => s })
  slot.setWidgets([])

  const flow = findAll(container, el => el.dataset?.blockId === 'flow')[0]
  assert.ok(flow, 'flow card must render')

  const cacheHitPct = findAll(flow, el => el.dataset?.role === 'flow-cache-hit-pct')[0]
  const costPerTurn = findAll(flow, el => el.dataset?.role === 'flow-cost-per-turn')[0]
  const harnessProfile = findAll(flow, el => el.dataset?.role === 'flow-harness-profile')[0]

  assert.ok(cacheHitPct, 'flow-cache-hit-pct cell must exist')
  assert.ok(costPerTurn, 'flow-cost-per-turn cell must exist')
  assert.ok(harnessProfile, 'flow-harness-profile cell must exist')

  assert.equal(cacheHitPct.textContent, '—')
  assert.equal(costPerTurn.textContent, '—')
  assert.equal(harnessProfile.textContent, '—')
})

test('formats cacheHitPct, costPerTurn/costUsd, and harnessProfile from tokens telemetry', () => {
  const { doc, makeEl } = makeDomStub()
  const container = makeEl('aside')
  const slot = WidgetsSlot.create({ container, document: doc, t: s => s })
  slot.setWidgets([])

  slot.publishData('tokens', {
    savedTokens: 2400,
    cacheHits: 12,
    totalCachedTokens: 8100,
    cacheHitPct: 84.4,
    costPerTurn: 0.002,
    harnessProfile: 'thin'
  })

  const flow = findAll(container, el => el.dataset?.blockId === 'flow')[0]
  const cacheHitPct = findAll(flow, el => el.dataset?.role === 'flow-cache-hit-pct')[0]
  const costPerTurn = findAll(flow, el => el.dataset?.role === 'flow-cost-per-turn')[0]
  const harnessProfile = findAll(flow, el => el.dataset?.role === 'flow-harness-profile')[0]

  assert.equal(cacheHitPct.textContent, '84%')
  assert.equal(costPerTurn.textContent, '$0.002')
  assert.equal(harnessProfile.textContent, 'thin')
  assert.equal(harnessProfile.getAttribute('data-profile'), 'thin')

  slot.publishData('tokens', {
    cacheHitPct: 0,
    costUsd: 0,
    harnessProfile: 'guided'
  })
  assert.equal(cacheHitPct.textContent, '0%')
  assert.equal(costPerTurn.textContent, '$0.00')
  assert.equal(harnessProfile.textContent, 'guided')
  assert.equal(harnessProfile.getAttribute('data-profile'), 'guided')

  slot.publishData('tokens', {
    cacheHitPct: -5,
    costPerTurn: 'not-a-number',
    harnessProfile: 'unknown-tier'
  })
  assert.equal(cacheHitPct.textContent, '—')
  assert.equal(costPerTurn.textContent, '—')
  assert.equal(harnessProfile.textContent, '—')
  assert.equal(harnessProfile.getAttribute('data-profile'), null)
})

test('accepts initial state.harnessProfile and budget/harness topic updates', () => {
  const { doc, makeEl } = makeDomStub()
  const container = makeEl('aside')
  const slot = WidgetsSlot.create({
    container,
    document: doc,
    t: s => s,
    state: { harnessProfile: 'balanced' }
  })
  slot.setWidgets([])

  const flow = findAll(container, el => el.dataset?.blockId === 'flow')[0]
  const harnessProfile = findAll(flow, el => el.dataset?.role === 'flow-harness-profile')[0]
  const costPerTurn = findAll(flow, el => el.dataset?.role === 'flow-cost-per-turn')[0]

  assert.equal(harnessProfile.textContent, 'balanced')

  slot.publishData('budget', { costUsd: 0.15 })
  assert.equal(costPerTurn.textContent, '$0.15')

  slot.publishData('harness', { harnessProfile: 'thin' })
  assert.equal(harnessProfile.textContent, 'thin')
})

test('i18n.js provides RU/EN keys for flow telemetry without duplicate keys', () => {
  const i18nPath = path.join(ROOT, 'src', 'renderer', 'i18n.js')
  const i18nCode = fs.readFileSync(i18nPath, 'utf8')
  const sandbox = { window: {} }
  vm.createContext(sandbox)
  vm.runInContext(i18nCode, sandbox)

  const en = sandbox.window.__I18N__?.en
  assert.ok(en, 'window.__I18N__.en must exist')
  assert.equal(en['Кэш-хит %'], 'Cache hit %')
  assert.equal(en['$/ход'], '$/turn')
  assert.equal(en['Профиль'], 'Profile')

  const enBlockStart = i18nCode.indexOf('en:')
  const keys = [...i18nCode.slice(enBlockStart).matchAll(/^\s*'((?:\\'|[^'])+)'\s*:/gm)].map(m => m[1])
  const seen = new Set()
  const dups = []
  for (const k of keys) {
    if (seen.has(k)) dups.push(k)
    seen.add(k)
  }
  assert.deepEqual(dups, [], `duplicate i18n keys found: ${dups.join(', ')}`)
})

test('widgets-slot.css uses only CSS tokens without hardcoded color literals', () => {
  const css = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'widgets-slot.css'), 'utf8')
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(css), false, 'widgets-slot.css must not contain hex colors')
  assert.equal(/\brgba?\s*\(/.test(css), false, 'widgets-slot.css must not contain rgb()/rgba() literals')
  assert.equal(/\bhsla?\s*\(/.test(css), false, 'widgets-slot.css must not contain hsl()/hsla() literals')
})

Promise.all(pending).then(() => {
  console.log(`\nflow-telemetry-ui: ${passed} passed, ${failed} failed`)
  process.exit(failed > 0 ? 1 : 0)
})

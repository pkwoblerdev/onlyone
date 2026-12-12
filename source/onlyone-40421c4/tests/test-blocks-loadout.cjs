'use strict'

const assert = require('node:assert/strict')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const WidgetsSlot = require(path.join(ROOT, 'src', 'renderer', 'widgets-slot.js'))

function makeDomStub() {
  const created = []
  function makeEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: '',
      attributes: {},
      children: [],
      dataset: {},
      style: {},
      value: '',
      checked: false,
      hidden: false,
      _text: '',
      _html: '',
      listeners: {},
      setAttribute(k, v) { this.attributes[k] = String(v) },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null },
      appendChild(child) { this.children.push(child); return child },
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn) },
      dispatchEvent(ev) {
        const list = this.listeners[ev?.type || ev] || []
        for (const fn of list) fn(typeof ev === 'string' ? { type: ev, target: this } : ev)
      },
      set textContent(v) { this._text = String(v ?? '') },
      get textContent() { return this._text },
      set innerHTML(v) { this._html = String(v ?? ''); if (!v) this.children = [] },
      get innerHTML() { return this._html },
      contentWindow: { postMessage() {} }
    }
    created.push(el)
    return el
  }
  return {
    doc: {
      createElement: makeEl,
      documentElement: { dataset: { theme: 'dark' } }
    },
    makeEl,
    created
  }
}

function findAll(node, pred, out = []) {
  if (!node) return out
  if (pred(node)) out.push(node)
  for (const child of node.children || []) findAll(child, pred, out)
  return out
}

function collectText(node) {
  if (!node) return ''
  let s = node._text || ''
  for (const child of node.children || []) s += ' ' + collectText(child)
  return s.trim()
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

test('renders built-in loadout and flow blocks with graceful fallback when state is absent', () => {
  const { doc, makeEl } = makeDomStub()
  const container = makeEl('aside')
  const slot = WidgetsSlot.create({ container, document: doc, t: s => s })
  slot.setWidgets([])

  const loadout = findAll(container, el => el.dataset?.blockId === 'loadout')[0]
  const flow = findAll(container, el => el.dataset?.blockId === 'flow')[0]
  assert.ok(loadout, 'loadout built-in block must render')
  assert.ok(flow, 'flow built-in block must render')

  const select = findAll(loadout, el => el.dataset?.role === 'loadout-preset')[0]
  assert.ok(select, 'preset select must render')
  const options = findAll(select, el => el.tagName === 'OPTION')
  assert.equal(options.length, 4, 'must offer all 4 presets')
  const labels = options.map(o => o.textContent)
  assert.deepEqual(labels, [
    'Разбор проекта',
    'Проверка и фикс',
    'Интерфейс и блоки',
    'Безопасность и аудит'
  ])

  const toggle = findAll(loadout, el => el.dataset?.role === 'autoboost-toggle')[0]
  assert.ok(toggle, 'autoboost toggle must render')
  assert.equal(toggle.getAttribute('role'), 'switch')

  const xpBars = findAll(loadout, el => el.getAttribute('role') === 'progressbar')
  assert.ok(xpBars.length >= 3, 'fallback preset must render skill XP progress bars')
  const loadoutText = collectText(loadout)
  assert.ok(loadoutText.includes('Ур.'), 'skill level must be displayed')
  assert.ok(loadoutText.includes('XP'), 'skill XP must be displayed')

  const savedEl = findAll(flow, el => el.dataset?.role === 'flow-saved')[0]
  const cacheEl = findAll(flow, el => el.dataset?.role === 'flow-cache')[0]
  const checksEl = findAll(flow, el => el.dataset?.role === 'flow-checks')[0]
  assert.ok(savedEl && cacheEl && checksEl, 'flow block must render saved, cache, and checks fields')
})

test('switches loadout preset and autoboost toggle and updates XP bars', () => {
  const { doc, makeEl } = makeDomStub()
  const container = makeEl('aside')
  const changes = []
  const slot = WidgetsSlot.create({
    container,
    document: doc,
    t: s => s,
    onLoadoutChange: next => changes.push(next)
  })
  slot.setWidgets([])

  const select = findAll(container, el => el.dataset?.role === 'loadout-preset')[0]
  select.value = 'security-audit'
  select.dispatchEvent({ type: 'change', target: select })

  assert.equal(changes.length, 1)
  assert.equal(changes[0].presetId, 'security-audit')

  const loadoutAfterPreset = findAll(container, el => el.dataset?.blockId === 'loadout')[0]
  assert.ok(collectText(loadoutAfterPreset).includes('Аудит секретов'), 'switching preset updates displayed skills')

  const toggle = findAll(loadoutAfterPreset, el => el.dataset?.role === 'autoboost-toggle')[0]
  const prevChecked = toggle.getAttribute('aria-checked')
  toggle.dispatchEvent({ type: 'click', target: toggle })
  assert.equal(changes.length, 2)
  assert.notEqual(String(changes[1].autoboost), prevChecked)
})

test('escapes XSS payloads in skill names and statuses using textContent without innerHTML', () => {
  const { doc, makeEl } = makeDomStub()
  const container = makeEl('aside')
  const slot = WidgetsSlot.create({ container, document: doc, t: s => s })
  const xssName = '<img src=x onerror=alert(1)>'
  const xssStatus = '<script>alert(2)</script>'
  slot.setLoadoutState({
    presetId: 'check-and-fix',
    autoboost: true,
    skills: [
      { id: 'evil', name: xssName, level: 9, xp: 150, maxXp: 100, efficiency: 120, status: xssStatus }
    ]
  })

  const loadout = findAll(container, el => el.dataset?.blockId === 'loadout')[0]
  const skillNameEl = findAll(loadout, el => el.className.includes('blocks-skill-name'))[0]
  assert.equal(skillNameEl.textContent, xssName)
  assert.equal(skillNameEl._html, '', 'must not inject skill name via innerHTML')

  const xpFill = findAll(loadout, el => el.className.includes('blocks-skill-xp-fill'))[0]
  assert.equal(xpFill.style.width, '100%', 'XP bar width must clamp at 100%')

  const effEl = findAll(loadout, el => el.className.includes('blocks-skill-eff'))[0]
  assert.ok(effEl.textContent.includes(xssStatus))
  assert.equal(effEl._html, '', 'must not inject status via innerHTML')
})

test('updates flow block from tokenSaverStats / telemetry and handles empty or malformed data', () => {
  const { doc, makeEl } = makeDomStub()
  const container = makeEl('aside')
  const slot = WidgetsSlot.create({ container, document: doc, t: s => s })
  slot.setWidgets([])

  slot.publishData('tokens', null)
  slot.publishData('checks', undefined)

  slot.publishData('tokens', { savedTokens: 1450, cacheHits: 7, totalCachedTokens: 3200 })
  slot.publishData('checks', { passed: 4, failed: 0, total: 4 })

  const flow = findAll(container, el => el.dataset?.blockId === 'flow')[0]
  const savedEl = findAll(flow, el => el.dataset?.role === 'flow-saved')[0]
  const cacheEl = findAll(flow, el => el.dataset?.role === 'flow-cache')[0]
  const checksEl = findAll(flow, el => el.dataset?.role === 'flow-checks')[0]

  assert.ok(savedEl.textContent.includes('1') && savedEl.textContent.includes('450'), 'savedTokens formatted')
  assert.ok(cacheEl.textContent.includes('7'), 'cacheHits displayed')
  assert.ok(checksEl.textContent.includes('4/4'), 'checks status displayed')
  assert.equal(checksEl.getAttribute('data-tone'), 'ok')
})

test('connect() supports toggle() and keeps container hidden on empty chat until toggled', async () => {
  const { doc, makeEl } = makeDomStub()
  const container = makeEl('aside')
  container.hidden = true
  const toggleBtn = makeEl('button')
  const toggledCalls = []

  const api = {
    uiWidgetsList: async () => [],
    uiWidgetsRemove: async () => ({ ok: true }),
    uiWidgetsData: async () => ({ tokens: { savedTokens: 300, cacheHits: 2 } }),
    tokenSaverStats: async () => ({ savedTokens: 300, cacheHits: 2 })
  }

  const prevDoc = globalThis.document
  globalThis.document = doc
  try {
    WidgetsSlot.connect({
      container,
      toggleButton: toggleBtn,
      api,
      t: s => s,
      onToggle: open => toggledCalls.push(open)
    })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(container.hidden, true, 'empty chat must keep #widgetsSlot hidden by default')
    assert.equal(toggleBtn.getAttribute('aria-pressed'), 'false')

    toggleBtn.dispatchEvent({ type: 'click', target: toggleBtn })
    assert.equal(container.hidden, false, 'clicking toggle button opens #widgetsSlot')
    assert.equal(toggleBtn.getAttribute('aria-pressed'), 'true')
    assert.deepEqual(toggledCalls, [true])

    WidgetsSlot.syncChat('chat-2')
    await new Promise(r => setTimeout(r, 0))
    assert.equal(container.hidden, false, 'user-opened slot stays visible across empty chat sync')

    toggleBtn.dispatchEvent({ type: 'click', target: toggleBtn })
    assert.equal(container.hidden, true, 'clicking toggle button again closes #widgetsSlot')
    assert.equal(toggleBtn.getAttribute('aria-pressed'), 'false')
    assert.deepEqual(toggledCalls, [true, false])
  } finally {
    globalThis.document = prevDoc
  }
})

Promise.all(pending).then(() => {
  console.log(JSON.stringify({ ok: failed === 0, passed, failed }))
  process.exit(failed ? 1 : 0)
})

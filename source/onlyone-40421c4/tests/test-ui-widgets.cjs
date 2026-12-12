'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const MAIN_PATH = path.join(ROOT, 'src', 'main', 'ui-widgets.cjs')
const RENDERER_JS_PATH = path.join(ROOT, 'src', 'renderer', 'widgets-slot.js')
const RENDERER_CSS_PATH = path.join(ROOT, 'src', 'renderer', 'widgets-slot.css')

const {
  uiWidgetToolSchema,
  createWidgetService,
  buildWidgetDocument,
  defaultTokenSaverWidget,
  MAX_WIDGETS,
  MAX_HTML_BYTES,
  DATA_TOPICS
} = require(MAIN_PATH)

const WidgetsSlot = require(RENDERER_JS_PATH)

function makeMemoryStorage(initial = null) {
  const map = new Map()
  if (initial !== null) map.set('ui_widgets', initial)
  return {
    get(key, fallback) {
      return map.has(key) ? map.get(key) : fallback
    },
    set(key, value) {
      map.set(key, value)
    },
    _map: map
  }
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
      console.error(`ПРОВАЛ ${name}: ${err.stack || err.message}`)
      failed++
    }
  })())
}

test('uiWidgetToolSchema defines ui_widget with required actions and fields', () => {
  assert.equal(uiWidgetToolSchema.type, 'function')
  assert.equal(uiWidgetToolSchema.function.name, 'ui_widget')
  const props = uiWidgetToolSchema.function.parameters.properties
  assert.deepEqual(props.action.enum, ['create', 'update', 'remove', 'list'])
  assert.deepEqual(props.surface.enum, ['right', 'desk'])
  assert.deepEqual(props.dataTopics.items.enum, ['tokens', 'budget', 'agents', 'processes', 'files'])
  assert.ok(props.id)
  assert.ok(props.title)
  assert.ok(props.html)
})

test('createWidgetService CRUD + persistence + limits (max 12, 64KB HTML)', () => {
  assert.equal(MAX_WIDGETS, 12)
  assert.equal(MAX_HTML_BYTES, 64 * 1024)
  assert.deepEqual(DATA_TOPICS, ['tokens', 'budget', 'agents', 'processes', 'files'])

  const storage = makeMemoryStorage()
  const svc = createWidgetService({ storage })
  assert.deepEqual(svc.list(), [])

  const w1 = svc.create({
    id: 'w-1',
    title: 'Active Agents',
    surface: 'right',
    html: '<div>Agents</div>',
    dataTopics: ['agents']
  })
  assert.equal(w1.id, 'w-1')
  assert.equal(w1.surface, 'right')
  assert.deepEqual(w1.dataTopics, ['agents'])
  assert.equal(svc.list().length, 1)

  // Reload from same storage verifies persistence
  const svc2 = createWidgetService({ storage })
  assert.equal(svc2.list().length, 1)
  assert.equal(svc2.get('w-1').title, 'Active Agents')

  // Update
  const updated = svc2.update('w-1', { title: 'Live Agents', surface: 'desk', dataTopics: ['agents', 'processes'] })
  assert.equal(updated.title, 'Live Agents')
  assert.equal(updated.surface, 'desk')
  assert.deepEqual(updated.dataTopics, ['agents', 'processes'])

  // Validation errors
  assert.throws(() => svc2.create({ id: '../bad', title: 'X', surface: 'right', html: '<b>x</b>' }))
  assert.throws(() => svc2.create({ id: 'bad-surf', title: 'X', surface: 'left', html: '<b>x</b>' }))
  assert.throws(() => svc2.create({ id: 'bad-topic', title: 'X', surface: 'right', html: '<b>x</b>', dataTopics: ['secrets'] }))
  assert.throws(() => svc2.create({ id: 'too-big', title: 'X', surface: 'right', html: 'a'.repeat(MAX_HTML_BYTES + 1) }))

  // Max 12 widgets
  for (let i = 2; i <= 12; i++) {
    svc2.create({ id: `w-${i}`, title: `Widget ${i}`, surface: 'right', html: `<p>${i}</p>`, dataTopics: ['tokens'] })
  }
  assert.equal(svc2.list().length, 12)
  assert.throws(() => svc2.create({ id: 'w-13', title: 'Overflow', surface: 'right', html: '<p>13</p>' }))

  // Remove frees slot
  assert.equal(svc2.remove('w-12'), true)
  assert.equal(svc2.list().length, 11)
  assert.equal(svc2.remove('w-12'), false)
  svc2.create({ id: 'w-13', title: 'Fits Now', surface: 'right', html: '<p>13</p>' })
  assert.equal(svc2.list().length, 12)
})

test('createWidgetService handleToolCall dispatches list, create, update, remove', () => {
  const svc = createWidgetService({ storage: makeMemoryStorage() })
  const created = svc.handleToolCall({
    action: 'create',
    id: 'budget-card',
    title: 'Budget',
    surface: 'right',
    html: '<div>Budget</div>',
    dataTopics: ['budget']
  })
  assert.equal(created.ok, true)
  assert.equal(created.widget.id, 'budget-card')

  const listed = svc.handleToolCall({ action: 'list', surface: 'right' })
  assert.equal(listed.ok, true)
  assert.equal(listed.widgets.length, 1)

  const updated = svc.handleToolCall({ action: 'update', id: 'budget-card', title: 'Task Budget' })
  assert.equal(updated.ok, true)
  assert.equal(updated.widget.title, 'Task Budget')

  const removed = svc.handleToolCall({ action: 'remove', id: 'budget-card' })
  assert.equal(removed.ok, true)
  assert.equal(svc.list().length, 0)
})

test('buildWidgetDocument injects CSP, tokens.css vars, and OnlyoneWidget bridge', () => {
  const doc = buildWidgetDocument(
    { id: 'demo', title: 'Demo <script>', html: '<div id="box">Hi</div>', dataTopics: ['tokens'] },
    { '--bg': '#1c1917', '--accent': '#ff8a50', '--bad': '</style><script>alert(1)</script>' }
  )
  assert.match(doc, /Content-Security-Policy/i)
  assert.match(doc, /default-src 'none'/)
  assert.match(doc, /script-src 'unsafe-inline'/)
  assert.match(doc, /base-uri 'none'/)
  assert.match(doc, /form-action 'none'/)

  for (const token of ['--bg', '--bg-raised', '--ink', '--ink-2', '--ink-3', '--accent', '--viz-in', '--viz-out', '--viz-cache', '--ok', '--warn', '--danger', '--line', '--font-ui']) {
    assert.ok(doc.includes(token), `missing token ${token}`)
  }
  assert.ok(!doc.includes('</style><script>alert(1)</script>'), 'CSS injection must be sanitized')
  assert.match(doc, /window\.OnlyoneWidget/)
  assert.match(doc, /onData/)
  assert.match(doc, /postMessage|addEventListener\(['"]message['"]/)
  assert.ok(doc.includes('<div id="box">Hi</div>'))
})

test('defaultTokenSaverWidget provides valid sample using viz tokens and OnlyoneWidget', () => {
  const sample = defaultTokenSaverWidget()
  assert.equal(sample.surface, 'right')
  assert.ok(sample.dataTopics.includes('tokens'))
  assert.ok(sample.html.includes('--viz-in'))
  assert.ok(sample.html.includes('--viz-out'))
  assert.ok(sample.html.includes('--viz-cache'))
  assert.ok(sample.html.includes('OnlyoneWidget.onData'))

  const svc = createWidgetService({ storage: makeMemoryStorage() })
  const saved = svc.create(sample)
  const doc = buildWidgetDocument(saved)
  assert.ok(doc.includes('OnlyoneWidget'))
})

test('widgets-slot.css uses only tokens.css variables (no hardcoded colors) and balanced braces', () => {
  const css = fs.readFileSync(RENDERER_CSS_PATH, 'utf8')
  const open = (css.match(/\{/g) || []).length
  const close = (css.match(/\}/g) || []).length
  assert.equal(open, close, 'CSS braces must match')
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), 'CSS must not hardcode hex colors')
  assert.ok(!/\brgba?\s*\(/i.test(css), 'CSS must not hardcode rgb/rgba colors')
  assert.ok(!/\bhsla?\s*\(/i.test(css), 'CSS must not hardcode hsl/hsla colors')

  const tokensCss = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'tokens.css'), 'utf8')
  const declared = new Set([...tokensCss.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map(m => m[1]))
  const used = [...css.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map(m => m[1])
  for (const name of used) {
    assert.ok(declared.has(name), `Token ${name} used in widgets-slot.css must be declared in tokens.css`)
  }
})

test('widgets-slot.js mounts sandboxed iframes, translates via t(), and posts telemetry', () => {
  const posted = []
  const createdEls = []
  function makeEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      attributes: {},
      children: [],
      dataset: {},
      style: {},
      _text: '',
      _html: '',
      listeners: {},
      setAttribute(k, v) { this.attributes[k] = String(v) },
      getAttribute(k) { return this.attributes[k] ?? null },
      appendChild(child) { this.children.push(child); return child },
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn) },
      set textContent(v) { this._text = String(v) },
      get textContent() { return this._text },
      set innerHTML(v) { this._html = String(v); if (!v) this.children = [] },
      get innerHTML() { return this._html },
      contentWindow: {
        postMessage(msg, targetOrigin) {
          posted.push({ msg, targetOrigin })
        }
      }
    }
    createdEls.push(el)
    return el
  }

  const container = makeEl('div')
  const docStub = { createElement: makeEl }
  const tCalls = []
  const t = (s) => { tCalls.push(s); return `[${s}]` }

  const slot = WidgetsSlot.create({
    container,
    document: docStub,
    t,
    buildDocument: (w) => buildWidgetDocument(w),
    onRemove: () => {}
  })

  slot.setWidgets([
    { id: 'w1', title: 'Tokens', surface: 'right', html: '<p>ok</p>', dataTopics: ['tokens'] },
    { id: 'w2', title: 'Desk Only', surface: 'desk', html: '<p>desk</p>', dataTopics: ['agents'] }
  ])

  const iframes = createdEls.filter(e => e.tagName === 'IFRAME')
  assert.equal(iframes.length, 1, 'only right-surface widgets mount in right slot')
  assert.equal(iframes[0].getAttribute('sandbox'), 'allow-scripts')
  assert.ok(iframes[0].getAttribute('srcdoc').includes('OnlyoneWidget'))
  assert.ok(tCalls.length > 0, 't() should be used for user-facing strings')

  slot.publishData('tokens', { input: 1200, output: 300, cached: 900 })
  assert.equal(posted.length, 1)
  assert.equal(posted[0].msg.type, 'onlyone:widget-data')
  assert.equal(posted[0].msg.topic, 'tokens')
  assert.deepEqual(posted[0].msg.data, { input: 1200, output: 300, cached: 900 })
  assert.equal(posted[0].targetOrigin, '*')
})

test('createWidgetService.get matches case-insensitively with exact match first', () => {
  const svc = createWidgetService({ storage: makeMemoryStorage() })
  svc.create({ id: 'MyWidget', title: 'Mixed', surface: 'right', html: '<p>mixed</p>' })
  assert.equal(svc.get('MyWidget').title, 'Mixed')
  assert.equal(svc.get('mywidget').title, 'Mixed')

  svc.create({ id: 'mywidget', title: 'Lower', surface: 'right', html: '<p>lower</p>' })
  assert.equal(svc.get('MyWidget').title, 'Mixed')
  assert.equal(svc.get('mywidget').title, 'Lower')
})

test('buildWidgetDocument strips </style from tokensCss, blocks /* */ in CSS values, and authenticates postMessage', () => {
  const vm = require('node:vm')
  const doc = buildWidgetDocument(
    { id: 'sec-1', title: 'Sec', html: '<div>ok</div>', dataTopics: ['tokens'] },
    { '--bg': '#111 /* </style><script>alert(1)</script> */', '--accent': '#ff0000' },
    { tokensCss: ':root { --x: 1; }</STYLE><script>alert(2)</script></st</styleyle><script>alert(3)</script>' }
  )
  assert.ok(!/<\/style><script>alert/i.test(doc), 'tokensCss must not close <style>')
  assert.equal((doc.match(/<\/style/gi) || []).length, 1, 'only the real closing </style> tag may exist')
  assert.ok(!doc.includes('/* </style>'), 'sanitizeCssValue must block /* and */')
  assert.ok(doc.includes('--accent: #ff0000;'))

  const scriptMatch = doc.match(/<script>\s*(\(function \(\) \{[\s\S]*?OnlyoneWidget[\s\S]*?)<\/script>/)
  assert.ok(scriptMatch, 'bridge script must exist')

  const parentWin = { name: 'parent' }
  const listeners = {}
  const win = {
    parent: parentWin,
    addEventListener(ev, fn) { (listeners[ev] ||= []).push(fn) }
  }
  vm.runInNewContext(scriptMatch[1], { window: win, Object, Array })

  const received = []
  win.OnlyoneWidget.onData('tokens', (data, topic) => received.push({ data, topic }))

  // Wrong ev.source must be rejected
  listeners.message[0]({ source: win, data: { type: 'onlyone:widget-data', widgetId: 'sec-1', topic: 'tokens', data: { bad: 1 } } })
  // Missing or mismatched widgetId must be rejected
  listeners.message[0]({ source: parentWin, data: { type: 'onlyone:widget-data', topic: 'tokens', data: { bad: 2 } } })
  listeners.message[0]({ source: parentWin, data: { type: 'onlyone:widget-data', widgetId: 'other', topic: 'tokens', data: { bad: 3 } } })
  assert.equal(received.length, 0)

  // Valid source + widgetId must be delivered
  listeners.message[0]({ source: parentWin, data: { type: 'onlyone:widget-data', widgetId: 'sec-1', topic: 'tokens', data: { ok: 1 } } })
  assert.deepEqual(received, [{ data: { ok: 1 }, topic: 'tokens' }])
})

test('defaultTokenSaverWidget reads total* and savedTokens telemetry fields as well as short aliases', () => {
  const vm = require('node:vm')
  const sample = defaultTokenSaverWidget()
  const scriptMatch = sample.html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch)

  const els = new Map()
  const getEl = id => {
    if (!els.has(id)) els.set(id, { textContent: '', style: {} })
    return els.get(id)
  }
  let onTokens = null
  const sandbox = {
    window: {
      OnlyoneWidget: {
        onData(topic, cb) { if (topic === 'tokens') onTokens = cb }
      }
    },
    document: { getElementById: getEl },
    Number,
    String,
    Math
  }
  vm.runInNewContext(scriptMatch[1], sandbox)
  assert.ok(typeof onTokens === 'function')

  onTokens({ totalInputTokens: 1200, totalOutputTokens: 300, totalCachedTokens: 800, savedTokens: 500 })
  assert.equal(getEl('valIn').textContent, '1200')
  assert.equal(getEl('valOut').textContent, '300')
  assert.equal(getEl('valCache').textContent, '800')
  assert.notEqual(getEl('savedBadge').textContent, '0% saved')

  onTokens({ input: 100, output: 20, cached: 100 })
  assert.equal(getEl('valIn').textContent, '100')
  assert.equal(getEl('valOut').textContent, '20')
  assert.equal(getEl('valCache').textContent, '100')
  assert.equal(getEl('savedBadge').textContent, '50% saved')
})

test('widgets-slot.js enforces topic allowlist, validates widget.url scheme, and syncs all 5 topics with stale chatId guard', async () => {
  const posted = []
  const createdEls = []
  function makeEl(tag) {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      attributes: {},
      children: [],
      dataset: {},
      style: {},
      _text: '',
      _html: '',
      listeners: {},
      setAttribute(k, v) { this.attributes[k] = String(v) },
      getAttribute(k) { return this.attributes[k] ?? null },
      appendChild(child) { this.children.push(child); return child },
      addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn) },
      set textContent(v) { this._text = String(v) },
      get textContent() { return this._text },
      set innerHTML(v) { this._html = String(v); if (!v) this.children = [] },
      get innerHTML() { return this._html },
      contentWindow: {
        postMessage(msg, targetOrigin) {
          posted.push({ msg, targetOrigin })
        }
      }
    }
    createdEls.push(el)
    return el
  }

  const docStub = { createElement: makeEl, documentElement: { dataset: { theme: 'dark' } } }
  const slot = WidgetsSlot.create({
    container: makeEl('div'),
    document: docStub,
    buildDocument: (w) => `FALLBACK:${w.id}`
  })

  slot.setWidgets([
    { id: 'no-topics', title: 'NoTopics', surface: 'right', html: '<p>0</p>', dataTopics: [] },
    { id: 'bad-url', title: 'BadUrl', surface: 'right', url: 'not-a-valid-url', html: '<p>bad</p>', dataTopics: ['tokens'] },
    { id: 'evil-url', title: 'EvilUrl', surface: 'right', url: 'https://evil.example/a', html: '<p>evil</p>', dataTopics: ['tokens'] },
    { id: 'good-url', title: 'GoodUrl', surface: 'right', url: 'onecode-artifact://widget-good-url/index.html', html: '<p>good</p>', dataTopics: ['tokens'] }
  ])

  const iframes = createdEls.filter(e => e.tagName === 'IFRAME')
  assert.equal(iframes[1].getAttribute('src'), null)
  assert.equal(iframes[1].getAttribute('srcdoc'), 'FALLBACK:bad-url')
  assert.equal(iframes[2].getAttribute('src'), null)
  assert.equal(iframes[2].getAttribute('srcdoc'), 'FALLBACK:evil-url')
  assert.match(iframes[3].getAttribute('src'), /^onecode-artifact:\/\/widget-good-url\/index\.html\?theme=dark$/)

  slot.publishData('tokens', { input: 10 })
  assert.ok(!posted.some(p => p.msg.widgetId === 'no-topics'), 'empty dataTopics must not receive broadcasts')
  assert.equal(posted.filter(p => p.msg.topic === 'tokens').length, 3)

  // connect + syncChat tests all 5 topics and stale chatId guard
  let resolveFirstData
  const dataCalls = []
  const telemetryPosted = []
  const connectContainer = makeEl('div')
  connectContainer.contentWindow = undefined

  // Override contentWindow tracking via makeEl
  const originalPostedLen = posted.length
  const api = {
    uiWidgetsList: async () => [
      { id: 'all-topics', title: 'All', surface: 'right', html: '<p>all</p>', dataTopics: ['tokens', 'budget', 'agents', 'processes', 'files'] }
    ],
    uiWidgetsRemove: async () => ({ ok: true }),
    uiWidgetsData: ({ chatId }) => {
      dataCalls.push(chatId)
      if (chatId === 'chat-stale') {
        return new Promise(resolve => { resolveFirstData = resolve })
      }
      return Promise.resolve({
        tokens: { totalInputTokens: 42 },
        budget: { used: 1 },
        agents: [{ id: 'a1' }],
        processes: [{ pid: 9 }],
        files: ['a.js']
      })
    }
  }
  const prevDoc = globalThis.document
  globalThis.document = docStub
  try {
    WidgetsSlot.connect({ container: connectContainer, api, t: s => s })
    await new Promise(r => setTimeout(r, 0))

    WidgetsSlot.syncChat('chat-stale')
    WidgetsSlot.syncChat('chat-fresh')
    await new Promise(r => setTimeout(r, 0))

    const afterFreshLen = posted.length
    const freshTopics = posted.slice(originalPostedLen, afterFreshLen).filter(p => p.msg.data !== null).map(p => p.msg.topic)
    for (const topic of ['tokens', 'budget', 'agents', 'processes', 'files']) {
      assert.ok(freshTopics.includes(topic), `followChat must sync topic ${topic}`)
    }

    // Resolving stale chat-stale request must NOT overwrite chat-fresh data
    resolveFirstData({ tokens: { totalInputTokens: 9999 }, processes: [{ pid: 999 }], files: ['stale.js'] })
    await new Promise(r => setTimeout(r, 0))
    assert.equal(posted.length, afterFreshLen, 'stale chatId response must be ignored')
  } finally {
    globalThis.document = prevDoc
  }
})

test('workflow template: check_failed is local, scoped per turn and counted once per completed check', async () => {
  const { getTemplateById } = require('../src/renderer/mod-templates.js')
  const modsV2Lib = require('../src/main/mods-v2.cjs')
  const { createMods } = require('../src/main/mods.cjs')
  const { createSkillAutoboost } = require('../src/main/skill-autoboost.cjs')
  const { isVerificationCommand } = require('../src/main/verification.cjs')
  let saved = null
  const service = createMods({ storage: {
    load: () => structuredClone(saved),
    save(value) { saved = structuredClone(value) }
  } })
  const preview = service.preview(getTemplateById('workflow-scenario'))
  assert.ok(preview.ok)
  assert.ok(service.commit(preview.token).ok)
  const outcomes = [], hooks = [], events = []
  const engine = createSkillAutoboost({ readSecure: () => null, writeSecure() {} })
  const source = fs.readFileSync(path.join(ROOT, 'src/main/main.js'), 'utf8')
  // Execute the event dispatcher and turn finalizer, not a second copy of their logic.
  const wrapper = source.slice(source.indexOf('async function runAgentLoop('), source.indexOf('async function runAgentLoopSteps('))
  const dispatch = source.slice(source.indexOf('const hookParts = [modHookText(preHook)'), source.indexOf("if (result.success !== false && (toolName === 'use_skill'"))
  assert.ok(dispatch && wrapper)
  const runtime = {
    steering: { open() {}, close() {} }, workspace: {}, createExecutionToolPolicy: () => ({ close() {} }),
    modsV2Lib, isVerificationCommand, ensureMods: () => service, lastUserMessage: () => 'Review',
    ensureSkillAutoboost: () => ({ recordTurnOutcome(input) { outcomes.push(engine.recordTurnOutcome(input)) } }),
    runModHook(name) { hooks.push(name) }, applyModHook() {}, modHookText: () => '',
    publishModsEvent(chat, type) { events.push([chat, type]); service.event(chat, type) }
  }
  const run = new Function(...Object.keys(runtime), wrapper + `
    async function runAgentLoopSteps(event, payload, key, signal, policy, modChecks) {
      const toolAllowed = true, fileBoundary = {ok:true}, preHookBlocked = false, notDurable = false, heldBack = false
      const changedFiles = [], preHook = null, preHookOutput = '', hookScope = {}, readTracker = null
      for (const {call, result, toolName, args} of payload.steps) {
        ${dispatch}
      }
      return {success:true}
    }
    return runAgentLoop
  `)(...Object.values(runtime))
  const step = (id, patch = {}, command = 'npm test') => ({
    call: { id }, toolName: 'run_command', args: { command }, result: { success: false, exitCode: 1, ...patch }
  })
  const steps = [step('a'), step('a'), step('b', {timedOut: true}), step('c', {aborted:true}),
    step('d', {killUnconfirmed:true}), step('e', {}, 'git status'), step('f', {exitCode:0,success:true})]
  await run({}, { chatId:'A', steps }, null, {})
  assert.deepEqual(events, [['A', 'check.failed'], ['A', 'check.passed']])
  assert.equal(hooks.filter(h => h === 'check_failed').length, 1)
  assert.equal(hooks.filter(h => h === 'check_passed').length, 1)
  assert.equal(outcomes.length, 1)
  assert.equal(outcomes[0].xpAwarded, 30) // 5 local XP for the outcome + 25 from boost-on-fail
  assert.deepEqual(outcomes[0].skills.map(s => [s.id, s.losses]), [['diagnostics', 1], ['verification', 1]])
  await run({}, { chatId:'B', steps: [step('a')] }, null, {})
  assert.equal(events.at(-1)[0], 'B')
  assert.equal(outcomes[1].xpAwarded, 30)
  await run({}, { chatId:'B', steps: [step('a', {timedOut:true})] }, null, {})
  assert.equal(events.length, 3)
  assert.equal(outcomes[2].xpAwarded, 40)
})

Promise.all(pending).then(() => {
  console.log(JSON.stringify({ ok: failed === 0, passed, failed }))
  process.exit(failed ? 1 : 0)
})

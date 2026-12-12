'use strict'
// В3-11: режим выбора элемента страницы во встроенном браузере.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.join(__dirname, '..')
const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8')
const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.css'), 'utf8')
const i18nCode = fs.readFileSync(path.join(root, 'src', 'renderer', 'i18n.js'), 'utf8')
const browserPanel = require('../src/renderer/browser-panel.js')
const browserModel = require('../src/renderer/browser-model.js')

const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('index.html содержит кнопку #browserPick с переводимыми атрибутами', () => {
  const match = html.match(/<button[^>]*id="browserPick"[^>]*>/)
  assert.ok(match, 'кнопка #browserPick не найдена в index.html')
  assert.match(match[0], /data-tooltip="Выбрать элемент"/)
  assert.match(match[0], /aria-label="Выбрать элемент"/)
  assert.match(match[0], /aria-pressed="false"/)
  assert.match(match[0], /\bdisabled\b/)
})

test('index.css оформляет режим выбора через токены tokens.css', () => {
  assert.match(css, /\.browser-icon-btn\[aria-pressed="true"\]\.is-picking\s*\{[^}]*var\(--accent-soft\)[^}]*\}/)
  assert.match(css, /\.browser-pane\[data-picking="true"\]\s+\.browser-view\s*\{[^}]*cursor:\s*crosshair/)
})

test('i18n.js содержит переводы для всех строк выбора элемента', () => {
  const sandbox = { window: {} }
  vm.runInNewContext(i18nCode, sandbox)
  const dict = sandbox.window.__I18N__.en
  for (const key of [
    'Выбрать элемент',
    'Элемент страницы',
    'Выберите элемент на странице (Esc — отмена)',
    'Элемент добавлен в запрос',
    'Выбор элемента отменён',
    'Не удалось включить выбор элемента'
  ]) {
    assert.ok(dict[key], `нет перевода в i18n.js для: ${key}`)
  }
})

test('browser-panel.js экспортирует API выбора элемента и форматирует контекст', () => {
  assert.equal(typeof browserPanel.parsePickerMessage, 'function')
  assert.equal(typeof browserPanel.formatPickedElement, 'function')
  assert.equal(typeof browserPanel.PICKER_SCRIPT, 'string')
  assert.ok(browserPanel.PICK_MARK)

  const parsed = browserPanel.parsePickerMessage(
    browserPanel.PICK_MARK + JSON.stringify({
      kind: 'picked',
      tag: 'button',
      selector: '#save-btn',
      text: 'Сохранить',
      rect: { x: 10, y: 20, width: 120, height: 36 }
    })
  )
  assert.equal(parsed.kind, 'picked')
  assert.equal(parsed.tag, 'button')
  assert.equal(parsed.selector, '#save-btn')

  const formatted = browserPanel.formatPickedElement(parsed, s => s)
  assert.match(formatted, /Элемент страницы/)
  assert.match(formatted, /<button>/)
  assert.match(formatted, /#save-btn/)
  assert.match(formatted, /120×36/)
  assert.match(formatted, /Сохранить/)
})

test('browser-panel create(): включение, выбор элемента в composerTextarea и отмена по Esc', () => {
  const elements = new Map()
  const makeEl = (id, init = {}) => {
    const listeners = new Map()
    const classes = new Set(init.classes || [])
    const attrs = new Map(Object.entries(init.attrs || {}))
    const el = {
      id,
      hidden: Boolean(init.hidden),
      disabled: Boolean(init.disabled),
      value: init.value || '',
      textContent: '',
      dataset: { ...(init.dataset || {}) },
      style: {},
      classList: {
        add: c => classes.add(c),
        remove: c => classes.delete(c),
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? (classes.delete(c), false) : (classes.add(c), true)) : (force ? (classes.add(c), true) : (classes.delete(c), false))),
        contains: c => classes.has(c)
      },
      setAttribute: (k, v) => {
        attrs.set(k, String(v))
        if (k.startsWith('data-')) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())
          el.dataset[camel] = String(v)
        }
      },
      getAttribute: k => attrs.get(k) ?? null,
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, [])
        listeners.get(ev).push(fn)
      },
      removeEventListener: (ev, fn) => {
        if (!listeners.has(ev)) return
        listeners.set(ev, listeners.get(ev).filter(f => f !== fn))
      },
      dispatchEvent: ev => {
        for (const fn of listeners.get(ev.type) || []) fn(ev)
      },
      click: () => el.dispatchEvent({ type: 'click', preventDefault () {}, stopPropagation () {} }),
      focus: () => { el.focused = true },
      blur: () => { el.focused = false },
      select: () => {},
      append: () => {},
      appendChild: () => {},
      replaceChildren: () => {},
      remove: () => {},
      contains: () => false,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 600 })
    }
    elements.set(id, el)
    return el
  }

  for (const id of [
    'artifactPanel', 'browserPane', 'browserViews', 'browserTabs', 'browserEmpty',
    'browserError', 'browserErrorTitle', 'browserErrorText', 'browserErrorRetry',
    'browserBack', 'browserForward', 'browserReload', 'browserNewTab', 'browserClose',
    'browserExpand', 'browserExternal', 'browserForm', 'browserAddress', 'browserProgress',
    'browserPick', 'artifactNotice', 'openBrowserBtn', 'modeBrowser', 'composerTextarea'
  ]) {
    makeEl(id)
  }
  elements.get('artifactPanel').hidden = false
  elements.get('artifactPanel').dataset.mode = 'browser'

  const docListeners = []
  const executed = []
  let createdView = null
  const mockDoc = {
    activeElement: null,
    createElement: tag => {
      const el = makeEl('dyn-' + tag + '-' + Math.random())
      if (tag === 'webview') {
        el.executeJavaScript = code => { executed.push(code); return Promise.resolve() }
        el.canGoToOffset = () => false
        el.setZoomFactor = () => {}
        createdView = el
      }
      return el
    },
    addEventListener: (ev, fn) => docListeners.push({ ev, fn })
  }

  const panel = browserPanel.create({
    $: id => elements.get(id) || null,
    t: s => s,
    document: mockDoc,
    electronAPI: {},
    model: browserModel,
    space: () => {},
    setMode: () => {},
    closePanel: () => { elements.get('artifactPanel').hidden = true }
  })

  panel.bind()
  panel.open('http://127.0.0.1:3000')
  assert.ok(createdView, 'webview должен быть создан')
  assert.equal(elements.get('browserPick').disabled, true, 'пока страница не готова, кнопка disabled')

  // Страница готова
  createdView.dispatchEvent({ type: 'dom-ready' })
  assert.equal(elements.get('browserPick').disabled, false, 'после dom-ready кнопка активна')

  // Нажимаем кнопку выбора элемента
  elements.get('browserPick').click()
  assert.equal(panel.isPicking(), true)
  assert.equal(elements.get('browserPick').getAttribute('aria-pressed'), 'true')
  assert.equal(elements.get('browserPick').classList.contains('is-picking'), true)
  assert.equal(elements.get('browserPane').dataset.picking, 'true')
  assert.ok(executed.some(code => code.includes('__onlyonePickerStop')), 'скрипт пикера должен быть вставлен в webview')

  // Приходит выбранный элемент из webview
  createdView.dispatchEvent({
    type: 'console-message',
    message: browserPanel.PICK_MARK + JSON.stringify({
      kind: 'picked',
      tag: 'a',
      selector: 'nav > a.cta',
      text: 'Начать',
      rect: { x: 40, y: 12, width: 96, height: 32 }
    })
  })

  assert.equal(panel.isPicking(), false, 'после клика режим выбора выключается')
  assert.equal(elements.get('browserPick').getAttribute('aria-pressed'), 'false')
  assert.equal(elements.get('browserPane').dataset.picking, 'false')
  const textarea = elements.get('composerTextarea')
  assert.match(textarea.value, /<a>/)
  assert.match(textarea.value, /nav > a\.cta/)
  assert.match(textarea.value, /96×32/)
  assert.match(textarea.value, /Начать/)
  assert.equal(textarea.focused, true)

  // Повторное включение и отмена по Esc в документе
  const prevValue = textarea.value
  elements.get('browserPick').click()
  assert.equal(panel.isPicking(), true)
  const keydown = docListeners.find(l => l.ev === 'keydown')
  assert.ok(keydown)
  keydown.fn({ key: 'Escape', preventDefault () {} })
  assert.equal(panel.isPicking(), false, 'Esc должен отменять режим выбора')
  assert.equal(elements.get('browserPick').getAttribute('aria-pressed'), 'false')
  assert.equal(textarea.value, prevValue, 'при отмене по Esc строка ввода не меняется')
})

test('PICKER_SCRIPT в песочнице DOM: подсветка, клик снимает селектор/тег/размеры, Esc отменяет', () => {
  const logs = []
  const docListeners = new Map()
  const overlay = {
    id: '',
    style: {},
    removed: false,
    remove () { this.removed = true },
    appendChild () {}
  }
  const target = {
    tagName: 'BUTTON',
    id: 'buyBtn',
    classList: ['primary', 'lg'],
    innerText: 'Купить сейчас',
    parentElement: null,
    getBoundingClientRect: () => ({ left: 15, top: 25, width: 140, height: 42 })
  }
  const sandbox = {
    window: {},
    location: { href: 'http://127.0.0.1:3000/' },
    CSS: { escape: s => s },
    console: { log: msg => logs.push(msg) },
    document: {
      documentElement: { appendChild () {} },
      body: { appendChild () {} },
      createElement: () => overlay,
      querySelectorAll: sel => (sel === '#buyBtn' ? [target] : []),
      elementFromPoint: () => target,
      addEventListener: (ev, fn) => docListeners.set(ev, fn),
      removeEventListener: ev => docListeners.delete(ev)
    }
  }
  sandbox.window = sandbox
  vm.runInNewContext(browserPanel.PICKER_SCRIPT, sandbox)

  assert.equal(typeof sandbox.window.__onlyonePickerStop, 'function')
  docListeners.get('mousemove')({ clientX: 20, clientY: 30 })
  assert.equal(overlay.style.width, '140px')
  assert.equal(overlay.style.height, '42px')

  let prevented = false
  let stopped = false
  docListeners.get('click')({
    clientX: 20,
    clientY: 30,
    target,
    preventDefault () { prevented = true },
    stopPropagation () { stopped = true },
    stopImmediatePropagation () {}
  })
  assert.equal(prevented, true)
  assert.equal(stopped, true)
  assert.equal(overlay.removed, true)
  assert.equal(logs.length, 1)
  const payload = browserPanel.parsePickerMessage(logs[0])
  assert.equal(payload.kind, 'picked')
  assert.equal(payload.tag, 'button')
  assert.equal(payload.selector, '#buyBtn')
  assert.equal(payload.text, 'Купить сейчас')
  assert.deepEqual(payload.rect, { x: 15, y: 25, width: 140, height: 42 })
})

let failed = 0
for (const item of tests) {
  try {
    item.fn()
    console.log('ok', item.name)
  } catch (err) {
    failed++
    console.error('ПРОВАЛ', item.name, err && err.stack ? err.stack : err)
  }
}
process.exit(failed ? 1 : 0)

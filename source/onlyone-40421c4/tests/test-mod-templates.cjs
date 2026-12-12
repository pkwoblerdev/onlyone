'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.join(__dirname, '..')
const { validatePackage } = require(path.join(ROOT, 'src', 'main', 'mods-v2.cjs'))

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    console.log(`  ok  ${name}`)
    passed++
  } catch (err) {
    console.error(`ПРОВАЛ ${name}: ${err.stack || err.message}`)
    failed++
  }
}

function makeFakeElement(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    type: '',
    hidden: false,
    dataset: {},
    style: {},
    attributes: {},
    children: [],
    listeners: {},
    onclick: null,
    setAttribute(k, v) { this.attributes[k] = String(v) },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null },
    append(...nodes) { this.children.push(...nodes) },
    appendChild(node) { this.children.push(node); return node },
    set innerHTML(value) { if (value === '') this.children = [] },
    replaceChildren(...nodes) { this.children = [...nodes] },
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = []
      this.listeners[type].push(fn)
    },
    click() {
      if (typeof this.onclick === 'function') this.onclick()
      for (const fn of (this.listeners.click || [])) fn()
    },
    querySelectorAll(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : null
      const out = []
      const walk = node => {
        for (const child of (node.children || [])) {
          if (child && typeof child === 'object') {
            if (cls && String(child.className || '').split(/\s+/).includes(cls)) out.push(child)
            walk(child)
          }
        }
      }
      walk(this)
      return out
    }
  }
  return el
}

const fakeDoc = {
  createElement: tag => makeFakeElement(tag)
}

function loadI18nDict() {
  const code = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'i18n.js'), 'utf8')
  const sandbox = { window: {} }
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox)
  return sandbox.window.__I18N__.en
}

test('mod-templates.js exports starter templates and API', () => {
  const modTemplates = require(path.join(ROOT, 'src', 'renderer', 'mod-templates.js'))
  assert.ok(Array.isArray(modTemplates.MOD_TEMPLATES))
  assert.ok(modTemplates.MOD_TEMPLATES.length >= 4, 'expected at least 4 starter templates')
  assert.ok(Array.isArray(modTemplates.TEMPLATE_CATEGORIES))
  assert.equal(typeof modTemplates.getTemplates, 'function')
  assert.equal(typeof modTemplates.getTemplateById, 'function')
  assert.equal(typeof modTemplates.renderTemplatesGallery, 'function')
})

test('all starter templates cover widget, block, scenario and pass mods-v2 validatePackage', () => {
  const { MOD_TEMPLATES } = require(path.join(ROOT, 'src', 'renderer', 'mod-templates.js'))
  const categories = new Set(MOD_TEMPLATES.map(tpl => tpl.category))
  assert.ok(categories.has('widget'), 'missing widget template')
  assert.ok(categories.has('block'), 'missing block template')
  assert.ok(categories.has('scenario'), 'missing scenario template')

  const seenIds = new Set()
  const seenPkgIds = new Set()
  for (const tpl of MOD_TEMPLATES) {
    assert.ok(tpl.id && typeof tpl.id === 'string')
    assert.equal(seenIds.has(tpl.id), false, `duplicate template id: ${tpl.id}`)
    seenIds.add(tpl.id)

    assert.ok(tpl.titleKey && typeof tpl.titleKey === 'string')
    assert.ok(tpl.descriptionKey && typeof tpl.descriptionKey === 'string')
    assert.ok(tpl.summaryKey && typeof tpl.summaryKey === 'string')
    assert.ok(Array.isArray(tpl.tags) && tpl.tags.length > 0)

    assert.equal(tpl.package.format, 'onlyone.mod')
    assert.equal(tpl.package.apiVersion, 2)
    assert.equal(seenPkgIds.has(tpl.package.id), false, `duplicate package id: ${tpl.package.id}`)
    seenPkgIds.add(tpl.package.id)

    const validated = validatePackage(JSON.stringify(tpl.package))
    assert.equal(validated.apiVersion, 2)
    assert.equal(validated.id, tpl.package.id)
  }
})

test('getTemplates and getTemplateById return isolated clones and filter by category', () => {
  const { getTemplates, getTemplateById } = require(path.join(ROOT, 'src', 'renderer', 'mod-templates.js'))
  const all = getTemplates()
  assert.ok(all.length >= 4)

  const originalName = all[0].package.name
  all[0].package.name = 'Mutated'
  assert.equal(getTemplateById(all[0].id).package.name, originalName)

  const widgets = getTemplates('widget')
  assert.ok(widgets.length >= 1)
  assert.ok(widgets.every(tpl => tpl.category === 'widget'))

  assert.equal(getTemplateById('nonexistent-template-id'), null)
})

test('all template and gallery UI strings exist in i18n.js EN dictionary', () => {
  const { MOD_TEMPLATES, CATEGORY_LABELS } = require(path.join(ROOT, 'src', 'renderer', 'mod-templates.js'))
  const dict = loadI18nDict()
  const requiredKeys = [
    'Макеты модов',
    'Готовые стартовые шаблоны (API v2): виджеты, блоки и сценарии.',
    'Применить макет',
    'Макет загружен в редактор. Проверьте разрешения и нажмите «Установить и включить».',
    ...Object.values(CATEGORY_LABELS || {})
  ]
  for (const tpl of MOD_TEMPLATES) {
    requiredKeys.push(tpl.titleKey, tpl.descriptionKey, tpl.summaryKey, ...(tpl.tags || []))
  }
  for (const key of requiredKeys) {
    assert.ok(dict[key], `missing EN i18n translation for key: ${key}`)
  }
})

test('renderTemplatesGallery renders cards, filters by category, and invokes onApply with valid v2 package', () => {
  const { renderTemplatesGallery } = require(path.join(ROOT, 'src', 'renderer', 'mod-templates.js'))
  const dict = loadI18nDict()
  const t = key => dict[key] || key
  const container = makeFakeElement('section')
  const applied = []

  renderTemplatesGallery(container, {
    t,
    doc: fakeDoc,
    onApply: tpl => applied.push(tpl)
  })

  const initialCards = container.querySelectorAll('.mod-template-card')
  assert.ok(initialCards.length >= 4, 'expected all template cards rendered')

  const filterButtons = container.querySelectorAll('.mod-template-filter')
  assert.ok(filterButtons.length >= 4, 'expected category filter buttons')

  const widgetFilter = filterButtons.find(btn => btn.dataset.category === 'widget')
  assert.ok(widgetFilter, 'expected widget filter button')
  widgetFilter.click()

  const filteredCards = container.querySelectorAll('.mod-template-card')
  assert.ok(filteredCards.length >= 1 && filteredCards.length < initialCards.length, 'expected filtered widget cards')
  const updatedWidgetFilter = container.querySelectorAll('.mod-template-filter').find(btn => btn.dataset.category === 'widget')
  assert.equal(updatedWidgetFilter.getAttribute('aria-pressed'), 'true')

  const applyButtons = container.querySelectorAll('.mod-template-apply')
  assert.ok(applyButtons.length >= 1, 'expected apply button on card')
  applyButtons[0].click()

  assert.equal(applied.length, 1)
  const validated = validatePackage(applied[0].package)
  assert.equal(validated.apiVersion, 2)
})

test('telemetry template: both hosts render a shared read-only card with chat-local updates', () => {
  const { getTemplateById } = require('../src/renderer/mod-templates.js')
  const { createHarnessIpc } = require('../src/main/harness-ipc.js')
  const { createMods } = require('../src/main/mods.cjs')
  const modsV2Lib = require('../src/main/mods-v2.cjs')
  const { create } = require('../src/renderer/widgets-slot.js')
  let saved = null
  const service = createMods({ storage: {
    load: () => structuredClone(saved),
    save(value) { saved = structuredClone(value) }
  } })
  const template = getTemplateById('telemetry-widget')
  const preview = service.preview(template)
  assert.ok(preview.ok && service.commit(preview.token).ok)
  const ipc = createHarnessIpc({
    app: { getPath: () => path.join(ROOT, 'tests', 'empty-mod-widget-fixture') }, join: path.join,
    uiWidgetsLib: require('../src/main/ui-widgets.cjs'), ensureMods: () => service,
    getMainWindow: () => null, getDeskService: () => null
  })
  const view = (surface, chat) => ipc.widgetView(surface, chat)
  const show = event => ipc.applyPassiveModHooks('a', modsV2Lib.runHooks(event, { mods: service.list().mods }))
  const slots = ['right', 'desk'].map(surface => {
    const container = makeFakeElement('div')
    const slot = create({ surface, document: fakeDoc, container })
    const [item] = view(surface, 'a')
    assert.equal(item.surface, surface)
    assert.equal(item.kind, 'card')
    assert.equal(item.declaredSurface, 'both')
    slot.setWidgets([item])
    const [content] = container.querySelectorAll('.widget-card-text')
    assert.equal(content.getAttribute('role'), 'status')
    assert.equal(content.textContent, item.text)
    return { surface, container, slot, content }
  })
  for (const [event, tone] of [['check_failed','error'], ['check_passed','success'], ['file_changed','info']]) {
    show(event)
    for (const { surface, container, slot, content } of slots) {
      slot.setLoadoutState({ activeLoadoutId: 'project-review', enabled: true })
      slot.setWidgets(view(surface, 'a'))
      assert.equal(container.querySelectorAll('.widget-card-text')[0], content, 'update the live node in place')
      assert.equal(content.getAttribute('data-tone'), tone)
      assert.ok(content.getAttribute('title').includes(event), 'source identifies the fired hook')
      assert.equal(content.textContent, view('right', 'a')[0].text)
      assert.equal(container.querySelectorAll('.widget-card-frame').length, 0)
      assert.equal(container.querySelectorAll('.widget-card-remove').length, 0)
      assert.equal(view(surface, 'b')[0].text, template.package.widgets[0].initialText)
    }
  }
  assert.ok(service.toggle(template.package.id, false, service.list().revision).ok)
  assert.deepEqual(view('desk', 'a'), [])
  assert.deepEqual(view('right', 'a'), [])
  const badge = service.preview(getTemplateById('workflow-scenario'))
  assert.ok(badge.ok && service.commit(badge.token).ok)
  assert.equal(view('right', 'a')[0].kind, 'badge')
  assert.equal(view('right', 'a')[0].declaredSurface, 'status')
  assert.deepEqual(view('desk', 'a'), [], 'chat-only status does not leak to Desk')
})

test('mods.css uses CSS tokens without hardcoded hex/rgb colors in template rules', () => {
  const css = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'mods.css'), 'utf8')
  assert.ok(css.includes('.mod-templates-section'), 'missing .mod-templates-section in mods.css')
  assert.ok(css.includes('.mod-templates-grid'), 'missing .mod-templates-grid in mods.css')
  assert.ok(css.includes('.mod-template-card'), 'missing .mod-template-card in mods.css')
  assert.ok(css.includes('.mod-template-filter'), 'missing .mod-template-filter in mods.css')

  const templateCss = css.slice(css.indexOf('.mod-templates-section'))
  assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(templateCss), false, 'hardcoded hex color found in template CSS')
  assert.equal(/\brgba?\s*\(/.test(templateCss), false, 'hardcoded rgb/rgba color found in template CSS')
})

console.log(JSON.stringify({ ok: failed === 0, passed, failed }))
process.exit(failed === 0 ? 0 : 1)

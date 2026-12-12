'use strict'

const MAX_WIDGETS = 12
const MAX_HTML_BYTES = 64 * 1024
const STORAGE_KEY = 'ui_widgets'
const SURFACES = ['right', 'desk']
const DATA_TOPICS = ['tokens', 'budget', 'agents', 'processes', 'files']
const ALLOWED_SURFACES = new Set(SURFACES)
const ALLOWED_TOPICS = new Set(DATA_TOPICS)
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/

const DEFAULT_THEME_VARS = Object.freeze({
  '--bg': '#1c1917',
  '--bg-raised': '#27231f',
  '--ink': '#f5f2ef',
  '--ink-2': '#d6d0ca',
  '--ink-3': '#aaa29a',
  '--accent': '#ff8a50',
  '--viz-in': '#4f8ff0',
  '--viz-out': '#e2672c',
  '--viz-cache': '#159e83',
  '--ok': '#5cc98f',
  '--warn': '#e8b74a',
  '--danger': '#ff7b6e',
  '--line': '#342f2b',
  '--font-ui': '"Instrument Sans", "Segoe UI", system-ui, "Twemoji", sans-serif',
  '--font': 'var(--font-ui)',
  '--font-mono': 'var(--font-ui)',
  '--font-sans': 'var(--font-ui)',
  '--font-code': 'var(--font-mono)'
})

const WIDGET_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data:',
  'font-src data:',
  "base-uri 'none'",
  "form-action 'none'"
].join('; ')

const uiWidgetToolSchema = {
  type: 'function',
  function: {
    name: 'ui_widget',
    description:
      'Create, update, remove, or list custom UI widgets mounted in the right slot or Desk. ' +
      'Widgets run in a sandboxed document with tokens.css CSS variables (--bg, --bg-raised, --ink, --ink-2, --ink-3, --accent, --viz-in, --viz-out, --viz-cache, --ok, --warn, --danger, --line, --font-ui) ' +
      'and a read-only window.OnlyoneWidget.onData(topic, cb) bridge for live updates.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['create', 'update', 'remove', 'list'] },
        id: { type: 'string', pattern: '^[A-Za-z0-9_-]{1,64}$' },
        title: { type: 'string', maxLength: 120 },
        surface: { type: 'string', enum: ['right', 'desk'] },
        html: { type: 'string', maxLength: MAX_HTML_BYTES },
        dataTopics: {
          type: 'array',
          maxItems: DATA_TOPICS.length,
          items: { type: 'string', enum: DATA_TOPICS }
        }
      },
      required: ['action'],
      additionalProperties: false
    }
  }
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;')
}

function safeJsonForScript(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')
}

function validateId(value) {
  const id = String(value ?? '')
  if (!ID_RE.test(id)) throw new Error('Invalid widget id')
  return id
}

function validateTitle(value) {
  const title = String(value ?? '').trim().slice(0, 120)
  if (!title) throw new Error('Widget title is required')
  return title
}

function validateSurface(value) {
  const surface = value === undefined ? 'right' : String(value)
  if (!ALLOWED_SURFACES.has(surface)) throw new Error(`Invalid widget surface: ${surface}`)
  return surface
}

function validateTopics(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error('dataTopics must be an array')
  const seen = new Set()
  const out = []
  for (const raw of value) {
    const topic = String(raw)
    if (!ALLOWED_TOPICS.has(topic)) throw new Error(`Invalid dataTopic: ${topic}`)
    if (!seen.has(topic)) {
      seen.add(topic)
      out.push(topic)
    }
  }
  return out
}

function validateHtml(value) {
  if (typeof value !== 'string') throw new Error('Widget html must be a string')
  if (Buffer.byteLength(value, 'utf8') > MAX_HTML_BYTES) {
    throw new Error(`Widget html exceeds ${MAX_HTML_BYTES} bytes`)
  }
  return value
}

function normalizeWidgetRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (Object.prototype.hasOwnProperty.call(raw, '__proto__')) return null
  try {
    return {
      id: validateId(raw.id),
      title: validateTitle(raw.title),
      surface: validateSurface(raw.surface),
      html: validateHtml(raw.html),
      dataTopics: validateTopics(raw.dataTopics),
      createdAt: Number(raw.createdAt) || Date.now(),
      updatedAt: Number(raw.updatedAt) || Date.now()
    }
  } catch {
    return null
  }
}

function sanitizeCssValue(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 256) return null
  if (/[<>{};\\]|\/\*|\*\/|url\s*\(|expression\s*\(|[\r\n]/i.test(trimmed)) return null
  return trimmed
}

/**
 * Wraps widget HTML in a sandboxed onecode-artifact:// CSP document with
 * injected tokens.css variables and the read-only window.OnlyoneWidget bridge.
 */
function buildWidgetDocument(widget, themeVars = {}, options = {}) {
  const safeWidget = normalizeWidgetRecord({
    id: widget?.id || 'widget',
    title: widget?.title || 'Widget',
    surface: widget?.surface || 'right',
    html: typeof widget?.html === 'string' ? widget.html : '',
    dataTopics: Array.isArray(widget?.dataTopics) ? widget.dataTopics : []
  }) || { id: 'widget', title: 'Widget', surface: 'right', html: '', dataTopics: [] }

  const vars = { ...DEFAULT_THEME_VARS }
  if (themeVars && typeof themeVars === 'object') {
    for (const [key, val] of Object.entries(themeVars)) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_THEME_VARS, key)) continue
      const clean = sanitizeCssValue(val)
      if (clean) vars[key] = clean
    }
  }

  const cssVarsBlock = Object.entries(vars)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join('\n')

  const widgetIdJson = safeJsonForScript(safeWidget.id)
  const topicsJson = safeJsonForScript(safeWidget.dataTopics)
  let safeTokensCss = typeof options.tokensCss === 'string' ? options.tokensCss : ''
  while (/<\/style/i.test(safeTokensCss)) {
    safeTokensCss = safeTokensCss.replace(/<\/style/gi, '')
  }

  return [
    '<!doctype html>',
    `<html lang="en" data-theme="${options.theme === 'light' ? 'light' : 'dark'}">`,
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}">`,
    `<title>${escapeHtml(safeWidget.title)}</title>`,
    '<style>',
    `:root {\n${cssVarsBlock}\n}`,
    safeTokensCss,
    '*, *::before, *::after { box-sizing: border-box; }',
    'html, body { margin: 0; padding: 0; background: var(--bg); color: var(--ink); font-family: var(--font-ui); font-size: 13px; line-height: 1.45; }',
    '</style>',
    '<script>',
    '(function () {',
    `  var WIDGET_ID = ${widgetIdJson};`,
    `  var WIDGET_TOPICS = Object.freeze(${topicsJson});`,
    '  var listeners = Object.create(null);',
    '  window.addEventListener("message", function (ev) {',
    '    if (ev.source !== window.parent) return;',
    '    var msg = ev && ev.data;',
    '    if (!msg || typeof msg !== "object" || msg.widgetId !== WIDGET_ID) return;',
    '    if (msg.type === "onlyone:widget-data" && typeof msg.topic === "string") {',
    '      var list = listeners[msg.topic];',
    '      if (Array.isArray(list)) {',
    '        for (var i = 0; i < list.length; i++) {',
    '          try { list[i](msg.data, msg.topic); } catch (_) {}',
    '        }',
    '      }',
    '    }',
    '  });',
    '  window.OnlyoneWidget = Object.freeze({',
    '    id: WIDGET_ID,',
    '    topics: WIDGET_TOPICS,',
    '    onData: function (topic, cb) {',
    '      if (typeof topic !== "string" || typeof cb !== "function") return function () {};',
    '      var list = listeners[topic] || (listeners[topic] = []);',
    '      list.push(cb);',
    '      return function () {',
    '        var idx = list.indexOf(cb);',
    '        if (idx >= 0) list.splice(idx, 1);',
    '      };',
    '    }',
    '  });',
    '})();',
    '</script>',
    '</head>',
    '<body>',
    safeWidget.html,
    '</body>',
    '</html>'
  ].join('\n')
}

/**
 * Built-in sample widget displaying token usage and Token Saver savings.
 */
function defaultTokenSaverWidget() {
  return {
    id: 'token-saver-summary',
    title: 'Token Usage',
    surface: 'right',
    dataTopics: ['tokens'],
    html: [
      '<div style="padding:12px;display:flex;flex-direction:column;gap:10px;">',
      '  <div style="display:flex;justify-content:space-between;align-items:baseline;">',
      '    <span style="font-weight:600;color:var(--ink);">Token Saver</span>',
      '    <span id="savedBadge" style="font-size:12px;color:var(--ok);">0% saved</span>',
      '  </div>',
      '  <div style="display:flex;height:8px;border-radius:4px;overflow:hidden;background:var(--bg-raised);border:1px solid var(--line);">',
      '    <div id="barIn" style="width:0%;background:var(--viz-in);"></div>',
      '    <div id="barOut" style="width:0%;background:var(--viz-out);"></div>',
      '    <div id="barCache" style="width:0%;background:var(--viz-cache);"></div>',
      '  </div>',
      '  <div style="display:flex;gap:12px;font-size:12px;color:var(--ink-2);">',
      '    <span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--viz-in);margin-right:4px;"></i>In <b id="valIn" style="color:var(--ink);">0</b></span>',
      '    <span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--viz-out);margin-right:4px;"></i>Out <b id="valOut" style="color:var(--ink);">0</b></span>',
      '    <span><i style="display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--viz-cache);margin-right:4px;"></i>Cache <b id="valCache" style="color:var(--ink);">0</b></span>',
      '  </div>',
      '</div>',
      '<script>',
      'window.OnlyoneWidget.onData("tokens", function (d) {',
      '  var input = Number(d && (d.totalInputTokens ?? d.input ?? 0)) || 0;',
      '  var output = Number(d && (d.totalOutputTokens ?? d.output ?? 0)) || 0;',
      '  var cached = Number(d && (d.totalCachedTokens ?? d.cached ?? 0)) || 0;',
      '  var saved = Number(d && (d.savedTokens ?? 0)) || 0;',
      '  var total = input + output + cached;',
      '  document.getElementById("valIn").textContent = String(input);',
      '  document.getElementById("valOut").textContent = String(output);',
      '  document.getElementById("valCache").textContent = String(cached);',
      '  document.getElementById("barIn").style.width = (total ? (input / total) * 100 : 0) + "%";',
      '  document.getElementById("barOut").style.width = (total ? (output / total) * 100 : 0) + "%";',
      '  document.getElementById("barCache").style.width = (total ? (cached / total) * 100 : 0) + "%";',
      '  var denom = input + cached + saved;',
      '  var pct = denom ? Math.round(((cached + saved) / denom) * 100) : 0;',
      '  document.getElementById("savedBadge").textContent = pct + "% saved";',
      '});',
      '</script>'
    ].join('\n')
  }
}

function loadFromStorage(storage) {
  if (!storage || typeof storage.get !== 'function') return []
  try {
    const raw = storage.get(STORAGE_KEY, [])
    if (!Array.isArray(raw)) return []
    const out = []
    const seen = new Set()
    for (const item of raw) {
      const clean = normalizeWidgetRecord(item)
      if (!clean || seen.has(clean.id)) continue
      seen.add(clean.id)
      out.push(clean)
      if (out.length >= MAX_WIDGETS) break
    }
    return out
  } catch {
    return []
  }
}

function saveToStorage(storage, widgets) {
  if (!storage || typeof storage.set !== 'function') return
  storage.set(STORAGE_KEY, widgets.map(w => ({ ...w })))
}

/**
 * Creates a validated, persisted CRUD service for AI/user-created UI widgets.
 */
function createWidgetService({ storage } = {}) {
  let widgets = loadFromStorage(storage)

  function persist(next) {
    saveToStorage(storage, next)
    widgets = next
  }

  function list(surface) {
    if (surface !== undefined) {
      const validSurface = validateSurface(surface)
      return widgets.filter(w => w.surface === validSurface).map(w => ({ ...w }))
    }
    return widgets.map(w => ({ ...w }))
  }

  function get(id) {
    const validId = validateId(id)
    const lower = validId.toLowerCase()
    const found = widgets.find(w => w.id === validId) || widgets.find(w => w.id.toLowerCase() === lower)
    return found ? { ...found } : null
  }

  function create(input) {
    if (widgets.length >= MAX_WIDGETS) {
      throw new Error(`Maximum of ${MAX_WIDGETS} widgets reached`)
    }
    const id = validateId(input?.id)
    if (widgets.some(w => w.id === id)) {
      throw new Error(`Widget "${id}" already exists`)
    }
    const now = Date.now()
    const record = {
      id,
      title: validateTitle(input?.title),
      surface: validateSurface(input?.surface),
      html: validateHtml(input?.html),
      dataTopics: validateTopics(input?.dataTopics),
      createdAt: now,
      updatedAt: now
    }
    persist([...widgets, record])
    return { ...record }
  }

  function update(id, patch = {}) {
    const validId = validateId(id)
    const idx = widgets.findIndex(w => w.id === validId)
    if (idx < 0) throw new Error(`Widget "${validId}" not found`)
    const cur = widgets[idx]
    const next = {
      ...cur,
      title: patch.title !== undefined ? validateTitle(patch.title) : cur.title,
      surface: patch.surface !== undefined ? validateSurface(patch.surface) : cur.surface,
      html: patch.html !== undefined ? validateHtml(patch.html) : cur.html,
      dataTopics: patch.dataTopics !== undefined ? validateTopics(patch.dataTopics) : cur.dataTopics,
      updatedAt: Date.now()
    }
    persist(widgets.map((widget, index) => index === idx ? next : widget))
    return { ...next }
  }

  function remove(id) {
    const validId = validateId(id)
    const idx = widgets.findIndex(w => w.id === validId)
    if (idx < 0) return false
    persist(widgets.filter((_, index) => index !== idx))
    return true
  }

  function handleToolCall(args = {}) {
    const action = String(args.action || '')
    if (action === 'list') {
      return { ok: true, widgets: list(args.surface) }
    }
    if (action === 'create') {
      return { ok: true, widget: create(args) }
    }
    if (action === 'update') {
      return { ok: true, widget: update(args.id, args) }
    }
    if (action === 'remove') {
      return { ok: true, removed: remove(args.id) }
    }
    throw new Error(`Unknown ui_widget action: ${action}`)
  }

  return {
    list,
    get,
    create,
    update,
    remove,
    handleToolCall,
    buildWidgetDocument
  }
}

module.exports = {
  MAX_WIDGETS,
  MAX_HTML_BYTES,
  SURFACES,
  DATA_TOPICS,
  WIDGET_CSP,
  uiWidgetToolSchema,
  createWidgetService,
  buildWidgetDocument,
  defaultTokenSaverWidget
}

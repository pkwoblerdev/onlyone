'use strict'

const disk = require('node:fs/promises')
const { join, extname } = require('node:path')

function createDesignProtocol({ fs = disk, unwrapProtectedBytes, ensureDesignStore, IMAGE_MIME, DESIGN_FILE_MIME }) {
  // onecode-design://<designId>/<file>. Nothing outside that folder resolves, and
  // a path that tries to climb out is refused before it reaches the disk.
  async function serveDesignFile(request) {
    let dir, name
    try {
      const url = new URL(request.url)
      name = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html'
      dir = ensureDesignStore().folder(url.hostname)
    } catch {
      return new Response('bad design path', { status: 400 })
    }
    const target = join(dir, name)
    if (!target.startsWith(dir + require('path').sep)) {
      return new Response('forbidden', { status: 403 })
    }
    let realTarget
    try {
      const [realDir, resolvedTarget] = await Promise.all([fs.realpath(dir), fs.realpath(target)])
      const relative = require('path').relative(realDir, resolvedTarget)
      if (!relative || relative === '..' || relative.startsWith('..' + require('path').sep) || require('path').isAbsolute(relative)) {
        return new Response('forbidden', { status: 403 })
      }
      realTarget = resolvedTarget
    } catch {
      return new Response('not found', { status: 404 })
    }

    let bytes
    try {
      bytes = await fs.readFile(realTarget)
    } catch {
      return new Response('not found', { status: 404 })
    }

    bytes = unwrapProtectedBytes(bytes)

    if (name.endsWith('.dc.html')) {
      const html = bytes.toString('utf8')
      return new Response(html.replace(/<\/body>/i, DESIGN_PICKER + '</body>'), {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' }
      })
    }

    // Файл читается сам (ради расшифровки), поэтому тип задаём мы: без него
    // браузер не применит стили и скрипты макета, отданные как octet-stream.
    const ext = extname(realTarget).toLowerCase()
    const mime = IMAGE_MIME[ext] || DESIGN_FILE_MIME[ext] || 'application/octet-stream'
    return new Response(bytes, {
      status: 200,
      headers: { 'content-type': mime }
    })
  }

  return { serveDesignFile }
}

// Runs inside the sandboxed preview frame. It can talk to the app only by
// posting a message, and it never reads or writes anything of the app's.
const DESIGN_PICKER = `
<script>
(function () {
  var picking = false
  var purpose = 'comment'
  var hovered = null
  var selected = null
  var OUTLINE = '2px solid #E08C62'

  function describe(el) {
    var parts = []
    var node = el
    for (var i = 0; i < 3 && node && node.nodeType === 1; i++) {
      var bit = node.tagName.toLowerCase()
      if (node.id) bit += '#' + node.id
      else if (node.className && typeof node.className === 'string') {
        var first = node.className.trim().split(/\s+/)[0]
        if (first) bit += '.' + first
      }
      parts.unshift(bit)
      node = node.parentElement
    }
    var text = (el.innerText || '').trim().replace(/\s+/g, ' ').slice(0, 60)
    return parts.join(' > ') + (text ? ' — «' + text + '»' : '')
  }

  function clearHover() {
    if (hovered) { hovered.style.outline = hovered.__oldOutline || ''; hovered = null }
  }

  function clearSelection() {
    if (selected) { selected.style.outline = selected.__oldOutline || ''; selected = null }
  }

  addEventListener('message', function (event) {
    var data = event.data
    if (data && data.type === 'onecode-design-clear-selection') { clearSelection(); return }
    if (!data || data.type !== 'onecode-design-pick') return
    picking = !!data.on
    purpose = data.purpose === 'remove' ? 'remove' : 'comment'
    document.body.style.cursor = picking ? 'crosshair' : ''
    if (!picking) clearHover()
  })

  // Макет 1440 в колонке 660 давал горизонтальную полосу: страницу приходилось
  // возить вбок, чтобы увидеть правый край, и судить о композиции было нельзя.
  // Кадр сам не знает, во что его вставили, поэтому он сообщает свой настоящий
  // размер, а окно подгоняет масштаб.
  function reportSize() {
    var doc = document.documentElement
    var body = document.body
    var width = Math.max(doc.scrollWidth || 0, body ? body.scrollWidth : 0)
    var height = Math.max(doc.scrollHeight || 0, body ? body.scrollHeight : 0)
    var preview = null
    try {
      var propsNode = document.querySelector('script[data-dc-script][data-props]')
      preview = JSON.parse(propsNode ? propsNode.getAttribute('data-props') : '{}').$preview
    } catch (_) {}
    parent.postMessage({ type: 'onecode-design-size', width: preview && Number(preview.width) || width,
      height: height, previewHeight: preview && Number(preview.height) || 0,
      viewportWidth: window.innerWidth, viewportHeight: window.innerHeight }, '*')
  }

  addEventListener('load', function () { setTimeout(reportSize, 60); setTimeout(reportSize, 500) })
  if (window.ResizeObserver && document.documentElement) {
    var seen = 0
    new ResizeObserver(function () {
      var now = Date.now()
      if (now - seen < 200) return
      seen = now
      reportSize()
    }).observe(document.documentElement)
  }

  addEventListener('mouseover', function (event) {
    if (!picking) return
    clearHover()
    hovered = event.target
    if (hovered && hovered.style) {
      hovered.__oldOutline = hovered.style.outline
      hovered.style.outline = OUTLINE
    }
  }, true)

  addEventListener('click', function (event) {
    if (!picking) return
    event.preventDefault()
    event.stopPropagation()
    var el = event.target
    if (el && el.closest && el.closest('svg')) el = el.closest('svg')
    if (!el || !el.tagName || /^(HTML|BODY|HEAD|SCRIPT|STYLE)$/.test(el.tagName)) return
    clearHover()
    picking = false
    document.body.style.cursor = ''
    if (purpose === 'remove') {
      clearSelection()
      selected = el
      selected.__oldOutline = selected.style.outline
      selected.style.outline = OUTLINE
      parent.postMessage({ type: 'onecode-design-element-selected', element: describe(el),
        tplId: el.getAttribute('data-dc-tpl') || '' }, '*')
    } else {
      parent.postMessage({ type: 'onecode-design-comment', element: describe(el) }, '*')
    }
  }, true)

  // The frame is cross-origin to the app: a key pressed inside it reaches the
  // window only as a message, and the window cannot reach in to ask. Only four
  // signals are worth sending — every extra key in this channel is an
  // invitation for the app to react to what someone typed into a page that the
  // model assembled.
  function isEditable(node) {
    if (!node || !node.tagName) return false
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName)) return true
    return node.isContentEditable === true
  }

  addEventListener('keydown', function (event) {
    if (event.altKey || isEditable(event.target)) return
    var key = event.key
    if (key === 'Delete' || key === 'Backspace' || key === 'Escape') {
      parent.postMessage({ type: 'onecode-design-key', key: key,
        ctrlKey: !!event.ctrlKey, metaKey: !!event.metaKey }, '*')
      return
    }
    // Compared by place on the keyboard, not by the character: on a Russian
    // layout Ctrl+Z arrives as «з».
    var isZ = event.code === 'KeyZ' || key === 'z' || key === 'Z' || key === 'з' || key === 'З'
    if (isZ && (event.ctrlKey || event.metaKey)) {
      parent.postMessage({ type: 'onecode-design-key', key: 'z',
        ctrlKey: !!event.ctrlKey, metaKey: !!event.metaKey }, '*')
    }
  })

  // Nothing repaints the frame after the pointer is gone, so the hover outline
  // used to stay on the element for good. Only what the app drew is taken off:
  // the page's own outline belongs to whoever wrote the layout.
  addEventListener('mouseout', function (event) {
    if (event.relatedTarget) return
    clearHover()
  }, true)
})()
</script>
`

module.exports = { createDesignProtocol }

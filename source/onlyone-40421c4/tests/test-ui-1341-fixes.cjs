const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8')

const html = read('src', 'renderer', 'index.html')
const app = read('src', 'renderer', 'app.js')
const popoverJs = read('src', 'renderer', 'model-popover.js')
const popoverCss = read('src', 'renderer', 'model-popover.css')
const composerMenuCss = read('src', 'renderer', 'composer-menu.css')

// 1. Settings modal HTML nesting: all settings-section elements must be inside .settings-body
const settingsMarker = html.indexOf('id="settingsModal"')
const settingsStart = html.lastIndexOf('<div', settingsMarker)
const settingsEnd = html.indexOf('id="modelPopover"', settingsMarker)
assert.ok(settingsStart > 0 && settingsEnd > settingsStart, 'settingsModal block not found')
const settingsSlice = html.slice(settingsStart, html.lastIndexOf('<div', settingsEnd))

const stack = []
let settingsBodyDepth = -1
const tagRe = /<(\/?)(div|section|nav)\b([^>]*)>/gi
let m
while ((m = tagRe.exec(settingsSlice))) {
  const close = m[1].length > 0
  const tag = m[2].toLowerCase()
  const attrs = m[3]
  if (!close) {
    stack.push({ tag, attrs })
    if (/class="settings-body"/.test(attrs)) settingsBodyDepth = stack.length
    if (/class="settings-section"/.test(attrs)) {
      assert.ok(settingsBodyDepth > 0 && stack.length === settingsBodyDepth + 1,
        `settings-section must be a direct child of .settings-body (depth=${stack.length}, bodyDepth=${settingsBodyDepth})`)
    }
  } else {
    const top = stack.pop()
    assert.ok(top && top.tag === tag, `Mismatched closing </${tag}> in settingsModal`)
    if (stack.length < settingsBodyDepth) settingsBodyDepth = -1
  }
}
assert.equal(stack.length, 0, `Unclosed tags in settingsModal: ${JSON.stringify(stack)}`)

// 2. No ffmpeg in Settings
assert.ok(!/videoToolsStatus|btnFfmpegInstall|video-settings\.js|Монтаж и рендер/.test(html),
  'ffmpeg UI must not appear in index.html')
assert.ok(!/videoSettings|OnlyoneVideoSettings/.test(app),
  'videoSettings must not be wired in app.js')

// 3. Model popover bounded by top of window
assert.match(popoverJs, /maxHeight\s*=/)
assert.match(popoverJs, /popover\.style\.maxHeight\s*=/)
assert.match(popoverCss, /\.mp-list\s*\{[^}]*flex:\s*1 1 auto[^}]*min-height:\s*0/)

// 4. Permission pill has no hover tooltip
const permBtnMatch = /<button id="permModeBtn"[^>]*>/.exec(html)
assert.ok(permBtnMatch, 'permModeBtn not found')
assert.ok(!/data-tooltip=/.test(permBtnMatch[0]), 'permModeBtn must not have data-tooltip in index.html')
assert.ok(!/el\.permModeBtn\.dataset\.tooltip\s*=/.test(app), 'renderPermissionMode must not set dataset.tooltip')

// 5. .composer-menu-hint has card surface styling
const hintRule = /\.composer-menu-hint\s*\{([^}]*)\}/.exec(composerMenuCss)
assert.ok(hintRule, '.composer-menu-hint rule not found')
assert.match(hintRule[1], /background:\s*var\(--bg-raised\)/)
assert.match(hintRule[1], /padding-top:/)

// 6. applySidebarPixels updates both --sidebar-w and --sidebar-width
const applyFn = /function applySidebarPixels\([\s\S]*?\n  \}/.exec(app)
assert.ok(applyFn, 'applySidebarPixels not found')
assert.match(applyFn[0], /--sidebar-w/)
assert.match(applyFn[0], /--sidebar-width/)

console.log('ok ui-1341-fixes')

'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createDeskService } = require('../src/main/desk-service.cjs')

async function main () {
  const { createLivePreviewController, createExternalAppAdapter } = require('../src/main/desk-live.cjs')

  // ── 1. Mock Desk Service setup ──────────────────────────────────────────
  const handlers = new Map()
  const windows = []
  const items = []
  const watchers = []
  const observations = []
  const captures = []

  class Window {
    constructor (options) {
      this.options = options
      this.events = {}
      this.sent = []
      this.webContents = {
        id: windows.length + 10,
        mainFrame: {},
        send: channel => this.sent.push(channel),
        on () {},
        setWindowOpenHandler () {},
        isDestroyed: () => false,
        capturePage: async () => ({
          toPNG: () => {
            captures.push(Date.now())
            return Buffer.from('PNGDATA')
          }
        })
      }
      windows.push(this)
    }
    once (name, fn) { this.events[name] = fn }
    on (name, fn) { this.events[name] = fn }
    loadFile () { return Promise.resolve() }
    isDestroyed () { return false }
    show () {}
    focus () {}
    isMinimized () { return false }
  }

  const guest = {
    isDestroyed: () => false,
    getURL: () => 'http://localhost:5173/',
    executeJavaScript: async script => {
      const request = JSON.parse(script.slice(script.lastIndexOf('})(') + 3, -1))
      observations.push(request.interaction)
      return { ok: true, title: 'Vite App', text: 'Hello Live Preview', elements: [], viewport: { width: 800, height: 600 }, untrustedContent: true }
    }
  }

  const service = createDeskService({
    BrowserWindow: Window,
    ipcMain: { handle: (id, fn) => handlers.set(id, fn) },
    isMainWindow: () => true,
    focusMain () {},
    settings: () => ({ language: 'en', theme: 'dark' }),
    resolveResource: async block => {
      if (block.kind === 'browser') return { type: 'browser', url: block.resourceRef }
      return { type: 'text', text: block.resourceRef }
    },
    createProcessManager: () => ({
      list: () => items,
      start: async req => {
        const entry = { id: 'dev-1', command: req.command, args: req.args || [], cwd: req.cwd || '', state: 'running', output: 'ready on http://localhost:5173', canStop: true }
        items.push(entry)
        return { ok: true, id: entry.id }
      },
      stop: async id => {
        const idx = items.findIndex(item => item.id === id)
        if (idx >= 0) items[idx].state = 'stopped'
        return { ok: true }
      },
      closeAll: async () => {},
      onChange () {}
    }),
    watchDirectory: async (relPath, opts) => {
      const listeners = new Map()
      const watcher = {
        on (ev, fn) { listeners.set(ev, fn) },
        removeListener (ev) { listeners.delete(ev) },
        close () { watchers.splice(watchers.indexOf(api), 1) }
      }
      const api = { relPath, opts, watcher, emitChange: (change, file) => listeners.get('change')?.(change, file) }
      watchers.push(api)
      return { watcher, displayPath: relPath, recursive: Boolean(opts?.recursive) }
    },
    lookupGuest: id => (id === 42 ? guest : null)
  })

  assert.equal(service.open('chat-live').ok, true)
  const win = windows[0]
  guest.hostWebContents = win.webContents
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }

  // Exercise the real main-process composition, not a second implementation
  // of desk:live-toggle. Only the OS and adjacent subsystems are doubles.
  await checkLiveWiring(Window, windows)

  // ── 2. Live Preview Controller: URL validation & session coordination ───
  const live = createLivePreviewController({ deskService: service, maxDiagnostics: 4 })

  assert.equal((await live.start('', { url: 'http://localhost:5173' })).code, 'invalid')
  assert.equal((await live.start('chat-live', { url: 'https://example.com' })).code, 'invalid-url')
  assert.equal((await live.start('chat-live', { url: 'file:///C:/index.html' })).code, 'invalid-url')
  assert.equal((await live.start('chat-live', { url: 'javascript:alert(1)' })).code, 'invalid-url')

  const started = await live.start('chat-live', {
    url: 'http://localhost:5173',
    processCommand: 'npm',
    processArgs: ['run', 'dev'],
    cwd: 'D:\\work\\app',
    watchPath: 'src',
    recursive: true,
    trustedPreview: true
  })
  assert.equal(started.ok, true)
  assert.equal(started.trustedPreview, true)
  assert.ok(started.processBlockId)
  assert.ok(started.browserBlockId)
  assert.ok(started.watchId)

  const view = await service.read('chat-live')
  assert.equal(view.snapshot.blocks.length, 2)
  const browserBlock = view.snapshot.blocks.find(b => b.id === started.browserBlockId)
  const processBlock = view.snapshot.blocks.find(b => b.id === started.processBlockId)
  assert.equal(browserBlock.kind, 'browser')
  assert.equal(processBlock.kind, 'process')

  // Register guest webContents for browser observation
  assert.equal(handlers.get('desk:guest')(event, { id: browserBlock.id, revision: browserBlock.revision, guestId: 42 }).ok, true)

  // ── 3. Diagnostics ring buffer: console errors, page errors, failed net ─
  assert.equal(live.recordConsoleEvent('chat-live', { type: 'console', level: 'log', message: 'ignore info log' }).recorded, false)
  assert.equal(live.recordConsoleEvent('chat-live', { type: 'console', level: 'error', message: 'TypeError: x is undefined', source: 'app.js', line: 12 }).recorded, true)
  assert.equal(live.recordConsoleEvent('chat-live', { type: 'pageerror', message: 'Uncaught ReferenceError: foo is not defined' }).recorded, true)
  assert.equal(live.recordConsoleEvent('chat-live', { type: 'network', method: 'GET', url: 'http://localhost:5173/api/data', status: 500 }).recorded, true)
  assert.equal(live.recordConsoleEvent('chat-live', { type: 'network', method: 'GET', url: 'http://localhost:5173/ok', status: 200 }).recorded, false)
  assert.equal(live.recordConsoleEvent('chat-live', { type: 'console', level: 'error', message: 'Error 4' }).recorded, true)
  assert.equal(live.recordConsoleEvent('chat-live', { type: 'console', level: 'error', message: 'Error 5 overflows buffer' }).recorded, true)

  const diag = live.getDiagnostics('chat-live')
  assert.equal(diag.ok, true)
  assert.equal(diag.events.length, 4, 'ring buffer keeps latest 4 diagnostic events')
  assert.equal(diag.totalDropped, 1)
  assert.equal(diag.events[0].message, 'Uncaught ReferenceError: foo is not defined')
  assert.equal(diag.events[3].message, 'Error 5 overflows buffer')
  assert.equal(diag.networkErrors.length, 1)
  assert.equal(diag.networkErrors[0].status, 500)

  // ── 4. A scoped file event may read the chosen page, never the Desk image.
  const obsCountBefore = observations.length
  const capCountBefore = captures.length
  watchers[0].emitChange('change', 'App.tsx')
  assert.equal((await live.onFileChanged('chat-live', { path: 'src' })).code, 'unrelated-watch')
  const autoRes = await live.onFileChanged('chat-live', { watchId: started.watchId, path: 'src', name: 'App.tsx', change: 'change' })
  assert.equal(autoRes.ok, true)
  assert.equal(autoRes.trusted, true)
  assert.equal(autoRes.prompted, false)
  assert.equal(observations.length, obsCountBefore + 1)
  assert.equal(captures.length, capCountBefore, 'folder access never permits a screenshot')
  assert.equal(autoRes.observation.title, 'Vite App')
  assert.equal(autoRes.capture, null)
  await live.autoObserve('chat-live', { includeScreenshot: true })
  assert.equal(captures.length, capCountBefore, 'even stale capture options must not enable an automatic full-window screenshot')
  service.agent('chat-live', 'run', { mode: 'acting', action: 'observe', blockId: started.browserBlockId })
  await handlers.get('desk:pause')(event, true)
  const beforePause = observations.length
  assert.equal((await live.onFileChanged('chat-live', { watchId: started.watchId })).code, 'paused')
  assert.equal(observations.length, beforePause)
  await handlers.get('desk:pause')(event, false)
  service.endTurn('run')

  // Disabling trustedPreview requires prompting per step
  assert.equal(live.setTrustedPreview('chat-live', false).trustedPreview, false)
  assert.equal(live.getSession('chat-live').lastObservation, null)
  const untrustedRes = await live.autoObserve('chat-live')
  assert.equal(untrustedRes.ok, false)
  assert.equal(untrustedRes.code, 'approval-required')
  assert.equal(untrustedRes.needsPrompt, true)

  // Stop session cleans up watch
  const stopped = await live.stop('chat-live')
  assert.equal(stopped.ok, true)
  assert.equal(stopped.processState, 'stopped')
  assert.equal(items[0].state, 'stopped')
  assert.equal(live.getSession('chat-live').active, false)

  // A process and watcher borrowed from Desk belong to their original owner.
  items.push({ id: 'existing', state: 'running', canStop: true, command: 'fixture' })
  const sharedWatch = await service.watch('chat-live', 'start', { path: 'src', recursive: true })
  const attach = await live.start('chat-live', { url: 'http://localhost:5173', processId: 'existing', watchPath: 'src' })
  assert.equal(attach.ok, true)
  assert.equal(live.getStatus('chat-live').ownsProcess, false)
  assert.equal((await live.start('chat-live', { url: 'http://localhost:5174' })).code, 'preview-active')
  assert.equal((await live.stop('chat-live')).processState, 'detached')
  assert.equal(items.at(-1).state, 'running')
  assert.equal((await service.watch('chat-live', 'list')).watches[0].id, sharedWatch.watchId)
  await service.watch('chat-live', 'stop', { watchId: sharedWatch.watchId })
  items.at(-1).state = 'unknown'
  assert.equal((await live.start('chat-live', { url: 'http://localhost:5173', processId: 'existing' })).code, 'not-running')
  const unknown = await service.read('chat-live')
  assert.equal(unknown.runtime[attach.processBlockId].processState, 'unknown')
  assert.notEqual(unknown.runtime[attach.processBlockId].state, 'loading')

  // ── 4b. Security regressions: maskUrl, event.level, fail-closed, TOCTOU ─
  const { redactSecrets } = require('../src/main/run-checkpoints')
  const maskedUrl = redactSecrets('GET http://localhost:5173/cb?token=plainsecretvalue&api_key=anothersecret&page=1')
  assert.equal(maskedUrl.includes('plainsecretvalue'), false, 'maskUrl redacts token query param')
  assert.equal(maskedUrl.includes('anothersecret'), false, 'maskUrl redacts api_key query param')
  assert.equal(maskedUrl.includes('page=1'), true, 'maskUrl preserves non-secret query param')

  assert.equal((await live.start('chat-live', { url: 'http://localhost:5173', browserResourceRef: 'https://evil.example' })).code, 'invalid-url')
  const failClosed = await live.start('chat-live', { url: 'http://localhost:5173' })
  assert.equal(failClosed.ok, true)
  assert.equal(failClosed.trustedPreview, false, 'trustedPreview defaults to false (fail-closed)')
  assert.equal((await live.autoObserve('chat-live')).code, 'approval-required')

  const levelRes = live.recordConsoleEvent('chat-live', {
    type: 'pageerror',
    level: 'sk-ant-1234567890abcdef\nsecret_level_overflow_1234567890',
    message: 'boom'
  })
  assert.equal(levelRes.recorded, true)
  assert.equal(levelRes.entry.level.includes('sk-ant-1234567890abcdef'), false, 'event.level redacts secrets')
  assert.equal(/[\u0000-\u001f]/.test(levelRes.entry.level), false, 'event.level strips control characters')
  assert.ok(levelRes.entry.level.length <= 32, 'event.level is bounded to 32 chars')
  await live.stop('chat-live')

  let toctouCaptureCalled = 0
  let revokeOnInteract = false
  let regrantDuringRead = false
  let liveToctou = null
  const toctouDesk = {
    open: () => ({ ok: true }),
    read: async () => ({ ok: true, snapshot: { revision: 1, blocks: [{ id: 'blk-1', kind: 'browser', resourceRef: 'http://localhost:5173' }] } }),
    apply: async () => ({ ok: true, snapshot: { revision: 1, blocks: [{ id: 'blk-1', kind: 'browser', resourceRef: 'http://localhost:5173' }] } }),
    interact: async () => {
      if (revokeOnInteract) liveToctou.setTrustedPreview('chat-toctou', false)
      if (regrantDuringRead) liveToctou.setTrustedPreview('chat-toctou', true)
      return { ok: true, title: 'Ok', text: '', elements: [], viewport: { width: 800, height: 600 } }
    },
    capture: async () => {
      toctouCaptureCalled++
      return { ok: true, png: Buffer.from('PNG') }
    }
  }
  liveToctou = createLivePreviewController({ deskService: toctouDesk })
  assert.equal((await liveToctou.start('chat-toctou', { url: 'http://localhost:5173', trustedPreview: true })).ok, true)

  revokeOnInteract = true
  const toctou1 = await liveToctou.autoObserve('chat-toctou')
  assert.deepEqual(toctou1, { ok: false, code: 'approval-required', needsPrompt: true })
  assert.equal(toctouCaptureCalled, 0, 'capture is skipped if trust was revoked during interact')

  regrantDuringRead = true
  assert.equal(liveToctou.setTrustedPreview('chat-toctou', true).trustedPreview, true)
  const toctou2 = await liveToctou.autoObserve('chat-toctou')
  assert.deepEqual(toctou2, { ok: false, code: 'approval-required', needsPrompt: true })
  assert.equal(toctouCaptureCalled, 0)
  assert.equal(liveToctou.getSession('chat-toctou').lastObservation, null, 'a new consent must not resurrect stale work')

  assert.equal((await service.read('chat-live')).livePreview, null)
  const svcWithLive = createDeskService({
    BrowserWindow: Window,
    ipcMain: { handle () {} },
    isMainWindow: () => true,
    focusMain () {},
    settings: () => ({ language: 'en', theme: 'dark' }),
    resolveResource: async () => ({ type: 'text', text: '' }),
    getLivePreview: id => ({ active: id === 'chat-lp', trustedPreview: false })
  })
  assert.equal(svcWithLive.open('chat-lp').ok, true)
  assert.deepEqual((await svcWithLive.read('chat-lp')).livePreview, { active: true, trustedPreview: false })

  // ── 5. Phase 2 External App Adapter stub ────────────────────────────────
  const ext = createExternalAppAdapter()
  assert.equal(ext.phase, 2)
  const listed = await ext.listWindows()
  assert.equal(listed.ok, true)
  assert.equal(listed.stub, true)
  assert.deepEqual(listed.windows, [])
  assert.equal((await ext.attachWindow('')).code, 'invalid')
  assert.equal((await ext.attachWindow('hwnd:1234')).code, 'not-implemented')
  assert.equal((await ext.captureWindow('hwnd:1234')).code, 'not-implemented')

  // ── 5b. Process cleanup on start() failure and stop() + inFlight clear ──
  const stoppedProcs = []
  let applyShouldFail = false
  let pendingInteractResolve = null
  const mockProcDesk = {
    open () { return { ok: true } },
    async read () { return { ok: true, snapshot: { revision: 1, blocks: [] } } },
    async apply () {
      if (applyShouldFail) return { ok: false, code: 'apply-failed' }
      return { ok: true, snapshot: { revision: 2, blocks: [{ id: 'b-browser', kind: 'browser', resourceRef: 'http://127.0.0.1:4173' }] } }
    },
    async processes (cid, action, opts) {
      if (action === 'start') return { ok: true, id: 'proc-spawned-1' }
      if (action === 'stop') { stoppedProcs.push({ cid, id: opts?.id }); return { ok: true } }
      return { ok: true }
    },
    async interact () {
      return new Promise(resolve => { pendingInteractResolve = resolve })
    }
  }
  const liveCleanup = createLivePreviewController({ deskService: mockProcDesk })
  applyShouldFail = true
  const failStart = await liveCleanup.start('chat-proc-fail', {
    url: 'http://127.0.0.1:4173',
    processCommand: 'npm run dev'
  })
  assert.equal(failStart.ok, false)
  assert.deepEqual(stoppedProcs, [{ cid: 'chat-proc-fail', id: 'proc-spawned-1' }], 'spawned process stopped when start() fails')

  applyShouldFail = false
  const okStart = await liveCleanup.start('chat-proc-ok', {
    url: 'http://127.0.0.1:4173',
    processCommand: 'npm run dev',
    trustedPreview: true
  })
  assert.equal(okStart.ok, true)
  const inflightPromise = liveCleanup.autoObserve('chat-proc-ok')
  await liveCleanup.stop('chat-proc-ok')
  assert.ok(stoppedProcs.some(p => p.cid === 'chat-proc-ok' && p.id === 'proc-spawned-1'), 'stop() stops session processId')
  if (pendingInteractResolve) pendingInteractResolve({ ok: true })
  await inflightPromise

  // One stop per process even when callers race. Never report a failed stop
  // as success, or let a late startup recreate a preview after it was closed.
  const lifecycleCalls = []
  let releaseStart, signalStarted
  const signalled = new Promise(resolve => { signalStarted = resolve })
  const lifecycle = createLivePreviewController({ deskService: {
    ...mockProcDesk,
    async processes (chatId, action, input) {
      if (action === 'list') return { ok: true, processes: [] }
      lifecycleCalls.push([chatId, action, input.id])
      if (action === 'start') {
        if (chatId === 'late') await new Promise(resolve => { releaseStart = resolve; signalStarted() })
        return { ok: true, id: 'proc-' + chatId }
      }
      return chatId === 'uncertain' ? { ok: false, code: 'stop-unconfirmed' } : { ok: true, confirmed: true }
    }
  } })
  const startArgs = { url: 'http://127.0.0.1:4173', processCommand: 'fixture' }
  assert.equal((await lifecycle.start('uncertain', startArgs)).ok, true)
  assert.equal(lifecycle.getStatus('uncertain').ownsProcess, true)
  const [unconfirmed, duplicate] = await Promise.all([lifecycle.stop('uncertain'), lifecycle.stop('uncertain')])
  assert.deepEqual(duplicate, unconfirmed)
  assert.equal(unconfirmed.ok, false)
  assert.equal(unconfirmed.code, 'stop-unconfirmed')
  assert.equal(unconfirmed.processState, 'unknown')
  assert.equal(lifecycle.getStatus('uncertain').active, false)
  const late = lifecycle.start('late', startArgs)
  await signalled
  assert.equal((await lifecycle.start('late', startArgs)).code, 'preview-active')
  const cancel = lifecycle.stop('late')
  releaseStart()
  assert.equal((await late).code, 'aborted')
  assert.equal((await cancel).processState, 'stopping')
  assert.equal(lifecycle.getStatus('late').active, false)
  assert.deepEqual(lifecycleCalls.filter(c => c[1] === 'stop'), [
    ['uncertain', 'stop', 'proc-uncertain'], ['late', 'stop', 'proc-late']
  ])

  // ── 6. Renderer UI checks: Live Preview badge/toggle & Mods v2 ui_widget ─
  const root = path.join(__dirname, '..')
  const deskHtml = fs.readFileSync(path.join(root, 'src', 'renderer', 'desk.html'), 'utf8')
  const deskCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'desk.css'), 'utf8')
  const deskJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'desk.js'), 'utf8')
  const tokensCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'tokens.css'), 'utf8')

  assert.ok(deskHtml.includes('id="desk-live-toggle"'), 'desk.html has Live Preview toggle')
  assert.ok(deskHtml.includes('id="desk-mods-widgets"'), 'desk.html has Mods v2 widget slot container')
  assert.ok(deskJs.includes('paintLivePreview'), 'desk.js handles Live Preview badge/toggle')
  assert.ok(deskJs.includes('ui_widget'), 'desk.js supports ui_widget frames')

  // Regression: mountModWidget enforces onecode-artifact: protocol on widget.url
  const fnMatch = deskJs.match(/function mountModWidget \(widget\) \{[\s\S]*?\n  \}/)
  assert.ok(fnMatch, 'mountModWidget function found in desk.js')
  const vm = require('node:vm')
  const makeNode = tag => ({
    tag, dataset: {}, style: {}, attrs: {}, children: [],
    setAttribute (k, v) { this.attrs[k] = v },
    append (...kids) { this.children.push(...kids) },
    remove () {}
  })
  const hostEl = makeNode('div')
  const ctx = {
    URL,
    Number,
    modWidgets: new Map(),
    canvasWidgetsHost: hostEl,
    modsWidgetsHost: hostEl,
    unmountModWidget () {},
    syncWidgetHosts () {},
    el: (tag, cls, txt) => { const n = makeNode(tag); n.className = cls; n.textContent = txt; return n },
    actionButton: () => makeNode('button'),
    t: s => s,
    document: { createElement: tag => makeNode(tag) }
  }
  const mountModWidget = vm.runInNewContext(`(${fnMatch[0]})`, ctx)
  for (const bad of ['http://127.0.0.1:8080/', 'https://evil.com/x', 'file:///C:/Windows/win.ini', 'data:text/html,<script>1</script>', 'javascript:alert(1)']) {
    assert.equal(mountModWidget({ id: 'bad-' + bad, url: bad }), null, `rejects unsafe url: ${bad}`)
  }
  const okSlot = mountModWidget({ id: 'good-1', url: 'onecode-artifact://widget/1' })
  assert.ok(okSlot, 'accepts onecode-artifact: url')
  assert.equal(okSlot.children[1].src, 'onecode-artifact://widget/1')

  const declaredTokens = new Set([...tokensCss.matchAll(/(--[a-z0-9-]+)\s*:/g)].map(m => m[1]))
  const deskVars = [...deskCss.matchAll(/var\(\s*(--[a-z0-9-]+)/g)].map(m => m[1])
  for (const name of deskVars) {
    if (name.startsWith('--desk-')) continue
    assert.ok(declaredTokens.has(name), `desk.css uses declared token ${name}`)
  }

  console.log('PASS desk live preview: controller, diagnostics ring-buffer, trusted autoObserve, external-app stub, and UI slots')
}

async function checkLiveWiring (Window, windows) {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
  const snippet = main.slice(main.indexOf('let deskService = null'), main.indexOf('let artifactStore = null'))
  assert.ok(snippet.includes("ipcMain.handle('desk:live-toggle'"))
  const handlers = new Map()
  const ipc = { handle: (name, handler) => handlers.set(name, handler) }
  const load = name => {
    if (name === './desk-store.cjs') return { createDeskStore: () => ({ load: () => null, save () {} }) }
    if (name === './desk-process.cjs') return { createDeskProcessManager: () => null }
    if (name === './desk-service.cjs') return { createDeskService: options => createDeskService({
      ...options,
      watchDirectory: async relativePath => ({
        displayPath: relativePath, watcher: Object.assign(new (require('node:events').EventEmitter)(), { close () {} })
      })
    }) }
    throw Error('Unexpected dependency: ' + name)
  }
  const make = new Function('require', 'BrowserWindow', 'ipcMain', 'deskLiveLib', 'isMainAppSender',
    'panelBrowser', 'join', 'app', 'store', 'personalSettings', 'widgetData', 'widgetView',
    'interruptedRunList', 'budgetSettingsChecked', snippet + ';return ensureDesk()')
  const svc = make(load, Window, ipc, require('../src/main/desk-live.cjs'), () => false,
    require('../src/main/panel-browser'), path.join, { getPath: () => '/test-profile' },
    { get: () => 'en' }, () => ({ theme: 'dark' }), () => ({}), () => [], () => [], () => ({ settings: {} }))
  const open = id => {
    assert.equal(svc.open(id).ok, true)
    const sender = windows.at(-1).webContents
    return { sender, senderFrame: sender.mainFrame }
  }
  const first = open('live-a'), other = open('live-b')
  const toggle = handlers.get('desk:live-toggle')
  const read = async event => (await handlers.get('desk:read')(event)).livePreview
  const url = 'http://localhost:5173/preview'
  const result = await toggle(first, { enabled: true, url })
  assert.equal(result.ok, true)
  const restored = await read(first)
  assert.equal(restored?.active, true, 'desk:read must restore production Live Preview state')
  assert.equal(restored.browserBlockId, result.browserBlockId)
  assert.equal(restored.trustedPreview, false)
  assert.equal(restored.origin, 'http://localhost:5173')
  assert.equal(Object.hasOwn(restored, 'lastObservation'), false)
  assert.equal((await read(other)).active, false)
  await handlers.get('desk:live-console')(first, { blockId: result.browserBlockId, type: 'error', url, message: 'Test' })
  assert.equal((await read(first)).errorCount, 1)
  assert.equal((await read(other)).errorCount, 0)
  const diag = handlers.get('desk:live-diagnostics')(first)
  assert.equal(diag.events.length, 1)
  assert.equal(Object.hasOwn(diag, 'lastObservation'), false)
  assert.equal((await toggle(first, { enabled: false })).ok, true)
  assert.equal((await read(first)).active, false)
  assert.equal((await read(first)).errorCount, 0)
  // A stale renderer used to equate a watch path with trustedPreview.
  await toggle(first, { enabled: true, url, watchPath: 'src', trustedPreview: true })
  assert.equal((await read(first)).trustedPreview, false)
  await toggle(first, { enabled: false })
  await toggle(first, { enabled: true, url, observeChanges: true })
  assert.equal((await read(first)).trustedPreview, false, 'no permission without a watch target')
  await toggle(first, { enabled: false })
  await checkLiveControls(input => toggle(first, input), () => read(first))
}

// Use the real renderer event handlers through production IPC. No BrowserWindow,
// network request, or filesystem watcher runs during this fixture.
async function checkLiveControls (toggle, read) {
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/desk.js'), 'utf8')
  const snippet = source.slice(source.indexOf('  const liveToggle ='), source.indexOf('  const modsWidgetsHost ='))
  const nodes = new Map(), errors = []
  function $ (id) {
    if (!nodes.has(id)) nodes.set(id, {
      value: '', dataset: {}, checked: false, listeners: {},
      setAttribute () {}, toggleAttribute () {}, replaceChildren () {},
      addEventListener (name, fn) { this.listeners[name] = fn },
      showModal () { this.open = true }, close () { this.open = false },
      reportValidity: () => true,
      click () { if (!this.disabled) this.listeners.click?.() }
    })
    return nodes.get(id)
  }
  const mount = new Function('$', 'api', 't', 'Option', 'alertUser', 'refresh',
    'let livePreview = { active:false, errorCount:0 }; const processItems = [], LIVE = [], snapshot = { blocks: [] };' + snippet)
  mount($, { liveToggle: toggle }, s => s, function Option () {}, msg => errors.push(msg), () => {})
  const preview = $('desk-live-toggle'), pathField = $('desk-live-watch'), urlField = $('desk-live-url')
  const consent = $('desk-live-observe')
  const dispatch = async button => { button.click(); await new Promise(resolve => setImmediate(resolve)) }
  preview.click()
  urlField.value = 'http://localhost:5173/preview'
  pathField.value = 'src'
  pathField.listeners.input?.()
  assert.equal(consent.checked, false)
  await dispatch($('desk-live-start'))
  assert.ok((await read()).watchId)
  assert.equal((await read()).trustedPreview, false)
  await dispatch(preview)
  preview.click()
  consent.checked = true
  urlField.value += '/more'
  urlField.listeners.input()
  assert.equal(consent.checked, false, 'changing the requested target must reset consent')
  consent.checked = true
  await dispatch($('desk-live-start'))
  assert.equal((await read()).trustedPreview, true)
  await dispatch(preview)
  preview.click()
  assert.equal(consent.checked, false, 'reopening preview must always start in manual mode')
  assert.deepEqual(errors, [])
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})

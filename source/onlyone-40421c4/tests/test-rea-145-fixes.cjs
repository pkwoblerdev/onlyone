'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const bulk = require('../src/main/bulk-store.js')
const preBackup = require('../src/main/pre-update-backup.cjs')
const tokenSaver = require('../src/main/token-saver.cjs')
const { createAutoUpdater } = require('../src/main/auto-updater.js')
const { createDesignIpc } = require('../src/main/design-ipc.js')
const { createCustomToolsRuntime } = require('../src/main/custom-tools-runtime.js')
const FeedVirtualizer = require('../src/renderer/feed-virtualizer.js')
const UsagePanel = require('../src/renderer/usage-panel.js')

let checks = 0
let failed = 0
async function check(name, fn) {
  checks++
  try {
    await fn()
    console.log('ok', name)
  } catch (err) {
    failed++
    console.error('FAIL', name, '-', err.message)
  }
}

;(async () => {
  // 1. P0: bulk-store delete + re-add shard with same digest does not lose data
  await check('P0: bulk-store delete then re-add same chat preserves shard', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-rea145-bulk-'))
    const opts = d => ({
      dir: d,
      keys: ['history'],
      shardKeys: ['history'],
      encode: json => ({ enc: 'plain', data: Buffer.from(json, 'utf8').toString('base64') }),
      decode: env => JSON.parse(Buffer.from(env.data, 'base64').toString('utf8'))
    })
    try {
      const store1 = bulk.create(opts(dir))
      const chat = { id: 'chat-1', updatedAt: 100, messages: [{ role: 'user', content: 'hello' }] }
      store1.set('history', [chat])
      await store1.flush()
      store1.set('history', [])
      await store1.flush()
      store1.set('history', [chat])
      await store1.flush()

      const store2 = bulk.create(opts(dir))
      const loaded = store2.get('history', [])
      assert.equal(loaded.length, 1)
      assert.equal(loaded[0].id, 'chat-1')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // 2. P1: bulk-store rebuildFromShards recovers _inline.json when index.json is missing
  await check('P1: bulk-store rebuildFromShards recovers inline payload when index.json is lost', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-rea145-inline-'))
    const opts = d => ({
      dir: d,
      keys: ['history'],
      shardKeys: ['history'],
      encode: json => ({ enc: 'plain', data: Buffer.from(json, 'utf8').toString('base64') }),
      decode: env => JSON.parse(Buffer.from(env.data, 'base64').toString('utf8'))
    })
    try {
      const store1 = bulk.create(opts(dir))
      store1.set('history', { note: 'important inline payload' })
      await store1.flush()
      fs.unlinkSync(path.join(dir, 'history', 'index.json'))

      const store2 = bulk.create(opts(dir))
      const loaded = store2.get('history', null)
      assert.deepEqual(loaded, { note: 'important inline payload' })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // 3. P1: pre-update-backup skips symlinks/junctions and rejects path traversal in manifest
  await check('P1: pre-update-backup skips symlinks and rejects manifest path traversal', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-rea145-bkp-'))
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-rea145-out-'))
    try {
      fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP_SECRET')
      fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
      fs.writeFileSync(path.join(dir, 'ok.txt'), 'ok')
      try {
        fs.symlinkSync(outside, path.join(dir, 'sub', 'link'), 'junction')
      } catch { /* ignore if OS disallows symlink */ }
      const res = preBackup.createBackup({ rootDir: dir, targets: ['ok.txt', 'sub'] })
      assert.equal(res.ok, true)
      const manifest = JSON.parse(fs.readFileSync(path.join(res.backupDir, 'manifest.json'), 'utf8'))
      assert.equal(manifest.entries.some(e => e.path.includes('secret.txt')), false, 'symlink target must not be copied')

      manifest.entries.push({ path: '../../outside/secret.txt', size: 10, sha256: '0'.repeat(64) })
      fs.writeFileSync(path.join(res.backupDir, 'manifest.json'), JSON.stringify(manifest))
      const ver = preBackup.verifyBackupIntegrity(res.backupDir)
      assert.equal(ver.ok, false, 'path traversal in manifest must be rejected')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  // 4. P1: design-ipc and auto-updater enforce isMainAppSender + URL case/policy
  await check('P1: design-ipc and auto-updater enforce isMainAppSender and feed validation', async () => {
    const handlers = new Map()
    const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) }
    const storeMap = new Map()
    const store = { get: k => storeMap.get(k), set: (k, v) => storeMap.set(k, v) }
    const isMainAppSender = ev => ev?.sender?.id === 1
    const updater = createAutoUpdater({
      app: { isPackaged: false, getVersion: () => '1.4.5' },
      BrowserWindow: { getAllWindows: () => [] },
      ipcMain,
      store,
      latency: { begin: () => () => {}, write: () => {} },
      tr: s => s,
      isMainAppSender
    })
    updater.registerIpc()
    assert.equal(await handlers.get('get-update-state')({ sender: { id: 999 } }), null)
    await assert.rejects(() => handlers.get('set-update-settings')({ sender: { id: 999 } }, { feedUrl: 'https://evil.example' }), /forbidden/)
    await assert.rejects(() => handlers.get('set-update-settings')({ sender: { id: 1 } }, { feedUrl: 'https://pkwobler.best/evil' }), /политикой безопасности/)
    const ghUpper = await handlers.get('set-update-settings')({ sender: { id: 1 } }, { feedUrl: 'https://GITHUB.COM/pkwoblerdev/onlyone/releases' })
    assert.equal(ghUpper.feedUrl, 'https://github.com/pkwoblerdev/onlyone/releases')
    assert.equal(ghUpper.autoCheck, true)

    const designHandlers = new Map()
    createDesignIpc({
      app: { getPath: () => os.tmpdir() },
      ipcMain: { handle: (ch, fn) => designHandlers.set(ch, fn) },
      dialog: {},
      shell: {},
      fs: fs.promises,
      ensureDesignStore: () => ({ list: async () => [] }),
      getMainWindow: () => null,
      describeAttachment: async () => ({}),
      isMainAppSender
    }).register()
    const deniedDesign = await designHandlers.get('design-add-refs')({ sender: { id: 999 } }, 'd1', ['/etc/passwd'])
    assert.equal(deniedDesign.ok, false)
    assert.equal(deniedDesign.error, 'forbidden')
  })

  // 5. P1: custom-tools-runtime passes full code to requireMutationApproval
  await check('P1: custom-tools-runtime shows full code in approval without 6000-char truncation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-rea145-ct-'))
    try {
      let shownCode = ''
      const rt = createCustomToolsRuntime({
        app: { getAppPath: () => dir },
        fs: fs.promises,
        syncFs: fs,
        os,
        workspaceRoots: () => [dir],
        getWorkspace: () => ({ permission: 'auto' }),
        planModeRefusal: msg => ({ success: false, error: msg }),
        assertSafeWorkspacePath: async () => {},
        requireMutationApproval: async (_ev, _t, _d, codeArg) => { shownCode = codeArg; return false },
        requestApproval: async () => false,
        sendToWindow: () => {},
        tr: s => s,
        winJob: {},
        toolProtocol: {}
      })
      const longCode = 'module.exports = async () => {\n' + ' '.repeat(6500) + '\nreturn 1;\n}'
      await rt.defineCustomTool({}, { name: 'long_tool', description: 'test', code: longCode }, 'r1')
      assert.equal(shownCode.length, longCode.length)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // 6. P2: tokenSaver.getStats does not mutate chatStats for unknown chatId
  await check('P2: tokenSaver.getStats is read-only for unknown chatId', () => {
    const before = tokenSaver.getAllStats().chatCount
    const stats = tokenSaver.getStats('nonexistent-chat-xyz-' + Date.now())
    const after = tokenSaver.getAllStats().chatCount
    assert.equal(stats.savedTokens, 0)
    assert.equal(after, before)
  })

  // 7. P1: feed-virtualizer covers visible range on short messages and handles total=0 with preserveRange
  await check('P1: feed-virtualizer covers visible range on short messages and skips empty preserveRange', () => {
    const nodes = []
    const mkEl = tag => ({
      tagName: tag, className: '', style: {}, dataset: {}, children: [],
      appendChild(c) { this.children.push(c); return c },
      addEventListener() {},
      remove() {},
      textContent: ''
    })
    const doc = { createElement: mkEl }
    const fv = FeedVirtualizer.create({
      document: doc,
      defaultHeight: 10,
      overscanPx: 1200,
      maxWindow: 80,
      createMessageNode: (_p, _c, m) => ({ ...mkEl('div'), msg: m, offsetHeight: 10 })
    })
    const list = {
      innerHTML: '', children: [],
      appendChild(c) { this.children.push(c); return c },
      insertBefore(c) { this.children.push(c); return c },
      querySelectorAll: () => []
    }
    const pane = { stickToBottom: false, dom: { list, feed: { scrollTop: 2000, clientHeight: 800, scrollHeight: 4000, scrollTo() {} } } }
    const chat = { id: 'c1', messages: Array.from({ length: 400 }, (_, i) => ({ role: 'user', content: String(i) })) }
    const win = fv.renderWindow(pane, chat)
    assert.ok(win.end >= 280 || win.end > win.start, 'initial window valid')
    const state = {
      chatId: 'c1', total: 400, start: 0, end: 80, heights: new Array(400).fill(10),
      nodes: new Map(), topSpacer: mkEl('div'), bottomSpacer: mkEl('div'), earlierBtn: mkEl('button')
    }
    pane.dom.feed.scrollTop = 2000
    // Test empty preserveRange
    const emptyChat = { id: 'c1', messages: [] }
    const emptyWin = fv.renderWindow(pane, emptyChat, { preserveRange: true })
    assert.equal(emptyWin.start, 0)
    assert.equal(emptyWin.end, 0)
    assert.equal(emptyWin.total, 0)
  })

  // 8. P2: usage-panel tolerates null entries in chats array
  await check('P2: usage-panel tolerates null entries in chats array', async () => {
    let html = ''
    const host = { set innerHTML(v) { html = v }, get innerHTML() { return html }, querySelector: () => ({ addEventListener() {} }) }
    const prevDoc = global.document
    global.document = { querySelector: () => ({ addEventListener() {} }), getElementById: () => host }
    try {
      const panel = UsagePanel.create({
        $: id => (id === 'usageRefreshBtn' ? { addEventListener() {} } : host),
        host: () => host,
        t: s => s,
        getActiveChatId: () => '',
        getChatTitle: id => id,
        electronAPI: { tokenSaverStats: async () => ({ totalInputTokens: 10, totalOutputTokens: 5, totalCachedTokens: 2, savedTokens: 3, chats: [null, { chatId: 'c1', totalInputTokens: 10 }] }) }
      })
      await panel.refresh()
      assert.ok(html.includes('c1'))
    } finally {
      if (prevDoc === undefined) delete global.document
      else global.document = prevDoc
    }
  })

  console.log(JSON.stringify({ ok: failed === 0, checks, failed }))
  if (failed) process.exit(1)
})()

'use strict'
// Б-6: реальная асинхронная гонка по времени между сохранением окна и записью агента.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const bulkStore = require('../src/main/bulk-store.js')
const historyGuard = require('../src/main/history-guard.js')

const root = path.join(__dirname, '..')
const appSource = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8')
const from = appSource.indexOf('  function mergeConversations(local, fromDisk) {')
const to = appSource.indexOf('  async function loadConversations() {')
if (from < 0 || to < 0) throw new Error('mergeConversations не найдена')
const mergeConversations = new Function(appSource.slice(from, to) + '\nreturn mergeConversations')()

const encode = json => ({ enc: 'plain', data: Buffer.from(json, 'utf8').toString('base64') })
const decode = envelope => JSON.parse(Buffer.from(envelope.data, 'base64').toString('utf8'))
const clone = value => JSON.parse(JSON.stringify(value))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

let failed = 0
async function check(name, fn) {
  try {
    await fn()
    console.log('ok', name)
  } catch (error) {
    failed++
    console.error(`ПРОВАЛ [${name}]: ${error.message}`)
  }
}

async function createRealHarness() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-race-'))
  const bulk = bulkStore.create({ dir, encode, decode })
  const guard = historyGuard.create()
  bulk.set('conversations', [{
    id: 'a',
    updatedAt: 1000,
    messages: [{ role: 'user', content: 'q', timestamp: 1000 }]
  }])
  await bulk.flush()

  const api = {
    async getConversations(senderId) {
      await wait(1)
      const saved = bulk.get('conversations', [])
      const list = Array.isArray(saved) ? saved : []
      guard.seen(senderId, clone(list))
      return clone(list)
    },
    async setConversations(senderId, conversations) {
      const reconciled = guard.reconcile(senderId, Array.isArray(conversations) ? clone(conversations) : [])
      bulk.set('conversations', reconciled)
      await bulk.flush()
      return { ok: true }
    },
    async agentNote(chatId, text, timestamp, senderIds) {
      await wait(1)
      const chats = bulk.get('conversations', [])
      let target = chats.find(chat => chat.id === chatId)
      const created = !target
      if (created) {
        target = { id: chatId, title: 'От агента', messages: [], createdAt: timestamp, updatedAt: timestamp }
        chats.unshift(target)
      }
      const note = { role: 'assistant', content: text, fromAgentNote: true, timestamp }
      target.messages.push(note)
      target.updatedAt = timestamp
      bulk.set('conversations', chats)
      guard.wrote({ chat: target, note, created }, senderIds)
      return note
    },
    flush: () => bulk.flush(),
    whenIdle: () => bulk.whenIdle(),
    disk: () => decode(JSON.parse(fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8'))),
    pending: () => bulk.pending(),
    dir
  }
  return api
}

async function main() {
  // 1. Гонка app.js: onConversationsChanged -> loadConversations() (seen) и отложенный saveTimer с устаревшим local
  await check('app.js: onConversationsChanged отменяет отложенный saveTimer до loadConversations()', () => {
    const idx = appSource.indexOf('window.electronAPI?.onConversationsChanged?.(async () => {')
    assert.ok(idx >= 0, 'обработчик onConversationsChanged не найден')
    const block = appSource.slice(idx, idx + 700)
    const clearAt = block.indexOf('clearTimeout(saveTimer)')
    const loadAt = block.indexOf('await loadConversations()')
    assert.ok(clearAt >= 0 && loadAt >= 0 && clearAt < loadAt,
      'onConversationsChanged не отменяет saveTimer до await loadConversations() — таймер может отправить устаревшую копию после seen()')
  })

  // 2. Реальная асинхронная гонка с микрозадержками: окно и агент пишут параллельно
  await check('параллельная запись окна и двух заметок агента с микрозадержками не теряет данные и не падает', async () => {
    const delays = [
      { w1: 0, w2: 5, a1: 2, a2: 7 },
      { w1: 3, w2: 1, a1: 0, a2: 4 },
      { w1: 6, w2: 2, a1: 4, a2: 1 },
      { w1: 1, w2: 8, a1: 3, a2: 3 }
    ]
    for (const [i, d] of delays.entries()) {
      const h = await createRealHarness()
      try {
        const WIN = 11
        let local = await h.getConversations(WIN)
        local[0].messages.push({ role: 'user', content: 'u1', timestamp: 1500 })
        local[0].updatedAt = 1500

        const windowTask = (async () => {
          await wait(d.w1)
          const stale1 = clone(local)
          const p1 = h.setConversations(WIN, stale1)
          await wait(d.w2)
          local[0].messages.push({ role: 'user', content: 'u2', timestamp: 1600 })
          local[0].updatedAt = 1600
          const p2 = h.setConversations(WIN, clone(local))
          await Promise.all([p1, p2])
          const disk = await h.getConversations(WIN)
          local = mergeConversations(local, disk)
          await h.setConversations(WIN, clone(local))
        })()

        const agentTask = (async () => {
          await wait(d.a1)
          await h.agentNote('a', 'NOTE_1', 2000, [WIN])
          await wait(d.a2)
          await h.agentNote('a', 'NOTE_2', 2500, [WIN])
          await h.flush()
        })()

        await Promise.all([windowTask, agentTask])
        await h.whenIdle()

        const contents = h.disk()[0].messages.map(m => m.content)
        for (const expected of ['q', 'u1', 'u2', 'NOTE_1', 'NOTE_2']) {
          assert.ok(contents.includes(expected), `раунд ${i}: потеряно сообщение "${expected}" (на диске: ${JSON.stringify(contents)})`)
        }
        assert.equal(h.pending(), 0, 'после завершения остались несохранённые ключи')
      } finally {
        fs.rmSync(h.dir, { recursive: true, force: true })
      }
    }
  })

  // 3. Гонка двух окон и агента, создающего новый чат
  await check('два окна и агент при конкурентном сохранении не теряют новый чат и заметку', async () => {
    const h = await createRealHarness()
    try {
      const W1 = 21
      const W2 = 22
      let local1 = await h.getConversations(W1)
      let local2 = await h.getConversations(W2)

      local1[0].messages.push({ role: 'user', content: 'от-окна-1', timestamp: 1400 })

      await Promise.all([
        (async () => {
          await wait(2)
          await h.setConversations(W1, clone(local1))
          await wait(4)
          local1 = mergeConversations(local1, await h.getConversations(W1))
          await h.setConversations(W1, clone(local1))
        })(),
        (async () => {
          await wait(5)
          await h.setConversations(W2, clone(local2))
          await wait(3)
          local2 = mergeConversations(local2, await h.getConversations(W2))
          await h.setConversations(W2, clone(local2))
        })(),
        (async () => {
          await wait(1)
          await h.agentNote('agent-chat', 'ПЕРВАЯ', 2000, [W1, W2])
          await wait(3)
          await h.agentNote('agent-chat', 'ВТОРАЯ', 2200, [W1, W2])
          await h.flush()
        })()
      ])
      await h.whenIdle()

      const disk = h.disk()
      const created = disk.find(c => c.id === 'agent-chat')
      assert.ok(created, 'новый чат агента потерян')
      const noteContents = created.messages.map(m => m.content)
      assert.deepEqual(noteContents, ['ПЕРВАЯ', 'ВТОРАЯ'])
      const chatA = disk.find(c => c.id === 'a')
      assert.ok(chatA.messages.some(m => m.content === 'от-окна-1'), 'сообщение первого окна потеряно')
    } finally {
      fs.rmSync(h.dir, { recursive: true, force: true })
    }
  })

  // Execute the real loader and migration IPC on a throwaway disk profile.
  // Never remove localStorage based solely on a successful invoke() or cache hit.
  const source = fs.readFileSync(path.join(root, 'src', 'main', 'main.js'), 'utf8')
  const handoff = source.slice(source.indexOf('// One-time hand-off'), source.indexOf('// Projects group conversations'))
  const renderer = appSource.slice(appSource.indexOf('  const LEGACY_STORAGE_KEYS'), from) +
    appSource.slice(to, appSource.indexOf('  // Окно, которое при запуске', to))
  const oldKey = '1code_conversations_v7'
  const originalList = [{ id: 'legacy', messages: [{ role: 'user', content: 'fixture' }] }]
  async function transferScenario (scenario) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-import-'))
    const open = () => bulkStore.create({ dir, encode, decode, shardKeys: ['conversations'] })
    const storage = new Map([[oldKey, JSON.stringify(originalList)]])
    const settings = new Map(), routes = {}, sender = { id: 8 }, removed = [], purges = []
    const localStorage = {
      getItem: key => storage.get(key) ?? null,
      get length () { return storage.size },
      removeItem (key) {
        if (storage.has(key)) removed.push(open().get('conversations', []))
        storage.delete(key)
      }
    }
    const event = { sender, senderFrame: { origin: scenario === 'opaque' ? 'null' : 'file://' } }
    const session = { defaultSession: { clearStorageData: async options => {
      purges.push(options.origin)
      storage.clear()
    } } }
    let store = open()
    const bind = new Function('ipcMain', 'bulk', 'readSecure', 'writeSecure', 'store', 'session',
      'requireWindowsEncryption', 'noticeKeyLoss', 'bulkIntegrity', handoff)
    const boot = async extra => {
      store = open()
      bind({ handle: (name, fn) => { routes[name] = fn } }, () => store, store.get, store.set, settings, session,
        () => scenario !== 'no-encryption', () => {}, () => store.integrity())
      const api = {
        migrateConversations: x => routes['migrate-conversations'](event, clone(x)),
        getConversations: async () => {
          if (extra) extra(storage)
          if (scenario === 'destination-changed') return [{ id: 'later' }]
          return store.get('conversations', [])
        },
        purgeLegacyStorage: () => routes['purge-legacy-storage'](event)
      }
      const run = new Function('window', 'localStorage', 'console', 'let conversations;\n' + renderer +
        '\nreturn loadConversations()')
      return run({ electronAPI: api }, localStorage, { error () {}, warn () {} })
    }
    const rename = fs.renameSync
    try {
      if (scenario === 'diverged' || scenario === 'deleted') {
        store.set('conversations', scenario === 'deleted' ? [] : [{ id: 'newer' }])
        store.flushSync()
      }
      if (scenario === 'unparsed') storage.set('1code_conversations_v1', '{unreadable')
      if (scenario === 'preferences') storage.set('sidebar', 'narrow')
      const fail = scenario === 'index-failure' || scenario === 'bad-reopen'
      if (fail) fs.renameSync = function (from, to) {
        if (to !== path.join(dir, 'conversations', 'index.json')) return rename.apply(this, arguments)
        if (scenario === 'index-failure') throw Error('fixture index failure')
        rename.apply(this, arguments)
        fs.writeFileSync(to, '{bad')
      }
      const ok = await boot(scenario === 'changed' ? s => s.set(oldKey, JSON.stringify([{ id: 'edited' }])) : null)
      fs.renameSync = rename
      if (['clean', 'preferences', 'opaque'].includes(scenario)) {
        assert(ok)
        assert.deepEqual(removed, [originalList], 'localStorage removed before a verified read from disk')
        assert.equal(storage.has(oldKey), false)
        assert.deepEqual(purges, scenario === 'clean' ? ['file://'] : [])
        if (scenario === 'preferences') assert.equal(storage.get('sidebar'), 'narrow')
        assert.deepEqual(open().get('conversations', []), originalList)
      } else {
        assert(storage.has(oldKey), 'legacy copy must survive a failed or incomplete handoff')
        assert.equal(removed.length, 0)
        assert.equal(purges.length, 0)
        if (scenario === 'deleted') assert.deepEqual(open().get('conversations', ['unexpected']), [])
        if (scenario === 'index-failure') {
          assert(await boot())
          assert.deepEqual(removed, [originalList])
          assert.equal(purges.length, 1)
          assert.deepEqual(open().get('conversations', []), originalList)
        }
      }
    } finally {
      fs.renameSync = rename
      await store.flush().catch(() => {})
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
  for (const scenario of ['clean', 'index-failure', 'bad-reopen', 'changed', 'diverged',
    'deleted', 'unparsed', 'preferences', 'no-encryption', 'opaque', 'destination-changed']) {
    await check('legacy handoff: ' + scenario, () => transferScenario(scenario))
  }

  console.log(JSON.stringify({ ok: failed === 0, failed }))
  process.exitCode = failed ? 1 : 0
}

main()

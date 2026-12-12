'use strict'
const assert = require('node:assert/strict')
const { createDeskService } = require('../src/main/desk-service.cjs')
const { createDeskStore } = require('../src/main/desk-store.cjs')
const fs = require('node:fs'), path = require('node:path'), os = require('node:os')

// Two synthetic profiles and a real .desk file. The per-profile test codec
// is not encryption; production uses Electron safeStorage.
async function twoProfiles (options, rect) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-desk-roundtrip-'))
  const store = (name, broken = false) => createDeskStore({
    dir: path.join(dir, name),
    protect: value => Buffer.from(name + ':' + (broken ? '{}' : value)).toString('base64'),
    unprotect: value => {
      const decoded = Buffer.from(value, 'base64').toString('utf8')
      assert.ok(decoded.startsWith(name + ':'))
      return decoded.slice(name.length + 1)
    }
  })
  const build = storage => {
    const desk = createDeskService({ ...options, storage })
    assert.ok(desk.open('same-chat').ok)
    return desk
  }
  try {
    const source = build(store('A')), target = build(store('B'))
    const file = path.join(dir, 'transfer.desk')
    const add = { type: 'add', block: { kind: 'artifact', title: 'Review', resourceRef: 'artifact:private-id', rect } }
    assert.ok((await source.apply('same-chat', { operationId: 'add', expectedRevision: 0, operations: [add] }, 'agent:fixture')).ok)
    const exported = await source.transfer('same-chat', 'export', { includeContent: true })
    assert.ok(exported.ok && !exported.text.includes('private-id'))
    fs.writeFileSync(file, exported.text)
    const text = fs.readFileSync(file, 'utf8')
    const review = await target.transfer('same-chat', 'preview', { text })
    assert.equal(review.proposal.diff.added, 1)
    assert.equal(review.proposal.diff.activated, 0)
    assert.equal(review.proposal.id, review.token)
    assert.equal((await source.transfer('same-chat', 'import', { token: review.token })).code, 'expired-preview')
    review.blocks[0].title = 'Not the proposal'
    assert.ok((await target.transfer('same-chat', 'import', { token: review.token })).ok)
    const disk = store('B'), saved = disk.load('same-chat')
    assert.equal(saved.blocks[0].title, 'Review')
    assert.equal(saved.blocks[0].portable.active, false)
    assert.notEqual(saved.id, store('A').load('same-chat').id)
    const receipt = disk.lastImport('same-chat')
    assert.equal(receipt.id, review.token)
    assert.equal(receipt.digest, review.proposal.digest)
    assert.equal(receipt.scope, 'desk:' + saved.id)
    assert.equal(receipt.revision + 1, saved.revision)
    assert.equal(receipt.decision, 'approve')
    const reopened = build(store('B'))
    assert.equal((await reopened.read('same-chat')).resources[saved.blocks[0].id].type, 'pending')
    assert.equal((await reopened.transfer('same-chat', 'import', { token: review.token })).code, 'expired-preview')
    const stale = await reopened.transfer('same-chat', 'preview', { text })
    const other = build(store('B'))
    const move = { type: 'geometry', id: saved.blocks[0].id, rect: { ...rect, x: 32 } }
    assert.ok((await other.apply('same-chat', { operationId: 'move', expectedRevision: 1, operations: [move] }, 'human:fixture')).ok)
    assert.equal((await reopened.transfer('same-chat', 'import', { token: stale.token })).code, 'conflict')
    assert.equal(disk.lastImport('same-chat').id, receipt.id)
    const faulty = build(store('B', true))
    const bad = await faulty.transfer('same-chat', 'preview', { text })
    assert.equal((await faulty.transfer('same-chat', 'import', { token: bad.token })).code, 'storage-unavailable')
    assert.equal((await faulty.transfer('same-chat', 'import', { token: bad.token })).code, 'expired-preview')
    assert.deepEqual(disk.load('same-chat'), (await other.read('same-chat')).snapshot)
    assert.equal(disk.lastImport('same-chat').id, receipt.id)
    console.log('PASS .desk A → B: immutable review, protected receipt, inactive restart, stale writer and bad write refused')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
async function localDraft (options, windows, ipc, rect) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-desk-draft-'))
  const store = createDeskStore({ dir, protect: text => Buffer.from(text).toString('base64'), unprotect: data => Buffer.from(data, 'base64').toString('utf8') })
  let quit = false, fail = false, failDraft = false
  const storage = {
    ...store,
    save (...args) { if (fail) throw Error('layout locked'); store.save(...args) },
    saveDraft (...args) {
      if (failDraft === 'silent') return
      if (failDraft) throw Error('disk full')
      store.saveDraft(...args)
    }
  }
  function reopen () {
    const desk = createDeskService({ ...options, storage, isQuitting: () => quit })
    assert.ok(desk.open('draft').ok)
    const win = windows.at(-1), event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
    return {
      desk, win, event,
      read: () => ipc.get('desk:read')(event),
      close () {
        let prevented = false
        win.events.close({ preventDefault () { prevented = true } })
        return prevented
      },
      move (block, x, expectedRevision) {
        return ipc.get('desk:apply')(event, { operationId: 'move-' + x, expectedRevision, operations: [
          { type: 'geometry', id: block.id, rect: { ...rect, x } }
        ] })
      }
    }
  }
  try {
    const first = reopen()
    await first.desk.apply('draft', { operationId: 'add', expectedRevision: 0, operations: [{
      type: 'add', block: { kind: 'output', title: 'Private title', resourceRef: 'output:private', rect }
    }] }, 'agent:fixture')
    const block = store.load('draft').blocks[0]
    fail = true
    assert.equal((await first.move(block, 48, 1)).code, 'storage-unavailable')
    assert.equal((await first.desk.read('draft')).layoutDraft, undefined, 'draft is for the local owner, not the agent')
    const backup = (await first.read()).layoutDraft
    assert.equal(backup.durable, true)
    assert.equal(backup.items[0].rect.x, 48)
    assert.equal(JSON.stringify(backup).includes('private'), false)
    assert.equal(store.load('draft').blocks[0].rect.x, rect.x)
    assert.equal(first.close(), false, 'verified backup permits a local close')
    first.win.events.closed()
    const second = reopen()
    assert.equal((await second.read()).layoutDraft.items[0].rect.x, 48)
    fail = false
    assert.ok((await second.move(block, 48, 1)).ok)
    assert.equal(store.load('draft').blocks[0].rect.x, 48)
    assert.equal(store.loadDraft('draft'), null)
    fail = failDraft = true
    assert.equal((await second.move(block, 88, 2)).code, 'storage-unavailable')
    const unsaved = (await second.read()).layoutDraft
    assert.equal(unsaved.durable, false)
    assert.equal(second.close(), true, 'do not silently discard a volatile edit on local close')
    quit = true
    assert.equal(second.close(), false, 'the local Desk guard does not intercept application quit')
    quit = false
    const discard = ipc.get('desk:discard-draft')
    assert.equal((await discard({ ...second.event, senderFrame: {} }, unsaved.token)).code, 'forbidden')
    assert.equal((await discard(second.event, backup.token)).code, 'conflict')
    assert.ok((await discard(second.event, unsaved.token)).ok)
    assert.equal((await second.read()).layoutDraft.items.length, 0)
    assert.equal(second.close(), false)
    failDraft = 'silent'
    assert.equal((await second.move(block, 96, 2)).code, 'storage-unavailable')
    assert.equal((await second.read()).layoutDraft.durable, false, 'a successful return without a backup is not durability')
    assert.equal(second.close(), true)
    console.log('PASS local layout draft: restart, retry, no agent exposure, scoped close guard and explicit discard')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

async function main () {
  const windows = [], ipc = new Map(), disk = new Map()
  let copied = '', resolves = 0, writable = true, activateAllowed = false
  class Window {
    constructor () { this.events = {}; this.webEvents = {}; this.webContents = { id: windows.length, mainFrame: {}, send () {},
      setWindowOpenHandler () {}, on: (name, fn) => { this.webEvents[name] = fn } }; windows.push(this) }
    on (name, fn) { this.events[name] = fn }
    once () {}
    loadFile () { return Promise.resolve() }
    isDestroyed () { return false }
    isMinimized () { return false }
    show () {}
    focus () {}
  }
  const options = { BrowserWindow: Window, ipcMain: { handle: (name, fn) => ipc.set(name, fn) }, isMainWindow: () => true,
    focusMain () {}, settings: () => ({}), writeClipboard: text => { copied = text },
    packageResource: async () => ({ type: 'page', content: '<h1>Portable tool</h1>' }),
    confirmPortable: async () => activateAllowed,
    resolveResource: async block => { resolves++; return { type: 'text', text: block.resourceRef } },
    storage: { load: id => disk.get(id), save: (id, snapshot) => { if (!writable) throw Error('full'); disk.set(id, snapshot) } } }
  const service = createDeskService(options)
  service.open('source'); service.open('target')
  const rect = { x: 16, y: 16, width: 480, height: 320, z: 0 }
  await service.apply('source', { operationId: 'source', expectedRevision: 0, operations: [{ type: 'add', block: {
    kind: 'browser', title: 'Site', resourceRef: 'https://example.com/private?token=secret', rect
  } }, { type: 'add', block: { kind: 'artifact', title: 'Tool', resourceRef: 'artifact:secret-chat-id', rect } }] }, 'agent:test')
  const exported = await service.transfer('source', 'export')
  assert.equal(exported.ok, true)
  assert.equal((await service.transfer('source', 'copy', { text: exported.text })).ok, true)
  assert.equal(copied, exported.text)
  assert.equal((await service.transfer('source', 'copy', { text: 'unreviewed text' })).code, 'conflict')
  assert.equal(copied, exported.text)
  assert(!copied.includes('secret') && !copied.includes('private'))
  const event = { sender: windows[1].webContents, senderFrame: windows[1].webContents.mainFrame }
  assert.equal((await ipc.get('desk:transfer')({ ...event, senderFrame: {} }, 'export')).code, 'forbidden')
  const preview = await ipc.get('desk:transfer')(event, 'preview', { text: exported.text })
  assert.equal(preview.ok, true)
  assert.equal(preview.blocks.length, 2)
  assert.equal((await service.read('target')).snapshot.blocks.length, 0, 'preview has no effects')
  const beforeResolves = resolves
  assert.equal((await service.transfer('source', 'import', { token: preview.token })).code, 'expired-preview', 'preview is scoped to Desk')
  const imported = await ipc.get('desk:transfer')(event, 'import', { token: preview.token })
  assert.equal(imported.ok, true)
  const target = await service.read('target')
  assert.equal(target.snapshot.blocks.length, 2)
  assert.deepEqual(imported.addedIds, target.snapshot.blocks.map(block => block.id), 'undo uses only the IDs committed by this import')
  assert.equal(target.snapshot.blocks[0].resourceRef, 'desk-pending:browser:https://example.com')
  assert.equal(target.resources[target.snapshot.blocks[0].id].type, 'pending')
  assert.equal(resolves, beforeResolves, 'import and read never activate resources')
  assert.deepEqual(disk.get('target'), target.snapshot)
  assert.equal((await service.transfer('target', 'import', { token: preview.token })).code, 'expired-preview', 'double submit cannot import twice')
  const next = await service.transfer('target', 'preview', { text: exported.text })
  await service.apply('target', { operationId: 'move', expectedRevision: 1, operations: [{ type: 'geometry', id: target.snapshot.blocks[0].id, rect: { ...rect, x: 24 } }] }, 'agent:test')
  assert.equal((await service.transfer('target', 'import', { token: next.token })).code, 'conflict', 'concurrent edits require a new preview')
  const cancelled = await service.transfer('target', 'preview', { text: exported.text })
  assert.equal((await ipc.get('desk:transfer')(event, 'reject', { token: cancelled.token })).decision, 'reject')
  assert.equal((await service.transfer('target', 'import', { token: cancelled.token })).code, 'expired-preview')
  const failed = await service.transfer('target', 'preview', { text: exported.text })
  writable = false
  assert.equal((await service.transfer('target', 'import', { token: failed.token })).code, 'storage-unavailable')
  writable = true
  assert.equal((await service.read('target')).snapshot.blocks.length, 2, 'failed persistence leaves the original layout intact')
  const bad = JSON.parse(exported.text); bad.blocks = Array.from({ length: 64 }, () => bad.blocks[0])
  assert.equal((await service.transfer('target', 'preview', { text: JSON.stringify(bad) })).code, 'limit')
  assert.equal((await service.transfer('target', 'preview', { text: '{' })).code, 'invalid-template')
  const expired = await service.transfer('target', 'preview', { text: exported.text })
  const now = Date.now
  try { Date.now = () => now() + 6 * 60 * 1000; assert.equal((await service.transfer('target', 'import', { token: expired.token })).code, 'expired-preview') } finally { Date.now = now }
  const closed = await service.transfer('target', 'preview', { text: exported.text })
  windows[1].webEvents['did-start-navigation']({}, '', false, true)
  assert.equal((await service.transfer('target', 'import', { token: closed.token })).code, 'expired-preview')
  const beforeClose = await service.transfer('target', 'preview', { text: exported.text })
  windows[1].events.closed()
  service.open('target')
  assert.equal((await service.transfer('target', 'import', { token: beforeClose.token })).code, 'expired-preview')
  const restored = createDeskService(options); restored.open('target')
  assert.equal((await restored.read('target')).snapshot.blocks.length, 2)
  assert.equal(resolves, beforeResolves, 'restart keeps imported resources inactive')
  restored.open('bundle')
  const bundleEvent = { sender: windows.at(-1).webContents, senderFrame: windows.at(-1).webContents.mainFrame }
  const bundle = await service.transfer('source', 'export', { includeContent: true })
  assert.equal(bundle.ok, true)
  const bundlePreview = await restored.transfer('bundle', 'preview', { text: bundle.text, viewport: { width: 800, height: 600 } })
  assert.equal((await restored.transfer('bundle', 'import', { token: bundlePreview.token })).ok, true)
  const portableBlock = (await restored.read('bundle')).snapshot.blocks.find(block => block.portable)
  assert.equal((await restored.read('bundle')).resources[portableBlock.id].type, 'pending')
  assert.equal((await ipc.get('desk:activate')(bundleEvent, portableBlock.id)).code, 'denied')
  assert.equal((await restored.read('bundle')).snapshot.blocks.find(block => block.portable).portable.active, false)
  activateAllowed = true
  assert.equal((await ipc.get('desk:activate')({ ...bundleEvent, senderFrame: {} }, portableBlock.id)).code, 'forbidden')
  assert.equal((await ipc.get('desk:activate')(bundleEvent, portableBlock.id)).ok, true)
  assert.equal((await restored.read('bundle')).resources[portableBlock.id].type, 'portable-page')
  assert(disk.get('bundle').blocks.find(block => block.portable).portable.active)
  await twoProfiles(options, rect)
  await localDraft(options, windows, ipc, rect)
  console.log('PASS Desk template service: trusted IPC, preview, atomic append, conflicts, replay, encrypted-store handoff, inactive resources and restart')
}
main().catch(error => { console.error(error); process.exitCode = 1 })

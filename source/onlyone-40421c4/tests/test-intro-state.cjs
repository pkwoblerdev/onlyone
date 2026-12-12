// Real state, real sharded synthetic history and actual onboarding router. No Electron,
// installed profile, provider, or network. Test crypto stands in for OS safeStorage.
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { createIntroState } = require('../src/main/intro-state.cjs')
const { createProfileNotice } = require('../src/main/profile-notice.cjs')
const bulk = require('../src/main/bulk-store.js')
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/onboarding.js'), 'utf8')
const receipt = 'intro-receipt.bin'
const version = '1.5.0-beta'

function profile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-intro-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

const key = crypto.randomBytes(32)
function encrypt(text) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const body = Buffer.concat([cipher.update(text), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body])
}

function decrypt(bytes) {
  const cipher = crypto.createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12))
  cipher.setAuthTag(bytes.subarray(12, 28))
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString('utf8')
}

const safeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async text => encrypt(text),
  decryptStringAsync: async bytes => ({ result: decrypt(bytes) })
}

function history(dir, onEvent) {
  return bulk.create({
    dir: path.join(dir, 'data'), shardKeys: ['conversations'], onEvent,
    encode: json => ({ enc: 'safeStorage', data: encrypt(json).toString('base64') }),
    decode: envelope => JSON.parse(decrypt(Buffer.from(envelope.data, 'base64')))
  })
}

function seed(dir) {
  const chat = { id: 'chat-a', projectId: 'project', messages: [{ role: 'user', content: 'Сохрани черновик' }] }
  const data = history(dir)
  data.set('conversations', [chat])
  data.set('designs', [{ id: 'design-a', name: 'Эскиз' }])
  data.flushSync()
  const profile = {
    personal: { name: 'Саша', theme: 'light', role: 'designer' },
    language: 'ru', activeProvider: 'custom', legacyStoragePurged: true,
    projects: [{ id: 'project', name: 'Существующий проект' }],
    openrouterKeys: [{ keyEncrypted: encrypt('synthetic only').toString('base64') }]
  }
  fs.writeFileSync(path.join(dir, '1code-settings.json'), JSON.stringify(profile))
  fs.writeFileSync(path.join(dir, 'workspace.json'), JSON.stringify({ selected: chat.id, draft: 'Не отправлять' }))
  return chat
}

function hashes(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort()
    .filter(file => file !== receipt && fs.statSync(path.join(dir, file)).isFile())
    .map(file => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, file))).digest('hex')]))
}

const healthy = () => ({ unreadable: [], blocked: [], corrupt: [], keyLost: [] })
const boot = (dir, opts = {}) => createIntroState({
  dir, safeStorage, version, profileReady: () => true, integrity: healthy, ...opts
})

function renderer(state, options = {}) {
  const effects = []
  const tours = []
  const invites = []
  const listeners = {}
  const button = { addEventListener(name, fn) { listeners[name] = fn }, hidden: true }
  const document = {
    documentElement: { dataset: { appReady: '1' } },
    getElementById: id => id === 'showOnboardingBtn' ? button : id === 'bootWarning' ? options.warning : null,
    querySelector: () => null,
    createElement() { effects.push('legacy setup'); throw Error('unexpected legacy setup') }
  }
  const fields = new Map()
  if (options.allowSetup) {
    document.addEventListener = () => {}
    document.body = { children: [], appendChild() {} }
    document.createElement = () => ({
      classList: { toggle() {}, add() {} }, style: {}, setAttribute() {}, addEventListener() {},
      querySelectorAll: () => [],
      querySelector(selector) {
        if (selector === '#obProvMenu') return null
        if (!fields.has(selector)) fields.set(selector, { dataset: {}, setAttribute() {}, focus() {} })
        return fields.get(selector)
      }
    })
  }
  const window = {
    onlyoneApp: {
      introReady: async () => true, keysCount: () => 0, chatsCount: () => 0,
      setLanguage: () => effects.push('language'), savePersonal: () => effects.push('settings'),
      ...options.app
    },
    electronAPI: {
      getIntroState: () => state.current(),
      acknowledgeIntro: value => state.acknowledge(value),
      getCustomProvider: () => effects.push('provider'), ...options.bridge
    },
    onlyoneIntro: options.missing ? undefined : {
      invite: options.noInvite ? undefined : view => { invites.push(view); return options.acceptInvite !== false },
      show(view) { tours.push(view); return options.accept !== false }
    }
  }
  const localStorage = { getItem: name => options.legacy?.[name] ?? null, setItem: name => effects.push(name) }
  vm.runInNewContext(source, { window, document, localStorage, requestAnimationFrame: fn => fn(), console, navigator: { language: 'en-US' } })
  return { api: window.onlyoneOnboarding, fields, effects, tours, invites, button, listeners, document }
}

test('fresh confirmation only: no receipt just for rendering, skip persists outside user settings', async t => {
  const dir = profile(t)
  const state = boot(dir)
  const view = renderer(state)
  await view.api.init()
  assert.equal(view.tours.length, 1)
  assert.equal(view.tours[0].mode, 'welcome')
  assert.equal(view.tours[0].version, version)
  assert.equal(view.tours[0].reopen, false)
  assert.deepEqual(fs.readdirSync(dir), [])
  await view.tours[0].onDismiss()
  assert.deepEqual(fs.readdirSync(dir), [receipt])
  assert.equal(fs.readFileSync(path.join(dir, receipt)).includes(version), false)
  assert.deepEqual(view.effects, [])
  assert.equal((await boot(dir).current()).seen, true)
})

test('no legacy marker: upgrade, dismiss, two cold starts and manual replay preserve every file', async t => {
  const dir = profile(t)
  const chat = seed(dir)
  const before = hashes(dir)
  const state = boot(dir)
  const first = renderer(state)
  await first.api.init()
  assert.equal(first.tours.length, 0)
  assert.equal(first.invites.length, 1)
  assert.equal(first.invites[0].version, version)
  assert.equal(fs.existsSync(path.join(dir, receipt)), false)
  await first.invites[0].onDismiss()
  await first.invites[0].onShow()
  assert.equal(first.tours.length, 0)
  assert.deepEqual(first.effects, [])
  const original = fs.readFileSync(path.join(dir, receipt))
  for (let n = 0; n < 2; n++) {
    const data = history(dir)
    const reboot = boot(dir, { integrity: data.integrity })
    assert.deepEqual(data.get('conversations', []), [chat])
    assert.equal(data.get('designs', [])[0].id, 'design-a')
    const view = renderer(reboot)
    await view.api.init()
    assert.equal(view.tours.length, 0)
    assert.equal(view.invites.length, 0)
    assert.equal(view.button.hidden, false)
    await view.listeners.click()
    assert.equal(view.tours[0].mode, 'whats-new')
    assert.equal(view.tours[0].reopen, true)
    await view.tours[0].onStart()
    assert.deepEqual(view.effects, [])
    assert.deepEqual(hashes(dir), before)
    assert.deepEqual(fs.readFileSync(path.join(dir, receipt)), original)
  }
})

test('a later installed release gets one tour; rollbacks do not replace the newer receipt', async t => {
  const dir = profile(t)
  seed(dir)
  const older = boot(dir, { version: '1.4.10' })
  assert.equal((await older.current()).seen, false)
  assert.equal((await older.acknowledge('1.4.10')).ok, true)
  const beta = boot(dir)
  assert.equal((await beta.current()).seen, false)
  assert.equal((await beta.acknowledge(version)).ok, true)
  const stable = boot(dir, { version: '1.5.0' })
  assert.equal((await stable.current()).seen, false)
  assert.equal((await stable.acknowledge('1.5.0')).ok, true)
  const before = fs.readFileSync(path.join(dir, receipt))
  assert.equal((await beta.current()).seen, true)
  assert.equal((await beta.acknowledge(version)).ok, false)
  assert.deepEqual(fs.readFileSync(path.join(dir, receipt)), before)
})

test('missing, ambiguous, and unreadable profiles are not first launches', async t => {
  const dir = profile(t)
  const absent = path.join(dir, 'absent')
  assert.equal((await boot(absent).current()).ok, false)
  assert.equal(fs.existsSync(absent), false)
  fs.mkdirSync(path.join(dir, 'data'))
  assert.equal((await boot(dir).current()).ok, false)
  fs.writeFileSync(path.join(dir, '1code-settings.json'), '{}')
  fs.writeFileSync(path.join(dir, receipt), 'not a readable encrypted receipt')
  const bytes = fs.readFileSync(path.join(dir, receipt))
  const state = boot(dir)
  assert.equal((await state.current()).ok, false)
  assert.equal((await state.acknowledge(version)).ok, false)
  assert.deepEqual(fs.readFileSync(path.join(dir, receipt)), bytes)
})

test('hold on unconfirmed integrity, migration, key loss, partial recovery or damaged settings', async t => {
  const dir = profile(t)
  seed(dir)
  const before = hashes(dir)
  const invalid = [
    null, {}, { ...healthy(), unreadable: null }, { ...healthy(), recovery: { conversations: 'conflict' } },
    ...['blocked', 'corrupt', 'unreadable', 'keyLost'].map(k => ({ ...healthy(), [k]: ['designs'] }))
  ]
  for (const integrity of invalid) {
    const state = boot(dir, { integrity: () => integrity })
    assert.equal((await state.current()).ok, false)
    assert.equal((await state.acknowledge(version)).ok, false)
  }
  for (const kind of ['migrate-v2-backup-failed', 'migrate-failed', 'shard-unreadable']) {
    const state = boot(dir, { storageEvents: () => [kind] })
    assert.equal((await state.current()).ok, false)
  }
  const notice = createProfileNotice({ fs: { existsSync() { throw Error('denied') } },
    app: { getPath: () => dir }, latency: { write() {} }, join: path.join })
  assert.equal(notice.settingsDamaged(), false)
  notice.archiveCorruptSettings('projects', 'bad test envelope')
  assert.equal(notice.settingsDamaged(), true)
  const blocked = boot(dir, { profileReady: () => !notice.settingsDamaged() })
  assert.equal((await blocked.current()).ok, false)
  assert.deepEqual(hashes(dir), before)
  assert.equal(fs.existsSync(path.join(dir, receipt)), false)
})

test('unresolved recovery keeps its warning, no receipt; after confirmation the tour is available', async t => {
  const dir = profile(t)
  seed(dir)
  const warning = { isConnected: true, remove() { throw Error('must keep recovery notification') } }
  let ready = false
  const state = boot(dir, { profileReady: () => ready })
  const view = renderer(state, { warning })
  await view.api.init()
  await view.api.open()
  assert.equal(view.tours.length, 0)
  assert.equal(view.document.getElementById('bootWarning'), warning)
  assert.equal(fs.existsSync(path.join(dir, receipt)), false)
  ready = true
  const recovered = renderer(state)
  await recovered.api.init()
  assert.equal(recovered.invites.length, 1)
  ready = false
  await recovered.invites[0].onDismiss()
  assert.equal(fs.existsSync(path.join(dir, receipt)), false)
})

test('incomplete boot, missing showcase, automated run or broken bridge never fall back to setup', async t => {
  const dir = profile(t)
  seed(dir)
  for (const option of [{ app: { introReady: () => false } }, { missing: true }, { warning: {} },
    { bridge: { getIntroState: async () => { throw Error('offline') } } },
    { bridge: { getIntroState: async () => ({ ok: true, mode: 'welcome' }) } },
    { bridge: { automatedRun: true } }]) {
    const view = renderer(boot(dir), option)
    await view.api.init()
    assert.equal(view.tours.length, 0)
    assert.equal(view.invites.length, 0)
    assert.deepEqual(view.effects, [])
  }
  const declined = renderer(boot(dir), { accept: false })
  await declined.api.init()
  assert.equal(fs.existsSync(path.join(dir, receipt)), false)
})

test('write failure and stale/foreign IPC requests cannot mark a release as seen', async t => {
  const dir = profile(t)
  seed(dir)
  const state = boot(dir, { safeStorage: { ...safeStorage, encryptStringAsync: async () => { throw Error('locked') } } })
  const routes = {}
  const mainFrame = {}
  state.register({ handle: (name, fn) => { routes[name] = fn } }, ev => ev === mainFrame)
  assert.equal((await routes['get-intro-state']({})).ok, false)
  assert.equal((await routes['get-intro-state'](mainFrame)).ok, true)
  assert.equal((await routes['acknowledge-intro']({}, version)).ok, false)
  assert.equal((await routes['acknowledge-intro'](mainFrame, '1.6.1')).ok, false)
  assert.equal((await routes['acknowledge-intro'](mainFrame, version)).ok, false)
  assert.equal((await state.current()).seen, false)
  assert.equal(fs.existsSync(path.join(dir, receipt)), false)
})

test('starting personalization acknowledges only the tour, even before a name is entered', async t => {
  const dir = profile(t)
  const state = boot(dir)
  const view = renderer(state, { allowSetup: true })
  await view.api.init()
  assert.equal(view.tours.length, 1)
  await view.tours[0].onStart()
  assert.equal(view.fields.get('#obCard').dataset.step, 'name')
  assert.deepEqual(view.effects, ['provider']) // existing getCustomProvider, never set*
  assert.equal((await boot(dir).current()).seen, true)
  assert.deepEqual(fs.readdirSync(dir), [receipt])
})

test('old markers, late work and ambiguous roots never start personalization', async t => {
  const dir = profile(t)
  const marker = renderer(boot(dir), { legacy: { 'onlyone.onboardingFollow': '0' } })
  await marker.api.init()
  assert.equal(marker.tours.length, 0)
  assert.equal(marker.invites.length, 1)
  assert.deepEqual(marker.effects, [])
  let worked = false
  const view = renderer(boot(dir), { app: { hasPriorWork: () => worked } })
  await view.api.init()
  worked = true
  assert.equal(await view.tours[0].onStart(), false)
  assert.deepEqual(view.effects, [])
  const legacyDir = profile(t)
  assert.equal((await boot(dir, { legacyDir }).current()).ok, false)
  assert.equal(fs.existsSync(path.join(dir, receipt)), false)
})

test('a missing index shard blocks the tour even on a legacy store that returns a partial list', async t => {
  const dir = profile(t)
  seed(dir)
  const shards = path.join(dir, 'data', 'conversations')
  const name = fs.readdirSync(shards).find(item => item !== 'index.json' && item.endsWith('.json'))
  assert.ok(name, 'actual sharded history expected')
  fs.renameSync(path.join(shards, name), path.join(dir, 'preserved-shard'))
  const before = hashes(dir)
  const events = new Set()
  const data = history(dir, kind => events.add(kind))
  const state = boot(dir, { integrity: data.integrity, storageEvents: () => events })
  data.get('conversations', [])
  assert.equal((await state.current()).ok, false)
  assert.deepEqual(hashes(dir), before)
  assert.equal(fs.existsSync(path.join(dir, receipt)), false)
})

test('recheck readiness after async crypto, and never replace a receipt that changed mid-write', async t => {
  const dir = profile(t)
  seed(dir)
  let ready = true
  const unavailable = boot(dir, { profileReady: () => ready, safeStorage: {
    ...safeStorage, isAsyncEncryptionAvailable: async () => { ready = false; return true }
  } })
  assert.equal((await unavailable.current()).ok, false)
  const late = encrypt(JSON.stringify({ schema: 1, version: '2.1.0' }))
  const state = boot(dir, { safeStorage: {
    ...safeStorage, encryptStringAsync: async text => {
      fs.writeFileSync(path.join(dir, receipt), late)
      return encrypt(text)
    }
  } })
  assert.equal((await state.current()).seen, false)
  assert.equal((await state.acknowledge(version)).ok, false)
  assert.deepEqual(fs.readFileSync(path.join(dir, receipt)), late)
})

test('only an explicit decision counts: open the tour, dismiss, or leave the invitation alone', async t => {
  for (const action of ['show', 'dismiss', 'none', 'failed-show', 'settings']) {
    const dir = profile(t)
    seed(dir)
    const before = hashes(dir)
    const state = boot(dir)
    const view = renderer(state, { accept: action !== 'failed-show' })
    await view.api.init()
    assert.equal(view.tours.length, 0)
    assert.equal(view.invites.length, 1)
    assert.equal(fs.existsSync(path.join(dir, receipt)), false)
    const invitation = view.invites[0]
    if (action === 'settings') await view.api.open()
    if (action === 'show' || action === 'failed-show') await invitation.onShow()
    if (action === 'dismiss') await invitation.onDismiss()
    if (action === 'show' || action === 'settings') {
      assert.equal(view.tours.length, 1)
      assert.equal(view.tours[0].mode, 'whats-new')
      assert.equal(view.tours[0].reopen, action === 'settings')
      assert.equal(fs.existsSync(path.join(dir, receipt)), true)
      const bytes = fs.readFileSync(path.join(dir, receipt))
      await view.tours[0].onDismiss()
      assert.deepEqual(fs.readFileSync(path.join(dir, receipt)), bytes)
    }
    const accepted = !['none', 'failed-show'].includes(action)
    assert.equal(fs.existsSync(path.join(dir, receipt)), accepted, action)
    assert.equal((await boot(dir).current()).seen, accepted, action)
    assert.deepEqual(hashes(dir), before)
    assert.deepEqual(view.effects, [])
  }
})

test('no invitation support, declined invitation or stale callbacks do not force a modal or a receipt', async t => {
  for (const options of [{ noInvite: true }, { acceptInvite: false }]) {
    const dir = profile(t)
    seed(dir)
    const view = renderer(boot(dir), options)
    assert.equal(await view.api.init(), false)
    await view.invites[0]?.onShow()
    await view.invites[0]?.onDismiss()
    assert.equal(view.tours.length, 0)
    assert.equal(fs.existsSync(path.join(dir, receipt)), false)
    assert.deepEqual(view.effects, [])
  }
})

test('clean boot does not depend on a destructive purge; pending or ambiguous local history blocks the tour', async () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
  const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8')
  const checks = main.match(/profileReady: (\(\) => [\s\S]*?)\r?\n\}\)/)[1]
  const profileReady = (has = () => false) => vm.runInNewContext('(' + checks + ')()', {
    cliJob: false, profileNotice: { settingsDamaged: () => false }, store: { has, get: () => undefined }
  })
  assert.equal(profileReady(), true, 'A clean install never needed to erase localStorage')
  assert.equal(profileReady(key => key === 'conversations'), false)
  assert.equal(profileReady(key => key === 'designs'), false)

  // Run the same pre/post migration checks that the renderer passes to the router.
  const helpers = app.slice(app.indexOf('  const LEGACY_STORAGE_KEYS = ['), app.indexOf('  function readLegacyConversations()'))
  const capture = app.match(/    const legacyCleanAtBoot = .*$/m)[0]
  const gate = app.match(/introReady: (async \(\) => [\s\S]*?),\r?\n +hasPriorWork:/)[1]
  let raw = null
  const localStorage = { getItem(key) {
    if (raw instanceof Error) throw raw
    return key === '1code_conversations_v7' ? raw : null
  } }
  const startup = () => vm.runInNewContext(helpers + '\n' + capture + ';\n(' + gate + ')', {
    localStorage, settingsLoaded: true, profileReads: true, projectsLoaded: true, historyLoaded: true,
    designsLoaded: true, recoveryLoaded: true, historyUnavailable: false,
    resumeCards: new Set(), designResumeCards: new Set()
  })
  const wasClean = startup()
  assert.equal(await wasClean(), true)
  raw = ' [ ] '
  assert.equal(await startup()(), true)
  for (const value of ['[{"id":"old"}]', 'bad json', '', '{}', '[null]', new Error('inaccessible')]) {
    raw = value
    const blocked = startup()
    assert.equal(await blocked(), false)
    assert.equal(await wasClean(), false)
    raw = null
    assert.equal(await blocked(), false, 'do not interrupt a launch that included a handoff')
    assert.equal(await startup()(), true, 'a clean restart is eligible')
  }
})

test('recovery between an invitation and click prevents both the dialog and receipt', async t => {
  const dir = profile(t)
  seed(dir)
  let valid = true
  const view = renderer(boot(dir), { app: { introReady: () => valid } })
  await view.api.init()
  valid = false
  await view.invites[0].onShow()
  assert.equal(view.tours.length, 0)
  assert.equal(fs.existsSync(path.join(dir, receipt)), false)
})

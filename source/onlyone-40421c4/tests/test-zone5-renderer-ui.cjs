'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const rootDir = path.join(__dirname, '..')
const read = (...parts) => fs.readFileSync(path.join(rootDir, ...parts), 'utf8')

let passed = 0
let failed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log('  ok ', name)
    passed++
  } catch (err) {
    failed++
    console.error('  FAIL', name, err && err.stack ? err.stack : err)
    process.exitCode = 1
  }
}

function loadMkKit() {
  const sandbox = {
    window: { __t: s => s, addEventListener: () => {} },
    document: { querySelector: () => null, addEventListener: () => {} },
    getComputedStyle: () => ({}),
    setTimeout,
    clearTimeout
  }
  sandbox.window.window = sandbox.window
  vm.runInNewContext(read('src', 'renderer', 'mk-kit.js'), sandbox, { filename: 'mk-kit.js' })
  return sandbox.window.OnlyoneMk
}

function makeFakeElement(id = '') {
  const listeners = new Map()
  const classes = new Set()
  return {
    id,
    hidden: false,
    disabled: false,
    value: '',
    textContent: '',
    classList: {
      add: (...cs) => cs.forEach(c => classes.add(c)),
      remove: (...cs) => cs.forEach(c => classes.delete(c)),
      toggle: (c, force) => {
        const on = force === undefined ? !classes.has(c) : Boolean(force)
        if (on) classes.add(c)
        else classes.delete(c)
        return on
      },
      contains: c => classes.has(c)
    },
    addEventListener: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, [])
      listeners.get(ev).push(fn)
    },
    dispatch: async (ev) => {
      for (const fn of (listeners.get(ev) || [])) await fn({ type: ev })
    }
  }
}

function loadProviderOAuth(electronAPI) {
  const els = {
    providerOAuthGroup: makeFakeElement('providerOAuthGroup'),
    providerOAuthState: makeFakeElement('providerOAuthState'),
    providerOAuthClientId: makeFakeElement('providerOAuthClientId'),
    providerOAuthMessage: makeFakeElement('providerOAuthMessage'),
    btnOAuthLogin: makeFakeElement('btnOAuthLogin'),
    btnOAuthCancel: makeFakeElement('btnOAuthCancel'),
    btnOAuthRefresh: makeFakeElement('btnOAuthRefresh'),
    btnOAuthLogout: makeFakeElement('btnOAuthLogout')
  }
  const sandbox = {
    window: { electronAPI },
    document: { activeElement: null },
    Set,
    String,
    Boolean
  }
  sandbox.window.window = sandbox.window
  vm.runInNewContext(read('src', 'renderer', 'provider-oauth.js'), sandbox, { filename: 'provider-oauth.js' })
  return { api: sandbox.window.OnlyoneProviderOAuth, els }
}

function loadProjectWisdom(electronAPI, confirmImpl) {
  const mk = loadMkKit()
  let innerHtml = ''
  const fakeBox = {
    dataset: { project: 'p1' },
    get innerHTML() { return innerHtml },
    set innerHTML(v) { innerHtml = v },
    querySelector: () => null
  }
  const host = {
    querySelector: sel => (sel === '#pjWisdom' ? fakeBox : null)
  }
  let currentProject = { id: 'p1', name: 'One' }
  const sandbox = {
    window: {
      OnlyoneMk: mk,
      electronAPI,
      confirm: confirmImpl
    },
    queueMicrotask: fn => fn(),
    Map,
    String,
    Boolean
  }
  sandbox.window.window = sandbox.window
  vm.runInNewContext(read('src', 'renderer', 'project-wisdom.js'), sandbox, { filename: 'project-wisdom.js' })
  const toasts = []
  const mod = sandbox.window.OnlyoneProjectWisdom.create({
    host,
    project: () => currentProject,
    toast: (m, err) => toasts.push({ m, err }),
    confirm: confirmImpl
  })
  return {
    mod,
    fakeBox,
    toasts,
    setProject: p => {
      currentProject = p
      fakeBox.dataset.project = p.id
    }
  }
}

async function run() {
  await test('mk-kit: ico("pin") returns non-empty SVG and IX supports o.cls', () => {
    const mk = loadMkKit()
    const pinSvg = mk.ico('pin')
    assert.match(pinSvg, /<path[^>]+d="/, 'ico("pin") must contain an SVG path')

    const withCls = mk.IX('pin', 'Pin', { cls: 'ws-pin on' })
    assert.match(withCls, /class="ibtn ws-pin on"/, 'IX must include o.cls on button')

    const plain = mk.IX('trash', 'Delete')
    assert.match(plain, /class="ibtn"/, 'IX without o.cls must keep class="ibtn"')
  })

  await test('provider-oauth: preserves success messages across sync() triggered by refreshProvider()', async () => {
    let oauthCtrl = null
    let statusObj = { supported: true, configured: true, connected: true, hasRefreshToken: true, expired: false, pending: false, clientId: 'cid-1' }
    const { api, els } = loadProviderOAuth({
      oauthStatus: async () => ({ ...statusObj }),
      oauthLogin: async () => ({ ok: true, status: { ...statusObj } }),
      oauthRefresh: async () => ({ ok: true, status: { ...statusObj } }),
      oauthLogout: async () => ({ ok: true, status: { ...statusObj, connected: false, hasRefreshToken: false } }),
      oauthSetConfig: async () => ({ ok: true, status: { ...statusObj } }),
      oauthCancel: async () => ({ ok: true })
    })
    let activePid = 'openai'
    oauthCtrl = api.create({
      t: s => s,
      $: id => els[id] || null,
      refreshProvider: async () => { await oauthCtrl.sync(activePid) }
    })

    await oauthCtrl.sync('openai')
    await els.btnOAuthLogin.dispatch('click')
    assert.equal(els.providerOAuthMessage.textContent, 'OAuth-сессия подключена')

    await els.btnOAuthRefresh.dispatch('click')
    assert.equal(els.providerOAuthMessage.textContent, 'Токен обновлён')

    await els.btnOAuthLogout.dispatch('click')
    assert.equal(els.providerOAuthMessage.textContent, 'Сессия отключена')

    // Switching providers clears the transient message
    activePid = 'anthropic'
    await oauthCtrl.sync('anthropic')
    assert.equal(els.providerOAuthMessage.textContent, '')
  })

  await test('provider-oauth: rejects from IPC restore button states and guard against provider switch', async () => {
    let resolveLogin
    const loginPromise = new Promise(r => { resolveLogin = r })
    let failNext = true
    const baseStatus = { supported: true, configured: true, connected: false, hasRefreshToken: false, expired: false, pending: false, clientId: 'cid-1' }
    const { api, els } = loadProviderOAuth({
      oauthStatus: async () => {
        if (failNext) throw new Error('ipc down')
        return { ...baseStatus }
      },
      oauthLogin: async (pid) => pid === 'openai' ? loginPromise : Promise.reject(new Error('login failed')),
      oauthRefresh: async () => { throw new Error('refresh failed') },
      oauthLogout: async () => { throw new Error('logout failed') },
      oauthSetConfig: async () => { throw new Error('config failed') }
    })
    const oauthCtrl = api.create({
      t: s => s,
      $: id => els[id] || null,
      refreshProvider: async () => {}
    })

    failNext = false
    await oauthCtrl.sync('anthropic')
    failNext = true
    await els.btnOAuthLogin.dispatch('click')
    assert.equal(els.btnOAuthLogin.hidden, false, 'btnLogin must not stay hidden after oauthLogin rejection')
    assert.equal(els.btnOAuthCancel.hidden, true, 'btnCancel must be hidden after oauthLogin rejection')
    assert.ok(els.providerOAuthMessage.classList.contains('error'))

    // Other IPC rejections are caught cleanly and restore disabled state
    await els.btnOAuthRefresh.dispatch('click')
    assert.equal(els.btnOAuthRefresh.disabled, false)
    await els.btnOAuthLogout.dispatch('click')
    assert.equal(els.btnOAuthLogout.disabled, false)
    await els.providerOAuthClientId.dispatch('change')
    assert.ok(els.providerOAuthMessage.classList.contains('error'))

    // Provider switch while oauthLogin is in flight
    failNext = false
    await oauthCtrl.sync('openai')
    const inflight = els.btnOAuthLogin.dispatch('click')
    await oauthCtrl.sync('anthropic')
    resolveLogin({ ok: true, status: { ...baseStatus, connected: true } })
    await inflight
    assert.equal(els.providerOAuthMessage.textContent, '', 'stale openai login must not overwrite anthropic message')
  })

  await test('project-wisdom: resets adding=false on project switch and confirms before wsclear', async () => {
    let clearCalls = 0
    let confirmResult = false
    let confirmCalls = 0
    const { mod, fakeBox, setProject } = loadProjectWisdom({
      wisdomList: async () => ({ ok: true, autoLearn: true, items: [{ id: 'n1', kind: 'fact', text: 'Note 1', pinned: false, hits: 1, source: { by: 'human' } }] }),
      wisdomClear: async () => { clearCalls++; return { ok: true } }
    }, async () => {
      confirmCalls++
      return confirmResult
    })

    mod.section({ id: 'p1', name: 'One' })
    await new Promise(r => setTimeout(r, 10))
    await mod.click('wsnew')
    assert.match(fakeBox.innerHTML, /class="ws-form"/, 'wsnew should open the add-note form')

    setProject({ id: 'p2', name: 'Two' })
    const html2 = mod.section({ id: 'p2', name: 'Two' })
    assert.doesNotMatch(html2, /class="ws-form"/, 'switching projects must reset adding=false')

    // Declining confirm must not clear
    confirmResult = false
    await mod.click('wsclear')
    assert.equal(confirmCalls, 1)
    assert.equal(clearCalls, 0)

    // Accepting confirm must clear
    confirmResult = true
    await mod.click('wsclear')
    assert.equal(confirmCalls, 2)
    assert.equal(clearCalls, 1)
  })

  console.log(JSON.stringify({ ok: !process.exitCode, passed, failed }))
}

run()

// Real phone page modules with a fake DOM, encrypted-store API and RPC stubs.
'use strict'
const assert = require('node:assert/strict')
const { loadPhone } = require('./fixtures/mobile-stand.cjs')

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(fn, why = 'state did not settle') {
  for (let i = 0; i < 80; i++) {
    if (fn()) return
    await sleep(5)
  }
  assert.fail(why)
}
function deferred() {
  let resolve, reject
  const promise = new Promise((ok, bad) => { resolve = ok; reject = bad })
  return { promise, resolve, reject }
}
async function open(options, kind = 'pc', id = 'c1') {
  const page = loadPhone(options)
  await until(() => page.app)
  page.app.go('chat', { kind, id })
  await until(() => page.$('composer-input'))
  await sleep(10)
  return page
}
function type(page, text) {
  const input = page.$('composer-input')
  input.value = text
  page.dom.fire(input, 'input')
}
function send(page) { page.dom.fire(page.$('send-btn'), 'click') }
function button(page, action) { return page.$('screen').querySelector('[data-act="' + action + '"]') }
function click(page, action) { assert(button(page, action), action); page.dom.fire(button(page, action), 'click') }
const ownData = () => ({
  settings: { lang: 'en', providers: [{id:'p', baseUrl:'https://test.invalid', key:'fake', model:'model'}] },
  chats: [{id:'c1', title:'Chat', providerId:'p', model:'model', messages:[]}]
})
const pcData = () => ({ settings: { lang: 'en' } })
const contents = page => page.$('msgs').textContent
const getPc = messages => ({ id:'c1', offset:0, total:messages.length, messages, live:null })
const sendCount = page => page.requests.filter(r => r.method === 'chat.send').length

const cases = {
  'draft survives back, restart and switching chats': async () => {
    const saved = pcData()
    const page = await open({saved})
    type(page, 'c1 draft')
    page.app.pop()
    page.app.go('chat', {kind:'pc', id:'c2'})
    type(page, 'c2 draft')
    page.app.pop()
    page.app.go('chat', {kind:'pc', id:'c1'})
    await until(() => page.$('composer-input').value === 'c1 draft')
    const restarted = await open({saved}, 'pc', 'c2')
    assert.equal(restarted.$('composer-input').value, 'c2 draft')
  },
  'lost acknowledgement does not replay, delete history or overwrite a new draft': async () => {
    const saved = pcData()
    const reply = deferred()
    const history = [{role:'user', content:'already here'}]
    const options = { saved, request: (method, params) => {
      if (method === 'chat.get') return getPc(history.slice())
      assert.equal(method, 'chat.send')
      history.push({role:'user', content:params.text})
      return reply.promise
    } }
    const page = await open(options)
    type(page, 'delivered once')
    send(page); send(page)
    await until(() => sendCount(page) === 1)
    type(page, 'new draft')
    page.fireRemote('status', 'online')
    await until(() => page.$('msgs').querySelectorAll('.msg-user').length === 2)
    reply.reject(new Error('response lost'))
    await until(() => /Delivery not confirmed/i.test(contents(page)))
    assert.equal(page.$('composer-input').value, 'new draft')
    assert.equal(page.$('msgs').querySelectorAll('.msg-user').length, 2)
    click(page, 'check-send')
    await sleep(15)
    assert.equal(sendCount(page), 1)
    const restarted = await open(options)
    assert.match(contents(restarted), /Delivery not confirmed/i)
    assert.equal(restarted.$('composer-input').value, 'new draft')
    send(restarted)
    assert.equal(sendCount(restarted), 0)
  },
  'offline or disk failure never issues a send and keeps the editor': async () => {
    let fail = false
    const saved = pcData()
    const page = await open({ saved, beforeSave: () => { if (fail) throw new Error('test disk full') } })
    page.remote.state.status = 'waiting'
    type(page, 'while offline')
    send(page)
    assert.equal(page.$('composer-input').value, 'while offline')
    assert.equal(sendCount(page), 0)
    await sleep(10)
    page.remote.state.status = 'online'
    fail = true
    type(page, 'keep if disk fails')
    send(page)
    await until(() => /could not save/i.test(page.$('toast')?.textContent || ''))
    assert.equal(page.$('composer-input').value, 'keep if disk fails')
    assert.equal(sendCount(page), 0)
  },
  'successful acknowledgement alone is not reported as durable delivery': async () => {
    const history = [{role:'user', content:'same text'}]
    const page = await open({saved:pcData(),request: method => method === 'chat.get' ? getPc(history.slice()) : {ok:true,queued:true}})
    type(page, 'same text')
    send(page)
    await until(() => /Queued on the computer/i.test(contents(page)))
    assert.equal(page.$('msgs').querySelectorAll('.msg-user').length, 1, 'historic identical message cannot be taken as this send')
    history.push({role:'user',content:'same text'})
    click(page, 'check-send')
    await until(() => !/Queued on the computer/i.test(contents(page)))
    assert.equal(page.$('msgs').querySelectorAll('.msg-user').length, 2)
    assert.equal(sendCount(page), 1)
  },
  'offline after encrypted staging is definitely not sent, then can retry once': async () => {
    const gate = deferred()
    let started = false, writes = 0
    const saved = pcData()
    const page = await open({saved,
      beforeSave: (key, state) => {
        if (!started && key.startsWith('composer-v1:') && state.outgoing?.status === 'unconfirmed') {
          started = true
          return gate.promise
        }
      },
      request: method => method === 'chat.get' ? getPc([]) : (++writes, {ok:true,queued:true})
    })
    type(page, 'move outbox')
    send(page)
    await until(() => started)
    type(page, 'do not replace')
    page.remote.state.status = 'waiting'
    gate.resolve()
    await until(() => /Not sent/i.test(contents(page)))
    assert.equal(writes, 0)
    assert.equal(page.$('composer-input').value, 'do not replace')
    page.remote.state.status = 'online'
    click(page, 'retry-pc-send')
    if (button(page, 'retry-pc-send')) click(page, 'retry-pc-send')
    await until(() => /Queued on the computer/i.test(contents(page)))
    assert.equal(writes, 1)
    assert.equal(page.$('composer-input').value, 'do not replace')
  },
  'a late failure in a closed chat cannot change another chat or its editor': async () => {
    const pending = deferred()
    const history = [{role:'user', content:'second chat history'}]
    const page = await open({ saved:pcData(),request: (method, params) => method === 'chat.get' ? getPc(params.id === 'c2' ? history : []) : pending.promise })
    type(page, 'go away during send')
    send(page)
    await until(() => sendCount(page) === 1)
    page.app.pop()
    page.app.go('chat', {kind:'pc',id:'c2'})
    await until(() => contents(page).includes('second chat history'))
    type(page, 'second chat draft')
    pending.reject(Error('response lost'))
    await sleep(15)
    assert.equal(page.$('msgs').querySelectorAll('.msg-user').length, 1)
    assert.equal(page.$('composer-input').value, 'second chat draft')
    assert.doesNotMatch(contents(page), /not confirmed/i)
  },
  'Android back then exit waits for the pending encrypted draft': async () => {
    const pause = deferred()
    let entered = false, backed, exits = 0
    const saved = pcData()
    const page = await open({saved, beforeSave: key => {
      if (!key.startsWith('composer-v1:')) return
      entered = true
      return pause.promise
    }, capacitor: { Plugins: { App: {
      addListener: (name, fn) => { if (name === 'backButton') backed = fn },
      getLaunchUrl: async () => null,
      exitApp: () => { exits++ }
    } } } })
    assert.equal(typeof backed, 'function')
    type(page, 'draft before Android exit')
    await until(() => entered)
    backed()
    const waiting = backed()
    await sleep(5)
    assert.equal(exits, 0)
    pause.resolve()
    await waiting
    assert.equal(exits, 1)
    const restarted = await open({saved})
    assert.equal(restarted.$('composer-input').value, 'draft before Android exit')
  },
  'autonomous provider preserves the pending prompt on a clean but truncated stream': async () => {
    function mockStream(chunks) {
      let i = 0
      return async () => ({ ok: true, body: { getReader: () => ({
        read: async () => i < chunks.length ? {done:false,value:new TextEncoder().encode(chunks[i++])} : {done:true}
      }) } })
    }
    const page = await open({ saved:ownData(), fetch: mockStream(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']) }, 'own')
    type(page, 'one saved prompt')
    send(page)
    await until(() => button(page, 'retry-own-answer'))
    assert.match(contents(page), /reply did not finish/i)
    assert.equal(page.$('msgs').querySelectorAll('.msg-user').length, 1)
  },
  'standalone message is persisted before streaming and retry reuses it after restart': async () => {
    const saved = ownData()
    const first = deferred()
    let started = 0
    const page = await open({saved, stream: () => { started++; return first.promise }}, 'own')
    type(page, 'first own prompt')
    send(page)
    await until(() => started === 1)
    assert.equal(saved.chats[0].messages[0]?.content, 'first own prompt')
    type(page, 'own next draft')
    await sleep(10)
    let retried = 0
    const restarted = await open({ saved, stream: async ({messages,onDelta}) => {
      retried++
      assert.equal(messages.filter(m => m.role === 'user' && m.content === 'first own prompt').length, 1)
      onDelta('answer', 'answer')
      return 'answer'
    } }, 'own')
    assert.equal(retried, 0)
    assert.equal(restarted.$('composer-input').value, 'own next draft')
    click(restarted, 'retry-own-answer')
    await until(() => contents(restarted).includes('answer') && !button(restarted, 'retry-own-answer'))
    await until(() => saved.chats[0].messages.at(-1)?.content === 'answer')
    assert.equal(retried, 1)
    assert.equal(saved.chats[0].messages.filter(message => message.role === 'user').length, 1)
    assert.equal(restarted.$('composer-input').value, 'own next draft')
  }
}

async function main() {
  let failed = 0
  for (const [name, run] of Object.entries(cases)) {
    try { await run(); console.log('ok', name) } catch (error) { failed++; console.error('FAIL', name, error.message) }
  }
  process.exitCode = failed ? 1 : 0
}
main().catch(error => { console.error(error); process.exitCode = 1 })

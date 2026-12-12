'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const tabWatch = require('../src/renderer/tab-watch.js')

const base = 'https://local-fixture.test'
function fixture () {
  let now = 0
  const notifications = [], injected = []
  const api = tabWatch.create({
    now: () => now,
    notify: event => notifications.push(event),
    inject: (id, js) => injected.push([id, js]),
    send: () => assert.fail('watch must not send a chat message'),
    screenshot: () => assert.fail('watch must not capture the page')
  })
  const start = (overrides = {}, id = 't1') => api.start(id, { chatId: 'c1', url: base + '/page?private=example', ...overrides })
  const observe = (after, id = 't1', url = base) => api.onChange(id, { after }, url)
  return { api, start, observe, notifications, injected, tick: ms => { now += ms } }
}

test('a change yields only a local typed notification, with source and bounded metadata', () => {
  const h = fixture()
  assert.equal(h.start().url, base)
  assert.equal(h.observe('Готово'), 'notified')
  assert.deepEqual(h.notifications, [{ source: 'browser-watch', kind: 'page-change', watchId: h.api.list()[0].id,
    chatId: 'c1', origin: base, observedAt: 0 }])
  assert.equal(h.api.list('c1')[0].notificationCount, 1)
  assert.equal(h.injected[0][1], tabWatch.OBSERVER)
  assert.doesNotThrow(() => new Function(tabWatch.OBSERVER))
})

test('literal conditions and rate limits do not turn an event into a schedule', () => {
  const h = fixture()
  assert.equal(h.start({ mode: 'text', pattern: '' }), null)
  h.start({ mode: 'text', pattern: 'ГОТОВО.', gapMs: 3000 })
  assert.equal(h.observe('ГОТОВО!'), 'no-match')
  assert.equal(h.observe('Готово.'), 'notified')
  h.tick(4000)
  assert.equal(h.notifications.length, 1, 'elapsed time is not a new event')
  assert.equal(h.observe('Готово. Всё хорошо.'), 'no-match')
  assert.equal(h.observe('Ждём'), 'no-match')
  assert.equal(h.observe('Готово.'), 'notified')
  assert.equal(h.observe('Ждём снова'), 'no-match')
  h.tick(5)
  assert.equal(h.observe('Готово.'), 'gap')
})

test('origin changes revoke only the affected watch; a tool cannot stop a different chat', () => {
  const h = fixture()
  const first = h.start()
  const second = h.start({ chatId: 'c2' }, 't2')
  assert.equal(h.start({ chatId: 'c2' }), null)
  assert.equal(h.api.stopById(second.id, 'c1'), false)
  assert.equal(h.api.stopChat(''), 0)
  assert.equal(h.api.sameOrigin('t1', base + '/new-path'), true)
  assert.equal(h.observe('Все готово', 't1', 'https://other-fixture.test'), 'origin-changed')
  assert.equal(h.api.stopById(first.id, 'c1'), false)
  assert.deepEqual(h.api.list().map(item => item.id), [second.id])
  assert.equal(h.notifications.length, 0)
  assert.equal(h.observe('Все готово', 't2'), 'notified')
  assert.equal(h.api.stopChat('c2'), 1)
  assert.equal(h.observe('Закрыто', 't2'), 'no-watch')
  assert.deepEqual(h.injected.filter(([, js]) => js === tabWatch.STOP_OBSERVER).map(([id]) => id), ['t1', 't2'])
})

test('notification floods are locally capped, and page text is bounded before parsing', () => {
  const h = fixture()
  h.start({ gapMs: 3000 })
  let last
  for (let i = 0; i < tabWatch.HOUR_LIMIT + 2; i++) {
    last = h.observe('Строка ' + i)
    h.tick(3000)
  }
  assert.equal(h.notifications.length, tabWatch.HOUR_LIMIT)
  assert.equal(last, 'hour-limit')
  assert.deepEqual(tabWatch.parseChange(tabWatch.MARK + JSON.stringify({ after: 'x'.repeat(601) })), { after: 'x'.repeat(600) })
  assert.equal(tabWatch.parseChange(tabWatch.MARK + '{broken'), null)
  assert.equal(tabWatch.parseChange(tabWatch.MARK + JSON.stringify({ after: 'x'.repeat(4200) })), null)
})

test('Watch production wiring exposes a status notification, not a chat send or a privilege', () => {
  const source = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
  const browser = source('src/renderer/browser-panel.js')
  const app = source('src/renderer/app.js')
  assert.match(browser, /notification_only: true/)
  assert.match(browser, /OnlyoneTabWatch\.create\(\{ inject: injectNow, notify: deps\.notify \}\)/)
  assert.match(app, /notice.source === 'browser-watch'\) showToast/)
  assert.doesNotMatch(browser, /watchOrigin|sendToChat|savePageScreenshot/)
  assert.doesNotMatch(source('src/preload/preload.js'), /watch-origin/)
})

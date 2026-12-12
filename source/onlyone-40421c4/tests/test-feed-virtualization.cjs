'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { performance } = require('node:perf_hooks')

const ROOT = path.join(__dirname, '..')
const FeedVirtualizer = require(path.join(ROOT, 'src/renderer/feed-virtualizer.js'))

function createMockDom() {
  class MockElement {
    constructor(tag) {
      this.tagName = tag.toUpperCase()
      this.className = ''
      this.dataset = {}
      this.style = {}
      this.children = []
      this.parentNode = null
      this.listeners = new Map()
      this.hidden = false
      this.textContent = ''
      this._offsetHeight = 180
    }
    setAttribute(k, v) { this[k] = v }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(fn)
    }
    click() {
      for (const fn of (this.listeners.get('click') || [])) fn()
    }
    appendChild(child) {
      if (child.parentNode && child.parentNode !== this) {
        child.parentNode.removeChild(child)
      }
      child.parentNode = this
      this.children.push(child)
      return child
    }
    insertBefore(child, ref) {
      if (child.parentNode && child.parentNode !== this) {
        child.parentNode.removeChild(child)
      }
      child.parentNode = this
      const idx = ref ? this.children.indexOf(ref) : -1
      if (idx === -1) this.children.push(child)
      else this.children.splice(idx, 0, child)
      return child
    }
    removeChild(child) {
      const idx = this.children.indexOf(child)
      if (idx !== -1) this.children.splice(idx, 1)
      child.parentNode = null
      return child
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this)
    }
    get offsetHeight() {
      if (this.style.height && this.style.height.endsWith('px')) {
        return parseFloat(this.style.height) || 0
      }
      return this._offsetHeight
    }
    get offsetTop() {
      if (!this.parentNode) return 0
      let y = 0
      for (const sibling of this.parentNode.children) {
        if (sibling === this) return y
        y += sibling.offsetHeight
      }
      return y
    }
  }

  const doc = { createElement: tag => new MockElement(tag) }
  const feed = new MockElement('div')
  feed.clientHeight = 720
  feed.scrollTop = 0
  feed.scrollTo = ({ top }) => { feed.scrollTop = top }
  Object.defineProperty(feed, 'scrollHeight', {
    get() {
      return feed.children.reduce((sum, c) => sum + c.offsetHeight, 0)
    }
  })
  const list = new MockElement('div')
  feed.appendChild(list)
  return { doc, feed, list, MockElement }
}

function makeChat(count) {
  const messages = []
  for (let i = 0; i < count; i++) {
    messages.push({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `Message #${i}`,
      at: 1000 + i
    })
  }
  return { id: `chat-${count}`, messages }
}

let failed = 0
let total = 0
function test(name, fn) {
  total++
  try {
    fn()
    console.log('  ok  ' + name)
  } catch (err) {
    failed++
    console.error('FAIL  ' + name + ': ' + (err && err.stack || err))
  }
}

test('короткие чаты (<= 40) не виртуализируются', () => {
  const fv = FeedVirtualizer.create()
  assert.equal(fv.shouldVirtualize(0), false)
  assert.equal(fv.shouldVirtualize(40), false)
  assert.equal(fv.shouldVirtualize(41), true)
})

test('длинный чат (1000 сообщений) рендерит только окно у хвоста и распорки', () => {
  const { doc, feed, list } = createMockDom()
  const created = []
  const fv = FeedVirtualizer.create({
    document: doc,
    createMessageNode: (_pane, _chat, msg, idx) => {
      created.push(idx)
      const el = doc.createElement('div')
      el.className = 'msg-item'
      el.dataset.idx = String(idx)
      el.dataset.at = String(msg.at)
      el._offsetHeight = idx % 3 === 0 ? 240 : 160
      return el
    }
  })

  const chat = makeChat(1000)
  const pane = { chatId: chat.id, dom: { feed, list }, stickToBottom: true }
  const info = fv.renderWindow(pane, chat)

  assert.equal(info.start, 968)
  assert.equal(info.end, 1000)
  assert.equal(info.mountedCount, 32)
  assert.equal(created.length, 32)
  // list.children = [topSpacer, ...32 messages, bottomSpacer]
  assert.equal(list.children.length, 34)
  const topSpacer = list.children[0]
  const bottomSpacer = list.children[list.children.length - 1]
  assert.equal(topSpacer.style.height, `${968 * 180}px`)
  assert.equal(bottomSpacer.style.height, '0px')
  const earlierBtn = topSpacer.children[0]
  assert.equal(earlierBtn.hidden, false)
  assert.ok(earlierBtn.textContent.includes('968'))
})

test('скролл вверх сдвигает окно и сохраняет якорную позицию без прыжков', () => {
  const { doc, feed, list } = createMockDom()
  const fv = FeedVirtualizer.create({
    document: doc,
    createMessageNode: (_pane, _chat, msg, idx) => {
      const el = doc.createElement('div')
      el.className = 'msg-item'
      el.dataset.idx = String(idx)
      el._offsetHeight = 200
      return el
    }
  })

  const chat = makeChat(500)
  const pane = { chatId: chat.id, dom: { feed, list }, stickToBottom: true }
  fv.renderWindow(pane, chat)

  // Scroll near top of the currently mounted window (index ~470)
  const state = fv.getState(pane)
  const anchorNode = state.nodes.get(472)
  const anchorTopBefore = anchorNode.offsetTop
  feed.scrollTop = anchorTopBefore - 100
  const offsetInViewBefore = anchorNode.offsetTop - feed.scrollTop

  const res = fv.syncWindow(pane, chat)
  assert.equal(res.changed, true)
  assert.ok(res.start < 468, `expected window to shift earlier, got start=${res.start}`)
  assert.ok(state.nodes.has(472), 'anchor node should remain mounted')
  const offsetInViewAfter = anchorNode.offsetTop - feed.scrollTop
  assert.ok(Math.abs(offsetInViewAfter - offsetInViewBefore) <= 1, `anchor jumped: ${offsetInViewBefore} -> ${offsetInViewAfter}`)
})

test('кнопка «Показать ранние» догружает предыдущие сообщения без потери якоря', () => {
  const { doc, feed, list } = createMockDom()
  const fv = FeedVirtualizer.create({
    document: doc,
    createMessageNode: (_pane, _chat, _msg, idx) => {
      const el = doc.createElement('div')
      el.className = 'msg-item'
      el._offsetHeight = 150
      return el
    }
  })

  const chat = makeChat(200)
  const pane = { chatId: chat.id, dom: { feed, list }, stickToBottom: false }
  fv.renderWindow(pane, chat)
  const state = fv.getState(pane)
  const oldStart = state.start
  const anchorNode = state.nodes.get(oldStart)
  feed.scrollTop = anchorNode.offsetTop
  const offsetBefore = anchorNode.offsetTop - feed.scrollTop

  const earlierBtn = list.children[0].children[0]
  earlierBtn.click()

  assert.ok(state.start < oldStart, 'start should decrease after clicking earlier')
  const offsetAfter = anchorNode.offsetTop - feed.scrollTop
  assert.ok(Math.abs(offsetAfter - offsetBefore) <= 1, 'anchor should not jump on loadEarlier')
})

test('переход к сообщению (scrollToMessage) и возврат к хвосту (prepareJumpToBottom)', () => {
  const { doc, feed, list } = createMockDom()
  const fv = FeedVirtualizer.create({
    document: doc,
    createMessageNode: (_pane, _chat, msg, idx) => {
      const el = doc.createElement('div')
      el.className = 'msg-item'
      el.dataset.at = String(msg.at)
      el._offsetHeight = 180
      return el
    }
  })

  const chat = makeChat(600)
  const pane = { chatId: chat.id, dom: { feed, list }, stickToBottom: true }
  fv.renderWindow(pane, chat)

  // Message at index 50 (at = 1050) is not mounted initially
  const targetNode = fv.scrollToMessage(pane, chat, msg => msg.at === 1050)
  assert.ok(targetNode, 'scrollToMessage should mount and return target node')
  assert.equal(targetNode.dataset.at, '1050')
  assert.ok(fv.getState(pane).start <= 50 && fv.getState(pane).end > 50)

  // Jump back to bottom
  fv.prepareJumpToBottom(pane, chat)
  assert.equal(fv.getState(pane).end, 600)
  assert.equal(list.children[list.children.length - 1].style.height, '0px')
})

test('проводка в app.js, index.html и i18n.js корректна', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/renderer/index.html'), 'utf8')
  const app = fs.readFileSync(path.join(ROOT, 'src/renderer/app.js'), 'utf8')
  const i18n = fs.readFileSync(path.join(ROOT, 'src/renderer/i18n.js'), 'utf8')

  const fvIdx = html.indexOf('<script src="feed-virtualizer.js"></script>')
  const appIdx = html.indexOf('<script src="app.js"></script>')
  assert.ok(fvIdx > 0 && fvIdx < appIdx, 'feed-virtualizer.js должен подключаться до app.js')

  assert.ok(app.includes('OnlyoneFeedVirtualizer.create('), 'app.js должен создавать feedVirtualizer')
  assert.ok(app.includes('fv.renderWindow('), 'renderMessages должен вызывать fv.renderWindow')
  assert.ok(app.includes('prepareJumpToBottom('), 'jumpToBottom должен вызывать prepareJumpToBottom')
  assert.ok(app.includes('scrollToMessage('), 'scrollToTaskMessage должен вызывать scrollToMessage')
  assert.ok(i18n.includes("'Показать ранние (%s)'"), 'i18n.js должен содержать перевод кнопки')
})

test('замер производительности: 1000 сообщений (полный рендер vs виртуализованное окно)', () => {
  const { doc, feed, list } = createMockDom()
  const chat = makeChat(1000)

  const buildHeavyNode = (idx) => {
    const el = doc.createElement('div')
    el.className = 'msg-item'
    el.dataset.idx = String(idx)
    // Simulate markdown/DOM subtree construction work
    for (let k = 0; k < 25; k++) {
      const p = doc.createElement('p')
      p.textContent = `Line ${k} of message ${idx}`
      el.appendChild(p)
    }
    return el
  }

  const t0 = performance.now()
  for (let i = 0; i < chat.messages.length; i++) {
    list.appendChild(buildHeavyNode(i))
  }
  const fullMs = performance.now() - t0
  const fullDomCount = list.children.length

  list.children = []
  const fv = FeedVirtualizer.create({
    document: doc,
    createMessageNode: (_pane, _chat, _msg, idx) => buildHeavyNode(idx)
  })
  const pane = { chatId: chat.id, dom: { feed, list }, stickToBottom: true }

  const t1 = performance.now()
  fv.renderWindow(pane, chat)
  const virtMs = performance.now() - t1
  const virtDomCount = list.children.length

  console.log(`   [bench 1000 msgs] full: ${fullMs.toFixed(2)}ms (${fullDomCount} DOM nodes) | virt: ${virtMs.toFixed(2)}ms (${virtDomCount} DOM nodes)`)
  assert.ok(virtDomCount < 50, `expected < 50 DOM nodes, got ${virtDomCount}`)
  assert.ok(virtMs < fullMs, `expected virtualized render (${virtMs.toFixed(2)}ms) to be faster than full (${fullMs.toFixed(2)}ms)`)
})

console.log(JSON.stringify({ ok: failed === 0, total, failed }))
process.exitCode = failed ? 1 : 0

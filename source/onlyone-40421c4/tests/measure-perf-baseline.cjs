'use strict'

// P1-P2 performance baseline measurement script (outside npm test).
// Measures:
// 1. bulk-store v1 vs v2 (100 chats, writing 1 modified chat: time + memory)
// 2. feed-virtualizer on 1000 messages (initial render + scroll updates)
// 3. repo-map indexing on src/main + cold-start require of core main modules without window

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { performance } = require('node:perf_hooks')

const ROOT = path.join(__dirname, '..')
const bulkStore = require(path.join(ROOT, 'src/main/bulk-store.js'))
const FeedVirtualizer = require(path.join(ROOT, 'src/renderer/feed-virtualizer.js'))
const repoMap = require(path.join(ROOT, 'src/main/repo-map.cjs'))

const encode = json => ({ enc: 'plain', data: Buffer.from(json, 'utf8').toString('base64') })
const decode = envelope => JSON.parse(Buffer.from(envelope.data, 'base64').toString('utf8'))

function makeChats(count, fillerBytes = 32 * 1024) {
  const filler = 'x'.repeat(fillerBytes)
  const chats = []
  for (let i = 0; i < count; i++) {
    chats.push({
      id: `chat-${i}`,
      title: `Chat ${i}`,
      updatedAt: 1000 + i,
      messages: [
        { role: 'user', content: `Prompt ${i} ${filler}`, timestamp: 1000 + i },
        { role: 'assistant', content: `Reply ${i} ${filler}`, timestamp: 1001 + i }
      ]
    })
  }
  return chats
}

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
    appendChild(child) {
      if (child.parentNode && child.parentNode !== this) child.parentNode.removeChild(child)
      child.parentNode = this
      this.children.push(child)
      return child
    }
    insertBefore(child, ref) {
      if (child.parentNode && child.parentNode !== this) child.parentNode.removeChild(child)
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
    remove() { if (this.parentNode) this.parentNode.removeChild(this) }
    get offsetHeight() {
      if (this.style.height && this.style.height.endsWith('px')) return parseFloat(this.style.height) || 0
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
  const list = new MockElement('div')
  feed.appendChild(list)
  return { doc, feed, list }
}

async function measureBulkStore() {
  const dirV1 = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-v1-'))
  const dirV2 = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-v2-'))
  try {
    const chatsV1 = makeChats(100)
    const chatsV2 = makeChats(100)
    const totalBytes = JSON.stringify(chatsV1).length

    const storeV1 = bulkStore.create({ dir: dirV1, encode, decode })
    storeV1.set('conversations', chatsV1)
    await storeV1.flush()

    const storeV2 = bulkStore.create({ dir: dirV2, encode, decode, shardKeys: ['conversations'] })
    storeV2.set('conversations', chatsV2, chatsV2.map(bulkStore.digestOf))
    await storeV2.flush()

    const v1Times = []
    const memV1Before = process.memoryUsage().heapUsed
    for (let i = 0; i < 5; i++) {
      chatsV1[i].messages = chatsV1[i].messages.concat({ role: 'user', content: `delta-${i}`, timestamp: 5000 + i })
      const t0 = performance.now()
      storeV1.set('conversations', chatsV1)
      await storeV1.flush()
      v1Times.push(performance.now() - t0)
    }
    const memV1DeltaKb = Math.round((process.memoryUsage().heapUsed - memV1Before) / 1024)

    const v2Times = []
    const memV2Before = process.memoryUsage().heapUsed
    for (let i = 0; i < 5; i++) {
      chatsV2[i].messages = chatsV2[i].messages.concat({ role: 'user', content: `delta-${i}`, timestamp: 5000 + i })
      const t0 = performance.now()
      storeV2.set('conversations', chatsV2, chatsV2.map(bulkStore.digestOf))
      await storeV2.flush()
      v2Times.push(performance.now() - t0)
    }
    const memV2DeltaKb = Math.round((process.memoryUsage().heapUsed - memV2Before) / 1024)

    const avg = arr => Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2))
    return {
      chats: 100,
      payloadMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
      v1AvgMs: avg(v1Times),
      v2AvgMs: avg(v2Times),
      speedupX: Number((avg(v1Times) / Math.max(0.01, avg(v2Times))).toFixed(2)),
      memV1DeltaKb,
      memV2DeltaKb
    }
  } finally {
    fs.rmSync(dirV1, { recursive: true, force: true })
    fs.rmSync(dirV2, { recursive: true, force: true })
  }
}

function measureFeedVirtualizer() {
  const { doc, feed, list } = createMockDom()
  const pane = { dom: { feed, list, earlierBtn: null } }
  const messages = Array.from({ length: 1000 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `Message #${i}`,
    timestamp: 1000 + i
  }))
  const chat = { id: 'perf-chat', messages }
  const virt = FeedVirtualizer.create({
    document: doc,
    createMessageNode: (_p, _c, msg, idx) => {
      const el = doc.createElement('div')
      el.textContent = `${idx}:${msg.content}`
      el._offsetHeight = 160
      return el
    }
  })

  const t0 = performance.now()
  virt.renderWindow(pane, chat)
  const mountMs = Number((performance.now() - t0).toFixed(2))

  const t1 = performance.now()
  for (const pos of [0, 30000, 60000, 90000, 120000]) {
    feed.scrollTop = pos
    virt.syncWindow(pane, chat)
  }
  const scroll5Ms = Number((performance.now() - t1).toFixed(2))
  return { messages: 1000, mountMs, scroll5Ms, mountedNodes: list.children.length }
}

async function measureRepoMapAndColdStart() {
  const tReq0 = performance.now()
  require(path.join(ROOT, 'src/main/pre-update-backup.cjs'))
  require(path.join(ROOT, 'src/main/history-guard.js'))
  require(path.join(ROOT, 'src/main/quit-guard.js'))
  require(path.join(ROOT, 'src/main/latency-log.js'))
  const coldStartMs = Number((performance.now() - tReq0).toFixed(2))

  repoMap.invalidateAll()
  const tMap0 = performance.now()
  const index = await repoMap.buildIndex({ root: path.join(ROOT, 'src/main') })
  const repoMapMs = Number((performance.now() - tMap0).toFixed(2))
  return {
    coldStartMs,
    repoMapMs,
    filesIndexed: Array.isArray(index.files) ? index.files.length : (index.files ?? 0),
    symbolsIndexed: index.symbols?.length ?? 0
  }
}

async function main() {
  const bulk = await measureBulkStore()
  const feed = measureFeedVirtualizer()
  const startup = await measureRepoMapAndColdStart()
  console.log(JSON.stringify({ ok: true, bulk, feed, startup }, null, 2))
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})

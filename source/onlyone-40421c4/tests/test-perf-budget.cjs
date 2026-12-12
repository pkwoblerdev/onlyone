'use strict'

// Lightweight performance budget regression test (part of test:break-fixes).
// Uses generous thresholds so it catches real O(N^2) regressions without flaking on CI.

const assert = require('node:assert/strict')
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

async function main() {
  let checks = 0

  // 1. bulk-store v2 incremental write for 100 chats (1 changed) must be fast
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-perf-budget-'))
  try {
    const filler = 'x'.repeat(16 * 1024)
    const chats = Array.from({ length: 100 }, (_, i) => ({
      id: `chat-${i}`,
      title: `Chat ${i}`,
      updatedAt: 1000 + i,
      messages: [{ role: 'user', content: filler, timestamp: 1000 + i }]
    }))
    const store = bulkStore.create({ dir, encode, decode, shardKeys: ['conversations'] })
    store.set('conversations', chats, chats.map(bulkStore.digestOf))
    await store.flush()

    chats[42].messages.push({ role: 'user', content: 'new msg', timestamp: 9999 })
    const t0 = performance.now()
    store.set('conversations', chats, chats.map(bulkStore.digestOf))
    await store.flush()
    const v2Ms = performance.now() - t0
    assert.ok(v2Ms < 500, `bulk-store v2 single-chat save took ${v2Ms.toFixed(1)}ms (budget < 500ms)`)
    checks++
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // 2. feed-virtualizer 1000 messages mount + scroll within budget
  {
    const mkEl = tag => ({
      tagName: tag.toUpperCase(),
      className: '',
      dataset: {},
      style: {},
      children: [],
      parentNode: null,
      hidden: false,
      textContent: '',
      _offsetHeight: 160,
      setAttribute(k, v) { this[k] = v },
      addEventListener() {},
      appendChild(c) { c.parentNode = this; this.children.push(c); return c },
      insertBefore(c, r) {
        c.parentNode = this
        const idx = r ? this.children.indexOf(r) : -1
        if (idx === -1) this.children.push(c)
        else this.children.splice(idx, 0, c)
        return c
      },
      removeChild(c) {
        const idx = this.children.indexOf(c)
        if (idx !== -1) this.children.splice(idx, 1)
        c.parentNode = null
        return c
      },
      get offsetHeight() {
        return (this.style.height && this.style.height.endsWith('px')) ? (parseFloat(this.style.height) || 0) : this._offsetHeight
      },
      get offsetTop() { return 0 }
    })
    const doc = { createElement: mkEl }
    const feed = mkEl('div')
    feed.clientHeight = 720
    feed.scrollTop = 0
    const list = mkEl('div')
    feed.appendChild(list)
    const pane = { dom: { feed, list, earlierBtn: null } }
    const chat = {
      id: 'c1',
      messages: Array.from({ length: 1000 }, (_, i) => ({ role: 'user', content: `m${i}` }))
    }
    const virt = FeedVirtualizer.create({
      document: doc,
      createMessageNode: (_p, _c, msg) => {
        const el = doc.createElement('div')
        el.textContent = msg.content
        return el
      }
    })
    const t0 = performance.now()
    virt.renderWindow(pane, chat)
    feed.scrollTop = 40000
    virt.syncWindow(pane, chat)
    const elapsed = performance.now() - t0
    assert.ok(elapsed < 500, `feed-virtualizer 1000 msgs took ${elapsed.toFixed(1)}ms (budget < 500ms)`)
    assert.ok(list.children.length < 100, 'must virtualize instead of mounting all 1000 nodes')
    checks++
  }

  // 3. repo-map indexing on src/main within budget
  {
    repoMap.invalidateAll()
    const t0 = performance.now()
    const index = await repoMap.buildIndex({ root: path.join(ROOT, 'src/main') })
    const elapsed = performance.now() - t0
    assert.ok(index.symbols.length > 0, 'repo-map should find symbols in src/main')
    assert.ok(elapsed < 5000, `repo-map buildIndex took ${elapsed.toFixed(1)}ms (budget < 5000ms)`)
    checks++
  }

  console.log(JSON.stringify({ ok: true, checks, failed: 0 }))
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})

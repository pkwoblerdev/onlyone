'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.join(__dirname, '..')
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8')

let failed = 0
let total = 0

function check(name, fn) {
  total++
  try {
    fn()
    console.log('  ok  ' + name)
  } catch (err) {
    failed++
    console.error('FAIL [' + name + ']: ' + (err && err.stack ? err.stack : err))
  }
}

async function main() {
  const tokenSaver = require('../src/main/token-saver.cjs')
  const usagePanel = require('../src/renderer/usage-panel.js')

  check('token-saver getAllStats aggregates per-chat usage and savings', () => {
    tokenSaver.resetStats()
    tokenSaver.recordUsage('chat-a', {
      input_tokens: 1200,
      output_tokens: 300,
      cache_read_input_tokens: 800
    })
    tokenSaver.recordSaving('chat-a', { savedTokens: 250, dedupedReads: 2, prunedResults: 1 })
    tokenSaver.recordUsage('chat-b', {
      input_tokens: 500,
      output_tokens: 100,
      cache_read_input_tokens: 0
    })

    const all = tokenSaver.getAllStats()
    assert.equal(all.totalInputTokens, 1700)
    assert.equal(all.totalOutputTokens, 400)
    assert.equal(all.totalCachedTokens, 800)
    assert.equal(all.cacheHits, 1)
    assert.equal(all.savedTokens, 250)
    assert.equal(all.dedupedReads, 2)
    assert.equal(all.prunedResults, 1)
    assert.equal(all.chatCount, 2)
    assert.equal(all.chats[0].chatId, 'chat-a')
    assert.equal(all.chats[1].chatId, 'chat-b')
    tokenSaver.resetStats()
  })

  check('main.js token-saver:stats IPC supports all:true', () => {
    const mainJs = read('src/main/main.js')
    assert.match(mainJs, /ipcMain\.handle\('token-saver:stats'[\s\S]*if\s*\(all\)\s*return\s+tokenSaver\.getAllStats\(\)/)
  })

  await (async () => {
    total++
    try {
      const host = { innerHTML: '' }
      const refreshBtn = { addEventListener: () => {} }
      const panel = usagePanel.create({
        $: id => (id === 'usagePanelHost' ? host : id === 'usageRefreshBtn' ? refreshBtn : null),
        t: s => s,
        getActiveChatId: () => 'chat-1',
        getConversations: () => [{ id: 'chat-1', title: 'Alpha Chat' }],
        electronAPI: {
          tokenSaverStats: async ({ all, chatId } = {}) => {
            if (all) {
              return {
                mode: 'balanced',
                totalInputTokens: 2500,
                totalOutputTokens: 600,
                totalCachedTokens: 1250,
                cacheHits: 3,
                savedTokens: 450,
                dedupedReads: 4,
                prunedResults: 2,
                chatCount: 1,
                chats: [{ chatId: 'chat-1', totalInputTokens: 2500, totalOutputTokens: 600, totalCachedTokens: 1250, savedTokens: 450 }]
              }
            }
            return {
              mode: 'balanced',
              totalInputTokens: chatId === 'chat-1' ? 2500 : 0,
              totalOutputTokens: 600,
              totalCachedTokens: 1250,
              savedTokens: 450
            }
          }
        }
      })

      const stats = await panel.refresh()
      assert.equal(stats.totalInputTokens, 2500)
      assert.ok(host.innerHTML.includes('id="usageSummaryGroup"'))
      assert.ok(host.innerHTML.includes('id="usageInputTokens"'))
      assert.ok(host.innerHTML.includes('2 500'))
      assert.ok(host.innerHTML.includes('1 250 (50%)'))
      assert.ok(host.innerHTML.includes('Alpha Chat'))
      assert.ok(host.innerHTML.includes('id="usageCurrentChatGroup"'))
      assert.ok(host.innerHTML.includes('id="usageChatsGroup"'))
      console.log('  ok  usage-panel.js renders summary, current chat, and per-chat rows')
    } catch (err) {
      failed++
      console.error('FAIL [usage-panel.js render]: ' + (err && err.stack ? err.stack : err))
    }
  })()

  check('index.html wires Usage tab, panel, usage-panel.js, and hidden scroll buttons', () => {
    const html = read('src/renderer/index.html')
    assert.ok(html.includes('id="tab-usage"'))
    assert.ok(html.includes('data-settings-tab="usage"'))
    assert.ok(html.includes('id="panel-usage"'))
    assert.ok(html.includes('id="usagePanelHost"'))
    assert.ok(html.includes('<script src="usage-panel.js"></script>'))
    assert.match(html, /<button[^>]*id="scrollDownBtn"[^>]*\bhidden\b/)
    assert.match(html, /<button[^>]*id="splitScrollDownBtn"[^>]*\bhidden\b/)
  })

  check('checkme #15: split view context menu + splitChatLabel sync in selectChat', () => {
    const chatList = read('src/renderer/chat-list.js')
    const appJs = read('src/renderer/app.js')
    assert.ok(chatList.includes("t('Открыть рядом (Split view)')"))
    assert.ok(chatList.includes('if (!splitOpen) toggleSplitView(true)'))
    assert.ok(chatList.includes('if (getPanes()[1]) selectChat(getPanes()[1], chat.id)'))
    assert.match(appJs, /if\s*\(pane === panes\[1\]\)\s*\{\s*splitChatId = chatId[\s\S]*el\.splitChatLabel\.textContent/)
  })

  check('checkme #19: scrollDownBtn hidden on empty chat in renderMessages and setupScrollTracking', () => {
    const appJs = read('src/renderer/app.js')
    const css = read('src/renderer/index.css')
    assert.ok(appJs.includes('pane.dom.scrollBtn.hidden = empty'))
    assert.ok(appJs.includes('pane.dom.scrollBtn.classList.remove(\'visible\')'))
    assert.ok(css.includes('.scroll-down-btn[hidden] { display: none; }'))
  })

  check('checkme #10: message-blocks.js renders .rail-open for grouped items and file-change rows', () => {
    const mbCode = read('src/renderer/message-blocks.js')
    assert.ok(mbCode.includes('file-change-open'))
    assert.ok(mbCode.includes("const itemPath = item.path || item.detail || ''"))

    // Load message-blocks.js in a minimal DOM-less sandbox to check fileChangesBlockHtml output
    const sandbox = {
      window: {},
      document: { createElement: () => ({}) },
      t: s => s,
      escapeHtml: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
    }
    vm.createContext(sandbox)
    vm.runInContext(mbCode, sandbox)
    assert.ok(sandbox.window.OnlyoneMessageBlocks)
    const blocksApi = sandbox.window.OnlyoneMessageBlocks.create({
      t: sandbox.t,
      escapeHtml: sandbox.escapeHtml,
      countWord: (n, one) => `${n} ${one}`
    })
    const html = blocksApi.fileChangesBlockHtml([
      { action: 'updated', file: 'src/app.js', path: 'src/app.js', added: 3, removed: 1 }
    ])
    assert.ok(html.includes('class="rail-open file-change-open"'))
    assert.ok(html.includes('data-path="src/app.js"'))
  })

  console.log(`test-usage-and-checkme: ${total - failed}/${total} passed`)
  process.exit(failed ? 1 : 0)
}

main()

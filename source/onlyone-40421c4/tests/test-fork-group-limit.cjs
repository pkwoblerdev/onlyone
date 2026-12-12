'use strict'
// Ф-4: общий лимит группы связанных форков чата (ручных и по предложению).
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const forks = require('../src/renderer/chat-forks.js')
const proposalModel = require('../src/renderer/fork-proposal.js')

let failed = 0
function check (name, fn) {
  try {
    fn()
    console.log('ok -', name)
  } catch (error) {
    failed++
    console.error('FAIL -', name, '\n', error)
  }
}

const msg = text => ({ role: 'user', content: text, timestamp: 1 })
const makeChat = (id, parentChatId = null, extra = {}) => ({
  id,
  title: id,
  messages: [msg('q ' + id)],
  ...(parentChatId ? { fork: { version: 1, kind: 'text-snapshot', parentChatId, sourceMessageIndex: 0, createdAt: 1, ...extra } } : {})
})

check('chat-forks экспортирует MAX_GROUP_FORKS, groupRootId, groupForkCount и checkGroupLimit', () => {
  assert.equal(typeof forks.MAX_GROUP_FORKS, 'number')
  assert.ok(forks.MAX_GROUP_FORKS >= 5)
  assert.equal(typeof forks.groupRootId, 'function')
  assert.equal(typeof forks.groupForkCount, 'function')
  assert.equal(typeof forks.checkGroupLimit, 'function')
})

check('подсчёт группы объединяет ветки на разной глубине и не смешивает разные корни', () => {
  const chats = [
    makeChat('root-a'),
    makeChat('a1', 'root-a'),
    makeChat('a1-1', 'a1'),
    makeChat('a2', 'root-a'),
    makeChat('root-b'),
    makeChat('b1', 'root-b')
  ]
  assert.equal(forks.groupRootId(chats, 'a1-1'), 'root-a')
  assert.equal(forks.groupForkCount(chats, 'root-a'), 3)
  assert.equal(forks.groupForkCount(chats, 'a1-1'), 3)
  assert.equal(forks.groupForkCount(chats, 'root-b'), 1)
})

check('ручной форк (child) отклоняется при достижении общего лимита группы, но другой корень свободен', () => {
  const limit = forks.MAX_GROUP_FORKS
  const chats = [makeChat('root-a'), makeChat('root-b')]
  for (let i = 0; i < limit; i++) {
    const parentId = i === 0 ? 'root-a' : 'a-' + (i - 1)
    chats.push(makeChat('a-' + i, parentId))
  }
  const snapA = forks.snapshot(chats[0], 0)
  assert.throws(
    () => forks.child(chats[0], snapA, 'Over limit', 'a-over', 10, { conversations: chats }),
    /fork-group-limit/
  )
  // От ветки в той же группе — тоже отказ
  const deep = chats.at(-1)
  const snapDeep = forks.snapshot(deep, 0)
  assert.throws(
    () => forks.child(deep, snapDeep, 'Over limit deep', 'a-over-2', 10, { conversations: chats }),
    /fork-group-limit/
  )
  // В другой группе — разрешено
  const snapB = forks.snapshot(chats[1], 0)
  const okB = forks.child(chats[1], snapB, 'Branch B', 'b-0', 10, { conversations: chats })
  assert.equal(okB.fork.parentChatId, 'root-b')
})

check('принятие предложения (accept) уважает общий лимит группы, но идемпотентно возвращает уже созданного ребёнка', () => {
  const limit = forks.MAX_GROUP_FORKS
  const root = makeChat('root-p')
  const chats = [root]
  for (let i = 0; i < limit - 1; i++) {
    chats.push(makeChat('p-' + i, 'root-p'))
  }
  const raw1 = { title: 'Sub 1', goal: 'Do 1', reason: 'r', context: { mode: 'messages', end: 0 } }
  const prop1 = proposalModel.normalize(raw1, { parentChatId: 'root-p', messages: root.messages, now: 10 })
  const res1 = proposalModel.accept(prop1, { source: root, conversations: chats, forkApi: forks, newId: 'p-last', now: 20 })
  assert.equal(res1.created, true)
  chats.push(res1.chat)

  // Повторный клик по уже принятому предложению на границе лимита возвращает существующий чат
  const idem = proposalModel.accept(prop1, { source: root, conversations: chats, forkApi: forks, newId: 'p-dup', now: 21 })
  assert.equal(idem.created, false)
  assert.equal(idem.chat.id, 'p-last')

  // Новое предложение сверх лимита отклоняется (и для messages, и для summary)
  const raw2 = { title: 'Sub 2', goal: 'Do 2', reason: 'r', context: { mode: 'summary', summary: 'ctx' } }
  const prop2 = proposalModel.normalize(raw2, { parentChatId: 'root-p', messages: root.messages, now: 11 })
  assert.throws(
    () => proposalModel.accept(prop2, { source: root, conversations: chats, forkApi: forks, newId: 'p-over', now: 22 }),
    /fork-group-limit/
  )
})

check('проводка в app.js: forkChat и acceptForkProposal передают conversations и сообщают о лимите группы', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8')
  assert.match(app, /checkGroupLimit\?\.\(conversations,\s*source\.id\)/)
  assert.match(app, /OnlyoneChatForks\.child\(source,\s*preview,\s*title,\s*crypto\.randomUUID\(\),\s*Date\.now\(\),\s*\{\s*conversations\s*\}\)/)
  assert.match(app, /fork-group-limit/)
})

console.log(JSON.stringify({ ok: failed === 0, failed }))
process.exit(failed ? 1 : 0)

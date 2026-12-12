'use strict'

const assert = require('node:assert/strict')
const { collectTaskItems, filterTaskItems, taskCardHtml, renderTaskItems, bindTaskItems } = require('../src/renderer/task-center')

const conversations = [{
  id: 'chat-1', title: 'Рефакторинг', messages: [
    { role: 'user', content: 'Проверь сборку' },
    { role: 'assistant', timestamp: 20, agentRun: { at: 20, seconds: 8, ask: 'Проверь сборку', agents: [
      { name: 'Агент 1', title: 'Проверка', outcome: 'done' },
      { name: 'Агент 2', title: 'Тесты', outcome: 'failed' }
    ] } }
  ]
}]
const designs = [{ id: 'design-1', name: 'Лендинг', messages: [
  { role: 'user', content: 'Собери макет' },
  { role: 'assistant', timestamp: 30, agentRun: { at: 30, agents: [{ name: 'Дизайн', outcome: 'done' }] } }
]}]
const panes = [{ chatId: 'chat-2', generating: true, currentAsk: 'Исправь тесты', agentTasks: new Map([
  [0, { name: 'Агент 1', what: 'Читает лог', model: 'Model A' }]
]) }]
const designTaskPanes = new Map([['design-2', { generating: true, ask: 'Обнови макет', agentTasks: new Map() }]])
const interruptedRuns = [{ runId: 'run-1', chatId: 'chat-3', ask: 'Продолжи миграцию', updatedAt: 40 }]

const items = collectTaskItems({ conversations, designs, panes, designTaskPanes, interruptedRuns })
assert.equal(items.length, 5)
assert.deepEqual(items.map(item => item.id), [
  'interrupted:run-1', 'history:design:design-1:30', 'history:chat:chat-1:20',
  'live:chat:chat-2', 'live:design:design-2'
])
assert.equal(items.find(item => item.id === 'history:chat:chat-1:20').status, 'problem')
assert.equal(items.find(item => item.id === 'history:design:design-1:30').title, 'Собери макет')
assert.equal(items.find(item => item.id === 'live:chat:chat-2').status, 'running')
assert.equal(items.find(item => item.id === 'live:chat:chat-2').title, 'Исправь тесты')
assert.equal(items.find(item => item.id === 'interrupted:run-1').status, 'interrupted')
assert.equal(filterTaskItems(items, { status: 'active' }).length, 3)
assert.equal(filterTaskItems(items, { status: 'problems' }).length, 2)
assert.equal(filterTaskItems(items, { query: 'лендинг' }).length, 1)
assert.match(taskCardHtml({ title: '<img src=x>', status: 'complete', surface: 'chat', agents: [] }, 0,
  value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')), /&lt;img src=x&gt;/)
// Имя кнопки — её текст (`aria-label` перекрывал бы состояние), а чужая строка
// не должна открывать ни тег, ни атрибут.
const nasty = taskCardHtml({ title: '<script>', status: 'bad" onclick="x', surface: 'chat', agents: [] }, 0)
assert.match(nasty, /class="task-center-item status-unknown" data-task-index="0">/)
assert.match(nasty, /&lt;script&gt;/, 'заголовок должен остаться видимым текстом')
assert.doesNotMatch(nasty, /<script|onclick=/, 'в карточку попала исполняемая разметка')
const container = { innerHTML: '', handlers: {}, addEventListener(name, fn) { this.handlers[name] = fn }, contains: () => true }
assert.deepEqual(renderTaskItems(container, items, { query: '', status: 'all', escapeHtml: String }), items)
assert.match(container.innerHTML, /data-task-index="0"/)
let opened = null
assert.equal(bindTaskItems(container, item => { opened = item }), true)
container.handlers.click({ target: { closest: () => ({ dataset: { taskIndex: '0' } }) } })
assert.equal(opened, items[0])
assert.equal(bindTaskItems(container, () => {}), false)
assert.equal(collectTaskItems({ conversations: [{ id: 'plain', messages: [
  { role: 'user', content: 'Обычный вопрос' }, { role: 'assistant', content: 'Обычный ответ' }
]}] }).length, 0)

const [reviewItem] = collectTaskItems({ interruptedRuns: [{
  runId: 'run-review', chatId: 'fixture-chat', effectReview: true,
  unknown: [{ tool: 'run_command', target: '<fixture-effect>' }]
}] })
assert.equal(reviewItem.status, 'problem')
assert.equal(filterTaskItems([reviewItem], { query: 'исход действия' }).length, 1)
assert.equal(filterTaskItems([reviewItem], { query: 'fixture-effect' }).length, 1)
const reviewRow = taskCardHtml(reviewItem, 0)
assert.match(reviewRow, /Исход действия неизвестен/)
assert.match(reviewRow, /&lt;fixture-effect&gt;/)
assert.doesNotMatch(reviewRow, /Продолжить|Возобновить|Прервано/)

// The actual channel card uses the received state to omit, not just style, the
// restart control. The ordinary interrupted-run button still gets a callback.
const app = require('node:fs').readFileSync(require('node:path').join(__dirname, '../src/renderer/app.js'), 'utf8')
// A pending check on revision A is not evidence for B. After a lead change,
// lanes may all say "done" while the final turn IPC still has unresolved gaps.
// Reopen the real renderer record, not a reconstruction from the answer text.
const center = require('../src/renderer/task-center')
const recorder = require('../src/renderer/agent-run-history').createRecorder({
  normalizePlanSteps: steps => steps, extractTaskTitle: text => text, now: () => 500
})
const startRecord = app.indexOf('  function agentRunRecord(')
const endRecord = app.indexOf('  function settleAgentTasks(', startRecord)
assert.ok(startRecord >= 0 && endRecord > startRecord)
const saveRun = new Function('OnlyoneTaskCenter', 'workPanel', app.slice(startRecord, endRecord) +
  '\nreturn agentRunRecord')(center, () => ({ agentRunRecord: recorder }))
const lane = index => ({ index, name: 'Agent ' + index, done: true, outcome: 'done' })
const source = { agentTasks: new Map([[0, lane(0)], [1, lane(1)]]) }
function reopen(response, state = source) {
  const agentRun = saveRun(state, { ask: 'Check the current revision', seconds: 5 }, response)
  const message = JSON.parse(JSON.stringify({ role: 'assistant', timestamp: 700, agentRun }))
  const owner = { id: 'fixture', messages: [message] }
  const [chat, design] = collectTaskItems({ conversations: [owner], designs: [owner] })
  assert.equal(chat?.status, design?.status, 'Chat and Design disagree after reload')
  return { chat, message }
}
const latePass = { ok: false, incomplete: true, verificationStatus: 'unverified',
  verificationGaps: ['revision A != B', 'unresolved worker failure', 'not for display'] }
const blocked = reopen(latePass)
assert.equal(blocked.chat.status, 'problem', 'a completed lane accepted stale evidence')
assert.equal(filterTaskItems([blocked.chat], { status: 'complete' }).length, 0)
assert.match(taskCardHtml(blocked.chat, 0), /Результат не подтверждён/)
assert.doesNotMatch(JSON.stringify(blocked), /not for display/)
assert.equal(reopen({ ...latePass, ok: true, incomplete: false, verificationStatus: 'verified' }).chat.status, 'problem')
const pending = reopen({ ok: false, incomplete: true, verificationStatus: 'pending' }, { agentTasks: new Map([[0, lane(0)]]) })
assert.equal(pending.chat.status, 'problem')
assert.equal(pending.chat.agents.length, 1)
assert.match(taskCardHtml(pending.chat, 0), /needs-check/)
assert.match(taskCardHtml(pending.chat, 0), /Проверка не завершена/)
assert.match(taskCardHtml(reopen({ ...latePass, aborted: true }).chat, 0), /Остановлено/)
const verified = reopen({ ok: true, incomplete: false, verificationStatus: 'verified' })
assert.equal(verified.chat.status, 'complete')
assert.match(taskCardHtml(verified.chat, 0), /Проверено/)
for (const terminal of [{ error: 'I/O error' }, { denied: true }, { failed: true }]) {
  const contradictory = reopen({ ok: true, verificationStatus: 'verified', ...terminal })
  assert.equal(contradictory.chat.status, 'problem', 'a terminal error cannot be hidden behind a verified flag')
  assert.doesNotMatch(taskCardHtml(contradictory.chat, 0), /Проверено/)
}
assert.equal(reopen({ ok: true, verificationStatus: 'unverified' }, { agentTasks: new Map([[0, lane(0)]]) }).chat,
  undefined, 'an ordinary message must not generate a task')
const uncheckedRow = taskCardHtml(reopen({ ok: true, verificationStatus: 'unverified' }).chat, 0)
assert.doesNotMatch(uncheckedRow, /Проверено/)
assert.match(uncheckedRow, /no-evidence/)
assert.equal(center.turnVerdict({ scope: 'lane', ok: true, verificationStatus: 'verified' }), undefined)
assert.match(reviewRow, /<summary\b[^>]*>[\s\S]*Открыть журнал/)
assert.doesNotMatch(reviewRow, /data-task-action|data-task-index/, 'orphaned review has no chat to open')
const [reviewWithChat] = collectTaskItems({ conversations: [{ id: 'c' }], interruptedRuns: [{
  runId: 'stale-review', chatId: 'c', effectReview: true, unknown: Array.from({ length: 5 }, (_, i) =>
    ({ tool: 'write_file', target: 'file-' + i }))
}] })
assert.match(taskCardHtml(reviewWithChat, 0), /file-4/, 'the journal must include all outstanding actions')
assert.match(taskCardHtml(reviewWithChat, 0), /Открыть чат/)
assert.doesNotMatch(taskCardHtml(reviewWithChat, 0), /Продолжить|Возобновить|Перепроверить|Перезапустить/)

// A finished team, its saved summary, and the message must show the same
// turn verdict. Individual lane events and raw server text do not own it.
const panelFile = require('node:path').join(__dirname, '../src/renderer/work-panel.js')
const panelModule = new Function('window', 'module', require('node:fs').readFileSync(panelFile, 'utf8') +
  '\nreturn module.exports')({ OnlyoneTaskCenter: center }, { exports: {} })
const panel = panelModule.create({ t: x => x, getUiLang: () => 'ru', escapeHtml: String,
  chatOf: () => ({ messages: [blocked.message] }), formatDuration: String, formatTokens: String, formatRelativeTime: String })
reopen(latePass)
const team = [...source.agentTasks.values()]
assert.match(panel.tasksStatus({}, team, []).text, /Результат не подтверждён/)
assert.match(panel.tasksStatus({ generating: true }, team, team).text, /агента/)
assert.match(panel.historySectionHtml({}).split('</summary>')[0], /Результат не подтверждён/)
const inserted = []
const reply = { ownerDocument: { createElement: () => ({}) }, querySelector: () => null, appendChild: node => inserted.push(node) }
assert.equal(center.decorateVerdict(reply, blocked.message, x => x), true)
assert.match(inserted[0].textContent, /Результат не подтверждён/)
assert.doesNotMatch(inserted[0].textContent, /not for display|Готово|Повторить/)
assert.equal(center.decorateVerdict(reply, { role: 'assistant', failure: 'transport' }, x => x), false)

const from = app.indexOf('  function interruptedRunCard(')
const to = app.indexOf('  async function showInterruptedRuns(', from)
assert.ok(from >= 0 && to > from)
const fakeDocument = { createElement() {
  const handlers = {}
  return { dataset: {}, handlers, querySelector(selector) {
    if (selector === '.approval-allow' && !this.innerHTML.includes('class="approval-allow"')) return null
    return { addEventListener(_type, handler) { handlers[selector] = handler } }
  } }
} }
const makeCard = new Function('document', 't', 'escapeHtml', app.slice(from, to) + '\nreturn interruptedRunCard')(
  fakeDocument, value => value, value => String(value).replace(/</g, '&lt;').replace(/>/g, '&gt;'))
const cardRecord = { runId: 'run-review', unknown: [{ tool: 'run_command', target: '<fixture-effect>' }] }
const reviewCard = makeCard({ ...cardRecord, effectReview: true }, 'run-review', { cards: new Map() })
assert.match(reviewCard.innerHTML, /Проверьте результат вручную перед повтором/)
assert.match(reviewCard.innerHTML, /aria-expanded="false"/)
assert.match(reviewCard.innerHTML, /Открыть журнал/)
assert.equal(reviewCard.handlers['.approval-allow'], undefined)
assert.doesNotMatch(reviewCard.innerHTML, /Продолжить/)
const ordinaryCard = makeCard(cardRecord, 'run-review', { cards: new Map(), submit: () => false })
assert.equal(typeof ordinaryCard.handlers['.approval-allow'], 'function')

async function verifyRepeatedRecoveryRefresh() {
  const begin = app.indexOf('  async function showInterruptedRuns(')
  const end = app.indexOf('  let commentPicking = false', begin)
  assert.ok(begin >= 0 && end > begin)
  const cached = { runId: 'live-checkpoint', chatId: 'fixture-chat', unknown: [] }
  const review = { runId: 'review-checkpoint', chatId: cached.chatId, effectReview: true, unknown: [] }
  const durable = new Map([[cached.runId, cached], [review.runId, review]])
  const resumeCards = new Map()
  const effectReviewCards = new Map()
  const deleted = []
  const fixture = {
    window: { electronAPI: {
      interruptedRuns: async () => [...durable.values()],
      dismissInterruptedRun(runId) { deleted.push(runId); return durable.delete(runId) }
    } },
    conversations: [{ id: cached.chatId }],
    resumeCards, effectReviewCards,
    interruptedRunCard: run => ({ dataset: { runId: run.runId } })
  }
  const declarations = 'const { window, conversations, resumeCards, effectReviewCards, interruptedRunCard } = fixture; ' +
    'const panes = [], activeDesign = null;\n'
  const refreshRecovery = new Function('fixture', declarations + app.slice(begin, end) + '\nreturn showInterruptedRuns')(fixture)
  await refreshRecovery()
  const original = resumeCards.get(cached.chatId)
  const originalReview = effectReviewCards.get(review.runId)
  assert.equal(original.dataset.runId, cached.runId)
  assert.equal(originalReview.dataset.runId, review.runId)
  // The Tasks refresh passes a fresh IPC snapshot even when the ordinary
  // recovery card is already visible. Neither repeated record is discarded.
  await refreshRecovery([...durable.values()].map(item => ({ ...item })))
  await refreshRecovery()
  assert.deepEqual(deleted, [], 'refresh removed the visible run from disk')
  assert.equal(resumeCards.get(cached.chatId), original)
  assert.equal(effectReviewCards.get(review.runId), originalReview)
  assert.equal(durable.has(cached.runId), true, 'Continue still points to a durable checkpoint')
}
verifyRepeatedRecoveryRefresh().then(() =>
  console.log('Task center index and idempotent recovery refresh passed'),
  error => { console.error(error); process.exitCode = 1 })

'use strict'

const assert = require('node:assert/strict')
const { clockNote, formatResourceSignal, patchSystemResourceSignal } = require('../src/main/clock-note.cjs')
const { isAlwaysOnThinkingModel, recalibrateOutputTokens } = require('../src/main/task-budget.cjs')

let failed = 0
function check (name, fn) {
  try {
    fn()
    console.log('  ok ', name)
  } catch (error) {
    failed++
    console.error('ПРОВАЛ', name, '—', error.message)
  }
}

const now = new Date(Date.UTC(2026, 9, 14, 12, 55, 30))

check('clockNote без resourceInfo полностью обратно совместим', () => {
  const plain = clockNote(now, -180)
  const withNull = clockNote(now, -180, null)
  const withEmpty = clockNote(now, -180, {})
  assert.equal(withNull, plain)
  assert.equal(withEmpty, plain)
  assert.equal(plain.includes('\n'), false)
})

check('formatResourceSignal форматирует компактную строку ресурсов', () => {
  assert.equal(typeof formatResourceSignal, 'function')
  const line = formatResourceSignal({
    elapsedMs: 12000,
    timeoutMs: 120000,
    tokensLeft: 45000,
    requestsLeft: 14,
    pace: 'быстро'
  })
  assert.equal(line.includes('\n'), false)
  assert.match(line, /elapsed 12s\/120s/)
  assert.match(line, /tokens left: 45000/)
  assert.match(line, /reqs left: 14/)
  assert.match(line, /быстро/)
})

check('clockNote с resourceInfo добавляет сигнал только одной строкой в динамический хвост', () => {
  const base = clockNote(now, -180)
  const withSignal = clockNote(now, -180, {
    elapsedSec: 25,
    timeoutSec: 180,
    tokensLeft: 12000,
    requestsLeft: 5,
    pace: 'deep'
  })
  const lines = withSignal.split('\n')
  assert.equal(lines.length, 2)
  assert.equal(lines[0], base)
  assert.match(lines[1], /elapsed 25s\/180s/)
  assert.match(lines[1], /tokens left: 12000/)
  assert.match(lines[1], /reqs left: 5/)
  assert.match(lines[1], /deep/)
})

check('clockNote с невалидной датой возвращает пустую строку даже с resourceInfo', () => {
  assert.equal(clockNote(new Date('invalid'), 0, { elapsedMs: 1000, timeoutMs: 5000 }), '')
})

check('isAlwaysOnThinkingModel распознаёт модели с постоянным thinking', () => {
  assert.equal(typeof isAlwaysOnThinkingModel, 'function')
  assert.equal(isAlwaysOnThinkingModel('openai/o3-mini'), true)
  assert.equal(isAlwaysOnThinkingModel('o1'), true)
  assert.equal(isAlwaysOnThinkingModel('deepseek/deepseek-r1'), true)
  assert.equal(isAlwaysOnThinkingModel('google/gemini-2.5-pro'), true)
  assert.equal(isAlwaysOnThinkingModel('anthropic/claude-3.7-sonnet:thinking'), true)
  assert.equal(isAlwaysOnThinkingModel('openai/gpt-4o-mini'), false)
  assert.equal(isAlwaysOnThinkingModel(''), false)
  assert.equal(isAlwaysOnThinkingModel(null), false)
})

check('recalibrateOutputTokens защищает видимый вывод от нехватки из-за thinking', () => {
  assert.equal(typeof recalibrateOutputTokens, 'function')
  const thinkingRes = recalibrateOutputTokens({
    model: 'openai/o3-mini',
    maxOutputTokens: 4096,
    thinkingBudget: 4096
  })
  assert.equal(thinkingRes.alwaysOnThinking, true)
  assert.equal(thinkingRes.recalibrated, true)
  assert.ok(thinkingRes.maxOutputTokens > 4096)
  assert.ok(thinkingRes.visibleTokens >= 2048)

  const normalRes = recalibrateOutputTokens({
    model: 'openai/gpt-4o-mini',
    maxOutputTokens: 4096
  })
  assert.equal(normalRes.alwaysOnThinking, false)
  assert.equal(normalRes.recalibrated, false)
  assert.equal(normalRes.maxOutputTokens, 4096)
  assert.equal(normalRes.visibleTokens, 4096)

  const cappedRes = recalibrateOutputTokens({
    model: 'deepseek/deepseek-r1',
    maxOutputTokens: 4096,
    thinkingBudget: 8192,
    modelMaxOutputTokens: 10000
  })
  assert.equal(cappedRes.maxOutputTokens, 10000)
  assert.equal(cappedRes.recalibrated, true)
})

check('patchSystemResourceSignal не трогает строковый system prompt и пишет [resources] в последний user/tool', () => {
  const sysText = 'Ты агент. Сейчас 12:00.'
  const msgs = [
    { role: 'system', content: sysText },
    { role: 'user', content: 'Сделай шаг 1' }
  ]
  patchSystemResourceSignal(msgs, { elapsedSec: 4, timeoutSec: 120, requestsLeft: 49 })
  assert.equal(msgs[0].content, sysText)
  assert.match(msgs[1].content, /^Сделай шаг 1\n\[resources\] elapsed 4s\/120s \| reqs left: 49$/)

  // Повторный вызов на том же последнем сообщении обновляет [resources], не дублируя строку
  patchSystemResourceSignal(msgs, { elapsedSec: 9, timeoutSec: 120, requestsLeft: 48 })
  assert.equal(msgs[0].content, sysText)
  assert.equal((msgs[1].content.match(/\[resources\]/g) || []).length, 1)
  assert.match(msgs[1].content, /elapsed 9s\/120s \| reqs left: 48/)

  // После tool-ответа обновляется последний tool, а system по-прежнему нетронут
  msgs.push({ role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] })
  msgs.push({ role: 'tool', tool_call_id: '1', content: 'file ok' })
  patchSystemResourceSignal(msgs, { elapsedSec: 15, timeoutSec: 120, requestsLeft: 47 })
  assert.equal(msgs[0].content, sysText)
  assert.match(msgs[3].content, /\[resources\] elapsed 15s\/120s \| reqs left: 47/)
})

check('patchSystemResourceSignal для Claude обновляет только block 1, не трогая cached block 0', () => {
  const block0 = { type: 'text', text: 'Стабильный префикс', cache_control: { type: 'ephemeral' } }
  const msgs = [
    { role: 'system', content: [{ ...block0 }, { type: 'text', text: 'Динамический хвост' }] },
    { role: 'user', content: 'Привет' }
  ]
  patchSystemResourceSignal(msgs, { elapsedSec: 4, timeoutSec: 120 })
  assert.deepEqual(msgs[0].content[0], block0)
  assert.match(msgs[0].content[1].text, /\[resources\] elapsed 4s\/120s/)
  assert.equal(msgs[1].content, 'Привет')
})

check('patchSystemResourceSignal при передаче одиночного строкового system-объекта не меняет его content', () => {
  const sys = { role: 'system', content: 'Статический текст' }
  patchSystemResourceSignal(sys, { elapsedSec: 5 })
  assert.equal(sys.content, 'Статический текст')
})

console.log(JSON.stringify({ ok: failed === 0, failed }))
process.exit(failed ? 1 : 0)

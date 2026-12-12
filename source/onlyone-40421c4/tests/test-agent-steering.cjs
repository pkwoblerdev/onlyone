/**
 * Тест поддержки mid-run steering и принудительного прерывания шага (Task 6).
 * Проверяет:
 * 1. Работу почтового ящика хода (agentMailboxes) и метода steerAgentMessage.
 * 2. Обычное добавление указания (force: false) без прерывания текущего шага.
 * 3. Принудительное прерывание шага (force: true) с abort('forced_by_user') контроллера шага.
 * 4. Наличие вызова steerAgent в preload.js.
 * 5. Наличие кнопки немедленной отправки в app.js и её стилей в index.css.
 */
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const { createSteering } = require('../src/main/agent-steering.cjs')
const mainPath = path.join(__dirname, '../src/main/main.js')
const mainCode = fs.readFileSync(mainPath, 'utf8')

test('main.js exports or defines steerAgentMessage and IPC handler steer-agent', () => {
  assert.ok(mainCode.includes('steer-agent'), 'main.js должен регистрировать IPC-обработчик steer-agent')
  assert.ok(mainCode.includes('steerAgentMessage'), 'main.js должен содержать функцию steerAgentMessage')
})

test('два прерванных исполнителя получают указания по одному разу, не перехватывая их у ведущего', async () => {
  const steering = createSteering(), requestId = 'team-1'
  await steering.withTurn(requestId, async () => {
    const first = [], second = [], lead = []
    const a = new AbortController(), b = new AbortController()
    steering.open(requestId); steering.open(requestId)
    steering.beginStep(requestId, a); steering.beginStep(requestId, b)
    steering.post({ requestId, text: 'оставь заметки' })
    assert.equal(a.signal.aborted || b.signal.aborted, false)
    assert.deepEqual(steering.drain(requestId, first).map(item => item.text), ['оставь заметки'])
    assert.equal(steering.post({ requestId, text: 'не меняй итог', force: true }), true)
    assert.equal(a.signal.reason, 'forced_by_user')
    assert.equal(b.signal.reason, 'forced_by_user')
    assert.deepEqual(steering.drain(requestId, second).map(item => item.text), ['оставь заметки', 'не меняй итог'])
    assert.deepEqual(steering.drain(requestId, first), [{ text: 'не меняй итог', force: true }])
    assert.deepEqual(steering.drain(requestId, second), [])
    assert.deepEqual(steering.drain(requestId, first), [])
    steering.close(requestId); steering.close(requestId)
    assert.equal(steering.post({ requestId, text: 'без исполнителей' }), false)
    steering.open(requestId)
    assert.deepEqual(steering.drain(requestId, lead).map(item => item.text), ['оставь заметки', 'не меняй итог'])
    steering.close(requestId)
  })
  steering.open(requestId)
  assert.deepEqual(steering.drain(requestId, []), [], 'новый ход с тем же id изолирован')
  steering.close(requestId)
})

test('фактический цикл: отменённый хвост закрыт один раз до текста пользователя', () => {
  const { cancelledResult, encodeToolResult, parseToolArguments } = require('../src/main/tool-protocol.cjs')
  const cut = (from, to) => {
    const at = mainCode.indexOf(from), end = mainCode.indexOf(to, at)
    assert.ok(at >= 0 && end > at, from)
    return mainCode.slice(at, end)
  }
  const drain = cut('    for (const item of steering.drain(', '    const stepAbortController = new AbortController()')
  const settle = cut('    const settleRow = (call, name, why)', '    const parallelReads = new Set(')
  const loop = cut('    for (const call of stepResult.toolCalls) {\n      const toolName', '      // Действие с последствиями записывается')
  const run = new Function('env', `
    const { steering, payload, messages, stepResult, stepAbortController, sendToWindow, signal,
      parseToolArguments, cancelledResult, encodeToolResult, loopGuard } = env
    const event = {}, usedTools = new Set(), agentIndex = 0, agentName = '', tr = x => x, describeToolCall = () => ''
    const prefetched = new Map() // this fixture issues writes; read-ahead is covered by provider-packets
    let loopStopped = false
    ${settle}
    ${loop}
      throw new Error('нельзя запускать новый эффект')
    }
    ${drain}
  `)
  for (const mode of ['force', 'stop', 'after-one']) {
    const steering = createSteering(), requestId = 'forced'
    const stepAbortController = new AbortController()
    steering.open(requestId)
    steering.beginStep(requestId, stepAbortController)
    const rows = [], messages = []
    const toolCalls = ['a', 'b', 'c'].map(id => ({ id, function: { name: 'write_file', arguments: '{}' } }))
    if (mode === 'after-one') toolCalls[0].function.arguments = '{"path":'
    else if (mode === 'force') steering.post({ requestId, text: 'только проверка', force: true })
    run({ steering, payload: { requestId }, messages, stepResult: { toolCalls }, stepAbortController,
      signal: new AbortController().signal, parseToolArguments, cancelledResult, encodeToolResult,
      loopGuard: { check: () => ({ action: 'stop', message: 'цикл' }) },
      sendToWindow: (_, channel, row) => {
        if (channel !== 'agent-tool-log') return
        rows.push(row.callId)
        if (mode === 'after-one' && rows.length === 1) steering.post({ requestId, text: 'только проверка', force: true })
      } })
    assert.deepEqual(rows, ['a', 'b', 'c'])
    assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['a', 'b', 'c'])
    assert.ok(messages.slice(0, 3).every(m => m[Symbol.for('onlyone.toolError')] === true))
    if (mode !== 'stop') assert.deepEqual(messages[3], { role: 'user', content: 'только проверка' })
    assert.equal(messages.length, mode === 'stop' ? 3 : 4)
    for (const item of messages.slice(1, 3)) assert.equal(JSON.parse(item.content).cancelled, true)
    steering.close(requestId)
  }
})

test('preload.js exposes steerAgent to renderer', () => {
  const preloadCode = fs.readFileSync(path.join(__dirname, '../src/preload/preload.js'), 'utf8')
  assert.ok(preloadCode.includes('steerAgent'), 'preload.js должен экспортировать steerAgent')
})

test('app.js includes btn-force-send in queued notice and avoids double-send on immediate steer', () => {
  const appCode = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8')
  assert.ok(appCode.includes('btn-force-send'), 'app.js должен содержать кнопку .btn-force-send')
  assert.ok(appCode.includes('desc: c.description'), 'app.js должен включать desc в SLASH_COMMANDS.push')
  const steerIdx = appCode.indexOf('window.electronAPI.steerAgent({ requestId: curReq')
  assert.ok(steerIdx > 0, 'app.js должен вызывать steerAgent при наличии curReq')
  const elseIdx = appCode.indexOf('pane.queuedMessage = text', steerIdx)
  assert.ok(elseIdx > steerIdx, 'queuedMessage должен устанавливаться только в else-ветке, когда steerAgent не вызван')
})

test('index.css has styling for .btn-force-send', () => {
  const css = fs.readFileSync(path.join(__dirname, '../src/renderer/index.css'), 'utf8')
  assert.ok(css.includes('.btn-force-send'), 'index.css должен содержать стили для .btn-force-send')
})

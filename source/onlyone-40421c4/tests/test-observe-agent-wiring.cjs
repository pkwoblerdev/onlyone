// test-observe-agent-wiring.cjs — проводка находки break-4 Н3 (аудит 11.11):
// task-state научился различать агентов, но живой путь main.js звал observe(args)
// без agentIndex — наблюдение оставалось всеобщим: чужое чтение «сверяло» помощника.
//
// Тест вырезает НАСТОЯЩЕЕ утверждение вызова из main.js и исполняет его с подставной
// контрольной точкой, которая записывает, что ей передали. Так проверяется проводка,
// а не текст регуляркой. Отрицательные контроли — все четыре условия отказа от вызова.
'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
const found = main.match(/if \(!heldBack [^\r\n]*?\) payload\.checkpoint\?\.observe\([^\r\n]*/)
assert.ok(found, 'в main.js не найден вызов observe у контрольной точки хода')
const statement = found[0]

const run = ({ heldBack = false, rawResult = { success: true }, tool = 'read_file', agentIndex = 0, taskOwner = agentIndex, checkpoint = true } = {}) => {
  const calls = []
  const payload = checkpoint ? { checkpoint: { observe: (...a) => calls.push(a) } } : {}
  const fn = new Function('heldBack', 'result', 'rawResult', 'toolName', 'payload', 'args', 'agentIndex', 'taskOwner', statement)
  fn(heldBack, { success: rawResult.success }, rawResult, tool, payload, { path: 'a.txt' }, agentIndex, taskOwner)
  return calls
}

let failed = 0
let total = 0
const check = (name, fn) => {
  total++
  try { fn(); console.log(`ok     ${name}`) } catch (error) { failed++; console.error(`ПРОВАЛ [${name}]: ${error.message}`) }
}

check('помощник: observe получает его agentIndex', () => {
  const calls = run({ agentIndex: 2 })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0][0], { path: 'a.txt' })
  assert.equal(calls[0][1], 2, 'agentIndex не передан — наблюдение остаётся всеобщим (break-4 Н3)')
})

check('ведущий: observe получает agentIndex 0, а не undefined', () => {
  const calls = run({ agentIndex: 0 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1], 0)
})

check('удержанное действие не наблюдается', () => {
  assert.deepEqual(run({ heldBack: true, agentIndex: 1 }), [])
})

check('неудачный исход не наблюдается', () => {
  assert.deepEqual(run({ rawResult: { success: false }, agentIndex: 1 }), [])
})

check('действие с последствиями не наблюдается', () => {
  assert.deepEqual(run({ tool: 'write_file', agentIndex: 1 }), [])
  assert.deepEqual(run({ tool: 'search_files', agentIndex: 1 }), [])
  assert.deepEqual(run({ rawResult: {}, agentIndex: 1 }), [])
})

check('замена ведущего: передаётся владелец требования и настоящий ответ чтения', () => {
  const rawResult = { success: true, path: 'a.txt', content: 'fixture' }
  const [call] = run({ rawResult, agentIndex: 2, taskOwner: 0 })
  assert.equal(call[1], 0)
  assert.equal(call[2].tool, 'read_file')
  assert.equal(call[2].result, rawResult)
})

check('без контрольной точки вызов не падает', () => {
  assert.deepEqual(run({ checkpoint: false, agentIndex: 1 }), [])
})

console.log(JSON.stringify({ ok: failed === 0, checks: total, failed }))
process.exit(failed === 0 ? 0 : 1)
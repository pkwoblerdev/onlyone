'use strict'

// §3.1.1: согласование результатов проверок (run_command, dc_check, own_*/mcp_*,
// вердикт модели-судьи) с состоянием задачи, включая обычный чат, Дизайн и readOnly.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createCheckpointStore } = require('../src/main/run-checkpoints')
const { createTaskState } = require('../src/main/task-state.cjs')
const { commandVerificationKey, designVerificationKey } = require('../src/main/verification.cjs')
const { normalizePlanItems, acceptanceMessages, readCriterionVerdicts } = require('../src/main/agent-completion')
const npmHere = commandVerificationKey({ command: 'npm test', cwd: '.' })
const designHere = designVerificationKey({ path: 'index.html' })

let checks = 0
const failures = []
function check(name, fn) {
  try { fn(); checks++; console.log('ok', name) } catch (error) {
    failures.push(name)
    console.error('ПРОВАЛ', name, '—', error.message)
  }
}

let clock = 5000
const now = () => ++clock
const root = path.join(__dirname, '..')
const mainSrc = fs.readFileSync(path.join(root, 'src/main/main.js'), 'utf8')

function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-req-ev-'))
  try {
    const store = createCheckpointStore({ dir, now })
    return fn(store)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

const RUN_ID = '11111111-2222-3333-4444-555555555555'

// ---------------------------------------------------------------------------
// 1. Обычный чат: run_command, own_*, mcp_*
// ---------------------------------------------------------------------------

check('чат: run_command с exitCode=0 подтверждает отработанное требование', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, surface: 'chat', ask: 'Поправь баг' })
    run.syncPlan([{ id: 'fix', title: 'Поправить баг', status: 'doing', checkKey: npmHere }], 0)
    const edit = run.begin('edit_file', { path: 'src/a.js' }, 0)
    edit.end('done')
    run.syncPlan([{ id: 'fix', title: 'Поправить баг', status: 'done' }], 0)

    const test = run.begin('run_command', { command: 'npm test' }, 0)
    test.end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.' })

    assert.equal(run.task().get('plan:0:fix').state, 'confirmed')
    assert.equal(run.task().complete(), true)
    run.close()
  })
})

check('чат: проваленный run_command (outcome=failed, exitCode=1) не закрывает и отзывает подтверждение', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, surface: 'chat', ask: 'Поправь баг' })
    run.syncPlan([{ id: 'fix', title: 'Поправить баг', status: 'doing', checkKey: npmHere }], 0)
    const edit = run.begin('edit_file', { path: 'src/a.js' }, 0)
    edit.end('done')
    run.syncPlan([{ id: 'fix', title: 'Поправить баг', status: 'done' }], 0)

    // Сначала зелёный прогон подтвердил требование
    const pass = run.begin('run_command', { command: 'npm test' }, 0)
    pass.end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.' })
    assert.equal(run.task().get('plan:0:fix').state, 'confirmed')

    // Затем проверка упала (runWorkspaceCommand возвращает success: false -> outcome: 'failed')
    const fail = run.begin('run_command', { command: 'npm test' }, 0)
    fail.end('failed', { exitCode: 1, checkCwd: '.' })
    assert.notEqual(run.task().get('plan:0:fix').state, 'confirmed')
    assert.equal(run.task().complete(), false)
    run.close()
  })
})

check('чат: run_command с unconfirmed=true или exitCode=null не подтверждает требование', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, surface: 'chat', ask: 'Поправь баг' })
    run.syncPlan([{ id: 'fix', title: 'Поправить баг', status: 'doing', checkKey: npmHere }], 0)
    run.begin('edit_file', { path: 'src/a.js' }, 0).end('done')
    run.syncPlan([{ id: 'fix', title: 'Поправить баг', status: 'done' }], 0)

    run.begin('run_command', { command: 'npm test' }, 0).end('done', { exitCode: 0, unconfirmed: true })
    assert.equal(run.task().get('plan:0:fix').state, 'verifying')

    run.begin('run_command', { command: 'npm test' }, 0).end('done', { exitCode: null })
    assert.equal(run.task().get('plan:0:fix').state, 'verifying')
    assert.equal(run.task().complete(), false)
    run.close()
  })
})

check('чат: собственные и MCP-проверки сообщают технический исход, но не закрывают неназванный критерий', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, surface: 'chat', ask: 'Проверь через own и mcp' })
    run.syncPlan([{ id: 't1', title: 'Проверить own', status: 'doing' }], 0)
    run.begin('write_file', { path: 'src/x.js' }, 0).end('done')
    run.syncPlan([{ id: 't1', title: 'Проверить own', status: 'done' }], 0)

    // Провал own_run_tests (passed: false)
    const ownFail = run.begin('own_run_tests', { target: 'src/x.js' }, 0)
    assert.equal(ownFail.end('done', { passed: false }).verdict, 'fail')
    assert.equal(run.task().get('plan:0:t1').state, 'verifying')

    // Успех own_run_tests (passed: true)
    const ownPass = run.begin('own_run_tests', { target: 'src/x.js' }, 0)
    assert.equal(ownPass.end('done', { passed: true }).verdict, 'pass')
    assert.equal(run.task().get('plan:0:t1').state, 'verifying')

    // Провал mcp_vitest_check (failed) отзывает подтверждение
    const mcpFail = run.begin('mcp_vitest_check', { path: 'src/x.js' }, 0)
    assert.equal(mcpFail.end('failed', { exitCode: 1 }).verdict, 'fail')
    assert.notEqual(run.task().get('plan:0:t1').state, 'confirmed')

    // Успех mcp_vitest_check даёт технический результат, не подтверждение критерия.
    run.syncPlan([{ id: 't1', title: 'Проверить own', status: 'done' }], 0)
    const mcpPass = run.begin('mcp_vitest_check', { path: 'src/x.js' }, 0)
    assert.equal(mcpPass.end('done', { exitCode: 0 }).verdict, 'pass')
    assert.equal(run.task().get('plan:0:t1').state, 'verifying')
    run.close()
  })
})

check('чат: не-проверочные own_* и mcp_* инструменты не подтверждают, а сдвигают workspace', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, surface: 'chat', ask: 'Синхронизируй' })
    run.syncPlan([{ id: 't1', title: 'Сделать X', status: 'doing', checkKey: npmHere }], 0)
    run.begin('write_file', { path: 'src/x.js' }, 0).end('done')
    run.syncPlan([{ id: 't1', title: 'Сделать X', status: 'done' }], 0)
    run.begin('run_command', { command: 'npm test' }, 0).end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.' })
    assert.equal(run.task().get('plan:0:t1').state, 'confirmed')

    // Мутация через own_write_data должна сдвинуть workspace и отозвать подтверждение
    run.begin('own_write_data', { path: 'out.json' }, 0).end('done')
    assert.equal(run.task().get('plan:0:t1').state, 'stale')
    run.close()
  })
})

check('чат: чужое и нетронутое требование не закрывается чужой или командной проверкой', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, surface: 'chat', ask: 'Параллельная работа' })
    run.syncPlan([{ id: 'lead', title: 'Часть ведущего', status: 'done' }], 0)
    run.syncPlan([{ id: 'help', title: 'Часть помощника', status: 'doing', checkKey: npmHere }], 1)
    run.begin('edit_file', { path: 'src/help.js' }, 1).end('done')
    run.syncPlan([{ id: 'help', title: 'Часть помощника', status: 'done' }], 1)

    // Помощник 1 прогнал тест — часть ведущего 0 остаётся неподтверждённой
    run.begin('run_command', { command: 'npm test' }, 1).end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.' })
    assert.equal(run.task().get('plan:1:help').state, 'confirmed')
    assert.equal(run.task().get('plan:0:lead').state, 'verifying')

    // Ведущий 0 прогнал тест, но plan:0:lead не трогалось (worked !== true) -> не закрывается
    run.begin('run_command', { command: 'npm test' }, 0).end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.' })
    assert.equal(run.task().get('plan:0:lead').state, 'verifying')
    run.close()
  })
})

// ---------------------------------------------------------------------------
// 2. Режим Дизайн: dc_check
// ---------------------------------------------------------------------------

check('Дизайн: dc_check с passed=true подтверждает требование, а dc_write после него отзывает', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, surface: 'design', designId: 'd1', ask: 'Сверстай экран' })
    run.syncPlan([{ id: 'layout', title: 'Сверстать экран', status: 'doing', checkKey: designHere }], 0)
    run.begin('dc_write', { path: 'index.html' }, 0).end('done')
    run.syncPlan([{ id: 'layout', title: 'Сверстать экран', status: 'done', checkKey: designHere }], 0)

    const ev = run.recordCheck('dc_check', { path: 'index.html' }, { success: true, passed: true }, 0)
    assert.equal(ev?.verdict, 'pass')
    assert.equal(run.task().get('plan:0:layout').state, 'confirmed')

    // Правка после dc_check делает подтверждение устаревшим
    run.begin('dc_html_str_replace', { path: 'index.html' }, 0).end('done')
    assert.equal(run.task().get('plan:0:layout').state, 'stale')
    run.close()
  })
})

check('Дизайн: dc_check с passed=false или без passed не закрывает требование и отзывает confirmed', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, surface: 'design', designId: 'd1', ask: 'Сверстай экран' })
    run.syncPlan([{ id: 'layout', title: 'Сверстать экран', status: 'done', checkKey: designHere }], 0)

    const missing = run.recordCheck('dc_check', { path: 'index.html' }, { success: true }, 0)
    assert.equal(missing?.verdict, 'unknown')
    assert.equal(run.task().get('plan:0:layout').state, 'verifying')

    const passed = run.recordCheck('dc_check', { path: 'index.html' }, { success: true, passed: true }, 0)
    assert.equal(passed?.verdict, 'pass')
    assert.equal(run.task().get('plan:0:layout').state, 'confirmed')

    const failed = run.recordCheck('dc_check', { path: 'index.html' }, { success: true, passed: false }, 0)
    assert.equal(failed?.verdict, 'fail')
    assert.notEqual(run.task().get('plan:0:layout').state, 'confirmed')
    run.close()
  })
})

// ---------------------------------------------------------------------------
// 3. Роль модели-судьи и задачи только на чтение (readOnly)
// ---------------------------------------------------------------------------

check('судья: не может подтвердить требование, если на тех же входах провалилась детерминированная проверка', () => {
  const task = createTaskState({ now, idPrefix: 'j1' })
  task.require({ id: 'a', expected: 'Тесты проходят' })
  task.move('a', 'in_progress')
  task.move('a', 'verifying')

  task.addEvidence({ source: 'command', verdict: 'fail', coverage: 'npm test → код 1' })
  assert.equal(task.get('a').state, 'verifying')

  // Модель-судья сказала ГОТОВО без исправления кода — подтверждать нельзя!
  task.addEvidence({ source: 'judge', verdict: 'pass', requirementIds: ['a'], coverage: 'приёмка: готово' })
  assert.equal(task.get('a').state, 'verifying', 'судья не должен перекрывать провал команды/dc_check на тех же входах')
  assert.equal(task.complete(), false)
})

check('readOnly (чат): вердикт судьи ГОТОВО подтверждает требование без мутаций, НЕ ГОТОВО оставляет открытым', () => {
  const task = createTaskState({ now, idPrefix: 'ro1' })
  task.syncPlan([{ id: 'audit', title: 'Разобрать причины сбоя', status: 'done' }], 0)
  assert.equal(task.get('plan:0:audit').state, 'verifying')

  task.addEvidence({ source: 'judge', verdict: 'unknown', coverage: 'недостаточно данных' })
  assert.equal(task.get('plan:0:audit').state, 'verifying')

  task.addEvidence({ source: 'judge', verdict: 'fail', coverage: 'не назван файл' })
  assert.equal(task.get('plan:0:audit').state, 'verifying')

  task.addEvidence({ source: 'judge', verdict: 'pass', requirementIds: ['plan:0:audit'], coverage: 'адресная приёмка: хорошо разобраны причины' })
  assert.equal(task.get('plan:0:audit').state, 'confirmed')
  assert.equal(task.complete(), true)
})

check('readOnly (Дизайн, помощник): dc_check подтверждает свою часть без мутаций и не трогает чужую', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, surface: 'design', designId: 'd1', ask: 'Аудит макета' })
    run.syncPlan([{ id: 'lead', title: 'Основной макет', status: 'done' }], 0)
    run.syncPlan([{ id: 'audit', title: 'Аудит и верификация dc_check', status: 'done', checkKey: designHere }], 1)

    run.recordCheck('dc_check', { path: 'index.html' }, { success: true, passed: true }, 1)
    assert.equal(run.task().get('plan:1:audit').state, 'confirmed')
    assert.equal(run.task().get('plan:0:lead').state, 'verifying')
    assert.equal(run.task().complete(1), true)
    assert.equal(run.task().complete(), false)
    run.close()
  })
})

// ---------------------------------------------------------------------------
// 4. Проводка в main.js: dc_check и судья связаны с checkpoint
// ---------------------------------------------------------------------------

check('main.js: dc_check передаётся в checkpoint.recordCheck, а вердикт судьи — в checkpoint.addEvidence', () => {
  assert.match(mainSrc, /checkpoint\?\.recordCheck\?\.\(toolName,\s*args,\s*result,\s*taskOwner,\s*checkCapture\)/,
    'dc_check должен уходить в checkpoint.recordCheck')
  assert.match(mainSrc, /checkpoint\?\.addEvidence\(\{\s*source:\s*'judge'/,
    'вердикт судьи должен уходить в checkpoint.addEvidence')
})

check('поздний тест и зелёный запуск в чужом каталоге не подтверждают свежие критерии', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, surface: 'chat', ask: 'Проверь два пакета отдельно' })
    run.syncPlan(normalizePlanItems([
      { id: 'a', title: 'Проверка пакета A', status: 'done', check: { command: 'npm test', cwd: 'packages/a' } },
      { id: 'b', title: 'Проверка пакета B', status: 'done', check: { command: 'npm test', cwd: 'packages/b' } }
    ]))
    const task = run.task()
    task.setInput('workspace', 1)
    const delayed = run.begin('run_command', { command: 'npm test', path: 'packages/a' })
    assert.equal(task.complete(), false)
    assert.equal(task.remainder().pendingChecks.length, 1)
    task.setInput('workspace', 2)
    const unrelated = run.begin('run_command', { command: 'npm test', path: 'packages/a' })
      .end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: 'packages/other' })
    assert.deepEqual(unrelated.requirementIds, [], 'запрошенная папка не заменяет фактическую')
    const late = delayed.end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: 'packages/a' })
    assert.equal(late.inputs.workspace, 1)
    assert.equal(run.evidenceStatus(late), 'stale')
    assert.deepEqual(task.remainder().open.map(c => c.id), ['plan:0:a', 'plan:0:b'])
    assert.equal(task.remainder().pendingChecks.length, 0)
    run.begin('run_command', { command: 'npm test' }).end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.\\packages\\a' })
    assert.equal(task.get('plan:0:a').state, 'confirmed')
    assert.equal(task.get('plan:0:b').state, 'verifying')
    run.begin('run_command', { command: 'npm test' }).end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: 'packages/b' })
    assert.equal(task.complete(), true)
    run.close()
  })
})

check('проверка пересеклась с записью или сама изменила рабочие файлы: вывод остаётся неизвестным', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, ask: 'Проверить сборку' })
    run.syncPlan([{ id: 'fix', title: 'Проверка', status: 'done', checkKey: npmHere }])
    const check = run.begin('run_command', { command: 'npm test' })
    const write = run.begin('edit_file', { path: 'demo.js' })
    const overlapped = check.end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.' })
    assert.equal(overlapped.verdict, 'unknown', 'ещё идущая запись не дала честного результата')
    write.end('done')
    const selfMutation = run.begin('run_command', { command: 'npm test' })
      .end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.', changesWorkspace: true })
    assert.equal(selfMutation.verdict, 'unknown')
    assert.equal(run.task().get('plan:0:fix').state, 'verifying')
    const ordinary = run.begin('run_command', { command: 'npm test' }).end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.' })
    assert.equal(run.evidenceStatus(ordinary), 'pass')
    assert.equal(run.task().complete(), true)
    run.close()
  })
})

check('запуск проверки без плана ещё не является успешным итогом, а опрос не меняет ревизию', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, ask: 'Запусти проверку' })
    const launched = run.begin('run_command', { command: 'npm test' })
    assert.equal(run.task().complete(), false)
    assert.equal(run.task().remainder().pendingChecks.length, 1)
    assert.equal(run.begin('run_command', { async_handle: 'fixture' }), null)
    assert.equal(run.task().snapshot().inputs.workspace, 0)
    const terminal = launched.end('failed', { exitCode: 7, checkCwd: '.' })
    assert.equal(terminal.verdict, 'fail')
    assert.equal(run.task().remainder().pendingChecks.length, 0)
    assert.equal(run.task().complete(), null)
    run.close()
  })
})

check('идентичные объявления не подтверждают два критерия одним результатом', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, ask: 'Сверь отдельно' })
    run.syncPlan([
      { id: 'one', title: 'Первый', status: 'done', checkKey: npmHere },
      { id: 'two', title: 'Второй', status: 'done', checkKey: npmHere }
    ])
    const result = run.begin('run_command', { command: 'npm test' }).end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.' })
    assert.deepEqual(result.requirementIds, [])
    assert.equal(run.task().complete(), false)
    run.addEvidence({ source: 'judge', verdict: 'pass', requirementIds: ['plan:0:one'], coverage: 'не конкретная проверка' })
    assert.equal(run.task().get('plan:0:one').state, 'verifying', 'объявленную проверку заменил судья')
    run.close()
  })
})

check('проверка и намерение неизменяемы после заведения требования', () => {
  withStore(store => {
    const run = store.start({ runId: RUN_ID, ask: 'Проверка A' })
    run.syncPlan([{ id: 'one', title: 'Проверка A', status: 'doing', checkKey: npmHere }])
    run.syncPlan([{ id: 'one', title: 'Проверка B', status: 'done', checkKey: commandVerificationKey({ command: 'npm test', cwd: 'other' }) }])
    const ev = run.begin('run_command', { command: 'npm test' }).end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: 'other' })
    assert.deepEqual(ev.requirementIds, [])
    assert.equal(run.task().get('plan:0:one').expected, 'Проверка A')
    assert.equal(run.task().get('plan:0:one').state, 'verifying')
    run.close()
  })
})

check('зелёный код без полного обзора файлов не засчитывается и отзывает старую проверку', () => {
  for (const reviewCoverage of [undefined, 'partial', 'unavailable']) withStore(store => {
    const run = store.start({ runId: RUN_ID, ask: 'Сверь итог' })
    run.syncPlan([{ id: 'one', title: 'Проверка', status: 'done', checkKey: npmHere }])
    const cmd = () => run.begin('run_command', { command: 'npm test' })
    const green = cmd().end('done', { exitCode: 0, reviewCoverage: 'complete', checkCwd: '.' })
    assert.equal(green.verdict, 'pass')
    assert.equal(run.task().complete(), true)
    const result = cmd().end('done', { exitCode: 0, reviewCoverage, checkCwd: '.' })
    assert.equal(result.verdict, 'unknown')
    assert.equal(run.task().complete(), false)
    assert.equal(run.task().evidenceStatus(green), 'stale')
    assert.equal(cmd().end('failed', { exitCode: 7, reviewCoverage: 'complete', checkCwd: '.' }).verdict, 'fail')
    run.close()
  })
})

check('отдельный вердикт судьи связывается с критерием и текущей ревизией', () => {
  const criteria = [{ id: 'a', expected: 'Разобрать один лог' }, { id: 'b', expected: 'Сверить второй лог' }]
  assert.equal(readCriterionVerdicts('ВЕРДИКТ: ГОТОВО', criteria).done, null)
  assert.equal(readCriterionVerdicts(JSON.stringify({ criteria: [
    { id: 'a', verdict: 'pass', reason: 'названы причины' }, { id: 'a', verdict: 'pass', reason: 'повтор' }
  ] }), criteria).criteria.length, 0)
  const one = readCriterionVerdicts(JSON.stringify({ criteria: [{ id: 'a', verdict: 'pass', reason: 'названы причины' }] }), criteria)
  assert.equal(one.done, null)
  assert.deepEqual(one.criteria.map(item => item.id), ['a'])
  const task = createTaskState({ now, idPrefix: 'judge-scope' })
  for (const criterion of criteria) {
    task.require(criterion); task.move(criterion.id, 'in_progress'); task.move(criterion.id, 'verifying')
  }
  const old = task.captureVerification()
  task.bumpInput('workspace')
  const result = task.addEvidence({ source: 'judge', verdict: 'pass', requirementIds: ['a'], capture: old, coverage: one.criteria[0].reason })
  assert.equal(task.evidenceStatus(result), 'stale')
  assert.equal(task.get('a').state, 'verifying')
  task.addEvidence({ source: 'judge', verdict: 'pass', requirementIds: ['a'], capture: task.captureVerification(), coverage: one.criteria[0].reason })
  assert.equal(task.get('a').state, 'confirmed')
  assert.equal(task.get('b').state, 'verifying')
  const log = [{ tool: 'run_command', command: 'npm test', ok: null, pending: true, checkedCwd: 'packages/a', checkStatus: 'pending' }]
  const messages = acceptanceMessages({ task: 'Два критерия', criteria, log })
  assert.match(messages[0].content, /Оцени названные критерии ПО ОДНОМУ/)
  assert.match(messages[1].content, /ещё выполняется/)
  assert.match(messages[1].content, /packages\/a/)
})

if (failures.length) {
  console.error(`ПРОВАЛЕНО ${failures.length}: ${failures.join('; ')}`)
  process.exit(1)
}
console.log(JSON.stringify({ ok: true, checks, failed: 0 }))

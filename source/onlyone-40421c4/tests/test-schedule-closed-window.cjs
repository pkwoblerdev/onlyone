'use strict'
// П-Schedule: срабатывание расписаний и доставка результата при закрытом/отсутствующем главном окне.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const model = require('../src/main/schedule-model')
const { createScheduleStore } = require('../src/main/schedule-store')
const { createScheduleRunner } = require('../src/main/schedule-runner')
const { createScheduleIpc } = require('../src/main/schedule-ipc')
const { createScheduleQueue } = require('../src/main/schedule-queue')
const { createTaskManager } = require('../src/main/task-manager')

const root = path.join(__dirname, '..')
const mainSource = fs.readFileSync(path.join(root, 'src', 'main', 'main.js'), 'utf8')

const queue = []
function check(name, fn) { queue.push({ name, fn }) }

function makeClock(startIso = '2026-01-01T07:29:00.000Z') {
  let nowMs = Date.parse(startIso)
  let nextId = 1
  const timers = new Map()
  return {
    now: () => nowMs,
    setTimeout: (fn, ms) => {
      const id = nextId++
      timers.set(id, { fn, at: nowMs + Math.max(0, Number(ms) || 0) })
      return id
    },
    clearTimeout: id => { timers.delete(id) },
    advance(ms) {
      nowMs += ms
      for (const [id, item] of [...timers.entries()]) {
        if (item.at <= nowMs) {
          timers.delete(id)
          if (typeof item.fn === 'function') item.fn()
        }
      }
    }
  }
}

function makeHarness({ windowState = 'null', clock = makeClock() } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sch-closed-'))
  const store = createScheduleStore({
    dir: path.join(dir, 'schedules')
  })
  const taskStore = {
    load: () => ({ tasks: [] }),
    save: () => {}
  }

  let mainWindow = null
  if (windowState === 'alive') {
    mainWindow = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: () => {} }
    }
  } else if (windowState === 'destroyed-window') {
    mainWindow = {
      isDestroyed: () => true,
      webContents: { isDestroyed: () => true, send: () => { throw new Error('window destroyed') } }
    }
  } else if (windowState === 'destroyed-contents') {
    mainWindow = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => true, send: () => { throw new Error('webContents destroyed') } }
    }
  }

  function scheduleWindowAlive() {
    if (!mainWindow || mainWindow.isDestroyed()) return false
    const contents = mainWindow.webContents
    return Boolean(contents && !contents.isDestroyed() && typeof contents.send === 'function')
  }
  const sent = []
  function sendScheduleState(body) {
    if (!scheduleWindowAlive()) return false
    sent.push(['schedule-event', body])
    mainWindow.webContents.send('schedule-event', body)
    return true
  }
  function sendScheduleTurn(body) {
    if (!scheduleWindowAlive()) return false
    sent.push(['schedule-request-turn', body])
    try {
      mainWindow.webContents.send('schedule-request-turn', body)
      return true
    } catch {
      return false
    }
  }

  const taskEvents = []
  const taskManager = createTaskManager({
    store: taskStore,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    send: body => { taskEvents.push(body); return scheduleWindowAlive() }
  })

  let scheduleQueue = null
  let scheduleIpc = null
  const scheduleRunner = createScheduleRunner({
    store,
    model,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    execute: (record, scheduledAt, meta) => scheduleQueue.run(record, scheduledAt, meta),
    publish: body => scheduleIpc.pushEvent(body)
  })
  scheduleIpc = createScheduleIpc({
    runner: scheduleRunner,
    model,
    push: sendScheduleState,
    turn: sendScheduleTurn,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    turnTimeoutMs: 600_000
  })
  scheduleQueue = createScheduleQueue({
    manager: taskManager,
    execute: (record, scheduledAt, meta) => scheduleIpc.execute(record, scheduledAt, meta),
    stopRun: runId => {
      const ok = sendScheduleState({ type: 'schedule-stop', runId })
      scheduleIpc.settleTurn(runId, false, 'ход снят из Центра задач')
      return ok
    }
  })

  return {
    dir,
    clock,
    store,
    taskManager,
    scheduleRunner,
    scheduleIpc,
    sent,
    taskEvents,
    closeWindow() {
      mainWindow = null
      if (typeof scheduleIpc.onWindowClosed === 'function') scheduleIpc.onWindowClosed()
    }
  }
}

check('note-расписание срабатывает и сохраняет результат при mainWindow === null', async () => {
  const h = makeHarness({ windowState: 'null' })
  try {
    h.taskManager.start()
    h.scheduleIpc.start()
    const added = h.scheduleRunner.add({
      id: 'sch_note',
      name: 'Тихая заметка',
      enabled: true,
      timeZone: 'UTC',
      kind: 'daily',
      daily: { time: '07:30' },
      misfire: 'skip',
      action: { type: 'note', text: 'напоминание' }
    })
    assert.equal(added.ok, true)
    h.clock.advance(60_000)
    await h.scheduleRunner.drain()
    const snap = h.scheduleRunner.snapshot()
    assert.equal(snap.records[0].running, false)
    assert.equal(snap.records[0].lastError, '')
    assert.ok(Number.isFinite(snap.records[0].lastRunAt))
    const stored = h.store.load().records.find(r => r.id === 'sch_note')
    assert.equal(stored.history.length, 1)
    assert.equal(stored.history[0].ok, true)
    h.scheduleIpc.stop()
    h.taskManager.stop()
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true })
  }
})

check('agent-turn при закрытом/разрушенном окне не падает на webContents и честно фиксирует отказ', async () => {
  for (const windowState of ['null', 'destroyed-window', 'destroyed-contents']) {
    const h = makeHarness({ windowState })
    try {
      h.taskManager.start()
      h.scheduleIpc.start()
      h.scheduleRunner.add({
        id: 'sch_turn',
        name: 'Ход в чат',
        enabled: true,
        timeZone: 'UTC',
        kind: 'daily',
        daily: { time: '07:30' },
        misfire: 'skip',
        action: { type: 'agent-turn', prompt: 'проверь почту' }
      })
      h.clock.advance(60_000)
      await h.scheduleRunner.drain()
      const snap = h.scheduleRunner.snapshot()
      assert.equal(snap.records[0].running, false, `${windowState}: запись зависла в running`)
      assert.match(snap.records[0].lastError, /окно закрыто/i, `${windowState}: не зафиксирована причина`)
      const tasks = h.taskManager.list()
      assert.equal(tasks.length, 1)
      assert.equal(tasks[0].state, 'error', `${windowState}: карточка задачи осталась в ${tasks[0].state}`)
      h.scheduleIpc.stop()
      h.taskManager.stop()
    } finally {
      fs.rmSync(h.dir, { recursive: true, force: true })
    }
  }
})

check('закрытие окна во время активного хода расписания сразу освобождает ожидание, не зависая на 10 минут', async () => {
  const h = makeHarness({ windowState: 'alive' })
  try {
    h.taskManager.start()
    h.scheduleIpc.start()
    h.scheduleRunner.add({
      id: 'sch_mid',
      name: 'Долгий ход',
      enabled: true,
      timeZone: 'UTC',
      kind: 'daily',
      daily: { time: '07:30' },
      misfire: 'skip',
      action: { type: 'agent-turn', prompt: 'сделай отчёт' }
    })
    h.clock.advance(60_000)
    await Promise.resolve()
    assert.equal(h.scheduleRunner.snapshot().records[0].running, true)

    // Окно закрывается до прихода schedule-turn-result
    h.closeWindow()
    const raced = await Promise.race([
      h.scheduleRunner.drain().then(() => 'drained'),
      new Promise(resolve => setTimeout(() => resolve('timeout'), 100))
    ])
    assert.equal(raced, 'drained', 'после закрытия окна ход расписания остался висеть')

    const snap = h.scheduleRunner.snapshot()
    assert.equal(snap.records[0].running, false, 'после закрытия окна расписание осталось running')
    assert.match(snap.records[0].lastError, /окно закрыто/i)
    const tasks = h.taskManager.list()
    assert.equal(tasks[0].state, 'error')
    h.scheduleIpc.stop()
    h.taskManager.stop()
  } finally {
    fs.rmSync(h.dir, { recursive: true, force: true })
  }
})

check('main.js: closed-обработчик освобождает pending-ходы, broadcastToWindows и sendScheduleTurn защищены от destroyed webContents', () => {
  assert.match(mainSource, /scheduleIpc\.onWindowClosed\?\.\(\)/,
    'mainWindow.on("closed") не освобождает ожидающие ходы расписаний')
  assert.match(mainSource, /function broadcastToWindows\([\s\S]{0,250}webContents\s*&&\s*!window\.webContents\.isDestroyed\(\)/,
    'broadcastToWindows не проверяет webContents.isDestroyed()')
  assert.match(mainSource, /function sendScheduleTurn\([\s\S]{0,300}try\s*\{[\s\S]{0,120}mainWindow\.webContents\.send\('schedule-request-turn'/,
    'sendScheduleTurn не защищён от гонки уничтожения webContents при отправке')
  assert.match(mainSource, /app\.on\('before-quit'[\s\S]{0,300}scheduleIpc\.stop\(\)/,
    'before-quit не останавливает scheduleIpc')
})

async function run() {
  let failed = 0
  for (const item of queue) {
    try {
      await item.fn()
      console.log('ok', item.name)
    } catch (error) {
      failed++
      console.error(`ПРОВАЛ [${item.name}]: ${error.message}`)
    }
  }
  console.log(JSON.stringify({ ok: failed === 0, checks: queue.length, failed }))
  process.exitCode = failed ? 1 : 0
}

run()

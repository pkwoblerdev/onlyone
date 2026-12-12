'use strict'
// П-Schedule (оконный UI-сценарий): запуск реального окна Electron, создание
// расписаний, закрытие главного окна (close/destroy), сброс waiting и
// срабатывание note-расписания без ошибок при закрытом окне.
const electronModule = require('electron')
if (typeof electronModule === 'string') {
  const { spawnSync } = require('node:child_process')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawnSync(electronModule, ['--no-sandbox', '--disable-gpu-sandbox', __filename], {
    stdio: 'inherit',
    env,
    windowsHide: true,
    timeout: 60000
  })
  process.exit(child.status === null ? 1 : child.status)
}

const { app, BrowserWindow } = electronModule
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { acquireWindowLock } = require('./app-launch.cjs')

const model = require('../src/main/schedule-model')
const { createScheduleStore } = require('../src/main/schedule-store')
const { createScheduleRunner } = require('../src/main/schedule-runner')
const { createScheduleIpc } = require('../src/main/schedule-ipc')
const { createScheduleQueue } = require('../src/main/schedule-queue')
const { createTaskManager } = require('../src/main/task-manager')

app.commandLine.appendSwitch('no-sandbox')
app.commandLine.appendSwitch('disable-gpu-sandbox')

const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), '1code-schedule-closed-ui-'))
app.setPath('userData', profileDir)
acquireWindowLock()

// Окно закрывается в середине сценария намеренно: процесс должен дожить до проверок.
app.on('window-all-closed', event => event.preventDefault())

const checks = []
const check = (name, ok, detail = '') => {
  checks.push({ name, ok: Boolean(ok), detail })
  console.log((ok ? '  ok  ' : 'ПРОВАЛ ') + name + (detail ? ' — ' + detail : ''))
}

app.whenReady().then(async () => {
  const unhandled = []
  process.on('uncaughtException', err => unhandled.push(String((err && err.message) || err)))
  process.on('unhandledRejection', err => unhandled.push(String((err && err.message) || err)))

  let mainWindow = new BrowserWindow({
    show: false,
    width: 800,
    height: 600,
    webPreferences: { contextIsolation: true, nodeIntegration: false }
  })
  await mainWindow.loadURL('data:text/html,' + encodeURIComponent('<!doctype html><meta charset="utf-8"><title>Schedule Closed Test</title><div id="root">ready</div>'))
  const loadStop = Date.now() + 3000
  while (Date.now() < loadStop && mainWindow.webContents.isLoading()) await new Promise(resolve => setTimeout(resolve, 20))
  check('главное окно загрузилось', Boolean(mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()))

  const store = createScheduleStore({ dir: path.join(profileDir, 'schedules') })
  const taskStore = { load: () => ({ tasks: [] }), save: () => {} }

  function scheduleWindowAlive () {
    if (!mainWindow || mainWindow.isDestroyed()) return false
    const contents = mainWindow.webContents
    return Boolean(contents && !contents.isDestroyed() && !contents.isLoading() && typeof contents.send === 'function')
  }
  function sendScheduleState (body) {
    if (!scheduleWindowAlive()) return false
    try {
      mainWindow.webContents.send('schedule-event', body)
      return true
    } catch {
      return false
    }
  }
  function sendScheduleTurn (body) {
    if (!scheduleWindowAlive()) return false
    try {
      mainWindow.webContents.send('schedule-request-turn', body)
      return true
    } catch {
      return false
    }
  }

  const taskManager = createTaskManager({
    store: taskStore,
    send: () => scheduleWindowAlive()
  })

  let scheduleQueue = null
  let scheduleIpc = null
  const scheduleRunner = createScheduleRunner({
    store,
    model,
    execute: (record, scheduledAt, meta) => scheduleQueue.run(record, scheduledAt, meta),
    publish: body => scheduleIpc.pushEvent(body)
  })
  scheduleIpc = createScheduleIpc({
    runner: scheduleRunner,
    model,
    push: sendScheduleState,
    turn: sendScheduleTurn
  })
  scheduleQueue = createScheduleQueue({
    manager: taskManager,
    execute: (record, scheduledAt, meta) => scheduleIpc.execute(record, scheduledAt, meta),
    stopRun: runId => {
      const sent = sendScheduleState({ type: 'schedule-stop', runId })
      scheduleIpc.settleTurn(runId, false, 'ход снят из Центра задач')
      return sent
    }
  })

  let closedFired = false
  mainWindow.on('closed', () => {
    closedFired = true
    mainWindow = null
    scheduleIpc.onWindowClosed()
  })

  taskManager.start()
  scheduleIpc.start()

  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin'
  // 1. Создаём два расписания: agent-turn и note.
  const turnRes = await scheduleIpc.channels['set-schedule'](null, {
    id: 'sch_turn_ui',
    name: 'Ход при закрытии окна',
    enabled: true,
    timeZone: tz,
    kind: 'daily',
    daily: { time: '07:30' },
    misfire: 'skip',
    action: { type: 'agent-turn', prompt: 'проверь статус' }
  })
  const noteRes = await scheduleIpc.channels['set-schedule'](null, {
    id: 'sch_note_ui',
    name: 'Заметка при закрытом окне',
    enabled: true,
    timeZone: tz,
    kind: 'daily',
    daily: { time: '08:00' },
    misfire: 'skip',
    action: { type: 'note', text: 'напоминание' }
  })
  check('расписания созданы', turnRes.ok && noteRes.ok, (!turnRes.ok || !noteRes.ok) ? JSON.stringify({ turnRes, noteRes }) : '')

  // 2. Запускаем agent-turn при живом окне — ход попадает в waiting.
  const runTurn = await scheduleIpc.channels['run-schedule-now'](null, 'sch_turn_ui')
  await new Promise(resolve => setTimeout(resolve, 30))
  const snapRunning = scheduleRunner.snapshot()
  const turnRecRunning = snapRunning.records.find(r => r.id === 'sch_turn_ui')
  check('agent-turn перешёл в running пока окно открыто', Boolean(runTurn.ok && turnRecRunning && turnRecRunning.running))

  // 3. Закрываем главное окно и проверяем, что waiting сброшен без зависания.
  const closedPromise = new Promise(resolve => mainWindow.once('closed', resolve))
  mainWindow.close()
  await closedPromise
  const drained = await Promise.race([
    scheduleRunner.drain().then(() => 'drained'),
    new Promise(resolve => setTimeout(() => resolve('timeout'), 1500))
  ])
  check('закрытие окна вызвало closed и освободило waiting без ожидания таймаута', closedFired && drained === 'drained', drained)

  const snapAfterClose = scheduleRunner.snapshot()
  const turnRecAfter = snapAfterClose.records.find(r => r.id === 'sch_turn_ui')
  check('agent-turn вышел из running с ошибкой о закрытом окне', Boolean(turnRecAfter && !turnRecAfter.running && /окно закрыто/i.test(turnRecAfter.lastError || '')), turnRecAfter && turnRecAfter.lastError)
  const turnTask = taskManager.list().find(item => item.title.includes('Ход при закрытии окна'))
  check('карточка задачи agent-turn перешла в error', Boolean(turnTask && turnTask.state === 'error'), turnTask && turnTask.state)

  // 4. Запускаем note-расписание при закрытом окне (mainWindow === null).
  const runNote = await scheduleIpc.channels['run-schedule-now'](null, 'sch_note_ui')
  await scheduleRunner.drain()
  const snapAfterNote = scheduleRunner.snapshot()
  const noteRecAfter = snapAfterNote.records.find(r => r.id === 'sch_note_ui')
  const storedNote = store.load().records.find(r => r.id === 'sch_note_ui')
  check('note-расписание сработало при закрытом окне без ошибок', Boolean(runNote.ok && noteRecAfter && !noteRecAfter.running && !noteRecAfter.lastError && storedNote && storedNote.history.length === 1 && storedNote.history[0].ok === true && Number.isFinite(storedNote.history[0].at)), JSON.stringify({ runNote, noteRecAfter, history: storedNote && storedNote.history }))
  const noteTask = taskManager.list().find(item => item.title.includes('Заметка при закрытом окне'))
  check('карточка задачи note завершилась со статусом done', Boolean(noteTask && noteTask.state === 'done'), noteTask && noteTask.state)

  // 5. Проверяем destroy() на отдельном окне: отправка не падает.
  const win2 = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false } })
  mainWindow = win2
  win2.destroy()
  assert.equal(sendScheduleState({ type: 'ping' }), false)
  assert.equal(sendScheduleTurn({ runId: 'r-destroyed' }), false)
  check('destroy() окна безопасно гасит отправку событий', true)

  scheduleIpc.stop()
  taskManager.stop()
  check('ошибок процесса не было', unhandled.length === 0, unhandled.join(' | '))

  const allOk = checks.every(c => c.ok)
  try { fs.rmSync(profileDir, { recursive: true, force: true }) } catch {}
  app.exit(allOk ? 0 : 1)
}).catch(err => {
  console.error('ПРОВАЛ', err && err.stack ? err.stack : err)
  try { fs.rmSync(profileDir, { recursive: true, force: true }) } catch {}
  app.exit(1)
})

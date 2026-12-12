'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { register, readJournal } = require('../src/main/plugins-ipc.cjs')

const demoDir = path.join(__dirname, 'fixtures', 'plugins', 'demo')
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-plugins-ui-install-'))
const mainWindow = { webContents: {} }
const otherWindow = { webContents: {} }

let passed = 0
let failed = 0

async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok     ${name}`)
  } catch (err) {
    failed++
    console.error(`ПРОВАЛ [${name}]: ${err && err.stack ? err.stack : err}`)
  }
}

async function main() {
  let dialogAnswer = { canceled: true, filePaths: [] }
  let dialogCalls = 0
  const dialog = {
    showOpenDialog: async opts => {
      dialogCalls++
      assert.ok(Array.isArray(opts?.properties) && opts.properties.includes('openDirectory'))
      return dialogAnswer
    }
  }

  const handlers = new Map()
  const ipcMain = { handle: (name, fn) => handlers.set(name, fn) }
  const call = (name, input, sender = mainWindow) => handlers.get(name)({ sender }, input)

  register({
    ipcMain,
    isMain: event => event.sender === mainWindow,
    profileDir,
    dialog
  })

  await check('чужое окно получает forbidden на plugins:install-dialog и не открывает диалог', async () => {
    const res = await call('plugins:install-dialog', {}, otherWindow)
    assert.deepEqual(res, { ok: false, code: 'forbidden' })
    assert.equal(dialogCalls, 0)
  })

  await check('отмена диалога возвращает cancelled', async () => {
    dialogAnswer = { canceled: true, filePaths: [] }
    const res = await call('plugins:install-dialog', {})
    assert.deepEqual(res, { ok: false, code: 'cancelled' })
    assert.equal(dialogCalls, 1)
  })

  await check('выбор валидной папки устанавливает плагин и пишет в журнал', async () => {
    dialogAnswer = { canceled: false, filePaths: [demoDir] }
    const res = await call('plugins:install-dialog', {})
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(res.plugin.id, 'demo')
    assert.equal(res.plugin.version, '1.0.0')
    assert.equal(res.plugin.status, 'disabled')
    const journal = readJournal(profileDir)
    assert.equal(journal[0].action, 'install')
    assert.equal(journal[0].plugin, 'demo')
    assert.equal(journal[0].result, 'ok')
  })

  await check('выбор пустой папки без plugin.json возвращает ошибку', async () => {
    const emptyDir = fs.mkdtempSync(path.join(profileDir, 'empty-'))
    dialogAnswer = { canceled: false, filePaths: [emptyDir] }
    const res = await call('plugins:install-dialog', {})
    assert.equal(res.ok, false)
    assert.ok(res.code && res.code !== 'ok')
  })

  await check('без dialog возвращается dialog-unavailable', async () => {
    const h2 = new Map()
    register({ ipcMain: { handle: (n, f) => h2.set(n, f) }, isMain: () => true, profileDir })
    const res = await h2.get('plugins:install-dialog')({ sender: mainWindow }, {})
    assert.deepEqual(res, { ok: false, code: 'dialog-unavailable' })
  })

  await check('preload, plugins-page и i18n содержат кнопку установки из папки', () => {
    const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload', 'preload.js'), 'utf8')
    const page = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'plugins-page.js'), 'utf8')
    const i18n = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'i18n.js'), 'utf8')

    assert.ok(preload.includes("pluginsInstallDialog: () => ipcRenderer.invoke('plugins:install-dialog')"))
    assert.ok(page.includes("t('Установить из папки')"))
    assert.ok(page.includes('plinstall'))
    assert.ok(i18n.includes("'Установить из папки'"))
  })

  fs.rmSync(profileDir, { recursive: true, force: true })
  console.log(JSON.stringify({ ok: failed === 0, passed, failed }))
  process.exit(failed ? 1 : 0)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})

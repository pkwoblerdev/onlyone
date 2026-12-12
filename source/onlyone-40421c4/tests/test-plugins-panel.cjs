'use strict'
// Страница, переводчик и IPC из приложения; вместо Electron только контейнер
// для разметки, диалог выбора папки и транспорт. Код из пакета не загружаем.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { register } = require('../src/main/plugins-ipc.cjs')

const source = name => fs.readFileSync(path.join(__dirname, '../src', name), 'utf8')
const settle = () => new Promise(resolve => setImmediate(resolve))

async function test(profileDir) {
  let selected = path.join(__dirname, 'fixtures', 'plugins', 'demo')
  const handlers = new Map()
  const main = {}
  register({
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    isMain: event => event.sender === main,
    profileDir,
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [selected] }) }
  })
  const call = (name, input) => handlers.get('plugins:' + name)({ sender: main }, input)
  const list = () => call('list')
  const row = async () => (await list()).plugins[0]
  const window = { electronAPI: {} }
  let pending
  for (const [, fn, action] of source('preload/preload.js').matchAll(/(plugins\w+): [^\n]*?invoke\('plugins:([a-z-]+)'/g)) {
    window.electronAPI[fn] = input => (pending = call(action, input))
  }
  const context = vm.createContext({ window, document: { addEventListener() {} } })
  for (const file of ['i18n.js', 'mk-kit.js', 'plugins-page.js']) {
    vm.runInContext(source('renderer/' + file), context, { filename: file })
  }
  let lang = 'ru'
  window.__t = (text, ...values) => {
    let translated = lang === 'en' ? window.__I18N__.en[text] || text : text
    for (const value of values) translated = translated.replace('%s', () => String(value))
    return translated
  }
  const inner = {}
  const host = {
    querySelector: () => inner,
    addEventListener: (name, listener) => { host[name] = listener },
    contains: () => true
  }
  const notices = []
  const page = window.OnlyonePluginsPage.create({ host, toast: message => notices.push(message), confirm: async () => true })
  async function click(x) {
    assert.ok(inner.innerHTML.includes('data-x="' + x + '"'), 'missing action: ' + x)
    host.click({ target: { closest: () => ({ dataset: { x, id: 'demo' } }) } })
    await pending
    await settle()
  }
  await settle()
  assert.match(inner.innerHTML, /Плагинов пока нет/)
  for (const action of ['plinstall', 'plrefresh']) {
    assert.equal(inner.innerHTML.split('data-x="' + action + '"').length - 1, 1, 'one action in the empty view: ' + action)
  }
  await click('plinstall')
  const installed = await row()
  assert.equal(installed.installed, true)
  assert.equal(installed.enabled, false)
  assert.equal(installed.approval, 'pending')
  assert.equal(installed.signed, false)
  assert.equal(installed.runtime, 'not-running')
  assert.match(inner.innerHTML, /Подпись не подтверждена/)
  assert.equal((await call('approve', { id: 'demo' })).code, 'review-changed')
  assert.equal((await call('approve', { id: 'demo', expectedHash: 'unseen' })).code, 'review-changed')
  assert.deepEqual((await row()).granted, [])
  await click('plappr')
  const enabled = await row()
  assert.equal(enabled.enabled, true)
  assert.equal(enabled.approval, 'granted')
  assert.equal(enabled.runtime, 'not-running')
  assert.doesNotMatch(inner.innerHTML, /Работает/)
  assert.match(inner.innerHTML, /Включён, не запущен/)
  lang = 'en'
  page.repaint()
  assert.match(inner.innerHTML, /Enabled, not running/)
  assert.doesNotMatch(inner.innerHTML, /Running|[А-Яа-яЁё]/)
  await click('plrevoke')
  const revoked = await row()
  assert.equal(revoked.enabled, false)
  assert.deepEqual(revoked.granted, [])
  assert.deepEqual(revoked.pending, installed.requested)
  assert.equal((await list()).journal[0].action, 'revoke')
  assert.match(inner.innerHTML, /Awaiting consent/)
  assert.doesNotMatch(inner.innerHTML, /data-x="plrevoke"|[А-Яа-яЁё]/)
  assert.equal((await call('enable', { id: 'demo', expectedHash: revoked.hash })).code, 'approval-required')
  // Agent Plugins 1.0: только каталог для человека. Даже если пакет содержит
  // другие компоненты, никаких прав, нативной установки или ввода для модели.
  selected = fs.mkdtempSync(path.join(profileDir, 'portable-'))
  const pkg = { $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'local.tools',
    version: 'next', extensions: { 'com.openai': { hooks: './hooks.json' } } }
  const manifest = path.join(selected, 'plugin.json')
  fs.writeFileSync(manifest, JSON.stringify(pkg))
  fs.writeFileSync(path.join(selected, 'mcp.json'), 'not parsed')
  const skill = (dir, body) => {
    fs.mkdirSync(path.join(selected, 'skills', dir), { recursive: true })
    fs.writeFileSync(path.join(selected, 'skills', dir, 'SKILL.md'), body)
  }
  skill('review', '---\nname: review\ndescription: Check <style> & details\nallowed-tools: ignored\n---\nINSTRUCTION_BODY')
  skill('empty', 'No frontmatter')
  const before = await list()
  notices.length = 0
  await click('plinstall')
  assert.match(inner.innerHTML, /local\.tools/)
  assert.match(inner.innerHTML, /Check &lt;style&gt; &amp; details/)
  assert.match(inner.innerHTML, /Preview only/)
  assert.doesNotMatch(inner.innerHTML, /allowed-tools|INSTRUCTION_BODY|<style>|[А-Яа-яЁё]/)
  assert.deepEqual(notices, [])
  const { preview } = await call('install-dialog')
  assert.deepEqual(preview, {
    format: 'agent-plugins/1.0.0', name: 'local.tools', version: 'next',
    skills: [{ name: 'review', description: 'Check <style> & details' }], omitted: 1
  })
  lang = 'ru'
  page.repaint()
  assert.match(inner.innerHTML, /Только просмотр/)
  await click('plclosepreview')
  assert.doesNotMatch(inner.innerHTML, /local\.tools/)
  assert.deepEqual(await list(), before)
  for (const bad of [{ $schema: 'unknown' }, { name: 'Bad name' }, { author: [] }, { version: 123 }]) {
    fs.writeFileSync(manifest, JSON.stringify({ ...pkg, ...bad }))
    assert.equal((await call('install-dialog')).ok, false)
  }
  fs.writeFileSync(manifest, JSON.stringify(pkg))
  skill('extra', '---\nname: extra\ndescription: ' + 'x'.repeat(800) + '\n---\nextra-body')
  assert.equal((await call('install-dialog')).preview.skills[0].description.length, 200)
  for (let i = 0; i < 62; i++) fs.mkdirSync(path.join(selected, 'skills', 'item-' + i))
  assert.equal((await call('install-dialog')).code, 'preview-limit')
  const noSkills = fs.mkdtempSync(path.join(profileDir, 'no-skills-'))
  fs.writeFileSync(path.join(noSkills, 'plugin.json'), JSON.stringify(pkg))
  selected = noSkills
  assert.deepEqual((await call('install-dialog')).preview.skills, [])
  assert.deepEqual(await list(), before)
  assert.equal(require.cache[require.resolve('../tools/plugin/host.cjs')], undefined)
  assert.equal(require.cache[require.resolve('./fixtures/plugins/demo/worker.cjs')], undefined)
}

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-plugins-panel-'))
test(profile).then(() => console.log('ok: plugins page + IPC, RU/EN'), error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => fs.rmSync(profile, { recursive: true, force: true }))

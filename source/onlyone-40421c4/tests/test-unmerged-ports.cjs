// Проверка переносов из невлитых веток (feature/ui-redesign, design/desk-live):
//   1. Умная строка ввода (composer-intent.js) + разметка, стили, i18n, app.js.
//   2. Паритет Desk (строка состояния агента, плановые контуры, блок процесса).
//   node tests/test-unmerged-ports.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { readIntent, liveNote, create, EDIT_NOTE } = require('../src/renderer/composer-intent')

let failed = 0
let total = 0
function check(name, fn) {
  total++
  try { fn(); console.log('  ok  ' + name) } catch (err) { failed++; console.error('ПРОВАЛ [' + name + ']: ' + (err && err.message)) }
}
const kinds = tags => tags.map(t => t.kind + ':' + t.text)
const read = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8')

// --- 1. Умная строка ввода (feature/ui-redesign) ---
check('пустой текст — ни одного тега', () => assert.deepEqual(readIntent(''), []))
check('файл берётся по имени, повтор не дублируется', () => {
  assert.deepEqual(kinds(readIntent('посмотри src/main/app.js и ещё src/main/app.js')), ['file:app.js'])
})
check('ссылка даёт хост, без пути и параметров', () => {
  assert.deepEqual(kinds(readIntent('прочитай https://example.com/a/b?x=1')), ['url:example.com'])
})
check('просьба про тесты', () => assert.deepEqual(kinds(readIntent('запусти тесты')), ['tests:запустит тесты']))
check('правка называет, что будет с правками в режиме', () => {
  for (const mode of Object.keys(EDIT_NOTE)) {
    assert.deepEqual(kinds(readIntent('почини кнопку', { mode })), ['mode:' + EDIT_NOTE[mode]])
  }
})
check('вопрос без правок режим не упоминает', () => assert.deepEqual(readIntent('что делает app.js?').map(t => t.kind), ['file']))
check('тегов не больше четырёх', () => {
  assert.equal(readIntent('a.js b.js c.js d.js e.js f.js').length, 4)
})
check('ход идёт: заметка зависит от текста и ожидания ответа', () => {
  assert.equal(liveNote('', { pendingAsk: true }), 'Ждёт вашего ответа выше')
  assert.equal(liveNote(''), 'Идёт ход · Esc — остановить')
  assert.equal(liveNote('учти ещё X'), 'Уйдёт уточнением в идущий ход')
})

function fakeNode() {
  const node = {
    children: [], className: '', dataset: {}, _t: '',
    classList: { s: new Set(), add(c) { this.s.add(c) }, remove(c) { this.s.delete(c) } },
    appendChild(c) { this.children.push(c) }
  }
  Object.defineProperty(node, 'textContent', {
    get() { return this._t },
    set(v) { this._t = v; if (v === '') this.children = [] }
  })
  return node
}

check('create рисует теги через DOM без innerHTML и переводит строки', () => {
  const doc = { createElement: fakeNode }
  const listeners = {}
  const textarea = { value: '', addEventListener: (e, f) => { listeners[e] = f } }
  let live = false
  const host = fakeNode()
  const dict = { 'запустит тесты': 'will run tests', 'правки — с вашего согласия': 'edits — with your approval', 'Уйдёт уточнением в идущий ход': 'Will be sent as a note to the running turn' }
  const view = create({ textarea, host, doc, t: s => dict[s] || s, isLive: () => live })
  textarea.value = 'почини app.js и запусти тесты'
  listeners.input()
  assert.deepEqual(host.children.filter(c => c.className === 'tag').map(c => c.dataset.kind), ['file', 'tests', 'mode'])
  assert.deepEqual(host.children.filter(c => c.className === 'tag').map(c => c.textContent), ['app.js', 'will run tests', 'edits — with your approval'])
  assert.equal(host.children.filter(c => c.className === 'sep').length, 2)
  live = true
  view.refresh()
  assert.equal(host.textContent, 'Will be sent as a note to the running turn')
  assert.ok(host.classList.s.has('hot'))
})

check('подключён до app.js, описан в карте проекта, место в разметке и стилях есть', () => {
  const html = read('src/renderer/index.html')
  assert.ok(html.indexOf('composer-intent.js') > 0 && html.indexOf('composer-intent.js') < html.indexOf('src="app.js"'))
  assert.ok(read('scripts/project-map.cjs').includes('composer-intent.js'))
  assert.ok(html.includes('id="composerIntent"'))
  const css = read('src/renderer/index.css')
  assert.ok(css.includes('.composer-intent'))
  assert.ok(css.includes('var(--ink-4)') && css.includes('var(--ink-2)'))
  const app = read('src/renderer/app.js')
  assert.ok(app.includes('OnlyoneComposerIntent') && app.includes('composerIntent()?.refresh()'))
  const i18n = read('src/renderer/i18n.js')
  for (const note of Object.values(EDIT_NOTE)) assert.ok(i18n.includes(note), 'missing i18n: ' + note)
  assert.ok(i18n.includes('запустит тесты'))
  assert.ok(i18n.includes('Ждёт вашего ответа выше'))
  assert.ok(i18n.includes('Идёт ход · Esc — остановить'))
  assert.ok(i18n.includes('Уйдёт уточнением в идущий ход'))
})

// --- 2. Паритет Desk (design/desk-live) ---
check('Desk сохраняет строку состояния агента, плановые контуры и блок процесса', () => {
  const service = read('src/main/desk-service.cjs')
  assert.ok(service.includes('PLAN_KINDS') && service.includes('AGENT_ACTIONS'))
  const obs = read('src/main/desk-observation.cjs')
  assert.ok(obs.includes('outline') || obs.includes('highlight') || obs.includes('previewOrigin'))
  const deskJs = read('src/renderer/desk.js')
  assert.ok(deskJs.includes('kind') && deskJs.includes('process'))
})

console.log(`\n${total - failed}/${total}`)
process.exit(failed ? 1 : 0)

'use strict'
// break-3 Н3: любое уведомление внутри окна «Вернуть» коммитило удаление блока
// (settlePending(true) в showNotice) и прятало кнопку отмены — безвозвратная потеря.
// После правки: ошибка опроса не коммитит удаление и не прячет «Вернуть»;
// ошибка видна в строке статуса. Контроли: «Вернуть» возвращает блок; новое
// undo-действие по-прежнему коммитит предыдущее (прежнее поведение).
const assert = require('node:assert/strict')
const { loadDesk } = require('./fixtures/desk-stand.cjs')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

async function open () {
  const stand = loadDesk()
  await sleep(30)
  return stand
}
function removeBlock (stand, id) {
  const more = stand.$('desk-canvas').querySelector(`.ublock[data-block-id="${id}"] .desk-block-more`)
  assert.ok(more, `кнопка меню блока ${id} должна быть на холсте`)
  more.click()
  const remove = stand.$('desk-menu').querySelector('[data-action="remove"]')
  assert.ok(remove, 'пункт «Убрать с Desk» должен быть в меню')
  remove.click()
}
const removeApplies = stand => stand.calls.apply.filter(c => c.operations.some(o => o.type === 'remove')).map(c => c.operations)

async function errorDuringUndo () {
  const stand = await open()
  removeBlock(stand, 'b1')
  await sleep(10)
  assert.equal(stand.$('desk-notice-undo').hidden, false, '«Вернуть» должно быть видно после удаления')
  stand.flags.failWatches = true
  stand.listeners.changed()
  await sleep(40)
  return stand
}

async function undoClick () {
  const stand = await open()
  removeBlock(stand, 'b1')
  await sleep(10)
  stand.$('desk-notice-undo').click()
  await sleep(40)
  return stand
}

async function secondUndo () {
  const stand = await open()
  removeBlock(stand, 'b1')
  await sleep(10)
  removeBlock(stand, 'b2')
  await sleep(40)
  return stand
}

async function narrowTabs () {
  const { dom, $, calls, listeners, blocks } = await open()
  const canvas = $('desk-canvas'), tabs = $('desk-tabs')
  const original = JSON.stringify(blocks)
  const page = canvas.querySelector('webview')
  assert.ok(page)
  canvas.getBoundingClientRect = () => ({ width: canvas.clientWidth, height: 600 })
  canvas.clientWidth = 760
  listeners.resize()
  await sleep(20)
  assert.equal(tabs.hidden, false)
  const [first, second] = tabs.children
  assert.equal(first.tabIndex, 0)
  assert.equal(second.tabIndex, -1)
  first.focus()
  const press = key => assert.equal(dom.fire(dom.document.activeElement, 'keydown', { key }).defaultPrevented, true)
  press('End')
  assert.ok(dom.document.activeElement === second)
  assert.equal(second.getAttribute('aria-selected'), 'true')
  const panel = canvas.querySelector('.ublock.is-current')
  assert.equal(panel.dataset.blockId, 'b2')
  assert.ok(panel.id && panel.id === second.getAttribute('aria-controls'))
  assert.equal(panel.getAttribute('aria-labelledby'), second.id)
  listeners.changed()
  await sleep(20)
  assert.ok(tabs.children[1] === second && dom.document.activeElement === second, 'обновление не сбрасывает фокус')
  press('ArrowRight')
  assert.ok(dom.document.activeElement === first)
  press('ArrowLeft')
  assert.ok(dom.document.activeElement === second)
  press('Home')
  assert.ok(dom.document.activeElement === first)
  canvas.clientWidth = 1200
  listeners.resize()
  await sleep(20)
  assert.equal(tabs.hidden, true)
  assert.equal(panel.style.left, '432px', 'узкие координаты не становятся раскладкой широкого окна')
  assert.equal(panel.getAttribute('role'), null)
  assert.ok(dom.document.activeElement === canvas.querySelector('.ublock-head'))
  assert.ok(canvas.querySelector('webview') === page, 'изменение ширины не перезапускает страницу')
  assert.equal(JSON.stringify(blocks), original)
  assert.deepEqual(calls.apply, [])
  assert.deepEqual(calls.hold, [])
  console.log('ok узкие вкладки: клавиатура, фокус, прежняя широкая раскладка без записи и перезагрузки')
}

async function layoutDrafts () {
  const { dom, $, api, calls, listeners, flags, blocks } = await open()
  const canvas = $('desk-canvas'), banner = $('desk-banner')
  const retry = $('desk-banner-retry')
  const panel = id => canvas.querySelector('.ublock[data-block-id="' + id + '"]')
  canvas.clientWidth = 1200
  canvas.getBoundingClientRect = () => ({ width: 1200, height: 600 })
  listeners.changed()
  await sleep(20)
  async function move (id, fail) {
    flags.applyResult = fail ? { ok: false, code: 'storage-unavailable' } : { ok: true }
    dom.fire(panel(id).querySelector('.ublock-head'), 'keydown', { key: 'ArrowRight' })
    await sleep(20)
  }
  await move('b1', true)
  assert.equal(banner.hidden, false)
  assert.equal(panel('b1').style.left, '24px', 'видна правка, которую можно повторить')
  assert.equal($('desk-status').textContent, 'Раскладка не сохранилась.')
  await move('b2', false)
  assert.equal(banner.hidden, false, 'успех на втором блоке не сбрасывает черновик первого')
  assert.equal(calls.apply.length, 2)
  retry.click()
  await sleep(20)
  assert.deepEqual(calls.apply.at(-1).operations, calls.apply[0].operations)
  assert.equal(calls.apply.length, 3)
  assert.equal(banner.hidden, true)

  await move('b1', true)
  blocks[0].revision++
  blocks[0].rect = { ...blocks[0].rect, x: 120 }
  flags.applyResult = { ok: true }
  retry.click()
  await sleep(20)
  assert.equal(panel('b1').style.left, '120px', 'новая ревизия важнее устаревшего черновика')
  assert.equal(calls.apply.length, 4, 'повтор не затирает чужую правку')
  assert.equal(banner.hidden, false)
  const discard = dom.document.querySelector('#desk-banner-discard')
  assert.ok(discard && !discard.hidden)
  discard.click()
  await sleep(20)
  assert.equal(banner.hidden, true)
  assert.equal(calls.apply.length, 4, 'сброс не меняет сохранённую раскладку')

  const hold = api.hold
  api.hold = async id => { blocks[0].revision++; return hold(id) }
  await move('b1', false)
  assert.equal(calls.apply.length, 4, 'изменение во время захвата блока не затирается')
  assert.equal(calls.release, calls.hold.length)
  api.hold = hold
  await move('b1', true)
  await move('b2', true)
  blocks[0].revision++
  listeners.changed()
  await sleep(20)
  assert.equal(retry.hidden, true, 'не предлагаем записать устаревшие правки')
  discard.click()
  await sleep(20)
  assert.equal(banner.hidden, false, 'убираем только устаревшую часть черновика')
  assert.equal(retry.hidden, false)
  flags.applyResult = { ok: true }
  retry.click()
  await sleep(20)
  assert.deepEqual(calls.apply.at(-1).operations.map(op => op.id), ['b2'])
  assert.equal(banner.hidden, true)
  console.log('ok черновик раскладки: виден, независим от других блоков, не затирает новую ревизию')
}

async function importUndo () {
  const stand = await open()
  const { $, api, listeners, blocks, resources } = stand
  const cancel = []
  api.previewTemplate = async () => ({ ok: true, token: 'test', title: 'Desk', blocks: [blocks[1]] })
  api.rejectTemplate = async token => { cancel.push(token); return { ok: true } }
  api.importTemplate = async () => {
    // The change notification can beat the invoke reply. A separate block
    // arrived at the same time and is not part of this import.
    for (const id of ['from-template', 'unrelated']) {
      blocks.push({ ...blocks[1], id })
      resources[id] = { type: 'text', text: id }
    }
    listeners.changed()
    await sleep(20)
    return { ok: true, added: 1, addedIds: ['from-template'] }
  }
  $('desk-transfer-open').click()
  await sleep(20)
  $('desk-transfer-tab-in').click()
  $('desk-transfer-input').value = 'synthetic'
  $('desk-transfer-preview').click()
  await sleep(20)
  $('desk-transfer-clear').click()
  assert.deepEqual(cancel, ['test'])
  $('desk-transfer-input').value = 'synthetic'
  $('desk-transfer-preview').click()
  await sleep(20)
  $('desk-transfer-apply').click()
  await sleep(45)
  assert.equal($('desk-notice-undo').hidden, false, 'уведомление до ответа не лишает отмены импорта')
  $('desk-notice-undo').click()
  await sleep(30)
  assert.deepEqual(blocks.map(block => block.id), ['b1', 'b2', 'unrelated'])
  console.log('ok отмена импорта убирает только добавленные им блоки')
}

async function main () {
  await importUndo()
  await layoutDrafts()
  await narrowTabs()
  const err = await errorDuringUndo()
  assert.deepEqual(removeApplies(err), [], 'ошибка внутри окна «Вернуть» закоммитила удаление блока')
  assert.equal(err.$('desk-notice-undo').hidden, false, 'кнопка «Вернуть» исчезла от постороннего уведомления')
  assert.deepEqual(err.blocks.map(b => b.id), ['b1', 'b2'], 'блок безвозвратно удалён')
  assert.equal(err.$('desk-status').textContent, 'Не удалось загрузить наблюдения', 'ошибка должна быть видна в строке статуса')
  console.log('ok ошибка в окне «Вернуть» не коммитит удаление и не прячет отмену')

  const undo = await undoClick()
  assert.deepEqual(removeApplies(undo), [], '«Вернуть» не должно вызывать apply')
  assert.deepEqual(undo.blocks.map(b => b.id), ['b1', 'b2'], '«Вернуть» обязано вернуть блок')
  console.log('ok отрицательный контроль: «Вернуть» возвращает блок')

  const second = await secondUndo()
  assert.deepEqual(removeApplies(second), [[{ type: 'remove', id: 'b1' }]], 'новое undo-действие должно закоммитить предыдущее')
  assert.deepEqual(second.blocks.map(b => b.id), ['b2'], 'первый блок удалён, второй под отменой')
  assert.equal(second.$('desk-notice-undo').hidden, false, 'отмена второго блока жива')
  console.log('ok контроль: второе удаление коммитит первое и держит свою отмену')

  console.log('ok test-desk-undo-notice')
}
main().catch(error => { console.error('FAIL test-desk-undo-notice:', error && error.message || error); process.exitCode = 1 })

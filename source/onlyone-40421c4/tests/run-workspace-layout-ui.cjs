'use strict'
// Ровно тот index.html, который видит пользователь, без подмены DOM и макетных экранов.
// Запуск по умолчанию: 1240×800. Для проверки границ: ONECODE_SHOT_SIZE=880x600.
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { electronBinary, guiEnv, runDir, settleRun } = require('./app-launch.cjs')

async function checkWorkspace () {
  const $ = id => document.getElementById(id)
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const checks = []
  const note = (name, value, detail) => checks.push({ name, pass: Boolean(value), detail })
  const hit = el => {
    const b = el?.getBoundingClientRect()
    return b?.width > 0 && b.height > 0 && el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2))
  }
  const key = (key, shiftKey = false) => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }))
  const readyBy = Date.now() + 22000
  while (document.documentElement.dataset.appReady !== '1' && Date.now() < readyBy) await wait(50)
  if (document.documentElement.dataset.appReady !== '1') throw Error('appReady timeout')
  await wait(350)
  const blocks = $('toggleBlocksBtn'), tasks = $('navTasks'), box = $('composerTextarea')
  const pages = $('settingsModal')
  box.value = 'Черновик / draft'; box.dispatchEvent(new Event('input', { bubbles: true }))

  // Проверяем оба порядка: не только автоматическое открытие при ответе агента.
  blocks.click(); await wait(360)
  note('Блоки открываются, чат доступен', !$('widgetsSlot').hidden && hit($('sendBtn')) && box.clientWidth >= 200)
  tasks.click(); await wait(360)
  note('Задачи сменяют Блоки', $('widgetsSlot').hidden && hit(document.querySelector('.tasks-close')))
  document.querySelector('.tasks-close')?.click()
  if (!$('widgetsSlot').hidden) blocks.click()
  tasks.click(); await wait(360)
  if (hit(blocks)) {
    blocks.click(); await wait(360)
    note('Блоки сменяют Задачи без схлопывания чата', !$('widgetsSlot').hidden && !hit(document.querySelector('.tasks-close')) && hit($('sendBtn')) && box.clientWidth >= 200, box.clientWidth)
  } else {
    note('Узкий выдвижной экран можно закрыть', hit(document.querySelector('.tasks-close')))
  }
  document.querySelector('.tasks-close')?.click()
  if (!$('widgetsSlot').hidden) blocks.click()
  await wait(360)
  note('Черновик сохранился', box.value === 'Черновик / draft')

  tasks.click(); await wait(350)
  $('openSettingsBtn').focus(); $('openSettingsBtn').click(); await wait(380)
  note('Фокус сразу внутри настроек', pages.contains(document.activeElement))
  // Probe the actual renderer cascade, not the mockup stylesheet. Keep the
  // existing check state and profile intact; switch themes only for a layout read.
  const html = document.documentElement, previousTheme = html.getAttribute('data-theme')
  $('tab-personal').click(); await wait(240)
  const toggle = $('nextSuggestionToggle'), track = toggle.nextElementSibling
  const role = (element, name) => getComputedStyle(element).getPropertyValue(name).trim().toLowerCase()
  try {
    for (const [theme, ink, answer, hint] of [
      ['dark', '#fcfaf7', '#f8f6f3', '#aba39b'],
      ['light', '#1c1917', '#26211e', '#615952']
    ]) {
      html.setAttribute('data-theme', theme)
      note('Readable chat and settings (' + theme + ')', role($('chatFeed'), '--ink') === ink &&
        role($('messagesList'), '--chat-answer') === answer && role(pages, '--ink-4') === hint)
    }
  } finally {
    if (previousTheme === null) html.removeAttribute('data-theme')
    else html.setAttribute('data-theme', previousTheme)
  }
  const motion = matchMedia('(prefers-reduced-motion: reduce)').matches
  const slide = getComputedStyle(track, '::before'), face = getComputedStyle(track)
  note('Switch keeps a 44px target and respects motion preferences',
    parseFloat(face.height) - 2 * parseFloat(getComputedStyle(toggle.parentElement, '::before').top) >= 44 &&
    (motion ? [slide, face].every(s => s.transitionDuration.split(',').every(t => parseFloat(t) <= 0.00001))
      : slide.transitionProperty.includes('transform') && slide.transitionDuration.startsWith('0.2s') &&
        face.transitionProperty.includes('box-shadow')),
    [motion, face.height, getComputedStyle(toggle.parentElement, '::before').top, slide.transitionDuration, face.transitionProperty])
  $('tab-keys').click(); await wait(180)
  const input = $('newKeyValueInput'), add = $('btnAddApiKey')
  const nav = pages.querySelector('.settings-nav')
  note('На узком экране навигация не вытесняет форму за нижний край', pages.clientWidth > 760 ||
    (nav.clientHeight <= 114 && nav.getAttribute('aria-orientation') === 'horizontal' && hit(input)),
  [nav.clientHeight, nav.getAttribute('aria-orientation'), input.getBoundingClientRect().top, hit(input)])
  input.scrollIntoView({ block: 'center', behavior: 'instant' }); await wait(220)
  note('Панель чата не закрывает настройки', !hit(document.querySelector('.tasks-close')) && hit(input) && hit(add))
  const field = input.getBoundingClientRect(), action = add.getBoundingClientRect()
  note('Поле не наезжает на кнопку', field.width > 80 && (field.right <= action.left + 1 || field.bottom <= action.top + 1), [field.width, field.right, action.left])
  const close = pages.querySelector('[data-close="settingsModal"]')
  close.focus()
  note('Shift+Tab не уходит под страницу', !key('Tab', true) && pages.contains(document.activeElement) && document.activeElement !== close)
  note('Tab возвращает к кнопке закрытия', !key('Tab') && document.activeElement === close)
  key('Escape'); await wait(340)
  note('Esc возвращает фокус на вызвавшую кнопку', !pages.getClientRects().length && document.activeElement === $('openSettingsBtn'))
  document.querySelector('.tasks-close')?.click()

  $('navDesign').click(); await wait(450)
  const format = $('dsFmt')
  format.focus(); format.click(); await wait(380)
  const menu = document.querySelector('.menu.pop'), items = [...menu.querySelectorAll('.mi')]
  const rect = menu.getBoundingClientRect()
  note('Меню умещается под системной шапкой', rect.top >= document.querySelector('.window-titlebar').getBoundingClientRect().bottom && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth, [rect.top, rect.bottom])
  note('Первый пункт виден', items.length === 13 && document.activeElement === items[0] && hit(items[0]))
  key('End'); await wait(100)
  note('End показывает последний пункт', document.activeElement === items.at(-1) && hit(items.at(-1)))
  key('Home'); await wait(100)
  const missed = []
  for (const [index, item] of items.entries()) {
    if (index) { key('ArrowDown'); await wait(30) }
    if (document.activeElement !== item || !hit(item)) missed.push(index + 1)
  }
  note('Все пункты доступны с клавиатуры', !missed.length, missed)
  key('Escape')
  note('Escape возвращает фокус селектору', !menu.isConnected && document.activeElement === format)
  const { kindOf, failureOf } = window.OnlyoneTurnState
  const reason = content => kindOf(failureOf({ role: 'assistant', content }))
  note('Без ключа открываем провайдеры, не предлагаем повторить сбой', reason('⚠️ Ответа нет: В пуле нет активных ключей OpenRouter.') === 'missingKey' &&
    reason('⚠️ No response: There are no active OpenRouter keys in the pool.') === 'missingKey' &&
    kindOf('401 Unauthorized') === 'key' && kindOf('ETIMEDOUT') === 'net')
  return { ok: checks.every(c => c.pass), size: [innerWidth, innerHeight], checks }
}

const dir = runDir('onlyone-workspace-layout')
const script = path.join(dir, 'workspace.js'), result = path.join(dir, 'result.json')
fs.writeFileSync(script, '(' + checkWorkspace.toString() + ')()')
// По умолчанию тест работает с песочницей. Совместимость с тестовыми GPU-средами включается явно.
const gpu = process.env.ONECODE_TEST_GPU_COMPAT === '1' ? ['--no-sandbox', '--disable-gpu-sandbox'] : []
const child = spawnSync(electronBinary(), ['.', ...gpu, '--user-data-dir=' + path.join(dir, 'profile'), '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'], {
  cwd: path.join(__dirname, '..'), stdio: 'pipe', windowsHide: true, timeout: 60000,
  env: guiEnv({ ONECODE_SMOKE: script, ONECODE_SMOKE_OUT: result, ONECODE_VERSIONS: '0', ONECODE_SHOT: '', ONECODE_E2E: '' })
})
const report = fs.existsSync(result) ? JSON.parse(fs.readFileSync(result, 'utf8')) : { error: child.error?.message || 'Нет отчёта окна' }
const ok = child.status === 0 && report.ok === true && report.checks?.length > 0 && report.checks.every(c => c.pass)
console.log(JSON.stringify({ size: report.size, count: report.checks?.length, failed: report.checks?.filter(c => !c.pass), error: report.error }))
settleRun(dir, ok)
process.exitCode = ok ? 0 : 1

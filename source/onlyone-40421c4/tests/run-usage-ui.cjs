// Electron UI test for Usage settings tab, Split view via context menu (checkme #15),
// and hidden scroll-down arrow on an empty chat (checkme #19).
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { electronBinary, guiEnv, runDir, settleRun } = require('./app-launch.cjs')

const root = path.join(__dirname, '..')
const out = runDir('onlyone-usage-ui')
const profile = path.join(out, 'profile')
const workspace = path.join(out, 'workspace')
fs.mkdirSync(profile, { recursive: true })
fs.mkdirSync(workspace, { recursive: true })

fs.writeFileSync(path.join(profile, '1code-settings.json'), JSON.stringify({
  openrouterKeys: [{ id: 'test-key', name: 'Тест', keyEncrypted: 'Q0lQSEVSLU5PLQ', modelId: 'test/model', enabled: true }],
  defaultModel: 'test/model',
  legacyStoragePurged: true,
  workspace: { path: workspace, permission: 'acceptEdits' }
}))

const providerFile = path.join(out, 'provider.json')
fs.writeFileSync(providerFile, JSON.stringify({
  turns: [{ text: 'Ответ 1' }, { text: 'Ответ 2' }]
}))

const script = path.join(out, 'renderer.js')
const resultFile = path.join(out, 'result.json')

fs.writeFileSync(script, `(async () => {
  const $ = id => document.getElementById(id)
  const wait = ms => new Promise(r => setTimeout(r, ms))
  const until = async (fn, ms = 20000) => {
    const stop = Date.now() + ms
    while (Date.now() < stop) {
      try { if (await fn()) return true } catch {}
      await wait(100)
    }
    return false
  }
  const checks = []
  const note = (label, pass, detail) => checks.push({ label, pass: Boolean(pass), detail: detail === undefined ? '' : String(detail) })

  await until(() => document.documentElement.dataset.appReady === '1', 30000)
  if ($('onboarding') && !$('onboarding').hidden) $('onboarding').hidden = true
  await wait(400)

  // 1. Checkme #19: scrollDownBtn is hidden on an empty chat
  const scrollBtn = $('scrollDownBtn')
  const scrollBtnRect = scrollBtn ? scrollBtn.getBoundingClientRect() : null
  note('пустой чат: кнопка прокрутки вниз скрыта',
    Boolean(scrollBtn && scrollBtn.hidden && !scrollBtn.classList.contains('visible') && scrollBtnRect.width === 0),
    scrollBtn ? ('hidden=' + scrollBtn.hidden + ' visible=' + scrollBtn.classList.contains('visible')) : 'missing')

  // 2. Usage settings tab
  $('settingsBtn')?.click()
  await until(() => $('settingsModal')?.classList.contains('open') || !$('settingsModal')?.hidden, 5000)
  await wait(200)
  $('tab-usage')?.click()
  await until(() => $('usageSummaryGroup') && $('usageInputTokens'), 5000)
  await wait(200)
  note('вкладка Расход открывается и показывает метрики',
    Boolean($('panel-usage') && !$('panel-usage').hidden && $('usageInputTokens') && $('usageOutputTokens') && $('usageCachedTokens') && $('usageSavedTokens')),
    $('usageSummaryGroup') ? 'rendered' : 'missing')
  document.querySelector('[data-close="settingsModal"]')?.click()
  await wait(300)

  // 3. Checkme #15: Split view via right-click context menu on a second chat
  const busy = () => $('sendBtn') && $('sendBtn').classList.contains('is-stop')
  const sendMsg = async text => {
    const box = $('composerTextarea')
    box.value = text
    box.dispatchEvent(new Event('input', { bubbles: true }))
    $('composerForm').requestSubmit()
    await until(() => busy(), 15000)
    await until(() => !busy(), 25000)
    await wait(600)
  }

  await sendMsg('Первый диалог для сплита')
  $('newChatBtn')?.click()
  await wait(400)
  await sendMsg('Второй диалог для сплита')

  const rows = [...document.querySelectorAll('#chatHistoryList .history-item')]
  const firstRow = rows.find(r => (r.querySelector('.history-item-title')?.textContent || '').includes('Первый'))
  note('создано два диалога для проверки split view', Boolean(firstRow && rows.length >= 2), 'rows=' + rows.length)

  if (firstRow) {
    const rect = firstRow.getBoundingClientRect()
    firstRow.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: Math.round(rect.left + 20),
      clientY: Math.round(rect.top + 10)
    }))
    await until(() => document.querySelector('.ctx-menu .ctx-item'), 5000)
    const splitItem = [...document.querySelectorAll('.ctx-menu .ctx-item')]
      .find(el => (el.textContent || '').includes('Split view'))
    note('пункт «Открыть рядом (Split view)» есть в контекстном меню', Boolean(splitItem), splitItem ? splitItem.textContent : 'not found')
    splitItem?.click()
    await until(() => $('splitPane') && !$('splitPane').hidden, 5000)
    await wait(400)
    note('Split view открылся с выбранным вторым чатом',
      Boolean($('splitPane') && !$('splitPane').hidden && ($('splitChatLabel')?.textContent || '').includes('Первый')),
      'splitHidden=' + $('splitPane')?.hidden + ' label=' + $('splitChatLabel')?.textContent)
  }

  return { ok: checks.every(c => c.pass), checks }
})()`)

spawnSync(electronBinary(), ['.', '--no-sandbox', '--disable-gpu-sandbox', '--user-data-dir=' + profile], {
  cwd: root,
  timeout: 240000,
  stdio: 'ignore',
  env: guiEnv({
    ONECODE_SMOKE: script,
    ONECODE_SMOKE_OUT: resultFile,
    ONECODE_E2E: '1',
    ONECODE_PROVIDER_FILE: providerFile,
    ONECODE_SHOT: path.join(out, 'shot.png')
  })
})

const report = fs.existsSync(resultFile)
  ? JSON.parse(fs.readFileSync(resultFile, 'utf8'))
  : { ok: false, checks: [], error: 'окно не отчиталось' }
if (report.error) console.error('ПРОВАЛ: ' + report.error)
for (const c of report.checks || []) {
  console.log((c.pass ? '  ok     ' : '  ПРОВАЛ ') + c.label + (c.detail ? ' — ' + c.detail : ''))
}
console.log(report.ok ? 'Usage & Checkme UI: все проверки пройдены' : 'Usage & Checkme UI: есть провалы')
settleRun(out, report.ok)
process.exit(report.ok ? 0 : 1)

// Настоящее окно и локальная тестовая страница: watch_page в уже открытой вкладке
// даёт только местное уведомление. Содержимое страницы не становится новым ходом.
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const { electronBinary, guiEnv, runDir, settleRun } = require('./app-launch.cjs')

const root = path.join(__dirname, '..')
const out = runDir('onlyone-tab-watch')
const workspace = path.join(out, 'workspace')
fs.mkdirSync(workspace, { recursive: true })

const PAGE = '<!doctype html><title>Таймер</title><h1 id="t">Осталось 5</h1>'
const server = http.createServer((request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  response.end(PAGE)
})

const turn = (text, calls) => {
  const frames = []
  if (text) frames.push({ choices: [{ delta: { content: text } }] })
  calls.forEach((call, index) => frames.push({ choices: [{ delta: { tool_calls: [{ index, id: 'call_' + (index + 1), function: { name: call.name, arguments: '' } }] } }] }))
  calls.forEach((call, index) => frames.push({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: JSON.stringify(call.args) } }] } }] }))
  frames.push({ choices: [{ delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }] })
  return { frames }
}

async function main () {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const providerFile = path.join(out, 'provider.json')
  fs.writeFileSync(providerFile, JSON.stringify({
    turns: [
      turn('Ставлю местное уведомление о таймере.', [{ name: 'watch_page', args: { url: 'http://127.0.0.1:' + port + '/', wake_on: 'text_appears', text: 'ГОТОВО', min_seconds: 3 } }]),
      turn('Слежение настроено. Покажу только местное уведомление.', []),
      turn('Слежение за таймером', []),
      turn('Слежение настроено.', []),
      turn('Слежение настроено.', [])
    ]
  }))
  const profile = path.join(out, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  fs.writeFileSync(path.join(profile, '1code-settings.json'), JSON.stringify({
    openrouterKeys: [{ id: 'test-key', name: 'Тест', keyEncrypted: 'Q0lQSEVSLU5PLQ', modelId: 'test/model', enabled: true }],
    defaultModel: 'test/model', legacyStoragePurged: true,
    workspace: { path: workspace, permission: 'acceptEdits' }
  }))

  const script = path.join(out, 'renderer.js')
  fs.writeFileSync(script, `(async () => {
    const $ = id => document.getElementById(id)
    const wait = ms => new Promise(r => setTimeout(r, ms))
    const until = async (fn, ms = 60000) => {
      const stop = Date.now() + ms
      while (Date.now() < stop) { try { if (await fn()) return true } catch {} await wait(100) }
      return false
    }
    const checks = []
    const note = (name, pass, detail) => checks.push({ name, pass: Boolean(pass), detail: detail === undefined ? '' : String(detail) })
    const errors = []
    window.addEventListener('error', event => errors.push(String(event.message)))
    const feed = () => ((document.getElementById('messagesList') || {}).textContent || '').replace(/\\s+/g, ' ')
    const view = () => document.querySelector('#browserViews webview')
    const pageText = async () => { try { return await view().executeJavaScript('document.body.innerText') } catch { return '' } }

    async function run() {
      if (!await until(() => document.documentElement.dataset.appReady === '1')) { note('окно не поднялось', false); return }
      if ($('onboarding') && !$('onboarding').hidden) $('onboardingSkip')?.click()
      await wait(400)
      $('newChatBtn')?.click()
      await wait(400)
      $('openBrowserBtn').click()
      await wait(300)
      $('browserAddress').value = 'http://127.0.0.1:${port}/'
      $('browserForm').requestSubmit()
      note('человек открыл тестовую вкладку до запроса', await until(async () => /Осталось 5/.test(await pageText()), 15000))
      $('composerTextarea').value = 'Уведоми в окне, когда на открытой вкладке появится ГОТОВО'
      $('composerTextarea').dispatchEvent(new Event('input', { bubbles: true }))
      $('composerForm').requestSubmit()
      const watches = () => (window.OnlyonePageWatches ? window.OnlyonePageWatches.list() : [])
      note('модель поставила слежение инструментом watch_page', await until(() => watches().length === 1, 40000), watches().length)
      note('наблюдатель сохранил уже открытую вкладку', document.querySelectorAll('#browserViews webview').length === 1)
      note('в интерфейсе нет лишних кнопок и окошек наблюдателя', !$('browserTabWatch') && !$('tabWatchPopover') && !$('browserWatch'))
      note('вкладка помечена как наблюдаемая', Boolean(document.querySelector('.browser-tab.is-watched')))

      // Слежение — фоновая задача чата: видна в «Задачи», счётчик на кнопке.
      await until(() => !document.querySelector('.btn-send.is-stop'), 30000)
      $('navTasks').click()
      await wait(500)
      const panelText = ((document.getElementById('tasksPanel') || {}).textContent || '').replace(/\\s+/g, ' ')
      note('в «Задачи» есть слежение за страницей этого чата', /Слежение за страницами/.test(panelText) && /127\\.0\\.0\\.1/.test(panelText) && /ГОТОВО/.test(panelText), panelText.slice(0, 200))
      note('у кнопки «Задачи» счётчик слежений', Number(($('taskCenterBadge') || {}).textContent) >= 1, ($('taskCenterBadge') || {}).textContent)

      const before = feed()
      await view().executeJavaScript('document.getElementById("t").textContent = "ГОТОВО"')
      note('подписка получила одно местное уведомление', await until(() => watches()[0]?.notificationCount === 1, 15000))
      note('виден локальный статус с источником', /Слежение за вкладкой: страница изменилась/.test($('toastNotification').textContent))
      await wait(1600)
      note('после изменения чат не пополнился и агент не проснулся', feed() === before && !document.querySelector('.btn-send.is-stop'))
      note('слежение не повторило уведомление без нового изменения', watches()[0]?.notificationCount === 1)

      // Остановка — из панели «Задачи».
      // Панель могла перерисоваться из-за поздних событий хода: нажимаем, пока слежение не снимется.
      for (let attempt = 0; attempt < 6 && watches().length; attempt++) { document.querySelector('[data-watch-stop]')?.click(); await wait(400) }
      note('остановка из «Задачи» снимает слежение и метку вкладки', watches().length === 0 && !document.querySelector('.browser-tab.is-watched'))
    }

    try { await run() } catch (error) {
      note('проверка упала', false, String((error && error.stack) || error).slice(0, 400))
    }
    note('ошибок в окне нет', !errors.length, errors.join(' | '))
    return { ok: checks.every(c => c.pass), checks }
  })()`)

  const resultFile = path.join(out, 'result.json')
  const child = spawn(electronBinary(), ['.', '--no-sandbox', '--disable-gpu-sandbox', `--user-data-dir=${profile}`], {
    cwd: root, stdio: 'inherit',
    env: guiEnv({ ONECODE_SMOKE: script, ONECODE_SMOKE_OUT: resultFile, ONECODE_E2E: '1', ONECODE_PROVIDER_FILE: providerFile, ONECODE_PROVIDER_LOG: path.join(out, "provider.log"), ONECODE_SHOT: path.join(out, 'tab-watch.png') })
  })
  const killer = setTimeout(() => { try { child.kill() } catch { /* уже завершился */ } }, 240000)
  await new Promise(resolve => child.on('close', resolve))
  clearTimeout(killer)
  server.close()
  if (process.env.SHOW_PROVIDER_LOG && fs.existsSync(path.join(out, 'provider.log'))) console.log('запросы к провайдеру:', fs.readFileSync(path.join(out, 'provider.log'), 'utf8').trim().split(String.fromCharCode(10)).join(' | '))
  let ok = false
  if (!fs.existsSync(resultFile)) {
    console.error('Окно не отчиталось')
  } else {
    const report = JSON.parse(fs.readFileSync(resultFile, 'utf8'))
    for (const item of report.checks || []) console.log((item.pass ? '  ok  ' : 'ПРОВАЛ ') + item.name + (item.detail ? ' — ' + item.detail : ''))
    const noArtifacts = !fs.existsSync(path.join(workspace, 'result.txt')) && !fs.existsSync(path.join(workspace, 'onlyone-screens'))
    console.log((noArtifacts ? '  ok  ' : 'ПРОВАЛ ') + 'watch_page не записал файл или снимок')
    ok = Boolean(report.ok) && noArtifacts
  }
  settleRun(out, ok)
  process.exit(ok ? 0 : 1)
}
main().catch(error => { console.error(error); server.close(); process.exit(1) })

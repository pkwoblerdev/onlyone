// Both package channels ship the same single Onlyone UI. Drive the real
// onboarding steps and Settings without enabling any legacy edition.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { electronBinary, guiEnv, runDir, settleRun } = require('./app-launch.cjs')
const { channelOf } = require('../src/main/channel.cjs')

const root = path.join(__dirname, '..')
const required = ['ready', 'channel', 'onboarding', 'finish', 'appearance', 'edition', 'default', 'errors']

async function inspectChannel() {
  const $ = id => document.getElementById(id)
  const visible = el => Boolean(el && getComputedStyle(el).visibility !== 'hidden' && el.getBoundingClientRect().height > 0)
  async function until(fn, ms = 10000) {
    const stop = Date.now() + ms
    while (Date.now() < stop) {
      if (fn()) return true
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    return false
  }
  const checks = [], errors = []
  const note = (id, pass, detail = '') => checks.push({ id, pass: Boolean(pass), detail: String(detail) })
  window.addEventListener('error', event => errors.push(String(event.message)))
  window.addEventListener('unhandledrejection', event => errors.push(String(event.reason)))
  note('ready', await until(() => document.documentElement.dataset.appReady === '1', 30000))
  const uiChannel = window.electronAPI.channel
  const domChannel = document.documentElement.dataset.channel
  note('channel', uiChannel === 'stable' && domChannel === 'stable', uiChannel + '/' + domChannel)

  // Each transition swaps the card while the previous animation may still be
  // running. Wait for the next expected card rather than guessing its duration.
  const steps = ['hello', 'name', 'role', 'focus', 'key', 'theme', 'done']
  const seen = []
  for (const step of steps) {
    if (!await until(() => $('onboarding')?.classList.contains('is-in') &&
        $('obCard')?.dataset.step === step && visible($('obCardIn')))) break
    seen.push(step)
    if (step === 'done') break
    const card = $('obCardIn')
    if (step === 'name') {
      $('obName').value = 'Tester'
      $('obName').dispatchEvent(new Event('input', { bubbles: true }))
    }
    if (step === 'role') card.querySelector('[data-role]').click()
    if (step === 'focus') card.querySelector('[data-focus]').click()
    const next = card.querySelector('.ob-next')
    if (!visible(next) || next.disabled) break
    next.click() // At 'key' this is 'Later', never a provider check.
  }
  note('onboarding', seen.length === steps.length, seen.join(','))
  $('onboarding')?.querySelector('.ob-skip')?.click()
  note('finish', await until(() => !visible($('onboarding'))))
  $('openSettingsBtn').click()
  if (await until(() => visible($('tab-appearance')))) $('tab-appearance').click()
  note('appearance', await until(() => visible($('panel-appearance'))))
  note('edition', !visible($('editionGroup')))
  const config = await window.electronAPI.getUiConfig()
  note('default', config.versionPreset === 'default', config.versionPreset)
  note('errors', !errors.length, errors.join(' | '))
  return { ok: checks.every(c => c.pass), checks }
}

function runChannel(channel) {
  const out = runDir('onlyone-channel-' + channel)
  const script = path.join(out, 'renderer.js')
  const result = path.join(out, 'result.json')
  fs.writeFileSync(script, '(' + inspectChannel.toString() + ')()')
  const profile = path.join(out, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  const env = guiEnv({ ONECODE_SMOKE: script, ONECODE_SMOKE_OUT: result, ONECODE_E2E: '1',
    ONECODE_CHANNEL: channel, ONECODE_ONBOARDING: '1', ONECODE_VERSIONS: '0' })
  const child = spawnSync(electronBinary(), ['.', '--no-sandbox', '--disable-gpu-sandbox', '--user-data-dir=' + profile], {
    cwd: root, timeout: 150000, stdio: 'inherit', env
  })
  let ok = false
  console.log('— канал ' + channel + ' —')
  try {
    const report = JSON.parse(fs.readFileSync(result, 'utf8'))
    const checks = report?.checks
    if (!Array.isArray(checks)) throw new Error('Missing channel checks')
    for (const item of checks) console.log((item.pass ? '  ok  ' : 'ПРОВАЛ ') + item.id + (item.detail ? ' — ' + item.detail : ''))
    ok = child.status === 0 && !child.error && !child.signal && channelOf({}, env) === channel &&
      report.ok === true && checks.length === required.length &&
      checks.every((check, i) => check.id === required[i] && check.pass === true && !check.skipped)
    if (!ok) console.error('Incomplete or failed channel run:', child.error || child.signal || child.status)
  } catch (error) {
    console.error('Channel report failed:', error.message)
  }
  settleRun(out, ok)
  return ok
}

const stableOk = runChannel('stable')
const experimentalOk = runChannel('experimental')
process.exit(stableOk && experimentalOk ? 0 : 1)

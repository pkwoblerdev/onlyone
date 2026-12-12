'use strict'

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { electronBinary, guiEnv, runDir, settleRun } = require('./app-launch.cjs')

const root = path.join(__dirname, '..')
const dir = runDir('onlyone-blocks-loadout')
const out = path.join(dir, 'result.json')
const profile = path.join(dir, 'profile')
const probePath = path.join(dir, 'probe.js')
fs.mkdirSync(profile, { recursive: true })

const probeSource = `
(async () => {
  const $ = id => document.getElementById(id)
  const checks = []
  const note = (name, pass, detail) => checks.push({ name, pass: !!pass, detail: detail || '' })
  const errors = []
  const origConsoleError = console.error
  console.error = (...args) => {
    errors.push(args.map(a => String(a)).join(' '))
    return origConsoleError.apply(console, args)
  }
  window.addEventListener('error', e => errors.push(String(e.message || e.error)))
  window.addEventListener('unhandledrejection', e => errors.push('promise: ' + String(e.reason)))

  const wait = ms => new Promise(r => setTimeout(r, ms))
  const until = async (fn, ms = 10000) => {
    const stop = Date.now() + ms
    while (Date.now() < stop) {
      try { if (fn()) return true } catch {}
      await wait(100)
    }
    return false
  }

  const booted = await until(() => $('toggleBlocksBtn') && $('widgetsSlot') && $('composerTextarea'))
  note('app booted with toggleBlocksBtn and widgetsSlot', booted)
  if (!booted) return { ok: false, checks, errors }

  await wait(800)

  const btn = $('toggleBlocksBtn')
  const slot = $('widgetsSlot')
  note('widgetsSlot starts hidden on empty screen', slot.hidden === true && btn.getAttribute('aria-pressed') === 'false')

  btn.click()
  const opened = await until(() => slot.hidden === false && !!slot.querySelector('[data-block-id="loadout"]') && !!slot.querySelector('[data-block-id="flow"]'))
  note('clicking toggleBlocksBtn opens widgetsSlot with loadout and flow blocks', opened && btn.getAttribute('aria-pressed') === 'true')

  const select = slot.querySelector('[data-role="loadout-preset"]')
  note('loadout preset select has 4 options', Boolean(select && select.options.length === 4))
  if (select) {
    select.value = 'security-audit'
    select.dispatchEvent(new Event('change', { bubbles: true }))
  }
  const presetUpdated = await until(() => {
    const loadout = slot.querySelector('[data-block-id="loadout"]')
    return loadout && loadout.textContent.includes('Аудит секретов') && loadout.querySelectorAll('[role="progressbar"]').length >= 3
  })
  note('switching loadout preset updates skills and XP bars', presetUpdated)

  const toggle = slot.querySelector('[data-role="autoboost-toggle"]')
  const beforeChecked = toggle?.getAttribute('aria-checked')
  toggle?.click()
  const toggleFlipped = await until(() => {
    const nextToggle = slot.querySelector('[data-role="autoboost-toggle"]')
    return nextToggle && nextToggle.getAttribute('aria-checked') !== beforeChecked
  })
  note('clicking autoboost toggle flips aria-checked', toggleFlipped)

  btn.click()
  const closed = await until(() => slot.hidden === true && btn.getAttribute('aria-pressed') === 'false')
  note('clicking toggleBlocksBtn again hides widgetsSlot', closed)

  note('zero console/runtime errors', errors.length === 0, errors.join('; '))
  const ok = checks.every(c => c.pass)
  return { ok, checks, errors }
})()
`

fs.writeFileSync(probePath, probeSource)

const child = spawnSync(electronBinary(), ['.', '--no-sandbox', '--disable-gpu-sandbox', '--user-data-dir=' + profile], {
  cwd: root,
  stdio: 'ignore',
  timeout: 120000,
  env: guiEnv({ ONECODE_SMOKE: probePath, ONECODE_SMOKE_OUT: out })
})

if (!fs.existsSync(out)) {
  console.error('run-blocks-loadout-ui: no result.json produced', child.error?.message || '')
  settleRun(dir, false)
  process.exit(1)
}

const result = JSON.parse(fs.readFileSync(out, 'utf8'))
for (const c of result.checks || []) {
  console.log((c.pass ? '  ok  ' : 'FAIL ') + c.name + (c.detail ? ' — ' + c.detail : ''))
}
const ok = Boolean(result.ok) && child.status === 0
console.log(JSON.stringify({ ok, checks: (result.checks || []).length, errors: (result.errors || []).length }))
settleRun(dir, ok)
process.exit(ok ? 0 : 1)

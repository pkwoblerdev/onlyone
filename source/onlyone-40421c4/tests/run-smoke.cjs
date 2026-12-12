// Boots the real app and drives the real DOM; Electron GUI stdout is not a verdict on Windows.
const { spawnSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { electronBinary, guiEnv, runDir, settleRun } = require('./app-launch.cjs')

// The contract belongs to the runner, not the renderer under test.
// These checks are platform-independent and have fixed, human-readable IDs.
const contract = require('./fixtures/smoke-required.json')
const required = new Set(contract.ids)
if (!required.size || required.size !== contract.ids.length ||
    contract.ids.some(id => typeof id !== 'string' || !id || id.trim() !== id)) {
  throw new Error('Empty or ambiguous smoke contract')
}

function assessSmoke(result, launch, platform = process.platform) {
  const checks = Array.isArray(result?.checks) ? result.checks : []
  const seen = new Set(), problems = []
  if (!contract.platforms.includes(platform)) problems.push('unsupported platform: ' + platform)
  if (result?.suite !== contract.suite) problems.push('missing or wrong renderer suite')
  const failed = [], skipped = []
  let passed = 0
  for (const [index, check] of checks.entries()) {
    if (!check || typeof check.name !== 'string' || !check.name.trim() ||
        typeof check.pass !== 'boolean' || (check.skipped !== undefined && typeof check.skipped !== 'boolean')) {
      problems.push('invalid check at index ' + index)
      continue
    }
    const id = check.id
    if (!required.has(id) || id !== check.name) problems.push('unknown or mismatched ID at index ' + index)
    else if (seen.has(id)) problems.push('duplicate: ' + id)
    else {
      seen.add(id)
      if (check.pass && !check.skipped) passed++
    }
    if (check.skipped) skipped.push(check)
    else if (!check.pass) failed.push(check)
  }
  const missing = contract.ids.filter(id => !seen.has(id))
  if (missing.length) problems.push('missing ' + missing.length + ': ' + missing.slice(0, 8).join('; '))
  return {
    green: launch?.status === 0 && !launch.error && !launch.signal &&
      result?.ok === true && !failed.length && !skipped.length && !problems.length,
    failed, skipped, problems, total: checks.length, passed
  }
}

function main() {
  const electron = electronBinary()
  const root = join(__dirname, '..')
  const outDir = runDir('onecode-smoke')
  const out = join(outDir, 'result.json')
  // Never run smoke against an installed app's real profile.
  const profile = runDir('onecode-profile')
  // The host can block the Chromium GPU sandbox helper. Fixtures are local and the packaged app is unmodified.
  const launch = spawnSync(electron, ['.', '--no-sandbox', '--disable-gpu-sandbox', '--user-data-dir=' + profile], {
    cwd: root,
    stdio: 'ignore',
    timeout: 120000,
    env: guiEnv({
      ONECODE_SMOKE: join(__dirname, 'smoke-renderer.js'),
      ONECODE_SMOKE_OUT: out,
      ONECODE_VERSIONS: '0',
      ONECODE_SMOKE_FIXTURE: join(__dirname, 'smoke-fixture.json'),
      ONECODE_TEST_PICK_FOLDER: outDir
    })
  })

  let result
  try { result = JSON.parse(readFileSync(out, 'utf8')) } catch (error) {
    console.error('SMOKE REPORT MISSING OR INVALID: ' + error.message)
  }
  if (launch.error || launch.status !== 0 || launch.signal) {
    console.error('ELECTRON EXIT FAILURE: ' + (launch.error?.message || launch.signal || launch.status))
  }
  const { green, failed, skipped, total, problems, passed } = assessSmoke(result, launch)
  for (const problem of problems) console.error('INVALID SMOKE: ' + problem)
  if (total === 0) console.error('SMOKE REPORT DOES NOT CONTAIN VALID CHECKS')
  const detail = c => c.name + (c.detail ? ' - ' + c.detail : '')
  if (total && process.env.ONECODE_SMOKE_VERBOSE) {
    for (const c of result.checks.filter(c => typeof c?.name === 'string')) console.log((c.skipped ? 'SKIPPED' : c.pass ? 'PASS' : 'FAIL') + ': ' + detail(c))
  }
  for (const c of failed) console.error('FAIL: ' + detail(c))
  for (const c of skipped) console.error('SKIPPED: ' + detail(c))
  console.log(`GUI SMOKE ${green ? 'PASS' : 'FAIL'}: ${passed}/${total} pass, ${failed.length} failed, ${skipped.length} skipped`)
  settleRun(outDir, green)
  settleRun(profile, green)
  return green ? 0 : 1
}

if (require.main === module) process.exitCode = main()
module.exports = { assessSmoke }

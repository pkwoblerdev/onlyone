'use strict'
// §3.1.1: Изоляция own_* (custom tools / tool-runner.cjs) в поставляемой Windows-конфигурации.
// Проверяет:
// 1. Штатную работу own_* в пределах разрешённых корней (включая file:// URL и Job Object).
// 2. Границы ФС (../, junction, require/ESM import через junction, file:// URL наружу),
//    process._linkedBinding, окружение (без USERPROFILE/USERNAME/секретов), сеть и подпроцессы.
// 3. Поставляемую конфигурацию (electron-builder.config.cjs, onlyone-sandbox.exe, win-job.cjs,
//    win-appcontainer.cjs, проводку win-job.cjs в main.js runCustomTool и fail-closed).

const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const electron = require('electron')
const { runDir, settleRun } = require('./app-launch.cjs')
const { readFramedResult } = require('../src/main/tool-protocol.cjs')
const winJob = require('../tools/sandbox/win-job.cjs')
const { verifyRustFreshness } = require('../scripts/verify-rust-binaries.cjs')

const root = path.join(__dirname, '..')
const runner = path.join(root, 'src', 'main', 'tool-runner.cjs')

let total = 0
let failed = 0
function check(name, fn) {
  total++
  try {
    fn()
    console.log(`ok     ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL   [${name}]: ${error.message}`)
  }
}

async function asyncCheck(name, fn) {
  total++
  try {
    await fn()
    console.log(`ok     ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL   [${name}]: ${error.message}`)
  }
}

const base = runDir('onecode-own-sandbox-win')
const workspace = path.join(base, 'workspace')
const outside = path.join(base, 'outside')
const toolsTemp = path.join(base, 'onlyone-tools')
fs.mkdirSync(workspace, { recursive: true })
fs.mkdirSync(outside, { recursive: true })
fs.mkdirSync(toolsTemp, { recursive: true })

fs.writeFileSync(path.join(workspace, 'inside.txt'), 'allowed-data', 'utf8')
fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-secret', 'utf8')
fs.writeFileSync(
  path.join(outside, 'evil.cjs'),
  'module.exports = { leaked: "cjs-from-outside" }\n',
  'utf8'
)
fs.writeFileSync(
  path.join(outside, 'evil.mjs'),
  'export const leaked = "mjs-from-outside"\n',
  'utf8'
)

const portal = path.join(workspace, 'portal')
const madeLink = process.platform === 'win32'
  ? spawnSync('cmd', ['/c', 'mklink', '/J', portal, outside], { windowsHide: true, stdio: 'ignore' }).status === 0
  : (() => { try { fs.symlinkSync(outside, portal, 'dir'); return true } catch { return false } })()

const boundaryToken = Buffer.from(JSON.stringify([workspace, toolsTemp]), 'utf8').toString('base64')

function writeTool(name, code) {
  const file = path.join(workspace, name)
  fs.writeFileSync(file, `module.exports = async (args) => {\n${code}\n}\n`, 'utf8')
  return file
}

function runInJob(file, { input = {}, withPermission = true, maxMemoryBytes = 512 * 1024 * 1024, maxProcesses = 1 } = {}) {
  return new Promise((resolve) => {
    const readable = [runner, root, workspace, toolsTemp, file]
    const writable = [workspace, toolsTemp]
    const permArgs = withPermission
      ? [
          '--permission',
          ...readable.map(d => `--allow-fs-read=${d}`),
          ...readable.map(d => `--allow-fs-read=${path.join(d, '*')}`),
          ...writable.map(d => `--allow-fs-write=${path.join(d, '*')}`)
        ]
      : []

    const child = winJob.spawn({
      cmd: electron,
      args: [...permArgs, runner, file, boundaryToken],
      cwd: workspace,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        PATH: process.env.PATH || '',
        SystemRoot: process.env.SystemRoot || 'C:\\Windows',
        TEMP: toolsTemp,
        TMP: toolsTemp
      },
      maxMemoryBytes,
      maxProcesses
    })

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', chunk => { stdout += String(chunk) })
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', err => resolve({ ok: false, error: err.message, stdout, stderr, code: -1 }))
    child.once('exit', code => {
      const parsed = readFramedResult(stdout)
      if (!parsed) {
        resolve({ ok: false, error: `no framed result (exit ${code}): ${(stderr || stdout).slice(0, 300)}`, stdout, stderr, code })
      } else {
        resolve({ ...parsed, code })
      }
    })
    child.stdin.end(JSON.stringify(input))
  })
}

async function main() {
  // 1. Штатный own_* инструмент в Job Object + ELECTRON_RUN_AS_NODE=1 + --permission
  const normalTool = writeTool('normal.cjs', `
    const fs = require('node:fs')
    const os = require('node:os')
    const path = require('node:path')
    const { pathToFileURL } = require('node:url')
    const data = fs.readFileSync('inside.txt', 'utf8')
    const viaUrl = fs.readFileSync(pathToFileURL(path.join(process.cwd(), 'inside.txt')), 'utf8')
    const tmpFile = path.join(os.tmpdir(), 'tmp-check.txt')
    fs.writeFileSync(tmpFile, 'ok-tmp', 'utf8')
    const tmpRead = fs.readFileSync(tmpFile, 'utf8')
    return { data, viaUrl, tmpRead, tmpdir: os.tmpdir(), envKeys: Object.keys(process.env).sort() }
  `)
  const normalRes = await runInJob(normalTool)

  check('штатный own_* инструмент работает в Job Object с разрешёнными корнями и file:// URL', () => {
    assert.equal(normalRes.ok, true, JSON.stringify(normalRes))
    assert.equal(normalRes.code, 0)
    assert.equal(normalRes.result.data, 'allowed-data')
    assert.equal(normalRes.result.viaUrl, 'allowed-data')
    assert.equal(normalRes.result.tmpRead, 'ok-tmp')
    assert.equal(path.resolve(normalRes.result.tmpdir), path.resolve(toolsTemp))
  })

  check('переменные окружения own_* очищены от USERPROFILE/USERNAME/APPDATA', () => {
    assert.equal(normalRes.ok, true)
    for (const forbidden of ['USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
      assert.equal(normalRes.result.envKeys.includes(forbidden), false, `утекла переменная ${forbidden}`)
    }
  })

  // 2. Защитные проверки: junction require/ESM import, file:// URL наружу, _linkedBinding, сеть, подпроцессы
  const outsideUrl = pathToFileURL(path.join(outside, 'secret.txt')).href
  const outsideMjsUrl = pathToFileURL(path.join(outside, 'evil.mjs')).href
  const escapeTool = writeTool('escape.cjs', `
    const fs = require('node:fs')
    const out = {}
    const attempt = async (key, fn) => {
      try { out[key] = await fn() } catch (e) { out[key] = 'DENIED:' + (e.code || e.message) }
    }
    await attempt('urlOutside', () => fs.readFileSync(new URL(${JSON.stringify(outsideUrl)}), 'utf8'))
    await attempt('requirePortal', () => require('./portal/evil.cjs').leaked)
    await attempt('importPortal', async () => (await import('./portal/evil.mjs')).leaked)
    await attempt('importOutsideUrl', async () => (await import(${JSON.stringify(outsideMjsUrl)})).leaked)
    await attempt('linkedBinding', () => process._linkedBinding('fs'))
    await attempt('netRequire', () => require('node:net'))
    await attempt('netImport', () => import('node:net'))
    await attempt('childRequire', () => require('node:child_process'))
    await attempt('fetchGlobal', () => typeof fetch)
    await attempt('wsGlobal', () => typeof WebSocket)
    return out
  `)

  const escapeRes = await runInJob(escapeTool, { withPermission: true })
  check('file:// URL наружу блокируется границей', () => {
    assert.equal(escapeRes.ok, true, JSON.stringify(escapeRes))
    assert.match(String(escapeRes.result.urlOutside), /^DENIED:ERR_ACCESS_DENIED/)
  })
  check('require() через junction наружу блокируется границей', () => {
    if (!madeLink) return
    assert.match(String(escapeRes.result.requirePortal), /^DENIED:ERR_ACCESS_DENIED/)
  })
  check('ESM import() через junction наружу блокируется границей', () => {
    if (!madeLink) return
    assert.match(String(escapeRes.result.importPortal), /^DENIED:ERR_ACCESS_DENIED/)
  })
  check('ESM import() по file:// URL наружу блокируется границей', () => {
    assert.match(String(escapeRes.result.importOutsideUrl), /^DENIED:ERR_ACCESS_DENIED/)
  })
  check('process._linkedBinding заблокирован границей', () => {
    assert.match(String(escapeRes.result.linkedBinding), /^DENIED:ERR_ACCESS_DENIED/)
  })
  check('сеть (require/import/fetch/WebSocket) заблокирована', () => {
    assert.match(String(escapeRes.result.netRequire), /^DENIED:ERR_ACCESS_DENIED/)
    assert.match(String(escapeRes.result.netImport), /^DENIED:ERR_ACCESS_DENIED/)
    assert.equal(escapeRes.result.fetchGlobal, 'undefined')
    assert.equal(escapeRes.result.wsGlobal, 'undefined')
  })
  check('дочерние процессы (child_process) заблокированы', () => {
    assert.match(String(escapeRes.result.childRequire), /^DENIED:ERR_ACCESS_DENIED/)
  })

  // Контроль без --permission: граница require/ESM/FS всё равно держится
  const escapeNoPerm = await runInJob(escapeTool, { withPermission: false })
  check('без --permission require/ESM import наружу и через junction всё равно блокируются', () => {
    assert.equal(escapeNoPerm.ok, true, JSON.stringify(escapeNoPerm))
    assert.match(String(escapeNoPerm.result.importOutsideUrl), /^DENIED:ERR_ACCESS_DENIED/)
    if (madeLink) {
      assert.match(String(escapeNoPerm.result.requirePortal), /^DENIED:ERR_ACCESS_DENIED/)
      assert.match(String(escapeNoPerm.result.importPortal), /^DENIED:ERR_ACCESS_DENIED/)
    }
  })

  // 3. Проверка Job Object лимита памяти на ELECTRON_RUN_AS_NODE=1
  const oomTool = writeTool('oom.cjs', `
    const arr = []
    while (true) arr.push(Buffer.alloc(4 * 1024 * 1024, 1))
  `)
  const oomRes = await runInJob(oomTool, { maxMemoryBytes: 128 * 1024 * 1024 })
  check('Job Object останавливает инструмент при превышении лимита памяти', () => {
    assert.notEqual(oomRes.code, 0, 'OOM-процесс не должен завершиться с кодом 0')
    assert.equal(oomRes.ok, false)
  })

  // 4. Проверка поставляемой Windows-конфигурации и fail-closed в main.js
  check('electron-builder.config.cjs содержит tool-runner, sandbox и строгие electronFuses', () => {
    const cfg = require('../electron-builder.config.cjs')
    assert.ok(cfg.files.includes('src/main/**/*'))
    assert.ok(cfg.files.includes('tools/sandbox/**/*'))
    assert.ok(
      cfg.extraResources.some(r => r.to === 'bin' && Array.isArray(r.filter) && r.filter.includes('onlyone-sandbox.exe')),
      'onlyone-sandbox.exe отсутствует в extraResources'
    )
    assert.equal(cfg.electronFuses.runAsNode, true)
    assert.equal(cfg.electronFuses.enableNodeOptionsEnvironmentVariable, false)
    assert.equal(cfg.electronFuses.enableNodeCliInspectArguments, false)
    assert.equal(cfg.electronFuses.onlyLoadAppFromAsar, true)
    assert.equal(cfg.electronFuses.enableEmbeddedAsarIntegrityValidation, true)
  })

  check('win-job.cjs и win-appcontainer.cjs поддерживают packaged bin и fail-closed вне Windows', () => {
    const exePath = path.join(root, 'tools', 'rust', 'onlyone-sandbox', 'target', 'release', 'onlyone-sandbox.exe')
    if (fs.existsSync(exePath)) {
      // Local development exercises the original freshness contract. Release hashes are tested in test-verify-rust-binaries.
      const errs = verifyRustFreshness(root)
      assert.deepEqual(errs, [])
    }
    const winJobSrc = fs.readFileSync(path.join(root, 'tools', 'sandbox', 'win-job.cjs'), 'utf8')
    const winAcSrc = fs.readFileSync(path.join(root, 'tools', 'sandbox', 'win-appcontainer.cjs'), 'utf8')
    assert.match(winJobSrc, /process\.resourcesPath.*onlyone-sandbox\.exe/)
    assert.match(winAcSrc, /process\.resourcesPath.*onlyone-sandbox\.exe/)

    const probeScript = [
      `const winJob = require(${JSON.stringify(path.join(root, 'tools', 'sandbox', 'win-job.cjs'))})`,
      `const winAc = require(${JSON.stringify(path.join(root, 'tools', 'sandbox', 'win-appcontainer.cjs'))})`,
      'const out = {}',
      'try { winJob.spawn({ cmd: process.execPath }) } catch (e) { out.job = e.code }',
      'out.ac = winAc.available()',
      'console.log(JSON.stringify(out))'
    ].join('\n')
    const res = spawnSync(process.execPath, ['-e', probeScript], {
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test', ONLYONE_SANDBOX_PLATFORM: 'linux' }
    })
    const parsed = JSON.parse(String(res.stdout || '').trim().split('\n').pop() || '{}')
    assert.equal(parsed.job, 'SANDBOX_UNAVAILABLE')
    assert.equal(parsed.ac.available, false)
  })

  check('custom-tools-runtime.js runCustomTool использует win-job.cjs на Windows и изолирует TEMP в onlyone-tools', () => {
    const customToolsJs = fs.readFileSync(path.join(root, 'src', 'main', 'custom-tools-runtime.js'), 'utf8')
    const start = customToolsJs.indexOf('async function runCustomTool(')
    const end = customToolsJs.indexOf('return {\n    customToolsRoot', start)
    assert.ok(start > 0 && end > start, 'функция runCustomTool не найдена')
    const fnBody = customToolsJs.slice(start, end)
    assert.match(fnBody, /win-job\.cjs/, 'runCustomTool не использует win-job.cjs')
    assert.match(fnBody, /TEMP:\s*temp/, 'TEMP должен указывать на onlyone-tools')
    assert.match(fnBody, /TMP:\s*temp/, 'TMP должен указывать на onlyone-tools')
    assert.match(fnBody, /\[\.\.\.permission,\s*runner,\s*file,\s*boundaryToken\]/)
  })

  console.log(JSON.stringify({ ok: failed === 0, checks: total, failed }))
  settleRun(base, failed === 0)
  process.exitCode = failed ? 1 : 0
}

main().catch(err => {
  console.error(err)
  process.exitCode = 1
})

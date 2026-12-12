'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const asar = require('@electron/asar')
const afterPack = require('../scripts/verify-packaged-runtime-dependencies.cjs')
const { verifyArchive } = afterPack

async function main () {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-package-check-'))
  try {
    const source = path.join(temp, 'app')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ version: '1.0.0' }))
    const missing = path.join(temp, 'missing.asar')
    await asar.createPackage(source, missing)
    assert.throws(() => verifyArchive(missing), /missing runtime file: tools\/plugin\/install\.cjs/)
    const plugin = path.join(source, 'tools', 'plugin')
    fs.mkdirSync(plugin, { recursive: true })
    for (const name of ['install', 'manifest', 'trust']) fs.writeFileSync(path.join(plugin, name + '.cjs'), '')
    for (const name of ['manifest', 'trust']) {
      const file = path.join(plugin, name + '.cjs')
      fs.unlinkSync(file)
      const incomplete = path.join(temp, 'missing-' + name + '.asar')
      await asar.createPackage(source, incomplete)
      assert.throws(() => verifyArchive(incomplete), new RegExp('missing runtime file: tools/plugin/' + name + '[.]cjs'))
      fs.writeFileSync(file, '')
    }
    const complete = path.join(temp, 'complete.asar')
    await asar.createPackage(source, complete)
    assert.equal(verifyArchive(complete).version, '1.0.0')
    console.log('PASS: archive verification rejects missing local runtime and accepts complete package')

    // Run the real afterPack hook against a synthetic package. Independent
    // constants represent trusted CI output, not hashes learned from the files.
    const appOutDir = path.join(temp, 'packaged')
    const resources = path.join(appOutDir, 'resources')
    const helpers = path.join(resources, 'bin')
    fs.mkdirSync(helpers, { recursive: true })
    fs.copyFileSync(complete, path.join(resources, 'app.asar'))
    const sha = data => require('node:crypto').createHash('sha256').update(data).digest('hex')
    const original = process.env
    try {
      process.env = { ...original, ONLYONE_FS_SHA256: sha('fs'), ONLYONE_SANDBOX_SHA256: sha('sandbox') }
      fs.writeFileSync(path.join(helpers, 'onlyone-sandbox.exe'), 'sandbox')
      fs.writeFileSync(path.join(resources, 'onlyone-fs.exe'), 'fs') // not a fallback
      await assert.rejects(afterPack({ appOutDir }), /bin[\\/]onlyone-fs[.]exe/)
      const fsExe = path.join(helpers, 'onlyone-fs.exe')
      fs.writeFileSync(fsExe, 'different')
      await assert.rejects(afterPack({ appOutDir }), /SHA-256/)
      fs.writeFileSync(fsExe, 'fs')
      delete process.env.ONLYONE_SANDBOX_SHA256
      await assert.rejects(afterPack({ appOutDir }), /ONLYONE_SANDBOX_SHA256/)
      assert.equal(fs.existsSync(path.join(resources, 'cli', 'version.json')), false)
      process.env.ONLYONE_SANDBOX_SHA256 = sha('sandbox')
      await afterPack({ appOutDir })
      assert.equal(JSON.parse(fs.readFileSync(path.join(resources, 'cli', 'version.json'))).version, '1.0.0')
      console.log('PASS: afterPack verifies both helper hashes in resources/bin before writing package metadata')
    } finally { process.env = original }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })

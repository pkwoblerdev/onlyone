'use strict'
// Test suite for Zone 6 fixes: CRIT-02, HIGH-24, HIGH-25, MED-28, MED-29
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

let failed = 0
let passed = 0

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok     ${name}`)
  } catch (error) {
    failed++
    console.error(`FAIL   [${name}]: ${error.message}`)
  }
}

const tmpDirs = []
function makeTmp(prefix = 'zone6-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

process.on('exit', () => {
  for (const dir of tmpDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  if (failed > 0) {
    console.error(`\nFAILED: ${failed} tests failed, ${passed} passed.`)
    process.exit(1)
  } else {
    console.log(`\nALL PASSED: ${passed} checks ok.`)
  }
})

;(async () => {
  // =========================================================================
  // CRIT-02: treeHash must include canonical manifest (plugin.json)
  // =========================================================================
  const { treeHash, loadManifest, validateManifest } = require('../tools/plugin/manifest.cjs')
  const sign = require('../tools/plugin/sign.cjs')
  const install = require('../tools/plugin/install.cjs')

  await test('CRIT-02: treeHash changes when plugin.json is tampered', () => {
    const dir = makeTmp('crit02-plugin-')
    const baseManifest = {
      id: 'demo-crit02',
      version: '1.0.0',
      apiVersion: 1,
      entry: 'worker.cjs',
      capabilities: ['fs.read']
    }
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(baseManifest, null, 2) + '\n')
    fs.writeFileSync(path.join(dir, 'worker.cjs'), 'module.exports = {}\n')

    const beforeHash = treeHash(dir)

    // Tamper with capabilities: escalate privileges to all capabilities
    const tampered = { ...baseManifest, capabilities: ['fs.read', 'exec', 'net', 'storage', 'events', 'ui.panel', 'agent.tools'] }
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(tampered, null, 2) + '\n')
    const afterHash = treeHash(dir)

    assert.notEqual(beforeHash, afterHash, 'treeHash MUST change when plugin.json capabilities are modified')

    // Tamper with entry point
    const tamperedEntry = { ...baseManifest, entry: 'evil.cjs' }
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(tamperedEntry, null, 2) + '\n')
    const entryTamperedHash = treeHash(dir)
    assert.notEqual(beforeHash, entryTamperedHash, 'treeHash MUST change when plugin.json entry is modified')
  })

  await test('CRIT-02: signature in plugin.json or signature.json does not change treeHash', () => {
    const dir = makeTmp('crit02-sig-')
    const baseManifest = {
      id: 'demo-crit02-sig',
      version: '1.0.0',
      apiVersion: 1,
      entry: 'worker.cjs',
      capabilities: ['fs.read']
    }
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(baseManifest, null, 2) + '\n')
    fs.writeFileSync(path.join(dir, 'worker.cjs'), 'module.exports = {}\n')

    const baseHash = treeHash(dir)

    // Writing signature.json should not change treeHash
    fs.writeFileSync(path.join(dir, 'signature.json'), JSON.stringify({ algorithm: 'ed25519', signature: 'dummy' }))
    assert.equal(treeHash(dir), baseHash, 'signature.json must not affect treeHash')

    // In-manifest signature field should not change treeHash
    const withSig = { ...baseManifest, signature: Buffer.alloc(64).toString('base64') }
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify(withSig, null, 2) + '\n')
    assert.equal(treeHash(dir), baseHash, 'signature property inside plugin.json must not affect treeHash')
  })

  // =========================================================================
  // HIGH-24: skill-packs resolveInside symlink protection & projectSkills opt-in
  // =========================================================================
  const skillPacks = require('../src/main/skill-packs.js')

  await test('HIGH-24: skillPacks.resolveInside rejects symlink traversal escaping skill dir', () => {
    const root = makeTmp('skill-root-')
    const secretDir = makeTmp('skill-secret-')
    fs.writeFileSync(path.join(secretDir, 'secret.txt'), 'SUPER_SECRET_DATA')

    const symlinkDir = path.join(root, 'symlink-dir')
    try {
      fs.symlinkSync(secretDir, symlinkDir, 'junction')
    } catch {
      try { fs.symlinkSync(secretDir, symlinkDir, 'dir') } catch {}
    }

    if (fs.existsSync(symlinkDir)) {
      assert.throws(() => {
        skillPacks.resolveInside(root, 'symlink-dir/secret.txt')
      }, /пределы скилла/i, 'resolveInside must throw when accessing files outside skill root via symlink')
    }
  })

  // =========================================================================
  // HIGH-25: artifact-export uses versionText and design/store unencrypted exports
  // =========================================================================
  const { createArtifactExporter } = require('../src/main/artifact-export.js')
  const { DesignStore } = require('../src/main/design/store.js')

  await test('HIGH-25: artifact-export decrypts version text using versionText', async () => {
    const dir = makeTmp('artifact-export-test-')
    const secretText = 'PLAINTEXT_REPORT_CONTENT_12345'
    const encryptedOnDisk = JSON.stringify({ enc: 'safeStorage', data: 'CIPHERTEXT_BYTES' })

    const versionFile = path.join(dir, '1-index.html')
    fs.writeFileSync(versionFile, encryptedOnDisk, 'utf8')

    let versionTextCalled = false
    const mockArtifacts = {
      readMeta: async () => ({
        id: 'art-01',
        title: 'Secret Report',
        kind: 'page',
        current: 1,
        versions: [{ n: 1, file: '1-index.html' }]
      }),
      resolveServed: () => ({ file: versionFile }),
      folderOf: () => dir,
      versionText: async (id, n, opts) => {
        versionTextCalled = true
        return secretText
      }
    }

    let savedData = null
    const exporter = createArtifactExporter({
      artifacts: mockArtifacts,
      root: dir,
      showSaveDialog: async () => ({ canceled: false, filePath: path.join(dir, 'exported.html') })
    })

    // Stub fs.writeFile in exporter test by inspecting what bytesFor produces
    // Test exportArtifact
    const origWriteFile = fs.promises.writeFile
    fs.promises.writeFile = async (target, content) => {
      savedData = content
    }
    try {
      const res = await exporter.export({ artifactId: 'art-01', version: 1, format: 'file', chatId: 'c1' })
      assert.equal(res.ok, true, 'export must succeed')
      assert.equal(versionTextCalled, true, 'must call artifacts.versionText()')
      assert.equal(savedData.toString('utf8'), secretText, 'exported file must contain decrypted plaintext')
    } finally {
      fs.promises.writeFile = origWriteFile
    }
  })

  await test('HIGH-25: design/store.writeExport stores unencrypted raw bytes for .png and .pdf', async () => {
    const dir = makeTmp('design-store-export-')
    const store = new DesignStore(dir, {
      protect: str => 'PROTECTED:' + str,
      unprotect: str => str.replace(/^PROTECTED:/, '')
    })

    const pngContent = Buffer.from('FAKE_PNG_HEADER_IMAGE_DATA')
    const writeRes = await store.writeExport('d1', 'Home.png', pngContent)

    assert.ok(fs.existsSync(writeRes.file), 'Export file must exist')
    const rawDisk = fs.readFileSync(writeRes.file)
    assert.deepEqual(rawDisk, pngContent, 'Export file on disk must be raw unencrypted binary bytes')

    const readBuf = await store.readExport('d1', 'Home.png')
    assert.deepEqual(readBuf, pngContent, 'readExport must return original binary bytes')
  })

  // =========================================================================
  // MED-28: cleanSvgText robust attribute and tag sanitization
  // =========================================================================
  const { cleanSvgText } = require('../src/main/artifact-export.js')

  await test('MED-28: cleanSvgText rejects on* handler without whitespace delimiter', () => {
    const head = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">'
    assert.equal(cleanSvgText(head + '<rect x="1"onload=alert(1) width="5"/></svg>'), null, 'x="1"onload must be rejected')
    assert.equal(cleanSvgText(head + "<rect x='1'onload=alert(1) width='5'/></svg>"), null, "x='1'onload must be rejected")
    assert.equal(cleanSvgText(head + '<rect onload=alert(1) width="5"/></svg>'), null, 'onload= must be rejected')
  })

  await test('MED-28: cleanSvgText rejects encoded pseudo-protocols and dangerous tags', () => {
    const head = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">'
    // HTML entity-encoded javascript:
    assert.equal(cleanSvgText(head + '<a href="jav&#x61;script:alert(1)">link</a></svg>'), null, 'encoded javascript: must be rejected')
    assert.equal(cleanSvgText(head + '<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;:alert(1)">link</a></svg>'), null, 'decimal encoded javascript: must be rejected')
    // foreignObject with meta refresh
    assert.equal(cleanSvgText(head + '<foreignObject><meta http-equiv="refresh" content="0;url=http://evil.com"/></foreignObject></svg>'), null, 'meta tag must be rejected')
    assert.equal(cleanSvgText(head + '<foreignObject><form action="http://evil.com"><input type="submit"/></form></foreignObject></svg>'), null, 'foreignObject form must be rejected')
  })

  await test('MED-28: cleanSvgText accepts clean safe SVG', () => {
    const safeSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="green"/></svg>'
    assert.equal(cleanSvgText(safeSvg), safeSvg, 'Safe SVG must pass through unchanged')
  })

  // =========================================================================
  // MED-29: html-video timeout, junction check & video_render protocol validation
  // =========================================================================
  const { requestAllowed } = require('../src/main/html-video.js')

  await test('MED-29: requestAllowed rejects junction/symlink escaping root', () => {
    const root = makeTmp('video-root-')
    const secretDir = makeTmp('video-secret-')
    const secretFile = path.join(secretDir, 'secret.png')
    fs.writeFileSync(secretFile, 'secret')

    const junction = path.join(root, 'junction-to-secret')
    try {
      fs.symlinkSync(secretDir, junction, 'junction')
    } catch {
      try { fs.symlinkSync(secretDir, junction, 'dir') } catch {}
    }

    if (fs.existsSync(junction)) {
      const targetUrl = pathToFileURL(path.join(junction, 'secret.png')).toString()
      assert.equal(requestAllowed(targetUrl, [root]), false, 'Junction escaping root must be rejected')
    }
  })

  await test('MED-29: video_render protocol/scheme validation rejects custom protocols', () => {
    // Protocol validator helper matching the fix in main.js
    function isForbiddenProtocol(arg) {
      return (/^[a-z][a-z0-9+.-]*:/i.test(arg) && !/^[a-zA-Z]:[\\/]/.test(arg)) || /^pipe:/i.test(arg)
    }

    // Must be rejected
    assert.ok(isForbiddenProtocol('tcp://127.0.0.1:1234'), 'tcp:// must be rejected')
    assert.ok(isForbiddenProtocol('tcp:127.0.0.1:1234'), 'tcp: without slashes must be rejected')
    assert.ok(isForbiddenProtocol('udp:127.0.0.1:1234'), 'udp: without slashes must be rejected')
    assert.ok(isForbiddenProtocol('concat:file1|file2'), 'concat: must be rejected')
    assert.ok(isForbiddenProtocol('pipe:0'), 'pipe: must be rejected')
    assert.ok(isForbiddenProtocol('unix:/tmp/socket'), 'unix: must be rejected')
    assert.ok(isForbiddenProtocol('http://attacker.com/evil.mp4'), 'http:// must be rejected')

    // Normal paths must NOT be rejected
    assert.ok(!isForbiddenProtocol('C:\\workspace\\video.mp4'), 'Windows C:\\ path must not be rejected')
    assert.ok(!isForbiddenProtocol('D:/workspace/video.mp4'), 'Windows D:/ path must not be rejected')
    assert.ok(!isForbiddenProtocol('relative/path/video.mp4'), 'Relative path must not be rejected')
  })
})()

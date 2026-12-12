'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { CRATES, verifyRustBinaries } = require('../scripts/verify-rust-binaries.cjs')
const { scripts } = require('../package.json')

const sha = data => require('node:crypto').createHash('sha256').update(data).digest('hex')
const trusted = {
  ONLYONE_FS_SHA256: sha('fixture:onlyone-fs'),
  ONLYONE_SANDBOX_SHA256: sha('fixture:onlyone-sandbox')
}

const before = new Date('2025-01-01T10:00:00Z')
const built = new Date('2025-01-01T11:00:00Z')
const after = new Date('2025-01-01T12:00:00Z')
const fixturePrefix = path.join(os.tmpdir(), 'onlyone-rust-freshness-')

function put(file, stamp = before, contents = 'fixture') {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, contents)
  fs.utimesSync(file, stamp, stamp)
}

function fixture(fn) {
  const root = fs.mkdtempSync(fixturePrefix)
  try {
    const crates = CRATES.map(({ name, exe }) => {
      const dir = path.join(root, 'tools', 'rust', name)
      const binary = path.join(dir, 'target', 'release', exe)
      put(path.join(dir, 'Cargo.toml'))
      put(path.join(dir, 'Cargo.lock'))
      put(path.join(dir, 'src', 'main.rs'))
      put(binary, built, 'fixture:' + name)
      return { dir, binary }
    })
    fn(root, crates)
  } finally {
    if (path.dirname(root) !== path.dirname(fixturePrefix) || !root.startsWith(fixturePrefix)) {
      throw new Error('unexpected fixture directory')
    }
    fs.rmSync(root, { force: true, recursive: true })
  }
}

const cases = {
  'unchanged mtime cannot mask changed helper bytes': () => fixture((root, [{ binary }]) => {
    put(binary, built, 'fixture:other-binary')
    const errors = verifyRustBinaries(root, trusted)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /SHA-256/)
    assert(errors[0].includes(path.relative(root, binary)))
  }),
  'missing, malformed or swapped trusted digests stop packaging': () => fixture(root => {
    assert.equal(verifyRustBinaries(root, {}).length, 2)
    for (const digest of ['invalid', 'f'.repeat(63), 'f'.repeat(65), trusted.ONLYONE_SANDBOX_SHA256]) {
      const errors = verifyRustBinaries(root, { ...trusted, ONLYONE_FS_SHA256: digest })
      assert.equal(errors.length, 1)
      assert.match(errors[0], /onlyone-fs[.]exe/)
    }
  }),
  'existing inputs older than both helper binaries are accepted': () => fixture(root => {
    assert.deepEqual(verifyRustBinaries(root, trusted), [])
  }),
  'newer Cargo.lock requires a locked rebuild of only the affected crate': () => fixture((root, [{ dir, binary }]) => {
    put(path.join(dir, 'Cargo.lock'), after)
    const errors = verifyRustBinaries(root, trusted)
    assert.equal(errors.length, 1)
    assert(errors[0].includes(path.relative(root, binary)))
    assert(errors[0].includes('Cargo.lock'))
    assert(errors[0].includes('cargo build --release --locked'))
  }),
  'missing Cargo.lock is not considered a fresh locked build': () => fixture((root, [{ dir }]) => {
    fs.unlinkSync(path.join(dir, 'Cargo.lock'))
    const errors = verifyRustBinaries(root, trusted)
    assert.equal(errors.length, 1)
    assert(errors[0].includes('Cargo.lock'))
  }),
  'missing helper executable is not accepted': () => fixture((root, [{ binary }]) => {
    fs.unlinkSync(binary)
    const errors = verifyRustBinaries(root, trusted)
    assert.equal(errors.length, 1)
    assert(errors[0].includes(path.relative(root, binary)))
  }),
  'newer build.rs or nested Rust source invalidates the affected binary': () => fixture((root, [first, second]) => {
    put(path.join(first.dir, 'build.rs'), after)
    put(path.join(second.dir, 'src', 'inner', 'mod.rs'), after)
    const errors = verifyRustBinaries(root, trusted)
    assert.equal(errors.length, 2)
    assert(errors.some(error => error.includes('build.rs')))
    assert(errors.some(error => error.includes('mod.rs')))
  }),
  'newer repository cargo config and toolchain apply to both crates': () => fixture((root) => {
    put(path.join(root, '.cargo', 'config.toml'), after)
    let errors = verifyRustBinaries(root, trusted)
    assert.equal(errors.length, 2)
    assert(errors.every(error => error.includes('config.toml')))
    fs.unlinkSync(path.join(root, '.cargo', 'config.toml'))
    put(path.join(root, 'rust-toolchain.toml'), after)
    errors = verifyRustBinaries(root, trusted)
    assert.equal(errors.length, 2)
    assert(errors.every(error => error.includes('rust-toolchain.toml')))
  }),
  'unrelated docs and generated target files do not invalidate a binary': () => fixture((root, [{ dir }]) => {
    put(path.join(dir, 'README.md'), after)
    put(path.join(dir, 'target', 'generated.rs'), after)
    assert.deepEqual(verifyRustBinaries(root, trusted), [])
  }),
  'direct npm packaging stops on the helper check before invoking electron-builder': () => {
    for (const name of ['build', 'build:win', 'build:portable']) {
      const [gate, builder] = scripts[name].split(/\s*&&\s*/)
      assert.equal(gate, 'node scripts/verify-rust-binaries.cjs', name)
      assert.match(builder, /^electron-builder\s/, name)
    }
  }
}

const failed = []
for (const [name, run] of Object.entries(cases)) {
  try {
    run()
    console.log('ok', name)
  } catch (error) {
    failed.push(name)
    console.error('FAIL', name, error.message)
  }
}
process.exitCode = failed.length ? 1 : 0

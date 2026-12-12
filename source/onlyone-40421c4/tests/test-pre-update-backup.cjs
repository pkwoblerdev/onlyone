'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const preUpdateBackup = require('../src/main/pre-update-backup.cjs')
const bulkStore = require('../src/main/bulk-store.js')

const encode = json => ({ enc: 'plain', data: Buffer.from(json, 'utf8').toString('base64') })
const decode = envelope => JSON.parse(Buffer.from(envelope.data, 'base64').toString('utf8'))
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-pre-backup-'))

let checks = 0
const failures = []

function check(name, fn) {
  try {
    fn()
    checks++
    console.log('ok', name)
  } catch (error) {
    failures.push(name)
    console.error('FAIL', name, '-', error.stack || error.message)
  }
}

check('creates atomic backup-pre-update-<ts> with manifest and verifies integrity', () => {
  const dir = tmp()
  try {
    fs.writeFileSync(path.join(dir, '1code-settings.json'), '{"theme":"dark","apiKey":"secret-value-123"}', 'utf8')
    fs.mkdirSync(path.join(dir, 'runs'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'runs', 'r1.json'), '{"id":"r1","status":"done"}', 'utf8')
    fs.mkdirSync(path.join(dir, 'schedules'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'schedules', 's1.json'), '{"id":"s1"}', 'utf8')
    fs.mkdirSync(path.join(dir, 'tasks'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'tasks', 't1.json'), '{"id":"t1"}', 'utf8')

    const events = []
    const res = preUpdateBackup.createBackup({
      rootDir: dir,
      targets: ['1code-settings.json', 'runs', 'schedules', 'tasks'],
      reason: 'profile-migration',
      now: () => 1700000000123,
      onEvent: (kind, info) => events.push({ kind, info })
    })

    assert.equal(res.ok, true)
    assert.equal(res.skipped, false)
    assert.ok(res.backupDir.endsWith('backup-pre-update-1700000000123'))
    assert.ok(fs.existsSync(res.backupDir))
    assert.equal(
      fs.readFileSync(path.join(res.backupDir, '1code-settings.json'), 'utf8'),
      '{"theme":"dark","apiKey":"secret-value-123"}'
    )
    assert.equal(
      fs.readFileSync(path.join(res.backupDir, 'runs', 'r1.json'), 'utf8'),
      '{"id":"r1","status":"done"}'
    )
    assert.equal(fs.readFileSync(path.join(res.backupDir, 'schedules', 's1.json'), 'utf8'), '{"id":"s1"}')
    assert.equal(fs.readFileSync(path.join(res.backupDir, 'tasks', 't1.json'), 'utf8'), '{"id":"t1"}')

    const manifestRaw = fs.readFileSync(path.join(res.backupDir, 'manifest.json'), 'utf8')
    assert.equal(manifestRaw.includes('secret-value-123'), false, 'manifest must not leak file contents/secrets')

    const integrity = preUpdateBackup.verifyBackupIntegrity(res.backupDir)
    assert.equal(integrity.ok, true)
    assert.equal(integrity.checked, 4)

    // No leftover .tmp dirs
    const leftovers = fs.readdirSync(dir).filter(n => n.includes('.tmp'))
    assert.equal(leftovers.length, 0)
    assert.ok(events.some(e => e.kind === 'pre-update-backup-created'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('verifyBackupIntegrity detects tampered or missing backup files', () => {
  const dir = tmp()
  try {
    fs.writeFileSync(path.join(dir, '1code-settings.json'), '{"a":1}', 'utf8')
    const res = preUpdateBackup.createBackup({
      rootDir: dir,
      targets: ['1code-settings.json'],
      now: () => 1700000001000
    })
    assert.equal(res.ok, true)
    fs.writeFileSync(path.join(res.backupDir, '1code-settings.json'), '{"a":222}', 'utf8')
    const bad = preUpdateBackup.verifyBackupIntegrity(res.backupDir)
    assert.equal(bad.ok, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('rotates old backups keeping at most maxBackups (default 3) and avoids timestamp collisions', () => {
  const dir = tmp()
  try {
    fs.writeFileSync(path.join(dir, 'data.json'), '{"v":1}', 'utf8')
    const timestamps = [1000, 2000, 3000, 3000, 4000]
    for (const ts of timestamps) {
      const r = preUpdateBackup.createBackup({
        rootDir: dir,
        targets: ['data.json'],
        maxBackups: 3,
        now: () => ts
      })
      assert.equal(r.ok, true)
    }
    const list = preUpdateBackup.listBackups(dir)
    assert.equal(list.length, 3, 'should keep only 3 latest backups')
    assert.ok(list.every(name => !name.includes('1000') && !name.includes('2000')), 'oldest backups should be rotated out')
    assert.ok(list.some(name => name.includes('4000')))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('fail-safe on copy error: cleans tmp, returns ok:false, never deletes original', () => {
  const dir = tmp()
  try {
    const orig = path.join(dir, 'conversations.json')
    fs.writeFileSync(orig, '{"important":true}', 'utf8')

    const failingFs = {
      ...fs,
      copyFileSync: () => {
        const err = new Error('ENOSPC: no space left on device')
        err.code = 'ENOSPC'
        throw err
      }
    }
    const events = []
    const res = preUpdateBackup.createBackup({
      rootDir: dir,
      targets: ['conversations.json'],
      fs: failingFs,
      now: () => 1700000005000,
      onEvent: (kind, info) => events.push({ kind, info })
    })

    assert.equal(res.ok, false)
    assert.ok(res.error.includes('ENOSPC'))
    assert.equal(fs.readFileSync(orig, 'utf8'), '{"important":true}', 'original file must remain intact')
    assert.equal(preUpdateBackup.listBackups(dir).length, 0)
    assert.equal(fs.readdirSync(dir).filter(n => n.includes('.tmp')).length, 0)
    assert.ok(events.some(e => e.kind === 'pre-update-backup-failed'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('bulk-store v1 -> hist-v2 migration creates pre-update backup before migrating', () => {
  const dir = tmp()
  try {
    const base = bulkStore.create({ dir, encode, decode })
    const chats = [
      { id: 'c1', title: 'Chat 1', updatedAt: 100, messages: [{ role: 'user', content: 'hi' }] },
      { id: 'c2', title: 'Chat 2', updatedAt: 200, messages: [{ role: 'user', content: 'hello' }] }
    ]
    base.set('conversations', chats)
    base.flushSync()
    const v1Bytes = fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8')

    const events = []
    const sharded = bulkStore.create({
      dir,
      encode,
      decode,
      shardKeys: ['conversations'],
      onEvent: (kind, info) => events.push({ kind, info })
    })
    assert.deepEqual(sharded.get('conversations', []), chats)

    const backups = preUpdateBackup.listBackups(dir)
    assert.equal(backups.length, 1, 'v1 -> v2 migration should create 1 pre-update backup')
    const backupDir = path.join(dir, backups[0])
    const integrity = preUpdateBackup.verifyBackupIntegrity(backupDir)
    assert.equal(integrity.ok, true)
    assert.equal(fs.readFileSync(path.join(backupDir, 'conversations.json'), 'utf8'), v1Bytes)
    assert.ok(events.some(e => e.kind === 'pre-update-backup-created'))
    assert.ok(events.some(e => e.kind === 'migrated-v2'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('bulk-store v1 -> hist-v2 aborts migration safely if pre-update backup fails', () => {
  const dir = tmp()
  try {
    const base = bulkStore.create({ dir, encode, decode })
    const chats = [{ id: 'c1', title: 'Chat 1', updatedAt: 100, messages: [{ role: 'user', content: 'keep me' }] }]
    base.set('conversations', chats)
    base.flushSync()
    const v1Bytes = fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8')

    // Inject a failing preUpdateBackup via test hook or pre-existing blocker:
    // Actually bulkStore.create accepts optional preBackup? Or we can test via passing preBackup: () => ({ ok: false, error: 'disk full' })
    const events = []
    const sharded = bulkStore.create({
      dir,
      encode,
      decode,
      shardKeys: ['conversations'],
      preBackup: () => ({ ok: false, error: 'ENOSPC: simulated' }),
      onEvent: (kind, info) => events.push({ kind, info })
    })
    assert.deepEqual(sharded.get('conversations', []), chats, 'data must still be readable from v1')
    assert.equal(fs.existsSync(path.join(dir, 'conversations.json')), true, 'v1 file must NOT be removed')
    assert.equal(fs.readFileSync(path.join(dir, 'conversations.json'), 'utf8'), v1Bytes)
    assert.equal(fs.existsSync(path.join(dir, 'conversations')), false, 'v2 dir must not be created when backup fails')
    assert.ok(events.some(e => e.kind === 'migrate-v2-backup-failed'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

check('silent copy corruption, broken manifests and skipped required files never rotate the last good backup', () => {
  const dir = tmp()
  try {
    const file = 'conversations.json'
    const original = JSON.stringify(encode(JSON.stringify([{ id: 'preserve' }])))
    fs.writeFileSync(path.join(dir, file), original)
    const good = preUpdateBackup.createBackup({ rootDir: dir, targets: [file], maxBackups: 1 })
    for (const kind of ['short-copy', 'lost-manifest', 'skipped']) {
      const badFs = { ...fs }
      if (kind === 'short-copy') badFs.copyFileSync = (_src, dst) => fs.writeFileSync(dst, 'truncated')
      if (kind === 'lost-manifest') badFs.writeFileSync = (f, data) =>
        fs.writeFileSync(f, path.basename(f) === 'manifest.json' ? '{"version":1,"entries":[]}' : data)
      const res = preUpdateBackup.createBackup({
        rootDir: dir, targets: [file], maxBackups: 1, fs: badFs,
        requiredFiles: [kind === 'skipped' ? 'missing.json' : file]
      })
      assert.equal(res.ok, false, kind)
      assert.deepEqual(preUpdateBackup.listBackups(dir), [path.basename(good.backupDir)])
      assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), original)
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

check('rollback drill: a verified migration backup restores history and unknown fields on two fresh opens', () => {
  const source = tmp(), restored = tmp()
  try {
    const list = [{ id: 'A', extra: { unknown: [1, '✓'] } }, { id: 'B', messages: [{ role: 'user', content: 'fixture' }] }]
    const original = bulkStore.create({ dir: source, encode, decode })
    original.set('conversations', list)
    original.flushSync()
    const file = 'conversations.json', before = fs.readFileSync(path.join(source, file))
    const open = dir => bulkStore.create({ dir, encode, decode, shardKeys: ['conversations'] })
    assert.deepEqual(open(source).get('conversations', []), list)
    const backup = path.join(source, preUpdateBackup.listBackups(source)[0])
    assert.deepEqual(preUpdateBackup.verifyBackupIntegrity(backup), { ok: true, checked: 1 })
    fs.copyFileSync(path.join(backup, file), path.join(restored, file), fs.constants.COPYFILE_EXCL)
    assert.deepEqual(fs.readFileSync(path.join(restored, file)), before)
    for (let i = 0; i < 2; i++) assert.deepEqual(open(restored).get('conversations', []), list)
    assert.deepEqual(fs.readFileSync(path.join(backup, file)), before)
  } finally {
    fs.rmSync(source, { recursive: true, force: true })
    fs.rmSync(restored, { recursive: true, force: true })
  }
})

check('v1 source stays read-only when the physical backup cannot be verified', () => {
  const dir = tmp()
  try {
    const list = [{ id: 'old' }]
    const original = bulkStore.create({ dir, encode, decode })
    original.set('conversations', list)
    original.flushSync()
    const file = path.join(dir, 'conversations.json'), before = fs.readFileSync(file)
    for (const preBackup of [
      () => ({ ok: true, skipped: true }),
      () => { throw Error('cannot write backup') },
      options => {
        const result = preUpdateBackup.createBackup(options)
        fs.writeFileSync(path.join(result.backupDir, 'conversations.json'), 'broken')
        return result
      }
    ]) {
      const store = bulkStore.create({ dir, encode, decode, shardKeys: ['conversations'], preBackup })
      assert.deepEqual(store.get('conversations', []), list)
      assert.throws(() => store.set('conversations', []), /заблокирована/)
      assert.equal(fs.existsSync(path.join(dir, 'conversations')), false)
      assert.deepEqual(fs.readFileSync(file), before)
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

check('main settings split requires a confirmed disk snapshot before publication or source cleanup', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
  const source = main.slice(main.indexOf('let bulkData = null'), main.indexOf('// Профиль, который не открылся:'))
  const bind = new Function('bulkStoreLib', 'join', 'app', 'requireWindowsEncryption', 'store', 'readStoreSecure',
    'writeStoreSecure', 'preUpdateBackup', 'latency', 'require', source + '\nreturn bulk()')
  for (const kind of ['refused', 'skipped', 'missing-receipt', 'verified']) {
    const dir = tmp()
    try {
      const chats = [{ id: 'legacy', extra: 'fixture' }]
      const file = path.join(dir, '1code-settings.json')
      fs.writeFileSync(file, JSON.stringify({ conversations: chats, extra: 7 }))
      const original = fs.readFileSync(file)
      let writes = 0, drops = 0, calls = 0
      const settings = { path: file, has: () => true, delete: () => { drops++ } }
      const backup = {
        ...preUpdateBackup,
        createBackup (opts) {
          calls++
          assert(!fs.existsSync(path.join(dir, 'data', 'conversations')), 'backup ran after migration')
          if (kind === 'refused') return { ok: false }
          if (kind === 'skipped') return { ok: true, skipped: true }
          if (kind === 'missing-receipt') return undefined
          return preUpdateBackup.createBackup(opts)
        }
      }
      const store = bind(bulkStore, path.join, { getPath: () => dir }, () => false, settings,
        () => chats, () => { writes++ }, backup, { write () {} }, require)
      assert.deepEqual(store.get('conversations', []), chats)
      assert.equal(calls, 1)
      if (kind === 'verified') {
        assert.equal(drops, 1)
        const copy = path.join(dir, preUpdateBackup.listBackups(dir)[0])
        assert.deepEqual(fs.readFileSync(path.join(copy, '1code-settings.json')), original)
        assert.deepEqual(preUpdateBackup.verifyBackupIntegrity(copy), { ok: true, checked: 1 })
      } else {
        assert.throws(() => store.set('conversations', []), /заблокирована/)
        assert.equal(drops + writes, 0)
        assert.equal(fs.existsSync(path.join(dir, 'data', 'conversations')), false)
      }
      assert.deepEqual(fs.readFileSync(file), original)
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  }
})

console.log(JSON.stringify({ ok: failures.length === 0, checks, failed: failures.length }))
if (failures.length > 0) process.exit(1)

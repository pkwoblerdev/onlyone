'use strict'
// Regression tests for legacy (%APPDATA%\1code) -> fresh (%APPDATA%\onlyone)
// userData profile migration: empty/shell-only targets, startup boilerplate
// (logs/, empty {} 1code-settings.json, empty data/), legacy Local Storage v7
// profiles, real OnlyOne markers (desks/, designs/, schedules/, mods.json,
// intro-receipt.bin, unknown files), fail-closed read errors, and second-launch
// recovery after partial or blocked migration.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

const root = path.join(__dirname, '..')
const mainSrc = fs.readFileSync(path.join(root, 'src', 'main', 'main.js'), 'utf8')
const bootstrapSnippet = mainSrc.slice(0, mainSrc.indexOf("app.setName('onlyone')"))
const { inspectProfileDir } = require('../src/main/profile-dir.cjs')

let passed = 0
let failed = 0

function test(name, fn) {
  try {
    fn()
    passed++
    console.log('  ok ', name)
  } catch (err) {
    failed++
    console.error('  FAIL', name, '->', err && err.message ? err.message : err)
  }
}

function runBootstrap(appDataDir, { extraSwitches = [], fsWrapper = null } = {}) {
  let setUserData = null
  const customRequire = mod => {
    if (mod === 'electron') {
      return {
        app: {
          commandLine: {
            hasSwitch: flag => extraSwitches.includes(flag),
            getSwitchValue: () => ''
          },
          getPath: key => {
            if (key === 'appData') return appDataDir
            throw new Error('unexpected getPath: ' + key)
          },
          setPath: (key, val) => {
            if (key === 'userData') setUserData = val
          },
          setName: () => {}
        },
        BrowserWindow: {},
        ipcMain: {},
        safeStorage: {},
        dialog: {},
        session: {},
        shell: {},
        protocol: {},
        net: {},
        webContents: {}
      }
    }
    if (mod === 'fs' && fsWrapper) return fsWrapper
    if (mod.startsWith('.')) return require(path.resolve(root, 'src', 'main', mod))
    return require(mod)
  }
  vm.runInNewContext(bootstrapSnippet, { require: customRequire, process })
  return setUserData
}

function withTempAppData(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-profile-mig-'))
  try {
    return fn(dir)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

test('migrates legacy 1code when fresh onlyone does not exist', () => {
  withTempAppData(appData => {
    const legacy = path.join(appData, '1code')
    const fresh = path.join(appData, 'onlyone')
    fs.mkdirSync(legacy, { recursive: true })
    fs.writeFileSync(path.join(legacy, '1code-settings.json'), '{"ok":1}')

    const chosen = runBootstrap(appData)
    assert.equal(chosen, fresh)
    assert.equal(fs.existsSync(legacy), false)
    assert.equal(fs.readFileSync(path.join(fresh, '1code-settings.json'), 'utf8'), '{"ok":1}')
  })
})

test('migrates legacy 1code when fresh onlyone already exists and is empty', () => {
  withTempAppData(appData => {
    const legacy = path.join(appData, '1code')
    const fresh = path.join(appData, 'onlyone')
    fs.mkdirSync(legacy, { recursive: true })
    fs.mkdirSync(fresh, { recursive: true })
    fs.writeFileSync(path.join(legacy, '1code-settings.json'), '{"history":"kept"}')

    const chosen = runBootstrap(appData)
    assert.equal(chosen, fresh)
    assert.equal(fs.existsSync(legacy), false, 'legacy should be renamed into fresh')
    assert.equal(fs.readFileSync(path.join(fresh, '1code-settings.json'), 'utf8'), '{"history":"kept"}')
  })
})

test('migrates legacy 1code when fresh has only Chromium shell, logs/, empty data/ and empty {} 1code-settings.json', () => {
  withTempAppData(appData => {
    const legacy = path.join(appData, '1code')
    const fresh = path.join(appData, 'onlyone')
    fs.mkdirSync(path.join(legacy, 'data'), { recursive: true })
    fs.writeFileSync(path.join(legacy, 'data', 'conversations.json'), '[{"id":"c1"}]')
    // Simulate a previous blank launch that created startup boilerplate in onlyone
    fs.mkdirSync(path.join(fresh, 'Cache'), { recursive: true })
    fs.mkdirSync(path.join(fresh, 'logs'), { recursive: true })
    fs.mkdirSync(path.join(fresh, 'data'), { recursive: true })
    fs.mkdirSync(path.join(fresh, 'Local Storage', 'leveldb'), { recursive: true })
    fs.writeFileSync(path.join(fresh, 'logs', 'latency.log'), 'start 1.3.43\n')
    fs.writeFileSync(path.join(fresh, 'Local State'), '{}')
    fs.writeFileSync(path.join(fresh, '1code-settings.json'), '{}')
    fs.writeFileSync(path.join(fresh, 'Local Storage', 'leveldb', '000003.log'), '')

    assert.equal(inspectProfileDir(fresh, fs).state, 'shell-only')
    const chosen = runBootstrap(appData)
    assert.equal(chosen, fresh)
    assert.equal(fs.existsSync(legacy), false)
    assert.equal(fs.readFileSync(path.join(fresh, 'data', 'conversations.json'), 'utf8'), '[{"id":"c1"}]')
    const backups = fs.readdirSync(appData).filter(n => n.startsWith('onlyone.empty-'))
    assert.equal(backups.length, 1, 'shell folder must be moved aside, not deleted')

    // Restart after migration keeps migrated data visible in fresh
    const restartChosen = runBootstrap(appData)
    assert.equal(restartChosen, fresh)
    assert.equal(fs.readFileSync(path.join(fresh, 'data', 'conversations.json'), 'utf8'), '[{"id":"c1"}]')
  })
})

test('migrates legacy 1code containing only Chromium Local Storage (v7 chats) when fresh is shell-only', () => {
  withTempAppData(appData => {
    const legacy = path.join(appData, '1code')
    const fresh = path.join(appData, 'onlyone')
    fs.mkdirSync(path.join(legacy, 'Local Storage', 'leveldb'), { recursive: true })
    fs.writeFileSync(path.join(legacy, 'Local Storage', 'leveldb', '000005.ldb'), 'v7-chats-payload')
    fs.mkdirSync(path.join(fresh, 'Cache'), { recursive: true })
    fs.writeFileSync(path.join(fresh, 'Local State'), '{}')

    assert.equal(inspectProfileDir(legacy, fs, { isLegacy: true }).state, 'has-data')
    const chosen = runBootstrap(appData)
    assert.equal(chosen, fresh)
    assert.equal(fs.existsSync(legacy), false)
    assert.equal(fs.readFileSync(path.join(fresh, 'Local Storage', 'leveldb', '000005.ldb'), 'utf8'), 'v7-chats-payload')
  })
})

test('recognizes desks/, designs/, schedules/, mods.json, populated settings, corrupt settings and unknown files in fresh', () => {
  const cases = [
    { label: 'desks/', setup: d => { fs.mkdirSync(path.join(d, 'desks'), { recursive: true }); fs.writeFileSync(path.join(d, 'desks', 'board.json'), '{}') } },
    { label: 'designs/', setup: d => { fs.mkdirSync(path.join(d, 'designs'), { recursive: true }); fs.writeFileSync(path.join(d, 'designs', 'comp.json'), '{}') } },
    { label: 'schedules/', setup: d => { fs.mkdirSync(path.join(d, 'schedules'), { recursive: true }); fs.writeFileSync(path.join(d, 'schedules', 'job.json'), '{}') } },
    { label: 'mods.json', setup: d => { fs.writeFileSync(path.join(d, 'mods.json'), '[]') } },
    { label: 'intro-receipt.bin', setup: d => { fs.writeFileSync(path.join(d, 'intro-receipt.bin'), 'ok') } },
    { label: 'non-empty 1code-settings.json', setup: d => { fs.writeFileSync(path.join(d, '1code-settings.json'), '{"language":"en"}') } },
    { label: 'corrupt 1code-settings.json (fail-closed)', setup: d => { fs.writeFileSync(path.join(d, '1code-settings.json'), '<<<corrupt>>>') } },
    { label: 'unknown future file', setup: d => { fs.writeFileSync(path.join(d, 'future-store.json'), '{}') } }
  ]
  for (const item of cases) {
    withTempAppData(appData => {
      const legacy = path.join(appData, '1code')
      const fresh = path.join(appData, 'onlyone')
      fs.mkdirSync(legacy, { recursive: true })
      fs.mkdirSync(fresh, { recursive: true })
      fs.writeFileSync(path.join(legacy, '1code-settings.json'), '{"legacy":true}')
      item.setup(fresh)

      assert.equal(inspectProfileDir(fresh, fs).state, 'has-data', `expected has-data for ${item.label}`)
      const chosen = runBootstrap(appData)
      assert.equal(chosen, fresh, `fresh must stay chosen for ${item.label}`)
      assert.equal(fs.existsSync(legacy), true, `legacy must remain untouched for ${item.label}`)
      assert.equal(fs.readdirSync(appData).filter(n => n.startsWith('onlyone.empty-')).length, 0)
    })
  }
})

test('recognizes legacy profile containing only desks/ or mods.json when fresh is shell-only', () => {
  withTempAppData(appData => {
    const legacy = path.join(appData, '1code')
    const fresh = path.join(appData, 'onlyone')
    fs.mkdirSync(path.join(legacy, 'desks'), { recursive: true })
    fs.writeFileSync(path.join(legacy, 'desks', 'main.json'), '{"blocks":1}')
    fs.writeFileSync(path.join(legacy, 'mods.json'), '[{"id":"m1"}]')
    fs.mkdirSync(path.join(fresh, 'GPUCache'), { recursive: true })
    fs.writeFileSync(path.join(fresh, 'Local State'), '{}')

    const chosen = runBootstrap(appData)
    assert.equal(chosen, fresh)
    assert.equal(fs.existsSync(legacy), false)
    assert.equal(fs.readFileSync(path.join(fresh, 'desks', 'main.json'), 'utf8'), '{"blocks":1}')
    assert.equal(fs.readFileSync(path.join(fresh, 'mods.json'), 'utf8'), '[{"id":"m1"}]')
  })
})

test('fails closed on unreadable fresh: never deletes/moves fresh, opens readable legacy if it has data', () => {
  withTempAppData(appData => {
    const legacy = path.join(appData, '1code')
    const fresh = path.join(appData, 'onlyone')
    fs.mkdirSync(legacy, { recursive: true })
    fs.mkdirSync(fresh, { recursive: true })
    fs.writeFileSync(path.join(legacy, '1code-settings.json'), '{"legacy":true}')
    fs.writeFileSync(path.join(fresh, 'mods.json'), '{"fresh":true}')

    let touchedFresh = false
    const unreadableFs = {
      ...fs,
      readdirSync: target => {
        if (path.resolve(target) === path.resolve(fresh)) {
          const e = new Error('EACCES'); e.code = 'EACCES'; throw e
        }
        return fs.readdirSync(target)
      },
      rmdirSync: target => { touchedFresh = true; return fs.rmdirSync(target) },
      renameSync: (from, to) => { touchedFresh = true; return fs.renameSync(from, to) }
    }
    assert.equal(inspectProfileDir(fresh, unreadableFs).state, 'unreadable')
    const chosen = runBootstrap(appData, { fsWrapper: unreadableFs })
    assert.equal(chosen, legacy, 'must open readable legacy with data rather than unreadable fresh')
    assert.equal(touchedFresh, false, 'must never rmdir or rename an unreadable fresh dir')
    assert.equal(fs.existsSync(legacy), true)
    assert.equal(fs.readFileSync(path.join(fresh, 'mods.json'), 'utf8'), '{"fresh":true}')

    // Once fresh becomes readable again, its real user data is preserved and chosen
    const nextChosen = runBootstrap(appData)
    assert.equal(nextChosen, fresh)
    assert.equal(fs.readFileSync(path.join(fresh, 'mods.json'), 'utf8'), '{"fresh":true}')
  })
})

test('does not poison empty fresh when legacy has transient EBUSY during inspection', () => {
  withTempAppData(appData => {
    const legacy = path.join(appData, '1code')
    const fresh = path.join(appData, 'onlyone')
    fs.mkdirSync(path.join(legacy, 'data'), { recursive: true })
    fs.writeFileSync(path.join(legacy, 'data', 'conversations.json'), '[{"id":"old"}]')
    fs.mkdirSync(path.join(fresh, 'Cache'), { recursive: true })

    // Simulate AV locking legacy/data during inspection AND rename on launch #1
    const busyLegacyFs = {
      ...fs,
      readdirSync: target => {
        if (path.resolve(target) === path.resolve(path.join(legacy, 'data'))) {
          const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e
        }
        return fs.readdirSync(target)
      },
      renameSync: (from, to) => {
        if (path.resolve(from) === path.resolve(legacy)) {
          const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e
        }
        return fs.renameSync(from, to)
      }
    }
    const firstChosen = runBootstrap(appData, { fsWrapper: busyLegacyFs })
    assert.equal(firstChosen, legacy, 'must open legacy rather than empty fresh when legacy is busy')

    // On restart after AV lock clears, legacy migrates cleanly into fresh
    const secondChosen = runBootstrap(appData)
    assert.equal(secondChosen, fresh)
    assert.equal(fs.existsSync(legacy), false)
    assert.equal(fs.readFileSync(path.join(fresh, 'data', 'conversations.json'), 'utf8'), '[{"id":"old"}]')
  })
})

test('fails closed when a marker directory inside fresh throws EBUSY on readdirSync', () => {
  withTempAppData(appData => {
    const fresh = path.join(appData, 'onlyone')
    const designs = path.join(fresh, 'designs')
    fs.mkdirSync(designs, { recursive: true })

    const busyFs = {
      ...fs,
      readdirSync: target => {
        if (path.resolve(target) === path.resolve(designs)) {
          const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e
        }
        return fs.readdirSync(target)
      }
    }
    assert.equal(inspectProfileDir(fresh, busyFs).state, 'unreadable')
  })
})

test('falls back to legacy 1code if empty fresh cannot be replaced, keeps new chats, then migrates on restart', () => {
  withTempAppData(appData => {
    const legacy = path.join(appData, '1code')
    const fresh = path.join(appData, 'onlyone')
    fs.mkdirSync(path.join(legacy, 'data'), { recursive: true })
    fs.mkdirSync(fresh, { recursive: true })
    fs.writeFileSync(path.join(legacy, 'data', 'conversations.json'), '[{"id":"before"}]')

    const lockedFs = {
      ...fs,
      rmdirSync: () => { const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e },
      renameSync: () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e }
    }
    const firstChosen = runBootstrap(appData, { fsWrapper: lockedFs })
    assert.equal(firstChosen, legacy, 'first launch must open legacy on lock error')
    // User creates a new chat during launch #1 in legacy
    fs.writeFileSync(path.join(legacy, 'data', 'conversations.json'), '[{"id":"before"},{"id":"during"}]')

    // Second launch after lock clears completes migration cleanly with both chats
    const secondChosen = runBootstrap(appData)
    assert.equal(secondChosen, fresh, 'restart must complete migration into fresh')
    assert.equal(fs.existsSync(legacy), false)
    assert.equal(fs.readFileSync(path.join(fresh, 'data', 'conversations.json'), 'utf8'), '[{"id":"before"},{"id":"during"}]')
  })
})

test('recovers cleanly on restart after partial shell-only move where renameSync(legacy, fresh) failed', () => {
  withTempAppData(appData => {
    const legacy = path.join(appData, '1code')
    const fresh = path.join(appData, 'onlyone')
    fs.mkdirSync(path.join(legacy, 'schedules'), { recursive: true })
    fs.writeFileSync(path.join(legacy, 'schedules', 'daily.json'), '{"cron":"0 9 * * *"}')
    fs.mkdirSync(path.join(fresh, 'Cache'), { recursive: true })
    fs.writeFileSync(path.join(fresh, 'Local State'), '{}')

    // Simulate partial migration: fresh moved aside to onlyone.empty-*, then legacy->fresh fails EBUSY
    const partialFailFs = {
      ...fs,
      renameSync: (from, to) => {
        if (path.resolve(from) === path.resolve(legacy) && path.resolve(to) === path.resolve(fresh)) {
          const e = new Error('EBUSY'); e.code = 'EBUSY'; throw e
        }
        return fs.renameSync(from, to)
      }
    }
    const firstChosen = runBootstrap(appData, { fsWrapper: partialFailFs })
    assert.equal(firstChosen, legacy, 'partial migration failure must open legacy so data remains visible')
    assert.equal(fs.existsSync(legacy), true)
    assert.equal(fs.existsSync(fresh), false)
    assert.equal(fs.readdirSync(appData).filter(n => n.startsWith('onlyone.empty-')).length, 1)

    // Restart with unlocked filesystem completes legacy -> fresh migration
    const secondChosen = runBootstrap(appData)
    assert.equal(secondChosen, fresh, 'restart after partial migration must move legacy into fresh')
    assert.equal(fs.existsSync(legacy), false)
    assert.equal(fs.readFileSync(path.join(fresh, 'schedules', 'daily.json'), 'utf8'), '{"cron":"0 9 * * *"}')
  })
})

console.log(JSON.stringify({ ok: failed === 0, passed, failed }))
process.exitCode = failed ? 1 : 0

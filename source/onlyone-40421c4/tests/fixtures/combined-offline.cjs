'use strict'
// Opt-in for the real, unpackaged Electron source smoke. No live desktop
// profile, provider or external network. Run: node -r ./tests/fixtures/combined-offline.cjs tests/run-smoke.cjs
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const root = path.resolve(__dirname, '../..')
const isTemporary = target => {
  const relative = path.relative(os.tmpdir(), path.resolve(target))
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}
function guard (env, profile) {
  assert.equal(env.ONECODE_VERSIONS, '0', 'current UI only')
  assert.ok(env.ONECODE_SMOKE && isTemporary(profile) && isTemporary(env.ONECODE_SMOKE_OUT), 'temporary smoke only')
  if (env.ONECODE_E2E) assert.ok(env.ONECODE_PROVIDER_FILE && isTemporary(env.ONECODE_PROVIDER_FILE), 'fixture provider only')
}

if (!process.versions.electron) {
  const child = require('node:child_process')
  const { electronBinary } = require('../app-launch.cjs')
  const original = child.spawnSync
  const allowed = ['run-smoke.cjs', 'run-workspace-layout-ui.cjs', 'run-mods-runtime-ui.cjs',
    'run-run-recovery-ui.cjs', 'run-task-center-ui.cjs', 'run-cycle-real-ui.cjs']
  assert.ok(allowed.some(file => process.argv[1] === path.join(root, 'tests', file)), 'unexpected smoke entry')
  child.spawnSync = function (file, args, options) {
    if (path.resolve(file) !== path.resolve(electronBinary())) return original.apply(this, arguments)
    assert.equal(args[0], '.')
    assert.equal(path.resolve(options.cwd), root)
    const profile = args.find(arg => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length)
    const env = { ...options.env }
    guard(env, profile)
    const dir = path.dirname(env.ONECODE_SMOKE_OUT)
    env.COMBINED_OFFLINE_MARK = path.join(dir, 'offline-' + require('node:crypto').randomUUID())
    for (const key of ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'HOME']) {
      if (!env[key] || !isTemporary(env[key])) env[key] = path.join(dir, key)
      fs.mkdirSync(env[key], { recursive: true })
    }
    const result = original(file, [__filename, ...args.slice(1), '--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--host-resolver-rules=MAP * ~NOTFOUND'],
    { ...options, env, windowsHide: true })
    assert.ok(fs.existsSync(env.COMBINED_OFFLINE_MARK), 'offline guard did not start')
    return result
  }
} else {
  const { app } = require('electron')
  assert.equal(app.isPackaged, false)
  const env = process.env
  guard(env, app.commandLine.getSwitchValue('user-data-dir'))
  assert.ok(isTemporary(env.COMBINED_OFFLINE_MARK))
  assert.equal(path.dirname(env.COMBINED_OFFLINE_MARK), path.dirname(env.ONECODE_SMOKE_OUT))
  // Chromium host rules do not cover the main process. Do not mask an
  // accidental online call with a successful simulated network response.
  globalThis.fetch = async () => { throw Error('offline smoke: fetch disabled') }
  const { Socket } = require('node:net')
  const connect = Socket.prototype.connect
  Socket.prototype.connect = function (...args) {
    const target = Array.isArray(args[0]) ? args[0][0] : args[0]
    if (target?.path || (typeof target === 'string' && !/^\d+$/.test(target))) return connect.apply(this, args)
    throw Error('offline smoke: TCP disabled')
  }
  app.on('session-created', session => session.webRequest.onBeforeRequest({
    urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*']
  }, (_request, done) => done({ cancel: true })))
  fs.writeFileSync(env.COMBINED_OFFLINE_MARK, 'offline', { flag: 'wx' })
  require('../../src/main/main.js')
}

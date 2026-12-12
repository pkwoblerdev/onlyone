'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const source = fs.readFileSync(path.join(__dirname, '../src/main/auto-updater.js'), 'utf8')
const start = source.indexOf('function updateFeedUrl() {')
const end = source.indexOf('function sendUpdateState(', start)
assert.ok(start >= 0 && end > start)
const data = new Map()
const store = { get: key => data.get(key), set: (key, value) => data.set(key, value) }
const env = { env: {} }
const policy = new Function('store', 'UPDATE_FEED_KEY', 'UPDATE_AUTO_KEY', 'process', source.slice(start, end) + '\nreturn { updateFeedUrl, autoUpdateEnabled }')(store, 'feed', 'auto', env)
const github = 'https://github.com/pkwoblerdev/onlyone/releases'
assert.equal(policy.updateFeedUrl(), github)
assert.equal(policy.autoUpdateEnabled(), true)
data.set('auto', false)
assert.equal(policy.autoUpdateEnabled(), false)
data.set('auto', true)
data.set('feed', 'https://pkwobler.best/1code/')
assert.equal(policy.updateFeedUrl(), github, 'legacy unowned server cannot remain the update source')
assert.equal(policy.autoUpdateEnabled(), true)
data.set('feed', 'https://updates.example.com/')
assert.equal(policy.updateFeedUrl(), 'https://updates.example.com/')
assert.equal(policy.autoUpdateEnabled(), false, 'custom feeds must not be installed automatically')
data.set('feed', github + '/')
assert.equal(policy.updateFeedUrl(), github, 'trailing slash on GitHub releases feed must normalize to default')
assert.equal(policy.autoUpdateEnabled(), true)
data.delete('feed')
env.env.PORTABLE_EXECUTABLE_FILE = 'portable.exe'
assert.equal(policy.autoUpdateEnabled(), false, 'portable builds must not run the installer updater')
const builder = require('../electron-builder.config.cjs')
assert.ok(builder.publish.some(p => p.provider === 'github' && p.owner === 'pkwoblerdev' && p.repo === 'onlyone'))
assert.doesNotMatch(builder.nsis.artifactName, /\s/, 'GitHub release uploads must preserve the installer name used in latest.yml')
assert.equal(builder.nsis.deleteAppDataOnUninstall, false, 'updates must retain the user profile')
assert.equal(builder.nsis.guid, '4EB839B2-2DAB-4DA7-9E3B-F2E884BBD9A1', 'installer identity must stay compatible')
const { tr, setLanguageSource } = require('../src/main/ui-text.cjs')
setLanguageSource(() => 'en')
assert.equal(tr('Автообновление доступно только в установленной версии. Скачайте новую portable-версию на странице выпусков.'), 'Automatic updates require the installed version. Download a new portable version from the releases page.')
const fake = { allowPrerelease: true, isUpdateSupported: info => info.minimumSystemVersion !== 'too-new',
  on() {}, setFeedURL(value) { this.feed = value } }
const handlers = new Map()
const { createAutoUpdater } = require('../src/main/auto-updater.js')
const runtime = createAutoUpdater({ app:{isPackaged:true,getVersion:()=>'1'}, BrowserWindow:{getAllWindows:()=>[]},
  store, ipcMain:{handle:(name, fn) => handlers.set(name, fn)}, tr, loadUpdater:()=>fake,
  isMainAppSender:()=>true, latency:{begin:()=>()=>{},write(){}} })
runtime.registerIpc()
;(async () => {
  const originalPortable = process.env.PORTABLE_EXECUTABLE_FILE
  try {
    delete process.env.PORTABLE_EXECUTABLE_FILE
    data.clear()
    runtime.getAutoUpdater()
    assert.deepEqual(fake.feed, { provider: 'github', owner: 'pkwoblerdev', repo: 'onlyone' })
    assert.equal(fake.allowPrerelease, false, 'unmarked/stable builds must not follow the GitHub prerelease feed')
    const beta = { version: '1.5.0-beta.2' }
    const stable = { version: '1.5.0+build.1' }
    assert.equal(fake.isUpdateSupported(beta), false, 'do not trust a prerelease published under latest')
    assert.equal(fake.isUpdateSupported(stable), true)
    assert.equal(fake.isUpdateSupported({ ...stable, minimumSystemVersion: 'too-new' }), false, 'keep platform filtering')
    const betaUpdater = { on() {}, setFeedURL(value) { this.feed = value } }
    const betaRuntime = createAutoUpdater({
      app: { isPackaged: true, getVersion: () => '1.5.0-beta.1' }, BrowserWindow: { getAllWindows: () => [] },
      store, tr, latency: { begin: () => () => {}, write() {} }, loadUpdater: () => betaUpdater, releaseChannel: 'experimental'
    })
    betaRuntime.getAutoUpdater()
    assert.equal(betaUpdater.allowPrerelease, true, 'explicit experimental install opts into prereleases')
    assert.equal(betaUpdater.isUpdateSupported(beta), true, 'the test beta update is visible to an opted-in installation')
    assert.equal(fake.autoDownload, true)
    assert.equal(fake.autoInstallOnAppQuit, true)
    const settings = handlers.get('set-update-settings')
    assert.equal((await settings({}, { autoCheck: false })).autoCheck, false)
    assert.equal(fake.autoInstallOnAppQuit, false)
    assert.equal((await settings({}, { autoCheck: true })).autoCheck, true)
    assert.equal((await settings({}, { feedUrl: 'https://updates.example.com/', autoCheck: true })).autoCheck, false)
    assert.deepEqual(fake.feed, {provider:'generic', url:'https://updates.example.com/'})
    assert.equal(fake.autoInstallOnAppQuit,false)
    assert.equal(fake.autoDownload,false)
    assert.equal(fake.isUpdateSupported(beta), false, 'a custom feed does not opt a stable build into beta')
    process.env.PORTABLE_EXECUTABLE_FILE = 'portable.exe'
    for (const name of ['check-for-update','download-update','install-update']) {
      assert.ok(handlers.has(name), name)
      await assert.rejects(() => handlers.get(name)(), /Automatic updates require the installed version/)
    }
  } finally {
    if (originalPortable === undefined) delete process.env.PORTABLE_EXECUTABLE_FILE
    else process.env.PORTABLE_EXECUTABLE_FILE = originalPortable
  }
  // Use electron-updater's real version/decision logic, but stub the manifest and download.
  const { AppUpdater } = require('electron-updater/out/AppUpdater')
  const candidate = { version: '1.5.0-beta.2', files: [{ url: 'fixture-only.exe' }] }
  for (const [channel, expected] of [['stable', false], ['experimental', true]]) {
    const upstream = new AppUpdater(undefined, { version: '1.5.0-beta.1', name: 'onlyone-fixture', isPackaged: true })
    let downloads = 0
    upstream.isUserWithinRollout = () => true
    upstream.getUpdateInfoAndProvider = async () => ({ info: candidate })
    upstream.downloadUpdate = async () => { downloads++; return [] }
    const runtime = createAutoUpdater({
      app: { isPackaged: true, getVersion: () => '1.5.0-beta.1' }, BrowserWindow: { getAllWindows: () => [] },
      store: { get() {} }, tr, latency: { begin: () => () => {}, write() {} },
      loadUpdater: () => upstream, releaseChannel: channel
    })
    const verdict = await runtime.getAutoUpdater().checkForUpdates()
    await verdict.downloadPromise
    assert.equal(verdict.isUpdateAvailable, expected, channel + ' beta offer')
    assert.equal(verdict.versionInfo.version, candidate.version)
    assert.equal(downloads, Number(expected), channel + ' automatic download decision')
  }
  await require('./updater-live-policy-cases.cjs')()
  console.log('GitHub update policy: OK')
})().catch(error => { console.error(error); process.exitCode = 1 })

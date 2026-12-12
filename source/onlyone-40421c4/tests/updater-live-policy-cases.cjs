'use strict'
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { createAutoUpdater } = require('../src/main/auto-updater.js')

async function testLivePolicy() {
  const handlers = new Map(), values = new Map([['updateAutoCheck', false]])
  const liveTimers = new Set()
  const makeTimer = (callback, period) => {
    const handle = {callback, period, unref() {}}
    liveTimers.add(handle)
    return handle
  }
  let checks = 0
  const fake = Object.assign(new EventEmitter(), {
    setFeedURL(feed) { this.feed = feed },
    checkForUpdates: async () => { checks++ }
  })
  const runtime = createAutoUpdater({
    app:{ isPackaged: true, getVersion: () => '1.0' },
    BrowserWindow:{getAllWindows:() => []}, ipcMain:{handle:(k,v) => handlers.set(k,v)},
    store:{get:k => values.get(k), set:(k,v) => values.set(k,v)},
    latency:{begin:()=>()=>{}, write(){}}, tr:s => s, isMainAppSender:() => true,
    loadUpdater: () => fake,
    timers:{setTimeout:makeTimer, setInterval:makeTimer, clearTimeout:t=>liveTimers.delete(t), clearInterval:t=>liveTimers.delete(t)}
  })
  const original = process.env.PORTABLE_EXECUTABLE_FILE
  delete process.env.PORTABLE_EXECUTABLE_FILE
  try {
    runtime.registerIpc()
    runtime.startPeriodicChecks()
    const settings = handlers.get('set-update-settings')
    assert.equal(liveTimers.size,0)
    await settings({}, { autoCheck:true })
    assert.equal(liveTimers.size,2, 'enable immediately schedules checks')
    runtime.startPeriodicChecks()
    assert.equal(liveTimers.size,2,'no duplicate timers')
    const first = [...liveTimers].find(t=>t.period===4000)
    liveTimers.delete(first)
    first.callback()
    await Promise.resolve()
    assert.equal(checks,1)
    assert.equal(fake.autoInstallOnAppQuit,true)
    fake.emit('update-downloaded',{version:'2.0'})
    const stale = [...liveTimers][0]
    await settings({}, {autoCheck:false})
    assert.equal(liveTimers.size,0)
    assert.equal(fake.autoInstallOnAppQuit,false,'downloaded update must not auto-install after opt-out')
    assert.equal(fake.autoDownload,false)
    stale.callback()
    await Promise.resolve()
    assert.equal(checks,1)
    await settings({}, {autoCheck:true})
    assert.equal(liveTimers.size,2)
    await settings({}, {feedUrl:'https://updates.example.com/'})
    assert.equal(liveTimers.size,0)
    assert.equal(fake.autoInstallOnAppQuit,false,'custom feeds cannot keep automatic installation')
    assert.deepEqual(fake.feed,{provider:'generic',url:'https://updates.example.com/'})
    await settings({}, {feedUrl:''})
    assert.equal(liveTimers.size,2)
    runtime.startPeriodicChecks({cliJob:true})
    assert.equal(liveTimers.size,0,'CLI invocations cannot start periodic checks')
  } finally {
    if(original!==undefined) process.env.PORTABLE_EXECUTABLE_FILE=original
    else delete process.env.PORTABLE_EXECUTABLE_FILE
  }
  console.log('PASS updater IPC: disable after download, live schedule, feed change, CLI eligibility')
}
module.exports = testLivePolicy
if(require.main===module) testLivePolicy().catch(e=>{ console.error(e);process.exitCode=1 })

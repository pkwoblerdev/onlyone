'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { runCodeModeScript } = require('../src/main/code-mode-runner.cjs')

async function testTransactions () {
  const traces = []
  const tx = {
    begin: async () => traces.push('begin'),
    commit: async () => traces.push('commit'),
    rollback: async () => { traces.push('rollback'); return true }
  }
  const base = { workspaceRoots: [__dirname], transaction: tx }
  const partial = await runCodeModeScript({
    ...base,
    handlers: {
      write_file: async () => ({ success: true }),
      edit_file: async () => ({ success: false, error: 'edit mismatch' })
    },
    script: "await tools.write_file({path:'a'}); await tools.edit_file({path:'b'}); return 'done'"
  })
  assert.equal(partial.success, false, 'a failed host mutation cannot be reported as a successful batch')
  assert.equal(partial.rolledBack, true)
  assert.equal(partial.changesWorkspace, true)
  assert.deepEqual(partial.changedFiles, ['a', 'b'])
  assert.deepEqual(traces, ['begin', 'rollback'])
  traces.length = 0

  const controller = new AbortController()
  let started
  const startedPromise = new Promise(resolve => { started = resolve })
  let release
  const gate = new Promise(resolve => { release = resolve })
  const pending = runCodeModeScript({
    ...base, signal: controller.signal,
    handlers: { write_file: async () => { started(); await gate; traces.push('write'); return { success: true } } },
    script: "await tools.write_file({path:'a'})"
  })
  await startedPromise
  controller.abort()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(traces.includes('rollback'), false, 'never undo while a host mutation is still in flight')
  release()
  const interrupted = await pending
  assert.deepEqual(traces, ['begin', 'write', 'rollback'])
  assert.equal(interrupted.success, false)
  assert.equal(interrupted.rolledBack, true)
  traces.length = 0

  const commitFailure = await runCodeModeScript({
    ...base, transaction: { ...tx, commit: async () => { throw Error('commit failed') } },
    handlers: { write_file: async () => ({ success: true }) },
    script: "await tools.write_file({path:'a'})"
  })
  assert.equal(commitFailure.success, false)
  assert.match(commitFailure.error, /commit failed/i)
  assert.equal(commitFailure.rolledBack, true)
  const external = await runCodeModeScript({
    ...base, handlers: {
      write_file: async () => ({ success: true }), mcp_call: async () => ({ success: true })
    },
    script: "await tools.write_file({path:'a'});await tools.mcp_call({name:'fixture'});throw Error('stop')"
  })
  assert.equal(external.externalEffectsPossible, true)
  assert.equal(external.localRolledBack, true)
  assert.equal(external.rolledBack, false, 'unknown external effects must never count as a full rollback')
  const starts = []
  const ordered = await runCodeModeScript({ ...base,
    handlers:{write_file:async ({path}) => { starts.push(path); if (path === 'a') throw Error('first write failed'); return {success:true} }},
    script:"await Promise.all([tools.write_file({path:'a'}), tools.write_file({path:'b'})])" })
  assert.equal(ordered.success,false)
  assert.deepEqual(starts,['a'],'queued writes are not admitted after an error')
  let sideEffect = false
  const unsupported = await runCodeModeScript({workspaceRoots:[__dirname],handlers:{write_file:async()=>{sideEffect=true}},
    script:"await tools.write_file({path:'a'})"})
  assert.equal(unsupported.success,false)
  assert.equal(sideEffect,false,'local edits require a known rollback strategy')
  const missed = await runCodeModeScript({workspaceRoots:[__dirname],requestId:'scope',reviewSections:{
    rollbackCodeModeEdits:async()=>({ok:true,files:1})
  },handlers:{write_file:async()=>({success:true})},script:"await tools.write_file({path:'a'})"})
  assert.equal(missed.success,false)
  assert.equal(missed.rolledBack,false,'a missing receipt cannot be hidden behind another restored edit')

  const stop = new AbortController()
  let signalStarted
  const ready = new Promise(resolve => {signalStarted=resolve})
  const signalTest = runCodeModeScript({ ...base, signal:stop.signal, handlers:{write_file:async (_args, options) => {
    return await new Promise(resolve => {
      options.signal.addEventListener('abort',()=>resolve({success:false,error:'host aborted'}),{once:true})
      signalStarted()
    })
  }},script:"await tools.write_file({path:'a'})" })
  await ready
  stop.abort()
  assert.equal((await signalTest).success,false)
  console.log('PASS Code Mode: partial failure, drained cancellation, commit failure, external effects, scoped admission and coverage')
}
module.exports = testTransactions
if (require.main === module) testTransactions().catch(e => { console.error(e); process.exitCode = 1 })

// Use the same pre-write journal writer as the desktop entry point, but route
// its paths and storage to this test's temporary profile.
function makeRecorder (undoDir, requestId, encode) {
  // Isolated fixture: the optional identity encoder uses a matching decoder.
  const testEncode = encode || (text => JSON.stringify({ enc: 'plain', data: Buffer.from(text).toString('base64') }))
  const testDecode = encode ? text => text : raw => Buffer.from(JSON.parse(raw).data, 'base64').toString('utf8')
  const mainPath = path.join(__dirname, '../src/main/main.js')
  const src = fs.readFileSync(mainPath, 'utf8')
  const start = src.indexOf('async function snapshotBeforeWrite(')
  assert.ok(start >= 0)
  const fn = src.slice(start).match(/^[\s\S]*?\r?\n\}/)[0]
  const root = path.join(undoDir, requestId)
  const record = async (_id, entry, prepare) => {
    fs.mkdirSync(root, { recursive: true })
    const file = path.join(root, 'manifest.json')
    const manifest = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { requestId, entries: [] }
    await prepare()
    manifest.entries.push(entry)
    fs.writeFileSync(file, JSON.stringify(manifest))
  }
  const write = new Function('require', 'fs', 'undoRoot', 'contentFingerprint', 'recordUndoEntry', 'join', 'crypto', 'encodeUndoBackup', 'decodeUndoBackup',
    'return (' + fn + ')')(require('node:module').createRequire(mainPath), fs.promises, () => root,
      text => crypto.createHash('sha256').update(text).digest('hex'), record, path.join, crypto,
      testEncode, testDecode)
  return (target, existed, previous, next) => write(requestId, target, existed, previous, next)
}
module.exports.makeRecorder = makeRecorder

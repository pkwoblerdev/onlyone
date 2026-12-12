'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const bulkStore = require('../src/main/bulk-store.js')
const taskStateLib = require('../src/main/task-state.cjs')
const completion = require('../src/main/agent-completion.js')
const reviewSections = require('../src/main/review-sections.cjs')
const { createRemoteIpc } = require('../src/main/remote-ipc.js')

const plainCodec = {
  encode: v => ({ data: v }),
  decode: b => JSON.parse(b.data)
}

test('Blocker 1A: interrupted first migration with empty shard dir recovers legacy history instead of returning []', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oo-b1a-'))
  try {
    const legacyData = new Map([['chats', [{ id: 'c1', title: 'Saved chat 1' }, { id: 'c2', title: 'Saved chat 2' }]]])
    // Simulate crash right after creating data/chats/ before writing index.json
    fs.mkdirSync(path.join(dir, 'chats'), { recursive: true })
    const store = bulkStore.create({
      dir,
      ...plainCodec,
      shardKeys: ['chats'],
      legacy: {
        has: k => legacyData.has(k),
        read: (k, fb) => (legacyData.has(k) ? legacyData.get(k) : fb),
        drop: k => legacyData.delete(k)
      }
    })
    const got = store.get('chats', [])
    assert.equal(got.length, 2, 'Must recover all 2 chats from legacy instead of opening empty list')
    assert.deepEqual(got.map(c => c.id), ['c1', 'c2'])
    assert.equal(legacyData.has('chats'), false, 'Legacy should be dropped only after clean migration succeeds')
    assert.equal(fs.existsSync(path.join(dir, 'chats', 'index.json')), true, 'index.json must exist after recovery')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Blocker 1B: interrupted first migration with partial shard file before index.json recovers full legacy history', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oo-b1b-'))
  try {
    const legacyData = new Map([['chats', [{ id: 'c1', title: 'First' }, { id: 'c2', title: 'Second' }]]])
    fs.mkdirSync(path.join(dir, 'chats'), { recursive: true })
    // Simulate partial shard written before crash (no index.json yet)
    fs.writeFileSync(path.join(dir, 'chats', '0000000000000000000000000000000000000000000000000000000000000001.json'),
      JSON.stringify({ data: JSON.stringify({ id: 'c1', title: 'First' }) }), 'utf8')
    const store = bulkStore.create({
      dir,
      ...plainCodec,
      shardKeys: ['chats'],
      legacy: {
        has: k => legacyData.has(k),
        read: (k, fb) => (legacyData.has(k) ? legacyData.get(k) : fb),
        drop: k => legacyData.delete(k)
      }
    })
    const got = store.get('chats', [])
    assert.equal(got.length, 2, 'Must recover complete legacy history (2 chats), not partial 1 shard')
    assert.deepEqual(got.map(c => c.id), ['c1', 'c2'])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('Blocker 2A: cleanTaskState invalidates confirmed->stale when mandatory checkKey only has judge evidence', () => {
  const checkKey = require('node:crypto').createHash('sha256').update('command:npm-test').digest('hex')
  const cleaned = taskStateLib.cleanTaskState({
    inputs: { workspace: 1 },
    evidence: [{ id: 't.e1', source: 'judge', verdict: 'pass', inputs: { workspace: 1 }, requirementIds: ['r1'] }],
    requirements: [{ id: 'r1', expected: 'Run unit tests', checkKey, required: true, state: 'confirmed', confirmedBy: 't.e1' }]
  })
  assert.equal(cleaned.requirements[0].state, 'stale', 'Judge proof must not satisfy mandatory checkKey across restore')
})

test('Blocker 2B: main.js final completion status never reports ok/done when mandatory requirement is stale', () => {
  const checkKey = require('node:crypto').createHash('sha256').update('command:npm-test').digest('hex')
  const ts = taskStateLib.createTaskState()
  ts.setInput('workspace', 1)
  ts.require({ id: 'r1', expected: 'Tests pass', checkKey, required: true })
  ts.move('r1', 'in_progress')
  ts.move('r1', 'verifying')
  ts.addEvidence({ source: 'command', verdict: 'pass', requirementIds: ['r1'], coverage: 'npm test' })
  assert.equal(ts.complete(null), true)
  ts.bumpInput('workspace', 'edited file after test')
  assert.equal(ts.get('r1').state, 'stale')
  assert.equal(ts.complete(null), false)
  const gapRes = completion.completionGaps({ task: ts.remainder(null) })
  assert.equal(gapRes.gaps.length > 0, true)
  assert.match(gapRes.gaps[0], /устарел/i)

  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
  const tailIdx = mainSrc.lastIndexOf("sendToWindow(event, 'message-complete', { requestId: payload.requestId,")
  assert.ok(tailIdx > 0)
  const slice = mainSrc.slice(tailIdx - 900, tailIdx)
  assert.match(slice, /finalReadiness === false/, 'main.js must mark turn incomplete if required evidence is stale or absent')
})

test('Blocker 2C: review-sections tracks same-size same-mtime in-place binary file modification', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oo-b2c-'))
  const undoDir = path.join(dir, '_undo')
  const wsDir = path.join(dir, 'ws')
  fs.mkdirSync(wsDir, { recursive: true })
  try {
    const binFile = path.join(wsDir, 'logo.bin')
    const buf1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03])
    const buf2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xee, 0xdd])
    fs.writeFileSync(binFile, buf1)
    const fixedTime = new Date(1700000000000)
    fs.utimesSync(binFile, fixedTime, fixedTime)

    const svc = reviewSections.create({
      fs: fs.promises,
      rootOf: reqId => path.join(undoDir, reqId),
      locked: async (_root, fn) => fn(),
      resolveFile: p => p,
      display: p => path.relative(wsDir, p),
      decodeBackup: s => s,
      encodeBackup: s => s,
      redact: s => s,
      active: () => false
    })

    const cmd = await svc.beginCommand({ requestId: 'req_bin_1', command: 'mutate-bin', roots: [wsDir], cwd: wsDir })
    // Overwrite binary file with exact same size and restore exact same mtime
    fs.writeFileSync(binFile, buf2)
    fs.utimesSync(binFile, fixedTime, fixedTime)

    const fin = await cmd.finish({ status: 'done' })
    assert.equal(fin.ok, true)
    assert.equal(fin.unavailable, 1, 'Same-size same-mtime binary modification must be recorded in unavailable changes')
    assert.equal(fin.reviewCoverage, 'partial')
    assert.equal(fin.changesWorkspace, true)

    const blockedDir = path.join(wsDir, 'not-readable')
    fs.mkdirSync(blockedDir)
    const noCoverage = reviewSections.create({
      fs: { ...fs.promises, async readdir(dir, opts) {
        if (dir === blockedDir) throw Error('unreadable synthetic directory')
        return fs.promises.readdir(dir, opts)
      } },
      rootOf: reqId => path.join(undoDir, reqId), locked: async (_root, fn) => fn(),
      resolveFile: p => p, display: p => path.relative(wsDir, p),
      decodeBackup: s => s, encodeBackup: s => s, redact: s => s, active: () => false
    })
    const unreadable = await noCoverage.beginCommand({ requestId: 'req_incomplete', command: 'npm test', cwd: wsDir, roots: [wsDir] })
    const missing = await unreadable.finish({ status: 'done' })
    assert.deepEqual({ coverage: missing.reviewCoverage, changed: missing.changesWorkspace }, { coverage: 'partial', changed: false })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})


test('command process outcome cannot stand in for complete comparison, foreground or promoted', async () => {
  const { createCheckpointStore } = require('../src/main/run-checkpoints')
  const { commandVerificationKey } = require('../src/main/verification.cjs')
  const src = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
  const range = (start, end) => src.slice(src.indexOf(start), src.indexOf(end, src.indexOf(start)))
  const finish = Function('reviewed', 'result', `
    const queueReport = {}, queued = null, latency = { write() {} }, sendToWindow = () => {}, event = {}, requestId = 'office', cwd = 'office-fixture', relativeDisplay = x => x
    return (async () => {
      ${range('  async function recordCompletion(terminal)', '  if (result.async) {\n    const completion = result.completion')}
      if (result.async) return result.completion.then(recordCompletion);
      ${range('  if (result.failedToStart) return', '\n}')}
    })()
  `)
  const evidence = Function('checkpointAction', 'rawResult', 'pendingCommand', `
    const result = rawResult, innerResult = null
    ${range('      let verificationEvidence = null', '      if (!heldBack && !notDurable && toolAllowed && fileBoundary.ok && !preHookBlocked && toolName')}
    return terminalCommand ? terminalCommand.then(() => verificationEvidence) : verificationEvidence
  `)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oo-command-coverage-'))
  const check = { command: 'npm test', cwd: 'office-fixture' }
  const exit = { ok: true, exitCode: 0, ms: 14, output: 'ok' }
  const comparisons = [
    { reviewCoverage: 'complete', ok: true, changedFiles: [], unavailable: 0, snapshot: true },
    { reviewCoverage: 'partial', ok: true, changedFiles: [], unavailable: 1, snapshot: false, changesWorkspace: true },
    { reviewCoverage: 'complete', ok: true, changedFiles: [{ label: 'totals.txt', action: 'updated' }], unavailable: 0, snapshot: true, changesWorkspace: true },
    { ok: false, reason: 'Snapshot budget exceeded' },
    Error('Test fixture comparison failure')
  ]
  try {
    let count = 0
    const store = createCheckpointStore({ dir })
    for (const [i, comparison] of comparisons.entries()) {
      for (const promoted of [false, true]) {
        const run = store.start({ runId: (++count).toString(16).padStart(8, '0') })
        const task = run.task()
        task.require({ id: 'totals', expected: 'Totals match', checkKey: commandVerificationKey(check) })
        task.move('totals', 'in_progress')
        task.move('totals', 'verifying')
        const action = run.begin('run_command', check)
        const reviewed = { async finish() { if (comparison instanceof Error) throw comparison; return comparison } }
        const result = await finish(reviewed, promoted ? { async: true, completion: Promise.resolve(exit) } : exit)
        const record = await evidence(action, promoted ? { cwd: check.cwd } : result, promoted ? Promise.resolve(result) : null)
        assert.equal(record.verdict, i === 0 ? 'pass' : 'unknown', 'comparison ' + i + '/' + promoted)
        assert.equal(task.complete(null), i === 0, 'comparison ' + i + '/' + promoted)
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})


test('interrupted acceptance carries blocker and evidence scope across checkpoint reload', () => {
  const { createCheckpointStore } = require('../src/main/run-checkpoints')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oo-team-restart-'))
  try {
    const runId = 'c0ffee00'
    const checkpoint = createCheckpointStore({ dir }).start({ runId })
    const teamBlocker = checkpoint.task().addTeamIssue('Subtotal not submitted')
    assert.equal(checkpoint.saveTask(), true)
    assert.equal(checkpoint.close({ interrupted: true }).runId, runId)
    const reopenedStore = createCheckpointStore({ dir })
    const [saved] = reopenedStore.interrupted()
    assert.notEqual(saved.effectReview, true, 'incomplete acceptance is continuable, not an external effect review')
    const next = reopenedStore.start({ runId: 'c0ffee01', carriedTask: saved.task })
    const state = next.task()
    assert.equal(state.get(teamBlocker).state, 'blocked')
    const key = 'a'.repeat(64)
    const earlier = state.beginAction({ tool: 'run_command', target: 'npm test', verification: true })
    next.syncPlan([{ id: teamBlocker, title: 'Recount subtotal', status: 'done', detail: 'Subtotal has been computed against B.', checkKey: key }], 1)
    assert.equal(state.get(teamBlocker).state, 'blocked', 'only current coordinator may submit replacement')
    next.syncPlan([{ id: teamBlocker, title: 'Recount subtotal', status: 'done', detail: 'Subtotal has been computed against B.', checkKey: key }], 0)
    assert.equal(state.get(teamBlocker).state, 'verifying')
    assert.deepEqual(state.verificationTarget(key, earlier.id), [], 'late binding does not adopt earlier launch')
    const current = state.beginAction({ tool: 'run_command', target: 'npm test', verification: true })
    assert.deepEqual(state.verificationTarget(key, current.id), [teamBlocker])
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('Blocker 3: remote-ipc flushes conversations to disk before answering chat.get / chat.send to mobile', async () => {
  let flushCalls = 0
  let shouldFailFlush = false
  let ipcListeners = {}
  const win = {
    webContents: {
      send: (channel, payload) => {
        if (channel === 'remote-request') {
          setImmediate(() => {
            ipcListeners['remote-reply']?.(null, { id: payload.id, result: { id: 'c1', messages: [{ role: 'user', content: 'hi' }] } })
          })
        }
      }
    }
  }
  const ipcMain = {
    on: (ch, fn) => { ipcListeners[ch] = fn },
    handle: () => {}
  }
  const remote = createRemoteIpc({
    app: { getPath: () => os.tmpdir(), getVersion: () => '1.5.0-beta', isPackaged: false },
    crypto: require('node:crypto'),
    dialog: {},
    ipcMain,
    fsSync: fs,
    join: path.join,
    createRemoteControl: () => ({}),
    relayUrl: '',
    taskWindow: () => win,
    tr: s => s,
    safeStorageAvailable: () => false,
    protectStore: s => s,
    unprotectStore: s => s,
    unwrapProtectedBytes: b => b,
    pendingApprovals: new Map(),
    pendingQuestions: new Map(),
    activeAbortControllers: new Map(),
    flushConversations: async () => {
      flushCalls++
      if (shouldFailFlush) throw new Error('disk full')
    }
  })
  remote.registerIpc()

  const res = await remote.askRendererDurable('chat.get', { id: 'c1' })
  assert.equal(res.id, 'c1')
  assert.equal(flushCalls >= 2, true, 'chat.get must flush before and after asking renderer')

  shouldFailFlush = true
  await assert.rejects(() => remote.askRendererDurable('chat.send', { id: 'c1', text: 'hello' }), /disk full/)
})

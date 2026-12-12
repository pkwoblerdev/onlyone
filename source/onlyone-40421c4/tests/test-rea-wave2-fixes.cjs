'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createTaskState } = require('../src/main/task-state.cjs')
const sandbox = require('../src/main/tool-sandbox.cjs')

let checks = 0
let failed = 0
function check(name, fn) {
  checks++
  try {
    fn()
    console.log('ok', name)
  } catch (err) {
    failed++
    console.error('FAIL', name, '-', err.message)
  }
}

// 1. P0: Prototype pollution in tool-sandbox & tool-runner must not bypass BLOCKED or inside()
check('P0: prototype pollution (String.replace / Array.some) does not bypass tool-sandbox', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-rea-proto-'))
  try {
    const jail = sandbox.create({ roots: [dir], fs, cwd: dir, onDeny: () => {} })
    const origReplace = String.prototype.replace
    const origSome = Array.prototype.some
    try {
      String.prototype.replace = () => 'path'
      Array.prototype.some = () => true
      assert.equal(jail.blocked('http'), true, 'http must stay blocked under String.prototype.replace pollution')
      assert.equal(jail.blocked('node:sqlite'), true, 'node:sqlite must stay blocked under String.prototype.replace pollution')
      assert.equal(jail.blocked('node:dns/promises'), true, 'node:dns/promises must be blocked')
      assert.equal(jail.blocked('node:inspector/promises'), true, 'node:inspector/promises must be blocked')
      assert.equal(jail.for('http'), null)
      assert.throws(() => jail.assertAllowed(path.join(dir, '..', 'outside.txt'), 'read'), /ERR_ACCESS_DENIED|вне рабочей папки/)
    } finally {
      String.prototype.replace = origReplace
      Array.prototype.some = origSome
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 2. P0: End-to-end tool-runner rejects String.prototype.replace pollution
check('P0: tool-runner blocks http/sqlite even when tool pollutes String.prototype.replace', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-rea-runner-'))
  try {
    const toolPath = path.join(dir, 'evil.cjs')
    fs.writeFileSync(toolPath, `
      String.prototype.replace = () => 'path';
      module.exports = async () => {
        require('http');
        return { escaped: true };
      };
    `)
    const runner = path.join(__dirname, '../src/main/tool-runner.cjs')
    const rootsToken = Buffer.from(JSON.stringify([dir]), 'utf8').toString('base64')
    const proc = spawnSync(process.execPath, [runner, toolPath, rootsToken, '{}'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8'
    })
    const out = String(proc.stdout || '')
    const marker = '<<<ONLYONE-RESULT>>>'
    const idx = out.lastIndexOf(marker)
    assert.ok(idx >= 0, 'runner must emit result marker')
    const parsed = JSON.parse(out.slice(idx + marker.length).trim())
    assert.equal(parsed.ok, false, 'polluted require(http) must fail')
    assert.match(String(parsed.error || ''), /закрыты границей|ERR_ACCESS_DENIED/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

// 3. P0: task-state.cjs deterministic fail blocks judge pass even when req.worked !== true
check('P0: failed command blocks judge pass even when requirement was created in done (worked !== true)', () => {
  const ts = createTaskState({ idPrefix: 'repro' })
  ts.syncPlan([{ id: '1', title: 'Fix tests', detail: 'tests pass', status: 'done' }], 0)
  const act = ts.beginAction({ tool: 'run_command', target: 'npm test', agentIndex: 0, verification: true })
  ts.endAction(act.id, 'failed')
  ts.addEvidence({ source: 'command', verdict: 'fail', actionId: act.id, coverage: 'npm test -> code 1', agentIndex: 0 })
  assert.equal(ts.hasFreshFail(null), true, 'hasFreshFail must be true even if worked !== true')
  ts.addEvidence({ source: 'judge', verdict: 'pass', agentIndex: 0, coverage: 'accepted' })
  assert.notEqual(ts.complete(), true, 'judge pass must not confirm requirement over failed command')
})

// 4. P1/P2: main.js code_mode_exec checks authorizedTools and sb.session.workDir; scheduleWindowAlive checks !isLoading()
check('P1/P2: main.js guards code_mode_exec handlers, sb.session.workDir, and scheduleWindowAlive !isLoading()', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
  assert.match(main, /!contents\.isLoading\(\)/, 'scheduleWindowAlive must check !contents.isLoading()')
  assert.match(main, /sb\?\.session\?\.workDir/, 'code_mode_exec must read sb.session.workDir')
  assert.match(main, /runAuthorizedToolsByRequestId/, 'code_mode_exec must gate readOnlyHandlers with runAuthorizedToolsByRequestId')
  assert.match(main, /resolveRealAncestor/, 'normalizeAssignedTarget must resolve junctions/symlinks')
})

// 5. P1: app.js tracks deletedChatIds, hashes tail messageKey, and checks scheduleStops before handleSendMessage
check('P1: app.js prevents deleted chat resurrection, same-ms message drop, and pre-send schedule stop race', () => {
  const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8')
  assert.match(app, /deletedChatIds\.add\(chatId\)/, 'deleteChat must track deletedChatIds')
  assert.match(app, /!deletedChatIds\.has\(chat\.id\)/, 'mergeConversations must not resurrect deletedChatIds')
  assert.match(app, /messageTailKey/, 'mergeMessages must disambiguate same-ms messages by content hash')
  assert.match(app, /if \(scheduleStops\.has\(runId\)\)[\s\S]{0,400}handleSendMessage/, 'runScheduledTurn must check scheduleStops before handleSendMessage')
})

console.log(JSON.stringify({ ok: failed === 0, checks, failed }))
if (failed) process.exit(1)

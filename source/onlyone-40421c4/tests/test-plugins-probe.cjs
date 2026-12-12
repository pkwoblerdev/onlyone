'use strict'
// A local first-party fixture only. Use the same execution policy, checkpoint
// and main-process service as the app, without opening Electron or any worker.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { test } = require('node:test')
const { createExecutionToolPolicy } = require('../src/main/agent-tool-policy.cjs')
const { createCheckpointStore } = require('../src/main/run-checkpoints.js')
const { register } = require('../src/main/plugins-ipc.cjs')

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-probe-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  let time = 1700000000000
  const now = () => time
  const handlers = new Map()
  const main = register({ profileDir: dir, isMain: () => true, now,
    ipcMain: { handle: (name, fn) => handlers.set(name, fn) } })
  const probe = main.builtinProbe
  assert.ok(probe, 'main service has an internal, non-IPC fixture')
  assert.equal([...handlers.keys()].some(name => /probe|invoke|start|exec/.test(name)), false)
  const store = createCheckpointStore({ dir, now })
  const checkpoint = store.start({ runId: randomUUID(), chatId: 'probe', ask: 'local fixture' })
  const scope = (signal) => {
    const value = createExecutionToolPolicy({ permission: 'ask', signal })
    value.setTools([probe.tool])
    return value
  }
  const prepare = (owner, extra = {}) => {
    const prepared = probe.prepare(owner, { checkpoint, agentIndex: 2, ...extra })
    assert.equal(prepared.ok, true)
    assert.equal(prepared.ticket.executionId, owner.executionId)
    assert.ok(Object.isFrozen(prepared.ticket))
    return prepared.ticket
  }
  const ready = (owner, extra) => {
    const ticket = prepare(owner, extra)
    assert.equal(probe.decide(owner, ticket, true).ok, true)
    assert.equal(probe.status(owner), 'ready')
    return ticket
  }
  return { probe, checkpoint, scope, prepare, ready, store, advance: ms => { time += ms } }
}

test('nothing runs on discovery, existing scope and explicit one-use consent are both required', async t => {
  const { probe, checkpoint, scope, prepare } = fixture(t)
  assert.equal(probe.prepare({}).code, 'execution_scope_unavailable')
  const noTool = scope()
  noTool.setTools([])
  assert.equal(probe.prepare(noTool).code, 'tool_not_allowed')
  const a = scope()
  assert.equal(probe.status(a), 'not-started')
  const ticket = prepare(a)
  assert.equal(probe.status(a), 'awaiting-consent')
  assert.equal(probe.prepare(a, { checkpoint }).ok, false)
  assert.equal((await probe.invoke(a, ticket)).code, 'approval-required')
  assert.equal(probe.decide(scope(), ticket, true).ok, false)
  assert.equal(probe.decide(a, { ...ticket }, true).ok, false)
  assert.equal(probe.decide(a, ticket, 'true').ok, false)
  assert.equal(probe.status(a), 'denied')
  assert.equal(probe.decide(a, ticket, true).ok, false)
  assert.deepEqual(checkpoint.snapshot().actions, [])
})

test('one accepted call, durable start and terminal receipt; no worker, model or IPC execution route', async t => {
  const { scope, probe, ready, checkpoint, store } = fixture(t)
  const a = scope()
  const ticket = ready(a)
  const first = probe.invoke(a, ticket)
  assert.equal(probe.status(a), 'running')
  assert.equal(store.interrupted()[0].unknown[0].tool, probe.tool)
  const duplicate = probe.invoke(a, ticket)
  const result = await first
  assert.equal(result.ok, true)
  assert.equal(result.receipt.executionId, a.executionId)
  assert.equal(result.receipt.outcome, 'done')
  assert.equal(result.receipt.actionId, checkpoint.snapshot().actions[0].taskActionId)
  assert.equal(result.receipt.digest, ticket.digest)
  assert.deepEqual(result.receipt.usage, { modelRequests: 0, tokens: 0 })
  assert.equal((await duplicate).ok, false)
  assert.equal((await probe.invoke(a, ticket)).ok, false)
  assert.equal(probe.status(a), 'done')
  const actions = checkpoint.snapshot().actions
  assert.equal(actions.length, 1)
  assert.equal(actions[0].agentIndex, 2)
  assert.equal(actions[0].status, 'done')
  assert.equal(store.interrupted()[0].done.length, 1)
  assert.equal(require.cache[require.resolve('../tools/plugin/host.cjs')], undefined)
})

test('a second executor cannot replay an unresolved opaque action in the same run', async t => {
  const { scope, probe, ready, checkpoint } = fixture(t)
  const a = scope(), b = scope()
  const first = probe.invoke(a, ready(a))
  const ticket = ready(b, { agentIndex: 3 })
  const second = probe.invoke(b, ticket)
  assert.equal((await second).code, 'admission-denied')
  assert.equal((await first).ok, true)
  assert.equal((await probe.invoke(b, ticket)).ok, false)
  assert.deepEqual(checkpoint.snapshot().actions.map(action => [action.agentIndex, action.status]), [[2, 'done']])
})

test('revoke during a pending call is scoped, final and independent of another run', async t => {
  const { scope, probe, ready, checkpoint, store } = fixture(t)
  const a = scope()
  const b = scope()
  const other = store.start({ runId: randomUUID(), chatId: 'independent-probe', ask: 'second local fixture' })
  const first = probe.invoke(a, ready(a))
  const second = probe.invoke(b, ready(b, { checkpoint: other, agentIndex: 3 }))
  probe.revoke(a)
  assert.equal(probe.status(a), 'revoked')
  assert.equal((await first).code, 'revoked')
  assert.equal((await second).ok, true)
  assert.equal(probe.prepare(a, { checkpoint }).ok, false)
  assert.deepEqual(checkpoint.snapshot().actions.map(action => action.status), ['denied'])
  assert.deepEqual(other.snapshot().actions.map(action => action.status), ['done'])
})

test('revocation before permission is granted blocks both first admission and old pending tickets', async t => {
  const { scope, probe, checkpoint, prepare } = fixture(t)
  const first = scope()
  probe.revoke(first)
  assert.equal(probe.status(first), 'revoked')
  assert.equal(probe.prepare(first, { checkpoint }).code, 'revoked')
  const second = scope()
  const ticket = prepare(second)
  probe.revoke(second)
  assert.equal(probe.decide(second, ticket, true).code, 'revoked')
  assert.equal((await probe.invoke(second, ticket)).code, 'revoked')
  assert.deepEqual(checkpoint.snapshot().actions, [])
})

test('abort of an individual call wins over the no-op result and cannot be replayed', async t => {
  const { scope, probe, checkpoint, ready } = fixture(t)
  const a = scope()
  const abort = new AbortController()
  const ticket = ready(a, { signal: abort.signal })
  const pending = probe.invoke(a, ticket)
  abort.abort()
  assert.equal((await pending).code, 'execution_cancelled')
  assert.equal((await probe.invoke(a, ticket)).code, 'execution_cancelled')
  assert.deepEqual(checkpoint.snapshot().actions.map(action => action.status), ['denied'])
})

test('a failed admission cannot be retried behind the same consent', async t => {
  const { scope, probe, ready } = fixture(t)
  const a = scope()
  let allowed = false
  let started = 0
  const checkpoint = {
    admit: () => ({ allowed }),
    begin() { started++; return { durable: false } },
    saved: () => false
  }
  const ticket = ready(a, { checkpoint })
  assert.equal((await probe.invoke(a, ticket)).code, 'admission-denied')
  allowed = true
  assert.equal((await probe.invoke(a, ticket)).ok, false)
  assert.equal(started, 0)
  const b = scope()
  assert.equal((await probe.invoke(b, ready(b, { checkpoint }))).code, 'not-durable')
  assert.equal(started, 1)
})

test('stop closes admission and pending calls before late results, no silent restart', async t => {
  const { scope, probe, ready, prepare, checkpoint } = fixture(t)
  const a = scope()
  const b = scope()
  const c = scope()
  const pending = probe.invoke(a, ready(a))
  const waiting = prepare(b)
  const armed = ready(c)
  probe.stop()
  probe.stop()
  assert.equal(probe.decide(b, waiting, true).code, 'stopped')
  assert.equal((await probe.invoke(c, armed)).code, 'stopped')
  assert.equal((await pending).code, 'stopped')
  assert.equal(probe.prepare(scope(), { checkpoint }).code, 'stopped')
  assert.deepEqual([a, b, c].map(owner => probe.status(owner)), ['stopped', 'stopped', 'stopped'])
  assert.deepEqual(checkpoint.snapshot().actions.map(action => action.status), ['denied'])
})

test('approval expires; closing the scope, cancelling or removing the tool cancels admission', async t => {
  const { scope, probe, ready, advance, checkpoint } = fixture(t)
  for (const [stop, code] of [
    [(owner, controller) => controller.abort(), 'execution_cancelled'],
    [owner => owner.close(), 'execution_scope_unavailable'],
    [owner => owner.setTools([]), 'tool_not_allowed'],
    [() => advance(31_000), 'expired']
  ]) {
    const controller = new AbortController()
    const owner = scope(controller.signal)
    const ticket = ready(owner)
    stop(owner, controller)
    assert.equal((await probe.invoke(owner, ticket)).code, code)
  }
  assert.deepEqual(checkpoint.snapshot().actions, [])
})

test('no effect without a durable start; never report success on a lost terminal receipt', async t => {
  const { probe, scope, ready, checkpoint } = fixture(t)
  const a = scope()
  checkpoint.close()
  assert.equal((await probe.invoke(a, ready(a))).ok, false)
  const b = scope()
  const recording = { admit: () => ({ allowed: true }), saved: () => false,
    begin: () => ({ durable: true, actionId: 'lost', end() {} }) }
  const lost = await probe.invoke(b, ready(b, { checkpoint: recording }))
  assert.equal(lost.ok, false)
  assert.equal(lost.code, 'unconfirmed')
  assert.equal(probe.status(b), 'unknown')
})

'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')

const { createAttemptGuard, reservationId } = require('../src/main/budget-runtime.cjs')

test('BETA2-1: createAttemptGuard does not throw on no_budget (first.id === null) or attempt 1 without first', () => {
  const calls = []
  const fakeBudget = {
    reserve (input) {
      calls.push(input)
      return { ok: true, enabled: true, id: reservationId({ runId: 'r1', ...input }) }
    },
    settle () { return { ok: true } }
  }

  // Case A: no_budget reservation passed as first ({ ok: true, enabled: false, id: null })
  const guardNoBudget = createAttemptGuard(fakeBudget, { kind: 'chat', step: 0, attempt: 0 }, { ok: true, enabled: false, id: null })
  const a1 = guardNoBudget.before()
  const a2 = guardNoBudget.before()
  assert.equal(a1.ok, true)
  assert.equal(a1.enabled, false)
  assert.equal(a2.ok, true)
  assert.equal(a2.enabled, false)
  assert.equal(calls.length, 0)

  // Case B: first is null -> attempt 1 uses transport: null, attempt 2 uses transport: 2
  const guardFresh = createAttemptGuard(fakeBudget, { kind: 'chat', step: 0, attempt: 0 }, null)
  const b1 = guardFresh.before()
  const b2 = guardFresh.before()
  assert.equal(b1.ok, true)
  assert.equal(b2.ok, true)
  assert.equal(calls[0].transport, null)
  assert.equal(calls[1].transport, 2)
})

test('BETA2-2: settings privacyGroup block is removed from index.html', () => {
  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8')
  assert.equal(html.includes('id="privacyGroup"'), false)
  assert.equal(html.includes('Чаты, ключи и макеты'), false)
})

test('BETA2-3: sidebar resizer clamps smoothly without auto-snapping into narrow mode', () => {
  const app = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8')
  assert.equal(app.includes('SIDEBAR_SNAP'), false)
  assert.equal(app.includes('const SIDEBAR_MIN = 170'), true)
  assert.equal(app.includes('const SIDEBAR_MAX = 480'), true)
  assert.equal(app.includes('setPointerCapture'), true)
})

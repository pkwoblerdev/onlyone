'use strict'
const assert = require('node:assert/strict')
const { assessSmoke } = require('./run-smoke.cjs')

const launch = { status: 0, signal: null }
const expected = require('./fixtures/smoke-required.json')
const names = expected.ids
assert.equal(names.length, 255, 'review coverage changes against the real window')
assert.equal(new Set(names).size, names.length)
const complete = names.map(name => ({ name, id:name, pass:true }))
const good = complete[0]
const result = { suite: 'renderer', ok: true, checks: complete }
const verdict = checks => assessSmoke({ ...result, checks }, launch)
assert.equal(verdict([good]).green, false, 'a one-check result cannot certify the entire application')
assert.equal(verdict(complete.slice(1)).green, false, 'a missing required check fails')
assert.equal(verdict(complete.concat(good)).green, false, 'duplicate even if every required ID is present')
assert.equal(verdict([good, good, ...complete.slice(2)]).green, false, 'same count but duplicate instead of missing')
for (const patch of [
  { id: '' }, { id: undefined }, { id: 'unknown' }, { id: good.id + ' ' }, { name: ' ' },
  { pass: false }, { pass: 1 }, { skipped: true }, { skipped: 'true' }
]) assert.equal(verdict([{...good,...patch}, ...complete.slice(1)]).green, false, JSON.stringify(patch))
assert.equal(verdict([...complete].reverse()).green, true, 'identity is independent of order')
assert.equal(verdict(complete.concat({name:'unknown',id:'unknown',pass:true})).green, false)

assert.equal(assessSmoke(result, launch).green, true)
assert.equal(assessSmoke({...result, suite:'another'}, launch).green, false)
assert.equal(assessSmoke(result, launch, 'unknown').green, false)
for (const os of expected.platforms) assert.equal(assessSmoke(result, launch, os).green, true)
for (const checks of [undefined, [], {}, [null, ...complete], [{ pass: true }, ...complete]]) {
  assert.equal(verdict(checks).green, false)
}
assert.equal(assessSmoke({ ...result, ok: false }, launch).green, false)
assert.equal(assessSmoke({ ...result, ok: 1 }, launch).green, false)
assert.equal(assessSmoke(result, { status: 0, signal: 'SIGTERM' }).green, false)
assert.equal(assessSmoke(undefined, launch).green, false)
assert.equal(assessSmoke(result, { status: 1 }).green, false)
assert.equal(assessSmoke(result, { status: null, signal: 'SIGTERM' }).green, false)
assert.equal(assessSmoke(result, { status: 0, error: new Error('test timeout') }).green, false)
console.log('Smoke gate: only complete passing reports from a cleanly exited process pass')

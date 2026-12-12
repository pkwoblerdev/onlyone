'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { createExecutionToolPolicy, checkExecutionTool, checkMcpEffect, scopedCodeMode } = require('../src/main/agent-tool-policy.cjs')

const open = (options = {}, allowed = ['code_mode_exec', 'read_file', 'write_file', 'mcp_sample']) => {
  const scope = createExecutionToolPolicy({ permission: 'ask', ...options })
  scope.setTools(allowed)
  return scope
}
const handlersFor = (scope, invoke, signal) => scopedCodeMode(scope, {
  invoke,
  signal,
  assignmentFileCheck(name, args, assignment) {
    return { ok: name !== 'write_file' || !assignment.assignedFiles || assignment.assignedFiles.includes(args.path) }
  }
})

test('tool scopes deny by default until the host sets an allowlist', () => {
  for (const scope of [undefined, {}, createExecutionToolPolicy({ permission: 'ask' }), open({ permission: 'invalid' })]) {
    assert.equal(checkExecutionTool(scope, 'read_file')?.code, 'execution_scope_unavailable')
    assert.equal(handlersFor(scope, () => assert.fail('denied scope invoked')).ok, false)
  }
  const scope = open({}, [])
  assert.equal(handlersFor(scope, () => assert.fail('denied tool invoked')).code, 'tool_not_allowed')
})

test('interleaved read-only and assigned runs have independent capabilities', async () => {
  const files = ['first.txt']
  const first = open({ assignedFiles: files })
  const readOnly = open({ readOnlyAssignment: true })
  const second = open({ assignedFiles: ['second.txt'] })
  files.push('second.txt')
  assert.equal(new Set([first.executionId, readOnly.executionId, second.executionId]).size, 3)

  const receipts = []
  let release
  const barrier = new Promise(resolve => { release = resolve })
  const a = handlersFor(first, async (tool, args) => { await barrier; receipts.push(['first', tool, args.path]); return { success: true } })
  const b = handlersFor(second, (tool, args) => { receipts.push(['second', tool, args.path]); return { success: true } })
  const ro = handlersFor(readOnly, (tool, args) => { receipts.push(['read-only', tool, args.path]); return { success: true } })
  assert.equal(ro.readOnly, true)
  assert.equal(typeof ro.handlers.write_file, 'undefined')
  assert.equal(typeof a.handlers.mcp_call, 'undefined')
  const pending = a.handlers.write_file({ path: 'first.txt' })
  assert.equal(a.handlers.write_file({ path: 'second.txt' }).code, 'assignment_boundary')
  assert.equal(b.handlers.write_file({ path: 'second.txt' }).success, true)
  assert.equal(ro.handlers.read_file({ path: 'first.txt' }).success, true)
  release()
  await pending
  assert.deepEqual(receipts, [['second', 'write_file', 'second.txt'], ['read-only', 'read_file', 'first.txt'], ['first', 'write_file', 'first.txt']])
})

test('holding a host handler does not preserve closed, revoked or cancelled rights', () => {
  const abort = new AbortController()
  for (const [stop, reason] of [[scope => scope.close(), 'execution_scope_unavailable'],
    [scope => scope.setTools([]), 'tool_not_allowed'], [() => abort.abort(), 'execution_cancelled']]) {
    const scope = open({ signal: abort.signal })
    const mode = handlersFor(scope, () => assert.fail('revoked scope invoked'))
    assert.equal(mode.ok, true)
    stop(scope)
    assert.equal(mode.handlers.read_file({ path: 'note.txt' }).code, reason)
  }
  const callAbort = new AbortController()
  callAbort.abort()
  const mode = handlersFor(open(), () => assert.fail('cancelled call invoked'))
  assert.equal(mode.handlers.read_file({ path: 'note.txt' }, { signal: callAbort.signal }).code, 'execution_cancelled')
})

test('Plan and read-only assignments do not guess that an external MCP call is safe', () => {
  const plan = open({ permission: 'plan' })
  assert.equal(checkMcpEffect(plan, 'mcp_sample').code, 'mcp_effect_unverified')
  assert.equal(checkMcpEffect(open({ readOnlyAssignment: true }), 'mcp_sample').code, 'mcp_effect_unverified')
  assert.equal(handlersFor(plan, () => {}).readOnly, true)
  assert.equal(checkMcpEffect(open({ permission: 'auto' }), 'mcp_sample'), null)
})

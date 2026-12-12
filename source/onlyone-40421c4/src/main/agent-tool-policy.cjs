'use strict'

const { randomUUID } = require('node:crypto')

const executions = new WeakMap()
const permissions = new Set(['ask', 'acceptEdits', 'auto', 'plan'])
const codeReads = ['read_file', 'list_files', 'search_files', 'find_symbol']

function deny(code, error) {
  return { ok: false, success: false, denied: true, code, error }
}

// Do not key capabilities by requestId: several concurrent executors share that UI id.
function createExecutionToolPolicy({ permission, readOnlyAssignment, assignedFiles, signal } = {}) {
  const state = {
    active: permissions.has(permission),
    permission,
    signal,
    assignment: Object.freeze({
      readOnlyAssignment: Boolean(readOnlyAssignment) || permission === 'plan',
      assignedFiles: Array.isArray(assignedFiles) ? Object.freeze([...assignedFiles]) : null
    }),
    allowed: null
  }
  const scope = Object.freeze({
    executionId: randomUUID(),
    setTools(names) {
      if (state.active) state.allowed = Array.isArray(names) ? new Set(names) : null
    },
    close() {
      state.active = false
      state.allowed = null
    }
  })
  executions.set(scope, state)
  return scope
}

function checkExecutionTool(scope, name, signal) {
  const state = executions.get(scope)
  if (signal?.aborted || state?.signal?.aborted) {
    return deny('execution_cancelled', 'Действие не запущено: выполнение остановлено.')
  }
  if (!state?.active || !state.allowed) {
    return deny('execution_scope_unavailable', 'Действие не запущено: полномочия исполнителя отсутствуют или отозваны.')
  }
  if (!state.allowed.has(name)) {
    return deny('tool_not_allowed', 'Инструмент не разрешён для этого исполнителя.')
  }
  return null
}

function checkMcpEffect(scope, name, signal) {
  const unavailable = checkExecutionTool(scope, name, signal)
  if (unavailable) return unavailable
  // Connected servers describe their own tools. Without a trusted read contract,
  // guessing from names or annotations cannot enable a call in a read-only scope.
  if (executions.get(scope).assignment.readOnlyAssignment) {
    return deny('mcp_effect_unverified', 'В режиме только для чтения MCP-вызов не запущен: приложение не может подтвердить отсутствие изменений.')
  }
  return null
}

function scopedCodeMode(scope, { signal, assignmentFileCheck, invoke } = {}) {
  const unavailable = checkExecutionTool(scope, 'code_mode_exec', signal)
  if (unavailable) return unavailable
  if (typeof assignmentFileCheck !== 'function' || typeof invoke !== 'function') {
    return deny('execution_scope_unavailable', 'Не удалось проверить полномочия Code Mode.')
  }

  const { assignment } = executions.get(scope)
  const readOnly = assignment.readOnlyAssignment
  const tools = readOnly ? codeReads : [...codeReads, 'edit_file', 'write_file']
  const handlers = Object.fromEntries(tools.map(name => [name, (args, { signal: callSignal } = {}) => {
    const unavailable = checkExecutionTool(scope, name, signal) || checkExecutionTool(scope, name, callSignal)
    if (unavailable) return unavailable
    const input = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {}
    if (name === 'edit_file') {
      if (input.old_str === undefined && input.old_text !== undefined) input.old_str = input.old_text
      if (input.new_str === undefined && input.new_text !== undefined) input.new_str = input.new_text
    }
    const boundary = assignmentFileCheck(name, input, assignment)
    if (boundary?.ok !== true) {
      return deny('assignment_boundary', boundary?.error || 'Действие не входит в назначенное поручение.')
    }
    return invoke(name, input, callSignal || signal)
  }]))

  // Nested external effects have no separate durable receipt yet. Use a direct,
  // confirmed MCP call instead of advertising an uncontrolled nested effect.
  return { ok: true, readOnly, handlers: Object.freeze(handlers) }
}

module.exports = { createExecutionToolPolicy, checkExecutionTool, checkMcpEffect, scopedCodeMode }

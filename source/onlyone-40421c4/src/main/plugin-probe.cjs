'use strict'
// A deliberately closed first-party fixture. The main process can exercise
// consent and cancellation without publishing a tool, loading a bundle or
// dispatching any user-supplied method, arguments or executable.
const { createHash } = require('node:crypto')
const { checkExecutionTool } = require('./agent-tool-policy.cjs')

const TOOL = 'onlyone_builtin_plugin_noop'
const CONTRACT = Object.freeze({ source: 'builtin', tool: TOOL, version: 1, effect: 'none' })
const DIGEST = createHash('sha256').update(JSON.stringify(CONTRACT)).digest('hex')
const USAGE = Object.freeze({ modelRequests: 0, tokens: 0 })
const deny = code => ({ ok: false, code })

function createBuiltinProbe({ now = Date.now } = {}) {
  // The execution object is the authority, never the ID printed in a receipt.
  // Weak keys keep terminal decisions one-shot without retaining old runs.
  const slots = new WeakMap()
  let stopped = false

  function blocked(scope, slot) {
    if (stopped) return 'stopped'
    if (slot?.reason) return slot.reason
    const code = checkExecutionTool(scope, TOOL, slot?.signal)?.code
    const time = now()
    const reason = code || (slot && (time < slot.issued || time >= slot.ticket.expiresAt) ? 'expired' : null)
    if (reason && slot) {
      slot.reason = reason
      slot.state = reason === 'expired' ? reason : 'denied'
    }
    return reason
  }

  function prepare(scope, { checkpoint, signal, agentIndex = 0 } = {}) {
    const reason = blocked(scope, slots.get(scope))
    if (reason) return deny(reason)
    if (signal?.aborted) return deny('execution_cancelled')
    if (slots.has(scope)) return deny('already-prepared')
    if (!Number.isSafeInteger(agentIndex) || agentIndex < 0 ||
        typeof checkpoint?.admit !== 'function' || typeof checkpoint.begin !== 'function' ||
        typeof checkpoint.saved !== 'function') return deny('checkpoint-required')
    const issued = now()
    const ticket = Object.freeze({ ...CONTRACT, digest: DIGEST, executionId: scope.executionId, expiresAt: issued + 30_000 })
    slots.set(scope, { ticket, issued, checkpoint, signal, agentIndex, state: 'awaiting-consent' })
    return { ok: true, ticket }
  }

  function decide(scope, ticket, accepted) {
    const slot = slots.get(scope)
    const reason = blocked(scope, slot)
    if (reason) return deny(reason)
    if (!slot || slot.ticket !== ticket || slot.state !== 'awaiting-consent') return deny('invalid-ticket')
    if (accepted !== true) {
      slot.state = 'denied'
      return deny('declined')
    }
    slot.state = 'ready'
    return { ok: true }
  }

  async function invoke(scope, ticket) {
    const slot = slots.get(scope)
    const reason = blocked(scope, slot)
    if (reason) return deny(reason)
    if (!slot || slot.ticket !== ticket) return deny('invalid-ticket')
    if (slot.state !== 'ready') return deny('approval-required')
    slot.state = 'running'
    const { checkpoint, agentIndex } = slot
    const target = { name: TOOL + '@1:' + ticket.executionId }
    let action
    try {
      if (checkpoint.admit(TOOL, target, agentIndex)?.allowed !== true) {
        slot.state = 'denied'
        return deny('admission-denied')
      }
      action = checkpoint.begin(TOOL, target, agentIndex)
    } catch { /* a missing durable start is a refusal, not a degraded route */ }
    if (action?.durable !== true || !action.actionId || typeof action.end !== 'function') {
      slot.state = 'denied'
      return deny('not-durable')
    }

    // One cancellation boundary. This is the entire operation: no external
    // call and no callable hook. A revoked permission wins over a late result.
    await Promise.resolve()
    const revoked = blocked(scope, slot)
    const outcome = revoked ? 'denied' : 'done'
    let saved = false
    try {
      action.end(outcome)
      saved = checkpoint.saved() === true
    } catch { /* the final receipt is unconfirmed */ }
    if (!saved) {
      slot.state = 'unknown'
      return deny('unconfirmed')
    }
    if (revoked) return deny(revoked)
    slot.state = 'done'
    return { ok: true, receipt: Object.freeze({ ...ticket, actionId: action.actionId, agentIndex, outcome, usage: USAGE }) }
  }

  function revoke(scope) {
    if (!scope || typeof scope !== 'object') return
    // Also leave a tombstone if the stop beat the first prepare().
    const slot = slots.get(scope) || {}
    slot.reason = 'revoked'
    slot.state = 'revoked'
    slots.set(scope, slot)
  }

  function status(scope) {
    if (stopped) return 'stopped'
    const slot = slots.get(scope)
    if (!slot) return 'not-started'
    if (['awaiting-consent', 'ready', 'running'].includes(slot.state)) blocked(scope, slot)
    return slot.state
  }

  function stop() { stopped = true }

  return Object.freeze({ tool: TOOL, prepare, decide, invoke, revoke, status, stop })
}

module.exports = { createBuiltinProbe }

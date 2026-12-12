'use strict'
const { createHash, randomUUID } = require('node:crypto')
const fail = code => ({ ok:false, code })

// One slot per trusted local scope. Payload never comes back from the renderer.
// The adapter is synchronous: compare durable state, atomically store change +
// receipt, verify both, THEN publish. A receipt is evidence, never authority.
function createLocalProposals ({ now = Date.now, revision, compareAndSave }) {
  let pending = null
  function clear () { pending = null }
  function preview ({ initiator, scope, diff }, payload) {
    clear()
    const base = revision(), createdAt = now()
    if (!initiator || !scope || !diff || !Number.isSafeInteger(base) || base < 0 ||
        !Number.isSafeInteger(createdAt) || !Number.isSafeInteger(createdAt + 300000)) throw Error('invalid-proposal')
    const proposal = { id:randomUUID(), initiator, scope, revision:base, createdAt, expiresAt:createdAt+300000, diff }
    proposal.digest = createHash('sha256').update(JSON.stringify([proposal,payload])).digest('hex')
    pending = structuredClone({ proposal, payload })
    return proposal
  }
  function decide (id, decision) {
    if (!pending || pending.proposal.id !== id) return fail('expired')
    const { proposal, payload } = pending
    clear() // consume before I/O, including refusal, failed writes and re-entry
    if (decision === 'reject') return { ok:true, decision }
    if (decision !== 'approve') return fail('invalid-decision')
    const decidedAt = now()
    if (!Number.isSafeInteger(decidedAt) || decidedAt < proposal.createdAt || decidedAt >= proposal.expiresAt) return fail('expired')
    if (revision() !== proposal.revision) return fail('conflict')
    const { initiator, scope, revision:base, expiresAt, digest } = proposal
    const receipt = { id, initiator, scope, revision:base, expiresAt, digest, decision, decidedAt }
    try {
      const result = compareAndSave(payload, receipt)
      if (!result?.ok) return fail(result?.code || 'write-failed')
      return { ok:true, decision, revision:result.revision }
    } catch { return fail('write-failed') }
  }
  return { preview, decide, clear }
}

module.exports = { createLocalProposals }

/* Durable local draft + one outstanding message per chat. The phone cannot
   replay ambiguously delivered desktop requests: the wire format has no
   idempotency key. Only the enclosing UI can request a new send. */
(function (root) {
  'use strict'

  const states = new Set(['unconfirmed', 'accepted', 'queued', 'not-sent'])
  const empty = () => ({ draft: '', outgoing: null })
  const storageKey = scope => 'composer-v1:' + scope
  const scopeOf = (kind, id, pairId) => kind === 'pc'
    ? ['pc', encodeURIComponent(pairId || ''), encodeURIComponent(id)].join(':')
    : 'own:' + encodeURIComponent(id)

  function create(store) {
    const slots = new Map()
    function run(scope, operation) {
      let slot = slots.get(scope)
      if (!slot) { slot = { tail: Promise.resolve(), value: null }; slots.set(scope, slot) }
      const result = slot.tail.then(async () => {
        if (!slot.value) {
          const saved = await store.get(storageKey(scope), null, { strict: true })
          if (saved && (typeof saved.draft !== 'string' || (saved.outgoing && (
            typeof saved.outgoing.id !== 'string' || typeof saved.outgoing.text !== 'string' || !states.has(saved.outgoing.status)
          )))) throw new Error('Unreadable composer state')
          slot.value = saved || empty()
        }
        const next = operation(slot.value)
        if (next !== slot.value) {
          if (!next.draft && !next.outgoing) await store.remove(storageKey(scope))
          else await store.set(storageKey(scope), next)
          slot.value = next
        }
        return slot.value
      })
      // A failed write must not poison later attempts, nor publish a new state.
      slot.pending = result
      slot.tail = result.then(() => {}, () => {})
      return result
    }
    const changeOutgoing = (scope, id, fn) => run(scope, before => (
      before.outgoing?.id !== id ? before : { ...before, outgoing: fn(before.outgoing) }
    ))
    return {
      whenIdle: () => Promise.all([...slots.values()].map(slot => slot.pending)),
      read: scope => run(scope, before => before),
      draft: (scope, draft) => run(scope, before => before.draft === draft ? before : { ...before, draft }),
      begin: (scope, { id, raw, text, baseline }) => run(scope, before => before.outgoing ? before : {
        draft: before.draft === raw ? '' : before.draft,
        outgoing: { id, text, baseline, status: 'unconfirmed' }
      }),
      status: (scope, id, status) => changeOutgoing(scope, id, outgoing => ({ ...outgoing, status })),
      clear: (scope, id) => changeOutgoing(scope, id, () => null),
      remove: scope => run(scope, () => empty())
    }
  }

  // An ACK is acceptance, not proof of durable history. Do not clear an
  // unconfirmed entry merely because its text resembles something on the PC.
  function visibleAfterAcceptance(outgoing, history) {
    if (!outgoing || !['queued', 'accepted'].includes(outgoing.status)) return false
    const { baseline } = outgoing
    if (!Number.isSafeInteger(baseline) || baseline < 0 || !Number.isSafeInteger(history.offset) || history.offset < 0) return false
    return history.messages.some((item, index) => history.offset + index >= baseline
      && item?.role === 'user' && item.content === outgoing.text)
  }

  root.OnlyoneComposerState = { create, scopeOf, visibleAfterAcceptance }
})(window)

'use strict'

// The turn and call markers survive shallow copies but are never JSON. Opaque
// wire data lives only in this module, not in UI messages, logs or checkpoints.
const turn = Symbol.for('onlyone.providerTurn')
const marker = Symbol('providerPacket')
const pending = new WeakMap()
const issued = new WeakMap()
const signedIds = new WeakMap()
const endpoints = {
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  anthropic: 'https://api.anthropic.com/v1/messages'
}

function invalid() {
  throw new Error('Provider continuation: подпись, вызовы или маршрут изменились. Начните новый ход.')
}

function begin(provider, url, account, body) {
  const model = String(body?.model || '')
  const scope = body?.[turn]
  const supported = endpoints[provider] === url && !!account && !!model && scope && typeof scope === 'object'
  return { provider, scope, route: supported ? JSON.stringify([provider, url, account, model]) : null,
    required: provider === 'gemini' && /^gemini-(?:[3-9]|\d{2,})(?:[.-]|$)/i.test(model),
    signatures: new Map(), blocks: new Map(), stopped: new Set() }
}

function track(response, packet) {
  if (packet.provider === 'gemini' || packet.provider === 'anthropic') pending.set(response, packet)
  return response
}

function observe(response, deltas) {
  const packet = pending.get(response)
  if (packet?.provider !== 'gemini') return
  for (const delta of deltas) {
    const signature = delta?.extra_content?.google?.thought_signature
    if (signature === undefined) continue
    const index = delta.index ?? 0
    if (!Number.isInteger(index) || index < 0 || !signature || typeof signature !== 'string') invalid()
    if (packet.signatures.has(index) && packet.signatures.get(index) !== signature) invalid()
    packet.signatures.set(index, signature)
  }
}

// Keep block positions: thinking may be interleaved with text and tool_use.
function capture(packet, event) {
  const { type, index, content_block: block, delta } = event || {}
  if (type === 'content_block_start') {
    if (!Number.isInteger(index) || index < 0 || packet.blocks.has(index)) invalid()
    packet.blocks.set(index, { ...block })
  } else if (type === 'content_block_stop') {
    packet.stopped.add(index)
  } else if (type === 'content_block_delta') {
    const target = packet.blocks.get(index)
    if (['thinking_delta', 'signature_delta'].includes(delta?.type) &&
      (target?.type !== 'thinking' || packet.stopped.has(index))) invalid()
    if (target && delta?.type === 'thinking_delta') target.thinking = (target.thinking || '') + delta.thinking
    if (target && delta?.type === 'signature_delta') target.signature = (target.signature || '') + delta.signature
    if (target && delta?.type === 'text_delta') target.text = (target.text || '') + delta.text
  }
}

function fingerprint(call) {
  return JSON.stringify([call.id, call.function?.name, call.function?.arguments])
}

function bind(response, calls, finishReason) {
  const packet = pending.get(response)
  pending.delete(response)
  if (!packet || !calls.length) return
  if (packet.required && !packet.signatures.has(0)) invalid()
  const blocks = [...packet.blocks.values()]
  const signed = blocks.some(block => block.type === 'thinking' || block.type === 'redacted_thinking')
  if (!signed && !packet.signatures.size) return
  if (!packet.route || finishReason !== 'tool_calls' || new Set(calls.map(c => c?.id)).size !== calls.length) invalid()
  if (calls.some(c => !c?.id || !c.function?.name) || [...packet.signatures.keys()].some(i => !calls[i])) invalid()
  if (signed) {
    if ([...packet.blocks.keys()].some(i => !packet.stopped.has(i))) invalid()
    const tools = blocks.filter(b => b.type === 'tool_use')
    if (tools.length !== calls.length || tools.some((b, i) => b.id !== calls[i].id)) invalid()
    for (const block of blocks) {
      if (!['thinking', 'redacted_thinking', 'text', 'tool_use'].includes(block.type)) invalid()
      if (block.type === 'thinking' && (!block.signature || typeof block.signature !== 'string')) invalid()
      if (block.type === 'redacted_thinking' && (!block.data || typeof block.data !== 'string')) invalid()
    }
  }
  packet.calls = calls.map(fingerprint)
  const token = Object.freeze({})
  issued.set(token, packet)
  if (!signedIds.has(packet.scope)) signedIds.set(packet.scope, new Set())
  for (const call of calls) {
    signedIds.get(packet.scope).add(call.id)
    call[marker] = token
  }
}

function verify(calls, route) {
  const token = calls.find(c => c?.[marker])?.[marker]
  if (!token) {
    // Serialization is not a continuation: never silently downgrade an issued
    // signed call to an unsigned one or synthesize a replacement signature.
    if (calls.some(c => signedIds.get(route?.scope)?.has(c?.id))) invalid()
    return null
  }
  const packet = issued.get(token)
  if (!packet || !route?.route || packet.scope !== route.scope || packet.route !== route.route ||
    calls.length !== packet.calls.length || calls.some((c, i) => c?.[marker] !== token || fingerprint(c) !== packet.calls[i])) invalid()
  return packet
}

function nativeBlocks(calls, blocks, route) {
  const packet = verify(calls, route)
  if (!packet) return blocks
  const tools = blocks.filter(b => b.type === 'tool_use')
  let i = 0
  return [...packet.blocks.values()].map(block => block.type === 'tool_use' ? tools[i++] : { ...block })
}

// The result sequence belongs to one assistant message, not to the whole
// conversation. Never repair by fabricating success or consuming a later turn.
function ordered(messages, route) {
  const out = []
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    const calls = msg?.role === 'assistant' && Array.isArray(msg.tool_calls) ? msg.tool_calls : []
    if (!calls.length) { out.push(msg); continue }
    const packet = verify(calls, route)
    if (calls.some(c => c?.extra_content?.google?.thought_signature !== undefined || c?.thought_signature !== undefined)) invalid()
    if (route && !['gemini', 'anthropic'].includes(route.provider)) { out.push(msg); continue }
    if (route?.provider === 'gemini' && packet) {
      out.push({ ...msg, tool_calls: calls.map((c, j) => packet.signatures.has(j)
        ? { ...c, extra_content: { google: { thought_signature: packet.signatures.get(j) } } } : c) })
    } else out.push(msg)
    const byId = new Map(), after = []
    const ids = new Set(calls.map(c => c?.id))
    if (ids.size !== calls.length || calls.some(c => !c?.id || !c.function?.name)) invalid()
    while (i + 1 < messages.length && messages[i + 1]?.role !== 'assistant') {
      const next = messages[++i]
      if (next?.role !== 'tool') { after.push(next); continue }
      if (!ids.has(next.tool_call_id) || byId.has(next.tool_call_id)) invalid()
      byId.set(next.tool_call_id, next)
    }
    if (byId.size !== calls.length) invalid()
    out.push(...calls.map(c => byId.get(c.id)), ...after)
  }
  return out
}

module.exports = { begin, track, observe, capture, bind, nativeBlocks, ordered }

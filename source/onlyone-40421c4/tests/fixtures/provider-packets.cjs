'use strict'
// No provider connection: use the real adapter, SSE parser and outgoing payload.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const providers = require('../../src/main/providers')
const main = fs.readFileSync(path.resolve(__dirname, '../../src/main/main.js'), 'utf8')
function section(start, end) {
  const pos = main.indexOf(start)
  const stop = main.indexOf(end, pos + start.length)
  assert(pos >= 0 && stop > pos, start)
  return main.slice(pos, stop)
}
const streamStep = new Function('providers', 'readWithIdleTimeout',
  section('function accumulateToolCallDeltas(', '\n}') + '\n}\n' +
  section('async function streamAgentStep(', '\n}') + '\n}\nreturn streamAgentStep')(providers, reader => reader.read())
const clean = new Function('providers', 'stepResult',
  section('    stepResult.toolCalls = (Array.isArray(', '    payload.runContext?.recordModelCall?.') +
  '\nreturn stepResult.toolCalls')
// Run the actual branches that append tool results, not a reconstruction that
// sets the expected error marker independently of the production code.
const append = new Function('messages', 'call', 'result', 'encodeToolResult',
  "const toolName = 'read_file', shotUrl = '', sheetUrl = '';\n" +
  section("      messages.push({\n        role: 'tool',\n        tool_call_id: call.id,", '      if (browserShot)'))
function forcedResults(calls) {
  const end = main.indexOf('      // Arguments that do not parse')
  const start = main.lastIndexOf("      if (stepAbortController.signal.aborted && stepAbortController.signal.reason === 'forced_by_user') {", end)
  assert(start >= 0 && end > start)
  const branch = main.slice(start, end)
  // Exercise the real row settlement helper as well as the provider branch.
  // Mocking the helper would miss two tool results for the same interrupted call.
  const settle = section('    const settleRow = (call, name, why)', '    // Независимые чтения')
  const rows = []
  const results = new Function('stepResult', 'prefetched', 'encodeToolResult', 'rows',
    "const messages = [], stepAbortController = {signal: {aborted: true, reason: 'forced_by_user'}}, " +
    "payload = {}, agentName = '', event = {}, agentIndex = 0, tr = s => s, " +
    "sendToWindow = (_, channel, detail) => { if (channel === 'agent-tool-log') rows.push(detail) }, " +
    "cancelledResult = () => ({success:false, cancelled:true});\n" + settle +
    "for (const call of stepResult.toolCalls) { const toolName = call.function.name;\n" +
    branch + "\n}\nreturn messages")({ toolCalls: calls }, new Map([['A', true]]), result => JSON.stringify(result), rows)
  assert.deepEqual(rows.map(row => [row.callId, row.ok]), [['A', false], ['B', false]])
  assert.equal(results.length, calls.length, 'each interrupted call must be answered exactly once')
  assert.match(JSON.parse(results[0].content).error, /чтения не использован/)
  assert.equal(JSON.parse(results[1].content).cancelled, true)
  assert.doesNotMatch(rows[0].detail, /не запускался/, 'a prefetched read already started')
  return results
}
const endpoint = provider => providers.providerById(provider).defaultBaseUrl
const turn = Symbol.for('onlyone.providerTurn')
const failed = Symbol.for('onlyone.toolError')
const modelFor = provider => provider === 'gemini' ? 'gemini-3-pro-preview' : 'claude-sonnet-4-5'
const args = id => JSON.stringify({ path: id + '.txt' })
const fn = id => ({ id, type: 'function', function: { name: 'read_file', arguments: args(id) } })
const tool = { type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }
function sse(events) {
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join('') + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } })
}
function reply(provider, ids, broken) {
  if (provider === 'gemini') return sse([
    { choices: [{ delta: { tool_calls: ids.map((id, index) => ({ index, ...fn(id) })) } }] },
    { choices: [{ delta: { tool_calls: broken ? [] : [{ index: 0, extra_content: { google: { thought_signature: 'opaque-' + ids[0] } } }] }, finish_reason: 'tool_calls' }] }
  ])
  const start = (index, content_block) => ({ type: 'content_block_start', index, content_block })
  const delta = (index, delta) => ({ type: 'content_block_delta', index, delta })
  const stop = index => ({ type: 'content_block_stop', index })
  return sse([
    { type: 'message_start', message: { id: 'm', model: modelFor(provider) } },
    start(0, { type: 'thinking', thinking: '' }),
    delta(0, { type: 'thinking_delta', thinking: 'summary' }),
    ...broken ? [] : [delta(0, { type: 'signature_delta', signature: 'opaque-' }), delta(0, { type: 'signature_delta', signature: ids[0] })],
    stop(0), start(1, { type: 'redacted_thinking', data: 'opaque-redacted' }), stop(1),
    ...ids.flatMap((id, i) => [start(i+2, { type: 'tool_use', id, name: 'read_file', input: {} }),
      delta(i+2, { type: 'input_json_delta', partial_json: args(id) }), stop(i+2)]),
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' }
  ])
}
async function check(provider) {
  const requestBodies = [], logs = [], events = []
  const messages = [{ role: 'user', content: 'read A and B' }]
  const scope = {}
  async function send({ route = provider, model = modelFor(provider), accountId = 'local', baseUrl = endpoint(route),
    continuation = scope, history = messages, ids = ['C'], broken = false } = {}) {
    const adapter = providers.adapterFor(route, {
      accountId, apiKey: 'fixture-only', model, baseUrl,
      fetchImpl: async (url, options) => {
        requestBodies.push(JSON.parse(options.body))
        return reply(route, ids, broken)
      }
    })
    const response = await adapter.request({ path: '/chat/completions',
      body: { [turn]: continuation, model, tools: [tool], stream: true, messages: history } })
    const step = await streamStep(response, null, { log: data => logs.push(data),
      onContent: s => events.push(s), onReasoning: s => events.push(s), onToolCallStart: e => events.push(e) })
    return clean(providers, step)
  }
  const ab = await send({ ids: ['A', 'B'] })
  assert.deepEqual(ab.map(c => c.id), ['A', 'B'])
  const assistant = { role: 'assistant', content: '', tool_calls: ab }
  const completed = []
  append(completed, ab[1], { success: false, value: 'not available' }, result => result.value)
  append(completed, ab[0], { success: true, value: 'text says error but success' }, result => result.value)
  const [b, a] = completed
  assert.equal(b[failed], true)
  const interrupted = forcedResults(ab)
  assert.deepEqual(interrupted.map(result => [result.tool_call_id, result[failed]]), [['A', true], ['B', true]])
  const steer = { role: 'user', content: 'read C only' }
  messages.push(assistant, b, steer, a)
  const c = await send()
  const wire = requestBodies[1].messages
  if (provider === 'gemini') {
    assert.equal(wire[1].tool_calls[0].extra_content?.google.thought_signature, 'opaque-A')
    assert(!wire[1].tool_calls[1].extra_content)
    assert.deepEqual(wire.slice(2).map(m => m.tool_call_id || m.content), ['A', 'B', 'read C only'])
  } else {
    assert.deepEqual(wire[1].content.slice(0, 2), [
      { type: 'thinking', thinking: 'summary', signature: 'opaque-A' },
      { type: 'redacted_thinking', data: 'opaque-redacted' }
    ])
    assert.deepEqual(wire[2].content, [
      { type: 'tool_result', tool_use_id: 'A', content: a.content },
      { type: 'tool_result', tool_use_id: 'B', content: b.content, is_error: true },
      { type: 'text', text: steer.content }
    ])
  }
  assert(!JSON.stringify({ messages, logs, events }).includes('opaque-'))
  messages.push({ role: 'assistant', content: '', tool_calls: c }, { role: 'tool', tool_call_id: 'C', content: 'read C' })
  await send({ ids: ['D'] })
  for (const id of ['A', 'C']) assert(JSON.stringify(requestBodies[2]).includes('opaque-' + id))
  for (const overrides of [{ continuation: {} }, { accountId: 'other' }, { model: 'other' },
    { route: 'openai' }, { baseUrl: 'https://other.invalid/v1' },
    { history: [messages[0], assistant, b] }, { history: [messages[0], assistant, a, b, b] }]) {
    await assert.rejects(send(overrides), /continuation|tool_result/i)
    assert.equal(requestBodies.length, 3, 'must stop before fetch')
  }
  await assert.rejects(send({ broken: true, history: [messages[0]] }), /continuation/i)
  assert.equal(requestBodies.length, 4)
  const mutated = { ...ab[0], function: { ...ab[0].function, arguments: '{}' } }
  for (const calls of [[mutated, ab[1]], [ab[1], ab[0]], ab.map(c => JSON.parse(JSON.stringify(c)))]) {
    const changed = { ...assistant, tool_calls: calls }
    await assert.rejects(send({ history: [messages[0], changed, a, b] }), /continuation/i)
    assert.equal(requestBodies.length, 4)
  }
  await send({ history: [messages[0], assistant, ...interrupted, steer], ids: ['E'] })
  if (provider === 'anthropic') {
    const results = requestBodies[4].messages.at(-1).content
    assert.deepEqual(results.map(r => [r.type, r.is_error]), [['tool_result', true], ['tool_result', true], ['text', undefined]])
  }
}
async function run() {
  const results = await Promise.allSettled(['gemini', 'anthropic'].map(check))
  const failures = results.filter(r => r.status === 'rejected')
  if (failures.length) throw new AggregateError(failures.map(r => r.reason), 'provider wire')
  console.log('PASS provider-packets: native streams, parallel results, typed failure, steer, follow-up, route isolation')
}
module.exports = run
if (require.main === module) run().catch(error => { console.error(error); process.exitCode = 1 })

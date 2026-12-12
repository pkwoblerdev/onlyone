'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { McpManager } = require('../src/main/mcp-manager.js')

function setup () {
  const manager = new McpManager()
  manager.setConfigs([{ id: 'notes', name: 'Notes fixture', type: 'stdio' }, { id: 'other', name: 'Other fixture', type: 'stdio' }])
  const calls = []
  function setSession (id) {
    const session = {
      config: manager.configs.get(id), status: 'connected',
      tools: [{ name: 'lookup', description: 'Sample local lookup' }],
      client: { async callTool(body, _schema, { signal }) { calls.push({ id, body, signal }); return { content: [] } } }
    }
    manager.sessions.set(id, session)
    manager.rebuildToolMap()
    return session
  }
  const mainSession = setSession('notes')
  setSession('other')
  const name = id => [...manager.toolMap].find(([, info]) => info.serverId === id)?.[0]
  return { manager, name, setSession, mainSession, calls }
}

test('an authorized fixture call is one-shot and locked to the shown arguments', async () => {
  const { manager, name, calls } = setup()
  const args = { records: ['first'] }
  const prepared = manager.prepareOpenRouterToolCall(name('notes'), args)
  const other = manager.prepareOpenRouterToolCall(name('other'), { records: ['second'] })
  assert.deepEqual(calls, [])
  assert.deepEqual(JSON.parse(prepared.details), args)
  args.records.push('unconfirmed')
  const signal = new AbortController().signal
  await prepared.invoke({ signal })
  assert.deepEqual(calls, [{ id: 'notes', body: { name: 'lookup', arguments: { records: ['first'] } }, signal }])
  await assert.rejects(() => prepared.invoke({ signal }), /отдельное подтверждение/)
  assert.equal(calls.length, 1)
  await other.invoke({ signal })
  assert.equal(calls[1].id, 'other')
})

test('a changed config or client invalidates the prepared call without any external invocation', async () => {
  const { manager, name, mainSession, setSession, calls } = setup()
  const alias = name('notes')
  const previous = manager.prepareOpenRouterToolCall(alias, { id: 'row1' })
  manager.setConfigs([{ id: 'notes', name: 'New local fixture', type: 'stdio' }])
  assert.equal(manager.prepareOpenRouterToolCall(alias, {}), null)
  await assert.rejects(() => previous.invoke(), /подключение изменилось/)
  const session = setSession('notes')
  assert.notEqual(session, mainSession)
  const beforeReconnect = manager.prepareOpenRouterToolCall(alias, {})
  setSession('notes')
  await assert.rejects(() => beforeReconnect.invoke(), /подключение изменилось/)
  assert.deepEqual(calls, [])
})

test('cancellation and unchanged config reload differ', async () => {
  const { manager, name, calls } = setup()
  const controller = new AbortController()
  const cancelled = manager.prepareOpenRouterToolCall(name('notes'), {})
  const unchanged = manager.prepareOpenRouterToolCall(name('other'), {})
  manager.setConfigs([...manager.configs.values()].map(item => ({ ...item })))
  controller.abort()
  await assert.rejects(() => cancelled.invoke({ signal: controller.signal }), { name: 'AbortError' })
  assert.deepEqual(calls, [])
  await unchanged.invoke()
  assert.equal(calls[0].id, 'other')
})

const assert = require('node:assert/strict')
const path = require('path')
const { McpManager } = require('../src/main/mcp-manager')

async function main() {
  const manager = new McpManager()
  manager.setConfigs([{
    id: 'mock',
    name: 'Mock MCP',
    type: 'stdio',
    command: process.execPath,
    args: [path.join(__dirname, 'mock-mcp-server.mjs')],
    env: {}
  }])

  await manager.connect('mock')
  const tools = manager.openRouterTools()
  if (tools.length !== 1 || !tools[0].function.name.includes('echo_status')) throw new Error('MCP tool discovery failed')
  const response = await manager.callOpenRouterTool(tools[0].function.name, {})
  const text = response?.content?.[0]?.text
  if (text !== 'MCP test server is connected.') throw new Error('MCP tool call failed')
  await manager.disconnectAll()

  // Unresponsive MCP server: connect() must time out instead of staying stuck in 'connecting'
  const hangManager = new McpManager({ connectTimeoutMs: 120 })
  hangManager.setConfigs([{
    id: 'hang',
    name: 'Hung MCP',
    type: 'stdio',
    command: process.execPath,
    args: ['-e', 'setTimeout(() => {}, 20000)'],
    env: {}
  }])
  const t0 = Date.now()
  let err = null
  try {
    await Promise.race([
      hangManager.connect('hang', { manual: true }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('TEST_HUNG')), 4000))
    ])
  } catch (e) {
    err = e
  }
  assert.ok(err && err.message !== 'TEST_HUNG', `connect() должен завершаться по таймауту, а не висеть: ${err && err.message}`)
  const srv = hangManager.publicServers().find(s => s.id === 'hang')
  assert.equal(srv.status, 'error', `статус должен быть 'error', получено: ${srv && srv.status}`)
  assert.ok(Date.now() - t0 < 4000)
  await hangManager.disconnectAll()

  console.log(JSON.stringify({ ok: true, tools: tools.map(tool => tool.function.name), response: text }))
}

main().catch(error => { console.error(error); process.exit(1) })

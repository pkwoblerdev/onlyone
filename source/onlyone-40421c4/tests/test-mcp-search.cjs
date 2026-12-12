const assert = require('node:assert/strict')
const {
  MCP_SEARCH_TOOL_NAME,
  MCP_SEARCH_TOOL_SCHEMA,
  searchMcpTools,
  selectMcpTools
} = require('../src/main/mcp-search.cjs')

let failed = 0
function check (name, fn) {
  try { fn(); console.log('ok', name) } catch (error) { failed++; console.error('ПРОВАЛ', name, '-', error.message) }
}

const makeTool = (name, description = '') => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: { type: 'object', properties: {} }
  }
})

const SAMPLE_MCP_TOOLS = [
  makeTool('mcp_github_create_issue', 'Create a new issue in a GitHub repository'),
  makeTool('mcp_github_list_prs', 'List pull requests for a repository'),
  makeTool('mcp_github_get_file', 'Read file contents from GitHub'),
  makeTool('mcp_postgres_query', 'Execute a read-only SQL query'),
  makeTool('mcp_postgres_list_tables', 'List all tables in the database'),
  makeTool('mcp_slack_post_message', 'Send a message to a Slack channel'),
  makeTool('mcp_slack_list_channels', 'List public Slack channels')
]

check('экспортирует корректное имя и OpenAI-схему инструмента поиска', () => {
  assert.equal(MCP_SEARCH_TOOL_NAME, 'search_mcp_tools')
  assert.equal(MCP_SEARCH_TOOL_SCHEMA.type, 'function')
  assert.equal(MCP_SEARCH_TOOL_SCHEMA.function.name, 'search_mcp_tools')
  assert.ok(MCP_SEARCH_TOOL_SCHEMA.function.description)
  assert.deepEqual(MCP_SEARCH_TOOL_SCHEMA.function.parameters.required, ['query'])
  assert.ok(MCP_SEARCH_TOOL_SCHEMA.function.parameters.properties.query)
  assert.ok(MCP_SEARCH_TOOL_SCHEMA.function.parameters.properties.server)
  assert.ok(MCP_SEARCH_TOOL_SCHEMA.function.parameters.properties.limit)
})

check('searchMcpTools ищет без учёта регистра по имени, описанию и серверу', () => {
  const byDesc = searchMcpTools(SAMPLE_MCP_TOOLS, { query: 'SQL' })
  assert.equal(byDesc.success, true)
  assert.equal(byDesc.total, 1)
  assert.deepEqual(byDesc.names, ['mcp_postgres_query'])
  assert.deepEqual(byDesc.matched, [{ name: 'mcp_postgres_query', description: 'Execute a read-only SQL query' }])

  const byTokens = searchMcpTools(SAMPLE_MCP_TOOLS, { query: 'github issue' })
  assert.equal(byTokens.total, 1)
  assert.deepEqual(byTokens.names, ['mcp_github_create_issue'])

  const byServerPrefix = searchMcpTools(SAMPLE_MCP_TOOLS, { query: 'slack' })
  assert.equal(byServerPrefix.total, 2)
  assert.deepEqual(byServerPrefix.names, ['mcp_slack_post_message', 'mcp_slack_list_channels'])
})

check('searchMcpTools фильтрует по server и уважает limit', () => {
  const res = searchMcpTools(SAMPLE_MCP_TOOLS, { query: 'list', server: 'github' })
  assert.equal(res.total, 1)
  assert.deepEqual(res.names, ['mcp_github_list_prs'])

  const limited = searchMcpTools(SAMPLE_MCP_TOOLS, { query: '', limit: 2 })
  assert.equal(limited.total, SAMPLE_MCP_TOOLS.length)
  assert.equal(limited.matched.length, 2)
  assert.equal(limited.names.length, 2)
})

check('selectMcpTools не включает lazy-режим при малом числе инструментов (<= threshold)', () => {
  const small = SAMPLE_MCP_TOOLS.slice(0, 5)
  const res = selectMcpTools(small, new Set(), { threshold: 5 })
  assert.equal(res.lazy, false)
  assert.equal(res.tools.length, 5)
})

check('selectMcpTools включает lazy-режим (> threshold) и отдаёт только найденные', () => {
  const discovered = new Set(['mcp_github_create_issue', 'mcp_postgres_query'])
  const res = selectMcpTools(SAMPLE_MCP_TOOLS, discovered, { threshold: 5 })
  assert.equal(res.lazy, true)
  assert.deepEqual(res.tools.map(t => t.function.name), ['mcp_github_create_issue', 'mcp_postgres_query'])
})

if (failed) process.exit(1)
console.log('\nMCP search: проверки пройдены')

// Ленивый поиск MCP-инструментов: при большом числе подключённых серверов в промпт едет только
// компактный инструмент поиска, а нужные схемы подгружаются по запросу модели.

const MCP_SEARCH_TOOL_NAME = 'search_mcp_tools'

const MCP_SEARCH_TOOL_SCHEMA = {
  type: 'function',
  function: {
    name: MCP_SEARCH_TOOL_NAME,
    description: 'Search available MCP tools by keyword or server name to load their schemas into the session.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query (keywords, tool name, or server name)' },
        server: { type: 'string', description: 'Optional MCP server name to filter by' },
        limit: { type: 'number', description: 'Maximum number of matching tools to return (default 15)' }
      },
      required: ['query']
    }
  }
}

function searchMcpTools (mcpTools, options = {}) {
  const list = Array.isArray(mcpTools) ? mcpTools : []
  const { query = '', server, limit = 15 } = options || {}
  const max = typeof limit === 'number' && limit > 0 ? Math.floor(limit) : 15
  const serverNorm = typeof server === 'string' ? server.trim().toLowerCase() : ''
  const serverPrefix = serverNorm ? (serverNorm.startsWith('mcp_') ? serverNorm : `mcp_${serverNorm}_`) : ''
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean)

  const matches = []
  for (const tool of list) {
    const fn = tool && tool.function
    const name = (fn && fn.name) || ''
    if (!name) continue
    const nameLower = name.toLowerCase()
    if (serverPrefix && !nameLower.startsWith(serverPrefix)) continue

    const description = (fn && fn.description) || ''
    if (tokens.length > 0) {
      const haystack = `${nameLower} ${description.toLowerCase()}`
      if (!tokens.every(tok => haystack.includes(tok))) continue
    }
    matches.push({ name, description })
  }

  const sliced = matches.slice(0, max)
  return {
    success: true,
    total: matches.length,
    matched: sliced,
    names: sliced.map(item => item.name)
  }
}

function selectMcpTools (mcpTools, discoveredNames, { threshold = 5 } = {}) {
  const list = Array.isArray(mcpTools) ? mcpTools : []
  if (list.length <= threshold) {
    return { tools: list, lazy: false }
  }
  const discovered = discoveredNames instanceof Set ? discoveredNames : new Set(discoveredNames || [])
  return {
    tools: list.filter(tool => discovered.has(tool && tool.function && tool.function.name)),
    lazy: true
  }
}

module.exports = {
  MCP_SEARCH_TOOL_NAME,
  MCP_SEARCH_TOOL_SCHEMA,
  searchMcpTools,
  selectMcpTools
}

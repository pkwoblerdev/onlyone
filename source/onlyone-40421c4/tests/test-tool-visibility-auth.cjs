'use strict'
// §3.1.1 — Видимость схемы (экономия токенов) != право на исполнение:
// 1. Разрешённый скрытый/ленивый инструмент (tool-diet / lazy MCP) можно вызвать по имени
//    или подключить через search_mcp_tools, даже если его схемы не было в bodyData.tools.
// 2. Ограничения режима (readOnly, Design, /sandbox), modTools/allowedTools, boardLive и
//    assignmentFileCheck строго проверяются диспетчером и не обходятся прямым вызовом.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
const { slimTools, userTexts } = require('../src/main/tool-diet.cjs')
const { MCP_SEARCH_TOOL_NAME, MCP_SEARCH_TOOL_SCHEMA, searchMcpTools, selectMcpTools } = require('../src/main/mcp-search.cjs')
const { toolAllowedForAssignment } = require('../src/main/agent-quality')
const { CODE_MODE_TOOL_SCHEMA, getCodeModeToolSchema } = require('../src/main/code-mode-runner.cjs')
const { createExecutionToolPolicy, checkExecutionTool, checkMcpEffect } = require('../src/main/agent-tool-policy.cjs')

function cut (from, to) {
  const a = mainSrc.indexOf(from)
  const b = mainSrc.indexOf(to, a)
  assert.ok(a >= 0 && b > a, 'не найден фрагмент в main.js: ' + from)
  return mainSrc.slice(a, b)
}

const makeTool = (name, description = '') => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties: {} } }
})

const TOOL_DEFS = [
  'read_file', 'write_file', 'edit_file', 'move_path', 'delete_path', 'list_files',
  'search_files', 'find_symbol', 'run_command', 'start_process', 'task_plan', 'ask_user',
  'read_guide', 'list_skills', 'use_skill', 'skill_file', 'add_skill', 'update_skill',
  'delete_skill', 'toggle_skill', 'video_render', 'browse_page', 'watch_page', 'stop_watching',
  'show_artifact', 'define_tool', 'add_mcp_server', 'list_mcp_servers', 'design_task',
  'desk_workspace', 'board_update', 'agent_message', 'board_read'
].map(n => makeTool(n))

const MCP_TOOLS = [
  makeTool('mcp_github_get_issue', 'Get GitHub issue'),
  makeTool('mcp_github_create_issue', 'Create GitHub issue'),
  makeTool('mcp_postgres_query', 'Query postgres'),
  makeTool('mcp_slack_post', 'Post to slack'),
  makeTool('mcp_notion_search', 'Search notion'),
  makeTool('mcp_linear_list', 'List linear issues')
]

const sandboxBlkMatch = mainSrc.match(/function isSandboxBlockedTool\(name\)[\s\S]*?\n\}/)
assert.ok(sandboxBlkMatch, 'в main.js должна быть функция isSandboxBlockedTool')
const isSandboxBlockedTool = new Function(`${sandboxBlkMatch[0]}; return isSandboxBlockedTool`)()

const modeCode = cut('  const isPureDesign = Boolean(', '  // Набор пересобирается')
const toolsCode = cut('  const slimToolsFor = list =>', '  const taskText =')
const searchCode = cut('    if (name === MCP_SEARCH_TOOL_NAME) {', "    if (name === 'code_mode_exec') {")
const runSearch = new Function('name', 'args', 'signal', 'executionPolicy', 'mcpManager',
  'MCP_SEARCH_TOOL_NAME', 'searchMcpTools', 'checkMcpEffect', searchCode)

function buildToolContext ({
  design = null,
  payload = {},
  permission = 'ask',
  mcpTools = MCP_TOOLS,
  ownTools = [makeTool('own_custom')],
  projectTools = [makeTool('project_plan_get')],
  boardItems = [],
  discovered = new Set(),
  used = new Set()
} = {}) {
  const executionPolicy = createExecutionToolPolicy({
    permission, readOnlyAssignment: payload.readOnlyAssignment, assignedFiles: payload.assignedFiles
  })
  const mcpManager = { openRouterTools: () => mcpTools }
  const fn = new Function(
    'design', 'payload', 'TOOL_DEFINITIONS', 'boardSnapshot', 'toolAllowedForAssignment',
    'designToolSchemas', 'mcpManager', 'customToolSchemas', 'projectToolSchemas', 'assignTool',
    'mcpTools', 'ownTools', 'projectTools', 'slimTools', 'userTexts', 'usedTools',
    'stickyGroups', 'selectMcpTools', 'discoveredMcpTools',
    'MCP_SEARCH_TOOL_SCHEMA', 'CODE_MODE_TOOL_SCHEMA', 'isSandboxBlockedTool',
    'executionPolicy', 'workspace', 'getCodeModeToolSchema',
    `${modeCode}
     ${toolsCode}
     return { allTools, buildToolList, authorizedTools, buildAuthorizedTools }`
  )
  const context = fn(
    design,
    { messages: [{ role: 'user', content: 'Разбери этот код в файле' }], ...payload },
    TOOL_DEFS,
    () => ({ items: boardItems }),
    toolAllowedForAssignment,
    () => [makeTool('dc_write'), makeTool('dc_read')],
    mcpManager,
    async () => ownTools,
    () => projectTools,
    [],
    mcpTools,
    ownTools,
    projectTools,
    slimTools,
    userTexts,
    used,
    new Set(),
    selectMcpTools,
    discovered,
    MCP_SEARCH_TOOL_SCHEMA,
    CODE_MODE_TOOL_SCHEMA,
    isSandboxBlockedTool,
    executionPolicy,
    { permission },
    getCodeModeToolSchema
  )
  return {
    ...context, executionPolicy,
    searchMcp: args => runSearch(MCP_SEARCH_TOOL_NAME, args, null, executionPolicy, mcpManager,
      MCP_SEARCH_TOOL_NAME, searchMcpTools, checkMcpEffect)
  }
}

let failed = 0
async function check (name, fn) {
  try {
    await fn()
    console.log('ok -', name)
  } catch (error) {
    failed++
    console.error('FAIL -', name, '\n ', error.message)
  }
}

;(async () => {
  await check('1. проводка в main.js: диспетчер и prefetch проверяют authorizedTools, а не видимый список allTools', () => {
    assert.match(mainSrc, /const authorizedTools =|let authorizedTools =/, 'должен быть отдельный список authorizedTools')
    assert.match(mainSrc, /const toolAllowed = authorizedTools\.some\(tool => tool\.function\.name === toolName\)/,
      'toolAllowed должен проверяться по authorizedTools, а не allTools')
    assert.match(mainSrc, /!authorizedTools\.some\(tool => tool\.function\?\.name === name\)/,
      'prefetched должен проверять authorizedTools, а не allTools')
  })

  await check('2. две скрытые схемы tool-diet отсутствуют в allTools и остаются разрешены в executionPolicy', () => {
    const ctx = buildToolContext()
    const visible = new Set(ctx.allTools.map(t => t.function.name))
    const authorized = new Set((ctx.authorizedTools || []).map(t => t.function.name))

    // Остановка наблюдения теперь удерживает браузерную группу видимой.
    assert.equal(visible.has('stop_watching'), true, 'у агента остаётся способ остановить наблюдение')
    for (const hidden of ['video_render', 'design_task']) {
      assert.equal(visible.has(hidden), false, hidden + ' скрыт диетой из bodyData.tools')
      assert.equal(authorized.has(hidden), true, hidden + ' разрешён к исполнению')
      assert.equal(checkExecutionTool(ctx.executionPolicy, hidden), null, 'scope не зависит от видимой схемы')
    }
  })

  await check('3. ленивый MCP-инструмент скрыт из allTools до search_mcp_tools, но разрешён в authorizedTools и подключается в allTools после поиска', async () => {
    const discovered = new Set()
    const ctx = buildToolContext({ discovered })
    const visibleBefore = new Set(ctx.allTools.map(t => t.function.name))
    const authorized = new Set((ctx.authorizedTools || []).map(t => t.function.name))

    assert.equal(visibleBefore.has(MCP_SEARCH_TOOL_NAME), true, 'search_mcp_tools показан в allTools')
    assert.equal(visibleBefore.has('mcp_github_get_issue'), false, 'ленивый MCP скрыт из allTools')
    assert.equal(authorized.has('mcp_github_get_issue'), true, 'разрешённый MCP доступен в authorizedTools')

    const found = ctx.searchMcp({ query: 'github issue' })
    assert.ok(found.names.includes('mcp_github_get_issue'), 'обычный scope может найти разрешённую скрытую схему')
    for (const n of found.names) discovered.add(n)
    const refreshed = await ctx.buildToolList()
    const visibleAfter = new Set(refreshed.map(t => t.function.name))
    assert.equal(visibleAfter.has('mcp_github_get_issue'), true, 'после search_mcp_tools схема появляется в allTools')
  })

  await check('4. readOnlyAssignment: true строго блокирует запись, shell, video_render и MCP даже при вызове по имени и после search_mcp_tools', async () => {
    const discovered = new Set(['mcp_github_create_issue'])
    const ctx = buildToolContext({ payload: { readOnlyAssignment: true }, discovered })
    const visible = new Set(ctx.allTools.map(t => t.function.name))
    const authorized = new Set((ctx.authorizedTools || []).map(t => t.function.name))

    for (const forbidden of ['write_file', 'edit_file', 'run_command', 'video_render', 'browse_page', 'define_tool', 'mcp_github_create_issue']) {
      assert.equal(visible.has(forbidden), false, `${forbidden} скрыт при readOnly`)
      assert.equal(authorized.has(forbidden), false, `${forbidden} запрещён в authorizedTools при readOnly`)
      assert.equal(checkExecutionTool(ctx.executionPolicy, forbidden)?.code, 'tool_not_allowed')
    }
    assert.deepEqual(ctx.searchMcp({}).names, [], 'поиск не выдаёт варианты с непроверенным эффектом в readOnly')
    assert.equal(authorized.has('read_file'), true, 'read_file разрешён при readOnly')
    assert.equal(authorized.has('search_mcp_tools'), true, 'search_mcp_tools разрешён при readOnly')
    const refreshed = await ctx.buildToolList()
    assert.equal(refreshed.some(t => t.function.name === 'mcp_github_create_issue'), false, 'search_mcp_tools не обходит readOnly')
  })

  await check('Plan не показывает в поиске MCP-инструменты, даже если их типовому имени соответствует чтение', () => {
    const ctx = buildToolContext({ permission: 'plan' })
    assert.deepEqual(ctx.searchMcp({ query: 'github issue' }).names, [])
    assert.equal(checkMcpEffect(ctx.executionPolicy, 'mcp_github_get_issue').code, 'mcp_effect_unverified')
  })

  await check('5. Design-режим строго блокирует workspace/MCP/browser/code_mode инструменты в authorizedTools и в executeToolInner', () => {
    const ctx = buildToolContext({ design: { id: 'design-1', name: 'Landing' } })
    const authorized = new Set((ctx.authorizedTools || []).map(t => t.function.name))

    assert.equal(authorized.has('dc_write'), true)
    assert.equal(authorized.has('dc_read'), true)
    assert.equal(authorized.has('ask_user'), true)
    for (const forbidden of ['write_file', 'read_file', 'run_command', 'browse_page', 'code_mode_exec', 'mcp_github_get_issue']) {
      assert.equal(authorized.has(forbidden), false, `${forbidden} запрещён в режиме Дизайн`)
    }
    assert.match(mainSrc, /if \(design && !\['list_skills', 'use_skill', 'skill_file', 'add_skill', 'update_skill', 'delete_skill', 'toggle_skill'\]\.includes\(name\)\) throw new Error/)
  })

  await check('6. /sandbox строго блокирует MCP/own/project/define_tool/search_mcp_tools в authorizedTools и browser/start_process в executeToolInner', () => {
    const ctx = buildToolContext({ payload: { sandboxMode: true } })
    const authorized = new Set((ctx.authorizedTools || []).map(t => t.function.name))

    for (const blocked of ['mcp_github_get_issue', 'own_custom', 'project_plan_get', 'search_mcp_tools', 'add_mcp_server', 'list_mcp_servers', 'define_tool']) {
      assert.equal(authorized.has(blocked), false, `${blocked} запрещён в /sandbox`)
    }
    assert.match(mainSrc, /sandboxStorage\.getStore\(\) &&[\s\S]*?'start_process', 'browse_page', 'browse_click', 'browse_input', 'browse_screenshot', 'watch_page'/)
  })

  await check('7. modTools и allowedTools строго ограничивают authorizedTools (скрытые инструменты вне списка не проходят)', () => {
    const modCtx = buildToolContext({ payload: { modTools: ['read_file', 'list_files'] } })
    const modAuth = new Set((modCtx.authorizedTools || []).map(t => t.function.name))
    assert.equal(modAuth.has('read_file'), true)
    assert.equal(modAuth.has('write_file'), false)
    assert.equal(modAuth.has('video_render'), false)
    assert.equal(modAuth.has('mcp_github_get_issue'), false)

    const allowCtx = buildToolContext({ payload: { allowedTools: ['read_file', 'browse_page'] } })
    const allowAuth = new Set((allowCtx.authorizedTools || []).map(t => t.function.name))
    assert.equal(allowAuth.has('read_file'), true)
    assert.equal(allowAuth.has('browse_page'), true)
    assert.equal(allowAuth.has('write_file'), false)
    assert.equal(allowAuth.has('run_command'), false)
  })

  await check('8. board_update/agent_message/board_read запрещены без живой доски и разрешены при живой доске', () => {
    const noBoard = buildToolContext({ boardItems: [] })
    const noBoardAuth = new Set((noBoard.authorizedTools || []).map(t => t.function.name))
    assert.equal(noBoardAuth.has('board_read'), false)
    assert.equal(noBoardAuth.has('board_update'), false)

    const liveBoard = buildToolContext({ boardItems: [{ id: '1' }] })
    const liveBoardAuth = new Set((liveBoard.authorizedTools || []).map(t => t.function.name))
    assert.equal(liveBoardAuth.has('board_read'), true)
    assert.equal(liveBoardAuth.has('board_update'), true)
  })

  console.log(JSON.stringify({ ok: failed === 0, failed }))
  process.exit(failed ? 1 : 0)
})()

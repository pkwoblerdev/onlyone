const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path')
// Вырезки из main.js компилируются new Function и видят только глобальную
// область: главный процесс даёт им и переводчик фраз для окна (2.6б).
globalThis.tr = require('../src/main/ui-text.cjs').tr
const source = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
// Объявление помощника правки из чата (план, 4.2 шаг 2) стоит между
// `executeMcpTool` и `executeTool` — то есть попадает в вырезку этой песочницы
// вместе со своим реестром. Песочница обязана знать его НАСТОЯЩИМ, а не
// заглушкой: иначе проверка расходится с приложением ровно там, где приложение
// и решает, пускать правку или ждать.
const { createDesignEditTurn } = require('../src/main/design/edit-turn')
const cut = (from, to) => {
  const a = source.indexOf(from), b = source.indexOf(to, a)
  assert(a >= 0 && b > a, from)
  return source.slice(a, b)
}
// Настоящая точка отправки хода: разрешение спрашивается через неё, и без неё
// вырезанная функция падает до того, как успеет что-нибудь проверить.
const GUARD = cut('function sendToWindow(event, channel, body)', 'async function runAgentMode(')

async function run() {
  for (const self of [false, true]) {
    const pending = new Map()
    const request = new Function('selfDevActive', 'approvalRequired', 'crypto', 'pendingApprovals', 'workspace', 'setTimeout', 'clearTimeout', 'APPROVAL_TIMEOUT_MS',
      GUARD + '\n' + cut('async function requestApproval(', '// A destroyed renderer') + ';return requestApproval'
    )(() => self, () => false, {randomUUID: () => 'a'}, pending, {permission:'auto'}, () => 1, () => {}, 1000)
    const promise = request({sender:{send(){}}}, {summary:'write', risk:'edit', requestId:'r'})
    assert.equal(pending.size, self ? 1 : 0, 'self-edit must ignore Auto/session grants')
    if (self) pending.get('a').resolve(false)
    assert.equal(await promise, !self)
  }
  const { createExecutionToolPolicy, checkMcpEffect } = require('../src/main/agent-tool-policy.cjs')
  const scope = permission => {
    const policy = createExecutionToolPolicy({ permission })
    policy.setTools(['tool'])
    return policy
  }
  let calls = 0, approvals = 0
  const mcp = new Function('mcpManager', 'classifyMcpTool', 'bulkDeleteRefusal', 'checkMcpEffect', 'requestApproval', 'createDesignEditTurn',
    GUARD + '\n' + cut('async function executeMcpTool(', 'async function executeTool(') + ';return executeMcpTool'
  )({ prepareOpenRouterToolCall: (_, args) => ({ serverName:'fixture', toolName:'local task', details: JSON.stringify(args),
    invoke: async () => { calls++; return { content: [] } } }) },
    ()=>'external', ()=>null, checkMcpEffect, async (_event, request) => {
      assert.equal(request.force, true, 'explicit confirmation is required even in Auto');
      approvals++
      return approvals === 1
    }, createDesignEditTurn)
  const event = {sender:{send(){}}}
  assert.equal((await mcp(event, 'tool', { id: 'one' }, 'r', null, scope('auto'))).success, true)
  assert.equal((await mcp(event, 'tool', { id: 'two' }, 'r', null, scope('auto'))).denied, true)
  assert.equal((await mcp(event, 'tool', {}, 'r', null, scope('plan'))).code, 'mcp_effect_unverified')
  assert.equal((await mcp(event, 'tool', {}, 'r')).code, 'execution_scope_unavailable')
  assert.equal(calls, 1)
  assert.equal(approvals, 2, 'the first explicit approval was not inherited')
  // Текст самодоработки — слоем режима в ./mode-prompts (план, 6.2): он приходит
  // к любому входу, где включён переключатель, а не только к чату.
  const own = require('../src/main/mode-prompts/self-dev').build()
  for (const required of ['резервную копию', 'npm test', 'отдельным временным профилем', 'явного разрешения', 'не в установленном приложении']) assert(own.includes(required), required)
  const current = path.resolve('running-app')
  const looks = new Function('fs', 'join', 'relative', 'app', cut('async function looksLikeOwnSource(', '// What the agent has') + ';return looksLikeOwnSource')(
    {readFile:async()=>'{"name":"1code"}', access:async()=>{}, realpath:async p=>path.resolve(p)}, path.join, path.relative, {getAppPath:()=>current})
  assert.match(await looks(current), /отдельную рабочую копию/)
  assert.equal(await looks(path.resolve('separate-source')), null)
  console.log('Self-development: forced confirmation, MCP grant isolation, running-source guard passed')
}
run().catch(error=>{console.error(error);process.exitCode=1})

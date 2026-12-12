'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const modePrompts = require('../src/main/mode-prompts')
const { cleanNames } = require('../src/main/mode-prompts/tools')
const { patchSystemResourceSignal } = require('../src/main/clock-note.cjs')
const tokenSaver = require('../src/main/token-saver.cjs')

const mainSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')

function at(marker, from = 0) {
  const index = mainSource.indexOf(marker, from)
  assert.ok(index >= 0, 'marker missing in main.js: ' + marker)
  return index
}

function cut(from, to) {
  const start = at(from)
  return mainSource.slice(start, at(to, start + from.length))
}

function sliceFunction(src, name) {
  const start = src.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `function ${name} not found in main.js`)
  let depth = 0
  let inBrace = false
  for (let i = start; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') {
      depth++
      inBrace = true
    } else if (ch === '}') {
      depth--
      if (inBrace && depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`unclosed function ${name}`)
}

const buildSystemMessageCtx = {}
vm.runInNewContext(`${sliceFunction(mainSource, 'buildSystemMessage')}; this.buildSystemMessage = buildSystemMessage`, buildSystemMessageCtx)
const buildSystemMessage = buildSystemMessageCtx.buildSystemMessage

let dynamicClock = 'Текущее время: 10:00.'
let dynamicLessons = 'Урок 1: проверяй тесты.'
let dynamicWisdom = ''
let dynamicCarryover = ''

const buildSystemPrompt = new Function(
  'modePrompts', 'cleanToolNames', 'workspaceRoots', 'rootLabels', 'basename', 'mcpManager',
  'workspace', 'selfDevActive', 'personalSection', 'languageInstruction', 'buildSkillsSystemPrompt',
  'buildProjectBlock', 'buildMemoryBlock', 'turnHere', 'buildWholeJobBlock', 'buildLongConversationNote',
  'buildCarryoverBlock', 'buildLessonsBlock', 'buildWisdomBlock', 'clockNote',
  cut('function buildSystemPrompt({', '// PDFs need the file-parser plugin') + '\nreturn buildSystemPrompt'
)(
  modePrompts,
  cleanNames,
  () => ['D:/project'],
  list => list.map(root => ({ root, label: path.basename(root) })),
  p => path.basename(p),
  { openRouterTools: () => [{ function: { name: 'mcp_demo__ping', description: 'Ping', parameters: { type: 'object', properties: {} } } }] },
  { permission: 'acceptEdits' },
  () => false,
  () => '--- О пользователе ---\nОбращайся к человеку по имени: Паша.',
  () => 'Отвечай по-русски.',
  () => '## Навыки\n- skill_a',
  () => '## Проект\nТестовый проект.',
  () => '## Память\nПомнить X.',
  () => ({ chatId: 'cache-stability-chat' }),
  task => (task ? `Задача: ${task}` : ''),
  turnCount => (turnCount >= 24 ? 'Длинный разговор: перепроверь факты.' : ''),
  () => dynamicCarryover,
  () => dynamicLessons,
  () => dynamicWisdom,
  () => dynamicClock
)

const toolSchemas = [
  { type: 'function', function: { name: 'read_file', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'edit_file', description: 'Edit file', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'run_command', description: 'Run command', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } } }
]
const serializedToolSchemas = JSON.stringify(toolSchemas)
const toolNames = toolSchemas.map(t => t.function.name)

// 1. Byte-for-byte immutability of prompt prefix across steps 1..N within a turn
const stepPrefixes = []
const stepMessagesClaude = []
const stepDynamicTails = []
const history = [{ role: 'user', content: 'Implement feature X and run tests' }]

for (let step = 1; step <= 5; step++) {
  dynamicClock = `Текущее время: 10:0${step}.`
  dynamicLessons = `Урок ${step}: шаг ${step}.`
  dynamicWisdom = step >= 3 ? `Мудрость шага ${step}` : ''
  dynamicCarryover = step >= 4 ? `Перенос шага ${step}` : ''

  const sections = buildSystemPrompt({
    mode: 'agent',
    toolNames,
    parts: ['Роль: исполнитель.'],
    tail: [`Памятка шага ${step}`],
    task: 'Implement feature X',
    turnCount: 20 + step,
    structured: true
  })

  assert.equal(typeof sections.stableText, 'string')
  assert.ok(sections.stableText.length > 0, 'stableText must be non-empty')
  assert.ok(sections.dynamicText.length > 0, 'dynamicText must be non-empty')
  assert.ok(sections.text.startsWith(sections.stableText), 'full text must start with stableText')

  const prefixBytes = Buffer.from(sections.stableText + '\n' + serializedToolSchemas, 'utf8')
  stepPrefixes.push(prefixBytes)
  stepDynamicTails.push(sections.dynamicText)

  const sysClaude = JSON.parse(JSON.stringify(buildSystemMessage(sections, 'anthropic/claude-sonnet-4-5')))
  assert.ok(Array.isArray(sysClaude.content), 'Claude system message must be an array of blocks')
  assert.equal(sysClaude.content.length, 2, 'Claude system message must separate stable prefix and dynamic tail')
  assert.deepEqual(sysClaude.content[0], {
    type: 'text',
    text: sections.stableText,
    cache_control: { type: 'ephemeral' }
  })
  assert.deepEqual(sysClaude.content[1], {
    type: 'text',
    text: sections.dynamicText
  })
  assert.equal(sysClaude.content[1].cache_control, undefined, 'dynamic tail must not carry cache_control')

  const prepared = tokenSaver.requestMessages([sysClaude, ...history], 'anthropic/claude-sonnet-4-5', {
    chatId: 'cache-stability-chat',
    mode: 'balanced'
  })
  stepMessagesClaude.push(prepared[0].content[0].text)

  history.push({ role: 'assistant', content: null, tool_calls: [{ id: `call_${step}`, type: 'function', function: { name: 'read_file', arguments: `{"path":"f${step}.js"}` } }] })
  history.push({ role: 'tool', tool_call_id: `call_${step}`, content: `contents of f${step}.js at step ${step}` })
}

for (let i = 1; i < stepPrefixes.length; i++) {
  assert.equal(Buffer.compare(stepPrefixes[0], stepPrefixes[i]), 0, `prefix bytes changed between step 1 and step ${i + 1}`)
  assert.equal(stepMessagesClaude[0], stepMessagesClaude[i], `Claude cached system block changed at step ${i + 1}`)
  assert.notEqual(stepDynamicTails[0], stepDynamicTails[i], `dynamic tail should vary at step ${i + 1}`)
}

// 2. Non-Claude model receives plain string system message without cache_control
const sectionsPlain = modePrompts.buildModePromptSections('agent', {
  toolNames,
  workspace: 'Рабочая папка проекта: "D:/project".',
  personal: '--- О пользователе ---\nПаша.',
  language: 'Отвечай по-русски.',
  task: 'Implement feature X',
  turnCount: 2
}, ['Роль: исполнитель.'], ['Текущее время: 10:00.'])

const sysPlain = buildSystemMessage(sectionsPlain, 'deepseek/deepseek-chat')
assert.equal(sysPlain.role, 'system')
assert.equal(typeof sysPlain.content, 'string')
assert.equal(sysPlain.content, sectionsPlain.text)

// 3. patchSystemResourceSignal preserves byte-for-byte prefix cache for both string (DeepSeek/OpenAI/Gemini) and Claude array system messages
const plainInitialSystem = sysPlain.content
const plainMsgs = [
  { role: 'system', content: plainInitialSystem },
  { role: 'user', content: 'Run tests and fix failures' }
]
for (let step = 1; step <= 4; step++) {
  patchSystemResourceSignal(plainMsgs, { elapsedMs: step * 4000, timeoutMs: 120000, requestsLeft: 50 - step })
  assert.equal(plainMsgs[0].content, plainInitialSystem, `string system message must remain byte-for-byte identical at step ${step}`)
  assert.equal(plainMsgs[0].content.includes('[resources]'), false, `string system message must not contain [resources] at step ${step}`)
  const lastMsg = plainMsgs[plainMsgs.length - 1]
  assert.ok(lastMsg.role === 'user' || lastMsg.role === 'tool')
  assert.match(lastMsg.content, new RegExp(`\\[resources\\] elapsed ${step * 4}s/120s \\| reqs left: ${50 - step}`))
  plainMsgs.push({ role: 'assistant', content: null, tool_calls: [{ id: `c_${step}`, type: 'function', function: { name: 'run_command', arguments: '{}' } }] })
  plainMsgs.push({ role: 'tool', tool_call_id: `c_${step}`, content: `output ${step}` })
}

const claudeSections = modePrompts.buildModePromptSections('agent', {
  toolNames,
  workspace: 'Рабочая папка проекта: "D:/project".',
  personal: '--- О пользователе ---\nПаша.',
  language: 'Отвечай по-русски.',
  task: 'Implement feature X',
  turnCount: 2
}, ['Роль: исполнитель.'], ['Текущее время: 10:00.'])
const claudeMsgs = [
  JSON.parse(JSON.stringify(buildSystemMessage(claudeSections, 'anthropic/claude-sonnet-4-5'))),
  { role: 'user', content: 'Run tests' }
]
const claudeBlock0Before = JSON.stringify(claudeMsgs[0].content[0])
for (let step = 1; step <= 4; step++) {
  patchSystemResourceSignal(claudeMsgs, { elapsedMs: step * 5000, timeoutMs: 120000, requestsLeft: 50 - step })
  assert.equal(JSON.stringify(claudeMsgs[0].content[0]), claudeBlock0Before, `Claude block 0 must remain byte-for-byte identical at step ${step}`)
  assert.match(claudeMsgs[0].content[1].text, new RegExp(`\\[resources\\] elapsed ${step * 5}s/120s \\| reqs left: ${50 - step}`))
}

console.log('PASS prompt cache stability: byte-for-byte prefix immutability across steps 1..5 and Claude cache_control separation')

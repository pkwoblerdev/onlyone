'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const {
  PROFILES,
  classifyModelTier,
  resolveHarnessProfile,
  profileCapabilities
} = require('../src/main/harness-profile.cjs')
const modePrompts = require('../src/main/mode-prompts')
const { completionContract, completionGaps } = require('../src/main/agent-completion')

// 1. Exported profiles & capabilities
assert.deepEqual(Object.keys(PROFILES).sort(), ['balanced', 'guided', 'thin'])
assert.equal(profileCapabilities('thin').preferCodeMode, true)
assert.equal(profileCapabilities('thin').boosters, false)
assert.equal(profileCapabilities('balanced').allowCodeMode, true)
assert.equal(profileCapabilities('balanced').boosters, false)
assert.equal(profileCapabilities('guided').requireTaskPlan, true)
assert.equal(profileCapabilities('guided').strictCompletion, true)

// 2. Model tier classification
const thinModels = [
  'anthropic/claude-3-7-sonnet',
  'anthropic/claude-sonnet-4',
  'anthropic/claude-opus-4',
  'openai/gpt-5',
  'openai/gpt-4.5-preview',
  'openai/o1',
  'openai/o3',
  'google/gemini-2.5-pro',
  'google/gemini-3-pro',
  'google/gemini-4'
]
for (const model of thinModels) {
  assert.equal(classifyModelTier(model), 'thin', `Expected thin for ${model}`)
}

const balancedModels = [
  'openai/o4-mini',
  'deepseek/deepseek-chat',
  'deepseek/deepseek-flash',
  'vendor/budget-chat',
  'vendor/fast-tier-1',
  'google/gemini-2.5-flash',
  'qwen/qwen3-coder:free',
  'deepseek/deepseek-r1:free',
  ''
]
for (const model of balancedModels) {
  assert.equal(classifyModelTier(model), 'balanced', `Expected balanced for ${model}`)
}

const guidedModels = [
  'ollama/qwen2.5:7b',
  'meta-llama/llama-3.1-8b-instruct:free',
  'qwen/qwen-2.5-7b-instruct',
  'mistral/mistral-7b',
  'google/gemma-3-1b-it',
  'phi-3-mini-4k',
  'gpt-4o-nano',
  'local/model-3b'
]
for (const model of guidedModels) {
  assert.equal(classifyModelTier(model), 'guided', `Expected guided for ${model}`)
}

// 3. Resolution: auto, manual override, env override, A/B mode
const autoThin = resolveHarnessProfile({ model: 'anthropic/claude-sonnet-4', override: 'auto' })
assert.equal(autoThin.tier, 'thin')
assert.equal(autoThin.source, 'auto')

const manualGuided = resolveHarnessProfile({ model: 'anthropic/claude-sonnet-4', override: 'guided' })
assert.equal(manualGuided.tier, 'guided')
assert.equal(manualGuided.source, 'override')

const envWins = resolveHarnessProfile({
  model: 'anthropic/claude-sonnet-4',
  override: 'guided',
  envProfile: 'balanced'
})
assert.equal(envWins.tier, 'balanced')
assert.equal(envWins.source, 'env')

const abThinToBalanced = resolveHarnessProfile({
  model: 'anthropic/claude-sonnet-4',
  override: 'auto',
  abMode: 'B'
})
assert.equal(abThinToBalanced.tier, 'balanced')
assert.equal(abThinToBalanced.abMode, 'B')
assert.equal(abThinToBalanced.source, 'ab')

const abBalancedToThin = resolveHarnessProfile({
  model: 'deepseek/deepseek-chat',
  override: 'auto',
  abMode: true
})
assert.equal(abBalancedToThin.tier, 'thin')
assert.equal(abBalancedToThin.abMode, 'B')

// 4. Prompt adaptation: thin < balanced < guided, no boosters in thin/balanced, cache stability
const toolNames = ['list_files', 'search_files', 'find_symbol', 'read_file', 'edit_file', 'write_file', 'run_command', 'code_mode_exec', 'task_plan', 'define_tool']
const baseCtx = {
  toolNames,
  workspace: 'Рабочая папка проекта: "D:/project".',
  mcpCount: 0,
  permission: 'acceptEdits',
  language: 'Отвечай по-русски.',
  selfDevelopment: false,
  personal: 'Обращайся к человеку по имени: Паша.'
}

const secThin1 = modePrompts.buildModePromptSections('agent', { ...baseCtx, harnessProfile: 'thin' }, [], ['tail-1'])
const secThin2 = modePrompts.buildModePromptSections('agent', { ...baseCtx, harnessProfile: 'thin' }, [], ['tail-2'])
const secBalanced = modePrompts.buildModePromptSections('agent', { ...baseCtx, harnessProfile: 'balanced' }, [], ['tail-1'])
const secGuided = modePrompts.buildModePromptSections('agent', { ...baseCtx, harnessProfile: 'guided' }, [], ['tail-1'])

assert.equal(secThin1.stableText, secThin2.stableText, 'thin stableText must be deterministic across steps')
assert.ok(secThin1.stableText.length < secBalanced.stableText.length, `Expected thin (${secThin1.stableText.length}) < balanced (${secBalanced.stableText.length})`)
assert.ok(secBalanced.stableText.length < secGuided.stableText.length, `Expected balanced (${secBalanced.stableText.length}) < guided (${secGuided.stableText.length})`)

assert.ok(!secThin1.stableText.includes('Сначала назови результат'), 'thin must strip ritual boosters')
assert.ok(!secThin1.stableText.includes('Менять решение — часть работы'), 'thin must strip ritual sections')
assert.ok(!secBalanced.stableText.includes('Сначала назови результат'), 'balanced must strip ritual boosters')
assert.ok(!secBalanced.stableText.includes('Менять решение — часть работы'), 'balanced must strip ritual sections')
assert.ok(secThin1.stableText.includes('code_mode_exec'), 'thin must mention code_mode_exec priority when available')
assert.ok(secGuided.stableText.includes('task_plan'), 'guided must include explicit task_plan requirement')

// 5. Completion contract & gate adaptation
const contractThin = completionContract({ defineTool: true, harnessProfile: 'thin' })
const contractBalanced = completionContract({ defineTool: true, harnessProfile: 'balanced' })
const contractGuided = completionContract({ defineTool: true, harnessProfile: 'guided' })
assert.ok(contractThin.length < contractGuided.length)
assert.ok(contractBalanced.length < contractGuided.length)

const unverifiedPlan = [{ id: 'a', title: 'Step A', status: 'todo' }]
const gapsGuided = completionGaps({ plan: unverifiedPlan, answer: 'Done', log: [], harnessProfile: 'guided' })
assert.ok(gapsGuided.gaps.length > 0, 'guided keeps strict plan gate')

// 6. Wiring checks in main.js, preload.js, index.html, i18n.js
const root = path.join(__dirname, '..')
const mainSrc = fs.readFileSync(path.join(root, 'src/main/main.js'), 'utf8')
const preloadSrc = fs.readFileSync(path.join(root, 'src/preload/preload.js'), 'utf8')
const htmlSrc = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8')
assert.ok(mainSrc.includes('harness-profile.cjs'), 'main.js must require harness-profile.cjs')
assert.ok(mainSrc.includes('ONECODE_HARNESS_PROFILE'), 'main.js must support ONECODE_HARNESS_PROFILE')
assert.ok(preloadSrc.includes('harnessProfile'), 'preload.js must expose harness profile API')
assert.ok(htmlSrc.includes('harnessProfileSelect'), 'index.html must include harnessProfileSelect')
assert.ok(htmlSrc.includes('harnessAbToggle'), 'index.html must include harnessAbToggle')

console.log('PASS test-harness-profile')

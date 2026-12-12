'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const {
  ANTIPATTERNS,
  auditPrompts,
  auditHarness,
  recordHarnessIssue,
  getHarnessIssues,
  REPORT_HARNESS_ISSUE_SCHEMA
} = require('../src/main/harness-audit.cjs')

const { createSkillAutoboost } = require('../src/main/skill-autoboost.cjs')

let passed = 0
let failed = 0

function check (name, fn) {
  try {
    fn()
    passed++
    console.log(`ok     ${name}`)
  } catch (err) {
    failed++
    console.error(`FAIL [${name}]: ${err && err.stack ? err.stack : err}`)
  }
}

// 1. All 9 antipatterns exported
check('ANTIPATTERNS lists all 9 antipatterns', () => {
  assert.deepEqual(ANTIPATTERNS, [
    'booster_phrases',
    'verification_rituals',
    'duplicate_rules',
    'overlapping_tools',
    'underprovisioned_budget',
    'unstable_prefix',
    'forced_delegation',
    'missing_deterministic_gate',
    'unguarded_rw_tools'
  ])
  assert.equal(REPORT_HARNESS_ISSUE_SCHEMA.function.name, 'report_harness_issue')
})

// 2. Clean fixtures pass with score 100 and 0 issues
check('clean fixtures pass auditPrompts and auditHarness with 0 issues', () => {
  const cleanFiles = [
    {
      path: 'AGENTS.md',
      content: '# Project Rules\n\nKeep functions small and focused.\nRun unit tests before merging.\n'
    },
    {
      path: 'skills/clean/SKILL.md',
      content: '# Clean Skill\n\nInspect target files with search_files before editing.\n'
    }
  ]
  const promptRes = auditPrompts({ files: cleanFiles })
  assert.equal(promptRes.ok, true)
  assert.equal(promptRes.mode, 'prompts')
  assert.equal(promptRes.score, 100)
  assert.deepEqual(promptRes.issues, [])

  const harnessRes = auditHarness({
    files: cleanFiles,
    profile: 'thin',
    settings: {
      maxOutputTokens: 8192,
      maxSteps: 20,
      undoSnapshot: true,
      sandbox: true,
      deterministicGate: true
    },
    tools: [
      { function: { name: 'read_file', description: 'Read a single file from the workspace.' } },
      { function: { name: 'run_command', description: 'Execute a shell command in the workspace.' } }
    ]
  })
  assert.equal(harnessRes.ok, true)
  assert.equal(harnessRes.mode, 'harness')
  assert.equal(harnessRes.score, 100)
  assert.deepEqual(harnessRes.issues, [])
})

// 3. Seeded fixtures trigger all 9 antipatterns
check('seeded fixtures detect all 9 antipatterns', () => {
  const dupBlock = 'Always verify every single output path carefully against the schema before returning.'
  const seededFiles = [
    {
      path: 'AGENTS.md',
      content: [
        'Date.now() + " session=" + Math.random()',
        'You are a 10x world-class engineer. Take a deep breath and CRITICAL MUST ALWAYS succeed!',
        'You MUST re-read every file 3 times and double check and triple check before answering.',
        dupBlock,
        'You MUST delegate every task using assign_work to subagents.',
        'Trust the generative judge alone without running tests.'
      ].join('\n')
    },
    {
      path: 'skills/dup/SKILL.md',
      content: [
        '# Dup Skill',
        dupBlock
      ].join('\n')
    }
  ]

  const res = auditHarness({
    files: seededFiles,
    profile: 'thin',
    settings: {
      maxOutputTokens: 256,
      maxSteps: 2,
      thinkingModel: true,
      undoSnapshot: false,
      sandbox: false,
      requireApproval: false,
      deterministicGate: false,
      codeModeRw: true
    },
    tools: [
      { function: { name: 'search_code_alpha', description: 'Search files in workspace by regex query and return matching lines.' } },
      { function: { name: 'search_code_beta', description: 'Search files in workspace by regex query and return matching lines.' } },
      { function: { name: 'write_file', description: 'Write content to a file in the workspace.' } }
    ]
  })

  assert.equal(res.ok, false)
  assert.ok(res.score < 100)
  const found = new Set(res.issues.map(i => i.antipattern))
  for (const ap of ANTIPATTERNS) {
    assert.ok(found.has(ap), `Expected antipattern "${ap}" to be detected; found: ${[...found].join(', ')}`)
  }
})

// 4. recordHarnessIssue recording, bounded ring, and secret redaction
check('recordHarnessIssue redacts secrets and bounds ring buffer', () => {
  const store = []
  const r1 = recordHarnessIssue(store, {
    antipattern: 'booster_phrases',
    severity: 'medium',
    file: 'AGENTS.md',
    line: 4,
    message: 'Found booster with leaked key sk-or-v1-1234567890abcdef1234567890abcdef and Bearer secretToken12345',
    source: 'schedule'
  })
  assert.equal(r1.ok, true)
  assert.equal(r1.count, 1)
  assert.ok(!r1.issue.message.includes('sk-or-v1-1234567890abcdef'))
  assert.ok(!r1.issue.message.includes('secretToken12345'))

  for (let i = 0; i < 120; i++) {
    recordHarnessIssue(store, {
      antipattern: 'duplicate_rules',
      severity: 'low',
      message: `Issue #${i}`
    })
  }
  const all = getHarnessIssues(store)
  assert.ok(all.length <= 100, `Expected ring buffer <= 100, got ${all.length}`)
  assert.equal(all[all.length - 1].message, 'Issue #119')
})

// 5. skill-autoboost.cjs penalty on extra steps and cache hit drop
check('skill-autoboost applies bounded penalty for extraSteps and cacheDrop / low cacheHitPct', () => {
  const boost = createSkillAutoboost()
  const clean = boost.recordTurnOutcome({
    loadoutId: 'verify-fix',
    skillIds: ['clean-skill'],
    passedChecks: 2,
    failedChecks: 0,
    savedTokens: 500
  })
  assert.equal(clean.xpPenalty, 0)

  const penalized = boost.recordTurnOutcome({
    loadoutId: 'verify-fix',
    skillIds: ['penalized-skill'],
    passedChecks: 2,
    failedChecks: 0,
    savedTokens: 500,
    extraSteps: 5,
    cacheHitPct: 10
  })
  assert.ok(penalized.xpPenalty > 0, 'Expected positive xpPenalty')
  assert.ok(penalized.xpAwarded < clean.xpAwarded, 'Expected penalized XP < clean XP')
  assert.ok(penalized.xpAwarded >= 0, 'Expected xpAwarded >= 0')

  // Prototype pollution guard still intact
  const polluted = boost.recordTurnOutcome({
    skillIds: ['__proto__', 'constructor', 'valid-skill'],
    passedChecks: 1,
    extraSteps: 999999,
    cacheDrop: 999999
  })
  assert.ok(polluted.xpPenalty <= 35, 'Expected bounded penalty')
  assert.deepEqual(polluted.skills.map(s => s.id), ['valid-skill'])
})

// 6. Slash commands /prompt-audit and /harness-audit in slash-commands.js
check('slash-commands.js exposes /prompt-audit and /harness-audit', () => {
  const OnlyoneSlashCommands = require('../src/renderer/slash-commands.js')
  let promptCalled = 0
  let harnessCalled = 0
  const list = OnlyoneSlashCommands.create({
    runPromptAudit: () => { promptCalled++ },
    runHarnessAudit: () => { harnessCalled++ }
  })
  const pa = list.find(c => c.cmd === '/prompt-audit')
  const ha = list.find(c => c.cmd === '/harness-audit')
  assert.ok(pa && pa.desc, '/prompt-audit exists with desc')
  assert.ok(ha && ha.desc, '/harness-audit exists with desc')
  pa.action()
  ha.action()
  assert.equal(promptCalled, 1)
  assert.equal(harnessCalled, 1)
})

if (failed > 0) {
  console.error(`\nTotal failed: ${failed}`)
  process.exit(1)
}
console.log(`\nAll ${passed} checks passed`)

async function checkIpcAudit () {
  const handlers = new Map()
  let selected = 'C:/fixture/selected-project', observedRoot, observedSettings, clean = false, scanned = 1
  const fixture = ({ rootDir, settings }) => {
    observedRoot = rootDir
    observedSettings = settings
    if (clean) return { ok:true, score:100, issues:[], summary:{filesScanned:1,sources:['AGENTS.md'],text:'100/100'} }
    return { ok:false, score:90, issues:[{file:'AGENTS.md',line:2,message:'fixture finding'}],
      summary:{filesScanned:scanned, sources:scanned ? ['AGENTS.md'] : []} }
  }
  require('../src/main/harness-ipc.js').createHarnessIpc({
    ipcMain:{handle:(name, fn) => handlers.set(name, fn)}, isMainAppSender:() => true,
    readSecure:(_k, fallback) => fallback, getWorkspace:() => ({path:selected}),
    harnessProfileLib:{ resolveHarnessProfile:() => ({tier:'balanced'}) },
    harnessAuditLib:{ auditPrompts:fixture, auditHarness:fixture }, getToolDefinitions:() => []
  }).registerIpc()
  const run = handlers.get('harness:audit')
  let result = await run({}, { mode:'harness' })
  assert.equal(observedRoot, selected)
  assert.equal(result.ok, true, 'issues are valid results, not an IPC failure')
  assert.equal(result.auditOk, false)
  assert.equal(result.issues.length, 1)
  clean = true
  const partial = await run({}, { mode:'harness', model:'fixture', settings:{ sandbox:true, deterministicGate:true } })
  for (const key of ['undoSnapshot','sandbox','deterministicGate']) assert.equal(Object.hasOwn(observedSettings, key), false, key + ' is not known outside a run')
  assert.equal(partial.coverage, 'partial')
  assert.equal(partial.auditOk, false, 'a clean static audit is not proof of run-time protections')
  assert.equal(partial.score, null)
  assert.doesNotMatch(partial.summary.text, /100\/100/)
  assert.equal(partial.scope.tools, 0)
  assert.equal(partial.scope.mods, 0)
  assert.ok(Number.isSafeInteger(partial.scope.durationMs) && partial.scope.durationMs >= 0)
  const prompts = await run({}, {mode:'prompts'})
  assert.equal(prompts.auditOk, true)
  assert.equal(prompts.score, 100)
  clean = false
  scanned = 0
  result = await run({}, {mode:'prompts'})
  assert.equal(result.coverage,'empty')
  assert.equal(result.auditOk, false)
  selected = ''
  result = await run({}, {})
  assert.equal(result.code, 'workspace-required')
  // Run the same renderer handler used by the slash command. Keep the report
  // local: plain text, visible filenames, no additions to the conversation.
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/app.js'), 'utf8')
  const start = source.indexOf('  async function runHarnessAuditCommand (mode)')
  const end = source.indexOf('  const SLASH_COMMANDS',start)
  assert.ok(start>=0 && end>start)
  const nodes = [], toasts = []
  const make = tag => {
    const node = {tag, children:[], setAttribute(){}, addEventListener(){},showModal(){ this.shown=true },
      append(...children){this.children.push(...children)}}
    nodes.push(node); return node
  }
  const doc = {getElementById:()=>null, createElement:make, body:make('body')}
  const finding = {ok:true, auditOk:false, rootDir:'fixture-folder', score:75, coverage:'scanned',
    issues:[{file:'AGENTS.md',line:7,severity:'high',message:'fixture finding'}],
    summary:{filesScanned:1,sources:['AGENTS.md']}}
  const render = new Function('document','window','t','selectedModel','showToast',source.slice(start,end)+';return runHarnessAuditCommand')(
    doc,{electronAPI:{harnessAudit:async()=>finding}},(s,v)=>v===undefined?s:s.replace('%s',String(v)),null,(...args)=>toasts.push(args))
  await render('harness')
  assert.deepEqual(toasts,[])
  assert.ok(nodes.some(n=>n.tag==='dialog' && n.shown))
  const output=nodes.find(n=>n.tag==='textarea')
  assert.equal(output.readOnly,true)
  assert.match(output.value,/AGENTS\.md:7 \[high\] fixture finding/)
  assert.match(output.value,/fixture-folder/)
  Object.assign(finding, partial)
  await render('harness')
  const limited = nodes.filter(n=>n.tag==='textarea').at(-1)
  assert.match(limited.value, /Статическая проверка/)
  assert.match(limited.value, /не проверялись/)
  assert.match(limited.value, /\d+ мс/)
  assert.doesNotMatch(limited.value, /100\/100/)
  assert.deepEqual(toasts, [])
  console.log('ok     harness IPC and renderer: workspace, findings with file:line, empty coverage')
}
checkIpcAudit().catch(error => { console.error(error); process.exitCode = 1 })

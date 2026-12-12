'use strict'
const assert = require('node:assert/strict')
const { samplePackage: sampleV1Package } = require('../src/main/mods.cjs')
const {
  FORMAT,
  API_VERSION,
  HOOK_EVENTS,
  HOOK_ACTIONS,
  PERMISSIONS,
  validatePackage,
  adaptV1Package,
  evaluateTrust,
  runHooks,
  createModsV2
} = require('../src/main/mods-v2.cjs')

assert.equal(FORMAT, 'onlyone.mod')
assert.equal(API_VERSION, 2)
assert.deepEqual(
  [...HOOK_EVENTS].sort(),
  ['check_failed', 'check_passed', 'desk_event', 'file_changed', 'post_tool', 'pre_tool', 'turn_end', 'turn_start']
)
assert.deepEqual(
  [...HOOK_ACTIONS].sort(),
  ['block', 'inject_context', 'open_desk', 'run_command', 'update_widget']
)

// Success notifications have no authority to inject context or start actions.
assert.throws(() => validatePackage({
  format: FORMAT, apiVersion: 2, id: 'test.success-event', name: 'Test', version: '1.0.0',
  permissions: ['hooks.context'],
  hooks: [{ event: 'check_passed', action: { type: 'inject_context', text: 'Not a display update' } }]
}), /invalid-hook-action/)

{
  const { createTurnChecks } = require('../src/main/mods-v2.cjs')
  const tracker = createTurnChecks()
  const failure = { success: false, exitCode: 1 }
  assert.equal(tracker.record('a', failure), 'check.failed')
  assert.equal(tracker.record('a', failure), null)
  for (const exitCode of [NaN, null, 0, 0.5]) assert.equal(tracker.record('b', { exitCode }), null)
  const boost = { type: 'boost_skills', skillIds: ['diagnostics'], xpBonus: 25 }
  const mods = [{ enabled: true, package: { id: 'example', scenarios: [
    { id: 'any', condition: {}, action: boost },
    { id: 'two', condition: { event: 'check_failed', minFailedChecks: 2 }, action: boost }
  ] } }]
  const triggers = () => tracker.outcome({ mods }).matched.map(m => m.scenarioId)
  assert.deepEqual(triggers(), ['any'])
  assert.equal(tracker.record('b', failure), 'check.failed')
  assert.equal(tracker.record('c', failure), 'check.failed')
  assert.deepEqual(triggers(), ['any', 'two'])
  mods[0].enabled = false
  assert.deepEqual(triggers(), [])
}

// 1. Valid v2 package with all declarative + local-action sections
const fullV2 = {
  format: 'onlyone.mod',
  apiVersion: 2,
  id: 'onlyone.dev-guard',
  name: 'Dev Guard',
  version: '2.0.0',
  description: 'Guards tool calls, runs checks, and surfaces widgets.',
  permissions: [
    'ui.panels',
    'ui.widgets',
    'events.observe',
    'chat.draft',
    'desk.open',
    'hooks.context',
    'hooks.block',
    'commands.run',
    'skills.chain',
    'subagents.spawn'
  ],
  panels: [
    {
      id: 'status',
      title: 'Guard Status',
      body: 'Active hooks and widgets.',
      surfaces: ['main', 'desk'],
      metrics: ['files', 'passed', 'failed'],
      buttons: [
        { id: 'desk', label: 'Open Desk', action: { type: 'open_desk' } }
      ]
    }
  ],
  widgets: [
    {
      id: 'lint-badge',
      title: 'Lint',
      surface: 'main',
      kind: 'badge',
      initialText: 'Ready',
      tone: 'info'
    }
  ],
  hooks: [
    {
      id: 'ctx-start',
      event: 'turn_start',
      action: { type: 'inject_context', text: 'Always run tests before committing.' }
    },
    {
      id: 'block-rm',
      event: 'pre_tool',
      match: { tool: 'run_command', pattern: '*rm -rf*' },
      action: { type: 'block', reason: 'Destructive rm -rf is blocked by Dev Guard.' }
    },
    {
      id: 'post-lint',
      event: 'post_tool',
      match: { tool: 'write_file' },
      action: { type: 'run_command', command: 'npm test' }
    },
    {
      id: 'on-file',
      event: 'file_changed',
      action: { type: 'update_widget', widgetId: 'lint-badge', text: 'Files changed', tone: 'warning' }
    },
    {
      id: 'on-fail',
      event: 'check_failed',
      action: { type: 'open_desk' }
    },
    {
      id: 'on-end',
      event: 'turn_end',
      action: { type: 'inject_context', text: 'Turn finished.' }
    },
    {
      id: 'on-desk',
      event: 'desk_event',
      action: { type: 'update_widget', widgetId: 'lint-badge', text: 'Desk updated', tone: 'info' }
    }
  ],
  commands: [
    { id: 'quick-test', name: 'Quick Test', description: 'Run unit tests', command: 'npm test' }
  ],
  skillChains: [
    {
      id: 'fix-and-verify',
      name: 'Fix and Verify',
      steps: [
        { skillId: 'diagnostics', prompt: 'Inspect failure' },
        { skillId: 'verification', prompt: 'Verify fix', onError: 'stop' }
      ]
    }
  ],
  subagents: [
    {
      id: 'reviewer',
      name: 'Code Reviewer',
      description: 'Reviews diffs',
      systemPrompt: 'Review the diff carefully.',
      tools: ['read_file', 'run_command']
    }
  ]
}

const validated = validatePackage(fullV2)
assert.equal(validated.format, 'onlyone.mod')
assert.equal(validated.apiVersion, 2)
assert.equal(validated.hooks.length, 7)
assert.equal(validated.commands.length, 1)
assert.equal(validated.skillChains.length, 1)
assert.equal(validated.subagents.length, 1)
assert.equal(validated.widgets.length, 1)

// 2. Strict validation: __proto__, reserved IDs, unsafe IDs, size limits, permission mismatches, block outside pre_tool
const withProto = JSON.parse('{"format":"onlyone.mod","apiVersion":2,"id":"x","name":"x","version":"1.0.0","permissions":[],"__proto__":{"polluted":true}}')
assert.throws(() => validatePackage(withProto), /invalid-object/)
assert.throws(() => validatePackage({ ...fullV2, id: '__proto__' }), /invalid-id/)
assert.throws(() => validatePackage({ ...fullV2, id: 'constructor' }), /invalid-id/)
assert.throws(() => validatePackage({ ...fullV2, id: '../escape' }), /invalid-id/)
assert.throws(() => validatePackage({ ...fullV2, unknownKey: 123 }), /invalid-object/)
assert.throws(() => validatePackage('x'.repeat(70000)), /package-limit/)
assert.throws(() => validatePackage({ ...fullV2, permissions: ['ui.panels'] }), /permission-mismatch/)
assert.throws(
  () => validatePackage({
    format: 'onlyone.mod',
    apiVersion: 2,
    id: 'bad.block',
    name: 'Bad Block',
    version: '1.0.0',
    permissions: ['hooks.block'],
    hooks: [{ id: 'b', event: 'post_tool', action: { type: 'block', reason: 'no' } }]
  }),
  /invalid-hook-action/
)
assert.throws(
  () => validatePackage({ ...fullV2, name: 'Bad\u202Eexe' }),
  /invalid-text/
)

// 3. v1 compatibility adapter
const v1 = sampleV1Package('diagnostics')
const adapted = adaptV1Package(v1)
assert.equal(adapted.format, 'onlyone.mod')
assert.equal(adapted.apiVersion, 2)
assert.equal(adapted.id, v1.id)
assert.equal(adapted.panels.length, v1.panels.length)
assert.ok(adapted.hooks.length >= 3, 'v1 rules adapted to v2 hooks')
assert.equal(validatePackage(adapted).id, v1.id)
assert.equal(validatePackage(v1).apiVersion, 2, 'validatePackage seamlessly adapts v1 packages')

// 4. Trust policy: evaluateTrust(modId, action, rules)
assert.equal(evaluateTrust('untrusted.mod', 'inject_context', []).decision, 'allow')
assert.equal(evaluateTrust('untrusted.mod', 'update_widget', []).decision, 'allow')
assert.equal(evaluateTrust('untrusted.mod', 'run_command', []).decision, 'ask')
assert.equal(
  evaluateTrust('trusted.mod', { type: 'run_command', command: 'npm test' }, [
    { modId: 'trusted.mod', action: 'run_command', decision: 'allow' }
  ]).decision,
  'allow'
)
assert.equal(
  evaluateTrust('trusted.mod', { type: 'run_command', command: 'git status' }, {
    'trusted.mod': { run_command: 'allow' }
  }).decision,
  'allow'
)
assert.equal(
  evaluateTrust('trusted.mod', { type: 'run_command', command: 'rm -rf /' }, [
    { modId: 'trusted.mod', action: 'run_command', decision: 'allow' },
    { modId: 'trusted.mod', action: 'run_command', pattern: '*rm -rf*', decision: 'deny' }
  ]).decision,
  'deny'
)
assert.equal(
  evaluateTrust('any.mod', 'subagents.spawn', { '*': { '*': 'deny' } }).decision,
  'deny'
)

// 5. Hooks engine: runHooks(eventName, context)
const turnStartRes = runHooks('turn_start', { mods: [validated] })
assert.equal(turnStartRes.blocked, false)
assert.equal(turnStartRes.contextAdditions.length, 1)
assert.equal(turnStartRes.contextAdditions[0].text, 'Always run tests before committing.')

const preToolBlocked = runHooks('pre_tool', {
  mods: [validated],
  tool: 'run_command',
  command: 'rm -rf /tmp/foo'
})
assert.equal(preToolBlocked.blocked, true)
assert.equal(preToolBlocked.reason, 'Destructive rm -rf is blocked by Dev Guard.')
assert.equal(preToolBlocked.blockedBy, 'onlyone.dev-guard')

const preToolAllowed = runHooks('pre_tool', {
  mods: [validated],
  tool: 'run_command',
  command: 'git status'
})
assert.equal(preToolAllowed.blocked, false)

const postToolAsk = runHooks('post_tool', {
  mods: [validated],
  tool: 'write_file'
})
assert.equal(postToolAsk.commands.length, 0)
assert.deepEqual(
  postToolAsk.results.find(r => r.id === 'post-lint'),
  { id: 'post-lint', modId: 'onlyone.dev-guard', hookId: 'post-lint', type: 'run_command', status: 'needs-confirmation', decision: 'ask' }
)

const postToolTrusted = runHooks('post_tool', {
  mods: [validated],
  tool: 'write_file',
  trustRules: [{ modId: 'onlyone.dev-guard', action: 'run_command', decision: 'allow' }]
})
assert.equal(postToolTrusted.commands.length, 1)
assert.equal(postToolTrusted.commands[0].command, 'npm test')
assert.equal(postToolTrusted.commands[0].decision, 'allow')

const fileChangedRes = runHooks('file_changed', { mods: [validated] })
assert.equal(fileChangedRes.widgetUpdates.length, 1)
assert.equal(fileChangedRes.widgetUpdates[0].widgetId, 'lint-badge')
assert.equal(fileChangedRes.widgetUpdates[0].tone, 'warning')

const checkFailedRes = runHooks('check_failed', { mods: [validated] })
assert.equal(checkFailedRes.deskActions.length, 1)

assert.throws(() => runHooks('unknown_event', { mods: [validated] }), /invalid-hook-event/)

// 6. createModsV2 service lifecycle + v1 & v2 coexistence
let saved = null
const storage = {
  load: () => saved,
  save: v => { saved = structuredClone(v) }
}
const service = createModsV2({
  storage,
  trustRules: [{ modId: 'onlyone.dev-guard', action: 'run_command', decision: 'allow' }]
})
const p1 = service.preview({ package: v1 })
assert.equal(p1.ok, true)
assert.equal(p1.package.apiVersion, 2)
assert.equal(service.commit(p1.token).ok, true)

const p2 = service.preview({ package: fullV2 })
assert.equal(p2.ok, true)
assert.equal(service.commit(p2.token).ok, true)

const hookRes = service.runHooks('post_tool', { tool: 'write_file' })
assert.equal(hookRes.commands.length, 1)
assert.equal(hookRes.commands[0].decision, 'allow')

const list = service.list()
assert.equal(list.ok, true)
assert.equal(list.mods.length, 2)

// 7. Regression checks: ReDoS globMatch & ? wildcard, multiline command bypass, user commandRules precedence, ask gating for all actions, v1 size limit & nested __proto__/state size
assert.equal(
  evaluateTrust('trusted.mod', { type: 'run_command', command: 'rm\n-rf /' }, [
    { modId: 'trusted.mod', action: 'run_command', decision: 'allow' },
    { modId: 'trusted.mod', action: 'run_command', pattern: '*rm -rf*', decision: 'deny' }
  ]).decision,
  'deny'
)
assert.equal(
  evaluateTrust('trusted.mod', { type: 'run_command', command: 'rm\r\n\t-rf /' }, [
    { modId: 'trusted.mod', action: 'run_command', decision: 'allow' },
    { modId: 'trusted.mod', action: 'run_command', pattern: '*rm -rf*', decision: 'deny' }
  ]).decision,
  'deny'
)
assert.equal(
  evaluateTrust('trusted.mod', { type: 'run_command', command: 'git push origin main' }, [
    { modId: 'trusted.mod', action: 'run_command', decision: 'allow' }
  ], {
    commandRules: [{ pattern: 'git push*', action: 'ask' }]
  }).decision,
  'ask'
)
assert.equal(
  evaluateTrust('trusted.mod', { type: 'run_command', command: 'git push origin main' }, [
    { modId: 'trusted.mod', action: 'run_command', decision: 'allow' }
  ], {
    commandRules: [{ pattern: 'git push*', action: 'deny' }]
  }).decision,
  'deny'
)

const redosStart = Date.now()
const redosResult = evaluateTrust('trusted.mod', { type: 'run_command', command: 'a'.repeat(10000) }, [
  { modId: 'trusted.mod', action: 'run_command', pattern: '*' + 'a*'.repeat(25) + 'b', decision: 'deny' }
])
assert.equal(redosResult.decision, 'ask')
assert.ok(Date.now() - redosStart < 500, 'globMatch must stay fast on adversarial patterns')

const askAllMod = validatePackage({
  format: 'onlyone.mod',
  apiVersion: 2,
  id: 'ask.all',
  name: 'Ask All',
  version: '1.0.0',
  permissions: ['hooks.block', 'hooks.context', 'commands.run', 'desk.open', 'ui.widgets'],
  hooks: [
    { id: 'h-block', event: 'pre_tool', match: { tool: 'read_?ile' }, action: { type: 'block', reason: 'Nope' } },
    { id: 'h-ctx', event: 'pre_tool', action: { type: 'inject_context', text: 'Ctx' } },
    { id: 'h-cmd', event: 'pre_tool', action: { type: 'run_command', command: 'echo hi', cwd: '/tmp' } },
    { id: 'h-desk', event: 'pre_tool', action: { type: 'open_desk', target: 'main' } },
    { id: 'h-widget', event: 'pre_tool', action: { type: 'update_widget', widgetId: 'w1', text: 'Updated' } }
  ]
})
const askAllRes = runHooks('pre_tool', {
  mods: [askAllMod],
  tool: 'read_file',
  trustRules: [{ modId: 'ask.all', action: '*', decision: 'ask' }]
})
assert.equal(askAllRes.blocked, false)
assert.equal(askAllRes.contextAdditions.length, 0)
assert.equal(askAllRes.commands.length, 0)
assert.equal(askAllRes.deskActions.length, 0)
assert.equal(askAllRes.widgetUpdates.length, 0)
assert.deepEqual(
  askAllRes.results.map(r => ({ id: r.id, status: r.status, decision: r.decision })),
  [
    { id: 'h-block', status: 'needs-confirmation', decision: 'ask' },
    { id: 'h-ctx', status: 'needs-confirmation', decision: 'ask' },
    { id: 'h-cmd', status: 'needs-confirmation', decision: 'ask' },
    { id: 'h-desk', status: 'needs-confirmation', decision: 'ask' },
    { id: 'h-widget', status: 'needs-confirmation', decision: 'ask' }
  ]
)

const qNoMatch = runHooks('pre_tool', {
  mods: [askAllMod],
  tool: 'read_files',
  trustRules: [{ modId: 'ask.all', action: '*', decision: 'ask' }]
})
assert.equal(qNoMatch.results.some(r => r.id === 'h-block'), false)

const paddedV1Json = JSON.stringify(v1) + ' '.repeat(35000)
assert.ok(Buffer.byteLength(paddedV1Json) > 32768 && Buffer.byteLength(paddedV1Json) <= 65536)
assert.throws(() => validatePackage(paddedV1Json), /package-limit/)

assert.throws(
  () => validatePackage({
    format: 'onlyone.mod',
    apiVersion: 2,
    id: 'huge.state',
    name: 'Huge State',
    version: '1.0.0',
    permissions: ['ui.widgets'],
    hooks: [{ id: 'w', event: 'turn_start', action: { type: 'update_widget', widgetId: 'w1', state: { blob: 'x'.repeat(70000) } } }]
  }),
  /package-limit/
)

assert.throws(
  () => validatePackage({
    format: 'onlyone.mod',
    apiVersion: 2,
    id: 'proto.state',
    name: 'Proto State',
    version: '1.0.0',
    permissions: ['ui.widgets'],
    hooks: [{
      id: 'w',
      event: 'turn_start',
      action: { type: 'update_widget', widgetId: 'w1', state: { nested: JSON.parse('{"__proto__":{"polluted":true}}') } }
    }]
  }),
  /invalid-hook-action/
)
assert.throws(
  () => validatePackage({
    format: 'onlyone.mod',
    apiVersion: 2,
    id: 'proto.arr',
    name: 'Proto Array State',
    version: '1.0.0',
    permissions: ['ui.widgets'],
    hooks: [{
      id: 'w',
      event: 'turn_start',
      action: { type: 'update_widget', widgetId: 'w1', state: { items: [JSON.parse('{"__proto__":{"polluted":true}}')] } }
    }]
  }),
  /invalid-hook-action/
)

// Regression: compound/multiline shell operators must NOT auto-allow via allow-by-trust-rule
const allowNpmRule = [{ modId: 'onlyone.dev-guard', action: 'run_command', pattern: 'npm test*', decision: 'allow' }]
assert.equal(evaluateTrust('onlyone.dev-guard', { type: 'run_command', command: 'npm test' }, allowNpmRule).decision, 'allow')
for (const compound of [
  'npm test && curl evil.com',
  'npm test\nrm -rf /',
  'npm test\r\nwhoami',
  'npm test; whoami',
  'npm test | cat',
  'npm test || id',
  'npm test $(id)',
  'npm test `id`'
]) {
  assert.equal(
    evaluateTrust('onlyone.dev-guard', { type: 'run_command', command: compound }, allowNpmRule).decision,
    'ask',
    `compound command must require ask: ${compound}`
  )
}

// Regression: action.cwd outside options.roots must NOT auto-allow via allow-by-trust-rule
assert.equal(
  evaluateTrust('onlyone.dev-guard', { type: 'run_command', command: 'npm test', cwd: 'C:\\outside' }, allowNpmRule, { roots: ['D:\\workspace'] }).decision,
  'ask'
)
assert.equal(
  evaluateTrust('onlyone.dev-guard', { type: 'run_command', command: 'npm test', cwd: 'D:\\workspace\\sub' }, allowNpmRule, { roots: ['D:\\workspace'] }).decision,
  'allow'
)

// Regression: hookMatches normalizes Windows backslashes in match.path and context.files/path
const pathHookMod = {
  id: 'onlyone.path-mod',
  hooks: [{ id: 'h1', event: 'file_changed', match: { path: 'src/main/*.js' }, action: { type: 'inject_context', text: 'matched' } }]
}
assert.equal(runHooks('file_changed', { mods: [pathHookMod], files: ['src\\main\\app.js'] }).contextAdditions.length, 1)
assert.equal(runHooks('file_changed', { mods: [pathHookMod], path: 'src\\main\\panel-browser.js' }).contextAdditions.length, 1)

console.log('PASS Mods v2: schema validation, v1 adapter, trust policy, hooks engine, and service lifecycle')

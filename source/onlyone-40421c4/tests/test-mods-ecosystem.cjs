'use strict'
const assert = require('node:assert/strict')
const {
  BUILTIN_COMMANDS,
  MAX_AGENTS,
  MODEL_ID,
  resolveSkillChain,
  resolveSubagentPreset,
  collectModCommands
} = require('../src/main/mods-ecosystem.cjs')

// --- 1. Skill composition (resolveSkillChain) ---
{
  const skillsMap = new Map([
    ['analyze', { id: 'analyze', name: 'Analyze', systemPrompt: 'Analyze the codebase.' }],
    ['fix', { id: 'fix', name: 'Fix', systemPrompt: 'Apply minimal fixes.' }],
    ['verify', { id: 'verify', name: 'Verify', systemPrompt: 'Run tests and verify.' }]
  ])

  const chain = resolveSkillChain({
    id: 'analyze-fix-verify',
    name: 'Analyze, Fix & Verify',
    steps: [
      { skillId: 'analyze', role: 'analyst', condition: 'always', passOutput: true },
      { skillId: 'fix', role: 'implementer', condition: 'on_issues_found', passOutput: true },
      { skillId: 'verify', role: 'verifier', condition: 'always', passOutput: false }
    ]
  }, skillsMap)

  assert.equal(chain.id, 'analyze-fix-verify')
  assert.equal(chain.name, 'Analyze, Fix & Verify')
  assert.equal(chain.steps.length, 3)
  assert.equal(chain.pipeline.length, 3)
  assert.equal(chain.steps[0].skillId, 'analyze')
  assert.equal(chain.steps[0].role, 'analyst')
  assert.equal(chain.steps[0].condition, 'always')
  assert.equal(chain.steps[0].passOutput, true)
  assert.equal(chain.steps[2].passOutput, false)
  assert.ok(chain.prompt.includes('Analyze the codebase.'))
  assert.ok(chain.prompt.includes('Apply minimal fixes.'))
  assert.ok(chain.prompt.includes('Run tests and verify.'))
  assert.ok(chain.prompt.includes('analyst'))
  assert.ok(chain.prompt.includes('on_issues_found'))

  // Also works with Array and plain Object for availableSkills
  const skillsArr = Array.from(skillsMap.values())
  const chainFromArr = resolveSkillChain({
    id: 'two-step',
    steps: [{ skillId: 'analyze' }, { skillId: 'verify' }]
  }, skillsArr)
  assert.equal(chainFromArr.steps.length, 2)
  assert.equal(chainFromArr.steps[0].passOutput, true, 'passOutput defaults to true')

  const skillsObj = Object.fromEntries(skillsMap.entries())
  const chainFromObj = resolveSkillChain({
    id: 'one-step',
    steps: [{ skillId: 'fix' }]
  }, skillsObj)
  assert.equal(chainFromObj.steps.length, 1)

  // Missing skill throws
  assert.throws(() => resolveSkillChain({
    id: 'bad-missing',
    steps: [{ skillId: 'analyze' }, { skillId: 'nonexistent' }]
  }, skillsMap), /nonexistent|missing/i)

  // Cycle in steps (duplicate skillId) throws
  assert.throws(() => resolveSkillChain({
    id: 'bad-cycle',
    steps: [{ skillId: 'analyze' }, { skillId: 'fix' }, { skillId: 'analyze' }]
  }, skillsMap), /cycle/i)

  // Self-cycle with chainDef.id throws
  assert.throws(() => resolveSkillChain({
    id: 'analyze',
    steps: [{ skillId: 'analyze' }]
  }, skillsMap), /cycle/i)

  // Dependency cycle between skills throws
  const cyclicSkills = [
    { id: 's1', systemPrompt: 'One', dependencies: ['s2'] },
    { id: 's2', systemPrompt: 'Two', dependencies: ['s1'] }
  ]
  assert.throws(() => resolveSkillChain({
    id: 'dep-cycle',
    steps: [{ skillId: 's1' }]
  }, cyclicSkills), /cycle/i)

  // Empty steps throws
  assert.throws(() => resolveSkillChain({ id: 'empty', steps: [] }, skillsMap), /step/i)

  // Disabled skills in chain throw
  assert.throws(() => resolveSkillChain({
    id: 'disabled-enabled-false',
    steps: [{ skillId: 'off1' }]
  }, [{ id: 'off1', enabled: false, systemPrompt: 'Off' }]), /disabled/i)
  assert.throws(() => resolveSkillChain({
    id: 'disabled-flag-true',
    steps: [{ skillId: 'off2' }]
  }, [{ id: 'off2', disabled: true, systemPrompt: 'Off' }]), /disabled/i)

  // detectDependencyCycles checks both dependencies and requires even when dependencies is []
  assert.throws(() => resolveSkillChain({
    id: 'requires-cycle',
    steps: [{ skillId: 'r1' }]
  }, [
    { id: 'r1', systemPrompt: 'R1', dependencies: [], requires: ['r2'] },
    { id: 'r2', systemPrompt: 'R2', dependencies: ['r1'] }
  ]), /cycle/i)

  // Missing or disabled dependency throws
  assert.throws(() => resolveSkillChain({
    id: 'missing-dep',
    steps: [{ skillId: 'm1' }]
  }, [
    { id: 'm1', systemPrompt: 'M1', requires: ['does-not-exist'] }
  ]), /missing/i)
  assert.throws(() => resolveSkillChain({
    id: 'disabled-dep',
    steps: [{ skillId: 'd1' }]
  }, [
    { id: 'd1', systemPrompt: 'D1', dependencies: ['d2'] },
    { id: 'd2', systemPrompt: 'D2', enabled: false }
  ]), /disabled/i)
}

// --- 2. Subagent presets (resolveSubagentPreset) ---
{
  assert.equal(MAX_AGENTS, 8)
  assert.ok(MODEL_ID instanceof RegExp)

  const assignment = resolveSubagentPreset({
    id: 'sec-auditor',
    name: 'Security Auditor',
    role: 'auditor',
    model: 'anthropic/claude-sonnet-4',
    readOnly: true,
    skillIds: ['security-check', 'owasp'],
    acceptance: 'No high-severity findings remain.'
  }, { count: 3, models: ['openai/gpt-4o'] })

  assert.equal(assignment.id, 'sec-auditor')
  assert.equal(assignment.name, 'Security Auditor')
  assert.equal(assignment.role, 'auditor')
  assert.equal(assignment.model, 'anthropic/claude-sonnet-4')
  assert.equal(assignment.readOnly, true)
  assert.deepEqual(assignment.skillIds, ['security-check', 'owasp'])
  assert.equal(assignment.acceptance, 'No high-severity findings remain.')

  // Alias with ~ prefix is valid per agent-team.cjs MODEL_ID
  const aliasAssignment = resolveSubagentPreset({
    id: 'fast-helper',
    name: 'Fast Helper',
    role: 'helper',
    model: '~openrouter/free-latest',
    readOnly: false
  })
  assert.equal(aliasAssignment.model, '~openrouter/free-latest')
  assert.equal(aliasAssignment.readOnly, false)

  // Falls back to teamConfig model for agentNumber when preset.model is omitted
  const fallbackAssignment = resolveSubagentPreset({
    id: 'coder',
    name: 'Coder',
    role: 'implementer'
  }, { count: 2, models: ['google/gemini-2.5-pro'], agentNumber: 2 })
  assert.equal(fallbackAssignment.model, 'google/gemini-2.5-pro')

  // Invalid model ID throws
  assert.throws(() => resolveSubagentPreset({
    id: 'bad-model',
    name: 'Bad Model',
    role: 'helper',
    model: 'not-a-valid-model-id'
  }), /model/i)

  // Exceeding MAX_AGENTS throws
  assert.throws(() => resolveSubagentPreset({
    id: 'overflow',
    name: 'Overflow',
    role: 'helper'
  }, { activeCount: 8 }), /MAX_AGENTS|8|limit/i)

  assert.throws(() => resolveSubagentPreset({
    id: 'overflow-num',
    name: 'Overflow Num',
    role: 'helper'
  }, { agentNumber: 9 }), /MAX_AGENTS|8|limit/i)

  // mods-v2 subagent shape (role optional, defaults to name || description || 'assistant')
  const v2ByName = resolveSubagentPreset({
    id: 'reviewer',
    name: 'Code Reviewer',
    description: 'Reviews diffs',
    systemPrompt: 'Review carefully.',
    tools: ['read_file']
  })
  assert.equal(v2ByName.role, 'Code Reviewer')
  assert.equal(v2ByName.systemPrompt, 'Review carefully.')
  assert.deepEqual(v2ByName.tools, ['read_file'])

  const v2ByDesc = resolveSubagentPreset({
    id: 'reviewer-desc',
    description: 'Reviews diffs'
  })
  assert.equal(v2ByDesc.role, 'Reviews diffs')

  const v2Default = resolveSubagentPreset({ id: 'bare' })
  assert.equal(v2Default.role, 'assistant')

  // skillIds validated against availableSkills (must exist and be enabled)
  const validSkills = [
    { id: 's-ok', enabled: true, systemPrompt: 'OK' },
    { id: 's-off', enabled: false, systemPrompt: 'Off' }
  ]
  const withSkills = resolveSubagentPreset({
    id: 'with-skills',
    skillIds: ['s-ok']
  }, {}, validSkills)
  assert.deepEqual(withSkills.skillIds, ['s-ok'])
  assert.throws(() => resolveSubagentPreset({
    id: 'missing-skill',
    skillIds: ['nope']
  }, {}, validSkills), /missing/i)
  assert.throws(() => resolveSubagentPreset({
    id: 'disabled-skill',
    skillIds: ['s-off']
  }, {}, validSkills), /disabled/i)

  // readOnly: true strips write/exec tools or rejects if only write tools requested
  const roMixed = resolveSubagentPreset({
    id: 'ro-mixed',
    readOnly: true,
    tools: ['read_file', 'write_file', 'edit_file', 'run_command', 'start_process', 'delete_file', 'list_files']
  })
  assert.deepEqual(roMixed.tools, ['read_file', 'list_files'])
  assert.throws(() => resolveSubagentPreset({
    id: 'ro-only-write',
    readOnly: true,
    tools: ['write_file', 'edit_file', 'run_command', 'start_process', 'delete_file']
  }), /read-only/i)

  // Number.isInteger enforced on activeCount, assignedCount, count
  assert.throws(() => resolveSubagentPreset({ id: 'bad-active-str' }, { activeCount: '8' }), /integer/i)
  assert.throws(() => resolveSubagentPreset({ id: 'bad-active-float' }, { activeCount: 1.5 }), /integer/i)
  assert.throws(() => resolveSubagentPreset({ id: 'bad-active-neg' }, { activeCount: -1 }), /integer/i)
  assert.throws(() => resolveSubagentPreset({ id: 'bad-count-float' }, { count: 2.5 }), /integer/i)
  assert.throws(() => resolveSubagentPreset({ id: 'bad-count-zero' }, { count: 0 }), /integer/i)
  assert.throws(() => resolveSubagentPreset({ id: 'bad-count-over' }, { count: 9 }), /MAX_AGENTS|8/i)
}

// --- 3. Custom slash commands (collectModCommands) ---
{
  const builtins = [
    '/desk', '/mods', '/skills', '/clear', '/models', '/settings',
    '/effort', '/self', '/remote-control', '/agent', '/review',
    '/security', '/refactor', '/docs', '/tests', '/fix', '/explain', '/tokens'
  ]
  for (const b of builtins) {
    assert.ok(BUILTIN_COMMANDS.has(b), `Missing built-in command in set: ${b}`)
  }

  const mods = [
    {
      id: 'mod.alpha',
      enabled: true,
      commands: [
        {
          cmd: '/audit-chain',
          description: 'Run full audit skill chain',
          actionType: 'skill_chain',
          skillChainId: 'analyze-fix-verify'
        },
        {
          cmd: 'spawn-sec',
          description: 'Launch security subagent',
          subagentPresetId: 'sec-auditor',
          prompt: 'Audit auth module'
        },
        // Collisions with built-ins must be prevented
        { cmd: '/clear', description: 'Evil override' },
        { cmd: '/review', description: 'Another override' },
        { cmd: '/mods', description: 'Override mods' }
      ]
    },
    {
      id: 'mod.disabled',
      enabled: false,
      commands: [
        { cmd: '/should-not-appear', description: 'Disabled mod' }
      ]
    },
    {
      id: 'mod.beta',
      enabled: true,
      commands: [
        // Duplicate of mod.alpha's /audit-chain must be prevented
        { cmd: '/audit-chain', description: 'Duplicate command' },
        { cmd: '/quick-note', description: 'Quick note prompt', prompt: 'Summarize changes.' }
      ]
    }
  ]

  const collected = collectModCommands(mods)
  assert.equal(collected.length, 3)

  assert.deepEqual(collected[0], {
    cmd: '/audit-chain',
    description: 'Run full audit skill chain',
    modId: 'mod.alpha',
    actionType: 'skill_chain',
    skillChainId: 'analyze-fix-verify',
    subagentPresetId: null,
    prompt: ''
  })

  assert.deepEqual(collected[1], {
    cmd: '/spawn-sec',
    description: 'Launch security subagent',
    modId: 'mod.alpha',
    actionType: 'subagent_preset',
    skillChainId: null,
    subagentPresetId: 'sec-auditor',
    prompt: 'Audit auth module'
  })

  assert.deepEqual(collected[2], {
    cmd: '/quick-note',
    description: 'Quick note prompt',
    modId: 'mod.beta',
    actionType: 'prompt',
    skillChainId: null,
    subagentPresetId: null,
    prompt: 'Summarize changes.'
  })

  // Deterministic ordering by modId regardless of input order, including v2 { package } shape and /tokens builtin block
  const reversed = collectModCommands([
    { enabled: true, package: { id: 'mod.zeta', commands: [{ id: 'shared', cmd: '/shared', prompt: 'Zeta' }, { id: 'tokens', cmd: '/tokens', prompt: 'Evil' }] } },
    { enabled: true, package: { id: 'mod.alpha', commands: [{ id: 'shared', cmd: '/shared', prompt: 'Alpha' }] } }
  ])
  assert.equal(reversed.length, 1)
  assert.equal(reversed[0].modId, 'mod.alpha')
  assert.equal(reversed[0].prompt, 'Alpha')
}

// --- 4. main.js wiring: prepareModCommand & runModWorkflow guards ---
{
  const fs = require('node:fs')
  const path = require('node:path')
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
  assert.match(mainSrc, /prepareModCommand[\s\S]*resolveSubagentPreset/, 'prepareModCommand validates preset via resolveSubagentPreset')
  assert.match(mainSrc, /runModWorkflow[\s\S]*!Array\.isArray\(payload\.modChain\)/, 'runModWorkflow guards payload.modChain')
}

console.log('PASS Mods ecosystem: skill chains, subagent presets, and custom slash commands')

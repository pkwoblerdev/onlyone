'use strict'

const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { validatePackage: validateV1Package, checkDependencyCycles } = require('./mods.cjs')
const { evaluateCommand } = require('./command-rules.cjs')

const FORMAT = 'onlyone.mod'
const API_VERSION = 2
const MAX_PACKAGE_BYTES = 65536
const ID = /^[a-z][a-z0-9._-]{0,79}$/
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype'])

const HOOK_EVENTS = [
  'turn_start',
  'pre_tool',
  'post_tool',
  'file_changed',
  'check_failed',
  'check_passed',
  'turn_end',
  'desk_event'
]

const HOOK_ACTIONS = [
  'inject_context',
  'run_command',
  'block',
  'open_desk',
  'update_widget'
]

const PERMISSIONS = [
  'ui.panels',
  'ui.widgets',
  'events.observe',
  'chat.draft',
  'desk.open',
  'skills.suggest',
  'hooks.context',
  'hooks.block',
  'commands.run',
  'skills.chain',
  'subagents.spawn'
]

const TONES = ['info', 'warning', 'success', 'error']
const SURFACES = ['main', 'desk']
const WIDGET_SURFACES = ['main', 'desk', 'status', 'both']
const WIDGET_KINDS = ['badge', 'card', 'list', 'metric']
const TRUST_DECISIONS = ['allow', 'ask', 'deny']
const SAFE_ACTIONS = new Set(['inject_context', 'update_widget', 'open_desk', 'block'])
const SCENARIO_EVENTS = ['turn_start', 'turn_end', 'check_failed', 'file_changed']
const SCENARIO_ACTIONS = ['boost_skills', 'select_loadout']

const V1_EVENT_TO_V2_HOOK = {
  'files.changed': 'file_changed',
  'desk.file.changed': 'desk_event',
  'check.failed': 'check_failed',
  'check.passed': 'post_tool',
  'turn.completed': 'turn_end',
  'turn.failed': 'turn_end'
}

const copy = value => JSON.parse(JSON.stringify(value))
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function object (value, keys) {
  if (
    !value ||
    Array.isArray(value) ||
    typeof value !== 'object' ||
    Object.prototype.hasOwnProperty.call(value, '__proto__') ||
    Object.keys(value).some(key => !keys.includes(key))
  ) {
    throw Error('invalid-object')
  }
  return value
}

function text (value, limit, empty = false) {
  if (
    typeof value !== 'string' ||
    (!empty && !value.trim()) ||
    value.length > limit ||
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value)
  ) {
    throw Error('invalid-text')
  }
  return value
}

function identifier (value) {
  if (typeof value !== 'string' || !ID.test(value) || RESERVED_IDS.has(value)) {
    throw Error('invalid-id')
  }
  return value
}

function globMatch (pattern, value) {
  if (typeof pattern !== 'string' || typeof value !== 'string') return false
  const p = pattern.toLowerCase()
  const v = value.toLowerCase()
  let pi = 0
  let vi = 0
  let starIdx = -1
  let matchIdx = 0
  while (vi < v.length) {
    if (pi < p.length && (p[pi] === '?' || p[pi] === v[vi])) {
      pi++
      vi++
    } else if (pi < p.length && p[pi] === '*') {
      while (pi + 1 < p.length && p[pi + 1] === '*') pi++
      starIdx = pi
      matchIdx = vi
      pi++
    } else if (starIdx !== -1) {
      pi = starIdx + 1
      matchIdx++
      vi = matchIdx
    } else {
      return false
    }
  }
  while (pi < p.length && p[pi] === '*') pi++
  return pi === p.length
}

function hasProtoKey (value, seen = new Set()) {
  if (!value || typeof value !== 'object') return false
  if (seen.has(value)) return false
  seen.add(value)
  if (Object.prototype.hasOwnProperty.call(value, '__proto__')) return true
  const items = Array.isArray(value) ? value : Object.values(value)
  return items.some(item => hasProtoKey(item, seen))
}

function validatePanels (panelsInput, required) {
  if (panelsInput === undefined) return []
  if (!Array.isArray(panelsInput) || panelsInput.length > 8) throw Error('invalid-panels')
  const panels = panelsInput.map(panel => {
    object(panel, ['id', 'title', 'body', 'surfaces', 'metrics', 'buttons'])
    if (
      !Array.isArray(panel.surfaces) ||
      !panel.surfaces.length ||
      panel.surfaces.some(s => !SURFACES.includes(s)) ||
      new Set(panel.surfaces).size !== panel.surfaces.length
    ) {
      throw Error('invalid-surface')
    }
    required.add('ui.panels')
    const metrics = panel.metrics === undefined ? [] : panel.metrics
    if (
      !Array.isArray(metrics) ||
      metrics.length > 3 ||
      metrics.some(m => !['files', 'passed', 'failed'].includes(m)) ||
      new Set(metrics).size !== metrics.length
    ) {
      throw Error('invalid-metric')
    }
    if (metrics.length) required.add('events.observe')
    const rawButtons = panel.buttons === undefined ? [] : panel.buttons
    if (!Array.isArray(rawButtons) || rawButtons.length > 4) throw Error('invalid-buttons')
    const buttons = rawButtons.map(button => {
      object(button, ['id', 'label', 'action'])
      object(button.action, ['type', 'text', 'skillId'])
      const action = { type: button.action.type }
      if (action.type === 'open_desk') {
        if (button.action.text !== undefined || button.action.skillId !== undefined) throw Error('invalid-action')
        required.add('desk.open')
      } else if (action.type === 'draft') {
        required.add('chat.draft')
        action.text = text(button.action.text, 2000)
        if (button.action.skillId !== undefined) {
          action.skillId = text(button.action.skillId, 160)
          required.add('skills.suggest')
        }
      } else {
        throw Error('unsupported-action')
      }
      return { id: identifier(button.id), label: text(button.label, 80), action }
    })
    if (new Set(buttons.map(b => b.id)).size !== buttons.length) throw Error('duplicate-button')
    return {
      id: identifier(panel.id),
      title: text(panel.title, 100),
      body: text(panel.body === undefined ? '' : panel.body, 2000, true),
      surfaces: [...panel.surfaces],
      metrics: [...metrics],
      buttons
    }
  })
  if (new Set(panels.map(p => p.id)).size !== panels.length) throw Error('duplicate-panel')
  return panels
}

function validateWidgets (widgetsInput, required) {
  if (widgetsInput === undefined) return []
  if (!Array.isArray(widgetsInput) || widgetsInput.length > 16) throw Error('invalid-widgets')
  const widgets = widgetsInput.map(widget => {
    object(widget, ['id', 'title', 'surface', 'kind', 'initialText', 'tone'])
    if (!WIDGET_SURFACES.includes(widget.surface)) throw Error('invalid-surface')
    const kind = widget.kind === undefined ? 'badge' : widget.kind
    if (!WIDGET_KINDS.includes(kind)) throw Error('invalid-widget')
    const tone = widget.tone === undefined ? 'info' : widget.tone
    if (!TONES.includes(tone)) throw Error('invalid-widget')
    required.add('ui.widgets')
    return {
      id: identifier(widget.id),
      title: text(widget.title, 100),
      surface: widget.surface,
      kind,
      initialText: text(widget.initialText === undefined ? '' : widget.initialText, 1000, true),
      tone
    }
  })
  if (new Set(widgets.map(w => w.id)).size !== widgets.length) throw Error('duplicate-widget')
  return widgets
}

function validateHookAction (event, action, required) {
  object(action, ['type', 'text', 'command', 'cwd', 'reason', 'target', 'widgetId', 'tone', 'state'])
  if (!HOOK_ACTIONS.includes(action.type)) throw Error('invalid-hook-action')
  // Success is a display-only notification, never an additional command trigger.
  if (event === 'check_passed' && action.type !== 'update_widget') throw Error('invalid-hook-action')
  if (action.type === 'inject_context') {
    required.add('hooks.context')
    return { type: 'inject_context', text: text(action.text, 4000) }
  }
  if (action.type === 'run_command') {
    required.add('commands.run')
    const result = { type: 'run_command', command: text(action.command, 1000) }
    if (action.cwd !== undefined) result.cwd = text(action.cwd, 500)
    return result
  }
  if (action.type === 'block') {
    if (event !== 'pre_tool') throw Error('invalid-hook-action')
    required.add('hooks.block')
    return { type: 'block', reason: text(action.reason, 500) }
  }
  if (action.type === 'open_desk') {
    required.add('desk.open')
    const result = { type: 'open_desk' }
    if (action.target !== undefined) result.target = text(action.target, 500)
    return result
  }
  required.add('ui.widgets')
  const result = { type: 'update_widget', widgetId: identifier(action.widgetId) }
  if (action.text !== undefined) result.text = text(action.text, 1000, true)
  if (action.tone !== undefined) {
    if (!TONES.includes(action.tone)) throw Error('invalid-hook-action')
    result.tone = action.tone
  }
  if (action.state !== undefined) {
    if (!action.state || Array.isArray(action.state) || typeof action.state !== 'object' || hasProtoKey(action.state)) {
      throw Error('invalid-hook-action')
    }
    result.state = copy(action.state)
  }
  return result
}

function validateHooks (hooksInput, required) {
  if (hooksInput === undefined) return []
  if (!Array.isArray(hooksInput) || hooksInput.length > 32) throw Error('invalid-hooks')
  const hooks = hooksInput.map((hook, index) => {
    object(hook, ['id', 'event', 'match', 'action'])
    if (!HOOK_EVENTS.includes(hook.event)) throw Error('invalid-hook-event')
    const id = hook.id === undefined ? `hook-${index + 1}` : identifier(hook.id)
    let match
    if (hook.match !== undefined) {
      object(hook.match, ['tool', 'path', 'pattern'])
      match = {}
      if (hook.match.tool !== undefined) match.tool = text(hook.match.tool, 120)
      if (hook.match.path !== undefined) match.path = text(hook.match.path, 400)
      if (hook.match.pattern !== undefined) match.pattern = text(hook.match.pattern, 400)
    }
    const action = validateHookAction(hook.event, hook.action, required)
    return { id, event: hook.event, ...(match ? { match } : {}), action }
  })
  if (new Set(hooks.map(h => h.id)).size !== hooks.length) throw Error('duplicate-hook')
  return hooks
}

function validateCommands (commandsInput, required) {
  if (commandsInput === undefined) return []
  if (!Array.isArray(commandsInput) || commandsInput.length > 32) throw Error('invalid-commands')
  const commands = commandsInput.map(cmd => {
    object(cmd, ['id', 'name', 'description', 'command', 'trust', 'cmd', 'prompt', 'skillChainId', 'subagentPresetId'])
    const actions = ['command', 'prompt', 'skillChainId', 'subagentPresetId'].filter(key => cmd[key] !== undefined)
    if (actions.length !== 1) throw Error('invalid-command')
    const action = actions[0]
    required.add({ command: 'commands.run', prompt: 'chat.draft', skillChainId: 'skills.chain', subagentPresetId: 'subagents.spawn' }[action])
    if (cmd.trust !== undefined && (action !== 'command' || !TRUST_DECISIONS.includes(cmd.trust))) throw Error('invalid-command')
    if (cmd.cmd !== undefined && (typeof cmd.cmd !== 'string' || !/^\/[a-z][a-z0-9_-]{0,39}$/.test(cmd.cmd))) throw Error('invalid-command')
    return {
      id: identifier(cmd.id),
      name: text(cmd.name, 80),
      description: text(cmd.description === undefined ? '' : cmd.description, 400, true),
      ...(cmd.cmd === undefined ? {} : { cmd: cmd.cmd }),
      [action]: action.endsWith('Id') ? identifier(cmd[action]) : text(cmd[action], 1000),
      ...(cmd.trust !== undefined ? { trust: cmd.trust } : {})
    }
  })
  if (new Set(commands.map(c => c.id)).size !== commands.length) throw Error('duplicate-command')
  return commands
}

function validateSkillChains (chainsInput, required) {
  if (chainsInput === undefined) return []
  if (!Array.isArray(chainsInput) || chainsInput.length > 16) throw Error('invalid-skill-chains')
  const chains = chainsInput.map(chain => {
    object(chain, ['id', 'name', 'description', 'steps'])
    if (!Array.isArray(chain.steps) || !chain.steps.length || chain.steps.length > 16) throw Error('invalid-skill-chains')
    required.add('skills.chain')
    const steps = chain.steps.map(step => {
      object(step, ['skillId', 'prompt', 'onError'])
      if (step.onError !== undefined && !['stop', 'continue'].includes(step.onError)) throw Error('invalid-skill-chains')
      return {
        skillId: text(step.skillId, 160),
        ...(step.prompt !== undefined ? { prompt: text(step.prompt, 2000) } : {}),
        ...(step.onError !== undefined ? { onError: step.onError } : {})
      }
    })
    return {
      id: identifier(chain.id),
      name: text(chain.name, 80),
      description: text(chain.description === undefined ? '' : chain.description, 400, true),
      steps
    }
  })
  if (new Set(chains.map(c => c.id)).size !== chains.length) throw Error('duplicate-skill-chain')
  return chains
}

function validateSubagents (subagentsInput, required) {
  if (subagentsInput === undefined) return []
  if (!Array.isArray(subagentsInput) || subagentsInput.length > 16) throw Error('invalid-subagents')
  const subagents = subagentsInput.map(agent => {
    object(agent, ['id', 'name', 'description', 'systemPrompt', 'tools', 'model'])
    required.add('subagents.spawn')
    let tools
    if (agent.tools !== undefined) {
      if (!Array.isArray(agent.tools) || agent.tools.length > 32) throw Error('invalid-subagents')
      tools = agent.tools.map(t => text(t, 80))
    }
    return {
      id: identifier(agent.id),
      name: text(agent.name, 80),
      description: text(agent.description === undefined ? '' : agent.description, 400, true),
      systemPrompt: text(agent.systemPrompt, 8000),
      ...(tools ? { tools } : {}),
      ...(agent.model !== undefined ? { model: text(agent.model, 80) } : {})
    }
  })
  if (new Set(subagents.map(a => a.id)).size !== subagents.length) throw Error('duplicate-subagent')
  return subagents
}

function validateScenarios (scenariosInput, required) {
  if (scenariosInput === undefined) return []
  if (!Array.isArray(scenariosInput) || scenariosInput.length > 32) throw Error('invalid-scenarios')
  const scenarios = scenariosInput.map((item, index) => {
    object(item, ['id', 'name', 'condition', 'action', 'enabled'])
    const id = item.id === undefined ? `scenario-${index + 1}` : identifier(item.id)
    const name = text(item.name === undefined ? id : item.name, 100)
    const enabled = item.enabled === undefined ? true : Boolean(item.enabled)
    if (item.condition === undefined) throw Error('invalid-scenario')
    object(item.condition, ['event', 'textPattern', 'filePattern', 'minFailedChecks', 'minSavedTokens'])
    const condition = {}
    if (item.condition.event !== undefined) {
      if (!SCENARIO_EVENTS.includes(item.condition.event)) throw Error('invalid-scenario')
      condition.event = item.condition.event
    }
    if (item.condition.textPattern !== undefined) condition.textPattern = text(item.condition.textPattern, 400)
    if (item.condition.filePattern !== undefined) condition.filePattern = text(item.condition.filePattern, 400)
    if (item.condition.minFailedChecks !== undefined) {
      if (!Number.isInteger(item.condition.minFailedChecks) || item.condition.minFailedChecks < 0) throw Error('invalid-scenario')
      condition.minFailedChecks = item.condition.minFailedChecks
    }
    if (item.condition.minSavedTokens !== undefined) {
      if (!Number.isInteger(item.condition.minSavedTokens) || item.condition.minSavedTokens < 0) throw Error('invalid-scenario')
      condition.minSavedTokens = item.condition.minSavedTokens
    }

    if (item.action === undefined) throw Error('invalid-scenario')
    object(item.action, ['type', 'loadoutId', 'skillIds', 'xpBonus'])
    if (!SCENARIO_ACTIONS.includes(item.action.type)) throw Error('invalid-scenario')
    required.add('skills.suggest')
    const action = { type: item.action.type }
    if (action.type === 'select_loadout') {
      action.loadoutId = identifier(item.action.loadoutId)
    } else {
      if (!Array.isArray(item.action.skillIds) || !item.action.skillIds.length || item.action.skillIds.length > 16) {
        throw Error('invalid-scenario')
      }
      const seenSkillIds = new Set()
      action.skillIds = []
      for (const rawSkill of item.action.skillIds) {
        const s = text(rawSkill, 120)
        if (RESERVED_IDS.has(s) || ['toString', 'valueOf', 'hasOwnProperty', 'toLocaleString'].includes(s)) {
          throw Error('invalid-scenario')
        }
        if (!seenSkillIds.has(s)) {
          seenSkillIds.add(s)
          action.skillIds.push(s)
        }
      }
      if (item.action.xpBonus !== undefined) {
        if (!Number.isInteger(item.action.xpBonus) || item.action.xpBonus < 0 || item.action.xpBonus > 500) {
          throw Error('invalid-scenario')
        }
        action.xpBonus = item.action.xpBonus
      }
    }
    return { id, name, enabled, condition, action }
  })
  if (new Set(scenarios.map(s => s.id)).size !== scenarios.length) throw Error('duplicate-scenario')
  return scenarios
}

function adaptV1Package (v1Input) {
  const v1 = validateV1Package(v1Input)
  const permissions = new Set(v1.permissions)
  const hooks = []
  for (let i = 0; i < v1.rules.length; i++) {
    const rule = v1.rules[i]
    const hookEvent = V1_EVENT_TO_V2_HOOK[rule.event]
    if (!hookEvent) continue
    const promptText = rule.prompt || rule.text
    permissions.add('hooks.context')
    hooks.push({
      id: `v1-rule-${i + 1}`,
      event: hookEvent,
      action: { type: 'inject_context', text: promptText }
    })
  }
  const adapted = {
    format: FORMAT,
    apiVersion: API_VERSION,
    id: v1.id,
    name: v1.name,
    version: v1.version,
    description: v1.description,
    permissions: [...permissions].sort(),
    ...(v1.dependencies ? { dependencies: [...v1.dependencies] } : {}),
    panels: copy(v1.panels),
    hooks
  }
  return validatePackage(adapted)
}

function validatePackage (input) {
  let rawBytes = null
  if (typeof input === 'string') {
    rawBytes = Buffer.byteLength(input)
    if (rawBytes > MAX_PACKAGE_BYTES) throw Error('package-limit')
    input = JSON.parse(input)
  }
  if (!input || Array.isArray(input) || typeof input !== 'object' || Object.prototype.hasOwnProperty.call(input, '__proto__')) {
    throw Error('invalid-object')
  }
  if (input.format === FORMAT && input.apiVersion === 1) {
    if (rawBytes !== null && rawBytes > 32768) throw Error('package-limit')
    return adaptV1Package(input)
  }
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_PACKAGE_BYTES) throw Error('package-limit')

  object(input, [
    'format',
    'apiVersion',
    'id',
    'name',
    'version',
    'description',
    'permissions',
    'dependencies',
    'panels',
    'hooks',
    'commands',
    'skillChains',
    'subagents',
    'widgets',
    'scenarios'
  ])

  if (
    input.format !== FORMAT ||
    input.apiVersion !== API_VERSION ||
    typeof input.version !== 'string' ||
    !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(input.version)
  ) {
    throw Error('unsupported-version')
  }

  const id = identifier(input.id)
  let dependencies = []
  if (input.dependencies !== undefined) {
    if (!Array.isArray(input.dependencies) || input.dependencies.length > 16) throw Error('invalid-dependencies')
    if (new Set(input.dependencies).size !== input.dependencies.length) throw Error('invalid-dependencies')
    dependencies = input.dependencies.map(dep => {
      const depId = identifier(dep)
      if (depId === id) throw Error('cyclic-dependency')
      return depId
    })
  }

  if (
    !Array.isArray(input.permissions) ||
    input.permissions.some(p => !PERMISSIONS.includes(p)) ||
    new Set(input.permissions).size !== input.permissions.length
  ) {
    throw Error('invalid-permission')
  }

  const required = new Set()
  const panels = validatePanels(input.panels, required)
  const widgets = validateWidgets(input.widgets, required)
  const hooks = validateHooks(input.hooks, required)
  const commands = validateCommands(input.commands, required)
  const skillChains = validateSkillChains(input.skillChains, required)
  const subagents = validateSubagents(input.subagents, required)
  const scenarios = validateScenarios(input.scenarios, required)
  if (commands.some(cmd => (cmd.skillChainId && !skillChains.some(chain => chain.id === cmd.skillChainId)) ||
    (cmd.subagentPresetId && !subagents.some(agent => agent.id === cmd.subagentPresetId)))) throw Error('invalid-command')

  if ([...required].some(p => !input.permissions.includes(p))) {
    throw Error('permission-mismatch')
  }

  const pack = {
    format: FORMAT,
    apiVersion: API_VERSION,
    id,
    name: text(input.name, 100),
    version: input.version,
    description: text(input.description === undefined ? '' : input.description, 1000, true),
    permissions: [...new Set(input.permissions)].sort(),
    ...(dependencies.length ? { dependencies } : {}),
    panels,
    widgets,
    hooks,
    commands,
    skillChains,
    subagents,
    scenarios
  }

  if (Buffer.byteLength(JSON.stringify(pack)) > MAX_PACKAGE_BYTES) throw Error('package-limit')
  return pack
}

function normalizeTrustRules (rules) {
  if (!rules) return []
  if (Array.isArray(rules)) return rules
  if (typeof rules === 'object') {
    const out = []
    for (const [modId, actions] of Object.entries(rules)) {
      if (!actions || typeof actions !== 'object') continue
      for (const [action, decision] of Object.entries(actions)) {
        if (TRUST_DECISIONS.includes(decision)) out.push({ modId, action, decision })
      }
    }
    return out
  }
  return []
}

const COMPOUND_SHELL_RE = /[\r\n;`]|&&|\|\||\||\$\(/

function isCwdInsideRoots (cwd, roots) {
  const target = path.resolve(String(cwd))
  return roots.some(root => {
    const base = path.resolve(String(root))
    const rel = path.relative(base, target)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  })
}

function evaluateTrust (modId, action, rules = [], options = {}) {
  const actionType = typeof action === 'string' ? action : (action && action.type) || 'unknown'
  const commandText = typeof action === 'object' && action ? action.command : undefined
  const normalizedCommand = typeof commandText === 'string' ? commandText.replace(/[\r\n\t]+/g, ' ') : undefined
  const normalized = normalizeTrustRules(rules)

  let matchedDecision = null
  let matchedRule = null

  for (const rule of normalized) {
    if (!rule || !TRUST_DECISIONS.includes(rule.decision)) continue
    const modMatches = !rule.modId || rule.modId === '*' || rule.modId === modId
    const actionMatches = !rule.action || rule.action === '*' || rule.action === actionType
    const patternMatches = !rule.pattern || (typeof normalizedCommand === 'string' && globMatch(rule.pattern, normalizedCommand))
    if (!modMatches || !actionMatches || !patternMatches) continue

    if (rule.decision === 'deny') {
      return { decision: 'deny', modId, action: actionType, reason: 'denied-by-trust-rule', rule }
    }
    if (rule.decision === 'ask') {
      matchedDecision = 'ask'
      matchedRule = rule
    } else if (rule.decision === 'allow' && matchedDecision !== 'ask') {
      matchedDecision = 'allow'
      matchedRule = rule
    }
  }

  if (actionType === 'run_command' && typeof commandText === 'string') {
    const cmdEval = evaluateCommand(commandText, {
      rules: options.commandRules || [],
      cwd: options.cwd,
      roots: options.roots
    })
    if (cmdEval.action === 'ask' || cmdEval.action === 'deny') {
      return {
        decision: cmdEval.action,
        modId,
        action: actionType,
        reason: cmdEval.action === 'deny' ? 'denied-by-command-rule' : 'ask-by-command-rule',
        rule: cmdEval.rule
      }
    }
    if (matchedDecision === 'allow') {
      if (COMPOUND_SHELL_RE.test(commandText)) {
        return { decision: 'ask', modId, action: actionType, reason: 'compound-command-requires-confirmation', rule: matchedRule }
      }
      const actionCwd = (typeof action === 'object' && action && action.cwd) || options.cwd
      if (actionCwd && Array.isArray(options.roots) && options.roots.length > 0 && !isCwdInsideRoots(actionCwd, options.roots)) {
        return { decision: 'ask', modId, action: actionType, reason: 'cwd-outside-roots', rule: matchedRule }
      }
    }
  }

  if (matchedDecision) {
    return { decision: matchedDecision, modId, action: actionType, reason: `${matchedDecision}-by-trust-rule`, rule: matchedRule }
  }

  const defaultDecision = SAFE_ACTIONS.has(actionType) ? 'allow' : 'ask'
  return { decision: defaultDecision, modId, action: actionType, reason: `default-${defaultDecision}`, rule: null }
}

function hookMatches (hook, context) {
  if (!hook.match) return true
  if (hook.match.tool !== undefined && !globMatch(hook.match.tool, context.tool || '')) return false
  if (hook.match.path !== undefined) {
    const paths = Array.isArray(context.files) ? context.files : (context.path ? [context.path] : [])
    const normPattern = String(hook.match.path).replace(/\\/g, '/')
    if (!paths.some(p => globMatch(normPattern, String(p || '').replace(/\\/g, '/')))) return false
  }
  if (hook.match.pattern !== undefined) {
    const target = context.command || context.text || context.error || ''
    if (!globMatch(hook.match.pattern, target)) return false
  }
  return true
}

function runHooks (eventName, context = {}) {
  if (!HOOK_EVENTS.includes(eventName)) throw Error('invalid-hook-event')
  const rawMods = Array.isArray(context.mods) ? context.mods : []
  const enabledMods = rawMods
    .filter(item => item && item.enabled !== false)
    .map(item => (item.package ? item.package : item))
    .filter(pkg => pkg && Array.isArray(pkg.hooks))
    .sort((a, b) => a.id.localeCompare(b.id))

  const result = {
    event: eventName,
    blocked: false,
    reason: null,
    blockedBy: null,
    contextAdditions: [],
    commands: [],
    deskActions: [],
    widgetUpdates: [],
    results: []
  }

  for (const mod of enabledMods) {
    for (const hook of mod.hooks) {
      if (hook.event !== eventName || !hookMatches(hook, context)) continue
      const trust = evaluateTrust(mod.id, hook.action, context.trustRules, {
        commandRules: context.commandRules,
        cwd: hook.action.cwd || context.cwd,
        roots: context.roots
      })

      const entry = trust.decision === 'ask'
        ? { id: hook.id, modId: mod.id, hookId: hook.id, type: hook.action.type, status: 'needs-confirmation', decision: 'ask' }
        : { modId: mod.id, hookId: hook.id, type: hook.action.type, decision: trust.decision }
      result.results.push(entry)

      if (trust.decision === 'deny' || trust.decision === 'ask') continue

      if (hook.action.type === 'inject_context') {
        result.contextAdditions.push({ modId: mod.id, hookId: hook.id, text: hook.action.text })
      } else if (hook.action.type === 'block' && eventName === 'pre_tool') {
        if (!result.blocked) {
          result.blocked = true
          result.reason = hook.action.reason
          result.blockedBy = mod.id
        }
      } else if (hook.action.type === 'run_command') {
        result.commands.push({
          modId: mod.id,
          hookId: hook.id,
          command: hook.action.command,
          cwd: hook.action.cwd || context.cwd || null,
          decision: trust.decision,
          needsConfirmation: trust.decision === 'ask',
          rule: trust.rule
        })
      } else if (hook.action.type === 'open_desk') {
        result.deskActions.push({
          modId: mod.id,
          hookId: hook.id,
          target: hook.action.target || null
        })
      } else if (hook.action.type === 'update_widget') {
        result.widgetUpdates.push({
          modId: mod.id,
          hookId: hook.id,
          widgetId: hook.action.widgetId,
          ...(hook.action.text !== undefined ? { text: hook.action.text } : {}),
          ...(hook.action.tone !== undefined ? { tone: hook.action.tone } : {}),
          ...(hook.action.state !== undefined ? { state: copy(hook.action.state) } : {})
        })
      }
    }
  }

  return result
}

function scenarioMatches (scenario, eventName, context) {
  if (scenario.enabled === false) return false
  const cond = scenario.condition || {}
  if (cond.event !== undefined && cond.event !== eventName) return false
  if (cond.textPattern !== undefined && !globMatch(cond.textPattern, context.text || '')) return false
  if (cond.filePattern !== undefined) {
    const files = Array.isArray(context.files) ? context.files : (context.path ? [context.path] : [])
    const normPattern = String(cond.filePattern).replace(/\\/g, '/')
    if (!files.some(p => globMatch(normPattern, String(p || '').replace(/\\/g, '/')))) return false
  }
  if (cond.minFailedChecks !== undefined && (Number(context.failedChecks) || 0) < cond.minFailedChecks) return false
  if (cond.minSavedTokens !== undefined && (Number(context.savedTokens) || 0) < cond.minSavedTokens) return false
  return true
}

function runScenarios (eventName, context = {}, { explicitOnly = false } = {}) {
  const rawMods = Array.isArray(context.mods) ? context.mods : []
  const enabledMods = rawMods
    .filter(item => item && item.enabled !== false)
    .map(item => (item.package ? item.package : item))
    .filter(pkg => pkg && Array.isArray(pkg.scenarios) && pkg.scenarios.length)
    .sort((a, b) => a.id.localeCompare(b.id))

  const out = {
    event: eventName,
    selectedLoadout: null,
    boostedSkills: [],
    matched: []
  }

  for (const mod of enabledMods) {
    for (const scenario of mod.scenarios) {
      if (explicitOnly && !scenario.condition?.event) continue
      if (!scenarioMatches(scenario, eventName, context)) continue
      out.matched.push({ modId: mod.id, scenarioId: scenario.id, action: copy(scenario.action) })
      if (scenario.action.type === 'select_loadout') {
        out.selectedLoadout = scenario.action.loadoutId
      } else if (scenario.action.type === 'boost_skills') {
        out.boostedSkills.push({
          modId: mod.id,
          scenarioId: scenario.id,
          skillIds: [...scenario.action.skillIds],
          xpBonus: Number(scenario.action.xpBonus) || 0
        })
      }
    }
  }
  return out
}

// Each agent loop owns one tracker. Notifications and XP use the same completed
// checks; cancelled, timed-out and replayed tool results are not new outcomes.
function createTurnChecks () {
  const seen = new Set()
  let passed = 0, failed = 0
  function record (callId, result) {
    if (!callId || seen.has(callId) || !Number.isSafeInteger(result?.exitCode) ||
      result.aborted || result.timedOut || result.killUnconfirmed ||
      (result.exitCode === 0 && result.success !== true)) return null
    seen.add(callId)
    if (result.exitCode === 0) { passed++; return 'check.passed' }
    failed++
    return 'check.failed'
  }

  function outcome (context) {
    // Settle local rewards once per rule per turn, not once per failed retry.
    // Generic rules already run at turn_end. No tool, skill or model is invoked.
    const counts = {
      passedChecks: Math.max(passed, context.passedChecks || 0),
      failedChecks: Math.max(failed, context.failedChecks || 0)
    }
    const end = runScenarios('turn_end', { ...context, ...counts })
    if (failed) {
      const checks = runScenarios('check_failed', { ...context, failedChecks: failed }, { explicitOnly: true })
      end.boostedSkills.push(...checks.boostedSkills)
      end.matched.push(...checks.matched)
      end.selectedLoadout ??= checks.selectedLoadout
    }
    return { ...end, ...counts }
  }

  return { record, outcome }
}

function cleanState (value) {
  if (value === null || value === undefined) return { schemaVersion: 2, revision: 0, mods: [] }
  const isV1 = value.schemaVersion === 1
  if (!isV1) object(value, ['schemaVersion', 'revision', 'mods'])
  if (
    (!isV1 && value.schemaVersion !== 2) ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    !Array.isArray(value.mods) ||
    value.mods.length > 16
  ) {
    throw Error('invalid-state')
  }
  const mods = value.mods.map(item => {
    object(item, ['package', 'enabled', 'history'])
    if (typeof item.enabled !== 'boolean' || !Array.isArray(item.history) || item.history.length > 2) {
      throw Error('invalid-state')
    }
    const pack = validatePackage(item.package)
    const history = item.history.map(validatePackage)
    if (history.some(previous => previous.id !== pack.id)) throw Error('invalid-history')
    return { package: pack, enabled: item.enabled, history }
  })
  if (new Set(mods.map(item => item.package.id)).size !== mods.length) throw Error('duplicate-mod')
  return { schemaVersion: 2, revision: value.revision, mods }
}

function createModsV2 ({ storage, changed = () => {}, now = Date.now, trustRules = [], commandRules = [] }) {
  let state = cleanState(storage.load())
  let pending = null
  const fail = code => ({ ok: false, code })
  const notify = chatId => { try { changed(chatId) } catch {} }

  function save (mods) {
    const next = cleanState({ schemaVersion: 2, revision: state.revision + 1, mods })
    storage.save(next)
    state = next
    notify(null)
  }

  function preview (input) {
    pending = null
    try {
      const previous = typeof input?.rollback === 'string'
        ? state.mods.find(item => item.package.id === input.rollback)?.history[0]
        : null
      if (input?.rollback && !previous) return fail('no-history')
      const pack = validatePackage(previous || input?.package)
      const installed = state.mods.find(item => item.package.id === pack.id)
      if (!previous && installed && installed.package.version === pack.version && hash(installed.package) !== hash(pack)) {
        return fail('same-version')
      }
      if (!installed && state.mods.length >= 16) return fail('limit')
      const candidateMods = state.mods.filter(item => item.package.id !== pack.id).concat([{ package: pack }])
      if (checkDependencyCycles(candidateMods)) return fail('cyclic-dependency')
      pending = { token: randomUUID(), package: pack, revision: state.revision, expires: now() + 300000 }
      return {
        ok: true,
        token: pending.token,
        package: copy(pack),
        previousVersion: installed?.package.version || null,
        rollback: Boolean(previous),
        revision: state.revision
      }
    } catch (error) {
      return fail(error?.message === 'cyclic-dependency' ? 'cyclic-dependency' : 'invalid-package')
    }
  }

  function commit (token) {
    const intent = pending
    if (!intent || token !== intent.token) return fail('expired')
    pending = null
    if (now() > intent.expires) return fail('expired')
    if (state.revision !== intent.revision) return fail('conflict')
    try {
      const mods = copy(state.mods)
      const previous = mods.find(item => item.package.id === intent.package.id)
      const item = {
        package: intent.package,
        enabled: true,
        history: previous
          ? [previous.package, ...previous.history].filter(p => hash(p) !== hash(intent.package)).slice(0, 2)
          : []
      }
      if (previous) mods[mods.indexOf(previous)] = item
      else mods.push(item)
      save(mods)
      return { ok: true, revision: state.revision }
    } catch {
      return fail('write-failed')
    }
  }

  function change (id, revision, transform) {
    if (revision !== state.revision) return fail('conflict')
    if (!state.mods.some(item => item.package.id === id)) return fail('missing')
    try {
      save(transform(copy(state.mods)))
      return { ok: true, revision: state.revision }
    } catch {
      return fail('write-failed')
    }
  }

  const enabledPackages = () => state.mods
    .filter(item => item.enabled)
    .sort((a, b) => a.package.id.localeCompare(b.package.id))
    .map(item => item.package)

  return {
    preview,
    commit,
    list: () => ({ ok: true, revision: state.revision, mods: copy(state.mods) }),
    toggle: (id, enabled, revision) => typeof enabled !== 'boolean'
      ? fail('invalid')
      : change(id, revision, mods => mods.map(item => item.package.id === id ? { ...item, enabled } : item)),
    remove: (id, revision) => change(id, revision, mods => mods.filter(item => item.package.id !== id)),
    runHooks: (eventName, context = {}) => runHooks(eventName, {
      ...context,
      mods: state.mods,
      trustRules: context.trustRules !== undefined ? context.trustRules : trustRules,
      commandRules: context.commandRules !== undefined ? context.commandRules : commandRules
    }),
    evaluateTrust: (modId, action, rules) => evaluateTrust(modId, action, rules !== undefined ? rules : trustRules, { commandRules }),
    commands: () => enabledPackages().flatMap(pkg => pkg.commands.map(cmd => ({ ...copy(cmd), modId: pkg.id }))),
    skillChains: () => enabledPackages().flatMap(pkg => pkg.skillChains.map(chain => ({ ...copy(chain), modId: pkg.id }))),
    subagents: () => enabledPackages().flatMap(pkg => pkg.subagents.map(agent => ({ ...copy(agent), modId: pkg.id }))),
    widgets: () => enabledPackages().flatMap(pkg => pkg.widgets.map(widget => ({ ...copy(widget), modId: pkg.id }))),
    scenarios: () => enabledPackages().flatMap(pkg => (pkg.scenarios || []).map(s => ({ ...copy(s), modId: pkg.id }))),
    runScenarios: (eventName, context = {}) => runScenarios(eventName, { ...context, mods: state.mods })
  }
}

module.exports = {
  FORMAT,
  API_VERSION,
  HOOK_EVENTS,
  HOOK_ACTIONS,
  SCENARIO_EVENTS,
  SCENARIO_ACTIONS,
  PERMISSIONS,
  validatePackage,
  adaptV1Package,
  evaluateTrust,
  runHooks,
  runScenarios,
  createTurnChecks,
  cleanState,
  createModsV2
}

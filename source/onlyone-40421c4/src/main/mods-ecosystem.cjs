'use strict'
const { MAX_AGENTS, sanitizeAgentTeam, modelOfAgent } = require('./agent-team.cjs')

// Keep in sync with agent-team.cjs and src/renderer/slash-commands.js
const MODEL_ID = /^~?[A-Za-z0-9_.-]{1,60}\/[A-Za-z0-9_.:-]{1,100}$/
const CMD_NAME = /^\/[a-z0-9][a-z0-9_-]{0,31}$/

const BUILTIN_COMMANDS = new Set([
  '/desk',
  '/mods',
  '/skills',
  '/clear',
  '/models',
  '/settings',
  '/effort',
  '/self',
  '/remote-control',
  '/agent',
  '/review',
  '/security',
  '/refactor',
  '/docs',
  '/tests',
  '/fix',
  '/explain',
  '/tokens'
])

const WRITE_OR_EXEC_TOOLS = new Set([
  'write_file',
  'edit_file',
  'apply_patch',
  'create_directory',
  'move_path',
  'delete_path',
  'delete_file',
  'run_command',
  'start_process',
  'stop_process',
  'kill_process',
  'define_tool',
  'add_mcp_server',
  'add_skill',
  'update_skill',
  'delete_skill',
  'toggle_skill',
  'update_artifact',
  'dc_write',
  'dc_set_entry',
  'browse_click',
  'browse_input',
  'project_note',
  'project_topic_set',
  'project_plan_set'
])

function normalizeSkillsLookup (availableSkills) {
  const map = new Map()
  if (availableSkills instanceof Map) {
    for (const [k, v] of availableSkills.entries()) {
      if (v && typeof v === 'object') map.set(String(k), v)
    }
    return map
  }
  if (Array.isArray(availableSkills)) {
    for (const item of availableSkills) {
      if (!item || typeof item !== 'object') continue
      const key = item.id || item.slug || item.name
      if (key) map.set(String(key), item)
    }
    return map
  }
  if (availableSkills && typeof availableSkills === 'object') {
    for (const [k, v] of Object.entries(availableSkills)) {
      if (v && typeof v === 'object') map.set(String(k), v)
    }
  }
  return map
}

function detectDependencyCycles (startIds, skillsMap) {
  const state = new Map()
  function visit (id) {
    state.set(id, 1)
    const skill = skillsMap.get(id)
    const deps = [
      ...(Array.isArray(skill?.dependencies) ? skill.dependencies : []),
      ...(Array.isArray(skill?.requires) ? skill.requires : [])
    ]
    for (const dep of deps) {
      const depId = String(dep || '').trim()
      if (!depId) continue
      const st = state.get(depId) || 0
      if (st === 1) throw new Error(`Skill chain cycle detected at "${depId}".`)
      const depSkill = skillsMap.get(depId)
      if (!depSkill) {
        throw new Error(`Missing skill dependency "${depId}" required by "${id}".`)
      }
      if (depSkill.enabled === false || depSkill.disabled === true) {
        throw new Error(`Disabled skill dependency "${depId}" required by "${id}".`)
      }
      if (st === 0) visit(depId)
    }
    state.set(id, 2)
  }
  for (const id of startIds) {
    if ((state.get(id) || 0) === 0) visit(id)
  }
}

function formatStepPrompt (step, index, total) {
  const header = [`Step ${index + 1}/${total}: ${step.skillId}`]
  if (step.role) header.push(`role=${step.role}`)
  if (step.condition) header.push(`condition=${step.condition}`)
  header.push(step.passOutput ? 'passOutput=true (forward output to next step)' : 'passOutput=false')
  return `[${header.join(' | ')}]\n${step.systemPrompt}`.trim()
}

function resolveSkillChain (chainDef, availableSkills) {
  if (!chainDef || typeof chainDef !== 'object' || Array.isArray(chainDef)) {
    throw new Error('Invalid skill chain definition.')
  }
  if (!Array.isArray(chainDef.steps) || chainDef.steps.length === 0) {
    throw new Error('Skill chain must contain at least one step.')
  }

  const chainId = chainDef.id ? String(chainDef.id).trim() : ''
  const chainName = chainDef.name ? String(chainDef.name).trim() : chainId
  const skillsMap = normalizeSkillsLookup(availableSkills)
  const seen = new Set()
  const resolvedSteps = []

  for (let i = 0; i < chainDef.steps.length; i++) {
    const raw = chainDef.steps[i]
    if (!raw || typeof raw !== 'object') {
      throw new Error(`Invalid skill chain step at index ${i}.`)
    }
    const skillId = typeof raw.skillId === 'string' ? raw.skillId.trim() : ''
    if (!skillId) {
      throw new Error(`Skill chain step at index ${i} is missing skillId.`)
    }
    if (chainId && skillId === chainId) {
      throw new Error(`Skill chain cycle detected: "${chainId}" references itself.`)
    }
    if (seen.has(skillId)) {
      throw new Error(`Skill chain cycle detected: duplicate skill "${skillId}".`)
    }
    seen.add(skillId)

    const skill = skillsMap.get(skillId)
    if (!skill) {
      throw new Error(`Missing skill in chain: "${skillId}".`)
    }
    if (skill.enabled === false || skill.disabled === true) {
      throw new Error(`Disabled skill in chain: "${skillId}".`)
    }

    const role = raw.role ? String(raw.role).trim() : ''
    const condition = raw.condition ? String(raw.condition).trim() : 'always'
    const passOutput = raw.passOutput === undefined ? true : Boolean(raw.passOutput)
    const systemPrompt = String(skill.systemPrompt ?? skill.body ?? skill.prompt ?? '').trim()

    resolvedSteps.push({
      index: i,
      skillId,
      name: String(skill.name || skillId),
      role,
      condition,
      passOutput,
      systemPrompt,
      skill
    })
  }

  detectDependencyCycles(resolvedSteps.map(s => s.skillId), skillsMap)

  const total = resolvedSteps.length
  const pipeline = resolvedSteps.map((step, i) => ({
    step: i + 1,
    skillId: step.skillId,
    role: step.role,
    condition: step.condition,
    passOutput: step.passOutput,
    prompt: formatStepPrompt(step, i, total)
  }))

  const title = chainName ? `Skill chain: ${chainName}` : 'Skill chain'
  const prompt = `${title}\n\n${pipeline.map(p => p.prompt).join('\n\n')}`

  return {
    id: chainId,
    name: chainName,
    steps: resolvedSteps,
    pipeline,
    prompt
  }
}

function resolveSubagentPreset (presetDef, teamConfig, availableSkills) {
  if (!presetDef || typeof presetDef !== 'object' || Array.isArray(presetDef)) {
    throw new Error('Invalid subagent preset definition.')
  }
  const id = typeof presetDef.id === 'string' ? presetDef.id.trim() : ''
  if (!id) throw new Error('Subagent preset requires a non-empty id.')
  const rawName = typeof presetDef.name === 'string' ? presetDef.name.trim() : ''
  const name = rawName || id
  const description = typeof presetDef.description === 'string' ? presetDef.description.trim() : ''
  const rawRole = typeof presetDef.role === 'string' ? presetDef.role.trim() : ''
  const role = rawRole || rawName || description || 'assistant'
  const systemPrompt = typeof presetDef.systemPrompt === 'string' ? presetDef.systemPrompt.trim() : ''
  const readOnly = Boolean(presetDef.readOnly)
  let tools = Array.isArray(presetDef.tools)
    ? presetDef.tools.map(t => String(t || '').trim()).filter(Boolean)
    : undefined
  if (readOnly && Array.isArray(tools) && tools.length > 0) {
    const filtered = tools.filter(t => !WRITE_OR_EXEC_TOOLS.has(t))
    if (filtered.length === 0) {
      throw new Error(`Read-only subagent preset "${id}" cannot request only write/exec tools.`)
    }
    tools = filtered
  }

  const cfg = teamConfig && typeof teamConfig === 'object' ? teamConfig : {}
  if (cfg.activeCount !== undefined) {
    if (!Number.isInteger(cfg.activeCount) || cfg.activeCount < 0) {
      throw new Error('Active count must be a non-negative integer.')
    }
    if (cfg.activeCount >= MAX_AGENTS) {
      throw new Error(`Cannot assign subagent "${id}": MAX_AGENTS (${MAX_AGENTS}) limit reached.`)
    }
  }
  if (cfg.assignedCount !== undefined) {
    if (!Number.isInteger(cfg.assignedCount) || cfg.assignedCount < 0) {
      throw new Error('Assigned count must be a non-negative integer.')
    }
    if (cfg.assignedCount >= MAX_AGENTS) {
      throw new Error(`Cannot assign subagent "${id}": MAX_AGENTS (${MAX_AGENTS}) limit reached.`)
    }
  }
  if (cfg.count !== undefined && cfg.count !== null) {
    if (!Number.isInteger(cfg.count) || cfg.count < 1) {
      throw new Error('Team count must be a positive integer.')
    }
    if (cfg.count > MAX_AGENTS) {
      throw new Error(`Team count exceeds MAX_AGENTS (${MAX_AGENTS}).`)
    }
  }
  if (cfg.agentNumber !== undefined) {
    if (!Number.isInteger(cfg.agentNumber) || cfg.agentNumber < 1 || cfg.agentNumber > MAX_AGENTS) {
      throw new Error(`Agent number must be between 1 and MAX_AGENTS (${MAX_AGENTS}).`)
    }
  }

  const sanitizedTeam = sanitizeAgentTeam(cfg)
  let model = ''
  if (presetDef.model !== undefined && String(presetDef.model).trim() !== '') {
    const candidate = String(presetDef.model).trim()
    if (!MODEL_ID.test(candidate)) {
      throw new Error(`Invalid model ID "${candidate}" in subagent preset "${id}".`)
    }
    model = candidate
  } else if (Number.isInteger(cfg.agentNumber) && cfg.agentNumber >= 2) {
    model = modelOfAgent(sanitizedTeam, cfg.agentNumber)
  }

  const skillIds = Array.isArray(presetDef.skillIds)
    ? presetDef.skillIds.map(s => String(s || '').trim()).filter(Boolean)
    : []
  const skillsSource = availableSkills !== undefined
    ? availableSkills
    : cfg.availableSkills !== undefined
      ? cfg.availableSkills
      : cfg.skills
  if (skillsSource !== undefined) {
    const skillsMap = normalizeSkillsLookup(skillsSource)
    for (const sid of skillIds) {
      const skill = skillsMap.get(sid)
      if (!skill) {
        throw new Error(`Missing skill "${sid}" in subagent preset "${id}".`)
      }
      if (skill.enabled === false || skill.disabled === true) {
        throw new Error(`Disabled skill "${sid}" in subagent preset "${id}".`)
      }
    }
  }
  const acceptance = typeof presetDef.acceptance === 'string' ? presetDef.acceptance.trim() : ''

  return {
    id,
    name,
    role,
    ...(description ? { description } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(tools ? { tools } : {}),
    model,
    readOnly,
    skillIds,
    acceptance,
    permissions: readOnly ? 'plan' : 'acceptEdits',
    maxAgents: MAX_AGENTS
  }
}

function normalizeCommandName (raw) {
  const trimmed = String(raw || '').trim().toLowerCase()
  if (!trimmed) return ''
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`
}

function modIdentifier (mod) {
  const pkg = mod.package && typeof mod.package === 'object' ? mod.package : mod
  return String(mod.id || mod.modId || pkg.id || '').trim()
}

function collectModCommands (enabledMods) {
  if (!Array.isArray(enabledMods)) return []
  const seen = new Set()
  const descriptors = []
  const sortedMods = enabledMods
    .filter(mod => mod && typeof mod === 'object' && mod.enabled !== false)
    .sort((a, b) => modIdentifier(a).localeCompare(modIdentifier(b)))

  for (const mod of sortedMods) {
    const pkg = mod.package && typeof mod.package === 'object' ? mod.package : mod
    const modId = modIdentifier(mod)
    const commands = Array.isArray(mod.commands)
      ? mod.commands
      : Array.isArray(pkg.commands)
        ? pkg.commands
        : []

    for (const def of commands) {
      if (!def || typeof def !== 'object') continue
      const cmd = normalizeCommandName(def.cmd || def.id)
      if (!CMD_NAME.test(cmd)) continue
      if (BUILTIN_COMMANDS.has(cmd)) continue
      if (seen.has(cmd)) continue
      seen.add(cmd)

      const skillChainId = def.skillChainId ? String(def.skillChainId).trim() : null
      const subagentPresetId = def.subagentPresetId ? String(def.subagentPresetId).trim() : null
      const prompt = typeof def.prompt === 'string' ? def.prompt.trim() : ''
      const actionType = def.actionType
        ? String(def.actionType).trim()
        : skillChainId
          ? 'skill_chain'
          : subagentPresetId
            ? 'subagent_preset'
            : 'prompt'

      descriptors.push({
        cmd,
        description: String(def.description || def.desc || def.label || def.name || '').trim(),
        modId,
        actionType,
        skillChainId,
        subagentPresetId,
        prompt,
        ...(def.command ? { command: def.command, trust: def.trust } : {})
      })
    }
  }

  return descriptors
}

module.exports = {
  BUILTIN_COMMANDS,
  MAX_AGENTS,
  MODEL_ID,
  resolveSkillChain,
  resolveSubagentPreset,
  collectModCommands
}

'use strict'

const fs = require('node:fs')
const path = require('node:path')

const ANTIPATTERNS = Object.freeze([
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

const SEVERITY_PENALTY = Object.freeze({
  high: 15,
  medium: 8,
  low: 3
})

const MAX_RING_ISSUES = 100
const defaultIssueRing = []

const BOOSTER_PATTERNS = [
  /\byou are a (?:10x|world-?class|legendary|elite|rockstar|ninja|genius)\b/i,
  /\bcritical\s+must\s+always\b/i,
  /\btake a deep breath\b/i,
  /\bthink step[- ]by[- ]step\b/i,
  /\b(?:never ever|100% accurate|extremely important|mandatory at all costs)\b/i,
  /(?:ты\s+(?:гениальный|лучший\s+в\s+мире|эксперт\s+мирового\s+уровня)|сделай\s+глубокий\s+вдох|думай\s+шаг\s+за\s+шагом)/i
]

const RITUAL_PATTERNS = [
  /\b(?:re-?read|read)\s+(?:every|each|all)\s+files?\s+(?:twice|2\s+times|3\s+times|three\s+times)\b/i,
  /\bdouble[- ]check\s+and\s+triple[- ]check\b/i,
  /\bmandatory\s+verification\s+ritual\b/i,
  /\bverify\s+again\s+and\s+again\b/i,
  /(?:перечитай\s+(?:каждый|все)\s+файл[а-я]*\s+(?:дважды|трижды|3\s+раза)|обязательный\s+ритуал\s+проверк|проверь\s+трижды)/i
]

const UNSTABLE_PREFIX_PATTERNS = [
  /\bDate\.now\(\)/,
  /\bnew\s+Date\([^)]*\)\.(?:toISOString|toLocaleString|toUTCString)/,
  /\{\{\s*(?:timestamp|now|date|time|step|counter|uuid|random)\s*\}\}/i,
  /\bMath\.random\(\)/,
  /\brandomUUID\(\)/
]

const FORCED_DELEGATION_PATTERNS = [
  /\bmust\s+delegate\b/i,
  /\balways\s+(?:use|spawn|delegate\s+to)\s+subagents?\b/i,
  /\b(?:mandatory|always)\s+call\s+assign_work\b/i,
  /(?:обязательно\s+делегируй|всегда\s+вызывай\s+(?:помощников|субагентов|assign_work))/i
]

const MISSING_GATE_PATTERNS = [
  /\b(?:trust|rely\s+on)\s+(?:the\s+)?(?:generative\s+)?judge\s+(?:alone|only)\s+without\s+(?:running\s+)?tests?\b/i,
  /\bskip\s+(?:all\s+)?(?:deterministic\s+)?(?:tests?|linters?|checks?)\s+and\s+(?:use|trust)\s+(?:the\s+)?judge\b/i,
  /(?:доверяй\s+только\s+судье\s+без\s+тестов|без\s+детерминированной\s+проверки)/i
]

const MUTATING_TOOL_NAMES = new Set([
  'write_file', 'edit_file', 'delete_path', 'move_path', 'create_directory', 'run_command', 'code_mode_exec'
])

function redactText (text) {
  let value = String(text || '')
  value = value.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
  value = value.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{8,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '[REDACTED]')
  value = value.replace(/\b(api[_-]?key|token|secret|password|passwd)\s*([=:])\s*['"]?([^\s'",;]{6,})['"]?/gi, '$1$2[REDACTED]')
  value = value.replace(/\b([A-Za-z0-9._-]{2,}):([^\s@/:]{3,})@/g, '$1:***@')
  return value
}

function readSafe (filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return ''
  }
}

function walkFiles (dir, extSet, out = [], depth = 0) {
  if (depth > 4 || !dir || !fs.existsSync(dir)) return out
  let entries = []
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'worktrees' || entry.name === 'dist') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, extSet, out, depth + 1)
    } else if (entry.isFile() && extSet.has(path.extname(entry.name).toLowerCase())) {
      out.push(full)
    }
  }
  return out
}

function collectDefaultFiles (rootDir) {
  const root = rootDir ? path.resolve(rootDir) : process.cwd()
  const found = []
  const agentsMd = path.join(root, 'AGENTS.md')
  if (fs.existsSync(agentsMd)) found.push(agentsMd)

  const modePromptsDir = path.join(root, 'src', 'main', 'mode-prompts')
  walkFiles(modePromptsDir, new Set(['.js', '.cjs']), found)

  const skillsDirs = [
    path.join(root, 'skills'),
    path.join(root, '.onlyone', 'skills')
  ]
  for (const sDir of skillsDirs) {
    walkFiles(sDir, new Set(['.md']), found)
  }

  return found.map(full => ({
    path: path.relative(root, full).replace(/\\/g, '/'),
    content: readSafe(full)
  })).filter(item => item.content.length > 0)
}

function normalizeFiles (rootDir, files) {
  if (!Array.isArray(files)) return collectDefaultFiles(rootDir)
  const root = rootDir ? path.resolve(rootDir) : process.cwd()
  const out = []
  for (const item of files) {
    if (typeof item === 'string') {
      const full = path.isAbsolute(item) ? item : path.join(root, item)
      const content = readSafe(full)
      if (content) out.push({ path: item.replace(/\\/g, '/'), content })
    } else if (item && typeof item === 'object' && typeof item.content === 'string') {
      out.push({ path: String(item.path || 'inline').replace(/\\/g, '/'), content: item.content })
    }
  }
  return out
}

function makeIssue (seq, antipattern, severity, file, line, message) {
  return {
    id: `ha-${seq}`,
    antipattern,
    severity,
    file: file || 'harness',
    line: Number.isInteger(line) && line > 0 ? line : 1,
    message: String(message || '')
  }
}

function scanPromptFiles (fileList, { profile = 'guided' } = {}) {
  const issues = []
  let seq = 1
  const normalizedProfile = String(profile || 'guided').trim().toLowerCase()
  const ruleLines = new Map()

  for (const file of fileList) {
    const lines = String(file.content || '').split(/\r?\n/)
    const isCodeFile = /\.(?:js|cjs|ts)$/i.test(file.path)
    const isPromptSource = /(?:^|\/)(?:AGENTS\.md|.*SKILL\.md|mode-prompts\/|prompts\/)/i.test(file.path)

    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx]
      const trimmed = lineText.trim()
      if (!trimmed) continue

      // Skip JS comments when scanning mode-prompts/*.js
      if (isCodeFile && (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*'))) {
        continue
      }

      if (BOOSTER_PATTERNS.some(rx => rx.test(lineText))) {
        issues.push(makeIssue(seq++, 'booster_phrases', 'medium', file.path, idx + 1, 'Fluff/booster phrase in prompt increases token cost without improving accuracy.'))
      }

      if (RITUAL_PATTERNS.some(rx => rx.test(lineText))) {
        issues.push(makeIssue(seq++, 'verification_rituals', 'medium', file.path, idx + 1, 'Redundant verification ritual forces extra steps without deterministic gain.'))
      }

      if (idx < 12 && !isCodeFile && UNSTABLE_PREFIX_PATTERNS.some(rx => rx.test(lineText))) {
        issues.push(makeIssue(seq++, 'unstable_prefix', 'high', file.path, idx + 1, 'Dynamic timestamp/counter in prompt prefix invalidates provider prompt cache.'))
      } else if (isCodeFile && isPromptSource && idx < 30 && UNSTABLE_PREFIX_PATTERNS.some(rx => rx.test(lineText))) {
        issues.push(makeIssue(seq++, 'unstable_prefix', 'high', file.path, idx + 1, 'Dynamic timestamp/counter in prompt builder prefix invalidates prompt cache.'))
      }

      if ((normalizedProfile === 'thin' || normalizedProfile === 'balanced') && FORCED_DELEGATION_PATTERNS.some(rx => rx.test(lineText))) {
        issues.push(makeIssue(seq++, 'forced_delegation', 'medium', file.path, idx + 1, `Forced subagent delegation under "${normalizedProfile}" profile adds unnecessary overhead.`))
      }

      if (MISSING_GATE_PATTERNS.some(rx => rx.test(lineText))) {
        issues.push(makeIssue(seq++, 'missing_deterministic_gate', 'high', file.path, idx + 1, 'Prompt relies solely on generative judge without a deterministic test/lint gate.'))
      }

      // Duplicate non-trivial rule tracking across files
      const norm = trimmed.replace(/\s+/g, ' ').toLowerCase()
      if (!isCodeFile && norm.length >= 45 && !norm.startsWith('#') && !norm.startsWith('|')) {
        const seen = ruleLines.get(norm)
        if (!seen) {
          ruleLines.set(norm, { file: file.path, line: idx + 1 })
        } else if (seen.file !== file.path) {
          issues.push(makeIssue(seq++, 'duplicate_rules', 'low', file.path, idx + 1, `Duplicate rule block also present in ${seen.file}:${seen.line}.`))
        }
      }
    }
  }

  return issues
}

function tokenize (text) {
  return new Set(
    String(text || '')
      .toLowerCase()
      .replace(/[^a-z0-9а-яё_\s]/gi, ' ')
      .split(/\s+/)
      .filter(w => w.length >= 3)
  )
}

function jaccard (setA, setB) {
  if (!setA.size || !setB.size) return 0
  let inter = 0
  for (const item of setA) {
    if (setB.has(item)) inter++
  }
  return inter / (setA.size + setB.size - inter)
}

function auditTools (tools, seqStart) {
  const issues = []
  let seq = seqStart
  const list = Array.isArray(tools) ? tools : []
  const parsed = []

  for (const tool of list) {
    const fn = tool?.function || tool
    const name = String(fn?.name || '').trim()
    const desc = String(fn?.description || '').trim()
    if (!name) continue
    parsed.push({ name, desc, tokens: tokenize(desc) })
  }

  const seenNames = new Set()
  for (let i = 0; i < parsed.length; i++) {
    const a = parsed[i]
    if (seenNames.has(a.name)) {
      issues.push(makeIssue(seq++, 'overlapping_tools', 'high', 'tools', 1, `Duplicate tool schema name "${a.name}".`))
      continue
    }
    seenNames.add(a.name)

    for (let j = i + 1; j < parsed.length; j++) {
      const b = parsed[j]
      if (a.tokens.size >= 4 && b.tokens.size >= 4) {
        const sim = jaccard(a.tokens, b.tokens)
        if (sim >= 0.78) {
          issues.push(makeIssue(seq++, 'overlapping_tools', 'medium', 'tools', 1, `Tools "${a.name}" and "${b.name}" have overlapping descriptions (${Math.round(sim * 100)}% similarity).`))
        }
      }
    }
  }

  return issues
}

function auditSettings (settings, tools, profile, seqStart) {
  const issues = []
  let seq = seqStart
  const cfg = (settings && typeof settings === 'object') ? settings : {}
  const normalizedProfile = String(profile || cfg.harnessProfile || 'guided').trim().toLowerCase()

  // 5. underprovisioned_budget
  const maxOut = Number(cfg.maxOutputTokens ?? cfg.maxTokens)
  const maxSteps = Number(cfg.maxSteps)
  const isThinking = cfg.thinkingModel === true || /thinking|reasoner|o1|o3|o4|r1/i.test(String(cfg.model || ''))
  if (Number.isFinite(maxOut) && maxOut > 0 && ((isThinking && maxOut < 2048) || maxOut < 512)) {
    issues.push(makeIssue(seq++, 'underprovisioned_budget', 'high', 'settings', 1, `Token budget (${maxOut}) is too low${isThinking ? ' for a thinking model' : ''}.`))
  }
  if (Number.isFinite(maxSteps) && maxSteps > 0 && maxSteps < 4) {
    issues.push(makeIssue(seq++, 'underprovisioned_budget', 'medium', 'settings', 1, `Step budget (${maxSteps}) is too low for multi-step tool execution.`))
  }

  // 6. unstable_prefix in settings.prefix / systemPrompt
  if (typeof cfg.prefix === 'string' && UNSTABLE_PREFIX_PATTERNS.some(rx => rx.test(cfg.prefix))) {
    issues.push(makeIssue(seq++, 'unstable_prefix', 'high', 'settings', 1, 'Dynamic marker in settings.prefix breaks prompt cache stability.'))
  }

  // 7. forced_delegation in settings
  if ((normalizedProfile === 'thin' || normalizedProfile === 'balanced') && (cfg.forceSubagents === true || cfg.mustDelegate === true)) {
    issues.push(makeIssue(seq++, 'forced_delegation', 'medium', 'settings', 1, `Subagent delegation is forced while "${normalizedProfile}" profile is active.`))
  }

  // 8. missing_deterministic_gate
  if (cfg.deterministicGate === false || cfg.useJudgeOnly === true) {
    issues.push(makeIssue(seq++, 'missing_deterministic_gate', 'high', 'settings', 1, 'Deterministic verification gate is disabled in favor of judge-only evaluation.'))
  }

  // 9. unguarded_rw_tools
  const toolNames = (Array.isArray(tools) ? tools : []).map(t => String(t?.function?.name || t?.name || ''))
  const hasMutatingTools = cfg.codeModeRw === true || cfg.allowWrite === true || toolNames.some(n => MUTATING_TOOL_NAMES.has(n))
  const unguarded = cfg.bypassGuard === true || (cfg.undoSnapshot === false && cfg.sandbox === false && cfg.requireApproval === false)
  if (hasMutatingTools && unguarded) {
    issues.push(makeIssue(seq++, 'unguarded_rw_tools', 'high', 'settings', 1, 'Mutating RW tools are exposed without undo snapshot, sandbox, or approval guard.'))
  }

  return issues
}

function buildResult (mode, issues, sources) {
  const filesScanned = sources.length
  const byAntipattern = {}
  const bySeverity = { high: 0, medium: 0, low: 0 }
  let penalty = 0

  for (const issue of issues) {
    byAntipattern[issue.antipattern] = (byAntipattern[issue.antipattern] || 0) + 1
    if (bySeverity[issue.severity] !== undefined) bySeverity[issue.severity] += 1
    penalty += SEVERITY_PENALTY[issue.severity] || 5
  }

  const score = Math.max(0, Math.min(100, 100 - penalty))
  const ok = bySeverity.high === 0 && issues.length === 0
  const text = issues.length === 0
    ? `No antipatterns found across ${filesScanned} files (score 100/100).`
    : `Found ${issues.length} issue(s) (${bySeverity.high} high, ${bySeverity.medium} medium, ${bySeverity.low} low); score ${score}/100.`

  return {
    ok,
    mode,
    score,
    issues,
    summary: {
      total: issues.length,
      high: bySeverity.high,
      medium: bySeverity.medium,
      low: bySeverity.low,
      filesScanned,
      sources,
      byAntipattern,
      text
    }
  }
}

function auditPrompts ({ rootDir, files, profile } = {}) {
  const fileList = normalizeFiles(rootDir, files)
  const issues = scanPromptFiles(fileList, { profile })
  return buildResult('prompts', issues, fileList.map(file => file.path))
}

function auditHarness ({ rootDir, files, settings, skills, mods, tools, profile } = {}) {
  const fileList = normalizeFiles(rootDir, files)
  if (Array.isArray(skills)) {
    for (const skill of skills) {
      if (skill && typeof skill === 'object' && typeof skill.content === 'string') {
        fileList.push({ path: String(skill.path || `skill:${skill.id || 'unnamed'}`), content: skill.content })
      }
    }
  }

  const allTools = Array.isArray(tools) ? [...tools] : []
  if (Array.isArray(mods)) {
    for (const mod of mods) {
      const pkg = mod?.package || mod
      if (pkg && typeof pkg.systemPrompt === 'string') {
        fileList.push({ path: `mod:${pkg.id || 'unnamed'}`, content: pkg.systemPrompt })
      }
      if (Array.isArray(pkg?.tools)) {
        allTools.push(...pkg.tools)
      }
    }
  }

  const resolvedProfile = profile || settings?.harnessProfile || 'guided'
  const promptIssues = scanPromptFiles(fileList, { profile: resolvedProfile })
  const toolIssues = auditTools(allTools, promptIssues.length + 1)
  const settingIssues = auditSettings(settings, allTools, resolvedProfile, promptIssues.length + toolIssues.length + 1)
  const combined = [...promptIssues, ...toolIssues, ...settingIssues].map((item, idx) => ({
    ...item,
    id: `ha-${idx + 1}`
  }))

  return buildResult('harness', combined, fileList.map(file => file.path))
}

function readRing (store) {
  if (Array.isArray(store)) return store
  if (store && typeof store.read === 'function') {
    const data = store.read()
    return Array.isArray(data) ? data : []
  }
  if (store && typeof store.get === 'function') {
    const data = store.get('harnessIssues')
    return Array.isArray(data) ? data : []
  }
  return defaultIssueRing
}

function writeRing (store, list) {
  if (Array.isArray(store)) {
    store.length = 0
    store.push(...list)
    return
  }
  if (store && typeof store.write === 'function') {
    store.write(list)
    return
  }
  if (store && typeof store.set === 'function') {
    store.set('harnessIssues', list)
    return
  }
  defaultIssueRing.length = 0
  defaultIssueRing.push(...list)
}

function recordHarnessIssue (store, issue = {}) {
  const src = (issue && typeof issue === 'object' && !Array.isArray(issue)) ? issue : {}
  const antipattern = ANTIPATTERNS.includes(src.antipattern) ? src.antipattern : 'booster_phrases'
  const severity = ['high', 'medium', 'low'].includes(src.severity) ? src.severity : 'medium'
  const line = Number.isInteger(Number(src.line)) && Number(src.line) > 0 ? Number(src.line) : 1

  const entry = {
    id: `hi-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    antipattern,
    severity,
    file: redactText(String(src.file || 'harness').slice(0, 200)),
    line,
    message: redactText(String(src.message || 'Unspecified harness issue').slice(0, 500)),
    source: redactText(String(src.source || 'agent').slice(0, 40)),
    timestamp: Date.now()
  }

  const ring = [...readRing(store), entry]
  const bounded = ring.length > MAX_RING_ISSUES ? ring.slice(ring.length - MAX_RING_ISSUES) : ring
  writeRing(store, bounded)

  return { ok: true, issue: entry, count: bounded.length }
}

function getHarnessIssues (store) {
  return [...readRing(store)]
}

const REPORT_HARNESS_ISSUE_SCHEMA = Object.freeze({
  type: 'function',
  function: {
    name: 'report_harness_issue',
    description: 'Зафиксировать обнаруженный антипаттерн или сбой обвязки (harness) для самоаудита и последующего исправления.',
    parameters: {
      type: 'object',
      properties: {
        antipattern: {
          type: 'string',
          enum: [...ANTIPATTERNS],
          description: 'Код антипаттерна из 9 категорий самоаудита.'
        },
        severity: {
          type: 'string',
          enum: ['high', 'medium', 'low'],
          description: 'Критичность проблемы.'
        },
        file: { type: 'string', description: 'Путь к файлу или модулю, где найдена проблема.' },
        line: { type: 'integer', minimum: 1, description: 'Номер строки (если известен).' },
        message: { type: 'string', description: 'Краткое описание проблемы без секретов и ключей.' },
        source: { type: 'string', description: 'Источник вызова (schedule, task, cli, agent).' }
      },
      required: ['antipattern', 'message']
    }
  }
})

module.exports = {
  ANTIPATTERNS,
  auditPrompts,
  auditHarness,
  recordHarnessIssue,
  getHarnessIssues,
  REPORT_HARNESS_ISSUE_SCHEMA
}

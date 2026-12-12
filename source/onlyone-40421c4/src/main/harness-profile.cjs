'use strict'

const VALID_TIERS = new Set(['thin', 'balanced', 'guided'])
const VALID_OVERRIDES = new Set(['auto', 'thin', 'balanced', 'guided'])

const PROFILES = Object.freeze({
  thin: Object.freeze({
    tier: 'thin',
    promptStyle: 'minimal',
    boosters: false,
    rituals: false,
    preferCodeMode: true,
    allowCodeMode: true,
    structuredTools: true,
    requireTaskPlan: false,
    strictCompletion: false,
    completionGateCount: 1,
    forceSubagents: false,
    defaultReasoningEffort: 'high'
  }),
  balanced: Object.freeze({
    tier: 'balanced',
    promptStyle: 'clean',
    boosters: false,
    rituals: false,
    preferCodeMode: false,
    allowCodeMode: true,
    structuredTools: true,
    requireTaskPlan: false,
    strictCompletion: false,
    completionGateCount: 1,
    forceSubagents: false,
    defaultReasoningEffort: 'medium'
  }),
  guided: Object.freeze({
    tier: 'guided',
    promptStyle: 'guided',
    boosters: true,
    rituals: true,
    preferCodeMode: false,
    allowCodeMode: false,
    structuredTools: true,
    requireTaskPlan: true,
    strictCompletion: true,
    completionGateCount: 3,
    forceSubagents: false,
    defaultReasoningEffort: 'low'
  })
})

function normalizeTier(value) {
  const s = String(value || '').trim().toLowerCase()
  return VALID_TIERS.has(s) ? s : ''
}

function normalizeOverride(value) {
  const s = String(value || '').trim().toLowerCase()
  return VALID_OVERRIDES.has(s) ? s : 'auto'
}

function normalizeAbMode(value) {
  if (value === true) return 'B'
  if (value === false || value == null) return 'A'
  const s = String(value).trim().toUpperCase()
  return s === 'B' || s === 'TRUE' || s === '1' ? 'B' : 'A'
}

/**
 * Classify a model identifier into one of 3 adaptive harness tiers:
 * 'thin' (frontier), 'balanced' (strong cheap/free), or 'guided' (small/local).
 */
function classifyModelTier(model) {
  const raw = String(model || '').trim().toLowerCase()
  if (!raw) return 'balanced'

  // Fast-tier / haiku (3.x) and flash variants stay balanced rather than thin
  if (/claude[-_.]?(?:3(?:[-_.]?5)?[-_.]?)?haiku(?![-_.]?[4-9])/.test(raw)) return 'balanced'
  if (/(?:^|[-_/:])flash(?:$|[-_/:])/.test(raw) || /gemini[-_.]?.*flash|deepseek.*flash/.test(raw)) return 'balanced'
  if (/(?:^|[/:_-])o[34][-_.]?mini(?:$|[/:_-])/.test(raw)) return 'balanced'

  // Weak/small local and basic models -> guided (check before thin so e.g. mini / nano / 12b variants stay guided)
  if (
    /^ollama\//.test(raw) ||
    /(?:^|[-_/:])(?:0\.5b|1\.5b|[1234789]b|11b|12b|14b)(?:$|[-_/:])/.test(raw) ||
    /(?:^|[-_/:])(?:mini|nano|tiny|micro)(?:$|[-_/:])/.test(raw) ||
    /llama[-_.]?3\.1[-_.]?8b|qwen[-_.]?2\.5[-_.]?7b/.test(raw)
  ) {
    return 'guided'
  }

  // Top frontier models -> thin
  if (
    /claude[-_/.]?(?:3[-_.]7|(?:opus|sonnet|haiku|fable)[-_.]?[4-9]|[4-9](?:[-_.]\d+)?)/.test(raw) ||
    /(?:^|[/:_-])gpt[-_.]?(?:5|4\.5)(?:$|[/:_-])/.test(raw) ||
    /(?:^|[/:_-])o[134](?:[-_.]?(?:preview|pro|high))?(?:$|[/:_-])/.test(raw) ||
    /gemini[-_.]?(?:2\.5[-_.]?pro|[34](?:[-_.]|$))/.test(raw)
  ) {
    return 'thin'
  }

  // Strong cheap & free models (flash, :free, standard chat tiers, etc.) -> balanced
  return 'balanced'
}

function profileCapabilities(tier) {
  const key = normalizeTier(tier) || 'balanced'
  return PROFILES[key]
}

/**
 * Resolve effective harness profile from env override, user setting override,
 * A/B toggle, and model auto-classification.
 */
function resolveHarnessProfile({ model = '', override = 'auto', envProfile = '', abMode = 'A' } = {}) {
  const cleanOverride = normalizeOverride(override)
  const cleanAb = normalizeAbMode(abMode)
  const cleanEnv = normalizeTier(envProfile)

  if (cleanEnv) {
    return {
      tier: cleanEnv,
      source: 'env',
      override: cleanOverride,
      abMode: cleanAb,
      capabilities: PROFILES[cleanEnv]
    }
  }

  if (cleanOverride !== 'auto') {
    return {
      tier: cleanOverride,
      source: 'override',
      override: cleanOverride,
      abMode: cleanAb,
      capabilities: PROFILES[cleanOverride]
    }
  }

  const autoTier = classifyModelTier(model)
  if (cleanAb === 'B') {
    const abTier = autoTier === 'thin' ? 'balanced' : (autoTier === 'balanced' ? 'thin' : 'balanced')
    return {
      tier: abTier,
      source: 'ab',
      override: 'auto',
      abMode: 'B',
      capabilities: PROFILES[abTier]
    }
  }

  return {
    tier: autoTier,
    source: 'auto',
    override: 'auto',
    abMode: cleanAb,
    capabilities: PROFILES[autoTier]
  }
}

module.exports = {
  PROFILES,
  classifyModelTier,
  normalizeAbMode,
  normalizeOverride,
  normalizeTier,
  profileCapabilities,
  resolveHarnessProfile
}

'use strict'
// Подкапотная автоматизация прокачки скиллов: подбор комплекта под задачу,
// начисление XP/уровней/рангов по итогам хода и сохранение прогресса через safeStorage.
// Без Electron в зависимостях — грузится в unit-тестах и основном процессе.

const BUILTIN_LOADOUTS = Object.freeze([
  Object.freeze({
    id: 'project-explore',
    name: 'Разбор проекта',
    description: 'Поиск по кодовой базе, карта символов и разбор связей между модулями.',
    skillIds: ['repo-map', 'architecture-scan', 'dependency-trace'],
    keywords: [
      'разбор', 'изучи', 'архитектур', 'структур', 'найд', 'где лежит', 'как устроен',
      'explore', 'architecture', 'scan', 'overview', 'map', 'trace'
    ],
    filePatterns: ['PROJECT-MAP.md', 'package.json', '*.md']
  }),
  Object.freeze({
    id: 'verify-fix',
    name: 'Проверка и фикс',
    description: 'Системная отладка, воспроизведение падений тестом и финальная верификация.',
    skillIds: ['systematic-debugging', 'test-driven-development', 'verification-before-completion'],
    keywords: [
      'тест', 'фикс', 'исправ', 'баг', 'ошибк', 'пада', 'провер', 'слом',
      'test', 'fix', 'bug', 'error', 'fail', 'debug', 'verify', 'lint'
    ],
    filePatterns: ['tests/*', '*.test.*', '*.spec.*']
  }),
  Object.freeze({
    id: 'ui-polish',
    name: 'Интерфейс и блоки',
    description: 'Токены дизайна, типографика, ритм 4px, доступность и полировка UI.',
    skillIds: ['design-tokens', 'layout-rhythm', 'a11y-check'],
    keywords: [
      'интерфейс', 'вёрстк', 'верстк', 'кнопк', 'отступ', 'стил', 'тема', 'дизайн', 'блок', 'экран',
      'ui', 'css', 'layout', 'polish', 'design', 'style', 'component', 'tokens'
    ],
    filePatterns: ['*.css', '*.html', 'src/renderer/*', 'src/main/design/*']
  }),
  Object.freeze({
    id: 'security-audit',
    name: 'Безопасность и аудит',
    description: 'Проверка границ IPC, санитизация вывода, шифрование и правила команд.',
    skillIds: ['ipc-boundary-audit', 'xss-ssrf-check', 'storage-crypto-review'],
    keywords: [
      'безопасн', 'аудит', 'уязвим', 'инъекц', 'прав', 'доступ', 'шифр',
      'ipc', 'xss', 'ssrf', 'csp', 'auth', 'security', 'audit', 'guard', 'sanitize'
    ],
    filePatterns: ['*ipc*', '*guard*', '*sandbox*', '*trust*', '*sign*']
  })
])

const LOADOUT_MAP = new Map(BUILTIN_LOADOUTS.map(item => [item.id, item]))
const RESERVED_SKILL_IDS = new Set([
  '__proto__', 'constructor', 'prototype',
  'toString', 'valueOf', 'hasOwnProperty',
  'toLocaleString', 'isPrototypeOf', 'propertyIsEnumerable'
])
const MAX_XP = 10000000
const MAX_TURNS = 1000000000

function isValidSkillId (id) {
  if (typeof id !== 'string') return false
  const trimmed = id.trim()
  return trimmed.length > 0 && trimmed.length <= 120 && !RESERVED_SKILL_IDS.has(trimmed)
}

function boundedInt (value, max = MAX_TURNS) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(max, Math.floor(n)))
}

const levelForXp = xp => 1 + Math.floor(Math.max(0, Number(xp) || 0) / 100)

function rankForSkill ({ xp = 0, wins = 0, losses = 0 }) {
  const total = wins + losses
  const winRate = total > 0 ? wins / total : 0
  if (xp >= 300 && winRate >= 0.8) return 'S'
  if (xp >= 150 && winRate >= 0.7) return 'A'
  if (xp >= 50 && winRate >= 0.5) return 'B'
  return 'C'
}

function simpleGlob (pattern, value) {
  const p = String(pattern || '').toLowerCase().replace(/\\/g, '/')
  const v = String(value || '').toLowerCase().replace(/\\/g, '/')
  const escaped = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`).test(v) || (p.includes('/') ? false : new RegExp(`(^|/)${escaped}$`).test(v))
}

function detectLoadout (taskText = '', touchedFiles = []) {
  const text = String(taskText || '').toLowerCase()
  const files = Array.isArray(touchedFiles) ? touchedFiles.map(f => String(f || '')) : []

  let best = BUILTIN_LOADOUTS[0]
  let bestScore = -1

  for (const loadout of BUILTIN_LOADOUTS) {
    let score = 0
    for (const kw of loadout.keywords) {
      if (text.includes(kw)) score += 3
    }
    for (const file of files) {
      if (loadout.filePatterns.some(pat => simpleGlob(pat, file))) score += 2
    }
    if (score > bestScore) {
      bestScore = score
      best = loadout
    }
  }

  return {
    id: best.id,
    name: best.name,
    description: best.description,
    skillIds: [...best.skillIds],
    score: Math.max(0, bestScore)
  }
}

function sanitizeSkillEntry (id, raw) {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}
  const xp = boundedInt(src.xp, MAX_XP)
  const wins = boundedInt(src.wins, MAX_TURNS)
  const losses = boundedInt(src.losses, MAX_TURNS)
  const trend = ['up', 'down', 'flat'].includes(src.trend) ? src.trend : 'flat'
  const rawUpdated = Number(src.lastUpdated)
  return {
    id,
    xp,
    level: levelForXp(xp),
    wins,
    losses,
    trend,
    rank: rankForSkill({ xp, wins, losses }),
    lastUpdated: Number.isFinite(rawUpdated) && rawUpdated > 0 ? Math.floor(rawUpdated) : 0
  }
}

function sanitizeState (raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      enabled: true,
      activeLoadoutId: BUILTIN_LOADOUTS[0].id,
      skills: Object.create(null),
      totalTurns: 0
    }
  }
  const activeLoadoutId = LOADOUT_MAP.has(raw.activeLoadoutId) ? raw.activeLoadoutId : BUILTIN_LOADOUTS[0].id
  const skills = Object.create(null)
  if (raw.skills && typeof raw.skills === 'object' && !Array.isArray(raw.skills)) {
    for (const [id, entry] of Object.entries(raw.skills)) {
      if (isValidSkillId(id)) {
        const key = id.trim()
        skills[key] = sanitizeSkillEntry(key, entry)
      }
    }
  }
  return {
    enabled: raw.enabled !== false,
    activeLoadoutId,
    skills,
    totalTurns: boundedInt(raw.totalTurns, MAX_TURNS)
  }
}

function createSkillAutoboost ({ readSecure, writeSecure, storageKey = 'skillAutoboost', now = Date.now } = {}) {
  let state = sanitizeState(typeof readSecure === 'function' ? readSecure(storageKey, null) : null)

  function persist () {
    if (typeof writeSecure !== 'function') return
    try { writeSecure(storageKey, state) } catch { /* best-effort persist */ }
  }

  function topSkills (limit = 8) {
    return Object.values(state.skills)
      .sort((a, b) => (b.xp - a.xp) || (b.wins - a.wins) || a.id.localeCompare(b.id))
      .slice(0, limit)
  }

  function getState () {
    return {
      ok: true,
      enabled: state.enabled,
      activeLoadoutId: state.activeLoadoutId,
      totalTurns: state.totalTurns,
      loadouts: BUILTIN_LOADOUTS.map(l => ({ id: l.id, name: l.name, description: l.description, skillIds: [...l.skillIds] })),
      skills: JSON.parse(JSON.stringify(state.skills)),
      topSkills: topSkills()
    }
  }

  function selectLoadout (loadoutId) {
    if (typeof loadoutId !== 'string' || !LOADOUT_MAP.has(loadoutId)) {
      return { ok: false, code: 'invalid-loadout' }
    }
    state.activeLoadoutId = loadoutId
    persist()
    const loadout = LOADOUT_MAP.get(loadoutId)
    return {
      ok: true,
      activeLoadoutId: loadoutId,
      loadout: { id: loadout.id, name: loadout.name, skillIds: [...loadout.skillIds] }
    }
  }

  function toggle (enabled) {
    if (typeof enabled !== 'boolean') {
      return { ok: false, code: 'invalid-enabled' }
    }
    state.enabled = enabled
    persist()
    return { ok: true, enabled: state.enabled }
  }

  function onTurnStart (input) {
    const { taskText = '', touchedFiles = [], scenarioLoadoutId } =
      (input && typeof input === 'object' && !Array.isArray(input)) ? input : {}
    if (!state.enabled) return { enabled: false, loadout: null }
    const picked = (typeof scenarioLoadoutId === 'string' && LOADOUT_MAP.has(scenarioLoadoutId))
      ? { ...LOADOUT_MAP.get(scenarioLoadoutId), skillIds: [...LOADOUT_MAP.get(scenarioLoadoutId).skillIds], score: 100 }
      : detectLoadout(taskText, touchedFiles)
    state.activeLoadoutId = picked.id
    persist()
    return {
      enabled: true,
      loadout: picked,
      boostedSkills: topSkills(5).map(s => s.id)
    }
  }

  function recordTurnOutcome (input) {
    const {
      loadoutId,
      skillIds,
      passedChecks = 0,
      failedChecks = 0,
      savedTokens = 0,
      xpBonus = 0,
      extraSteps,
      turns,
      expectedSteps,
      cacheHitPct,
      cacheDrop
    } = (input && typeof input === 'object' && !Array.isArray(input)) ? input : {}
    if (!state.enabled) return { ok: true, enabled: false, xpAwarded: 0, xpPenalty: 0, skills: [] }
    const activeId = (typeof loadoutId === 'string' && LOADOUT_MAP.has(loadoutId)) ? loadoutId : state.activeLoadoutId
    const rawTargets = Array.isArray(skillIds) && skillIds.length
      ? skillIds
      : [...(LOADOUT_MAP.get(activeId)?.skillIds || [])]
    const seenSkills = new Set()
    const targetSkills = []
    for (const s of rawTargets) {
      if (isValidSkillId(s)) {
        const key = s.trim()
        if (!seenSkills.has(key)) {
          seenSkills.add(key)
          targetSkills.push(key)
        }
      }
    }

    const passed = boundedInt(passedChecks, 1000)
    const failed = boundedInt(failedChecks, 1000)
    const tokens = boundedInt(savedTokens, MAX_TURNS)
    const bonus = boundedInt(xpBonus, 500)

    const derivedExtra = extraSteps !== undefined
      ? boundedInt(extraSteps, 100)
      : (turns !== undefined && expectedSteps !== undefined
          ? boundedInt(Math.max(0, Number(turns) - Number(expectedSteps)), 100)
          : 0)
    const stepPenalty = Math.min(20, derivedExtra * 4)

    const rawDrop = cacheDrop !== undefined
      ? boundedInt(cacheDrop, 100)
      : (cacheHitPct !== undefined && Number.isFinite(Number(cacheHitPct)) && Number(cacheHitPct) < 50
          ? boundedInt(Math.max(0, 50 - Number(cacheHitPct)), 100)
          : 0)
    const cachePenalty = Math.min(15, Math.floor(rawDrop / 5))
    const xpPenalty = Math.min(35, stepPenalty + cachePenalty)

    const isWin = failed === 0 && (passed > 0 || tokens > 0 || bonus > 0)

    const rawXp = failed === 0
      ? 30 + Math.min(50, passed * 10) + Math.min(20, Math.floor(tokens / 250)) + bonus
      : 5 + bonus
    const xpAwarded = Math.max(0, rawXp - xpPenalty)

    const updated = []
    const stamp = now()
    for (const id of targetSkills) {
      const prev = Object.hasOwn(state.skills, id) ? state.skills[id] : sanitizeSkillEntry(id)
      const xp = Math.min(MAX_XP, prev.xp + xpAwarded)
      const wins = Math.min(MAX_TURNS, prev.wins + (isWin ? 1 : 0))
      const losses = Math.min(MAX_TURNS, prev.losses + (failed > 0 ? 1 : 0))
      const trend = failed > 0 ? 'down' : (xpAwarded >= 30 ? 'up' : 'flat')
      const next = {
        id,
        xp,
        level: levelForXp(xp),
        wins,
        losses,
        trend,
        rank: rankForSkill({ xp, wins, losses }),
        lastUpdated: Number.isFinite(Number(stamp)) ? Number(stamp) : 0
      }
      state.skills[id] = next
      updated.push(next)
    }
    state.totalTurns = Math.min(MAX_TURNS, state.totalTurns + 1)
    persist()
    return {
      ok: true,
      enabled: true,
      loadoutId: activeId,
      xpAwarded,
      xpPenalty,
      skills: updated
    }
  }

  return {
    getState,
    selectLoadout,
    toggle,
    onTurnStart,
    recordTurnOutcome
  }
}

module.exports = {
  BUILTIN_LOADOUTS,
  levelForXp,
  rankForSkill,
  detectLoadout,
  createSkillAutoboost
}

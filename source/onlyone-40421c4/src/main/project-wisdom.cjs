'use strict'

// Автоматическая память проекта между сессиями («Мудрость проекта»):
// компактные факты, команды проверки, соглашения и ловушки, накопленные по ходу работы в одном проекте.
// Хранится в шифрованном хранилище (mods-store.cjs + safeStorage), извлекается детерминированно
// без дополнительных платных вызовов LLM и подаётся в промпт в жёстком лимите символов.
const { randomUUID } = require('node:crypto')
const { maskSecretText } = require('./providers/secret-mask')

const FORMAT = 'onlyone-wisdom'
const KINDS = Object.freeze(['command', 'convention', 'pitfall', 'fact'])
const KIND_LABEL_RU = Object.freeze({
  command: 'команда',
  convention: 'правило',
  pitfall: 'ловушка',
  fact: 'факт'
})
const MAX_ITEMS_PER_PROJECT = 60
const TEXT_MAX = 220
const ID_MAX = 200
const TOTAL_MAX = 4 * 1024 * 1024
const PROMPT_MAX = 1200
const PROMPT_ITEMS = 8

const HEAD = '\n\n## Память проекта (между чатами)\n\n' +
  'Наблюдения, автоматически собранные в прошлых чатах этого проекта. ' +
  'Сверяй с текущими файлами. Прошлый результат проверки не подтверждает текущую версию; просьба человека важнее.\n'

const flat = value => String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
const fail = code => ({ ok: false, code })
const copy = value => JSON.parse(JSON.stringify(value))

function scrubSecrets(text) {
  let out = maskSecretText(flat(text))
  out = out
    .replace(/\bsk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{8,}\b/g, '[скрыто]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b/g, '[скрыто]')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, '[скрыто]')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, 'Bearer [скрыто]')
  return out.slice(0, TEXT_MAX).trim()
}

function projectKey(projectId) {
  return typeof projectId === 'string' && projectId && projectId.length <= ID_MAX ? projectId : ''
}

function normalizeKey(kind, text) {
  return `${kind}:${flat(text).toLowerCase().replace(/[^a-z0-9а-яё._/-]+/gi, ' ').trim()}`
}

const VERIFY_CMD_RE = /\b(npm\s+(?:test|run\s+[\w:-]+)|yarn\s+[\w:-]+|pnpm\s+[\w:-]+|node\s+tests\/[\w./-]+|pytest|cargo\s+(?:test|check|build)|go\s+test|tsc\b|eslint\b|ruff\b)/i
const MANIFEST_FILES = new Set(['package.json', 'tsconfig.json', 'pyproject.toml', 'cargo.toml', 'go.mod', 'agents.md', 'project-map.md'])

// Acknowledgement is not an exit code. This gate serves both the execution
// hook and imported memory signals so speculative outcomes never become rules.
function terminalCommandSignal(command, result) {
  if (typeof command !== 'string' || !command.trim() || !Number.isInteger(result?.exitCode) ||
    result.async || result.running || result.aborted || result.timedOut || result.killUnconfirmed ||
    result.unconfirmed || result.denied || (result.success === false && result.exitCode === 0)) return null
  return {
    command, exitCode: result.exitCode,
    error: String(result.error || result.stderr || '').slice(0, 140)
  }
}

function extractCandidates(turn = {}) {
  const candidates = []
  const commands = Array.isArray(turn.commands) ? turn.commands : []
  for (const item of commands) {
    const entry = terminalCommandSignal(item?.command, item)
    if (!entry) continue
    const cmd = scrubSecrets(entry.command).slice(0, 110)
    if (!cmd) continue
    if (entry.exitCode === 0 && VERIFY_CMD_RE.test(cmd)) {
      candidates.push({ kind: 'command', text: `Проверка/сборка: \`${cmd}\` проходит` })
    } else if (entry.exitCode !== 0) {
      const err = scrubSecrets(entry.error || '').slice(0, 90)
      if (err) candidates.push({ kind: 'pitfall', text: `Ошибка \`${cmd}\`: ${err}` })
    }
  }

  const notes = Array.isArray(turn.notes) ? turn.notes : []
  for (const rawNote of notes) {
    const line = scrubSecrets(rawNote)
    if (!line || line.length < 8) continue
    const isPitfall = /^(?:pitfall|warning|gotcha|ловушка|ошибка):/i.test(line)
    const isConvention = /^(?:convention|rule|style|правило|соглашение):/i.test(line)
    const clean = line.replace(/^(?:pitfall|warning|gotcha|convention|rule|style|fact|note|ловушка|ошибка|правило|соглашение|факт|заметка):\s*/i, '')
    if (!clean) continue
    candidates.push({
      kind: isPitfall ? 'pitfall' : isConvention ? 'convention' : 'fact',
      text: clean
    })
  }

  const files = Array.isArray(turn.filesTouched) ? turn.filesTouched : []
  const notable = files
    .map(f => String(f || '').replace(/\\/g, '/').split('/').pop())
    .filter(name => name && MANIFEST_FILES.has(name.toLowerCase()))
  if (notable.length) {
    const uniq = [...new Set(notable)].slice(0, 4)
    candidates.push({ kind: 'fact', text: `Ключевые файлы проекта: ${uniq.join(', ')}` })
  }

  return candidates
}

function createWisdom({ storage, now = Date.now, newId = randomUUID } = {}) {
  let cache = null

  function state() {
    if (cache) return cache
    const loaded = storage.load()
    if (loaded == null) cache = { format: FORMAT, version: 1, projects: {} }
    else if (loaded.format === FORMAT && loaded.version === 1 && loaded.projects && typeof loaded.projects === 'object') cache = loaded
    else throw new Error('wisdom-format')
    return cache
  }

  function ensureProject(data, key) {
    if (!data.projects[key] || typeof data.projects[key] !== 'object') {
      data.projects[key] = { autoLearn: true, items: [] }
    }
    const proj = data.projects[key]
    if (typeof proj.autoLearn !== 'boolean') proj.autoLearn = true
    if (!Array.isArray(proj.items)) proj.items = []
    return proj
  }

  function commit(change) {
    const next = copy(state())
    const result = change(next)
    if (result && result.ok === false) return result
    const size = Buffer.byteLength(JSON.stringify(next))
    if (size > TOTAL_MAX && size > Buffer.byteLength(JSON.stringify(state()))) return fail('limit-total')
    storage.save(next)
    cache = next
    return result
  }

  function trimProject(proj) {
    if (proj.items.length <= MAX_ITEMS_PER_PROJECT) return
    const pinned = proj.items.filter(i => i.pinned)
    const unpinned = proj.items.filter(i => !i.pinned)
      .sort((a, b) => (b.hits - a.hits) || (b.updatedAt - a.updatedAt))
    const room = Math.max(0, MAX_ITEMS_PER_PROJECT - pinned.length)
    proj.items = [...pinned, ...unpinned.slice(0, room)]
  }

  function upsert(proj, { kind, text, pinned = false, chatId = '', by = 'auto', at }) {
    const cleanKind = KINDS.includes(kind) ? kind : 'fact'
    const cleanText = scrubSecrets(text)
    if (!cleanText) return { added: false, updated: false, item: null }
    const dedupeKey = normalizeKey(cleanKind, cleanText)
    const existing = proj.items.find(i => i.key === dedupeKey)
    if (existing) {
      existing.hits = (existing.hits || 1) + 1
      existing.updatedAt = at
      if (pinned) existing.pinned = true
      if (chatId) existing.source = { chatId: String(chatId).slice(0, ID_MAX), by }
      return { added: false, updated: true, item: existing }
    }
    const item = {
      id: String(newId()),
      kind: cleanKind,
      text: cleanText,
      key: dedupeKey,
      pinned: Boolean(pinned),
      hits: 1,
      source: { chatId: String(chatId || '').slice(0, ID_MAX), by: by === 'human' ? 'human' : 'auto' },
      createdAt: at,
      updatedAt: at
    }
    proj.items.push(item)
    trimProject(proj)
    return { added: true, updated: false, item }
  }

  function list(projectId) {
    const key = projectKey(projectId)
    if (!key) return fail('project-required')
    const proj = state().projects[key] || { autoLearn: true, items: [] }
    const items = copy(proj.items).sort((a, b) =>
      (Number(Boolean(b.pinned)) - Number(Boolean(a.pinned))) ||
      ((b.updatedAt || 0) - (a.updatedAt || 0))
    )
    return { ok: true, autoLearn: proj.autoLearn !== false, items }
  }

  function setAutoLearn(projectId, enabled) {
    const key = projectKey(projectId)
    if (!key) return fail('project-required')
    return commit(data => {
      const proj = ensureProject(data, key)
      proj.autoLearn = Boolean(enabled)
      return { ok: true, autoLearn: proj.autoLearn }
    })
  }

  function add(projectId, input = {}) {
    const key = projectKey(projectId)
    if (!key) return fail('project-required')
    const text = scrubSecrets(input.text || '')
    if (!text) return fail('text-required')
    const kind = KINDS.includes(input.kind) ? input.kind : 'fact'
    return commit(data => {
      const proj = ensureProject(data, key)
      const res = upsert(proj, { kind, text, pinned: Boolean(input.pinned), chatId: input.chatId || '', by: 'human', at: now() })
      return { ok: true, item: copy(res.item) }
    })
  }

  function pin(projectId, id, pinned) {
    const key = projectKey(projectId)
    if (!key) return fail('project-required')
    return commit(data => {
      const proj = ensureProject(data, key)
      const item = proj.items.find(i => i.id === id)
      if (!item) return fail('not-found')
      item.pinned = Boolean(pinned)
      item.updatedAt = now()
      return { ok: true, item: copy(item) }
    })
  }

  function remove(projectId, id) {
    const key = projectKey(projectId)
    if (!key) return fail('project-required')
    return commit(data => {
      const proj = ensureProject(data, key)
      const before = proj.items.length
      proj.items = proj.items.filter(i => i.id !== id)
      if (proj.items.length === before) return fail('not-found')
      return { ok: true }
    })
  }

  function clear(projectId) {
    const key = projectKey(projectId)
    if (!key) return fail('project-required')
    return commit(data => {
      const proj = ensureProject(data, key)
      proj.items = []
      return { ok: true }
    })
  }

  function extractFromTurn(projectId, turn = {}) {
    const key = projectKey(projectId)
    if (!key) return fail('project-required')
    const current = state().projects[key]
    if (current && current.autoLearn === false) return { ok: true, skipped: true, added: 0, updated: 0 }
    const candidates = extractCandidates(turn)
    if (!candidates.length) return { ok: true, added: 0, updated: 0 }
    return commit(data => {
      const proj = ensureProject(data, key)
      if (proj.autoLearn === false) return { ok: true, skipped: true, added: 0, updated: 0 }
      const at = now()
      let added = 0
      let updated = 0
      for (const c of candidates) {
        const res = upsert(proj, { kind: c.kind, text: c.text, chatId: turn.chatId || '', by: 'auto', at })
        if (res.added) added++
        else if (res.updated) updated++
      }
      return { ok: true, added, updated }
    })
  }

  function promptBlock(projectId, { mode = 'agent', request = '' } = {}) {
    const key = projectKey(projectId)
    if (!key) return ''
    if (!['agent', 'design', 'conversation'].includes(mode)) return ''
    const proj = state().projects[key]
    if (!proj || !Array.isArray(proj.items) || !proj.items.length) return ''
    const reqWords = new Set(flat(request).toLowerCase().split(/\s+/).filter(w => w.length >= 3))
    const scored = proj.items.map(item => {
      let score = item.pinned ? 1000 : 0
      score += Math.min(item.hits || 1, 10) * 5
      const lower = item.text.toLowerCase()
      for (const word of reqWords) {
        if (lower.includes(word)) score += 20
      }
      return { item, score }
    })
    scored.sort((a, b) => (b.score - a.score) || ((b.item.updatedAt || 0) - (a.item.updatedAt || 0)))
    const lines = []
    let size = HEAD.length
    for (const { item } of scored) {
      if (lines.length >= PROMPT_ITEMS) break
      const label = KIND_LABEL_RU[item.kind] || 'факт'
      const line = `- [${label}] ${flat(item.text)}`
      if (size + line.length + 1 > PROMPT_MAX) continue
      lines.push(line)
      size += line.length + 1
    }
    return lines.length ? (HEAD + lines.join('\n')).slice(0, PROMPT_MAX) : ''
  }

  return { list, setAutoLearn, add, pin, remove, clear, extractFromTurn, promptBlock }
}

module.exports = {
  KINDS,
  MAX_ITEMS_PER_PROJECT,
  TEXT_MAX,
  PROMPT_MAX,
  PROMPT_ITEMS,
  TOTAL_MAX,
  createWisdom,
  extractCandidates,
  terminalCommandSignal,
  scrubSecrets
}

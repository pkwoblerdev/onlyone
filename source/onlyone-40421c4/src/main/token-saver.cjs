'use strict'

const crypto = require('node:crypto')
const diet = require('./context-diet.cjs')

const CHARS_PER_TOKEN = diet.CHARS_PER_TOKEN || 3.5

const MODES = ['off', 'balanced', 'economy', 'aggressive']

const MODE_PRESETS = Object.freeze({
  off: Object.freeze({
    enabled: false,
    protectTokens: Infinity,
    oldResultChars: Infinity,
    headChars: diet.HEAD_CHARS,
    keepRecent: Infinity,
    minSavingTokens: Infinity,
    dedupeReads: false,
    outlineFirst: false
  }),
  balanced: Object.freeze({
    enabled: true,
    protectTokens: diet.PROTECT_TOKENS,
    oldResultChars: diet.OLD_RESULT_CHARS,
    headChars: diet.HEAD_CHARS,
    keepRecent: diet.KEEP_RECENT_RESULTS,
    minSavingTokens: diet.MIN_SAVING_TOKENS,
    dedupeReads: true,
    outlineFirst: false
  }),
  economy: Object.freeze({
    enabled: true,
    protectTokens: 4000,
    oldResultChars: 800,
    headChars: 250,
    keepRecent: 2,
    minSavingTokens: 1000,
    dedupeReads: true,
    outlineFirst: true
  }),
  aggressive: Object.freeze({
    enabled: true,
    protectTokens: 2000,
    oldResultChars: 400,
    headChars: 150,
    keepRecent: 1,
    minSavingTokens: 500,
    dedupeReads: true,
    outlineFirst: true
  })
})

function isValidMode(mode) {
  return MODES.includes(mode)
}

function getModePreset(mode = 'balanced') {
  return MODE_PRESETS[mode] || MODE_PRESETS.balanced
}

function charsToTokens(chars) {
  return chars > 0 ? Math.round(chars / CHARS_PER_TOKEN) : 0
}

function hashContent(text) {
  return crypto.createHash('sha256').update(text).digest('hex')
}

function normalizeFilePath(filePath) {
  const normalized = String(filePath || '').trim().replace(/\\/g, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/**
 * Create a per-session tracker that deduplicates unchanged read_file payloads.
 */
function createReadTracker() {
  const entries = new Map()
  let seenMessages = new WeakMap()
  let stepCounter = 0
  let dedupedReads = 0
  let savedChars = 0
  let savedTokens = 0

  function track(filePath, content, meta = {}) {
    const key = normalizeFilePath(filePath)
    const raw = typeof content === 'string' ? content : String(content == null ? '' : content)
    const step = Number.isInteger(meta.step) ? meta.step : ++stepCounter
    const mtime = Number.isFinite(meta.mtime) ? meta.mtime : null
    const toolCallId = typeof meta.toolCallId === 'string' && meta.toolCallId ? meta.toolCallId : null

    if (!key) {
      return { deduped: false, content: raw, originalChars: raw.length, savedChars: 0, savedTokens: 0 }
    }

    const hash = hashContent(raw)
    const prev = entries.get(key)
    const sameMtime = prev && (mtime === null || prev.mtime === null || prev.mtime === mtime)
    const canRef = typeof meta.canReference === 'function' ? meta.canReference(prev) : true

    if (prev && prev.hash === hash && sameMtime && canRef) {
      const ref = `[unchanged since step #${prev.step}, ${prev.chars} chars]`
      if (raw.length > ref.length) {
        const deltaChars = raw.length - ref.length
        const deltaTokens = charsToTokens(deltaChars)
        dedupedReads += 1
        savedChars += deltaChars
        savedTokens += deltaTokens
        return {
          deduped: true,
          content: ref,
          originalChars: raw.length,
          savedChars: deltaChars,
          savedTokens: deltaTokens,
          sinceStep: prev.step,
          sinceToolCallId: prev.toolCallId || null
        }
      }
    }

    entries.set(key, { hash, mtime, step, chars: raw.length, toolCallId })
    return { deduped: false, content: raw, originalChars: raw.length, savedChars: 0, savedTokens: 0 }
  }

  return {
    track,
    trackMessage(filePath, message, step, meta = {}) {
      const canReference = meta.canReference
      let result = seenMessages.get(message)
      if (result) {
        if (result.deduped && typeof canReference === 'function' && !canReference({ toolCallId: result.sinceToolCallId, step: result.sinceStep })) {
          const key = normalizeFilePath(filePath)
          const raw = typeof message.content === 'string' ? message.content : String(message.content == null ? '' : message.content)
          const toolCallId = typeof message.tool_call_id === 'string' && message.tool_call_id ? message.tool_call_id : null
          if (key) {
            const hash = hashContent(raw)
            const prev = entries.get(key)
            if (prev && prev.hash === hash && canReference(prev)) {
              const ref = `[unchanged since step #${prev.step}, ${prev.chars} chars]`
              if (raw.length > ref.length) {
                result = {
                  deduped: true,
                  content: ref,
                  originalChars: raw.length,
                  savedChars: raw.length - ref.length,
                  savedTokens: charsToTokens(raw.length - ref.length),
                  sinceStep: prev.step,
                  sinceToolCallId: prev.toolCallId || null
                }
                seenMessages.set(message, result)
                return result
              }
            }
            entries.set(key, { hash, mtime: null, step, chars: raw.length, toolCallId })
          }
          result = { deduped: false, content: raw, originalChars: raw.length, savedChars: 0, savedTokens: 0 }
          seenMessages.set(message, result)
        }
        return result
      }
      result = track(filePath, message.content, {
        step,
        toolCallId: message.tool_call_id,
        canReference
      })
      seenMessages.set(message, result)
      return result
    },
    get(filePath) {
      return entries.get(normalizeFilePath(filePath))
    },
    invalidate(filePath) {
      return entries.delete(normalizeFilePath(filePath))
    },
    clear() {
      entries.clear()
      seenMessages = new WeakMap()
      stepCounter = 0
      dedupedReads = 0
      savedChars = 0
      savedTokens = 0
    },
    stats() {
      return {
        trackedFiles: entries.size,
        dedupedReads,
        savedChars,
        savedTokens
      }
    }
  }
}

function normalizeSection(part) {
  if (typeof part === 'string') return part.trim()
  if (part && typeof part === 'object') {
    const raw = part.content !== undefined ? part.content : part.text
    return typeof raw === 'string' ? raw.trim() : ''
  }
  return ''
}

function normalizeSectionList(parts) {
  const list = Array.isArray(parts) ? parts : (parts == null ? [] : [parts])
  return list.map(normalizeSection).filter(Boolean)
}

/**
 * Order prompt sections with stable prefix first and volatile tail last for prompt-cache hits.
 */
function orderPromptSections(stableParts, dynamicTail, options = {}) {
  const sep = typeof options.separator === 'string' ? options.separator : '\n\n'
  const stable = normalizeSectionList(stableParts)
  const dynamic = normalizeSectionList(dynamicTail)
  const sections = stable.concat(dynamic)
  const stableText = stable.join(sep)
  const dynamicText = dynamic.join(sep)
  const text = [stableText, dynamicText].filter(Boolean).join(sep)
  return {
    text,
    stableText,
    dynamicText,
    sections,
    stableCount: stable.length,
    dynamicCount: dynamic.length
  }
}

// Per-chat telemetry store
let defaultMode = 'balanced'
const chatStats = new Map()
const chatSeen = new Map()

function chatKey(chatId) {
  return chatId == null || chatId === '' ? 'default' : String(chatId)
}

function nonNegFinite(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function ensureChatSeen(chatId) {
  const key = chatKey(chatId)
  let seen = chatSeen.get(key)
  if (!seen) {
    seen = { deduped: new WeakSet(), pruned: new WeakSet() }
    chatSeen.set(key, seen)
  }
  return seen
}

function ensureChatStats(chatId) {
  const key = chatKey(chatId)
  let entry = chatStats.get(key)
  if (!entry) {
    entry = {
      mode: defaultMode,
      savedTokens: 0,
      dedupedReads: 0,
      prunedResults: 0,
      cacheHits: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCachedTokens: 0,
      totalCostUsd: 0,
      turnCount: 0,
      costTurns: 0,
      seenTurnIds: new Set(),
      costTurnIds: new Set(),
      harnessProfile: null
    }
    chatStats.set(key, entry)
  }
  return entry
}

function setMode(mode, chatId) {
  if (!isValidMode(mode)) {
    throw new TypeError(`Invalid token-saver mode: ${mode}`)
  }
  const key = chatKey(chatId)
  if (key === 'default') {
    defaultMode = mode
    const defEntry = chatStats.get('default')
    if (defEntry) defEntry.mode = mode
    return mode
  }
  const entry = ensureChatStats(chatId)
  entry.mode = mode
  return mode
}

function getMode(chatId) {
  const key = chatKey(chatId)
  if (key === 'default') return defaultMode
  return ensureChatStats(chatId).mode
}

function enrichStats(entry) {
  const input = Number(entry.totalInputTokens) || 0
  const cached = Number(entry.totalCachedTokens) || 0
  const costTurns = Number(entry.costTurns) || 0
  const totalCostUsd = Number(entry.totalCostUsd) || 0
  return {
    mode: entry.mode,
    savedTokens: entry.savedTokens,
    dedupedReads: entry.dedupedReads,
    prunedResults: entry.prunedResults,
    cacheHits: entry.cacheHits,
    totalInputTokens: entry.totalInputTokens,
    totalOutputTokens: entry.totalOutputTokens,
    totalCachedTokens: entry.totalCachedTokens,
    ...(input > 0 ? { cacheHitPct: Math.round((cached / input) * 100) } : {}),
    ...(costTurns > 0 ? { costPerTurn: totalCostUsd / costTurns } : {}),
    ...(entry.harnessProfile ? { harnessProfile: entry.harnessProfile } : {})
  }
}

function getStats(chatId) {
  const key = chatKey(chatId)
  const existing = chatStats.get(key)
  if (!existing) {
    return {
      mode: defaultMode,
      savedTokens: 0,
      dedupedReads: 0,
      prunedResults: 0,
      cacheHits: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCachedTokens: 0
    }
  }
  return enrichStats(existing)
}

function getAllStats() {
  const summary = {
    mode: defaultMode,
    savedTokens: 0,
    dedupedReads: 0,
    prunedResults: 0,
    cacheHits: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCachedTokens: 0,
    totalCostUsd: 0,
    turnCount: 0,
    costTurns: 0,
    cacheHitPct: null,
    costPerTurn: null,
    harnessProfile: null,
    chatCount: 0,
    chats: []
  }
  for (const [id, entry] of chatStats.entries()) {
    summary.savedTokens += entry.savedTokens || 0
    summary.dedupedReads += entry.dedupedReads || 0
    summary.prunedResults += entry.prunedResults || 0
    summary.cacheHits += entry.cacheHits || 0
    summary.totalInputTokens += entry.totalInputTokens || 0
    summary.totalOutputTokens += entry.totalOutputTokens || 0
    summary.totalCachedTokens += entry.totalCachedTokens || 0
    summary.totalCostUsd += entry.totalCostUsd || 0
    summary.turnCount += entry.turnCount || 0
    summary.costTurns += entry.costTurns || 0
    if (!summary.harnessProfile && entry.harnessProfile) {
      summary.harnessProfile = entry.harnessProfile
    }
    const hasActivity = (entry.totalInputTokens || 0) > 0 ||
      (entry.totalOutputTokens || 0) > 0 ||
      (entry.totalCachedTokens || 0) > 0 ||
      (entry.savedTokens || 0) > 0
    if (hasActivity) {
      summary.chatCount += 1
      summary.chats.push({ chatId: id, ...enrichStats(entry) })
    }
  }
  summary.cacheHitPct = summary.totalInputTokens > 0
    ? Math.round((summary.totalCachedTokens / summary.totalInputTokens) * 100)
    : null
  summary.costPerTurn = summary.costTurns > 0
    ? summary.totalCostUsd / summary.costTurns
    : null
  summary.chats.sort((a, b) =>
    ((b.totalInputTokens + b.totalOutputTokens) - (a.totalInputTokens + a.totalOutputTokens)) ||
    (b.savedTokens - a.savedTokens)
  )
  return summary
}

function resetStats(chatId) {
  if (chatId == null || chatId === '') {
    chatStats.clear()
    chatSeen.clear()
    defaultMode = 'balanced'
    return
  }
  const key = chatKey(chatId)
  chatStats.delete(key)
  chatSeen.delete(key)
}

function computeUsageCostUsd(usage, modelId, models = []) {
  if (!usage || typeof usage !== 'object') return undefined
  const direct = usage.costUsd ?? usage.cost_usd ?? usage.cost ?? usage.total_cost
  if (direct !== null && direct !== undefined && direct !== '' && Number.isFinite(Number(direct)) && Number(direct) >= 0) {
    return Number(direct)
  }
  const list = Array.isArray(models) ? models : []
  const found = list.find(m => m && m.id === modelId)
  if (!found?.pricing) return undefined
  const promptPrice = Number(found.pricing.prompt)
  const completionPrice = Number(found.pricing.completion)
  if (!Number.isFinite(promptPrice) || !Number.isFinite(completionPrice)) return undefined
  const promptTokens = Number(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? 0) || 0
  const completionTokens = Number(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? 0) || 0
  const cost = promptTokens * promptPrice + completionTokens * completionPrice
  return Number.isFinite(cost) && cost >= 0 ? cost : undefined
}

function recordUsage(chatId, usage = {}, meta = {}) {
  if (!usage || typeof usage !== 'object') return getStats(chatId)
  const entry = ensureChatStats(chatId)
  const input = nonNegFinite(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens ?? 0)
  const output = nonNegFinite(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens ?? 0)
  const cached = nonNegFinite(
    usage.cachedTokens ?? usage.cached_tokens ?? usage.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0
  )
  entry.totalInputTokens += input
  entry.totalOutputTokens += output
  entry.totalCachedTokens += cached
  const turnId = (meta?.turnId ?? usage?.turnId) ? String(meta?.turnId ?? usage?.turnId) : ''
  if (turnId) {
    if (!entry.seenTurnIds) entry.seenTurnIds = new Set()
    if (!entry.seenTurnIds.has(turnId)) {
      entry.seenTurnIds.add(turnId)
      entry.turnCount = (entry.turnCount || 0) + 1
    }
  } else {
    entry.turnCount = (entry.turnCount || 0) + 1
  }
  if (cached > 0 || usage.cacheHit === true) {
    entry.cacheHits += 1
  }
  const rawCost = usage.costUsd ?? usage.cost_usd ?? usage.cost ?? usage.total_cost ?? meta?.costUsd
  if (rawCost !== null && rawCost !== undefined && rawCost !== '' && Number.isFinite(Number(rawCost)) && Number(rawCost) >= 0) {
    entry.totalCostUsd = (entry.totalCostUsd || 0) + Number(rawCost)
    if (turnId) {
      if (!entry.costTurnIds) entry.costTurnIds = new Set()
      if (!entry.costTurnIds.has(turnId)) {
        entry.costTurnIds.add(turnId)
        entry.costTurns = (entry.costTurns || 0) + 1
      }
    } else {
      entry.costTurns = (entry.costTurns || 0) + 1
    }
  }
  const profile = usage.harnessProfile ?? meta?.harnessProfile
  if (typeof profile === 'string' && profile.trim()) {
    entry.harnessProfile = profile.trim().toLowerCase()
  }
  return enrichStats(entry)
}

function recordSaving(chatId, saving = {}) {
  if (!saving || typeof saving !== 'object') return getStats(chatId)
  const entry = ensureChatStats(chatId)
  entry.savedTokens += nonNegFinite(saving.savedTokens)
  entry.dedupedReads += nonNegFinite(saving.dedupedReads)
  entry.prunedResults += nonNegFinite(saving.prunedResults)
  return { ...entry }
}

function parseReadCalls(messages) {
  const reads = new Map()
  for (const msg of messages) {
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue
    for (const call of msg.tool_calls) {
      if (!call || typeof call.id !== 'string' || !call.id || !call.function || call.function.name !== 'read_file') continue
      let args = {}
      const raw = call.function.arguments
      if (typeof raw === 'object' && raw !== null) {
        args = raw
      } else if (typeof raw === 'string') {
        try { args = JSON.parse(raw || '{}') } catch { continue }
      }
      if (args.path && args.start_line == null && args.end_line == null) {
        reads.set(call.id, String(args.path))
      }
    }
  }
  return reads
}

function dedupeReadMessages(messages, tracker, options = {}) {
  if (!tracker || !Array.isArray(messages) || !messages.length) {
    return { messages, dedupedReads: 0, savedTokens: 0, dedupedItems: [] }
  }
  const readCalls = parseReadCalls(messages)
  if (!readCalls.size) return { messages, dedupedReads: 0, savedTokens: 0, dedupedItems: [] }

  const canReference = typeof options.canReference === 'function' ? options.canReference : undefined
  let dedupedReads = 0
  let savedTokens = 0
  let step = 0
  const dedupedItems = []
  const out = messages.map((msg, index) => {
    if (!msg || msg.role !== 'tool' || typeof msg.tool_call_id !== 'string' || !msg.tool_call_id) return msg
    const filePath = readCalls.get(msg.tool_call_id)
    if (!filePath || typeof msg.content !== 'string') return msg
    step += 1
    const res = tracker.trackMessage(filePath, msg, step, { canReference })
    if (!res.deduped) return msg
    dedupedReads += 1
    savedTokens += res.savedTokens
    dedupedItems.push({ index, origMsg: msg, savedTokens: res.savedTokens, sinceToolCallId: res.sinceToolCallId || null })
    return { ...msg, content: res.content }
  })

  return { messages: dedupedReads ? out : messages, dedupedReads, savedTokens, dedupedItems }
}

function textLenOf(content) {
  if (typeof content === 'string') return content.length
  if (Array.isArray(content)) {
    return content.reduce((sum, part) => sum + (part && typeof part.text === 'string' ? part.text.length : 0), 0)
  }
  return 0
}

/**
 * Prepare provider-facing messages using active token-saver mode and optional read tracker.
 */
function requestMessages(messages, model, options = {}) {
  const chatId = options.chatId
  const mode = isValidMode(options.mode) ? options.mode : getMode(chatId)
  if (chatId != null && chatId !== '' && isValidMode(options.mode)) {
    setMode(mode, chatId)
  }

  const preset = getModePreset(mode)
  const origMessages = Array.isArray(messages) ? messages : []
  if (!preset.enabled) {
    return diet.withPromptCache(origMessages, model)
  }

  const pruneOpts = {
    protectTokens: options.protectTokens ?? preset.protectTokens,
    oldResultChars: options.oldResultChars ?? preset.oldResultChars,
    headChars: options.headChars ?? preset.headChars,
    keepRecent: options.keepRecent ?? preset.keepRecent,
    minSavingTokens: options.minSavingTokens ?? preset.minSavingTokens
  }

  const seen = ensureChatSeen(chatId)
  let working = origMessages
  let dedupedItems = []

  if (preset.dedupeReads && options.tracker) {
    const dryPruned = diet.pruneOldToolResults(origMessages, pruneOpts)
    const protectedToolCallIds = new Set()
    for (let i = 0; i < origMessages.length; i++) {
      const m = origMessages[i]
      if (m && m.role === 'tool' && dryPruned[i] === m && typeof m.tool_call_id === 'string' && m.tool_call_id) {
        protectedToolCallIds.add(m.tool_call_id)
      }
    }
    const deduped = dedupeReadMessages(origMessages, options.tracker, {
      canReference: prev => Boolean(prev && prev.toolCallId && protectedToolCallIds.has(prev.toolCallId))
    })
    working = deduped.messages
    dedupedItems = deduped.dedupedItems || []
  }

  let prunedOut = diet.pruneOldToolResults(working, pruneOpts)

  if (dedupedItems.length) {
    const unprunedIds = new Set()
    for (let i = 0; i < working.length; i++) {
      const m = working[i]
      if (m && m.role === 'tool' && prunedOut[i] === m && typeof m.tool_call_id === 'string' && m.tool_call_id) {
        unprunedIds.add(m.tool_call_id)
      }
    }
    const dedupedByIndex = new Map(dedupedItems.map(item => [item.index, item]))
    let restoredAny = false
    const restored = prunedOut.map((msg, i) => {
      const item = dedupedByIndex.get(i)
      if (item && prunedOut[i] === working[i] && (!item.sinceToolCallId || !unprunedIds.has(item.sinceToolCallId))) {
        restoredAny = true
        return origMessages[i]
      }
      return msg
    })
    if (restoredAny) {
      prunedOut = restored
      dedupedItems = dedupedItems.filter(item => prunedOut[item.index] !== origMessages[item.index])
    }
  }

  if (dedupedItems.length) {
    let newDedupes = 0
    let newDedupeSavedTokens = 0
    for (const item of dedupedItems) {
      if (!seen.deduped.has(item.origMsg)) {
        seen.deduped.add(item.origMsg)
        newDedupes += 1
        newDedupeSavedTokens += item.savedTokens
      }
    }
    if (newDedupes > 0 || newDedupeSavedTokens > 0) {
      recordSaving(chatId, { dedupedReads: newDedupes, savedTokens: newDedupeSavedTokens })
    }
  }

  let newPrunedResults = 0
  let newPrunedSavedChars = 0
  for (let i = 0; i < working.length; i++) {
    if (prunedOut[i] === working[i]) continue
    const origMsg = origMessages[i]
    if (!origMsg || seen.pruned.has(origMsg)) continue
    seen.pruned.add(origMsg)
    if (origMsg.role === 'tool') {
      newPrunedResults += 1
      newPrunedSavedChars += Math.max(0, textLenOf(working[i].content) - textLenOf(prunedOut[i].content))
    } else if (origMsg.role === 'assistant' && Array.isArray(origMsg.tool_calls)) {
      const beforeCalls = Array.isArray(working[i].tool_calls) ? working[i].tool_calls : []
      const afterCalls = Array.isArray(prunedOut[i].tool_calls) ? prunedOut[i].tool_calls : []
      for (let k = 0; k < beforeCalls.length; k++) {
        const bRaw = beforeCalls[k]?.function?.arguments
        const aRaw = afterCalls[k]?.function?.arguments
        if (typeof bRaw === 'string' && typeof aRaw === 'string') {
          newPrunedSavedChars += Math.max(0, bRaw.length - aRaw.length)
        }
      }
    }
  }
  if (newPrunedResults > 0 || newPrunedSavedChars > 0) {
    recordSaving(chatId, {
      prunedResults: newPrunedResults,
      savedTokens: charsToTokens(newPrunedSavedChars)
    })
  }

  return diet.withPromptCache(prunedOut, model)
}

module.exports = {
  MODES,
  MODE_PRESETS,
  isValidMode,
  getModePreset,
  createReadTracker,
  orderPromptSections,
  setMode,
  getMode,
  getStats,
  getAllStats,
  resetStats,
  computeUsageCostUsd,
  recordUsage,
  recordSaving,
  dedupeReadMessages,
  requestMessages
}

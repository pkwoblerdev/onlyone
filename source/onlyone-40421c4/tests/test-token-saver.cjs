'use strict'

const assert = require('node:assert/strict')
const diet = require('../src/main/context-diet.cjs')
const tokenSaver = require('../src/main/token-saver.cjs')

let failed = 0
function check(name, fn) {
  try {
    fn()
    console.log('ok', name)
  } catch (error) {
    failed++
    console.error('ПРОВАЛ', name, '-', error.stack || error.message)
  }
}

function makeReadMessages(count, bodySize = 15000, sameContent = false) {
  const messages = [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'inspect files' }
  ]
  for (let i = 0; i < count; i++) {
    const filePath = sameContent ? 'src/shared.js' : `src/file-${i}.js`
    const payload = JSON.stringify({
      success: true,
      path: filePath,
      content: (sameContent ? 'A' : String.fromCharCode(65 + (i % 26))).repeat(bodySize)
    })
    messages.push({
      role: 'assistant',
      content: '',
      tool_calls: [{
        id: `call_${i}`,
        type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ path: filePath }) }
      }]
    })
    messages.push({
      role: 'tool',
      tool_call_id: `call_${i}`,
      content: payload
    })
  }
  return messages
}

check('modes: exports all 4 modes with required preset thresholds', () => {
  assert.deepEqual(tokenSaver.MODES, ['off', 'balanced', 'economy', 'aggressive'])
  for (const mode of tokenSaver.MODES) {
    const preset = tokenSaver.getModePreset(mode)
    assert.equal(typeof preset.protectTokens, 'number')
    assert.equal(typeof preset.oldResultChars, 'number')
    assert.equal(typeof preset.headChars, 'number')
    assert.equal(typeof preset.dedupeReads, 'boolean')
    assert.equal(typeof preset.outlineFirst, 'boolean')
  }

  const off = tokenSaver.getModePreset('off')
  const balanced = tokenSaver.getModePreset('balanced')
  const economy = tokenSaver.getModePreset('economy')
  const aggressive = tokenSaver.getModePreset('aggressive')

  assert.equal(off.dedupeReads, false)
  assert.equal(off.outlineFirst, false)
  assert.equal(balanced.protectTokens, diet.PROTECT_TOKENS)
  assert.equal(balanced.oldResultChars, diet.OLD_RESULT_CHARS)
  assert.equal(balanced.dedupeReads, true)
  assert.ok(economy.protectTokens < balanced.protectTokens)
  assert.ok(aggressive.protectTokens < economy.protectTokens)
  assert.ok(economy.oldResultChars < balanced.oldResultChars)
  assert.ok(aggressive.oldResultChars < economy.oldResultChars)
  assert.ok(economy.headChars < balanced.headChars)
  assert.ok(aggressive.headChars < economy.headChars)
  assert.equal(economy.outlineFirst, true)
  assert.equal(aggressive.outlineFirst, true)
})

check('read tracker: deduplicates unchanged read_file content and tracks metadata & savings', () => {
  const tracker = tokenSaver.createReadTracker()
  const bigContent = 'const x = 1;\n'.repeat(500)

  const first = tracker.track('src/app.js', bigContent, { step: 1, mtime: 1000 })
  assert.equal(first.deduped, false)
  assert.equal(first.content, bigContent)
  assert.equal(first.savedChars, 0)
  assert.equal(first.savedTokens, 0)

  const entry = tracker.get('src/app.js')
  assert.ok(entry)
  assert.equal(typeof entry.hash, 'string')
  assert.equal(entry.mtime, 1000)
  assert.equal(entry.step, 1)
  assert.equal(entry.chars, bigContent.length)

  const second = tracker.track('src/app.js', bigContent, { step: 4, mtime: 1000 })
  assert.equal(second.deduped, true)
  assert.equal(second.content, `[unchanged since step #1, ${bigContent.length} chars]`)
  assert.ok(second.savedChars > 6000)
  assert.ok(second.savedTokens > 1500)

  // Modified content (different hash/mtime) is NOT deduped and updates entry
  const modified = bigContent + '\nconst y = 2;\n'
  const third = tracker.track('src/app.js', modified, { step: 5, mtime: 2000 })
  assert.equal(third.deduped, false)
  assert.equal(third.content, modified)
  assert.equal(tracker.get('src/app.js').step, 5)
  assert.equal(tracker.get('src/app.js').mtime, 2000)

  const stats = tracker.stats()
  assert.equal(stats.dedupedReads, 1)
  assert.equal(stats.savedChars, second.savedChars)
  assert.equal(stats.savedTokens, second.savedTokens)
})

check('read tracker: invalidate forces fresh read on next access', () => {
  const tracker = tokenSaver.createReadTracker()
  const content = 'x'.repeat(2000)
  tracker.track('a.js', content, { step: 1 })
  tracker.invalidate('a.js')
  const again = tracker.track('a.js', content, { step: 2 })
  assert.equal(again.deduped, false)
})

check('orderPromptSections: keeps stable parts first and dynamic tail last', () => {
  const ordered = tokenSaver.orderPromptSections(
    ['# System', null, { key: 'skills', content: '## Skills' }, '', '## Repo Map'],
    ['', { key: 'clock', text: '[clock: 12:00]' }, '## Carryover', '## Recent Events']
  )

  assert.equal(ordered.stableCount, 3)
  assert.equal(ordered.dynamicCount, 3)
  assert.ok(ordered.text.indexOf('# System') < ordered.text.indexOf('## Skills'))
  assert.ok(ordered.text.indexOf('## Skills') < ordered.text.indexOf('## Repo Map'))
  assert.ok(ordered.text.indexOf('## Repo Map') < ordered.text.indexOf('[clock: 12:00]'))
  assert.ok(ordered.text.indexOf('[clock: 12:00]') < ordered.text.indexOf('## Carryover'))
  assert.ok(ordered.text.indexOf('## Carryover') < ordered.text.indexOf('## Recent Events'))
  assert.equal(ordered.stableText, '# System\n\n## Skills\n\n## Repo Map')
  assert.equal(ordered.dynamicText, '[clock: 12:00]\n\n## Carryover\n\n## Recent Events')
})

check('telemetry: getStats(chatId) returns complete stats and isolates chats', () => {
  tokenSaver.resetStats()
  const initial = tokenSaver.getStats('chat-1')
  assert.deepEqual(initial, {
    mode: 'balanced',
    savedTokens: 0,
    dedupedReads: 0,
    prunedResults: 0,
    cacheHits: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    totalCachedTokens: 0
  })

  tokenSaver.setMode('economy', 'chat-1')
  tokenSaver.recordUsage('chat-1', { inputTokens: 10000, outputTokens: 500, cachedTokens: 6000 })
  tokenSaver.recordSaving('chat-1', { savedTokens: 1200, dedupedReads: 2, prunedResults: 3 })

  const s1 = tokenSaver.getStats('chat-1')
  assert.equal(s1.mode, 'economy')
  assert.equal(s1.totalInputTokens, 10000)
  assert.equal(s1.totalOutputTokens, 500)
  assert.equal(s1.totalCachedTokens, 6000)
  assert.equal(s1.cacheHits, 1)
  assert.equal(s1.savedTokens, 1200)
  assert.equal(s1.dedupedReads, 2)
  assert.equal(s1.prunedResults, 3)

  const s2 = tokenSaver.getStats('chat-2')
  assert.equal(s2.mode, 'balanced')
  assert.equal(s2.totalInputTokens, 0)
})

check('requestMessages: integrates with context-diet and mode presets without mutating input', () => {
  tokenSaver.resetStats()
  const messages = makeReadMessages(6, 15000, false)
  const snapshot = JSON.stringify(messages)

  // Mode 'off' leaves tool results untouched
  const offOut = tokenSaver.requestMessages(messages, 'openai/gpt-4o', { mode: 'off', chatId: 'c-off' })
  const offTools = offOut.filter(m => m.role === 'tool')
  assert.ok(offTools.every(m => m.content.length > 10000))

  // Mode 'aggressive' prunes more aggressively than balanced and updates telemetry
  const aggOut = tokenSaver.requestMessages(messages, 'anthropic/claude-3.5-sonnet', {
    mode: 'aggressive',
    chatId: 'c-agg'
  })
  const aggTools = aggOut.filter(m => m.role === 'tool')
  const prunedCount = aggTools.filter(m => /"pruned":true/.test(m.content)).length
  assert.ok(prunedCount >= 4, `expected >= 4 pruned in aggressive mode, got ${prunedCount}`)
  assert.ok(Array.isArray(aggOut[0].content) && aggOut[0].content[0].cache_control)

  const stats = tokenSaver.getStats('c-agg')
  assert.equal(stats.mode, 'aggressive')
  assert.equal(stats.prunedResults, prunedCount)
  assert.ok(stats.savedTokens > 0)

  // Input messages never mutated
  assert.equal(JSON.stringify(messages), snapshot)
})

check('requestMessages: deduplicates repeated read_file results in session when tracker is active', () => {
  tokenSaver.resetStats()
  const tracker = tokenSaver.createReadTracker()
  const messages = makeReadMessages(3, 15000, true)

  const out = tokenSaver.requestMessages(messages, 'openai/gpt-4o', {
    mode: 'balanced',
    chatId: 'c-dedupe',
    tracker
  })

  const toolMessages = out.filter(m => m.role === 'tool')
  assert.ok(toolMessages[0].content.length > 10000)
  assert.match(toolMessages[1].content, /^\[unchanged since step #\d+, \d+ chars\]$/)
  assert.match(toolMessages[2].content, /^\[unchanged since step #\d+, \d+ chars\]$/)

  const stats = tokenSaver.getStats('c-dedupe')
  assert.equal(stats.dedupedReads, 2)
  assert.ok(stats.savedTokens > 5000)

  // Re-sending history must never replace the only full copy with its own reference.
  const next = tokenSaver.requestMessages(messages, 'openai/gpt-4o', { chatId: 'c-dedupe', tracker })
  assert.deepEqual(next, out)
})

check('read tracker: normalizes path separators (and case on win32) and guards NaN mtime', () => {
  const tracker = tokenSaver.createReadTracker()
  const content = 'const a = 1;\n'.repeat(300)

  const r1 = tracker.track('src\\Dir\\File.js', content, { step: 1, mtime: NaN })
  assert.equal(r1.deduped, false)
  const entry = tracker.get('src/Dir/File.js')
  assert.ok(entry, 'forward-slash lookup must match backslash track')
  assert.equal(entry.mtime, null, 'NaN mtime must be normalized to null')

  const r2 = tracker.track('  src/Dir/File.js  ', content, { step: 2, mtime: NaN })
  assert.equal(r2.deduped, true, 'NaN mtime must not break deduplication')

  if (process.platform === 'win32') {
    assert.ok(tracker.get('SRC/dir/file.js'), 'win32 lookup must be case-insensitive')
    assert.equal(tracker.invalidate('SRC\\DIR\\FILE.JS'), true)
  } else {
    assert.equal(tracker.invalidate('src/Dir/File.js'), true)
  }
  assert.equal(tracker.get('src/Dir/File.js'), undefined)
})

check('parseReadCalls and context-diet callTargets ignore missing or non-string tool call ids', () => {
  const tracker = tokenSaver.createReadTracker()
  const big = 'z'.repeat(15000)
  const messages = [
    { role: 'system', content: 'sys' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'a.js' }) } },
        { id: '', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'b.js' }) } },
        { id: 123, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'c.js' }) } }
      ]
    },
    { role: 'tool', content: big },
    { role: 'tool', tool_call_id: '', content: big },
    { role: 'tool', tool_call_id: 123, content: big },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'ok1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'd.js' }) } }
      ]
    },
    { role: 'tool', tool_call_id: 'ok1', content: big }
  ]
  const res = tokenSaver.dedupeReadMessages(messages, tracker)
  assert.equal(res.dedupedReads, 0)
  assert.equal(tracker.stats().trackedFiles, 1, 'only valid string id ok1 should be tracked')

  const pruned = diet.pruneOldToolResults(messages, { keepRecent: 1, protectTokens: 100, minSavingTokens: 100 })
  const firstStub = JSON.parse(pruned[2].content)
  assert.equal(firstStub.target, undefined, 'undefined tool_call_id must not match undefined entry in callTargets')
})

check('telemetry: recordUsage and recordSaving clamp NaN, Infinity, and negative values; defaultMode stays in sync', () => {
  tokenSaver.resetStats()

  // Calling getStats() first creates the 'default' entry; subsequent setMode must update it too
  const initialDefault = tokenSaver.getStats()
  assert.equal(initialDefault.mode, 'balanced')
  tokenSaver.setMode('economy')
  assert.equal(tokenSaver.getMode(), 'economy')
  assert.equal(tokenSaver.getStats().mode, 'economy')
  assert.equal(tokenSaver.getStats('default').mode, 'economy')

  tokenSaver.setMode('aggressive', 'default')
  assert.equal(tokenSaver.getMode(), 'aggressive')
  assert.equal(tokenSaver.getMode('default'), 'aggressive')
  assert.equal(tokenSaver.getStats().mode, 'aggressive')

  tokenSaver.recordUsage('c-clamp', { inputTokens: NaN, outputTokens: Infinity, cachedTokens: -100 })
  tokenSaver.recordSaving('c-clamp', { savedTokens: NaN, dedupedReads: Infinity, prunedResults: -5 })
  const s = tokenSaver.getStats('c-clamp')
  assert.equal(s.totalInputTokens, 0)
  assert.equal(s.totalOutputTokens, 0)
  assert.equal(s.totalCachedTokens, 0)
  assert.equal(s.savedTokens, 0)
  assert.equal(s.dedupedReads, 0)
  assert.equal(s.prunedResults, 0)
})

check('requestMessages: does not inflate dedupe or prune telemetry across steps (O(N) not O(N^2))', () => {
  tokenSaver.resetStats()
  const tracker = tokenSaver.createReadTracker()
  const messages = makeReadMessages(3, 15000, true)

  tokenSaver.requestMessages(messages, 'openai/gpt-4o', { mode: 'balanced', chatId: 'c-linear-dedupe', tracker })
  const afterFirst = tokenSaver.getStats('c-linear-dedupe')
  assert.equal(afterFirst.dedupedReads, 2)

  // Calling again on the same messages must NOT re-count
  tokenSaver.requestMessages(messages, 'openai/gpt-4o', { mode: 'balanced', chatId: 'c-linear-dedupe', tracker })
  const afterRepeat = tokenSaver.getStats('c-linear-dedupe')
  assert.equal(afterRepeat.dedupedReads, 2)
  assert.equal(afterRepeat.savedTokens, afterFirst.savedTokens)

  // Multi-step pruning without tracker must count each pruned result exactly once
  const pruneMsgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'go' }
  ]
  for (let i = 0; i < 6; i++) {
    pruneMsgs.push({
      role: 'assistant',
      content: '',
      tool_calls: [{ id: `p_${i}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `src/p${i}.js` }) } }]
    })
    pruneMsgs.push({
      role: 'tool',
      tool_call_id: `p_${i}`,
      content: JSON.stringify({ success: true, content: String.fromCharCode(65 + i).repeat(15000) })
    })
    tokenSaver.requestMessages(pruneMsgs, 'openai/gpt-4o', { mode: 'aggressive', chatId: 'c-linear-prune' })
  }
  const pruneStats = tokenSaver.getStats('c-linear-prune')
  // In aggressive mode (keepRecent=1, protectTokens=2000), 5 of 6 tool results are pruned total
  assert.equal(pruneStats.prunedResults, 5, `expected 5 unique pruned results, got ${pruneStats.prunedResults}`)
})

check('requestMessages: dedupe + prune never destroys the only full copy of a file', () => {
  tokenSaver.resetStats()

  // Case 1: earlier read falls outside protected window, latest read is in protected window
  const tracker1 = tokenSaver.createReadTracker()
  const sharedPayload = JSON.stringify({ success: true, path: 'src/shared.js', content: 'S'.repeat(15000) })
  const msgs1 = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'go' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c0', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/shared.js"}' } }] },
    { role: 'tool', tool_call_id: 'c0', content: sharedPayload }
  ]
  for (let i = 1; i <= 3; i++) {
    msgs1.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `src/other${i}.js` }) } }] })
    msgs1.push({ role: 'tool', tool_call_id: `c${i}`, content: JSON.stringify({ success: true, content: String(i).repeat(15000) }) })
  }
  msgs1.push({ role: 'assistant', content: '', tool_calls: [{ id: 'c4', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/shared.js"}' } }] })
  msgs1.push({ role: 'tool', tool_call_id: 'c4', content: sharedPayload })

  const out1 = tokenSaver.requestMessages(msgs1, 'openai/gpt-4o', { mode: 'balanced', chatId: 'c-full-1', tracker: tracker1 })
  const tools1 = out1.filter(m => m.role === 'tool')
  assert.match(tools1[0].content, /"pruned":true/, 'old c0 should be pruned')
  assert.equal(tools1[4].content, sharedPayload, 'latest c4 must remain full when c0 is pruned')

  // Case 2: aggressive mode on 3 identical reads — latest must remain full
  const tracker2 = tokenSaver.createReadTracker()
  const msgs2 = makeReadMessages(3, 15000, true)
  const out2 = tokenSaver.requestMessages(msgs2, 'openai/gpt-4o', { mode: 'aggressive', chatId: 'c-full-2', tracker: tracker2 })
  const tools2 = out2.filter(m => m.role === 'tool')
  assert.ok(tools2.some(m => m.content.length > 10000 && !/"pruned":true/.test(m.content)), 'at least one unpruned full copy must survive')
  assert.ok(tools2[2].content.length > 10000, 'latest read in aggressive mode must remain full')

  // Case 3: step-by-step growth where an earlier full read ages out and gets pruned
  const tracker3 = tokenSaver.createReadTracker()
  const msgs3 = makeReadMessages(3, 15000, true)
  tokenSaver.requestMessages(msgs3, 'openai/gpt-4o', { mode: 'balanced', chatId: 'c-full-3', tracker: tracker3 })
  msgs3.push({ role: 'assistant', content: '', tool_calls: [{ id: 'extra_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/extra1.js"}' } }] })
  msgs3.push({ role: 'tool', tool_call_id: 'extra_1', content: JSON.stringify({ success: true, content: 'E'.repeat(15000) }) })
  const out3 = tokenSaver.requestMessages(msgs3, 'openai/gpt-4o', { mode: 'balanced', chatId: 'c-full-3', tracker: tracker3 })
  const tools3 = out3.filter(m => m.role === 'tool')
  assert.match(tools3[0].content, /"pruned":true/, 'call_0 aged out and was pruned')
  const hasFullShared = tools3.slice(1, 3).some(m => m.content.length > 10000 && !/"pruned":true/.test(m.content))
  assert.ok(hasFullShared, 'an unpruned full copy of shared.js must survive in the protected window')
})

console.log(JSON.stringify({ ok: failed === 0, failed }))
process.exit(failed ? 1 : 0)

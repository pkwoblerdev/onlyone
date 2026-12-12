const assert = require('assert')
const path = require('path')

const {
  calibratePromptTokens,
  buildReadFilesManifest
} = require(path.join(__dirname, '..', 'src', 'main', 'compaction-calibration.cjs'))

let failed = 0
function test(name, fn) {
  try {
    fn()
  } catch (err) {
    failed++
    console.error(`FAIL [${name}]: ${err.stack || err.message}`)
  }
}

const rough = (msgs) => (Array.isArray(msgs) ? msgs.length * 100 : 0)

// --- calibratePromptTokens ---

test('uses lastUsage + delta rough tokens when lastUsage is valid and messages grew', () => {
  const msgs = [{ role: 'system' }, { role: 'user' }, { role: 'assistant' }, { role: 'tool' }]
  const lastUsage = { promptTokens: 12000, completionTokens: 350, messageCount: 2 }
  // base = 12350, delta = 2 messages * 100 = 200 -> 12550
  assert.strictEqual(calibratePromptTokens(msgs, lastUsage, rough), 12550)
})

test('handles missing completionTokens as 0 and zero delta when messageCount equals length', () => {
  const msgs = [{ role: 'system' }, { role: 'user' }]
  const lastUsage = { promptTokens: 5000, messageCount: 2 }
  assert.strictEqual(calibratePromptTokens(msgs, lastUsage, rough), 5000)
})

test('falls back to roughTokensFn(messages) when lastUsage is null or promptTokens <= 0', () => {
  const msgs = [{ role: 'system' }, { role: 'user' }, { role: 'assistant' }]
  assert.strictEqual(calibratePromptTokens(msgs, null, rough), 300)
  assert.strictEqual(calibratePromptTokens(msgs, { promptTokens: 0, messageCount: 1 }, rough), 300)
  assert.strictEqual(calibratePromptTokens(msgs, { promptTokens: -5, messageCount: 1 }, rough), 300)
})

test('falls back to roughTokensFn(messages) when messages shrank below lastUsage.messageCount', () => {
  const msgs = [{ role: 'system' }, { role: 'user' }]
  const lastUsage = { promptTokens: 9000, completionTokens: 100, messageCount: 5 }
  assert.strictEqual(calibratePromptTokens(msgs, lastUsage, rough), 200)
})

test('passes only sliced tail messages to roughTokensFn', () => {
  const msgs = [{ id: 1 }, { id: 2 }, { id: 3 }]
  let seen = null
  const spyRough = (slice) => { seen = slice; return 42 }
  const out = calibratePromptTokens(msgs, { promptTokens: 1000, completionTokens: 50, messageCount: 1 }, spyRough)
  assert.strictEqual(out, 1092)
  assert.deepStrictEqual(seen, [{ id: 2 }, { id: 3 }])
})

// --- buildReadFilesManifest ---

test('returns empty string for empty or tool-less messages', () => {
  assert.strictEqual(buildReadFilesManifest([]), '')
  assert.strictEqual(buildReadFilesManifest(null), '')
  assert.strictEqual(buildReadFilesManifest([
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' }
  ]), '')
})

test('collects read_file with line ranges, list_files, search_files, and run_command', () => {
  const msgs = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'c1',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/a.js', start_line: 10, end_line: 50 }) }
        },
        {
          id: 'c2',
          type: 'function',
          function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/b.js', StartLine: 1, EndLine: 20 }) }
        },
        {
          id: 'c3',
          type: 'function',
          function: { name: 'list_files', arguments: JSON.stringify({ path: 'src/main' }) }
        },
        {
          id: 'c4',
          type: 'function',
          function: { name: 'search_files', arguments: JSON.stringify({ query: 'roughTokens', path: 'src' }) }
        },
        {
          id: 'c5',
          type: 'function',
          function: { name: 'run_command', arguments: JSON.stringify({ command: 'npm test' }) }
        }
      ]
    },
    { role: 'tool', tool_call_id: 'c1', content: 'file content a' },
    { role: 'tool', tool_call_id: 'c2', content: JSON.stringify({ ok: true, content: 'b' }) },
    { role: 'tool', tool_call_id: 'c3', content: JSON.stringify({ files: ['a.js'] }) },
    { role: 'tool', tool_call_id: 'c4', content: JSON.stringify({ matches: [] }) },
    { role: 'tool', tool_call_id: 'c5', content: JSON.stringify({ exitCode: 0, stdout: 'ok' }) }
  ]

  const manifest = buildReadFilesManifest(msgs)
  assert.ok(manifest.includes('Файлы, уже прочитанные в этом ходе:'), manifest)
  assert.ok(manifest.includes('- src/a.js (строки 10-50)'), manifest)
  assert.ok(manifest.includes('- src/b.js (строки 1-20)'), manifest)
  assert.ok(manifest.includes('list_files: src/main'), manifest)
  assert.ok(manifest.includes('search_files: roughTokens'), manifest)
  assert.ok(manifest.includes('Проверки:'), manifest)
  assert.ok(manifest.includes('- npm test -> exit 0'), manifest)
})

test('skips failed tool results and unmatched tool_calls', () => {
  const msgs = [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'ok1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'good.js' }) } },
        { id: 'err1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'missing.js' }) } },
        { id: 'err2', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'denied.js' }) } },
        { id: 'pending', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'pending.js' }) } }
      ]
    },
    { role: 'tool', tool_call_id: 'ok1', content: 'const x = 1' },
    { role: 'tool', tool_call_id: 'err1', content: JSON.stringify({ success: false, error: 'ENOENT' }) },
    { role: 'tool', tool_call_id: 'err2', content: JSON.stringify({ denied: true, message: 'denied' }) }
  ]

  const manifest = buildReadFilesManifest(msgs)
  assert.ok(manifest.includes('- good.js'), manifest)
  assert.ok(!manifest.includes('missing.js'), manifest)
  assert.ok(!manifest.includes('denied.js'), manifest)
  assert.ok(!manifest.includes('pending.js'), manifest)
  assert.ok(!manifest.includes('Проверки:'), manifest)
})

test('respects maxFiles and maxChecks limits and deduplicates repeated file reads', () => {
  const tool_calls = []
  const toolMsgs = []
  for (let i = 0; i < 6; i++) {
    tool_calls.push({
      id: `f${i}`,
      type: 'function',
      function: { name: 'read_file', arguments: JSON.stringify({ path: `file${i}.js` }) }
    })
    toolMsgs.push({ role: 'tool', tool_call_id: `f${i}`, content: 'ok' })
  }
  // duplicate read of file5.js
  tool_calls.push({
    id: 'fdup',
    type: 'function',
    function: { name: 'read_file', arguments: JSON.stringify({ path: 'file5.js' }) }
  })
  toolMsgs.push({ role: 'tool', tool_call_id: 'fdup', content: 'ok' })

  for (let i = 0; i < 4; i++) {
    tool_calls.push({
      id: `cmd${i}`,
      type: 'function',
      function: { name: 'run_command', arguments: JSON.stringify({ command: `node test${i}.js` }) }
    })
    toolMsgs.push({ role: 'tool', tool_call_id: `cmd${i}`, content: JSON.stringify({ exitCode: i === 0 ? 1 : 0 }) })
  }

  const manifest = buildReadFilesManifest(
    [{ role: 'assistant', content: '', tool_calls }, ...toolMsgs],
    { maxFiles: 3, maxChecks: 2 }
  )
  // Most recent 3 unique files: file3.js, file4.js, file5.js
  assert.ok(!manifest.includes('file0.js'), manifest)
  assert.ok(!manifest.includes('file2.js'), manifest)
  assert.ok(manifest.includes('file3.js'), manifest)
  assert.ok(manifest.includes('file4.js'), manifest)
  assert.ok(manifest.includes('file5.js'), manifest)
  assert.strictEqual(manifest.match(/file5\.js/g).length, 1)

  // Most recent 2 checks: test2, test3
  assert.ok(!manifest.includes('test0.js'), manifest)
  assert.ok(!manifest.includes('test1.js'), manifest)
  assert.ok(manifest.includes('node test2.js -> exit 0'), manifest)
  assert.ok(manifest.includes('node test3.js -> exit 0'), manifest)
})

if (failed > 0) {
  console.error(`FAILED: ${failed} test(s)`)
  process.exit(1)
}
console.log('OK: test-compaction-calibration.cjs passed')

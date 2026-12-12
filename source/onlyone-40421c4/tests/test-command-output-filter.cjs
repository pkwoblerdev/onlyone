'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { filterCommandOutput } = require('../src/main/command-output-filter.cjs')

const failures = []
function test(name, fn) {
  try {
    fn()
    console.log('ok', name)
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
    console.error('FAIL', name, error.message)
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-filter-test-'))

test('strips ANSI CSI/OSC sequences and carriage-return spinner overwrites', () => {
  const raw = '\x1b]0;npm test\x07\x1b[32mok\x1b[0m first\n\r⠋ step 1\r⠙ step 2\r\x1b[1;31mDone!\x1b[39m\n'
  const res = filterCommandOutput(raw, { command: 'npm test', thresholdChars: 4000, logDir: tempRoot })
  assert.equal(res.compressed, false)
  assert.equal(res.logPath, null)
  assert.ok(!res.text.includes('\x1b'), 'ANSI escape sequences must be stripped')
  assert.ok(!res.text.includes('step 1'), 'overwritten CR spinner line must be removed')
  assert.ok(!res.text.includes('step 2'), 'overwritten CR spinner line must be removed')
  assert.ok(res.text.includes('ok first'))
  assert.ok(res.text.includes('Done!'))
  assert.equal(res.originalChars, raw.length)
  assert.equal(res.finalChars, res.text.length)
})

test('short output passthrough does not compress or create temp file', () => {
  const logDir = path.join(tempRoot, 'short')
  fs.mkdirSync(logDir, { recursive: true })
  const raw = Array.from({ length: 10 }, (_, i) => `ok test ${i}`).join('\n')
  const res = filterCommandOutput(raw, { command: 'npm test', thresholdChars: 4000, logDir })
  assert.equal(res.compressed, false)
  assert.equal(res.logPath, null)
  assert.equal(res.text, raw)
  assert.equal(fs.readdirSync(logDir).length, 0)
})

test('non-noisy command passthrough does not compress even above thresholdChars', () => {
  const logDir = path.join(tempRoot, 'non-noisy')
  fs.mkdirSync(logDir, { recursive: true })
  const raw = Array.from({ length: 120 }, (_, i) => `ok line ${i} some normal output data`).join('\n')
  const res = filterCommandOutput(raw, { command: 'type README.md', thresholdChars: 500, logDir })
  assert.equal(res.compressed, false)
  assert.equal(res.logPath, null)
  assert.equal(fs.readdirSync(logDir).length, 0)
})

test('noisy npm test compresses passing lines, preserves errors & tail, and saves full raw log', () => {
  const logDir = path.join(tempRoot, 'noisy-npm')
  fs.mkdirSync(logDir, { recursive: true })
  const passing = Array.from({ length: 150 }, (_, i) => `\x1b[32mok\x1b[0m test suite case #${i + 1} passed in 2ms`)
  const errorBlock = [
    'FAIL tests/broken.test.cjs',
    'AssertionError [ERR_ASSERTION]: expected 1 to equal 2',
    '    at Object.<anonymous> (tests/broken.test.cjs:42:10)',
    'npm ERR! Test failed.  See above for more details.'
  ]
  const morePassing = Array.from({ length: 40 }, (_, i) => `✓ check ${i + 1}`)
  const tail = [
    'Summary: 190 passed, 1 failed',
    'Exit code: 1'
  ]
  const raw = [...passing, ...errorBlock, ...morePassing, ...tail].join('\n')

  const res = filterCommandOutput(raw, { command: 'npm test', thresholdChars: 1000, logDir })
  assert.equal(res.compressed, true)
  assert.ok(typeof res.logPath === 'string' && res.logPath.startsWith(logDir))
  assert.match(path.basename(res.logPath), /^onlyone-cmd-\d+-[a-z0-9]+\.log$/)
  assert.equal(fs.readFileSync(res.logPath, 'utf8'), raw)

  assert.match(res.text, /\[\.\.\. \d+ повторяющихся\/успешных строк сжато \.\.\.\]/)
  assert.ok(res.text.includes('FAIL tests/broken.test.cjs'))
  assert.ok(res.text.includes('AssertionError [ERR_ASSERTION]: expected 1 to equal 2'))
  assert.ok(res.text.includes('at Object.<anonymous> (tests/broken.test.cjs:42:10)'))
  assert.ok(res.text.includes('npm ERR! Test failed'))
  assert.ok(res.text.includes('Summary: 190 passed, 1 failed'))
  assert.ok(res.text.includes(`[Полный лог сохранён: ${res.logPath} — при необходимости прочитай через read_file]`))
  assert.equal(res.originalChars, raw.length)
  assert.equal(res.finalChars, res.text.length)
  assert.ok(res.finalChars < res.originalChars)
})

test('noisy npm install compresses repetitive progress/added lines', () => {
  const logDir = path.join(tempRoot, 'noisy-install')
  fs.mkdirSync(logDir, { recursive: true })
  const lines = Array.from({ length: 120 }, (_, i) => `downloading... package-${i}@1.0.0`)
  lines.push('added 120 packages in 3s')
  lines.push('npm warn deprecated foo@1.0.0: use bar')
  const raw = lines.join('\n')

  const res = filterCommandOutput(raw, { command: 'npm install', thresholdChars: 500, logDir })
  assert.equal(res.compressed, true)
  assert.ok(res.logPath && fs.existsSync(res.logPath))
  assert.ok(res.text.includes('npm warn deprecated foo@1.0.0: use bar'))
  assert.match(res.text, /\[\.\.\. \d+ повторяющихся\/успешных строк сжато \.\.\.\]/)
})

test('git diff and git status are never compressed even when long', () => {
  const diff = Array.from({ length: 120 }, (_, i) => `+const line${i} = ${i}`).join('\n')
  const res = filterCommandOutput(diff, { command: 'git diff', thresholdChars: 500 })
  assert.equal(res.compressed, false)
  assert.equal(res.text, diff)
})

try {
  fs.rmSync(tempRoot, { recursive: true, force: true })
} catch { /* ignore cleanup error */ }

if (failures.length) {
  console.error(`\n${failures.length} test(s) failed`)
  process.exit(1)
}

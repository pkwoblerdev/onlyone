'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { createStore } = require('../src/main/mods-store.cjs')
const { createWisdom, PROMPT_MAX, PROMPT_ITEMS, MAX_ITEMS_PER_PROJECT } = require('../src/main/project-wisdom.cjs')

let passed = 0
function test(name, fn) {
  try {
    fn()
    console.log('  ok ', name)
    passed++
  } catch (err) {
    console.error('  FAIL', name, err)
    process.exitCode = 1
  }
}

function makeTempWisdom(nowFn = () => 1000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-wisdom-'))
  const file = path.join(dir, 'project-wisdom.json')
  const storage = createStore({
    file,
    protect: text => Buffer.from(text, 'utf8').toString('base64'),
    unprotect: body => Buffer.from(body, 'base64').toString('utf8')
  })
  return { dir, file, wisdom: createWisdom({ storage, now: nowFn }) }
}

test('extractFromTurn records passing test commands, pitfalls, and conventions without secrets', () => {
  let t = 1000
  const { dir, file, wisdom } = makeTempWisdom(() => (t += 10))
  const res = wisdom.extractFromTurn('proj-1', {
    chatId: 'chat-a',
    request: 'Run tests and fix auth',
    outcome: 'completed',
    commands: [
      { command: 'npm test', exitCode: 0 },
      { command: 'jest --runInBand', exitCode: 1, error: 'jest: command not found sk-proj-secret1234567890abcdef' }
    ],
    filesTouched: ['package.json', 'src/auth.js'],
    notes: ['Convention: Use node tests/test-*.cjs instead of jest']
  })
  assert.equal(res.ok, true)
  assert.ok(res.added >= 2)
  const listed = wisdom.list('proj-1')
  assert.equal(listed.ok, true)
  assert.equal(listed.autoLearn, true)
  assert.ok(listed.items.some(i => i.kind === 'command' && i.text.includes('npm test')))
  assert.ok(listed.items.some(i => i.kind === 'pitfall' && !i.text.includes('sk-proj-secret')))
  assert.ok(listed.items.some(i => i.kind === 'convention' && i.text.includes('node tests/test-*.cjs')))

  // File on disk is safeStorage-wrapped, not plaintext
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(raw.enc, 'safeStorage')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('deduplication bumps hits and respects autoLearn=false', () => {
  let t = 2000
  const { dir, wisdom } = makeTempWisdom(() => (t += 10))
  wisdom.extractFromTurn('proj-1', {
    chatId: 'chat-1',
    outcome: 'completed',
    commands: [{ command: 'npm test', exitCode: 0 }]
  })
  wisdom.extractFromTurn('proj-1', {
    chatId: 'chat-2',
    outcome: 'completed',
    commands: [{ command: 'npm test', exitCode: 0 }]
  })
  const items = wisdom.list('proj-1').items
  assert.equal(items.length, 1)
  assert.equal(items[0].hits, 2)
  assert.equal(items[0].source.chatId, 'chat-2')

  wisdom.setAutoLearn('proj-1', false)
  const skipped = wisdom.extractFromTurn('proj-1', {
    chatId: 'chat-3',
    outcome: 'completed',
    commands: [{ command: 'npm run lint', exitCode: 0 }]
  })
  assert.equal(skipped.ok, true)
  assert.equal(skipped.skipped, true)
  assert.equal(wisdom.list('proj-1').items.length, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('promptBlock is bounded by PROMPT_MAX and PROMPT_ITEMS and prioritizes pinned/matching items', () => {
  let t = 3000
  const { dir, wisdom } = makeTempWisdom(() => (t += 10))
  for (let i = 0; i < 20; i++) {
    wisdom.add('proj-1', { kind: 'fact', text: `Fact number ${i} about module-${i} `.repeat(3).slice(0, 180) })
  }
  const pinned = wisdom.add('proj-1', { kind: 'convention', text: 'Always run npm run check before commit', pinned: true })
  assert.equal(pinned.ok, true)

  const block = wisdom.promptBlock('proj-1', { mode: 'agent', request: 'Please check module-19' })
  assert.ok(block.length > 0)
  assert.ok(block.length <= PROMPT_MAX)
  const bulletCount = block.split('\n').filter(l => l.startsWith('- ')).length
  assert.ok(bulletCount <= PROMPT_ITEMS)
  assert.ok(block.includes('Always run npm run check before commit'))
  assert.equal(wisdom.promptBlock('other-proj', { mode: 'agent', request: 'hi' }), '')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('pin, remove, clear, and eviction protect pinned items', () => {
  let t = 4000
  const { dir, wisdom } = makeTempWisdom(() => (t += 10))
  const p = wisdom.add('proj-1', { kind: 'fact', text: 'Pinned core fact', pinned: true })
  for (let i = 0; i < MAX_ITEMS_PER_PROJECT + 5; i++) {
    wisdom.add('proj-1', { kind: 'fact', text: `Disposable fact ${i}` })
  }
  const list = wisdom.list('proj-1').items
  assert.equal(list.length, MAX_ITEMS_PER_PROJECT)
  assert.ok(list.some(i => i.id === p.item.id), 'pinned item must survive eviction')

  wisdom.pin('proj-1', p.item.id, false)
  wisdom.remove('proj-1', p.item.id)
  assert.ok(!wisdom.list('proj-1').items.some(i => i.id === p.item.id))

  wisdom.clear('proj-1')
  assert.equal(wisdom.list('proj-1').items.length, 0)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('main.js captures turnProjectId at turn start and passes it to recordTurnWisdom', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
  assert.match(mainSrc, /const turnProjectId\s*=\s*project\?\.id\s*\|\|\s*null/)
  assert.match(mainSrc, /recordTurnWisdom\(requestId,\s*here\.chatId,\s*configuration\.state,\s*turnProjectId\)/)
  assert.match(mainSrc, /function recordTurnWisdom\(requestId,\s*chatId,\s*outcome,\s*projectId\)/)
})

test('only observed terminal command results can install a memory', () => {
  const { terminalCommandSignal, extractCandidates } = require('../src/main/project-wisdom.cjs')
  const notConfirmed = [
    { success: true, async: true, handle: 'fixture' },
    { success: true },
    { success: true, exitCode: null },
    { success: true, exitCode: 0, running: true },
    { success: true, exitCode: 0, aborted: true },
    { success: false, exitCode: 1, killed: false, killUnconfirmed: true },
    { success: false, exitCode: 124, timedOut: true },
    { success: false, exitCode: 0 },
    { success: false, exitCode: '1' },
    { success: true, exitCode: NaN }
  ]
  for (const flags of notConfirmed) {
    assert.equal(terminalCommandSignal('npm test', flags), null)
    assert.deepEqual(extractCandidates({ commands: [{ command: 'npm test', ...flags }] }), [])
  }
  assert.deepEqual(terminalCommandSignal('npm test', {success:true, exitCode:0}), {command:'npm test', exitCode:0, error:''})
  assert.deepEqual(terminalCommandSignal('npm test', {success:false, exitCode:1, stderr:'test assertion'}), {
    command:'npm test', exitCode:1, error:'test assertion'
  })
})

test('real command hook does not turn an asynchronous start into exit code 0', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8')
  const begin = mainSrc.indexOf('function recordWisdomToolSignal(')
  const end = mainSrc.indexOf('async function fetchUrlInSandbox(', begin)
  assert.ok(begin > 0 && end > begin)
  const signals = new Map()
  const wisdomLib = require('../src/main/project-wisdom.cjs')
  const record = new Function('turnWisdomSignals', 'wisdomLib',
    mainSrc.slice(begin, end) + ';return recordWisdomToolSignal')(signals, wisdomLib)
  record('run', 'run_command', {command:'npm test'}, {success:true, async:true, handle:'fake'})
  assert.deepEqual(signals.get('run')?.commands || [], [])
  record('run', 'run_command', {command:'npm test'}, {success:true, exitCode:0})
  assert.deepEqual(signals.get('run').commands, [{command:'npm test', exitCode:0, error:''}])
})

console.log(JSON.stringify({ ok: !process.exitCode, passed }))

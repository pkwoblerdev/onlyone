'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

const modePrompts = require('../src/main/mode-prompts')
const tokenSaver = require('../src/main/token-saver.cjs')
const repoMap = require('../src/main/repo-map.cjs')
const diet = require('../src/main/context-diet.cjs')

const mainSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')

let failed = 0
function check(name, fn) {
  try {
    fn()
    console.log('ok', name)
  } catch (err) {
    failed++
    console.error('ПРОВАЛ', name, '-', err && err.stack ? err.stack : err)
  }
}

async function asyncCheck(name, fn) {
  try {
    await fn()
    console.log('ok', name)
  } catch (err) {
    failed++
    console.error('ПРОВАЛ', name, '-', err && err.stack ? err.stack : err)
  }
}

function sliceFunction(source, name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`)
  const m = re.exec(source)
  assert.ok(m, `function ${name} not found in main.js`)
  let p = source.indexOf('(', m.index)
  let pDepth = 0
  for (; p < source.length; p++) {
    if (source[p] === '(') pDepth++
    else if (source[p] === ')') {
      pDepth--
      if (pDepth === 0) break
    }
  }
  let i = source.indexOf('{', p + 1)
  let depth = 0
  let inSingle = false
  let inDouble = false
  let inTemplate = false
  let inLineComment = false
  let inBlockComment = false
  for (; i < source.length; i++) {
    const ch = source[i]
    const next = source[i + 1]
    if (inLineComment) { if (ch === '\n') inLineComment = false; continue }
    if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i++ } continue }
    if (inSingle) { if (ch === '\\') i++; else if (ch === '\'') inSingle = false; continue }
    if (inDouble) { if (ch === '\\') i++; else if (ch === '"') inDouble = false; continue }
    if (inTemplate) { if (ch === '\\') i++; else if (ch === '`') inTemplate = false; continue }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue }
    if (ch === '\'') { inSingle = true; continue }
    if (ch === '"') { inDouble = true; continue }
    if (ch === '`') { inTemplate = true; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return source.slice(m.index, i + 1)
    }
  }
  throw new Error(`unclosed function ${name}`)
}

async function main() {
  check('modePrompts.buildModePromptSections uses orderPromptSections and separates stable vs volatile tail', () => {
    assert.equal(typeof modePrompts.buildModePromptSections, 'function', 'buildModePromptSections must be exported')
    const p1 = modePrompts.buildModePromptSections('agent', {
      toolNames: ['read_file', 'edit_file'],
      workspace: 'WS',
      personal: 'User',
      language: 'ru',
      task: 'First task',
      turnCount: 1
    }, ['StablePart'], ['Task: First task', 'Clock: 10:00'])

    const p2 = modePrompts.buildModePromptSections('agent', {
      toolNames: ['read_file', 'edit_file'],
      workspace: 'WS',
      personal: 'User',
      language: 'ru',
      task: 'Second task',
      turnCount: 5
    }, ['StablePart'], ['Task: Second task', 'Clock: 10:05'])

    assert.equal(p1.stableText, p2.stableText, 'stableText must stay identical across turns/clock ticks')
    assert.notEqual(p1.dynamicText, p2.dynamicText, 'dynamicText must reflect volatile tail')
    assert.ok(p1.text.startsWith(p1.stableText))
    assert.ok(p1.text.endsWith(p1.dynamicText))
  })

  check('buildSystemMessage + withPromptCache keeps stable system block cached and dynamic tail uncached on Claude', () => {
    const fnCode = sliceFunction(mainSource, 'buildSystemMessage')
    const ctx = {}
    vm.runInNewContext(`${fnCode}; this.buildSystemMessage = buildSystemMessage`, ctx)
    const sections = {
      text: 'STABLE\n\nVOLATILE',
      stableText: 'STABLE',
      dynamicText: 'VOLATILE'
    }
    const sysClaude = JSON.parse(JSON.stringify(ctx.buildSystemMessage(sections, 'anthropic/claude-sonnet-4-5')))
    assert.ok(Array.isArray(sysClaude.content), 'Claude system message should use block array')
    assert.deepEqual(sysClaude.content[0], { type: 'text', text: 'STABLE', cache_control: { type: 'ephemeral' } })
    assert.deepEqual(sysClaude.content[1], { type: 'text', text: 'VOLATILE' })

    const cachedMsgs = diet.withPromptCache([sysClaude, { role: 'user', content: 'hi' }], 'anthropic/claude-sonnet-4-5')
    assert.deepEqual(cachedMsgs[0].content, sysClaude.content, 'withPromptCache must preserve split stable/dynamic system blocks')

    const sysOther = ctx.buildSystemMessage(sections, 'deepseek/deepseek-chat')
    assert.equal(typeof sysOther.content, 'string', 'non-Claude system message should stay a plain string')
    assert.equal(sysOther.content, 'STABLE\n\nVOLATILE')
  })

  check('streamChatOpenRouter wires tokenSaver.requestMessages, tokenSaver.recordUsage, and stream_options', () => {
    const fn = require('../src/main/chat-stream.cjs').createChatStream({}).streamChatOpenRouter.toString()
    assert.match(fn, /tokenSaver\.requestMessages\(/, 'streamChatOpenRouter must call tokenSaver.requestMessages')
    assert.match(fn, /tokenSaver\.recordUsage\(/, 'streamChatOpenRouter must call tokenSaver.recordUsage')
    assert.match(fn, /stream_options\s*:\s*\{\s*include_usage\s*:\s*true\s*\}/, 'streamChatOpenRouter must request include_usage')
    assert.match(fn, /buildSystemMessage\(/, 'streamChatOpenRouter must use buildSystemMessage')
  })

  check('tokenSaverMode is persisted via writeSecure and restored at startup via readSecure', () => {
    assert.match(mainSource, /writeSecure\(\s*['"]tokenSaverMode['"]/, 'token-saver:set-mode must persist via writeSecure')
    assert.match(mainSource, /readSecure\(\s*['"]tokenSaverMode['"]/, 'startup must restore tokenSaverMode via readSecure')
  })

  await asyncCheck('readTextFile implements outlineFirst in economy/aggressive modes for large un-ranged reads', async () => {
    assert.equal(typeof repoMap.symbolsOf, 'function', 'repoMap.symbolsOf must be exported')
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'onecode-outline-'))
    try {
      const bigFile = path.join(tmpDir, 'big.js')
      const lines = ['// File header line 1', '// File header line 2', "'use strict'", '']
      for (let i = 1; i <= 180; i++) {
        if (i % 30 === 0) lines.push(`function helper${i}(arg) { return arg + ${i} }`)
        else lines.push(`const v${i} = ${i};`)
      }
      await fsp.writeFile(bigFile, lines.join('\n'), 'utf8')

      let activeMode = 'economy'
      const ctx = {
        Buffer,
        fs: fsp,
        extname: path.extname,
        MAX_ATTACHMENT_BYTES: 64 * 1024 * 1024,
        assertSafeWorkspacePath: async p => path.resolve(tmpDir, p),
        relativeDisplay: p => path.relative(tmpDir, p),
        repoMap,
        tokenSaver: {
          getMode: () => activeMode,
          getModePreset: m => tokenSaver.getModePreset(m)
        }
      }
      ctx.readTextFile = require('../src/main/workspace-read.cjs').createWorkspaceRead(ctx).readTextFile

      // 1. Economy mode, no start_line/end_line -> outlineFirst
      const econRes = await ctx.readTextFile('big.js')
      assert.equal(econRes.success, true)
      assert.equal(econRes.outlineFirst, true)
      assert.match(econRes.content, /helper30/)
      assert.match(econRes.content, /start_line.*end_line/i)
      assert.ok(!econRes.content.includes('const v119 = 119;'), 'outlineFirst should not dump the full body')

      // 2. Economy mode, WITH explicit start_line/end_line -> normal slice
      const rangedRes = await ctx.readTextFile('big.js', 100, 125)
      assert.equal(rangedRes.outlineFirst, undefined)
      assert.ok(rangedRes.content.includes('const v115 = 115;'))

      // 3. Balanced mode -> normal read (no outlineFirst)
      activeMode = 'balanced'
      const balRes = await ctx.readTextFile('big.js')
      assert.equal(balRes.outlineFirst, undefined)
      assert.ok(balRes.content.includes('const v115 = 115;'))
    } finally {
      await fsp.rm(tmpDir, { recursive: true, force: true })
    }
  })

  console.log(JSON.stringify({ ok: failed === 0, failed }))
  process.exit(failed ? 1 : 0)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})

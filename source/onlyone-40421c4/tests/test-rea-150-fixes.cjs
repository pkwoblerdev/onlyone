'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const { makeRecorder } = require('./code-mode-transaction-cases.cjs')
const reviewSectionsLib = require('../src/main/review-sections.cjs')
const { runCodeModeScript, CODE_MODE_TOOL_SCHEMA } = require('../src/main/code-mode-runner.cjs')
const tokenSaver = require('../src/main/token-saver.cjs')
const harnessAudit = require('../src/main/harness-audit.cjs')
const WidgetsSlot = require('../src/renderer/widgets-slot.js')

let checks = 0
let failed = 0

async function check(name, fn) {
  checks++
  try {
    await fn()
    console.log('PASS', `[${name}]`)
  } catch (err) {
    failed++
    console.error('FAIL', `[${name}]`, '-', err && err.stack ? err.stack : err)
  }
}

function makeReviewSections(workDir, undoDir) {
  return reviewSectionsLib.create({
    fs: fs.promises,
    rootOf: reqId => path.join(undoDir, reqId),
    resolveFile: async rel => path.resolve(workDir, rel),
    display: full => path.relative(workDir, full).replace(/\\/g, '/'),
    locked: async (_root, fn) => fn(),
    decodeBackup: v => v,
    encodeBackup: v => v,
    redact: v => v,
    active: () => false
  })
}

function makeHandlers(workDir, record) {
  const safeResolve = rel => {
    const full = path.resolve(workDir, String(rel || '.'))
    const base = path.resolve(workDir)
    if (full !== base && !full.startsWith(base + path.sep)) {
      throw new Error(`Path escapes workspace: ${rel}`)
    }
    return full
  }
  return {
    list_files: async () => ({ entries: [], truncated: false }),
    read_file: async args => ({ success: true, content: fs.readFileSync(safeResolve(args.path), 'utf8') }),
    search_files: async () => ({ matches: [] }),
    find_symbol: async () => ({ matches: [] }),
    write_file: async args => {
      const full = safeResolve(args.path)
      if (record) {
        const exists = fs.existsSync(full)
        await record(full, exists, exists ? fs.readFileSync(full, 'utf8') : '', String(args.content ?? ''))
      }
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, String(args.content ?? ''), 'utf8')
      return { success: true }
    },
    edit_file: async args => {
      const full = safeResolve(args.path)
      const prev = fs.readFileSync(full, 'utf8')
      if (!prev.includes(args.old_text)) return { success: false, error: 'old_text not found' }
      const next = prev.replace(args.old_text, args.new_text)
      if (record) await record(full,true,prev,next)
      fs.writeFileSync(full, next, 'utf8')
      return { success: true }
    }
  }
}

;(async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-rea150-'))
  const workDir = path.join(tmpRoot, 'work')
  const undoDir = path.join(tmpRoot, 'undo')
  fs.mkdirSync(workDir, { recursive: true })
  fs.mkdirSync(undoDir, { recursive: true })

  try {
    // 1a. Empty file '' -> 'abc' rollback in review-sections.cjs + code-mode-runner.cjs
    await check('P1: empty file "" -> "abc" is classified as updated and rolled back to ""', async () => {
      const target = path.join(workDir, 'empty_to_abc.txt')
      fs.writeFileSync(target, '', 'utf8')
      const rs = makeReviewSections(workDir, undoDir)
      const reqId = 'req_' + crypto.randomBytes(4).toString('hex')
      const res = await runCodeModeScript({
        script: `
          await tools.write_file({ path: 'empty_to_abc.txt', content: 'abc' });
          throw new Error('boom');
        `,
        workspaceRoots: [workDir],
        handlers: makeHandlers(workDir, makeRecorder(undoDir, reqId, value => value)),
        reviewSections: rs,
        requestId: reqId
      })
      assert.equal(res.success, false)
      assert.equal(res.rolledBack, true, 'empty file edit must roll back cleanly')
      assert.equal(fs.existsSync(target), true, 'original empty file must still exist, not be deleted as created')
      assert.equal(fs.readFileSync(target, 'utf8'), '')
    })

    // 1b. Non-empty file 'abc' -> '' rollback in review-sections.cjs + code-mode-runner.cjs
    await check('P1: non-empty file "abc" -> "" is classified as updated and rolled back to "abc"', async () => {
      const target = path.join(workDir, 'abc_to_empty.txt')
      fs.writeFileSync(target, 'abc', 'utf8')
      const rs = makeReviewSections(workDir, undoDir)
      const reqId = 'req_' + crypto.randomBytes(4).toString('hex')
      const res = await runCodeModeScript({
        script: `
          await tools.write_file({ path: 'abc_to_empty.txt', content: '' });
          throw new Error('boom');
        `,
        workspaceRoots: [workDir],
        handlers: makeHandlers(workDir, makeRecorder(undoDir, reqId, value => value)),
        reviewSections: rs,
        requestId: reqId
      })
      assert.equal(res.success, false)
      assert.equal(res.rolledBack, true, 'truncated file edit must roll back cleanly')
      assert.equal(fs.readFileSync(target, 'utf8'), 'abc')
    })

    // 1c. Incomplete rollback (undoRes has failed/conflicts or fin.ok=false) must NOT report rolledBack: true
    await check('P1: code-mode-runner reports rolledBack: false with rollbackError when undo has conflicts or fin fails', async () => {
      fs.writeFileSync(path.join(workDir, 'c.txt'), 'init', 'utf8')
      const fakeRsConflict = { rollbackCodeModeEdits: async () => ({ ok:false, files:1, conflicts:['c.txt'], failed:[] }) }
      const resConflict = await runCodeModeScript({
        script: `await tools.write_file({ path: 'c.txt', content: 'next' }); throw new Error('err');`,
        workspaceRoots: [workDir],
        handlers: makeHandlers(workDir, makeRecorder(undoDir, 'req-conflict', value => value)),
        reviewSections: fakeRsConflict,
        requestId: 'req-conflict'
      })
      assert.equal(resConflict.rolledBack, false)
      assert.ok(resConflict.rollbackError, 'rollbackError must be present on conflict')
      assert.ok(resConflict.rollbackDetails, 'rollbackDetails must be present on conflict')

      const fakeRsFinFail = { rollbackCodeModeEdits: async () => ({ ok:false, reason:'journal unavailable' }) }
      const resFinFail = await runCodeModeScript({
        script: `await tools.write_file({ path: 'c.txt', content: 'next2' }); throw new Error('err');`,
        workspaceRoots: [workDir],
        handlers: makeHandlers(workDir, makeRecorder(undoDir, 'req-finfail', value => value)),
        reviewSections: fakeRsFinFail,
        requestId: 'req-finfail'
      })
      assert.equal(resFinFail.rolledBack, false)
      assert.match(String(resFinFail.rollbackError || ''), /journal unavailable/)
    })

    // 2. main.js wiring checks for all 4 exported v1.5 functions/options
    await check('P1: main.js wires evaluateFinalGate, shouldForceTeamDelegation, recalibrateOutputTokens, and asyncAfterMs/logDir', () => {
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
      assert.match(mainSrc, /\bevaluateFinalGate\b/, 'evaluateFinalGate must be wired in main.js')
      assert.match(mainSrc, /\bshouldForceTeamDelegation\b/, 'shouldForceTeamDelegation must be wired in main.js')
      assert.match(mainSrc, /\brecalibrateOutputTokens\b/, 'recalibrateOutputTokens must be wired in main.js')
      assert.match(mainSrc, /commandRunner\.run\(\{[^}]*asyncAfterMs[^}]*logDir/, 'commandRunner.run must pass asyncAfterMs and logDir in main.js')
    })

    // 3. Flow telemetry: token-saver.cjs & widgets-slot.js
    await check('P1: token-saver.cjs computes cacheHitPct, costPerTurn, harnessProfile and widgets-slot.js falls back to cached/input', () => {
      tokenSaver.resetStats('rea150-chat')
      const emptyStats = tokenSaver.getStats('rea150-chat')
      assert.equal(emptyStats.cacheHitPct ?? null, null)
      assert.equal(emptyStats.costPerTurn ?? null, null)
      assert.equal(emptyStats.harnessProfile ?? null, null)

      tokenSaver.recordUsage('rea150-chat', {
        prompt_tokens: 1000,
        completion_tokens: 200,
        cached_tokens: 750,
        costUsd: 0.04
      }, { harnessProfile: 'balanced' })
      const stats = tokenSaver.getStats('rea150-chat')
      assert.equal(stats.cacheHitPct, 75)
      assert.equal(stats.costPerTurn, 0.04)
      assert.equal(stats.harnessProfile, 'balanced')

      // widgets-slot fallback when cacheHitPct is omitted
      const els = []
      const makeEl = (tag) => {
        const el = {
          tagName: tag,
          children: [],
          attrs: {},
          dataset: {},
          className: '',
          textContent: '',
          style: {},
          classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
          setAttribute(k, v) { this.attrs[k] = String(v) },
          removeAttribute(k) { delete this.attrs[k] },
          appendChild(c) { this.children.push(c); return c },
          addEventListener() {},
          remove() {}
        }
        els.push(el)
        return el
      }
      const container = makeEl('div')
      const slot = WidgetsSlot.create({
        document: {
          createElement: makeEl,
          documentElement: { dataset: { theme: 'dark' } }
        },
        container
      })
      slot.setWidgets([])
      slot.publishData('tokens', {
        savedTokens: 120,
        cacheHits: 1,
        totalCachedTokens: 300,
        totalInputTokens: 600,
        harnessProfile: 'thin'
      })
      const cacheHitPctEl = els.find(e => e.dataset?.role === 'flow-cache-hit-pct')
      assert.ok(cacheHitPctEl, 'flow-cache-hit-pct element must exist')
      assert.equal(cacheHitPctEl.textContent, '50%')
      const profileEl = els.find(e => e.dataset?.role === 'flow-harness-profile')
      assert.equal(profileEl.textContent, 'thin')
      tokenSaver.resetStats('rea150-chat')
    })

    // 4. code_mode_exec sandbox defense-in-depth
    await check('P2: code-mode-runner strips query/hash on node:fs ESM import, blocks extended mutatingFsMethods, and clarifies description', async () => {
      assert.match(CODE_MODE_TOOL_SCHEMA.function.description, /rollback attempts to restore only this batch/i)
      assert.doesNotMatch(CODE_MODE_TOOL_SCHEMA.function.description, /rolled back atomically/i)
      assert.match(CODE_MODE_TOOL_SCHEMA.function.description, /external integrations require a separate direct call/i)
      assert.doesNotMatch(CODE_MODE_TOOL_SCHEMA.function.description, /mcp_call/)

      const queryFsRes = await runCodeModeScript({
        script: `
          const fsMod = await import('node:fs?x=1');
          fsMod.writeFileSync('bypass_query.txt', 'pwned');
        `,
        workspaceRoots: [workDir],
        handlers: makeHandlers(workDir)
      })
      assert.equal(queryFsRes.success, false)
      assert.equal(fs.existsSync(path.join(workDir, 'bypass_query.txt')), false)

      const symlinkRes = await runCodeModeScript({
        script: `
          const fsMod = require('node:fs');
          fsMod.symlinkSync('a', 'b');
        `,
        workspaceRoots: [workDir],
        handlers: makeHandlers(workDir)
      })
      assert.equal(symlinkRes.success, false)
      assert.match(String(symlinkRes.error || ''), /disabled|denied/i)
    })

    // 5. harness-audit.cjs AWS AKIA and JWT redaction
    await check('P2: harness-audit.cjs redacts AWS AKIA keys and JWT tokens', () => {
      const store = {
        data: [],
        read() { return this.data },
        write(next) { this.data = next }
      }
      // Build non-credential samples from obviously synthetic data. Keep
      // full format coverage without shipping a literal key or signed JWT.
      const fakeAws = 'AKIA' + 'TEST'.repeat(4)
      const part = value => Buffer.from(JSON.stringify(value)).toString('base64url')
      const fakeJwt = [part({ alg: 'none' }), part({ sub: 'fixture' }), 'not-a-signature'].join('.')
      assert.match(fakeAws, /^AKIA[0-9A-Z]{16}$/)
      assert.match(fakeJwt, /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/)
      const rec = harnessAudit.recordHarnessIssue(store, {
        file: 'src/main/main.js',
        message: `Leaked key ${fakeAws} and token ${fakeJwt}`,
        source: 'agent'
      })
      assert.equal(rec.ok, true)
      assert.equal(rec.issue.message.includes(fakeAws), false, 'AWS AKIA key must be redacted')
      for (const segment of fakeJwt.split('.')) assert.equal(rec.issue.message.includes(segment), false, 'no JWT segment may survive')
      assert.equal(rec.issue.message, 'Leaked key [REDACTED] and token [REDACTED]')
      assert.match(rec.issue.message, /\[REDACTED\]/)
    })

    // 6. Fix 1: code_mode_exec handlers.edit_file normalizes old_text/new_text -> old_str/new_str
    await check('Fix 1: scoped Code Mode normalizes edit aliases and the schema documents them', () => {
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
      const idx = mainSrc.indexOf("if (name === 'code_mode_exec')")
      assert.ok(idx >= 0, 'code_mode_exec block must exist')
      assert.match(mainSrc.slice(idx, idx + 1500), /scopedCodeMode\(executionPolicy/)
      const { createExecutionToolPolicy, scopedCodeMode } = require('../src/main/agent-tool-policy.cjs')
      const scope = createExecutionToolPolicy({ permission: 'ask' })
      scope.setTools(['code_mode_exec', 'edit_file'])
      const mode = scopedCodeMode(scope, { assignmentFileCheck: () => ({ ok: true }), invoke: (_name, args) => args })
      const normalized = mode.handlers.edit_file({ path: 'doc.txt', old_text: 'old', new_text: 'new' })
      assert.deepEqual([normalized.old_str, normalized.new_str], ['old', 'new'])
      scope.close()
      assert.match(CODE_MODE_TOOL_SCHEMA.function.description, /tools\.edit_file\(\{[^}]*old_str:\s*string,\s*new_str:\s*string/)
      assert.match(CODE_MODE_TOOL_SCHEMA.function.description, /old_text,\s*new_text/)
    })

    // 7. Fix 2: run_command does not auto-async unless async_after_ms is requested, and supports async_handle / stop_handle
    await check('Fix 2: run_command only sets asyncAfterMs when explicitly requested and wires async_handle / stop_handle', () => {
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
      const idx = mainSrc.indexOf('async function runWorkspaceCommand(')
      assert.ok(idx >= 0)
      const block = mainSrc.slice(idx, idx + 7000)
      assert.equal(/Math\.min\(25000,\s*Math\.floor\(timeoutMs \* 0\.5\)\)/.test(block), false, 'must NOT auto-set 25000ms asyncAfterMs on normal run_command')
      assert.match(block, /handleAsyncArgs/, 'must wire commandRunner.handleAsyncArgs for async_handle / stop_handle')
    })

    // 8. Fix 3: evaluateFinalGate useDecisionRouter wired in main.js with fallback to allowJudge
    await check('Fix 3: main.js wires finalGate.useDecisionRouter and runGateRouter with fallback to allowJudge', () => {
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
      const idx = mainSrc.indexOf('const finalGate = typeof evaluateFinalGate')
      assert.ok(idx >= 0)
      const block = mainSrc.slice(idx, idx + 3000)
      assert.match(block, /finalGate\?\.useDecisionRouter|finalGate\.useDecisionRouter/, 'must check finalGate.useDecisionRouter')
      assert.match(block, /runGateRouter/, 'must call decisionsLib.runGateRouter')
      assert.match(block, /allowJudge\s*=\s*true/, 'must fall back to allowJudge = true')
    })

    // 9. Fix 4: dynamic [resources] signal updated per step in runAgentLoopSteps without touching stableText
    await check('Fix 4: runAgentLoopSteps updates [resources] per step in dynamic tail', () => {
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
      const loopIdx = mainSrc.indexOf('for (let step = 0; step < MAX_AGENT_STEPS; step++)')
      assert.ok(loopIdx >= 0)
      const loopHead = mainSrc.slice(loopIdx, loopIdx + 6500)
      assert.match(loopHead, /patchSystemResourceSignal\(/, 'must call patchSystemResourceSignal inside step loop')
      assert.match(loopHead, /requestsLeft:/, 'must compute dynamic requestsLeft per step')
    })

    // 10. Fix 5: explicitTeamRequest, harness-profile classifier, and 2 safety guard lines in thin/balanced
    await check('Fix 5: harness-profile classifier, explicitTeamRequest, and thin/balanced guard lines', () => {
      const { classifyModelTier } = require('../src/main/harness-profile.cjs')
      assert.equal(classifyModelTier('google/gemini-3-flash'), 'balanced')
      assert.equal(classifyModelTier('google/gemini-3.5-flash'), 'balanced')
      assert.equal(classifyModelTier('openai/o3-mini'), 'balanced')
      assert.equal(classifyModelTier('openai/o4-mini'), 'balanced')
      assert.equal(classifyModelTier('openai/gpt-5-mini'), 'guided')
      assert.equal(classifyModelTier('qwen/qwen-14b'), 'guided')
      assert.equal(classifyModelTier('google/gemma-12b'), 'guided')
      assert.equal(classifyModelTier('anthropic/claude-opus-5'), 'thin')
      assert.equal(classifyModelTier('anthropic/claude-haiku-4'), 'thin')
      assert.equal(classifyModelTier('anthropic/claude-fable-4'), 'thin')

      const modePrompts = require('../src/main/mode-prompts')
      const toolNames = ['read_file', 'edit_file', 'write_file', 'run_command']
      for (const profile of ['thin', 'balanced']) {
        const sec = modePrompts.buildModePromptSections('agent', {
          toolNames,
          harnessProfile: profile,
          personal: '',
          language: 'Отвечай по-русски.',
          selfDevelopment: false
        }, [], [])
        assert.match(sec.stableText, /Просьба изучить, объяснить, составить план или аудит не разрешает правку\./, `${profile} must include read-only intent guard`)
        assert.match(sec.stableText, /Не повторяй операцию, которую человек только что отклонил\./, `${profile} must include rejected-op guard`)
      }

      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
      const teamIdx = mainSrc.indexOf('shouldForceTeamDelegation({ harnessProfile: teamProfile')
      assert.ok(teamIdx >= 0)
      const teamSnippet = mainSrc.slice(Math.max(0, teamIdx - 300), teamIdx + 120)
      assert.equal(/explicitTeamRequest:\s*Boolean\(isCollab\)/.test(teamSnippet), false, 'must NOT pass Boolean(isCollab) as explicitTeamRequest')
    })

    // 11. Fix 6: token-saver per-user-turn costPerTurn & main.js computeUsageCostUsd
    await check('Fix 6: token-saver tracks costPerTurn per user turnId and main.js computes costUsd', () => {
      tokenSaver.resetStats('rea150-turn-cost')
      tokenSaver.recordUsage('rea150-turn-cost', { prompt_tokens: 100, completion_tokens: 50, costUsd: 0.01 }, { turnId: 't1' })
      tokenSaver.recordUsage('rea150-turn-cost', { prompt_tokens: 200, completion_tokens: 50, costUsd: 0.02 }, { turnId: 't1' })
      let st = tokenSaver.getStats('rea150-turn-cost')
      assert.ok(Math.abs(st.costPerTurn - 0.03) < 1e-9, `Expected costPerTurn 0.03 for 1 user turn with 2 steps, got ${st.costPerTurn}`)

      tokenSaver.recordUsage('rea150-turn-cost', { prompt_tokens: 100, completion_tokens: 50, costUsd: 0.01 }, { turnId: 't2' })
      st = tokenSaver.getStats('rea150-turn-cost')
      assert.ok(Math.abs(st.costPerTurn - 0.02) < 1e-9, `Expected costPerTurn 0.02 across 2 user turns, got ${st.costPerTurn}`)
      tokenSaver.resetStats('rea150-turn-cost')

      assert.equal(tokenSaver.computeUsageCostUsd({ prompt_tokens: 1000, completion_tokens: 500 }, 'm1', [{ id: 'm1', pricing: { prompt: '0.001', completion: '0.002' } }]), 2)
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
      assert.match(mainSrc, /computeUsageCostUsd/, 'main.js must call computeUsageCostUsd')
      assert.match(mainSrc, /turnId:\s*payload\.requestId/, 'main.js must pass turnId: payload.requestId to tokenSaver.recordUsage')
    })

    // 12. run_command JSON schema in TOOL_DEFINITIONS exposes async_after_ms, async_handle, stop_handle
    await check('Fix 2b: run_command schema in TOOL_DEFINITIONS exposes async_after_ms, async_handle, stop_handle', () => {
      const { TOOL_DEFINITIONS: tools } = require('../src/main/builtin-tool-schemas.cjs')
      const runCmd = tools.find(t => t?.function?.name === 'run_command')
      assert.ok(runCmd, 'run_command must exist in TOOL_DEFINITIONS')
      const props = runCmd.function.parameters?.properties || {}
      assert.equal(props.async_after_ms?.type, 'integer', 'async_after_ms must be integer')
      assert.equal(props.async_handle?.type, 'string', 'async_handle must be string')
      assert.equal(props.stop_handle?.type, 'string', 'stop_handle must be string')
    })
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }

  console.log(`\nTotal: ${checks}, Failed: ${failed}`)
  if (failed > 0) process.exit(1)
})()

'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const {
  CODE_MODE_TOOL_SCHEMA,
  getCodeModeToolSchema,
  runCodeModeScript
} = require('../src/main/code-mode-runner.cjs')
const reviewSectionsLib = require('../src/main/review-sections.cjs')

let failed = 0
let total = 0

async function asyncCheck(name, fn) {
  total++
  try {
    await fn()
    console.log(`PASS [${name}]`)
  } catch (error) {
    failed++
    console.error(`FAIL [${name}]: ${error.message}`)
    if (process.env.DEBUG_STACK) console.error(error.stack)
  }
}

function makeReviewSections(workDir, undoBaseDir) {
  const resolveFile = file => {
    const abs = path.resolve(workDir, String(file || ''))
    const rel = path.relative(workDir, abs)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error('Доступ запрещён: выход за пределы рабочей папки')
    }
    return abs
  }
  const locks = new Map()
  const locked = async (key, fn) => {
    const prev = locks.get(key) || Promise.resolve()
    const next = prev.then(fn, fn)
    locks.set(key, next.catch(() => {}))
    return next
  }
  return reviewSectionsLib.create({
    fs: fs.promises,
    rootOf: reqId => path.join(undoBaseDir, String(reqId || '')),
    locked,
    resolveFile,
    display: file => path.relative(workDir, file).replace(/\\/g, '/') || '.',
    encodeBackup: text => JSON.stringify({ enc: 'plain', data: Buffer.from(text, 'utf8').toString('base64') }),
    decodeBackup: raw => {
      const env = JSON.parse(raw)
      if (env && env.enc === 'plain') return Buffer.from(env.data, 'base64').toString('utf8')
      throw new Error('invalid backup')
    },
    redact: s => s,
    active: () => false
  })
}


const { makeRecorder } = require('./code-mode-transaction-cases.cjs')

function makeWorkspaceHandlers(workDir, mcpCalls, record) {
  const safePath = rel => {
    const abs = path.resolve(workDir, String(rel || ''))
    const r = path.relative(workDir, abs)
    if (r.startsWith('..') || path.isAbsolute(r)) {
      throw new Error('Path traversal outside workspace root: ' + rel)
    }
    return abs
  }
  return {
    list_files: async ({ path: dir = '.' } = {}) => {
      const target = safePath(dir)
      const entries = fs.readdirSync(target, { withFileTypes: true }).map(e => ({
        path: e.name,
        type: e.isDirectory() ? 'dir' : 'file'
      }))
      return { entries, truncated: false }
    },
    read_file: async ({ path: file }) => {
      const abs = safePath(file)
      return { success: true, content: fs.readFileSync(abs, 'utf8') }
    },
    write_file: async ({ path: file, content }) => {
      const abs = safePath(file)
      if (record) {
        const exists = fs.existsSync(abs)
        await record(abs, exists, exists ? fs.readFileSync(abs, 'utf8') : '', String(content ?? ''))
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, String(content ?? ''), 'utf8')
      return { success: true }
    },
    edit_file: async ({ path: file, old_text, new_text, replace_all }) => {
      const abs = safePath(file)
      const cur = fs.readFileSync(abs, 'utf8')
      if (!cur.includes(old_text)) {
        return { success: false, error: 'old_text not found' }
      }
      const next = replace_all ? cur.split(old_text).join(new_text) : cur.replace(old_text, new_text)
      if (record) await record(abs, true, cur, next)
      fs.writeFileSync(abs, next, 'utf8')
      return { success: true }
    },
    mcp_call: async ({ name, arguments: args }) => {
      mcpCalls.push({ name, args })
      return { success: true, result: { echoed: name, args: args || {} } }
    }
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-codemode-rw-'))
  const workDir = path.join(tmpRoot, 'ws')
  const undoDir = path.join(tmpRoot, 'undo')
  fs.mkdirSync(workDir, { recursive: true })
  fs.mkdirSync(undoDir, { recursive: true })

  try {
    await asyncCheck('CODE_MODE_TOOL_SCHEMA advertises local file edits only and readOnly schema omits edits', async () => {
      assert.match(CODE_MODE_TOOL_SCHEMA.function.description, /edit_file/)
      assert.match(CODE_MODE_TOOL_SCHEMA.function.description, /write_file/)
      assert.doesNotMatch(CODE_MODE_TOOL_SCHEMA.function.description, /mcp_call/)
      assert.equal(typeof getCodeModeToolSchema, 'function')
      const roSchema = getCodeModeToolSchema({ readOnly: true })
      assert.equal(roSchema.function.description.includes('edit_file'), false)
      assert.equal(roSchema.function.description.includes('write_file'), false)
      assert.equal(roSchema.function.description.includes('mcp_call'), false)
    })

    await asyncCheck('Batch write_file + edit_file + mcp_call succeeds, returns auditLog, leaves files modified', async () => {
      fs.writeFileSync(path.join(workDir, 'a.txt'), 'hello world\n', 'utf8')
      const mcpCalls = []
      const reqId = 'req_' + crypto.randomBytes(4).toString('hex')
      const handlers = makeWorkspaceHandlers(workDir, mcpCalls, makeRecorder(undoDir, reqId))
      const reviewSections = makeReviewSections(workDir, undoDir)

      const res = await runCodeModeScript({
        script: `
          await tools.write_file({ path: 'b.txt', content: 'created by code mode\\n' });
          await tools.edit_file({ path: 'a.txt', old_text: 'world', new_text: 'onlyone' });
          const mcpRes = await tools.mcp_call({ name: 'mcp_demo_ping', arguments: { x: 42 } });
          return { mcpRes };
        `,
        workspaceRoots: [workDir],
        handlers,
        reviewSections,
        requestId: reqId
      })

      assert.equal(res.success, true, `Expected success, got error: ${res.error}`)
      assert.equal(res.rolledBack, false)
      assert.equal(res.toolCallsCount, 3)
      assert.ok(Array.isArray(res.auditLog), 'auditLog must be an array')
      assert.equal(res.auditLog.length, 3)
      assert.deepEqual(res.auditLog.map(e => e.tool), ['write_file', 'edit_file', 'mcp_call'])
      for (const entry of res.auditLog) {
        assert.equal(entry.ok, true)
        assert.equal(typeof entry.durationMs, 'number')
        assert.equal(typeof entry.argsSummary, 'string')
      }
      assert.equal(fs.readFileSync(path.join(workDir, 'a.txt'), 'utf8'), 'hello onlyone\n')
      assert.equal(fs.readFileSync(path.join(workDir, 'b.txt'), 'utf8'), 'created by code mode\n')
      assert.equal(mcpCalls.length, 1)
      assert.equal(mcpCalls[0].name, 'mcp_demo_ping')
    })

    await asyncCheck('Script error restores its tracked edits but not unrelated workspace changes', async () => {
      fs.writeFileSync(path.join(workDir, 'orig.txt'), 'initial content\n', 'utf8')
      const newFile = path.join(workDir, 'mid_created.txt')
      if (fs.existsSync(newFile)) fs.unlinkSync(newFile)

      const reqId = 'req_' + crypto.randomBytes(4).toString('hex')
      const handlers = makeWorkspaceHandlers(workDir, [], makeRecorder(undoDir, reqId))
      const reviewSections = makeReviewSections(workDir, undoDir)
      const other = path.join(workDir, 'other-editor.txt')
      handlers.read_file = async () => {
        fs.writeFileSync(other, 'independent user edit')
        return { success: true }
      }

      const res = await runCodeModeScript({
        script: `
          await tools.write_file({ path: 'mid_created.txt', content: 'should be removed\\n' });
          await tools.edit_file({ path: 'orig.txt', old_text: 'initial', new_text: 'mutated' });
          await tools.read_file({ path: 'fixture' });
          throw new Error('fail mid batch');
        `,
        workspaceRoots: [workDir],
        handlers,
        reviewSections,
        requestId: reqId
      })

      assert.equal(res.success, false)
      assert.match(res.error || '', /fail mid batch/)
      assert.equal(res.rolledBack, true, 'rolledBack must be true after mid-batch error')
      assert.ok(Array.isArray(res.auditLog) && res.auditLog.length === 3)
      assert.equal(fs.readFileSync(other, 'utf8'), 'independent user edit')
      assert.equal(fs.readFileSync(path.join(workDir, 'orig.txt'), 'utf8'), 'initial content\n')
      assert.equal(fs.existsSync(newFile), false, 'created file must be removed on rollback')
    })

    await asyncCheck('Production edit journal preserves newer content on conflict and refuses lossy backups', async () => {
      const reqId = 'trial_conflict'
      const file = path.join(workDir, 'shared.txt')
      fs.writeFileSync(file, 'before')
      const reviewSections = makeReviewSections(workDir, undoDir)
      const handlers = makeWorkspaceHandlers(workDir, [], makeRecorder(undoDir, reqId))
      handlers.read_file = async () => { fs.writeFileSync(file, 'from another editor'); return { success: true } }
      const result = await runCodeModeScript({ workspaceRoots:[workDir], requestId:reqId, handlers, reviewSections,
        script:"await tools.write_file({path:'shared.txt',content:'from this batch'}); await tools.read_file({}); throw Error('failed')" })
      assert.equal(result.success,false)
      assert.equal(result.rolledBack,false)
      assert.ok(result.rollbackDetails.conflicts.length)
      assert.equal(fs.readFileSync(file,'utf8'),'from another editor')

      const bytes = Buffer.from([255, 254, 0, 4])
      fs.writeFileSync(file, bytes)
      const refused = await runCodeModeScript({ workspaceRoots:[workDir], requestId:reqId, handlers, reviewSections,
        script:"await tools.write_file({path:'shared.txt',content:'new text'})" })
      assert.equal(refused.success,false)
      assert.deepEqual(fs.readFileSync(file),bytes)
    })

    await asyncCheck('Batch lifecycle regressions', require('./code-mode-transaction-cases.cjs'))

    await asyncCheck('Timeout mid-batch rolls back edits via transaction hook', async () => {
      let begun = false
      let committed = false
      let rolledBackHook = false
      const handlers = makeWorkspaceHandlers(workDir, [])

      const res = await runCodeModeScript({
        script: `
          await tools.write_file({ path: 'timeout_file.txt', content: 'temp' });
          while (true) {}
        `,
        workspaceRoots: [workDir],
        handlers,
        timeoutMs: 800,
        transaction: {
          begin: async () => { begun = true },
          commit: async () => { committed = true },
          rollback: async () => {
            rolledBackHook = true
            try { fs.unlinkSync(path.join(workDir, 'timeout_file.txt')) } catch {}
            return true
          }
        }
      })

      assert.equal(res.success, false)
      assert.equal(begun, true)
      assert.equal(committed, false)
      assert.equal(rolledBackHook, true)
      assert.equal(res.rolledBack, true)
      assert.equal(fs.existsSync(path.join(workDir, 'timeout_file.txt')), false)
    })

    await asyncCheck('RW sandbox still blocks path traversal, direct fs.writeFileSync, child_process, and fetch', async () => {
      const outsidePath = path.join(tmpRoot, 'outside_secret.txt')
      fs.writeFileSync(outsidePath, 'TOP_SECRET', 'utf8')
      const handlers = makeWorkspaceHandlers(workDir, [])

      const travRes = await runCodeModeScript({
        script: `const f = require('node:fs'); return f.readFileSync('../outside_secret.txt', 'utf8');`,
        workspaceRoots: [workDir],
        handlers
      })
      assert.equal(travRes.success, false)

      const fsWriteRes = await runCodeModeScript({
        script: `const f = require('node:fs'); f.writeFileSync('direct.txt', 'bypass');`,
        workspaceRoots: [workDir],
        handlers
      })
      assert.equal(fsWriteRes.success, false)
      assert.equal(fs.existsSync(path.join(workDir, 'direct.txt')), false)

      const cpRes = await runCodeModeScript({
        script: `const cp = require('node:child_process'); cp.execSync('echo 1');`,
        workspaceRoots: [workDir],
        handlers
      })
      assert.equal(cpRes.success, false)

      const fetchRes = await runCodeModeScript({
        script: `if (typeof fetch !== 'function') throw new Error('fetch disabled'); await fetch('https://example.com');`,
        workspaceRoots: [workDir],
        handlers
      })
      assert.equal(fetchRes.success, false)
    })

    await asyncCheck('readOnly: true blocks write_file, edit_file, and mcp_call', async () => {
      fs.writeFileSync(path.join(workDir, 'ro.txt'), 'keep me\n', 'utf8')
      const mcpCalls = []
      const handlers = makeWorkspaceHandlers(workDir, mcpCalls)

      for (const call of [
        `await tools.write_file({ path: 'ro_new.txt', content: 'x' })`,
        `await tools.edit_file({ path: 'ro.txt', old_text: 'keep', new_text: 'drop' })`,
        `await tools.mcp_call({ name: 'mcp_demo_ping', arguments: {} })`
      ]) {
        const res = await runCodeModeScript({
          script: call,
          workspaceRoots: [workDir],
          handlers,
          readOnly: true
        })
        assert.equal(res.success, false, `Expected readOnly to block: ${call}`)
        assert.ok(Array.isArray(res.auditLog) && res.auditLog.length === 1)
        assert.equal(res.auditLog[0].ok, false)
      }

      assert.equal(fs.readFileSync(path.join(workDir, 'ro.txt'), 'utf8'), 'keep me\n')
      assert.equal(fs.existsSync(path.join(workDir, 'ro_new.txt')), false)
      assert.equal(mcpCalls.length, 0)
    })

    await asyncCheck('main.js gives Code Mode the current executor, bounded local tools, and its review journal', async () => {
      const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
      const start = mainSrc.indexOf("    if (name === 'code_mode_exec') {")
      const end = mainSrc.indexOf('    // Dynamic Skill Creation & Management by Model', start)
      assert.ok(start >= 0 && end > start, 'production Code Mode branch must exist')
      const { createExecutionToolPolicy, scopedCodeMode } = require('../src/main/agent-tool-policy.cjs')
      const boundary = []
      const invoked = []
      const runs = []
      const journal = {}
      const topSignal = new AbortController().signal
      const dispatch = new Function('scopedCodeMode', 'assignmentFileCheck', 'executeToolInner', 'workspaceRoots',
        'reviewSectionsService', 'runCodeModeScript',
        'return async function (name,args,requestId,design,signal,executionPolicy) { const event = {};\n' +
        mainSrc.slice(start, end) + '\n}')
      (scopedCodeMode, (tool, args, assignment) => {
        boundary.push({ tool, path: args.path, files: assignment.assignedFiles })
        return { ok: assignment.assignedFiles.includes(args.path) }
      }, (_event, tool, args, _requestId, _design, signal, scope) => {
        invoked.push({ tool, args, signal, scope })
        return { success: true }
      }, () => ['/fixture/workspace'], options => {
        assert.deepEqual(options, { allowWhileActive: true })
        return journal
      }, async options => {
        runs.push(options)
        return { success: true }
      })

      const run = scope => dispatch('code_mode_exec', { script: 'return 1' }, 'request', null, topSignal, scope)
      assert.equal((await run(null)).code, 'execution_scope_unavailable')
      assert.equal(runs.length, 0)
      const scope = createExecutionToolPolicy({ permission: 'ask', assignedFiles: ['notes.txt'] })
      scope.setTools(['code_mode_exec', 'edit_file', 'write_file', 'mcp_sample'])
      assert.equal((await run(scope)).success, true)
      assert.equal(runs.length, 1)
      const { handlers, reviewSections, requestId, readOnly, workspaceRoots } = runs[0]
      assert.equal(reviewSections, journal)
      assert.equal(requestId, 'request')
      assert.equal(readOnly, false)
      assert.deepEqual(workspaceRoots, ['/fixture/workspace'])
      assert.equal(typeof handlers.write_file, 'function')
      assert.equal(typeof handlers.edit_file, 'function')
      assert.equal(handlers.mcp_call, undefined, 'nested effects require the direct, confirmed path')
      assert.equal(handlers.write_file({ path: 'other.txt' }).code, 'assignment_boundary')
      assert.equal(invoked.length, 0)
      assert.equal(handlers.edit_file({ path: 'notes.txt', old_text: 'old', new_text: 'new' }).success, true)
      assert.deepEqual(boundary.map(action => action.files), [['notes.txt'], ['notes.txt']])
      assert.deepEqual(invoked.map(action => [action.tool, action.args.old_str, action.args.new_str]), [['edit_file', 'old', 'new']])
      assert.equal(invoked[0].scope, scope)
      assert.equal(invoked[0].signal, topSignal)
      scope.close()
      assert.equal(handlers.edit_file({ path: 'notes.txt' }).code, 'execution_scope_unavailable')
      assert.equal(invoked.length, 1)
      assert.ok(
        /clockNote\(new Date\(\),\s*new Date\(\)\.getTimezoneOffset\(\),\s*resourceInfo\)/.test(mainSrc) ||
        /formatResourceSignal\(/.test(mainSrc),
        'main.js must wire resourceInfo via clockNote or formatResourceSignal'
      )
    })
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }

  console.log(`\nTotal: ${total}, Failed: ${failed}`)
  if (failed > 0) process.exit(1)
}

main()

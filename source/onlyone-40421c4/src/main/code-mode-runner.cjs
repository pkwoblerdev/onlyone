'use strict'

// Local read-only Code Mode runner.
// Executes an agent-authored async JS snippet in an isolated Node process
// (`ELECTRON_RUN_AS_NODE=1` + `--permission` when supported + `tool-sandbox.cjs`),
// exposing host read-only tools via `await tools.<name>(args)` over
// newline-delimited JSON-RPC on stdin/stdout, while returning only the
// script's final `console.log` / return value (capped at `maxOutputChars`).

const path = require('node:path')
const Module = require('node:module')
const { randomUUID } = require('node:crypto')
const { withCodeModeEdit } = require('./code-mode-edits.cjs')
const realFs = require('node:fs')
const { spawn } = require('node:child_process')
const sandbox = require('./tool-sandbox.cjs')

const DEFAULT_TIMEOUT_MS = 15000
const DEFAULT_MAX_OUTPUT_CHARS = 24000
const FRAME_PREFIX = '\x1e'

const READ_ONLY_DESCRIPTION =
  'Execute a read-only JavaScript snippet in an isolated sandbox to batch-read/filter files in 1 step. ' +
  'Available async tools: ' +
  'tools.list_files({ path?: "." }) -> { entries: [{ path, type }], truncated }; ' +
  'tools.read_file({ path: string, start_line?: number, end_line?: number }) -> { success, content }; ' +
  'tools.search_files({ query?: string, path?: ".", glob?: string, regex?: boolean }) -> { matches }; ' +
  'tools.find_symbol({ name?: string, kind?: string, limit?: number }) -> { matches } | { map }. ' +
  'Filter in JS and return or console.log only the compact summary.'

const READ_WRITE_DESCRIPTION =
  'Execute a JavaScript snippet in an isolated sandbox to batch-read, edit or write files in 1 step; on failure, rollback attempts to restore only this batch’s local edits. Conflicts are reported. External integrations require a separate direct call. ' +
  'Available async tools: ' +
  'tools.list_files({ path?: "." }) -> { entries: [{ path, type }], truncated }; ' +
  'tools.read_file({ path: string, start_line?: number, end_line?: number }) -> { success, content }; ' +
  'tools.search_files({ query?: string, path?: ".", glob?: string, regex?: boolean }) -> { matches }; ' +
  'tools.find_symbol({ name?: string, kind?: string, limit?: number }) -> { matches } | { map }; ' +
  'tools.edit_file({ path: string, old_str: string, new_str: string, replace_all?: boolean }) -> { success } (old_text, new_text accepted as aliases); ' +
  'tools.write_file({ path: string, content: string }) -> { success }; ' +
  'Filter/process in JS and return or console.log only the compact summary.'

function getCodeModeToolSchema({ readOnly = false } = {}) {
  return Object.freeze({
    type: 'function',
    function: {
      name: 'code_mode_exec',
      description: readOnly ? READ_ONLY_DESCRIPTION : READ_WRITE_DESCRIPTION,
      parameters: {
        type: 'object',
        properties: {
          script: {
            type: 'string',
            description: 'Async JavaScript body to execute. Has `tools` and `console` in scope; may `return` a value.'
          },
          timeoutMs: {
            type: 'number',
            description: 'Optional execution timeout in milliseconds (default 15000).'
          }
        },
        required: ['script']
      }
    }
  })
}

const CODE_MODE_TOOL_SCHEMA = getCodeModeToolSchema({ readOnly: false })

const MUTATING_TOOLS = new Set(['edit_file', 'write_file', 'mcp_call'])

function summarizeArgs(args) {
  if (args === undefined || args === null) return ''
  if (typeof args !== 'object') return String(args).slice(0, 120)
  const out = {}
  for (const [k, v] of Object.entries(args)) {
    if (typeof v === 'string') out[k] = v.length > 80 ? v.slice(0, 80) + '…' : v
    else if (Array.isArray(v)) out[k] = `[Array(${v.length})]`
    else if (v && typeof v === 'object') out[k] = '{...}'
    else out[k] = v
  }
  try {
    return JSON.stringify(out).slice(0, 240)
  } catch {
    return '[Object]'
  }
}

function buildPermissionArgs(roots) {
  const supported = Boolean(
    process.allowedNodeEnvironmentFlags &&
    process.allowedNodeEnvironmentFlags.has('--permission')
  )
  if (!supported) return []

  const readable = Array.from(new Set([__dirname, __filename, ...roots]))
  const args = ['--permission']
  for (const dir of readable) {
    args.push(`--allow-fs-read=${dir}`)
    if (!dir.endsWith('.cjs') && !dir.endsWith('.js')) {
      args.push(`--allow-fs-read=${path.join(dir, '*')}`)
    }
  }
  return args
}

function formatReturnValue(value) {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

async function runCodeModeScript({
  script,
  workspaceRoots = [],
  handlers = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS,
  signal = null,
  readOnly = false,
  allowWrite = undefined,
  transaction = null,
  beginTransaction = null,
  reviewSections = null,
  requestId = null
} = {}) {
  if (signal && signal.aborted) {
    return { success: false, output: '', error: 'Aborted', toolCallsCount: 0, auditLog: [], rolledBack: false }
  }
  if (typeof script !== 'string' || !script.trim()) {
    return {
      success: false,
      output: '',
      error: 'Script must be a non-empty string.',
      toolCallsCount: 0,
      auditLog: [],
      rolledBack: false
    }
  }

  const canWrite = readOnly !== true && allowWrite !== false
  const roots = Array.isArray(workspaceRoots) && workspaceRoots.length
    ? workspaceRoots.filter(Boolean)
    : [process.cwd()]
  const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS
  const effectiveMaxOutput = Number.isFinite(maxOutputChars) && maxOutputChars > 0 ? maxOutputChars : DEFAULT_MAX_OUTPUT_CHARS

  const codeModeId = randomUUID()
  const abortHost = new AbortController()
  let tx = transaction
  try {
    if (tx && typeof tx.begin === 'function') await tx.begin()
    else if (!tx && typeof beginTransaction === 'function') tx = await beginTransaction({ roots, requestId })
  } catch (error) {
    return { success: false, output: '', error: String(error.message || error), toolCallsCount: 0, auditLog: [], rolledBack: false }
  }
  const usesJournal = !tx && typeof reviewSections?.rollbackCodeModeEdits === 'function' && /^[a-zA-Z0-9_-]{1,64}$/.test(requestId || '')
  const canJournal = usesJournal || typeof tx?.rollback === 'function'

  const boundaryToken = Buffer.from(JSON.stringify(roots), 'utf8').toString('base64')
  const permissionArgs = buildPermissionArgs(roots)

  const child = spawn(
    process.execPath,
    [...permissionArgs, __filename, '--worker', boundaryToken],
    {
      cwd: roots[0],
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP
      }
    }
  )

  return new Promise(resolve => {
    let closing = false
    let timer
    let toolCallsCount = 0
    let localMutation = false
    let externalEffectsPossible = false
    let untrackedLocalEffect = false
    let failedTool = null
    let mutationQueue = Promise.resolve()
    const changedFiles = new Set()
    const pending = new Set()
    const auditLog = []
    let stdoutBuf = ''
    let stderrBuf = ''

    const errorText = e => String(e?.message || e || 'Tool failed').slice(0, 1000)
    const finish = async initial => {
      if (closing) return
      closing = true // Stop admitting new RPCs before doing anything asynchronous.
      let result = initial
      if (pending.size && result.success) result = { ...result, success: false, error: 'Script returned with unfinished tool calls.' }
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      if (!result.success) abortHost.abort()
      try { child.stdin.end() } catch { /* already closed */ }
      // A killed worker is not the host. A delayed fs operation or an approval
      // callback can still be running. Never start undo until it has settled.
      await Promise.allSettled([...pending])
      if (result.success && failedTool) result = { ...result, success: false, error: failedTool }

      if (result.success && typeof tx?.commit === 'function') {
        try {
          const outcome = await tx.commit()
          if (outcome === false || outcome?.ok === false) throw Error(outcome?.reason || 'Commit failed.')
        } catch (e) { result = { ...result, success: false, error: errorText(e) } }
      }
      let localRolledBack = false, rollbackError, rollbackDetails
      if (!result.success && (localMutation || typeof tx?.rollback === 'function')) {
        try {
          const outcome = usesJournal
            ? await reviewSections.rollbackCodeModeEdits({ requestId, codeModeId })
            : await tx.rollback()
          if (outcome === false || outcome?.ok === false) {
            rollbackError = outcome?.reason || 'Some edits could not be restored; inspect conflicts and failures.'
            if (outcome && typeof outcome === 'object') rollbackDetails = outcome
          } else {
            // Zero tagged entries means no recorded write, not proof of undo.
            localRolledBack = localMutation && (!usesJournal || outcome?.files > 0)
          }
        } catch (e) { rollbackError = errorText(e) }
      }
      if (untrackedLocalEffect) {
        localRolledBack = false
        rollbackError ||= 'A local handler did not journal its edit. Check the affected file.'
      }
      resolve({ ...result, toolCallsCount, auditLog, changesWorkspace: localMutation || externalEffectsPossible, changedFiles: [...changedFiles],
        rolledBack: localRolledBack && !externalEffectsPossible, localRolledBack, externalEffectsPossible,
        ...(rollbackError ? { rollbackError } : {}), ...(rollbackDetails ? { rollbackDetails } : {}) })
    }

    const stop = reason => {
      try { child.kill('SIGKILL') } catch { /* already closed */ }
      void finish({ success: false, output: '', error: reason })
    }
    const onAbort = () => stop('Aborted')
    timer = setTimeout(() => stop(`Script timed out after ${effectiveTimeout}ms`), effectiveTimeout)
    child.stdin.on('error', () => { /* worker closed the pipe */ })

    const sendToWorker = payload => {
      if (closing || child.killed || !child.stdin.writable) return
      try {
        child.stdin.write(JSON.stringify(payload) + '\n')
      } catch { /* best-effort cleanup */ }
    }

    const handleWorkerMessage = msg => {
      if (closing || !msg || typeof msg !== 'object') return
      if (msg.method === 'callTool' && msg.id !== undefined) {
        toolCallsCount++
        const startedAt = Date.now()
        const name = msg.params?.name
        const args = msg.params?.args
        const entry = { tool: String(name), argsSummary: summarizeArgs(args) }
        const local = name === 'edit_file' || name === 'write_file'
        const mutating = MUTATING_TOOLS.has(name)
        const execute = async () => {
          try {
            if (closing || (mutating && failedTool)) throw Error('Batch stopped; call was not executed.')
            if (!canWrite && mutating) throw Error(`Read-only mode: tool "${name}" is disabled.`)
            const fn = handlers && Object.hasOwn(handlers, name) ? handlers[name] : null
            if (typeof fn !== 'function') throw Error(`Unknown tool: ${String(name)}`)
            if (local && !canJournal) throw Error('A rollback journal is required for Code Mode writes.')
            if (local) {
              localMutation = true
              if (typeof args?.path === 'string') changedFiles.add(args.path)
            }
            if (name === 'mcp_call') externalEffectsPossible = true
            const invoke = () => fn(args, { signal: abortHost.signal })
            const receipt = { id: codeModeId, prepared: false }
            const value = await (local && usesJournal ? withCodeModeEdit(receipt, invoke) : invoke())
            if (value?.success === false || value?.ok === false || value?.error) throw Error(errorText(value.error || value.message || 'Tool failed'))
            if (local && usesJournal && !receipt.prepared) {
              untrackedLocalEffect = true
              throw Error('A local handler reported success without a journaled preimage.')
            }
            auditLog.push({ ...entry, ok: true, durationMs: Date.now() - startedAt })
            sendToWorker({ jsonrpc: '2.0', id: msg.id, result: value })
          } catch (e) {
            const error = errorText(e)
            if (!failedTool) failedTool = `${entry.tool}: ${error}`
            auditLog.push({ ...entry, ok: false, error, durationMs: Date.now() - startedAt })
            sendToWorker({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: error } })
          }
        }
        // Parallel scripts may issue overlapping writes; keep preimages and
        // journal order deterministic without serialising ordinary reads.
        const call = (mutating ? mutationQueue : Promise.resolve()).then(execute)
        if (mutating) mutationQueue = call
        pending.add(call)
        call.then(() => pending.delete(call), () => pending.delete(call))
        return
      }
      if (msg.method === 'done') {
        const params = msg.params || {}
        void finish({ success: Boolean(params.success), output: typeof params.output === 'string' ? params.output.slice(0, effectiveMaxOutput) : '',
          ...(params.error ? { error: String(params.error) } : {}) })
      }
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdoutBuf += chunk
      let idx
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).replace(/\r$/, '')
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (!line.startsWith(FRAME_PREFIX)) continue
        try {
          const parsed = JSON.parse(line.slice(FRAME_PREFIX.length))
          handleWorkerMessage(parsed)
        } catch { /* best-effort cleanup */ }
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      if (stderrBuf.length < 4000) stderrBuf += chunk
    })

    child.on('error', err => {
      finish({
        success: false,
        output: '',
        error: err && err.message ? err.message : String(err),
        toolCallsCount
      })
    })

    // close follows the final stdout data; exit can arrive before it.
    child.on('close', (code, osSignal) => {
      if (!closing) void finish({ success: false, output: '', error: stderrBuf.trim() ||
        `Worker exited unexpectedly (code=${code}, signal=${osSignal})` })
    })

    if (signal) {
      if (signal.aborted) { onAbort(); return }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    sendToWorker({
      type: 'init',
      script,
      maxOutputChars: effectiveMaxOutput
    })
  })
}

// --- Worker Process ---

function readWorkerRoots() {
  const token = process.argv[3]
  if (!token) throw new Error('Missing boundary token')
  const parsed = JSON.parse(Buffer.from(String(token), 'base64').toString('utf8'))
  if (!Array.isArray(parsed) || !parsed.length) throw new Error('Empty boundary roots')
  return parsed
}

function installWorkerSandbox(roots) {
  const jail = sandbox.create({
    roots,
    fs: realFs,
    cwd: roots[0],
    onDeny: () => {}
  })
  sandbox.guardProcess({ jail, onDeny: () => {} })

  const strReplace = Function.prototype.call.bind(String.prototype.replace)
  const strSplit = Function.prototype.call.bind(String.prototype.split)

  const originalLoad = Module._load
  Module._load = function guardedLoad(request, parent, isMain) {
    const name = String(request || '')
    const bare = strReplace(name, /^node:/, '')
    if (jail.blocked(name)) {
      const err = new Error(`Blocked module "${bare}": network, child_process, and external storage are disabled.`)
      err.code = 'ERR_ACCESS_DENIED'
      throw err
    }
    const jailed = jail.for(name)
    if (jailed) return jailed
    return originalLoad.apply(this, arguments)
  }

  if (typeof Module.registerHooks === 'function') {
    try {
      Object.defineProperty(globalThis, '__onlyoneCodeModeJail', {
        value: jail,
        writable: false,
        configurable: false,
        enumerable: false
      })
    } catch { /* already defined */ }
    Module.registerHooks({
      resolve(specifier, context, nextResolve) {
        const bare = strSplit(strReplace(String(specifier || ''), /^node:/, ''), /[?#]/)[0]
        if (jail.blocked(bare)) {
          const err = new Error(`Blocked module "${bare}": network, child_process, and external storage are disabled.`)
          err.code = 'ERR_ACCESS_DENIED'
          throw err
        }
        return nextResolve(specifier, context)
      },
      load(url, context, nextLoad) {
        const bareUrl = strSplit(String(url || ''), /[?#]/)[0]
        if (bareUrl === 'node:fs' || bareUrl === 'node:fs/promises') {
          const target = jail.for(bareUrl)
          if (target) {
            const keys = Object.keys(target).filter(k => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k) && k !== 'default')
            const lines = [
              `const m = globalThis.__onlyoneCodeModeJail.for(${JSON.stringify(bareUrl)});`,
              'export default m;',
              ...keys.map(k => `export const ${k} = m[${JSON.stringify(k)}];`)
            ]
            return { format: 'module', source: lines.join('\n'), shortCircuit: true }
          }
        }
        return nextLoad(url, context)
      }
    })
  }

  for (const name of ['fetch', 'WebSocket', 'EventSource']) {
    try { delete globalThis[name] } catch { /* best-effort cleanup */ }
  }
}

function runWorker() {
  const realWrite = process.stdout.write.bind(process.stdout)
  let capturedLogs = ''
  let maxOutputChars = DEFAULT_MAX_OUTPUT_CHARS

  const appendLog = chunk => {
    const text = typeof chunk === 'string'
      ? chunk
      : (chunk && typeof chunk.toString === 'function' ? chunk.toString('utf8') : String(chunk))
    if (capturedLogs.length < maxOutputChars) {
      capturedLogs = (capturedLogs + text).slice(0, maxOutputChars)
    }
    return true
  }

  process.stdout.write = appendLog
  process.stderr.write = appendLog

  const sendFrame = payload => {
    realWrite(FRAME_PREFIX + JSON.stringify(payload) + '\n')
  }

  try {
    const roots = readWorkerRoots()
    const denyWrite = fnName => () => {
      const err = new Error(`Read-only sandbox: fs.${fnName} is disabled`)
      err.code = 'ERR_ACCESS_DENIED'
      throw err
    }
    const mutatingFsMethods = [
      'writeFile', 'writeFileSync',
      'appendFile', 'appendFileSync',
      'rm', 'rmSync',
      'rmdir', 'rmdirSync',
      'unlink', 'unlinkSync',
      'mkdir', 'mkdirSync',
      'mkdtemp', 'mkdtempSync',
      'rename', 'renameSync',
      'copyFile', 'copyFileSync',
      'cp', 'cpSync',
      'symlink', 'symlinkSync',
      'link', 'linkSync',
      'open', 'openSync',
      'createWriteStream',
      'truncate', 'truncateSync',
      'chmod', 'chmodSync',
      'chown', 'chownSync',
      'utimes', 'utimesSync',
      'lutimes', 'lutimesSync',
      'write', 'writeSync',
      'writev', 'writevSync'
    ]
    for (const fnName of mutatingFsMethods) {
      try { realFs[fnName] = denyWrite(fnName) } catch { /* best-effort cleanup */ }
    }
    if (realFs.promises) {
      const mutatingPromiseMethods = [
        'writeFile', 'appendFile', 'rm', 'rmdir', 'unlink', 'mkdir', 'mkdtemp',
        'rename', 'copyFile', 'cp', 'symlink', 'link', 'open', 'truncate',
        'chmod', 'chown', 'utimes', 'lutimes'
      ]
      for (const fnName of mutatingPromiseMethods) {
        try {
          realFs.promises[fnName] = async () => {
            const err = new Error(`Read-only sandbox: fs.promises.${fnName} is disabled`)
            err.code = 'ERR_ACCESS_DENIED'
            throw err
          }
        } catch { /* best-effort cleanup */ }
      }
    }
    installWorkerSandbox(roots)
  } catch (err) {
    sendFrame({
      jsonrpc: '2.0',
      method: 'done',
      params: { success: false, output: '', error: err && err.message ? err.message : String(err) }
    })
    process.exit(1)
    return
  }

  const sandboxedRequire = Module.createRequire(__filename)
  const pendingRpc = new Map()
  let nextId = 1

  const callTool = (name, args) => new Promise((resolve, reject) => {
    const id = nextId++
    pendingRpc.set(id, { resolve, reject })
    sendFrame({
      jsonrpc: '2.0',
      id,
      method: 'callTool',
      params: { name, args }
    })
  })

  const tools = new Proxy(Object.create(null), {
    get(_, prop) {
      if (typeof prop !== 'string') return undefined
      return args => callTool(prop, args)
    }
  })

  const executeScript = async initMsg => {
    if (Number.isFinite(initMsg.maxOutputChars) && initMsg.maxOutputChars > 0) {
      maxOutputChars = initMsg.maxOutputChars
    }
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
      const fn = new AsyncFunction('tools', 'require', 'console', initMsg.script)
      const ret = await fn(tools, sandboxedRequire, globalThis.console)
      const formattedRet = formatReturnValue(ret)
      let combined = capturedLogs
      if (formattedRet) {
        combined = combined
          ? (combined.endsWith('\n') ? combined + formattedRet : combined + '\n' + formattedRet)
          : formattedRet
      }
      sendFrame({
        jsonrpc: '2.0',
        method: 'done',
        params: {
          success: true,
          output: combined.slice(0, maxOutputChars)
        }
      })
      process.exit(0)
    } catch (err) {
      sendFrame({
        jsonrpc: '2.0',
        method: 'done',
        params: {
          success: false,
          output: capturedLogs.slice(0, maxOutputChars),
          error: err && err.message ? err.message : String(err)
        }
      })
      process.exit(0)
    }
  }

  let stdinBuf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => {
    stdinBuf += chunk
    let idx
    while ((idx = stdinBuf.indexOf('\n')) !== -1) {
      const line = stdinBuf.slice(0, idx).replace(/\r$/, '')
      stdinBuf = stdinBuf.slice(idx + 1)
      if (!line) continue
      let msg
      try { msg = JSON.parse(line) } catch { continue }

      if (msg.type === 'init') {
        executeScript(msg)
        continue
      }

      if (msg.id !== undefined && pendingRpc.has(msg.id)) {
        const { resolve, reject } = pendingRpc.get(msg.id)
        pendingRpc.delete(msg.id)
        if (msg.error) {
          reject(new Error(msg.error.message || 'Tool call failed'))
        } else {
          resolve(msg.result)
        }
      }
    }
  })
}

if (require.main === module && process.argv[2] === '--worker') {
  runWorker()
}

module.exports = {
  CODE_MODE_TOOL_SCHEMA,
  getCodeModeToolSchema,
  runCodeModeScript
}

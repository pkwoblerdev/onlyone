'use strict'

// The handle is a bounded, in-memory view with an absolute cursor. It remains
// readable if disk is full, and a poll never reads or allocates the whole file.
// The optional diagnostic artifact is written out of the main process's hot
// path and has its own queue and rotation limits.
const { promises: fs } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomBytes } = require('node:crypto')
const { redactSecrets } = require('./run-checkpoints')
const { stripAnsiAndSpinners } = require('./command-output-filter.cjs')

const HISTORY_CHARS = 160 * 1024
const PAGE_CHARS = 24000
const BLOCK_CHARS = 8 * 1024
const LINE_CHARS = BLOCK_CHARS
const DISK_SEGMENT_BYTES = 256 * 1024
const DISK_QUEUE_CHARS = 256 * 1024
const MAX_COMMAND_LOGS = 24
const RETENTION_MS = 24 * 60 * 60 * 1000
const ARTIFACT_DIR = 'background-v1'
const ARTIFACT_NAME = /^onlyone-bg-(cmd-([a-z0-9]+)-[0-9a-f]{16})(?:-previous)?\.log$/

const betweenSurrogates = (text, at) => at > 0 && at < text.length &&
  text.charCodeAt(at - 1) >= 0xd800 && text.charCodeAt(at - 1) <= 0xdbff &&
  text.charCodeAt(at) >= 0xdc00 && text.charCodeAt(at) <= 0xdfff

function createHistory () {
  const blocks = []
  let totalChars = 0
  const earliest = () => blocks[0]?.start ?? totalChars

  function slice (start, end) {
    const pieces = []
    for (const block of blocks) {
      if (block.start >= end) break
      const from = Math.max(0, start - block.start)
      if (from < block.text.length) pieces.push(block.text.slice(from, end - block.start))
    }
    return pieces.join('')
  }

  return {
    append (text) {
      let at = 0
      while (at < text.length) {
        let block = blocks.at(-1)
        if (!block || block.text.length >= BLOCK_CHARS - 1) {
          block = { start: totalChars, text: '' }
          blocks.push(block)
        }
        let end = Math.min(text.length, at + BLOCK_CHARS - block.text.length)
        if (betweenSurrogates(text, end)) end--
        block.text += text.slice(at, end)
        totalChars += end - at
        at = end
      }
      while (totalChars - earliest() > HISTORY_CHARS) blocks.shift()
    },
    copyTo (append) {
      if (earliest() > 0) append('[onlyone: older output discarded]\n')
      for (const block of blocks) append(block.text)
    },
    read ({ offset, tailLines, maxChars } = {}) {
      const first = earliest()
      const seek = Number.isSafeInteger(offset) && offset >= 0
      const requested = seek ? offset : 0
      const tail = Number.isSafeInteger(tailLines) && tailLines > 0
      const cap = Number.isSafeInteger(maxChars) && maxChars > 0 ? Math.min(PAGE_CHARS, maxChars) : PAGE_CHARS
      const base = Math.min(totalChars, Math.max(first, requested))
      const middle = at => betweenSurrogates(slice(at - 1, at + 1), 1)
      const fromTail = !seek || tail
      let start = fromTail ? Math.max(base, totalChars - cap) : base
      // The smallest page can still return one complete Unicode symbol.
      if (middle(start)) start += fromTail && cap === 1 && start > base ? -1 : 1
      let end = fromTail ? totalChars : Math.min(totalChars, start + cap)
      if (middle(end)) end += end === start + 1 ? 1 : -1
      let text = slice(start, end)
      if (tail) {
        let at = text.length - (text.endsWith('\n') ? 1 : 0)
        for (let count = 0; count < tailLines && at > 0; count++) at = text.lastIndexOf('\n', at - 1)
        if (at >= 0 && text[at] === '\n') {
          text = text.slice(at + 1)
          start += at + 1
        }
      }
      return {
        text, totalChars, earliestOffset: first, offset: start, nextOffset: end,
        more: end < totalChars, truncated: start > requested || end < totalChars,
        rotated: first > 0
      }
    }
  }
}

const SECRET_ENV = /(?:^|_)(?:PASSWORD|PASSWD|PWD|PASS|TOKEN|SECRET|API_KEY|PRIVATE_KEY|ACCESS_KEY(?:_ID)?|CREDENTIALS?|AUTHORIZATION|COOKIE|PAT|DATABASE_URL|CONNECTION_STRING)$/i
const EXPLICIT_SECRET = /^([ \t]*(?:(?:export|set)[ \t]+)?["']?(?:[a-z0-9]+[_-])*(?:password|passwd|pwd|token|key|secret|authorization|cookie|credentials?|apikey)["']?[ \t]*[:=][ \t]*).+$/i
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/
const PEM_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/

function createRedactor (env) {
  // Child-local known values, never serialized. Do not retain arbitrary
  // environment values or promise to identify unlabelled secrets from files.
  const secrets = [...new Set(Object.entries(env || {})
    .filter(([name, value]) => SECRET_ENV.test(name) && typeof value === 'string' &&
      value.length >= 4 && value.length <= LINE_CHARS && !/[\r\n]/.test(value))
    .map(([, value]) => value))].sort((a, b) => b.length - a.length).slice(0, 64)
  const mask = value => {
    let line = value
    for (const secret of secrets) line = line.replaceAll(secret, '***')
    return redactSecrets(line.replace(EXPLICIT_SECRET, '$1***'))
  }
  return {
    clean: value => mask(stripAnsiAndSpinners(value)),
    stream () {
      let pending = ''
      let oversized = false
      let inPem = false
      const emitLine = (emit, newline) => {
        const plain = stripAnsiAndSpinners(pending.replace(/\r$/, ''))
        if (inPem) {
          if (PEM_END.test(plain)) inPem = false
        } else if (PEM_BEGIN.test(plain)) {
          inPem = !PEM_END.test(plain)
          emit('[redacted private key]' + newline)
        } else if (oversized) {
          emit('[onlyone: oversized log line omitted]' + newline)
        } else {
          emit(mask(plain) + newline)
        }
        pending = ''
        oversized = false
      }
      return {
        push (text, emit) {
          let start = 0
          while (start < text.length) {
            const nl = text.indexOf('\n', start)
            const end = nl === -1 ? text.length : nl
            if (!oversized) {
              const room = LINE_CHARS - pending.length
              pending += text.slice(start, Math.min(end, start + room))
              oversized = end - start > room
            }
            if (nl === -1) return
            emitLine(emit, '\n')
            start = end + 1
          }
        },
        end (emit) { if (pending || oversized) emitLine(emit, '') }
      }
    }
  }
}

const pinned = new Set()
let admissions = Promise.resolve()

function newHandle (time = Date.now()) {
  return 'cmd-' + time.toString(36) + '-' + randomBytes(8).toString('hex')
}

const ADMISSION_WARNING = 'Не удалось открыть ограниченный фоновый журнал: команда продолжила работу на переднем плане.'
const STORAGE_WARNING = 'Запись фонового журнала на диск прервалась. Через handle доступен ограниченный вывод из памяти.'
const OVERLOAD_WARNING = 'Диск не успел записать часть фонового вывода. Через handle доступен ограниченный вывод из памяти.'

async function openDiskLog (root, handle) {
  const attempt = admissions.then(async () => {
    const dir = path.join(path.resolve(root || path.join(os.tmpdir(), 'onlyone-command-logs')), ARTIFACT_DIR)
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error('Background log location is not a directory')
    const groups = new Map()
    for (const file of await fs.readdir(dir, { withFileTypes: true })) {
      const hit = file.isFile() && ARTIFACT_NAME.exec(file.name)
      if (!hit) continue
      const [, id, created] = hit
      if (!groups.has(id)) groups.set(id, { time: parseInt(created, 36), files: [] })
      groups.get(id).files.push(path.join(dir, file.name))
    }
    const now = Date.now()
    const removable = [...groups].filter(([id]) => !pinned.has(id)).sort((a, b) => a[1].time - b[1].time)
    for (const [id, group] of removable) {
      if (groups.size < MAX_COMMAND_LOGS && now - group.time < RETENTION_MS) break
      for (const file of group.files) await unlink(file)
      groups.delete(id)
    }
    if (groups.size >= MAX_COMMAND_LOGS) throw new Error('Background log capacity is in use')
    const basename = path.join(dir, 'onlyone-bg-' + handle)
    const current = basename + '.log'
    const previous = basename + '-previous.log'
    const file = await fs.open(current, 'wx', 0o600)
    pinned.add(handle)
    return diskSink(handle, file, current, previous)
  })
  // Count, cleanup, and admission are serialized; failed I/O does not poison
  // the next command's admission.
  admissions = attempt.catch(() => {})
  return attempt
}

async function unlink (file) {
  try { await fs.unlink(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

function diskSink (handle, file, current, previous) {
  let artifact = current
  let size = 0
  let queue = ''
  let dropped = false
  let logWarning = ''
  let failed = false
  let busy = false
  let finishing = false
  let closed = false
  let complete
  const flushed = new Promise(done => { complete = done })
  const status = () => ({
    logPath: artifact,
    logPending: !closed && (busy || finishing || !!queue),
    logUnavailable: failed,
    ...(logWarning ? { logWarning } : {})
  })

  async function rotate () {
    await file.sync()
    await file.close()
    file = null
    await unlink(previous)
    await fs.rename(current, previous)
    artifact = previous
    file = await fs.open(current, 'wx', 0o600)
    artifact = current
    size = 0
  }

  async function write (text) {
    const bytes = Buffer.from(text, 'utf8')
    let at = 0
    while (at < bytes.length) {
      let end = Math.min(bytes.length, at + DISK_SEGMENT_BYTES - size)
      // No archive should start/end with half of a UTF-8 character.
      while (end > at && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--
      if (end === at) { await rotate(); continue }
      let pos = at
      try {
        while (pos < end) {
          const { bytesWritten } = await file.write(bytes, pos, end - pos, size + pos - at)
          if (bytesWritten <= 0) throw new Error('Incomplete background log write')
          pos += bytesWritten
        }
      } catch (error) {
        // A short write followed by an error may have left an incomplete
        // UTF-8 sequence. Keep the last confirmed prefix if possible.
        await file.truncate(size).catch(() => {})
        throw error
      }
      size += end - at
      at = end
    }
  }

  function markFailure () {
    failed = true
    logWarning = STORAGE_WARNING
  }

  async function release () {
    try { if (file && size && !failed) await file.sync() } catch { markFailure() }
    try { if (file) await file.close() } catch { markFailure() }
    file = null
    closed = true
    pinned.delete(handle)
    complete(status())
  }

  function pump () {
    if (busy || closed) return
    busy = true
    setImmediate(async () => {
      try {
        while (queue) {
          let end = Math.min(queue.length, 32 * 1024)
          if (betweenSurrogates(queue, end)) end--
          const text = queue.slice(0, end)
          queue = queue.slice(end)
          const header = dropped ? '[onlyone: disk queue dropped older output]\n' : ''
          dropped = false
          await write(header + text)
        }
        if (finishing) await release()
      } catch {
        markFailure()
        queue = ''
        await release()
      } finally {
        busy = false
      }
    })
  }

  function finish () {
    finishing = true
    pump()
    return flushed
  }

  return {
    status,
    flushed,
    append (text) {
      if (!text || closed || failed || finishing) return
      queue += text
      if (queue.length > DISK_QUEUE_CHARS) {
        let at = queue.length - DISK_QUEUE_CHARS
        if (betweenSurrogates(queue, at)) at++
        queue = queue.slice(at)
        dropped = true
        logWarning = OVERLOAD_WARNING
      }
      pump()
    },
    finish,
    async discard () { await finish(); await unlink(current).catch(() => {}) }
  }
}

module.exports = {
  createHistory, createRedactor, newHandle, openDiskLog, ADMISSION_WARNING,
  ARTIFACT_DIR, DISK_SEGMENT_BYTES, HISTORY_CHARS, PAGE_CHARS, MAX_COMMAND_LOGS, RETENTION_MS
}

'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  run: runCommand,
  getAsyncCommand,
  readAsyncCommandLog,
  stopAsyncCommand,
  killAllActiveProcesses,
  handleAsyncArgs
} = require('../src/main/command-runner')
const { createHistory, newHandle, openDiskLog, ARTIFACT_DIR, DISK_SEGMENT_BYTES,
  HISTORY_CHARS, PAGE_CHARS, MAX_COMMAND_LOGS, RETENTION_MS } = require('../src/main/background-command-log.cjs')
const receipts = []
async function run (options) {
  const result = await runCommand(options)
  if (result.async) receipts.push(result)
  return result
}

const failures = []
async function test (name, fn) {
  try {
    await fn()
    console.log('ok', name)
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
    console.error('FAIL', name, error.message)
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-async-runner-'))
const script = (name, body) => {
  const file = path.join(dir, name)
  fs.writeFileSync(file, body)
  return `"${process.execPath}" "${file}"`
}

async function main () {
  await test('быстрая команда с asyncAfterMs завершается синхронно без перехода в фон', async () => {
    const cmd = script('fast.js', 'console.log("fast-done")')
    const res = await run({ command: cmd, asyncAfterMs: 2000, timeoutMs: 10000, logDir: dir })
    assert.equal(res.ok, true)
    assert.notEqual(res.async, true)
    assert.match(res.output, /fast-done/)
  })

  await test('долгая команда переходит в фон после asyncAfterMs, пишет лог и останавливается через stopAsyncCommand', async () => {
    const cmd = script('slow.js', `
      console.log('tick-0');
      let i = 1;
      const t = setInterval(() => {
        console.log('tick-' + i++);
      }, 80);
      setTimeout(() => { clearInterval(t); process.exit(0); }, 15000);
    `)
    const res = await run({ command: cmd, asyncAfterMs: 250, timeoutMs: 20000, logDir: dir })
    assert.equal(res.ok, true)
    assert.equal(res.async, true)
    assert.ok(res.handle)
    assert.ok(res.pid)
    assert.ok(res.logPath)
    assert.equal(fs.existsSync(res.logPath), true)
    assert.ok(res.startedAt > 0)
    assert.equal(res.command, cmd)

    const info = getAsyncCommand(res.handle)
    assert.ok(info)
    assert.equal(info.handle, res.handle)
    assert.equal(info.running, true)
    assert.equal(info.logPath, res.logPath)

    let logRes = readAsyncCommandLog(res.handle)
    const deadline = Date.now() + 4000
    while (Date.now() < deadline && (!/tick-0/.test(logRes.text) || !/tick-1/.test(logRes.text))) {
      await new Promise(resolve => setTimeout(resolve, 100))
      logRes = readAsyncCommandLog(res.handle)
    }
    assert.equal(logRes.ok, true)
    assert.match(logRes.text, /tick-0/)
    assert.match(logRes.text, /tick-1/)

    const stopRes = await stopAsyncCommand(res.handle)
    assert.equal(stopRes.ok, true)
    const afterStop = getAsyncCommand(res.handle)
    assert.equal(afterStop.running, false)
    assert.equal(afterStop.killed, true)
  })

  await test('неизвестный handle корректно обрабатывается в getAsyncCommand, readAsyncCommandLog и stopAsyncCommand', async () => {
    assert.equal(getAsyncCommand('missing-handle'), null)
    const logRes = readAsyncCommandLog('missing-handle')
    assert.equal(logRes.ok, false)
    const stopRes = await stopAsyncCommand('missing-handle')
    assert.equal(stopRes.ok, false)
  })

  await test('killAllActiveProcesses очищает фоновые async-команды', async () => {
    const cmd = script('bg-kill.js', 'setTimeout(() => {}, 15000)')
    const res = await run({ command: cmd, asyncAfterMs: 150, timeoutMs: 20000, logDir: dir })
    assert.equal(res.async, true)
    killAllActiveProcesses()
    // Requesting termination is not the same as observing it.
    const end = await res.completion
    assert.equal(end.aborted, true)
    const info = getAsyncCommand(res.handle)
    assert.equal(info.running, false)
    assert.equal(info.killed, true)
  })

  await test('late failure, scope, cancellation and deadline survive promotion', async () => {
    const late = await run({ command: script('late.js', 'setTimeout(() => { console.log("late-output"); process.exit(7) }, 320)'),
      asyncAfterMs: 30, timeoutMs: 6000, logDir: dir, owner: 'chat-A' })
    assert.equal(late.async, true)
    assert.equal(getAsyncCommand(late.handle).running, true)
    assert.equal((await handleAsyncArgs({ async_handle: late.handle }, 'chat-B')).success, false)
    assert.equal((await handleAsyncArgs({ stop_handle: late.handle }, 'chat-B')).success, false)
    const end = await late.completion
    assert.equal(end.ok, false)
    assert.equal(end.exitCode, 7)
    assert.match(end.output, /late-output/)
    assert.equal(getAsyncCommand(late.handle).running, false)
    for (const kind of ['abort', 'timeout']) {
      const controller = new AbortController()
      const receipt = await run({ command: script(kind + '.js', 'setTimeout(() => {}, 8000)'),
        asyncAfterMs: 15, timeoutMs: kind === 'abort' ? 5000 : 350, logDir: dir, signal: controller.signal })
      assert.equal(receipt.async, true)
      if (kind === 'abort') controller.abort()
      const terminal = await receipt.completion
      assert.equal(terminal.ok, false)
      assert.equal(terminal.aborted, kind === 'abort')
      assert.equal(terminal.timedOut, kind === 'timeout')
      const status = getAsyncCommand(receipt.handle)
      assert.equal(status.running, false)
      assert.equal(status.timedOut, terminal.timedOut)
      assert.equal(status.aborted, terminal.aborted)
    }
  })

  await test('failure to open a log leaves the command in foreground', async () => {
    const file = path.join(dir, 'not-a-dir')
    fs.writeFileSync(file, 'fixture')
    const res = await run({ command: script('delayed.js', 'setTimeout(() => process.exit(4), 170)'),
      asyncAfterMs: 10, timeoutMs: 4000, logDir: file })
    assert.notEqual(res.async, true)
    assert.equal(res.exitCode, 4)
    assert.match(res.logWarning, /переднем плане/)
  })

  await test('bounded UTF-8 rotation, incremental reads and tail work through handleAsyncArgs', async () => {
    const logDir = path.join(dir, 'rotation')
    const cmd = script('long-log.js', [
      'const line = "строка 🙂 " + ".".repeat(1473) + "\\n";',
      'let i = 0;',
      'function tick() {',
      '  if (i++ < 95) { process.stdout.write(line.repeat(8), () => setTimeout(tick, 10)); return }',
      '  process.stdout.write("next-to-last\\nfinal-marker-рыба🙂\\n");',
      '}',
      'setTimeout(tick, 200);'
    ].join('\n'))
    const res = await run({ command: cmd, asyncAfterMs: 15, timeoutMs: 15000, logDir, owner: 'rotator' })
    assert.equal(res.async, true)
    assert.equal((await res.completion).exitCode, 0)
    const disk = await res.logFlushed
    assert.equal(disk.logUnavailable, false)
    const artifacts = fs.readdirSync(path.dirname(res.logPath))
    assert.equal(artifacts.length, 2)
    assert.ok(artifacts.some(name => name.endsWith('-previous.log')))
    for (const artifact of artifacts) {
      const file = path.join(path.dirname(res.logPath), artifact)
      assert.ok(fs.statSync(file).size <= DISK_SEGMENT_BYTES)
      assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)))
    }
    assert.match(fs.readFileSync(disk.logPath, 'utf8'), /final-marker-рыба🙂/)

    const unreadable = fs.readFileSync
    try {
      fs.readFileSync = function (file, ...args) {
        if (typeof file === 'string' && file === disk.logPath) throw new Error('test: do not read entire file to poll')
        return unreadable.call(this, file, ...args)
      }
      const poll = args => handleAsyncArgs({ async_handle: res.handle, ...args }, 'rotator')
      const tail = await poll({ max_chars: 10000000 })
      assert.equal(tail.success, true)
      assert.ok(tail.text.length <= PAGE_CHARS)
      assert.ok(tail.earliestOffset > 0 && tail.rotated && tail.truncated)
      assert.ok(tail.totalChars > 1024 * 1024)
      assert.equal(tail.nextOffset, tail.totalChars)
      assert.match(tail.text, /final-marker-рыба🙂/)
      const lastTwo = await poll({ tail_lines: 2 })
      assert.equal(lastTwo.text, 'next-to-last\nfinal-marker-рыба🙂\n')

      let page = await poll({ offset: 0, max_chars: 16001 })
      assert.equal(page.offset, tail.earliestOffset)
      assert.equal(page.more, true)
      let read = page.text
      while (page.more) {
        const cursor = page.nextOffset
        page = await poll({ offset: cursor, max_chars: 19003 })
        assert.equal(page.offset, cursor)
        assert.ok(page.nextOffset > cursor)
        assert.doesNotMatch(page.text, /^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
        read += page.text
      }
      assert.equal(read.length, tail.totalChars - tail.earliestOffset)
      assert.ok(read.length <= HISTORY_CHARS)
      assert.ok(read.endsWith(tail.text))
      assert.equal((await poll({ offset: page.nextOffset })).text, '')
    } finally { fs.readFileSync = unreadable }
  })

  await test('absolute cursors do not split surrogate pairs even for one-symbol pages', () => {
    const history = createHistory()
    history.append('a🙂鱼')
    assert.deepEqual(history.read({ offset: 1, maxChars: 1 }).text, '🙂')
    assert.equal(history.read({ offset: 1, maxChars: 1 }).nextOffset, 3)
    assert.equal(history.read({ offset: 2, maxChars: 1 }).offset, 3)
    assert.equal(history.read({ maxChars: 1 }).text, '鱼')
    history.append('🙂')
    assert.equal(history.read({ maxChars: 1 }).text, '🙂')
  })

  await test('secrets split across promotion, CRLF and final non-newline stay out of artifacts and tool output', async () => {
    const env = {}
    for (const key of ['PATH', 'Path', 'PATHEXT', 'ComSpec', 'SystemRoot', 'windir', 'TEMP', 'TMP']) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    env.FAKE_PRIVATE_KEY = 'synthetic lowercase phrase'
    const cmd = script('secret-fixtures.js', [
      'process.stdout.write("before\\r\\nAuthorization: Bea");',
      'setTimeout(() => {',
      '  process.stdout.write("rer toy-sample-0123456789\\r\\n");',
      '  process.stderr.write("PASSWORD=\\"fixture dummy multiword value\\"\\r\\n");',
      '  process.stderr.write("-----BEGIN TEST PRIVATE KEY-----\\nfixture-key-body\\n");',
      '  process.stderr.write("end of fake key\\n-----END TEST PRIVATE KEY-----\\n");',
      '  process.stdout.write(process.env.FAKE_PRIVATE_KEY + "\\n");',
      '  process.stdout.write("verylong ".repeat(2100) + "\\n");',
      '  const emoji = Buffer.from("🙂", "utf8");',
      '  process.stdout.write(Buffer.concat([Buffer.from("after-"), emoji.subarray(0, 2)]));',
      '  setTimeout(() => process.stdout.write(Buffer.concat([emoji.subarray(2), Buffer.from("-без-переноса")])), 40);',
      '}, 260);'
    ].join('\n'))
    const res = await run({ command: cmd, env, asyncAfterMs: 20, timeoutMs: 8000, logDir: path.join(dir, 'redaction') })
    assert.equal(res.async, true)
    const terminal = await res.completion
    assert.equal(terminal.exitCode, 0)
    const disk = await res.logFlushed
    assert.equal(disk.logUnavailable, false)
    const text = readAsyncCommandLog(res.handle).text
    const saved = fs.readFileSync(disk.logPath, 'utf8')
    for (const output of [res.partialOutput, terminal.output, text, saved]) {
      assert.doesNotMatch(output, /toy-sample|fixture dummy|fixture-key-body|end of fake key|synthetic lowercase|verylong/i)
    }
    for (const output of [text, saved]) {
      assert.match(output, /before\n/)
      assert.match(output, /Authorization: \*\*\*/)
      assert.match(output, /PASSWORD=\*\*\*/)
      assert.match(output, /\[redacted private key\]/)
      assert.match(output, /\[onlyone: oversized log line omitted\]/)
      assert.match(output, /after-🙂-без-переноса$/)
    }
  })

  await test('partial write followed by ENOSPC is truthful while the process finishes and the tail remains readable', async () => {
    const logDir = path.join(dir, 'write-fault')
    const open = fs.promises.open
    let writes = 0, closes = 0
    fs.promises.open = async function (file, ...args) {
      const native = await open.call(this, file, ...args)
      if (typeof file === 'string' && file.startsWith(logDir + path.sep)) {
        const write = native.write.bind(native)
        const close = native.close.bind(native)
        native.write = (bytes, offset, length, position) => {
          if (writes++ === 0) return write(bytes, offset, Math.min(1, length), position)
          return Promise.reject(Object.assign(new Error('synthetic disk is full'), { code: 'ENOSPC' }))
        }
        native.close = () => { closes++; return close() }
      }
      return native
    }
    try {
      const res = await run({ command: script('write-fault.js', 'setTimeout(() => { console.log("🙂 still-running"); process.exitCode = 4 }, 250)'),
        asyncAfterMs: 20, timeoutMs: 6000, logDir })
      assert.equal(res.async, true)
      const terminal = await res.completion
      assert.equal(terminal.ok, false)
      assert.equal(terminal.exitCode, 4)
      assert.equal((await res.logFlushed).logUnavailable, true)
      const view = await handleAsyncArgs({ async_handle: res.handle })
      assert.equal(view.success, true)
      assert.equal(view.logUnavailable, true)
      assert.equal(view.logPending, false)
      assert.equal(view.running, false)
      assert.match(view.logWarning, /прервалась/)
      assert.match(view.text, /🙂 still-running/)
      assert.equal(writes, 2)
      assert.equal(closes, 1)
      assert.equal(fs.statSync(res.logPath).size, 0)
    } finally { fs.promises.open = open }
  })

  await test('successful short writes are retried instead of losing the rest of the block', async () => {
    const logDir = path.join(dir, 'short-write')
    const open = fs.promises.open
    let writes = 0
    fs.promises.open = async function (file, ...args) {
      const native = await open.call(this, file, ...args)
      if (typeof file === 'string' && file.startsWith(logDir + path.sep)) {
        const write = native.write.bind(native)
        native.write = (bytes, offset, length, position) => {
          writes++
          return write(bytes, offset, Math.min(3, length), position)
        }
      }
      return native
    }
    try {
      const res = await run({ command: script('short-write.js', 'setTimeout(() => console.log("данные 🙂 kept"), 250)'),
        asyncAfterMs: 15, timeoutMs: 5000, logDir })
      assert.equal(res.async, true)
      assert.equal((await res.completion).ok, true)
      assert.equal((await res.logFlushed).logUnavailable, false)
      assert.ok(writes > 2)
      assert.equal(fs.readFileSync(res.logPath, 'utf8'), 'данные 🙂 kept\n')
    } finally { fs.promises.open = open }
  })

  await test('expired artifacts and the count limit include earlier runs but never touch unrelated files', async () => {
    const logDir = path.join(dir, 'retention')
    const storage = path.join(logDir, ARTIFACT_DIR)
    fs.mkdirSync(storage, { recursive: true })
    const old = 'onlyone-bg-' + newHandle(Date.now() - RETENTION_MS - 1000)
    for (const suffix of ['.log', '-previous.log']) fs.writeFileSync(path.join(storage, old + suffix), 'stale fixture')
    fs.writeFileSync(path.join(storage, 'keep-user-file.log'), 'unmanaged')
    for (let i = 0; i < MAX_COMMAND_LOGS; i++) {
      fs.writeFileSync(path.join(storage, 'onlyone-bg-' + newHandle(Date.now() - 15000 + i) + '.log'), 'prior fixture')
    }
    const res = await run({ command: script('retention.js', 'setTimeout(() => console.log("retained"), 350)'),
      asyncAfterMs: 10, timeoutMs: 6000, logDir })
    assert.equal(res.async, true)
    assert.equal((await res.completion).ok, true)
    assert.equal((await res.logFlushed).logUnavailable, false)
    const files = fs.readdirSync(storage)
    assert.equal(files.filter(name => name.startsWith('onlyone-bg-')).length, MAX_COMMAND_LOGS)
    assert.ok(!files.some(name => name.startsWith(old)))
    assert.equal(fs.readFileSync(path.join(storage, 'keep-user-file.log'), 'utf8'), 'unmanaged')
  })

  await test('already finished foreground commands are not resurrected by a slow log open', async () => {
    const logDir = path.join(dir, 'slow-open')
    const open = fs.promises.open
    let approve, started
    const gate = new Promise(done => { approve = done })
    const entered = new Promise(done => { started = done })
    fs.promises.open = async function (file, ...args) {
      if (typeof file === 'string' && file.startsWith(logDir + path.sep)) {
        started(file)
        await gate
      }
      return open.call(this, file, ...args)
    }
    try {
      const command = run({ command: script('slow-open.js', 'setTimeout(() => console.log("foreground-done"), 160)'),
        asyncAfterMs: 4, timeoutMs: 5000, logDir })
      const file = await entered
      const end = await command
      assert.equal(end.async, undefined)
      assert.equal(end.exitCode, 0)
      assert.match(end.output, /foreground-done/)
      approve()
      // The next admission is queued after this open; then allow the abandoned
      // sink's close/unlink to complete before inspecting the managed folder.
      const probe = await openDiskLog(logDir, newHandle())
      await probe.finish()
      let tries = 50
      while (fs.existsSync(file) && tries-- > 0) await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(fs.existsSync(file), false)
    } finally { approve(); fs.promises.open = open }
  })

  await test('slow disk cannot delay the process result or grow the disk write queue', async () => {
    const logDir = path.join(dir, 'slow-disk')
    const open = fs.promises.open
    let release, timer
    const gate = new Promise(done => { release = done })
    fs.promises.open = async function (file, ...args) {
      const native = await open.call(this, file, ...args)
      if (typeof file === 'string' && file.startsWith(logDir + path.sep)) {
        const write = native.write.bind(native)
        native.write = async (...parts) => { await gate; return write(...parts) }
      }
      return native
    }
    try {
      const cmd = script('slow-disk.js', [
        'const line = "queue-line " + ".".repeat(997) + "\\n";',
        'setTimeout(() => {',
        '  let i = 0;',
        '  const push = () => {',
        '    if (i++ < 95) process.stdout.write(line.repeat(15), push);',
        '    else process.stdout.write("queue-tail-kept\\n");',
        '  }; push();',
        '}, 230);'
      ].join('\n'))
      const res = await run({ command: cmd, asyncAfterMs: 20, timeoutMs: 12000, logDir })
      assert.equal(res.async, true)
      const terminal = await Promise.race([
        res.completion,
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('child completion waited for the disk')), 8000)
        })
      ])
      assert.equal(terminal.exitCode, 0)
      const live = readAsyncCommandLog(res.handle)
      assert.equal(live.running, false)
      assert.equal(live.logPending, true)
      assert.equal(live.logUnavailable, false)
      assert.match(live.logWarning, /не успел/)
      assert.match(live.text, /queue-tail-kept/)
      release()
      const disk = await res.logFlushed
      assert.equal(disk.logPending, false)
      assert.equal(disk.logUnavailable, false)
      assert.match(disk.logWarning, /не успел/)
      const diskFiles = fs.readdirSync(path.dirname(res.logPath)).map(name => path.join(path.dirname(res.logPath), name))
      assert.ok(diskFiles.length <= 2 && diskFiles.every(file => fs.statSync(file).size <= DISK_SEGMENT_BYTES))
      assert.match(diskFiles.map(file => fs.readFileSync(file, 'utf8')).join('\n'), /disk queue dropped older output/)
      assert.match(fs.readFileSync(disk.logPath, 'utf8'), /queue-tail-kept/)
    } finally { clearTimeout(timer); release(); fs.promises.open = open }
  })

  await test('an admission racing with fully occupied logs cannot evict an active writer', async () => {
    const logDir = path.join(dir, 'active-admission')
    const active = []
    try {
      const slots = await Promise.all(Array.from({ length: MAX_COMMAND_LOGS }, () =>
        openDiskLog(logDir, newHandle()).then(log => { active.push(log); return log })))
      const failed = await run({ command: script('at-log-cap.js', 'setTimeout(() => console.log("foreground at cap"), 270)'),
        asyncAfterMs: 10, timeoutMs: 6000, logDir })
      assert.equal(failed.async, undefined)
      assert.equal(failed.exitCode, 0)
      assert.match(failed.logWarning, /переднем плане/)
      for (const log of slots) assert.equal(fs.existsSync(log.status().logPath), true)
      assert.equal(fs.readdirSync(path.join(logDir, ARTIFACT_DIR)).length, MAX_COMMAND_LOGS)
    } finally { await Promise.all(active.map(log => log.finish())) }
  })

  killAllActiveProcesses()
  await Promise.all(receipts.map(result => result.completion))
  await Promise.all(receipts.map(result => result.logFlushed))
  const fixture = fs.realpathSync(dir)
  if (path.dirname(fixture) !== fs.realpathSync(os.tmpdir()) || !path.basename(fixture).startsWith('onlyone-async-runner-')) {
    throw new Error('Unexpected temporary fixture location')
  }
  fs.rmSync(fixture, { recursive: true, force: true })
  if (failures.length) {
    console.error(failures.join('\n'))
    process.exit(1)
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })

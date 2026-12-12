const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), '1code-undo-test-'))
  const source = await fs.readFile(path.join(__dirname, '../src/main/main.js'), 'utf8')
  const cut = (start, end) => {
    const from = source.indexOf(start), to = source.indexOf(end, from)
    assert.ok(from !== -1 && to > from, start)
    return source.slice(from, to)
  }
  const code = cut('function undoRoot(', '// Self-development')
  const editors = cut('async function editWorkspaceFile(', '// Whether this particular action') +
    "\nasync function write(requestId, args) {\nconst name = 'write_file', event = {}, signal = null\n" +
    cut("    if (name === 'write_file') {", "    if (name === 'move_path') {") + '\n}'
  let fail = () => false
  let duringCheckpoint = null
  let shortWrite = ''
  let rejectFlush = false
  let state = 'available'
  const vault = new Map(), events = []
  const beforeWrite = async (file, content) => {
    if (fail(file, content)) throw Object.assign(new Error('injected ENOSPC'), { code: 'ENOSPC' })
    if (duringCheckpoint && file.endsWith('.tmp') && String(content).includes('"undoStarted": true')) {
      const action = duringCheckpoint; duringCheckpoint = null; await action()
    }
  }
  const mockFs = { ...fs,
    writeFile: async (file, content, ...args) => {
      await beforeWrite(file, content)
      return fs.writeFile(file, content, ...args)
    },
    open: async (file, ...args) => {
      const handle = await fs.open(file, ...args)
      const write = handle.writeFile.bind(handle), sync = handle.sync.bind(handle)
      handle.writeFile = async (content, ...rest) => {
        await beforeWrite(file, content)
        return write(shortWrite && file.endsWith(shortWrite) ? content.slice(0, 7) : content, ...rest)
      }
      handle.sync = async () => {
        if (rejectFlush && file.endsWith('.bak')) throw Object.assign(new Error('injected EIO'), { code: 'EIO' })
        return sync()
      }
      return handle
    }
  }
  // Новый экземпляр обработчиков при каждом открытии. Вместо ключей — только
  // непрозрачный идентификатор в памяти этой синтетической проверки.
  const protect = text => {
    if (state === 'protect-failed') throw Error('SYNTHETIC_PROTECT_ERROR')
    if (state === 'identity') return text
    if (state === 'base64') return Buffer.from(text).toString('base64')
    const tag = crypto.randomBytes(24).toString('base64')
    vault.set(tag, text)
    return tag
  }
  const unprotect = tag => {
    if (!vault.has(tag) || state === 'locked') throw Error('SYNTHETIC_DECRYPT_ERROR')
    if (state === 'mismatch') return 'wrong result'
    return vault.get(tag)
  }
  const rootOf = id => path.join(root, 'undo', id)
  const resolveFile = async p => {
    const target = path.resolve(root, p)
    assert.ok(target.startsWith(root + path.sep))
    return target
  }
  function reopen() {
    let handler
    const deps = {
      fs: mockFs, crypto, join: path.join, relative: path.relative, dirname: path.dirname,
      app: { getPath: () => root }, ipcMain: { handle: (_, fn) => { handler = fn } }, workspace: { path: root },
      assertSafeWorkspacePath: resolveFile, relativeDisplay: p => path.relative(root, p),
      safeStorageAvailable: () => state !== 'unavailable', protectStore: protect, unprotectStore: unprotect,
      require: require('node:module').createRequire(path.join(__dirname, '../src/main/main.js')),
      tr: text => text, MAX_FILE_BYTES: 2_000_000, editMatch: require('../src/main/edit-match.cjs'),
      computeLineDiff: () => ({ added: 1, removed: 1 }), buildDiffPreview: () => '',
      requireMutationApproval: async () => true, sendToWindow: (_, kind) => events.push(kind)
    }
    const app = new Function(...Object.keys(deps), code + editors +
      '\nreturn { write, editWorkspaceFile, snapshotBeforeWrite, encodeUndoBackup, decodeUndoBackup }')(...Object.values(deps))
    return { ...app, undo: handler }
  }
  const { undo, snapshotBeforeWrite } = reopen()
  async function snapshot(id, file, existed, previous, next) {
    if (existed) await fs.writeFile(file, previous)
    return snapshotBeforeWrite(id, file, existed, previous, next)
  }
  try {
    const a = path.join(root, 'a.txt'), b = path.join(root, 'b.txt')
    await fs.writeFile(a, 'old-a')
    fail = file => file.endsWith('.bak')
    await assert.rejects(snapshot('fail-backup', a, true, 'old-a', 'new-a'), /ENOSPC/)
    assert.equal(await fs.readFile(a, 'utf8'), 'old-a')
    fail = file => file.endsWith('.tmp')
    await assert.rejects(snapshot('fail-journal', a, true, 'old-a', 'new-a'), /ENOSPC/)
    await assert.rejects(snapshot('', a, true, 'old-a', 'new-a'), /идентификатора/)
    fail = () => false
    await fs.mkdir(path.join(root, 'undo/corrupt'), { recursive: true })
    await fs.writeFile(path.join(root, 'undo/corrupt/manifest.json'), '{bad')
    await assert.rejects(snapshot('corrupt', a, true, 'old-a', 'new-a'))
    await snapshot('partial', b, true, 'old-b', 'new-b')
    await snapshot('partial', a, true, 'old-a', 'new-a')
    await fs.writeFile(a, 'new-a'); await fs.writeFile(b, 'new-b')
    fail = file => file === b
    const first = await undo(null, 'partial')
    assert.deepEqual(first.restored, ['a.txt']); assert.equal(first.failed.length, 1)
    fail = () => false
    const second = await undo(null, 'partial')
    assert.deepEqual(second.restored, ['b.txt']); assert.deepEqual(second.conflicts, [])
    assert.equal(second.snapshotKept, false)
    assert.equal(await fs.readFile(a, 'utf8'), 'old-a')
    // Crash between restored bytes and checkpoint must also be retryable.
    await snapshot('checkpoint', a, true, 'old-a', 'new-a'); await fs.writeFile(a, 'new-a')
    fail = (file, content) => file.endsWith('.tmp') && content.includes('"undone": true')
    assert.equal((await undo(null, 'checkpoint')).failed.length, 1)
    fail = () => false
    assert.equal((await undo(null, 'checkpoint')).snapshotKept, false)
    // A later user edit must never be overwritten by retry/recovery.
    await snapshot('conflict', a, true, 'old-a', 'new-a'); await fs.writeFile(a, 'user-edit')
    assert.deepEqual((await undo(null, 'conflict')).conflicts, ['a.txt'])
    assert.equal(await fs.readFile(a, 'utf8'), 'user-edit')
    // Serial manifest updates cannot lose concurrent snapshot entries.
    await Promise.all(Array.from({ length: 12 }, (_, i) => snapshot('concurrent', path.join(root, `new-${i}`), false, '', 'new')))
    assert.equal(JSON.parse(await fs.readFile(path.join(root, 'undo/concurrent/manifest.json'), 'utf8')).entries.length, 12)
    // Two updates of one file roll back in reverse order.
    await snapshot('twice', a, true, 'original', 'v1'); await snapshot('twice', a, true, 'v1', 'v2')
    await fs.writeFile(a, 'v2')
    assert.equal((await undo(null, 'twice')).snapshotKept, false)
    assert.equal(await fs.readFile(a, 'utf8'), 'original')
    await snapshot('twice-conflict', a, true, 'original', 'v1')
    await snapshot('twice-conflict', a, true, 'v1', 'v2')
    await fs.writeFile(a, 'v1') // Later user edit happens to equal an intermediate revision.
    assert.deepEqual((await undo(null, 'twice-conflict')).conflicts, ['a.txt'])
    assert.equal(await fs.readFile(a, 'utf8'), 'v1', 'do not undo older entries after a newer conflict')
    const created = path.join(root, 'created.txt')
    await snapshot('created-retry', created, false, '', 'new')
    await fs.writeFile(created, 'new')
    fail = (file, content) => file.endsWith('.tmp') && content.includes('"undone": true')
    assert.equal((await undo(null, 'created-retry')).failed.length, 1)
    fail = () => false
    assert.equal((await undo(null, 'created-retry')).snapshotKept, false)
    await assert.rejects(fs.access(created), { code: 'ENOENT' })
    // Session review can undo one file, keeping the other file's backup usable.
    await snapshot('selected', a, true, 'first-a', 'second-a')
    await snapshot('selected', b, true, 'first-b', 'second-b')
    await fs.writeFile(a, 'second-a'); await fs.writeFile(b, 'second-b')
    const selected = await undo(null, 'selected', { fileId: crypto.createHash('sha256').update(a).digest('hex') })
    assert.deepEqual(selected.restored, ['a.txt'])
    assert.equal(await fs.readFile(b, 'utf8'), 'second-b')
    assert.equal(selected.snapshotKept, true)
    assert.equal((await undo(null, 'selected')).snapshotKept, false)
    assert.equal(await fs.readFile(b, 'utf8'), 'first-b')
    // An encrypted backup must not become replacement file text when its key is unavailable.
    await snapshot('encrypted-unavailable', a, true, 'old-a', 'new-a'); await fs.writeFile(a, 'new-a')
    const encryptedManifest = JSON.parse(await fs.readFile(path.join(root, 'undo/encrypted-unavailable/manifest.json'), 'utf8'))
    await fs.writeFile(path.join(root, 'undo/encrypted-unavailable', encryptedManifest.entries[0].backup), JSON.stringify({ enc: 'safeStorage', data: 'unavailable' }))
    assert.equal((await undo(null, 'encrypted-unavailable')).failed.length, 1)
    assert.equal(await fs.readFile(a, 'utf8'), 'new-a', 'never replace user content with ciphertext')
    await snapshot('checkpoint-race', a, true, 'old-a', 'new-a'); await fs.writeFile(a, 'new-a')
    duringCheckpoint = () => fs.writeFile(a, 'manual-during-checkpoint')
    assert.deepEqual((await undo(null, 'checkpoint-race')).conflicts, ['a.txt'])
    assert.equal(await fs.readFile(a, 'utf8'), 'manual-during-checkpoint')
    await snapshot('backup-corruption', a, true, 'old-a', 'new-a'); await fs.writeFile(a, 'new-a')
    const corruptManifest = JSON.parse(await fs.readFile(path.join(root, 'undo/backup-corruption/manifest.json'), 'utf8'))
    await fs.writeFile(path.join(root, 'undo/backup-corruption', corruptManifest.entries[0].backup), 'damaged backup')
    assert.equal((await undo(null, 'backup-corruption')).failed.length, 1)
    assert.equal(await fs.readFile(a, 'utf8'), 'new-a', 'corrupted backup cannot replace the current file')
    const marker = '\ufeffСтарые строки 🟩\r\n\nSYNTHETIC_UNDO_BYTES_1212'
    const next = 'SYNTHETIC_AFTER_1212'
    const hash = data => crypto.createHash('sha256').update(data).digest('hex')
    const write = id => reopen().write(id, { path: 'a.txt', content: next })
    const edit = id => reopen().editWorkspaceFile({}, { path: 'a.txt', old_str: 'SYNTHETIC_UNDO_BYTES_1212', new_str: 'new' }, id)
    const manifestOf = id => path.join(rootOf(id), 'manifest.json')
    const missing = file => assert.rejects(fs.access(file), { code: 'ENOENT' })
    const body = file => fs.readFile(file, 'utf8')
    await fs.writeFile(a, marker)
    // Настоящие участки write_file/edit_file: ни эффекта, ни обещания отката.
    for (const failure of ['unavailable', 'protect-failed', 'locked', 'mismatch', 'identity', 'base64']) {
      state = failure
      for (const apply of [write, edit]) {
        await assert.rejects(apply(failure), error => /снимок|снимка/i.test(error.message) && !error.message.includes('SYNTHETIC'), failure)
        assert.equal(await body(a), marker, 'failed preflight changed the workspace')
        await missing(manifestOf(failure))
        assert.deepEqual((await fs.readdir(rootOf(failure)).catch(() => [])).filter(name => name.endsWith('.bak')), [])
      }
    }
    state = 'available'
    for (const ext of ['.bak', '.tmp']) {
      shortWrite = ext
      await assert.rejects(write('short-' + ext.slice(1)), /сним|журнал/i)
      await missing(manifestOf('short-' + ext.slice(1)))
      assert.equal(await body(a), marker)
    }
    shortWrite = ''
    rejectFlush = true
    await assert.rejects(write('flush-denied'), { code: 'EIO' })
    rejectFlush = false
    await missing(manifestOf('flush-denied'))
    assert.equal(await body(a), marker)
    // Нельзя «сохранить» уже искажённый не-UTF8 исходник.
    const binary = Buffer.from([255, 254, 0, 32, 99])
    await fs.writeFile(a, binary)
    await assert.rejects(write('lossy'), /сним|измен/i)
    assert.deepEqual(await fs.readFile(a), binary)
    await missing(manifestOf('lossy'))
    assert.deepEqual(events, [])
    await fs.writeFile(a, marker)
    // Никогда не создавать «новый» файл поверх уже существующего, если проверка
    // доступности дала ложное отсутствие. При совпадении имени .bak не трогать
    // старую копию даже при ошибке новой записи.
    await assert.rejects(snapshotBeforeWrite('appeared', a, false, '', next), /сним|измен/i)
    await missing(manifestOf('appeared'))
    const collision = path.join(root, 'existing.bak')
    await fs.writeFile(collision, 'historical copy')
    await assert.rejects(require('../src/main/undo-persistence.cjs').saveBackup({
      fs, file: collision, text: marker, encode: reopen().encodeUndoBackup, decode: reopen().decodeUndoBackup
    }), { code: 'EEXIST' })
    assert.equal(await body(collision), 'historical copy')
    // Повреждённый manifest не разрешает даже готовить следующую запись.
    assert.deepEqual(await fs.readdir(rootOf('corrupt')), ['manifest.json'])
    assert.equal((await write('complete')).success, true)
    assert.ok(events.includes('agent-file-change'))
    const savedManifest = await body(manifestOf('complete'))
    const [entry] = JSON.parse(savedManifest).entries
    assert.equal(entry.before, hash(marker)); assert.equal(entry.wrote, hash(next))
    const backupPath = path.join(rootOf('complete'), entry.backup), backup = await body(backupPath)
    assert.equal(JSON.parse(backup).enc, 'safeStorage')
    for (const value of ['SYNTHETIC_UNDO_BYTES_1212', Buffer.from(marker).toString('base64')]) {
      assert.ok(!backup.includes(value) && !savedManifest.includes(value), 'payload present in snapshot')
    }
    // Потеряли шифрование после первого успешного изменения: не заменять,
    // не переписывать и не расходовать старый журнал и соответствующий .bak.
    state = 'unavailable'
    await assert.rejects(reopen().write('complete', { path: 'a.txt', content: 'next generation' }), /сним/i)
    const unavailable = await reopen().undo(null, 'complete')
    assert.equal(unavailable.failed.length, 1)
    assert.equal(unavailable.snapshotKept, true)
    assert.equal(await body(a), next)
    assert.equal(await body(manifestOf('complete')), savedManifest)
    assert.equal(await body(backupPath), backup)
    state = 'available'
    shortWrite = '.tmp'
    await assert.rejects(reopen().write('complete', { path: 'a.txt', content: 'next generation' }), /сним|журнал/i)
    shortWrite = ''
    assert.equal(await body(a), next); assert.equal(await body(manifestOf('complete')), savedManifest)
    assert.equal(await body(backupPath), backup)
    assert.deepEqual((await reopen().undo(null, 'complete')).restored, ['a.txt'])
    assert.equal(await body(a), marker)
    assert.equal((await edit('edit-ok')).success, true)
    assert.ok((await body(a)).endsWith('new'))
    assert.deepEqual((await reopen().undo(null, 'edit-ok')).restored, ['a.txt'])
    assert.equal(await body(a), marker)
    // Явно создаём исторические снимки, не вызывая новый шифрующий writer.
    state = 'unavailable'
    for (const [id, old] of [['legacy-raw', marker], ['legacy-plain', JSON.stringify({ enc: 'plain', data: Buffer.from(marker).toString('base64') })]]) {
      const backup = '0123456789abcdef.bak'
      await fs.mkdir(rootOf(id), { recursive: true })
      await fs.writeFile(path.join(rootOf(id), backup), old)
      await fs.writeFile(manifestOf(id), JSON.stringify({ requestId: id, entries: [{ file: a, action: 'updated', backup, before: hash(marker), wrote: hash(next) }] }))
      await fs.writeFile(a, next)
      assert.equal(reopen().decodeUndoBackup(old), marker)
      assert.equal(await body(path.join(rootOf(id), backup)), old)
      assert.deepEqual((await reopen().undo(null, id)).restored, ['a.txt'])
      assert.equal(await body(a), marker)
    }
    const lookalike = JSON.stringify({ enc: 'plain', data: 'не base64!!!' })
    assert.equal(reopen().decodeUndoBackup(lookalike), lookalike)
    // Снимок команды создаётся после эффекта. Отказ нельзя выдавать за
    // ошибку самой команды или за сохранённый откат.
    const scope = path.join(root, 'command-workspace')
    await fs.mkdir(scope)
    const file = path.join(scope, 'synthetic.txt')
    const commandReview = () => {
      const current = reopen()
      return require('../src/main/review-sections.cjs').create({
        fs: mockFs, rootOf, resolveFile, display: p => path.relative(scope, p), locked: async (_, operation) => operation(),
        decodeBackup: current.decodeUndoBackup, encodeBackup: current.encodeUndoBackup
      })
    }
    for (const mode of ['unavailable', 'short-body', 'short-manifest', 'available']) {
      const id = 'command-' + mode
      await fs.writeFile(file, marker)
      state = 'available'
      const command = await commandReview().beginCommand({ requestId: id, command: 'synthetic', roots: [scope] })
      await fs.writeFile(file, next)
      if (mode === 'unavailable') state = mode
      shortWrite = mode === 'short-body' ? '.bak' : mode === 'short-manifest' ? '.tmp' : ''
      const result = await command.finish({ status: 'done' })
      assert.equal(await body(file), next)
      assert.equal(result.ok, mode === 'available')
      if (!result.ok) {
        assert.equal(result.code, 'undo-snapshot-unavailable')
        await missing(manifestOf(id))
        continue
      }
      const [saved] = JSON.parse(await body(manifestOf(id))).commands
      const previous = await body(path.join(rootOf(id), saved.files[0].backup))
      assert.equal(JSON.parse(previous).enc, 'safeStorage')
      assert.equal(reopen().decodeUndoBackup(previous), marker)
      const restored = await commandReview().undo({ requestId: id, sectionIds: ['cmd:' + command.id] })
      assert.equal(restored.sections[0].status, 'done')
      assert.equal(await body(file), marker)
    }
    console.log('PASS protected undo: edit/write, locked, deceptive encoder, short writes, sync, restore, historical raw/plain')
    console.log('Undo reliability: passed (failed backups, corrupt journal, partial retry, checkpoint crash, conflicts, concurrency)')
  } finally {
    assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep + '1code-undo-test-'))
    await fs.rm(root, { recursive: true, force: true })
  }
}
main().catch(error => { console.error(error); process.exitCode = 1 })

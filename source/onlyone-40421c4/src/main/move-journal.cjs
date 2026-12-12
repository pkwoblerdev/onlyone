'use strict'

// One move is one journal entry. Normal files use a no-replace link+unlink
// operation; the journal can also reverse a stop between those two steps.
const path = require('node:path')
const { createHash, randomBytes } = require('node:crypto')
const MAX_BACKUP = 2 * 1024 * 1024
const MAX_SCAN_BYTES = 512 * 1024 * 1024
const MAX_SCAN_NODES = 8000
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
let moveQueue = Promise.resolve()
function serialized (operation) {
  const work = moveQueue.then(operation, operation)
  moveQueue = work.catch(() => {})
  return work
}
const validSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const samePath = (a, b) => path.relative(a, b) === ''
const comparePath = (parent, candidate) => {
  const relative = path.relative(parent, candidate)
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)
}
function stopped (signal) {
  if (signal?.aborted) throw Object.assign(new Error('Перемещение остановлено.'), { code: 'MOVE_ABORTED' })
}

async function lstat (fs, target) {
  try { return await fs.lstat(target, { bigint: true }) } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
function objectKey (st) { return st?.ino ? String(st.dev) + ':' + String(st.ino) : null }
function signature (st) {
  return [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join('/')
}
async function locate (fs, target) {
  let parent = path.dirname(target)
  const missingParents = []
  while (true) {
    try {
      return { physical: path.join(await fs.realpath(parent), ...missingParents.map(p => path.basename(p)), path.basename(target)), missingParents }
    } catch (error) {
      const above = path.dirname(parent)
      if (error.code !== 'ENOENT' || above === parent) throw error
      missingParents.unshift(parent)
      parent = above
    }
  }
}

async function readView (fs, target, { signal, keepBytes = false, budget = { nodes: 0, bytes: 0 }, depth = 0 } = {}) {
  stopped(signal)
  const st = await lstat(fs, target)
  if (!st) return null
  if (++budget.nodes > MAX_SCAN_NODES || depth > 64) throw new Error('Папка слишком велика для проверяемого переноса.')
  const dir = st.isDirectory(), size = Number(st.size)
  if (!dir && !st.isFile()) throw new Error('Для переноса нужен обычный файл или каталог без ссылок.')
  const before = signature(st)
  const digest = createHash('sha256')
  const chunks = keepBytes && !dir && size <= MAX_BACKUP ? [] : null
  if (dir) {
    for (const name of (await fs.readdir(target)).sort()) {
      const child = await readView(fs, path.join(target, name), { signal, budget, depth: depth + 1 })
      if (!child) throw new Error('Содержимое каталога изменилось во время проверки.')
      digest.update(JSON.stringify([name, child.kind, child.hash, child.mode]))
    }
  } else {
    budget.bytes += size
    if (budget.bytes > MAX_SCAN_BYTES) throw new Error('Объект слишком велик для проверяемого переноса.')
    const fd = await fs.open(target, 'r')
    try {
      if (signature(await fd.stat({ bigint: true })) !== before) throw new Error('Файл изменился во время проверки.')
      const buffer = Buffer.allocUnsafe(64 * 1024)
      let total = 0
      while (total < size) {
        stopped(signal)
        const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, size - total), null)
        if (!bytesRead) throw new Error('Файл изменился во время проверки.')
        total += bytesRead
        const part = buffer.subarray(0, bytesRead)
        digest.update(part)
        if (chunks) chunks.push(Buffer.from(part))
      }
      if (signature(await fd.stat({ bigint: true })) !== before) throw new Error('Файл изменился во время проверки.')
    } finally { await fd.close() }
  }
  const after = await lstat(fs, target)
  if (!after || signature(after) !== before) throw new Error('Объект изменился во время проверки.')
  return { kind: dir ? 'directory' : 'file', hash: digest.digest('hex'), version: before, key: objectKey(st), size,
    mode: Number(st.mode) & 0o777, links: Number(st.nlink), atimeMs: Number(st.atimeMs), mtimeMs: Number(st.mtimeMs), mtimeNs: String(st.mtimeNs),
    ...(chunks ? { bytes: Buffer.concat(chunks) } : {}) }
}

async function capture ({ fs, resolveFile, source, destination, signal, keepDestination = false }) {
  const [a, b] = await Promise.all([resolveFile(source), resolveFile(destination)])
  if (!samePath(a, source) || !samePath(b, destination)) throw new Error('Рабочий путь изменился.')
  const [fromPath, toPath, from, to] = await Promise.all([
    locate(fs, source), locate(fs, destination), readView(fs, source, { signal }),
    readView(fs, destination, { signal, keepBytes: keepDestination })
  ])
  return { from, to, physicalSource: fromPath.physical, physicalDestination: toPath.physical,
    parents: toPath.missingParents, sourceParentMissing: fromPath.missingParents.length > 0 }
}
function sameContents (a, b) {
  return (!a || !b) ? a === b : a.kind === b.kind && a.hash === b.hash
}
function pairMatches (before, now) {
  return samePath(before.physicalSource, now.physicalSource) &&
    samePath(before.physicalDestination, now.physicalDestination) &&
    sameContents(before.from, now.from) && sameContents(before.to, now.to) &&
    before.from?.version === now.from?.version && before.to?.version === now.to?.version
}
function validate (view) {
  if (!view.from) throw new Error('Источник перемещения не найден.')
  if (samePath(view.physicalSource, view.physicalDestination) ||
      (view.from.key && view.from.key === view.to?.key)) throw new Error('Источник и назначение указывают на один объект.')
  if (view.to?.kind === 'directory' || (view.to && view.from.kind === 'directory')) {
    throw new Error('Перемещение поверх каталога или замена файла каталогом не выполняется.')
  }
  if (view.from.kind === 'directory' && comparePath(view.physicalSource, view.physicalDestination)) {
    throw new Error('Нельзя переместить каталог внутрь самого себя.')
  }
  if (view.to?.links > 1) throw new Error('Замена файла с несколькими жёсткими ссылками не поддерживается обратимым переносом.')
  if (view.to?.size > MAX_BACKUP) throw new Error('Назначение больше 2 МиБ: надёжный снимок для замены недоступен.')
}

async function shiftFile (fs, source, destination, prior, onLinked = () => {}) {
  if (!prior.key) throw new Error('Файловая система не сообщает идентификатор файла для безопасного переноса.')
  await fs.link(source, destination) // Never overwrites an unexpected file.
  onLinked()
  const [a, b] = await Promise.all([lstat(fs, source), lstat(fs, destination)])
  if (objectKey(a) !== prior.key || objectKey(b) !== prior.key ||
      String(a.mtimeNs) !== prior.mtimeNs || Number(a.size) !== prior.size) {
    throw new Error('Файл изменился в процессе переноса. Проверьте оба пути перед повтором.')
  }
  await fs.unlink(source)
}
async function removeEmptyParents (fs, dirs, resolveFile) {
  for (const { directory, key } of [...dirs].reverse()) {
    // At most remove directories we created, and never their contents.
    try {
      const checked = await resolveFile(directory)
      const st = await lstat(fs, checked)
      if (samePath(directory, checked) && st?.isDirectory() && key && objectKey(st) === key) await fs.rmdir(checked)
    } catch { /* a later file or a replacement directory must survive undo */ }
  }
}

async function apply ({ fs, resolveFile, source, destination, before, signal, root, manifest, save, encodeBackup, decodeBackup }) {
  const conflict = { ok: false, conflict: true, reason: 'Файл или папка изменились после подтверждения. Перемещение не выполнено.' }
  const read = keepDestination => capture({ fs, resolveFile, source, destination, signal, keepDestination })
  const approved = await read(true)
  if (!pairMatches(before, approved) || before.parents.length !== approved.parents.length) return conflict
  validate(approved)
  const entry = { action: 'moved', moveId: randomBytes(8).toString('hex'), file: source, destination,
    physicalSource: before.physicalSource, physicalDestination: before.physicalDestination,
    from: { kind: approved.from.kind, hash: approved.from.hash, key: approved.from.key }, to: null, directories: [], at: Date.now() }
  let backupPath, backupCreated = false
  let journaled = false, operationStarted = false, completed = false
  try {
    await fs.mkdir(root, { recursive: true })
    if (approved.to) {
      const { kind, hash, mode, atimeMs, mtimeMs, bytes } = approved.to
      const backup = randomBytes(8).toString('hex') + '.bak'
      if (!Buffer.isBuffer(bytes)) throw new Error('Не удалось снять обратимую копию назначения.')
      backupPath = path.join(root, backup)
      await require('./undo-persistence.cjs').saveBackup({
        fs, file: backupPath, text: bytes.toString('base64'), encode: encodeBackup, decode: decodeBackup
      })
      backupCreated = true
      entry.to = { kind, hash, mode, atimeMs, mtimeMs, backup }
    }
    manifest.entries.push(entry)
    await save()
    journaled = true
    if (!pairMatches(before, await read(false))) return conflict
    for (const directory of approved.parents) {
      stopped(signal)
      await resolveFile(directory)
      await fs.mkdir(directory)
      const st = await lstat(fs, directory)
      if (!st?.isDirectory()) throw new Error('Рабочая папка изменилась во время перемещения.')
      entry.directories.push({ directory, key: objectKey(st) })
    }
    if (entry.directories.length) await save()
    const final = await read(false)
    if (!pairMatches(before, final) || final.parents.length) return conflict
    stopped(signal)
    if (!approved.to && final.from.kind === 'file') await shiftFile(fs, source, destination, final.from, () => { operationStarted = true })
    else await fs.rename(source, destination)
    completed = true
    // Prepared entries are intentionally durable before the filesystem change.
    // If the final checkpoint fails, undo recognizes the moved file by its hash.
    entry.moveComplete = true
    await save().catch(() => {})
    return { ok: true, overwritten: Boolean(approved.to) }
  } catch (error) {
    // No-replace hardlink did not change either path on EEXIST.
    if (!completed && !approved.to && error.code === 'EEXIST') {
      operationStarted = false
      return conflict
    }
    if (operationStarted && !completed) return { ok: false, recoveryPending: true, reason: error.message }
    if (error.code === 'MOVE_ABORTED') return { ok: false, aborted: true, reason: error.message }
    throw error
  } finally {
    if (!completed && !operationStarted) {
      if (entry.directories.length) await removeEmptyParents(fs, entry.directories, resolveFile)
      if (journaled) {
        entry.undone = true
        // Do not remove a referenced backup unless the inactive state landed.
        const disposed = await save().then(() => true, () => false)
        if (disposed && backupCreated) await fs.unlink(backupPath).catch(() => {})
      } else if (backupCreated) await fs.unlink(backupPath).catch(() => {})
    }
  }
}

function validEntry (entry) {
  return entry?.action === 'moved' && typeof entry.moveId === 'string' && /^[a-f0-9]{16}$/.test(entry.moveId) &&
    [entry.file, entry.destination, entry.physicalSource, entry.physicalDestination].every(value => typeof value === 'string' && path.isAbsolute(value)) &&
    !samePath(entry.file, entry.destination) && ['file', 'directory'].includes(entry.from?.kind) && validSha(entry.from.hash) &&
    (!entry.to || (entry.to.kind === 'file' && validSha(entry.to.hash) && /^[a-f0-9]{16}\.bak$/.test(entry.to.backup || '')))
}

async function inspect ({ fs, resolveFile, entry }) {
  if (!validEntry(entry)) throw new Error('Повреждён журнал перемещения.')
  const current = await capture({ fs, resolveFile, source: entry.file, destination: entry.destination })
  if (!samePath(entry.physicalSource, current.physicalSource) || !samePath(entry.physicalDestination, current.physicalDestination)) return { state: 'conflict' }
  const { from, to } = current
  const atOrigin = sameContents(from, entry.from), atDestination = sameContents(to, entry.from)
  const possibleMove = entry.moveComplete || entry.undoStarted || !entry.from.key || to?.key === entry.from.key
  if (from === null && atDestination && possibleMove && !current.sourceParentMissing) return { state: 'moved', current }
  if (atOrigin && atDestination && from.key && from.key === to.key) return { state: 'linked', current }
  if (atOrigin && sameContents(to, entry.to) && (entry.undoStarted || !entry.moveComplete)) return { state: 'original', current }
  if (entry.undoStarted && atOrigin && to === null && entry.to) return { state: 'restore-backup', current }
  return { state: 'conflict', current }
}

async function backupBytes (fs, root, entry, decodeBackup) {
  const backupPath = path.join(root, entry.to.backup)
  const st = await lstat(fs, backupPath)
  if (!st?.isFile() || st.size > BigInt(MAX_BACKUP * 3)) throw new Error('Снимок назначения недоступен.')
  const raw = decodeBackup(await fs.readFile(backupPath, 'utf8'))
  if (typeof raw !== 'string' || raw.length > 4 * Math.ceil(MAX_BACKUP / 3)) throw new Error('Снимок назначения повреждён.')
  const buffer = Buffer.from(raw, 'base64')
  if (buffer.length > MAX_BACKUP || buffer.toString('base64') !== raw || sha(buffer) !== entry.to.hash) throw new Error('Снимок назначения повреждён.')
  return buffer
}

async function restore ({ fs, resolveFile, root, entry, save, decodeBackup }) {
  const view = () => inspect({ fs, resolveFile, entry })
  const conflict = { status: 'conflict', reason: 'Источник или назначение изменились после перемещения. Поздние правки не тронуты.' }
  let { state, current } = await view()
  if (state === 'conflict') return conflict
  const oldDestination = entry.to && state !== 'original' ? await backupBytes(fs, root, entry, decodeBackup) : null
  if (state !== 'original') {
    entry.undoStarted = true
    await save()
    ;({ state, current } = await view())
    if (state === 'conflict') return conflict
  }

  if (state === 'moved') {
    if (entry.from.kind === 'file') await shiftFile(fs, entry.destination, entry.file, current.to)
    else await fs.rename(entry.destination, entry.file)
  } else if (state === 'linked') {
    // Same physical file under two names: retain the original name and data.
    await fs.unlink(entry.destination)
  }
  if (state !== 'original' && oldDestination !== null) {
    const temporary = path.join(path.dirname(entry.destination), '.onlyone-move-' + randomBytes(8).toString('hex') + '.tmp')
    const handle = await fs.open(temporary, 'wx', Number(entry.to.mode) & 0o777)
    try {
      try { await handle.writeFile(oldDestination); await handle.sync() } finally { await handle.close() }
      if (Number.isFinite(entry.to.atimeMs) && Number.isFinite(entry.to.mtimeMs)) {
        await fs.utimes(temporary, entry.to.atimeMs / 1000, entry.to.mtimeMs / 1000)
      }
      const checked = await view()
      if (checked.state !== 'restore-backup') return conflict
      await fs.link(temporary, entry.destination) // Never clobber a later file.
    } finally { await fs.unlink(temporary).catch(() => {}) }
  }

  const revision = await view()
  if (revision.state !== 'original') return conflict
  const approvedParents = Array.isArray(entry.directories)
    ? entry.directories.filter(dir => typeof dir?.directory === 'string' &&
      comparePath(dir.directory, entry.destination) && !samePath(dir.directory, entry.file)) : []
  await removeEmptyParents(fs, approvedParents, resolveFile)
  entry.undone = true
  await save()
  return { status: 'done', restored: state === 'original' ? [] : [entry.file, ...(entry.to ? [entry.destination] : [])],
    removed: state !== 'original' && !entry.to ? [entry.destination] : [] }
}

function touches (entry, file) {
  return entry?.action === 'moved' && typeof file === 'string' && [entry.file, entry.destination].some(target =>
    typeof target === 'string' && (samePath(target, file) || (entry.from?.kind === 'directory' && comparePath(target, file))))
}

module.exports = { apply: args => serialized(() => apply(args)), capture, inspect,
  restore: args => serialized(() => restore(args)), samePath, touches, validEntry, validate }

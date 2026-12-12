'use strict'

// Автоматический снимок профиля/хранилища перед миграцией схемы или профиля (§11.2.3).
// Создаёт атомарную копию в `<rootDir>/backup-pre-update-<timestamp>`, хранит
// не более N последних снимков (по умолчанию 3), проверяет целостность по
// manifest.json (только пути, размеры и sha256 — без секретов и содержимого)
// и при любой ошибке не трогает исходные данные (fail-safe).

const nodeFs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')

const BACKUP_PREFIX = 'backup-pre-update-'
const DEFAULT_MAX_BACKUPS = 3

// Filesystem and JSON messages can contain paths or profile bytes.
const safeError = error => /^[A-Z0-9_]{2,36}$/.test(error?.code || '') ? error.code : 'backup-failed'

function renameWithRetrySync(fsImpl, src, dst, maxAttempts = 6) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fsImpl.renameSync(src, dst)
      return
    } catch (error) {
      const code = error && error.code
      const isLocked = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
      if (!isLocked || attempt === maxAttempts) throw error
      const delayMs = attempt * 15
      const start = Date.now()
      while (Date.now() - start < delayMs) { /* sync wait on lock */ }
    }
  }
}

function sha256FileSync(fsImpl, filePath) {
  const buf = fsImpl.readFileSync(filePath)
  return { size: buf.length, sha256: createHash('sha256').update(buf).digest('hex') }
}

function copyTargetSync(fsImpl, srcPath, dstPath, relBase, entries) {
  const lstat = typeof fsImpl.lstatSync === 'function' ? fsImpl.lstatSync(srcPath) : fsImpl.statSync(srcPath)
  if (lstat.isSymbolicLink && lstat.isSymbolicLink()) return
  const stat = lstat
  if (stat.isDirectory()) {
    fsImpl.mkdirSync(dstPath, { recursive: true })
    const items = fsImpl.readdirSync(srcPath, { withFileTypes: true })
    for (const item of items) {
      if (item.isSymbolicLink && item.isSymbolicLink()) continue
      if (item.name.startsWith(BACKUP_PREFIX) || item.name.startsWith('.backup-tmp-')) continue
      const nextSrc = path.join(srcPath, item.name)
      const nextDst = path.join(dstPath, item.name)
      const nextRel = path.posix.join(relBase, item.name)
      copyTargetSync(fsImpl, nextSrc, nextDst, nextRel, entries)
    }
    return
  }
  if (stat.isFile()) {
    fsImpl.mkdirSync(path.dirname(dstPath), { recursive: true })
    // Do not bless a truncated copy by calculating the manifest from that copy.
    const { size, sha256 } = sha256FileSync(fsImpl, srcPath)
    fsImpl.copyFileSync(srcPath, dstPath)
    entries.push({ path: relBase, size, sha256 })
  }
}

function parseBackupTimestamp(name) {
  if (!name.startsWith(BACKUP_PREFIX)) return { ts: 0, seq: 0 }
  const rest = name.slice(BACKUP_PREFIX.length)
  const parts = rest.split('-')
  const ts = Number(parts[0])
  const seq = parts.length > 1 ? Number(parts[1]) : 0
  return { ts: Number.isFinite(ts) ? ts : 0, seq: Number.isFinite(seq) ? seq : 0 }
}

function listBackups(rootDir, { fs: fsImpl = nodeFs } = {}) {
  if (!rootDir || !fsImpl.existsSync(rootDir)) return []
  let items
  try {
    items = fsImpl.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return []
  }
  return items
    .filter(item => item.isDirectory() && item.name.startsWith(BACKUP_PREFIX))
    .map(item => item.name)
    .sort((a, b) => {
      const pa = parseBackupTimestamp(a)
      const pb = parseBackupTimestamp(b)
      if (pa.ts !== pb.ts) return pa.ts - pb.ts
      if (pa.seq !== pb.seq) return pa.seq - pb.seq
      return a < b ? -1 : a > b ? 1 : 0
    })
}

function rotateBackups(rootDir, maxBackups = DEFAULT_MAX_BACKUPS, { fs: fsImpl = nodeFs, onEvent = () => {} } = {}) {
  if (!Number.isFinite(maxBackups) || maxBackups < 1) return []
  const all = listBackups(rootDir, { fs: fsImpl })
  const excess = all.length - maxBackups
  if (excess <= 0) return []
  const removed = []
  for (let i = 0; i < excess; i++) {
    const name = all[i]
    try {
      fsImpl.rmSync(path.join(rootDir, name), { recursive: true, force: true })
      removed.push(name)
    } catch (error) {
      onEvent('pre-update-backup-rotate-failed', { dir: name, error: safeError(error) })
    }
  }
  return removed
}

function verifyBackupIntegrity(backupDir, { fs: fsImpl = nodeFs } = {}) {
  try {
    const manifestPath = path.join(backupDir, 'manifest.json')
    if (!fsImpl.existsSync(manifestPath)) {
      return { ok: false, checked: 0, error: 'manifest.json missing' }
    }
    const manifest = JSON.parse(fsImpl.readFileSync(manifestPath, 'utf8'))
    if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.entries)) {
      return { ok: false, checked: 0, error: 'invalid manifest format' }
    }
    const resolvedRoot = path.resolve(backupDir)
    let checked = 0
    for (const entry of manifest.entries) {
      if (!entry || typeof entry.path !== 'string') {
        return { ok: false, checked, error: 'invalid manifest entry' }
      }
      const relParts = entry.path.split('/').filter(Boolean)
      if (relParts.some(part => part === '..' || part === '.')) {
        return { ok: false, checked, error: `unsafe path in manifest: ${entry.path}` }
      }
      const targetPath = path.resolve(resolvedRoot, ...relParts)
      if (!targetPath.startsWith(resolvedRoot + path.sep)) {
        return { ok: false, checked, error: `path traversal in manifest: ${entry.path}` }
      }
      if (!fsImpl.existsSync(targetPath)) {
        return { ok: false, checked, error: `missing file: ${entry.path}` }
      }
      const actual = sha256FileSync(fsImpl, targetPath)
      if (actual.size !== entry.size || actual.sha256 !== entry.sha256) {
        return { ok: false, checked, error: `checksum mismatch: ${entry.path}` }
      }
      checked++
    }
    return { ok: true, checked }
  } catch (error) {
    return { ok: false, checked: 0, error: safeError(error) }
  }
}

function nextBackupPath(rootDir, fsImpl, ts) {
  const base = path.join(rootDir, `${BACKUP_PREFIX}${ts}`)
  if (!fsImpl.existsSync(base)) return base
  for (let i = 1; i <= 99; i++) {
    const candidate = path.join(rootDir, `${BACKUP_PREFIX}${ts}-${i}`)
    if (!fsImpl.existsSync(candidate)) return candidate
  }
  return path.join(rootDir, `${BACKUP_PREFIX}${ts}-${randomUUID().slice(0, 8)}`)
}

function createBackup({
  rootDir,
  targets = [],
  requiredFiles = [],
  maxBackups = DEFAULT_MAX_BACKUPS,
  reason = 'migration',
  onEvent = () => {},
  fs: fsImpl = nodeFs,
  now = () => Date.now()
} = {}) {
  if (!rootDir || typeof rootDir !== 'string') {
    return { ok: false, skipped: false, error: 'rootDir is required', backupDir: null, files: [] }
  }
  if (!fsImpl.existsSync(rootDir)) {
    if (requiredFiles.length) return { ok: false, error: 'required-source-missing', files: [] }
    return { ok: true, skipped: true, reason: 'root-missing', backupDir: null, files: [] }
  }

  const existingTargets = []
  for (const rawTarget of targets) {
    if (!rawTarget || typeof rawTarget !== 'string') continue
    const rel = rawTarget.replace(/\\/g, '/')
    const src = path.resolve(rootDir, rawTarget)
    const rootResolved = path.resolve(rootDir)
    if (src !== rootResolved && !src.startsWith(rootResolved + path.sep)) continue
    if (fsImpl.existsSync(src)) existingTargets.push({ src, rel })
  }

  if (existingTargets.length === 0) {
    if (requiredFiles.length) return { ok: false, error: 'required-source-missing', files: [] }
    return { ok: true, skipped: true, reason: 'nothing-to-backup', backupDir: null, files: [] }
  }

  const ts = Number(now()) || Date.now()
  const stagingDir = path.join(rootDir, `.pre-update-staging-${ts}-${randomUUID().slice(0, 8)}.tmp`)
  const entries = []

  try {
    fsImpl.mkdirSync(stagingDir, { recursive: true })
    for (const { src, rel } of existingTargets) {
      const dst = path.join(stagingDir, ...rel.split('/').filter(Boolean))
      copyTargetSync(fsImpl, src, dst, rel, entries)
    }

    const copied = new Set(entries.map(entry => entry.path))
    if (requiredFiles.some(file => !copied.has(file))) throw Error('required source missing')
    const manifest = {
      version: 1,
      createdAt: ts,
      reason: String(reason || 'migration').slice(0, 100),
      entries
    }
    const manifestFile = path.join(stagingDir, 'manifest.json')
    const expected = JSON.stringify(manifest, null, 2)
    fsImpl.writeFileSync(manifestFile, expected, 'utf8')
    // Verify before publication and rotation: a bad snapshot must not evict
    // the last restorable generation, even when maxBackups is one.
    const verified = verifyBackupIntegrity(stagingDir, { fs: fsImpl })
    if (!verified.ok || verified.checked !== entries.length || fsImpl.readFileSync(manifestFile, 'utf8') !== expected) {
      throw Error('backup verification failed')
    }

    const backupDir = nextBackupPath(rootDir, fsImpl, ts)
    renameWithRetrySync(fsImpl, stagingDir, backupDir)
    rotateBackups(rootDir, maxBackups, { fs: fsImpl, onEvent })
    onEvent('pre-update-backup-created', {
      reason: manifest.reason,
      dir: path.basename(backupDir),
      files: entries.length
    })
    return { ok: true, skipped: false, backupDir, files: entries.map(e => e.path) }
  } catch (error) {
    try { fsImpl.rmSync(stagingDir, { recursive: true, force: true }) } catch {}
    const msg = safeError(error)
    onEvent('pre-update-backup-failed', { reason: String(reason || 'migration').slice(0, 100), error: msg })
    return { ok: false, skipped: false, error: msg, backupDir: null, files: [] }
  }
}

module.exports = {
  BACKUP_PREFIX,
  DEFAULT_MAX_BACKUPS,
  createBackup,
  listBackups,
  rotateBackups,
  verifyBackupIntegrity
}

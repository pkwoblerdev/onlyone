'use strict'

// The tour is not a migration. Capture the origin before Store/Chromium populate
// an empty directory. Later reads use the existing loaders' verdicts, never open
// providers or decode a user's settings just to decide what to show.
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const RECEIPT = 'intro-receipt.bin'
const DEFER = Object.freeze({ ok: false, code: 'deferred' })

function originOf(dir, legacyDir) {
  try {
    const stat = fs.lstatSync(dir, { bigint: true })
    if (!stat.isDirectory() || (legacyDir && fs.lstatSync(legacyDir, { throwIfNoEntry: false }))) return null
    const entries = fs.readdirSync(dir).filter(name => !/^(?:SingletonLock|SingletonCookie|SingletonSocket|lockfile)$/.test(name))
    const settings = fs.lstatSync(path.join(dir, '1code-settings.json'), { throwIfNoEntry: false })
    if (settings && (!settings.isFile() || settings.size < 2)) return null
    if (!settings && entries.some(name => name !== RECEIPT)) return null
    return { dev: stat.dev, ino: stat.ino, fresh: !entries.length }
  } catch { return null } // missing, denied or ambiguous is never a new user
}

// Only the running executable's version counts, never an update feed, download,
// or renderer-supplied "new version". Unsupported labels are not auto-dismissed.
function release(version) {
  if (typeof version !== 'string' || version.length > 100) return null
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)(?:\.(\d+))?)?(?:\+[\w.-]+)?$/.exec(version)
  if (!m) return null
  const order = [Number(m[1]), Number(m[2]), Number(m[3]), ['alpha', 'beta', 'rc', undefined].indexOf(m[4]), Number(m[5] || 0)]
  return order.every(Number.isSafeInteger) ? order : null
}

function seenAtOrAfter(stored, current) {
  const part = stored.findIndex((value, i) => value !== current[i])
  return part < 0 || stored[part] > current[part]
}

function healthy(status) {
  if (!['unreadable', 'corrupt', 'blocked', 'keyLost'].every(key => Array.isArray(status?.[key]) && !status[key].length)) return false
  if ('recovery' in status && (!status.recovery || typeof status.recovery !== 'object' ||
    Array.isArray(status.recovery) || Object.keys(status.recovery).length)) return false
  return !status.degraded && !status.migrating && !status.readOnly
}

function createIntroState({ dir, legacyDir, version, safeStorage, profileReady, integrity, storageEvents = () => [] }) {
  const origin = originOf(dir, legacyDir)
  const running = release(version)
  const file = path.join(dir, RECEIPT)
  let offered = false
  let saving = false

  // Some older bulk-store builds reported partial reads and retained migrations
  // as events rather than integrity flags. Delay until the next clean start.
  function ready() {
    if (!origin || !running || profileReady() !== true || !healthy(integrity())) return false
    for (const kind of storageEvents()) {
      if (/^(?:shard-unreadable|migration-unreadable|migration-source-retained|migration-pending|.*-failed)$/.test(kind)) return false
    }
    const root = fs.lstatSync(dir, { bigint: true })
    return root.isDirectory() && root.ino === origin.ino && root.dev === origin.dev
  }

  function readBytes() {
    const info = fs.lstatSync(file, { throwIfNoEntry: false })
    if (!info) return null
    if (!info.isFile() || !info.size || info.size > 4096) throw Error('invalid receipt')
    return fs.readFileSync(file)
  }

  async function readReceipt() {
    const bytes = readBytes()
    if (!bytes) return null
    const { result } = await safeStorage.decryptStringAsync(bytes)
    const value = JSON.parse(result)
    if (value?.schema !== 1 || !release(value.version)) throw Error('unknown receipt')
    return value.version
  }

  async function current() {
    try {
      if (!ready() || await safeStorage.isAsyncEncryptionAvailable() !== true) return DEFER
      const previous = await readReceipt()
      if (!ready()) return DEFER
      const seen = previous !== null && seenAtOrAfter(release(previous), running)
      offered = !seen
      return { ok: true, mode: origin.fresh && !previous ? 'welcome' : 'whats-new', version, seen }
    } catch { return DEFER }
  }

  async function acknowledge(requested) {
    if (!offered || requested !== version || saving) return DEFER
    saving = true
    let staged
    try {
      const before = readBytes()
      const currentState = await current()
      if (!currentState.ok || currentState.seen) return DEFER
      const text = JSON.stringify({ schema: 1, version })
      const bytes = await safeStorage.encryptStringAsync(text)
      if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 4096) return DEFER
      const decoded = await safeStorage.decryptStringAsync(bytes)
      if (decoded.result !== text || !ready()) return DEFER
      const temp = file + '.' + randomUUID() + '.tmp'
      const fd = fs.openSync(temp, 'wx', 0o600)
      staged = temp
      try {
        fs.writeFileSync(fd, bytes)
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
      if (!fs.readFileSync(temp).equals(bytes)) return DEFER
      // A newer notice or an unreadable receipt arriving during the OS crypto
      // prompt must survive unchanged. There are no awaits between check and swap.
      const now = readBytes()
      if (now ? !before || !now.equals(before) : before) return DEFER
      fs.renameSync(temp, file)
      staged = null
      if (!fs.readFileSync(file).equals(bytes)) return DEFER
      offered = false
      return { ok: true }
    } catch { return { ok: false, code: 'not-saved' } }
    finally {
      saving = false
      if (staged) { try { fs.unlinkSync(staged) } catch { /* only our encrypted staging file */ } }
    }
  }

  function register(ipcMain, isMainAppSender) {
    ipcMain.handle('get-intro-state', event => isMainAppSender(event) ? current() : DEFER)
    ipcMain.handle('acknowledge-intro', (event, value) => isMainAppSender(event) ? acknowledge(value) : DEFER)
  }

  return { current, acknowledge, register }
}

module.exports = { createIntroState }

'use strict'
// Pure filesystem helper for legacy (%APPDATA%\1code) -> fresh (%APPDATA%\onlyone)
// profile inspection. Fail-closed on read errors, distinguishes startup-only
// boilerplate (Chromium caches, logs/, empty {} 1code-settings.json, empty data/)
// from real user data, and preserves old Local Storage profiles in legacy.
const path = require('node:path')

const USER_DATA_FILES = new Set([
  '1code-settings.before-data-split.json',
  'intro-receipt.bin',
  'mods.json',
  'lessons.json',
  'ui-widgets.json',
  'project-wisdom.json',
  'ui-config.json',
  'ultra-layout.json',
  'session-tasks.json',
  'oauth-tokens.json',
  'remote-control.json',
  'conversations.json',
  '1code-conversations.json',
  '1code-history.json',
  'schedules.json',
  'projects.json',
  'mcp.json',
  'config.json'
])

const USER_DATA_DIRS = new Set([
  'data',
  'desks',
  'desk',
  'designs',
  'design',
  'design-handoffs',
  'schedules',
  'runs',
  'tasks',
  'archive',
  'skill-packs',
  'plugins',
  'artifacts',
  'undo',
  'pasted',
  'video-analysis',
  'settings-corrupt',
  'checkpoints',
  'mods',
  'skills',
  'knowledge',
  'agents',
  'workspaces'
])

// Startup-only boilerplate created by Chromium/Electron or OnlyOne startup logs
// before any user data exists. Anything outside this set, USER_DATA_DIRS, and
// an empty {} 1code-settings.json is conservatively treated as user data.
const SHELL_ENTRIES = new Set([
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GraphiteDawnCache',
  'ShaderCache',
  'GrShaderCache',
  'Network',
  'Session Storage',
  'blob_storage',
  'Dictionaries',
  'Shared Dictionary',
  'Crashpad',
  'Partitions',
  'VideoDecodeStats',
  'WebStorage',
  'Local State',
  'Preferences',
  'Network Persistent State',
  'TransportSecurity',
  'Trust Tokens',
  'Trust Tokens-journal',
  'DIPS',
  'DIPS-wal',
  'DIPS-shm',
  'SharedStorage',
  'SharedStorage-wal',
  'lockfile',
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'First Run',
  'Last Version',
  'logs',
  'command-logs',
  'stream-debug.log'
])

const CHROMIUM_STORAGE_DIRS = new Set(['Local Storage', 'IndexedDB'])

function inspectSettingsFile(file, nodeFs) {
  let raw
  try {
    raw = nodeFs.readFileSync(file, 'utf8')
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'absent'
    return 'unreadable'
  }
  const trimmed = String(raw || '').trim()
  if (!trimmed) return 'empty'
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.keys(parsed).length === 0) {
      return 'empty'
    }
    return 'has-data'
  } catch {
    // Non-JSON / encrypted / partially written settings file: fail closed.
    return 'has-data'
  }
}

function inspectChromiumStorageDir(full, nodeFs, isLegacy) {
  let children
  try {
    const st = nodeFs.lstatSync(full)
    if (!st.isDirectory()) return 'has-data'
    children = nodeFs.readdirSync(full)
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'empty'
    return 'unreadable'
  }
  if (children.length === 0) return 'empty'
  if (isLegacy) return 'has-data'
  // In fresh, Electron creates Local Storage/leveldb with LOCK/LOG/CURRENT/MANIFEST
  // and a tiny empty .log even on a blank start. Any .ldb file or large .log (> 4 KiB)
  // or non-empty IndexedDB database counts conservatively as user data.
  if (path.basename(full) === 'IndexedDB') return 'has-data'
  const leveldb = path.join(full, 'leveldb')
  try {
    const ldbStat = nodeFs.lstatSync(leveldb)
    if (!ldbStat.isDirectory()) return 'has-data'
    const files = nodeFs.readdirSync(leveldb)
    for (const f of files) {
      if (f.endsWith('.ldb')) return 'has-data'
      if (f.endsWith('.log')) {
        const st = nodeFs.lstatSync(path.join(leveldb, f))
        if (st.size > 4096) return 'has-data'
      }
    }
    return 'empty'
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'empty'
    return 'unreadable'
  }
}

function inspectProfileDir(dir, nodeFs, { isLegacy = false } = {}) {
  if (!dir || !nodeFs) return { state: 'unreadable', error: 'invalid-args' }
  let stat
  try {
    stat = nodeFs.lstatSync(dir)
  } catch (err) {
    if (err && err.code === 'ENOENT') return { state: 'missing' }
    return { state: 'unreadable', error: err?.code || err?.message || 'stat-failed' }
  }
  if (!stat.isDirectory()) return { state: 'unreadable', error: 'not-directory' }

  let entries
  try {
    entries = nodeFs.readdirSync(dir)
  } catch (err) {
    return { state: 'unreadable', error: err?.code || err?.message || 'readdir-failed' }
  }
  if (entries.length === 0) return { state: 'empty' }

  for (const name of entries) {
    if (name === '1code-settings.json') {
      const s = inspectSettingsFile(path.join(dir, name), nodeFs)
      if (s === 'unreadable') return { state: 'unreadable', error: 'settings-read-failed' }
      if (s === 'has-data') return { state: 'has-data', marker: name }
      continue
    }
    if (USER_DATA_FILES.has(name)) return { state: 'has-data', marker: name }
    if (USER_DATA_DIRS.has(name)) {
      const full = path.join(dir, name)
      try {
        const subStat = nodeFs.lstatSync(full)
        if (!subStat.isDirectory()) return { state: 'has-data', marker: name }
        const children = nodeFs.readdirSync(full)
        if (children.length > 0) return { state: 'has-data', marker: name }
      } catch (err) {
        if (err && err.code === 'ENOENT') continue
        return { state: 'unreadable', error: err?.code || err?.message || 'marker-read-failed' }
      }
      continue
    }
    if (CHROMIUM_STORAGE_DIRS.has(name)) {
      const s = inspectChromiumStorageDir(path.join(dir, name), nodeFs, isLegacy)
      if (s === 'unreadable') return { state: 'unreadable', error: 'chromium-storage-read-failed' }
      if (s === 'has-data') return { state: 'has-data', marker: name }
      continue
    }
    if (!SHELL_ENTRIES.has(name)) {
      return { state: 'has-data', marker: name }
    }
  }
  return { state: 'shell-only' }
}

function hasProfileData(dir, nodeFs, options) {
  const res = inspectProfileDir(dir, nodeFs, options)
  return res.state === 'has-data' || res.state === 'unreadable'
}

module.exports = {
  inspectProfileDir,
  hasProfileData,
  USER_DATA_FILES,
  USER_DATA_DIRS,
  SHELL_ENTRIES
}

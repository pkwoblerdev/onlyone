'use strict'
// A local, metadata-only view. A schema is an identifier, never a URL to fetch.
// No plugin entry points, commands, MCP configs or skill bodies enter the result.
const fs = require('node:fs/promises')
const path = require('node:path')
const { parseSkillMd } = require('./skill-packs.js')

const SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
const MAX_MANIFEST = 64 * 1024
const MAX_HEADER = 16 * 1024
const MAX_ENTRIES = 64

function validName(value, dots) {
  return typeof value === 'string' && value.length <= 64 &&
    /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value) &&
    !value.includes('..') && !value.includes('--') && (dots || !value.includes('.'))
}

function validMetadata(pkg) {
  if (!validName(pkg.name, true)) return false
  for (const key of ['version', 'description', 'homepage', 'repository', 'license']) {
    if (key in pkg && typeof pkg[key] !== 'string') return false
  }
  if ('keywords' in pkg && (!Array.isArray(pkg.keywords) || !pkg.keywords.every(word => typeof word === 'string'))) return false
  if ('author' in pkg) {
    if (!pkg.author || typeof pkg.author !== 'object' || Array.isArray(pkg.author)) return false
    if (!Object.entries(pkg.author).every(([key, value]) => ['name', 'email', 'url'].includes(key) && typeof value === 'string')) return false
  }
  return true
}

function label(value, max) {
  const clean = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()
  const chars = Array.from(clean)
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : clean
}

async function checkDirectory(dir) {
  if (!(await fs.lstat(dir)).isDirectory()) throw new Error('invalid directory')
}

async function readText(file, limit, prefixOnly = false) {
  // lstat rejects symbolic links. Bound reads even if the file grows.
  if (!(await fs.lstat(file)).isFile()) throw new Error('invalid file')
  const handle = await fs.open(file, 'r')
  try {
    const bytes = Buffer.alloc(limit + 1)
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    if (!prefixOnly && bytesRead > limit) throw new Error('manifest too large')
    return bytes.toString('utf8', 0, Math.min(bytesRead, limit)).replace(/^\uFEFF/, '')
  } finally {
    await handle.close()
  }
}

async function readSkill(dir, name) {
  if (!validName(name, false)) return null
  const folder = path.join(dir, name)
  await checkDirectory(folder)
  const header = await readText(path.join(folder, 'SKILL.md'), MAX_HEADER, true)
  const { meta } = parseSkillMd(header)
  if (meta.name !== name || !meta.description) return null
  const description = label(meta.description, 200)
  return description ? { name, description } : null
}

// null is reserved for native packages, which still go through their own
// strict validator. An unknown portable version must never fall back to it.
async function previewAgentSkills(root) {
  await checkDirectory(root)
  const pkg = JSON.parse(await readText(path.join(root, 'plugin.json'), MAX_MANIFEST))
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('invalid manifest')
  if (!Object.hasOwn(pkg, '$schema')) return null
  if (pkg.$schema !== SCHEMA) throw Object.assign(new Error('unsupported schema'), { code: 'unsupported-package' })
  if (!validMetadata(pkg)) throw new Error('invalid package metadata')

  const preview = { format: 'agent-plugins/1.0.0', name: pkg.name, version: label(pkg.version || '', 64), skills: [], omitted: 0 }
  const folder = path.join(root, 'skills')
  try {
    await checkDirectory(folder)
  } catch (error) {
    if (error.code === 'ENOENT') return preview
    throw error
  }
  let count = 0
  for await (const entry of await fs.opendir(folder)) {
    if (++count > MAX_ENTRIES) throw Object.assign(new Error('preview limit'), { code: 'preview-limit' })
    if (!entry.isDirectory()) continue
    // A malformed skill cannot invalidate independently readable entries.
    const skill = await readSkill(folder, entry.name).catch(() => null)
    if (skill) preview.skills.push(skill)
    else preview.omitted++
  }
  preview.skills.sort((a, b) => a.name.localeCompare(b.name, 'en'))
  return preview
}

module.exports = { previewAgentSkills }

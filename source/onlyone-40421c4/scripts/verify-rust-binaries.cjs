'use strict'

const fs = require('node:fs')
const { createHash } = require('node:crypto')
const path = require('node:path')

const CRATES = [
  { name: 'onlyone-sandbox', exe: 'onlyone-sandbox.exe', pin: 'ONLYONE_SANDBOX_SHA256' },
  { name: 'onlyone-fs', exe: 'onlyone-fs.exe', pin: 'ONLYONE_FS_SHA256' }
]

function collectSources(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) collectSources(full, out)
    else if (entry.isFile() && entry.name.endsWith('.rs')) out.push(full)
  }
  return out
}

// Cargo and rustup also consult local configuration above the crate. Include
// repo-owned candidates only: this is a freshness check, not build provenance.
function configurationInputs(root, crateDir) {
  const inputs = []
  for (let dir = crateDir; ; dir = path.dirname(dir)) {
    inputs.push(
      path.join(dir, '.cargo', 'config.toml'),
      path.join(dir, '.cargo', 'config'),
      path.join(dir, 'rust-toolchain.toml'),
      path.join(dir, 'rust-toolchain')
    )
    if (dir === root) return inputs
  }
}

const statFile = file => {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  return stat?.isFile() ? stat : null
}

function verifyRustFreshness(root = path.join(__dirname, '..')) {
  root = path.resolve(root)
  const relative = file => path.relative(root, file)
  const errors = []
  for (const crate of CRATES) {
    const crateDir = path.join(root, 'tools', 'rust', crate.name)
    const exePath = path.join(crateDir, 'target', 'release', crate.exe)
    const exe = statFile(exePath)
    if (!exe) {
      errors.push(`Отсутствует скомпилированный бинарник: ${relative(exePath)}. Выполните cargo build --release --locked в ${relative(crateDir)}.`)
      continue
    }

    const required = ['Cargo.toml', 'Cargo.lock'].map(name => path.join(crateDir, name))
    const missing = required.filter(file => !statFile(file))
    if (missing.length) {
      errors.push(`Для проверки ${relative(exePath)} отсутствуют: ${missing.map(relative).join(', ')}. Восстановите файлы из репозитория.`)
      continue
    }

    const inputs = [
      ...required,
      path.join(crateDir, 'build.rs'),
      ...configurationInputs(root, crateDir),
      ...collectSources(path.join(crateDir, 'src'))
    ]

    const newer = inputs.find(file => statFile(file)?.mtimeMs > exe.mtimeMs)
    if (newer) {
      errors.push(`Бинарник устарел (${relative(exePath)} старше ${relative(newer)}). Выполните cargo build --release --locked в ${relative(crateDir)}.`)
    }
  }
  return errors
}

// Pins come from the trusted build job, NEVER from the local files being
// checked. This verifies artifact identity, not a signature or source provenance.
function verifyHashes(root, locate, env) {
  const errors = []
  for (const crate of CRATES) {
    const file = locate(crate)
    const display = path.relative(root, file)
    const expected = env[crate.pin]
    if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/i.test(expected)) {
      errors.push('Для ' + display + ' нужен доверенный SHA-256 (' + crate.pin + ').')
      continue
    }
    try {
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
        errors.push('Отсутствует обычный файл ' + display)
        continue
      }
      const actual = createHash('sha256').update(fs.readFileSync(file)).digest('hex')
      if (actual !== expected.toLowerCase()) errors.push('SHA-256 не совпадает: ' + display)
    } catch (error) {
      errors.push('Не удалось проверить SHA-256: ' + display + ' (' + error.code + ')')
    }
  }
  return errors
}

function verifyRustBinaries(root = path.join(__dirname, '..'), env = process.env) {
  const errors = verifyRustFreshness(root)
  if (errors.length) return errors
  return verifyHashes(root, crate => path.join(root, 'tools', 'rust', crate.name, 'target', 'release', crate.exe), env)
}

function verifyPackagedRustBinaries(appOutDir, env = process.env) {
  return verifyHashes(appOutDir, crate => path.join(appOutDir, 'resources', 'bin', crate.exe), env)
}

if (require.main === module) {
  const errors = verifyRustBinaries()
  if (errors.length > 0) {
    for (const err of errors) console.error('ОШИБКА:', err)
    process.exit(1)
  }
  console.log('ok rust binaries fresh and SHA-256 verified')
}

module.exports = { verifyRustBinaries, verifyRustFreshness, verifyPackagedRustBinaries, CRATES }

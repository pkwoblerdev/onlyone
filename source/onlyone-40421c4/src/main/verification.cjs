'use strict'

// Что считать проверкой результата. Одно определение на приёмку хода (`hasDeterministicProof`) и замок доски
// (`agent-board.updateItem`): расхождись они, пункт доски закрывался бы по одним правилам, а ход — по другим.
const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')

// Только настоящие запуски тестов и линтеров. «git checkout test-branch», «echo test», «cat tests/fixture.json» —
// не проверки, хотя содержат слово.
function isVerificationCommand(raw) {
  const s = String(raw == null ? '' : raw).trim().toLowerCase()
  if (!s) return false
  // A shell chain may hide a failed test or mutate files after it.
  if (/[\r\n;&|<>`]|\$\(/.test(s)) return false
  if (/^npm\s+(test|t\b|run\s+(test|lint|check|verify|typecheck))\b/.test(s)) return true
  // `./tests/x.cjs` — тот же запуск, что `tests/x.cjs`: префикс `./` не меняет
  // сути и раньше молча лишал требование доказательства (break-4 Н10).
  if (/^node\s+(?:\.\/)?(tests?\/|[a-z0-9_\-\\/]*tests?[a-z0-9_\-]*\.(cjs|mjs|js))\b/.test(s)) return true
  if (/^npx\s+(jest|vitest|mocha|pytest|tsc|eslint)\b/.test(s)) return true
  if (/^(pytest|vitest|jest|mocha|cargo\s+test|go\s+test)\b/.test(s)) return true
  return false
}

// Есть ли у проекта команда проверки, которой агент мог бы закрыть работу. Замок «нет зелёных тестов — нет «сделано»»
// включается только там, где такая команда есть: иначе закрыть пункт было бы нечем.
function projectHasTests(roots) {
  for (const root of Array.isArray(roots) ? roots : []) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
      const script = String(pkg && pkg.scripts && pkg.scripts.test || '')
      if (script && !/no test specified/i.test(script)) return true
    } catch { /* нет package.json или он не читается: смотрим другие признаки */ }
    for (const marker of ['Cargo.toml', 'go.mod', 'pytest.ini']) {
      try { if (fs.statSync(path.join(root, marker)).isFile()) return true } catch { /* нет такого файла */ }
    }
  }
  return false
}

// A criterion may declare a single technical check in advance. Bind it
// to the actual verified working directory, not just to a command family.
// Only the digest is stored with the plan (paths/command may be sensitive).
function commandVerificationKey(input) {
  const command = typeof input?.command === 'string' ? input.command.trim() : ''
  const cwd = typeof input?.cwd === 'string' ? input.cwd.trim() : ''
  if (command.length > 2000 || cwd.length > 400 || !cwd || /[\0\r\n]/.test(cwd) || !isVerificationCommand(command)) return null
  let folder = path.posix.normalize(cwd.replace(/\\/g, '/')).replace(/\/$/, '') || '/'
  if (process.platform === 'win32') folder = folder.toLowerCase()
  return createHash('sha256').update(JSON.stringify(['command-exit-v1', command, folder])).digest('hex')
}

function designVerificationKey(input) {
  const name = typeof input?.path === 'string' ? input.path.trim() : ''
  if (!name || name.length > 400 || /[\0\r\n]/.test(name)) return null
  const file = path.posix.normalize(name.replace(/\\/g, '/'))
  return createHash('sha256').update(JSON.stringify(['design-check-v1', file])).digest('hex')
}

function plannedVerificationKey(input) {
  if (input?.tool === 'dc_check') return designVerificationKey(input)
  if (input?.tool === 'run_command' || input?.tool === undefined) return commandVerificationKey(input)
  return null
}

module.exports = { isVerificationCommand, commandVerificationKey, designVerificationKey, plannedVerificationKey, projectHasTests }

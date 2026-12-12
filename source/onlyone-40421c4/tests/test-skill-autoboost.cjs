'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const {
  BUILTIN_LOADOUTS,
  detectLoadout,
  createSkillAutoboost
} = require('../src/main/skill-autoboost.cjs')

const {
  validatePackage,
  createModsV2,
  runScenarios
} = require('../src/main/mods-v2.cjs')

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok     ${name}`)
  } catch (err) {
    failed++
    console.error(`ПРОВАЛ [${name}]: ${err && err.stack ? err.stack : err}`)
  }
}

// 1. BUILTIN_LOADOUTS completeness
check('BUILTIN_LOADOUTS содержит 4 комплекта', () => {
  const ids = BUILTIN_LOADOUTS.map(l => l.id)
  assert.deepEqual(ids, ['project-explore', 'verify-fix', 'ui-polish', 'security-audit'])
  assert.equal(BUILTIN_LOADOUTS.find(l => l.id === 'project-explore').name, 'Разбор проекта')
  assert.equal(BUILTIN_LOADOUTS.find(l => l.id === 'verify-fix').name, 'Проверка и фикс')
  assert.equal(BUILTIN_LOADOUTS.find(l => l.id === 'ui-polish').name, 'Интерфейс и блоки')
  assert.equal(BUILTIN_LOADOUTS.find(l => l.id === 'security-audit').name, 'Безопасность и аудит')
  for (const loadout of BUILTIN_LOADOUTS) {
    assert.ok(Array.isArray(loadout.skillIds) && loadout.skillIds.length >= 2, `loadout ${loadout.id} has skillIds`)
  }
})

// 2. detectLoadout
check('detectLoadout подбирает комплект по тексту и файлам', () => {
  assert.equal(detectLoadout('Изучи архитектуру проекта и найди модули', []).id, 'project-explore')
  assert.equal(detectLoadout('Исправь падающий тест и проверь сборку', ['tests/test-foo.cjs']).id, 'verify-fix')
  assert.equal(detectLoadout('Поправь вёрстку и отступы кнопок', ['src/renderer/tokens.css']).id, 'ui-polish')
  assert.equal(detectLoadout('Проверь безопасность IPC и XSS', ['src/main/plugins-ipc.cjs']).id, 'security-audit')
  const fallback = detectLoadout('', [])
  assert.ok(fallback && fallback.id, 'пустой ввод возвращает комплект по умолчанию')
})

// 3. XP, level, wins/losses, trend, rank, persistence
check('recordTurnOutcome начисляет XP, уровень, тренд и сохраняет прогресс', () => {
  const store = new Map()
  const readSecure = (key, fallback) => (store.has(key) ? JSON.parse(store.get(key)) : fallback)
  const writeSecure = (key, val) => store.set(key, JSON.stringify(val))

  const boost = createSkillAutoboost({ readSecure, writeSecure })
  assert.equal(boost.getState().enabled, true)

  const out1 = boost.recordTurnOutcome({
    loadoutId: 'verify-fix',
    skillIds: ['systematic-debugging', 'verification-before-completion'],
    passedChecks: 3,
    failedChecks: 0,
    savedTokens: 1200
  })
  assert.ok(out1.xpAwarded > 0)

  // Повторный успешный ход выводит XP за 100 -> level >= 2
  boost.recordTurnOutcome({
    loadoutId: 'verify-fix',
    skillIds: ['systematic-debugging'],
    passedChecks: 5,
    failedChecks: 0,
    savedTokens: 2000
  })

  const state = boost.getState()
  const dbg = state.skills['systematic-debugging']
  assert.ok(dbg, 'прогресс скилла сохранён')
  assert.equal(dbg.level, 1 + Math.floor(dbg.xp / 100))
  assert.ok(dbg.level >= 2, `ожидался level >= 2, получено ${dbg.level}`)
  assert.equal(dbg.wins, 2)
  assert.equal(dbg.losses, 0)
  assert.equal(dbg.trend, 'up')
  assert.ok(['S', 'A', 'B'].includes(dbg.rank), `ожидался повышенный ранг, получено ${dbg.rank}`)

  // Провальный ход увеличивает losses и снижает тренд
  boost.recordTurnOutcome({
    loadoutId: 'verify-fix',
    skillIds: ['flaky-skill'],
    passedChecks: 0,
    failedChecks: 2,
    savedTokens: 0
  })
  const flaky = boost.getState().skills['flaky-skill']
  assert.equal(flaky.wins, 0)
  assert.equal(flaky.losses, 1)
  assert.equal(flaky.trend, 'down')

  // Восстановление из readSecure
  const restored = createSkillAutoboost({ readSecure, writeSecure })
  assert.equal(restored.getState().skills['systematic-debugging'].xp, dbg.xp)
  assert.equal(restored.getState().skills['systematic-debugging'].level, dbg.level)

  // Ручной выбор комплекта и переключение enabled
  const sel = restored.selectLoadout('security-audit')
  assert.equal(sel.ok, true)
  assert.equal(restored.getState().activeLoadoutId, 'security-audit')
  const tog = restored.toggle(false)
  assert.equal(tog.ok, true)
  assert.equal(restored.getState().enabled, false)
})

// 4. mods-v2.cjs scenario (М-5)
check('mods-v2.cjs поддерживает scenario с условием и boost_skills / select_loadout', () => {
  const modPkg = validatePackage({
    format: 'onlyone.mod',
    apiVersion: 2,
    id: 'onlyone.autoboost-scenarios',
    name: 'Autoboost Scenarios',
    version: '1.0.0',
    permissions: ['skills.suggest'],
    scenarios: [
      {
        id: 'boost-on-fail',
        name: 'Boost Verification',
        condition: { event: 'turn_end', minFailedChecks: 1 },
        action: { type: 'boost_skills', skillIds: ['systematic-debugging'], xpBonus: 25 }
      },
      {
        id: 'select-ui-on-css',
        name: 'Select UI Polish',
        condition: { event: 'turn_start', filePattern: '*.css' },
        action: { type: 'select_loadout', loadoutId: 'ui-polish' }
      }
    ]
  })
  assert.equal(modPkg.scenarios.length, 2)

  // Без разрешения skills.suggest валидация падает
  assert.throws(() => validatePackage({
    format: 'onlyone.mod',
    apiVersion: 2,
    id: 'onlyone.no-perm',
    name: 'No Perm',
    version: '1.0.0',
    permissions: [],
    scenarios: [
      {
        id: 's1',
        name: 'S1',
        condition: { event: 'turn_start' },
        action: { type: 'select_loadout', loadoutId: 'verify-fix' }
      }
    ]
  }), /permission-mismatch/)

  const startRes = runScenarios('turn_start', {
    mods: [{ enabled: true, package: modPkg }],
    files: ['src/renderer/tokens.css']
  })
  assert.equal(startRes.selectedLoadout, 'ui-polish')
  assert.equal(startRes.boostedSkills.length, 0)

  const endRes = runScenarios('turn_end', {
    mods: [{ enabled: true, package: modPkg }],
    failedChecks: 2
  })
  assert.equal(endRes.boostedSkills.length, 1)
  assert.deepEqual(endRes.boostedSkills[0].skillIds, ['systematic-debugging'])
  assert.equal(endRes.boostedSkills[0].xpBonus, 25)

  // createModsV2 интеграция
  let saved = null
  const service = createModsV2({ storage: { load: () => saved, save: v => { saved = v } } })
  const prev = service.preview({ package: modPkg })
  assert.equal(prev.ok, true)
  assert.equal(service.commit(prev.token).ok, true)
  assert.equal(service.scenarios().length, 1 + 1)
  const svcRun = service.runScenarios('turn_start', { files: ['app.css'] })
  assert.equal(svcRun.selectedLoadout, 'ui-polish')
})

// 5. IPC isolation & preload wiring
check('main.js и preload.js подключают skill-autoboost с защитой isMainAppSender', () => {
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload', 'preload.js'), 'utf8')

  for (const ch of ['skill-autoboost:state', 'skill-autoboost:select-loadout', 'skill-autoboost:toggle']) {
    const idx = mainSrc.indexOf(`ipcMain.handle('${ch}'`)
    assert.ok(idx >= 0, `канал ${ch} зарегистрирован в main.js`)
    const slice = mainSrc.slice(idx, idx + 250)
    assert.ok(slice.includes('isMainAppSender(event)'), `канал ${ch} проверяет isMainAppSender(event)`)
  }
  assert.ok(preloadSrc.includes('skillAutoboostState'))
  assert.ok(preloadSrc.includes('skillAutoboostSelect'))
  assert.ok(preloadSrc.includes('skillAutoboostToggle'))
})

console.log(JSON.stringify({ ok: failed === 0, passed, failed }))
process.exit(failed ? 1 : 0)

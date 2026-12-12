'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')

const autoboost = require('../src/main/skill-autoboost.cjs')
const modsV2 = require('../src/main/mods-v2.cjs')
const pluginInstall = require('../tools/plugin/install.cjs')
const WidgetsSlot = require('../src/renderer/widgets-slot.js')

test('REA-MB-1: skill-autoboost resists prototype keys, nulls, Inf, duplicate skills, and bad toggle', () => {
  const svc = autoboost.createSkillAutoboost({
    readSecure: () => ({
      enabled: true,
      activeLoadoutId: 'verify-fix',
      totalTurns: Infinity,
      skills: {
        toString: null,
        'valid-skill': { xp: Infinity, wins: 1e20, losses: -5 }
      }
    }),
    writeSecure: () => {}
  })

  assert.doesNotThrow(() => svc.onTurnStart(null))
  const outcome = svc.recordTurnOutcome({
    skillIds: ['toString', 'constructor', 'dup-skill', 'dup-skill', '   '],
    passedChecks: 1,
    xpBonus: Infinity
  })
  assert.equal(outcome.ok, true)
  assert.deepEqual(outcome.skills.map(s => s.id), ['dup-skill'])
  assert.equal(Number.isFinite(outcome.skills[0].xp), true)
  assert.doesNotThrow(() => svc.recordTurnOutcome(null))

  const badToggle = svc.toggle(null)
  assert.equal(badToggle.ok, false)
  assert.equal(badToggle.code, 'invalid-enabled')
  assert.equal(svc.getState().enabled, true)

  const json = JSON.parse(JSON.stringify(svc.getState()))
  assert.equal(typeof json.totalTurns, 'number')
  assert.equal(typeof json.skills['dup-skill'].xp, 'number')
})

test('REA-MB-2: mods-v2 validates scenarios without duplicates or prototype skill IDs', () => {
  assert.throws(() => {
    modsV2.validatePackage({
      format: 'onlyone.mod',
      apiVersion: 2,
      id: 'bad-scenario-mod',
      name: 'Bad',
      version: '1.0.0',
      permissions: ['skills.suggest'],
      scenarios: [{
        id: 's1',
        action: { type: 'boost_skills', skillIds: ['toString'] }
      }]
    })
  }, /invalid-scenario/)

  const clean = modsV2.validatePackage({
    format: 'onlyone.mod',
    apiVersion: 2,
    id: 'good-scenario-mod',
    name: 'Good',
    version: '1.0.0',
    permissions: ['skills.suggest'],
    scenarios: [{
      id: 's1',
      condition: { event: 'turn_end' },
      action: { type: 'boost_skills', skillIds: ['repo-map', 'repo-map'], xpBonus: 25 }
    }]
  })
  assert.deepEqual(clean.scenarios[0].action.skillIds, ['repo-map'])
})

test('REA-MB-3: plugin install cleans up target on failure and maps errors cleanly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oo-rea-mb-'))
  try {
    const profileDir = path.join(tmp, 'profile')
    const pluginDir = path.join(tmp, 'bad-plug')
    fs.mkdirSync(pluginDir, { recursive: true })
    // Missing manifest -> ENOENT/manifest error, nothing left in profile/plugins
    assert.throws(() => pluginInstall.installPlugin(pluginDir, { profileDir }), /manifest|ENOENT/i)
    assert.equal(fs.existsSync(path.join(profileDir, 'plugins')), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('REA-MB-4: widgets-slot maps backend skill-autoboost state and invokes preload IPCs', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/renderer/widgets-slot.js'), 'utf8')
  assert.equal(src.includes('skillAutoboostSelect'), true)
  assert.equal(src.includes('skillAutoboostToggle'), true)
  assert.equal(src.includes("'project-explore': 'project-review'"), true)

  // Verify create() accepts backend getState() shape directly
  const calls = []
  const listeners = {}
  const makeEl = tag => {
    const el = {
      tagName: tag.toUpperCase(),
      className: '',
      dataset: {},
      children: [],
      style: {},
      attrs: {},
      hidden: false,
      value: '',
      textContent: '',
      appendChild (c) { this.children.push(c); return c },
      setAttribute (k, v) { this.attrs[k] = String(v) },
      getAttribute (k) { return this.attrs[k] },
      addEventListener (ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn) }
    }
    Object.defineProperty(el, 'innerHTML', {
      get: () => '',
      set: () => { el.children = [] }
    })
    return el
  }
  const slot = WidgetsSlot.create({
    container: makeEl('div'),
    document: { createElement: makeEl },
    skillAutoboostState: {
      ok: true,
      enabled: false,
      activeLoadoutId: 'verify-fix',
      skills: {}
    },
    onLoadoutChange: next => calls.push(next)
  })
  assert.ok(slot)
})

'use strict'

const assert = require('node:assert/strict')
const {
  createCycle,
  planRework,
  evaluateFinalGate,
  shouldForceTeamDelegation
} = require('../src/main/agent-cycle')
const {
  buildGateRouterRequest,
  parseGateRouterVerdict
} = require('../src/main/decisions.cjs')

const cases = []
const check = (name, fn) => {
  cases.push(name)
  try {
    fn()
  } catch (err) {
    console.error('ПРОВАЛ ' + name + ': ' + err.message)
    process.exitCode = 1
  }
}

// 1. evaluateFinalGate with thin/balanced passes on clean deterministic checks without generative judge
check('thin profile passes on clean deterministic checks without generative judge', () => {
  const cycle = createCycle({ harnessProfile: 'thin' })
  assert.equal(cycle.harnessProfile, 'thin')

  const result = evaluateFinalGate({
    cycle,
    harnessProfile: 'thin',
    deterministicChecks: { passed: true, testsPassed: true, lintPassed: true, diffClean: true },
    answer: 'All checks passed.',
    task: 'Fix bug in parser'
  })

  assert.equal(result.verdict, 'pass')
  assert.equal(result.passed, true)
  assert.equal(result.needsRework, false)
  assert.equal(result.useGenerativeJudge, false)
  assert.equal(result.useDecisionRouter, false)
  assert.equal(result.gateMode, 'deterministic')
})

check('balanced profile passes on array of clean deterministic checks without generative judge', () => {
  const cycle = createCycle({ harnessProfile: 'balanced' })
  const result = evaluateFinalGate({
    cycle,
    harnessProfile: 'balanced',
    deterministicChecks: [
      { name: 'tests', passed: true, ok: true },
      { name: 'lint', passed: true, ok: true }
    ],
    answer: 'Done.',
    task: 'Update config'
  })

  assert.equal(result.verdict, 'pass')
  assert.equal(result.passed, true)
  assert.equal(result.useGenerativeJudge, false)
  assert.equal(result.useDecisionRouter, false)
  assert.equal(result.gateMode, 'deterministic')
})

// 2. evaluateFinalGate fails/requests rework on failed deterministic checks
check('thin/balanced profile requests rework on failed deterministic checks', () => {
  for (const profile of ['thin', 'balanced']) {
    const cycle = createCycle({ harnessProfile: profile })
    const result = evaluateFinalGate({
      cycle,
      harnessProfile: profile,
      deterministicChecks: {
        passed: false,
        testsPassed: false,
        gaps: ['npm test failed: 2 assertions']
      },
      answer: 'Done.',
      task: 'Fix bug'
    })

    assert.equal(result.verdict, 'rework')
    assert.equal(result.passed, false)
    assert.equal(result.needsRework, true)
    assert.equal(result.useGenerativeJudge, false)
    assert.equal(result.useDecisionRouter, false)
    assert.deepEqual(result.gaps, ['npm test failed: 2 assertions'])

    const rework = planRework(cycle, { gaps: result.gaps, harnessProfile: profile })
    assert.equal(rework.continue, true)
    assert.equal(rework.harnessProfile, profile)
  }
})

// 3. Ambiguous case routing via decisions.cjs buildGateRouterRequest / parseGateRouterVerdict
check('ambiguous case in thin/balanced routes through cheap decision router instead of generative judge', () => {
  const cycle = createCycle({ harnessProfile: 'balanced' })
  const result = evaluateFinalGate({
    cycle,
    harnessProfile: 'balanced',
    deterministicChecks: { ambiguous: true, verdict: 'unknown', gaps: ['no test script in repo'] },
    answer: 'Updated README and helper.',
    task: 'Update docs and helper'
  })

  assert.equal(result.verdict, 'ambiguous')
  assert.equal(result.ambiguous, true)
  assert.equal(result.useGenerativeJudge, false)
  assert.equal(result.useDecisionRouter, true)
  assert.equal(result.gateMode, 'decision_router')
  assert.ok(result.routerRequest, 'routerRequest must be built for ambiguous case')
  assert.ok(result.routerRequest.questions.verdict, 'routerRequest must include verdict choice question')
  assert.deepEqual(
    Object.keys(result.routerRequest.questions.verdict.criteria).sort(),
    ['ask_user', 'pass', 'rework']
  )
})

check('guided profile keeps strict multi-source/judge checks', () => {
  const cycle = createCycle({ harnessProfile: 'guided' })
  cycle.record({ source: 'plan', verdict: 'fail', gaps: ['step 2 open'] })

  const result = evaluateFinalGate({
    cycle,
    harnessProfile: 'guided',
    deterministicChecks: { passed: true },
    answer: 'Done.',
    task: 'Implement feature'
  })

  assert.equal(result.verdict, 'rework')
  assert.equal(result.needsRework, true)
  assert.equal(result.gateMode, 'multi_source')
  assert.equal(result.useGenerativeJudge, true)
  assert.equal(result.useDecisionRouter, false)
})

check('buildGateRouterRequest produces compact valid decisions payload', () => {
  const req = buildGateRouterRequest({
    model: 'inception/mercury-decide',
    task: 'Fix auth token refresh',
    summary: 'Updated refresh logic, tests not present in project',
    deterministicResult: { ambiguous: true, gaps: ['no tests'] }
  })

  assert.equal(req.ok, true)
  assert.equal(req.body.model, 'inception/mercury-decide')
  assert.equal(req.body.questions.verdict.type, 'choice')
  assert.ok(JSON.stringify(req.body).length < 4000, 'router payload should have minimal token overhead')
})

check('parseGateRouterVerdict handles endpoint response, direct choice, and invalid input', () => {
  const fromEndpoint = parseGateRouterVerdict({
    answers: {
      verdict: {
        type: 'choice',
        choice: 'pass',
        confidence: 0.91,
        probabilities: { pass: 0.91, rework: 0.07, ask_user: 0.02 }
      }
    }
  })
  assert.equal(fromEndpoint.ok, true)
  assert.equal(fromEndpoint.verdict, 'pass')
  assert.equal(fromEndpoint.confidence, 0.91)

  const fromRework = parseGateRouterVerdict({ choice: 'rework', confidence: 0.8 })
  assert.equal(fromRework.ok, true)
  assert.equal(fromRework.verdict, 'rework')

  const fromAsk = parseGateRouterVerdict('ask_user')
  assert.equal(fromAsk.ok, true)
  assert.equal(fromAsk.verdict, 'ask_user')

  const invalid = parseGateRouterVerdict({ answers: { verdict: { choice: 'bogus' } } })
  assert.equal(invalid.ok, false)
  assert.equal(invalid.verdict, 'unknown')
})

// 4. shouldForceTeamDelegation returns false for thin/balanced unless explicitly requested
check('shouldForceTeamDelegation returns false for thin and balanced unless explicitly requested', () => {
  assert.equal(shouldForceTeamDelegation({ harnessProfile: 'thin', explicitTeamRequest: false }), false)
  assert.equal(shouldForceTeamDelegation({ harnessProfile: 'balanced', explicitTeamRequest: false }), false)
  assert.equal(shouldForceTeamDelegation({ harnessProfile: 'guided', explicitTeamRequest: false }), false)
  assert.equal(shouldForceTeamDelegation({ harnessProfile: 'thin', explicitTeamRequest: true }), true)
  assert.equal(shouldForceTeamDelegation({ harnessProfile: 'balanced', explicitTeamRequest: true }), true)
})

const failed = cases.length && process.exitCode === 1 ? 'with errors' : 'ok'
console.log(`Deterministic gate: ${cases.length} checks, ${failed}`)

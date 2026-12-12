'use strict'
// АГ-8: сквозная передача явно выбранного навыка/контекста помощнику команды
// при assign_work и через send-message -> runCollab -> launch -> runAgentSlot.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
const cut = (from, to) => {
  const a = src.indexOf(from)
  const b = src.indexOf(to, a)
  if (a < 0 || b < 0) throw new Error('не найдено: ' + from)
  return src.slice(a, b)
}

const api = new Function(
  'const assignmentsByRequest = new Map()\n' +
  cut('function assignWorkSchema(helperCount) {', '// Тексты ролей команды') +
  '\nreturn { assignWorkSchema, recordAssignment, assignmentsByRequest }'
)()

let failed = 0
function check (name, fn) {
  try {
    fn()
    console.log('ok -', name)
  } catch (error) {
    failed++
    console.error('FAIL -', name, '\n', error)
  }
}

check('assignWorkSchema принимает skill у каждого назначения и recordAssignment его сохраняет', () => {
  const schema = api.assignWorkSchema(2)
  const props = schema.function.parameters.properties.assignments.items.properties
  assert.ok(props.skill && props.skill.type === 'string', 'в схеме assign_work есть поле skill')

  api.assignmentsByRequest.delete('r1')
  const res = api.recordAssignment('r1', {
    assignments: [{ agent: 2, task: 'проверить код', skill: 'code-audit' }]
  }, 2)
  assert.equal(res.success, true)
  const saved = api.assignmentsByRequest.get('r1').assignments[0]
  assert.equal(saved.skill, 'code-audit')
})

check('send-message и runCollab передают выбранный навык (selectedSkill / assignedSkill) до runAgentSlot и recordSkillRead', () => {
  assert.match(src, /resolveExplicitSkill\s*\(/, 'send-message разрешает явно выбранный skillId')
  assert.match(src, /assignedSkill\b/, 'launch передаёт назначенный помощнику навык в helperPayload')
  assert.match(src, /payload\.selectedSkill\?\.prompt/, 'runAgentSlot добавляет selectedSkill.prompt в roleParts')
  assert.match(src, /payload\.assignedSkill\?\.prompt/, 'runAgentSlot добавляет assignedSkill.prompt в roleParts')
  assert.match(src, /recordSkillRead\?\.\(\{\s*agentIndex:\s*slot\.index,\s*skillId:\s*payload\.selectedSkill\.id/, 'selectedSkill фиксируется в runContext.recordSkillRead')
  assert.match(src, /recordSkillRead\?\.\(\{\s*agentIndex:\s*slot\.index,\s*skillId:\s*payload\.assignedSkill\.id/, 'assignedSkill фиксируется в runContext.recordSkillRead')
})

console.log(JSON.stringify({ ok: failed === 0, failed }))
process.exit(failed ? 1 : 0)

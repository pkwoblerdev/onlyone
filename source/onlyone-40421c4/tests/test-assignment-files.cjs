'use strict'
// Граница файлов в параллельных поручениях команды (§3.1.1):
// если в assign_work для пишущего помощника задан непустой список files,
// диспетчер записи (write_file, edit_file, move_path, delete_path) разрешает
// запись только в эти файлы и отклоняет выход за пределы понятной ошибкой.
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

const { toolAllowedForAssignment } = require('../src/main/agent-quality')
const api = new Function(
  'require',
  'const path = require("node:path")\n' +
  'const workspaceRoots = () => ["D:\\\\repo"]\n' +
  cut('function readyFor(item, state)', 'function assignWorkSchema') +
  '\nreturn { readyFor, assignmentFileCheck }'
)(require)
api.toolAllowedForAssignment = toolAllowedForAssignment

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

check('два параллельных поручения с разными files запускаются вместе и изолированы по записи', () => {
  const partA = { agent: 2, task: 'править A', readOnly: false, after: [], files: ['src/a.js'] }
  const partB = { agent: 3, task: 'править B', readOnly: false, after: [], files: ['src/b.js'] }

  // Планировщик пускает оба параллельно
  const state = { done: new Set(), held: new Set(), blind: false, busy: 0, running: new Set() }
  assert.equal(api.readyFor(partA, state), true, 'первое поручение готово')
  state.busy++
  state.running.add(partA.agent)
  for (const f of partA.files) state.held.add(f)
  assert.equal(api.readyFor(partB, state), true, 'второе поручение с другим файлом идёт параллельно')

  const payloadA = { readOnlyAssignment: false, assignedFiles: partA.files }
  const payloadB = { readOnlyAssignment: false, assignedFiles: partB.files }

  for (const tool of ['write_file', 'edit_file', 'delete_path']) {
    assert.equal(api.assignmentFileCheck(tool, { path: 'src/a.js' }, payloadA).ok, true, `${tool} в свой файл A`)
    assert.equal(api.assignmentFileCheck(tool, { path: '.\\src\\a.js' }, payloadA).ok, true, `${tool} в свой файл A (Windows-путь)`)
    assert.equal(api.assignmentFileCheck(tool, { path: 'D:\\repo\\src\\a.js' }, payloadA).ok, true, `${tool} в свой файл A (абсолютный путь)`)

    const outOfBounds = api.assignmentFileCheck(tool, { path: 'src/b.js' }, payloadA)
    assert.equal(outOfBounds.ok, false, `${tool} из A в чужой файл B отклонён`)
    assert.equal(outOfBounds.success, false)
    assert.match(outOfBounds.error, /src\/b\.js|назначен|границ/i)

    assert.equal(api.assignmentFileCheck(tool, { path: 'src/b.js' }, payloadB).ok, true, `${tool} в свой файл B`)
    assert.equal(api.assignmentFileCheck(tool, { path: 'src/a.js' }, payloadB).ok, false, `${tool} из B в чужой файл A отклонён`)
  }
})

check('move_path проверяет и source, и destination', () => {
  const payload = { readOnlyAssignment: false, assignedFiles: ['src/a.js', 'src/a-new.js'] }
  assert.equal(api.assignmentFileCheck('move_path', { source: 'src/a.js', destination: 'src/a-new.js' }, payload).ok, true)

  const badDest = api.assignmentFileCheck('move_path', { source: 'src/a.js', destination: 'src/b.js' }, payload)
  assert.equal(badDest.ok, false, 'перемещение за пределы назначенных файлов отклонено')
  assert.equal(badDest.success, false)

  const badSrc = api.assignmentFileCheck('move_path', { source: 'src/b.js', destination: 'src/a-new.js' }, payload)
  assert.equal(badSrc.ok, false, 'перемещение чужого файла в назначенный отклонено')
})

check('каталоги и шаблоны в files не цепляют соседние папки с похожим именем', () => {
  const payload = { readOnlyAssignment: false, assignedFiles: ['src/ui'] }
  assert.equal(api.assignmentFileCheck('write_file', { path: 'src/ui/button.js' }, payload).ok, true)
  assert.equal(api.assignmentFileCheck('write_file', { path: 'src/ui-old/button.js' }, payload).ok, false)
})

check('readOnly: true блокирует запись и на уровне списка инструментов, и в диспетчере', () => {
  for (const tool of ['write_file', 'edit_file', 'move_path', 'delete_path']) {
    assert.equal(api.toolAllowedForAssignment(tool, true), false, `${tool} скрыт при readOnly: true`)
    const blocked = api.assignmentFileCheck(tool, { path: 'src/a.js', source: 'src/a.js', destination: 'src/b.js' }, { readOnlyAssignment: true, assignedFiles: ['src/a.js'] })
    assert.equal(blocked.ok, false, `${tool} отклонён при readOnly: true`)
  }
  assert.equal(api.toolAllowedForAssignment('read_file', true), true, 'чтение разрешено при readOnly: true')
})

check('проводка в main.js: launch передаёт assignedFiles, а runAgentLoop проверяет границу до checkpoint.begin и executeTool', () => {
  assert.match(src, /assignedFiles:\s*item\.readOnly\s*===\s*false\s*&&\s*Array\.isArray\(item\.files\)\s*&&\s*item\.files\.length\s*\?\s*item\.files\s*:\s*null/)
  const loopIdx = src.indexOf('const toolAllowed = authorizedTools.some')
  const checkIdx = src.indexOf('assignmentFileCheck(', loopIdx)
  const beginIdx = src.indexOf('payload.checkpoint?.begin(', loopIdx)
  const execIdx = src.indexOf('executeTool(', loopIdx)
  assert.ok(loopIdx > 0 && checkIdx > loopIdx && checkIdx < beginIdx && beginIdx < execIdx,
    'проверка границы файлов должна стоять в диспетчере до checkpoint.begin и executeTool')
})

console.log(JSON.stringify({ ok: failed === 0, failed }))
process.exit(failed ? 1 : 0)

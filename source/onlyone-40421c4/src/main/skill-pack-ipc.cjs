'use strict'

function registerSkillPackIpc({
  app, BrowserWindow, ipcMain, dialog,
  shell, tr, skillPacks, skillSources,
  DEFAULT_MODEL, workspace, skillPacksRoot, allSkills,
  loadSkills, packSkill, saveSkills, sendSkillsUpdate,
  openRouterRequest, resolveEffort, findModelRecord
}) {
  // Импорт готового скилла: папка или .zip (из «Новый скилл → Импорт» или старой кнопки).
  // Путь приходит из окна (выбор, перетаскивание), без пути — системный выбор папки. Дописанное
  // в окне описание ложится в шапку SKILL.md копии; where: 'project' — копия в .onlyone/skills проекта.
  ipcMain.handle('import-skill-pack', async (_event, payload = {}) => {
    let source = String(payload?.path || '')
    if (!source) {
      const picked = await dialog.showOpenDialog({
        title: 'Выберите папку скилла (в ней должен лежать SKILL.md)',
        properties: ['openDirectory']
      })
      if (picked.canceled || !picked.filePaths?.[0]) return { canceled: true }
      source = picked.filePaths[0]
    }
    const checked = await skillSources.checkPackPath(source)
    const description = String(payload?.description || '').trim()
    try {
    if (payload?.where === 'project') {
      if (!workspace.path) throw new Error(tr('Рабочая папка не выбрана: скиллу проекта негде лежать.'))
      const info = skillPacks.inspectPack(checked.dir)
      const root = skillSources.projectRoot(workspace.path)
      require('fs').mkdirSync(root, { recursive: true })
      const imported = await skillPacks.importPack(checked.dir, root, require('fs').readdirSync(root), { description: description.slice(0, 1000) })
      sendSkillsUpdate()
      return { ok: true, skill: allSkills().find(s => s.id === skillSources.projectSkillId(workspace.path, imported.slug)) || { name: info.name } }
    }

    const skills = loadSkills()
    const imported = await skillPacks.importPack(checked.dir, skillPacksRoot(),
      skills.filter(skill => skill.pack?.slug).map(skill => skill.pack.slug), { description: description.slice(0, 1000) })

    const id = `pack_${imported.slug}`
    const skill = {
      id,
      name: imported.name,
      description: imported.description,
      systemPrompt: imported.body,
      enabled: true,
      category: 'pack',
      pack: {
        slug: imported.slug,
        dir: imported.dir,
        files: imported.files.map(file => file.path),
        bytes: imported.bytes,
        source,
        importedAt: Date.now()
      }
    }
    saveSkills([...skills.filter(item => item.id !== id), skill])
    return { ok: true, skill }
    } finally { checked.cleanup?.() }
  })

  // Выбор источника для «Нового скилла»: файл с инструкцией, папка скилла или .zip.
  // В тестах — очередь путей ONECODE_TEST_PICK_FILE (через «;»), системного окна нет.
  const testPickFiles = !app.isPackaged && process.env.ONECODE_TEST_PICK_FILE
    ? process.env.ONECODE_TEST_PICK_FILE.split(';').filter(Boolean) : []
  ipcMain.handle('pick-skill-source', async (event, { kind = 'file' } = {}) => {
    if (testPickFiles.length) return { path: testPickFiles.shift() }
    const parent = BrowserWindow.fromWebContents(event.sender)
    const result = await dialog.showOpenDialog(parent, kind === 'folder'
      ? { title: 'Папка скилла (в ней SKILL.md)', properties: ['openDirectory'] }
      : kind === 'zip'
        ? { title: 'Скилл в .zip', properties: ['openFile'], filters: [{ name: '.zip', extensions: ['zip'] }] }
        : { title: 'Файл с инструкцией', properties: ['openFile'], filters: [{ name: 'Инструкция', extensions: ['md', 'markdown', 'txt', 'pdf', 'docx'] }] })
    if (result.canceled || !result.filePaths?.[0]) return { canceled: true }
    return { path: result.filePaths[0] }
  })

  // Модель для двух вещей страницы «Новый скилл»: прочитать PDF и написать скилл по описанию.
  // Ответ — JSON; всё, что вокруг него (рассуждения, кавычки кода), отбрасывается.
  async function skillModelJson(system, content, model) {
    const modelId = String(model || DEFAULT_MODEL)
    const body = { model: modelId, messages: [{ role: 'system', content: system }, { role: 'user', content }], temperature: 0.2, max_tokens: 3000 }
    const record = findModelRecord(modelId)
    const effort = resolveEffort(record, 'low')
    if (effort) body.reasoning = { effort }
    else if (record?.reasoningMandatory) body.reasoning = { enabled: true }
    const response = await openRouterRequest('/chat/completions', { body })
    const data = await response.json()
    const raw = String(data?.choices?.[0]?.message?.content || '')
    const match = raw.match(/\{[\s\S]*\}/)
    if (!match) throw new Error(tr('Модель ответила не по делу. Повторите или выберите другую модель.'))
    try { return JSON.parse(match[0]) } catch { throw new Error(tr('Модель ответила не по делу. Повторите или выберите другую модель.')) }
  }
  const SKILL_SHAPE = 'Скилл onlyone — инструкция в Markdown, которую агент берёт сам, когда задача подходит под её описание. ' +
    'Пиши на языке пользователя. name — до 40 знаков; description — «когда брать», одна фраза до 160 знаков; ' +
    'body — Markdown без шапки: заголовок, 3–7 шагов списком, чего не делать. Без воды и вступлений.'
  const cleanDraft = d => ({
    name: String(d?.name || '').trim().slice(0, 80),
    description: String(d?.description || '').replace(/\s+/g, ' ').trim().slice(0, 300),
    body: String(d?.body || '').trim().slice(0, 12000)
  })

  ipcMain.handle('skill-from-file', async (_event, { path: file, model } = {}) => {
    const result = await skillSources.fileToSkill(String(file || ''))
    if (!result.needsModel) return result
    // PDF: читает модель — тем же способом, каким PDF уходит в чат вложением
    const buffer = require('fs').readFileSync(file)
    const draft = await skillModelJson(SKILL_SHAPE + ' Перепиши документ во вложении в такой скилл. ' +
      'found — что куда легло: до 4 пунктов {"s":"ok"|"warn","b":"что","t":"во что превратилось"}; warn — если что-то потерялось (таблица, картинка). ' +
      'Ответь только JSON {"name","description","body","found"}.',
    [{ type: 'text', text: 'Документ: ' + result.file }, { type: 'file', file: { filename: result.file, file_data: 'data:application/pdf;base64,' + buffer.toString('base64') } }], model)
    const found = (Array.isArray(draft.found) ? draft.found : []).slice(0, 4)
      .map(x => ({ s: x?.s === 'warn' ? 'warn' : 'ok', b: String(x?.b || '').slice(0, 80), t: String(x?.t || '').slice(0, 120) })).filter(x => x.b)
    return { ...result, ...cleanDraft(draft), found, needsModel: false }
  })

  // «С onlyone»: сначала два вопроса с готовыми ответами, по ответам — черновик
  ipcMain.handle('skill-draft', async (_event, { ask, answers, model } = {}) => {
    const want = String(ask || '').trim().slice(0, 2000)
    if (!want) throw new Error(tr('Опишите, что скилл должен уметь.'))
    if (!answers) {
      const reply = await skillModelJson('Ты помогаешь написать скилл для агента onlyone. ' + SKILL_SHAPE +
        ' Сейчас задай ровно два коротких уточняющих вопроса, без которых скилл получится общим; у каждого 2–3 коротких готовых ответа. ' +
        'Ответь только JSON {"questions":[{"q":"…","options":["…","…"]}]}.', 'Что должен уметь скилл: ' + want, model)
      const questions = (Array.isArray(reply.questions) ? reply.questions : []).slice(0, 2)
        .map(x => ({ q: String(x?.q || '').slice(0, 160), options: (Array.isArray(x?.options) ? x.options : []).slice(0, 3).map(o => String(o).slice(0, 60)).filter(Boolean) }))
        .filter(x => x.q && x.options.length >= 2)
      if (!questions.length) throw new Error(tr('Модель не задала вопросов. Повторите или выберите другую модель.'))
      return { questions }
    }
    const qa = Object.entries(answers || {}).map(([q, a]) => `${q} — ${a}`).join('\n')
    const draft = cleanDraft(await skillModelJson('Ты пишешь скилл для агента onlyone. ' + SKILL_SHAPE + ' Ответь только JSON {"name","description","body"}.',
      `Что должен уметь скилл: ${want}\n\nОтветы на уточнения:\n${qa}`, model))
    if (!draft.name || !draft.body) throw new Error(tr('Черновик пришёл пустым. Повторите или выберите другую модель.'))
    return draft
  })

  ipcMain.handle('check-skill-pack', async (_event, { path: source } = {}) => {
    const r = await skillSources.checkPackPath(String(source || ''))
    try {
      return { items: r.items, ready: r.ready, name: r.name, description: r.description, kind: r.kind, label: require('path').basename(String(source)), files: (r.files || []).length }
    } finally { r.cleanup?.() }
  })

  // Правка файла скилла со страницы скилла. Свой скилл (без папки) — это одно поле
  // systemPrompt: его SKILL.md собирается из шапки и тела и так же разбирается обратно.
  ipcMain.handle('reveal-skill', async (_event, { id } = {}) => {
    const skill = packSkill(id)
    if (!skill) return { ok: false }
    shell.showItemInFolder(require('path').join(skill.pack.dir, skill.pack.entry || skillPacks.ENTRY))
    return { ok: true }
  })

  ipcMain.handle('write-skill-file', async (_event, { id, path: rel, content } = {}) => {
    const text = String(content ?? '')
    const own = loadSkills()
    const index = own.findIndex(s => s.id === id)
    if (index >= 0 && !own[index].pack) {
      const { meta, body } = skillPacks.parseSkillMd(text)
      own[index] = { ...own[index], name: String(meta.name || own[index].name).slice(0, 80), description: String(meta.description ?? own[index].description ?? '').slice(0, 300), systemPrompt: body, updatedAt: Date.now() }
      saveSkills(own)
      return { ok: true }
    }
    const skill = packSkill(id)
    if (!skill) throw new Error(tr('Скилл не найден.'))
    const target = skillPacks.resolveInside(skill.pack.dir, rel)
    require('fs').writeFileSync(target, text)
    // Шапка SKILL.md — это имя и описание в списке: перечитываем
    if (index >= 0 && require('path').basename(target) === skillPacks.ENTRY) {
      const { meta, body } = skillPacks.parseSkillMd(text)
      own[index] = { ...own[index], name: String(meta.name || own[index].name).slice(0, 80), description: String(meta.description ?? own[index].description).slice(0, 1000), systemPrompt: body }
      saveSkills(own)
    } else sendSkillsUpdate()
    return { ok: true }
  })

  ipcMain.handle('skill-pack-file', async (_event, { id, path: relative } = {}) => {
    const skill = packSkill(id)
    if (!skill) throw new Error('Скилл-пакет не найден.')
    return { path: String(relative), content: skillPacks.readPackFile(skill.pack.dir, relative) }
  })
}

module.exports = { registerSkillPackIpc }

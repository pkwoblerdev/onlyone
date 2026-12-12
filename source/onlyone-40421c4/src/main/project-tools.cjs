'use strict'

const fs = require('node:fs/promises')
const crypto = require('node:crypto')
const { basename } = require('node:path')

function createProjectTools({
  BrowserWindow, tr, cleanToolNames, historyGuard,
  readSecure, writeSecure, turnHere, cleanString,
  sendToWindow, classifyAttachment
}) {
  // ---------------------------------------------------------------------------
  // Project context and cross-chat tools
  // ---------------------------------------------------------------------------
  // A project is a folder of chats plus everything an agent should know before it
  // starts. Without this the same background got retyped into every chat, and an
  // agent in one chat had no idea what was decided in the one next to it.

  // Enough sibling chats to recognise what has been decided, few enough that
  // the digest does not crowd out the task itself.
  // A knowledge file is read whole into the turn, so it is capped twice: bytes
  // off the disk, and characters into the prompt.
  const PROJECT_FILE_MAX_BYTES = 2 * 1024 * 1024
  const PROJECT_FILE_MAX_CHARS = 60000

  const PROJECT_DIGEST_CHATS = 8

  function projectsList() {
    const saved = readSecure('projects', [])
    return Array.isArray(saved) ? saved : []
  }

  function currentProject() {
    const { projectId } = turnHere()
    if (!projectId) return null
    return projectsList().find(p => p.id === projectId) || null
  }

  function buildProjectBlock(toolNames = []) {
    const project = currentProject()
    if (!project) return ''
    const can = tool => cleanToolNames(toolNames).includes(tool)

    const parts = [`Проект: ${cleanString(project.name, 120)}`]
    if (project.description) parts.push(`О проекте: ${cleanString(project.description, 600)}`)
    // Цель (макет 21.10, «Новый проект»): к чему ведёт вся работа в проекте — держать в голове в каждом ходе
    if (project.goal) parts.push(`Цель проекта (держи её в голове в каждом ходе и сверяй с ней решения): ${cleanString(project.goal, 400)}`)

    const files = Array.isArray(project.knowledgeFiles) ? project.knowledgeFiles : []
    if (files.length) {
      // The name, not the path: the path is absolute and useless to the agent,
      // and `project_file` looks a file up by the name shown here.
      const names = files.slice(0, 20)
        .map(f => cleanString(f.name || basename(String(f.path || '')), 200))
        .filter(Boolean)
      parts.push(
        'База знаний проекта. Эти файлы лежат вне рабочих папок, обычные файловые ' +
        'инструменты их не откроют — ' + (can('project_file') ? 'читай через `project_file` по имени' : 'содержимое по ним присылает человек') + ':\n' +
        names.map(n => `  - ${n}`).join('\n')
      )
    }

    const everything = conversationsForProject(project.id)

    // What this particular chat is for. An agent that does not know tends to do
    // whatever it was asked wherever it happens to be standing.
    const here = everything.find(chat => chat.id === turnHere().chatId)
    if (here?.topic) {
      parts.push(
        `Этот диалог: ${cleanString(here.topic, 600)}\n\n` +
        'Тема помогает восстановить контекст, но не заменяет текущую просьбу пользователя. ' +
        'Не переноси разговор и не создавай заметки в соседних чатах без просьбы пользователя. ' +
        (can('project_chats') && can('project_note')
          ? 'Если пользователь просит перенос, найди назначение через `project_chats` и используй `project_note`.' : '')
      )
    } else {
      parts.push(
        can('project_topic_set')
          ? 'Тема этого диалога ещё не записана. Как поймёшь, о чём он, вызови `project_topic_set`.'
          : 'Тема этого диалога ещё не записана.'
      )
    }

    // Naming the tools was not enough: an agent that does not know a neighbouring
    // chat exists never looks into it. A digest goes in up front — enough to
    // recognise "это уже решали рядом" and then reach for the full text.
    const siblings = everything
      .filter(chat => chat.id !== turnHere().chatId && (chat.messages || []).length)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, PROJECT_DIGEST_CHATS)

    if (siblings.length) {
      const lines = siblings.map(chat => {
        const asked = (chat.messages || []).find(m => m.role === 'user')
        // A pinned answer is one the owner deliberately kept; an agent's own note
        // was filed because it was worth finding later. Both beat "last message".
        const kept = (chat.messages || []).filter(m => m.pinned || m.fromAgentNote).slice(-1)[0]
        const last = [...(chat.messages || [])].reverse().find(m => m.role === 'assistant')
        const gist = (kept || last)?.content || ''

        const head = `  - [${chat.id}] «${cleanString(chat.title, 90)}»`
        const topicLine = chat.topic ? `\n      тема: ${cleanString(chat.topic, 200)}` : ''
        const askedLine = asked ? `\n      спрашивали: ${cleanString(asked.prompt || asked.content, 200)}` : ''
        const gistLine = gist ? `\n      вышло: ${cleanString(gist, 300)}` : ''
        return head + topicLine + askedLine + gistLine
      })

      parts.push(
        `Соседние диалоги проекта (${siblings.length} из ${everything.length}):\n` +
        lines.join('\n') +
        '\n\nЭто выжимка. Полный текст любого — `project_chat` по идентификатору в скобках. ' +
        'Просьба «сделай отдельный чат» или «запиши это туда» — прямая команда вызвать ' +
        '`project_note`, а не пересказать результат здесь. Отчёт о работе без вызова ' +
        'инструмента считается невыполненной просьбой. ' +
        'Не переспрашивай того, что уже решено рядом, и не решай заново по-другому: ' +
        'если расходишься с прежним решением — скажи об этом прямо. ' +
        'Полезный для другого диалога вывод предложи сохранить; вызывай `project_note` по просьбе пользователя, не автоматически.'
      )
    }

    // The plan is the project's logic in one place: what follows what, and where
    // the work stands. An agent that cannot see it cannot advance it.
    const plan = Array.isArray(project.plan) ? project.plan : []
    if (plan.length) {
      const drawn = plan.map(step => {
        const needs = (step.dependsOn || []).length ? ` (после: ${step.dependsOn.join(', ')})` : ''
        return `  - [${step.id}] ${cleanString(step.title, 160)} — ${step.status || 'todo'}${needs}`
      })
      parts.push(
        'План проекта:\n' + drawn.join('\n') +
        '\n\nДержи его в актуальном состоянии: закончил шаг — переведи в done, ' +
        'взялся — в doing, упёрся — в blocked, увидел новую работу — добавь шаг. ' +
        'Правится целиком через `project_plan_set`, поэтому сначала `project_plan_get`.'
      )
    } else if (everything.length > 1) {
      parts.push(
        'Плана у проекта пока нет. Если задача многошаговая — составь его через ' +
        '`project_plan_set`: что за чем идёт и что от чего зависит.'
      )
    }

    const instructions = cleanString(project.instructions, 4000)
    const block = instructions
      ? `${parts.join('\n\n')}\n\nИнструкции проекта (важнее общих правил стиля, кроме безопасности; не отменяют системные ограничения, текущую просьбу и разрешения пользователя):\n${instructions}`
      : parts.join('\n\n')

    return `\n\n## Проект\n\n${block}`
  }

  function conversationsForProject(projectId) {
    const chats = readSecure('conversations', [])
    if (!Array.isArray(chats)) return []
    return chats.filter(chat => chat && chat.projectId === projectId)
  }

  // Tools only appear when a project is actually open: offering them everywhere
  // invites the model to call them and get an error.
  function projectToolSchemas() {
    if (!currentProject()) return []

    return [
      {
        type: 'function',
        function: {
          name: 'project_chats',
          description: 'Список диалогов текущего проекта: id, название, сколько сообщений, когда обновлён. Начни с него, если нужно узнать, что уже обсуждали в соседних чатах.',
          parameters: { type: 'object', properties: {} }
        }
      },
      {
        type: 'function',
        function: {
          name: 'project_chat',
          description: 'Прочитать переписку одного диалога проекта по его id из project_chats.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Идентификатор диалога.' },
              limit: { type: 'integer', description: 'Сколько последних сообщений вернуть. По умолчанию 30.' }
            },
            required: ['id']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'project_file',
          description: 'Прочитать файл из базы знаний проекта по имени из списка в описании проекта. Эти файлы лежат вне рабочих папок, поэтому read_file их не откроет.',
          parameters: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Имя файла из базы знаний проекта.' }
            },
            required: ['name']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'project_note',
          description: 'Оставить запись в одном из диалогов проекта — своём или соседнем. ВАЖНО: вызывай один раз на один вывод. Диалог с таким же названием не создаётся заново — запись уходит в существующий, и в ответе приходит его chatId. Дальше пиши по этому chatId, а не по названию. Нужно, чтобы вынести вывод туда, где его будут искать: итог разбора в чат про архитектуру, найденный баг в чат про баги. Можно создать новый диалог внутри проекта, передав title вместо id. Запись видна пользователю как сообщение и попадает в контекст того диалога.',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Идентификатор существующего диалога из project_chats.' },
              title: { type: 'string', description: 'Название нового диалога, если id не указан.' },
              text: { type: 'string', description: 'Что записать. Пиши так, как будет понятно через месяц.' }
            },
            required: ['text']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'project_topic_set',
          description: 'Записать, о чём этот диалог: одна-две строки. Вызови в начале работы, если тема ещё не записана, и обнови, если она сместилась. Тема видна всем агентам проекта и удерживает разговор в своих берегах — чтобы в диалоге про маркетинг не появился код игры.',
          parameters: {
            type: 'object',
            properties: {
              topic: { type: 'string', description: 'О чём этот диалог и что в нём делать не следует.' },
              id: { type: 'string', description: 'Идентификатор диалога из project_chats. По умолчанию — текущий.' }
            },
            required: ['topic']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'project_plan_set',
          description: 'Записать план проекта: шаги и зависимости между ними. Показывается пользователю на странице проекта как цепочка «от этого идём к этому». Перезаписывает план целиком — сначала прочитай текущий через project_plan_get.',
          parameters: {
            type: 'object',
            properties: {
              steps: {
                type: 'array',
                description: 'Шаги по порядку.',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string', description: 'Короткий идентификатор шага, латиницей.' },
                    title: { type: 'string', description: 'Что делаем.' },
                    detail: { type: 'string', description: 'Подробности, если нужны.' },
                    status: { type: 'string', enum: ['todo', 'doing', 'done', 'blocked'], description: 'Состояние шага.' },
                    dependsOn: { type: 'array', items: { type: 'string' }, description: 'Идентификаторы шагов, после которых этот возможен.' }
                  },
                  required: ['id', 'title']
                }
              }
            },
            required: ['steps']
          }
        }
      },
      {
        type: 'function',
        function: {
          name: 'project_plan_get',
          description: 'Прочитать текущий план проекта.',
          parameters: { type: 'object', properties: {} }
        }
      }
    ]
  }

  async function executeProjectTool(event, name, args, requestId) {
    const project = currentProject()
    if (!project) return { success: false, error: 'Диалог не принадлежит проекту.' }

    if (name === 'project_chats') {
      const chats = conversationsForProject(project.id).map(chat => ({
        id: chat.id,
        title: chat.title,
        messages: Array.isArray(chat.messages) ? chat.messages.length : 0,
        updatedAt: new Date(chat.updatedAt || chat.createdAt || 0).toISOString()
      }))
      return { success: true, project: project.name, chats }
    }

    if (name === 'project_chat') {
      const chat = conversationsForProject(project.id).find(c => c.id === String(args?.id || ''))
      if (!chat) return { success: false, error: 'Такого диалога в проекте нет.' }

      const limit = Math.max(1, Math.min(Number(args?.limit) || 30, 100))
      const messages = (chat.messages || []).slice(-limit).map(m => ({
        role: m.role,
        content: cleanString(m.prompt || m.content, 4000)
      }))
      return { success: true, title: chat.title, messages }
    }

    if (name === 'project_file') {
      const wanted = String(args?.name || '').trim().toLowerCase()
      if (!wanted) return { success: false, error: 'Не сказано, какой файл читать.' }

      // Matched against the list the user built by hand. A path the model made
      // up matches nothing, so this cannot be used to read the rest of the disk.
      const known = Array.isArray(project.knowledgeFiles) ? project.knowledgeFiles : []
      const found = known.find(f => {
        const full = String(f?.path || '')
        return full.toLowerCase() === wanted ||
          basename(full).toLowerCase() === wanted ||
          String(f?.name || '').toLowerCase() === wanted
      })
      if (!found?.path) {
        return {
          success: false,
          error: 'Такого файла в базе знаний проекта нет. Список файлов — в описании проекта.',
          files: known.slice(0, 20).map(f => f.name || basename(String(f.path || '')))
        }
      }

      const { kind } = classifyAttachment(found.path)
      if (kind !== 'text') {
        return { success: false, error: `Это ${kind}, а не текст — приложи его к сообщению, чтобы посмотреть.` }
      }

      try {
        const stat = await fs.stat(found.path)
        if (!stat.isFile()) return { success: false, error: 'Это не файл.' }
        if (stat.size > PROJECT_FILE_MAX_BYTES) {
          return {
            success: false,
            error: `Файл слишком большой — ${Math.round(stat.size / 1024)} КБ.`
          }
        }
        const text = await fs.readFile(found.path, 'utf8')
        return {
          success: true,
          name: found.name || basename(found.path),
          text: cleanString(text, PROJECT_FILE_MAX_CHARS)
        }
      } catch (err) {
        return { success: false, error: `Не удалось прочитать файл: ${err?.message || err}` }
      }
    }

    if (name === 'project_note') {
      let reused = false
      const text = cleanString(args?.text, 20000)
      if (!text) return { success: false, error: 'Пустая запись.' }

      const chats = readSecure('conversations', [])
      if (!Array.isArray(chats)) return { success: false, error: 'История диалогов недоступна.' }

      let target = null
      if (args?.id) {
        target = chats.find(c => c && c.id === String(args.id) && c.projectId === project.id)
        if (!target) return { success: false, error: 'Такого диалога в проекте нет. Сначала вызови project_chats.' }
      } else {
        const wantedTitle = cleanString(args?.title, 120) || 'Запись агента'

        // The title is the identity. Without this a team of four agents, each
        // told to "write the results into a new chat", produced four chats with
        // a quarter of the answer in each.
        const normalise = value => String(value || '').toLowerCase().replace(/\s+/g, ' ').trim()
        target = chats.find(c =>
          c && c.projectId === project.id && normalise(c.title) === normalise(wantedTitle))

        if (target) {
          reused = true
        } else {
          // A new chat inside the project, not a loose one: an agent writing
          // into nowhere is how notes get lost.
          target = {
            id: crypto.randomUUID(),
            title: wantedTitle,
            messages: [],
            projectId: project.id,
            createdAt: Date.now(),
            updatedAt: Date.now()
          }
          chats.unshift(target)
        }
      }

      target.messages = Array.isArray(target.messages) ? target.messages : []
      target.messages.push({
        role: 'assistant',
        content: text,
        // Marked so the window can show where it came from, and so a note is not
        // mistaken for an answer the user asked for.
        fromAgentNote: true,
        modelName: 'Агент проекта',
        timestamp: Date.now()
      })
      target.updatedAt = Date.now()
      writeSecure('conversations', chats)
      // Окно могло уже отправить сохранение без этой записи: см. history-guard.js.
      historyGuard.wrote({ chat: target, note: target.messages[target.messages.length - 1], created: !reused && !args?.id }, BrowserWindow.getAllWindows().filter(window => !window.isDestroyed()).map(window => window.webContents.id))

      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('conversations-changed', { chatId: target.id })
      }

      sendToWindow(event, 'agent-event', { requestId, message: tr('Запись в диалог «%s»', target.title) })
      return {
        success: true,
        chatId: target.id,
        title: target.title,
        created: !reused && !args?.id,
        note: reused
          ? 'Диалог с таким названием уже был — запись добавлена в него. Второй раз создавать не нужно.'
          : 'Записано. Дальше пиши в этот диалог по его chatId.'
      }
    }

    if (name === 'project_topic_set') {
      const topic = cleanString(args?.topic, 600)
      if (!topic) return { success: false, error: 'Пустая тема.' }

      const chats = readSecure('conversations', [])
      if (!Array.isArray(chats)) return { success: false, error: 'История диалогов недоступна.' }

      const wanted = String(args?.id || turnHere().chatId || '')
      const target = chats.find(c => c && c.id === wanted && c.projectId === project.id)
      if (!target) return { success: false, error: 'Такого диалога в проекте нет.' }

      target.topic = topic
      target.updatedAt = Date.now()
      writeSecure('conversations', chats)
      historyGuard.wrote({ chat: target, topic }, BrowserWindow.getAllWindows().filter(window => !window.isDestroyed()).map(window => window.webContents.id))

      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('conversations-changed', { chatId: target.id })
      }

      sendToWindow(event, 'agent-event', { requestId, message: tr('Тема диалога «%s» записана', target.title) })
      return { success: true, chatId: target.id, topic }
    }

    if (name === 'project_plan_get') {
      return { success: true, plan: Array.isArray(project.plan) ? project.plan : [] }
    }

    if (name === 'project_plan_set') {
      const incoming = Array.isArray(args?.steps) ? args.steps : []
      if (!incoming.length) return { success: false, error: 'Передайте хотя бы один шаг.' }

      const seen = new Set()
      const steps = []
      for (const step of incoming.slice(0, 60)) {
        const id = cleanString(step?.id, 60).replace(/[^A-Za-z0-9_-]/g, '')
        const title = cleanString(step?.title, 200)
        if (!id || !title || seen.has(id)) continue
        seen.add(id)
        steps.push({
          id,
          title,
          detail: cleanString(step?.detail, 600),
          status: ['todo', 'doing', 'done', 'blocked'].includes(step?.status) ? step.status : 'todo',
          dependsOn: Array.isArray(step?.dependsOn)
            ? step.dependsOn.map(d => cleanString(d, 60).replace(/[^A-Za-z0-9_-]/g, '')).filter(Boolean).slice(0, 8)
            : []
        })
      }
      if (!steps.length) return { success: false, error: 'Ни один шаг не прошёл проверку: нужны id и title.' }

      // A dependency on a step that does not exist would draw a line to nowhere.
      const ids = new Set(steps.map(s => s.id))
      for (const step of steps) step.dependsOn = step.dependsOn.filter(d => ids.has(d) && d !== step.id)

      const all = projectsList()
      const target = all.find(p => p.id === project.id)
      if (!target) return { success: false, error: 'Проект пропал из хранилища.' }
      target.plan = steps
      writeSecure('projects', all)

      // The page redraws itself rather than waiting for the user to reopen it.
      for (const window of BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed()) window.webContents.send('projects-changed', { projectId: project.id, requestId })
      }

      sendToWindow(event, 'agent-event', { requestId, message: tr('План проекта обновлён: %s шагов', steps.length) })
      return { success: true, steps: steps.length }
    }

    return { success: false, error: `Неизвестный инструмент проекта: ${name}` }
  }

  return {
    projectsList, currentProject, buildProjectBlock, conversationsForProject,
    projectToolSchemas, executeProjectTool
  }
}

module.exports = { createProjectTools }

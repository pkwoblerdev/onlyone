'use strict'

const crypto = require('node:crypto')

function createDesignTask({
  tr, executeDesignTool, createDesignEditTurn, readSecure,
  writeSecure, turnHere, cleanString, sendToWindow,
  designEngineDeps, ensureDesignStore
}) {
  // Реестр макетов — тот же защищённый список, что читает и пишет окно
  // (`get-designs`/`set-designs`), а не своя копия: два места записи показали бы
  // человеку то одну, то другую половину списка.
  function designsRegistry() {
    const read = () => {
      const saved = readSecure('designs', [])
      return Array.isArray(saved) ? saved : []
    }
    return {
      list: async () => read().map(item => ({ ...item })),
      add: async entry => {
        const items = read()
        items.push(entry)
        writeSecure('designs', items)
        return true
      },
      // Слияние по id: задача из чата присылает свои поля и не имеет права стереть
      // то, что записало окно — переименование человеком, открытую вкладку.
      update: async entry => {
        const items = read()
        const index = items.findIndex(item => item && item.id === entry.id)
        if (index < 0) return false
        items[index] = { ...items[index], ...entry }
        writeSecure('designs', items)
        return true
      }
    }
  }

  // Состояние правки из чата (план, 4.2 шаг 2): какой макет окно держит открытым,
  // чей ход этого макета идёт и какие правки ждут своего запуска. Память главного
  // процесса — ни файла, ни записи в реестр, ни блокировки макета: обещание
  // «откроется при следующем запуске» относится к этому запуску окна, а очередь
  // хода через TaskManager — отдельный пункт плана.
  const designEditTurn = createDesignEditTurn({
    designs: designsRegistry(),
    // Единственная точка отправки окну (правило 6.5): событие могло бы уйти и
    // прямым `webContents.send`, и тогда закрытое окно роняло бы ход чата.
    send: sendToWindow
  })

  // Макет по брифу из чата (план, этап 4). Движок — настоящие `dc_*`, ничего
  // своего модуль не пишет и не читает: права ровно те, что у раздела «Дизайн».
  //
  // Правка ТОГО ЖЕ макета идёт другим путём (план, 4.2 шаг 2, решение владельца
  // от 28.09): её делает окно своим ходом Дизайна, и только пока макет открыт в
  // этом окне. Главный процесс правку не исполняет — ни `dc_write`, ни `revisePage`:
  // второй исполнитель дал бы вторую версию правил и правку, которой человек не
  // видит в разделе «Дизайн». Окно закрыто или макет занят своим ходом — правка не
  // стартует вовсе и ждёт, пока окно сообщит об этом макете в `design-focus`.
  async function designTask(event, args, requestId, signal = null) {
    // Владелец задачи — тот диалог, в котором идёт ход: id макета строка, и без
    // проверки правкой одной переписки можно было бы стереть работу другой.
    const chatId = turnHere()?.chatId || null
    const editDesignId = cleanString(args?.design_id || args?.designId || '', 64)
    if (editDesignId) {
      // Проверка входа и права на макет — до единого события окну: отказ тоже
      // идёт в карточку, а модель обязана прочитать то же, что видит человек.
      const prepared = await designEditTurn.prepare({
        chatId, requestId, designId: editDesignId,
        brief: args?.brief, topic: args?.topic, instruction: args?.instruction
      })
      if (prepared.error) {
        designEditTurn.say(event, prepared.edit, 'failed', { error: prepared.error, stage: 'отказ' })
        return { success: false, error: prepared.error }
      }
      const edit = prepared.edit
      // Единственный признак, по которому правке можно начаться: окно сказало,
      // что держит этот макет открытым, и его ход этого макета не занят.
      if (designEditTurn.openLayout(edit.designId) && !designEditTurn.busyLayout(edit.designId)) {
        sendToWindow(event, 'design-chat-edit', designEditTurn.payloadOf(edit))
        designEditTurn.say(event, edit, 'turn-edit', { message: designEditTurn.turnWords(edit) })
        // Правка считается начатой и ждёт отчёта: без него карточка в чате осталась
        // бы «идёт правка» после конца хода (4.2 остаток, поручение 29.09).
        designEditTurn.start(edit)
        return {
          success: true,
          designId: edit.designId,
          component: edit.component,
          status: 'turn-edit',
          viaTurn: true,
          message: designEditTurn.turnWords(edit),
          hint: 'Правку этого макета делает его же ход Дизайна в открытом окне; ' +
            'новую версию выпустит раздел «Дизайн», а не этот ход. Вторым вызовом ту же правку не повторяй.'
        }
      }
      // Ни события, ни `dc_*`: правка остаётся памятью главного процесса и уйдёт
      // тем же `design-chat-edit` ровно один раз, когда окно сообщит об этом
      // макете. На диск и в реестр — ничего.
      designEditTurn.hold(edit)
      const waitingWords = designEditTurn.busyLayout(edit.designId)
        ? designEditTurn.words.busy
        : designEditTurn.words.notOpen
      designEditTurn.say(event, edit, 'waiting', { message: waitingWords })
      return {
        success: true,
        designId: edit.designId,
        component: edit.component,
        status: 'waiting',
        waiting: true,
        message: waitingWords,
        hint: waitingWords
      }
    }
    const { createDesignTask } = require('./design/task.js')
    const task = createDesignTask({
      store: ensureDesignStore(),
      designs: designsRegistry(),
      runTool: async (name, toolArgs, context) => {
        const designId = context?.designId || context?.design_id || ''
        if (!designId) return { success: false, error: 'Задача Дизайна не назвала макет, куда писать.' }
        return await executeDesignTool({
          ...designEngineDeps(event, designId, requestId, { signal }),
          name,
          args: toolArgs
        })
      },
      // Бриф и тема едут в каждом событии: карточка обязана быть читаемой и по
      // одному финальному событию (окно могло не застать начало), а движок знает
      // только статусы.
      notify: state => sendToWindow(event, 'design-task-event', {
        requestId, chatId, brief: String(args?.brief || ''), topic: String(args?.topic || ''), ...state
      })
    })
    const result = await task.run({
      brief: args?.brief,
      topic: args?.topic,
      designId: args?.design_id || args?.designId || '',
      instruction: args?.instruction || '',
      chatId: chatId || '',
      taskId: requestId
    })
    if (!result.ok) {
      // Отказ уже в карточке; модели он нужен затем, чтобы не повторял ту же
      // просьбу вслепую и сказал человеку, чего не хватает.
      return { success: false, error: String(result.error || 'Задача Дизайна не выполнена.') }
    }
    sendToWindow(event, 'agent-event', {
      requestId, message: tr('Макет в разделе «Дизайн»: %s, версия %s.', result.component, result.version)
    })
    return {
      success: true,
      designId: result.designId,
      component: result.component,
      version: result.version,
      hint: 'Правку этого же макета веди через design_task с design_id выше — но она идёт ходом Дизайна ' +
        'и только при открытом в окне макете: иначе встанет в ожидание, а не во вторую версию.'
    }
  }

  return { designTask, designEditTurn }
}

module.exports = { createDesignTask }

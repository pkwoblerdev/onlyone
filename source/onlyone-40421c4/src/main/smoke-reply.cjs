'use strict'

function createSmokeReply({ fs, sendToWindow, executeTool, recordTurnPlan, describeToolCall, runCustomTool }) {
  // Under the smoke test the renderer's whole send path has to run — banner,
  // placeholder, streamed chunks, completion — without spending a request. The
  // contextBridge is frozen, so the renderer cannot stub this out from its side.
  async function replyForSmokeTest(event, payload, signal) {
    const requestId = payload.requestId
    const fixture = process.env.ONECODE_SMOKE_FIXTURE
      ? JSON.parse(await fs.readFile(process.env.ONECODE_SMOKE_FIXTURE, 'utf8')) : null
    if (fixture?.expectedSpeedMode && payload.speedMode !== fixture.expectedSpeedMode) {
      throw new Error('Smoke: speedMode не передан из интерфейса')
    }
    const text = fixture?.content || `Ответ для ${payload.requestId}`
    let streamed = ''
    if (payload.designId && fixture?.design) {
      sendToWindow(event, 'agent-event', { requestId, message: 'Тестовый провайдер: собираю страницу' })
      const context = { id: payload.designId, comments: [] }
      const result = await executeTool(event, 'dc_write', fixture.design, requestId, context)
      if (result.success === false) throw new Error(result.error)
      await executeTool(event, 'dc_set_entry', { path: fixture.design.path }, requestId, context)
      const verified = await executeTool(event, 'dc_check', { path: fixture.design.path }, requestId, context)
      if (!verified.passed) throw new Error('Runtime-проверка Design: ' + JSON.stringify(verified))
      sendToWindow(event, 'agent-tool-log', { requestId, tool: 'dc_write', ok: true })
    }
    // Настоящий инструмент, а не подделанное событие: так проверяется вся цепочка
    // от исполнения до отрисовки — санитайзер, отправка в окно, мост и блок в
    // ленте. Подделав событие, я бы проверил только последнее звено.
    if (fixture?.plan) {
      const written = recordTurnPlan(event, { items: fixture.plan }, { requestId })
      if (written.success === false) throw new Error(written.error)
    }
    // Строка вызова в ленте появляется, ещё когда модель дописывает аргументы, а
    // итог дописывается в ту же строку. Инструмент настоящий: подделать событие
    // проще, но тогда проверка не стоила бы ничего — связка «вызов в потоке →
    // строка → итог в той же строке» живёт именно в пересылке.
    if (fixture?.toolStream) {
      const tool = fixture.toolStream.tool || 'show_artifact'
      const args = fixture.toolStream.args || {}
      const callId = 'call_smoke_stream_1'
      sendToWindow(event, 'agent-tool-log', { requestId, tool, callId, pending: true,
        headline: describeToolCall(tool, {}), agentIndex: 0, agentName: 'Агент 1' })
      if (fixture.toolStream.hold) await new Promise(resolve => setTimeout(resolve, fixture.toolStream.hold))
      const result = await executeTool(event, tool, args, requestId, null)
      sendToWindow(event, 'agent-tool-log', { requestId, agent: 'Агент 1', tool, callId,
        detail: String(args.title || args.path || args.id || ''), path: '',
        ok: result.success !== false, agentIndex: 0, agentName: 'Агент 1' })
      if (result.success === false) throw new Error(result.error)
    }
    // Свой инструмент агента идёт не через `executeTool`: имена `own_*` разбираются
    // в самом агентном цикле. Прогон обязан звать ту же функцию, что и живой ход,
    // иначе проверялся бы обходной путь, а не рабочий.
    if (fixture?.ownTool) {
      const tool = `own_${fixture.ownTool}`
      const callId = 'call_smoke_own_1'
      // Сигнал настоящий, просто никто его не снимает: `execFile` отказывается от
      // `signal: null`, а живой ход приходит всегда с AbortSignal.
      const controller = new AbortController()
      sendToWindow(event, 'agent-tool-log', { requestId, tool, callId, pending: true,
        headline: describeToolCall(tool, {}), agentIndex: 0, agentName: 'Агент 1' })
      const result = await runCustomTool(event, String(fixture.ownTool), fixture.ownArgs || {}, requestId, controller.signal)
      sendToWindow(event, 'agent-tool-log', { requestId, agent: 'Агент 1', tool, callId, detail: '', path: '',
        ok: result.success !== false, agentIndex: 0, agentName: 'Агент 1' })
      if (result.success === false) throw new Error(String(result.error || 'Свой инструмент не справился.'))
    }
    if (Array.isArray(fixture?.team) && fixture.team.length) {
      sendToWindow(event, 'message-reasoning-chunk', { requestId, text: 'Разбираю задачу и делю её на части. ' })
      for (const helper of fixture.team) {
        sendToWindow(event, 'agent-stage-start', { requestId, stage: helper.index + 1, totalStages: fixture.team.length + 1,
          agentName: helper.name, assignment: helper.title, taskTitle: helper.title, modelName: 'Тестовая модель' })
        if (Array.isArray(helper.plan)) {
          sendToWindow(event, 'agent-plan', { requestId, items: helper.plan, agentIndex: helper.index, agentName: helper.name })
        }
      }
      const pieces = fixture.team.map(helper => ({
        helper,
        thinking: String(helper.thinking || '').match(/.{1,4}/gs) || [],
        report: String(helper.report || '').match(/.{1,4}/gs) || []
      }))
      const longest = Math.max(...pieces.map(p => p.thinking.length + p.report.length))
      for (let i = 0; i < longest; i++) {
        for (const { helper, thinking, report } of pieces) {
          const agent = { agentIndex: helper.index, agentName: helper.name }
          if (i < thinking.length) {
            sendToWindow(event, 'message-reasoning-chunk', { requestId, text: thinking[i], ...agent })
          } else if (i - thinking.length < report.length) {
            sendToWindow(event, 'message-chunk', { requestId, choices: [{ delta: { content: report[i - thinking.length] } }], ...agent })
          }
        }
        if (i === 2) {
          const first = fixture.team[0]
          sendToWindow(event, 'agent-tool-log', { requestId, tool: 'read_file', ok: true, args: { path: 'src/main/main.js' },
            agentIndex: first.index, agentName: first.name })
        }
        await new Promise(r => setTimeout(r, Number(fixture.pace) || 4))
      }
      for (const helper of fixture.team) {
        sendToWindow(event, 'message-complete', { requestId, done: true, ok: true, content: helper.report,
          reasoning: helper.thinking, totalTokens: 10, agentIndex: helper.index, agentName: helper.name })
      }
    }
    sendToWindow(event, 'message-reasoning-chunk', { requestId, text: 'проверка хода мысли' })
    // Переводы строк — часть ответа: без флага s многострочная фикстура теряла
    // их, и Markdown в прогоне окна превращался в одну строку.
    for (const piece of text.match(/.{1,8}/gs) || []) {
      // Снятый ход в прогоне ведёт себя как живая сеть, а не как бесконечный
      // генератор: сигнал отмены обрывает ленту на том месте, где её оборвал бы
      // провайдер. Без этого окно не может показать, что остановка дошла, —
      // тестовый ответ дотёк бы до конца в любом случае.
      if (signal && signal.aborted) {
        return { ok: true, aborted: true, content: streamed, model: payload.model, usage: { total_tokens: 0 } }
      }
      streamed += piece
      sendToWindow(event, 'message-chunk', {
        requestId,
        choices: [{ delta: { content: piece } }]
      })
      await new Promise(r => setTimeout(r, 10))
    }
    if (payload.designId && fixture?.design) await new Promise(r => setTimeout(r, 1800))
    const response = { ok: true, content: text, model: payload.model, usage: { total_tokens: 0 } }
    sendToWindow(event, 'message-complete', { requestId, ...response })
    return response
  }
  return replyForSmokeTest
}

module.exports = { createSmokeReply }

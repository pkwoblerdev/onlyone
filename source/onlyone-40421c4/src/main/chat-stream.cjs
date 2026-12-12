'use strict'

function createChatStream({
  createAttemptGuard, tr, isTrivialMessage, tokenSaver,
  store, DEFAULT_MODEL, MAX_ANSWER_CONTINUATIONS, SEAM_LOOKAHEAD,
  openRouterRequest, applyModelParams, sendToWindow, getDeskService,
  sanitizeMessages, messagesRoughTokens, buildSystemPrompt, buildSystemMessage,
  applyFilePlugin, modelBudget, lastUserMessage, buildModelChain,
  trimContinuation, readWithIdleTimeout
}) {
  async function streamChatOpenRouter(event, payload, preferredKeyId, signal) {
    const model = String(payload.model || DEFAULT_MODEL)
    const baseMessages = sanitizeMessages(payload.messages, modelBudget(model))
    const agentIndex = payload.agentIndex ?? 0
    const agentName = payload.agentName || ''
    const reasoningEffort = isTrivialMessage(lastUserMessage(payload)) ? 'low' : (payload.reasoningEffort || 'max')

    // Разговор без инструментов — отдельный режим, а не «агент без половины
    // текста»: он получает те же правила честности и того же человека, но ни одного
    // имени инструмента, которого у него нет.
    const systemPrompt = buildSystemPrompt({
      mode: 'conversation',
      toolNames: [],
      parts: payload.roleParts || [],
      task: lastUserMessage(payload) || '',
      turnCount: (payload.messages || []).length,
      structured: true
    })
    const rawMessages = [buildSystemMessage(systemPrompt, model), ...baseMessages]
    const messages = typeof tokenSaver === 'undefined'
      ? rawMessages
      : tokenSaver.requestMessages(rawMessages, model, { chatId: payload.chatId })

    const bodyData = {
      model,
      models: payload.isCoordinator ? [model] : buildModelChain(model),
      messages,
      stream: true,
      stream_options: { include_usage: true }
    }
    if (typeof payload.temperature === 'number') bodyData.temperature = payload.temperature
    applyModelParams(bodyData, model, reasoningEffort)
    applyFilePlugin(bodyData, messages)

    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let fullContent = ''
    let fullReasoning = ''
    let inThinkTag = false
    let thinkBuffer = ''
    let totalTokens = 0
    // What the last request actually put in front of the model. `total_tokens`
    // adds the answer to it and, in the agent loop, adds up every step — which is
    // spend, not occupancy, and is what drove the context ring to 100%.
    let contextTokens = 0
    let answeredModel = null
    let finishReason = null
    // Расход именно этого запроса: у продолжения свой usage, а не прошлый.
    let requestTokens = 0
    let requestUsageSeen = false
    // До этого ветка без инструментов вовсе не замечала предела длины: ответ,
    // обрезанный на половине фразы, уходил как удачный, и об обрыве не говорилось
    // ни слова. Агентская ветка давно умеет подхватывать такой ответ; здесь этого
    // не было, потому что весь разбор потока был одним проходом по одному ответу.
    let continuations = 0
    // Пока продолжение только началось, его первые символы придерживаются: модель
    // примерно в половине случаев начинает заново с той фразы, на которой её
    // оборвали, и без проверки шва ответ читается как заикание.
    let seam = null

    const sendText = text => {
      sendToWindow(event, 'message-chunk', { requestId: payload.requestId,
        choices: [{ delta: { content: text } }],
        fullContent,
        agentIndex,
        agentName
      })
    }
    // Придержанный текст не попадает в fullContent до проверки шва — иначе
    // сравнивать продолжение было бы уже не с чем.
    const pushText = text => {
      if (seam) {
        seam.pending += text
        if (seam.pending.length < SEAM_LOOKAHEAD) return
        const joined = trimContinuation(seam.before, seam.pending)
        seam = null
        if (!joined) return
        fullContent += joined
        sendText(joined)
        return
      }
      fullContent += text
      sendText(text)
    }
    const flushSeam = () => {
      if (!seam) return
      const joined = trimContinuation(seam.before, seam.pending)
      seam = null
      if (!joined) return
      fullContent += joined
      sendText(joined)
    }

    // Одна итерация — один запрос. Второй и следующие появляются только тогда,
    // когда модель упёрлась в собственный предел длины и ответ оборван.
    while (true) {
    requestTokens = 0
    requestUsageSeen = false
    // Отмена до резерва — не отправка: бюджет не тратится, провайдер не зовётся.
    if (signal?.aborted) {
      sendToWindow(event, 'message-complete', { requestId: payload.requestId, done: true, aborted: true, content: fullContent, totalTokens, contextTokens, agentIndex, agentName })
      return { ok: true, aborted: true, content: fullContent, agentIndex, agentName }
    }
    const chatReservation = payload.budget?.reserve({
      agentIndex,
      kind: payload.isCoordinator ? 'coordinator' : agentIndex > 0 ? 'helper' : 'chat',
      // Фаза запуска: части и критика одного агента не делят id резерва.
      invocation: payload.budgetInvocation || 'main',
      step: 0,
      attempt: continuations,
      tokens: messagesRoughTokens(bodyData.messages) + Number(bodyData.max_tokens || 0)
    }) || { ok: true, enabled: false }
    if (!chatReservation.ok) {
      const notice = `\n\n_${chatReservation.message}_`
      flushSeam()
      fullContent += notice
      sendText(notice)
      sendToWindow(event, 'message-complete', { requestId: payload.requestId, done: true, ok: false,
        incomplete: true, aborted: false, content: fullContent, totalTokens, contextTokens, agentIndex, agentName })
      return { ok: false, incomplete: true, aborted: false, content: fullContent, totalTokens,
        contextTokens, agentIndex, agentName, reason: chatReservation.reason, message: chatReservation.message }
    }
    payload.runContext?.recordConfiguration?.({ model, agentIndex, reasoningEffort: bodyData.reasoning?.effort || 'none',
      systemPrompt: JSON.stringify(bodyData.messages.filter(message => message.role === 'system')), tools: [], skills: [] })
    // Первая отправка уже зарезервирована выше; ротация ключей внутри запроса
    // берёт допуск на каждую следующую, поэтому предел не обходится вторым ключом.
    const chatAttempts = payload.budget ? createAttemptGuard(payload.budget, {
      agentIndex,
      kind: payload.isCoordinator ? 'coordinator' : agentIndex > 0 ? 'helper' : 'chat',
      invocation: payload.budgetInvocation || 'main',
      step: 0,
      attempt: continuations,
      tokens: messagesRoughTokens(bodyData.messages) + Number(bodyData.max_tokens || 0)
    }, chatReservation) : null
    const chatReservationId = () => chatAttempts?.winner?.id || chatReservation.id
    let responseModel = null
    let response
    try {
      response = await openRouterRequest('/chat/completions', {
        body: bodyData,
        signal,
        preferredKeyId,
        attemptGuard: chatAttempts
      })
    } catch (error) {
      // Бюджет отказал уже на ротации: это конец запроса, а не падение хода.
      if (error?.budgetRefusal) {
        const notice = `\n\n_${error.budgetRefusal.message}_`
        flushSeam()
        fullContent += notice
        sendText(notice)
        sendToWindow(event, 'message-complete', { requestId: payload.requestId, done: true, ok: false,
          incomplete: true, aborted: false, content: fullContent, totalTokens, contextTokens, agentIndex, agentName })
        return { ok: false, incomplete: true, aborted: false, content: fullContent, totalTokens,
          contextTokens, agentIndex, agentName, reason: error.budgetRefusal.reason, message: error.budgetRefusal.message }
      }
      // Неудачные отправки уже списаны транспортом; здесь списывается только та,
      // что не дошла до fetch вовсе (нет ключей, отказ до первой попытки).
      if (!chatAttempts?.attempts) {
        payload.budget?.settle({ id: chatReservation.id, usage: null, agentIndex,
          outcome: signal?.aborted ? 'cancelled' : 'failed' })
      }
      payload.runContext?.recordModelCall?.({ kind: 'chat', agentIndex, model, body: bodyData, outcome: signal?.aborted ? 'cancelled' : 'failed' })
      throw error
    }

    const reader = response.body.getReader()
    buffer = ''
    finishReason = null
    let streamEnded = false

    try {
      while (!streamEnded) {
        const { done, value } = await readWithIdleTimeout(reader)
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed || trimmed.startsWith(':')) continue
          // Раньше здесь стоял выход из функции, и вместе с ним пропадала любая
          // возможность заметить, что ответ оборван: [DONE] приходит и после
          // finish_reason: length. Теперь это конец потока, а не конец ответа.
          if (trimmed === 'data: [DONE]') {
            streamEnded = true
            break
          }

          if (trimmed.startsWith('data: ')) {
            const jsonStr = trimmed.slice(6)
            // Разбор отделён от обработки намеренно. Раньше и то и другое стояло
            // в одном try с пустым catch, и он же глотал ошибку провайдера,
            // которую здесь бросают нарочно: половина ответа, тайм-аут — и ход
            // возвращался как удачный, без единого слова о случившемся.
            let data = null
            try { data = JSON.parse(jsonStr) } catch { continue }
            if (data.error) {
              throw new Error(data.error.message || 'OpenRouter прервал поток ошибкой.')
            }
            try {
              if (data.usage) {
                totalTokens = Number(data.usage.total_tokens || 0)
                requestTokens = totalTokens
                requestUsageSeen = true
                // Вход плюс только что сгенерированный ответ: он уже часть
                // переписки и уйдёт в окно следующим запросом.
                const promptTokens = Number(data.usage.prompt_tokens || 0)
                if (promptTokens) contextTokens = promptTokens + Number(data.usage.completion_tokens || 0)
                if (typeof tokenSaver !== 'undefined') {
                  const models = typeof store !== 'undefined' ? store.get('openrouterModelCache', null)?.models : undefined
                  const costUsd = tokenSaver.computeUsageCostUsd?.(data.usage, answeredModel || model, models)
                  tokenSaver.recordUsage(payload.chatId, data.usage, { costUsd, turnId: payload.requestId })
                  getDeskService()?.notifyWidgetData?.(payload.chatId, 'tokens', tokenSaver.getStats(payload.chatId))
                }
              }
              if (data.model) { answeredModel = data.model; responseModel = data.model }
              const choice = data.choices?.[0]
              if (!choice) continue
              if (choice.finish_reason) finishReason = choice.finish_reason

              const delta = choice.delta
              if (!delta) continue

              if (delta.reasoning || delta.thought || delta.reasoning_content) {
                const rText = delta.reasoning || delta.thought || delta.reasoning_content
                fullReasoning += rText
                sendToWindow(event, 'message-reasoning-chunk', { requestId: payload.requestId, text: rText, full: fullReasoning, agentIndex, agentName })
              }

              if (delta.content) {
                let text = thinkBuffer + delta.content
                thinkBuffer = ''

                while (text) {
                  if (!inThinkTag) {
                    const idx = text.indexOf('<think>')
                    if (idx !== -1) {
                      const before = text.slice(0, idx)
                      if (before) pushText(before)
                      inThinkTag = true
                      text = text.slice(idx + 7)
                      continue
                    }
                    let matchedPrefix = false
                    for (let len = Math.min(text.length, 6); len >= 1; len--) {
                      const tail = text.slice(-len)
                      if ('<think>'.startsWith(tail)) {
                        const before = text.slice(0, -len)
                        if (before) pushText(before)
                        thinkBuffer = tail
                        matchedPrefix = true
                        text = ''
                        break
                      }
                    }
                    if (!matchedPrefix) {
                      pushText(text)
                      text = ''
                    }
                  } else {
                    const idx = text.indexOf('</think>')
                    if (idx !== -1) {
                      const before = text.slice(0, idx)
                      if (before) {
                        fullReasoning += before
                        sendToWindow(event, 'message-reasoning-chunk', { requestId: payload.requestId, text: before, full: fullReasoning, agentIndex, agentName })
                      }
                      inThinkTag = false
                      text = text.slice(idx + 8)
                      continue
                    }
                    let matchedPrefix = false
                    for (let len = Math.min(text.length, 7); len >= 1; len--) {
                      const tail = text.slice(-len)
                      if ('</think>'.startsWith(tail)) {
                        const before = text.slice(0, -len)
                        if (before) {
                          fullReasoning += before
                          sendToWindow(event, 'message-reasoning-chunk', { requestId: payload.requestId, text: before, full: fullReasoning, agentIndex, agentName })
                        }
                        thinkBuffer = tail
                        matchedPrefix = true
                        text = ''
                        break
                      }
                    }
                    if (!matchedPrefix) {
                      fullReasoning += text
                      sendToWindow(event, 'message-reasoning-chunk', { requestId: payload.requestId, text, full: fullReasoning, agentIndex, agentName })
                      text = ''
                    }
                  }
                }
              }
            } catch { /* повреждённое событие потока: пропускаем, ошибку выше уже подняли */ }
          }
        }
      }
    } catch (err) {
      payload.budget?.settle({ id: chatReservationId(),
        usage: requestUsageSeen ? { total_tokens: requestTokens } : null,
        outcome: signal?.aborted ? 'cancelled' : 'failed', agentIndex })
      payload.runContext?.recordModelCall?.({ kind: 'chat', agentIndex, model, body: bodyData, answeredModel: responseModel,
        outcome: signal?.aborted ? 'cancelled' : 'failed' })
      if (thinkBuffer) {
        if (inThinkTag) fullReasoning += thinkBuffer
        else pushText(thinkBuffer)
        thinkBuffer = ''
      }
      if (signal?.aborted) {
        flushSeam()
        sendToWindow(event, 'message-complete', { requestId: payload.requestId, done: true, aborted: true, content: fullContent, totalTokens, contextTokens, agentIndex, agentName })
        return { ok: true, aborted: true, content: fullContent, agentIndex, agentName }
      }
      throw err
    }

    if (thinkBuffer) {
      if (inThinkTag) {
        fullReasoning += thinkBuffer
        sendToWindow(event, 'message-reasoning-chunk', { requestId: payload.requestId, text: thinkBuffer, full: fullReasoning, agentIndex, agentName })
      } else {
        pushText(thinkBuffer)
      }
      thinkBuffer = ''
    }

    flushSeam()

    payload.budget?.settle({ id: chatReservationId(),
      usage: requestUsageSeen ? { total_tokens: requestTokens } : null,
      outcome: signal?.aborted ? 'cancelled' : 'completed', agentIndex })

    payload.runContext?.recordModelCall?.({ kind: 'chat', agentIndex, model, body: bodyData, answeredModel: responseModel,
      outcome: signal?.aborted ? 'cancelled' : 'completed' })
    if (finishReason !== 'length' || signal?.aborted) break

    // Продолжений не осталось, а ответ всё ещё оборван. Единственное, чего здесь
    // нельзя делать, — закончить на половине слова так, будто это и был ответ.
    if (continuations >= MAX_ANSWER_CONTINUATIONS) {
      const notice = `\n\n_Ответ обрывается: модель ${MAX_ANSWER_CONTINUATIONS} раза подряд упиралась в предел длины. Отправьте «продолжай», чтобы дописать._`
      fullContent += notice
      sendText(notice)
      break
    }

    continuations++
    if (fullContent.trim()) {
      seam = { before: fullContent, pending: '' }
      messages.push({ role: 'assistant', content: fullContent })
      messages.push({
        role: 'user',
        content: 'Твой ответ оборвался на середине — ты упёрся в предел длины. ' +
          'Продолжи ровно с того места, где остановился, с той же буквы. ' +
          'Не повторяй уже написанное, не начинай заново, не подводи итог ' +
          'и не пиши вступлений вроде «продолжаю».'
      })
    } else {
      // Весь предел ушёл на размышления, и ответ не начался. Просить не думать
      // бесполезно: глубина — параметр запроса, а не выбор модели. Значит её
      // нужно выключить, иначе следующий заход повторит то же самое.
      applyModelParams(bodyData, model, 'off')
      messages.push({
        role: 'user',
        content: 'Ты израсходовал весь предел длины на размышления и не написал ' +
          'ни слова ответа. Начни ответ первым же словом и пиши коротко.'
      })
    }

    sendToWindow(event, 'agent-event', { requestId: payload.requestId,
      message: tr('Ответ упёрся в предел длины — продолжаю (%s)', continuations),
      agentIndex,
      agentName
    })
    }

    sendToWindow(event, 'message-complete', { requestId: payload.requestId, done: true, content: fullContent, reasoning: fullReasoning, totalTokens, contextTokens, answeredModel, agentIndex, agentName })
    return { ok: true, content: fullContent, reasoning: fullReasoning, totalTokens, contextTokens, answeredModel, agentIndex, agentName }
  }

  return { streamChatOpenRouter }
}

module.exports = { createChatStream }

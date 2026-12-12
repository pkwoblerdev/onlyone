'use strict'

const fs = require('node:fs/promises')

function registerChatSuggestionsIpc({
  app, ipcMain, buildNextSuggestionMessages, cleanNextSuggestion,
  TITLE_PROMPT, cleanTitle, DEFAULT_MODEL, activeSuggestionControllers,
  openRouterRequest, resolveEffort, findModelRecord
}) {
  // Titles used to be the first 40 characters of whatever was typed, so a chat
  // opened with a slash command was called "/consensus Разберите пож…". Ask the
  // model for a real one instead — small request, lowest effort the model allows.
  ipcMain.handle('generate-chat-title', async (_event, { userText, assistantText, model } = {}) => {
    const source = String(userText || '').slice(0, 2000)
    if (!source.trim()) return { title: null }

    const modelId = String(model || DEFAULT_MODEL)
    const bodyData = {
      model: modelId,
      messages: [
        {
          role: 'system',
          // Просьба и зачистка — в `chat-title.js`: правило одно, и у него есть
          // адресный набор. Держать копию текста здесь — значит потерять половину
          // требований при первой же правке.
          content: TITLE_PROMPT
        },
        {
          role: 'user',
          content: `Запрос пользователя:\n${source}\n\n${assistantText ? `Начало ответа:\n${String(assistantText).slice(0, 600)}\n\n` : ''}Название:`
        }
      ],
      temperature: 0.3,
      max_tokens: 400
    }

    const record = findModelRecord(modelId)
    const effort = resolveEffort(record, 'low')
    if (effort) bodyData.reasoning = { effort }
    else if (record?.reasoningMandatory) bodyData.reasoning = { enabled: true }

    try {
      const response = await openRouterRequest('/chat/completions', { body: bodyData })
      const data = await response.json()
      const raw = data?.choices?.[0]?.message?.content || ''

      // Последняя непустая строка (reasoning-модель иногда выдаёт поток
      // рассуждений перед ответом), кавычки, префикс «Название:» и эмодзи —
      // зачисткой ведает `chat-title.js`, там же, где живёт просьба.
      return { title: cleanTitle(raw) }
    } catch (error) {
      // A title is a nicety; never let it surface as a failed turn.
      return { title: null, error: error?.message }
    }
  })

  // A small, optional follow-up is generated after a completed standard-mode turn.
  // It is deliberately separate from the answer stream: failure is silent, Fast
  // never spends a request, and the renderer can cancel it when the user types.
  ipcMain.handle('generate-next-suggestion', async (_event, payload = {}) => {
    const userText = String(payload.userText || '').trim().slice(0, 1200)
    const assistantText = String(payload.assistantText || '').trim().slice(0, 3000)
    const modelId = String(payload.model || DEFAULT_MODEL).slice(0, 160)
    const requestId = String(payload.requestId || '').slice(0, 120)
    if (payload.fastMode || !userText || !assistantText || !requestId) return { suggestion: null }

    // The fixture keeps the real renderer → preload → IPC path under test without
    // calling a provider or touching a user's API balance. Only in unpacked builds.
    if (!app.isPackaged && process.env.ONECODE_SMOKE && process.env.ONECODE_SMOKE_FIXTURE) {
      let fixture
      try {
        fixture = JSON.parse(await fs.readFile(process.env.ONECODE_SMOKE_FIXTURE, 'utf8'))
      } catch (error) {
        // A broken fixture must never fall through to a billable provider request.
        return { suggestion: null, error: `Invalid smoke fixture: ${error?.message || error}` }
      }
      if (fixture?.nextSuggestion) {
        return { suggestion: cleanNextSuggestion(`${fixture.nextSuggestion} ${userText}`) }
      }
      return { suggestion: null, error: 'Smoke fixture has no nextSuggestion' }
    }

    const controller = new AbortController()
    activeSuggestionControllers.get(requestId)?.abort()
    activeSuggestionControllers.set(requestId, controller)
    const timeout = setTimeout(() => controller.abort(), 10000)
    try {
      const bodyData = {
        model: modelId,
        messages: buildNextSuggestionMessages(userText, assistantText),
        temperature: 0.3,
        max_tokens: 64
      }
      const record = findModelRecord(modelId)
      const effort = resolveEffort(record, 'low')
      if (effort) bodyData.reasoning = { effort }
      else if (record?.reasoningMandatory) bodyData.reasoning = { enabled: true }
      const response = await openRouterRequest('/chat/completions', {
        body: bodyData,
        signal: controller.signal
      })
      const data = await response.json()
      const raw = data?.choices?.[0]?.message?.content || ''
      return { suggestion: cleanNextSuggestion(raw) }
    } catch {
      // Suggestions are a nicety; never convert provider errors into chat errors.
      return { suggestion: null }
    } finally {
      clearTimeout(timeout)
      if (activeSuggestionControllers.get(requestId) === controller) {
        activeSuggestionControllers.delete(requestId)
      }
    }
  })

  ipcMain.handle('cancel-next-suggestion', (_event, requestId) => {
    const controller = activeSuggestionControllers.get(String(requestId || '').slice(0, 120))
    if (!controller) return { aborted: false }
    controller.abort()
    return { aborted: true }
  })
}

module.exports = { registerChatSuggestionsIpc }

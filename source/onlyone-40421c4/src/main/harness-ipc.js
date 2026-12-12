'use strict'

/**
 * IPC handlers and runtime services for harness profile, harness audit,
 * skill-autoboost, UI widgets, mod hooks, and project wisdom.
 */
function createHarnessIpc(deps) {
  const {
    app,
    join,
    ipcMain,
    isMainAppSender,
    readSecure,
    writeSecure,
    safeStorageAvailable,
    protectStore,
    unprotectStore,
    defaultModel,
    getWorkspace,
    workspaceRoots,
    commandRulesNow,
    getToolDefinitions,
    ensureMods,
    ensureDesk,
    getDeskService,
    getMainWindow,
    runModShell,
    redactSecrets,
    projectsList,
    modsV2Lib,
    uiWidgetsLib,
    harnessProfileLib,
    harnessAuditLib,
    skillAutoboostLib,
    wisdomLib,
    tokenSaver,
    budgetStateFor
  } = deps

  const modWidgetState = new Map()
  let widgetsService = null
  let skillAutoboostService = null
  let wisdomService = null

  function clearModWidgetState() {
    modWidgetState.clear()
  }

  function publishWidgetsChanged() {
    const win = getMainWindow()
    if (win && !win.isDestroyed()) win.webContents.send('ui-widgets:changed')
    getDeskService()?.notifyWidgets?.()
  }

  function applyPassiveModHooks(chatId, hook) {
    if (!chatId || !hook) return
    if (hook.deskActions.length) ensureDesk().open(chatId)
    if (!hook.widgetUpdates.length) return
    let state = modWidgetState.get(chatId)
    if (!state) state = new Map()
    modWidgetState.delete(chatId)
    modWidgetState.set(chatId, state)
    if (modWidgetState.size > 32) modWidgetState.delete(modWidgetState.keys().next().value)
    for (const { modId, widgetId, ...patch } of hook.widgetUpdates) {
      const key = modId + ':' + widgetId
      state.set(key, { ...state.get(key), ...patch, event: hook.event })
      if (state.size > 256) state.delete(state.keys().next().value)
    }
    publishWidgetsChanged()
  }

  async function applyTurnModHooks(event, payload, signal, hook, agentIndex) {
    if (!hook || signal?.aborted) return ''
    applyPassiveModHooks(payload.chatId, hook)
    if (payload.params?.useTools === false || (payload.modTools && !payload.modTools.includes('run_command'))) return ''
    const results = []
    for (const item of hook.commands) {
      const result = await runModShell(event, payload, signal, item.command, item.cwd, agentIndex)
      const summary = result.error || result.message || result.output || result.stdout || ''
      results.push(redactSecrets(String(summary)).slice(0, 2000))
    }
    return results.filter(Boolean).join('\n\n')
  }

  function runInstalledModHooks(name, context) {
    try {
      const ws = getWorkspace()
      return modsV2Lib.runHooks(name, {
        ...context,
        cwd: context?.cwd || ws.path,
        roots: workspaceRoots(),
        mods: ensureMods().list().mods,
        commandRules: commandRulesNow()
      })
    } catch (err) {
      console.warn('mods hook:', err?.message || err)
      return null
    }
  }

  function ensureWidgets() {
    if (!widgetsService) {
      const storage = require('./mods-store.cjs').createStore({
        file: join(app.getPath('userData'), 'ui-widgets.json'),
        protect: text => { if (!safeStorageAvailable()) throw Error('Widget encryption unavailable'); return protectStore(text) },
        unprotect: body => { if (!safeStorageAvailable()) throw Error('Widget encryption unavailable'); return unprotectStore(body) }
      })
      const items = storage.load()
      widgetsService = uiWidgetsLib.createWidgetService({ storage: { get: () => items, set: (_key, next) => storage.save(next) } })
    }
    return widgetsService
  }

  function widgetView(surface, chatId) {
    let widgets = []
    try {
      widgets = ensureWidgets().list(surface).map(({ html, ...widget }) => ({
        ...widget,
        url: 'onecode-artifact://widget-' + widget.id + '/index.html?v=' + widget.updatedAt
      }))
    } catch (err) {
      console.warn('Widget storage unavailable:', err?.code || err?.name)
    }
    try {
      const state = modWidgetState.get(chatId)
      for (const item of ensureMods().list().mods) {
        if (!item.enabled) continue
        for (const widget of item.package.widgets || []) {
          // 'status' stays compact in the existing chat slot. 'both' is an
          // explicit opt-in to a second view, not a second instance of the mod.
          if (surface !== 'desk' && surface !== 'right') continue
          if (widget.surface !== 'both' && (widget.surface === 'desk') !== (surface === 'desk')) continue
          const id = item.package.id + ':' + widget.id
          const update = state?.get(id)
          widgets.push({
            id,
            surface,
            declaredSurface: widget.surface,
            kind: widget.kind,
            source: update ? { event: update.event, hookId: update.hookId } : null,
            title: widget.title,
            text: update?.text ?? widget.initialText,
            tone: update?.tone ?? widget.tone,
            state: update?.state
          })
        }
      }
    } catch (err) {
      console.warn('Mod widget storage unavailable:', err?.code || err?.name)
    }
    return widgets
  }

  function widgetData(chatId) {
    return { tokens: tokenSaver.getStats(chatId), budget: budgetStateFor(chatId), agents: [] }
  }

  function ensureSkillAutoboost() {
    if (!skillAutoboostService) {
      skillAutoboostService = skillAutoboostLib.createSkillAutoboost({ readSecure, writeSecure })
    }
    return skillAutoboostService
  }

  function ensureWisdom() {
    if (!wisdomService) {
      wisdomService = wisdomLib.createWisdom({
        storage: require('./mods-store.cjs').createStore({
          file: join(app.getPath('userData'), 'project-wisdom.json'),
          protect: text => { if (!safeStorageAvailable()) throw Object.assign(Error('Wisdom encryption unavailable'), { code: 'mods-encryption-unavailable' }); return protectStore(text) },
          unprotect: body => { if (!safeStorageAvailable()) throw Object.assign(Error('Wisdom encryption unavailable'), { code: 'mods-encryption-unavailable' }); return unprotectStore(body) }
        })
      })
    }
    return wisdomService
  }

  async function handleWisdom(event, input, fn) {
    if (!isMainAppSender(event)) return { ok: false, code: 'forbidden' }
    const projectId = typeof input?.projectId === 'string' ? input.projectId : ''
    if (!projectId || !projectsList().some(p => p && p.id === projectId)) return { ok: false, code: 'project-not-found' }
    try { return await fn(projectId, input || {}) } catch { return { ok: false, code: 'storage-unavailable' } }
  }

  function getHarnessProfileTier(model) {
    return harnessProfileLib.resolveHarnessProfile({
      model: String(model || defaultModel),
      override: typeof readSecure === 'function' ? readSecure('harnessProfile', 'auto') : 'auto',
      abMode: typeof readSecure === 'function' ? readSecure('harnessAbMode', 'A') : 'A'
    }).tier
  }

  function registerIpc() {
    ipcMain.handle('ui-widgets:list', (event, surface, chatId) => {
      if (!isMainAppSender(event)) return []
      return widgetView(surface, chatId)
    })

    ipcMain.handle('ui-widgets:remove', (event, id) => {
      const deskChatId = getDeskService()?.chatForEvent(event)
      if (!isMainAppSender(event) && !deskChatId) return { ok: false, code: 'forbidden' }
      try {
        const service = ensureWidgets()
        if (deskChatId && service.get(id)?.surface !== 'desk') return { ok: false, code: 'forbidden' }
        const removed = service.remove(id)
        if (removed) publishWidgetsChanged()
        return { ok: true, removed }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    ipcMain.handle('ui-widgets:data', (event, { chatId } = {}) => {
      if (!isMainAppSender(event)) return {}
      return widgetData(chatId || '')
    })

    ipcMain.handle('harness-profile:get', event => {
      if (!isMainAppSender(event)) return { override: 'auto', abMode: 'A' }
      return {
        override: harnessProfileLib.normalizeOverride(readSecure('harnessProfile', 'auto')),
        abMode: harnessProfileLib.normalizeAbMode(readSecure('harnessAbMode', 'A'))
      }
    })

    ipcMain.handle('harness-profile:set', (event, rawInput) => {
      if (!isMainAppSender(event)) return { ok: false, code: 'forbidden' }
      const input = rawInput && typeof rawInput === 'object' ? rawInput : {}
      const override = harnessProfileLib.normalizeOverride(input.override ?? readSecure('harnessProfile', 'auto'))
      const abMode = harnessProfileLib.normalizeAbMode(input.abMode !== undefined ? input.abMode : readSecure('harnessAbMode', 'A'))
      try {
        writeSecure('harnessProfile', override)
        writeSecure('harnessAbMode', abMode)
        return { ok: true, override, abMode }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    ipcMain.handle('harness:audit', async (event, rawInput) => {
      if (!isMainAppSender(event)) return { ok: false, code: 'forbidden' }
      const input = rawInput && typeof rawInput === 'object' ? rawInput : {}
      const mode = input.mode === 'prompts' ? 'prompts' : 'harness'
      const rootDir = getWorkspace()?.path
      if (!rootDir) return { ok: false, code: 'workspace-required' }
      try {
        const started = performance.now()
        const model = String(input.model || defaultModel)
        const profile = harnessProfileLib.resolveHarnessProfile({
          model,
          override: readSecure('harnessProfile', 'auto'),
          abMode: readSecure('harnessAbMode', 'A')
        })
        const tools = mode === 'harness' ? getToolDefinitions() : []
        const mods = mode === 'harness' && typeof ensureMods === 'function' ? ensureMods().list().mods || [] : []
        const result = mode === 'prompts'
          ? harnessAuditLib.auditPrompts({ rootDir, profile: profile.tier })
          : harnessAuditLib.auditHarness({
              rootDir,
              profile: profile.tier,
              settings: { harnessProfile: profile.tier, model },
              tools,
              mods
            })
        // A static inspection does not observe an agent turn. Never grant a
        // passing runtime score for absent settings, even if the caller claims them.
        const coverage = !result.summary.filesScanned ? 'empty' : mode === 'harness' ? 'partial' : 'scanned'
        const complete = coverage === 'scanned'
        const scope = { tools: tools.length, mods: mods.length, runtime: false, durationMs: Math.round(performance.now() - started) }
        return {
          ...result, ok: true, auditOk: result.ok && complete, rootDir, coverage, scope,
          score: complete ? result.score : null,
          summary: complete ? result.summary : { ...result.summary, text: '' }
        }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    ipcMain.handle('wisdom:list', (event, input) => handleWisdom(event, input, projectId => ensureWisdom().list(projectId)))
    ipcMain.handle('wisdom:set-auto', (event, input) => handleWisdom(event, input, (projectId, data) => ensureWisdom().setAutoLearn(projectId, data.enabled)))
    ipcMain.handle('wisdom:add', (event, input) => handleWisdom(event, input, (projectId, data) => ensureWisdom().add(projectId, data.item || {})))
    ipcMain.handle('wisdom:pin', (event, input) => handleWisdom(event, input, (projectId, data) => ensureWisdom().pin(projectId, data.id, data.pinned)))
    ipcMain.handle('wisdom:remove', (event, input) => handleWisdom(event, input, (projectId, data) => ensureWisdom().remove(projectId, data.id)))
    ipcMain.handle('wisdom:clear', (event, input) => handleWisdom(event, input, projectId => ensureWisdom().clear(projectId)))
  }

  return {
    registerIpc,
    clearModWidgetState,
    applyPassiveModHooks,
    applyTurnModHooks,
    runInstalledModHooks,
    ensureWidgets,
    widgetView,
    publishWidgetsChanged,
    widgetData,
    ensureSkillAutoboost,
    ensureWisdom,
    getHarnessProfileTier
  }
}

module.exports = { createHarnessIpc }

'use strict'

/**
 * IPC handlers and main-process bridge for mobile remote-control pairing, relay, and approvals.
 */
function createRemoteIpc (deps) {
  const {
    app,
    crypto,
    dialog,
    ipcMain,
    fsSync,
    join,
    createRemoteControl,
    relayUrl,
    taskWindow,
    tr,
    safeStorageAvailable,
    protectStore,
    unprotectStore,
    unwrapProtectedBytes,
    pendingApprovals,
    pendingQuestions,
    activeAbortControllers,
    flushConversations
  } = deps

  const remoteReplies = new Map()
  let remoteCore = null

  function remoteFile () { return join(app.getPath('userData'), 'remote-control.json') }
  const remoteStore = {
    read () {
      try { return JSON.parse(unwrapProtectedBytes(fsSync.readFileSync(remoteFile())).toString('utf8')) } catch { return null }
    },
    write (value) {
      const body = JSON.stringify(value)
      const bytes = safeStorageAvailable() ? JSON.stringify({ enc: 'safeStorage', data: protectStore(body) }) : body
      const file = remoteFile()
      try {
        if (fsSync.existsSync(file)) {
          const existing = fsSync.readFileSync(file, 'utf8')
          let parsed = null
          try { parsed = JSON.parse(existing) } catch { /* best-effort cleanup */ }
          if (parsed && parsed.enc === 'safeStorage' && typeof parsed.data === 'string') {
            let ok = false
            try { unprotectStore(parsed.data); ok = true } catch { /* best-effort cleanup */ }
            if (!ok) {
              const aside = `${file}.corrupt-key-${Date.now()}`
              fsSync.writeFileSync(aside, existing, 'utf8')
            }
          }
        }
      } catch { /* best-effort cleanup */ }
      const tmp = `${file}.tmp-${process.pid}`
      fsSync.writeFileSync(tmp, bytes, 'utf8')
      fsSync.renameSync(tmp, file)
    }
  }

  function askRemoteWindow (method, params) {
    const win = taskWindow()
    if (!win) return Promise.reject(new Error('окно onlyone закрыто'))
    const id = crypto.randomUUID()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (remoteReplies.delete(id)) reject(new Error('окно не ответило')) }, 15000)
      remoteReplies.set(id, { resolve: value => { clearTimeout(timer); resolve(value) }, reject: error => { clearTimeout(timer); reject(error) } })
      win.webContents.send('remote-request', { id, method, params })
    })
  }

  const DURABLE_CHAT_METHODS = new Set(['chats.list', 'chat.get', 'chat.send'])

  async function askRendererDurable (method, params) {
    // Before returning chat history or acknowledging a remote send to mobile,
    // ensure pending in-memory bulk-store conversation writes are flushed to disk
    // so the phone never clears its outbox while the message only exists in RAM.
    if (typeof flushConversations === 'function' && DURABLE_CHAT_METHODS.has(method)) {
      await flushConversations()
    }
    const result = await askRemoteWindow(method, params)
    if (typeof flushConversations === 'function' && DURABLE_CHAT_METHODS.has(method)) {
      await flushConversations()
    }
    return result
  }

  function remoteControlCore () {
    if (remoteCore) return remoteCore
    remoteCore = createRemoteControl({
      WebSocketImpl: globalThis.WebSocket,
      relayUrl,
      desktopName: require('node:os').hostname(),
      version: app.getVersion(),
      store: remoteStore,
      askRenderer: askRendererDurable,
      confirmDevice: async ({ name, sas }) => {
        if (!app.isPackaged && process.env.ONECODE_E2E === '1' && process.env.ONECODE_REMOTE_AUTOAPPROVE === '1') return true
        const win = taskWindow()
        const answer = await dialog.showMessageBox(win || undefined, {
          type: 'question',
          buttons: [tr('Подключить'), tr('Отклонить')],
          defaultId: 1,
          cancelId: 1,
          title: 'onlyone',
          message: tr('Подключить устройство «%s»?', name),
          detail: tr('Цифры сверки: %s. Они должны совпасть с теми, что показаны на телефоне. Если не совпадают или вы не подключали телефон, нажмите «Отклонить».', sas)
        })
        return answer.response === 0
      },
      listApprovals: () => [...pendingApprovals.entries()].map(([id, item]) => ({ id, requestId: item.requestId, summary: item.summary, details: item.details, diff: item.diff, risk: item.risk })),
      resolveApproval: (id, approved) => {
        const pending = pendingApprovals.get(id)
        if (!pending) return false
        pendingApprovals.delete(id)
        pending.resolve(Boolean(approved))
        return true
      },
      listQuestions: () => [...pendingQuestions.entries()].map(([id, item]) => ({ id, requestId: item.requestId, question: item.question, options: item.options, asker: item.asker, note: item.note })),
      resolveQuestion: (id, answer) => {
        const pending = pendingQuestions.get(id)
        if (!pending) return false
        pendingQuestions.delete(id)
        pending.resolve(String(answer).trim().slice(0, 2000))
        return true
      },
      abortRun: requestId => {
        const controller = activeAbortControllers.get(requestId)
        if (!controller) return false
        try { controller.abort(new Error('остановлено с телефона')) } catch { /* уже остановлен */ }
        return true
      },
      onChange: state => { const win = taskWindow(); if (win) win.webContents.send('remote-state-changed', state) }
    })
    return remoteCore
  }

  function remotePulse () {
    if (!remoteCore) return
    remoteCore.broadcast('pending-changed', {}).catch(() => {})
  }

  function stopRemote () {
    if (remoteCore) remoteCore.stop()
  }

  function registerIpc () {
    ipcMain.on('remote-reply', (_event, payload) => {
      const entry = remoteReplies.get(String(payload?.id || ''))
      if (!entry) return
      remoteReplies.delete(String(payload.id))
      if (payload.error) entry.reject(new Error(String(payload.error).slice(0, 300))); else entry.resolve(payload.result)
    })
    ipcMain.on('remote-chat-changed', (_event, payload) => {
      if (!remoteCore) return
      const notify = () => remoteCore.broadcast('chat-changed', payload || {}).catch(() => {})
      if (typeof flushConversations === 'function') {
        flushConversations().then(notify, () => {})
      } else {
        notify()
      }
    })
    ipcMain.handle('remote-state', () => remoteControlCore().state())
    ipcMain.handle('remote-set-enabled', (_event, value) => remoteControlCore().setEnabled(Boolean(value)))
    ipcMain.handle('remote-begin-pairing', async () => {
      try {
        const pairing = await remoteControlCore().beginPairing()
        if (!app.isPackaged && process.env.ONECODE_E2E === '1' && process.env.ONECODE_REMOTE_CODE_FILE) fsSync.writeFileSync(process.env.ONECODE_REMOTE_CODE_FILE, pairing.code)
        return { ok: true, pairing }
      } catch (error) { return { ok: false, error: String(error?.message || error) } }
    })
    ipcMain.handle('remote-cancel-pairing', () => { remoteControlCore().cancelPairing(); return remoteControlCore().state() })
    ipcMain.handle('remote-revoke-all', () => remoteControlCore().revokeAll())
  }

  return { remoteControlCore, remotePulse, stopRemote, registerIpc, askRendererDurable }
}

module.exports = { createRemoteIpc }

'use strict'

/**
 * IPC handlers for Ultra layout, Ultra workspace crate export/import, and UI config reset.
 */
function createUltraWorkspaceIpc (deps) {
  const {
    app,
    BrowserWindow,
    dialog,
    ipcMain,
    fsSync,
    createWorkspaceStore,
    workspaceCrate,
    uiConfig,
    safeStorageAvailable,
    protectStore,
    unprotectStore,
    readUltraLayout,
    writeUltraLayout
  } = deps

  function workspaceRead () {
    const dir = app.getPath('userData')
    return createWorkspaceStore({
      dir,
      fs: fsSync,
      protect: body => (safeStorageAvailable() ? protectStore(body) : null),
      unprotect: body => (safeStorageAvailable() ? unprotectStore(body) : body)
    })
  }

  function registerIpc () {
    ipcMain.handle('get-ultra-layout', async () => readUltraLayout())
    ipcMain.handle('set-ultra-layout', async (_event, map) => {
      try {
        return writeUltraLayout(map)
      } catch (error) {
        return { ok: false, error: String((error && error.message) || error) }
      }
    })

    ipcMain.handle('get-ultra-workspace', async () => workspaceRead().load())
    ipcMain.handle('ultra-workspace-preview', async () => workspaceRead().preview())

    ipcMain.handle('save-ultra-workspace', async (_event, workspace, meta) => {
      try {
        return workspaceRead().save(workspace, meta)
      } catch (error) {
        return { ok: false, reason: String((error && error.message) || error) }
      }
    })

    ipcMain.handle('export-ultra-workspace', async (_event, workspace, meta) => {
      const clean = workspaceCrate.normalize(workspace)
      const target = await dialog.showSaveDialog(BrowserWindow.getFocusedWindow() || undefined, {
        title: 'Выгрузить Workspace',
        defaultPath: `${(clean.name || 'Workspace').replace(/[\\/:*?"<>|]/g, '_')}.workspace`,
        filters: [{ name: 'Workspace onlyone', extensions: ['workspace'] }]
      })
      if (target.canceled || !target.filePath) return { ok: false, reason: 'выгрузка отменена' }
      return workspaceRead().exportTo(target.filePath, workspace, meta)
    })

    ipcMain.handle('import-ultra-workspace', async () => {
      const picked = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() || undefined, {
        title: 'Открыть Workspace',
        properties: ['openFile'],
        filters: [{ name: 'Workspace onlyone', extensions: ['workspace', 'json'] }]
      })
      if (picked.canceled || !picked.filePaths?.length) return { ok: false, reason: 'открытие отменено' }
      const storeNow = workspaceRead()
      const before = storeNow.load()
      const landed = storeNow.importFrom(picked.filePaths[0], { available: [] })
      if (!landed.ok) return landed
      const previous = before.ok ? before.workspace.blocks : []
      const current = readUltraLayout()
      const map = {}
      landed.workspace.blocks.forEach((one, index) => {
        const was = previous[index]
        if (!was) return
        const key = Object.keys(current).find(id => current[id] && String(current[id].x) === String(was.x)) ||
          Object.keys(current)[index]
        if (key) map[key] = { ...current[key], x: one.x, y: one.y, w: one.w, h: one.h, zone: one.zone }
      })
      const written = Object.keys(map).length ? writeUltraLayout(map) : { ok: true, keys: 0 }
      return { ...landed, layout: written }
    })

    ipcMain.handle('reset-ui-config', async () => {
      const res = uiConfig.reset(app.getPath('userData'))
      if (res.ok) {
        BrowserWindow.getAllWindows().forEach(win => {
          if (!win.isDestroyed()) win.webContents.send('ui-config-changed', res.config)
        })
      }
      return res
    })
  }

  return { workspaceRead, registerIpc }
}

module.exports = { createUltraWorkspaceIpc }

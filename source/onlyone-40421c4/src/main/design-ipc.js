'use strict'

const crypto = require('node:crypto')
const { basename, join } = require('node:path')
const { unzip } = require('./design/unzip')

const REF_PICK_FILTERS = [
  { name: 'Все файлы', extensions: ['*'] },
  { name: 'Изображения', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'bmp'] },
  { name: 'Архивы', extensions: ['zip'] },
  { name: 'Тексты и данные', extensions: ['txt', 'md', 'json', 'csv', 'yml', 'yaml', 'html', 'css', 'js'] }
]

const MAX_REF_BYTES = 100 * 1024 * 1024

// Вставка из буфера. У скриншота нет ни пути, ни имени, поэтому содержимое
// приходит data-адресом, а имя придумывается здесь — по типу и времени.
const PASTE_EXT = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif',
  'image/webp': '.webp', 'image/avif': '.avif', 'image/bmp': '.bmp',
  'image/svg+xml': '.svg', 'text/plain': '.txt', 'text/html': '.html',
  'application/json': '.json', 'application/zip': '.zip'
}

function createDesignIpc({
  app,
  ipcMain,
  dialog,
  shell,
  fs,
  ensureDesignStore,
  getMainWindow,
  describeAttachment,
  isMainAppSender
}) {
  const denyForeign = event => typeof isMainAppSender === 'function' && !isMainAppSender(event)
  // Кладёт один файл. Архив распаковывается в папку со своим именем, чтобы его
  // содержимое было видно и модели, и макету.
  async function addDesignReference(designId, sourcePath) {
    const store = ensureDesignStore()
    const info = await fs.stat(sourcePath)
    if (info.size > MAX_REF_BYTES) {
      throw new Error(`«${basename(sourcePath)}» весит больше 100 МБ.`)
    }
    if (!sourcePath.toLowerCase().endsWith('.zip')) {
      return [await store.addRef(designId, sourcePath)]
    }
    const files = unzip(await fs.readFile(sourcePath))
    if (!files.length) throw new Error(`Архив «${basename(sourcePath)}» пуст.`)
    const folder = basename(sourcePath).replace(/\.zip$/i, '') || 'архив'
    const added = []
    for (const file of files) {
      added.push(await store.writeRef(designId, `${folder}/${file.name}`, file.data))
    }
    return added
  }

  function register() {
    ipcMain.handle('design-components', async (event, designId) => {
      if (denyForeign(event)) return { ok: false, error: 'forbidden' }
      try {
        const store = ensureDesignStore()
        return { ok: true, components: await store.list(designId), entry: await store.getEntry(designId) }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    // History of one component, and the way back into it. The window asks for this
    // before it offers Ctrl+Z, and the store — not the caller — decides whether a
    // given version belongs to the design and component named in the request.
    ipcMain.handle('design-versions', async (event, designId, component) => {
      if (denyForeign(event)) return { ok: false, error: 'forbidden' }
      try {
        return { ok: true, versions: await ensureDesignStore().listVersions(designId, component) }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    ipcMain.handle('design-restore-version', async (event, designId, component, version) => {
      if (denyForeign(event)) return { ok: false, error: 'forbidden' }
      try {
        return { ok: true, ...(await ensureDesignStore().restoreVersion(designId, component, version)) }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    ipcMain.handle('design-delete', async (event, designId) => {
      if (denyForeign(event)) return { ok: false, error: 'forbidden' }
      try {
        await ensureDesignStore().removeDesign(designId)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    ipcMain.handle('design-refs', async (event, designId) => {
      if (denyForeign(event)) return { ok: false, error: 'forbidden' }
      try {
        return { ok: true, refs: await ensureDesignStore().listRefs(designId) }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    // Пути приходят либо из системного диалога, либо из перетаскивания на окно.
    ipcMain.handle('design-add-refs', async (event, designId, paths) => {
      if (denyForeign(event)) return { ok: false, error: 'forbidden' }
      try {
        let chosen = Array.isArray(paths) ? paths.filter(Boolean) : []
        if (!chosen.length) {
          const picked = await dialog.showOpenDialog(getMainWindow(), {
            title: 'Приложить референсы',
            properties: ['openFile', 'multiSelections'],
            filters: REF_PICK_FILTERS
          })
          if (picked.canceled) return { ok: true, refs: [], canceled: true }
          chosen = picked.filePaths
        }
        const added = []
        const failures = []
        for (const item of chosen) {
          try {
            added.push(...await addDesignReference(designId, item))
          } catch (err) {
            // Один битый архив не должен отменять остальные приложенные файлы.
            failures.push(`${basename(item)}: ${String(err?.message || err)}`)
          }
        }
        return { ok: true, refs: added, failures }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    ipcMain.handle('design-paste-ref', async (event, designId, dataUrl, suggestedName) => {
      if (denyForeign(event)) return { ok: false, error: 'forbidden' }
      try {
        const match = String(dataUrl || '').match(/^data:([^;,]+)(;base64)?,([\s\S]*)$/)
        if (!match) throw new Error('Из буфера пришло не содержимое файла.')
        const [, mime, base64, payload] = match
        const bytes = base64
          ? Buffer.from(payload, 'base64')
          : Buffer.from(decodeURIComponent(payload), 'utf8')
        if (!bytes.length) throw new Error('Из буфера пришёл пустой файл.')
        if (bytes.length > MAX_REF_BYTES) throw new Error('Вставленный файл больше 100 МБ.')

        const store = ensureDesignStore()

        // Архив, вставленный из буфера, распаковывается так же, как приложенный.
        if (mime === 'application/zip' || /\.zip$/i.test(suggestedName || '')) {
          const files = unzip(bytes)
          if (!files.length) throw new Error('Вставленный архив пуст.')
          const folder = String(suggestedName || 'архив').replace(/\.zip$/i, '') || 'архив'
          const added = []
          for (const file of files) added.push(await store.writeRef(designId, `${folder}/${file.name}`, file.data))
          return { ok: true, refs: added }
        }

        // Местное время, а не UTC: пользователь ищет вставку по тому времени,
        // которое видел на часах, когда её делал.
        const now = new Date()
        const pad = n => String(n).padStart(2, '0')
        const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
          ` ${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`
        const name = suggestedName && suggestedName !== 'image.png'
          ? suggestedName
          : `вставка ${stamp}${PASTE_EXT[mime] || '.bin'}`
        // Через refsFolder имя проходит проверку и не может выйти за пределы папки.
        const dir = join(await store.ensure(designId), 'refs')
        await fs.mkdir(dir, { recursive: true })
        const free = await store.freeRefName(dir, name.replace(/[<>:"|?*]/g, '_'))
        return { ok: true, refs: [await store.writeRef(designId, free, bytes)] }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    ipcMain.handle('design-remove-ref', async (event, designId, name) => {
      if (denyForeign(event)) return { ok: false, error: 'forbidden' }
      try {
        await ensureDesignStore().removeRef(designId, name)
        return { ok: true }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    ipcMain.handle('design-reveal', async (event, designId) => {
      if (denyForeign(event)) return { ok: false, error: 'forbidden' }
      try {
        const dir = await ensureDesignStore().ensure(designId)
        shell.openPath(dir)
        return { ok: true, path: dir }
      } catch (err) {
        return { ok: false, error: String(err?.message || err) }
      }
    })

    ipcMain.handle('design-handoff', async (event, designId) => {
      if (denyForeign(event)) return { ok: false, error: 'forbidden' }
      try {
        const store = ensureDesignStore()
        const components = await store.list(designId)
        if (!components.length) throw new Error('Сначала создайте макет.')
        const entry = await store.getEntry(designId) || components[0]
        const source = await store.ensure(designId)
        const folder = join(app.getPath('userData'), 'design-handoffs', `${designId}-${crypto.randomUUID()}`)
        await fs.mkdir(folder, { recursive: true })
        for (const file of [...components, 'dc-runtime.js', 'react.production.min.js', 'react-dom.production.min.js', 'react-LICENSE.txt', 'react-dom-LICENSE.txt']) {
          await fs.copyFile(join(source, file), join(folder, file))
        }
        const ordered = [entry, ...components.filter(n => n !== entry)]
        const attachments = await Promise.all(ordered.slice(0, 12).map(file => describeAttachment(join(folder, file))))
        return { ok: true, folder, entry, components, attachments }
      } catch (error) { return { ok: false, error: error.message } }
    })
  }

  return { addDesignReference, register }
}

module.exports = {
  REF_PICK_FILTERS,
  MAX_REF_BYTES,
  PASTE_EXT,
  createDesignIpc
}

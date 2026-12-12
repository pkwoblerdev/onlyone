'use strict'

const fs = require('node:fs/promises')
const crypto = require('node:crypto')
const { resolve, join, basename } = require('node:path')

function registerAttachmentIpc({
  app, BrowserWindow, ipcMain, dialog,
  safeStorageAvailable, protectStore, unwrapProtectedBytes, workspace,
  MAX_ATTACHMENT_BYTES, MAX_TEXT_ATTACHMENT_BYTES, describeAttachment, findPathsInText
}) {
  // Attachment IPCs. These read outside the workspace sandbox on purpose: the user
  // picked the file themselves, which is consent the agent's own tools never have.
  // В тестах — очередь путей ONECODE_TEST_PICK_ATTACH (через «;»): каждый выбор берёт один путь
  const testPickAttach = !app.isPackaged && process.env.ONECODE_TEST_PICK_ATTACH
    ? process.env.ONECODE_TEST_PICK_ATTACH.split(';').filter(Boolean) : []
  ipcMain.handle('pick-attachments', async event => {
    if (testPickAttach.length) { try { return [await describeAttachment(testPickAttach.shift())] } catch { return [] } }
    const parent = BrowserWindow.fromWebContents(event.sender)
    const result = await dialog.showOpenDialog(parent, {
      title: 'Прикрепить файлы',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Всё', extensions: ['*'] },
        { name: 'Изображения', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] },
        { name: 'Документы', extensions: ['pdf', 'md', 'txt', 'csv', 'json', 'yaml', 'yml'] },
        { name: 'Видео', extensions: ['mp4', 'webm', 'mov', 'mkv'] }
      ]
    })
    if (result.canceled) return []

    const out = []
    for (const filePath of result.filePaths.slice(0, 12)) {
      try {
        out.push(await describeAttachment(filePath))
      } catch {}
    }
    return out
  })

  // A picture shown as the word "screenshot.png" tells you nothing about which
  // screenshot. The renderer cannot read files itself — the content policy allows
  // only self and data: URIs — so the thumbnail is built here and handed over as
  // a data URL, downscaled so a 12-megapixel photo does not travel over IPC whole.
  ipcMain.handle('attachment-thumbnail', async (_event, filePath) => {
    const target = String(filePath || '')
    if (!target) return null

    try {
      const stat = await fs.stat(target)
      if (!stat.isFile() || stat.size > MAX_ATTACHMENT_BYTES) return null

      let raw = unwrapProtectedBytes(await fs.readFile(target))

      const { nativeImage } = require('electron')
      const image = nativeImage.createFromBuffer(raw)

      if (!image.isEmpty()) {
        const size = image.getSize()
        const scaled = size.width > 320
          ? image.resize({ width: 320, quality: 'good' })
          : image
        // JPEG at 70 keeps a thumbnail small; a PNG of a photo would be megabytes.
        const jpeg = scaled.toJPEG(70)
        if (jpeg.length) return { mime: 'image/jpeg', data: jpeg.toString('base64') }
      }

      if (raw.length <= 512 * 1024) {
        const mime = /\.jpe?g$/i.test(target) ? 'image/jpeg'
          : /\.gif$/i.test(target) ? 'image/gif'
          : /\.webp$/i.test(target) ? 'image/webp'
          : /\.bmp$/i.test(target) ? 'image/bmp'
          : 'image/png'
        return { mime, data: raw.toString('base64') }
      }

      return null
    } catch {
      return null
    }
  })

  // Ctrl+V with an image on the clipboard has no file behind it, so one is made:
  // the bytes are written into the app's own temp folder and attached from there
  // like any other file.
  // Снимок вкладки браузера для наблюдателя: кладётся в папку проекта `onlyone-screens/` — модель
  // видит его как обычный файл проекта, а к сообщению он прикладывается как картинка.
  ipcMain.handle('save-page-screenshot', async (_event, payload) => {
    const data = String(payload?.dataUrl || '')
    const match = /^data:image\/png;base64,([\s\S]+)$/i.exec(data)
    if (!match) throw new Error('Снимок вкладки не получен.')
    const buffer = Buffer.from(match[1], 'base64')
    if (buffer.length > MAX_ATTACHMENT_BYTES) throw new Error('Снимок больше 64 МБ.')
    const base = workspace.path ? resolve(workspace.path) : join(app.getPath('userData'), 'pasted')
    const dir = workspace.path ? join(base, 'onlyone-screens') : base
    await fs.mkdir(dir, { recursive: true })
    const name = `page-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.png`
    const target = join(dir, name)
    await fs.writeFile(target, buffer)
    const described = await describeAttachment(target)
    return { attachment: described, path: workspace.path ? `onlyone-screens/${name}` : target }
  })

  ipcMain.handle('save-pasted-image', async (_event, payload) => {
    const data = String(payload?.dataUrl || '')
    const match = /^data:image\/(png|jpe?g|gif|webp|bmp);base64,([\s\S]+)$/i.exec(data)
    if (!match) throw new Error('В буфере обмена нет картинки.')

    const buffer = Buffer.from(match[2], 'base64')
    if (buffer.length > MAX_ATTACHMENT_BYTES) throw new Error('Картинка больше 64 МБ.')

    const dir = join(app.getPath('userData'), 'pasted')
    await fs.mkdir(dir, { recursive: true })

    const extension = match[1].toLowerCase() === 'jpeg' ? 'jpg' : match[1].toLowerCase()
    const name = `paste-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${extension}`
    const target = join(dir, name)
    let bytesToWrite = buffer
    if (safeStorageAvailable()) {
      bytesToWrite = JSON.stringify({
        enc: 'safeStorage',
        data: protectStore(buffer.toString('base64')),
        b64: true
      })
    }
    await fs.writeFile(target, bytesToWrite)

    return describeAttachment(target)
  })

  // Длинный текст из буфера не высыпается в поле ввода: он становится файлом-вложением и ложится плиткой над полем
  // (paste-tiles.js). Плитке нужно начало текста и число строк — их и отдаёт этот канал вместе с обычным описанием вложения.
  ipcMain.handle('save-pasted-text', async (_event, payload) => {
    const text = String(payload?.text ?? '')
    if (!text.trim()) throw new Error('В буфере обмена нет текста.')
    const buffer = Buffer.from(text, 'utf8')
    if (buffer.length > MAX_TEXT_ATTACHMENT_BYTES) throw new Error('Вставленный текст больше 512 КБ: приложите его файлом.')
    const dir = join(app.getPath('userData'), 'pasted')
    await fs.mkdir(dir, { recursive: true })
    const target = join(dir, `paste-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.txt`)
    await fs.writeFile(target, safeStorageAvailable()
      ? JSON.stringify({ enc: 'safeStorage', data: protectStore(buffer.toString('base64')), b64: true })
      : buffer)
    const described = await describeAttachment(target)
    return {
      ...described,
      size: buffer.length,
      name: 'Вставленный текст',
      pasted: true,
      lines: text.split(/\r?\n/).length,
      preview: text.slice(0, 600).split(/\r?\n/).slice(0, 8).join('\n')
    }
  })

  // Used for drag-and-drop and for paths typed into the message.
  ipcMain.handle('describe-attachments', async (_event, paths) => {
    const out = []
    for (const filePath of (Array.isArray(paths) ? paths : []).slice(0, 12)) {
      try {
        out.push(await describeAttachment(filePath))
      } catch (error) {
        out.push({
          path: String(filePath),
          name: basename(String(filePath)),
          kind: 'missing',
          error: error?.code === 'ENOENT' ? 'файл не найден' : (error?.message || 'не удалось прочитать')
        })
      }
    }
    return out
  })

  ipcMain.handle('scan-message-paths', async (_event, text) => findPathsInText(text))
}

module.exports = { registerAttachmentIpc }

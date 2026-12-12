'use strict'

const fs = require('node:fs/promises')
const { join, basename, resolve, parse, isAbsolute } = require('node:path')

// ---------------------------------------------------------------------------
// Attachments
// ---------------------------------------------------------------------------
// Three ways in: the paperclip dialog, drag-and-drop, or simply naming a path in
// the message — the last one is resolved here so "посмотри D:\proj\log.txt" just
// works instead of relying on the model to go hunting.
//
// What gets sent depends on the model. Images ride as image_url parts, PDFs as
// file parts, anything textual is inlined as text. A model that cannot take
// pictures gets told a picture was attached rather than a broken part.

// Раньше стояло 20 МБ, а стороннее ограничение в 2 МБ на describeAttachment
// резало вложения ещё раньше. Скриншот или PDF на несколько десятков
// мегабайт — обычное дело, и упереться в потолок здесь неоткуда: файл
// уходит по HTTPS, а не лежит в памяти окна.
const MAX_ATTACHMENT_BYTES = 64 * 1024 * 1024
const MAX_TEXT_ATTACHMENT_BYTES = 512 * 1024

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp'
}

// Веб-файлы макета Дизайна, которые отдаёт onecode-design://.
const DESIGN_FILE_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm'
}

const VIDEO_EXT = new Set(['.mp4', '.webm', '.mov', '.mkv', '.avi', '.m4v'])

const TEXT_EXT = new Set([
  '.txt', '.md', '.markdown', '.rst', '.log', '.csv', '.tsv',
  '.json', '.jsonc', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.env',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp',
  '.hpp', '.cs', '.php', '.lua', '.sh', '.bash', '.zsh', '.ps1', '.bat',
  '.sql', '.graphql', '.proto', '.html', '.htm', '.css', '.scss', '.less',
  '.xml', '.svg', '.gitignore', '.dockerfile', '.makefile'
])

function createAttachments({ unwrapProtectedBytes, workspace, findModelRecord, ensureDesignStore }) {
  function classifyAttachment(filePath) {
    const ext = (parse(filePath).ext || '').toLowerCase()
    if (IMAGE_MIME[ext]) return { kind: 'image', mime: IMAGE_MIME[ext] }
    if (ext === '.pdf') return { kind: 'pdf', mime: 'application/pdf' }
    if (VIDEO_EXT.has(ext)) return { kind: 'video', mime: 'video/*' }
    if (TEXT_EXT.has(ext) || !ext) return { kind: 'text', mime: 'text/plain' }
    return { kind: 'binary', mime: 'application/octet-stream' }
  }

  async function describeAttachment(filePath) {
    const absolute = resolve(filePath)
    const stat = await fs.stat(absolute)
    if (!stat.isFile()) throw new Error('Это не файл.')
    const { kind, mime } = classifyAttachment(absolute)
    return {
      path: absolute,
      name: basename(absolute),
      size: stat.size,
      kind,
      mime,
      tooLarge: stat.size > MAX_ATTACHMENT_BYTES
    }
  }

  // Reads each attachment once per turn, however many agents end up using it.
  async function loadAttachments(list) {
    if (!Array.isArray(list) || !list.length) return []
    const loaded = []

    for (const item of list.slice(0, 12)) {
      const filePath = String(item?.path || '')
      if (!filePath) continue

      try {
        const meta = await describeAttachment(filePath)
        if (meta.tooLarge) {
          loaded.push({ ...meta, error: `файл больше ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} МБ` })
          continue
        }

        if (meta.kind === 'text') {
          if (meta.size > MAX_TEXT_ATTACHMENT_BYTES) {
            loaded.push({ ...meta, error: 'текстовый файл больше 512 КБ, приложите фрагмент' })
            continue
          }
          const text = unwrapProtectedBytes(await fs.readFile(meta.path)).toString('utf8')
          if (text.includes('\u0000')) {
            loaded.push({ ...meta, kind: 'binary', error: 'двоичный файл' })
            continue
          }
          loaded.push({ ...meta, text })
          continue
        }

        if (meta.kind === 'image' || meta.kind === 'pdf') {
          const buffer = unwrapProtectedBytes(await fs.readFile(meta.path))
          loaded.push({ ...meta, dataUrl: `data:${meta.mime};base64,${buffer.toString('base64')}` })
          continue
        }

        loaded.push(meta)
      } catch (error) {
        loaded.push({
          path: filePath,
          name: basename(filePath),
          kind: 'missing',
          error: error?.code === 'ENOENT' ? 'файл не найден' : (error?.message || 'не удалось прочитать')
        })
      }
    }

    return loaded
  }

  // Сколько приложенных картинок уходит модели за ход. Совпадает с потолком
  // обычных вложений: больше десятка образцов за раз — это уже не бриф, а архив,
  // и он вытесняет из окна саму работу.
  const MAX_DESIGN_REF_IMAGES = 12

  // Референсы дизайна — это материал, с которым просили работать, а модель до сих
  // пор получала только их имена: пользователь прикладывал тринадцать скриншотов,
  // а в ответ читал «я не могу увидеть содержимое присланных фотографий». Имя
  // файла не заменяет картинку, поэтому картинки уходят вместе с сообщением, как
  // в обычном чате.
  //
  // Отбор идёт той же классификацией, что и у вложений, а не по расширению из
  // хранилища: там картинкой считаются и `.svg`, и `.avif`. SVG полезнее отдать
  // исходником, а формат, который здесь не превратить в data-URL, ушёл бы пустым
  // вложением с одним путём.
  // `names` — файлы, приложенные именно к отправляемому сообщению. Показывать
  // каждый ход всё, что когда-либо клали в дизайн, было бы и дорого, и неверно по
  // смыслу: приложение файла — это часть конкретной реплики, а не свойство
  // дизайна навсегда.
  async function loadDesignRefAttachments(designId, names) {
    if (!designId || !Array.isArray(names) || !names.length) return []
    try {
      const store = ensureDesignStore()
      const wanted = new Set(names.map(String))
      const refs = (await store.listRefs(designId)).filter(ref => wanted.has(ref.name))
      const images = refs.filter(ref => classifyAttachment(ref.name).kind === 'image')
      if (!images.length) return []
      const dir = store.refsFolder(designId)
      const chosen = images.slice(0, MAX_DESIGN_REF_IMAGES)
      const loaded = await loadAttachments(chosen.map(ref => ({ path: join(dir, ...ref.name.split('/')) })))
      if (images.length > chosen.length) {
        // Молча отрезать половину брифа нельзя: модель решит, что видит всё.
        loaded.push({ name: 'референсы', kind: 'missing',
          error: `показаны первые ${chosen.length} изображений из ${images.length}; остальные доступны по имени в refs/` })
      }
      return loaded
    } catch {
      // Недоступное хранилище не должно ронять ход: без картинок работа хуже, но
      // возможна, и модель об этом узнает из промпта.
      return []
    }
  }

  // Принимает ли модель картинки. Одно место на всё приложение: и отправка частей
  // сообщения, и обещание в промпте должны отвечать на этот вопрос одинаково,
  // иначе модели скажут «изображения перед тобой», а отправят один текст.
  function modelTakesImages(modelId) {
    const record = findModelRecord(modelId)
    return Array.isArray(record?.inputModalities) && record.inputModalities.includes('image')
  }

  // Turns loaded attachments into content parts for one specific model.
  function attachmentParts(loaded, modelRecord) {
    const modalities = Array.isArray(modelRecord?.inputModalities) ? modelRecord.inputModalities : ['text']
    const takesImages = modalities.includes('image')
    const parts = []
    const notes = []

    for (const item of loaded) {
      if (item.error) {
        notes.push(`${item.name}: ${item.error}`)
        continue
      }

      if (item.kind === 'text') {
        const ext = (parse(item.name).ext || '').replace('.', '')
        parts.push({
          type: 'text',
          text: `Прикреплённый файл ${item.name} (${item.path}):\n\n\`\`\`${ext}\n${item.text}\n\`\`\``
        })
        continue
      }

      if (item.kind === 'image') {
        if (takesImages) {
          parts.push({ type: 'image_url', image_url: { url: item.dataUrl } })
          parts.push({ type: 'text', text: `Изображение выше — файл ${item.name} (${item.path}).` })
        } else {
          notes.push(`${item.name}: выбранная модель не принимает изображения`)
        }
        continue
      }

      if (item.kind === 'pdf') {
        parts.push({ type: 'file', file: { filename: item.name, file_data: item.dataUrl } })
        continue
      }

      if (item.kind === 'video') {
        // Some multimodal models declare video input, but OpenRouter's chat API documents no
        // video content part. Hand over the path so the agent can at least reason
        // about it rather than sending a part that would be rejected.
        notes.push(`${item.name}: видео (${item.path}) — передан только путь, содержимое модель не получает`)
        continue
      }

      notes.push(`${item.name}: двоичный файл (${item.path}) — передан только путь`)
    }

    if (notes.length) {
      parts.push({ type: 'text', text: `Замечания по вложениям:\n${notes.map(n => `- ${n}`).join('\n')}` })
    }

    return parts
  }

  // Rebuilds the final user turn as a multimodal message. Everything earlier in the
  // conversation stays plain text.
  function messagesWithAttachments(messages, loaded, modelRecord) {
    if (!loaded.length) return messages
    const parts = attachmentParts(loaded, modelRecord)
    if (!parts.length) return messages

    const out = messages.slice()
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i]?.role !== 'user') continue
      const original = out[i].content
      const head = typeof original === 'string' && original
        ? [{ type: 'text', text: original }]
        : (Array.isArray(original) ? original : [])
      out[i] = { ...out[i], content: [...head, ...parts] }
      break
    }
    return out
  }

  // A path typed straight into the message. Windows drive paths, UNC, POSIX
  // absolutes, and workspace-relative paths with an extension.
  const PATH_TOKEN = /(?:[A-Za-z]:[\\/][^\s"'<>|?*]+|\\\\[^\s"'<>|?*]+|\/[^\s"'<>|?*]+\/[^\s"'<>|?*]+|[\w.\-]+(?:[\\/][\w.\-]+)+\.[A-Za-z0-9]{1,8})/g

  async function findPathsInText(text) {
    const found = []
    const seen = new Set()

    // Strip URLs first: "https://host/a/b" otherwise yields the fragment
    // "s://host/a/b" as a path candidate.
    const cleaned = String(text || '').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ')

    for (const raw of cleaned.match(PATH_TOKEN) || []) {
      const candidate = raw.replace(/[.,;:)\]}]+$/, '')
      if (seen.has(candidate)) continue
      seen.add(candidate)

      const tries = [candidate]
      if (workspace.path && !isAbsolute(candidate)) tries.push(resolve(workspace.path, candidate))

      for (const attempt of tries) {
        try {
          const meta = await describeAttachment(attempt)
          found.push(meta)
          break
        } catch {}
      }
      if (found.length >= 8) break
    }

    return found
  }

  return {
    MAX_DESIGN_REF_IMAGES, attachmentParts,
    classifyAttachment, describeAttachment, loadAttachments, loadDesignRefAttachments,
    modelTakesImages, messagesWithAttachments, findPathsInText
  }
}

module.exports = {
  createAttachments, MAX_ATTACHMENT_BYTES, MAX_TEXT_ATTACHMENT_BYTES, IMAGE_MIME,
  DESIGN_FILE_MIME
}

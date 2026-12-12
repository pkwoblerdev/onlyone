'use strict'

const fs = require('node:fs/promises')
const { join, relative, isAbsolute, extname } = require('node:path')

function createArtifactProtocol({ uiWidgetsLib, unwrapProtectedBytes, ensureArtifacts, getDeskService, ensureWidgets }) {
  const ARTIFACT_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.patch': 'text/plain; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime'
  }

  // Ответ на запрос ролика с заголовком Range (или без него). Свой разбор, а не
  // `net.fetch(file://)`: тот отдаёт 200 целиком, и перемотка в непрогруженное место
  // не работает. 206 с Content-Range — то, чего ждёт медиа-плеер Chromium.
  async function serveVideoRange(file, request, type) {
    const size = (await fs.stat(file)).size
    const headers = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store' }
    const asked = /^bytes=(\d*)-(\d*)$/.exec(request.headers.get('range') || '')
    let start = 0
    let end = size - 1
    let status = 200
    if (asked && (asked[1] || asked[2])) {
      if (asked[1] === '') start = Math.max(size - Number(asked[2]), 0)
      else {
        start = Number(asked[1])
        if (asked[2]) end = Math.min(Number(asked[2]), size - 1)
      }
      if (start > end || start >= size) {
        return new Response('range not satisfiable', { status: 416, headers: { 'content-range': `bytes */${size}` } })
      }
      status = 206
      headers['content-range'] = `bytes ${start}-${end}/${size}`
    }
    headers['content-length'] = String(Math.max(end - start + 1, 0))
    const body = require('stream').Readable.toWeb(require('fs').createReadStream(file, { start, end }))
    return new Response(body, { status, headers })
  }

  // onecode-artifact://<id>/<файл-версии>. За пределы каталога одного артефакта
  // путь не выходит: проверка идёт по настоящему пути после realpath, а не по
  // строке — симлинк внутри папки не должен отдавать наружу чужие файлы.
  async function serveArtifactFile(request) {
    const portable = getDeskService()?.serve(request)
    if (portable) return portable
    try {
      const widgetUrl = new URL(request.url)
      if (widgetUrl.hostname.startsWith('widget-') && widgetUrl.pathname === '/index.html' && typeof ensureWidgets === 'function') {
        const widget = ensureWidgets().get(widgetUrl.hostname.slice(7))
        if (!widget) return new Response('not found', { status: 404 })
        const tokensCss = await fs.readFile(join(__dirname, '../renderer/tokens.css'), 'utf8')
        return new Response(uiWidgetsLib.buildWidgetDocument(widget, {}, {
          tokensCss, theme: widgetUrl.searchParams.get('theme')
        }), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': uiWidgetsLib.WIDGET_CSP }
        })
      }
    } catch (err) {
      if (String(request?.url || '').includes('widget-')) return new Response('bad widget path', { status: 400 })
    }
    let found
    try {
      const url = new URL(request.url)
      found = ensureArtifacts().resolveServed(url.hostname, decodeURIComponent(url.pathname).replace(/^\/+/, ''))
    } catch {
      return new Response('bad artifact path', { status: 400 })
    }
    if (!found) return new Response('not found', { status: 404 })
    // Отказ границы и отсутствие файла — разные ответы: на «не пустило» в логе
    // ищут причину в правах, а не в том, куда делся файл.
    if (found.refused) return new Response('forbidden', { status: 403 })
    const declared = found.file

    // Граница — корень хранилища артефактов. Прежняя проверка брала
    // `realpath(dirname(declared))`: для файла за junction это уже внешняя
    // папка, и сравнение файла с ней ничего не доказывало.
    const real = await fs.realpath(declared).catch(() => null)
    const root = await fs.realpath(ensureArtifacts().rootDir()).catch(() => null)
    if (!real || !root || relative(root, real).startsWith('..') || isAbsolute(relative(root, real))) {
      return new Response('forbidden', { status: 403 })
    }

    const type = ARTIFACT_TYPES[extname(real).toLowerCase()] || 'text/plain; charset=utf-8'
    // Ролик отдаётся потоком с поддержкой Range: перемотка и воспроизведение
    // без чтения сотен мегабайт в память. Он лежит открытым файлом (не в
    // конверте safeStorage), поэтому и разворачивать нечего.
    if (type.startsWith('video/')) {
      try {
        return await serveVideoRange(real, request, type)
      } catch {
        return new Response('not found', { status: 404 })
      }
    }
    try {
      // Раньше здесь флаг b64 не читался, и зашифрованная картинка-артефакт
      // отдавалась испорченной — как текст.
      const body = unwrapProtectedBytes(await fs.readFile(real))
      return new Response(body, {
        status: 200,
        headers: { 'content-type': type, 'cache-control': 'no-store' }
      })
    } catch {
      return new Response('not found', { status: 404 })
    }
  }

  return { serveArtifactFile }
}

module.exports = { createArtifactProtocol }

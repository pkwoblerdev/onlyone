'use strict'

const fs = require('node:fs/promises')
const { join, basename, extname } = require('node:path')

function createWorkspaceRead({
  repoMap, tokenSaver, workspaceRoots, assertSafeWorkspacePath,
  relativeDisplay, MAX_ATTACHMENT_BYTES
}) {
  async function listFiles(relativePath = '.', depth = 2) {
    const target = await assertSafeWorkspacePath(relativePath)
    const maxDepth = Math.max(1, Math.min(Number(depth) || 2, 4))
    const output = []

    async function walk(current, currentDepth) {
      const entries = await fs.readdir(current, { withFileTypes: true })
      for (const entry of entries.slice(0, 300)) {
        if (['.git', 'node_modules', '.DS_Store', 'dist', 'release', '.system_generated'].includes(entry.name)) continue
        const absolute = join(current, entry.name)
        const itemPath = relativeDisplay(absolute).replace(/\\/g, '/')
        if (entry.isSymbolicLink()) {
          output.push({ path: itemPath, type: 'symlink' })
          continue
        }
        if (entry.isDirectory()) {
          output.push({ path: itemPath, type: 'directory' })
          if (currentDepth < maxDepth) await walk(absolute, currentDepth + 1)
        } else {
          output.push({ path: itemPath, type: 'file' })
        }
        if (output.length >= 500) return
      }
    }

    const stat = await fs.lstat(target)
    if (!stat.isDirectory()) throw new Error('Указанный путь не является папкой.')
    await walk(target, 1)

    // An empty list is a fact about one folder, not about the app. Returned bare
    // it was read as "no working folder is set" and the user was told to choose
    // one while their choice was on screen the whole time.
    const roots = workspaceRoots()
    const note = output.length
      ? undefined
      : `Папка пуста (или в ней только скрытые и служебные файлы). Рабочая папка ` +
        `выбрана и доступна: ${target}.` +
        (roots.length > 1
          ? ` Всего подключено папок: ${roots.length} — ` +
            roots.map(root => basename(root)).join(', ') +
            `. Чтобы посмотреть другую, вызови list_files с именем папки в пути.`
          : '')

    return {
      success: true,
      path: relativeDisplay(target),
      entries: output,
      note,
      truncated: output.length >= 500
    }
  }

  function computeLineDiff(oldText, newText) {
    const oldLines = oldText ? oldText.split('\n') : []
    const newLines = newText ? newText.split('\n') : []

    if (!oldLines.length) return { added: newLines.length, removed: 0 }
    if (!newLines.length) return { added: 0, removed: oldLines.length }

    const oldSet = new Map()
    for (const [idx, line] of oldLines.entries()) {
      const key = line.trim()
      if (!oldSet.has(key)) oldSet.set(key, [])
      oldSet.get(key).push(idx)
    }

    let matched = 0
    for (const line of newLines) {
      const key = line.trim()
      const list = oldSet.get(key)
      if (list && list.length > 0) {
        list.shift()
        matched++
      }
    }

    const added = Math.max(0, newLines.length - matched)
    const removed = Math.max(0, oldLines.length - matched)
    return { added, removed }
  }

  // write_file replaces a file wholesale, so the approval prompt has to show what
  // is actually being lost. Common head and tail are trimmed and the differing
  // middle is shown as -/+ lines — enough to catch an agent about to blank a file.
  function buildDiffPreview(oldText, newText, maxLines = 40) {
    const oldLines = oldText ? oldText.split('\n') : []
    const newLines = newText ? newText.split('\n') : []

    let head = 0
    while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head++

    let tail = 0
    while (
      tail < oldLines.length - head &&
      tail < newLines.length - head &&
      oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
    ) tail++

    const removed = oldLines.slice(head, oldLines.length - tail)
    const added = newLines.slice(head, newLines.length - tail)
    if (!removed.length && !added.length) return null

    const budget = Math.max(4, Math.floor(maxLines / 2))
    const lines = [`@@ строка ${head + 1} @@`]

    for (const line of removed.slice(0, budget)) lines.push(`- ${line}`)
    if (removed.length > budget) lines.push(`- … ещё ${removed.length - budget} удаляемых строк`)

    for (const line of added.slice(0, budget)) lines.push(`+ ${line}`)
    if (added.length > budget) lines.push(`+ … ещё ${added.length - budget} добавляемых строк`)

    return lines.join('\n').slice(0, 4000)
  }

  async function readTextFile(relativePath, startLine, endLine, options = {}) {
    const target = await assertSafeWorkspacePath(relativePath)
    const stat = await fs.lstat(target)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error('Можно читать только текстовые файлы внутри рабочей папки.')
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      // The message used to name a 2 MB limit while the check allowed 64 MB, so it
      // was wrong for everything in between and wrong about the rule itself.
      const limitMb = Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))
      throw new Error(`Файл слишком большой для чтения: ${(stat.size / (1024 * 1024)).toFixed(1)} МБ при лимите ${limitMb} МБ.`)
    }
    const rawContent = await fs.readFile(target, 'utf8')
    if (rawContent.includes('\u0000')) {
      throw new Error('Бинарные файлы не поддерживаются для текстового чтения.')
    }

    const lines = rawContent.split('\n')
    const totalLines = lines.length
    const DEFAULT_READ_LINES = 120
    const hasExplicitRange = (startLine !== undefined && startLine !== null) || (endLine !== undefined && endLine !== null)

    if (!hasExplicitRange && totalLines > DEFAULT_READ_LINES && typeof tokenSaver !== 'undefined') {
      const mode = tokenSaver.getMode(options?.chatId || '')
      const preset = tokenSaver.getModePreset(mode)
      if (preset?.outlineFirst) {
        const headerCount = Math.min(30, totalLines)
        const header = lines.slice(0, headerCount).join('\n')
        const ext = extname(target).toLowerCase()
        const lang = typeof repoMap !== 'undefined' && repoMap.EXT_LANG ? repoMap.EXT_LANG[ext] : null
        const symbols = lang && typeof repoMap.symbolsOf === 'function'
          ? repoMap.symbolsOf(rawContent, lang).slice(0, 60)
          : []
        const outlineLines = symbols.map(s => `L${s.line}: ${s.kind} ${s.name}`)
        const outlineSection = outlineLines.length
          ? `\n\n[Оглавление символов (${symbols.length})]:\n${outlineLines.join('\n')}`
          : ''
        const hint = `\n\n[... Режим outlineFirst (${mode}): файл содержит ${totalLines} строк. Показана шапка (строки 1–${headerCount})${outlineLines.length ? ' и оглавление символов' : ''}. Укажите start_line и end_line в read_file для чтения нужного диапазона ...]`
        return {
          success: true,
          path: relativeDisplay(target),
          totalLines,
          startLine: 1,
          endLine: headerCount,
          truncated: true,
          outlineFirst: true,
          content: `${header}${outlineSection}${hint}`
        }
      }
    }

    const sLine = Math.max(1, parseInt(startLine) || 1)
    const parsedEnd = parseInt(endLine)
    const hasExplicitEnd = Number.isFinite(parsedEnd)
    const requestedEnd = hasExplicitEnd ? Math.max(sLine, parsedEnd) : (sLine + DEFAULT_READ_LINES - 1)
    const eLine = Math.min(totalLines, requestedEnd)

    const slicedLines = lines.slice(sLine - 1, eLine)
    let content = slicedLines.join('\n')

    const MAX_READ_CHUNK_BYTES = 64_000
    let byteTruncated = false
    if (Buffer.byteLength(content, 'utf8') > MAX_READ_CHUNK_BYTES) {
      const buf = Buffer.from(content, 'utf8')
      content = buf.subarray(0, MAX_READ_CHUNK_BYTES).toString('utf8')
      byteTruncated = true
    }

    const cappedByDefault = !hasExplicitEnd && eLine < totalLines
    const truncated = byteTruncated || cappedByDefault

    let notice = ''
    if (byteTruncated) {
      notice = `\n\n[... Текст усечён (лимит 64 КБ). Всего строк: ${totalLines}. Используйте start_line и end_line для чтения остальных строк ...]`
    } else if (cappedByDefault) {
      notice = `\n\n[... Показаны строки ${sLine}–${eLine} из ${totalLines}. Чтобы прочитать дальше, укажите start_line: ${eLine + 1} и end_line ...]`
    }

    return {
      success: true,
      path: relativeDisplay(target),
      totalLines,
      startLine: sLine,
      endLine: eLine,
      truncated,
      content: truncated ? `${content}${notice}` : content
    }
  }

  return { listFiles, computeLineDiff, buildDiffPreview, readTextFile }
}

module.exports = { createWorkspaceRead }

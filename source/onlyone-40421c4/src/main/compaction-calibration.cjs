/**
 * Калибровка оценки токенов по реальному usage провайдера и сборка манифеста
 * уже прочитанных файлов / выполненных проверок для переживания компакции хода.
 */

function defaultRoughMessagesTokens(messages) {
  let total = 0
  for (const message of messages || []) {
    const content = message?.content
    if (typeof content === 'string') total += Math.ceil(content.length / 3.2)
    else if (Array.isArray(content)) total += Math.ceil(JSON.stringify(content).length / 3.2)
    if (message?.tool_calls) total += Math.ceil(JSON.stringify(message.tool_calls).length / 3.2)
  }
  return total
}

/**
 * Оценивает текущее число входных токенов, опираясь на последний реальный
 * usage провайдера (`promptTokens + completionTokens`) и грубую оценку только
 * новых сообщений, добавленных после `lastUsage.messageCount`.
 */
function calibratePromptTokens(messages, lastUsage, roughTokensFn = defaultRoughMessagesTokens) {
  const roughFn = typeof roughTokensFn === 'function' ? roughTokensFn : defaultRoughMessagesTokens
  const validUsage = Boolean(
    lastUsage &&
    Number(lastUsage.promptTokens) > 0 &&
    Number.isInteger(lastUsage.messageCount) &&
    lastUsage.messageCount >= 0 &&
    Array.isArray(messages) &&
    messages.length >= lastUsage.messageCount
  )

  if (!validUsage) return roughFn(messages)

  const completion = Number(lastUsage.completionTokens) > 0 ? Number(lastUsage.completionTokens) : 0
  const baseTokens = Number(lastUsage.promptTokens) + completion
  const deltaTokens = roughFn(messages.slice(lastUsage.messageCount))
  return baseTokens + deltaTokens
}

function parseToolArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') return rawArgs
  if (typeof rawArgs !== 'string' || !rawArgs.trim()) return {}
  try {
    const parsed = JSON.parse(rawArgs)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function extractText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(part => (part && typeof part.text === 'string' ? part.text : '')).join('')
  }
  return ''
}

function parseToolResult(content) {
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    return { rawText: '', parsed: content }
  }
  const rawText = extractText(content)
  const trimmed = rawText.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object') return { rawText, parsed }
    } catch {
      // невалидный JSON — работаем с сырым текстом
    }
  }
  return { rawText, parsed: null }
}

function isFailedToolResult(parsed, rawText) {
  if (parsed && typeof parsed === 'object') {
    if (parsed.pruned === true) return false
    if (parsed.ok === false || parsed.success === false || parsed.denied === true || parsed.error) {
      return true
    }
  }
  return /^(Error|Ошибка)\s*:/i.test(rawText.trim())
}

function formatReadFileEntry(args) {
  const filePath = String(args.path || args.file || args.Path || '').trim()
  if (!filePath) return ''

  const start = args.start_line ?? args.StartLine ?? args.startLine
  const end = args.end_line ?? args.EndLine ?? args.endLine
  const hasStart = start !== undefined && start !== null && start !== ''
  const hasEnd = end !== undefined && end !== null && end !== ''

  if (hasStart && hasEnd) return `${filePath} (строки ${start}-${end})`
  if (hasStart) return `${filePath} (со строки ${start})`
  if (hasEnd) return `${filePath} (до строки ${end})`
  return filePath
}

function formatRunCommandEntry(args, result) {
  if (result.parsed && result.parsed.denied === true) return ''
  let cmd = String(args.command || args.cmd || args.CommandLine || '').replace(/\s+/g, ' ').trim()
  if (!cmd) return ''
  if (cmd.length > 120) cmd = `${cmd.slice(0, 117)}...`

  const exitCode = result.parsed?.exitCode ?? result.parsed?.exit_code ?? result.parsed?.code
  let status
  if (typeof exitCode === 'number' && Number.isFinite(exitCode)) {
    status = `exit ${exitCode}`
  } else if (isFailedToolResult(result.parsed, result.rawText)) {
    status = 'ошибка'
  } else {
    status = 'ok'
  }
  return `${cmd} -> ${status}`
}

/**
 * Собирает компактный русский манифест успешно прочитанных файлов,
 * каталогов/поисков и выполненных проверок из истории вызовов инструментов,
 * чтобы модель после компакции не перечитывала уже известное.
 */
function buildReadFilesManifest(messages, { maxFiles = 30, maxChecks = 15 } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return ''

  const toolResults = new Map()
  for (const msg of messages) {
    if (msg && msg.role === 'tool' && msg.tool_call_id) {
      toolResults.set(msg.tool_call_id, parseToolResult(msg.content))
    }
  }

  const fileEntries = new Map()
  const checkEntries = []

  for (const msg of messages) {
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue
    for (const call of msg.tool_calls) {
      if (!call || !call.id) continue
      const result = toolResults.get(call.id)
      if (!result) continue

      const name = String(call?.function?.name || '')
      const args = parseToolArgs(call?.function?.arguments)

      if (name === 'read_file') {
        if (isFailedToolResult(result.parsed, result.rawText)) continue
        const entry = formatReadFileEntry(args)
        if (entry) {
          fileEntries.delete(entry)
          fileEntries.set(entry, true)
        }
      } else if (name === 'list_files') {
        if (isFailedToolResult(result.parsed, result.rawText)) continue
        const target = String(args.path || args.dir || args.directory || '.').trim()
        const entry = `list_files: ${target}`
        fileEntries.delete(entry)
        fileEntries.set(entry, true)
      } else if (name === 'search_files') {
        if (isFailedToolResult(result.parsed, result.rawText)) continue
        const query = String(args.query || args.pattern || '').trim()
        const targetPath = String(args.path || '').trim()
        if (!query && !targetPath) continue
        const entry = `search_files: ${query || '*'}${targetPath ? ` в ${targetPath}` : ''}`
        fileEntries.delete(entry)
        fileEntries.set(entry, true)
      } else if (name === 'run_command') {
        const entry = formatRunCommandEntry(args, result)
        if (entry) checkEntries.push(entry)
      }
    }
  }

  const files = maxFiles > 0 ? Array.from(fileEntries.keys()).slice(-maxFiles) : []
  const checks = maxChecks > 0 ? checkEntries.slice(-maxChecks) : []

  if (files.length === 0 && checks.length === 0) return ''

  const sections = []
  if (files.length > 0) {
    sections.push(`Файлы, уже прочитанные в этом ходе:\n${files.map(item => `- ${item}`).join('\n')}`)
  }
  if (checks.length > 0) {
    sections.push(`Проверки:\n${checks.map(item => `- ${item}`).join('\n')}`)
  }
  return sections.join('\n')
}

module.exports = {
  calibratePromptTokens,
  buildReadFilesManifest
}

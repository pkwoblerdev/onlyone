'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DEFAULT_THRESHOLD_CHARS = 4000
const TAIL_KEEP_LINES = 8

// CSI, OSC, and 2-byte ESC sequences.
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g

const NOISY_COMMAND_RE = /\b(npm\s+(?:test|t|run\s+build|install|i|ci)|yarn\s+(?:test|build|install)|pnpm\s+(?:test|build|install)|node\s+tests[\\/]|pytest|jest|vitest|tsc)\b/i

const ERROR_OR_WARNING_RE = /(?:\b(?:error|fail|failed|failure|assertionerror|exception|traceback|warn|warning|warnings)\b|err!|^\s*at\s+|exit\s+code\s*:?\s*[1-9]\d*|exited\s+with\s+code\s+[1-9]\d*)/i
const REPETITIVE_LINE_RE = /^\s*(?:ok\b|pass\b|✓|✔|downloading\.\.\.|added\s+\d+\s+packages?\b|up to date\b|audited\s+\d+\s+packages?\b)/i

function stripAnsiAndSpinners(raw) {
  const withoutAnsi = String(raw ?? '')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '')
    .replace(/\r\n/g, '\n')

  if (!withoutAnsi.includes('\r')) return withoutAnsi

  return withoutAnsi
    .split('\n')
    .map(line => {
      if (!line.includes('\r')) return line
      const parts = line.split('\r')
      return parts[parts.length - 1]
    })
    .join('\n')
}

function isNoisyCommand(command) {
  return NOISY_COMMAND_RE.test(String(command || ''))
}

function createLogFile(rawOutput, logDir) {
  const dir = logDir || os.tmpdir()
  fs.mkdirSync(dir, { recursive: true })
  const rand = Math.random().toString(36).slice(2, 10)
  const fileName = `onlyone-cmd-${Date.now()}-${rand}.log`
  const logPath = path.join(dir, fileName)
  fs.writeFileSync(logPath, String(rawOutput ?? ''), 'utf8')
  return logPath
}

function compressNoisyLines(lines) {
  const tailStart = Math.max(0, lines.length - TAIL_KEEP_LINES)
  const out = []
  let collapsedCount = 0

  const flushCollapsed = () => {
    if (collapsedCount > 0) {
      out.push(`[... ${collapsedCount} повторяющихся/успешных строк сжато ...]`)
      collapsedCount = 0
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const inTail = i >= tailStart
    const important = inTail || ERROR_OR_WARNING_RE.test(line)

    if (!important && REPETITIVE_LINE_RE.test(line)) {
      collapsedCount++
      continue
    }

    if (!important && line.trim() === '' && collapsedCount > 0) {
      collapsedCount++
      continue
    }

    flushCollapsed()
    out.push(line)
  }

  flushCollapsed()
  return out.join('\n')
}

function filterCommandOutput(rawOutput, { command = '', thresholdChars = DEFAULT_THRESHOLD_CHARS, logDir = os.tmpdir() } = {}) {
  const raw = String(rawOutput ?? '')
  const originalChars = raw.length
  const cleaned = stripAnsiAndSpinners(raw)

  if (cleaned.length <= thresholdChars || !isNoisyCommand(command)) {
    return {
      text: cleaned,
      compressed: false,
      logPath: null,
      originalChars,
      finalChars: cleaned.length
    }
  }

  const lines = cleaned.split('\n')
  const compressedBody = compressNoisyLines(lines)

  if (compressedBody.length >= cleaned.length) {
    return {
      text: cleaned,
      compressed: false,
      logPath: null,
      originalChars,
      finalChars: cleaned.length
    }
  }

  const logPath = createLogFile(raw, logDir)
  const text = `${compressedBody}\n[Полный лог сохранён: ${logPath} — при необходимости прочитай через read_file]`

  return {
    text,
    compressed: true,
    logPath,
    originalChars,
    finalChars: text.length
  }
}

module.exports = {
  filterCommandOutput,
  stripAnsiAndSpinners,
  isNoisyCommand,
  DEFAULT_THRESHOLD_CHARS
}

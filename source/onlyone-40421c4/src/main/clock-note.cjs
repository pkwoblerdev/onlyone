'use strict'

// Строка текущего времени для хвоста запроса модели. Агент сам времени не знает, а команды времени в оболочке Windows
// (cmd.exe) ненадёжны: `Get-Date` там не существует, `date` ждёт ввода. Строка отдаёт местное время со смещением, UTC до
// секунд и ближайшую границу пятиминутного окна: рынки и графики живут по UTC и по времени биржи.

const DAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота']
const pad = value => String(value).padStart(2, '0')

function toSeconds (msValue, secValue) {
  if (typeof secValue === 'number' && Number.isFinite(secValue) && secValue >= 0) return Math.round(secValue)
  if (typeof msValue === 'number' && Number.isFinite(msValue) && msValue >= 0) return Math.round(msValue / 1000)
  return null
}

function formatResourceSignal (resourceInfo) {
  if (!resourceInfo || typeof resourceInfo !== 'object' || Array.isArray(resourceInfo)) return ''
  const parts = []
  const elapsed = toSeconds(resourceInfo.elapsedMs, resourceInfo.elapsedSec)
  const timeout = toSeconds(resourceInfo.timeoutMs, resourceInfo.timeoutSec)
  if (elapsed !== null && timeout !== null) parts.push(`elapsed ${elapsed}s/${timeout}s`)
  else if (elapsed !== null) parts.push(`elapsed ${elapsed}s`)
  else if (timeout !== null) parts.push(`timeout ${timeout}s`)

  const tokensLeft = resourceInfo.tokensLeft !== undefined
    ? resourceInfo.tokensLeft
    : (resourceInfo.remainingTokens !== undefined ? resourceInfo.remainingTokens : resourceInfo.tokensRemaining)
  if (typeof tokensLeft === 'number' && Number.isFinite(tokensLeft)) {
    parts.push(`tokens left: ${Math.max(0, Math.round(tokensLeft))}`)
  } else if (tokensLeft === null) {
    parts.push('tokens left: unlimited')
  }

  const reqsLeft = resourceInfo.requestsLeft !== undefined
    ? resourceInfo.requestsLeft
    : (resourceInfo.reqsLeft !== undefined
      ? resourceInfo.reqsLeft
      : (resourceInfo.remainingRequests !== undefined ? resourceInfo.remainingRequests : resourceInfo.requestsRemaining))
  if (typeof reqsLeft === 'number' && Number.isFinite(reqsLeft)) {
    parts.push(`reqs left: ${Math.max(0, Math.round(reqsLeft))}`)
  } else if (reqsLeft === null) {
    parts.push('reqs left: unlimited')
  }

  const rawPace = resourceInfo.pace !== undefined ? resourceInfo.pace : resourceInfo.targetPace
  if (typeof rawPace === 'string' && rawPace.trim()) {
    parts.push(`pace: ${rawPace.replace(/[\r\n\t]+/g, ' ').trim()}`)
  }

  return parts.length ? `[resources] ${parts.join(' | ')}` : ''
}

// offsetMinutes — как у Date.getTimezoneOffset(): UTC минус местное, в минутах (для UTC+3 это -180).
function clockNote (now, offsetMinutes = 0, resourceInfo = null) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return ''
  const local = new Date(now.getTime() - offsetMinutes * 60000)
  const sign = offsetMinutes <= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  const zone = 'UTC' + sign + Math.floor(abs / 60) + (abs % 60 ? ':' + pad(abs % 60) : '')
  const date = pad(local.getUTCDate()) + '.' + pad(local.getUTCMonth() + 1) + '.' + local.getUTCFullYear()
  const hm = pad(local.getUTCHours()) + ':' + pad(local.getUTCMinutes())
  const utcHm = pad(now.getUTCHours()) + ':' + pad(now.getUTCMinutes())
  const utcFull = utcHm + ':' + pad(now.getUTCSeconds())
  const next = new Date(Math.floor(now.getTime() / 300000) * 300000 + 300000)
  const nextUtc = pad(next.getUTCHours()) + ':' + pad(next.getUTCMinutes()) + ':00'
  const base = 'Сейчас ' + DAYS[local.getUTCDay()] + ' ' + date + ' ' + hm + ' местного времени (' + zone + '), ' + utcHm +
    ' UTC (точно ' + utcFull + ' UTC). Ближайшая граница 5-минутного окна — ' + nextUtc + ' UTC.'
  const signal = formatResourceSignal(resourceInfo)
  return signal ? `${base}\n${signal}` : base
}

function patchSystemResourceSignal (target, resourceInfo) {
  const stepSignal = formatResourceSignal(resourceInfo)
  if (!stepSignal || !target) return
  const replaceSignal = txt => (/\[resources\] [^\n]*/.test(txt)
    ? txt.replace(/\[resources\] [^\n]*/, stepSignal)
    : (txt ? `${txt}\n${stepSignal}` : stepSignal))

  if (Array.isArray(target)) {
    const sys = target[0]
    if (sys && sys.role === 'system' && Array.isArray(sys.content) && sys.content.length > 1) {
      const tailIdx = sys.content.length - 1
      sys.content[tailIdx] = { ...sys.content[tailIdx], text: replaceSignal(String(sys.content[tailIdx].text || '')) }
      return
    }
    // Для строкового system-промпта (DeepSeek, OpenAI, Gemini) не меняем messages[0],
    // чтобы не ломать автоматический prefix cache: сигнал идёт в последний user/tool.
    for (let i = target.length - 1; i >= 0; i--) {
      const msg = target[i]
      if (!msg || (msg.role !== 'user' && msg.role !== 'tool')) continue
      if (typeof msg.content === 'string') {
        msg.content = replaceSignal(msg.content)
        return
      }
      if (Array.isArray(msg.content)) {
        for (let j = msg.content.length - 1; j >= 0; j--) {
          if (msg.content[j] && msg.content[j].type === 'text') {
            msg.content[j] = { ...msg.content[j], text: replaceSignal(String(msg.content[j].text || '')) }
            return
          }
        }
        msg.content.push({ type: 'text', text: stepSignal })
        return
      }
    }
    return
  }

  if (target.role === 'system' && Array.isArray(target.content) && target.content.length > 1) {
    const tailIdx = target.content.length - 1
    target.content[tailIdx] = { ...target.content[tailIdx], text: replaceSignal(String(target.content[tailIdx].text || '')) }
  }
}

module.exports = { clockNote, formatResourceSignal, patchSystemResourceSignal }

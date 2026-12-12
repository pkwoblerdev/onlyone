'use strict'

// Запись агента в переписку и устаревшее сохранение окна.
//
// Окно держит свою копию истории и пишет её целиком (`set-conversations`).
// Агент в главном процессе дописывает заметку в чат (`project_note`) и шлёт окну
// `conversations-changed`. Если окно успело отправить сохранение со своей
// старой копией раньше, чем прочитало историю заново, главный процесс записывал
// эту копию поверх — заметка пропадала, и слияние в окне её уже не находило.
//
// Здесь главный процесс помнит, что написал сам, и пока окно не прочитало
// историю после этой записи, дописывает забытое в его сохранение. Удалённый
// пользователем чат не воскрешается: заново создаётся только чат, который
// создал агент.
//
// Отсутствие записи в сохранении означает одно из двух, и охранник различает их
// по тому, что окно получало: «ещё не доехало» (спасаем) или «было показано и
// пропало» (человек удалил). Удаление — факт: запись охранника снимается целиком,
// чтобы устаревшая копия другого окна не вернула удалённое на диск.

const crypto = require('node:crypto')

const MAX_ENTRIES = 200
const NOTE_INDEX_THRESHOLD = 4
const TTL_MS = 10 * 60 * 1000

const clone = value => JSON.parse(JSON.stringify(value))

function messageKey(message) {
  const role = message?.role || '?'
  const content = message?.content
  const text = typeof content === 'string' ? content
    : Array.isArray(content) ? content.map(part => part?.text || '').join(' ') : ''
  // Ключ с содержимым: две заметки, написанные агентом в одну миллисекунду, давали
  // общий ключ `role:timestamp`, и вторая молча не дописывалась.
  const hash = crypto.createHash('sha1').update(text).digest('hex').slice(0, 12)
  return message?.timestamp ? `${role}:${message.timestamp}:${hash}` : `${role}#${hash}`
}

function create({ now = () => Date.now() } = {}) {
  let entries = []
  // Диалоги, которые последним своим прогоном охранник изменил в сохранении
  // окна: их digest'ы (история v2) окну больше не доверять.
  let lastTouched = new Set()

  const prune = () => {
    const limit = now() - TTL_MS
    entries = entries.filter(entry => entry.pending.size && entry.at >= limit)
    if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES)
  }

  // Индекс живёт один вызов: окно может изменить и прислать тот же массив снова.
  // Важен первый чат с таким id (как у find), а не последний. Чужие чаты не храним.
  const pendingChats = list => {
    const rows = new Map()
    for (const entry of entries) {
      let row = rows.get(entry.chatId)
      if (!row) {
        row = { chat: null, count: 0, byTime: new Map(), indexSize: -1, latest: 0 }
        rows.set(entry.chatId, row)
      }
      if (entry.noteKey) { row.count++; row.byTime.set(entry.noteAt, []) }
    }
    let missing = rows.size
    for (const chat of list) {
      const row = rows.get(chat?.id)
      if (!row || row.chat) continue
      row.chat = chat
      if (--missing === 0) break
    }
    return rows
  }

  // Порядок сообщений не гарантирован. Для числовых меток запомним максимум:
  // всё, что не раньше него, можно сразу добавлять в хвост. Иначе оставляем findIndex.
  const indexMessage = (row, message) => {
    const at = message?.timestamp || 0
    row.latest = Number.isFinite(at) ? Math.max(row.latest, at) : Infinity
    row.byTime.get(at)?.push(message)
  }

  // Для единичных заметок достаточно some. Для пакета просматриваем переписку
  // один раз, оставляя только кандидатов по времени; хешируем лишь после роли.
  const holdsNote = (entry, row) => {
    let messages = Array.isArray(row.chat.messages) ? row.chat.messages : []
    if (row.count >= NOTE_INDEX_THRESHOLD) {
      // Два чата могут ссылаться на один массив. Чужая вставка меняет длину:
      // в этом же проходе следующая заметка уже должна её видеть.
      if (row.indexSize !== messages.length) {
        if (row.indexSize >= 0) for (const bucket of row.byTime.values()) bucket.length = 0
        row.latest = 0
        messages.forEach(message => indexMessage(row, message))
        row.indexSize = messages.length
      }
      messages = row.byTime.get(entry.noteAt)
    }
    return messages.some(message =>
      (message?.role || '?') === entry.noteRole &&
      (message?.timestamp || 0) === entry.noteAt &&
      messageKey(message) === entry.noteKey)
  }

  return {
    // Агент записал `note` в чат `chat` (целиком — на случай, если чат создан им)
    // и/или назначил `topic`. `senderIds` — окна, которым ушло conversations-changed.
    wrote({ chat, note = null, topic = '', created = false }, senderIds) {
      if (!chat?.id || (!note && !topic && !created)) return
      prune()
      entries.push({
        at: now(),
        chatId: chat.id,
        chat: created ? clone(chat) : null,
        note: note ? clone(note) : null,
        noteKey: note ? messageKey(note) : '',
        noteRole: note?.role || '?',
        noteAt: note?.timestamp || 0,
        topic: String(topic || ''),
        pending: new Set(senderIds),
        had: new Set()
      })
    },

    // Окно прочитало историю `list`: всё, что было записано до этого, оно видело.
    // По `list` охранник узнаёт, что запись показана: без него остаётся только «не доехало».
    seen(senderId, list) {
      if (!entries.length) return
      const rows = Array.isArray(list) ? pendingChats(list) : null
      for (const entry of entries) {
        entry.pending.delete(senderId)
        const row = rows?.get(entry.chatId)
        if (row?.chat && (!entry.topic || row.chat.topic === entry.topic) &&
          (!entry.noteKey || holdsNote(entry, row))) entry.had.add(senderId)
      }
      prune()
    },

    // Сохранение окна `senderId`: возвращает список с дописанным забытым.
    reconcile(senderId, incoming) {
      prune()
      lastTouched = new Set()
      const list = Array.isArray(incoming) ? incoming : []
      if (!entries.length) return list
      const rows = pendingChats(list)
      for (const entry of entries) {
        const row = rows.get(entry.chatId)
        const chat = row.chat
        // Заметка на месте, но тема переименована человеком — это не удаление.
        // Охрану не снимаем: устаревшая копия другого окна всё ещё должна получить
        // заметку, а новую тему человека не затираем темой агента (Н7).
        if (chat && (entry.noteKey ? holdsNote(entry, row) : !entry.topic || chat.topic === entry.topic)) {
          entry.had.add(senderId); continue
        }
        // Запись была в копии этого окна и пропала — её удалили. Снимается вся
        // запись, чтобы устаревшая копия другого окна не вернула удалённое на диск.
        if (entry.had.has(senderId)) { entry.pending.clear(); continue }
        if (!entry.pending.has(senderId)) continue
        if (!chat) {
          if (entry.chat) {
            row.chat = clone(entry.chat)
            list.unshift(row.chat)
            lastTouched.add(entry.chatId)
          }
          continue
        }
        if (entry.note) {
          const messages = Array.isArray(chat.messages) ? chat.messages : (chat.messages = [])
          // Вставка по времени; у заметки без timestamp времени нет — в конец, а
          // не в начало, иначе прежние сообщения съезжают (Н3).
          const append = row.indexSize >= 0 && Number.isFinite(entry.noteAt) && entry.noteAt >= row.latest
          const at = entry.note.timestamp && !append
            ? messages.findIndex(message => (message?.timestamp || 0) > entry.note.timestamp)
            : -1
          const note = clone(entry.note)
          messages.splice(at < 0 ? messages.length : at, 0, note)
          if (row.indexSize >= 0) { indexMessage(row, note); row.indexSize++ }
          chat.updatedAt = Math.max(chat.updatedAt || 0, entry.note.timestamp || 0)
          lastTouched.add(entry.chatId)
        }
        if (entry.topic && chat.topic !== entry.topic) { chat.topic = entry.topic; lastTouched.add(entry.chatId) }
      }
      return list
    },

    touchedIds: () => lastTouched,

    pending: () => entries.length
  }
}

module.exports = { create, messageKey, MAX_ENTRIES, TTL_MS }

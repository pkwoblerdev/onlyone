/* Наблюдение за уже открытой вкладкой. Изменение страницы даёт только местное
 * уведомление с отметкой источника. Ни текст, ни снимок, ни команды не уходят в чат.
 */
(function (root) {
  'use strict'

  const MARK = '\u0001ONLYONE-CHANGE '
  const DEFAULT_GAP_MS = 10 * 1000
  const HOUR_MS = 60 * 60 * 1000
  const HOUR_LIMIT = 30
  const STOP_OBSERVER = 'window.__onlyoneWatchStop?.()'
  const OBSERVER = `(() => {
    if (window.__onlyoneWatchStop) return
    const read = () => String(document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 4000)
    let last = read()
    let pending = null
    const check = () => {
      pending = null
      const now = read()
      if (now === last) return
      last = now
      console.log(${JSON.stringify(MARK)} + JSON.stringify({ after: now.slice(0, 600) }))
    }
    const observer = new MutationObserver(() => { if (!pending) pending = setTimeout(check, 120) })
    observer.observe(document, { subtree: true, childList: true, characterData: true })
    const timer = setInterval(check, 1000)
    window.__onlyoneWatchStop = () => {
      observer.disconnect()
      clearInterval(timer)
      clearTimeout(pending)
      delete window.__onlyoneWatchStop
    }
  })()`

  function parseChange (message) {
    if (typeof message !== 'string' || message.length > 4200 || !message.startsWith(MARK)) return null
    try {
      const data = JSON.parse(message.slice(MARK.length))
      return typeof data?.after === 'string' ? { after: data.after.slice(0, 600) } : null
    } catch { return null }
  }

  function originOf (value) {
    try {
      const url = new URL(value)
      return ['http:', 'https:'].includes(url.protocol) ? url.origin : ''
    } catch { return '' }
  }

  function create (deps) {
    const now = deps.now || (() => Date.now())
    const watches = new Map()
    const state = new Map()
    let counter = 0
    const listeners = []
    const changed = () => { for (const fn of listeners) { try { fn() } catch { /* слежение не зависит от окна задач */ } } }

    function start (tabId, config) {
      const origin = originOf(config.url)
      const chatId = String(config.chatId || '')
      const pattern = String(config.pattern || '').trim().slice(0, 200)
      const existing = watches.get(tabId)
      if (!tabId || !origin || !chatId || (config.mode === 'text' && !pattern) || (existing && existing.chatId !== chatId)) return null
      if (existing) stop(tabId)
      const watch = {
        id: 'w' + (++counter) + '-' + Math.floor(now() / 1000).toString(36),
        tabId, chatId, url: origin,
        startedAt: now(),
        notificationCount: 0,
        mode: config.mode === 'text' ? 'text' : 'any',
        pattern,
        gapMs: Math.min(HOUR_MS, Math.max(3000, Number(config.gapMs) || DEFAULT_GAP_MS))
      }
      watches.set(tabId, watch)
      state.set(tabId, { lastAt: null, notices: [], matched: false })
      deps.inject?.(tabId, OBSERVER)
      changed()
      return { ...watch }
    }

    function stop (tabId) {
      if (!watches.delete(tabId)) return false
      state.delete(tabId)
      deps.inject?.(tabId, STOP_OBSERVER)
      changed()
      return true
    }
    const list = chatId => [...watches.values()].filter(watch => !chatId || watch.chatId === chatId).map(watch => ({ ...watch }))
    function stopById (id, chatId) {
      for (const [tabId, watch] of watches) {
        if (watch.id === id && (chatId === undefined || watch.chatId === chatId)) return stop(tabId)
      }
      return false
    }
    function stopChat (chatId) {
      if (!chatId) return 0
      let count = 0
      for (const [tabId, watch] of watches) if (watch.chatId === chatId && stop(tabId)) count++
      return count
    }
    const active = tabId => watches.has(tabId)
    function sameOrigin (tabId, url) {
      const watch = watches.get(tabId)
      if (!watch) return false
      if (watch.url === originOf(url)) return true
      stop(tabId)
      return false
    }

    function onChange (tabId, change, url) {
      if (!change || typeof change.after !== 'string' || !watches.has(tabId)) return 'no-watch'
      if (!sameOrigin(tabId, url)) return 'origin-changed'
      const watch = watches.get(tabId)
      const entry = state.get(tabId)
      const at = now()
      if (watch.mode === 'text') {
        // Literal, bounded match. Do not execute regex supplied by content or the model.
        const hit = change.after.slice(0, 600).toLowerCase().includes(watch.pattern.toLowerCase())
        if (!hit) { entry.matched = false; return 'no-match' }
        if (entry.matched) return 'no-match'
      }
      if (entry.lastAt !== null && at - entry.lastAt < watch.gapMs) return 'gap'
      entry.notices = entry.notices.filter(time => at - time < HOUR_MS)
      if (entry.notices.length >= HOUR_LIMIT) return 'hour-limit'
      if (watch.mode === 'text') entry.matched = true
      entry.lastAt = at
      entry.notices.push(at)
      watch.notificationCount++
      try {
        deps.notify?.(Object.freeze({
          source: 'browser-watch', kind: 'page-change', watchId: watch.id,
          chatId: watch.chatId, origin: watch.url, observedAt: at
        }))
      } catch { /* запись в «Задачи» остаётся, если уведомление не отрисовалось */ }
      changed()
      return 'notified'
    }

    return { start, stop, stopById, stopChat, list, active, sameOrigin, onChange, subscribe: fn => listeners.push(fn) }
  }

  const api = { create, parseChange, OBSERVER, STOP_OBSERVER, MARK, HOUR_LIMIT }
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.OnlyoneTabWatch = api
})(typeof globalThis !== 'undefined' ? globalThis : this)

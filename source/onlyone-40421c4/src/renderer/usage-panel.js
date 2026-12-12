;(function (root) {
  'use strict'

  function fmtNum(value) {
    const n = Number(value)
    if (!Number.isFinite(n) || n <= 0) return '0'
    return Math.round(n).toLocaleString('en-US').replace(/,/g, ' ')
  }

  function cacheShare(totalInput, totalCached) {
    const input = Number(totalInput) || 0
    const cached = Number(totalCached) || 0
    if (input <= 0 || cached <= 0) return ''
    const pct = Math.min(100, Math.round((cached / input) * 100))
    return `${pct}%`
  }

  function create(deps = {}) {
    const $ = deps.$ || (id => document.getElementById(id))
    const t = deps.t || (s => s)
    const escapeHtml = deps.escapeHtml || (s => String(s ?? '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]))
    const electronAPI = deps.electronAPI || (typeof window !== 'undefined' ? window.electronAPI : null)
    const getActiveChatId = deps.getActiveChatId || (() => '')
    const getConversations = deps.getConversations || (() => [])

    let lastStats = null
    let lastChatStats = null
    let loading = false

    function chatTitleOf(chatId) {
      if (!chatId || chatId === 'default') return t('Общий контекст')
      const list = Array.isArray(getConversations()) ? getConversations() : []
      const found = list.find(c => c && c.id === chatId)
      return found?.title || chatId
    }

    function render() {
      const host = $('usagePanelHost')
      if (!host) return

      const s = lastStats || {
        mode: 'balanced',
        savedTokens: 0,
        dedupedReads: 0,
        prunedResults: 0,
        cacheHits: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        totalCachedTokens: 0,
        chatCount: 0,
        chats: []
      }

      const share = cacheShare(s.totalInputTokens, s.totalCachedTokens)
      const cachedDetail = share
        ? `${fmtNum(s.totalCachedTokens)} (${share})`
        : fmtNum(s.totalCachedTokens)

      const activeId = String(getActiveChatId() || '')
      const cur = lastChatStats
      const chats = (Array.isArray(s.chats) ? s.chats : []).filter(item => item && typeof item === 'object')

      const activeHtml = activeId && cur ? `
        <div class="settings-group" id="usageCurrentChatGroup">
          <div class="settings-group-title">${escapeHtml(t('Текущий диалог'))}</div>
          <p class="settings-group-hint">${escapeHtml(chatTitleOf(activeId))}</p>
          <div class="setting-row">
            <span class="row-label">
              <span class="row-title">${escapeHtml(t('Входящие / исходящие'))}</span>
              <span class="row-hint">${escapeHtml(t('Из кэша провайдера'))}: ${escapeHtml(fmtNum(cur.totalCachedTokens))}</span>
            </span>
            <span class="usage-metric">${escapeHtml(fmtNum(cur.totalInputTokens))} / ${escapeHtml(fmtNum(cur.totalOutputTokens))}</span>
          </div>
          <div class="setting-row">
            <span class="row-label">
              <span class="row-title">${escapeHtml(t('Сэкономлено'))}</span>
              <span class="row-hint">${escapeHtml(t('Режим экономии токенов'))}: ${escapeHtml(String(cur.mode || s.mode || 'balanced'))}</span>
            </span>
            <span class="usage-metric usage-metric--accent">${escapeHtml(fmtNum(cur.savedTokens))}</span>
          </div>
        </div>` : ''

      const chatsHtml = chats.length ? `
        <div class="settings-group" id="usageChatsGroup">
          <div class="settings-group-title">${escapeHtml(t('По диалогам'))}</div>
          ${chats.slice(0, 20).map(item => `
            <div class="setting-row usage-chat-row" data-chat-id="${escapeHtml(item.chatId)}">
              <span class="row-label">
                <span class="row-title">${escapeHtml(chatTitleOf(item.chatId))}</span>
                <span class="row-hint">${escapeHtml(t('Из кэша'))}: ${escapeHtml(fmtNum(item.totalCachedTokens))} · ${escapeHtml(t('Сэкономлено'))}: ${escapeHtml(fmtNum(item.savedTokens))}</span>
              </span>
              <span class="usage-metric">${escapeHtml(fmtNum((item.totalInputTokens || 0) + (item.totalOutputTokens || 0)))}</span>
            </div>
          `).join('')}
        </div>` : `
        <div class="settings-group" id="usageEmptyGroup">
          <div class="settings-group-title">${escapeHtml(t('По диалогам'))}</div>
          <p class="settings-group-hint">${escapeHtml(t('Пока нет данных о расходе токенов.'))}</p>
        </div>`

      host.innerHTML = `
        <div class="settings-group" id="usageSummaryGroup">
          <div class="settings-group-head">
            <div class="settings-group-title">${escapeHtml(t('Расход токенов'))}</div>
            <button type="button" id="usageRefreshBtn" class="btn-secondary"${loading ? ' disabled' : ''}>${escapeHtml(t('Обновить'))}</button>
          </div>
          <p class="settings-group-hint">${escapeHtml(t('Сводка токенов и экономии за текущую сессию.'))}</p>
          <div class="setting-row">
            <span class="row-label">
              <span class="row-title">${escapeHtml(t('Входящие токены'))}</span>
              <span class="row-hint">${escapeHtml(t('Отправлено моделям в промптах и контексте'))}</span>
            </span>
            <span id="usageInputTokens" class="usage-metric">${escapeHtml(fmtNum(s.totalInputTokens))}</span>
          </div>
          <div class="setting-row">
            <span class="row-label">
              <span class="row-title">${escapeHtml(t('Исходящие токены'))}</span>
              <span class="row-hint">${escapeHtml(t('Получено в ответах и вызовах инструментов'))}</span>
            </span>
            <span id="usageOutputTokens" class="usage-metric">${escapeHtml(fmtNum(s.totalOutputTokens))}</span>
          </div>
          <div class="setting-row">
            <span class="row-label">
              <span class="row-title">${escapeHtml(t('Из кэша провайдера'))}</span>
              <span class="row-hint">${escapeHtml(t('Попаданий в кэш'))}: ${escapeHtml(fmtNum(s.cacheHits))}</span>
            </span>
            <span id="usageCachedTokens" class="usage-metric">${escapeHtml(cachedDetail)}</span>
          </div>
          <div class="setting-row">
            <span class="row-label">
              <span class="row-title">${escapeHtml(t('Сэкономлено'))}</span>
              <span class="row-hint">${escapeHtml(t('Повторы чтения'))}: ${escapeHtml(fmtNum(s.dedupedReads))} · ${escapeHtml(t('Сжатые ответы'))}: ${escapeHtml(fmtNum(s.prunedResults))}</span>
            </span>
            <span id="usageSavedTokens" class="usage-metric usage-metric--accent">${escapeHtml(fmtNum(s.savedTokens))}</span>
          </div>
        </div>
        ${activeHtml}
        ${chatsHtml}
      `

      const btn = host.querySelector?.('#usageRefreshBtn')
      if (btn) btn.addEventListener('click', () => { refresh() })
    }

    async function refresh() {
      if (loading) return lastStats
      loading = true
      render()
      try {
        const activeId = String(getActiveChatId() || '')
        const [allRes, chatRes] = await Promise.all([
          electronAPI?.tokenSaverStats ? electronAPI.tokenSaverStats({ all: true }) : null,
          activeId && electronAPI?.tokenSaverStats ? electronAPI.tokenSaverStats({ chatId: activeId }) : null
        ])
        if (allRes && typeof allRes === 'object') lastStats = allRes
        lastChatStats = chatRes && typeof chatRes === 'object' ? chatRes : null
      } catch {
        // Keep last known stats on transient IPC failure
      } finally {
        loading = false
        render()
      }
      return lastStats
    }

    return Object.freeze({ refresh, render, getStats: () => lastStats })
  }

  const api = Object.freeze({ create, fmtNum, cacheShare })
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.OnlyoneUsagePanel = api
})(typeof window === 'object' ? window : globalThis)

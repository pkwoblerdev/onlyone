// feed-virtualizer.js — оконная виртуализация длинной ленты сообщений (А-7).
//
// Для коротких диалогов (<= SHORT_CHAT_THRESHOLD) не включается вообще:
// app.js идёт по обычному циклу без единого отличия в DOM.
// Для длинных диалогов (200–1000+ сообщений) в DOM монтируется только
// видимое окно + буфер сверху и снизу, а остальная высота удерживается
// верхним и нижним распорками (spacers) с сохранением якорной позиции скролла.

(function (root, factory) {
  const api = factory()
  if (typeof module === 'object' && module.exports) module.exports = api
  root.OnlyoneFeedVirtualizer = api
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict'

  const SHORT_CHAT_THRESHOLD = 40
  const DEFAULT_ITEM_HEIGHT = 180
  const INITIAL_WINDOW = 32
  const OVERSCAN_PX = 1200
  const MIN_WINDOW = 24
  const MAX_WINDOW = 80
  const EARLIER_STEP = 24

  function sumHeights(heights, from, to) {
    let total = 0
    const end = Math.min(to, heights.length)
    for (let i = Math.max(0, from); i < end; i++) total += heights[i]
    return total
  }

  function instantScrollTo(feed, top) {
    if (!feed) return
    const target = Math.max(0, top)
    if (typeof feed.scrollTo === 'function') {
      try {
        feed.scrollTo({ top: target, behavior: 'instant' })
        return
      } catch {
        // Fallback for mock DOMs that only implement scrollTop.
      }
    }
    feed.scrollTop = target
  }

  function create(options = {}) {
    const shortThreshold = Number.isFinite(options.shortThreshold) ? options.shortThreshold : SHORT_CHAT_THRESHOLD
    const defaultHeight = Number.isFinite(options.defaultHeight) ? options.defaultHeight : DEFAULT_ITEM_HEIGHT
    const initialWindow = Number.isFinite(options.initialWindow) ? options.initialWindow : INITIAL_WINDOW
    const overscanPx = Number.isFinite(options.overscanPx) ? options.overscanPx : OVERSCAN_PX
    const minWindow = Number.isFinite(options.minWindow) ? options.minWindow : MIN_WINDOW
    const maxWindow = Number.isFinite(options.maxWindow) ? options.maxWindow : MAX_WINDOW
    const earlierStep = Number.isFinite(options.earlierStep) ? options.earlierStep : EARLIER_STEP

    const createMessageNode = typeof options.createMessageNode === 'function'
      ? options.createMessageNode
      : (pane, chat, msg, messageIndex) => {
          const node = options.createMessageElement(pane, msg)
          options.decorateTurnFailure?.(pane, node, msg)
          node.dataset.forkMessageIndex = String(messageIndex)
          node.addEventListener('contextmenu', event => {
            if (event.target.closest('a, input, textarea') || window.getSelection()?.toString()) return
            event.preventDefault(); event.stopPropagation()
            options.openContextMenu?.(event.clientX, event.clientY, [{
              label: t('Создать форк чата'),
              onPick: () => options.forkChat?.(chat.id, Number(node.dataset.forkMessageIndex))
            }])
          })
          return node
        }
    const bindCopyButtons = typeof options.bindCopyButtons === 'function' ? options.bindCopyButtons : () => {}
    const fillSentThumbnails = typeof options.fillSentThumbnails === 'function' ? options.fillSentThumbnails : () => {}
    const t = typeof options.t === 'function' ? options.t : (key, ...args) => args.reduce((s, a) => s.replace('%s', String(a)), key)
    const getDoc = () => options.document || globalThis.document
    const raf = typeof options.requestAnimationFrame === 'function'
      ? options.requestAnimationFrame
      : (typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame.bind(globalThis) : fn => setTimeout(fn, 0))

    const states = new WeakMap()

    function shouldVirtualize(count) {
      return Number(count) > shortThreshold
    }

    function getState(pane) {
      return pane ? states.get(pane) || null : null
    }

    function reset(pane) {
      if (pane) states.delete(pane)
    }

    function measureMounted(state) {
      for (const [idx, node] of state.nodes) {
        const h = Number(node && node.offsetHeight) || 0
        if (h > 0) state.heights[idx] = h
      }
    }

    function createSpacer(kind) {
      const doc = getDoc()
      const el = doc.createElement('div')
      el.className = `feed-virt-spacer feed-virt-spacer--${kind}`
      if (typeof el.setAttribute === 'function') el.setAttribute('aria-hidden', 'true')
      el.style.flexShrink = '0'
      el.style.height = '0px'
      return el
    }

    function updateEarlierButton(state) {
      const btn = state.earlierBtn
      if (!btn) return
      const hiddenCount = state.start
      if (hiddenCount <= 0) {
        btn.hidden = true
        return
      }
      btn.hidden = false
      btn.textContent = t('Показать ранние (%s)', hiddenCount)
    }

    function updateSpacers(state) {
      const topPx = sumHeights(state.heights, 0, state.start)
      const bottomPx = sumHeights(state.heights, state.end, state.total)
      state.topSpacer.style.height = `${Math.round(topPx)}px`
      state.bottomSpacer.style.height = `${Math.round(bottomPx)}px`
      updateEarlierButton(state)
    }

    function buildNode(pane, chat, idx) {
      const msg = chat.messages[idx]
      try {
        return createMessageNode(pane, chat, msg, idx)
      } catch (err) {
        console.error('Не удалось отрисовать сообщение:', err, msg)
        return null
      }
    }

    function computeRangeForScroll(state, scrollTop, clientHeight) {
      const total = state.total
      if (total <= 0) return { start: 0, end: 0 }
      const top = Math.max(0, Number(scrollTop) || 0)
      const height = Math.max(0, Number(clientHeight) || 0)
      const viewTop = Math.max(0, top - overscanPx)
      const viewBottom = top + height + overscanPx

      let y = 0
      let start = 0
      let foundStart = false
      let end = total
      let visStart = 0
      let foundVisStart = false
      let visEnd = total
      for (let i = 0; i < total; i++) {
        const h = state.heights[i] || defaultHeight
        if (!foundStart && y + h > viewTop) {
          start = i
          foundStart = true
        }
        if (!foundVisStart && y + h > top) {
          visStart = i
          foundVisStart = true
        }
        y += h
        if (foundVisStart && y >= top + height && visEnd === total) {
          visEnd = i + 1
        }
        if (foundStart && y >= viewBottom) {
          end = i + 1
          break
        }
      }

      if (end - start < minWindow) {
        const need = minWindow - (end - start)
        const addBefore = Math.min(start, Math.ceil(need / 2))
        start -= addBefore
        end = Math.min(total, end + (need - addBefore))
        if (end - start < minWindow && start > 0) {
          start = Math.max(0, end - minWindow)
        }
      }
      if (end - start > maxWindow) {
        if (start + maxWindow < visEnd) {
          end = Math.min(total, Math.max(visEnd, Math.min(total, visStart + maxWindow)))
          start = Math.max(0, end - maxWindow)
        } else {
          end = Math.min(total, start + maxWindow)
        }
      }
      return { start, end }
    }

    function pickAnchor(state, newStart, newEnd, scrollTop) {
      const overlapStart = Math.max(state.start, newStart)
      const overlapEnd = Math.min(state.end, newEnd)
      if (overlapStart >= overlapEnd) return null
      let fallback = null
      for (let i = overlapStart; i < overlapEnd; i++) {
        const node = state.nodes.get(i)
        if (!node) continue
        if (!fallback) fallback = node
        const top = Number(node.offsetTop) || 0
        const h = Number(node.offsetHeight) || 0
        if (top + h >= scrollTop) return node
      }
      return fallback
    }

    function applyRange(pane, chat, newStart, newEnd, options = {}) {
      const state = getState(pane)
      if (!state) return { changed: false, start: 0, end: 0 }
      const list = pane.dom.list
      const feed = pane.dom.feed
      const oldStart = state.start
      const oldEnd = state.end
      if (newStart === oldStart && newEnd === oldEnd) {
        return { changed: false, start: oldStart, end: oldEnd }
      }

      measureMounted(state)

      const scrollTopBefore = feed ? (Number(feed.scrollTop) || 0) : 0
      const anchorNode = options.anchor === false ? null : pickAnchor(state, newStart, newEnd, scrollTopBefore)
      const anchorBefore = anchorNode ? ((Number(anchorNode.offsetTop) || 0) - scrollTopBefore) : null

      // Remove nodes outside [newStart, newEnd).
      for (const [idx, node] of Array.from(state.nodes.entries())) {
        if (idx < newStart || idx >= newEnd) {
          if (node.parentNode === list && typeof list.removeChild === 'function') {
            list.removeChild(node)
          } else if (typeof node.remove === 'function') {
            node.remove()
          }
          state.nodes.delete(idx)
        }
      }

      // Find the first surviving node to insert prepended nodes before it.
      let firstSurvivingNode = state.bottomSpacer
      for (let i = Math.max(oldStart, newStart); i < Math.min(oldEnd, newEnd); i++) {
        const existing = state.nodes.get(i)
        if (existing && existing.parentNode === list) {
          firstSurvivingNode = existing
          break
        }
      }

      let addedAny = false
      const noOverlap = newEnd <= oldStart || newStart >= oldEnd
      for (let i = newStart; i < newEnd; i++) {
        if (state.nodes.has(i)) continue
        const node = buildNode(pane, chat, i)
        if (!node) continue
        state.nodes.set(i, node)
        addedAny = true
        const ref = (!noOverlap && i < oldStart) ? firstSurvivingNode : state.bottomSpacer
        if (typeof list.insertBefore === 'function') {
          list.insertBefore(node, ref)
        } else {
          list.appendChild(node)
        }
      }

      state.start = newStart
      state.end = newEnd
      updateSpacers(state)
      measureMounted(state)

      if (addedAny) {
        bindCopyButtons(list)
        fillSentThumbnails(list)
      }

      if (feed && anchorNode && anchorBefore !== null) {
        const anchorAfter = (Number(anchorNode.offsetTop) || 0) - (Number(feed.scrollTop) || 0)
        const delta = anchorAfter - anchorBefore
        if (Math.abs(delta) > 0.5) {
          instantScrollTo(feed, (Number(feed.scrollTop) || 0) + delta)
        }
      }

      return { changed: true, start: newStart, end: newEnd }
    }

    function renderWindow(pane, chat, options = {}) {
      const list = pane?.dom?.list
      if (!list || !chat || !Array.isArray(chat.messages)) return null
      const total = chat.messages.length
      if (total === 0) {
        reset(pane)
        return { start: 0, end: 0, total: 0 }
      }
      const prev = getState(pane)

      const heights = new Array(total).fill(defaultHeight)
      if (prev && prev.chatId === chat.id) {
        const copyLen = Math.min(prev.heights.length, total)
        for (let i = 0; i < copyLen; i++) heights[i] = prev.heights[i]
      }

      let start, end
      if (Number.isInteger(options.focusIndex) && options.focusIndex >= 0 && options.focusIndex < total) {
        const half = Math.floor(initialWindow / 2)
        start = Math.max(0, options.focusIndex - half)
        end = Math.min(total, start + initialWindow)
        if (end - start < initialWindow) start = Math.max(0, end - initialWindow)
      } else if (options.preserveRange && prev && prev.chatId === chat.id && pane.stickToBottom === false) {
        start = Math.max(0, Math.min(prev.start, Math.max(0, total - 1)))
        end = Math.max(start + 1, Math.min(prev.end, total))
      } else {
        end = total
        start = Math.max(0, total - initialWindow)
      }

      const topSpacer = createSpacer('top')
      const bottomSpacer = createSpacer('bottom')
      const doc = getDoc()
      const earlierBtn = doc.createElement('button')
      earlierBtn.type = 'button'
      earlierBtn.className = 'feed-virt-earlier'
      earlierBtn.addEventListener('click', () => loadEarlier(pane, chat))
      topSpacer.appendChild(earlierBtn)

      const state = {
        chatId: chat.id,
        total,
        heights,
        nodes: new Map(),
        start,
        end,
        topSpacer,
        bottomSpacer,
        earlierBtn,
        rafPending: false
      }
      states.set(pane, state)

      list.appendChild(topSpacer)
      for (let i = start; i < end; i++) {
        const node = buildNode(pane, chat, i)
        if (!node) continue
        state.nodes.set(i, node)
        list.appendChild(node)
      }
      list.appendChild(bottomSpacer)

      updateSpacers(state)
      measureMounted(state)
      // Re-apply spacers after initial measurement if heights differed from default.
      updateSpacers(state)

      return { start, end, total, mountedCount: state.nodes.size }
    }

    function syncWindow(pane, chat) {
      const state = getState(pane)
      const feed = pane?.dom?.feed
      if (!state || !feed || !chat || state.chatId !== chat.id) return { changed: false }
      if (state.total !== chat.messages.length) return { changed: false }

      measureMounted(state)
      const { start: newStart, end: newEnd } = computeRangeForScroll(state, feed.scrollTop, feed.clientHeight)

      // Hysteresis: skip tiny shifts inside an already-mounted window.
      if (
        newStart >= state.start && newEnd <= state.end &&
        Math.abs(newStart - state.start) < 4 && Math.abs(newEnd - state.end) < 4 &&
        newStart > 0 && newEnd < state.total
      ) {
        return { changed: false, start: state.start, end: state.end }
      }

      return applyRange(pane, chat, newStart, newEnd)
    }

    function onScroll(pane, getChat) {
      const state = getState(pane)
      if (!state || state.rafPending) return
      state.rafPending = true
      raf(() => {
        state.rafPending = false
        const chat = typeof getChat === 'function' ? getChat() : null
        if (chat) syncWindow(pane, chat)
      })
    }

    function loadEarlier(pane, chat) {
      const state = getState(pane)
      if (!state || !chat || state.start <= 0) return { changed: false }
      const newStart = Math.max(0, state.start - earlierStep)
      const newEnd = Math.min(state.total, Math.max(state.end, newStart + minWindow))
      const cappedEnd = (newEnd - newStart > maxWindow) ? newStart + maxWindow : newEnd
      return applyRange(pane, chat, newStart, cappedEnd)
    }

    function scrollToMessage(pane, chat, predicate) {
      if (!chat || !Array.isArray(chat.messages)) return null
      const idx = chat.messages.findIndex((msg, i) => predicate(msg, i))
      if (idx < 0) return null
      const state = getState(pane)
      if (!state || state.chatId !== chat.id || !shouldVirtualize(chat.messages.length)) {
        return null
      }
      if (idx < state.start || idx >= state.end) {
        const half = Math.floor(initialWindow / 2)
        const newStart = Math.max(0, idx - half)
        const newEnd = Math.min(state.total, newStart + initialWindow)
        const adjStart = Math.max(0, newEnd - initialWindow)
        applyRange(pane, chat, adjStart, newEnd, { anchor: false })
        const targetTop = sumHeights(state.heights, 0, idx)
        instantScrollTo(pane.dom.feed, targetTop)
      }
      return state.nodes.get(idx) || null
    }

    function prepareJumpToBottom(pane, chat) {
      const state = getState(pane)
      if (!state || !chat || state.chatId !== chat.id) return
      if (state.end < state.total) {
        const newStart = Math.max(0, state.total - initialWindow)
        applyRange(pane, chat, newStart, state.total, { anchor: false })
      }
    }

    return Object.freeze({
      SHORT_CHAT_THRESHOLD,
      shouldVirtualize,
      getState,
      reset,
      renderWindow,
      syncWindow,
      onScroll,
      loadEarlier,
      scrollToMessage,
      prepareJumpToBottom,
      computeRangeForScroll
    })
  }

  return Object.freeze({ create, SHORT_CHAT_THRESHOLD, DEFAULT_ITEM_HEIGHT })
})

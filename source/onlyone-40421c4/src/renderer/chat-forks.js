(function (root) {
  'use strict'
  const MAX_GROUP_FORKS = 20

  function groupRootId (conversations, chatId) {
    if (!Array.isArray(conversations) || typeof chatId !== 'string' || !chatId) return chatId || ''
    const byId = new Map()
    for (const chat of conversations) {
      if (chat && typeof chat.id === 'string' && chat.id && !byId.has(chat.id)) byId.set(chat.id, chat)
    }
    let current = chatId
    const seen = new Set()
    while (current && !seen.has(current)) {
      seen.add(current)
      const parentId = byId.get(current)?.fork?.parentChatId
      if (typeof parentId !== 'string' || !parentId || !byId.has(parentId)) break
      current = parentId
    }
    return current
  }

  function groupForkCount (conversations, chatId) {
    if (!Array.isArray(conversations) || typeof chatId !== 'string' || !chatId) return 0
    const rootId = groupRootId(conversations, chatId)
    let count = 0
    for (const chat of conversations) {
      if (!chat || typeof chat.id !== 'string' || !chat.id) continue
      if (chat.fork?.parentChatId && groupRootId(conversations, chat.id) === rootId) count++
    }
    return count
  }

  function checkGroupLimit (conversations, chatId, limit = MAX_GROUP_FORKS) {
    if (!Array.isArray(conversations)) return 0
    const count = groupForkCount(conversations, chatId)
    if (count >= limit) throw Error('fork-group-limit')
    return count
  }

  function snapshot (chat, end = chat?.messages?.length - 1) {
    if (!chat?.id || !Array.isArray(chat.messages) || !Number.isInteger(end) || end < 0 || end >= chat.messages.length) throw Error('invalid-boundary')
    const source = chat.messages.slice(0, end + 1)
    const messages = []
    let omitted = false
    for (const message of source) {
      if (!['user', 'assistant'].includes(message?.role)) { omitted = true; continue }
      const content = typeof message.content === 'string' ? message.content
        : Array.isArray(message.content) ? message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n') : ''
      if (typeof message.content !== 'string' || message.attachments?.length || message.blocks?.length || message.tool_calls?.length) omitted = true
      if (content.trim()) messages.push({ role: message.role, content, ...(Number.isFinite(message.timestamp) ? { timestamp: message.timestamp } : {}) })
    }
    if (!messages.length) throw Error('empty-context')
    return { parentChatId: chat.id, end, messages, omitted, revision: JSON.stringify(source) }
  }
  function child (source, preview, title, id, now = Date.now(), options = null) {
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 200 || typeof id !== 'string' || !id || id === source.id) throw Error('invalid-chat')
    if (source.id !== preview.parentChatId || snapshot(source, preview.end).revision !== preview.revision) throw Error('source-changed')
    if (Array.isArray(options?.conversations)) checkGroupLimit(options.conversations, source.id, options.maxGroupForks)
    return { id, title: title.trim(), projectId: source.projectId || null, createdAt: now, updatedAt: now,
      messages: preview.messages.map(message => ({ ...message })),
      fork: { version: 1, kind: 'text-snapshot', parentChatId: source.id, sourceMessageIndex: preview.end, createdAt: now } }
  }
  const api = Object.freeze({ MAX_GROUP_FORKS, groupRootId, groupForkCount, checkGroupLimit, snapshot, child })
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.OnlyoneChatForks = api
})(typeof window === 'object' ? window : globalThis)

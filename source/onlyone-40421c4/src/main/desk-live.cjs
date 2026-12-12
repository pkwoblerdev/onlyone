'use strict'

const { randomUUID } = require('node:crypto')
const { redactSecrets } = require('./run-checkpoints')

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
const DEFAULT_MAX_DIAGNOSTICS = 100
const MAX_MESSAGE_LEN = 2000

const validChat = id => typeof id === 'string' && id.length > 0 && id.length <= 200 && !/[\u0000-\u001f]/.test(id)
const cleanText = (value, max = MAX_MESSAGE_LEN) => {
  if (typeof value !== 'string') return ''
  return redactSecrets(value.replace(/[\u0000-\u001f]/g, ' ').trim()).slice(0, max)
}

function isLocalPreviewUrl (rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim() || rawUrl.length > 1024) return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    return LOCAL_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

function createDiagnosticsBuffer (maxEntries) {
  const limit = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_MAX_DIAGNOSTICS
  const events = []
  let totalDropped = 0

  function push (entry) {
    if (events.length >= limit) {
      events.shift()
      totalDropped += 1
    }
    events.push(entry)
  }

  function snapshot () {
    return {
      events: events.map(item => ({ ...item })),
      consoleErrors: events.filter(item => item.kind === 'console-error').map(item => ({ ...item })),
      pageErrors: events.filter(item => item.kind === 'page-error').map(item => ({ ...item })),
      networkErrors: events.filter(item => item.kind === 'network-error').map(item => ({ ...item })),
      totalDropped
    }
  }

  function clear () {
    events.length = 0
    totalDropped = 0
  }

  return { push, snapshot, clear, count: () => events.length + totalDropped }
}

/**
 * Coordinates a dev-server process block and a localhost browser block in a
 * trusted Live Preview session for a chatId, buffering diagnostics and running
 * page-only observation on watched changes after a separate opt-in.
 */
function createLivePreviewController ({ deskService, maxDiagnostics = DEFAULT_MAX_DIAGNOSTICS, onAutoObserve } = {}) {
  if (!deskService) throw new TypeError('deskService is required')
  const sessions = new Map()
  const inFlight = new Map()

  function ensureSession (chatId) {
    let session = sessions.get(chatId)
    if (!session) {
      session = {
        chatId,
        active: false,
        trustedPreview: false,
        url: '',
        processId: null,
        ownsProcess: false,
        processBlockId: null,
        browserBlockId: null,
        watchId: null,
        lastObservation: null,
        consentVersion: 0,
        startedAt: null,
        updatedAt: null,
        buffer: createDiagnosticsBuffer(maxDiagnostics)
      }
      sessions.set(chatId, session)
    }
    return session
  }

  async function start (chatId, options = {}) {
    if (!validChat(chatId) || !options || typeof options !== 'object') return { ok: false, code: 'invalid' }
    if (!isLocalPreviewUrl(options.url)) return { ok: false, code: 'invalid-url' }
    const browserResourceRef = options.browserResourceRef || options.url
    if (!isLocalPreviewUrl(browserResourceRef) || new URL(browserResourceRef).origin !== new URL(options.url).origin) return { ok: false, code: 'invalid-url' }

    const opened = deskService.open(chatId)
    if (!opened?.ok) return opened || { ok: false, code: 'not-open' }

    const session = ensureSession(chatId)
    if (session.starting || session.active || session.stopping) return { ok: false, code: 'preview-active' }
    session.controller = new AbortController()
    session.starting = Promise.resolve().then(() =>
      initialize(chatId, options, browserResourceRef, session, session.controller.signal)
    ).catch(() => ({ ok: false, code: 'preview-failed' }))
    const result = await session.starting
    session.starting = null
    if (result.ok && !session.controller.signal.aborted) return result
    const cancelled = session.controller.signal.aborted
    const cleanup = await stop(chatId)
    if (!cleanup.ok) return cleanup
    return cancelled ? { ok: false, code: 'aborted' } : result
  }

  async function initialize (chatId, options, browserResourceRef, session, signal) {
    if (signal.aborted) return { ok: false, code: 'aborted' }
    let processId = typeof options.processId === 'string' && options.processId ? options.processId : null
    if (processId) {
      const processes = await deskService.processes(chatId, 'list')
      if (!processes?.ok || !processes.processes?.some(item => item.id === processId &&
          ['starting', 'running'].includes(item.state))) return { ok: false, code: 'not-running' }
    } else if (typeof options.processCommand === 'string' && options.processCommand.trim()) {
      const procRes = await deskService.processes(chatId, 'start', {
        command: options.processCommand.trim(),
        args: Array.isArray(options.processArgs) ? options.processArgs : [],
        cwd: typeof options.cwd === 'string' ? options.cwd : undefined
      })
      if (!procRes?.ok) return procRes || { ok: false, code: 'process-failed' }
      processId = procRes.id
      session.ownsProcess = true
    }
    session.processId = processId
    if (signal.aborted) return { ok: false, code: 'aborted' }

    // Reserve the watcher before applying any layout edits. A failure to
    // watch must not leave a phantom browser or a dead process block.
    if (typeof options.watchPath === 'string' && options.watchPath.trim()) {
      const watchRes = await deskService.watch(chatId, 'start', {
        path: options.watchPath.trim(), recursive: options.recursive !== false
      })
      if (!watchRes?.ok) return watchRes || { ok: false, code: 'watch-failed' }
      session.watchId = watchRes.watchId
      session.ownsWatch = !watchRes.reused
    }
    if (signal.aborted) return { ok: false, code: 'aborted' }

    const view = await deskService.read(chatId)
    if (!view?.ok) return view || { ok: false, code: 'not-open' }
    if (signal.aborted) return { ok: false, code: 'aborted' }

    const blocks = view.snapshot.blocks || []
    const zBase = blocks.reduce((max, b) => Math.max(max, b.rect?.z || 0), 0) + 1
    const operations = []

    let processBlock = processId ? blocks.find(b => b.kind === 'process' && b.resourceRef === 'process:' + processId) : null
    if (processId && !processBlock) {
      operations.push({
        type: 'add',
        block: {
          kind: 'process',
          title: cleanText(options.processTitle || options.processCommand || 'Dev Server', 200) || 'Dev Server',
          resourceRef: 'process:' + processId,
          rect: options.processRect || { x: 16, y: 16, width: 440, height: 320, z: zBase }
        }
      })
    }

    let browserBlock = blocks.find(b => b.kind === 'browser' && b.resourceRef === browserResourceRef)
    if (!browserBlock) {
      operations.push({
        type: 'add',
        block: {
          kind: 'browser',
          title: cleanText(options.title || 'Live Preview', 200) || 'Live Preview',
          resourceRef: browserResourceRef,
          rect: options.browserRect || { x: processId ? 472 : 16, y: 16, width: 720, height: 640, z: zBase + 1 }
        }
      })
    }

    let finalSnapshot = view.snapshot
    if (operations.length) {
      const applied = await deskService.apply(chatId, {
        operationId: randomUUID(),
        expectedRevision: view.snapshot.revision,
        operations
      }, 'agent:live-preview', { livePreview: true, signal })
      if (!applied?.ok) return applied || { ok: false, code: 'apply-failed' }
      finalSnapshot = applied.snapshot
    }

    if (processId && !processBlock) {
      processBlock = finalSnapshot.blocks.find(b => b.kind === 'process' && b.resourceRef === 'process:' + processId) || null
    }
    if (!browserBlock) {
      browserBlock = finalSnapshot.blocks.find(b => b.kind === 'browser' && b.resourceRef === browserResourceRef) || null
    }

    if (signal.aborted) return { ok: false, code: 'aborted' }
    if (!browserBlock) return { ok: false, code: 'unavailable-target' }
    session.active = true
    session.consentVersion++
    session.lastObservation = null
    session.trustedPreview = options.trustedPreview === true
    session.url = options.url
    session.browserResourceRef = browserResourceRef
    session.processBlockId = processBlock?.id || null
    session.browserBlockId = browserBlock?.id || null
    session.startedAt = session.startedAt || Date.now()
    session.updatedAt = Date.now()

    return { ...getStatus(chatId), chatId, url: session.url }
  }

  async function stop (chatId) {
    if (!validChat(chatId)) return { ok: false, code: 'invalid' }
    inFlight.delete(chatId)
    const session = sessions.get(chatId)
    if (!session) return { ok: true, active: false }
    if (session.stopping) return session.stopping
    session.active = false
    session.trustedPreview = false
    session.lastObservation = null
    session.controller?.abort()
    // Keep ownership until an outstanding start has settled. A second stop
    // shares cleanup; a second start cannot adopt resources being torn down.
    session.stopping = Promise.resolve(session.starting)
      .then(() => releaseResources(chatId, session))
      .finally(() => { if (sessions.get(chatId) === session) sessions.delete(chatId) })
    return session.stopping
  }

  async function releaseResources (chatId, session) {
    const result = { ok: true, active: false, processState: session.processId ? 'detached' : null }
    if (session.ownsWatch && session.watchId) {
      let watch
      try { watch = await deskService.watch(chatId, 'stop', { watchId: session.watchId }) } catch {}
      if (!watch?.ok && watch?.code !== 'not-found') Object.assign(result, { ok: false, code: 'watch-stop-failed' })
    }
    if (!session.ownsProcess || !session.processId) return result
    let response, state
    try { response = await deskService.processes(chatId, 'stop', { id: session.processId }) } catch {}
    try {
      const listed = await deskService.processes(chatId, 'list')
      state = listed?.processes?.find(item => item.id === session.processId)?.state
    } catch {}
    if (['stopped', 'exited', 'failed'].includes(state)) result.processState = state
    else if (response?.ok && response.confirmed !== false && state !== 'unknown') result.processState = 'stopping'
    else Object.assign(result, { ok: false, code: 'stop-unconfirmed', processState: 'unknown' })
    return result
  }

  function setTrustedPreview (chatId, enabled) {
    if (!validChat(chatId)) return { ok: false, code: 'invalid' }
    const session = sessions.get(chatId)
    if (!session?.active) return { ok: false, code: 'not-active' }
    session.trustedPreview = enabled === true
    session.consentVersion++
    session.lastObservation = null
    inFlight.delete(chatId)
    session.updatedAt = Date.now()
    return { ok: true, chatId, trustedPreview: session.trustedPreview }
  }

  function getSession (chatId) {
    if (!validChat(chatId)) return { ok: false, code: 'invalid' }
    const session = sessions.get(chatId)
    if (!session) {
      return {
        ok: true,
        active: false,
        trustedPreview: false,
        url: '',
        processId: null,
        processBlockId: null,
        browserBlockId: null,
        watchId: null,
        lastObservation: null
      }
    }
    return {
      ok: true,
      active: session.active,
      trustedPreview: session.trustedPreview,
      url: session.url,
      processId: session.processId,
      processBlockId: session.processBlockId,
      browserBlockId: session.browserBlockId,
      watchId: session.watchId,
      lastObservation: session.lastObservation ? { ...session.lastObservation } : null
    }
  }

  // Renderer refreshes need a badge and bindings, not the contents of the
  // observed page, the URL query, or a copy of the diagnostics ring.
  function getStatus (chatId) {
    if (!validChat(chatId)) return { ok: false, code: 'invalid' }
    const session = sessions.get(chatId)
    return {
      ok: true,
      active: Boolean(session?.active),
      trustedPreview: Boolean(session?.trustedPreview),
      origin: session?.url ? new URL(session.url).origin : '',
      ownsProcess: Boolean(session?.ownsProcess),
      processId: session?.processId ?? null,
      processBlockId: session?.processBlockId ?? null,
      browserBlockId: session?.browserBlockId ?? null,
      watchId: session?.watchId ?? null,
      errorCount: session?.buffer.count() ?? 0
    }
  }

  function recordConsoleEvent (chatId, event = {}) {
    if (!validChat(chatId) || !event || typeof event !== 'object') return { ok: false, code: 'invalid', recorded: false }
    const session = ensureSession(chatId)
    const rawType = String(event.type || 'console').toLowerCase()
    const level = cleanText(event.level, 32).toLowerCase()

    let kind = null
    if (rawType === 'pageerror' || rawType === 'page-error') {
      kind = 'page-error'
    } else if (rawType === 'network' || rawType === 'network-error') {
      const status = Number(event.status ?? event.statusCode)
      if (event.failed === true || status === 0 || (Number.isFinite(status) && status >= 400)) {
        kind = 'network-error'
      }
    } else if (rawType === 'console-error' || rawType === 'error' || (rawType === 'console' && level === 'error')) {
      kind = 'console-error'
    }

    if (!kind) return { ok: true, recorded: false }

    const entry = {
      kind,
      level: level || (kind === 'network-error' ? 'error' : 'error'),
      message: cleanText(event.message || event.text || (kind === 'network-error' ? `HTTP ${event.status ?? 0}` : '')),
      source: cleanText(event.source || event.url || '', 512),
      line: Number.isSafeInteger(event.line) ? event.line : (Number.isSafeInteger(event.lineNumber) ? event.lineNumber : null),
      status: Number.isFinite(Number(event.status ?? event.statusCode)) ? Number(event.status ?? event.statusCode) : null,
      method: cleanText(event.method || '', 16).toUpperCase() || null,
      timestamp: Number.isSafeInteger(event.timestamp) ? event.timestamp : Date.now()
    }
    session.buffer.push(entry)
    session.updatedAt = Date.now()
    return { ok: true, recorded: true, entry }
  }

  function getDiagnostics (chatId) {
    if (!validChat(chatId)) return { ok: false, code: 'invalid' }
    const session = sessions.get(chatId)
    if (!session) return { ok: true, chatId, events: [], consoleErrors: [], pageErrors: [], networkErrors: [], totalDropped: 0 }
    return { ok: true, chatId, ...session.buffer.snapshot() }
  }

  function clearDiagnostics (chatId) {
    if (!validChat(chatId)) return { ok: false, code: 'invalid' }
    const session = sessions.get(chatId)
    if (session) session.buffer.clear()
    return { ok: true }
  }

  // Full-window capture belongs exclusively to the separately approved
  // desk_workspace.capture command. This path can only read the bound page.
  async function autoObserve (chatId, { signal } = {}) {
    if (!validChat(chatId)) return { ok: false, code: 'invalid' }
    const session = sessions.get(chatId)
    if (!session || !session.active) return { ok: false, code: 'not-active' }
    if (!session.trustedPreview) return { ok: false, code: 'approval-required', needsPrompt: true }
    if (signal?.aborted) return { ok: false, code: 'aborted' }
    if (inFlight.has(chatId)) return inFlight.get(chatId)
    const version = session.consentVersion
    const revoked = () => {
      if (sessions.get(chatId) !== session || !session.active) return { ok: false, code: 'not-active' }
      if (!session.trustedPreview || session.consentVersion !== version) return { ok: false, code: 'approval-required', needsPrompt: true }
      if (signal?.aborted) return { ok: false, code: 'aborted' }
      return null
    }

    const work = (async () => {
      const view = await deskService.read(chatId)
      if (!view?.ok) return view || { ok: false, code: 'not-open' }
      const before = revoked()
      if (before) return before
      if (view.agent?.paused) return { ok: false, code: 'paused' }
      const revision = view.snapshot.revision
      const browserBlockId = session.browserBlockId
      if (!browserBlockId || !view.snapshot.blocks.some(block => block.id === browserBlockId &&
          block.kind === 'browser' && block.resourceRef === session.browserResourceRef)) return { ok: false, code: 'unavailable-target' }

      const observation = await deskService.interact(chatId, {
        block_id: browserBlockId,
        expected_revision: revision,
        interaction: 'observe',
        previewOrigin: new URL(session.url).origin
      }, signal)
      const after = revoked()
      if (after) return after
      const now = Date.now()
      session.lastObservation = observation?.ok ? { ...observation, capturedAt: now } : null
      session.updatedAt = now

      const result = {
        ok: Boolean(observation?.ok),
        trusted: true,
        prompted: false,
        observation,
        capture: null,
        diagnostics: getDiagnostics(chatId)
      }
      try { onAutoObserve?.(chatId, result) } catch {}
      return result
    })().finally(() => {
      if (inFlight.get(chatId) === work) inFlight.delete(chatId)
    })

    inFlight.set(chatId, work)
    return work
  }

  async function onFileChanged (chatId, fileEvent = {}) {
    if (!validChat(chatId)) return { ok: false, code: 'invalid' }
    const session = sessions.get(chatId)
    if (!session || !session.active) return { ok: false, code: 'not-active' }
    if (!session.trustedPreview) return { ok: false, code: 'approval-required', needsPrompt: true }
    if (!session.watchId || fileEvent?.watchId !== session.watchId) return { ok: false, code: 'unrelated-watch' }
    const result = await autoObserve(chatId)
    return { ...result, fileEvent }
  }

  return Object.freeze({
    start,
    stop,
    setTrustedPreview,
    getSession,
    getStatus,
    recordConsoleEvent,
    getDiagnostics,
    clearDiagnostics,
    autoObserve,
    onFileChanged
  })
}

/**
 * Phase 2 external Windows native app preview adapter stub.
 * Defines the stable interface for enumerating, attaching, and capturing
 * external application windows in a future release.
 */
function createExternalAppAdapter (provider = null) {
  async function listWindows () {
    if (typeof provider?.listWindows === 'function') return provider.listWindows()
    return { ok: true, stub: true, phase: 2, platform: process.platform, windows: [] }
  }

  async function attachWindow (windowId) {
    if (typeof windowId !== 'string' ? !Number.isSafeInteger(windowId) || windowId <= 0 : !windowId.trim()) {
      return { ok: false, code: 'invalid' }
    }
    if (typeof provider?.attachWindow === 'function') return provider.attachWindow(windowId)
    return { ok: false, code: 'not-implemented', phase: 2, stub: true }
  }

  async function captureWindow (windowId) {
    if (typeof windowId !== 'string' ? !Number.isSafeInteger(windowId) || windowId <= 0 : !windowId.trim()) {
      return { ok: false, code: 'invalid' }
    }
    if (typeof provider?.captureWindow === 'function') return provider.captureWindow(windowId)
    return { ok: false, code: 'not-implemented', phase: 2, stub: true }
  }

  async function detachWindow (windowId) {
    if (typeof provider?.detachWindow === 'function') return provider.detachWindow(windowId)
    return { ok: true, phase: 2, stub: true }
  }

  return Object.freeze({
    phase: 2,
    platform: process.platform,
    listWindows,
    attachWindow,
    captureWindow,
    detachWindow
  })
}

module.exports = { createLivePreviewController, createExternalAppAdapter, isLocalPreviewUrl }

'use strict'

// Generic PKCE primitives; only createDesktopOAuthService is wired to the app.
// Без зашитых фиктивных секретов: требуется явный public client_id (из настроек или env).
// Токены хранятся только через safeStorage (mods-store.cjs), никогда не отдаются в renderer.
const crypto = require('node:crypto')
const http = require('node:http')

const FORMAT = 'onlyone-oauth'
const REFRESH_SKEW_MS = 60_000
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000

const OAUTH_PROVIDERS = Object.freeze({
  openai: Object.freeze({
    id: 'openai',
    label: 'ChatGPT / OpenAI',
    apiHost: 'api.openai.com',
    authorizeUrl: 'https://auth.openai.com/oauth/authorize',
    tokenUrl: 'https://auth.openai.com/oauth/token',
    scopes: 'openid profile email offline_access',
    redirectPath: '/auth/callback',
    envClientId: 'ONLYONE_OPENAI_OAUTH_CLIENT_ID'
  }),
  anthropic: Object.freeze({
    id: 'anthropic',
    label: 'Claude / Anthropic',
    apiHost: 'api.anthropic.com',
    authorizeUrl: 'https://claude.ai/oauth/authorize',
    tokenUrl: 'https://console.anthropic.com/v1/oauth/token',
    scopes: 'org:create_api_key user:profile user:inference',
    redirectPath: '/oauth/callback',
    envClientId: 'ONLYONE_ANTHROPIC_OAUTH_CLIENT_ID'
  })
})

function isOfficialOAuthOrigin(providerId, baseUrl) {
  const spec = OAUTH_PROVIDERS[String(providerId || '')]
  if (!spec || !spec.apiHost) return false
  const raw = typeof baseUrl === 'string' ? baseUrl.trim() : ''
  if (!raw) return false
  let url
  try { url = new URL(raw) } catch { return false }
  if (url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  if (url.port) return false
  return url.hostname.toLowerCase() === spec.apiHost
}

function fail(code, message = '') {
  return { ok: false, code, message }
}

function createPkcePair() {
  const codeVerifier = crypto.randomBytes(48).toString('base64url')
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge, method: 'S256' }
}

function createState() {
  return crypto.randomBytes(24).toString('base64url')
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8')
  const bb = Buffer.from(String(b || ''), 'utf8')
  if (ba.length === 0 || ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

function buildAuthorizeUrl({ providerId, clientId, redirectUri, state, codeChallenge } = {}) {
  const spec = OAUTH_PROVIDERS[String(providerId || '')]
  if (!spec) return fail('unsupported-provider', 'Провайдер не поддерживает OAuth.')
  const cid = String(clientId || '').trim()
  if (!cid) return fail('missing-client-id', 'Укажите OAuth Client ID в настройках провайдера.')
  let authUrl
  try { authUrl = new URL(spec.authorizeUrl) } catch { return fail('invalid-authorize-url') }
  if (authUrl.protocol !== 'https:') return fail('insecure-authorize-url')
  let redir
  try { redir = new URL(String(redirectUri || '')) } catch { return fail('invalid-redirect-uri') }
  if (redir.hostname !== '127.0.0.1' && redir.hostname !== 'localhost') return fail('invalid-redirect-uri')
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('client_id', cid)
  authUrl.searchParams.set('redirect_uri', redir.toString())
  authUrl.searchParams.set('scope', spec.scopes)
  authUrl.searchParams.set('state', String(state || ''))
  authUrl.searchParams.set('code_challenge', String(codeChallenge || ''))
  authUrl.searchParams.set('code_challenge_method', 'S256')
  return { ok: true, url: authUrl.toString() }
}

function callbackHtml(ok, title, detail) {
  const esc = s => String(s || '').replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]))
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>` +
    '<style>body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:grid;place-items:center;height:100vh;margin:0}' +
    '.card{max-width:420px;padding:24px 28px;border:1px solid #333;border-radius:12px;background:#191919}' +
    'h1{font-size:18px;margin:0 0 8px}p{font-size:14px;color:#bbb;margin:0}</style></head>' +
    `<body><div class="card"><h1>${esc(title)}</h1><p>${esc(detail)}</p></div></body></html>`
}

function startLoopbackServer({ redirectPath, expectedState, timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS, httpLib = http } = {}) {
  let settled = false
  let resolveWait
  let timer = null
  const waitForCallback = new Promise(resolve => { resolveWait = resolve })

  const server = httpLib.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1')
      if (reqUrl.pathname !== redirectPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not found')
        return
      }
      const err = reqUrl.searchParams.get('error')
      const state = reqUrl.searchParams.get('state') || ''
      const code = reqUrl.searchParams.get('code') || ''
      if (!safeEqual(state, expectedState)) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(callbackHtml(false, 'Authorization failed', 'State mismatch. Please retry from onlyone.'))
        finish(fail('state-mismatch', 'Ошибка проверки state при возврате из браузера.'))
        return
      }
      if (err) {
        const desc = reqUrl.searchParams.get('error_description') || err
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(callbackHtml(false, 'Authorization cancelled', desc))
        finish(fail('oauth-denied', String(desc).slice(0, 180)))
        return
      }
      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(callbackHtml(false, 'Authorization failed', 'Missing authorization code.'))
        finish(fail('missing-code', 'Провайдер не вернул код авторизации.'))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(callbackHtml(true, 'Authorization complete', 'You can close this tab and return to onlyone.'))
      finish({ ok: true, code })
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Bad request')
    }
  })

  function finish(result) {
    if (settled) return
    settled = true
    if (timer) { clearTimeout(timer); timer = null }
    try { server.close() } catch {}
    resolveWait(result)
  }

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const redirectUri = `http://127.0.0.1:${addr.port}${redirectPath}`
      timer = setTimeout(() => finish(fail('timeout', 'Время ожидания входа истекло.')), timeoutMs)
      resolve({
        redirectUri,
        waitForCallback: () => waitForCallback,
        cancel: () => finish(fail('cancelled', 'Вход отменён.'))
      })
    })
  })
}

function createOAuthService({
  storage,
  fetch: fetchImpl = globalThis.fetch,
  openExternal = async () => {},
  httpLib = http,
  env = process.env,
  now = Date.now,
  loginTimeoutMs = DEFAULT_LOGIN_TIMEOUT_MS
} = {}) {
  let cache = null
  const inFlight = new Map() // providerId -> { cancel }
  const refreshInFlight = new Map() // providerId -> Promise

  function state() {
    if (cache) return cache
    const loaded = storage.load()
    if (loaded == null) cache = { format: FORMAT, version: 1, providers: {} }
    else if (loaded.format === FORMAT && loaded.version === 1 && loaded.providers && typeof loaded.providers === 'object') cache = loaded
    else throw new Error('oauth-format')
    return cache
  }

  function loadState() {
    try {
      return { ok: true, data: state() }
    } catch (err) {
      const code = err?.code === 'mods-encryption-unavailable'
        ? 'encryption-unavailable'
        : (err?.message === 'oauth-format' ? 'storage-corrupt' : 'storage-unavailable')
      return fail(code, String(err?.message || 'Не удалось прочитать OAuth-хранилище.').slice(0, 180))
    }
  }

  function saveState(next) {
    storage.save(next)
    cache = next
  }

  function recordFor(data, providerId) {
    if (!data.providers[providerId] || typeof data.providers[providerId] !== 'object') {
      data.providers[providerId] = { clientId: '', token: null, lastError: '' }
    }
    return data.providers[providerId]
  }

  function resolveClientId(providerId, overrideClientId) {
    const spec = OAUTH_PROVIDERS[providerId]
    if (!spec) return ''
    const explicit = String(overrideClientId || '').trim()
    if (explicit) return explicit
    const loaded = loadState()
    const stored = loaded.ok ? String(loaded.data.providers[providerId]?.clientId || '').trim() : ''
    if (stored) return stored
    const fromEnv = String((env && env[spec.envClientId]) || '').trim()
    return fromEnv
  }

  function publicStatus(providerId) {
    const spec = OAUTH_PROVIDERS[providerId]
    if (!spec) return { supported: false, providerId: String(providerId || '') }
    let rec = null
    try { rec = state().providers[providerId] || null } catch { rec = null }
    const clientId = String(rec?.clientId || (env && env[spec.envClientId]) || '').trim()
    const token = rec?.token || null
    const connected = Boolean(token && token.accessToken)
    const expiresAt = Number(token?.expiresAt) || 0
    const expired = connected && expiresAt > 0 && now() >= expiresAt
    const needsRefresh = connected && expiresAt > 0 && now() >= expiresAt - REFRESH_SKEW_MS
    return {
      supported: true,
      providerId: spec.id,
      label: spec.label,
      configured: Boolean(clientId),
      clientId,
      connected,
      expired,
      needsRefresh,
      hasRefreshToken: Boolean(token?.refreshToken),
      expiresAt,
      connectedAt: Number(token?.connectedAt) || 0,
      scope: String(token?.scope || spec.scopes),
      pending: inFlight.has(spec.id),
      lastError: String(rec?.lastError || '')
    }
  }

  function status(providerId) {
    if (providerId) return publicStatus(providerId)
    return Object.fromEntries(Object.keys(OAUTH_PROVIDERS).map(id => [id, publicStatus(id)]))
  }

  function setConfig(providerId, { clientId } = {}) {
    const spec = OAUTH_PROVIDERS[String(providerId || '')]
    if (!spec) return fail('unsupported-provider', 'Провайдер не поддерживает OAuth.')
    const clean = String(clientId == null ? '' : clientId).trim()
    if (clean.length > 200) return fail('invalid-client-id', 'Слишком длинный Client ID.')
    const loaded = loadState()
    if (!loaded.ok) return loaded
    const next = JSON.parse(JSON.stringify(loaded.data))
    const rec = recordFor(next, spec.id)
    rec.clientId = clean
    rec.lastError = ''
    try { saveState(next) } catch { return fail('encryption-unavailable', 'Безопасное хранилище недоступно.') }
    return { ok: true, status: publicStatus(spec.id) }
  }

  async function postTokenForm(spec, params) {
    if (typeof fetchImpl !== 'function') return fail('fetch-unavailable', 'Сетевой клиент недоступен.')
    let url
    try { url = new URL(spec.tokenUrl) } catch { return fail('invalid-token-url') }
    if (url.protocol !== 'https:') return fail('insecure-token-url')
    let res
    try {
      res = await fetchImpl(url.toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams(params).toString(),
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(15000)
          : undefined
      })
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        return fail('network-timeout', 'Превышено время ожидания ответа OAuth-сервера.')
      }
      return fail('network-error', String(err?.message || err).slice(0, 180))
    }
    let body = null
    try { body = await res.json() } catch { body = null }
    if (!res.ok || !body || !body.access_token) {
      const msg = body?.error_description || body?.error || `HTTP ${res.status}`
      return fail('token-exchange-failed', String(msg).slice(0, 180))
    }
    const expiresIn = Number(body.expires_in)
    return {
      ok: true,
      token: {
        accessToken: String(body.access_token),
        refreshToken: body.refresh_token ? String(body.refresh_token) : '',
        tokenType: String(body.token_type || 'Bearer'),
        scope: String(body.scope || spec.scopes),
        expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? now() + expiresIn * 1000 : 0,
        connectedAt: now()
      }
    }
  }

  async function login(providerId, { clientId } = {}) {
    const spec = OAUTH_PROVIDERS[String(providerId || '')]
    if (!spec) return fail('unsupported-provider', 'Провайдер не поддерживает OAuth.')
    if (inFlight.has(spec.id)) return fail('login-in-progress', 'Вход уже запущен в браузере.')
    const initial = loadState()
    if (!initial.ok) return initial
    const cid = resolveClientId(spec.id, clientId)
    if (!cid) return fail('missing-client-id', 'Укажите OAuth Client ID перед входом.')

    const pkce = createPkcePair()
    const oauthState = createState()
    let loopback
    try {
      loopback = await startLoopbackServer({
        redirectPath: spec.redirectPath,
        expectedState: oauthState,
        timeoutMs: loginTimeoutMs,
        httpLib
      })
    } catch (err) {
      return fail('loopback-failed', String(err?.message || err).slice(0, 180))
    }

    inFlight.set(spec.id, { cancel: loopback.cancel })
    try {
      const auth = buildAuthorizeUrl({
        providerId: spec.id,
        clientId: cid,
        redirectUri: loopback.redirectUri,
        state: oauthState,
        codeChallenge: pkce.codeChallenge
      })
      if (!auth.ok) {
        loopback.cancel()
        return auth
      }
      try {
        await openExternal(auth.url)
      } catch (err) {
        loopback.cancel()
        return fail('open-external-failed', String(err?.message || err).slice(0, 180))
      }
      const cb = await loopback.waitForCallback()
      if (!cb.ok) return cb

      const exchanged = await postTokenForm(spec, {
        grant_type: 'authorization_code',
        code: cb.code,
        redirect_uri: loopback.redirectUri,
        client_id: cid,
        code_verifier: pkce.codeVerifier
      })
      if (!exchanged.ok) return exchanged

      const loaded = loadState()
      if (!loaded.ok) return loaded
      const next = JSON.parse(JSON.stringify(loaded.data))
      const rec = recordFor(next, spec.id)
      rec.clientId = cid
      rec.token = exchanged.token
      rec.lastError = ''
      try { saveState(next) } catch { return fail('encryption-unavailable', 'Не удалось зашифровать токен через safeStorage.') }
      return { ok: true, status: publicStatus(spec.id) }
    } finally {
      inFlight.delete(spec.id)
    }
  }

  function cancelLogin(providerId) {
    const entry = inFlight.get(String(providerId || ''))
    if (!entry) return { ok: false, code: 'not-in-progress' }
    entry.cancel()
    return { ok: true }
  }

  async function refresh(providerId) {
    const spec = OAUTH_PROVIDERS[String(providerId || '')]
    if (!spec) return fail('unsupported-provider', 'Провайдер не поддерживает OAuth.')
    const existing = refreshInFlight.get(spec.id)
    if (existing) return existing
    const promise = (async () => {
      const loaded = loadState()
      if (!loaded.ok) return loaded
      const rec = loaded.data.providers[spec.id]
      if (!rec?.token?.refreshToken) return fail('no-refresh-token', 'Нет refresh_token для обновления сессии.')
      const cid = resolveClientId(spec.id)
      if (!cid) return fail('missing-client-id', 'Укажите OAuth Client ID.')
      const res = await postTokenForm(spec, {
        grant_type: 'refresh_token',
        refresh_token: rec.token.refreshToken,
        client_id: cid
      })
      const current = loadState()
      if (!current.ok) return current
      if (!res.ok) {
        const next = JSON.parse(JSON.stringify(current.data))
        recordFor(next, spec.id).lastError = res.message || res.code
        try { saveState(next) } catch {}
        return res
      }
      const next = JSON.parse(JSON.stringify(current.data))
      const target = recordFor(next, spec.id)
      target.token = {
        ...res.token,
        refreshToken: res.token.refreshToken || rec.token.refreshToken
      }
      target.lastError = ''
      try { saveState(next) } catch { return fail('encryption-unavailable', 'Не удалось сохранить обновлённый токен.') }
      return { ok: true, status: publicStatus(spec.id) }
    })()
    refreshInFlight.set(spec.id, promise)
    try {
      return await promise
    } finally {
      refreshInFlight.delete(spec.id)
    }
  }

  async function getValidAccessToken(providerId) {
    const spec = OAUTH_PROVIDERS[String(providerId || '')]
    if (!spec) return fail('unsupported-provider')
    const loaded = loadState()
    if (!loaded.ok) return loaded
    const rec = loaded.data.providers[spec.id]
    if (!rec?.token?.accessToken) return fail('not-connected', 'OAuth-сессия не подключена.')
    const expiresAt = Number(rec.token.expiresAt) || 0
    if (expiresAt > 0 && now() >= expiresAt - REFRESH_SKEW_MS) {
      if (!rec.token.refreshToken) return fail('token-expired', 'Срок действия OAuth-токена истёк.')
      const refreshed = await refresh(spec.id)
      if (!refreshed.ok) return refreshed
      const after = loadState()
      if (!after.ok) return after
      const updated = after.data.providers[spec.id]
      return { ok: true, accessToken: updated.token.accessToken, tokenType: updated.token.tokenType || 'Bearer' }
    }
    return { ok: true, accessToken: rec.token.accessToken, tokenType: rec.token.tokenType || 'Bearer' }
  }

  function logout(providerId) {
    const spec = OAUTH_PROVIDERS[String(providerId || '')]
    if (!spec) return fail('unsupported-provider')
    const loaded = loadState()
    if (!loaded.ok) return loaded
    const next = JSON.parse(JSON.stringify(loaded.data))
    const rec = recordFor(next, spec.id)
    rec.token = null
    rec.lastError = ''
    try { saveState(next) } catch { return fail('encryption-unavailable') }
    return { ok: true, status: publicStatus(spec.id) }
  }

  return { status, setConfig, login, cancelLogin, refresh, getValidAccessToken, logout }
}

// This build has Chat Completions / Messages and Gemini API-key adapters.
// A PKCE client ID is not a grant for model usage. No supported plan transport
// exists here yet. Keep status/retries inert even if an old token is on disk.
const PLAN_LIMITS = Object.freeze({
  openai: 'Для плана ChatGPT нужен отдельный разрешённый маршрут Responses API.',
  anthropic: 'Внешний вход Claude.ai для Messages API не поддерживается.',
  gemini: 'Доступ к Gemini API через проект не подтверждает доступ по подписке.'
})

function createDesktopOAuthService({ storage } = {}) {
  function one(providerId) {
    const id = String(providerId || '')
    const reason = Object.hasOwn(PLAN_LIMITS, id) ? PLAN_LIMITS[id] : 'Нет поддерживаемого входа по подписке.'
    return { providerId: id, supported: false, connected: false, pending: false, reason }
  }
  const unsupported = id => fail('unsupported-plan', one(id).reason)
  return Object.freeze({
    status: id => id ? one(id) : Object.fromEntries(Object.keys(PLAN_LIMITS).map(k => [k, one(k)])),
    setConfig: unsupported,
    login: unsupported,
    cancelLogin: unsupported,
    refresh: unsupported,
    getValidAccessToken: () => fail('not-connected'),
    // Only an explicit local logout may open the old encrypted store.
    logout: id => Object.hasOwn(OAUTH_PROVIDERS, id)
      ? createOAuthService({ storage }).logout(id)
      : unsupported(id)
  })
}

module.exports = {
  createDesktopOAuthService,
  OAUTH_PROVIDERS,
  createPkcePair,
  createState,
  buildAuthorizeUrl,
  isOfficialOAuthOrigin,
  startLoopbackServer,
  createOAuthService
}

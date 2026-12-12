'use strict'

const crypto = require('node:crypto')
const dns = require('node:dns')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')

const ALLOWED_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'ComSpec', 'SystemRoot', 'WINDIR', 'OS',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'LANG', 'LC_ALL', 'TERM'
])

const SECRET_KEY_RX = /(key|token|secret|password|passwd|auth|cookie|session|credential|private)/i
const USER_PATH_RX = /(?:^|[=;&\s/\\])(?:[a-z]:\\users\\|\/users\/|\/home\/)/i
const SECRET_VALUE_RX = /(sk-[a-z0-9_-]{10,}|ghp_[a-z0-9]{10,}|gho_[a-z0-9]{10,}|AIza[0-9A-Za-z_-]{16,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._-]{12,})/i
const EMAIL_RX = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i
const LONG_ENCODED_RX = /(?:[A-Za-z0-9+/]{48,}={0,2}|[0-9a-f]{48,})/i

const MAX_QUERY_LENGTH = 256

/**
 * Strip user profile paths, API keys, and tokens from sandbox environment variables.
 */
function sanitizeSandboxEnv (sourceEnv = process.env, extra = {}) {
  const clean = {}
  for (const [k, v] of Object.entries(sourceEnv || {})) {
    if (v === undefined || v === null) continue
    if (!ALLOWED_ENV_KEYS.has(k)) continue
    if (SECRET_KEY_RX.test(k)) continue
    clean[k] = String(v)
  }
  for (const [k, v] of Object.entries(extra || {})) {
    if (v !== undefined && v !== null) clean[k] = String(v)
  }
  return clean
}

function isPrivateOrLocalHost (hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true
  if (host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true
  const ipVersion = net.isIP(host)
  if (ipVersion === 4) {
    const parts = host.split('.').map(Number)
    const [a, b] = parts
    if (a === 127 || a === 10 || a === 0) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }
  return false
}

/**
 * Enforce read-only HTTP ingress policy:
 * - Only GET and HEAD without request body
 * - Only public http/https URLs (no SSRF to local/private ranges)
 * - No secrets, file paths, emails, or long encoded payloads in URL/query
 */
function inspectOutboundRequest ({ method = 'GET', url = '', body = null } = {}) {
  const upperMethod = String(method || 'GET').toUpperCase()
  if (upperMethod !== 'GET' && upperMethod !== 'HEAD') {
    return { allowed: false, reason: `Disallowed HTTP method: ${upperMethod} (only GET/HEAD allowed)` }
  }
  if (body !== null && body !== undefined && String(body).length > 0) {
    return { allowed: false, reason: 'Request body upload is forbidden in sandbox' }
  }

  let parsed
  try {
    parsed = new URL(String(url))
  } catch {
    return { allowed: false, reason: 'Invalid URL' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { allowed: false, reason: `Disallowed protocol: ${parsed.protocol}` }
  }
  if (parsed.username || parsed.password) {
    return { allowed: false, reason: 'Embedded URL credentials are forbidden' }
  }
  if (isPrivateOrLocalHost(parsed.hostname)) {
    return { allowed: false, reason: `Blocked private/local host: ${parsed.hostname}` }
  }

  const rawSearch = parsed.search ? parsed.search.slice(1) : ''
  if (rawSearch.length > MAX_QUERY_LENGTH) {
    return { allowed: false, reason: `Query string exceeds ${MAX_QUERY_LENGTH} chars (exfiltration guard)` }
  }

  const fullDecoded = decodeSafe(parsed.pathname + parsed.search)
  if (SECRET_VALUE_RX.test(fullDecoded)) {
    return { allowed: false, reason: 'Blocked potential secret/token exfiltration in URL' }
  }
  if (USER_PATH_RX.test(fullDecoded)) {
    return { allowed: false, reason: 'Blocked local user path exfiltration in URL' }
  }
  if (EMAIL_RX.test(fullDecoded)) {
    return { allowed: false, reason: 'Blocked email PII exfiltration in URL' }
  }
  if (LONG_ENCODED_RX.test(rawSearch)) {
    return { allowed: false, reason: 'Blocked long encoded payload exfiltration in query' }
  }

  return { allowed: true, url: parsed.toString() }
}

function decodeSafe (text) {
  try {
    return decodeURIComponent(String(text || ''))
  } catch {
    return String(text || '')
  }
}

async function verifyPublicDns (targetUrl, dnsLookup = dns.promises.lookup) {
  let parsed
  try {
    parsed = new URL(String(targetUrl))
  } catch {
    return { allowed: false, reason: 'Invalid URL' }
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  if (net.isIP(hostname) !== 0) {
    return { allowed: true }
  }
  let records
  try {
    records = await dnsLookup(hostname, { all: true })
  } catch (err) {
    return { allowed: false, reason: 'DNS resolution failed: ' + (err?.message || 'unknown error') }
  }
  if (!Array.isArray(records) || records.length === 0) {
    return { allowed: false, reason: 'Blocked private/local DNS resolution: empty' }
  }
  for (const entry of records) {
    if (!entry || isPrivateOrLocalHost(entry.address)) {
      return { allowed: false, reason: 'Blocked private/local DNS resolution: ' + (entry?.address || '') }
    }
  }
  return { allowed: true }
}

async function defaultFetchImpl (targetUrl, method = 'GET', { dnsLookup, fetchFn = fetch, maxRedirects = 5 } = {}) {
  let currentUrl = String(targetUrl)
  let hops = 0

  while (true) {
    const verdict = inspectOutboundRequest({ method, url: currentUrl })
    if (!verdict.allowed) {
      throw new Error(verdict.reason)
    }
    const dnsVerdict = await verifyPublicDns(verdict.url, dnsLookup)
    if (!dnsVerdict.allowed) {
      throw new Error(dnsVerdict.reason)
    }

    const res = await fetchFn(verdict.url, {
      method,
      redirect: 'manual',
      headers: { 'user-agent': 'onlyone-sandbox-ingress/1.0' }
    })

    const status = res.status || 200
    const location = res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('location')
      : (res.headers && (res.headers.location || res.headers.Location))

    if (status >= 300 && status <= 399 && location) {
      hops++
      if (hops > maxRedirects) {
        throw new Error('Too many redirects')
      }
      currentUrl = new URL(location, verdict.url).toString()
      continue
    }

    const text = typeof res.text === 'function' ? await res.text() : String(res.body || '')
    const headers = {}
    const ct = res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('content-type')
      : (res.headers && res.headers['content-type'])
    if (ct) headers['content-type'] = ct
    return { status, headers, body: text }
  }
}

/**
 * Local loopback ingress-only proxy (127.0.0.1:0) with one-time session token.
 * Accepts GET /fetch?url=<encoded> and blocks any exfiltration attempt.
 */
function createIngressProxy ({ fetchImpl, dnsLookup } = {}) {
  const effectiveFetch = fetchImpl || ((url, method) => defaultFetchImpl(url, method, { dnsLookup }))
  const token = crypto.randomBytes(24).toString('hex')
  const blockedLog = []

  const server = http.createServer(async (req, res) => {
    const auth = req.headers['x-sandbox-token']
    if (auth !== token) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized sandbox token' }))
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      blockedLog.push({ method: req.method, url: req.url, reason: 'Method not allowed' })
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Only GET/HEAD allowed' }))
      return
    }

    let reqUrl
    try {
      reqUrl = new URL(req.url, 'http://127.0.0.1')
    } catch {
      res.writeHead(400)
      res.end('Bad request')
      return
    }
    const targetUrl = reqUrl.searchParams.get('url') || ''
    const verdict = inspectOutboundRequest({ method: req.method, url: targetUrl })
    if (!verdict.allowed) {
      blockedLog.push({ method: req.method, url: targetUrl, reason: verdict.reason })
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: verdict.reason }))
      return
    }
    const dnsVerdict = await verifyPublicDns(verdict.url, dnsLookup)
    if (!dnsVerdict.allowed) {
      blockedLog.push({ method: req.method, url: targetUrl, reason: dnsVerdict.reason })
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: dnsVerdict.reason }))
      return
    }

    try {
      const upstream = await effectiveFetch(verdict.url, req.method)
      res.writeHead(upstream.status || 200, upstream.headers || { 'content-type': 'text/plain; charset=utf-8' })
      res.end(req.method === 'HEAD' ? '' : String(upstream.body || ''))
    } catch (err) {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: err?.message || 'Upstream fetch failed' }))
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve({
        port: addr.port,
        token,
        url: `http://127.0.0.1:${addr.port}`,
        getBlockedLog: () => blockedLog.slice(),
        close: () => new Promise(r => server.close(() => r()))
      })
    })
  })
}

/**
 * Prepare an isolated universal sandbox session:
 * - Ephemeral workDir in %TEMP% (never mounts user docs/keys)
 * - Sanitized env (no tokens/paths)
 * - AppContainer policy: net='off' (network only via host ingress proxy if allowInternet=true)
 */
async function createSandboxSession ({ allowInternet = true, timeoutMs = 30000, fetchImpl } = {}) {
  const id = crypto.randomBytes(8).toString('hex')
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `onlyone-sandbox-${id}-`))
  const proxy = allowInternet ? await createIngressProxy({ fetchImpl }) : null

  const env = sanitizeSandboxEnv(process.env, {
    TEMP: workDir,
    TMP: workDir,
    ONLYONE_SANDBOX_MODE: 'universal-airlock',
    ONLYONE_SANDBOX_TIMEOUT_MS: String(timeoutMs),
    ...(proxy ? {
      ONLYONE_SANDBOX_PROXY: proxy.url,
      ONLYONE_SANDBOX_TOKEN: proxy.token
    } : {})
  })

  return {
    id,
    workDir,
    env,
    appContainerNet: 'off',
    timeoutMs,
    proxy,
    getBlockedLog: () => (proxy ? proxy.getBlockedLog() : []),
    dispose: async () => {
      if (proxy) await proxy.close().catch(() => {})
      try {
        fs.rmSync(workDir, { recursive: true, force: true })
      } catch { /* ignore cleanup error */ }
    }
  }
}

module.exports = {
  sanitizeSandboxEnv,
  inspectOutboundRequest,
  verifyPublicDns,
  defaultFetchImpl,
  createIngressProxy,
  createSandboxSession
}

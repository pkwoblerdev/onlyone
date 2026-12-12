'use strict'

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { createStore } = require('../src/main/mods-store.cjs')
const subscriptionOAuthLib = require('../src/main/providers/subscription-oauth.cjs')
const {
  createPkcePair,
  createState,
  buildAuthorizeUrl,
  isOfficialOAuthOrigin,
  createOAuthService
} = subscriptionOAuthLib

let passed = 0
async function test(name, fn) {
  try {
    await fn()
    console.log('  ok ', name)
    passed++
  } catch (err) {
    console.error('  FAIL', name, err)
    process.exitCode = 1
  }
}

function makeTempOAuth(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-oauth-'))
  const file = path.join(dir, 'oauth-tokens.json')
  const storage = createStore({
    file,
    protect: text => Buffer.from(text, 'utf8').toString('base64'),
    unprotect: body => Buffer.from(body, 'base64').toString('utf8')
  })
  const service = createOAuthService({ storage, ...extra })
  return { dir, file, service }
}

async function run() {
  await test('desktop: client ID and old credentials do not authorize a plan or start any IO', async () => {
    const touched = () => assert.fail('inactive plan attempted IO')
    const desktop = subscriptionOAuthLib.createDesktopOAuthService({
      storage: { load: touched, save: touched }, fetch: touched, openExternal: touched,
      httpLib: { createServer: touched }, env: { ONLYONE_OPENAI_OAUTH_CLIENT_ID: 'not-a-grant' }
    })
    for (const provider of ['openai', 'anthropic', 'gemini', 'unknown']) {
      const current = desktop.status(provider)
      assert.equal(current.supported, false)
      assert.equal(current.connected, false)
      assert(current.reason)
      for (const action of ['login', 'refresh', 'getValidAccessToken', 'setConfig']) {
        const refused = await desktop[action](provider, { clientId: 'not-a-grant' })
        assert.equal(refused.ok, false)
        assert(!('accessToken' in refused))
      }
    }
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
    assert.match(source, /function ensureOAuth\(\) \{\s*if \(!oauthService\) oauthService = subscriptionOAuthLib\.createDesktopOAuthService\(/)
  })

  await test('PKCE pair generates RFC 7636 S256 verifier and challenge', () => {
    const pkce = createPkcePair()
    assert.ok(pkce.codeVerifier.length >= 43 && pkce.codeVerifier.length <= 128)
    assert.match(pkce.codeVerifier, /^[A-Za-z0-9_-]+$/)
    assert.equal(pkce.method, 'S256')
    const expected = crypto.createHash('sha256').update(pkce.codeVerifier).digest('base64url')
    assert.equal(pkce.codeChallenge, expected)
    const state = createState()
    assert.ok(state.length >= 24)
  })

  await test('buildAuthorizeUrl fails closed without clientId or non-https authorizeUrl', () => {
    const bad = buildAuthorizeUrl({
      providerId: 'openai',
      clientId: '',
      redirectUri: 'http://127.0.0.1:12345/auth/callback',
      state: 'abc',
      codeChallenge: 'xyz'
    })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'missing-client-id')

    const good = buildAuthorizeUrl({
      providerId: 'anthropic',
      clientId: 'client-123',
      redirectUri: 'http://127.0.0.1:4444/oauth/callback',
      state: 'state-1',
      codeChallenge: 'chal-1'
    })
    assert.equal(good.ok, true)
    const u = new URL(good.url)
    assert.equal(u.protocol, 'https:')
    assert.equal(u.searchParams.get('client_id'), 'client-123')
    assert.equal(u.searchParams.get('code_challenge'), 'chal-1')
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(u.searchParams.get('state'), 'state-1')
  })

  await test('full loopback PKCE login exchanges code, encrypts tokens, and never leaks tokens in public status', async () => {
    let nowMs = 10_000
    const { dir, file, service } = makeTempOAuth({
      now: () => nowMs,
      fetch: async (url, init) => {
        assert.match(String(url), /^https:\/\//)
        assert.equal(init.method, 'POST')
        const body = new URLSearchParams(init.body)
        assert.equal(body.get('grant_type'), 'authorization_code')
        assert.equal(body.get('code'), 'auth-code-99')
        assert.equal(body.get('client_id'), 'my-public-client-id')
        assert.ok(body.get('code_verifier').length >= 43)
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: 'tok-access-secret',
            refresh_token: 'tok-refresh-secret',
            expires_in: 3600,
            token_type: 'Bearer',
            scope: 'openid profile'
          })
        }
      },
      openExternal: async authUrl => {
        const u = new URL(authUrl)
        const redirectUri = u.searchParams.get('redirect_uri')
        const state = u.searchParams.get('state')
        // Simulate browser redirect back to loopback server
        await new Promise((resolve, reject) => {
          http.get(`${redirectUri}?code=auth-code-99&state=${encodeURIComponent(state)}`, res => {
            res.resume()
            res.on('end', resolve)
          }).on('error', reject)
        })
      }
    })

    // Fail-closed before clientId is set
    const pre = await service.login('openai')
    assert.equal(pre.ok, false)
    assert.equal(pre.code, 'missing-client-id')

    service.setConfig('openai', { clientId: 'my-public-client-id' })
    const res = await service.login('openai')
    assert.equal(res.ok, true)
    assert.equal(res.status.connected, true)
    assert.equal(res.status.clientId, 'my-public-client-id')
    assert.equal(JSON.stringify(res).includes('tok-access-secret'), false)
    assert.equal(JSON.stringify(res).includes('tok-refresh-secret'), false)

    // Disk file is encrypted envelope
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(onDisk.enc, 'safeStorage')

    // Valid token retrieval
    const tok = await service.getValidAccessToken('openai')
    assert.equal(tok.ok, true)
    assert.equal(tok.accessToken, 'tok-access-secret')

    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('state mismatch on loopback callback fails closed', async () => {
    const { dir, service } = makeTempOAuth({
      openExternal: async authUrl => {
        const u = new URL(authUrl)
        const redirectUri = u.searchParams.get('redirect_uri')
        await new Promise((resolve, reject) => {
          http.get(`${redirectUri}?code=evil-code&state=wrong-state`, res => {
            assert.equal(res.statusCode, 400)
            res.resume()
            res.on('end', resolve)
          }).on('error', reject)
        })
      }
    })
    service.setConfig('anthropic', { clientId: 'claude-client' })
    const res = await service.login('anthropic')
    assert.equal(res.ok, false)
    assert.equal(res.code, 'state-mismatch')
    assert.equal(service.status('anthropic').connected, false)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('expired token auto-refreshes and logout clears tokens', async () => {
    let nowMs = 1_000_000
    let step = 0
    const { dir, service } = makeTempOAuth({
      now: () => nowMs,
      fetch: async (_url, init) => {
        step++
        const body = new URLSearchParams(init.body)
        if (step === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: 'access-1',
              refresh_token: 'refresh-1',
              expires_in: 120,
              token_type: 'Bearer'
            })
          }
        }
        assert.equal(body.get('grant_type'), 'refresh_token')
        assert.equal(body.get('refresh_token'), 'refresh-1')
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: 'access-2',
            refresh_token: 'refresh-2',
            expires_in: 3600,
            token_type: 'Bearer'
          })
        }
      },
      openExternal: async authUrl => {
        const u = new URL(authUrl)
        const redirectUri = u.searchParams.get('redirect_uri')
        const state = u.searchParams.get('state')
        await new Promise((resolve, reject) => {
          http.get(`${redirectUri}?code=c1&state=${encodeURIComponent(state)}`, res => {
            res.resume()
            res.on('end', resolve)
          }).on('error', reject)
        })
      }
    })

    service.setConfig('openai', { clientId: 'cid' })
    await service.login('openai')
    nowMs += 110_000 // within 60s refresh window
    const refreshed = await service.getValidAccessToken('openai')
    assert.equal(refreshed.ok, true)
    assert.equal(refreshed.accessToken, 'access-2')

    const out = service.logout('openai')
    assert.equal(out.ok, true)
    assert.equal(service.status('openai').connected, false)
    assert.equal(service.status('openai').clientId, 'cid')
    const afterLogout = await service.getValidAccessToken('openai')
    assert.equal(afterLogout.ok, false)
    assert.equal(afterLogout.code, 'not-connected')
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('concurrent refresh() for same providerId deduplicates into single-flight fetch with timeout signal', async () => {
    let nowMs = 2_000_000
    let refreshFetches = 0
    let seenSignal = null
    const { dir, service } = makeTempOAuth({
      now: () => nowMs,
      fetch: async (_url, init) => {
        const body = new URLSearchParams(init.body)
        if (body.get('grant_type') === 'authorization_code') {
          return {
            ok: true, status: 200,
            json: async () => ({ access_token: 'a1', refresh_token: 'r1', expires_in: 120, token_type: 'Bearer' })
          }
        }
        refreshFetches++
        seenSignal = init.signal
        await new Promise(r => setTimeout(r, 30))
        return {
          ok: true, status: 200,
          json: async () => ({ access_token: 'a2', refresh_token: 'r2', expires_in: 3600, token_type: 'Bearer' })
        }
      },
      openExternal: async authUrl => {
        const u = new URL(authUrl)
        const redirectUri = u.searchParams.get('redirect_uri')
        const state = u.searchParams.get('state')
        await new Promise((resolve, reject) => {
          http.get(`${redirectUri}?code=c1&state=${encodeURIComponent(state)}`, res => {
            res.resume()
            res.on('end', resolve)
          }).on('error', reject)
        })
      }
    })
    service.setConfig('openai', { clientId: 'cid' })
    await service.login('openai')
    nowMs += 110_000

    const [r1, r2] = await Promise.all([
      service.refresh('openai'),
      service.refresh('openai')
    ])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(refreshFetches, 1)
    assert.ok(seenSignal instanceof AbortSignal)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('openExternal rejection cancels loopback server and cleans up inFlight', async () => {
    const { dir, service } = makeTempOAuth({
      loginTimeoutMs: 500,
      openExternal: async () => {
        throw new Error('browser failed to open')
      }
    })
    service.setConfig('openai', { clientId: 'cid' })
    const res = await service.login('openai')
    assert.equal(res.ok, false)
    assert.equal(res.code, 'open-external-failed')
    assert.equal(service.status('openai').pending, false)
    fs.rmSync(dir, { recursive: true, force: true })
  })

  await test('storage.load() errors return structured failures instead of throwing', async () => {
    const badStorage = {
      load: () => { throw Object.assign(new Error('safeStorage locked'), { code: 'mods-encryption-unavailable' }) },
      save: () => {}
    }
    const svc = createOAuthService({ storage: badStorage })
    const r1 = svc.setConfig('openai', { clientId: 'cid' })
    assert.equal(r1.ok, false)
    assert.equal(r1.code, 'encryption-unavailable')
    const r2 = await svc.login('openai', { clientId: 'cid' })
    assert.equal(r2.ok, false)
    assert.equal(r2.code, 'encryption-unavailable')
    const r3 = await svc.refresh('openai')
    assert.equal(r3.ok, false)
    assert.equal(r3.code, 'encryption-unavailable')
    const r4 = await svc.getValidAccessToken('openai')
    assert.equal(r4.ok, false)
    assert.equal(r4.code, 'encryption-unavailable')
    const r5 = svc.logout('openai')
    assert.equal(r5.ok, false)
    assert.equal(r5.code, 'encryption-unavailable')
  })

  await test('isOfficialOAuthOrigin only allows official HTTPS origins without credentials or custom ports', () => {
    assert.equal(typeof isOfficialOAuthOrigin, 'function')
    assert.equal(isOfficialOAuthOrigin('openai', 'https://api.openai.com/v1'), true)
    assert.equal(isOfficialOAuthOrigin('openai', 'https://API.OPENAI.COM/v1'), true)
    assert.equal(isOfficialOAuthOrigin('openai', 'https://api.openai.com:443/v1'), true)
    assert.equal(isOfficialOAuthOrigin('anthropic', 'https://api.anthropic.com/v1'), true)

    // Wrong provider, non-HTTPS, custom port, credentials, subdomain/suffix, invalid
    assert.equal(isOfficialOAuthOrigin('openai', 'https://api.anthropic.com/v1'), false)
    assert.equal(isOfficialOAuthOrigin('anthropic', 'https://api.openai.com/v1'), false)
    assert.equal(isOfficialOAuthOrigin('openai', 'http://api.openai.com/v1'), false)
    assert.equal(isOfficialOAuthOrigin('anthropic', 'http://api.anthropic.com/v1'), false)
    assert.equal(isOfficialOAuthOrigin('openai', 'https://evil.example/v1'), false)
    assert.equal(isOfficialOAuthOrigin('openai', 'https://api.openai.com.evil.example/v1'), false)
    assert.equal(isOfficialOAuthOrigin('openai', 'https://evil-api.openai.com/v1'), false)
    assert.equal(isOfficialOAuthOrigin('openai', 'https://user@api.openai.com/v1'), false)
    assert.equal(isOfficialOAuthOrigin('openai', 'https://user:pass@api.openai.com/v1'), false)
    assert.equal(isOfficialOAuthOrigin('openai', 'https://api.openai.com:8443/v1'), false)
    assert.equal(isOfficialOAuthOrigin('ollama', 'https://api.openai.com/v1'), false)
    assert.equal(isOfficialOAuthOrigin('openai', ''), false)
    assert.equal(isOfficialOAuthOrigin('openai', 'not-a-url'), false)
    assert.equal(isOfficialOAuthOrigin('openai', null), false)
  })

  await test('customProviderRequest and fetchCustomProviderModels refuse to send OAuth tokens to non-official baseUrl', async () => {
    const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
    const start = mainSrc.indexOf('function accountIsCurrent(')
    const end = mainSrc.indexOf('\nfunction applyProviderCatalog(', start)
    assert.ok(start >= 0 && end > start, 'main.js slice anchors for customProviderRequest/fetchCustomProviderModels')
    const slice = mainSrc.slice(start, end)

    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
    const buildHarness = async ({ stored }) => {
      let tokenCalls = 0
      const adapterCalls = []
      let modelCache = { updatedAt: 0, models: [] }
      const fn = new AsyncFunction(
        'subscriptionOAuthLib', 'ensureOAuth', 'activeAccount', 'providerAccountFor',
        'activeProviderId', 'accountTitle', 'customKeyValue', 'accountNeedsKey',
        'writeCustomProviderCatalog', 'saveCustomProvider', 'providers', 'CUSTOM_PROVIDER_ID',
        'tr', 'latency', 'redactSecrets', 'modelCache',
        `${slice}\nreturn { customProviderRequest, fetchCustomProviderModels }`
      )
      const api = await fn(
        subscriptionOAuthLib,
        () => ({
          getValidAccessToken: async () => {
            tokenCalls++
            return { ok: true, accessToken: 'secret-oauth-token' }
          }
        }),
        () => stored,
        () => stored,
        () => stored.provider,
        acc => acc?.name || acc?.provider || 'provider',
        () => '',
        () => true,
        () => {},
        () => {},
        {
          adapterFor: (provider, opts) => ({
            request: async req => {
              adapterCalls.push({ kind: 'request', provider, baseUrl: opts.baseUrl, apiKey: opts.apiKey, oauth: opts.oauth, req })
              return { ok: true }
            },
            probe: async () => {
              adapterCalls.push({ kind: 'probe', provider, baseUrl: opts.baseUrl, apiKey: opts.apiKey, oauth: opts.oauth })
              return { ok: true, models: [{ id: stored.model, title: stored.model }] }
            },
            describeError: (_raw, status) => `HTTP ${status}`
          })
        },
        'custom',
        (s, ...args) => args.reduce((acc, a) => acc.replace('%s', String(a)), s),
        { write: () => {} },
        s => s,
        modelCache
      )
      return { api, getStats: () => ({ tokenCalls, adapterCalls }) }
    }

    for (const bad of [
      { provider: 'openai', baseUrl: 'https://evil.example/v1', model: 'gpt-4o' },
      { provider: 'openai', baseUrl: 'http://api.openai.com/v1', model: 'gpt-4o' },
      { provider: 'anthropic', baseUrl: 'https://evil.example/v1', model: 'claude-3-5-sonnet' }
    ]) {
      const h = await buildHarness({ stored: { id: `acc-${bad.provider}`, ...bad } })
      await assert.rejects(() => h.api.customProviderRequest('/v1/chat/completions', { body: { model: bad.model } }))
      await assert.rejects(() => h.api.fetchCustomProviderModels({ force: true }))
      const stats = h.getStats()
      assert.equal(stats.tokenCalls, 0, `getValidAccessToken must not be called for ${bad.baseUrl}`)
      assert.equal(stats.adapterCalls.length, 0, `adapter must not be called for ${bad.baseUrl}`)
    }

    for (const good of [
      { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o' },
      { provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-5-sonnet' }
    ]) {
      const h = await buildHarness({ stored: { id: `acc-${good.provider}`, ...good } })
      await h.api.customProviderRequest('/v1/chat/completions', { body: { model: good.model } })
      const models = await h.api.fetchCustomProviderModels({ force: true })
      assert.equal(models.length, 1)
      const stats = h.getStats()
      assert.equal(stats.tokenCalls, 2)
      assert.equal(stats.adapterCalls.length, 2)
      assert.equal(stats.adapterCalls[0].apiKey, 'secret-oauth-token')
      assert.equal(stats.adapterCalls[0].oauth, true)
      assert.equal(stats.adapterCalls[1].apiKey, 'secret-oauth-token')
      assert.equal(stats.adapterCalls[1].oauth, true)
    }
  })

  console.log(JSON.stringify({ ok: !process.exitCode, passed }))
}

run()

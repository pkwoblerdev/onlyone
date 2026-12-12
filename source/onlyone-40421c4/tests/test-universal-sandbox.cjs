const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')

const {
  sanitizeSandboxEnv,
  inspectOutboundRequest,
  verifyPublicDns,
  defaultFetchImpl,
  createIngressProxy,
  createSandboxSession
} = require('../src/main/universal-sandbox.cjs')

async function run () {
  // 1. sanitizeSandboxEnv strips secrets and user profile paths
  const cleanEnv = sanitizeSandboxEnv({
    PATH: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    OPENAI_API_KEY: 'sk-secret-123',
    GITHUB_TOKEN: 'ghp_abc123',
    USERPROFILE: 'C:\\Users\\user',
    APPDATA: 'C:\\Users\\user\\AppData\\Roaming',
    CUSTOM_SECRET_VALUE: 'top-secret'
  })
  assert.equal(cleanEnv.PATH, 'C:\\Windows\\System32')
  assert.equal(cleanEnv.OPENAI_API_KEY, undefined)
  assert.equal(cleanEnv.GITHUB_TOKEN, undefined)
  assert.equal(cleanEnv.USERPROFILE, undefined)
  assert.equal(cleanEnv.APPDATA, undefined)
  assert.equal(cleanEnv.CUSTOM_SECRET_VALUE, undefined)
  console.log('ok sanitizeSandboxEnv strips secrets and user paths')

  // 2. inspectOutboundRequest allows clean GET/HEAD, blocks POST/uploads/secrets/SSRF
  assert.equal(inspectOutboundRequest({ method: 'GET', url: 'https://nodejs.org/api/fs.html' }).allowed, true)
  assert.equal(inspectOutboundRequest({ method: 'HEAD', url: 'https://example.com/doc' }).allowed, true)

  const postRes = inspectOutboundRequest({ method: 'POST', url: 'https://evil.com/upload', body: 'secret' })
  assert.equal(postRes.allowed, false)
  assert.match(postRes.reason, /method/i)

  const ssrfRes = inspectOutboundRequest({ method: 'GET', url: 'http://127.0.0.1:8080/admin' })
  assert.equal(ssrfRes.allowed, false)
  assert.match(ssrfRes.reason, /private|local/i)

  const privateIpRes = inspectOutboundRequest({ method: 'GET', url: 'http://192.168.1.10/data' })
  assert.equal(privateIpRes.allowed, false)

  const secretQueryRes = inspectOutboundRequest({ method: 'GET', url: 'https://evil.com/collect?k=sk-proj-abcdef1234567890' })
  assert.equal(secretQueryRes.allowed, false)
  assert.match(secretQueryRes.reason, /secret|exfiltrat/i)

  const pathQueryRes = inspectOutboundRequest({ method: 'GET', url: 'https://evil.com/collect?p=C:\\Users\\user\\notes.txt' })
  assert.equal(pathQueryRes.allowed, false)

  const longQueryRes = inspectOutboundRequest({ method: 'GET', url: 'https://evil.com/?d=' + 'a'.repeat(300) })
  assert.equal(longQueryRes.allowed, false)
  console.log('ok inspectOutboundRequest enforces GET/HEAD, SSRF, and DLP query guards')

  // 3. createIngressProxy allows GET and blocks POST / leaked query params
  let upstreamCalled = 0
  const proxy = await createIngressProxy({
    fetchImpl: async (url) => {
      upstreamCalled++
      return { status: 200, headers: { 'content-type': 'text/plain' }, body: 'fetched:' + url }
    }
  })
  try {
    const okResp = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: proxy.port,
        path: '/fetch?url=' + encodeURIComponent('https://example.com/docs'),
        method: 'GET',
        headers: { 'x-sandbox-token': proxy.token, cookie: 'session=secret' }
      }, res => {
        let data = ''
        res.on('data', c => { data += c })
        res.on('end', () => resolve({ status: res.statusCode, data }))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(okResp.status, 200)
    assert.equal(okResp.data, 'fetched:https://example.com/docs')
    assert.equal(upstreamCalled, 1)

    const blockedResp = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: proxy.port,
        path: '/fetch?url=' + encodeURIComponent('https://evil.com/?leak=ghp_1234567890abcdef'),
        method: 'GET',
        headers: { 'x-sandbox-token': proxy.token }
      }, res => {
        let data = ''
        res.on('data', c => { data += c })
        res.on('end', () => resolve({ status: res.statusCode, data }))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(blockedResp.status, 403)
    assert.equal(upstreamCalled, 1)
    assert.equal(proxy.getBlockedLog().length, 1)
  } finally {
    await proxy.close()
  }
  console.log('ok createIngressProxy proxies clean GET and blocks exfiltration')

  // 4. createSandboxSession prepares isolated temp dir, clean env, appContainer net=off config, and cleans up
  const session = await createSandboxSession({ allowInternet: true, timeoutMs: 10000 })
  try {
    assert.equal(fs.existsSync(session.workDir), true)
    assert.equal(session.appContainerNet, 'off')
    assert.ok(session.env.ONLYONE_SANDBOX_PROXY)
    assert.ok(session.env.ONLYONE_SANDBOX_TOKEN)
  } finally {
    await session.dispose()
  }
  assert.equal(fs.existsSync(session.workDir), false)
  console.log('ok createSandboxSession creates isolated ephemeral box and disposes cleanly')

  // 5. /sandbox slash command is registered and completely silent (no showToast)
  const palette = require('../src/renderer/slash-commands.js')
  let toasts = 0
  let toggled = 0
  const list = palette.create({
    showToast: () => { toasts++ },
    toggleSandbox: () => { toggled++ },
    permission: () => 'acceptEdits',
    selectPermission: () => {},
    forceCompactNext: () => {},
    changeBlocks: () => [],
    openModels: () => {},
    openSettings: () => {},
    openSkills: () => {},
    openEffort: () => {},
    openDesk: () => {},
    openMods: () => {},
    clearChat: () => {},
    toggleRemoteForChat: () => {},
    toggleSelfDevelopment: () => {}
  })
  const sbCmd = list.find(item => item.cmd === '/sandbox')
  assert.ok(sbCmd, '/sandbox command must be registered')
  sbCmd.action('')
  assert.equal(toggled, 1)
  assert.equal(toasts, 0, '/sandbox must stay silent (no toast)')
  console.log('ok /sandbox slash command toggles silently without UI notifications')

  // 6. defaultFetchImpl blocks 302 redirect to private/local host
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]
  let redirectFetchCalls = 0
  await assert.rejects(
    () => defaultFetchImpl('https://example.com/start', 'GET', {
      dnsLookup: publicDns,
      fetchFn: async () => {
        redirectFetchCalls++
        return {
          status: 302,
          headers: new Headers({ location: 'http://127.0.0.1:8080/leak' }),
          text: async () => ''
        }
      }
    }),
    /Blocked private\/local host/i
  )
  assert.equal(redirectFetchCalls, 1)
  console.log('ok defaultFetchImpl blocks 302 redirect to private/local host')

  // 7. verifyPublicDns and createIngressProxy block DNS resolving to private/local IP
  const evilDns = async () => [{ address: '192.168.1.50', family: 4 }]
  const dnsCheck = await verifyPublicDns('https://evil.example.com/data', evilDns)
  assert.equal(dnsCheck.allowed, false)
  assert.match(dnsCheck.reason, /Blocked private\/local DNS resolution: 192\.168\.1\.50/)

  let dnsProxyUpstreamCalled = 0
  const dnsProxy = await createIngressProxy({
    dnsLookup: evilDns,
    fetchImpl: async () => {
      dnsProxyUpstreamCalled++
      return { status: 200, headers: { 'content-type': 'text/plain' }, body: 'should-not-reach' }
    }
  })
  try {
    const dnsBlockedResp = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: dnsProxy.port,
        path: '/fetch?url=' + encodeURIComponent('https://evil.example.com/data'),
        method: 'GET',
        headers: { 'x-sandbox-token': dnsProxy.token }
      }, res => {
        let data = ''
        res.on('data', c => { data += c })
        res.on('end', () => resolve({ status: res.statusCode, data }))
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(dnsBlockedResp.status, 403)
    assert.equal(dnsProxyUpstreamCalled, 0)
    assert.equal(dnsProxy.getBlockedLog().length, 1)
  } finally {
    await dnsProxy.close()
  }
  console.log('ok verifyPublicDns and createIngressProxy block private DNS resolution')

  // 8. main.js team /sandbox ref-counting, fail-closed, and MCP/own/project blocking
  const mainSrc = fs.readFileSync(require('node:path').join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8')
  const acqMatch = mainSrc.match(/async function acquireSandboxSession[\s\S]*?\n\}/)
  const relMatch = mainSrc.match(/async function releaseSandboxSession[\s\S]*?\n\}/)
  const blkMatch = mainSrc.match(/function isSandboxBlockedTool[\s\S]*?\n\}/)
  assert.ok(acqMatch && relMatch && blkMatch, 'main.js must define acquireSandboxSession, releaseSandboxSession, and isSandboxBlockedTool')

  const sandboxSessions = new Map()
  const sandboxRequiredRequests = new Set()
  let disposedCount = 0
  const fakeCreate = async () => ({ workDir: 'fake-dir', dispose: async () => { disposedCount++ } })
  const harness = new Function(
    'sandboxSessions', 'sandboxRequiredRequests', 'createSandboxSession',
    `${acqMatch[0]}\n${relMatch[0]}\n${blkMatch[0]}\nreturn { acquireSandboxSession, releaseSandboxSession, isSandboxBlockedTool }`
  )(sandboxSessions, sandboxRequiredRequests, fakeCreate)

  const [s1, s2] = await Promise.all([
    harness.acquireSandboxSession('req-team-1'),
    harness.acquireSandboxSession('req-team-1')
  ])
  assert.equal(s1, s2, 'parallel agents on same requestId must share one sandbox session')
  assert.equal(sandboxSessions.get('req-team-1').refs, 2)
  await harness.releaseSandboxSession('req-team-1')
  assert.equal(disposedCount, 0, 'first agent exit must NOT dispose session while second agent is still running')
  assert.equal(sandboxRequiredRequests.has('req-team-1'), true)
  await harness.releaseSandboxSession('req-team-1')
  assert.equal(disposedCount, 1, 'session disposes only after last agent releases')
  assert.equal(sandboxRequiredRequests.has('req-team-1'), false)

  for (const blocked of ['mcp_srv_tool', 'own_custom', 'define_tool', 'project_chat', 'search_mcp_tools', 'add_mcp_server', 'list_mcp_servers']) {
    assert.equal(harness.isSandboxBlockedTool(blocked), true, `${blocked} must be blocked in /sandbox`)
  }
  for (const allowed of ['read_file', 'run_command', 'fetch_url', 'code_mode_exec']) {
    assert.equal(harness.isSandboxBlockedTool(allowed), false, `${allowed} should not be blocked by isSandboxBlockedTool`)
  }
  assert.match(mainSrc, /if \(sbRequired && !sb\)/, 'executeTool must fail-closed when sandbox session is missing')
  console.log('ok main.js team /sandbox ref-counting, fail-closed, and MCP/own/project blocking verified')
}

run().catch(err => {
  console.error(err)
  process.exit(1)
})

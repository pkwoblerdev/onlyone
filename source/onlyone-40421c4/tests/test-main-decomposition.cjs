'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const mainSrc = fs.readFileSync(path.join(root, 'src', 'main', 'main.js'), 'utf8')
const mainLines = mainSrc.split(/\r?\n/).length

let failed = 0
let total = 0
const check = async (name, fn) => {
  total++
  try {
    await fn()
    console.log('  ok ', name)
  } catch (err) {
    failed++
    console.error(`ПРОВАЛ [${name}]: ${err?.message || err}`)
  }
}

async function main() {
  await check('main.js уменьшен после декомпозиции (< 13000 строк)', () => {
    assert.ok(mainLines < 13000, `ожидалось < 13000 строк, получено ${mainLines}`)
  })

  await check('IPC: прежние каналы подключаются по одному разу, в исходном порядке и тем же ipcMain', () => {
    const groups = [
      ['skill-pack-ipc', 'registerSkillPackIpc', [
        'import-skill-pack', 'pick-skill-source', 'skill-from-file',
        'skill-draft', 'check-skill-pack', 'reveal-skill',
        'write-skill-file', 'skill-pack-file'
      ]],
      ['attachment-ipc', 'registerAttachmentIpc', [
        'pick-attachments', 'attachment-thumbnail', 'save-page-screenshot',
        'save-pasted-image', 'save-pasted-text', 'describe-attachments',
        'scan-message-paths'
      ]],
      ['chat-suggestions-ipc', 'registerChatSuggestionsIpc', [
        'generate-chat-title', 'generate-next-suggestion', 'cancel-next-suggestion'
      ]],
    ]
    const registered = new Map()
    const ipcMain = { handle(channel, handler) {
      assert.equal(registered.has(channel), false, 'повторная регистрация: ' + channel)
      assert.equal(typeof handler, 'function')
      registered.set(channel, handler)
    } }
    let previous = -1
    for (const [file, name, channels] of groups) {
      const entry = "require('./" + file + ".cjs')." + name + '('
      const index = mainSrc.indexOf(entry)
      assert.ok(index > previous, 'нарушен порядок подключения: ' + name)
      assert.equal(mainSrc.lastIndexOf(entry), index)
      previous = index
      const before = registered.size
      require('../src/main/' + file + '.cjs')[name]({ ipcMain, app: { isPackaged: true } })
      assert.deepEqual([...registered.keys()].slice(before), channels)
    }
  })

  await check('Встроенные каталоги подключены в точке входа и не дублируются в ней', () => {
    for (const [name, file, size] of [
      ['PRESET_MODELS', 'preset-models', 15],
      ['TOOL_DEFINITIONS', 'builtin-tool-schemas', 51]
    ]) {
      const items = require('../src/main/' + file + '.cjs')[name]
      assert.ok(Array.isArray(items) && items.length >= size)
      assert.ok(mainSrc.includes("const { " + name + " } = require('./" + file + ".cjs')"))
      assert.ok(!mainSrc.includes('const ' + name + ' = ['))
    }
  })

  await check('main.js подключает вынесенные модули и не держит дубликаты', () => {
    assert.match(mainSrc, /require\(['"]\.\/auto-updater['"]\)/)
    assert.match(mainSrc, /require\(['"]\.\/custom-tools-runtime['"]\)/)
    assert.match(mainSrc, /require\(['"]\.\/design-ipc['"]\)/)

    assert.ok(mainSrc.includes("require('./smoke-reply.cjs')"))
    for (const removed of [
      'async function replyForSmokeTest(',
      'function describeUpdateError(',
      'function updateFeedUrl(',
      'async function defineCustomTool(',
      'async function runCustomTool(',
      "ipcMain.handle('design-components'",
      "ipcMain.handle('design-handoff'"
    ]) {
      assert.ok(!mainSrc.includes(removed), `в main.js остался вынесенный фрагмент: ${removed}`)
    }
  })

  await check('smoke-reply.cjs: поток, план, отмена и ошибки фикстуры без провайдера', async () => {
    const { createSmokeReply } = require('../src/main/smoke-reply.cjs')
    const messages = [], plans = [], tools = []
    const event = {}
    const payload = { requestId: 'smoke-id', model: 'local-fixture', speedMode: 'fast' }
    const fixture = {
      expectedSpeedMode: 'fast', content: '123456789', plan: ['plan'],
      toolStream: { tool: 'show_artifact', args: { title: 'Preview' } }
    }
    const reply = createSmokeReply({
      fs: { readFile: async () => JSON.stringify(fixture) },
      sendToWindow: (target, channel, body) => {
        assert.equal(target, event)
        assert.equal(body.requestId, payload.requestId)
        messages.push({ channel, body })
      },
      describeToolCall: tool => tool,
      executeTool: async (_event, tool) => { tools.push(tool); return { success: true } },
      recordTurnPlan: (_event, plan) => { plans.push(plan.items); return { success: true } },
      runCustomTool: () => assert.fail('unexpected custom tool')
    })
    const previous = process.env.ONECODE_SMOKE_FIXTURE
    try {
      process.env.ONECODE_SMOKE_FIXTURE = 'memory-only'
      const result = await reply(event, payload)
      assert.deepEqual(plans, [fixture.plan])
      assert.deepEqual(tools, ['show_artifact'])
      assert.deepEqual(messages.map(x => x.channel), [
        'agent-tool-log', 'agent-tool-log', 'message-reasoning-chunk',
        'message-chunk', 'message-chunk', 'message-complete'
      ])
      assert.equal(messages[0].body.pending, true)
      assert.equal(messages[0].body.callId, messages[1].body.callId)
      assert.equal(messages[1].body.ok, true)
      assert.equal(messages.slice(3, 5).map(x => x.body.choices[0].delta.content).join(''), fixture.content)
      assert.deepEqual(messages.at(-1).body, { requestId: payload.requestId, ...result })
      assert.deepEqual(result, { ok: true, model: payload.model, content: fixture.content, usage: { total_tokens: 0 } })
      messages.length = 0
      await assert.rejects(reply(event, { ...payload, speedMode: 'other' }), /speedMode/)
      assert.equal(messages.length, 0)
      delete fixture.plan
      delete fixture.toolStream
      const stopped = await reply(event, payload, AbortSignal.abort())
      assert.equal(stopped.aborted, true)
      assert.equal(stopped.content, '')
      assert.deepEqual(messages.map(x => x.channel), ['message-reasoning-chunk'])
    } finally {
      if (previous === undefined) delete process.env.ONECODE_SMOKE_FIXTURE
      else process.env.ONECODE_SMOKE_FIXTURE = previous
    }
  })

  await check('auto-updater.js: фабрика регистрирует IPC и экспортирует политику фида', async () => {
    const mod = require('../src/main/auto-updater.js')
    const handlers = new Map()
    const data = new Map()
    const updater = mod.createAutoUpdater({
      app: { getVersion: () => '1.3.44', isPackaged: false },
      BrowserWindow: { getAllWindows: () => [] },
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
      store: { get: (k, d) => (data.has(k) ? data.get(k) : d), set: (k, v) => data.set(k, v) },
      latency: { begin: () => () => {}, write: () => {} },
      tr: s => s,
      getMcpManager: () => null
    })
    updater.registerIpc()
    for (const ch of ['get-update-state', 'set-update-settings', 'check-for-update', 'download-update', 'install-update']) {
      assert.equal(typeof handlers.get(ch), 'function', `нет обработчика ${ch}`)
    }
    const state = await handlers.get('get-update-state')()
    assert.equal(state.currentVersion, '1.3.44')
    assert.equal(state.feedUrl, 'https://github.com/pkwoblerdev/onlyone/releases')
    assert.match(mod.describeUpdateError(new Error('HttpError: 404 Not Found')), /latest\.yml/)
  })

  await check('custom-tools-runtime.js: фабрика соблюдает plan mode и валидацию имени', async () => {
    const { createCustomToolsRuntime } = require('../src/main/custom-tools-runtime.js')
    let perm = 'plan'
    const rt = createCustomToolsRuntime({
      app: { getAppPath: () => root },
      fs: fs.promises,
      getWorkspace: () => ({ permission: perm }),
      workspaceRoots: () => [root],
      assertSafeWorkspacePath: async p => p,
      planModeRefusal: what => ({ success: false, denied: true, what }),
      requireMutationApproval: async () => false,
      requestApproval: async () => false,
      sendToWindow: () => {},
      tr: s => s
    })
    const planRes = await rt.defineCustomTool({}, { name: 'good_name', description: 'd', code: 'module.exports=()=>1' }, 'r1')
    assert.equal(planRes.denied, true)
    perm = 'auto'
    const badName = await rt.defineCustomTool({}, { name: 'Bad-Name', description: 'd', code: 'module.exports=()=>1' }, 'r2')
    assert.equal(badName.success, false)
    assert.match(badName.error, /Имя инструмента/)
  })

  await check('design-ipc.js: фабрика регистрирует IPC и проксирует вызовы в DesignStore', async () => {
    const { createDesignIpc } = require('../src/main/design-ipc.js')
    const handlers = new Map()
    const ipc = createDesignIpc({
      app: { getPath: () => root },
      ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
      dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
      shell: { openPath: () => {} },
      fs: fs.promises,
      ensureDesignStore: () => ({
        list: async () => ['Card.dc.html'],
        getEntry: async () => 'Card.dc.html'
      }),
      getMainWindow: () => null,
      describeAttachment: async () => ({})
    })
    ipc.register()
    for (const ch of [
      'design-components', 'design-versions', 'design-restore-version', 'design-delete',
      'design-refs', 'design-add-refs', 'design-paste-ref', 'design-remove-ref',
      'design-reveal', 'design-handoff'
    ]) {
      assert.equal(typeof handlers.get(ch), 'function', `нет обработчика ${ch}`)
    }
    const res = await handlers.get('design-components')({}, 'd1')
    assert.deepEqual(res, { ok: true, components: ['Card.dc.html'], entry: 'Card.dc.html' })
  })

  console.log(JSON.stringify({ ok: failed === 0, checks: total, failed, mainLines }))
  process.exit(failed ? 1 : 0)
}

main()

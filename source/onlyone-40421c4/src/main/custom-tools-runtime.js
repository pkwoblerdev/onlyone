'use strict'

const { execFile } = require('node:child_process')
const syncFs = require('node:fs')
const os = require('node:os')
const { join, relative } = require('node:path')
const { readFramedResult, RESULT_FRAME } = require('./tool-protocol.cjs')

const CUSTOM_TOOLS_DIR = '.1code/tools'
const CUSTOM_TOOL_TIMEOUT_MS = 30000
const CUSTOM_TOOL_OUTPUT_CAP = 24000
const CUSTOM_TOOL_NAME = /^[a-z][a-z0-9_]{2,40}$/
// Сколько собственного вывода инструмента показывается модели. Лог нужен для
// отладки, но он не должен стоить больше, чем ответ самого инструмента.
const TOOL_LOG_RETURN_CAP = 4000

function createCustomToolsRuntime({
  app,
  fs,
  getWorkspace,
  workspaceRoots,
  assertSafeWorkspacePath,
  planModeRefusal,
  requireMutationApproval,
  requestApproval,
  sendToWindow,
  tr
}) {
  function customToolsRoot() {
    const root = workspaceRoots()[0]
    if (!root) return null
    return join(root, ...CUSTOM_TOOLS_DIR.split('/'))
  }

  async function listCustomTools() {
    const root = customToolsRoot()
    if (!root) return []

    let entries = []
    try {
      entries = await fs.readdir(root)
    } catch {
      return []
    }

    const out = []
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue
      try {
        const raw = await fs.readFile(join(root, entry), 'utf8')
        const manifest = JSON.parse(raw)
        if (!CUSTOM_TOOL_NAME.test(String(manifest?.name || ''))) continue
        out.push({
          name: manifest.name,
          description: String(manifest.description || '').slice(0, 400),
          parameters: manifest.parameters && typeof manifest.parameters === 'object'
            ? manifest.parameters
            : { type: 'object', properties: {} }
        })
      } catch {}
    }
    return out.slice(0, 24)
  }

  // Presented to the model with a prefix so a self-written tool can never shadow
  // a built-in one.
  async function customToolSchemas() {
    const tools = await listCustomTools()
    return tools.map(tool => ({
      type: 'function',
      function: {
        name: `own_${tool.name}`,
        description: `[Свой инструмент] ${tool.description}`,
        parameters: tool.parameters
      }
    }))
  }

  async function defineCustomTool(event, args, requestId) {
    if (getWorkspace().permission === 'plan') return planModeRefusal('создание своего инструмента')
    if (!workspaceRoots().length) return { success: false, error: 'Сначала выберите рабочую папку.' }

    const name = String(args?.name || '').trim().toLowerCase()
    if (!CUSTOM_TOOL_NAME.test(name)) {
      return { success: false, error: 'Имя инструмента: латиница в нижнем регистре, цифры и подчёркивания, от 3 до 41 символа.' }
    }

    const code = String(args?.code || '')
    if (!code.trim()) return { success: false, error: 'Пустой код инструмента.' }
    if (Buffer.byteLength(code, 'utf8') > 200000) return { success: false, error: 'Код инструмента больше 200 КБ.' }
    if (!/module\.exports/.test(code)) {
      return { success: false, error: 'Код должен экспортировать функцию: module.exports = async (args) => {…}' }
    }

    const description = String(args?.description || '').trim().slice(0, 400)
    if (!description) return { success: false, error: 'Опишите, что делает инструмент.' }

    const parameters = args?.parameters && typeof args.parameters === 'object'
      ? args.parameters
      : { type: 'object', properties: {} }

    const root = customToolsRoot()
    const existing = (await listCustomTools()).some(tool => tool.name === name)

    // Creating an executable is a bigger deal than writing a text file, so the
    // whole source goes into the confirmation — this is the one moment a person
    // can read what they are about to let run. В «Авто» карточка тоже стоит:
    // граница исполнения закрывает доступ к чужим папкам и сети, но код, который
    // модель написала сама, должен быть увидян человеком хотя бы один раз —
    // иначе «Авто» означает «запустить непрочитанное».
    const allowed = await requireMutationApproval(
      event,
      existing ? `Переписать свой инструмент «${name}»` : `Создать свой инструмент «${name}»`,
      `${description}\n\nБудет запускаться отдельным процессом за границей onlyone: файлы — только `
        + 'внутри рабочей папки, сеть, подпроцессы и внешние базы закрыты.',
      code,
      'edit',
      requestId,
      null,
      true
    )
    if (!allowed) return { success: false, denied: true, message: 'Создание инструмента отклонено пользователем.' }

    // Validate both files as well as the directory: an existing tool can be a symlink.
    await assertSafeWorkspacePath(`${CUSTOM_TOOLS_DIR}/${name}.js`)
    await assertSafeWorkspacePath(`${CUSTOM_TOOLS_DIR}/${name}.json`)
    await fs.mkdir(root, { recursive: true })
    await fs.writeFile(join(root, `${name}.js`), code, 'utf8')
    await fs.writeFile(
      join(root, `${name}.json`),
      JSON.stringify({ name, description, parameters, updatedAt: Date.now() }, null, 2),
      'utf8'
    )

    sendToWindow(event, 'agent-event', { requestId, message: tr('Свой инструмент готов: %s', name) })

    return {
      success: true,
      name,
      callAs: `own_${name}`,
      note: 'Инструмент доступен со следующего шага — вызывай его по имени.'
    }
  }

  async function runCustomTool(event, name, args, requestId, signal) {
    if (signal?.aborted) return { success: false, aborted: true, error: 'Остановлено пользователем.' }
    if (getWorkspace().permission === 'plan') return planModeRefusal(`запуск инструмента «${name}»`)

    const tools = await listCustomTools()
    const tool = tools.find(item => item.name === name)
    if (!tool) return { success: false, error: `Инструмента «${name}» нет. Создай его через define_tool.` }

    const file = join(customToolsRoot(), `${name}.js`)
    // The file lives under the workspace, but check anyway: the name came from
    // a manifest on disk, and disks can be edited by anything.
    await assertSafeWorkspacePath(relative(workspaceRoots()[0], file))

    const allowed = await requestApproval(event, {
      summary: tr('Запуск своего инструмента «%s»', name),
      details: tr('Код выполняется отдельным процессом за границей onlyone: файлы — только внутри рабочей папки (ссылка наружу не проходит), сеть, подпроцессы и внешние базы закрыты.') +
        '\n\n' + JSON.stringify(args || {}, null, 2).slice(0, 1200),
      risk: 'external',
      requestId,
      signal
    })
    if (!allowed) return { success: false, denied: true, message: 'Запуск инструмента отклонён пользователем.' }
    if (signal?.aborted) return { success: false, aborted: true, error: 'Остановлено пользователем.' }

    sendToWindow(event, 'agent-event', { requestId, message: tr('Свой инструмент: %s', name) })

    const runner = join(__dirname, 'tool-runner.cjs')

    const roots = workspaceRoots().filter(Boolean)
    const wsHash = require('node:crypto').createHash('sha256').update(roots.join('|') || 'default').digest('hex').slice(0, 12)
    const temp = join(os.tmpdir(), 'onlyone-tools', wsHash)
    try { syncFs.mkdirSync(temp, { recursive: true }) } catch {}
    const readable = [runner, app.getAppPath(), ...roots, temp, file]
    const writable = [...roots, temp]
    const permission = [
      '--permission',
      ...readable.map(p => `--allow-fs-read=${p}`),
      ...readable.map(p => `--allow-fs-read=${join(p, '*')}`),
      ...writable.map(p => `--allow-fs-write=${join(p, '*')}`)
    ]
    const boundaryToken = Buffer.from(JSON.stringify([...roots, temp]), 'utf8').toString('base64')

    const toolArgs = [...permission, runner, file, boundaryToken]
    const toolEnv = {
      ELECTRON_RUN_AS_NODE: '1',
      PATH: process.env.PATH || '',
      SystemRoot: process.env.SystemRoot || 'C:\\Windows',
      TEMP: temp,
      TMP: temp
    }
    const parseToolOutcome = (error, stdout, stderr) => {
      if (error?.name === 'AbortError') return { ok: false, error: 'Инструмент остановлен пользователем.' }
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        return {
          ok: false,
          error: 'Свой инструмент вернул слишком много текста: ответ не помещается в '
            + `${CUSTOM_TOOL_OUTPUT_CAP} символов. Пусть возвращает сводку, а не весь вывод.`
        }
      }
      if (error && error.killed) return { ok: false, error: `Инструмент не уложился в ${CUSTOM_TOOL_TIMEOUT_MS / 1000} с и был остановлен.` }
      const full = String(stdout || '')
      const text = full.slice(-CUSTOM_TOOL_OUTPUT_CAP)
      const parsed = readFramedResult(text)
      if (!parsed) {
        if (!full.trim()) {
          return { ok: false, error: String(stderr || error?.message || 'Инструмент ничего не вернул.').slice(0, 2000) }
        }
        if (full.includes(RESULT_FRAME)) {
          return {
            ok: false,
            error: `Ответ своего инструмента больше ${CUSTOM_TOOL_OUTPUT_CAP} символов и обрезался. `
              + 'Пусть инструмент возвращает сводку, а не весь текст.',
            raw: text.slice(-1000)
          }
        }
        return {
          ok: false,
          error: 'Инструмент не вернул ответа раннера — только собственный вывод.',
          raw: text.slice(0, 2000)
        }
      }
      if (parsed.ok === true && typeof error?.code === 'number' && error.code !== 0) {
        return {
          ok: false,
          error: `Раннер своего инструмента сообщил об успехе, но завершился с кодом ${error.code}. `
            + 'Ответ не принят: успехом считается только ответ процесса, который завершился чисто.',
          raw: text.slice(-1000)
        }
      }
      if (parsed.ok === false && /ERR_ACCESS_DENIED|ERR_ILLEGAL_STATE/.test(String(parsed.error || ''))) {
        return {
          ok: false,
          error: 'Инструменту отказано в доступе за пределы рабочей папки. ' +
            'Свои инструменты читают и пишут только внутри неё. Исходная ошибка: ' + String(parsed.error).slice(0, 300)
        }
      }
      return parsed
    }

    const outcome = await new Promise(resolve => {
      if (process.platform === 'win32') {
        const winJob = require('../../tools/sandbox/win-job.cjs')
        let child
        try {
          child = winJob.spawn({
            cmd: process.execPath,
            args: toolArgs,
            cwd: workspaceRoots()[0],
            env: toolEnv,
            maxMemoryBytes: 512 * 1024 * 1024,
            maxProcesses: 1
          })
        } catch (err) {
          return resolve({ ok: false, error: 'Граница Job Object недоступна: ' + String(err?.message || err) })
        }
        let settled = false
        let stdout = ''
        let stderr = ''
        const maxBuf = CUSTOM_TOOL_OUTPUT_CAP * 4
        const finish = (err) => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener?.('abort', onAbort)
          resolve(parseToolOutcome(err, stdout, stderr))
        }
        const onAbort = () => {
          try { child.kill('SIGKILL') } catch { /* process already exited */ }
          finish({ name: 'AbortError' })
        }
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* process already exited */ }
          finish({ killed: true })
        }, CUSTOM_TOOL_TIMEOUT_MS)
        if (signal) {
          if (signal.aborted) { onAbort(); return }
          signal.addEventListener('abort', onAbort, { once: true })
        }
        child.stdout?.on('data', chunk => {
          stdout += String(chunk)
          if (Buffer.byteLength(stdout, 'utf8') > maxBuf) {
            try { child.kill('SIGKILL') } catch { /* process already exited */ }
            finish({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })
          }
        })
        child.stderr?.on('data', chunk => {
          if (stderr.length < maxBuf) stderr += String(chunk)
        })
        child.once('error', err => finish(err))
        child.once('exit', code => finish(code === 0 ? null : { code, message: `exit ${code}` }))
        child.stdin?.end(JSON.stringify(args || {}))
        return
      }
      const child = execFile(
        process.execPath,
        toolArgs,
        {
          cwd: workspaceRoots()[0],
          timeout: CUSTOM_TOOL_TIMEOUT_MS,
          signal,
          maxBuffer: CUSTOM_TOOL_OUTPUT_CAP * 4,
          windowsHide: true,
          env: toolEnv
        },
        (error, stdout, stderr) => resolve(parseToolOutcome(error, stdout, stderr))
      )
      child.stdin?.end(JSON.stringify(args || {}))
    })

    const boundaryHit = outcome.ok && (outcome.boundary?.denied?.length || outcome.boundary?.blocked?.length)
      ? outcome.boundary : null
    if (boundaryHit) {
      sendToWindow(event, 'agent-event', {
        requestId,
        message: tr('Свой инструмент «%s»: граница не пустила %s обращ. к файлам', name, boundaryHit.denied?.length || 0)
          + (boundaryHit.blocked?.length ? tr(', закрытые модули: %s', boundaryHit.blocked.join(', ')) : '')
      })
    }

    const toolLog = String(outcome.log || '').slice(0, TOOL_LOG_RETURN_CAP)

    return outcome.ok
      ? {
          success: true,
          result: outcome.result,
          ...(toolLog ? { tool_log: toolLog } : {}),
          boundary: boundaryHit ? {
            denied: (boundaryHit.denied || []).length,
            blocked: (boundaryHit.blocked || []).join(', '),
            note: 'Граница onlyone не пустила часть обращений: файлы — только внутри рабочей '
              + 'папки, сеть, подпроцессы и внешние базы закрыты. Это не ошибка инструмента.'
          } : undefined
        }
      : {
          success: false,
          error: outcome.error || 'Инструмент завершился с ошибкой.',
          where: outcome.where,
          ...(toolLog ? { tool_log: toolLog } : {}),
          harnessHint: `При ошибке инструмента исправь его код через define_tool(name: "${name}", ...) с учётом ${outcome.where ? `строки ${outcome.where}` : 'ошибки'} и вызови own_${name} повторно.`
        }
  }

  return {
    customToolsRoot,
    listCustomTools,
    customToolSchemas,
    defineCustomTool,
    runCustomTool
  }
}

module.exports = {
  CUSTOM_TOOLS_DIR,
  CUSTOM_TOOL_TIMEOUT_MS,
  CUSTOM_TOOL_OUTPUT_CAP,
  CUSTOM_TOOL_NAME,
  TOOL_LOG_RETURN_CAP,
  createCustomToolsRuntime
}

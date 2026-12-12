'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  CODE_MODE_TOOL_SCHEMA,
  runCodeModeScript
} = require('../src/main/code-mode-runner.cjs')

let failed = 0
let total = 0

async function asyncCheck(name, fn) {
  total++
  try {
    await fn()
    console.log(`PASS [${name}]`)
  } catch (error) {
    failed++
    console.error(`FAIL [${name}]: ${error.message}`)
    if (process.env.DEBUG_STACK) console.error(error.stack)
  }
}

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onecode-codemode-'))
  try {
    fs.writeFileSync(path.join(tmpDir, 'alpha.txt'), 'SECRET_ALPHA_LINE_1\nMATCH: alpha_token\nSECRET_ALPHA_LINE_3\n', 'utf8')
    fs.writeFileSync(path.join(tmpDir, 'beta.txt'), 'SECRET_BETA_LINE_1\nNO_MATCH_HERE\n', 'utf8')
    fs.writeFileSync(path.join(tmpDir, 'gamma.txt'), 'SECRET_GAMMA_LINE_1\nMATCH: gamma_token\n', 'utf8')

    const handlers = {
      list_files: async ({ dir } = {}) => {
        const target = dir ? path.resolve(tmpDir, dir) : tmpDir
        return fs.readdirSync(target).sort()
      },
      read_file: async ({ file }) => {
        return fs.readFileSync(path.resolve(tmpDir, file), 'utf8')
      },
      search_files: async ({ query }) => {
        const files = fs.readdirSync(tmpDir).sort()
        const hits = []
        for (const f of files) {
          const text = fs.readFileSync(path.join(tmpDir, f), 'utf8')
          if (text.includes(query)) hits.push(f)
        }
        return hits
      },
      find_symbol: async ({ name }) => {
        return [{ file: 'alpha.txt', symbol: name, line: 2 }]
      }
    }

    await asyncCheck('CODE_MODE_TOOL_SCHEMA has expected structure', async () => {
      assert.equal(CODE_MODE_TOOL_SCHEMA.type, 'function')
      assert.ok(CODE_MODE_TOOL_SCHEMA.function)
      assert.ok(['code_mode_exec', 'run_script'].includes(CODE_MODE_TOOL_SCHEMA.function.name))
      const desc = CODE_MODE_TOOL_SCHEMA.function.description
      assert.match(desc, /list_files\([^)]*\)\s*->\s*\{\s*entries/)
      assert.match(desc, /search_files\(\{\s*query/)
      assert.match(desc, /find_symbol\(\{\s*name[^)]*\)\s*->\s*\{\s*matches\s*\}\s*\|\s*\{\s*map\s*\}/)
      assert.equal(CODE_MODE_TOOL_SCHEMA.function.parameters.type, 'object')
      assert.ok(CODE_MODE_TOOL_SCHEMA.function.parameters.properties.script)
      assert.ok(CODE_MODE_TOOL_SCHEMA.function.parameters.properties.timeoutMs)
      assert.deepEqual(CODE_MODE_TOOL_SCHEMA.function.parameters.required, ['script'])
    })

    await asyncCheck('list_files + read_file loop filters in JS and returns compact summary only', async () => {
      const script = `
        const files = await tools.list_files({});
        const matches = [];
        for (const file of files) {
          const content = await tools.read_file({ file });
          for (const line of content.split(/\\r?\\n/)) {
            if (line.startsWith('MATCH:')) {
              matches.push(file + ' -> ' + line.slice(6).trim());
            }
          }
        }
        return matches.join('\\n');
      `
      const res = await runCodeModeScript({
        script,
        workspaceRoots: [tmpDir],
        handlers
      })

      assert.equal(res.success, true, `Expected success, got error: ${res.error}`)
      assert.equal(res.toolCallsCount, 4) // 1 list_files + 3 read_file
      assert.ok(res.output.includes('alpha.txt -> alpha_token'))
      assert.ok(res.output.includes('gamma.txt -> gamma_token'))
      assert.equal(res.output.includes('SECRET_ALPHA_LINE_1'), false)
      assert.equal(res.output.includes('SECRET_BETA_LINE_1'), false)
      assert.equal(res.output.includes('SECRET_GAMMA_LINE_1'), false)
    })

    await asyncCheck('maxOutputChars caps console.log / return output', async () => {
      const script = `
        console.log('A'.repeat(100));
        return 'B'.repeat(100);
      `
      const res = await runCodeModeScript({
        script,
        workspaceRoots: [tmpDir],
        handlers,
        maxOutputChars: 50
      })
      assert.equal(res.success, true)
      assert.ok(res.output.length <= 50)
    })

    await asyncCheck('timeoutMs terminates infinite loop cleanly', async () => {
      const script = `
        while (true) {}
      `
      const res = await runCodeModeScript({
        script,
        workspaceRoots: [tmpDir],
        handlers,
        timeoutMs: 250
      })
      assert.equal(res.success, false)
      assert.match(res.error || '', /timeout|timed out/i)
      assert.equal(res.toolCallsCount, 0)
    })

    await asyncCheck('blocks child_process and net inside script', async () => {
      const cpRes = await runCodeModeScript({
        script: `
          const cp = require('child_process');
          cp.execSync('echo pwned');
        `,
        workspaceRoots: [tmpDir],
        handlers
      })
      assert.equal(cpRes.success, false)
      assert.match(cpRes.error || '', /child_process|ERR_ACCESS_DENIED|закрыты|denied/i)

      const netRes = await runCodeModeScript({
        script: `
          const net = process.getBuiltinModule('node:net');
          return typeof net;
        `,
        workspaceRoots: [tmpDir],
        handlers
      })
      assert.equal(netRes.success, false)
      assert.match(netRes.error || '', /net|ERR_ACCESS_DENIED|закрыты|denied/i)
    })

    await asyncCheck('syntax and unknown tool errors are reported cleanly', async () => {
      const synRes = await runCodeModeScript({
        script: `const x = (`,
        workspaceRoots: [tmpDir],
        handlers
      })
      assert.equal(synRes.success, false)
      assert.ok(synRes.error)

      const unkRes = await runCodeModeScript({
        script: `await tools.unknown_tool({})`,
        workspaceRoots: [tmpDir],
        handlers
      })
      assert.equal(unkRes.success, false)
      assert.match(unkRes.error || '', /unknown_tool|unknown/i)
    })

    await asyncCheck('blocks fs mutating methods and respects AbortSignal', async () => {
      const writeRes = await runCodeModeScript({
        script: `const fs = require('node:fs'); fs.writeFileSync('leak.txt', 'x');`,
        workspaceRoots: [tmpDir],
        handlers
      })
      assert.equal(writeRes.success, false)
      assert.match(writeRes.error || '', /Read-only|ERR_ACCESS_DENIED|disabled|restricted|allow-fs-write/i)

      const openRes = await runCodeModeScript({
        script: `const fs = require('node:fs'); fs.openSync('x.txt', 'w');`,
        workspaceRoots: [tmpDir],
        handlers
      })
      assert.equal(openRes.success, false)
      assert.match(openRes.error || '', /Read-only|ERR_ACCESS_DENIED|disabled|restricted|allow-fs-write/i)

      const streamRes = await runCodeModeScript({
        script: `const fs = require('node:fs'); fs.createWriteStream('x.txt');`,
        workspaceRoots: [tmpDir],
        handlers
      })
      assert.equal(streamRes.success, false)
      assert.match(streamRes.error || '', /Read-only|ERR_ACCESS_DENIED|disabled|restricted|allow-fs-write/i)

      const promisesRes = await runCodeModeScript({
        script: `const fs = require('node:fs'); await fs.promises.writeFile('x.txt', 'a');`,
        workspaceRoots: [tmpDir],
        handlers
      })
      assert.equal(promisesRes.success, false)
      assert.match(promisesRes.error || '', /Read-only|ERR_ACCESS_DENIED|disabled|restricted|allow-fs-write/i)

      assert.equal(fs.existsSync(path.join(tmpDir, 'x.txt')), false)
      assert.equal(fs.existsSync(path.join(tmpDir, 'leak.txt')), false)

      const ac = new AbortController()
      setTimeout(() => ac.abort(), 100)
      const abortRes = await runCodeModeScript({
        script: `while (true) {}`,
        workspaceRoots: [tmpDir],
        handlers,
        timeoutMs: 10000,
        signal: ac.signal
      })
      assert.equal(abortRes.success, false)
      assert.match(abortRes.error || '', /Abort/i)
    })

    await asyncCheck('blocks dynamic import() of child_process/net and jails import("node:fs")', async () => {
      const cpImportRes = await runCodeModeScript({
        script: `const cp = await import('node:child_process'); return typeof cp.execSync;`,
        workspaceRoots: [tmpDir],
        handlers
      })
      assert.equal(cpImportRes.success, false, 'dynamic import("node:child_process") must be blocked')
      assert.match(cpImportRes.error || '', /child_process|ERR_ACCESS_DENIED|Blocked|denied/i)

      const netImportRes = await runCodeModeScript({
        script: `const net = await import('node:net'); return typeof net.connect;`,
        workspaceRoots: [tmpDir],
        handlers
      })
      assert.equal(netImportRes.success, false, 'dynamic import("node:net") must be blocked')
      assert.match(netImportRes.error || '', /net|ERR_ACCESS_DENIED|Blocked|denied/i)

      const outsideFile = path.join(os.tmpdir(), 'onecode-codemode-outside-probe.txt')
      fs.writeFileSync(outsideFile, 'OUTSIDE_SECRET', 'utf8')
      try {
        const fsEscapeRes = await runCodeModeScript({
          script: `const fsMod = await import('node:fs'); return fsMod.readFileSync(${JSON.stringify(outsideFile)}, 'utf8');`,
          workspaceRoots: [tmpDir],
          handlers
        })
        assert.equal(fsEscapeRes.success, false, 'dynamic import("node:fs") must not read outside workspaceRoots')
        assert.match(fsEscapeRes.error || '', /ERR_ACCESS_DENIED|outside|границ|Permission|denied/i)

        const fsPromisesEscapeRes = await runCodeModeScript({
          script: `const fsp = await import('node:fs/promises'); return await fsp.readFile(${JSON.stringify(outsideFile)}, 'utf8');`,
          workspaceRoots: [tmpDir],
          handlers
        })
        assert.equal(fsPromisesEscapeRes.success, false, 'dynamic import("node:fs/promises") must not read outside workspaceRoots')
        assert.match(fsPromisesEscapeRes.error || '', /ERR_ACCESS_DENIED|outside|границ|Permission|denied/i)
      } finally {
        try { fs.unlinkSync(outsideFile) } catch {}
      }
    })
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
  }

  console.log(`\nTotal: ${total}, Failed: ${failed}`)
  if (failed > 0) process.exit(1)
}

main()

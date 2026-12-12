'use strict';

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_MANIFEST = path.join(ROOT, 'tests', 'suite-manifest.json');

function parseArgs(argv) {
  const opts = {
    manifest: DEFAULT_MANIFEST,
    suite: 'test',
    concurrency: Number(process.env.ONECODE_TEST_CONCURRENCY || Math.min(4, Math.max(2, Math.floor(os.cpus().length / 2)))),
    uiConcurrency: Number(process.env.ONECODE_UI_TEST_CONCURRENCY || 2),
    timeout: process.env.ONECODE_TEST_TIMEOUT_MS ? Number(process.env.ONECODE_TEST_TIMEOUT_MS) : null,
    quiet: false
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--manifest' && argv[i + 1]) opts.manifest = path.resolve(argv[++i]);
    else if (arg === '--suite' && argv[i + 1]) opts.suite = argv[++i];
    else if (arg === '--concurrency' && argv[i + 1]) opts.concurrency = Math.max(1, Number(argv[++i]));
    else if (arg === '--ui-concurrency' && argv[i + 1]) opts.uiConcurrency = Math.max(1, Number(argv[++i]));
    else if (arg === '--timeout' && argv[i + 1]) opts.timeout = Math.max(50, Number(argv[++i]));
    else if (arg === '--quiet') opts.quiet = true;
  }
  return opts;
}

function killTree(child) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch { /* ignore */ }
  }
  try { child.kill('SIGKILL'); } catch { /* ignore */ }
}

function resolveTestPath(entry) {
  if (path.isAbsolute(entry)) return entry;
  if (entry.startsWith('tests/') || entry.startsWith('tests\\')) return path.join(ROOT, entry);
  return path.join(ROOT, 'tests', entry);
}

function runOneTest(entry, { timeoutMs, extraEnv }) {
  const fullPath = resolveTestPath(entry);
  const label = path.relative(ROOT, fullPath) || entry;
  const started = Date.now();
  return new Promise(resolve => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let timedOut = false;
    let settled = false;

    const child = spawn(process.execPath, [fullPath], {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    child.stdout.on('data', chunk => stdoutChunks.push(chunk));
    child.stderr.on('data', chunk => stderrChunks.push(chunk));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    const finish = (code, signal, spawnErr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Date.now() - started;
      const ok = !timedOut && !spawnErr && code === 0;
      resolve({
        entry,
        label,
        ok,
        code,
        signal,
        timedOut,
        spawnError: spawnErr ? spawnErr.message : null,
        durationMs,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8')
      });
    };

    child.once('error', err => finish(1, null, err));
    child.once('close', (code, signal) => finish(code, signal, null));
  });
}

async function runPool(items, concurrency, makeOptions, onDone) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);

  async function worker(slotId) {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      const entry = items[idx];
      const res = await runOneTest(entry, makeOptions(slotId, entry));
      results[idx] = res;
      if (onDone) onDone(res);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, (_, slotId) => worker(slotId)));
  return results;
}

function resolveSuite(manifest, suiteName) {
  const suites = manifest.suites || {};
  if (suiteName === 'fast' && !suites.fast) {
    const pretest = suites.pretest || {};
    const test = suites.test || {};
    const posttest = suites.posttest || {};
    return {
      parallel: [
        ...(pretest.parallel || []),
        ...(test.parallel || []),
        ...(posttest.parallel || [])
      ],
      uiParallel: [],
      sequential: ['run-smoke.cjs']
    };
  }
  const suite = suites[suiteName];
  if (!suite) {
    throw new Error(`Unknown suite "${suiteName}". Available: ${Object.keys(suites).join(', ')}, fast`);
  }
  return {
    parallel: suite.parallel || [],
    uiParallel: suite.uiParallel || [],
    sequential: suite.sequential || []
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(fs.readFileSync(opts.manifest, 'utf8'));
  const suite = resolveSuite(manifest, opts.suite);

  const total = suite.parallel.length + suite.uiParallel.length + suite.sequential.length;
  let completed = 0;
  const allResults = [];
  const slotLockFiles = new Set();
  const suiteStart = Date.now();

  const reportProgress = res => {
    completed++;
    const status = res.ok ? 'PASS' : (res.timedOut ? 'TIMEOUT' : 'FAIL');
    if (!opts.quiet || !res.ok) {
      console.log(`[${completed}/${total}] ${status} ${res.label} (${res.durationMs}ms)`);
    }
  };

  try {
    if (suite.parallel.length) {
      const timeoutMs = opts.timeout ?? 180000;
      const res = await runPool(
        suite.parallel,
        opts.concurrency,
        () => ({ timeoutMs, extraEnv: {} }),
        reportProgress
      );
      allResults.push(...res);
    }

    if (suite.uiParallel.length) {
      const timeoutMs = opts.timeout ?? 180000;
      const runTag = `${process.pid}-${Date.now()}`;
      const res = await runPool(
        suite.uiParallel,
        opts.uiConcurrency,
        slotId => {
          const lockFile = path.join(os.tmpdir(), `onlyone-window-ui-${runTag}-slot-${slotId}.lock`);
          slotLockFiles.add(lockFile);
          return { timeoutMs, extraEnv: { ONECODE_WINDOW_LOCK_FILE: lockFile } };
        },
        reportProgress
      );
      allResults.push(...res);
    }

    if (suite.sequential.length) {
      const timeoutMs = opts.timeout ?? 360000;
      const res = await runPool(
        suite.sequential,
        1,
        () => ({ timeoutMs, extraEnv: {} }),
        reportProgress
      );
      allResults.push(...res);
    }
  } finally {
    for (const lockFile of slotLockFiles) {
      try { fs.rmSync(lockFile, { force: true }); } catch { /* ignore */ }
    }
  }

  const failed = allResults.filter(r => !r.ok);
  const totalMs = Date.now() - suiteStart;

  if (failed.length) {
    console.error(`\n=== FAILED TESTS (${failed.length}/${total}) ===`);
    for (const f of failed) {
      const reason = f.timedOut
        ? `TIMEOUT after ${f.durationMs}ms`
        : (f.spawnError ? `SPAWN ERROR: ${f.spawnError}` : `exit code ${f.code}${f.signal ? ` (${f.signal})` : ''}`);
      console.error(`\n--- ${f.label} [${reason}] ---`);
      if (f.stdout.trim()) console.error(`[stdout]\n${f.stdout.trimEnd()}`);
      if (f.stderr.trim()) console.error(`[stderr]\n${f.stderr.trimEnd()}`);
    }
  }

  console.log(`\nSuite "${opts.suite}": ${total - failed.length}/${total} passed, ${failed.length} failed in ${(totalMs / 1000).toFixed(2)}s`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exitCode = 1;
});

// Регрессия параллельного раннера scripts/run-tests.cjs:
// пул воркеров, таймауты, буферизация вывода упавших тестов, ненулевой код выхода,
// фазы uiParallel/sequential с изолированными lock-файлами и целостность манифеста.
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RUNNER = path.join(ROOT, 'scripts', 'run-tests.cjs');
const MANIFEST = path.join(ROOT, 'tests', 'suite-manifest.json');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-runner-test-'));
const failures = [];

function check(name, fn) {
  try {
    fn();
    console.log('  ok  ' + name);
  } catch (err) {
    failures.push(`${name}: ${err.message}`);
    console.error('ПРОВАЛ ' + name + ' — ' + err.message);
  }
}

function writeFixture(relName, code) {
  const full = path.join(tmpDir, relName);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, code, 'utf8');
  return full;
}

function runRunner(args) {
  return spawnSync(process.execPath, [RUNNER, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000
  });
}

try {
  check('1. раннер scripts/run-tests.cjs и манифест tests/suite-manifest.json существуют', () => {
    assert.ok(fs.existsSync(RUNNER), 'нет scripts/run-tests.cjs');
    assert.ok(fs.existsSync(MANIFEST), 'нет tests/suite-manifest.json');
  });

  if (fs.existsSync(RUNNER)) {
    const readyA = path.join(tmpDir, 'a.ready');
    const readyB = path.join(tmpDir, 'b.ready');
    const rendezvousCode = (mine, other) => `
      const fs = require('fs');
      fs.writeFileSync(${JSON.stringify(mine)}, '1');
      const deadline = Date.now() + 8000;
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(other)})) {
          clearInterval(timer);
          process.exit(0);
        }
        if (Date.now() > deadline) {
          clearInterval(timer);
          console.error('peer did not start in parallel');
          process.exit(2);
        }
      }, 20);
    `;
    const passA = writeFixture('pass-a.cjs', rendezvousCode(readyA, readyB));
    const passB = writeFixture('pass-b.cjs', rendezvousCode(readyB, readyA));
    const passC = writeFixture('pass-c.cjs', 'console.log("ok-c");');
    const failOne = writeFixture('fail-one.cjs', 'console.log("stdout-marker-fail"); console.error("stderr-marker-fail"); process.exit(3);');
    const hangOne = writeFixture('hang-one.cjs', 'console.log("hang-started"); setInterval(() => {}, 1000);');
    const lockLog = path.join(tmpDir, 'locks.jsonl');
    const uiA = writeFixture('ui-a.cjs', `
      const fs = require('fs');
      fs.appendFileSync(${JSON.stringify(lockLog)}, JSON.stringify({ name: 'ui-a', lock: process.env.ONECODE_WINDOW_LOCK_FILE || '' }) + '\\n');
      setTimeout(() => {}, 120);
    `);
    const uiB = writeFixture('ui-b.cjs', `
      const fs = require('fs');
      fs.appendFileSync(${JSON.stringify(lockLog)}, JSON.stringify({ name: 'ui-b', lock: process.env.ONECODE_WINDOW_LOCK_FILE || '' }) + '\\n');
      setTimeout(() => {}, 120);
    `);
    const seqLog = path.join(tmpDir, 'seq.jsonl');
    const seqA = writeFixture('seq-a.cjs', `
      const fs = require('fs');
      fs.appendFileSync(${JSON.stringify(seqLog)}, 'start-a\\n');
      setTimeout(() => { fs.appendFileSync(${JSON.stringify(seqLog)}, 'end-a\\n'); }, 80);
    `);
    const seqB = writeFixture('seq-b.cjs', `
      const fs = require('fs');
      fs.appendFileSync(${JSON.stringify(seqLog)}, 'start-b\\n');
      setTimeout(() => { fs.appendFileSync(${JSON.stringify(seqLog)}, 'end-b\\n'); }, 80);
    `);

    const manifestPath = path.join(tmpDir, 'manifest.json');
    fs.writeFileSync(manifestPath, JSON.stringify({
      suites: {
        pass: { parallel: [passA, passB, passC] },
        fail: { parallel: [passA, failOne, passB] },
        timeout: { parallel: [passA, hangOne] },
        phases: { uiParallel: [uiA, uiB], sequential: [seqA, seqB] }
      }
    }, null, 2));

    check('2. параллельный прогон успешных тестов возвращает код 0 и запускает воркеры одновременно', () => {
      const res = runRunner(['--manifest', manifestPath, '--suite', 'pass', '--concurrency', '3', '--timeout', '10000']);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assert.ok(fs.existsSync(readyA) && fs.existsSync(readyB), 'оба параллельных воркера должны были стартовать');
    });

    check('3. падение одного теста даёт ненулевой код выхода и выводит буферизованный лог упавшего звена', () => {
      const res = runRunner(['--manifest', manifestPath, '--suite', 'fail', '--concurrency', '3', '--timeout', '5000']);
      assert.notEqual(res.status, 0, 'ожидался ненулевой код выхода при падении теста');
      const combined = res.stdout + '\n' + res.stderr;
      assert.ok(combined.includes('fail-one.cjs'), 'в выводе должно быть имя упавшего теста');
      assert.ok(combined.includes('stdout-marker-fail'), 'в выводе должен быть stdout упавшего теста');
      assert.ok(combined.includes('stderr-marker-fail'), 'в выводе должен быть stderr упавшего теста');
    });

    check('4. зависший тест убивается по таймауту и даёт ненулевой код выхода', () => {
      const res = runRunner(['--manifest', manifestPath, '--suite', 'timeout', '--concurrency', '2', '--timeout', '350']);
      assert.notEqual(res.status, 0, 'ожидался ненулевой код выхода при таймауте');
      const combined = res.stdout + '\n' + res.stderr;
      assert.ok(combined.includes('hang-one.cjs'), 'в выводе должно быть имя зависшего теста');
      assert.ok(/timeout/i.test(combined), 'в выводе должна быть пометка о таймауте');
    });

    check('5. uiParallel выдаёт изолированные ONECODE_WINDOW_LOCK_FILE, а sequential идёт строго по одному', () => {
      const res = runRunner(['--manifest', manifestPath, '--suite', 'phases', '--ui-concurrency', '2', '--timeout', '5000']);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const locks = fs.readFileSync(lockLog, 'utf8').trim().split(/\r?\n/).map(l => JSON.parse(l));
      assert.equal(locks.length, 2);
      assert.ok(locks[0].lock && locks[1].lock, 'ONECODE_WINDOW_LOCK_FILE должен быть задан для uiParallel');
      assert.notEqual(locks[0].lock, locks[1].lock, 'слоты uiParallel должны иметь разные lock-файлы');
      const seqLines = fs.readFileSync(seqLog, 'utf8').trim().split(/\r?\n/);
      assert.deepEqual(seqLines, ['start-a', 'end-a', 'start-b', 'end-b'], 'sequential должен выполняться строго по одному');
    });
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(JSON.stringify({ ok: failures.length === 0, failed: failures.length }));
process.exit(failures.length ? 1 : 0);

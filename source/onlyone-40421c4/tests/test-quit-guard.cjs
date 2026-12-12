// Выход при незаписанной истории. Проверяется настоящий quit-guard, а не
// пересказ: событие Electron здесь — объект с preventDefault.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { create } = require('../src/main/quit-guard');

const failures = [];
function test(name, fn) { try { fn(); console.log('ok', name) } catch (e) { failures.push(name + ': ' + e.message); console.error('FAIL', name, e.message) } }
const event = () => ({ prevented: 0, preventDefault() { this.prevented++ } });

test('несохранённое не уходит молча: закрытие отменено, человек спрошен', () => {
  const ev = event();
  let asked = null, quits = 0;
  const guard = create({
    save: () => { throw new Error('диск занят') },
    ask: error => { asked = error.message; return 'retry' },
    quit: () => { quits++ }
  });
  guard(ev);
  assert.equal(asked, 'диск занят');
  assert.equal(ev.prevented, 1);
  assert.equal(quits, 1, 'выход перезапущен после ответа');
});

test('согласие выйти без сохранения задаётся один раз', () => {
  const first = event(), second = event();
  let asks = 0, saves = 0;
  const guard = create({
    save: () => { saves++; throw new Error('нет места') },
    ask: () => { asks++; return 'force' },
    quit: () => {}
  });
  guard(first);
  guard(second);
  assert.equal(saves, 1);
  assert.equal(asks, 1, 'второй проход не дергает человека');
  assert.equal(second.prevented, 0, 'согласившись, выходит');
});

test('после «попробовать ещё раз» сохранение повторяется', () => {
  const first = event(), second = event();
  let attempt = 0, saved = 0, quits = 0;
  const guard = create({
    save: () => { attempt++; if (attempt === 1) throw new Error('занято'); saved++ },
    ask: () => 'retry',
    quit: () => { quits++ }
  });
  guard(first);
  guard(second);
  assert.equal(saved, 1);
  assert.equal(second.prevented, 0);
  assert.equal(quits, 1);
});

test('обычный выход не показывает окно', () => {
  const ev = event();
  let asks = 0, quits = 0;
  const guard = create({ save: () => {}, ask: () => { asks++; return true }, quit: () => { quits++ } });
  guard(ev);
  assert.equal(asks, 0);
  assert.equal(quits, 0);
  assert.equal(ev.prevented, 0);
});

test('Esc/cancel keeps the window open and does not request another quit', () => {
  const first = event(), second = event();
  let tries = 0, quits = 0;
  const guard = create({
    save: () => { if (++tries === 1) throw Error('disk full'); },
    ask: () => 'cancel',
    quit: () => { quits++; }
  });
  assert.equal(guard(first), false);
  assert.equal(first.prevented, 1);
  assert.equal(quits, 0);
  assert.equal(guard(second), true, 'a later normal quit retries the save');
  assert.equal(second.prevented, 0);
});

test('an unrecognised response fails safe instead of forcing or retrying', () => {
  const ev = event();
  const guard = create({
    save: () => { throw Error('disk full'); },
    ask: () => undefined,
    quit: () => { assert.fail('must not quit'); }
  });
  assert.equal(guard(ev), false);
  assert.equal(ev.prevented, 1);
});

test('desktop saves before closing its last window or tearing down work', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/main/main.js'), 'utf8');
  const modal = source.slice(source.indexOf('const guardQuitOnSaveFailure'), source.indexOf("app.on('before-quit'"));
  assert.match(modal, /\['retry', 'cancel', 'force'\]/);
  assert.match(modal, /cancelId: 1/);
  assert.match(source, /mainWindow\.on\('close', event => \{[^}]*guardQuitOnSaveFailure\(event\)/);
  const teardown = source.slice(source.indexOf("app.on('before-quit'"));
  const guardBefore = teardown.indexOf('if (!guardQuitOnSaveFailure(event)) return');
  assert.ok(guardBefore >= 0 && guardBefore < teardown.indexOf('scheduleIpc.stop()'));
  assert.ok(guardBefore < teardown.indexOf('killAllActiveProcesses'));
});

if (failures.length) { console.error(failures.join('\n')); process.exitCode = 1 }

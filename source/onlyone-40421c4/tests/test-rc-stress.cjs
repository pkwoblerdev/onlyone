'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { create, digestOf } = require('../src/main/bulk-store.js');

const key = 'conversations';
const defaults = { encode: json => ({ data: json }), decode: envelope => JSON.parse(envelope.data), shardKeys: [key] };
const newStore = dir => create({ ...defaults, dir });
const reopen = dir => newStore(dir).get(key, []);
const submit = (store, chats) => store.set(key, chats, chats.map(digestOf));

function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'onlyone-rc-stress-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), parent);
    assert.ok(path.basename(dir).startsWith('onlyone-rc-stress-'));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  return dir;
}

function history(revision, length) {
  return Array.from({ length }, (_, i) => ({
    id: 'chat-' + ((i + revision) % (length + 7)),
    updatedAt: revision * 1000 + i,
    messages: [{ role: 'user', content: ('revision:' + revision + ', chat:' + i + ', 📝\n').repeat(36) }]
  }));
}

test('overlapping revisions and explicit shutdown never write a stale history', async t => {
  const dir = fixture(t);
  let store = newStore(dir);
  let counter = 0;
  let latest;
  for (let wave = 0; wave < 10; wave++) {
    const flushes = [];
    for (let i = 0; i < 10; i++) {
      latest = history(++counter, 32 + (counter * 29 % 53));
      submit(store, latest);
      flushes.push(store.flush());
      if ((i + wave) % 3 === 0) await nextTurn();
    }
    if (wave % 2 === 0) store.flushSync();
    await Promise.all(flushes);
    assert.equal(store.pending(), 0);
    store = newStore(dir);
    assert.deepEqual(store.get(key, []), latest, 'wrong durable revision at wave ' + wave);
    assert.ok(!fs.readdirSync(path.join(dir, key)).some(name => name === '_commit.v2' || name.endsWith('.stage')));
  }
  assert.equal(counter, 100);
});

function ioFailure() {
  return Object.assign(new Error('synthetic disk unavailable'), { code: 'EIO' });
}

test('failure writing the commit marker leaves the previous history intact', async t => {
  const dir = fixture(t);
  const marker = path.join(dir, key, '_commit.v2');
  const store = newStore(dir);
  const before = history(1, 21), after = history(2, 34);
  submit(store, before);
  await store.flush();

  let hits = 0;
  const renameSync = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (to === marker) { hits++; throw ioFailure(); }
    return renameSync.apply(this, arguments);
  };
  try {
    submit(store, after);
    await assert.rejects(store.flush(), AggregateError);
  } finally { fs.renameSync = renameSync; }
  assert.equal(hits, 1, 'fault must be exercised');
  assert.equal(store.pending(), 1);
  assert.deepEqual(reopen(dir), before);
  await store.flush();
  assert.deepEqual(reopen(dir), after);
});

test('failure deleting a retired shard after index write is recoverable on reopen', async t => {
  const dir = fixture(t);
  const store = newStore(dir);
  submit(store, [{ id: 'stay', value: 'old' }, { id: 'retired' }]);
  store.flushSync();
  const after = [{ id: 'stay', value: 'new' }];
  const folder = path.join(dir, key);
  const marker = path.join(folder, '_commit.v2');
  const { createHash } = require('node:crypto');
  const file = path.join(folder, createHash('sha256').update('retired').digest('hex') + '.json');

  let hits = 0;
  const unlinkSync = fs.unlinkSync;
  fs.unlinkSync = function (target) {
    if (target === file) { hits++; throw ioFailure(); }
    return unlinkSync.apply(this, arguments);
  };
  try {
    submit(store, after);
    assert.throws(() => store.flushSync(), AggregateError);
  } finally { fs.unlinkSync = unlinkSync; }
  assert.equal(hits, 1, 'fault must be exercised');
  assert.ok(fs.existsSync(marker), 'an interrupted commit must retain its redo marker');
  assert.deepEqual(reopen(dir), after);
  assert.deepEqual(reopen(dir), after, 'recovery must be idempotent');
  assert.ok(!fs.existsSync(marker));
  assert.ok(!fs.existsSync(file));
});


const { createTaskState } = require('../src/main/task-state.cjs');
const { createCheckpointStore } = require('../src/main/run-checkpoints.js');
const { createExecutionToolPolicy, scopedCodeMode } = require('../src/main/agent-tool-policy.cjs');

function assertCriterion(task, spec) {
  assert.ok(task.require(spec));
  assert.equal(task.move(spec.id, 'in_progress').ok, true);
  assert.equal(task.move(spec.id, 'verifying').ok, true);
}

test('an explicit acceptance check covers only its named criterion, not its sibling', () => {
  const task = createTaskState();
  const copy = { id: 'report-copy', expected: 'Report opens', criterion: 'summary renders in the editor' };
  const labels = { id: 'report-labels', expected: 'Labels retained', criterion: 'all 3 input labels remain rendered' };
  assertCriterion(task, copy);
  assertCriterion(task, labels);
  task.addEvidence({ source: 'observation', verdict: 'pass', coverage: 'Reporter says everything looks good' });
  assert.equal(task.get(copy.id).state, 'verifying', 'an unbound positive result cannot cover an explicit criterion');
  assert.equal(task.get(labels.id).state, 'verifying');
  const old = task.addEvidence({ source: 'observation', verdict: 'pass', coverage: 'Editor has shown summary',
    requirementIds: [copy.id] });
  assert.equal(task.get(copy.id).state, 'confirmed');
  assert.equal(task.get(copy.id).confirmedBy, old.id);
  assert.equal(task.get(labels.id).state, 'verifying');
  assert.equal(task.complete(), false);
  task.addEvidence({ source: 'observation', verdict: 'pass', coverage: '3 input labels shown', requirementIds: [labels.id] });
  assert.equal(task.complete(), true);
  task.bumpInput('workspace', 'later edit');
  assert.equal(task.get(copy.id).state, 'stale');
  assert.equal(task.get(labels.id).state, 'stale');
  assert.equal(task.complete(), false);
});

test('two supported Code Mode workers can complete legitimate reads/writes concurrently', async t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'intake.txt'), 'Fixture input');
  const lead = createExecutionToolPolicy({ permission: 'acceptEdits', assignedFiles: ['out.txt'] });
  const reader = createExecutionToolPolicy({ permission: 'plan', assignedFiles: ['intake.txt'] });
  lead.setTools(['code_mode_exec', 'write_file']);
  reader.setTools(['code_mode_exec', 'read_file']);
  const inFlight = [];
  const handlersFor = scope => scopedCodeMode(scope, {
    assignmentFileCheck: (_, args, assignment) => ({ ok: assignment.assignedFiles.includes(args.path) }),
    async invoke(tool, args) {
      inFlight.push(tool);
      await nextTurn();
      if (tool === 'read_file') return fs.readFileSync(path.join(dir, args.path), 'utf8');
      fs.writeFileSync(path.join(dir, args.path), args.content);
      return 'written';
    }
  });
  const writing = handlersFor(lead);
  const reading = handlersFor(reader);
  assert.equal(writing.ok, true);
  assert.equal(reading.ok, true);
  assert.equal(reading.readOnly, true);
  const p = writing.handlers.write_file({ path: 'out.txt', content: 'Fixture summary' });
  const q = reading.handlers.read_file({ path: 'intake.txt' });
  assert.deepEqual(inFlight, ['write_file', 'read_file'], 'both independent workers were admitted before either finished');
  assert.deepEqual(await Promise.all([p, q]), ['written', 'Fixture input']);
  assert.equal(fs.readFileSync(path.join(dir, 'out.txt'), 'utf8'), 'Fixture summary');
  lead.close();
  reader.close();
});

test('a late successful check must not accept a workspace edited while the check was pending', () => {
  const task = createTaskState();
  const id = 'report-current';
  assertCriterion(task, { id, expected: 'Summary verified', criterion: 'all rows match current input' });
  const before = task.beginAction({ tool: 'run_command', target: 'npm test', verification: true });
  const olderFailure = task.beginAction({ tool: 'run_command', target: 'npm test', verification: true });
  const edit = task.beginAction({ tool: 'edit_file', target: 'report.txt', agentIndex: 1 });
  task.endAction(edit.id, 'done');
  task.bumpInput('workspace', 'other legitimate worker changed report');
  task.endAction(before.id, 'done');
  task.addEvidence({ source: 'command', verdict: 'pass', actionId: before.id,
    coverage: 'initial snapshot was correct', requirementIds: [id] });
  assert.notEqual(task.get(id).state, 'confirmed', 'late green result does not prove the revised report');
  assert.equal(task.complete(), false);
  const after = task.beginAction({ tool: 'run_command', target: 'npm test', verification: true });
  task.endAction(after.id, 'done');
  task.addEvidence({ source: 'command', verdict: 'pass', actionId: after.id,
    coverage: 'new snapshot rechecked', requirementIds: [id] });
  assert.equal(task.get(id).state, 'confirmed');
  task.endAction(olderFailure.id, 'failed');
  task.addEvidence({ source: 'command', verdict: 'fail', actionId: olderFailure.id,
    coverage: 'older failed snapshot arrived late', requirementIds: [id] });
  assert.equal(task.get(id).state, 'confirmed', 'late failure of the old revision must not revoke fresh success');
  assert.equal(task.complete(), true);
});

test('a pending verification holds finalization without a model plan and interruption remains unknown', t => {
  const dir = fixture(t);
  const store = createCheckpointStore({ dir });
  const run = store.start({ runId: '23b03e11-e63b-46a9-9543-ba52a875fd26', ask: 'Check the fixture report' });
  const check = run.begin('run_command', { command: 'npm test' });
  assert.equal(check.durable, true);
  assert.equal(run.task().complete(), false, 'pending check may not finalize without a plan');

  const [interrupted] = createCheckpointStore({ dir }).interrupted();
  assert.ok(interrupted?.unknown.some(action => action.tool === 'run_command' && action.target === 'npm test'));
  const continued = store.start({ runId: 'd48fcb67-7a73-4243-9eb3-615b38b63a4f', ask: 'Continue the fixture report',
    carried: interrupted.unknown, carriedTask: interrupted.task });
  assert.equal(continued.task().complete(), false, 'unknown outcome cannot finalize either');
  assert.equal(continued.admit('run_command', { command: 'npm test' }).allowed, false, 'first blind repeat must be held');
  continued.close();

  check.end('done', { exitCode: 0 });
  assert.equal(run.task().complete(), null, 'known exit clears the blocker; it does not invent a plan');
  run.close();
});

test('interrupted local file work is reconciled with an ordinary successful read before any retry', t => {
  const dir = fixture(t);
  const store = createCheckpointStore({ dir,
    protect: value => Buffer.from(value).toString('base64'),
    unprotect: value => Buffer.from(value, 'base64').toString('utf8') });
  const first = store.start({ runId: '54b552da-8859-4c44-9901-f1493f28046d', ask: 'Write the fixture summary' });
  const args = { path: 'summary.txt', content: 'correct summary' };
  assert.ok(first.begin('write_file', args, 1).durable);
  fs.writeFileSync(path.join(dir, args.path), 'correct summary');
  const [lost] = createCheckpointStore({ dir }).interrupted();
  const next = store.start({ runId: '0d461019-dece-4a56-a655-9d574e619981', ask: 'Resume only if needed',
    carried: lost.unknown, carriedTask: lost.task });
  assert.equal(next.admit('write_file', args, 1).allowed, false);
  const content = fs.readFileSync(path.join(dir, args.path), 'utf8');
  assert.equal(content, 'correct summary');
  const read = { path: args.path };
  assert.equal(next.observe(read, 1), 0, 'a filename alone is not proof');
  assert.equal(next.observe(read, 1, { tool: 'read_file',
    result: { success: true, path: args.path, content, startLine: 1, endLine: 1, totalLines: 1, truncated: false }
  }), 1, 'same owner and same file contents reconcile the receipt');
  assert.equal(next.task().remainder(1).unknownActions.length, 0);
  assert.equal(next.task().snapshot().actions.length, 1, 'no second write was needed');
  assert.equal(fs.readFileSync(path.join(dir, args.path), 'utf8'), 'correct summary');
  assert.equal(next.close(), null, 'the reconciled receipt must not resurface');
  first.close();
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { create } = require('../src/main/bulk-store');
const encode = x => ({data:x});
const decode = x => JSON.parse(x.data);
const dir = () => fs.mkdtempSync(path.join(os.tmpdir(),'onlyone-durability-'));
async function main() {
  const failures=[];
  async function test(name, fn) {try {await fn();console.log('ok',name)} catch(e){failures.push(name+': '+e.message);console.error('FAIL',name,e.message)}}
  await test('unreadable legacy data is not migrated as an empty array', async()=>{
    let dropped=false,written=false;
    const store=create({dir:dir(),encode,decode,legacy:{has:()=>true,read:(_,fallback)=>fallback,drop:()=>{dropped=true},write:()=>{written=true}}});
    assert.deepEqual(store.get('conversations',[]),[]);
    assert.equal(dropped,false);
    assert.equal(store.integrity().recovery.conversations, 'legacy-unreadable');
    assert.throws(()=>store.set('conversations',[]),/заблокирована/);
    assert.equal(written,false);
  });
  await test('quit persists an in-flight save, not just queued saves',async()=>{
    const folder=dir(),store=create({dir:folder,encode,decode});
    store.set('conversations',['new']);
    const writing=store.flush();
    store.flushSync();
    assert.deepEqual(create({dir:folder,encode,decode}).get('conversations',[]),['new']);
    await writing;
  });
  await test('failure of first file does not discard remaining dirty keys',async()=>{
    const folder=dir(),store=create({dir:folder,encode:x=>{if(x==='["fail"]')throw Error('disk unavailable');return encode(x)},decode});
    store.set('conversations',['fail']);store.set('designs',['keep']);
    await assert.rejects(store.flush());
    assert(store.pending()>=1);
    store.set('conversations',['fixed']);await store.flush();
    assert.deepEqual(create({dir:folder,encode,decode}).get('designs',[]),['keep']);
  });
  await test('late async completion cannot overwrite quit snapshot',async()=>{
    const folder=dir(),store=create({dir:folder,encode,decode});
    const original=fs.promises.writeFile;
    let resume,started;
    const paused=new Promise(resolve=>{started=resolve});
    fs.promises.writeFile=async (...args)=>{await original(...args);started();await new Promise(resolve=>{resume=resolve})};
    try{
      store.set('conversations',['old']);const pending=store.flush();await paused;
      store.set('conversations',['latest']);store.flushSync();resume();await pending;
      assert.deepEqual(create({dir:folder,encode,decode}).get('conversations',[]),['latest']);
    }finally{fs.promises.writeFile=original;resume?.()}
  });
  await test('unreadable data file that cannot be moved aside blocks writes',async()=>{
    const folder=dir(),file=path.join(folder,'conversations.json');
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(file,'{не json');
    const original=fs.renameSync;
    fs.renameSync=()=>{throw Error('файл занят другой программой')};
    try{
      const store=create({dir:folder,encode,decode});
      assert.deepEqual(store.get('conversations',[['старое']]),[['старое']]);
      assert.throws(()=>store.set('conversations',['новое']),/заблокирована/);
      assert.equal(fs.readFileSync(file,'utf8'),'{не json','нечитаемый файл перезаписан');
    }finally{fs.renameSync=original}
  });
  await test('moved-aside corrupt file keeps its bytes and allows a new save',async()=>{
    const folder=dir(),file=path.join(folder,'designs.json');
    fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(file,'{сломано');
    const store=create({dir:folder,encode,decode});
    assert.deepEqual(store.get('designs',[]),[]);
    store.set('designs',['заново']);
    await store.flush();
    const aside=fs.readdirSync(folder).find(name=>name.includes('.corrupt-'));
    assert(aside,'испорченный файл не убран в сторону');
    assert.equal(fs.readFileSync(path.join(folder,aside),'utf8'),'{сломано','убранный файл изменён');
    assert.deepEqual(create({dir:folder,encode,decode}).get('designs',[]),['заново']);
  });
  const historyKey = 'conversations';
  const openHistory = folder => create({dir: folder, encode, decode, shardKeys: [historyKey]});
  const readHistory = folder => openHistory(folder).get(historyKey, []);
  const {digestOf} = require('../src/main/bulk-store');
  const save = (store, list) => store.set(historyKey, list, list.map(digestOf));
  const setup = async fn => {
    const folder = dir();
    try { await fn(folder); }
    finally {
      if (path.dirname(folder) !== os.tmpdir() || !path.basename(folder).startsWith('onlyone-durability-')) {
        throw Error('unexpected fixture directory');
      }
      fs.rmSync(folder, {recursive: true, force: true});
    }
  };
  // Fail exactly the final pointer, never the temporary payload: retry/reopen
  // must not treat a partially installed history as a committed generation.
  const failIndexOnce = async (folder, action) => {
    const index = path.join(folder, historyKey, 'index.json');
    const real = fs.renameSync;
    let failed = false;
    fs.renameSync = function (from, to) {
      if (!failed && to === index) { failed = true; throw Error('injected index failure'); }
      return real.apply(this, arguments);
    };
    try { await action(); assert(failed, 'index failure was not exercised'); }
    finally { fs.renameSync = real; }
  };
  // Real v2 files and real restarts. The old settings store is a synthetic
  // in-memory adapter; it must never be treated as a more recent commit.
  const abc = ['A', 'B', 'C'].map((id, i) => ({id, updatedAt: 30 - i, messages: [{content: id}]}));
  const ab = abc.slice(0, 2);
  const bytes = file => require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const bodyFile = (folder, id) => path.join(folder, historyKey,
    require('node:crypto').createHash('sha256').update(id).digest('hex') + '.json');
  const withLegacy = (folder, source, extras = {}) => create({
    dir: folder, encode, decode, shardKeys: [historyKey],
    legacy: {has: () => true, read: () => structuredClone(source),
      drop: () => { throw Error('unexpected legacy removal'); }, ...extras}
  });
  const seed = (folder, list = abc) => {
    const store = openHistory(folder);
    save(store, list);
    store.flushSync();
  };
  const recover = (store, expected) => {
    assert.deepEqual(store.get(historyKey, []), expected);
    const status = store.integrity();
    assert(status.blocked.includes(historyKey), 'unsafe save must be blocked');
    assert(status.unreadable.includes(historyKey), 'missing status');
    assert(status.recovery?.[historyKey], 'no actionable recovery status');
    assert.throws(() => store.set(historyKey, []), /заблокирована/);
    assert.equal(store.pending(), 0);
  };
  for (const damage of ['missing', 'corrupt']) {
    await test('stale settings AB cannot erase readable ABC shards: ' + damage + ' index', () => setup(folder => {
      seed(folder);
      const dir = path.join(folder, historyKey), index = path.join(dir, 'index.json');
      const unknown = path.join(dir, 'external.json');
      fs.writeFileSync(unknown, 'unrelated bytes');
      const hashes = [...abc.map(c => bodyFile(folder, c.id)), unknown].map(f => [f, bytes(f)]);
      if (damage === 'missing') fs.renameSync(index, path.join(folder, 'held-index'));
      else fs.writeFileSync(index, '{bad');
      let drops = 0;
      for (let i = 0; i < 2; i++) {
        const store = withLegacy(folder, ab, {drop: () => { drops++; }});
        assert.deepEqual(store.get(historyKey, []), abc);
        for (const [file, hash] of hashes) assert.equal(bytes(file), hash);
      }
      assert.equal(drops, 0);
    }));
  }
  await test('an old v1 file cannot overwrite a committed v2 index or recoverable v2 shards', () => setup(folder => {
    seed(folder);
    const v1 = path.join(folder, historyKey + '.json');
    fs.writeFileSync(v1, JSON.stringify(encode(JSON.stringify(ab))));
    const hash = bytes(v1);
    assert.deepEqual(readHistory(folder), abc);
    fs.renameSync(path.join(folder, historyKey, 'index.json'), path.join(folder, 'held-index'));
    assert.deepEqual(readHistory(folder), abc);
    assert.deepEqual(readHistory(folder), abc);
    assert.equal(bytes(v1), hash);
  }));
  await test('a valid empty v2 commit never resurrects old AB', () => setup(folder => {
    seed(folder, []);
    assert.deepEqual(withLegacy(folder, ab).get(historyKey, ['fallback']), []);
    assert.deepEqual(withLegacy(folder, ab).get(historyKey, ['fallback']), []);
  }));
  await test('partial old migration or later deletion: no guessing, no automatic overwrite', () => setup(folder => {
    seed(folder, [abc[0]]);
    fs.renameSync(path.join(folder, historyKey, 'index.json'), path.join(folder, 'held-index'));
    const hash = bytes(bodyFile(folder, 'A'));
    for (let i = 0; i < 2; i++) recover(withLegacy(folder, ab), ab);
    assert.equal(bytes(bodyFile(folder, 'A')), hash);
  }));
  await test('conflicting edits without an index are shown read-only, not silently replaced', () => setup(folder => {
    const changed = structuredClone(abc);
    changed[0].messages.push({content: 'later'});
    seed(folder, changed);
    fs.renameSync(path.join(folder, historyKey, 'index.json'), path.join(folder, 'held-index'));
    for (let i = 0; i < 2; i++) recover(withLegacy(folder, ab), changed);
  }));
  for (const failure of ['missing', 'malformed', 'foreign-id', 'unreadable', 'locked']) {
    await test('incomplete history retains index and blocks implicit rewrite: ' + failure, () => setup(folder => {
      seed(folder);
      const index = path.join(folder, historyKey, 'index.json'), hash = bytes(index), file = bodyFile(folder, 'B');
      const source = bytes(file), unaffected = [bodyFile(folder, 'A'), bodyFile(folder, 'C')].map(f => [f, bytes(f)]);
      if (failure === 'missing') fs.renameSync(file, path.join(folder, 'held-B'));
      if (failure === 'malformed') fs.writeFileSync(file, '{bad JSON');
      if (failure === 'foreign-id') fs.writeFileSync(file, JSON.stringify(encode(JSON.stringify({id: 'not-B'}))));
      if (failure === 'unreadable') fs.writeFileSync(file, JSON.stringify({data: 'invalid protected body'}));
      const original = fs.readFileSync;
      try {
        if (failure === 'locked') fs.readFileSync = function (f, ...args) {
          if (f === file) throw Object.assign(Error('fixture busy'), {code: 'EBUSY'});
          return original.call(this, f, ...args);
        };
        for (let i = 0; i < 2; i++) {
          const store = withLegacy(folder, ab);
          recover(store, [abc[0], abc[2]]);
          assert.equal(bytes(index), hash);
          for (const [path, before] of unaffected) assert.equal(bytes(path), before);
        }
      } finally { fs.readFileSync = original; }
      if (failure === 'locked') {
        assert.equal(bytes(file), source);
        assert.deepEqual(readHistory(folder), abc);
      }
    }));
  }
  for (const boundary of ['before-journal', 'after-journal', 'after-body', 'after-index']) {
    await test('abrupt interruption with old AB and no index: ' + boundary, () => setup(folder => {
      seed(folder, ab);
      const index = path.join(folder, historyKey, 'index.json');
      const child = require('node:child_process').spawnSync(process.execPath, ['-e', [
        "const fs = require('node:fs'), path = require('node:path')",
        "const [moduleFile, folder, boundary, text] = process.argv.slice(1)",
        "const store = require(moduleFile).create({dir: folder, encode: data => ({data}), decode: e => JSON.parse(e.data), shardKeys: ['conversations']})",
        "store.get('conversations', [])",
        "const original = fs.renameSync, index = path.join(folder, 'conversations', 'index.json'), marker = path.join(folder, 'conversations', '_commit.v2')",
        "fs.renameSync = function (from, to) { if ((to === marker && boundary === 'before-journal') || (to === index && boundary === 'after-body')) process.exit(77); const out = original.apply(this, arguments); if ((to === marker && boundary === 'after-journal') || (to === index && boundary === 'after-index')) process.exit(77); return out }",
        "store.set('conversations', JSON.parse(text))",
        "store.flushSync()"
      ].join(';'), require.resolve('../src/main/bulk-store.js'), folder, boundary, JSON.stringify(abc)],
      {encoding: 'utf8', windowsHide: true, timeout: 10000});
      assert.equal(child.status, 77, child.error?.message || child.stderr);
      // A stage installed as the index is itself the last copy of the committed
      // pointer; do not simulate its later removal in the after-index scenario.
      if (boundary !== 'after-index') fs.renameSync(index, path.join(folder, 'held-index'));
      for (let i = 0; i < 2; i++) {
        const store = withLegacy(folder, ab, {drop: () => {}});
        assert.deepEqual(store.get(historyKey, []), boundary === 'before-journal' ? ab : abc);
      }
    }));
  }
  await test('backup refusal precedes all migration writes and cannot destroy the source', () => setup(folder => {
    for (const backup of [() => ({ok: false}), () => ({ok: true, skipped: true}), () => { throw Error('disk full'); }]) {
      let dropped = false, writes = 0;
      const store = withLegacy(folder, ab, {backup, drop: () => { dropped = true; }, write: () => { writes++; }});
      recover(store, ab);
      assert.equal(dropped, false);
      assert.equal(writes, 0);
      assert.equal(fs.existsSync(path.join(folder, historyKey)), false);
    }
  }));
  await test('a failed source cleanup cannot remove a verified new history', () => setup(folder => {
    const store = withLegacy(folder, ab);
    assert.deepEqual(store.get(historyKey, []), ab);
    assert.deepEqual(readHistory(folder), ab);
    assert.deepEqual(withLegacy(folder, ab).get(historyKey, []), ab);
  }));
  for (const boundary of ['before-publish', 'after-publish', 'after-archive']) {
    await test('v1 migration interruption retains the original bytes and reopens twice: ' + boundary, () => setup(folder => {
      const file = path.join(folder, historyKey + '.json');
      fs.writeFileSync(file, JSON.stringify(encode(JSON.stringify(abc))));
      const hash = bytes(file);
      const child = require('node:child_process').spawnSync(process.execPath, ['-e', [
        "const fs = require('node:fs'), path = require('node:path')",
        "const [moduleFile, folder, boundary] = process.argv.slice(1)",
        "const store = require(moduleFile).create({dir: folder, encode: data => ({data}), decode: e => JSON.parse(e.data), shardKeys: ['conversations']})",
        "const original = fs.renameSync, live = path.join(folder, 'conversations')",
        "fs.renameSync = function (from, to) { if (to === live && boundary === 'before-publish') process.exit(77); const out = original.apply(this, arguments); if ((to === live && boundary === 'after-publish') || (from === live + '.json' && boundary === 'after-archive')) process.exit(77); return out }",
        "store.get('conversations', [])"
      ].join(';'), require.resolve('../src/main/bulk-store.js'), folder, boundary],
      {encoding: 'utf8', windowsHide: true, timeout: 10000});
      assert.equal(child.status, 77, child.error?.message || child.stderr);
      for (let i = 0; i < 2; i++) assert.deepEqual(readHistory(folder), abc);
      const retained = fs.readdirSync(folder).find(name => /^conversations\.json(?:\.migrated-.+)?$/.test(name));
      assert(retained);
      assert.equal(bytes(path.join(folder, retained)), hash);
      const copy = fs.readdirSync(folder).find(name => name.startsWith('backup-pre-update-'));
      assert.equal(bytes(path.join(folder, copy, historyKey + '.json')), hash);
    }));
  }
  await test('journal with damaged last stage cannot replace earlier live bodies', () => setup(folder => {
    seed(folder, ab);
    const file = bodyFile(folder, 'A'), hash = bytes(file), index = path.join(folder, historyKey, 'index.json');
    const before = bytes(index), store = openHistory(folder);
    const next = structuredClone(abc);
    next[0].updatedAt++;
    store.set(historyKey, next);
    const rename = fs.renameSync;
    try {
      fs.renameSync = function (from, to) {
        if (to === file) throw Error('interrupted at first body');
        return rename.apply(this, arguments);
      };
      assert.throws(() => store.flushSync());
    } finally { fs.renameSync = rename; }
    const root = path.dirname(index), stage = fs.readdirSync(root).find(name => /^index\.json\..*\.stage$/.test(name));
    fs.writeFileSync(path.join(root, stage), 'damaged');
    for (let i = 0; i < 2; i++) {
      const reopened = withLegacy(folder, ab);
      assert.throws(() => reopened.get(historyKey, []), /transaction/);
      assert.equal(reopened.integrity().recovery[historyKey], 'journal-incomplete');
      assert.equal(bytes(file), hash);
      assert.equal(bytes(index), before);
    }
  }));
  await test('unknown index versions and conflicting body names are not replaced', () => setup(folder => {
    seed(folder);
    const index = path.join(folder, historyKey, 'index.json');
    fs.writeFileSync(index, JSON.stringify(encode(JSON.stringify({v: 900, retained: true}))));
    const hash = bytes(index);
    for (let i = 0; i < 2; i++) {
      recover(withLegacy(folder, ab), abc);
      assert.equal(bytes(index), hash);
    }
  }));
  await test('source changing during migration is not retired or overwritten by a stale snapshot', () => setup(folder => {
    let source = ab, dropped = false;
    const store = withLegacy(folder, ab, {
      read: () => structuredClone(source),
      backup: () => { source = abc; return {ok: true}; },
      drop: () => { dropped = true; }
    });
    recover(store, ab);
    assert.equal(dropped, false);
    assert(!fs.existsSync(path.join(folder, historyKey)));
    assert.deepEqual(withLegacy(folder, source).get(historyKey, []), abc);
  }));
  await test('overlapping saves keep the body and digest from the same revision', () => setup(async folder => {
    const store = openHistory(folder);
    save(store, [{id: 'one', text: 'older'}]);
    const inFlight = store.flush();
    const latest = [{id: 'one', text: 'newer'}];
    save(store, latest);
    await inFlight;
    assert.deepEqual(readHistory(folder), latest);
  }));
  await test('an in-flight revision does not borrow mutable caller payloads', () => setup(async folder => {
    const store = openHistory(folder), list = [{id: 'one', text: 'recorded'}];
    save(store, list);
    const inFlight = store.flush();
    list[0].text = 'unsubmitted';
    await inFlight;
    assert.deepEqual(readHistory(folder), [{id: 'one', text: 'recorded'}]);
  }));
  await test('journal temporary is removed on failure, never after a successful rename', () => setup(async folder => {
    const store = openHistory(folder), keyDir = path.join(folder, historyKey);
    const journal = path.join(keyDir, '_commit.v2');
    const before = [{id: 'same', n: 1}], after = [{id: 'same', n: 2}];
    const rename = fs.renameSync, unlink = fs.unlinkSync, cleaned = [];
    let reject = false, journalTemp;
    fs.renameSync = function (from, to) {
      if (to === journal) {
        journalTemp = from;
        if (reject) throw Error('journal rename failed');
      }
      return rename.apply(this, arguments);
    };
    fs.unlinkSync = function (file) {
      if (file === journalTemp) cleaned.push(file);
      return unlink.apply(this, arguments);
    };
    try {
      save(store, before);
      await store.flush();
      assert(journalTemp, 'journal rename was not exercised');
      assert.deepEqual(cleaned, [], 'do not unlink a path consumed by rename');
      assert.deepEqual(readHistory(folder), before);
      reject = true;
      save(store, after);
      await assert.rejects(store.flush(), error => error.errors?.[0]?.message === 'journal rename failed');
      assert.deepEqual(cleaned, [journalTemp]);
      assert.equal(store.pending(), 1);
      assert(!fs.readdirSync(keyDir).some(name => name.endsWith('.tmp') || name.endsWith('.stage') || name === '_commit.v2'));
      assert.deepEqual(readHistory(folder), before);
      reject = false;
      store.flushSync();
      assert.equal(cleaned.length, 1, 'sync retry must also skip an already published temporary');
      assert.deepEqual(readHistory(folder), after);
    } finally { fs.renameSync = rename; fs.unlinkSync = unlink; }
  }));
  await test('retry after index failure persists new and updated conversations', () => setup(async folder => {
    const store = openHistory(folder);
    save(store, [{id: 'a', text: 'before'}]);
    await store.flush();
    const latest = [{id: 'a', text: 'edited'}, {id: 'b', text: 'new'}];
    save(store, latest);
    await failIndexOnce(folder, () => assert.rejects(store.flush()));
    assert.equal(store.pending(), 1);
    await store.flush();
    assert.equal(store.pending(), 0);
    assert.deepEqual(readHistory(folder), latest);
  }));
  await test('restart completes the durable transaction after index installation failed', () => setup(async folder => {
    const store = openHistory(folder);
    save(store, [{id: 'a', text: 'old'}, {id: 'gone'}]);
    store.flushSync();
    const next = [{id: 'a', text: 'edit'}, {id: 'b'}];
    save(store, next);
    await failIndexOnce(folder, () => assert.throws(() => store.flushSync()));
    assert.deepEqual(readHistory(folder), next);
    assert.deepEqual(readHistory(folder), next, 'recovery must be idempotent');
  }));
  await test('inline data survives until the shard index is installed, even for an empty list', () => setup(async folder => {
    const store = openHistory(folder), inline = [{title: 'no id'}];
    save(store, inline);
    store.flushSync();
    save(store, []);
    await failIndexOnce(folder, () => assert.throws(() => store.flushSync()));
    assert(fs.existsSync(path.join(folder, historyKey, '_inline.json')), 'old body deleted before commit');
    assert.deepEqual(readHistory(folder), []);
    assert(!fs.existsSync(path.join(folder, historyKey, '_inline.json')), 'old body not retired after recovery');
  }));
  await test('old indexes with a mismatched digest cannot skip a corrective save', () => setup(async folder => {
    const first = openHistory(folder), old = [{id: 'same', text: 'old'}], latest = [{id: 'same', text: 'latest'}];
    save(first, old);
    first.flushSync();
    const file = path.join(folder, historyKey, 'index.json');
    fs.writeFileSync(file, JSON.stringify(encode(JSON.stringify({v: 2, entries: [{id: 'same', d: digestOf(latest[0])}]}))));
    const upgraded = openHistory(folder);
    assert.deepEqual(upgraded.get(historyKey, []), old);
    save(upgraded, latest);
    await upgraded.flush();
    assert.deepEqual(readHistory(folder), latest);
  }));
  await test('recovery refuses a damaged stage without installing it', () => setup(async folder => {
    const store = openHistory(folder), keyDir = path.join(folder, historyKey);
    save(store, [{id: 'a'}]);
    store.flushSync();
    const index = path.join(keyDir, 'index.json'), previous = fs.readFileSync(index);
    save(store, [{id: 'a'}, {id: 'b'}]);
    await failIndexOnce(folder, () => assert.throws(() => store.flushSync()));
    const stage = fs.readdirSync(keyDir).find(name => /^index\.json\..*\.stage$/.test(name));
    assert(stage, 'encrypted index stage should survive a transient failure');
    fs.writeFileSync(path.join(keyDir, stage), 'truncated');
    assert.throws(() => readHistory(folder), /transaction/);
    assert.deepEqual(fs.readFileSync(index), previous);
  }));
  await test('abrupt writer exit between body and index is recovered by the next process', () => setup(async folder => {
    const initial = openHistory(folder);
    save(initial, [{id: 'stay', value: 1}, {id: 'retired'}]);
    initial.flushSync();
    const child = require('node:child_process').spawnSync(process.execPath, ['-e', [
      "const fs = require('node:fs'), path = require('node:path')",
      "const [moduleFile, folder] = process.argv.slice(1)",
      "const store = require(moduleFile).create({dir: folder, encode: data => ({data}), decode: e => JSON.parse(e.data), shardKeys: ['conversations']})",
      "store.get('conversations', [])",
      "const original = fs.renameSync, index = path.join(folder, 'conversations', 'index.json')",
      "fs.renameSync = function (from, to) { if (to === index) process.exit(77); return original.apply(this, arguments) }",
      "store.set('conversations', [{id: 'stay', value: 2}, {id: 'added'}])",
      "store.flushSync()"
    ].join(';'), require.resolve('../src/main/bulk-store.js'), folder], {encoding: 'utf8', windowsHide: true, timeout: 10000});
    assert.equal(child.status, 77, child.error?.message || child.stderr);
    assert.deepEqual(readHistory(folder), [{id: 'stay', value: 2}, {id: 'added'}]);
    assert(!fs.readdirSync(path.join(folder, historyKey)).some(name => name === '_commit.v2' || name.endsWith('.stage')));
  }));
  await test('flush called at the completion boundary waits for the newly submitted revision', () => setup(async folder => {
    const next = [{id: 'same', n: 2}];
    let enqueue, ack;
    const queued = new Promise(resolve => { enqueue = resolve; });
    const store = create({dir: folder, encode, decode, shardKeys: [historyKey], onEvent: kind => {
      if (kind !== 'written' || !enqueue) return;
      const signal = enqueue; enqueue = null;
      queueMicrotask(() => { save(store, next); ack = store.flush().then(() => readHistory(folder)); signal(); });
    }});
    save(store, [{id: 'same', n: 1}]);
    const first = store.flush();
    await queued;
    assert.deepEqual(await ack, next, 'a completed older promise must not ACK a new revision');
    await first;
  }));
  if(failures.length)throw Error(failures.join('\n'));
}
main().catch(e=>{console.error(e.message);process.exitCode=1});

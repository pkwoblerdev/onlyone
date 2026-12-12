'use strict'
// Exercise the real desktop tool branch and both undo IPC paths on disposable
// files. A separate profile fixture holds the journal; no Electron/profile needed.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const crypto = require('node:crypto')
const os = require('node:os')
const path = require('node:path')
const { createRequire } = require('node:module')
const mainFile = path.join(__dirname, '../src/main/main.js')
const { create } = require('../src/main/review-sections.cjs')
const changeReview = require('../src/main/change-review.cjs')
const shellRequire = createRequire(mainFile)
const idOf = file => crypto.createHash('sha256').update(file).digest('hex')

async function main () {
  const src = await fs.readFile(mainFile, 'utf8')
  const start = src.indexOf("if (name === 'move_path')")
  const end = src.indexOf("if (name === 'delete_path')", start)
  assert.ok(start >= 0 && end > start)
  const branch = new Function('deps', 'const {name,args,event,requestId,signal,workspace,workspaceRoots,require,assertSafeWorkspacePath,planModeRefusal,reviewSectionsService,relativeDisplay,requireMutationApproval,sendToWindow,tr}=deps;return (async()=>{' +
    src.slice(start, end) + '\nreturn {fellThrough:true}})()')
  const undoStart = src.indexOf('function undoRoot(')
  const undoEnd = src.indexOf('// Self-development', undoStart)
  assert.ok(undoStart >= 0 && undoEnd > undoStart)
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'onecode-move-'))
  let passed = 0
  try {
    async function fixture (label, run) {
      const area = await fs.mkdtemp(path.join(base, 'case-'))
      const workspace = path.join(area, 'project'), profile = path.join(area, 'profile')
      await fs.mkdir(workspace); await fs.mkdir(profile)
      const target = file => {
        const abs = path.resolve(workspace, file)
        if (!abs.startsWith(workspace + path.sep)) throw new Error('test target outside workspace fixture')
        return abs
      }
      const rootOf = id => path.join(profile, 'undo', id)
      const show = file => path.relative(workspace, file).split(path.sep).join('/')
      const app = { getPath: () => profile }
      const handlers = new Map(), approvals = [], fileEvents = []
      const mock = { write: null, rename: null, link: null, unlink: null, open: null }
      const hooked = { ...fs }
      for (const [key, fn] of Object.entries({write:'writeFile', rename:'rename', link:'link', unlink:'unlink', open:'open'})) {
        hooked[fn] = async (...args) => {
          await mock[key]?.(...args)
          const value = await fs[fn](...args)
          if (fn === 'open' && args[1] === 'wx') {
            const write = value.writeFile.bind(value)
            value.writeFile = async (data, ...rest) => {
              await mock.write?.(args[0], data)
              return write(mock.short && args[0].endsWith(mock.short) ? data.slice(0, 7) : data, ...rest)
            }
          }
          return value
        }
      }
      const locked = async (_root, fn) => fn()
      const enc = text => 'fixture:' + text
      const dec = text => text.replace(/^fixture:/, '')
      const fixtureCode = src.slice(undoStart, undoEnd) + '\nreturn { snapshotBeforeWrite, encodeUndoBackup, decodeUndoBackup }'
      const codec = new Function('fs','crypto','join','relative','app','ipcMain','workspace','assertSafeWorkspacePath','assertWorkspaceTargetFile','relativeDisplay',
        'safeStorageAvailable','protectStore','unprotectStore','require','resolveMoveJournalPath',fixtureCode)(
        hooked,crypto,path.join,path.relative,app,{handle:(key,fn)=>handlers.set(key,fn)},{},
        target,target,show,()=>true,enc,dec,shellRequire,target)
      const deps = {fs:hooked,rootOf,resolveFile:target,display:show,locked,decodeBackup:codec.decodeUndoBackup,
        encodeBackup:codec.encodeUndoBackup,active:()=>false}
      const review = create(deps)
      const manager = changeReview.create(deps)
      const move = async (source,destination,{id='req-test',approve=()=>true,permission='auto',signal=null}={}) => branch({
        name:'move_path', args:{source,destination}, event:{}, requestId:id, signal, workspace:{permission},
        workspaceRoots:()=>[workspace], require:shellRequire, assertSafeWorkspacePath:target, planModeRefusal:()=>({success:false,denied:true}),
        reviewSectionsService:()=>review, relativeDisplay:show, requireMutationApproval:async (_e,summary,details,_diff,risk) => {
          approvals.push({summary,details,risk})
          return approve()
        }, sendToWindow:(_e,key,value)=>{ if(key==='agent-file-change') fileEvents.push(value) },
        tr:(s,...args)=>args.reduce((text,v)=>text.replace('%s',v),s)
      })
      const write = async (file,bytes) => { const abs=target(file); await fs.mkdir(path.dirname(abs),{recursive:true}); await fs.writeFile(abs,bytes) }
      const read = file => fs.readFile(target(file),'utf8')
      const missing = file => assert.rejects(fs.stat(target(file)),{code:'ENOENT'})
      const undo = (id='req-test', selection) => handlers.get('undo-agent-changes')(null,id,selection)
      const manifest = async (id='req-test') => JSON.parse(await fs.readFile(path.join(rootOf(id),'manifest.json'),'utf8'))
      try { await run({ fs, write, read, missing, target, move, undo, review, manager, approvals, fileEvents, manifest, mock, codec }); passed++; console.log('ok',label) }
      catch (error) { throw new Error(label + ': ' + error.message,{cause:error}) }
    }

    await fixture('Binary replacement is explicit and paired undo restores both originals', async f => {
      const data = Buffer.from([255,0,254,1])
      await f.write('source.txt','moved bytes'); await f.write('target.bin',data)
      const result = await f.move('source.txt','target.bin')
      assert.equal(result.success,true)
      assert.equal(f.approvals[0].risk,'destructive')
      assert.match(f.approvals[0].details,/target\.bin.*существует/)
      await f.missing('source.txt')
      assert.equal(await f.read('target.bin'),'moved bytes')
      const saved = await f.manifest()
      assert.equal(saved.entries.length,1)
      assert.equal(saved.entries[0].action,'moved')
      assert.deepEqual(f.fileEvents.map(x=>[x.file,x.action]), [['source.txt','deleted'],['target.bin','updated']])
      assert.deepEqual((await f.undo()).failed,[])
      assert.equal(await f.read('source.txt'),'moved bytes')
      assert.deepEqual(await fs.readFile(f.target('target.bin')),data)
    })

    await fixture('Ordinary rename creates a reviewable section and removes only its own empty parent directories on undo',async f => {
      await f.write('source.txt','keep me')
      assert.equal((await f.move('source.txt','new/nested/target.txt')).success,true)
      assert.equal(f.approvals[0].risk,'edit')
      const list = await f.review.read({requestIds:['req-test']})
      assert.equal(list.sections.length,1)
      const sectionId = list.sections[0].sectionId
      assert.match(sectionId,/^move:/)
      assert.deepEqual((await f.review.preview({requestId:'req-test',sectionId})).files.map(x=>x.file),['source.txt','new/nested/target.txt'])
      const general = await f.manager.read({requestIds:['req-test']})
      assert.equal(general.files[0].status,'ready')
      const outcome = await f.review.undo({requestId:'req-test',sectionIds:[sectionId]})
      assert.equal(outcome.ok,true); assert.deepEqual(outcome.failed,[]); assert.deepEqual(outcome.conflicts,[])
      assert.equal(outcome.snapshotKept,false)
      assert.equal(await f.read('source.txt'),'keep me')
      await f.missing('new')
    })

    await fixture('Refuses stale approval for a newly-created destination or changed existing endpoints',async f => {
      await f.write('a','approved source')
      const r1 = await f.move('a','b',{approve:async()=>{await f.write('b','user draft');return true}})
      assert.equal(r1.conflict,true);assert.equal(await f.read('a'),'approved source');assert.equal(await f.read('b'),'user draft')
      const r2 = await f.move('a','b',{approve:async()=>{await f.write('a','source edited');return true}})
      assert.equal(r2.conflict,true);assert.equal(await f.read('a'),'source edited');assert.equal(await f.read('b'),'user draft')
      const r3 = await f.move('a','b',{approve:async()=>{await f.write('b','edited target');return true}})
      assert.equal(r3.conflict,true);assert.equal(await f.read('b'),'edited target')
      assert.equal(await f.read('a'),'source edited')
    })

    await fixture('Refuses replacement by directory or stale changes after journal checkpoint',async f => {
      await f.write('a','src'); await f.write('folder/kept','file')
      await assert.rejects(f.move('a','folder'),/каталог/)
      assert.equal(f.approvals.length,0)
      let checked = false
      f.mock.write = async (file,data) => {
        if (!checked && file.endsWith('.tmp') && String(data).includes('"action": "moved"')) {
          checked=true; await f.write('b','saved during checkpoint')
        }
      }
      const result = await f.move('a','b')
      assert.equal(result.conflict,true)
      assert.equal(await f.read('a'),'src'); assert.equal(await f.read('b'),'saved during checkpoint')
    })

    await fixture('Late changes on either endpoint retain the whole pair and its backup',async f => {
      for (const changed of ['from','to']) {
        const a=changed+'-a', b=changed+'-b'
        await f.write(a,'first'); await f.write(b,'old')
        assert.equal((await f.move(a,b,{id:changed})).success,true)
        await f.write(changed==='from'?a:b,'user later')
        const result = await f.undo(changed)
        assert.deepEqual(result.conflicts,[a,b]);assert.equal(result.snapshotKept,true)
        if (changed==='from') { assert.equal(await f.read(a),'user later');assert.equal(await f.read(b),'first') }
        else { await f.missing(a);assert.equal(await f.read(b),'user later') }
      }
    })

    await fixture('Move failure before the journal leaves both original files in place',async f=>{
      await f.write('a','first'); await f.write('b','old')
      f.mock.open = (file,flag) => { if(file.endsWith('.bak') && flag==='wx') throw Object.assign(new Error('simulated disk full'),{code:'ENOSPC'}) }
      await assert.rejects(f.move('a','b'),/simulated disk full/)
      assert.equal(await f.read('a'),'first');assert.equal(await f.read('b'),'old')
    })

    for (const ext of ['.bak', '.tmp']) {
      await fixture('A short ' + ext + ' write cannot authorize replacing the destination', async f => {
        await f.write('a','source'); await f.write('b','destination')
        f.mock.short = ext
        await assert.rejects(f.move('a','b'), /сним|журнал/i)
        assert.equal(await f.read('a'), 'source')
        assert.equal(await f.read('b'), 'destination')
        assert.deepEqual(f.fileEvents, [])
        await assert.rejects(f.manifest(), { code: 'ENOENT' })
      })
    }

    await fixture('Undo resumes after its first filesystem step without destroying the prepared backup',async f=>{
      await f.write('a','first'); await f.write('b','old')
      assert.equal((await f.move('a','b')).success,true)
      f.mock.link = (src,dst) => { if(path.basename(src).startsWith('.onlyone-move-') && path.basename(dst)==='b') throw new Error('injected install error') }
      const rejected = await f.undo()
      assert.equal(rejected.failed.length,1);assert.equal(rejected.snapshotKept,true)
      assert.equal(await f.read('a'),'first');await f.missing('b')
      f.mock.link=null
      assert.deepEqual((await f.undo()).failed,[])
      assert.equal(await f.read('a'),'first');assert.equal(await f.read('b'),'old')
    })

    await fixture('Whole-turn undo follows move chains in reverse order',async f=>{
      await f.write('a','first'); await f.write('b','second')
      assert.equal((await f.move('a','b')).success,true)
      assert.equal((await f.move('b','c')).success,true)
      assert.deepEqual((await f.undo()).conflicts,[])
      assert.equal(await f.read('a'),'first');assert.equal(await f.read('b'),'second')
      await f.missing('c')
    })

    await fixture('Directory move preserves children; later edits block inverse rename',async f=>{
      await f.write('dir/tree/file','folder text')
      assert.equal((await f.move('dir','renamed')).success,true)
      await f.write('renamed/tree/file','changed after move')
      assert.deepEqual((await f.undo()).conflicts,['dir','renamed'])
      await f.missing('dir')
      assert.equal(await f.read('renamed/tree/file'),'changed after move')
      await f.write('renamed/tree/file','folder text')
      assert.deepEqual((await f.undo()).conflicts,[])
      assert.equal(await f.read('dir/tree/file'),'folder text')
      await f.missing('renamed')
    })

    await fixture('Selective undo for one moved endpoint reverses the pair',async f=>{
      await f.write('a','first')
      assert.equal((await f.move('a','b')).success,true)
      assert.equal((await f.undo('req-test',{fileId:idOf(f.target('b'))})).snapshotKept,false)
      assert.equal(await f.read('a'),'first'); await f.missing('b')
    })

    await fixture('Exclusive destination admission does not overwrite work saved after the last check',async f=>{
      await f.write('a','first')
      f.mock.link = async (_src,dst) => { if(path.basename(dst)==='b') await f.write('b','user saved now') }
      assert.equal((await f.move('a','b')).conflict,true)
      assert.equal(await f.read('a'),'first'); assert.equal(await f.read('b'),'user saved now')
    })

    await fixture('Interrupted link keeps a recoverable original and can remove only the added link',async f=>{
      await f.write('a','first')
      f.mock.unlink = file => { if(path.basename(file)==='a') throw Error('injected unlink error') }
      const result = await f.move('a','b')
      assert.equal(result.recoveryPending,true)
      assert.equal(await f.read('a'),'first'); assert.equal(await f.read('b'),'first')
      f.mock.unlink=null
      assert.deepEqual((await f.undo()).failed,[])
      assert.equal(await f.read('a'),'first'); await f.missing('b')
    })

    await fixture('Selected file edits are not consumed before their dependent move',async f=>{
      await f.codec.snapshotBeforeWrite('req-test',f.target('a'),false,'','made by turn')
      await f.write('a','made by turn')
      assert.equal((await f.move('a','b')).success,true)
      const list = await f.review.read({requestIds:['req-test']})
      const order = list.sections.map(s=>s.sectionId)
      assert.equal(order.length,2)
      const file = order.find(s=>s.startsWith('file:'))
      const blocked = await f.review.undo({requestId:'req-test',sectionIds:[file]})
      assert.deepEqual(blocked.conflicts,['a'])
      const undo = await f.review.undo({requestId:'req-test',sectionIds:order})
      assert.deepEqual(undo.conflicts,[]); assert.deepEqual(undo.failed,[])
      await f.missing('a'); await f.missing('b')
    })

    await fixture('Undo never removes a created parent that now contains other files', async f=>{
      await f.write('a','first')
      assert.equal((await f.move('a','created/b')).success,true)
      await f.write('created/later','independent')
      assert.deepEqual((await f.undo()).failed,[])
      assert.equal(await f.read('created/later'),'independent'); await f.missing('created/b')
    })

    console.log(JSON.stringify({ok:true,checks:passed,failed:0}))
  } finally {
    assert.ok(path.resolve(base).startsWith(path.resolve(os.tmpdir()) + path.sep + 'onecode-move-'))
    await fs.rm(base,{recursive:true,force:true})
  }
}
main().catch(error=>{console.error(error);process.exitCode=1})

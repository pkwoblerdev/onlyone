'use strict'
// node scripts/quality-bench/read-only-batching.cjs
// Synthetic payload sizes only. No provider, token estimate, speed or cost claim.
const assert = require('node:assert/strict')
const fs = require('node:fs'), os = require('node:os'), path = require('node:path')
const { createExecutionToolPolicy, scopedCodeMode } = require('../../src/main/agent-tool-policy.cjs')
const { runCodeModeScript } = require('../../src/main/code-mode-runner.cjs')

const script = `
  const {entries} = await tools.list_files({path:'.'})
  const out = []
  for (const {path} of entries) {
    const {content} = await tools.read_file({path})
    out.push(path+':'+content.split('\\n').filter(line=>line==='!').length)
  }
  return JSON.stringify(out)
`

async function compare (dir, lines) {
  const noise = 'обычная запись\n'.repeat(lines)
  const files = {'a.txt':noise+'!\n!\n', 'b.txt':noise+'!\n', 'c.txt':noise}
  const scope = createExecutionToolPolicy({permission:'plan'})
  scope.setTools(['code_mode_exec','list_files','read_file'])
  const calls = []
  const {handlers, readOnly} = scopedCodeMode(scope, {
    assignmentFileCheck:(tool,{path})=>({ok:tool==='list_files' ? path==='.' : tool==='read_file' && Object.hasOwn(files,path)}),
    invoke:(tool,args)=>{
      const result = tool==='list_files'
        ? {entries:Object.keys(files).map(path=>({path,type:'file'})),truncated:false}
        : {success:true,content:files[args.path]}
      calls.push({tool,args,result})
      return result
    }
  })
  try {
    assert.equal(readOnly,true)
    const { entries }=await handlers.list_files({path:'.'})
    const summary=[]
    for(const {path} of entries){
      const {content}=await handlers.read_file({path})
      summary.push(path+':'+(content.match(/^!$/gm)||[]).length)
    }
    const direct=calls.splice(0)
    const result=await runCodeModeScript({script,handlers,readOnly,workspaceRoots:[dir]})
    assert.equal(result.success,true,result.error)
    assert.equal(result.changesWorkspace,false)
    assert.deepEqual(calls,direct)
    assert.deepEqual(JSON.parse(result.output),summary)
    // Keep the entire batch's audit envelope, but normalize variable timings.
    const normalized={...result,auditLog:result.auditLog.map(entry=>({...entry,durationMs:0}))}
    const bytes=items=>Buffer.byteLength(JSON.stringify(items))
    const batch=[{tool:'code_mode_exec',args:{script},result:normalized}]
    return {summary,direct:{calls:direct.length,bytes:bytes(direct)},batched:{calls:1,nested:result.toolCallsCount,bytes:bytes(batch)}}
  } finally { scope.close() }
}

async function main () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onlyone-batch-'))
  try {
    const tiny = await compare(dir, 0)
    const noisy = await compare(dir, 80)
    for (const sample of [tiny, noisy]) {
      assert.deepEqual(sample.summary, ['a.txt:2', 'b.txt:1', 'c.txt:0'])
      assert.equal(sample.direct.calls, 4)
      assert.equal(sample.batched.calls, 1)
      assert.equal(sample.batched.nested, 4)
    }
    assert(tiny.batched.bytes > tiny.direct.bytes, 'small reads expose script and audit overhead')
    assert(noisy.batched.bytes < noisy.direct.bytes, 'large filtered inputs stay out of the tool result')
    assert.deepEqual(fs.readdirSync(dir), [])
    console.log(JSON.stringify({ metric:'synthetic-json-bytes', modelCalls:0, tiny, noisy }))
  } finally {
    // The Windows worker releases its working directory just after replying.
    for(let i=0;;i++) {
      try { fs.rmdirSync(dir); break }
      catch(error) {
        if(error.code!=='EBUSY'||i>=20)throw error
        await new Promise(resolve=>setTimeout(resolve,25))
      }
    }
  }
}
main().catch(error=>{console.error(error);process.exitCode=1})

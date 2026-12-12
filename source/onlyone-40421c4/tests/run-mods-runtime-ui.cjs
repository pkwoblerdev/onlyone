 'use strict'
// Real application and tool loop; isolated profile, local scripted provider, no account or paid requests.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process')
const {electronBinary,guiEnv,runDir,settleRun}=require('./app-launch.cjs')
const root=path.join(__dirname,'..'),dir=runDir('onlyone-mods-runtime'),profile=path.join(dir,'profile'),workspace=path.join(dir,'workspace'),dump=path.join(dir,'dump')
for(const folder of [profile,workspace,dump])fs.mkdirSync(folder,{recursive:true})
const model={id:'fixture/model',name:'Fixture',isFree:true,supportsTools:true,supportedEfforts:['low'],contextLength:100000,inputModalities:['text']}
const instruction='PRIVATE MOD EXACT INSTRUCTION'
const secondInstruction='SECOND SKILL INSTRUCTION FOR MOD CHAIN'
const presetInstruction='SUBAGENT PRESET INSTRUCTION'
fs.writeFileSync(path.join(profile,'1code-settings.json'),JSON.stringify({openrouterKeys:[{id:'test-key',name:'Fixture',keyEncrypted:'Q0lQSEVSLU5PLQ',modelId:model.id,enabled:true}],defaultModel:model.id,legacyStoragePurged:true,openrouterModelCache:{updatedAt:Date.now(),models:[model]},workspace:{path:workspace,permission:'acceptEdits'},skills:[{id:'fixture-diagnosis',name:'Fixture diagnosis',enabled:true,systemPrompt:instruction},{id:'fixture-review',name:'Fixture review',enabled:true,systemPrompt:secondInstruction}]}))
fs.writeFileSync(path.join(workspace,'test.cjs'),'process.exit(1)')
const provider=path.join(dir,'provider.json')
fs.writeFileSync(provider,JSON.stringify({turns:[
 {toolCalls:[{name:'write_file',args:{path:'mod-proof.txt',content:'Fixture saved'}},{name:'run_command',args:{command:'node test.cjs'}}]},
 {text:'MOD_FIXTURE_DONE'},{content:'ВЕРДИКТ: ГОТОВО'}
]}))
function launch(stage, body, requestDump = dump, appProfile = profile) {
  const script = path.join(dir, stage + '.js'), output = path.join(dir, stage + '.json')
  fs.writeFileSync(script, `(async () => {
    const ensure = (value, message) => { if (!value) throw Error(message) }
    const waitFor = async predicate => { for (let i = 0; i < 300; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 20)) }; throw Error('UI readiness timeout') }
    await waitFor(() => document.documentElement.dataset.appReady === '1')
    ${body}
    return { ok: true }
  })()`)
  const child = spawnSync(electronBinary(), ['.', '--no-sandbox', '--disable-gpu-sandbox', '--user-data-dir=' + appProfile], {
    cwd: root, timeout: 120000, windowsHide: true,
    env: guiEnv({ APPDATA:path.join(dir,'roaming'), LOCALAPPDATA:path.join(dir,'local'), HOME:path.join(dir,'home'), USERPROFILE:path.join(dir,'home'), ONECODE_SMOKE: script, ONECODE_SMOKE_OUT: output, ONECODE_E2E: '1', ONECODE_PROVIDER_FILE: provider, ONECODE_PROVIDER_DUMP: requestDump })
  })
  const result = fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) : { ok: false, error: child.error?.message || 'No app verdict' }
  if (!result.ok || child.status !== 0) console.error(child.stderr?.toString().slice(-1500))
  assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(child.status, 0)
  console.log('PASS real application:', stage)
}
try {
 // Do not seed mods or create synthetic manager DOM. The app must expose the
 // gallery from the actual composer before the first installation.
 launch('mods-gallery-entry', `
  const api=window.electronAPI, box=document.getElementById('composerTextarea')
  const visible = el => !!el?.getClientRects().length
  const enter = async () => {
    box.focus()
    box.value='/mods'
    box.dispatchEvent(new Event('input',{bubbles:true}))
    box.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true}))
    await waitFor(()=>visible(document.querySelector('dialog.mods-dialog[open]')))
  }
  ensure((await api.modsList()).mods.length===0,'not a clean mods profile')
  await enter()
  const catalog=document.querySelector('dialog[open] .mods-catalog-toggle')
  ensure(visible(catalog),'/mods must expose the catalog without a preinstalled mod')
  catalog.click()
  const apply=document.querySelector('#mods-manager [data-template-id="telemetry-widget"] .mod-template-apply')
  ensure(visible(apply),'telemetry template not reachable')
  const review=async()=>{
    apply.click()
    await waitFor(()=>visible(document.querySelector('#mods-manager .mods-review:not([hidden]) button')))
    ensure((await api.modsList()).mods.length===0,'preview installed the package')
  }
  await review()
  const cancel=document.querySelector('#mods-manager .mods-review button:last-child')
  cancel.click()
  ensure((await api.modsList()).mods.length===0,'cancel installed the package')
  await review()
  const approve=document.querySelector('#mods-manager .mods-review button')
  ensure(visible(approve),'missing explicit approval button')
  approve.click()
  await waitFor(()=>visible(document.querySelector('#mods-manager .mods-installed .mod-card')))
  const mods=(await api.modsList()).mods
  ensure(mods.length===1 && mods[0].enabled && mods[0].package.id==='onlyone.template.telemetry-widget','install failed')
  catalog.click()
  await waitFor(()=>visible(document.querySelector('dialog[open] .mods-panel-list .mod-card')))
  ensure(!document.querySelector('.mods-panel-list').innerText.includes('Live file and check counters.'),'English body in RU')
  document.querySelector('dialog[open] header button').click()
  await waitFor(()=>!document.querySelector('dialog.mods-dialog'))
  await enter()
  ensure(document.querySelectorAll('#mods-manager').length===1,'duplicate catalog on reopen')
 `, dump, path.join(dir,'gallery-profile'))
 if(process.argv.includes('--gallery-only')) { settleRun(dir,true); process.exit(0) }
 launch('mod-events-and-skill', `
  const api=window.electronAPI
  const sample=await api.modsSample({skillId:'fixture-diagnosis'})
  ensure(sample.ok,'sample unavailable')
  const preview=await api.modsPreview({package:sample.package})
  ensure(preview.ok,'preview failed')
  ensure((await api.modsCommit(preview.token)).ok,'installation failed')
  await waitFor(()=>document.getElementById('mainMods') && !document.getElementById('mainMods').hidden)
  const view=await api.modsPanels('mods-runtime-chat'),panel=view.panels[0]
  const action=await api.modAction({chatId:'mods-runtime-chat',revision:view.revision,modId:panel.modId,panelId:panel.id,buttonId:panel.buttons.find(b=>b.action.type==='draft').id})
  ensure(action.ok&&action.type==='draft','action unavailable')
  const before=await api.modsList()
  ensure(before.diagnostics.length===0,'draft unexpectedly executed')
  const off=api.onAgentApproval(request=>{api.resolveAgentApproval({id:request.id,approved:true})})
  const result=await api.sendMessage({requestId:'mods-runtime',chatId:'mods-runtime-chat',modAction:action.context,model:'fixture/model',params:{useTools:true},messages:[{role:'user',content:'Write mod-proof.txt and run node test.cjs. Report actual failure.'}]})
  off()
  ensure(result.ok,'turn failed: '+JSON.stringify(result))
  const after=await api.modsPanels('mods-runtime-chat')
  ensure(after.panels[0].counts.files===1,'actual file tool event missing: '+JSON.stringify(after))
  ensure(after.panels[0].counts.failed===1,'actual failed check event missing: '+JSON.stringify(after))
  const history=await api.getRunConfigurations()
  ensure(history.records.some(r=>r.skillReads.some(s=>s.skillId==='b4d61af49c0c2d2129c391c62308126c8af380041ed2615c0011d49343937b6d')),'actual skill use not recorded')
  const list=await api.modsList()
  ensure(list.diagnostics.some(e=>e.type==='turn.completed'),'turn completion event missing')
  ensure(!JSON.stringify(list.diagnostics).includes('mod-proof'),'raw paths retained in mod diagnostics')
 `)
 assert.equal(fs.readFileSync(path.join(workspace,'mod-proof.txt'),'utf8'),'Fixture saved')
 const requests=fs.readdirSync(dump).map(name=>fs.readFileSync(path.join(dump,name),'utf8'))
 assert.ok(requests.some(text=>text.includes(instruction)),'actual provider request lacks selected skill instruction')
 const encrypted=fs.readFileSync(path.join(profile,'mods.json'),'utf8');assert.equal(JSON.parse(encrypted).enc,'safeStorage');assert.equal(encrypted.includes('Project checks'),false)
 launch('mod-restart', `
  const api=window.electronAPI,list=await api.modsList()
  ensure(list.mods.length===1&&list.mods[0].enabled,'mod lost after restart')
  const view=await api.modsPanels('mods-runtime-chat')
  ensure(view.panels.length===1&&view.panels[0].counts.files===0,'panels not restored or ephemeral counters persisted')
 `)

 const requestSnapshot=()=>JSON.stringify(fs.readdirSync(dump).sort().map(name=>[name,fs.readFileSync(path.join(dump,name),'utf8')]))
 const requestsBeforeStale=requestSnapshot()
 launch('stale-before-compression', `
  const api=window.electronAPI,view=await api.modsPanels('mods-runtime-chat'),panel=view.panels[0]
  const action=await api.modAction({chatId:'mods-runtime-chat',revision:view.revision,modId:panel.modId,panelId:panel.id,buttonId:panel.buttons.find(b=>b.action.type==='draft').id})
  ensure(action.ok,'draft missing')
  ensure((await api.modsToggle({id:panel.modId,enabled:false,revision:view.revision})).ok,'disable failed')
  let refused=false
  try { await api.sendMessage({requestId:'stale-mod',chatId:'mods-runtime-chat',modAction:action.context,model:'fixture/model',forceCompression:true,params:{useTools:true},messages:Array.from({length:12},(_,i)=>({role:i%2?'assistant':'user',content:'Stale context must not reach the provider. '.repeat(300)}))}) }
  catch { refused=true }
  ensure(refused,'disabled mod action was accepted')
 `)
 assert.ok(requestSnapshot()===requestsBeforeStale,'disabled action must fail before compression or any model call')
 fs.writeFileSync(provider,JSON.stringify({turns:[{text:'FIRST_CHAIN_RESULT'},{text:'CHAIN_COMPLETE'},{text:'PRESET_COMPLETE'}]}))
 const dumpV2=path.join(dir,'dump-v2')
 fs.mkdirSync(dumpV2)
 launch('mods-v2-workflows-and-widget', `
  const api=window.electronAPI,skills=(await api.modsList()).skills
  const first=skills.find(s=>s.name==='Fixture diagnosis'), second=skills.find(s=>s.name==='Fixture review')
  ensure(first&&second,'fixture skills missing')
  const v2={format:'onlyone.mod',apiVersion:2,id:'runtime-v2',name:'Runtime v2',version:'1.0.0',
    permissions:['skills.chain','subagents.spawn','ui.widgets'],
    skillChains:[{id:'chain',name:'Two skills',steps:[{skillId:first.id},{skillId:second.id}]}],
    subagents:[{id:'reviewer',name:'Fixture reviewer',systemPrompt:${JSON.stringify(presetInstruction)}}],
    commands:[{id:'fixture-chain',name:'Fixture chain',skillChainId:'chain'},{id:'fixture-preset',name:'Fixture preset',subagentPresetId:'reviewer'}],
    widgets:[{id:'ready',title:'Runtime widget',surface:'main',initialText:'V2_WIDGET_READY'}]}
  const preview=await api.modsPreview({package:v2})
  ensure(preview.ok,'v2 preview failed: '+JSON.stringify(preview))
  ensure((await api.modsCommit(preview.token)).ok,'v2 installation failed')
  ensure((await api.uiWidgetsList('right')).some(widget=>widget.text==='V2_WIDGET_READY'),'main process did not expose v2 widget')
  try { await waitFor(()=>document.querySelector('#widgetsSlot .widget-card-text')?.textContent==='V2_WIDGET_READY') }
  catch { throw Error('widget did not render: '+document.getElementById('widgetsSlot').outerHTML) }
  ensure(!document.getElementById('widgetsSlot').hidden,'right slot stayed hidden')
  const commands=await api.modsCommands()
  for (const [cmd,expected] of [['/fixture-chain','CHAIN_COMPLETE'],['/fixture-preset','PRESET_COMPLETE']]) {
    const entry=commands.find(command=>command.cmd===cmd)
    ensure(entry,'missing mod command '+cmd)
    const result=await api.sendMessage({requestId:'mods-v2-'+cmd.slice(1),chatId:'mods-runtime-chat',modCommand:entry,
      model:'fixture/model',params:{useTools:false},messages:[{role:'user',content:cmd}]})
    ensure(result.ok&&result.content===expected,'workflow failed: '+JSON.stringify(result))
  }
 `,dumpV2)
 const v2Requests=fs.readdirSync(dumpV2).map(name=>fs.readFileSync(path.join(dumpV2,name),'utf8'))
 assert.ok(v2Requests.some(request=>request.includes(instruction)),'first skill did not reach provider')
 assert.ok(v2Requests.some(request=>request.includes(secondInstruction)&&request.includes('FIRST_CHAIN_RESULT')),'second skill did not receive the first output')
 assert.ok(v2Requests.some(request=>request.includes(presetInstruction)),'preset did not reach provider')
 const auditDump=path.join(dir,'audit-dump')
 fs.mkdirSync(auditDump)
 fs.writeFileSync(path.join(workspace,'AGENTS.md'),'Review local changes.\n')
 launch('mods-static-audit', `
  const box=document.getElementById('composerTextarea')
  box.focus()
  box.value='/harness-audit'
  box.dispatchEvent(new Event('input',{bubbles:true}))
  box.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',bubbles:true,cancelable:true}))
  await waitFor(()=>document.getElementById('harnessAuditResult')?.open)
  const report=document.querySelector('#harnessAuditResult textarea')
  ensure(report.readOnly&&report.value.includes('AGENTS.md'),'local audit source missing')
  ensure(report.value.includes('Статическая проверка')&&report.value.includes('не проверялись')&&!report.value.includes('100/100'),'unexpected runtime verdict')
  ensure(report.value.includes('Пакеты модов: 2'),'installed packages not counted')
  document.getElementById('harnessAuditResult').close()
 `,auditDump)
 assert.deepEqual(fs.readdirSync(auditDump),[],'a local audit must not call the model')
 settleRun(dir,true)
} catch(error){console.error(error);settleRun(dir,false);process.exitCode=1}

'use strict'
const assert=require('node:assert/strict')
const { createMods,samplePackage }=require('../src/main/mods.cjs')
const { register }=require('../src/main/mods-ipc.cjs')
let saved=null
const service=createMods({storage:{load:()=>structuredClone(saved),save:value=>{saved=structuredClone(value)}}}),handlers={},main={mainFrame:{}},desk={mainFrame:{}},guest={mainFrame:{}}
const event=wc=>({sender:wc,senderFrame:wc.mainFrame}),skills=[{id:'diagnostics',name:'Diagnostics',enabled:true,systemPrompt:'PRIVATE instruction'}]
let reads=0,delivered=0,opened=[]
const api=register({ipcMain:{handle:(id,fn)=>{handlers[id]=fn}},getService:()=>{reads++;return service},
  isMain:e=>e.sender===main&&e.senderFrame===main.mainFrame,deskChat:e=>e.sender===desk&&e.senderFrame===desk.mainFrame?'chat-desk':null,
  skills:()=>skills,openDesk:async id=>{opened.push(id);return{ok:true}},deliverDraft:()=>{delivered++;return true}})
;(async()=>{
  for(const id of ['mods:list','mods:preview','mods:commit','mods:toggle','mods:remove','mods:export','mods:sample'])assert.equal((await handlers[id](event(guest),{})).code,'forbidden',id)
  assert.equal(reads,0)
  assert.equal((await handlers['mods:list'](event(desk))).code,'forbidden')
  assert.equal((await handlers['mods:panels']({sender:desk,senderFrame:{}},{})).code,'forbidden')
  assert.equal((await handlers['mods:sample'](event(main),{skillId:{a:1}})).code,'invalid-package')
  assert.equal((await handlers['mods:sample'](event(main),{skillId:'missing-skill'})).code,'invalid-package')
  assert.equal((await handlers['mods:sample'](event(main),{skillId:'diagnostics'})).ok,true)
  // The actual management bridge must pin one reviewed package to the main frame.
  const offer = pack => handlers['mods:preview'](event(main), { package:pack, initiator:'external', scope:'foreign' })
  const decide = (p, decision, sender=main) => handlers['mods:commit'](event(sender), { token:p.token, decision })
  const pkg = samplePackage('diagnostics')
  const denied = await offer(pkg)
  assert.equal(denied.proposal.id, denied.token)
  assert.equal(denied.proposal.initiator, 'user:main')
  assert.equal(denied.proposal.scope, 'mod:' + pkg.id)
  assert.equal(denied.proposal.diff.operation, 'install')
  assert.deepEqual(denied.proposal.diff.addedPermissions, pkg.permissions)
  assert.equal((await decide(denied, 'approve', desk)).code, 'forbidden')
  assert.equal((await decide(denied, 'reject')).decision, 'reject')
  assert.equal((await decide(denied, 'approve')).code, 'expired')
  const reload = await offer(pkg)
  main.mainFrame = {}
  assert.equal((await decide(reload,'approve')).code,'expired','a new page cannot commit its predecessor’s draft')
  const invalid = await offer(pkg)
  assert.equal((await decide(invalid, undefined)).ok, false, 'no implicit approval on IPC')
  assert.equal((await decide(invalid, 'approve')).ok, false)
  const superseded = await offer(pkg)
  const active = await offer(pkg)
  assert.equal((await decide(superseded, 'approve')).code, 'expired')
  assert.equal((await decide(active, 'reject')).ok, true)
  assert.equal(saved, null, 'preview and refusal never install anything')
  await require('./fixtures/local-proposals-ui.cjs')({handlers,event:event(main),pkg,getSaved:()=>saved})
  const preview=await handlers['mods:preview'](event(main),{package:samplePackage('diagnostics')})
  assert.equal((await handlers['mods:commit'](event(main),{token:preview.token,decision:'approve'})).ok,true)
  service.event('chat-desk','check.failed')
  const rows=await handlers['mods:panels'](event(desk),{chatId:'forged-chat',surface:'main'})
  assert.equal(rows.panels[0].status.skillId,'diagnostics')
  const request={chatId:'forged-chat',modId:'onlyone.project-checks',panelId:'checks',buttonId:'test',revision:rows.revision}
  const draft=await handlers['mods:action'](event(desk),request)
  assert.equal(draft.type,'delivered');assert.equal(delivered,1)
  const resolved=api.resolveSkill('chat-desk',{...request,chatId:'chat-desk'})
  assert.equal(resolved.skill.systemPrompt,'PRIVATE instruction')
  assert.equal(JSON.stringify(draft).includes('PRIVATE'),false)
  skills[0].enabled=false
  assert.equal((await handlers['mods:action'](event(main),{...request,chatId:'main-chat'})).code,'skill-unavailable')
  skills[0].enabled=true
  assert.equal((await handlers['mods:action'](event(desk),{...request,buttonId:'desk'})).ok,true)
  assert.deepEqual(opened,['chat-desk'])
  assert.equal(api.resolveSkill('wrong-chat',{...request,chatId:'chat-desk'}).code,'chat-mismatch')
  const v2 = { format:'onlyone.mod',apiVersion:2,id:'example-v2',name:'Example v2',version:'1.0.0',
    permissions:['hooks.block','skills.chain'], hooks:[{id:'block',event:'pre_tool',match:{tool:'write_file'},action:{type:'block',reason:'Blocked'}}],
    skillChains:[{id:'check',name:'Check',steps:[{skillId:'diagnostics'}]}],
    commands:[{id:'run-check',name:'Run check',skillChainId:'check'}] }
  const v2Preview=await handlers['mods:preview'](event(main),{package:v2})
  assert.equal(v2Preview.ok,true)
  assert.equal((await handlers['mods:commit'](event(main),{token:v2Preview.token,decision:'approve'})).ok,true)
  const {mods} = await handlers['mods:list'](event(main))
  assert.deepEqual(mods.map(item=>item.package.apiVersion),[1,2])
  const hooks = require('../src/main/mods-v2.cjs').runHooks
  assert.equal(hooks('pre_tool',{mods,tool:'write_file'}).blocked,true)
  const commands = require('../src/main/mods-ecosystem.cjs').collectModCommands(mods)
  assert.equal(commands.find(command=>command.cmd==='/run-check').skillChainId,'check')
  console.log('PASS Mods IPC: management main-only, guest/subframe denial, Desk chat binding, disabled skill denial, private instruction stays in main')
})().catch(error=>{console.error(error);process.exitCode=1})

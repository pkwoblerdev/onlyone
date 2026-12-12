'use strict'
// No window or user profile: drive real renderer handlers through the actual
// preload expressions and registered management IPC with a minimal DOM.
const assert = require('node:assert/strict')
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm')
const read = file => fs.readFileSync(path.join(__dirname, '../../src', file), 'utf8')
module.exports = async function proposalUi ({ handlers, event, pkg, getSaved }) {
  class Element {
    constructor () { this.children=[]; this.classList={add:()=>{}} }
    setAttribute () {}
    addEventListener () {}
    append (...nodes) { this.children.push(...nodes) }
    replaceChildren (...nodes) { this.children = nodes }
    get options () { return this.children }
    descendants () { return [this,...this.children.flatMap(n=>n.descendants())] }
  }
  const host=new Element()
  const ctx=vm.createContext({
    window:{addEventListener:()=>{}}, Option:Element,
    document:{createElement:()=>new Element(),querySelectorAll:()=>[],getElementById:id=>id==='mods-manager'?host:null},
    ipcRenderer:{invoke:(name, input)=>handlers[name](event,input)}
  })
  const methods=read('preload/preload.js').split('\n').filter(line=>/^  mods(List|Preview|Commit):/.test(line))
  const api=vm.runInContext('({'+methods.join('\n')+'})',ctx)
  for(const file of ['mods-panels.js','mods-ui.js'])vm.runInContext(read('renderer/'+file),ctx)
  const client=ctx.window.OnlyoneMods.create({api,t:text=>text})
  await client.refresh()
  const click=text=>host.descendants().find(e=>e.textContent===text).onclick()
  const field=host.descendants().find(e=>e.id==='mods-package')
  field.value=JSON.stringify(pkg)
  let current
  const inspect=api.modsPreview
  api.modsPreview=async input=>(current=await inspect(input))
  await click('Проверить пакет')
  await click('Отмена')
  assert.equal((await api.modsCommit(current.token,'approve')).code,'expired','Cancel revokes the exact token in main')
  assert.equal(getSaved(),null)
  await click('Проверить пакет')
  field.oninput()
  assert.equal((await api.modsCommit(current.token,'approve')).code,'expired','editing the draft revokes the review')
  assert.equal(getSaved(),null)
  let resume
  api.modsPreview=async input=>{ current=await inspect(input); return new Promise(resolve=>{resume=()=>resolve(current)}) }
  const inflight=click('Проверить пакет')
  await new Promise(resolve=>setImmediate(resolve))
  field.oninput()
  resume()
  await inflight
  assert.equal((await api.modsCommit(current.token,'approve')).code,'expired','late preview must not reopen an edited draft')
  assert.equal(getSaved(),null)
  api.modsPreview=inspect
  await click('Проверить пакет')
  const install=host.descendants().find(e=>e.textContent==='Установить и включить')
  await Promise.all([install.onclick(),install.onclick()])
  assert.equal(getSaved().revision,1,'only one install through the actual button')
  assert.equal(getSaved().lastProposal.decision,'approve')
  assert.equal(getSaved().mods[0].package.id,pkg.id)
}

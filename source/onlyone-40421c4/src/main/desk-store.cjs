'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomUUID } = require('node:crypto')
const { isDeepStrictEqual } = require('node:util')
const { validateSnapshot, validateLayoutDraft } = require('./desk-model.cjs')

// Two kinds of failure, kept apart: damage (bytes this profile can never read)
// and unavailability (try again later). Only damage may be archived and reset.
const damaged = () => Object.assign(Error('Desk layout is damaged'), { code: 'desk-store-damaged' })
const unavailable = () => Object.assign(Error('Desk encryption unavailable'), { code: 'desk-encryption-unavailable' })

function createDeskStore ({ dir, protect, unprotect }) {
  const file = chatId => {
    if (typeof chatId !== 'string' || !chatId || chatId.length > 200 || /[\u0000-\u001f]/.test(chatId) || ['__proto__', 'constructor', 'prototype'].includes(chatId)) throw Error('Invalid chat')
    return path.join(dir, createHash('sha256').update(chatId).digest('hex') + '.json')
  }
  function readProtected (chatId, target) {
    let bytes
    try {
      if (fs.statSync(target).size > 1024 * 1024) throw damaged()
      bytes = fs.readFileSync(target, 'utf8')
    } catch (error) { if (error.code === 'ENOENT') return null; throw error }
    let envelope
    try { envelope = JSON.parse(bytes) } catch { throw damaged() }
    if (!envelope || envelope.enc !== 'safeStorage' || typeof envelope.data !== 'string' || Object.prototype.hasOwnProperty.call(envelope, '__proto__')) throw damaged()
    if (!unprotect) throw unavailable()
    let text
    try { text = unprotect(envelope.data) } catch (error) { if (error?.code === 'desk-encryption-unavailable') throw error; throw damaged() }
    let value
    try { value = JSON.parse(text) } catch { throw damaged() }
    if (value?.chatId !== chatId || Object.prototype.hasOwnProperty.call(value, '__proto__')) throw damaged()
    return value
  }
  function loadEntry (chatId, target = file(chatId)) {
    const value = readProtected(chatId, target)
    if (!value) return null
    try {
      const snapshot = validateSnapshot(value.snapshot)
      const receipt = value.lastImport
      if (receipt !== undefined && (receipt?.scope !== 'desk:' + snapshot.id || receipt.initiator !== 'user:desk' ||
          receipt.decision !== 'approve' || !Number.isSafeInteger(receipt.revision) || receipt.revision < 0 ||
          receipt.revision >= snapshot.revision || !/^[a-f0-9-]{36}$/.test(receipt.id) || !/^[a-f0-9]{64}$/.test(receipt.digest) ||
          !Number.isSafeInteger(receipt.decidedAt) || !Number.isSafeInteger(receipt.expiresAt) || receipt.decidedAt >= receipt.expiresAt)) throw damaged()
      return { snapshot, lastImport: receipt || null }
    } catch { throw damaged() }
  }
  const load = chatId => loadEntry(chatId)?.snapshot || null
  const lastImport = chatId => loadEntry(chatId)?.lastImport || null
  // A byte copy beside the original, named by its content: the same damaged file
  // is archived once however often the Desk is opened, and the original is the
  // copy — nothing is overwritten.
  function archive (chatId) {
    const target = file(chatId)
    const bytes = fs.readFileSync(target)
    const aside = path.join(dir, path.basename(target, '.json') + '.damaged-' + createHash('sha256').update(bytes).digest('hex').slice(0, 12) + '.json')
    try { fs.writeFileSync(aside, bytes, { flag: 'wx', mode: 0o600 }) } catch (error) { if (error.code !== 'EEXIST' || !fs.readFileSync(aside).equals(bytes)) throw error }
    fs.unlinkSync(target)
    return path.basename(aside)
  }
  function writeProtected (target, payload, verify) {
    if (!protect) throw unavailable()
    const data = protect(JSON.stringify(payload))
    if (typeof data !== 'string' || !data) throw Error('Desk encryption failed')
    const bytes = JSON.stringify({ enc: 'safeStorage', data })
    if (Buffer.byteLength(bytes) > 1024 * 1024) throw Error('Desk file exceeds limit')
    fs.mkdirSync(dir, { recursive: true })
    const temporary = target + '.' + randomUUID() + '.tmp'
    try {
      fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 })
      verify?.(temporary)
      fs.renameSync(temporary, target)
    } finally {
      try { fs.unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
  }
  function save (chatId, snapshot, receipt) {
    const target = file(chatId)
    const value = validateSnapshot(snapshot)
    const previous = loadEntry(chatId)
    const proof = receipt || (previous?.snapshot.id === value.id ? previous.lastImport : null)
    writeProtected(target, { chatId, snapshot: value, ...(proof ? { lastImport: proof } : {}) }, temporary => {
      if (!receipt) return
      // Check the reviewed change and proof before replacing the last good file.
      const checked = loadEntry(chatId, temporary)
      if (!isDeepStrictEqual(checked, { snapshot: value, lastImport: receipt }) ||
          receipt.revision + 1 !== value.revision || Date.now() >= receipt.expiresAt ||
          !isDeepStrictEqual(loadEntry(chatId), previous)) throw Error('Desk import was not verified')
    })
  }
  const draftFile = chatId => file(chatId) + '.draft'
  function readDraft (chatId, target) {
    const value = readProtected(chatId, target)
    return value ? validateLayoutDraft(value.draft) : null
  }
  const loadDraft = chatId => readDraft(chatId, draftFile(chatId))
  function saveDraft (chatId, draft) {
    const target = draftFile(chatId)
    if (draft === null) {
      try { fs.unlinkSync(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
      return
    }
    const value = validateLayoutDraft(draft)
    if (load(chatId)?.id !== value.deskId) throw Error('Draft belongs to another layout')
    writeProtected(target, { chatId, draft: value }, temporary => {
      if (!isDeepStrictEqual(readDraft(chatId, temporary), value)) throw Error('Draft was not verified')
    })
  }
  return Object.freeze({ load, save, archive, lastImport, loadDraft, saveDraft })
}
module.exports = { createDeskStore }

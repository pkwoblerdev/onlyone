'use strict'

const { randomBytes } = require('node:crypto')
const { join } = require('node:path')

// A backup or staging file belongs to this attempt only if wx succeeded.
// Do not publish a reference until both the flush and a new read succeeded.
async function writeVerified (fs, file, body, verify) {
  const handle = await fs.open(file, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(body, 'utf8')
      await handle.sync()
    } finally { await handle.close() }
    const saved = await fs.readFile(file, 'utf8')
    if (saved !== body) throw Error('Журнал или снимок записан не полностью.')
    if (verify) await verify(saved)
  } catch (error) {
    await fs.unlink(file).catch(() => {})
    throw error
  }
}

// The host supplies the same codec used by Undo. Commands capture their old
// text in memory; direct edits must also match the original bytes on disk.
async function saveBackup ({ fs, file, text, encode, decode, source }) {
  if (typeof text !== 'string' || typeof encode !== 'function' || typeof decode !== 'function') {
    throw Error('Не удалось создать защищённый снимок для отмены.')
  }
  const body = encode(text)
  if (typeof body !== 'string') throw Error('Не удалось создать защищённый снимок для отмены.')
  await writeVerified(fs, file, body, async saved => {
    let previous
    try { previous = decode(saved) } catch { /* fail without logging decoder details */ }
    if (previous !== text) throw Error('Не удалось прочитать защищённый снимок для отмены.')
    if (source) {
      const expected = Buffer.from(text, 'utf8')
      const stat = await fs.lstat(source)
      if (!stat.isFile() || stat.size !== expected.length || !(await fs.readFile(source)).equals(expected)) {
        throw Error('Снимок не совпадает с исходным файлом. Запись отменена.')
      }
    }
  })
}

// Keep the existing manifest format for legacy readers. No payload goes here.
// A failed staging write must not damage the previous generation or its .bak.
async function saveManifest (fs, root, manifest) {
  const temporary = join(root, randomBytes(8).toString('hex') + '.tmp')
  await writeVerified(fs, temporary, JSON.stringify(manifest, null, 2))
  try {
    await fs.rename(temporary, join(root, 'manifest.json'))
  } catch (error) {
    await fs.unlink(temporary).catch(() => {})
    throw error
  }
}

module.exports = { saveBackup, saveManifest }

'use strict'

// Tags only writes actually admitted by this host invocation. The tag is
// inherited across await, but never passed to the sandbox or another tool.
const { AsyncLocalStorage } = require('node:async_hooks')
const edits = new AsyncLocalStorage()
const MAX_BYTES = 2 * 1024 * 1024 // same reversible text limit as review-sections

function withCodeModeEdit (receipt, operation) { return edits.run(receipt, operation) }

async function prepareCodeModeEdit ({ fs, target, existed, previous, next }) {
  const receipt = edits.getStore()
  if (!receipt) return {}
  if (typeof next !== 'string' || next.includes('\0') || Buffer.byteLength(next) > MAX_BYTES ||
      Buffer.from(next, 'utf8').toString('utf8') !== next) {
    throw Error('Code Mode refused a non-reversible text write.')
  }
  let stat
  try { stat = await fs.lstat(target) } catch (e) { if (e.code !== 'ENOENT') throw e }
  if (Boolean(stat) !== Boolean(existed)) throw Error('File changed before the edit was recorded.')
  if (stat) {
    if (!stat.isFile() || stat.nlink > 1 || stat.size > MAX_BYTES) throw Error('Code Mode cannot back up this file.')
    const bytes = await fs.readFile(target)
    if (typeof previous !== 'string' || bytes.length > MAX_BYTES || bytes.includes(0) ||
        !bytes.equals(Buffer.from(previous, 'utf8'))) throw Error('Code Mode cannot verify the original text.')
  }
  receipt.prepared = true
  return { codeModeId: receipt.id }
}

module.exports = { prepareCodeModeEdit, withCodeModeEdit }

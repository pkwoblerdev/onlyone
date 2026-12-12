// Test-only, inside Electron BEFORE require('../src/main/main.js').
// Deny external traffic independently of Chromium host resolution (Node's
// fetch bypasses it). Only counts and source locations leave this helper.
'use strict'
const path = require('node:path')
module.exports = function offline (out = {}) {
  const { app } = require('electron')
  if (!process.versions.electron || app.isPackaged || !process.env.ONECODE_SMOKE ||
      !app.commandLine.hasSwitch('user-data-dir') || process.env.ONECODE_VERSIONS !== '0') {
    throw new Error('isolated source smoke only')
  }
  out.blocked = {}
  function blocked (kind) {
    const stack = String(new Error().stack).split('\n')
    const site = stack.find(line => /[\\/]src[\\/]main[\\/]/.test(line)) || ''
    const label = (out.interacting ? 'active.' : 'startup.') + kind + (site ? ' ' + path.basename(site).split(')')[0] : '')
    out.blocked[label] = (out.blocked[label] || 0) + 1
  }
  globalThis.fetch = async target => {
    const url = new URL(target?.url || target)
    blocked(url.hostname === 'openrouter.ai' && url.pathname === '/api/v1/models' ? 'catalog' : 'fetch')
    throw new Error('offline test')
  }
  const { Socket } = require('node:net')
  const connect = Socket.prototype.connect
  Socket.prototype.connect = function (...args) {
    const arg = Array.isArray(args[0]) ? args[0][0] : args[0]
    if (arg?.path || (typeof arg === 'string' && !/^\d+$/.test(arg))) return connect.apply(this, args)
    blocked('socket')
    throw new Error('offline test')
  }
  app.on('session-created', target => {
    target.webRequest.onBeforeRequest({ urls: ['http://*/*','https://*/*','ws://*/*','wss://*/*'] }, (details, done) => {
      blocked('session.' + details.resourceType)
      done({ cancel: true })
    })
  })
  return out
}

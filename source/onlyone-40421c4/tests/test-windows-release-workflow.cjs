'use strict'
// Static contract test for .github/workflows/windows-release.yml:
// ensures output paths match electron-builder.config.cjs (release/),
// app.asar is passed to verify-packaged-runtime-dependencies.cjs,
// pwsh multi-command steps enforce fail-fast exit codes,
// and Rust SHA-256 approval is mandatory before packaging.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const wfPath = path.join(root, '.github', 'workflows', 'windows-release.yml')
const wf = fs.readFileSync(wfPath, 'utf8')
const builder = require(path.join(root, 'electron-builder.config.cjs'))

assert.equal(builder.directories.output, 'release', 'electron-builder output must be release/')
assert.ok(!/\bdist\//.test(wf), 'workflow must not reference stale dist/ output paths')
assert.ok(wf.includes('release/win-unpacked/resources/app.asar') || (wf.includes('$appOutDir = "release/win-unpacked"') && wf.includes('$asarPath = "$appOutDir/resources/app.asar"')), 'workflow must point to release/win-unpacked/resources/app.asar')
assert.ok(wf.includes("'scripts/verify-packaged-runtime-dependencies.cjs', $asarPath"), 'workflow must pass app.asar file (not folder) to verify-packaged-runtime-dependencies.cjs')
assert.ok(wf.includes('build-rust-helpers:') && wf.includes('package-windows:'), 'workflow must separate Rust build and packaging into two jobs')
assert.ok(wf.includes('environment: windows-release-approval'), 'packaging job must require protected environment approval')
assert.ok(wf.includes("if: ${{ inputs.mode == 'package-approved' }}"), 'packaging job must be gated by explicit package-approved mode')
assert.ok(wf.includes('approved_fs_sha256 is required') && wf.includes('approved_sandbox_sha256 is required'), 'packaging job must fail when approved Rust SHA-256 pins are omitted')
assert.ok(wf.includes('$PSNativeCommandUseErrorActionPreference = $true') && wf.includes('if ($LASTEXITCODE -ne 0)'), 'pwsh steps must enforce fail-fast on native command exit codes')
assert.ok(wf.includes('onlyone-experimental') && wf.includes('ONECODE_FEED_URL'), 'workflow must handle experimental artifact prefix and optional feed_url')

console.log(JSON.stringify({ ok: true, checks: 10, failed: 0 }))

# Release preparation status

Candidate **1.5.0**, revision `40421c49cc2db4d2161ef748ebfab0841f04f261` (tree `44e90a6e2d116f4f9a69742b4cefa0a77006af48`). Release binaries are not committed to Git and have **not** been published yet.

## Verified on `40421c4`

- **Clean source export & integrity:** `source/onlyone-40421c4/` contains **1,264 files** (`18,089,050` bytes; 57 internal/draft paths excluded) and passes `scripts/export-public.cjs --verify` against `source/onlyone-40421c4.manifest.json` (`SHA-256: e6e8eb28a53885b336f14f489b67dab6b648706fb14bc354991ae481e32095f3`) with `problems: 0`.
- **Automated export scan:** `scripts/scan-public-export.cjs` (`source/evidence-1.5.0/source-scan.json`) exited `0` with `blocking: false` (`0` blocking matches, `488` review items such as synthetic test paths and upstream author emails in license notices).
- **Version alignment & third-party notices:** `package.json`, both `package-lock.json` root entries, `resources/cli/version.json`, and `THIRD-PARTY-NOTICES.md` / `docs/THIRD-PARTY-NOTICES.md` are aligned on `1.5.0`. Notices cover all 127 locked production npm packages and all **38** locked external Rust crates across `onlyone-fs` and `onlyone-sandbox`, with `LICENSES/Unlicense.txt` and `LICENSES/Unicode-3.0.txt` included.
- **Core tests & GUI smoke:** Electron `run-smoke.cjs` passed **`255/255` (`0` failed, `0` skipped)**; 16 targeted Node and hygiene suites exited `0` (including `test-profile-dir-migration` `11/11`, `test-windows-release-workflow` `10/10`, `test-rename` `21/21`, `test-build-integrity`, `test-env-hooks-packaged` `9/9`, `test-en-locale`, `test-harness-profile`, `test-line-ending-churn`, `test-crlf-hygiene`, `test-duplicates`, `test-project-map`, `test-main-decomposition` at `12,782` lines, `test-app-split` `25/25`, `test-suite-hygiene`, `test-verify-rust-binaries`).
- **Legacy profile migration hardening:** `src/main/profile-dir.cjs` + `src/main/main.js` protect `%APPDATA%\1code` → `%APPDATA%\onlyone` migration against empty or Chromium/log-only target shells, legacy `Local Storage` profiles, transient `EBUSY`/`EACCES` locks (fail-closed), and restart recovery after partial moves.
- **Two-job Windows CI workflow:** `.github/workflows/windows-release.yml` enforces fail-fast exit checks in PowerShell and splits Rust helper compilation (`mode: attest-rust-only`) from packaging (`mode: package-approved`, gated by protected environment `windows-release-approval` and mandatory approved `SHA-256` pins).

## Remaining gates before publishing `v1.5.0`

1. **Protected Windows CI build:** Create the `windows-release-approval` GitHub Environment, run `mode: attest-rust-only` to generate and review `rust-helpers.sha256`, then run `mode: package-approved` with those exact pins to build `onlyone-Setup-1.5.0.exe`, `.blockmap`, `onlyone-1.5.0-portable-windows.zip`, `latest.yml`, and `SHA256SUMS.txt`.
2. **Full `npm test` on the final packaged revision** (not yet run end-to-end on `40421c4`).
3. **Clean Windows VM verification:** Clean install, live upgrade from published `v1.3.43`, creating and editing chats after upgrade, restart, and rollback check preserving user data.
4. **Asset provenance & signing:** Confirm redistribution rights for `resources/1code.ico`, `resources/1code-icon.png`, and `src/renderer/vendor/marked.min.js`. Windows executables remain unsigned (no Authenticode certificate).

Source: [onlyone-40421c4](../source/onlyone-40421c4/). Candidate metadata: [1.5.0-40421c4](../releases/candidates/1.5.0-40421c4/manifest.json). Update guide: [GITHUB-UPDATES.md](GITHUB-UPDATES.md). Provider contracts: [PROVIDER-CONTRACTS.md](PROVIDER-CONTRACTS.md).

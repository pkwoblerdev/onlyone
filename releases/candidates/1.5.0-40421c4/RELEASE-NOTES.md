# onlyone v1.5.0

## What's new

- **Adaptive agent harness:** Automatic `thin` / `balanced` / `guided` harness profiles by model class (with manual override in Settings), stable prompt-cache prefixes across multi-step runs, resource pacing signals, and self-audit diagnostics (`/prompt-audit`, `/harness-audit`).
- **Sandboxed `Code Mode RW` & async shell:** Batched file edits and reads with audit logging and atomic rollback on error, plus explicit background shell handles (`async_after_ms`, `async_handle`, `stop_handle`).
- **Stronger agent acceptance & provider contracts:** Single settled receipt per streaming attempt (no duplicate tool answers on interruption), preserved signed continuation packets for Claude and Gemini, honest Desk budget status (configured vs active, overrun, unknown usage, unsaved writes), and hardened checkpoint/recovery handling.
- **Data durability & profile migration:** Encrypted Undo snapshots without plaintext fallback, verified history migrations, single-pass note reconciliation, sparse-digest protection, and fail-closed `%APPDATA%\1code` → `%APPDATA%\onlyone` profile migration that never hides legacy chats behind empty or startup-only target folders.
- **Desk, Mods & Plugins improvements:** Unified read-only check cards across Chat and Desk, single-use local proposals, honest assembly/readiness/human-review states, safe `.desk` transfer without auto-run, separated plugin profile approval vs runtime state, and modularized main process (`12,782` lines across extracted domains).
- **Release & compliance updates:** Complete third-party notices covering all locked desktop npm dependencies and all 38 external Rust crates (`onlyone-fs` and `onlyone-sandbox`), plus a two-job Windows CI workflow with mandatory Rust helper SHA-256 approval.

## Installation

- **Windows Installer (`onlyone-Setup-1.5.0.exe`):** Recommended for most users. Installs into `%LOCALAPPDATA%\Programs\onlyone` (or your chosen directory) without modifying user data in `%APPDATA%\onlyone`. Supports automatic update checks via GitHub Releases (`latest.yml`).
- **Portable (`onlyone-1.5.0-portable-windows.zip`):** Extract `onlyone-1.5.0-portable.exe` from the archive and run directly. Portable builds update manually and do not run the in-place installer updater.

## Notes

- **Digital signature:** Windows executables are **unsigned** (no Authenticode certificate). Windows SmartScreen may display a warning on first launch.
- **Verify downloads:** Check `SHA256SUMS.txt` and ensure `onlyone-Setup-1.5.0.exe` matches `latest.yml` (`SHA-512`).
- **Data & privacy:** All user history, settings and API keys remain local in `%APPDATA%\onlyone` (encrypted with OS `safeStorage`). External requests go only to your configured AI providers and GitHub Releases update checks when enabled.
- **Release status:** See `docs/RELEASE-STATUS.md` in the repository for exact verification evidence, test coverage and known boundaries.

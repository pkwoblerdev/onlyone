# Releases / Выпуски

Installers and portable builds are not stored in the Git repository. When published, download them from the repository's [Releases page](https://github.com/pkwoblerdev/onlyone/releases).

The **1.5.0** source candidate is staged from revision `40421c4` (see [candidate metadata](candidates/1.5.0-40421c4/manifest.json) and [draft release notes](candidates/1.5.0-40421c4/RELEASE-NOTES.md)). Windows executables are built through the two-job CI workflow (`.github/workflows/windows-release.yml`: `attest-rust-only` → `package-approved` with mandatory Rust SHA-256 approval) and remain unsigned. See [RELEASE-STATUS.md](../docs/RELEASE-STATUS.md) and [GITHUB-UPDATES.md](../docs/GITHUB-UPDATES.md) for verification gates and limitations.

Установщики и portable-сборки не хранятся в Git-репозитории. После публикации их можно скачать на странице [Releases](https://github.com/pkwoblerdev/onlyone/releases).

Кандидат **1.5.0** подготовлен из ревизии `40421c4` (метаданные — [candidates/1.5.0-40421c4/manifest.json](candidates/1.5.0-40421c4/manifest.json), описание — [RELEASE-NOTES.md](candidates/1.5.0-40421c4/RELEASE-NOTES.md)). Windows-сборки формируются двухэтапным CI-процессом (`.github/workflows/windows-release.yml`) с обязательным одобрением хэшей Rust-помощников и не имеют цифровой подписи Authenticode. Проверки и оставшиеся ограничения описаны в [статусе выпуска](../docs/RELEASE-STATUS.md) и [инструкции по обновлениям](../docs/GITHUB-UPDATES.md).

Portable archives contain the standalone portable executable; extract the archive before running it. Portable builds do not install updates automatically. / Архив portable содержит отдельный исполняемый файл; перед запуском распакуйте архив. Portable-версия не устанавливает обновления автоматически.

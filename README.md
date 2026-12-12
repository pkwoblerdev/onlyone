# onlyone

**onlyone** is a Windows workspace for working on software with AI. Open a project, give an agent a task, and review the files and commands involved in its work.

[Русская версия](#русский) · [Contributing](docs/CONTRIBUTING.md) · [Security](SECURITY.md) · [Privacy](PRIVACY.md) · [License](LICENSE)

## What you can do

- Work with an adaptive coding agent (`thin` / `balanced` / `guided` profiles), prompt-cache stability, sandboxed `Code Mode RW` with atomic rollback, and structured change review.
- Use the **Design** workspace for interfaces and live previews, plus **Desk**, **Mods** (reusable UI blocks and templates), and optional **Plugins**.
- Run supported tasks from the Windows command line; see the [CLI guide](docs/CLI.md).
- Connect configured external AI services and MCP tools with encrypted local credential storage and verified per-attempt token accounting.
- Work in Russian or English and choose a light or dark theme.

Available capabilities depend on the selected service, permissions and settings. External services can have separate requirements, limits and charges.

## Project development

onlyone is actively developed. Our priorities include stability, local data durability, lower token overhead, security and clear verification boundaries. Update delivery through GitHub Releases is included for installed Windows builds; code signing and clean-VM cross-version upgrade verification remain part of the release gate.

Feedback, issue reports and contributions help shape the project. Please read the [contribution guide](docs/CONTRIBUTING.md) before opening a pull request.

## Download

Installers and portable builds, when published, appear in [Releases](https://github.com/pkwoblerdev/onlyone/releases). Executable files are built via Windows CI and uploaded separately; they are not committed to the Git source tree.

Version **1.5.0** (`40421c4`) is currently staged as a source candidate awaiting independent Windows CI packaging (`attest-rust-only` → `package-approved`) and clean-Windows upgrade/rollback testing from `v1.3.43`. See the [release status](docs/RELEASE-STATUS.md) and [GitHub updates guide](docs/GITHUB-UPDATES.md).

## Running from source

Install Node.js 24+ and npm, open PowerShell in the repository root, and run:

```powershell
cd source/onlyone-40421c4
npm ci
npm run dev
```

To run the test suite from the same folder, use `npm test`. Some checks open Electron windows and require a Windows desktop session. A skipped test is never treated as passed.

## How the app handles your data

The application runs locally on your computer (`%APPDATA%\onlyone`, migrating legacy `%APPDATA%\1code` profiles safely without deleting data). When you use an external AI provider, your request, conversation context and relevant project content may be sent to that service. Review actions, protect credentials and keep backups. See [PRIVACY.md](PRIVACY.md) for details.

## Repository structure

| Path | Contents |
| --- | --- |
| [`source/`](source/) | Application source, tests and build scripts. The **1.5.0** candidate is in `source/onlyone-40421c4/`. |
| [`docs/`](docs/) | Guides, provider contracts, contribution rules, security information and release status. |
| [`releases/`](releases/) | Candidate metadata and release notes; download published binaries from GitHub Releases. |
| [`LICENSES/`](LICENSES/) | License texts and notices for included npm, font, vendor and Rust components. |
| [`.github/workflows/`](.github/workflows/) | Two-job Windows release build workflow with mandatory Rust SHA-256 approval. |
| [`README.md`](README.md) | Project overview and setup instructions. |
| [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE) | Project license (`Apache-2.0`) and accompanying notices. |
| [`PRIVACY.md`](PRIVACY.md), [`TERMS.md`](TERMS.md), [`SECURITY.md`](SECURITY.md) | Privacy, usage and security information. |
| [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) | Complete third-party notices including desktop npm packages and locked Rust crates. |

## Project documents

- [Contributing and repository rules](docs/CONTRIBUTING.md)
- [Security and vulnerability reporting](SECURITY.md)
- [Usage and licenses](TERMS.md) · [Third-party notices](THIRD-PARTY-NOTICES.md)
- [Release status](docs/RELEASE-STATUS.md) · [Provider contracts](docs/PROVIDER-CONTRACTS.md) · [Command-line guide](docs/CLI.md)

The project source is available under the [Apache License 2.0](LICENSE), where applicable. Third-party materials retain their own notices and licenses.

---

<a id="русский"></a>
## Русский

**onlyone** — настольное рабочее пространство для Windows, которое помогает работать над программами с ИИ. Откройте папку проекта, поставьте агенту задачу и проверяйте файлы и команды, с которыми он работает.

### Возможности

- Адаптивный агентный цикл (профили `thin` / `balanced` / `guided`), стабильный префиксный кэш, песочница `Code Mode RW` с атомарным откатом и обзор изменений.
- Пространство **Design** для интерфейсов и живого предпросмотра, а также **Desk**, **Mods** (блоки и шаблоны) и опциональные **Plugins**.
- Задачи через командную строку Windows — подробнее в [руководстве CLI](docs/CLI.md).
- Подключение внешних ИИ-провайдеров и инструментов MCP с локальным шифрованием данных и честным попопыточным учётом токенов.
- Русский и английский языки, светлая и тёмная темы.

Доступные возможности зависят от выбранного сервиса, разрешений и настроек. У внешних сервисов могут быть свои условия, ограничения и стоимость.

### Скачать

Установщик и portable-версия после публикации находятся в разделе [Releases](https://github.com/pkwoblerdev/onlyone/releases). Исполняемые файлы не хранятся в Git-репозитории.

Версия **1.5.0** (`40421c4`) подготовлена как чистый исходный кандидат перед защищённой сборкой в Windows CI (`attest-rust-only` → `package-approved`) и проверкой установки/обновления с `v1.3.43` и отката на чистой Windows. Подробности и ограничения — в [статусе выпуска](docs/RELEASE-STATUS.md) и [инструкции по обновлениям](docs/GITHUB-UPDATES.md).

### Запуск из исходников

Установите Node.js 24+ и npm, откройте PowerShell в корне репозитория и выполните:

```powershell
cd source/onlyone-40421c4
npm ci
npm run dev
```

Для запуска тестов в этой же папке используйте `npm test`. Некоторые проверки открывают окна Electron и требуют сеанс Windows. Пропущенный тест не считается пройденным.

### Структура репозитория

| Путь | Что внутри |
| --- | --- |
| [`source/`](source/) | Исходники приложения, тесты и скрипты сборки. Кандидат **1.5.0** находится в `source/onlyone-40421c4/`. |
| [`docs/`](docs/) | Руководства, контракты провайдеров, правила участия, безопасность и статус выпуска. |
| [`releases/`](releases/) | Манифесты кандидатов и заметки к выпуску; готовые сборки скачиваются через GitHub Releases. |
| [`LICENSES/`](LICENSES/) | Тексты лицензий для npm, шрифтов, встроенных библиотек и Rust-крейтов. |
| [`.github/workflows/`](.github/workflows/) | Двухэтапная сборка Windows с обязательным одобрением хэшей Rust-помощников. |
| [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) | Полная ведомость сторонних компонентов и зависимостей (npm + Rust). |

Исходный код проекта распространяется по [Apache License 2.0](LICENSE) там, где эта лицензия применима. Для сторонних материалов действуют собственные лицензии и уведомления.

# onlyone

[**Download for Windows**](https://github.com/pkwoblerdev/onlyone/releases/latest) · [All releases](https://github.com/pkwoblerdev/onlyone/releases) · [Report an issue](https://github.com/pkwoblerdev/onlyone/issues/new) · [Русский](#русский) [![GitHub stars](https://img.shields.io/github/stars/pkwoblerdev/onlyone?style=flat&color=e99360)](https://github.com/pkwoblerdev/onlyone#top)

onlyone is a Windows app for working on code with AI agents. Open a project folder, choose a model and ask the agent to trace a bug. You can inspect the files it reads, decide which commands it can run and review its edits.

[![onlyone 1.6 beta shows how to keep a catalog filter in the URL](docs/tour/en-chat.webp)](docs/tour/screens/en-chat.png)

*Preview of [1.6.0-beta](#a-look-at-16) with sample data. The current release is [1.5.0](https://github.com/pkwoblerdev/onlyone/releases/tag/v1.5.0).*

## Get started with 1.5

Download the [Windows installer](https://github.com/pkwoblerdev/onlyone/releases/download/v1.5.0/onlyone-Setup-1.5.0.exe) for automatic updates, or extract the [portable ZIP](https://github.com/pkwoblerdev/onlyone/releases/download/v1.5.0/onlyone-1.5.0-portable-windows.zip) and run the EXE inside. Portable builds update manually. The [1.5.0 release notes](https://github.com/pkwoblerdev/onlyone/releases/tag/v1.5.0) cover installation and the Windows warning about unsigned builds.

In Settings, open Providers and keys. Add your provider, select a model and open a project folder. Try a question that leaves your files untouched.

> Find where this project reads its configuration. Show me the file paths and explain which settings take priority. Don’t change anything.

Use Design to preview an interface before you build it. Once you start editing, run tests in the background and follow the log. In Code Mode, if one edit in a batch fails, onlyone rolls back the file changes in that batch. [See the Windows CLI guide](docs/CLI.md) to run a task from PowerShell.

If a model needs more guidance, you can switch between `thin`, `balanced` and `guided` in Settings. When a provider doesn’t report token usage, onlyone marks it as unconfirmed.

## A look at 1.6

The beta is still in development. Click any panel to see the full app window. The chats and measurements are examples.

[![The Atlas project plan shows two completed steps, the current step and the chat’s token usage](docs/tour/en-plan.webp)](docs/tour/screens/en-chat.png)

The catalog used to lose its color filter on reload. Now the URL includes the selected color. The next step is to check the browser’s Back button. The [project plan](docs/tour/screens/en-projects.png) stays beside the chat, and the context panel shows how much room the model has left.

[![Two chats open side by side, one about catalog filters and one about search latency](docs/tour/en-split.webp)](docs/tour/screens/en-split.png)

Keep the code open on the left while you look at search performance on the right. When you switch chats, your draft, quoted text and pending attachments stay with the conversation where you left them.

[![Desk shows a search latency chart beside the CSV measurements](docs/tour/en-desk.webp)](docs/tour/screens/en-desk.png)

On Desk, compare the curves with the numbers behind them. Select `JSON` to inspect the chart data or `CSV` to see the raw rows. The example compares a full scan with an index on the same catalog.

[![The Extensions tab lists available MCP connections](docs/tour/en-mcp.webp)](docs/tour/screens/en-mcp-light.png)

Open Extensions to find skills, plugins and MCP servers. MCP lets an agent use tools from services you connect. Choose “Set up” next to a service to see what it needs.

## Your data

onlyone stores your profile in `%APPDATA%\onlyone` and can migrate an older `%APPDATA%\1code` profile. Back up your profile and projects before upgrading. An external provider may receive your prompt, chat context and relevant project files. Each service sets its own limits and prices. [Privacy](PRIVACY.md) · [Provider details](docs/PROVIDER-CONTRACTS.md) · [Updates](docs/GITHUB-UPDATES.md)

## Run 1.5 from source

With Node.js 24 or later and npm installed, run these commands in PowerShell.

```powershell
git clone https://github.com/pkwoblerdev/onlyone.git
cd onlyone/source/onlyone-40421c4
npm ci
npm run dev
```

Run `npm test` in the same folder. Some tests open Electron windows and require a Windows desktop session. [Source snapshots](source/) · [Build workflow](.github/workflows/) · [Release records](releases/) · [Contributing](docs/CONTRIBUTING.md)

If onlyone helped you solve a problem, [give the project a star](https://github.com/pkwoblerdev/onlyone#top). To [report a bug](https://github.com/pkwoblerdev/onlyone/issues/new), include the version and steps to reproduce it. Keep keys, private files and sensitive vulnerability details out of public issues. Read the [security policy](SECURITY.md) first.

The project source uses the [Apache License 2.0](LICENSE) where applicable. [Notice](NOTICE) · [Terms](TERMS.md) · [Third-party notices](THIRD-PARTY-NOTICES.md) · [Licenses](LICENSES/)

## Русский

[**Скачать для Windows**](https://github.com/pkwoblerdev/onlyone/releases/latest) · [Все версии](https://github.com/pkwoblerdev/onlyone/releases) · [Сообщить об ошибке](https://github.com/pkwoblerdev/onlyone/issues/new) · [English](#onlyone)

В onlyone вы работаете над кодом вместе с ИИ-агентом. Откройте папку проекта в Windows, выберите модель и попросите найти причину ошибки. Вы увидите, какие файлы агент читает, сможете ограничить запуск команд и проверить правки.

[![В чате onlyone 1.6 агент показывает, как сохранить фильтр каталога в ссылке](docs/tour/en-chat.webp)](docs/tour/screens/en-chat.png)

*На снимке [1.6.0-beta](#что-готовим-к-версии-16) с учебными данными. Сейчас можно скачать [версию 1.5.0](https://github.com/pkwoblerdev/onlyone/releases/tag/v1.5.0).*

### Как начать работу в версии 1.5

Для автоматических обновлений скачайте [установщик для Windows](https://github.com/pkwoblerdev/onlyone/releases/download/v1.5.0/onlyone-Setup-1.5.0.exe). Если хотите обойтись без установки, распакуйте [ZIP-архив с переносной версией](https://github.com/pkwoblerdev/onlyone/releases/download/v1.5.0/onlyone-1.5.0-portable-windows.zip) и запустите EXE. Эту версию нужно обновлять вручную. У сборок пока нет цифровой подписи, поэтому Windows может показать предупреждение. Подробнее в [описании выпуска 1.5.0](https://github.com/pkwoblerdev/onlyone/releases/tag/v1.5.0).

В настройках найдите раздел «Провайдеры и ключи». Подключите провайдера, выберите модель и откройте папку проекта. Для начала дайте агенту задачу, которая не требует правок.

> Найди, откуда проект читает настройки. Покажи пути к файлам и объясни, какие значения имеют приоритет. Ничего не меняй.

В разделе «Дизайн» можно посмотреть макет будущего интерфейса. Когда дойдёте до кода, запустите тесты в фоне и следите за выводом команд. Если агент в режиме Code Mode меняет сразу несколько файлов и одна из правок не проходит, onlyone отменяет всю группу правок. Задачи можно запускать и [из PowerShell](docs/CLI.md).

В настройках можно выбрать, насколько подробные инструкции получит модель. Для этого есть три режима `thin`, `balanced` и `guided`. Если провайдер не сообщил расход токенов, onlyone пометит его как неподтверждённый.

### Что готовим к версии 1.6

Мы ещё работаем над бета-версией. Нажмите на панель, чтобы увидеть окно целиком. Переписку и замеры мы подготовили для примера.

[![В плане проекта Atlas выполнены два шага из четырёх. Ниже видно, сколько места осталось в контексте модели](docs/tour/en-plan.webp)](docs/tour/screens/en-chat.png)

После обновления страницы в каталоге сбрасывался фильтр по цвету. Цвет уже добавили в ссылку. Теперь нужно проверить, как работает кнопка «Назад». Текущий шаг [плана проекта](docs/tour/screens/en-projects.png) виден рядом с чатом. Под ним можно посмотреть, сколько токенов ещё доступно модели.

[![В левом чате обсуждают фильтры каталога, в правом сравнивают скорость поиска](docs/tour/en-split.webp)](docs/tour/screens/en-split.png)

Оставьте код фильтра слева, а справа откройте замеры скорости поиска. У каждого чата свой черновик. Если переключиться на другой разговор, цитата и файлы останутся в том чате, где вы их прикрепили.

[![На доске Desk график времени поиска стоит рядом с таблицей замеров](docs/tour/en-desk.webp)](docs/tour/screens/en-desk.png)

На доске Desk можно сверить график с таблицей. В примере видно, как меняется время поиска по мере роста каталога. Оранжевым отмечено время перебора всех товаров, зелёным выделен поиск по индексу. Кнопки JSON и CSV открывают исходные данные.

[![Список подключений MCP в разделе «Расширения»](docs/tour/en-mcp.webp)](docs/tour/screens/en-mcp-light.png)

В «Расширениях» собраны навыки, плагины и серверы MCP. Через MCP агент может работать с инструментами подключённых сервисов. Выберите сервис и нажмите «Настроить», чтобы узнать, что потребуется для подключения.

### Где хранятся данные

onlyone хранит профиль в `%APPDATA%\onlyone` и может перенести старый профиль из `%APPDATA%\1code`. Перед обновлением сделайте резервную копию профиля и проектов. Если вы выбрали внешнего провайдера, он может получить запрос, часть переписки и нужные для задачи файлы. У каждого сервиса свои тарифы и ограничения. [Конфиденциальность](PRIVACY.md) · [Провайдеры](docs/PROVIDER-CONTRACTS.md) · [Обновления](docs/GITHUB-UPDATES.md)

### Запуск версии 1.5 из исходников

Понадобятся Node.js версии 24 или новее и npm. Выполните в PowerShell следующие команды.

```powershell
git clone https://github.com/pkwoblerdev/onlyone.git
cd onlyone/source/onlyone-40421c4
npm ci
npm run dev
```

В той же папке запустите `npm test`. Часть тестов открывает окна Electron, поэтому нужен сеанс Windows с рабочим столом. [Исходники](source/) · [Сборка](.github/workflows/) · [История выпусков](releases/) · [Как внести изменения](docs/CONTRIBUTING.md)

Если onlyone помог вам решить задачу, [поставьте звезду на GitHub](https://github.com/pkwoblerdev/onlyone#top). В [сообщении об ошибке](https://github.com/pkwoblerdev/onlyone/issues/new) укажите версию и опишите, как повторить сбой. Не публикуйте ключи, личные файлы и подробности уязвимостей. Сначала прочитайте [правила безопасности](SECURITY.md).

На исходный код проекта распространяется [лицензия Apache 2.0](LICENSE) там, где она применима. [Авторские права](NOTICE) · [Условия использования](TERMS.md) · [Сторонние компоненты](THIRD-PARTY-NOTICES.md) · [Лицензии](LICENSES/)

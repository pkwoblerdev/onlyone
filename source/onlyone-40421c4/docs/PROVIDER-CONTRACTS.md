# Провайдеры: продолжение вызовов и доступ по плану

Срез публичной документации 12.12.2026. Только локальные проверки; ни один
аккаунт, доступ к модели или право на подписку не проверялся вживую.

## Один ход с инструментами

- **Gemini.** На именованном маршруте Chat Completions возвращаем
  [подпись](https://docs.cloud.google.com/gemini/platform/models/migrate/openai/overview)
  конкретному вызову. [Порядок](https://docs.cloud.google.com/gemini/platform/models/capabilities/thinking/thought-signatures):
  A, B, результат A, результат B. У Gemini 3+ отсутствие подписи первого
  вызова в ответе останавливает шаг до запуска инструментов.
- **Claude Messages.** После сообщения с вызовами идут
  [результаты по ID](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls),
  затем уточнение человека. Ошибку передаём через `is_error`, а не по
  совпадению слов в выводе. Потоковый цикл возвращает исходные
  [блоки thinking и redacted_thinking](https://platform.claude.com/docs/en/build-with-claude/thinking)
  в исходном порядке. Это не включает reasoning в каталоге. Вариант
  signed thinking + tools без потока в этом адаптере не поддерживается.
- Непрозрачные данные не входят в сериализуемую историю. Только тот же
  объект хода, именованный провайдер, официальный URL, локальный профиль,
  модель и те же вызовы могут получить пакет. Смена маршрута, потеря метки
  внутри хода или изменение вызова останавливают продолжение. Между
  перезапусками приложения подписанный обмен не восстанавливается.

## Способы доступа

В этой сборке **для инференса используются API-ключи**, не потребительские
подписки. Общие функции PKCE не являются разрешением. Desktop IPC отвечает
`supported: false`, не начинает логин и не читает сохранённые токены.
Файл и предыдущие настройки не мигрируют и не удаляются; явный локальный
выход остаётся отдельной операцией.

| Путь | Что допускает опубликованный интерфейс | Что ещё не реализовано |
|---|---|---|
| OpenAI | [Открытые и локальные приложения](https://developers.openai.com/siwc/token-sharing-open-source): идентификация и отдельное согласие на использование плана для подходящих запросов Responses API. Для платной/удалённой поставки нужен [согласованный доступ](https://developers.openai.com/siwc/request-client-id). | Подтвердить тип распространения, добавить отдельный Responses-транспорт и [регистрацию](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt) на пользователя и рабочую область: стабильный ID установки, браузер, PKCE, state и nonce, изоляция профилей, отзыв доступа. Не использовать произвольный client ID или Chat Completions. |
| Anthropic | [Вход Claude.ai не разрешён для стороннего клиента](https://code.claude.com/docs/en/legal-and-compliance). Пользователь оригинального Claude Code авторизуется в нём сам. [Linked billing](https://support.claude.com/en/articles/18467148-use-your-claude-platform-account-in-a-third-party-app) относится к организации Console, а не к подписке. | Не предлагать Claude.ai OAuth внутри OnlyOne. Отдельно оценивать поддерживаемые организационные варианты. |
| Gemini | [OAuth проекта API](https://ai.google.dev/gemini-api/docs/oauth) и [desktop OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) не доказывают право оплачивать вызовы из личного Google AI Pro/Ultra. | Нет подтверждённого маршрута списания с такого плана. Не обещать его. |

## Воспроизведение без внешнего API

`node tests/fixtures/provider-packets.cjs` использует реальные адаптеры и
парсер SSE, подменяя только транспорт и локальные действия. Проверяет
повторный JSON-запрос, результат B раньше A, прерывание пользователем,
ошибки, чтение C, смену маршрута и потерю подписей. Запускается также
через `node tests/test-provider-anthropic-stub.cjs`.
`node tests/test-subscription-oauth.cjs` проверяет запрет IO у desktop-входа
отдельно от изолированных проверок старых примитивов PKCE.

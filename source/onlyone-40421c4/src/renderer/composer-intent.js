/* Умная строка ввода (макет 18.10, audit.md → «Строка ввода»).
 * Пока человек пишет, под полем одной строкой видно, что агент понял из текста
 * и что из этого выйдет: файлы, ссылки, запуск тестов, права на правки. Строка
 * ничего не отправляет и ничего не решает — она только читает текст.
 *
 * Чистая часть (`readIntent`) не знает про окно; `create` рисует теги в
 * переданный элемент через DOM, без innerHTML: текст человека не разметка.
 */
(function (root) {
  'use strict'

  const FILE_RE = /(?:^|[\s(«"])((?:[\w.-]+[\\/])*[\w.-]+\.(?:js|cjs|mjs|ts|tsx|jsx|css|html|json|md|py))(?=$|[\s,.;:!?)»"])/g
  const URL_RE = /https?:\/\/([^\s/]+)[^\s]*/g
  const EDIT_RE = /почин|исправ|поправ|добав|удал|переимен|сделай|перепиш|\bfix\b|\badd\b|\bremove\b|\brename\b|\brewrite\b/i
  const TESTS_RE = /тест|\btests?\b/i
  const MAX_TAGS = 4

  // Что будет с правками в каждом режиме прав (имена режимов — как в app.js).
  const EDIT_NOTE = Object.freeze({
    manual: 'правки — с вашего согласия',
    acceptEdits: 'правки — сам, команды — с вопросом',
    plan: 'только план, без правок',
    auto: 'всё сам, в этой папке'
  })

  // Теги по тексту: [{ kind: 'file' | 'url' | 'tests' | 'mode', text }].
  function readIntent(text, { mode = 'manual' } = {}) {
    const tags = []
    const source = String(text || '')
    const files = new Set([...source.matchAll(FILE_RE)].map(m => m[1]))
    for (const file of files) tags.push({ kind: 'file', text: file.split(/[\\/]/).pop() })
    const hosts = new Set([...source.matchAll(URL_RE)].map(m => m[1]))
    for (const host of hosts) tags.push({ kind: 'url', text: host })
    if (TESTS_RE.test(source)) tags.push({ kind: 'tests', text: 'запустит тесты' })
    if (EDIT_RE.test(source) && EDIT_NOTE[mode]) tags.push({ kind: 'mode', text: EDIT_NOTE[mode] })
    return tags.slice(0, MAX_TAGS)
  }

  // Строка состояния, когда ход идёт: она важнее тегов.
  function liveNote(text, { pendingAsk = false } = {}) {
    if (!String(text || '').trim()) return pendingAsk ? 'Ждёт вашего ответа выше' : 'Идёт ход · Esc — остановить'
    return 'Уйдёт уточнением в идущий ход'
  }

  function create({ textarea, host, t = s => s, getMode = () => 'manual', isLive = () => false, hasPendingAsk = () => false, doc = root.document }) {
    function paint(parts) {
      host.textContent = ''
      parts.forEach((part, index) => {
        if (index) {
          const sep = doc.createElement('span')
          sep.className = 'sep'
          sep.textContent = '·'
          host.appendChild(sep)
        }
        const tag = doc.createElement('span')
        tag.className = 'tag'
        tag.dataset.kind = part.kind
        tag.textContent = part.kind === 'file' || part.kind === 'url' ? part.text : t(part.text)
        host.appendChild(tag)
      })
    }

    function refresh() {
      const text = textarea.value
      if (isLive()) {
        host.textContent = t(liveNote(text, { pendingAsk: hasPendingAsk() }))
        host.classList.add('hot')
        return
      }
      host.classList.remove('hot')
      paint(readIntent(text, { mode: getMode() }))
    }

    textarea.addEventListener('input', refresh)
    refresh()
    return Object.freeze({ refresh })
  }

  const api = Object.freeze({ readIntent, liveNote, create, EDIT_NOTE })
  if (typeof module === 'object' && module.exports) module.exports = api
  else root.OnlyoneComposerIntent = api
})(typeof window === 'object' ? window : globalThis)

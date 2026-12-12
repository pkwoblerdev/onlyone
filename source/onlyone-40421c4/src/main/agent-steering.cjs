'use strict'

// В одном ходе несколько независимых историй: ведущий, параллельные исполнители,
// затем новая история ведущего. Чтение одной не должно опустошать остальные.
function createSteering() {
  const boxes = new Map()

  function mailbox(requestId) {
    let box = boxes.get(requestId)
    if (!box) {
      box = { items: [], cursors: new WeakMap(), holders: 0, turns: 0, steps: new Set() }
      boxes.set(requestId, box)
    }
    return box
  }

  // Держим историю и между раздачей, исполнением и приёмкой. Пока нет
  // подписчиков, post возвращает false: окно сохранит новое сообщение само.
  async function withTurn(requestId, run) {
    if (!requestId) return run()
    const box = mailbox(requestId)
    box.turns++
    try { return await run() }
    finally {
      if (--box.turns === 0 && !box.holders) boxes.delete(requestId)
    }
  }

  function open(requestId) {
    if (requestId) mailbox(requestId).holders++
  }

  function close(requestId) {
    const box = boxes.get(requestId)
    if (!box || !box.holders) return
    if (--box.holders === 0) {
      box.steps.clear()
      if (!box.turns) boxes.delete(requestId)
    }
  }

  function post({ requestId, text, force } = {}) {
    const box = requestId && boxes.get(requestId)
    const clean = String(text || '').trim()
    if (!box?.holders || !clean) return false
    box.items.push(Object.freeze({ text: clean, force: Boolean(force) }))
    if (force) for (const ctrl of [...box.steps]) ctrl.abort('forced_by_user')
    return true
  }

  // Ключ — стабильный массив messages конкретного цикла, а не переиспользуемый
  // индекс модели. Слабая ссылка не удерживает историю завершившегося помощника.
  function drain(requestId, history) {
    const box = boxes.get(requestId)
    if (!box?.holders) return []
    const reader = history || box
    const from = box.cursors.get(reader) || 0
    box.cursors.set(reader, box.items.length)
    return box.items.slice(from)
  }

  function beginStep(requestId, controller) {
    const box = boxes.get(requestId)
    if (!box?.holders) return () => {}
    box.steps.add(controller)
    return () => { box.steps.delete(controller) }
  }

  return { withTurn, open, close, post, drain, beginStep }
}

module.exports = { createSteering }

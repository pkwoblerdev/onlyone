/* Автоматическая память проекта между чатами («Мудрость проекта») на странице «Проекты». */
(function (root) {
  'use strict'

  const KIND_LABEL = {
    command: 'команда',
    convention: 'правило',
    pitfall: 'ловушка',
    fact: 'факт'
  }

  function create(deps) {
    const K = root.OnlyoneMk
    const { t, esc, B, L, IX, SW, GRP, INP } = K
    const host = deps.host
    const cache = new Map() // projectId -> { state, autoLearn, items }
    let activeProjectId = null
    let adding = false
    let busy = false

    const box = () => host.querySelector('#pjWisdom')

    async function load(projectId) {
      const prev = cache.get(projectId)
      cache.set(projectId, { state: 'loading', autoLearn: prev ? prev.autoLearn : true, items: prev?.items || [] })
      let r
      try { r = await root.electronAPI.wisdomList(projectId) } catch { r = { ok: false } }
      cache.set(projectId, r?.ok
        ? { state: 'ready', autoLearn: r.autoLearn !== false, items: r.items || [] }
        : { state: 'error', autoLearn: true, items: [] })
      const project = deps.project()
      if (project && project.id === projectId) paint(project)
    }

    function row(project, item) {
      const kindText = t(KIND_LABEL[item.kind] || 'факт')
      const hits = item.hits > 1 ? `<span class="num">${esc(t('повторов: %s', item.hits))}</span>` : ''
      const source = item.source?.by === 'human' ? t('добавлено вами') : t('собрано автоматически')
      const pinTip = item.pinned ? t('Открепить') : t('Закрепить')
      return `<div class="row tight ws-row" data-id="${esc(item.id)}"><div>` +
        `<div class="row-t">${esc(item.text)}</div>` +
        `<div class="ws-meta"><span class="ws-kind" data-kind="${esc(item.kind)}">${esc(kindText)}</span><span>${esc(source)}</span>${hits}</div>` +
        `</div><div class="row-c">` +
        IX('pin', pinTip, { x: 'wspin', cls: item.pinned ? 'ws-pin on' : 'ws-pin', attrs: ` data-id="${esc(item.id)}" data-pin="${item.pinned ? '0' : '1'}"`, tip: pinTip }) +
        IX('trash', t('Удалить заметку'), { x: 'wsdel', attrs: ` data-id="${esc(item.id)}"`, tip: t('Удалить') }) +
        `</div></div>`
    }

    function formHtml() {
      return `<form class="ws-form" novalidate aria-label="${esc(t('Новая заметка памяти'))}">` +
        `<div class="ws-form-row">` +
        `<select class="field" id="wsKind" aria-label="${esc(t('Тип заметки'))}">` +
        `<option value="fact">${esc(t('факт'))}</option>` +
        `<option value="convention">${esc(t('правило'))}</option>` +
        `<option value="command">${esc(t('команда'))}</option>` +
        `<option value="pitfall">${esc(t('ловушка'))}</option>` +
        `</select>` +
        INP('wsText', { max: 220, ph: t('Например: тесты запускаются через npm test') }) +
        `</div><div class="pj-edit-acts">` +
        B(esc(t('Отмена')), { sm: true, x: 'wscancel' }) +
        B(esc(t('Сохранить')), { sm: true, kind: 'primary', type: 'submit' }) +
        `</div></form>`
    }

    function body(project) {
      const entry = cache.get(project.id)
      const items = entry?.items || []
      const auto = entry ? entry.autoLearn !== false : true
      const sub = items.length ? t('заметок: %s', items.length) : t('собирается между чатами')
      let html = `<div class="ws-head">${GRP(esc(t('Память проекта')), esc(sub))}` +
        `<label class="row-c" title="${esc(t('Автоматически запоминать факты и команды после ходов'))}">` +
        `<span class="kb-meta">${esc(t('Автообучение'))}</span>${SW(auto, t('Автообучение'), { x: 'wsauto' })}</label></div>`
      if (!entry || (entry.state === 'loading' && !items.length)) return html + `<p class="ls-note" role="status">${esc(t('Загружаю память проекта…'))}</p>`
      if (entry.state === 'error') return html + `<div class="pj-none" role="alert"><span>${esc(t('Не удалось загрузить память проекта.'))}</span>${L(esc(t('Повторить')), { accent: true, x: 'wsretry' })}</div>`
      if (adding) html += formHtml()
      if (items.length) html += `<div class="list ws-list">${items.map(i => row(project, i)).join('')}</div>`
      else if (!adding) html += `<div class="pj-none"><span>${esc(t('Память пока пуста. После успешных проверок, сбоев и соглашений в чатах этого проекта сюда попадут ключевые факты.'))}</span></div>`
      const foot = (adding ? '' : L(esc(t('Добавить заметку')), { icon: 'plus', accent: !items.length, x: 'wsnew' })) +
        (items.length ? L(esc(t('Очистить память')), { icon: 'trash', x: 'wsclear' }) : '')
      if (foot) html += `<div class="pj-foot ws-foot">${foot}</div>`
      return html
    }

    function paint(project) {
      const el = box()
      if (!el || el.dataset.project !== project.id) return
      el.innerHTML = body(project)
    }

    function section(project) {
      if (project.id !== activeProjectId) {
        activeProjectId = project.id
        adding = false
      }
      if (!cache.has(project.id)) {
        cache.set(project.id, { state: 'loading', autoLearn: true, items: [] })
        queueMicrotask(() => load(project.id))
      }
      return `<section class="ws" id="pjWisdom" data-project="${esc(project.id)}">${body(project)}</section>`
    }

    async function click(x, el) {
      const project = deps.project()
      if (!project || busy) return false
      if (x === 'wsretry') { load(project.id); return true }
      if (x === 'wsnew') { adding = true; paint(project); box()?.querySelector('#wsText')?.focus(); return true }
      if (x === 'wscancel') { adding = false; paint(project); return true }
      if (x === 'wsauto') {
        const cur = cache.get(project.id)?.autoLearn !== false
        busy = true
        try {
          const r = await root.electronAPI.wisdomSetAuto(project.id, !cur)
          if (r?.ok) {
            const e = cache.get(project.id) || { state: 'ready', items: [] }
            e.autoLearn = r.autoLearn
            cache.set(project.id, e)
            paint(project)
          }
        } finally { busy = false }
        return true
      }
      if (x === 'wspin') {
        const id = el.dataset.id
        const pinned = el.dataset.pin === '1'
        busy = true
        try {
          const r = await root.electronAPI.wisdomPin(project.id, id, pinned)
          if (r?.ok) await load(project.id)
        } finally { busy = false }
        return true
      }
      if (x === 'wsdel') {
        const id = el.dataset.id
        busy = true
        try {
          const r = await root.electronAPI.wisdomRemove(project.id, id)
          if (r?.ok) await load(project.id)
        } finally { busy = false }
        return true
      }
      if (x === 'wsclear') {
        const msg = t('Очистить память проекта? Все сохранённые заметки будут удалены.')
        const ok = typeof deps.confirm === 'function'
          ? await deps.confirm(msg, t('Очистить'))
          : (typeof root.confirm === 'function' ? root.confirm(msg) : true)
        if (!ok) return true
        busy = true
        try {
          const r = await root.electronAPI.wisdomClear(project.id)
          if (r?.ok) await load(project.id)
        } finally { busy = false }
        return true
      }
      return false
    }

    async function submit(e) {
      const form = e.target.closest('.ws-form')
      if (!form || busy) return false
      e.preventDefault()
      const project = deps.project()
      if (!project) return true
      const text = form.querySelector('#wsText')?.value?.trim() || ''
      const kind = form.querySelector('#wsKind')?.value || 'fact'
      if (!text) { deps.toast(t('Введите текст заметки'), true); return true }
      busy = true
      try {
        const r = await root.electronAPI.wisdomAdd(project.id, { kind, text, pinned: true })
        if (r?.ok) { adding = false; await load(project.id) }
        else deps.toast(t('Не удалось сохранить заметку'), true)
      } finally { busy = false }
      return true
    }

    return { section, click, submit }
  }

  root.OnlyoneProjectWisdom = { create }
})(window)

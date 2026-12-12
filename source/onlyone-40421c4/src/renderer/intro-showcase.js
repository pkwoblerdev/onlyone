// Изолированный офлайн-пример. Показом и дальнейшим опросником управляет onboarding.js.
(function () {
  'use strict'

  // Иллюстрация принадлежит примеру: не iframe и не результат из истории.
  function artwork () {
    const rings = Array.from({ length: 22 }, (_, i) =>
      `<circle cx="191" cy="298" r="${64 + i * 3.25}" opacity="${i % 5 === 0 ? 0.42 : 0.19}"/>`).join('')
    const waves = Array.from({ length: 10 }, (_, i) =>
      `<path d="M-40 ${302 + i * 12} q38 -12 76 0 t76 0 t76 0 t76 0 t76 0 t76 0" transform="translate(${-i * 3} 0)" stroke-width="${2 + i * .86}"/>`).join('')
    return `<svg class="isv-poster" viewBox="0 0 320 400" aria-hidden="true">
      <rect width="320" height="400" fill="var(--isv-paper)"/>
      <path d="M20 42H300" stroke="currentColor"/>
      <text x="20" y="31" data-label="concert"></text>
      <text x="300" y="31" text-anchor="end" data-label="date"></text>
      <g class="isv-type">
        <text x="16" y="92" data-label="jazz"></text><text x="16" y="141" data-label="sea"></text>
      </g>
      <g class="isv-gulls" fill="none" stroke="var(--isv-sunset)" stroke-linecap="round" stroke-width="3">
        <path d="M216 71q10 -4 17 2q2 -10 14 -14M252 87q7 -4 13 0q1 -7 9 -10M275 65q5 -2 9 2q1 -5 7 -6"/>
      </g>
      <g class="isv-record">
        <circle cx="191" cy="298" r="141" fill="currentColor"/>
        <g fill="none" stroke="var(--isv-paper)" stroke-width=".8">${rings}</g>
        <circle cx="191" cy="298" r="56" fill="var(--isv-sunset)"/>
        <circle cx="191" cy="298" r="5" fill="currentColor"/>
      </g>
      <path d="M0 302H320V400H0Z" fill="var(--isv-sunset)"/>
      <g class="isv-waves" stroke="currentColor" fill="none">${waves}</g>
    </svg>`
  }

  function build (dialog, update, firstRun, version, t) {
    // Только статическая разметка; версия и все переводы задаются как текст.
    dialog.innerHTML = `
      <header class="isv-head">
        <span class="isv-mark" aria-hidden="true"></span>
        <h1 id="isvTitle" tabindex="-1" autofocus></h1>
        <span class="isv-version"></span>
      </header>
      <div class="isv-stage" role="group">
        <div class="isv-story">
          <div class="isv-thread">
            <div class="isv-request">
              <span data-label="ask"></span><i class="isv-caret" aria-hidden="true"></i>
            </div>
            <div class="isv-result">
              <span class="isv-mark" aria-hidden="true"></span>
              <p data-label="answer"></p>
              <button type="button" class="isv-preview" data-intro-action="preview" aria-controls="isvCover">
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                  <rect x="2.5" y="3.5" width="15" height="13" rx="2.25"/><path d="M10 4v12"/>
                </svg>
                <span></span>
              </button>
            </div>
          </div>
          <div class="isv-art">
            <div id="isvCover" role="img">${artwork()}</div>
          </div>
        </div>
      </div>
      <footer class="isv-foot">
        <div class="isv-controls">
          <button type="button" data-intro-action="play">
            <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path class="isv-stop" d="M7 4.5v11m6-11v11" stroke-width="2.5"/>
              <path class="isv-play" d="M6 4l9 6-9 6Z" fill="currentColor"/>
              <path class="isv-replay" d="M3.5 9a6.6 6.6 0 1 1 1.4 5M3.5 4.5V9h4.4"/>
            </svg>
          </button>
          <div class="isv-duration" aria-hidden="true"><div></div></div>
        </div>
        <span id="isvNote"></span>
        <div class="isv-actions">
          <button type="button" data-intro-action="dismiss"></button>
          ${firstRun ? '<button type="button" data-intro-action="start" class="isv-primary"></button>' : ''}
        </div>
      </footer>`

    const find = sel => dialog.querySelector(sel)
    const title = update ? t('onlyone обновлён') : firstRun ? t('Добро пожаловать в onlyone') : t('Пример работы в onlyone')
    find('#isvTitle').textContent = title
    const release = find('.isv-version')
    if (update && version) release.textContent = String(version)
    else release.remove()
    find('.isv-stage').setAttribute('aria-label', t('Предпросмотр из чата'))
    find('#isvNote').textContent = t('Пример без отправки в чат.')
    find('#isvCover').setAttribute('aria-label', t('Афиша «Джаз у моря», 21 июня. Виниловая пластинка на закате над волнами.'))
    find('[data-intro-action="dismiss"]').textContent = firstRun ? t('Пропустить') : t('Продолжить работу')
    if (firstRun) find('.isv-primary').textContent = t('Настроить onlyone')
    else find('[data-intro-action="dismiss"]').classList.add('isv-primary')
    const copy = {
      ask: t('Сделай афишу «Джаз у моря» на 21 июня.'),
      answer: t('Готово. Вместо солнца над морем — виниловая пластинка.'),
      concert: t('Концерт'), date: t('21 июня'), jazz: t('Джаз'), sea: t('у моря')
    }
    for (const node of dialog.querySelectorAll('[data-label]')) node.textContent = copy[node.dataset.label]
    const logo = document.getElementById('appGlyph')
    if (logo) {
      for (const spot of dialog.querySelectorAll('.isv-mark')) {
        const glyph = logo.cloneNode(true)
        glyph.removeAttribute('id')
        glyph.removeAttribute('class')
        spot.appendChild(glyph)
      }
    }
  }

  // Одна шкала времени для всех слоёв. Отмена уничтожает и отложенные кадры,
  // и их обработчики: после выхода они не касаются следующего открытия.
  function film (dialog, t, signal) {
    const find = sel => dialog.querySelector(sel)
    const preview = find('.isv-preview')
    const cover = find('#isvCover')
    const reply = find('.isv-result')
    const play = find('[data-intro-action="play"]')
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const clips = []
    const ease = 'cubic-bezier(.22, 1, .36, 1)'
    const small = { transform: 'translate(-10%, -19%) scale(.98)', clipPath: 'circle(27% at 60% 70%)' }
    const large = { transform: 'none', clipPath: 'circle(105% at 60% 70%)' }
    const reduced = () => media.matches || !dialog.animate
    const cancel = () => {
      for (const clip of clips.splice(0)) {
        clip.onfinish = null
        clip.cancel()
      }
    }
    function animate (node, frames, duration, delay = 0, easing = ease) {
      const fx = node.animate(frames, { duration, delay, easing, fill: 'backwards' })
      clips.push(fx)
      return fx
    }
    function scene (name) {
      const open = name === 'preview'
      dialog.dataset.scene = name
      reply.inert = name === 'prompt'
      preview.disabled = reply.inert
      preview.setAttribute('aria-expanded', String(open))
      preview.querySelector('span').textContent = open ? t('Свернуть предпросмотр') : t('Открыть предпросмотр')
      cover.setAttribute('aria-hidden', String(!open))
      Object.assign(cover.style, open ? large : small)
    }
    function playback (state) {
      dialog.dataset.playback = state
      const title = state === 'playing' ? t('Приостановить пример')
        : state === 'paused' ? t('Продолжить пример') : t('Повторить пример')
      play.title = title
      play.setAttribute('aria-label', title)
    }
    function begin () {
      cancel()
      if (reduced()) {
        scene('preview')
        playback('done')
        const controls = find('.isv-controls')
        if (controls.contains(document.activeElement)) preview.focus({ preventScroll: true })
        controls.hidden = true
        return
      }
      scene('prompt')
      playback('playing')
      const ask = find('.isv-request')
      const center = (reply.offsetHeight + parseFloat(getComputedStyle(ask.parentElement).rowGap)) / 2
      const composer = getComputedStyle(ask)
      const glow = composer.getPropertyValue('--focus').trim()
      animate(ask, [
        { transform: `translateY(${center}px)`, boxShadow: `0 0 0 1px ${glow}` },
        { transform: 'none', boxShadow: '0 0 0 0 transparent' }
      ], 460, 1100)
      animate(find('.isv-caret'), [{ opacity: 1 }, { opacity: 0 }], 180, 1030)
      animate(reply, [{ opacity: 0, transform: 'translateY(12px)' }, { opacity: 1, transform: 'none' }], 440, 1500)
      const showButton = animate(preview, [{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], 320, 1850)
      showButton.onfinish = () => scene('result')
      // Пластинка — та же геометрия, что на афише. Раскрывается её окружение,
      // а не новая картинка поверх старой.
      const reveal = animate(cover, [small, large], 820, 3380)
      reveal.onfinish = () => scene('preview')
      animate(find('.isv-gulls'), [{ opacity: 0, transform: 'translate(-8px, 6px)' }, { opacity: 1, transform: 'none' }], 480, 3680)
      const clock = animate(find('.isv-duration div'), [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], 4320, 0, 'linear')
      clock.onfinish = () => {
        scene('preview')
        playback('done')
        cancel()
      }
    }
    function pause () {
      clips.forEach(c => { if (c.playState !== 'finished') c.pause() })
      playback('paused')
    }
    play.addEventListener('click', () => {
      if (dialog.dataset.playback === 'done') begin()
      else if (dialog.dataset.playback === 'playing') pause()
      else {
        clips.forEach(c => { if (c.playState !== 'finished') c.play() })
        playback('playing')
      }
    }, { signal })
    preview.addEventListener('click', () => {
      const open = dialog.dataset.scene !== 'preview'
      const { transform, clipPath } = getComputedStyle(cover)
      cancel()
      scene(open ? 'preview' : 'result')
      playback('done')
      if (!reduced()) animate(cover, [{ transform, clipPath }, open ? large : small], open ? 380 : 240)
    }, { signal })
    media.addEventListener('change', () => {
      if (media.matches) begin()
      else find('.isv-controls').hidden = false
    }, { signal })
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && dialog.dataset.playback === 'playing') pause()
    }, { signal })
    signal.addEventListener('abort', cancel, { once: true })
    begin()
  }

  function show ({ mode = 'welcome', version = '', reopen = false, onDismiss, onStart } = {}) {
    if (!['welcome', 'whats-new'].includes(mode) || !document.body || document.getElementById('introShowcase')) return false
    const dialog = document.createElement('dialog')
    if (!dialog.showModal) return false
    const origin = document.activeElement
    const update = mode === 'whats-new'
    const firstRun = !update && !reopen
    const t = window.onlyoneApp?.t || window.__t || (text => text)
    const controller = new AbortController()
    const { signal } = controller
    dialog.id = 'introShowcase'
    dialog.dataset.mode = update ? 'whats-new' : 'welcome'
    dialog.dataset.reopen = String(Boolean(reopen))
    dialog.setAttribute('aria-labelledby', 'isvTitle')
    dialog.setAttribute('aria-describedby', 'isvNote')

    function finish (start = false) {
      if (signal.aborted) return
      controller.abort()
      if (dialog.open) dialog.close()
      dialog.remove()
      if (origin?.isConnected && document.activeElement !== origin) origin.focus({ preventScroll: true })
      const callback = start && firstRun ? onStart : onDismiss
      callback?.()
    }
    function key (event) {
      if (!dialog.open || !dialog.contains(event.target)) return
      // Иначе Escape закрывает ещё и Настройки, а сочетания уходят в чат.
      event.stopImmediatePropagation()
      if (event.isComposing) return
      if (event.key === 'Escape') {
        event.preventDefault()
        finish()
      } else if (event.key === 'Tab') {
        const controls = [...dialog.querySelectorAll('button:enabled')].filter(el => el.getClientRects().length)
        const first = controls[0]
        const last = controls.at(-1)
        if (!controls.includes(event.target) || event.target === (event.shiftKey ? first : last)) {
          event.preventDefault()
          ;(event.shiftKey ? last : first)?.focus()
        }
      }
    }

    try {
      build(dialog, update, firstRun, version, t)
      dialog.addEventListener('click', event => {
        event.stopPropagation()
        const action = event.target.closest('button')?.dataset.introAction
        if (action === 'start' || action === 'dismiss') finish(action === 'start')
      }, { signal })
      dialog.addEventListener('cancel', e => { e.preventDefault(); finish() }, { signal })
      dialog.addEventListener('close', () => finish(), { signal })
      window.addEventListener('keydown', key, { capture: true, signal })
      document.body.appendChild(dialog)
      dialog.showModal()
      film(dialog, t, signal)
      document.getElementById('introInvite')?.remove()
      return true
    } catch (error) {
      controller.abort()
      if (dialog.open) dialog.close()
      dialog.remove()
      if (origin?.isConnected) origin.focus({ preventScroll: true })
      console.warn('[intro-showcase]', error?.name)
      return false
    }
  }


  // Для обновления — необязательная кнопка в свободной части заголовка.
  // Фокус и текст всех открытых чатов остаются нетронутыми при появлении.
  function invite ({ version = '', onShow, onDismiss } = {}) {
    if (!document.body || document.querySelector('#introShowcase, #introInvite')) return false
    const t = window.onlyoneApp?.t || window.__t || (text => text)
    const bar = document.querySelector('.window-titlebar')
    const note = document.createElement('div')
    note.id = 'introInvite'
    note.setAttribute('role', 'group')
    note.setAttribute('aria-label', [t('onlyone обновлён'), version].filter(Boolean).join(' '))
    note.innerHTML = `<button type="button" data-intro-action="show" aria-haspopup="dialog"><span></span></button>
      <button type="button" data-intro-action="dismiss"><svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M4 4l8 8m0-8-8 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
      </svg></button>`
    note.querySelector('span').textContent = t('Что нового')
    const dismiss = note.lastElementChild
    dismiss.title = t('Продолжить работу')
    dismiss.setAttribute('aria-label', dismiss.title)

    let previous = document.activeElement
    function remember (node) {
      if (node && node !== document.body && !note.contains(node)) previous = node
    }
    function finish (open) {
      if (!note.isConnected) return
      const restore = note.contains(document.activeElement) || document.activeElement === document.body
      note.remove()
      if (restore) {
        const usable = node => node && node !== document.body && node.getClientRects().length &&
          !node.closest('[inert], [hidden], :disabled')
        const target = usable(previous) ? previous : [...document.querySelectorAll('.composer-textarea')].find(usable)
        target?.focus({ preventScroll: true })
      }
      const callback = open ? onShow : onDismiss
      callback?.()
    }
    note.addEventListener('pointerdown', () => remember(document.activeElement))
    note.addEventListener('focusin', e => remember(e.relatedTarget))
    note.addEventListener('click', e => {
      e.stopPropagation()
      const button = e.target.closest('button')
      if (button) finish(button.dataset.introAction === 'show')
    })
    note.addEventListener('keydown', e => {
      if (e.key !== 'Escape' || e.isComposing) return
      e.preventDefault()
      e.stopPropagation()
      finish(false)
    })
    if (bar) bar.insertBefore(note, bar.querySelector(':scope > .window-controls'))
    else document.body.appendChild(note)
    return true
  }

  window.onlyoneIntro = Object.freeze({ show, invite })
})()

/* Right-side dockable slot for AI-created UI widgets and built-in mod blocks.
 * Mounts each custom widget inside an isolated <iframe sandbox="allow-scripts">
 * and streams live telemetry updates via postMessage.
 */
(function (root, factory) {
  'use strict'
  const api = factory(root)
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.OnlyoneWidgetsSlot = api
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict'

  const DEFAULT_PRESETS = [
    {
      id: 'project-review',
      label: 'Разбор проекта',
      skills: [
        { id: 'repo-map', name: 'Карта репозитория', level: 3, xp: 72, maxXp: 100, efficiency: 94, status: 'Эффективен' },
        { id: 'link-trace', name: 'Чтение связей', level: 2, xp: 45, maxXp: 100, efficiency: 88, status: 'Активен' },
        { id: 'code-search', name: 'Поиск по коду', level: 4, xp: 85, maxXp: 100, efficiency: 96, status: 'Эффективен' }
      ]
    },
    {
      id: 'check-and-fix',
      label: 'Проверка и фикс',
      skills: [
        { id: 'test-runner', name: 'Запуск тестов', level: 4, xp: 80, maxXp: 100, efficiency: 95, status: 'Эффективен' },
        { id: 'err-triage', name: 'Разбор ошибок', level: 3, xp: 60, maxXp: 100, efficiency: 91, status: 'Эффективен' },
        { id: 'spot-fix', name: 'Точечный фикс', level: 2, xp: 35, maxXp: 100, efficiency: 86, status: 'Активен' }
      ]
    },
    {
      id: 'ui-and-blocks',
      label: 'Интерфейс и блоки',
      skills: [
        { id: 'design-tokens', name: 'Дизайн-токены', level: 3, xp: 68, maxXp: 100, efficiency: 93, status: 'Эффективен' },
        { id: 'block-craft', name: 'Сборка блоков', level: 3, xp: 55, maxXp: 100, efficiency: 90, status: 'Эффективен' },
        { id: 'ui-verify', name: 'Проверка в окне', level: 2, xp: 40, maxXp: 100, efficiency: 84, status: 'Активен' }
      ]
    },
    {
      id: 'security-audit',
      label: 'Безопасность и аудит',
      skills: [
        { id: 'secret-scan', name: 'Аудит секретов', level: 4, xp: 90, maxXp: 100, efficiency: 98, status: 'Эффективен' },
        { id: 'cmd-sandbox', name: 'Песочница команд', level: 3, xp: 65, maxXp: 100, efficiency: 92, status: 'Эффективен' },
        { id: 'xss-guard', name: 'Проверка XSS', level: 3, xp: 50, maxXp: 100, efficiency: 89, status: 'Активен' }
      ]
    }
  ]

  const BACKEND_TO_PRESET = {
    'project-explore': 'project-review',
    'verify-fix': 'check-and-fix',
    'ui-polish': 'ui-and-blocks',
    'security-audit': 'security-audit'
  }
  const PRESET_TO_BACKEND = {
    'project-review': 'project-explore',
    'check-and-fix': 'verify-fix',
    'ui-and-blocks': 'ui-polish',
    'security-audit': 'security-audit'
  }

  function findPreset(presetId) {
    const mapped = BACKEND_TO_PRESET[presetId] || presetId
    return DEFAULT_PRESETS.find(p => p.id === mapped) || DEFAULT_PRESETS[0]
  }

  function clampInt(value, min, max, fallback) {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.max(min, Math.min(max, Math.round(n)))
  }

  function formatNumber(value) {
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0) return '0'
    const rounded = Math.round(n)
    return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')
  }

  const HARNESS_PROFILES = new Set(['thin', 'balanced', 'guided'])

  function normalizeHarnessProfile(value) {
    if (typeof value !== 'string') return null
    const norm = value.trim().toLowerCase()
    return HARNESS_PROFILES.has(norm) ? norm : null
  }

  function formatCacheHitPct(value) {
    if (value === null || value === undefined || value === '') return '—'
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0) return '—'
    return `${clampInt(n, 0, 100, 0)}%`
  }

  function formatCostPerTurn(value) {
    if (value === null || value === undefined || value === '') return '—'
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0) return '—'
    if (n === 0) return '$0.00'
    if (n < 0.01) return `$${n.toFixed(3)}`
    return `$${n.toFixed(2)}`
  }

  function normalizeLoadout(raw, prevPresetId) {
    const src = raw && typeof raw === 'object' ? raw : {}
    const requestedId = typeof src.presetId === 'string' && src.presetId
      ? src.presetId
      : (typeof src.activeLoadoutId === 'string' && src.activeLoadoutId ? src.activeLoadoutId : prevPresetId)
    const preset = findPreset(requestedId)
    const autoboost = typeof src.autoboost === 'boolean'
      ? src.autoboost
      : (typeof src.enabled === 'boolean' ? src.enabled : true)
    let rawSkills = preset.skills
    if (Array.isArray(src.skills) && src.skills.length) {
      rawSkills = src.skills
    } else if (src.skills && typeof src.skills === 'object' && !Array.isArray(src.skills)) {
      rawSkills = preset.skills.map(def => {
        const backend = Object.hasOwn(src.skills, def.id) ? src.skills[def.id] : null
        if (!backend || typeof backend !== 'object') return def
        const total = (Number(backend.wins) || 0) + (Number(backend.losses) || 0)
        const efficiency = total > 0 ? Math.round(((Number(backend.wins) || 0) / total) * 100) : def.efficiency
        const status = backend.trend === 'down' ? 'Активен' : (efficiency >= 90 ? 'Эффективен' : 'Активен')
        return {
          ...def,
          level: backend.level ?? def.level,
          xp: typeof backend.xp === 'number' ? (backend.xp % 100) : def.xp,
          maxXp: 100,
          efficiency,
          status
        }
      })
    }
    const skills = rawSkills.map((item, idx) => {
      const s = item && typeof item === 'object' ? item : {}
      const maxXp = clampInt(s.maxXp, 1, 100000, 100)
      const xp = clampInt(s.xp, 0, maxXp, 0)
      const level = clampInt(s.level, 1, 999, 1)
      const efficiency = clampInt(s.efficiency, 0, 100, 85)
      return {
        id: typeof s.id === 'string' && s.id ? s.id : `skill-${idx}`,
        name: typeof s.name === 'string' && s.name ? s.name : `Skill ${idx + 1}`,
        level,
        xp,
        maxXp,
        efficiency,
        status: typeof s.status === 'string' && s.status ? s.status : 'Активен'
      }
    })
    return { presetId: preset.id, autoboost, skills }
  }

  function create(deps = {}) {
    const doc = deps.document || root.document
    const container = deps.container || null
    const t = typeof deps.t === 'function' ? deps.t : (s) => s
    const buildDocument = typeof deps.buildDocument === 'function' ? deps.buildDocument : (w) => String(w?.html || '')
    const onRemove = typeof deps.onRemove === 'function' ? deps.onRemove : () => {}
    const onLoadoutChange = typeof deps.onLoadoutChange === 'function' ? deps.onLoadoutChange : () => {}
    const surface = deps.surface || 'right'
    const showBuiltinBlocks = deps.builtinBlocks !== undefined ? Boolean(deps.builtinBlocks) : surface === 'right'

    let mounted = []
    let renderedTheme
    let loadoutState = normalizeLoadout(deps.skillAutoboostState, 'project-review')
    const collapsedBlocks = { loadout: false, flow: false }
    let flowState = {
      savedTokens: 0,
      cacheHits: 0,
      totalCachedTokens: 0,
      cacheHitPct: null,
      costPerTurn: null,
      harnessProfile: normalizeHarnessProfile(deps.harnessProfile ?? deps.state?.harnessProfile),
      checks: null
    }
    let flowRefs = null
    const frameMap = new Map()
    const modText = new Map()
    const lastDataByTopic = new Map()

    function updateFlowDom() {
      if (!flowRefs) return
      flowRefs.saved.textContent = formatNumber(flowState.savedTokens)
      if (flowState.cacheHits > 0 && flowState.totalCachedTokens > 0) {
        flowRefs.cache.textContent = `${formatNumber(flowState.cacheHits)} (${formatNumber(flowState.totalCachedTokens)})`
      } else {
        flowRefs.cache.textContent = formatNumber(flowState.cacheHits)
      }
      const c = flowState.checks
      if (c && typeof c === 'object' && Number.isFinite(Number(c.total)) && Number(c.total) > 0) {
        const total = clampInt(c.total, 0, 9999, 0)
        const passed = clampInt(c.passed, 0, total, 0)
        const failed = clampInt(c.failed, 0, total, 0)
        flowRefs.checks.textContent = `${passed}/${total}`
        const tone = failed > 0 ? 'danger' : (passed === total ? 'ok' : 'warn')
        flowRefs.checks.setAttribute('data-tone', tone)
      } else if (c && typeof c === 'object' && typeof c.status === 'string' && c.status) {
        flowRefs.checks.textContent = t(c.status)
        flowRefs.checks.setAttribute('data-tone', typeof c.tone === 'string' ? c.tone : 'info')
      } else {
        flowRefs.checks.textContent = t('Ожидают')
        flowRefs.checks.setAttribute('data-tone', 'info')
      }
      flowRefs.cacheHitPct.textContent = formatCacheHitPct(flowState.cacheHitPct)
      flowRefs.costPerTurn.textContent = formatCostPerTurn(flowState.costPerTurn)
      const profile = normalizeHarnessProfile(flowState.harnessProfile)
      flowRefs.harnessProfile.textContent = profile || '—'
      if (profile) {
        flowRefs.harnessProfile.setAttribute('data-profile', profile)
        flowRefs.harnessProfile.setAttribute('data-tone', profile === 'thin' ? 'ok' : (profile === 'balanced' ? 'info' : 'warn'))
      } else {
        flowRefs.harnessProfile.removeAttribute?.('data-profile')
        flowRefs.harnessProfile.removeAttribute?.('data-tone')
      }
    }

    function createBlockShell(blockId, titleText) {
      const card = doc.createElement('section')
      card.className = 'blocks-card'
      card.dataset.blockId = blockId
      const isCollapsed = Boolean(collapsedBlocks[blockId])
      card.dataset.collapsed = isCollapsed ? 'true' : 'false'

      const head = doc.createElement('div')
      head.className = 'blocks-card-head'

      const title = doc.createElement('h4')
      title.className = 'blocks-card-title'
      title.textContent = titleText
      head.appendChild(title)

      const body = doc.createElement('div')
      body.className = 'blocks-card-body'
      body.hidden = isCollapsed

      const collapseBtn = doc.createElement('button')
      collapseBtn.className = 'blocks-card-collapse'
      collapseBtn.setAttribute('type', 'button')
      collapseBtn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true')
      collapseBtn.setAttribute('aria-label', isCollapsed ? t('Развернуть') : t('Свернуть'))
      collapseBtn.textContent = isCollapsed ? t('Развернуть') : t('Свернуть')
      collapseBtn.addEventListener('click', () => {
        const next = !collapsedBlocks[blockId]
        collapsedBlocks[blockId] = next
        card.dataset.collapsed = next ? 'true' : 'false'
        body.hidden = next
        collapseBtn.setAttribute('aria-expanded', next ? 'false' : 'true')
        collapseBtn.setAttribute('aria-label', next ? t('Развернуть') : t('Свернуть'))
        collapseBtn.textContent = next ? t('Развернуть') : t('Свернуть')
      })
      head.appendChild(collapseBtn)

      card.appendChild(head)
      card.appendChild(body)
      return { card, body }
    }

    function renderLoadoutBlock() {
      const { card, body } = createBlockShell('loadout', t('Комплект и прокачка скиллов'))

      const controls = doc.createElement('div')
      controls.className = 'blocks-loadout-controls'

      const select = doc.createElement('select')
      select.className = 'blocks-loadout-select'
      select.dataset.role = 'loadout-preset'
      select.setAttribute('aria-label', t('Комплект скиллов'))
      for (const preset of DEFAULT_PRESETS) {
        const opt = doc.createElement('option')
        opt.value = preset.id
        opt.textContent = t(preset.label)
        if (preset.id === loadoutState.presetId) opt.selected = true
        select.appendChild(opt)
      }
      select.value = loadoutState.presetId
      select.addEventListener('change', (ev) => {
        const nextPresetId = ev?.target?.value || select.value || 'project-review'
        loadoutState = normalizeLoadout({ presetId: nextPresetId, autoboost: loadoutState.autoboost }, nextPresetId)
        onLoadoutChange({ presetId: loadoutState.presetId, autoboost: loadoutState.autoboost })
        render()
      })
      controls.appendChild(select)

      const toggleBtn = doc.createElement('button')
      toggleBtn.className = 'blocks-autoboost-toggle'
      toggleBtn.dataset.role = 'autoboost-toggle'
      toggleBtn.setAttribute('type', 'button')
      toggleBtn.setAttribute('role', 'switch')
      toggleBtn.setAttribute('aria-checked', loadoutState.autoboost ? 'true' : 'false')

      const toggleLabel = doc.createElement('span')
      toggleLabel.className = 'blocks-autoboost-label'
      toggleLabel.textContent = t('Автопрокачка')
      toggleBtn.appendChild(toggleLabel)

      const toggleState = doc.createElement('span')
      toggleState.className = 'blocks-autoboost-state'
      toggleState.textContent = loadoutState.autoboost ? t('Вкл') : t('Выкл')
      toggleBtn.appendChild(toggleState)

      toggleBtn.addEventListener('click', () => {
        loadoutState = {
          ...loadoutState,
          autoboost: !loadoutState.autoboost
        }
        onLoadoutChange({ presetId: loadoutState.presetId, autoboost: loadoutState.autoboost })
        render()
      })
      controls.appendChild(toggleBtn)
      body.appendChild(controls)

      const skillsList = doc.createElement('ul')
      skillsList.className = 'blocks-skills-list'
      for (const skill of loadoutState.skills) {
        const item = doc.createElement('li')
        item.className = 'blocks-skill-item'

        const top = doc.createElement('div')
        top.className = 'blocks-skill-top'

        const name = doc.createElement('span')
        name.className = 'blocks-skill-name'
        name.textContent = skill.name
        top.appendChild(name)

        const level = doc.createElement('span')
        level.className = 'blocks-skill-level'
        level.textContent = `${t('Ур.')} ${skill.level}`
        top.appendChild(level)
        item.appendChild(top)

        const pct = Math.max(0, Math.min(100, Math.round((skill.xp / (skill.maxXp || 100)) * 100)))
        const track = doc.createElement('div')
        track.className = 'blocks-skill-xp-track'
        track.setAttribute('role', 'progressbar')
        track.setAttribute('aria-valuemin', '0')
        track.setAttribute('aria-valuemax', '100')
        track.setAttribute('aria-valuenow', String(pct))
        track.setAttribute('aria-label', `${skill.name} XP`)

        const fill = doc.createElement('div')
        fill.className = 'blocks-skill-xp-fill'
        fill.style.width = `${pct}%`
        track.appendChild(fill)
        item.appendChild(track)

        const meta = doc.createElement('div')
        meta.className = 'blocks-skill-meta'

        const xpText = doc.createElement('span')
        xpText.className = 'blocks-skill-xp-text'
        xpText.textContent = `${skill.xp}/${skill.maxXp} XP`
        meta.appendChild(xpText)

        const eff = doc.createElement('span')
        eff.className = 'blocks-skill-eff'
        eff.setAttribute('data-tone', skill.efficiency >= 90 ? 'ok' : 'info')
        eff.textContent = `${t(skill.status)} · ${skill.efficiency}%`
        meta.appendChild(eff)

        item.appendChild(meta)
        skillsList.appendChild(item)
      }
      body.appendChild(skillsList)
      return card
    }

    function renderFlowBlock() {
      const { card, body } = createBlockShell('flow', t('Ход и экономия'))

      const grid = doc.createElement('dl')
      grid.className = 'blocks-flow-grid'

      const makeStat = (labelText, role) => {
        const cell = doc.createElement('div')
        cell.className = 'blocks-flow-cell'
        const dt = doc.createElement('dt')
        dt.className = 'blocks-flow-label'
        dt.textContent = labelText
        const dd = doc.createElement('dd')
        dd.className = 'blocks-flow-value'
        dd.dataset.role = role
        cell.appendChild(dt)
        cell.appendChild(dd)
        grid.appendChild(cell)
        return dd
      }

      const saved = makeStat(t('Сэкономлено'), 'flow-saved')
      const cache = makeStat(t('Кэш-хиты'), 'flow-cache')
      const checks = makeStat(t('Проверки'), 'flow-checks')
      const cacheHitPct = makeStat(t('Кэш-хит %'), 'flow-cache-hit-pct')
      const costPerTurn = makeStat(t('$/ход'), 'flow-cost-per-turn')
      const harnessProfile = makeStat(t('Профиль'), 'flow-harness-profile')
      flowRefs = { saved, cache, checks, cacheHitPct, costPerTurn, harnessProfile }
      updateFlowDom()

      body.appendChild(grid)
      return card
    }

    function paintModText(node, widget) {
      // Only shipped telemetry phrases are translatable. Custom labels are data.
      const builtin = widget.id === 'onlyone.template.telemetry-widget:telemetry-card'
      node.setAttribute('data-tone', widget.tone || 'info')
      node.setAttribute('title', widget.source
        ? widget.id + ' · ' + widget.source.event + ' → ' + widget.source.hookId
        : widget.id)
      const value = builtin ? t(widget.text) : widget.text
      if (node.textContent !== value) node.textContent = value
    }

    function render() {
      if (!container || !doc) return
      container.innerHTML = ''
      frameMap.clear()
      modText.clear()
      flowRefs = null

      if (!container.className.includes('widgets-slot')) container.className += ' widgets-slot'

      const header = doc.createElement('div')
      header.className = 'widgets-slot-header'

      const heading = doc.createElement('h3')
      heading.className = 'widgets-slot-title'
      heading.textContent = showBuiltinBlocks ? t('Блоки и виджеты') : t('Виджеты')
      header.appendChild(heading)

      const count = doc.createElement('span')
      count.className = 'widgets-slot-count'
      count.textContent = String(mounted.length)
      header.appendChild(count)
      container.appendChild(header)

      if (showBuiltinBlocks) {
        const builtinWrap = doc.createElement('div')
        builtinWrap.className = 'blocks-builtin-list'
        builtinWrap.appendChild(renderLoadoutBlock())
        builtinWrap.appendChild(renderFlowBlock())
        container.appendChild(builtinWrap)
      }

      const list = doc.createElement('div')
      list.className = 'widgets-slot-list'
      container.appendChild(list)

      if (!mounted.length) {
        const empty = doc.createElement('p')
        empty.className = 'widgets-slot-empty'
        empty.textContent = t('Нет закреплённых виджетов.')
        list.appendChild(empty)
        return
      }

      for (const widget of mounted) {
        const card = doc.createElement('section')
        card.className = 'widget-card'
        card.dataset.widgetId = widget.id

        const head = doc.createElement('div')
        head.className = 'widget-card-head'

        const title = doc.createElement('h4')
        title.className = 'widget-card-title'
        title.textContent = widget.id === 'onlyone.template.telemetry-widget:telemetry-card'
          ? t(widget.title) : widget.title || widget.id
        head.appendChild(title)

        const removeBtn = doc.createElement('button')
        removeBtn.className = 'widget-card-remove'
        removeBtn.setAttribute('type', 'button')
        removeBtn.setAttribute('aria-label', t('Убрать виджет'))
        removeBtn.textContent = t('Remove')
        removeBtn.addEventListener('click', () => onRemove(widget.id))
        if (typeof widget.text !== 'string') head.appendChild(removeBtn)
        card.appendChild(head)
        if (typeof widget.text === 'string') {
          const content = doc.createElement('p')
          content.className = 'widget-card-text'
          card.dataset.kind = widget.kind || 'card'
          card.dataset.surface = widget.declaredSurface || surface
          content.setAttribute('role', 'status')
          content.setAttribute('aria-atomic', 'true')
          paintModText(content, widget)
          modText.set(widget.id, content)
          card.appendChild(content)
          list.appendChild(card)
          continue
        }

        const frame = doc.createElement('iframe')
        frame.className = 'widget-card-frame'
        frame.setAttribute('sandbox', 'allow-scripts')
        frame.setAttribute('title', widget.title || widget.id)
        let safeSrc = null
        if (widget.url) {
          try {
            const url = new URL(widget.url)
            if (url.protocol === 'onecode-artifact:') {
              url.searchParams.set('theme', doc.documentElement?.dataset?.theme || 'dark')
              safeSrc = url.href
            }
          } catch {}
        }
        if (safeSrc) frame.setAttribute('src', safeSrc)
        else frame.setAttribute('srcdoc', buildDocument(widget))
        frame.addEventListener('load', () => {
          for (const topic of widget.dataTopics || []) {
            if (lastDataByTopic.has(topic)) {
              postToFrame(frame, widget.id, topic, lastDataByTopic.get(topic))
            }
          }
        })

        card.appendChild(frame)
        list.appendChild(card)
        frameMap.set(widget.id, { widget, frame })
      }
    }

    function postToFrame(frame, widgetId, topic, data) {
      const win = frame && frame.contentWindow
      if (!win || typeof win.postMessage !== 'function') return
      win.postMessage({ type: 'onlyone:widget-data', widgetId, topic, data }, '*')
    }

    function setWidgets(widgets) {
      const list = Array.isArray(widgets) ? widgets : []
      const next = list.filter(w => w && (w.surface || 'right') === surface)
      const theme = doc?.documentElement?.dataset.theme || 'dark'
      // A local status change must not reload adjacent application iframes or
      // recreate live regions. Structural changes still use the existing host.
      if (renderedTheme === theme && next.length === mounted.length && next.every((widget, index) => {
        const old = mounted[index]
        return typeof widget.text === 'string'
          ? modText.has(widget.id) && widget.id === old.id && widget.kind === old.kind &&
            widget.title === old.title && widget.declaredSurface === old.declaredSurface
          : JSON.stringify(widget) === JSON.stringify(old)
      })) {
        for (const widget of next) {
          if (typeof widget.text === 'string') paintModText(modText.get(widget.id), widget)
        }
        mounted = next
        return
      }
      renderedTheme = theme
      mounted = next
      render()
    }

    function setLoadoutState(nextState) {
      const next = normalizeLoadout(nextState, loadoutState.presetId)
      if (JSON.stringify(loadoutState) === JSON.stringify(next)) return
      loadoutState = next
      if (showBuiltinBlocks) render()
    }

    function publishData(topic, data) {
      if (typeof topic !== 'string' || !topic) return
      lastDataByTopic.set(topic, data)
      if (topic === 'tokens') {
        const d = data && typeof data === 'object' ? data : {}
        flowState.savedTokens = Number(d.savedTokens) || 0
        flowState.cacheHits = Number(d.cacheHits) || 0
        flowState.totalCachedTokens = Number(d.totalCachedTokens ?? d.cached ?? 0) || 0
        const rawTotalInput = Number(d.totalInputTokens ?? d.inputTokens ?? d.promptTokens ?? 0)
        const computedCachePct = rawTotalInput > 0
          ? Math.round((flowState.totalCachedTokens / rawTotalInput) * 100)
          : null
        flowState.cacheHitPct = d.cacheHitPct ?? d.cacheHitPercent ?? (Number.isFinite(Number(d.cacheHitRate)) ? Number(d.cacheHitRate) * 100 : computedCachePct)
        flowState.costPerTurn = d.costPerTurn ?? d.costUsd ?? d.turnCostUsd ?? null
        if (Object.hasOwn(d, 'harnessProfile') || Object.hasOwn(d, 'profile') || data === null) {
          flowState.harnessProfile = normalizeHarnessProfile(d.harnessProfile ?? d.profile)
        }
        updateFlowDom()
      } else if (topic === 'budget') {
        if (data && typeof data === 'object') {
          const nextCost = data.costPerTurn ?? data.costUsd ?? data.turnCostUsd
          if (nextCost !== undefined) flowState.costPerTurn = nextCost
          if (Object.hasOwn(data, 'harnessProfile') || Object.hasOwn(data, 'profile')) {
            flowState.harnessProfile = normalizeHarnessProfile(data.harnessProfile ?? data.profile)
          }
          updateFlowDom()
        }
      } else if (topic === 'harness' || topic === 'profile') {
        const p = typeof data === 'string' ? data : (data && typeof data === 'object' ? (data.harnessProfile ?? data.profile) : null)
        flowState.harnessProfile = normalizeHarnessProfile(p)
        updateFlowDom()
      } else if (topic === 'checks') {
        flowState.checks = data && typeof data === 'object' ? data : null
        updateFlowDom()
      } else if (topic === 'autoboost' && data && typeof data === 'object') {
        setLoadoutState(data)
      }
      for (const { widget, frame } of frameMap.values()) {
        const topics = Array.isArray(widget.dataTopics) ? widget.dataTopics : []
        if (topics.includes(topic)) {
          postToFrame(frame, widget.id, topic, data)
        }
      }
    }

    function getMountedIds() {
      return mounted.map(w => w.id)
    }

    function destroy() {
      frameMap.clear()
      modText.clear()
      lastDataByTopic.clear()
      flowRefs = null
      mounted = []
      if (container) container.innerHTML = ''
    }

    return {
      setWidgets,
      setLoadoutState,
      publishData,
      getMountedIds,
      destroy
    }
  }

  let followChat
  let toggleSlot
  function connect({ container, toggleButton, api: electronAPI, t, onToggle, canAutoOpen = () => true }) {
    if (!container || !electronAPI?.uiWidgetsList) return
    // Автоматический показ до первого выбора. Фоновая синхронизация не отменяет закрытие.
    let userOpen = null
    let currentWidgets = []

    const syncVisibility = () => {
      const visible = userOpen ?? (currentWidgets.length > 0 && canAutoOpen())
      const changed = container.hidden === visible
      container.hidden = !visible
      if (toggleButton) toggleButton.setAttribute('aria-pressed', visible ? 'true' : 'false')
      if (changed) onToggle?.(visible)
    }

    const slot = create({
      container,
      surface: 'right',
      t,
      onRemove: id => {
        void electronAPI.uiWidgetsRemove(id).catch(() => {})
      },
      onLoadoutChange: next => {
        if (!next) return
        if (typeof next.autoboost === 'boolean') {
          void electronAPI.skillAutoboostToggle?.({ enabled: next.autoboost })?.catch?.(() => {})
        }
        if (typeof next.presetId === 'string' && next.presetId) {
          const loadoutId = PRESET_TO_BACKEND[next.presetId] || next.presetId
          void electronAPI.skillAutoboostSelect?.({ loadoutId })?.catch?.(() => {})
        }
        if (typeof electronAPI.skillAutoboostSet === 'function') {
          void electronAPI.skillAutoboostSet(next)?.catch?.(() => {})
        }
      }
    })

    toggleSlot = force => {
      const next = typeof force === 'boolean' ? force : container.hidden
      userOpen = next
      slot.setWidgets(currentWidgets)
      syncVisibility()
      return next
    }

    if (toggleButton) {
      toggleButton.setAttribute('aria-pressed', container.hidden ? 'false' : 'true')
      toggleButton.addEventListener('click', () => { toggleSlot() })
    }

    let listRequest = 0
    let dataRequest = 0
    let chatId
    const sync = async () => {
      const request = ++listRequest
      const targetChatId = chatId
      const [widgets, autoboost] = await Promise.all([
        electronAPI.uiWidgetsList('right', targetChatId),
        electronAPI.skillAutoboostState?.({ chatId: targetChatId }).catch(() => null)
      ])
      if (request !== listRequest || targetChatId !== chatId) return
      currentWidgets = Array.isArray(widgets) ? widgets : []
      if (autoboost) slot.setLoadoutState(autoboost)
      slot.setWidgets(currentWidgets)
      syncVisibility()
    }
    const topics = ['tokens', 'budget', 'agents', 'processes', 'files']
    followChat = async (id, opts) => {
      if (!opts?.force && id === chatId) return
      if (id !== chatId && userOpen === false) userOpen = null
      chatId = id
      const request = ++dataRequest
      currentWidgets = currentWidgets.filter(widget => typeof widget.text !== 'string')
      slot.setWidgets(currentWidgets)
      syncVisibility()
      void sync().catch(() => {})
      for (const topic of topics) slot.publishData(topic, null)
      const [data, saverStats, autoboost] = await Promise.all([
        electronAPI.uiWidgetsData?.({ chatId: id }).catch(() => null),
        electronAPI.tokenSaverStats?.({ chatId: id }).catch(() => null),
        electronAPI.skillAutoboostState?.({ chatId: id }).catch(() => null)
      ])
      if (request !== dataRequest || id !== chatId) return
      for (const topic of topics) {
        const val = topic === 'tokens' ? (data?.tokens ?? saverStats ?? null) : (data?.[topic] ?? null)
        slot.publishData(topic, val)
      }
      if (data?.checks) slot.publishData('checks', data.checks)
      if (data?.harnessProfile || saverStats?.harnessProfile) {
        slot.publishData('harness', data?.harnessProfile ?? saverStats?.harnessProfile)
      }
      if (autoboost) slot.setLoadoutState(autoboost)
    }
    const refresh = () => { void sync().catch(() => {}) }
    electronAPI.onUiWidgetsChanged?.(refresh)
    if (typeof MutationObserver === 'function') {
      new MutationObserver(() => slot.setWidgets(currentWidgets)).observe(root.document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    }
    electronAPI.onUiWidgetsTelemetry?.(event => {
      if (event?.chatId === chatId && event.topic) slot.publishData(event.topic, event.data)
    })
    refresh()
  }

  function syncChat(chatId, opts) { void followChat?.(chatId, opts).catch(() => {}) }
  function toggle(force) { return toggleSlot?.(force) ?? false }

  return { create, connect, syncChat, toggle }
})

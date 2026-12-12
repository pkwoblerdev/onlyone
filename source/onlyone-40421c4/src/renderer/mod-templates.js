(function (root, factory) {
  'use strict'
  const api = factory(root)
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.OnlyoneModTemplates = api
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict'

  const TEMPLATE_CATEGORIES = ['all', 'widget', 'block', 'scenario']

  const CATEGORY_LABELS = {
    all: 'Все',
    widget: 'Виджеты',
    block: 'Блоки',
    scenario: 'Сценарии'
  }

  const MOD_TEMPLATES = [
    {
      id: 'telemetry-widget',
      category: 'widget',
      tags: ['Виджет', 'Телеметрия'],
      titleKey: 'Виджет телеметрии и статуса',
      descriptionKey: 'Компактная карточка статуса проверок и счётчиков файлов для основной панели и Desk.',
      summaryKey: '1 виджет · 1 панель · 3 хука',
      package: {
        format: 'onlyone.mod',
        apiVersion: 2,
        id: 'onlyone.template.telemetry-widget',
        name: 'Telemetry Status',
        version: '2.1.0',
        description: 'Live file and check counters with a status widget card.',
        permissions: ['events.observe', 'ui.panels', 'ui.widgets'],
        panels: [
          {
            id: 'telemetry-panel',
            title: 'Telemetry',
            body: 'Live file and check counters.',
            surfaces: ['main', 'desk'],
            metrics: ['files', 'passed', 'failed'],
            buttons: []
          }
        ],
        widgets: [
          {
            id: 'telemetry-card',
            title: 'Статус проверки',
            surface: 'both',
            kind: 'card',
            initialText: 'Проверок пока нет',
            tone: 'info'
          }
        ],
        hooks: [
          {
            id: 'on-file-change',
            event: 'file_changed',
            action: {
              type: 'update_widget',
              widgetId: 'telemetry-card',
              text: 'Файлы изменились. Нужна проверка.',
              tone: 'info'
            }
          },
          {
            id: 'on-check-fail',
            event: 'check_failed',
            action: {
              type: 'update_widget',
              widgetId: 'telemetry-card',
              text: 'Проверка не прошла',
              tone: 'error'
            }
          },
          {
            id: 'on-check-pass',
            event: 'check_passed',
            action: {
              type: 'update_widget',
              widgetId: 'telemetry-card',
              text: 'Проверка прошла',
              tone: 'success'
            }
          }
        ]
      }
    },
    {
      id: 'quick-actions-block',
      category: 'block',
      tags: ['Блок', 'Действия'],
      titleKey: 'Блок быстрых действий',
      descriptionKey: 'Панель с готовыми кнопками черновиков задач, переходом в Desk и slash-командой.',
      summaryKey: '1 панель · 2 кнопки · 1 команда',
      package: {
        format: 'onlyone.mod',
        apiVersion: 2,
        id: 'onlyone.template.quick-actions',
        name: 'Quick Actions',
        version: '2.0.0',
        description: 'One-click task drafts, Desk shortcut, and /review slash command.',
        permissions: ['chat.draft', 'desk.open', 'ui.panels'],
        panels: [
          {
            id: 'actions-panel',
            title: 'Quick Actions',
            body: 'One-click task drafts and Desk shortcut.',
            surfaces: ['main', 'desk'],
            metrics: [],
            buttons: [
              {
                id: 'draft-review',
                label: 'Review changes',
                action: {
                  type: 'draft',
                  text: 'Review recent file changes and summarize risks.'
                }
              },
              {
                id: 'open-desk',
                label: 'Open Desk',
                action: {
                  type: 'open_desk'
                }
              }
            ]
          }
        ],
        commands: [
          {
            id: 'quick-review',
            name: 'Quick Review',
            description: 'Insert a review draft into composer',
            cmd: '/review',
            prompt: 'Review current changes for regressions and edge cases.'
          }
        ]
      }
    },
    {
      id: 'workflow-scenario',
      category: 'scenario',
      tags: ['Сценарий', 'Процессы'],
      titleKey: 'Сценарий автоподбора навыков',
      descriptionKey: 'Автоматически усиливает диагностические навыки при падении проверок и добавляет контекст.',
      summaryKey: '1 сценарий · 1 цепочка · 1 виджет',
      package: {
        format: 'onlyone.mod',
        apiVersion: 2,
        id: 'onlyone.template.workflow-scenario',
        name: 'Workflow Scenario',
        version: '2.0.0',
        description: 'Boosts diagnostic skills on check failures and injects turn context.',
        permissions: ['hooks.context', 'skills.chain', 'skills.suggest', 'ui.widgets'],
        widgets: [
          {
            id: 'scenario-badge',
            title: 'Scenario',
            surface: 'status',
            kind: 'badge',
            initialText: 'Active',
            tone: 'success'
          }
        ],
        hooks: [
          {
            id: 'turn-context',
            event: 'turn_start',
            action: {
              type: 'inject_context',
              text: 'Verify assumptions against tests before concluding.'
            }
          }
        ],
        skillChains: [
          {
            id: 'diagnose-verify',
            name: 'Diagnose and Verify',
            description: 'Inspect failure and verify fix',
            steps: [
              { skillId: 'diagnostics', prompt: 'Inspect the failing check' },
              { skillId: 'verification', prompt: 'Re-run checks after fix', onError: 'stop' }
            ]
          }
        ],
        scenarios: [
          {
            id: 'boost-on-fail',
            name: 'Boost diagnostics on failure',
            enabled: true,
            condition: {
              event: 'check_failed',
              minFailedChecks: 1
            },
            action: {
              type: 'boost_skills',
              skillIds: ['diagnostics', 'verification'],
              xpBonus: 25
            }
          }
        ]
      }
    },
    {
      id: 'safety-guard-block',
      category: 'block',
      tags: ['Блок', 'Защита'],
      titleKey: 'Защитный блок перед командой',
      descriptionKey: 'Блокирует опасные команды удаления и выводит метрику статуса безопасности.',
      summaryKey: '1 блок-хук · 1 метрика',
      package: {
        format: 'onlyone.mod',
        apiVersion: 2,
        id: 'onlyone.template.safety-guard',
        name: 'Safety Guard',
        version: '2.0.0',
        description: 'Blocks destructive rm -rf commands before execution.',
        permissions: ['hooks.block', 'ui.widgets'],
        widgets: [
          {
            id: 'guard-metric',
            title: 'Guard',
            surface: 'main',
            kind: 'metric',
            initialText: 'Armed',
            tone: 'success'
          }
        ],
        hooks: [
          {
            id: 'block-rm-rf',
            event: 'pre_tool',
            match: { tool: 'run_command', pattern: '*rm -rf*' },
            action: {
              type: 'block',
              reason: 'Destructive rm -rf is blocked by Safety Guard template.'
            }
          }
        ]
      }
    }
  ]

  function cloneTemplate(tpl) {
    return JSON.parse(JSON.stringify(tpl))
  }

  function getTemplates(category = 'all') {
    const list = !category || category === 'all'
      ? MOD_TEMPLATES
      : MOD_TEMPLATES.filter(tpl => tpl.category === category)
    return list.map(cloneTemplate)
  }

  function getTemplateById(id) {
    const found = MOD_TEMPLATES.find(tpl => tpl.id === id)
    return found ? cloneTemplate(found) : null
  }

  function renderTemplatesGallery(container, options = {}) {
    if (!container) return
    const doc = options.doc || root.document
    const t = typeof options.t === 'function' ? options.t : key => key
    const onApply = typeof options.onApply === 'function' ? options.onApply : () => {}
    let activeCategory = TEMPLATE_CATEGORIES.includes(options.initialCategory) ? options.initialCategory : 'all'

    function createNode(tag, text, className) {
      const el = doc.createElement(tag)
      if (text !== undefined) el.textContent = text
      if (className) el.className = className
      return el
    }

    const header = createNode('div', undefined, 'mod-templates-head')
    header.append(
      createNode('h3', t('Макеты модов')),
      createNode('p', t('Готовые стартовые шаблоны (API v2): виджеты, блоки и сценарии.'), 'mod-templates-subtitle')
    )

    const filters = createNode('div', undefined, 'mod-templates-filters')
    const grid = createNode('div', undefined, 'mod-templates-grid')

    function paintFilters() {
      filters.replaceChildren()
      for (const category of TEMPLATE_CATEGORIES) {
        const btn = createNode('button', t(CATEGORY_LABELS[category]), 'btn-secondary mod-template-filter')
        btn.type = 'button'
        btn.dataset.category = category
        const pressed = activeCategory === category
        btn.setAttribute('aria-pressed', String(pressed))
        if (pressed) btn.dataset.active = 'true'
        btn.onclick = () => {
          if (activeCategory === category) return
          activeCategory = category
          paintFilters()
          paintGrid()
        }
        filters.append(btn)
      }
    }

    function paintGrid() {
      grid.replaceChildren()
      const items = getTemplates(activeCategory)
      for (const tpl of items) {
        const card = createNode('article', undefined, 'mod-template-card')
        card.dataset.templateId = tpl.id
        card.dataset.category = tpl.category

        const tagsRow = createNode('div', undefined, 'mod-template-tags')
        for (const tag of tpl.tags) {
          tagsRow.append(createNode('span', t(tag), 'mod-template-tag'))
        }

        const title = createNode('h4', t(tpl.titleKey), 'mod-template-title')
        const desc = createNode('p', t(tpl.descriptionKey), 'mod-template-desc')
        const summary = createNode('p', t(tpl.summaryKey), 'mod-template-summary')

        const footer = createNode('div', undefined, 'mod-template-actions')
        const applyBtn = createNode('button', t('Применить макет'), 'btn-secondary mod-template-apply')
        applyBtn.type = 'button'
        applyBtn.onclick = () => onApply(cloneTemplate(tpl))
        footer.append(applyBtn)

        card.append(tagsRow, title, desc, summary, footer)
        grid.append(card)
      }
    }

    paintFilters()
    paintGrid()
    container.replaceChildren(header, filters, grid)
  }

  return {
    MOD_TEMPLATES,
    TEMPLATE_CATEGORIES,
    CATEGORY_LABELS,
    getTemplates,
    getTemplateById,
    renderTemplatesGallery
  }
})

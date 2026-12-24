window.__ModuleLoader__.load({
  id: 'dsh-advisor-mode',
  chunk: 'client.components.js',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports

    const {
      effortOptions,
      effectiveConfig,
      modelOptions,
      selectionKey,
      statusKey,
      MODES,
    } = require('./client.model.js')

    function h(React, type, props, ...children) {
      return React.createElement(type, props, ...children)
    }

    /**
     * Compute fixed coordinates for a floating popover anchored to a button.
     *
     * @param {HTMLElement} anchor - Trigger element.
     * @param {number} width - Popover width in CSS pixels.
     * @returns {{ left: number, top: number }} Viewport coordinates.
     */
    function anchorPosition(anchor, width) {
      if (!anchor || typeof anchor.getBoundingClientRect !== 'function') return { left: 24, top: 72 }
      const rect = anchor.getBoundingClientRect()
      const margin = 12
      const left = Math.max(margin, Math.min(rect.right - width, window.innerWidth - width - margin))
      const top = Math.min(rect.bottom + 6, Math.max(margin, window.innerHeight - 240))
      return { left, top }
    }

    /**
     * Generic floating panel: Escape, outside click, and unmount cleanup.
     *
     * @param {object} props - `React`, `anchor`, `title`, `badge`, `children`, `onClose`.
     * @returns {object} Portal element.
     */
    function Popover(props) {
      const { React, ReactDOM, anchor, title, badge, children, onClose } = props
      const ref = React.useRef(null)
      const [pos, setPos] = React.useState(() => anchorPosition(anchor, 310))

      React.useLayoutEffect(() => {
        setPos(anchorPosition(anchor, 310))
      }, [anchor])

      React.useEffect(() => {
        const onKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          }
        }
        const onPointer = (event) => {
          const node = ref.current
          if (!node) return
          if (node.contains(event.target) || (anchor && anchor.contains(event.target))) return
          onClose()
        }
        document.addEventListener('keydown', onKey)
        document.addEventListener('pointerdown', onPointer)
        return () => {
          document.removeEventListener('keydown', onKey)
          document.removeEventListener('pointerdown', onPointer)
        }
      }, [anchor, onClose])

      const panel = h(React, 'div', {
        ref,
        className: 'adm-pop adm-root',
        style: { left: pos.left, top: pos.top },
        role: 'dialog',
        'aria-label': title,
        onKeyDown: (event) => { if (event.key === 'Escape') event.stopPropagation() },
      },
        h(React, 'div', { className: 'adm-popHead', key: 'head' },
          h(React, 'span', { className: 'adm-popTitle' }, title),
          badge === null || badge === undefined ? null : h(React, 'span', { className: 'adm-badge', 'data-status': badge.state }, badge.text)),
        children)

      if (ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined' && document.body) {
        return ReactDOM.createPortal(panel, document.body)
      }
      return panel
    }

    /**
     * Reusable form core shared by the New Session chip and the Model Menu popup:
     * on/off + model + effort + intervention mode (menu only).
     *
     * @param {object} props - `React`, `t`, `rpc`, `sessionId`, `catalog`, `advertised`,
     *   `session`, `scope` ('hero' | 'menu'), `onSaved`, `onClose`.
     * @returns {object} Form body element.
     */
    function AdvisorForm(props) {
      const {
        React, t, rpc, sessionId, catalog, advertised, session, scope, onSaved, onClose,
      } = props
      const cfg = effectiveConfig(session, advertised, catalog)
      const options = modelOptions(catalog)
      const globalEnabled = advertised?.globalEnabled === true

      const [enabled, setEnabled] = React.useState(cfg.enabled)
      const [selectedModel, setSelectedModel] = React.useState(selectionKey(cfg))
      const [effort, setEffort] = React.useState(cfg.reasoningEffort ?? '')
      const [mode, setMode] = React.useState(cfg.mode)
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(null)

      // Refresh draft when a different session or fresh Host state arrives.
      React.useEffect(() => {
        const next = effectiveConfig(session, advertised, catalog)
        setEnabled(next.enabled)
        setSelectedModel(selectionKey(next))
        setEffort(next.reasoningEffort ?? '')
        setMode(next.mode)
      }, [sessionId, session?.status, session?.config, advertised?.globalEnabled, advertised?.defaultModel, catalog])

      if (!enabled && scope === 'hero') {
        return h(React, 'div', { className: 'adm-root' },
          h(React, 'div', { className: 'adm-toggleRow', key: 'toggle' },
            h(React, 'span', { className: 'adm-settingsRowTitle' }, t('menu.enabled')),
            h(React, 'button', {
              type: 'button',
              className: 'adm-switch',
              role: 'switch',
              'aria-checked': 'false',
              'aria-label': t('menu.enabled'),
              'data-on': 'false',
              disabled: busy,
              onClick: () => setEnabled(true),
            })),
          !globalEnabled
            ? h(React, 'p', { className: 'adm-hint', 'data-tone': 'warn', key: 'globalOff' }, t('menu.globalOff'))
            : cfg.userDisabled
              ? h(React, 'p', { className: 'adm-hint', key: 'inherit' }, t('menu.userDisabled'))
              : h(React, 'p', { className: 'adm-hint', key: 'inherit' }, t('menu.inherit')))
      }

      const selectedOption = options.find(item => selectionKey(item) === selectedModel)
      const efforts = effortOptions(catalog, cfg.provider, cfg.model, selectedOption)
      const hasEfforts = efforts.some(item => item.id !== '')
      const hasModel = selectedModel !== '' || options.length === 0

      /**
       * Persist the current draft to the Host.
       *
       * `config: null` means "disable advisor for this session". The Host records
       * that as an explicit user opt-out, so the automatic binding does not
       * revive the session later.
       */
      const save = async () => {
        setBusy(true)
        setNotice(null)
        try {
          const config = enabled && selectedModel !== ''
            ? {
              enabled: true,
              provider: selectedOption?.provider ?? cfg.provider,
              model: selectedOption?.model ?? cfg.model,
              ...(effort !== '' ? { reasoningEffort: effort } : {}),
              ...(scope === 'menu' ? { mode } : {}),
            }
            : null
          const result = await rpc.setSession(sessionId, config)
          if (!result.ok) throw result.error
          setNotice({ tone: 'ok', text: t('menu.saved') })
          onSaved?.(result.value)
          onClose?.()
        } catch {
          setNotice({ tone: 'error', text: t('menu.error') })
        } finally {
          setBusy(false)
        }
      }

      const children = [
        h(React, 'div', { className: 'adm-toggleRow', key: 'toggle' },
          h(React, 'span', { className: 'adm-settingsRowTitle' },
            enabled ? t('menu.enabled') : t('menu.disabled')),
          h(React, 'button', {
            type: 'button',
            className: 'adm-switch',
            role: 'switch',
            'aria-checked': enabled ? 'true' : 'false',
            'aria-label': t('menu.enabled'),
            'data-on': enabled ? 'true' : 'false',
            disabled: busy,
            onClick: () => setEnabled((value) => !value),
          })),
      ]

      if (enabled) {
        if (!globalEnabled) {
          children.push(h(React, 'p', { className: 'adm-hint', 'data-tone': 'warn', key: 'globalOff' }, t('menu.globalOff')))
        } else if (scope === 'hero') {
          children.push(h(React, 'p', { className: 'adm-hint', key: 'inherit' }, t('menu.inherit')))
        }

        children.push(h(React, 'div', { className: 'adm-row', key: 'model' },
          h(React, 'label', { className: 'adm-rowLabel', htmlFor: `adm-model-${scope}` }, t('menu.model')),
          h(React, 'select', {
            id: `adm-model-${scope}`,
            className: 'adm-select',
            disabled: busy || options.length === 0,
            value: selectedModel,
            onChange: (event) => {
              const next = event.target.value
              setSelectedModel(next)
              const entry = options.find(item => selectionKey(item) === next)
              setEffort(entry?.efforts?.[0]?.id ?? '')
            },
          },
            options.length === 0
              ? h(React, 'option', { value: '' }, t('menu.modelPlaceholder'))
              : options.map(item => h(React, 'option', { key: selectionKey(item), value: selectionKey(item) }, item.label)))))

        children.push(h(React, 'div', { className: 'adm-row', key: 'effort' },
          h(React, 'label', { className: 'adm-rowLabel', htmlFor: `adm-effort-${scope}` }, t('menu.effort')),
          h(React, 'select', {
            id: `adm-effort-${scope}`,
            className: 'adm-select',
            disabled: busy || !hasModel || !hasEfforts,
            value: effort,
            onChange: (event) => setEffort(event.target.value),
          },
            h(React, 'option', { value: '' }, t('menu.effort.default')),
            efforts.map(item => h(React, 'option', { key: item.id, value: item.id }, item.name)))))

        if (scope === 'menu') {
          children.push(h(React, 'div', { className: 'adm-row', key: 'mode' },
            h(React, 'label', { className: 'adm-rowLabel', htmlFor: 'adm-mode-menu' }, t('menu.mode')),
            h(React, 'select', {
              id: 'adm-mode-menu',
              className: 'adm-select',
              disabled: busy,
              value: mode,
              onChange: (event) => setMode(event.target.value),
            },
              MODES.map(item => h(React, 'option', { key: item.id, value: item.id }, t(item.labelKey))))))
        }
      }

      children.push(h(React, 'div', { className: 'adm-actions', key: 'actions' },
        onClose ? h(React, 'button', { type: 'button', className: 'adm-btn', disabled: busy, onClick: onClose }, t('common.close')) : null,
        h(React, 'button', {
          type: 'button',
          className: 'adm-btn',
          'data-primary': 'true',
          disabled: busy || (enabled && !hasModel),
          onClick: save,
        }, busy ? t('menu.saving') : (enabled ? t('menu.saved') : t('menu.disabled')))))

      if (notice?.tone === 'error') {
        children.push(h(React, 'p', { className: 'adm-inlineError', key: 'notice', role: 'alert' }, notice.text))
      }
      return h(React, 'div', { className: 'adm-root' }, children)
    }

    /**
     * Build the New Session row "顾问" chip with its dropdown.
     *
     * @param {object} deps - `React`, `ReactDOM`, `t`, `rpc`.
     * @returns {Function} Slot occupant component.
     */
    function createHeroControl(deps) {
      const { React, ReactDOM, t, rpc } = deps

      return function AdvisorHeroChip(props) {
        const sessionId = props?.sessionId
        const [data, setData] = React.useState({ phase: 'loading' })
        const [open, setOpen] = React.useState(false)
        const [anchor, setAnchor] = React.useState(null)
        const [saving, setSaving] = React.useState(false)

        React.useEffect(() => {
          let alive = true
          if (!sessionId) {
            setData({ phase: 'unavailable' })
            return () => { alive = false }
          }
          setData({ phase: 'loading' })
          rpc.getState(sessionId).then((result) => {
            if (!alive) return
            if (!result.ok) {
              setData({ phase: 'unavailable' })
              return
            }
        const payload = result.value ?? {}
        const catalog = payload.catalog ?? payload.advertisedConfig?.catalog ?? null
        setData({ phase: 'ready', state: payload.session ?? {}, advertised: payload, catalog })
          }).catch(() => {
            if (alive) setData({ phase: 'unavailable' })
          })
          return () => { alive = false }
        }, [sessionId])

        const onSaved = (value) => {
          setData((previous) => previous.phase === 'ready'
            ? { ...previous, state: { ...previous.state, ...(value ?? {}) }, advertised: { ...previous.advertised, ...(value ?? {}) } }
            : previous)
        }

        // The chip is visible even while loading/RPC unavailable: it never throws
        // into `conversation.hero.options`, and reports degradation in place.
        const ready = data.phase === 'ready'
        const cfg = ready ? effectiveConfig(data.state, data.advertised, data.catalog) : null
        // A session with no record yet is auto-bound by the Host, so the chip
        // shows "已绑定" rather than "关闭" for a fresh session.
        const status = ready
          ? (data.state?.status ?? (cfg?.enabled ? 'bound' : 'unbound'))
          : 'disabled'
        const effectiveOn = ready && cfg?.enabled === true && data.advertised?.globalEnabled !== false
        const badge = ready
          ? { state: status, text: t(statusKey(status)) }
          : { state: 'disabled', text: t('status.unavailable') }

        const chipLabel = !ready
          ? t('status.unavailable')
          : effectiveOn
            ? (data.state?.config?.model || data.advertised?.defaultModel?.model || t('chip.label'))
            : t('chip.label')

        const chip = h(React, 'button', {
          type: 'button',
          ref: (node) => { if (node && node !== anchor) setAnchor(node) },
          className: `adm-chip${!ready ? ' adm-chipUnavailable' : ''}`,
          'data-on': effectiveOn ? 'true' : 'false',
          'data-status': status,
          disabled: saving,
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          'aria-label': `${t('chip.label')} · ${badge.text}`,
          onClick: () => setOpen((value) => !value),
        },
          h(React, 'span', { className: 'adm-chipDot', key: 'dot' }),
          h(React, 'span', { key: 'label' }, chipLabel),
          h(React, 'span', { className: 'adm-chipStatus', key: 'status' }, badge.text))

        if (!open || !ready) return h(React, 'span', { className: 'adm-chip-wrap' }, chip)

        const setOpenSafe = (value) => setOpen(value)
        const popup = h(React, Popover, {
          React,
          ReactDOM: deps.ReactDOM,
          anchor,
          title: t('menu.title'),
          badge,
          onClose: () => setOpenSafe(false),
        },
          h(React, 'p', { className: 'adm-hint' }, t('menu.subtitle')),
          h(React, AdvisorForm, {
            React,
            t,
            rpc,
            sessionId,
            catalog: data.catalog,
            advertised: data.advertised,
            session: data.state,
            scope: 'hero',
            onSaved,
            onClose: () => setOpenSafe(false),
          }))

        return h(React, 'span', { className: 'adm-chip-wrap' }, chip, popup)
      }
    }

    /**
     * Build the model-menu "顾问" root row and its popup.
     *
     * @param {object} deps - `React`, `ReactDOM`, `t`, `rpc`.
     * @returns {Function} Slot occupant component.
     */
    function createMenuControl(deps) {
      const { React, ReactDOM, t, rpc } = deps

      return function AdvisorMenuOption(props) {
        const sessionId = props?.sessionId
        const [data, setData] = React.useState({ phase: 'loading' })
        const [open, setOpen] = React.useState(false)
        const [anchor, setAnchor] = React.useState(null)

        React.useEffect(() => {
          let alive = true
          if (!sessionId) {
            setData({ phase: 'unavailable' })
            return () => { alive = false }
          }
          setData({ phase: 'loading' })
          rpc.getState(sessionId).then((result) => {
            if (!alive) return
            if (!result.ok) {
              setData({ phase: 'unavailable' })
              return
            }
        const payload = result.value ?? {}
        const catalog = payload.catalog ?? payload.advertisedConfig?.catalog ?? null
        setData({ phase: 'ready', state: payload.session ?? {}, advertised: payload, catalog })
          }).catch(() => {
            if (alive) setData({ phase: 'unavailable' })
          })
          return () => { alive = false }
        }, [sessionId])

        const ready = data.phase === 'ready'
        const cfg = ready ? effectiveConfig(data.state, data.advertised, data.catalog) : null
        const status = ready
          ? (data.state?.status ?? (cfg?.enabled ? 'bound' : 'unbound'))
          : 'disabled'
        const effectiveOn = ready && cfg?.enabled === true && data.advertised?.globalEnabled !== false
        const badge = ready
          ? { state: status, text: t(statusKey(status)) }
          : { state: 'disabled', text: t('status.unavailable') }

        const optionLabel = !ready
          ? t('status.unavailable')
          : effectiveOn
            ? `${t('chip.label')} · ${cfg.model ?? t('chip.label')} (${badge.text})`
            : `${t('chip.label')} · ${t('status.disabled')}`

        const row = h(React, 'button', {
          type: 'button',
          ref: (node) => { if (node && node !== anchor) setAnchor(node) },
          className: 'adm-menuRow adm-root',
          role: 'menuitem',
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => {
            props?.dismiss?.()
            setOpen(true)
          },
        },
          h(React, 'span', {
            className: 'adm-menuDot',
            'data-on': effectiveOn ? 'true' : 'false',
            'data-status': status,
            key: 'dot',
          }),
          h(React, 'span', { className: 'adm-menuLabel', key: 'label' }, t('menu.title')),
          h(React, 'span', { className: 'adm-menuValue', key: 'value' }, optionLabel),
          h(React, 'span', { className: 'adm-menuCaret', key: 'caret', 'aria-hidden': 'true' }, '›'))

        if (!open || !ready) return row

        return h(React, React.Fragment, null,
          row,
          h(React, Popover, {
            React,
            ReactDOM: deps.ReactDOM,
            anchor,
            title: t('menu.title'),
            badge,
            onClose: () => setOpen(false),
          },
            h(React, 'p', { className: 'adm-hint' }, t('menu.subtitle')),
            h(React, AdvisorForm, {
              React,
              t,
              rpc,
              sessionId,
              catalog: data.catalog,
              advertised: data.advertised,
              session: data.state,
              scope: 'menu',
              onSaved: (value) => setData((previous) => previous.phase === 'ready'
                ? { ...previous, state: { ...previous.state, ...(value ?? {}) }, advertised: { ...previous.advertised, ...(value ?? {}) } }
                : previous),
              onClose: () => setOpen(false),
            })))
      }
    }

    /**
     * Build the `settings.section` page: global switch + default advisor model/effort.
     *
     * @param {object} deps - `React`, `t`, `rpc`.
     * @returns {Function} Settings page component.
     */
    function createSettingsPage(deps) {
      const { React, t, rpc } = deps

      return function AdvisorSettingsPage() {
        const [data, setData] = React.useState({ phase: 'loading' })
        const [busy, setBusy] = React.useState(false)
        const [notice, setNotice] = React.useState(null)
        const [modelKey, setModelKey] = React.useState('')
        const [effort, setEffort] = React.useState('')

        const load = React.useCallback(async () => {
          const result = await rpc.advertisedConfig()
          if (!result.ok) {
            setData({ phase: 'unavailable' })
            return
          }
          const advertised = result.value ?? {}
          const catalog = advertised.catalog ?? (await rpc.catalog().then(r => r.ok ? r.value : null).catch(() => null)) ?? {}
          const fallback = advertised.defaultModel ?? catalog.default ?? null
          setData({ phase: 'ready', advertised, catalog })
          setModelKey(selectionKey(fallback))
          setEffort(typeof fallback?.reasoningEffort === 'string' ? fallback.reasoningEffort : '')
        }, [])

        React.useEffect(() => { void load() }, [load])

        if (data.phase === 'loading') {
          return h(React, 'div', { className: 'adm-settings adm-root' },
            h(React, 'p', { className: 'adm-hint' }, t('status.pending')))
        }
        if (data.phase === 'unavailable') {
          return h(React, 'div', { className: 'adm-settings adm-root' },
            h(React, 'p', { className: 'adm-hint', 'data-tone': 'warn', role: 'alert' }, t('status.unavailable')),
            h(React, 'button', { type: 'button', className: 'adm-btn', onClick: load }, t('common.retry')))
        }

        const { advertised, catalog } = data
        const globalEnabled = advertised.globalEnabled === true
        const autoBind = advertised.autoBind !== false
        const options = modelOptions(catalog)
        const selected = options.find(item => selectionKey(item) === modelKey) ?? null
        const efforts = effortOptions(catalog, selected?.provider, selected?.model, selected)

        /**
         * Save one global setting patch; the Host persists through the volatile
         * config editor so all sessions see the new default without a restart.
         *
         * @param {object} patch - Fields accepted by `advisor/setGlobal`.
         */
        const save = async (patch) => {
          setBusy(true)
          setNotice(null)
          try {
            const result = await rpc.setGlobal(patch)
            if (!result.ok) throw result.error
            const next = result.value ?? {}
            setData((previous) => ({ ...previous, advertised: { ...previous.advertised, ...next } }))
            setNotice({ tone: 'ok', text: t('settings.saved') })
          } catch {
            setNotice({ tone: 'error', text: t('settings.error') })
          } finally {
            setBusy(false)
          }
        }

        return h(React, 'div', { className: 'adm-settings adm-root' },
          h(React, 'div', { className: 'adm-settingsRow', key: 'toggle' },
            h(React, 'div', null,
              h(React, 'div', { className: 'adm-settingsRowTitle' }, t('settings.global')),
              h(React, 'div', { className: 'adm-settingsRowHint' }, t('settings.hint'))),
            h(React, 'button', {
              type: 'button',
              className: 'adm-switch',
              role: 'switch',
              'aria-checked': globalEnabled ? 'true' : 'false',
              'aria-label': t('settings.global'),
              'data-on': globalEnabled ? 'true' : 'false',
              disabled: busy,
              onClick: () => { void save({ globalEnabled: !globalEnabled }) },
            })),
          h(React, 'div', { className: 'adm-settingsRow', key: 'autoBind' },
            h(React, 'div', null,
              h(React, 'div', { className: 'adm-settingsRowTitle' }, t('settings.autoBind')),
              h(React, 'div', { className: 'adm-settingsRowHint' }, t('settings.autoBindNote'))),
            h(React, 'button', {
              type: 'button',
              className: 'adm-switch',
              role: 'switch',
              'aria-checked': autoBind ? 'true' : 'false',
              'aria-label': t('settings.autoBind'),
              'data-on': autoBind ? 'true' : 'false',
              disabled: busy,
              onClick: () => { void save({ autoBind: !autoBind }) },
            })),
          h(React, 'div', { className: 'adm-settingsRow', key: 'model' },
            h(React, 'div', null,
              h(React, 'div', { className: 'adm-settingsRowTitle' }, t('settings.defaultModel')),
              h(React, 'div', { className: 'adm-settingsRowHint' }, t('settings.inheritNote'))),
            h(React, 'select', {
              className: 'adm-select adm-settingsSelect',
              'aria-label': t('settings.defaultModel'),
              disabled: busy || options.length === 0,
              value: modelKey,
              onChange: (event) => {
                const next = event.target.value
                setModelKey(next)
                const entry = options.find(item => selectionKey(item) === next)
                setEffort('')
                void save({ defaultModel: { provider: entry?.provider, model: entry?.model } })
              },
            },
              options.length === 0
                ? h(React, 'option', { value: '' }, t('menu.modelPlaceholder'))
                : options.map(item => h(React, 'option', { key: selectionKey(item), value: selectionKey(item) }, item.label)))),
          h(React, 'div', { className: 'adm-settingsRow', key: 'effort' },
            h(React, 'div', { className: 'adm-settingsRowTitle' }, t('settings.defaultEffort')),
            h(React, 'select', {
              className: 'adm-select adm-settingsSelect',
              'aria-label': t('settings.defaultEffort'),
              disabled: busy || !selected,
              value: effort,
              onChange: (event) => {
                const next = event.target.value
                setEffort(next)
                void save({
                  defaultModel: {
                    provider: selected?.provider,
                    model: selected?.model,
                    ...(next ? { reasoningEffort: next } : {}),
                  },
                })
              },
            },
              h(React, 'option', { value: '' }, t('menu.effort.default')),
              efforts.map(item => h(React, 'option', { key: item.id, value: item.id }, item.name)))),
          h(React, 'div', { className: 'adm-actions', key: 'foot' },
            notice?.tone === 'ok' ? h(React, 'span', { className: 'adm-chipStatus' }, notice.text) : null,
            notice?.tone === 'error' ? h(React, 'span', { className: 'adm-inlineError', role: 'alert' }, notice.text) : null))
      }
    }


    exports.createHeroControl = createHeroControl
    exports.createMenuControl = createMenuControl
    exports.createSettingsPage = createSettingsPage
    return module.exports
  },
})

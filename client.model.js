window.__ModuleLoader__.load({
  id: 'dsh-advisor-mode',
  chunk: 'client.model.js',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports

    const FALLBACK_EFFORTS = [
      { id: 'off', name: 'off' },
      { id: 'low', name: 'low' },
      { id: 'medium', name: 'medium' },
      { id: 'high', name: 'high' },
      { id: 'max', name: 'max' },
    ]

    const MODES = [
      { id: 'smart', labelKey: 'menu.mode.smart' },
      { id: 'on-demand', labelKey: 'menu.mode.onDemand' },
      { id: 'steps', labelKey: 'menu.mode.steps' },
      { id: 'timer', labelKey: 'menu.mode.timer' },
    ]

    /** The mode a session falls back to when the Host did not report one. */
    const DEFAULT_MODE = 'smart'

    /**
     * Flatten provider groups into selectable `{ provider, model, label }` rows.
     *
     * @param {any} catalog - Host catalog payload.
     * @returns {Array<{ provider: string, model: string, label: string, efforts: Array<{id:string,name:string}> }>} Options.
     */
    function modelOptions(catalog) {
      const groups = catalog?.groups
      if (!Array.isArray(groups)) return []
      const options = []
      for (const group of groups) {
        if (!group || typeof group.id !== 'string' || !Array.isArray(group.models)) continue
        for (const model of group.models) {
          if (!model || typeof model.id !== 'string') continue
          const name = typeof model.name === 'string' && model.name !== '' ? model.name : model.id
          options.push({
            provider: group.id,
            model: model.id,
            label: `${group.id} · ${name}`,
            efforts: effortOptions(catalog, group.id, model.id, model),
          })
        }
      }
      return options
    }

    /**
     * Resolve the effort choices for one model route, falling back to the global
     * catalog efforts and then to a common effort list.
     *
     * @param {any} catalog - Host catalog payload.
     * @param {string} provider - Provider id.
     * @param {string} model - Model id.
     * @param {any} [modelEntry] - Catalog model entry with optional `reasoning.efforts`.
     * @returns {Array<{id: string, name: string}>} Effort options.
     */
    function effortOptions(catalog, provider, model, modelEntry) {
      const lists = [
        modelEntry?.reasoning?.efforts,
        catalog?.reasoning?.efforts,
        FALLBACK_EFFORTS,
      ]
      for (const list of lists) {
        if (!Array.isArray(list)) continue
        const normalized = list
          .filter(item => item && typeof item.id === 'string' && item.id !== '')
          .map(item => ({ id: item.id, name: typeof item.name === 'string' && item.name !== '' ? item.name : item.id }))
        if (normalized.length > 0) return normalized
      }
      return FALLBACK_EFFORTS
    }

    /**
     * Resolve the key identifying one model in a `<select>`.
     *
     * @param {{ provider?: string, model?: string } | null | undefined} selection - Model selection.
     * @returns {string} `provider/model` or empty string.
     */
    function selectionKey(selection) {
      if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return ''
      return `${selection.provider}/${selection.model}`
    }

    /**
     * Resolve the default advisor model from `advertisedConfig`, falling back to
     * the catalog's main default model.
     *
     * @param {any} advertised - `advertisedConfig` payload.
     * @param {any} catalog - Catalog payload.
     * @returns {{ provider?: string, model?: string, reasoningEffort?: string } | null} Default selection.
     */
    function defaultAdvisorModel(advertised, catalog) {
      const saved = advertised?.defaultModel
      if (saved && typeof saved.provider === 'string' && typeof saved.model === 'string') {
        return {
          provider: saved.provider,
          model: saved.model,
          ...(typeof saved.reasoningEffort === 'string' ? { reasoningEffort: saved.reasoningEffort } : {}),
        }
      }
      const fallback = catalog?.default ?? advertised?.catalog?.default
      if (fallback && typeof fallback.provider === 'string' && typeof fallback.model === 'string') {
        return {
          provider: fallback.provider,
          model: fallback.model,
          ...(typeof fallback.reasoningEffort === 'string' ? { reasoningEffort: fallback.reasoningEffort } : {}),
        }
      }
      return null
    }

    /**
     * Resolve the effective session config for display/editing.
     *
     * Session-level fields override the global default; when global is off the
     * per-session config is still preserved so toggling global back on restores it.
     *
     * A session the user explicitly disabled keeps `enabled: false` even though
     * the global default is on, so the UI shows it as off rather than silently
     * switching it back on.
     *
     * @param {any} sessionState - `getSession` / `getState` payload.
     * @param {any} advertised - `advertisedConfig` payload.
     * @param {any} catalog - Catalog payload.
     * @returns {{ enabled: boolean, provider?: string, model?: string, reasoningEffort?: string, mode: string, userDisabled?: boolean }} Effective config.
     */
    function effectiveConfig(sessionState, advertised, catalog) {
      const base = defaultAdvisorModel(advertised, catalog) ?? {}
      const cfg = sessionState?.config
      const userDisabled = cfg?.userDisabled === true
      const enabled = userDisabled
        ? false
        : cfg?.enabled === true
          || (cfg?.enabled !== false && sessionState?.enabled === true)
          || (cfg?.enabled !== false && sessionState?.status === 'unbound' && advertised?.autoBind === true)
      const provider = typeof cfg?.provider === 'string' && cfg.provider !== ''
        ? cfg.provider : base.provider
      const model = typeof cfg?.model === 'string' && cfg.model !== ''
        ? cfg.model : base.model
      const reasoningEffort = typeof cfg?.reasoningEffort === 'string' && cfg.reasoningEffort !== ''
        ? cfg.reasoningEffort : base.reasoningEffort
      const mode = typeof cfg?.mode === 'string' && cfg.mode !== '' ? cfg.mode : DEFAULT_MODE
      return {
        enabled,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        mode,
        ...(userDisabled ? { userDisabled: true } : {}),
      }
    }

    /**
     * Map a Host status string to the locale key shown in badges.
     *
     * @param {string | undefined} status - `bound` | `active` | `disabled` | `unbound`.
     * @returns {string} Locale key.
     */
    function statusKey(status) {
      if (status === 'active') return 'status.active'
      if (status === 'bound') return 'status.bound'
      if (status === 'unbound') return 'status.unbound'
      return 'status.disabled'
    }


    exports.FALLBACK_EFFORTS = FALLBACK_EFFORTS
    exports.MODES = MODES
    exports.DEFAULT_MODE = DEFAULT_MODE
    exports.modelOptions = modelOptions
    exports.effortOptions = effortOptions
    exports.selectionKey = selectionKey
    exports.defaultAdvisorModel = defaultAdvisorModel
    exports.effectiveConfig = effectiveConfig
    exports.statusKey = statusKey
    return module.exports
  },
})

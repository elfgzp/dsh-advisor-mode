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
      { id: 'on-demand', labelKey: 'menu.mode.onDemand' },
      { id: 'steps', labelKey: 'menu.mode.steps' },
      { id: 'timer', labelKey: 'menu.mode.timer' },
    ]

    function effortOptions(catalog, provider, model, modelEntry) {
      const lists = [modelEntry?.reasoning?.efforts, catalog?.reasoning?.efforts, FALLBACK_EFFORTS]
      for (const list of lists) {
        if (!Array.isArray(list)) continue
        const normalized = list
          .filter(item => item && typeof item.id === 'string' && item.id !== '')
          .map(item => ({ id: item.id, name: typeof item.name === 'string' && item.name !== '' ? item.name : item.id }))
        if (normalized.length > 0) return normalized
      }
      return FALLBACK_EFFORTS
    }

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

    function selectionKey(selection) {
      if (!selection || typeof selection.provider !== 'string' || typeof selection.model !== 'string') return ''
      return `${selection.provider}/${selection.model}`
    }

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

    function effectiveConfig(sessionState, advertised, catalog) {
      const base = defaultAdvisorModel(advertised, catalog) ?? {}
      const cfg = sessionState?.config
      const enabled = cfg?.enabled === true || (cfg?.enabled !== false && sessionState?.enabled === true)
      const provider = typeof cfg?.provider === 'string' && cfg.provider !== '' ? cfg.provider : base.provider
      const model = typeof cfg?.model === 'string' && cfg.model !== '' ? cfg.model : base.model
      const reasoningEffort = typeof cfg?.reasoningEffort === 'string' && cfg.reasoningEffort !== ''
        ? cfg.reasoningEffort : base.reasoningEffort
      const mode = typeof cfg?.mode === 'string' && cfg.mode !== '' ? cfg.mode : 'on-demand'
      return {
        enabled,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        mode,
      }
    }

    function statusKey(status) {
      if (status === 'active') return 'status.active'
      if (status === 'bound') return 'status.bound'
      return 'status.disabled'
    }

    exports.FALLBACK_EFFORTS = FALLBACK_EFFORTS
    exports.MODES = MODES
    exports.modelOptions = modelOptions
    exports.effortOptions = effortOptions
    exports.selectionKey = selectionKey
    exports.defaultAdvisorModel = defaultAdvisorModel
    exports.effectiveConfig = effectiveConfig
    exports.statusKey = statusKey
    return module.exports
  },
})

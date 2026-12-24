window.__ModuleLoader__.load({
  id: 'dsh-advisor-mode',
  chunk: 'client.locale.js',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports

    const NS = 'advisor-mode'

    const DICTS = {
      zh: {
        'nav.label': '顾问模式',
        'chip.label': '顾问',
        'status.bound': '已绑定',
        'status.unbound': '已绑定',
        'status.active': '活跃',
        'status.disabled': '关闭',
        'status.pending': '读取中',
        'status.unavailable': '顾问暂不可用',
        'menu.title': '会话顾问',
        'menu.subtitle': '只出方案、不执行写操作。首次咨询时才派生。',
        'menu.enabled': '启用本会话顾问',
        'menu.disabled': '无（关闭本会话顾问）',
        'menu.inherit': '默认继承全局顾问设置，可在此单独覆盖。',
        'menu.userDisabled': '本会话已被显式关闭；自动绑定不会把它重新打开。',
        'menu.globalOff': '全局顾问已关闭；本会话选择已保留，重新开启全局后恢复。',
        'menu.model': '顾问模型',
        'menu.effort': '思考程度',
        'menu.mode': '介入方式',
        'menu.mode.smart': '卡点优先',
        'menu.mode.onDemand': '按需',
        'menu.mode.steps': '按步数',
        'menu.mode.timer': '按时间',
        'menu.effort.default': '跟随模型默认',
        'menu.modelPlaceholder': '选择顾问模型',
        'menu.saving': '正在保存…',
        'menu.saved': '已更新',
        'menu.error': '保存失败，请重试',
        'settings.title': '顾问模式',
        'settings.hint': '顾问只评审与出方案，结构性禁止写类工具与 run_code。关闭全局开关不会清除各会话的顾问选择，重新开启后自动恢复。',
        'settings.global': '启用顾问模式',
        'settings.autoBind': '新会话自动绑定顾问',
        'settings.autoBindNote': '新建会话时自动绑定顾问（仍不占子会话槽位，首次咨询才派生）。用户显式选择「无」的会话不会被自动打开。',
        'settings.defaultModel': '默认顾问模型',
        'settings.defaultEffort': '默认思考程度',
        'settings.inheritNote': '新会话默认继承这里的模型与思考程度，也可以在创建会话行或模型菜单中单独覆盖。',
        'settings.saved': '已保存',
        'settings.error': '保存失败，请重试',
        'common.close': '关闭',
        'common.retry': '重试',
      },
      en: {
        'nav.label': 'Advisor Mode',
        'chip.label': 'Advisor',
        'status.bound': 'Bound',
        'status.unbound': 'Bound',
        'status.active': 'Active',
        'status.disabled': 'Off',
        'status.pending': 'Loading',
        'status.unavailable': 'Advisor unavailable',
        'menu.title': 'Session Advisor',
        'menu.subtitle': 'Reviews and proposes only. Spawned on first consultation.',
        'menu.enabled': 'Enable advisor for this session',
        'menu.disabled': 'None (disable advisor for this session)',
        'menu.inherit': 'Inherits the global advisor default; override here for this session.',
        'menu.userDisabled': 'This session was explicitly turned off; automatic binding will not reopen it.',
        'menu.globalOff': 'Global advisor is off; per-session choices are kept and resume when it is turned back on.',
        'menu.model': 'Advisor model',
        'menu.effort': 'Reasoning effort',
        'menu.mode': 'Intervention',
        'menu.mode.smart': 'Blocked point first',
        'menu.mode.onDemand': 'On demand',
        'menu.mode.steps': 'By steps',
        'menu.mode.timer': 'By time',
        'menu.effort.default': 'Model default',
        'menu.modelPlaceholder': 'Select advisor model',
        'menu.saving': 'Saving…',
        'menu.saved': 'Updated',
        'menu.error': 'Could not save, please retry',
        'settings.title': 'Advisor Mode',
        'settings.hint': 'The advisor only reviews and proposes, with write tools and run_code structurally denied. Turning the global switch off keeps every session selection and restores it when turned back on.',
        'settings.global': 'Enable advisor mode',
        'settings.autoBind': 'Auto-bind new sessions',
        'settings.autoBindNote': 'New sessions are bound to the advisor automatically (still no subagent slot until the first consultation). Sessions where you picked "None" are never reopened.',
        'settings.defaultModel': 'Default advisor model',
        'settings.defaultEffort': 'Default reasoning effort',
        'settings.inheritNote': 'New sessions inherit this model and effort, and can override them in the New Session row or the model menu.',
        'settings.saved': 'Saved',
        'settings.error': 'Could not save, please retry',
        'common.close': 'Close',
        'common.retry': 'Retry',
      },
    }

    /**
     * Build a translator that follows the active locale on every call.
     *
     * @param {object} ctx - Client plugin context.
     * @returns {(key: string, vars?: Record<string, unknown>) => string} Translator.
     */
    function makeT(ctx) {
      const locale = ctx.get?.('locale') ?? ctx.locale
      if (locale && typeof locale.bind === 'function') return locale.bind(NS)
      return function fallbackT(key, vars) {
        const table = DICTS.zh
        const template = table[key] ?? key
        if (!vars) return template
        return template.replace(/\{(\w+)\}/g, (match, name) => (
          Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : match
        ))
      }
    }

    /**
     * Register the plugin dictionaries through `ctx.effect` so unload withdraws them.
     *
     * @param {object} ctx - Client plugin context.
     * @returns {() => void} Disposer.
     */
    function registerLocale(ctx) {
      const locale = ctx.get?.('locale') ?? ctx.locale
      if (!locale || typeof locale.register !== 'function') return () => {}
      const disposeZh = locale.register(NS, 'zh', DICTS.zh)
      const disposeEn = locale.register(NS, 'en', DICTS.en)
      return () => {
        disposeEn?.()
        disposeZh?.()
      }
    }


    exports.NS = NS
    exports.DICTS = DICTS
    exports.makeT = makeT
    exports.registerLocale = registerLocale
    return module.exports
  },
})

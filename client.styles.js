window.__ModuleLoader__.load({
  id: 'dsh-advisor-mode',
  chunk: 'client.styles.js',
  factory(require) {
    const module = { exports: {} }
    const exports = module.exports

    const STYLE_ID = 'dsh-advisor-mode-style'

    const CSS = `
.adm-root { box-sizing: border-box; color: var(--dsw-alias-label-primary); font: 12px/1.55 inherit; }

/* New Session row chip and its floating dropdown */
.adm-chip-wrap { position: relative; display: inline-flex; align-items: center; }
.adm-chip {
  display: inline-flex; align-items: center; gap: 5px; min-height: 28px; padding: 3px 8px;
  border: 1px solid transparent; border-radius: 6px; background: transparent;
  color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary));
  cursor: pointer; font-size: 12px; line-height: 16px; white-space: nowrap;
}
.adm-chip:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.adm-chip:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.adm-chip[data-on="true"] { color: var(--dsw-alias-label-primary); }
.adm-chipDot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--dsw-alias-state-idle-primary); }
.adm-chip[data-on="true"] .adm-chipDot { background: var(--dsw-alias-state-success-primary); }
.adm-chip[data-status="active"] .adm-chipDot { background: var(--dsw-alias-brand-primary); }
.adm-chipStatus { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font-size: 11px; }
.adm-chipUnavailable { color: var(--dsw-alias-state-warn-primary); }

.adm-pop {
  position: fixed; z-index: 120; box-sizing: border-box; width: min(310px, calc(100vw - 24px));
  max-height: min(520px, calc(100vh - 24px)); overflow: auto; padding: 12px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px;
  background: var(--dsw-alias-bg-overlay); box-shadow: 0 16px 42px rgba(0,0,0,.24);
  color: var(--dsw-alias-label-primary); font-size: 12px;
}
.adm-popHead { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
.adm-popTitle { font-weight: 600; font-size: 13px; }
.adm-badge { padding: 1px 6px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); font-size: 10.5px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.adm-badge[data-status="active"] { color: var(--dsw-alias-state-success-primary); }
.adm-badge[data-status="bound"] { color: var(--dsw-alias-brand-primary); }
.adm-badge[data-status="disabled"] { color: var(--dsw-alias-state-idle-primary); }
.adm-hint { margin: 0 0 10px; color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.6; }
.adm-hint[data-tone="warn"] { color: var(--dsw-alias-state-warn-primary); }
.adm-hint[data-tone="error"] { color: var(--dsw-alias-state-error-primary); }

.adm-row { display: flex; flex-direction: column; gap: 5px; margin: 10px 0; }
.adm-rowLabel { color: var(--dsw-alias-label-secondary); font-size: 11px; }
.adm-select {
  box-sizing: border-box; width: 100%; min-height: 30px; padding: 4px 8px;
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px;
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 12px; cursor: pointer;
}
.adm-select:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: 0; }
.adm-select:disabled { opacity: .55; cursor: default; }
.adm-toggleRow { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 4px 0 8px; }
.adm-switch {
  appearance: none; position: relative; flex: 0 0 auto; width: 34px; height: 19px; padding: 0;
  border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2); cursor: pointer;
}
.adm-switch::after {
  content: ''; position: absolute; top: 2px; left: 2px; width: 13px; height: 13px;
  border-radius: 50%; background: var(--dsw-alias-label-secondary); transition: transform .15s ease, background .15s ease;
}
.adm-switch[data-on="true"] { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.adm-switch[data-on="true"]::after { transform: translateX(15px); background: var(--dsw-alias-bg-base); }
.adm-switch:disabled { opacity: .5; cursor: default; }
.adm-actions { display: flex; align-items: center; justify-content: flex-end; gap: 6px; margin-top: 10px; }
.adm-btn {
  min-height: 26px; padding: 3px 10px; border-radius: 6px; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 11.5px;
}
.adm-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.adm-btn[data-primary="true"] { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
.adm-btn:disabled { opacity: .55; cursor: default; }
.adm-inlineError { color: var(--dsw-alias-state-error-primary); font-size: 11px; margin: 6px 0 0; }

/* Model-menu "Advisor" root row */
.adm-menuRow {
  box-sizing: border-box; display: flex; align-items: center; gap: 8px; width: 100%; min-height: 36px;
  padding: 6px 10px; border: 0; background: transparent; text-align: left;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; cursor: pointer;
}
.adm-menuRow:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.adm-menuRow:focus-visible { outline: 1px solid var(--dsw-alias-brand-primary); outline-offset: -1px; }
.adm-menuRow:disabled { opacity: .55; cursor: default; }
.adm-menuDot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--dsw-alias-state-idle-primary); }
.adm-menuDot[data-on="true"] { background: var(--dsw-alias-state-success-primary); }
.adm-menuDot[data-status="active"] { background: var(--dsw-alias-brand-primary); }
.adm-menuLabel { flex: 1 1 auto; font-weight: 500; }
.adm-menuValue { color: var(--dsw-alias-label-secondary); font-size: 11px; max-width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.adm-menuCaret { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font-size: 11px; }

/* Settings page */
.adm-settings { display: flex; flex-direction: column; gap: 4px; max-width: 620px; }
.adm-settingsRow {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 10px 0; border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.adm-settingsRow:last-child { border-bottom: 0; }
.adm-settingsRowTitle { font-size: 12.5px; font-weight: 500; }
.adm-settingsRowHint { margin-top: 2px; color: var(--dsw-alias-label-secondary); font-size: 11px; }
.adm-settingsSelect { width: min(260px, 100%); }
`

    /** Install the stylesheet once per client run and return its disposer. */
    function installStyles() {
      if (typeof document === 'undefined') return () => {}
      document.getElementById(STYLE_ID)?.remove()
      const tag = document.createElement('style')
      tag.id = STYLE_ID
      tag.dataset.plugin = 'dsh-advisor-mode'
      tag.textContent = CSS
      document.head.appendChild(tag)
      return () => {
        document.getElementById(STYLE_ID)?.remove()
      }
    }

    exports.STYLE_ID = STYLE_ID
    exports.CSS = CSS
    exports.installStyles = installStyles
    return module.exports
  },
})

/**
 * Browser half of `dsh-advisor-mode`.
 *
 * Registers three Client slots through `ctx.slots.inject`:
 * `client.js` deps must list every `./client.*.js` chunk required by any
 * chunk in this bundle; DSH's artifactRevision hashes only the entry stat.
 *   - `conversation.hero.options`        — New Session row "顾问" chip
 *   - `conversation.input.model.options` — model menu "顾问" entry
 *   - `settings.section`                  — global switch + default advisor model
 *
 * All Host communication goes through `src/client/rpc.js`, which calls
 * `ctx.connection.rpc.call('/advisor', method, payload)` with a raw POST
 * fallback to the same Handler. RPC failure degrades to "顾问暂不可用" and
 * never throws into a slot entry.
 */

window.__ModuleLoader__.load({
  id: 'dsh-advisor-mode',
  deps: ['./client.locale.js', './client.styles.js', './client.rpc.js', './client.model.js', './client.components.js'],
  factory(require) {
    const React = require('react')
    let ReactDOM = null
    try {
      ReactDOM = require('react-dom')
    } catch {
      ReactDOM = null
    }

    const { NS, makeT, registerLocale } = require('./client.locale.js')
    const { installStyles } = require('./client.styles.js')
    const { createClient } = require('./client.rpc.js')
    const { createHeroControl, createMenuControl, createSettingsPage } = require('./client.components.js')

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = makeT(ctx)
        const rpc = createClient(ctx)
        const deps = { React, ReactDOM, t, rpc, require }

        ctx.effect(installStyles, 'advisor-mode: stylesheet')
        ctx.effect(() => registerLocale(ctx), 'advisor-mode: dictionaries')

        const HeroControl = createHeroControl(deps)
        const MenuControl = createMenuControl(deps)
        const SettingsPage = createSettingsPage(deps)

        // New Session row: pick advisor on/off, model and effort; inherits global default.
        ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
          name: 'conversation.hero.options',
          id: 'advisor-mode-hero',
          order: -5,
          locale: NS,
        }, HeroControl))

        // Model menu: switch advisor model / effort / intervention mode mid-session,
        // choose "无" to disable this session's advisor.
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: 'advisor-mode-menu',
          order: 30,
          label: () => t('menu.title'),
          locale: NS,
        }, MenuControl))

        // Global settings: global switch + default advisor model/effort; disabling
        // global keeps per-session selections and restores them on re-enable.
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'advisor-mode',
          order: 42,
          label: () => t('nav.label'),
          locale: NS,
        }, SettingsPage))
      },
    }
  },
})

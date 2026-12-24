/**
 * Global configuration schema and session-level advisor storage.
 *
 * Global config uses Schemastery `.volatile()` fields so settings edits take
 * effect without remounting this plugin. `plain()` unwraps volatile references
 * while also accepting ordinary values (some loaders / direct apply calls pass
 * already resolved plain values), so every read goes through `plain()`.
 *
 * Session-level config has no standard session-event write API: it is persisted
 * in `ctx.storageDomain` (or `ctx.storage.backend` kv directly) keyed by
 * sessionId. Session records are purely advisory metadata — they never append
 * session events.
 */

import z from '@deepseek-ai/schemastery'

export const PLUGIN_NAME = 'dsh-advisor-mode'
export const ADVISOR_PRESET = 'advisor'
export const RPC_CHANNEL = '/advisor'

/**
 * Intervention modes.
 *
 * `smart` is the default: a detected blocked point consults the advisor
 * immediately (bypassing the step threshold), and when no blocked point is
 * detected the advisor still reviews every `stepInterval` steps as a
 * fallback. `on-demand` / `steps` / `timer` remain available as explicit
 * user overrides.
 */
export const MODES = Object.freeze(['smart', 'on-demand', 'steps', 'timer'])
export const DEFAULT_MODES = Object.freeze(['smart', 'on-demand', 'steps'])

/** The mode new sessions inherit when nothing else is configured. */
export const DEFAULT_MODE = 'smart'

/** Reasonable generic reasoning efforts used when the catalog has none. */
export const FALLBACK_EFFORTS = Object.freeze(['off', 'low', 'medium', 'high', 'max'])

/** Schemastery schema for the global configuration (all fields volatile). */
export const Config = z.object({
  globalEnabled: z.boolean().default(true).volatile(),
  defaultProvider: z.string().default('').volatile(),
  defaultModel: z.string().default('').volatile(),
  defaultReasoningEffort: z.string().volatile(),
  mode: z.union(MODES).default(DEFAULT_MODE).volatile(),
  stepInterval: z.number().min(1).default(5).volatile(),
  timeInterval: z.number().min(1).default(120).volatile(),
  consultTimeoutMs: z.number().min(1000).default(180000).volatile(),
  mrCheckContext: z.string().default('dsh-advisor').volatile(),
  mrCheckEnabled: z.boolean().default(false).volatile(),
  /**
   * Bind the advisor to every newly created session automatically. When on
   * (the default), a session with no record of its own is bound on creation;
   * a session the user explicitly disabled keeps `userDisabled` and is never
   * rebound.
   */
  autoBind: z.boolean().default(true).volatile(),
})

/** Unwrap a volatile reference or return a plain value unchanged. */
export function plain(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    return value.get()
  }
  return value
}

function positiveInt(value, fallback, min = 1) {
  const n = Number(value)
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback
}

function normalizeMode(value, fallback = DEFAULT_MODE) {
  return MODES.includes(value) ? value : fallback
}

/** Resolve a plain snapshot of the current global config (never cache across awaits). */
export function readGlobalConfig(config, overrides = {}) {
  const raw = {
    globalEnabled: plain(config?.globalEnabled),
    defaultProvider: plain(config?.defaultProvider),
    defaultModel: plain(config?.defaultModel),
    defaultReasoningEffort: plain(config?.defaultReasoningEffort),
    mode: plain(config?.mode),
    stepInterval: plain(config?.stepInterval),
    timeInterval: plain(config?.timeInterval),
    consultTimeoutMs: plain(config?.consultTimeoutMs),
    mrCheckContext: plain(config?.mrCheckContext),
    mrCheckEnabled: plain(config?.mrCheckEnabled),
    ...overrides,
  }
  return {
    globalEnabled: raw.globalEnabled !== false,
    defaultProvider: typeof raw.defaultProvider === 'string' ? raw.defaultProvider.trim() : '',
    defaultModel: typeof raw.defaultModel === 'string' ? raw.defaultModel.trim() : '',
    defaultReasoningEffort: typeof raw.defaultReasoningEffort === 'string' && raw.defaultReasoningEffort
      ? raw.defaultReasoningEffort : undefined,
    mode: normalizeMode(raw.mode),
    stepInterval: positiveInt(raw.stepInterval, 5),
    timeInterval: positiveInt(raw.timeInterval, 120),
    consultTimeoutMs: positiveInt(raw.consultTimeoutMs, 180000, 1000),
    mrCheckContext: typeof raw.mrCheckContext === 'string' && raw.mrCheckContext.trim()
      ? raw.mrCheckContext.trim() : 'dsh-advisor',
    mrCheckEnabled: raw.mrCheckEnabled === true,
    autoBind: raw.autoBind !== false,
  }
}

/**
 * Normalize a session-level config record.
 *
 * Three states are distinguished, which is what lets auto-binding coexist
 * with an explicit user opt-out:
 *   - `null` / absent            — never configured (auto-bind may fill this in)
 *   - `userDisabled: true`       — the user explicitly turned the advisor off
 *   - `enabled: true`            — bound to this session
 *
 * `enabled:false` without `userDisabled` is treated as an explicit disable
 * too, so older records that stored `enabled:false` are never revived.
 */
export function normalizeSessionConfig(input, global = {}) {
  if (input === null || input === undefined || input === false) return null
  const raw = typeof input === 'object' ? input : {}
  if (raw.enabled === false) return null
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  const effort = typeof raw.reasoningEffort === 'string' && raw.reasoningEffort.trim()
    ? raw.reasoningEffort.trim() : undefined
  return {
    enabled: true,
    ...provider ? { provider } : {},
    ...model ? { model } : {},
    ...effort ? { reasoningEffort: effort } : {},
    mode: normalizeMode(raw.mode, global.mode ?? DEFAULT_MODE),
    stepInterval: positiveInt(raw.stepInterval, global.stepInterval ?? 5),
    timeInterval: positiveInt(raw.timerSeconds ?? raw.timeInterval, global.timeInterval ?? 120),
    ...positiveInt(raw.lastReviewedTurn, 0, 0) ? { lastReviewedTurn: raw.lastReviewedTurn } : {},
    ...positiveInt(raw.lastReviewedStep, 0, 0) ? { lastReviewedStep: raw.lastReviewedStep } : {},
    ...typeof raw.childId === 'string' && raw.childId ? { childId: raw.childId } : {},
    ...raw.userDisabled === true ? { userDisabled: true } : {},
  }
}

/**
 * Build the record for an explicitly disabled session.
 *
 * The user's own choice ("无" / `/advisor-mode off`) is persisted as a
 * `userDisabled` record rather than as "no record": auto-binding only fills
 * in sessions that have no record at all, so an explicit opt-out is never
 * silently revived. The mode and interval fields are kept so turning the
 * advisor back on restores the previous shape instead of losing it.
 *
 * @param {object} [current] - The session's previous record, if any.
 * @param {object} [global] - The resolved global config (for interval defaults).
 * @returns {object} A disabled session record.
 */
export function buildDisabledSessionConfig(current = {}, global = {}) {
  const raw = current && typeof current === 'object' ? current : {}
  return {
    enabled: false,
    userDisabled: true,
    mode: normalizeMode(raw.mode, global.mode ?? DEFAULT_MODE),
    stepInterval: positiveInt(raw.stepInterval, global.stepInterval ?? 5),
    timeInterval: positiveInt(raw.timerSeconds ?? raw.timeInterval, global.timeInterval ?? 120),
    ...raw.provider ? { provider: raw.provider } : {},
    ...raw.model ? { model: raw.model } : {},
    ...raw.reasoningEffort ? { reasoningEffort: raw.reasoningEffort } : {},
    ...raw.childId ? { childId: raw.childId } : {},
  }
}

/**
 * Classify one session's binding state.
 *
 * @param {object|undefined} record - The stored record, if any.
 * @returns {'unconfigured'|'bound'|'disabled'} The binding state.
 */
export function sessionBindingState(record) {
  if (record === undefined || record === null) return 'unconfigured'
  if (record.userDisabled === true || record.enabled === false) return 'disabled'
  if (record.enabled === true) return 'bound'
  return 'unconfigured'
}

/**
 * Serialize a session config for storage (keeping numeric watermarks explicit).
 *
 * `null` removes the record entirely; a `userDisabled` record is stored so the
 * explicit opt-out survives restarts and is not undone by auto-binding.
 */
export function serializeSessionConfig(cfg) {
  if (!cfg) return null
  if (cfg.enabled === false) {
    return {
      enabled: false,
      userDisabled: true,
      mode: cfg.mode,
      stepInterval: cfg.stepInterval,
      timeInterval: cfg.timeInterval,
      ...cfg.provider ? { provider: cfg.provider } : {},
      ...cfg.model ? { model: cfg.model } : {},
      ...cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {},
      ...cfg.childId ? { childId: cfg.childId } : {},
    }
  }
  return {
    enabled: true,
    ...cfg.provider ? { provider: cfg.provider } : {},
    ...cfg.model ? { model: cfg.model } : {},
    ...cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {},
    mode: cfg.mode,
    stepInterval: cfg.stepInterval,
    timeInterval: cfg.timeInterval,
    lastReviewedTurn: Number(cfg.lastReviewedTurn ?? 0),
    lastReviewedStep: Number(cfg.lastReviewedStep ?? 0),
    ...cfg.childId ? { childId: cfg.childId } : {},
    ...cfg.userDisabled === true ? { userDisabled: true } : {},
  }
}

/**
 * Client-facing session config view (no internal watermarks or childId).
 *
 * `userDisabled` is surfaced so the Client can tell "explicitly turned off"
 * apart from "never configured", and keep showing "已绑定" for a session that
 * was auto-bound.
 */
export function publicSessionConfig(cfg) {
  if (!cfg) return null
  if (cfg.enabled === false) {
    return {
      enabled: false,
      userDisabled: true,
      mode: cfg.mode,
      stepInterval: cfg.stepInterval,
      timerSeconds: cfg.timeInterval,
    }
  }
  return {
    enabled: true,
    ...cfg.provider ? { provider: cfg.provider } : {},
    ...cfg.model ? { model: cfg.model } : {},
    ...cfg.reasoningEffort ? { reasoningEffort: cfg.reasoningEffort } : {},
    mode: cfg.mode,
    stepInterval: cfg.stepInterval,
    timerSeconds: cfg.timeInterval,
    ...cfg.userDisabled === true ? { userDisabled: true } : {},
  }
}

/** Resolve the effective advisor model for a session (session override wins over global default). */
export function resolveAdvisorModel(sessionConfig, globalConfig, catalogDefault) {
  const provider = sessionConfig?.provider || globalConfig.defaultProvider || catalogDefault?.provider || ''
  const model = sessionConfig?.model || globalConfig.defaultModel || catalogDefault?.model || ''
  const reasoningEffort = sessionConfig?.reasoningEffort
    || globalConfig.defaultReasoningEffort
    || catalogDefault?.reasoningEffort
  return { provider, model, ...reasoningEffort ? { reasoningEffort } : {} }
}

const DOMAIN_NAME = 'dsh_advisor_session_config'
const TABLE_NAME = 'sessions'
const UNIT_DESCRIPTOR = {
  name: DOMAIN_NAME,
  version: 1,
  tables: [TABLE_NAME],
  hasGlobal: false,
  layout: 'single',
}

/** Spec usable with `ctx.storageDomain.open()` (record schemas are validated on our own boundary). */
export const SESSION_DOMAIN_SPEC = {
  name: DOMAIN_NAME,
  version: 1,
  layout: 'single',
  tables: { [TABLE_NAME]: { valueSchema: { parse: (v) => v } } },
}

/**
 * Session config store with an in-memory mirror. Falls back to memory only
 * when storage is unavailable, so the advisor feature degrades cleanly rather
 * than blocking session creation.
 */
export class SessionConfigStore {
  constructor(ctx) {
    this.ctx = ctx
    this.records = new Map()
    this.domain = null
    this.unit = null
    this.ready = this.#init()
  }

  async #init() {
    try {
      const facility = this.ctx.get('storageDomain')
      if (facility?.open) {
        // Open via the domain facility to register the unit name under its
        // single-open rule, then take the underlying unit handle directly so
        // records are persisted as plain JSON without a zod dependency.
        const domain = await facility.open(SESSION_DOMAIN_SPEC)
        await domain.close()
        const backendName = this.ctx.storage?.backend?.names?.()?.[0]
        const backend = backendName ? this.ctx.storage.backend.get(backendName) : undefined
        if (!backend?.kv?.open) return
        this.unit = await backend.kv.open(UNIT_DESCRIPTOR)
        const loaded = await this.unit.loadAll()
        for (const [key, value] of Object.entries(loaded.tables?.[TABLE_NAME] ?? {})) {
          this.records.set(key, value)
        }
      }
    } catch (error) {
      this.ctx.logger?.warn?.('[advisor] session config storage unavailable, using memory mirror', error)
    }
  }

  /** Read the raw stored record; returns `undefined` when none was ever bound. */
  get(sessionId) {
    if (!sessionId) return undefined
    return this.records.get(String(sessionId))
  }

  /**
   * Upsert one session's config.
   *
   * `null` removes the record (the session returns to "never configured").
   * A config with `enabled === false` is stored as an explicit opt-out so
   * auto-binding will not revive it.
   */
  async set(sessionId, cfg) {
    if (!sessionId) return
    const key = String(sessionId)
    const value = serializeSessionConfig(cfg)
    if (value === null) this.records.delete(key)
    else this.records.set(key, value)
    try {
      await this.ready
      if (this.domain) {
        const table = this.domain.table(TABLE_NAME)
        if (value === null) await table.delete(key)
        else await table.put(key, value)
      } else if (this.unit) {
        if (value === null) await this.unit.deleteRecord(TABLE_NAME, key)
        else await this.unit.putRecord(TABLE_NAME, key, value)
      }
    } catch (error) {
      this.ctx.logger?.warn?.('[advisor] failed to persist session config', error)
    }
  }

  /**
   * Patch one session's record atomically in memory then persist.
   *
   * A patch that turns the advisor off keeps the record (as an explicit
   * opt-out) rather than deleting it.
   *
   * @param {string} sessionId - The session to patch.
   * @param {object} patch - Fields to merge into the record.
   * @param {object} [global] - The resolved global config (interval defaults).
   */
  async update(sessionId, patch, global = {}) {
    const current = this.get(sessionId)
    if (patch?.enabled === false) {
      const next = buildDisabledSessionConfig(current ?? {}, global)
      await this.set(sessionId, next)
      return next
    }
    const next = normalizeSessionConfig(
      current ? { ...current, ...patch, userDisabled: false } : { ...patch, userDisabled: false },
      global,
    )
    await this.set(sessionId, next)
    return next
  }

  async close() {
    try {
      await this.ready
      if (this.domain) await this.domain.close()
      if (this.unit) await this.unit.close()
    } catch { /* best effort */ }
    this.domain = null
    this.unit = null
  }
}

/** Create the store and register its disposal on `ctx`. */
export function createSessionStore(ctx) {
  const store = new SessionConfigStore(ctx)
  ctx.effect(() => () => store.close(), 'advisor: session config store')
  return store
}

/** Build the client-facing advertised config payload. */
export function advertisedConfigPayload(globalConfig, catalog) {
  return {
    globalEnabled: globalConfig.globalEnabled,
    autoBind: globalConfig.autoBind !== false,
    defaultModel: globalConfig.defaultProvider && globalConfig.defaultModel
      ? {
          provider: globalConfig.defaultProvider,
          model: globalConfig.defaultModel,
          ...globalConfig.defaultReasoningEffort ? { reasoningEffort: globalConfig.defaultReasoningEffort } : {},
        }
      : (catalog?.default ?? null),
    efforts: catalog?.reasoning?.efforts?.map(e => e.id) ?? [...FALLBACK_EFFORTS],
    catalog,
  }
}

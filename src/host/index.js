/**
 * dsh-advisor-mode — Host apply entry.
 *
 * Wires global volatile Config, session-level storage, monotonic tool guard,
 * A2 advisor lifecycle, periodic/on-demand review state machine, slash
 * commands, MR advisory, and the `/advisor` Connection RPC channel consumed by
 * the Client bundle.
 *
 * Hard safety rule: the top-level apply is wrapped in try/catch and degrades to
 * allow — advisor mode must never wedge the host's agent loop.
 */

import {
  Config,
  RPC_CHANNEL,
  FALLBACK_EFFORTS,
  advertisedConfigPayload,
  createSessionStore,
  normalizeSessionConfig,
  plain,
  publicSessionConfig,
  readGlobalConfig,
  resolveAdvisorModel,
  sessionBindingState,
} from './config.js'
import { createAutoBinder, isSubagentSession, sessionCwd } from './binding.js'
import { createAdvisorGuard } from './guard.js'
import { createAdvisorLifecycle } from './lifecycle.js'
import { createReviewController } from './review.js'
import { registerCommands } from './commands.js'
import { runMrAdvisory } from './mr-advisory.js'

export const name = 'dsh-advisor-mode'
export { Config }
// Only the core seam services are hard requirements; storage, timer,
// modelController, sessionController and connection are optional via ctx.get /
// ctx.inject so minimal isolated profiles still load this plugin.
export const inject = [
  'commands',
  'tools',
  'subagents',
  'agents',
  'storage',
  // DSH 0.4 exposes the timer plugin as `std:timer`; older builds called it `timer`.
  // Keeping both names would leave this row pending forever on one of them.
  'std:timer',
]

const RPC_METHODS = new Set([
  'advertisedConfig',
  'getState',
  'getSession',
  'setSession',
  'setGlobal',
  'catalog',
  'mrAdvisory',
])

function rpcOk(value) { return { ok: true, value } }
function rpcFail(code, message) {
  return { ok: false, error: { code: `advisor/${code}`, message, details: {} } }
}

/** Bound any promise by both a timeout and an AbortSignal. */
export function withTimeout(promise, ms, signal, label = 'operation') {
  const limit = Math.max(1000, Number(ms) || 60000)
  let timer
  let onAbort
  const guards = [Promise.resolve(promise)]
  if (signal?.aborted) {
    guards.push(Promise.reject(Object.assign(new Error(`advisor ${label} aborted`), { code: 'ABORTED' })))
  } else if (signal?.addEventListener) {
    guards.push(new Promise((_, reject) => {
      onAbort = () => reject(Object.assign(new Error(`advisor ${label} aborted`), { code: 'ABORTED' }))
      signal.addEventListener('abort', onAbort, { once: true })
    }))
  }
  guards.push(new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`advisor ${label} timed out after ${limit}ms`), { code: 'TIMEOUT' }))
    }, limit)
  }))
  return Promise.race(guards).finally(() => {
    clearTimeout(timer)
    if (onAbort && signal?.removeEventListener) signal.removeEventListener('abort', onAbort)
  })
}

/** Normalize `modelController.catalog()` into the Client RPC contract. */
export function normalizeCatalog(raw) {
  const groups = (raw?.groups ?? []).map(group => ({
    id: String(group.id ?? ''),
    name: String(group.name ?? group.id ?? ''),
    models: (group.models ?? []).map(m => ({
      id: String(m.id ?? ''),
      name: String(m.name ?? m.id ?? ''),
      ...m.description ? { description: m.description } : {},
      ...m.reasoning?.efforts?.length
        ? { reasoning: { efforts: m.reasoning.efforts.map(e => ({ id: String(e.id), name: String(e.name ?? e.id) })) } }
        : {},
    })),
  }))
  const byId = new Map()
  for (const group of groups) {
    for (const model of group.models) {
      for (const effort of model.reasoning?.efforts ?? []) {
        if (!byId.has(effort.id)) byId.set(effort.id, { id: effort.id, name: effort.name })
      }
    }
  }
  const efforts = byId.size
    ? [...byId.values()]
    : FALLBACK_EFFORTS.map(id => ({ id, name: id }))
  return {
    groups,
    ...raw?.default ? { default: raw.default } : {},
    ...raw?.routableProviders ? { routableProviders: [...raw.routableProviders] } : {},
    reasoning: { efforts },
  }
}

/** Extract loggable plain values from the volatile config at entry. */
export function logResolvedConfig(ctx, config) {
  const resolved = readGlobalConfig(config)
  ctx.logger?.info?.('[advisor] resolved global config', {
    globalEnabled: resolved.globalEnabled,
    defaultProvider: resolved.defaultProvider,
    defaultModel: resolved.defaultModel,
    defaultReasoningEffort: resolved.defaultReasoningEffort,
    mode: resolved.mode,
    stepInterval: resolved.stepInterval,
    timeInterval: resolved.timeInterval,
    consultTimeoutMs: resolved.consultTimeoutMs,
    mrCheckContext: resolved.mrCheckContext,
    mrCheckEnabled: resolved.mrCheckEnabled,
    rawPlain: {
      globalEnabled: plain(config?.globalEnabled),
      defaultProvider: plain(config?.defaultProvider),
      defaultModel: plain(config?.defaultModel),
      mode: plain(config?.mode),
    },
  })
  return resolved
}

export function apply(ctx, config) {
  try {
    logResolvedConfig(ctx, config)

    /** In-process override used when configEditor is unavailable (volatile fallback). */
    const overrides = {}
    const getGlobalConfig = () => readGlobalConfig(config, overrides)
    const store = createSessionStore(ctx)
    const getSessionConfig = (sessionId) => store.get(sessionId)
    const updateSessionConfig = (sessionId, cfg, global) => store.update(sessionId, cfg, global)

    const binder = createAutoBinder(ctx, {
      getGlobalConfig,
      getSessionConfig,
      updateSessionConfig: (sessionId, cfg, global) => store.update(sessionId, cfg, global),
      onBound: (sessionId, agent) => {
        // A freshly bound session must pick up its timer subscription.
        const live = agent ?? ctx.agents?.get?.(sessionId)
        if (live) review?.syncSessionTimer?.(sessionId, live)
      },
    })

    const guard = createAdvisorGuard(ctx, {
      onDeny: ({ agentId, tool }) => ctx.logger?.info?.('[advisor] denied write tool', { agentId, tool }),
    })

    let cachedCatalog = null
    const getCatalog = async (signal) => {
      try {
        const modelController = ctx.get('modelController')
        if (modelController?.catalog) {
          const raw = await withTimeout(modelController.catalog(), 8000, signal, 'catalog')
          cachedCatalog = normalizeCatalog(raw)
        }
      } catch (error) {
        ctx.logger?.warn?.('[advisor] model catalog unavailable', error)
      }
      return cachedCatalog ?? normalizeCatalog(null)
    }

    const resolveModel = (sessionCfg, globalCfg) =>
      resolveAdvisorModel(sessionCfg, globalCfg, cachedCatalog?.default ?? null)

    const lifecycle = createAdvisorLifecycle(ctx, {
      getGlobalConfig,
      getSessionConfig,
      updateSessionConfig,
      resolveModel,
      withTimeout,
      guard,
    })

    const review = createReviewController(ctx, {
      getGlobalConfig,
      getSessionConfig,
      updateSessionConfig,
      lifecycle,
      withTimeout,
      getSessionCwd: sessionCwd,
    })

    /**
     * Bind newly created sessions to the advisor.
     *
     * `agent/created` fires for every agent the host registers, including
     * subagent children. Children are skipped: their session metadata carries
     * `origin: 'subagent'`, and an advisor must never be bound to an advisor.
     */
    ctx.on('agent/created', async ({ agent, source }) => {
      try {
        if (!agent?.session?.id) return
        if (isSubagentSession(agent)) return
        if (guard.isAdvisor?.(agent.id)) return
        const sessionId = String(agent.session.id)
        // A resumed or compacted session keeps its own record; the binder
        // only fills in sessions that never had one.
        await binder.bindSession(sessionId, agent)
        review.syncSessionTimer(sessionId, agent)
      } catch (error) {
        ctx.logger?.warn?.('[advisor] auto-bind failed; session continues unbound', error)
      }
    }, { global: true })

    ctx.effect(() => () => {
      review.dispose()
      binder.dispose()
      return lifecycle.disposeAll()
    }, 'advisor: lifecycle teardown')

    /** Persist global switches through configEditor when available, else in-process. */
    async function setGlobalConfig(patch, signal) {
      const next = readGlobalConfig(config, { ...overrides, ...patch })
      const editor = ctx.get('configEditor')
      const entry = ctx.fiber?.entry ?? editor?.entries?.().find?.(e => e?.options?.name === 'dsh-advisor-mode')
      if (editor && entry) {
        try {
          await withTimeout(editor.edit(entry, (current) => ({
            ...(current ?? {}),
            globalEnabled: next.globalEnabled,
            ...patch.defaultModel ? {
              defaultProvider: patch.defaultModel.provider ?? '',
              defaultModel: patch.defaultModel.model ?? '',
              ...patch.defaultModel.reasoningEffort !== undefined
                ? { defaultReasoningEffort: patch.defaultModel.reasoningEffort }
                : {},
            } : {},
            ...patch.mode !== undefined ? { mode: next.mode } : {},
            ...patch.stepInterval !== undefined ? { stepInterval: next.stepInterval } : {},
            ...patch.timeInterval !== undefined ? { timeInterval: next.timeInterval } : {},
            ...patch.autoBind !== undefined ? { autoBind: next.autoBind } : {},
          })), 8000, signal, 'configEditor.edit')
          for (const key of Object.keys(overrides)) delete overrides[key]
          cachedCatalog = null
          return getGlobalConfig()
        } catch (error) {
          ctx.logger?.warn?.('[advisor] configEditor edit failed; applying in-process override', error)
        }
      }
      Object.assign(overrides, patch)
      cachedCatalog = null
      return getGlobalConfig()
    }

    /** Switch the main session model through the standard controller. */
    async function selectMainModel(sessionId, model, signal) {
      const sessionController = ctx.get('sessionController')
      if (!sessionController?.selectModel || !model?.provider || !model?.model) return false
      try {
        await withTimeout(
          sessionController.selectModel({
            sessionId,
            provider: model.provider,
            model: model.model,
            ...model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {},
          }),
          8000,
          signal,
          'selectModel',
        )
        return true
      } catch (error) {
        ctx.logger?.warn?.('[advisor] selectModel failed', error)
        return false
      }
    }

    function getSessionPayload(sessionId) {
      const sid = String(sessionId ?? '')
      const global = getGlobalConfig()
      const cfg = store.get(sid)
      const binding = sessionBindingState(cfg)
      // A session the user explicitly disabled stays disabled; a session with
      // no record is "unbound" until auto-binding fills it in.
      const enabled = global.globalEnabled && binding === 'bound'
      const status = !enabled
        ? (binding === 'disabled' ? 'disabled' : 'unbound')
        : lifecycle.has(sid) ? 'active' : 'bound'
      return {
        sessionId: sid,
        enabled,
        config: publicSessionConfig(cfg),
        status,
        binding,
        childId: enabled ? lifecycle.childIdOf(sid) : null,
        globalEnabled: global.globalEnabled,
      }
    }

    async function setSessionPayload(sessionId, input, signal) {
      const sid = String(sessionId ?? '')
      if (!sid) throw new Error('sessionId is required')
      const global = getGlobalConfig()
      const cfg = normalizeSessionConfig(input, global)
      if (!cfg) {
        // "无" / null config is an explicit opt-out: keep the record so
        // auto-binding does not revive the session later.
        await lifecycle.disableSession(sid, { global })
      } else {
        binder.forget(sid)
        await updateSessionConfig(sid, { ...cfg, userDisabled: false }, global)
        const agent = ctx.agents?.get?.(sid)
        if (agent?.session?.id) review.syncSessionTimer(sid, agent)
      }
      return getSessionPayload(sid)
    }

    async function advertisedPayload(signal) {
      return advertisedConfigPayload(getGlobalConfig(), await getCatalog(signal))
    }

    /** Handle one `/advisor` Connection RPC method. */
    async function handleRpc(method, payload, signal) {
      const nameOf = String(method ?? '').replace(/^advisor\//, '')
      if (!RPC_METHODS.has(nameOf)) return rpcFail('unknown-method', `unknown method ${JSON.stringify(method)}`)
      const body = payload && typeof payload === 'object' ? payload : {}

      if (nameOf === 'catalog') return rpcOk(await getCatalog(signal))
      if (nameOf === 'advertisedConfig') return rpcOk(await advertisedPayload(signal))
      if (nameOf === 'getSession') {
        const sid = body.sessionId ?? body.id
        if (!sid) return rpcFail('bad-request', 'sessionId is required')
        return rpcOk(getSessionPayload(sid))
      }
      if (nameOf === 'getState') {
        const sid = body.sessionId ?? body.id
        const advertised = await advertisedPayload(signal)
        return rpcOk({ ...advertised, session: sid ? getSessionPayload(sid) : null })
      }
      if (nameOf === 'setSession') {
        const sid = body.sessionId ?? body.id
        if (!sid) return rpcFail('bad-request', 'sessionId is required')
        return rpcOk(await setSessionPayload(sid, body.config, signal))
      }
      if (nameOf === 'setGlobal') {
        const patch = {}
        if (body.globalEnabled !== undefined) patch.globalEnabled = body.globalEnabled !== false
        if (body.defaultModel !== undefined) {
          if (body.defaultModel === null) {
            patch.defaultModel = { provider: '', model: '', reasoningEffort: undefined }
          } else {
            patch.defaultModel = body.defaultModel
          }
        }
        if (body.mode !== undefined) patch.mode = body.mode
        if (body.stepInterval !== undefined) patch.stepInterval = body.stepInterval
        if (body.timeInterval !== undefined) patch.timeInterval = body.timeInterval
        if (body.autoBind !== undefined) patch.autoBind = body.autoBind !== false
        const global = await setGlobalConfig(patch, signal)
        return rpcOk(advertisedConfigPayload(global, await getCatalog(signal)))
      }
      if (nameOf === 'mrAdvisory') {
        const agent = ctx.agents?.get?.(body.sessionId ?? body.agentId)
        if (!agent) return rpcFail('unknown-session', 'live agent not found')
        return rpcOk(await runMrAdvisory(ctx, {
          getGlobalConfig,
          getSessionConfig,
          lifecycle,
          withTimeout,
        }, {
          agent,
          messages: body.messages ?? [],
          extra: body.extra ?? '',
          signal,
          commitCheck: body.commitCheck ?? {},
        }))
      }
      return rpcFail('unknown-method', 'unreachable')
    }

    // Register Connection RPC channel (same pattern as dsh-timeline).
    ctx.inject(['connection', 'webServer'], (scope) => {
      scope.connection.rpc.handle(RPC_CHANNEL, async (method, payload, signal, peer) => {
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- other plugins can define non-owner principals.
        if (peer?.principal?.kind !== 'owner') {
          return rpcFail('forbidden', 'advisor RPC requires owner access')
        }
        try {
          signal?.throwIfAborted?.()
          return await handleRpc(method, payload, signal)
        } catch (error) {
          if (signal?.aborted) throw error
          ctx.logger?.warn?.('[advisor] RPC failed', error)
          return rpcFail('request-failed', error?.message ?? String(error))
        }
      })
    })

    registerCommands(ctx, {
      getGlobalConfig,
      setGlobalConfig,
      getSessionConfig,
      updateSessionConfig,
      getCatalog,
      selectMainModel,
      getSessionStatus: (sessionId) => getSessionPayload(sessionId).status,
      childIdOf: (sessionId) => lifecycle.childIdOf(sessionId),
      lifecycle,
      review,
    })
  } catch (error) {
    // Degrade to allow: advisor mode must never block the host.
    ctx.logger?.error?.('[advisor] host apply failed; advisor disabled', error)
  }
}

export default apply

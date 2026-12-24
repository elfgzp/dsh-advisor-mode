/**
 * A2 advisor lifecycle manager.
 *
 * "Bind at creation, spawn on first real consultation": a session gets a
 * persisted config at creation time without consuming a subagent capacity
 * slot. The first actual consultation calls `ctx.subagents.startActivation`
 * with the independent `advisor` agent preset (`spawn` provider); every later
 * consultation reuses the same `childId` via `ctx.subagents.sendMessage`.
 *
 * At most one live advisor child per main session, explicit `dispose()` and
 * `drainDescendants()` on disable / session disposal, capacity exhaustion
 * degrades without queueing, and late results are discarded.
 */

import { ADVISOR_PRESET } from './config.js'

const SPAWN_PROVIDER = 'spawn'
const LABEL = 'advisor'

function contentOf(text) {
  return [{ type: 'text', text: String(text ?? '') }]
}

/** Collapse a subagent result into a readable text blob (never throws). */
export function extractResultText(result) {
  if (result === null || result === undefined) return ''
  if (typeof result === 'string') return result
  if (typeof result !== 'object') return String(result)
  if (Array.isArray(result)) return result.map(extractResultText).filter(Boolean).join('\n')
  if (typeof result.text === 'string') return result.text
  if (typeof result.content === 'string') return result.content
  if (Array.isArray(result.content)) {
    return result.content
      .map(block => typeof block === 'string' ? block : (block?.text ?? ''))
      .filter(Boolean).join('\n')
  }
  if (result.error) {
    const message = result.error.message ?? result.error
    return `advisor error: ${typeof message === 'string' ? message : JSON.stringify(message)}`
  }
  if (Array.isArray(result.results)) return result.results.map(extractResultText).filter(Boolean).join('\n')
  try { return JSON.stringify(result) } catch { return '' }
}

/**
 * @param {object} deps
 * @param {Function} deps.getGlobalConfig
 * @param {Function} deps.getSessionConfig
 * @param {Function} deps.updateSessionConfig
 * @param {Function} deps.resolveModel
 * @param {Function} deps.withTimeout
 * @param {object} deps.guard
 */
export function createAdvisorLifecycle(ctx, deps) {
  /** @type {Map<string, object>} sessionId -> live advisor record */
  const bySession = new Map()
  let disposed = false

  function recordOf(sessionId) {
    const key = String(sessionId ?? '')
    return bySession.get(key)
  }

  function statusOf(sessionId) {
    const rec = recordOf(sessionId)
    return rec ? 'active' : 'bound'
  }

  function childIdOf(sessionId) {
    return recordOf(sessionId)?.childId ?? null
  }

  /** Guard against a duplicate spawn for the same session (one advisor max). */
  function canSpawn(sessionId) {
    return !disposed && !bySession.has(String(sessionId))
  }

  function spawnProvider() {
    try {
      return ctx.subagents.getProvider?.(SPAWN_PROVIDER) ?? null
    } catch { return null }
  }

  function capacityAvailable(agent) {
    try {
      const sub = ctx.subagents
      // capacityOf observes without reserving a slot; treat a saturated pool
      // as a degradation rather than queueing.
      if (typeof sub.capacityOf === 'function' && agent) {
        const info = sub.capacityOf(agent)
        if (info && typeof info.running === 'number' && typeof info.limit === 'number') {
          return info.running < info.limit
        }
      }
      const max = sub.maxActiveSubagents
      if (typeof max !== 'number' || !Number.isFinite(max)) return true
      return bySession.size < max
    } catch { return true }
  }

  function markGuard(rec, agentOrId) {
    try { deps.guard?.register?.(agentOrId) } catch { /* guard degrades open */ }
  }

  function unmarkGuard(rec, agentOrId) {
    try { deps.guard?.unregister?.(agentOrId) } catch { /* ignore */ }
  }

  function disposeRecord(rec, { drain = false } = {}) {
    if (!rec) return Promise.resolve()
    bySession.delete(rec.sessionId)
    rec.disposed = true
    unmarkGuard(rec, rec.childId)
    if (rec.activation) {
      markDisposedActivation(rec)
    }
    const parent = ctx.agents?.get?.(rec.parentId)
    const tasks = []
    if (rec.activation?.dispose) {
      tasks.push(Promise.resolve().then(() => rec.activation.dispose()).catch(error => {
        ctx.logger?.warn?.('[advisor] activation dispose failed', error)
      }))
    }
    if (drain && parent && ctx.subagents?.drainDescendants) {
      tasks.push(Promise.resolve().then(() => ctx.subagents.drainDescendants([parent])).catch(error => {
        ctx.logger?.warn?.('[advisor] drainDescendants failed', error)
      }))
    }
    return Promise.allSettled(tasks).then(() => undefined)
  }

  function markDisposedActivation(rec) {
    // Swallow late result rejections so they never surface as unhandled promises.
    if (rec.activation?.result?.catch) {
      rec.activation.result.catch(() => {})
    }
  }

  /**
   * Consult the advisor for one session.
   * @param {object} options
   * @param {object} options.agent - exact live main Agent
   * @param {string} options.prompt - consultation prompt
   * @param {string} [options.reason] - short reason for logging
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{ok:boolean, text?:string, childId?:string, reason?:string}>}
   */
  async function consult({ agent, prompt, reason = 'consult', signal }) {
    if (disposed) return { ok: false, reason: 'plugin-disposed' }
    if (!agent?.id) return { ok: false, reason: 'missing-agent' }
    const sessionId = String(agent.session?.id ?? agent.id)
    const sessionConfig = deps.getSessionConfig(sessionId)
    const globalConfig = deps.getGlobalConfig()
    if (!globalConfig.globalEnabled || !sessionConfig?.enabled) {
      return { ok: false, reason: 'disabled' }
    }
    if (signal?.aborted) return { ok: false, reason: 'aborted' }

    const timeoutMs = globalConfig.consultTimeoutMs
    let rec = recordOf(sessionId)

    // Reuse the same childId across rounds; verify parent is still live.
    if (rec) {
      const liveParent = ctx.agents?.get?.(rec.parentId)
      const liveChild = ctx.agents?.get?.(rec.childId)
      if (!liveParent || liveParent.id !== agent.id) {
        await disposeRecord(rec, { drain: true })
        rec = undefined
      } else if (rec.childId && !liveChild) {
        // Cold resume / child evicted: drop the stale handle and respawn once.
        await disposeRecord(rec)
        rec = undefined
      }
    }

    const modelSelection = deps.resolveModel(sessionConfig, globalConfig)
    if (!modelSelection.provider || !modelSelection.model) {
      return { ok: false, reason: 'no-advisor-model' }
    }

    if (!rec) {
      const provider = spawnProvider()
      if (!provider?.capabilities?.agentPreset || provider.inheritsParentContext || !provider.continuable) {
        ctx.logger?.warn?.('[advisor] spawn provider cannot supply an independent advisor preset')
        return { ok: false, reason: 'preset-unsupported' }
      }
      if (!capacityAvailable(agent)) {
        ctx.logger?.warn?.('[advisor] subagent capacity exhausted; skipping consultation without queueing')
        return { ok: false, reason: 'capacity-exhausted' }
      }

      const activation = await deps.withTimeout(
        ctx.subagents.startActivation({
          provider: SPAWN_PROVIDER,
          parent: agent,
          agentPreset: ADVISOR_PRESET,
          agentOptions: {
            provider: modelSelection.provider,
            model: modelSelection.model,
            ...modelSelection.reasoningEffort ? { reasoningEffort: modelSelection.reasoningEffort } : {},
          },
          delivery: 'caller',
          label: LABEL,
          prompt: contentOf(prompt),
          signal,
        }),
        timeoutMs,
        signal,
        'startActivation',
      )

      rec = {
        sessionId,
        parentId: agent.id,
        childId: activation.childId,
        activation,
        disposed: false,
        modelSelection,
      }
      bySession.set(sessionId, rec)
      markGuard(rec, activation.childId)
      const childAgent = ctx.agents?.get?.(activation.childId)
      if (childAgent) markGuard(rec, childAgent)
      await deps.updateSessionConfig(sessionId, { childId: activation.childId }).catch(() => {})

      const result = await deps.withTimeout(activation.result, timeoutMs, signal, 'activation.result')
      if (rec.disposed) return { ok: false, reason: 'disposed-before-result' }
      return { ok: true, childId: activation.childId, text: extractResultText(result), reason }
    }

    // Existing child: continue the same childId via sendMessage.
    await deps.withTimeout(
      ctx.subagents.sendMessage(agent, rec.childId, contentOf(prompt), { signal }),
      timeoutMs,
      signal,
      'sendMessage',
    )
    if (rec.disposed) return { ok: false, reason: 'disposed-before-result' }
    const childAgent = ctx.agents?.get?.(rec.childId)
    if (childAgent) markGuard(rec, childAgent)

    // The continuable child's assistant output is delivered to this caller via
    // `activation.result` (delivery: 'caller'); result settles after the turn.
    const settled = await deps.withTimeout(
      rec.activation.result.catch(error => ({ error })),
      timeoutMs,
      signal,
      'activation.result',
    ).catch(() => null)
    if (rec.disposed) return { ok: false, reason: 'disposed-before-result' }
    return {
      ok: true,
      childId: rec.childId,
      text: settled ? extractResultText(settled) : '',
      reason,
    }
  }

  /**
   * Disable one session and release its advisor child.
   *
   * The session's record is kept as an explicit opt-out (`userDisabled`), so
   * auto-binding does not revive it. Passing `remove: true` deletes the
   * record entirely instead.
   *
   * @param {string} sessionId - The session to disable.
   * @param {object} [options] - `{ global }` for interval defaults, `{ remove }` to drop the record.
   */
  async function disableSession(sessionId, options = {}) {
    const rec = recordOf(sessionId)
    if (rec) await disposeRecord(rec, { drain: true })
    if (options.remove === true) {
      await deps.updateSessionConfig(sessionId, null, options.global ?? {}).catch(() => {})
      return
    }
    await deps.updateSessionConfig(sessionId, { enabled: false }, options.global ?? {}).catch(() => {})
  }

  /** Dispose all advisors (plugin shutdown). */
  async function disposeAll() {
    disposed = true
    const records = [...bySession.values()]
    await Promise.allSettled(records.map(rec => disposeRecord(rec, { drain: false })))
    bySession.clear()
    deps.guard?.clear?.()
  }

  return {
    consult,
    disableSession,
    disposeAll,
    statusOf,
    childIdOf,
    has(sessionId) { return bySession.has(String(sessionId)) },
    get size() { return bySession.size },
    get disposed() { return disposed },
  }
}

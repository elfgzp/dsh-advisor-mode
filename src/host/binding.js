/**
 * Automatic advisor binding for newly created sessions.
 *
 * The plugin used to require the user to pick an advisor in the New Session
 * row before anything happened, which made a fresh session look "unbound" and
 * left the advisor invisible. This module binds every new session as soon as
 * it is created, while keeping an explicit user opt-out authoritative.
 *
 * The distinction between "never configured" and "explicitly disabled" is
 * carried by the stored record itself:
 *   - no record at all      → the session is auto-bound here
 *   - `userDisabled: true`  → the user chose "无" / `/advisor-mode off`; the
 *                             session stays disabled and is never rebound
 *
 * Binding only writes configuration. The advisor child is still spawned
 * lazily on the first real consultation, so an unused session costs no
 * subagent slot.
 *
 * Subagent children are skipped: their session metadata carries
 * `origin: 'subagent'`, and an advisor must never be bound to an advisor.
 */

import { buildDisabledSessionConfig, normalizeSessionConfig } from './config.js'

/**
 * Whether an agent's session is a subagent child rather than a user-facing
 * session.
 *
 * `childSessionMeta` in the DSH runtime stamps `origin: 'subagent'` on every
 * delegated child, so this check is exact rather than a heuristic on depth.
 *
 * @param {object} agent - The live Agent.
 * @returns {boolean} True for a subagent child session.
 */
export function isSubagentSession(agent) {
  const origin = agent?.session?.header?.origin
  if (origin === 'subagent') return true
  const depth = agent?.session?.header?.delegationDepth
  return typeof depth === 'number' && depth > 0
}

/**
 * Resolve the working directory of a session.
 *
 * The runtime keeps it on `session.header.cwd`; `session.meta.cwd` does not
 * exist, so the advisor prompt used to lose this context.
 *
 * @param {object} agent - The live Agent.
 * @returns {string} The session's working directory, or an empty string.
 */
export function sessionCwd(agent) {
  const cwd = agent?.session?.header?.cwd
  return typeof cwd === 'string' ? cwd : ''
}

/**
 * Create the auto-binding controller.
 *
 * @param {object} deps
 * @param {Function} deps.getGlobalConfig - Resolve the current global config.
 * @param {Function} deps.getSessionConfig - Read one session's stored record.
 * @param {Function} deps.updateSessionConfig - Persist one session's record.
 * @param {Function} deps.onBound - Called after a session was auto-bound.
 * @returns {{ bindSession: Function, dispose: Function }}
 */
export function createAutoBinder(ctx, deps) {
  /** Sessions this process already bound, so we never write twice. */
  const bound = new Set()

  /**
   * Bind one session when it has no record of its own.
   *
   * @param {string} sessionId - The session to bind.
   * @param {object} [agent] - The live Agent, when available.
   * @returns {Promise<object|null>} The stored record, or null when nothing was written.
   */
  async function bindSession(sessionId, agent) {
    const sid = String(sessionId ?? '')
    if (!sid) return null
    if (bound.has(sid)) return null

    const global = deps.getGlobalConfig()
    if (!global.globalEnabled || !global.autoBind) return null

    // An existing record is the user's own decision: bound or explicitly
    // disabled. Auto-binding never overwrites either.
    const existing = deps.getSessionConfig(sid)
    if (existing !== undefined && existing !== null) {
      bound.add(sid)
      return null
    }

    const record = normalizeSessionConfig({
      enabled: true,
      mode: global.mode,
      stepInterval: global.stepInterval,
      timeInterval: global.timeInterval,
    }, global)
    if (!record) return null

    await deps.updateSessionConfig(sid, record, global)
    bound.add(sid)
    ctx.logger?.info?.('[advisor] auto-bound new session', { sessionId: sid })
    try {
      deps.onBound?.(sid, agent, record)
    } catch (error) {
      ctx.logger?.warn?.('[advisor] auto-bind follow-up failed', error)
    }
    return record
  }

  /**
   * Mark a session as explicitly disabled by the user.
   *
   * The record is kept (not deleted) so auto-binding leaves it alone.
   *
   * @param {string} sessionId - The session to disable.
   * @param {object} [global] - The resolved global config.
   * @returns {Promise<object>} The stored disabled record.
   */
  async function disableSession(sessionId, global = {}) {
    const sid = String(sessionId ?? '')
    if (!sid) return null
    const existing = deps.getSessionConfig(sid)
    const record = buildDisabledSessionConfig(existing ?? {}, global)
    await deps.updateSessionConfig(sid, record, global)
    bound.add(sid)
    return record
  }

  /**
   * Forget the in-process "already handled" mark so a session that the user
   * re-enables can be bound again.
   *
   * @param {string} sessionId - The session to forget.
   */
  function forget(sessionId) {
    bound.delete(String(sessionId ?? ''))
  }

  return {
    bindSession,
    disableSession,
    forget,
    dispose() { bound.clear() },
    get boundSessions() { return [...bound] },
  }
}

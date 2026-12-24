/**
 * Slash commands for advisor mode: `/advisor-mode` and `/advisor-status`.
 *
 * `invocation.agent.id` is the sessionId; commands operate on that session's
 * persisted config without requiring a spawned advisor child (Q8=A2: binding
 * exists from session creation, child spawns on first real consultation).
 *
 * Global-off keeps every session's own choice intact: `/advisor-mode on|off`
 * edits the per-session config, while `/advisor-mode global=on|off` toggles
 * the global switch (persisted through `configEditor` when available, otherwise
 * an in-process override).
 */

import { MODES, normalizeSessionConfig, publicSessionConfig } from './config.js'

const USAGE = [
  '用法: /advisor-mode [on|off|status|main=<model>|advisor=<model>|mode=<smart|on-demand|steps|timer>|steps=<N>|seconds=<T>|global=<on|off>|effort=<effort>]',
  '  main=<model>      主模型（会话级 model 选择）',
  '  advisor=<model>   顾问模型（可用 provider/model 或仅 model）',
  '  effort=<effort>   顾问思考程度（off/low/medium/high/max 等）',
  '  mode=...          介入方式：smart 卡点优先 / on-demand 按需 / steps 按步数 / timer 按时间',
  '  steps=<N>         按步数介入的步数间隔',
  '  seconds=<T>       按时间后台审阅的秒数间隔',
  '  global=on|off     全局开关（不清空各会话选择）',
].join('\n')

function ok(text) { return { kind: 'success', text } }
function err(text) { return { kind: 'error', text } }

/** Parse `key=value` tokens and positional words out of rawInput. */
export function parseArgs(rawInput) {
  const tokens = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
  const flags = {}
  const positional = []
  for (const token of tokens) {
    const eq = token.indexOf('=')
    if (eq > 0) {
      const key = token.slice(0, eq).toLowerCase()
      const value = token.slice(eq + 1).trim()
      if (value) flags[key] = value
    } else {
      positional.push(token.toLowerCase())
    }
  }
  return { flags, positional }
}

/** Split a provider/model string into `{provider?, model}`. */
export function parseModelRef(value, catalog) {
  const raw = String(value ?? '').trim()
  if (!raw) return null
  const slash = raw.indexOf('/')
  if (slash > 0) {
    return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) }
  }
  // Prefer a unique catalog model match; otherwise let the host map resolve it.
  const groups = catalog?.groups ?? []
  let found = null
  for (const group of groups) {
    const match = (group.models ?? []).find(m => m.id === raw || m.name === raw)
    if (match) {
      if (found && found.provider !== group.id) return { model: raw } // ambiguous
      found = { provider: group.id, model: match.id }
    }
  }
  return found ?? { model: raw }
}

/** Render a compact human-readable status block. */
export function formatStatus({ sessionId, global, config, status, childId }) {
  const statusText = status === 'active'
    ? '活跃'
    : status === 'bound'
      ? '已绑定（未派生）'
      : status === 'unbound'
        ? '未绑定'
        : '关闭（用户已显式关闭）'
  const lines = [
    `顾问模式：${global.globalEnabled ? '全局开启' : '全局关闭'}`,
    `本会话 (${sessionId})：${statusText}`,
  ]
  if (config) {
    const model = config.provider || config.model
      ? `${config.provider ? config.provider + '/' : ''}${config.model ?? ''}`
      : '继承全局默认'
    lines.push(`顾问模型：${model}${config.reasoningEffort ? ` (${config.reasoningEffort})` : ''}`)
    lines.push(`介入方式：${config.mode}（步数=${config.stepInterval}，时间=${config.timeInterval}s）`)
  } else {
    lines.push('本会话未启用顾问')
  }
  if (config?.userDisabled) lines.push('（本会话由用户显式关闭，自动绑定不会复活它）')
  if (childId) lines.push(`顾问子会话：${childId}`)
  return lines.join('\n')
}

/**
 * Register both commands.
 * @param {object} deps
 * @param {Function} deps.getGlobalConfig
 * @param {Function} deps.setGlobalConfig
 * @param {Function} deps.getSessionConfig
 * @param {Function} deps.updateSessionConfig
 * @param {Function} deps.getCatalog
 * @param {Function} deps.getSessionStatus
 * @param {Function} deps.childIdOf
 * @param {Function} deps.selectMainModel
 */
export function registerCommands(ctx, deps) {
  const mainHandler = async (invocation) => {
    try {
      const { flags, positional } = parseArgs(invocation.rawInput)
      const sessionId = String(invocation.agent?.session?.id ?? invocation.agent?.id ?? '')
      if (!sessionId) return err('无法确定当前会话')
      const global = deps.getGlobalConfig()
      const cmd = positional[0]

      // Global switch toggles without clearing any session's own choice.
      if (flags.global !== undefined) {
        const desired = flags.global === 'on' || flags.global === 'true' || flags.global === '1'
          ? true
          : flags.global === 'off' || flags.global === 'false' || flags.global === '0'
            ? false : null
        if (desired === null) return err('global 只接受 on 或 off')
        await deps.setGlobalConfig({ globalEnabled: desired })
        return ok(`顾问全局开关已${desired ? '开启' : '关闭'}（各会话选择已保留）`)
      }

      if (cmd === 'status' || positional.length === 0) {
        return ok(formatStatus({
          sessionId,
          global,
          config: publicSessionConfig(deps.getSessionConfig(sessionId)),
          status: deps.getSessionStatus(sessionId),
          childId: deps.childIdOf(sessionId),
        }))
      }

      const patch = {}
      if (cmd === 'on') patch.enabled = true
      else if (cmd === 'off') patch.enabled = false
      else if (cmd !== undefined && positional.length === 1 && !Object.keys(flags).length) {
        return err(USAGE)
      }

      if (flags.mode !== undefined) {
        if (!MODES.includes(flags.mode)) return err(`未知介入方式: ${flags.mode}（可用 ${MODES.join('|')}）`)
        patch.mode = flags.mode
      }
      if (flags.steps !== undefined) {
        const n = Number(flags.steps)
        if (!Number.isInteger(n) || n < 1) return err('steps 必须是 >= 1 的整数')
        patch.stepInterval = n
      }
      if (flags.seconds !== undefined) {
        const n = Number(flags.seconds)
        if (!Number.isInteger(n) || n < 1) return err('seconds 必须是 >= 1 的整数')
        patch.timeInterval = n
      }
      if (flags.advisor !== undefined) {
        const model = parseModelRef(flags.advisor, await deps.getCatalog())
        if (!model?.model) return err('advisor 模型无效')
        Object.assign(patch, model)
      }
      if (flags.main !== undefined) {
        const model = parseModelRef(flags.main, await deps.getCatalog())
        if (!model?.model) return err('main 模型无效')
        const applied = await deps.selectMainModel?.(sessionId, model, invocation.signal)
        if (applied === false) return err('当前会话无法切换主模型')
      }
      if (flags.effort !== undefined) patch.reasoningEffort = flags.effort

      if (Object.keys(patch).length === 0) return err(USAGE)

      let next
      if (patch.enabled === false || cmd === 'off') {
        // An explicit off is persisted as a user opt-out so the automatic
        // binding never revives this session.
        await deps.lifecycle.disableSession(sessionId, { global })
        next = deps.getSessionConfig(sessionId)
      } else {
        const current = deps.getSessionConfig(sessionId)
        const merged = normalizeSessionConfig(
          current
            ? {
                ...current,
                ...patch,
                enabled: patch.enabled ?? current.enabled ?? true,
                // Re-enabling clears the explicit opt-out marker.
                userDisabled: false,
              }
            : { ...patch, enabled: true, userDisabled: false },
          global,
        )
        await deps.updateSessionConfig(sessionId, merged, global)
        next = merged
        // Refresh timers immediately when switching into/out of timer mode.
        deps.review?.syncSessionTimer?.(sessionId, invocation.agent)
      }

      return ok(formatStatus({
        sessionId,
        global: deps.getGlobalConfig(),
        config: publicSessionConfig(next),
        status: deps.getSessionStatus(sessionId),
        childId: deps.childIdOf(sessionId),
      }))
    } catch (error) {
      ctx.logger?.warn?.('[advisor] /advisor-mode failed', error)
      return err(`设置失败: ${error?.message ?? String(error)}`)
    }
  }

  const statusHandler = (invocation) => {
    try {
      const sessionId = String(invocation.agent?.session?.id ?? invocation.agent?.id ?? '')
      return ok(formatStatus({
        sessionId,
        global: deps.getGlobalConfig(),
        config: publicSessionConfig(deps.getSessionConfig(sessionId)),
        status: deps.getSessionStatus(sessionId),
        childId: deps.childIdOf(sessionId),
      }))
    } catch (error) {
      ctx.logger?.warn?.('[advisor] /advisor-status failed', error)
      return err(`状态读取失败: ${error?.message ?? String(error)}`)
    }
  }

  ctx.commands.register({
    definitionId: 'dsh-advisor-mode',
    name: 'advisor-mode',
    description: 'Configure or toggle the session advisor (model, mode, intervals, global switch)',
    handler: mainHandler,
  })
  ctx.commands.register({
    definitionId: 'dsh-advisor-status',
    name: 'advisor-status',
    description: 'Show advisor binding, model, mode and activation status',
    handler: statusHandler,
  })
}

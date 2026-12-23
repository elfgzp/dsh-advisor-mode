/**
 * On-demand blocked-point consultations and periodic review state machine.
 *
 * Hard anti-recursion invariants:
 * - Only main-session effective progress is counted: messages with source kind
 *   `subagent-settled` or `agent-message` are filtered out.
 * - Watermark `(sessionId, lastReviewedTurn, lastReviewedStep)` is persisted per
 *   session and advances only after a review attempt settles.
 * - Dedupe key `(sessionId, turn, step, reviewKind)` suppresses repeated work.
 * - Per-session self-lock prevents overlapping reviews.
 * - Every `await` is bounded by `Promise.race` + `payload.signal` + timeout.
 *
 * Integration points:
 * - `agent/pre-step` waterfall: by-step mode truly pauses the main agent while
 *   awaiting the advisor, and returns `{...decision, messages}` to preserve
 *   `startsRequestSeries`.
 * - `ctx.timer.interval`: by-timer mode runs a background advisory via
 *   `delivery:'caller'` + `agent.inject()` (never wakes an idle driver).
 * - On-demand mode: advises when the main agent appears blocked (repeated
 *   failures / error burst / explicit request).
 */

import { randomUUID } from 'node:crypto'

const NON_PROGRESS_SOURCES = new Set(['subagent-settled', 'agent-message'])
const MAX_CONTEXT_CHARS = 6000

/** Build one model-visible advisor notice without waking an idle driver. */
export function createAdvisorNotice(text, tag = 'advisor') {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text ?? '') }],
    source: { kind: 'advisor-mode', form: 'notice', summary: String(tag) },
  }
}

/** Trim text to a bounded window so prompts never explode context. */
function clampText(text, max = MAX_CONTEXT_CHARS) {
  const s = String(text ?? '')
  return s.length > max ? `${s.slice(0, max)}\n...[truncated]` : s
}

/** Extract readable text from LLM content blocks. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(b => (typeof b === 'string' ? b : b?.text ?? '')).filter(Boolean).join('\n')
}

/** Decide whether a pre-step message batch represents effective main progress. */
export function isEffectiveProgress(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false
  return messages.some(msg => {
    const kind = msg?.source?.kind
    if (NON_PROGRESS_SOURCES.has(kind)) return false
    if (kind === 'advisor-mode') return false
    return true
  })
}

/** Extract a compact, bounded summary of recent main-session context. */
export function summarizeContext(messages, session, turn, step, kind) {
  const lines = []
  for (const msg of messages ?? []) {
    const kindOf = msg?.source?.kind
    if (NON_PROGRESS_SOURCES.has(kindOf)) continue
    const role = msg?.role ?? kindOf ?? 'message'
    const body = clampText(textOf(msg?.content), 1200)
    if (body.trim()) lines.push(`[${role}] ${body}`)
  }
  const recent = lines.slice(-14).join('\n')
  const cwd = session?.meta?.cwd ?? ''
  return [
    `你是主会话的只读顾问（第 ${turn} 轮 / 第 ${step} 步，触发=${kind}）。`,
    '你不执行任何修改，只给出可执行的下一步方案；只给诊断而不含可执行步骤会被追问一次。',
    cwd ? `工作目录: ${cwd}` : '',
    '--- 主会话近期有效上下文 ---',
    recent || '(暂无可摘要文本)',
    '--- 请输出 ---',
    '1) 当前卡点/风险判断；2) 至少 2 条可执行步骤（含具体文件/命令/接口或验证方式）；3) 若需主 agent 补证据，明确列出。',
  ].filter(Boolean).join('\n')
}

/**
 * Parse advisor output for an actionable plan. Accepts plain prose as well as
 * structured markers; only diagnosis without any actionable step triggers one
 * follow-up question.
 */
export function hasActionablePlan(text) {
  const s = String(text ?? '').trim()
  if (!s) return false
  const actionHints = [
    /(?:^|\n)\s*(?:\d+[.)、]|[-*])\s+\S+/m,
    /(?:建议|下一步|方案|步骤|执行|运行|修改|调用|检查|验证|先|然后|应当|可以|需要|请|should|next step|run |modify |check |try )/i,
    /```/,
  ]
  return actionHints.some(re => re.test(s))
}

const FOLLOWUP_PROMPT = [
  '你上一轮只给出了诊断，没有可执行方案。',
  '请针对当前卡点补充至少 2 条具体可执行步骤（含具体目标、命令/接口或验证方式），不要重复纯 diagnosis。',
].join(' ')

/**
 * Create the review state machine.
 * @param {object} deps
 * @param {Function} deps.getGlobalConfig
 * @param {Function} deps.getSessionConfig
 * @param {Function} deps.updateSessionConfig
 * @param {Function} deps.lifecycle
 * @param {Function} deps.withTimeout
 */
export function createReviewController(ctx, deps) {
  const locks = new Set()
  const dedupe = new Map()
  const timers = new Map()
  const lastSeen = new Map()
  let disposed = false

  function enabledFor(sessionId) {
    const globalCfg = deps.getGlobalConfig()
    const sessionCfg = deps.getSessionConfig(sessionId)
    return globalCfg.globalEnabled && Boolean(sessionCfg?.enabled)
  }

  function globalCfg() {
    return deps.getGlobalConfig()
  }

  function dedupeKey(sessionId, turn, step, reviewKind) {
    return `${String(sessionId)}|${turn}|${step}|${reviewKind}`
  }

  function isDuplicate(sessionId, turn, step, reviewKind) {
    const key = dedupeKey(sessionId, turn, step, reviewKind)
    return dedupe.has(key)
  }

  function markDedupe(sessionId, turn, step, reviewKind) {
    const key = dedupeKey(sessionId, turn, step, reviewKind)
    dedupe.set(key, Date.now())
    if (dedupe.size > 2000) {
      const oldest = dedupe.keys().next().value
      if (oldest !== undefined) dedupe.delete(oldest)
    }
  }

  /** Ask the advisor, and ask once more when the answer lacks an actionable plan. */
  async function consultWithFollowup(agent, prompt, signal) {
    let result = await deps.lifecycle.consult({ agent, prompt, reason: 'review', signal })
    if (!result.ok) return result
    if (hasActionablePlan(result.text)) return result
    const followup = await deps.lifecycle.consult({
      agent,
      prompt: `${FOLLOWUP_PROMPT}\n\n--- 上一轮顾问回复 ---\n${clampText(result.text, 2000)}`,
      reason: 'followup',
      signal,
    })
    return followup.ok ? followup : result
  }

  /**
   * Run one review under per-session lock, dedupe, watermark, signal and timeout.
   * Returns `{ ok, text?, reason?, skipped? }`. Never throws.
   */
  async function runReview({ agent, turn, step, reviewKind, prompt, signal, advanceWatermark = true }) {
    const sessionId = String(agent?.session?.id ?? agent?.id ?? '')
    if (disposed || !agent?.id || !sessionId) return { ok: false, reason: 'invalid-agent' }
    if (!enabledFor(sessionId)) return { ok: false, reason: 'disabled' }
    if (signal?.aborted) return { ok: false, reason: 'aborted' }
    if (locks.has(sessionId)) return { ok: false, reason: 'busy' }
    if (isDuplicate(sessionId, turn, step, reviewKind)) {
      return { ok: false, reason: 'duplicate' }
    }

    const cfg = deps.getSessionConfig(sessionId)
    const watermarkTurn = Number(cfg?.lastReviewedTurn ?? 0)
    const watermarkStep = Number(cfg?.lastReviewedStep ?? 0)
    if (reviewKind === 'step' && turn < watermarkTurn) return { ok: false, reason: 'stale-watermark' }

    locks.add(sessionId)
    markDedupe(sessionId, turn, step, reviewKind)
    try {
      const timeoutMs = globalCfg().consultTimeoutMs
      const result = await deps.withTimeout(
        consultWithFollowup(agent, prompt, signal),
        timeoutMs + 2000,
        signal,
        'review',
      )
      if (advanceWatermark && result.ok) {
        await deps.updateSessionConfig(sessionId, {
          lastReviewedTurn: turn,
          lastReviewedStep: step,
        }).catch(() => {})
      }
      return result
    } catch (error) {
      ctx.logger?.warn?.('[advisor] review failed', error)
      return { ok: false, reason: error?.code ?? error?.name ?? 'error' }
    } finally {
      locks.delete(sessionId)
    }
  }

  /** Install `agent/pre-step` waterfall for step-interval and on-demand checks. */
  function installPreStep() {
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        if (decision.kind === 'reject' || payload.signal?.aborted || disposed) return decision
        const { agent, turn, step, messages, signal } = payload
        if (!agent?.id || !agent.session?.id) return decision
        // Never run periodic reviews inside advisor children themselves.
        if (deps.lifecycle.guard?.isAdvisor?.(agent.id)) return decision
        const sessionId = String(agent.session.id)
        if (!isEffectiveProgress(messages)) return decision
        if (!enabledFor(sessionId)) return decision

        const cfg = deps.getSessionConfig(sessionId)
        const g = globalCfg()
        const mode = cfg?.mode ?? g.mode
        const stepEvery = cfg?.stepInterval ?? g.stepInterval
        const coord = lastSeen.get(sessionId)
        const sameTurn = coord?.turn === turn
        const effectiveStep = sameTurn ? Math.max(coord.step, step) : step
        lastSeen.set(sessionId, { turn, step: effectiveStep })

        const shouldStepReview = mode === 'steps' && step > 0 && effectiveStep > 0 && effectiveStep % stepEvery === 0
        const shouldDemandReview = mode === 'on-demand' && detectBlockedPoint(messages)
        if (!shouldStepReview && !shouldDemandReview) return decision

        const reviewKind = shouldStepReview ? 'step' : 'on-demand'
        const prompt = summarizeContext(messages, agent.session, turn, step, reviewKind)
        const result = await runReview({
          agent,
          turn,
          step,
          reviewKind,
          prompt,
          signal,
          advanceWatermark: shouldStepReview,
        })
        if (!result.ok || !result.text) return decision
        const notice = createAdvisorNotice(
          `[顾问建议 · ${reviewKind}]\n${clampText(result.text, 3000)}`,
          'advisor-review',
        )
        return { ...decision, messages: decision.messages.concat(notice) }
      } catch (error) {
        ctx.logger?.warn?.('[advisor] pre-step review degraded, allowing step', error)
        return decision
      }
    }, { prepend: false })
  }

  /** Heuristic for "main agent is stuck" in on-demand mode. */
  function detectBlockedPoint(messages) {
    const recent = (messages ?? []).slice(-6)
    const errorCount = recent.filter(m => {
      const s = JSON.stringify(m?.content ?? '').toLowerCase()
      return m?.role === 'tool' && /(error|failed|timeout|exception|denied|retry)/.test(s)
    }).length
    if (errorCount >= 2) return true
    return recent.some(m => {
      const s = textOf(m?.content).toLowerCase()
      return /(卡住|无法继续|阻塞|反复失败|卡点|stuck|blocked|cannot proceed|don't know how to|不确定怎么)/.test(s)
    })
  }

  /** Start or stop the timer for one session in `timer` mode. */
  function syncSessionTimer(sessionId, agent) {
    const cfg = deps.getSessionConfig(sessionId)
    const g = globalCfg()
    const mode = cfg?.mode ?? g.mode
    const seconds = cfg?.timeInterval ?? g.timeInterval

    const existing = timers.get(sessionId)
    if (!g.globalEnabled || !cfg?.enabled || (mode !== 'timer' && existing?.mode !== 'timer')) {
      if (existing) {
        existing.dispose?.()
        timers.delete(sessionId)
      }
      return
    }
    if (existing && existing.seconds === seconds && existing.agentId === agent?.id) return
    existing?.dispose?.()
    const dispose = ctx.timer.interval(() => {
      void tickTimer(sessionId, agent)
    }, Math.max(1, seconds) * 1000)
    timers.set(sessionId, { dispose, seconds, mode, agentId: agent?.id })
  }

  /** One background timer tick: silent `delivery:'caller'` + `agent.inject()`. */
  async function tickTimer(sessionId, agentRef) {
    const agent = ctx.agents?.get?.(agentRef?.id ?? '') ?? agentRef
    if (!agent || disposed || !enabledFor(sessionId)) return
    if (agent.status !== 'running') return // inject does not wake idle; only inject while running
    const coord = lastSeen.get(sessionId) ?? { turn: 0, step: 0 }
    const reviewKind = 'timer'
    const prompt = [
      `你是主会话的只读顾问（定时审阅，第 ${coord.turn} 轮 / 第 ${coord.step} 步）。`,
      '基于当前会话方向给出体检：是否有偏差、风险、下一步可执行建议。只给诊断会被追问一次。',
      `工作目录: ${agent.session?.meta?.cwd ?? ''}`,
    ].filter(Boolean).join('\n')
    const result = await runReview({
      agent,
      turn: coord.turn,
      step: coord.step,
      reviewKind,
      prompt,
      signal: undefined,
      advanceWatermark: false,
    })
    if (!result.ok || !result.text) return
    try {
      // inject queues model-visible context for the next step boundary and
      // does NOT wake an idle driver; the main model decides whether to act.
      agent.inject(createAdvisorNotice(
        `[顾问定时审阅]\n${clampText(result.text, 3000)}`,
        'advisor-timer',
      ))
    } catch (error) {
      ctx.logger?.warn?.('[advisor] inject notice failed', error)
    }
  }

  /** Wire agent lifecycle to keep timer subscriptions fresh and release advisors. */
  function installLifecycleHooks() {
    ctx.on('agent/created', ({ agent }) => {
      if (!agent?.session?.id) return
      if (deps.lifecycle.guard?.isAdvisor?.(agent.id)) return
      syncSessionTimer(String(agent.session.id), agent)
    }, { global: true })
    ctx.on('agent/disposed', ({ agent }) => {
      if (!agent?.session?.id) return
      const sessionId = String(agent.session.id)
      const timer = timers.get(sessionId)
      if (timer?.agentId === agent.id) {
        timer.dispose?.()
        timers.delete(sessionId)
      }
      void deps.lifecycle.disableSession(sessionId)
    }, { global: true })
    ctx.on('agent/status', ({ agent, status }) => {
      if (!agent?.session?.id || status !== 'running') return
      if (deps.lifecycle.guard?.isAdvisor?.(agent.id)) return
      syncSessionTimer(String(agent.session.id), agent)
    }, { global: true })
  }

  installPreStep()
  installLifecycleHooks()

  return {
    runReview,
    syncSessionTimer,
    tickTimer,
    installPreStep,
    hasActionablePlan,
    isEffectiveProgress,
    summarizeContext,
    dispose() {
      disposed = true
      for (const timer of timers.values()) timer.dispose?.()
      timers.clear()
      locks.clear()
      dedupe.clear()
      lastSeen.clear()
    },
    get activeLocks() { return [...locks] },
    get timerSessions() { return [...timers.keys()] },
  }
}

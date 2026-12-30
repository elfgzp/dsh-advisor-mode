/**
 * Blocked-point consultations and periodic review state machine.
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
 * Intervention order in the default `smart` mode:
 *   1. A detected blocked point consults the advisor immediately, bypassing
 *      the step threshold.
 *   2. Without a blocked point, every `stepInterval` steps trigger a review.
 * The explicit `on-demand` / `steps` / `timer` modes keep their old meaning.
 *
 * Integration points:
 * - `agent/pre-step` waterfall: by-step mode truly pauses the main agent while
 *   awaiting the advisor, and returns `{...decision, messages}` to preserve
 *   `startsRequestSeries`.
 * - `ctx.timer.interval`: by-timer mode runs a background advisory via
 *   `delivery:'caller'` + `agent.inject()` (never wakes an idle driver).
 * - `tools/post-execute` + `agent/error`: observe tool failures and step
 *   errors, which is where the blocked-point signals actually come from.
 *
 * Why the signals are collected from events rather than from the pre-step
 * message batch: `agent/pre-step` only carries the user-role messages claimed
 * from the inbox. Tool results and model output never appear there, so a
 * heuristic that counted `role === 'tool'` messages could never fire.
 */

import { randomUUID } from 'node:crypto'

const NON_PROGRESS_SOURCES = new Set(['subagent-settled', 'agent-message'])
const MAX_CONTEXT_CHARS = 6000

/** How many consecutive identical tool failures count as a blocked point. */
const REPEATED_TOOL_FAILURE_THRESHOLD = 2
/** How many tool failures inside the recent window count as an error burst. */
const TOOL_ERROR_BURST_THRESHOLD = 3
/** How many assistant steps without any progress count as a stuck loop. */
const NO_PROGRESS_STEP_THRESHOLD = 3

/**
 * Phrases that mean the main agent said it is blocked or wants to give up.
 *
 * These are matched against the assistant's own output, so a plain question
 * such as "1+1 等于几" never matches.
 */
const BLOCKED_PHRASES = [
  /卡住|无法继续|阻塞|反复失败|卡点|走不通|没有进展|没有进度|陷入循环|试不出来|解决不了|无从下手/,
  /stuck|cannot proceed|can'?t proceed|blocked|not making progress|no progress|going in circles|giving up/i,
]

/**
 * Phrases that mean the main agent is about to abandon its current approach.
 */
const GIVE_UP_PHRASES = [
  /换个方向|换个思路|另辟蹊径|重新开始|不再继续|先放弃|暂时搁置|退一步|改用别的方案|换一条路/,
  /try a different approach|switch approach|start over|give up on|abandon|drop this approach/i,
]

/**
 * Phrases that mark a high-risk decision the advisor should weigh in on.
 */
const HIGH_RISK_PHRASES = [
  /删库|删除全部|force push|强制推送|reset --hard|生产环境.*删除|drop table|rm -rf|清空数据|覆盖.*生产/,
  /deleting (the )?(whole|entire) database|force[- ]push|wipe.*data|destructive/i,
]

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
export function textOf(content) {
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

/**
 * Extract a compact, bounded summary of recent main-session context.
 *
 * @param {object[]} messages - The claimed pre-step messages.
 * @param {object} session - The live Session.
 * @param {number} turn - Current turn.
 * @param {number} step - Current step.
 * @param {string} kind - Trigger kind, shown to the advisor.
 * @param {object} [extra] - Extra context lines (signals, cwd).
 * @returns {string} The advisor prompt.
 */
export function summarizeContext(messages, session, turn, step, kind, extra = {}) {
  const lines = []
  for (const msg of messages ?? []) {
    const kindOf = msg?.source?.kind
    if (NON_PROGRESS_SOURCES.has(kindOf)) continue
    const role = msg?.role ?? kindOf ?? 'message'
    const body = clampText(textOf(msg?.content), 1200)
    if (body.trim()) lines.push(`[${role}] ${body}`)
  }
  const recent = lines.slice(-14).join('\n')
  const cwd = extra.cwd ?? session?.header?.cwd ?? ''
  return [
    `你是主会话的只读顾问（第 ${turn} 轮 / 第 ${step} 步，触发=${kind}）。`,
    '你不执行任何修改，只给出可执行的下一步方案；只给诊断而不含可执行步骤会被追问一次。',
    cwd ? `工作目录: ${cwd}` : '',
    extra.signalText ? `卡点信号: ${extra.signalText}` : '',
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
 * One session's accumulated blocked-point evidence.
 *
 * The counters are deliberately small and bounded: they exist to answer "is
 * the main agent stuck right now", not to mirror the whole transcript.
 */
function createSignalState() {
  return {
    /** Recent tool failures: `{ name, signature, message }`. */
    toolFailures: [],
    /** Count of consecutive failures with the same tool + arguments signature. */
    repeatCount: 0,
    /** Signature of the last failure, for the repeat counter. */
    repeatSignature: '',
    /** Consecutive assistant steps that produced no usable progress. */
    stagnantSteps: 0,
    /** Assistant text that mentions being blocked or giving up. */
    blockedText: '',
    /** Assistant text that mentions a high-risk decision. */
    riskyText: '',
    /** Turn/step where the current evidence was collected. */
    turn: 0,
    step: 0,
  }
}

/**
 * Normalize tool arguments into a stable signature so the same failing call
 * is recognized across steps.
 *
 * @param {unknown} args - The tool arguments.
 * @returns {string} A short signature.
 */
export function toolArgsSignature(args) {
  try {
    const text = JSON.stringify(args ?? null)
    if (typeof text !== 'string') return ''
    return text.slice(0, 200)
  } catch {
    return ''
  }
}

/**
 * Detect a blocked point from one batch of observed signals.
 *
 * The detection is deliberately conservative so ordinary conversation is never
 * mistaken for a stuck agent:
 * - a repeated identical tool failure (same tool + same arguments, twice)
 * - an error burst (three tool failures in the recent window)
 * - consecutive assistant steps with no progress
 * - the agent's own text saying it is blocked or about to give up
 * - the agent's text proposing a high-risk action
 *
 * @param {object} signals - The accumulated signal state.
 * @param {object} [extra] - Optional extra evidence for this check.
 * @returns {{ blocked: boolean, reasons: string[], severity: 'none'|'low'|'high' }} The verdict.
 */
export function detectBlockedPoint(signals, extra = {}) {
  const reasons = []
  let severity = 'none'

  const failures = signals?.toolFailures ?? []
  const repeatCount = Number(signals?.repeatCount ?? 0)
  const stagnantSteps = Number(signals?.stagnantSteps ?? 0)

  if (repeatCount >= REPEATED_TOOL_FAILURE_THRESHOLD) {
    reasons.push(`同一工具重复失败 ${repeatCount} 次`)
    severity = 'high'
  } else if (failures.length >= TOOL_ERROR_BURST_THRESHOLD) {
    reasons.push(`连续 ${failures.length} 次工具报错`)
    severity = 'high'
  }

  if (stagnantSteps >= NO_PROGRESS_STEP_THRESHOLD) {
    reasons.push(`连续 ${stagnantSteps} 个步骤没有进展`)
    severity = severity === 'high' ? 'high' : 'low'
  }

  const blockedText = String(signals?.blockedText ?? '')
  if (blockedText) {
    reasons.push('主 agent 自述卡住')
    severity = severity === 'high' ? 'high' : 'low'
  }

  const giveUpText = String(extra.giveUpText ?? signals?.giveUpText ?? '')
  if (giveUpText) {
    reasons.push('主 agent 拟放弃当前方向')
    severity = 'high'
  }

  const riskyText = String(extra.riskyText ?? signals?.riskyText ?? '')
  if (riskyText) {
    reasons.push('涉及高风险决策')
    severity = 'high'
  }

  return {
    blocked: reasons.length > 0,
    reasons,
    severity: reasons.length > 0 ? severity : 'none',
  }
}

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
  /** Per-session blocked-point evidence. */
  const signals = new Map()
  let disposed = false

  function enabledFor(sessionId) {
    const globalCfg = deps.getGlobalConfig()
    const sessionCfg = deps.getSessionConfig(sessionId)
    return globalCfg.globalEnabled && Boolean(sessionCfg?.enabled)
  }

  function globalCfg() {
    return deps.getGlobalConfig()
  }

  function signalState(sessionId) {
    const key = String(sessionId)
    let state = signals.get(key)
    if (!state) {
      state = createSignalState()
      signals.set(key, state)
    }
    return state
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

  /**
   * Ask the advisor, and ask once more when the answer lacks an actionable plan.
   */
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

  /**
   * Observe one tool execution outcome for blocked-point evidence.
   *
   * Only the main session's own tool calls count; an advisor child never
   * contributes (it would report its own denied writes as a blocked point).
   *
   * @param {object} exec - The tool execution.
   * @param {object} result - The tool result.
   */
  function observeToolResult(exec, result) {
    if (disposed) return
    const agent = exec?.agent
    if (!agent?.id) return
    if (deps.lifecycle.guard?.isAdvisor?.(agent.id)) return
    const sessionId = String(agent?.session?.id ?? '')
    if (!sessionId) return
    const state = signalState(sessionId)
    if (!result?.isError) {
      // A successful call breaks a repeat streak; the burst window is kept.
      state.repeatCount = 0
      state.repeatSignature = ''
      // A successful tool call is concrete progress.
      state.stagnantSteps = 0
      return
    }
    const signature = `${exec?.name ?? ''}|${toolArgsSignature(exec?.arguments)}`
    const message = String(result?.error?.message ?? '')
    state.toolFailures.push({
      name: exec?.name ?? '',
      signature,
      message: message.slice(0, 300),
    })
    if (state.toolFailures.length > 8) state.toolFailures.shift()
    if (state.repeatSignature === signature) state.repeatCount += 1
    else {
      state.repeatSignature = signature
      state.repeatCount = 1
    }
    // A failing call is a step without progress.
    state.stagnantSteps += 1
    if (state.stagnantSteps > NO_PROGRESS_STEP_THRESHOLD * 3) {
      state.stagnantSteps = NO_PROGRESS_STEP_THRESHOLD * 3
    }
  }

  /**
   * Observe one assistant output for blocked / give-up / risky language.
   *
   * @param {object} agent - The main agent.
   * @param {string} text - The assistant text.
   */
  function observeAssistantText(agent, text) {
    if (disposed) return
    if (!agent?.id || !text) return
    if (deps.lifecycle.guard?.isAdvisor?.(agent.id)) return
    const sessionId = String(agent?.session?.id ?? '')
    if (!sessionId) return
    const state = signalState(sessionId)
    if (BLOCKED_PHRASES.some(re => re.test(text))) {
      state.blockedText = text.slice(0, 300)
    }
    if (GIVE_UP_PHRASES.some(re => re.test(text))) {
      state.giveUpText = text.slice(0, 300)
    }
    if (HIGH_RISK_PHRASES.some(re => re.test(text))) {
      state.riskyText = text.slice(0, 300)
    }
  }

  /**
   * Observe one step boundary: reset the stagnation counter on progress and
   * advance it when a step produced nothing usable.
   *
   * @param {object} agent - The main agent.
   * @param {boolean} progressed - Whether the step produced progress.
   */
  function observeStepProgress(agent, progressed) {
    if (disposed) return
    if (!agent?.id) return
    if (deps.lifecycle.guard?.isAdvisor?.(agent.id)) return
    const sessionId = String(agent?.session?.id ?? '')
    if (!sessionId) return
    const state = signalState(sessionId)
    if (progressed) state.stagnantSteps = 0
    else state.stagnantSteps += 1
    if (state.stagnantSteps > NO_PROGRESS_STEP_THRESHOLD * 3) {
      state.stagnantSteps = NO_PROGRESS_STEP_THRESHOLD * 3
    }
  }

  /**
   * Install `agent/pre-step` waterfall for step-interval and blocked-point checks.
   */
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

        // A blocked point wins over the step threshold in `smart` mode.
        const state = signalState(sessionId)
        const verdict = detectBlockedPoint(state)
        const smartBlocked = mode === 'smart' && verdict.blocked

        // `steps` mode (and the `smart` fallback) reviews on the step
        // threshold. `on-demand` and the `smart` blocked-point path need
        // actual blocked-point evidence, so plain conversation never triggers.
        const shouldStepReview = effectiveStep > 0
          && effectiveStep % stepEvery === 0
          && (mode === 'steps' || mode === 'smart')
        const shouldDemandReview = verdict.blocked
          && (mode === 'on-demand' || mode === 'smart')

        if (!shouldStepReview && !shouldDemandReview) return decision

        // Blocked point: consult right away, ignoring the step threshold.
        const reviewKind = smartBlocked || mode === 'on-demand' ? 'blocked' : 'step'
        if (reviewKind === 'step' && !shouldStepReview) return decision
        if (reviewKind === 'blocked' && !shouldDemandReview) return decision

        const signalText = verdict.reasons.join('；')
        const prompt = summarizeContext(messages, agent.session, turn, step, reviewKind, {
          cwd: deps.getSessionCwd?.(agent) ?? agent?.session?.header?.cwd ?? '',
          signalText,
        })
        const result = await runReview({
          agent,
          turn,
          step,
          reviewKind,
          prompt,
          signal,
          advanceWatermark: reviewKind === 'step',
        })
        if (!result.ok || !result.text) return decision
        // The evidence has been handed to the advisor; start counting again.
        resetSignals(sessionId)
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

  /** Clear the accumulated blocked-point evidence for one session. */
  function resetSignals(sessionId) {
    const state = signals.get(String(sessionId))
    if (!state) return
    state.toolFailures = []
    state.repeatCount = 0
    state.repeatSignature = ''
    state.stagnantSteps = 0
    state.blockedText = ''
    state.giveUpText = ''
    state.riskyText = ''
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
    const timer = ctx['std:timer'] ?? ctx.timer
    const dispose = timer.interval(() => {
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
      `工作目录: ${agent.session?.header?.cwd ?? ''}`,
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

  /**
   * Wire agent lifecycle to keep timer subscriptions fresh and release advisors.
   */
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
      signals.delete(sessionId)
      void deps.lifecycle.disableSession(sessionId)
    }, { global: true })
    ctx.on('agent/status', ({ agent, status }) => {
      if (!agent?.session?.id || status !== 'running') return
      if (deps.lifecycle.guard?.isAdvisor?.(agent.id)) return
      syncSessionTimer(String(agent.session.id), agent)
    }, { global: true })
  }

  /**
   * Wire the observation events that feed the blocked-point detector.
   *
   * `tools/post-execute` is used instead of `tools/result` because it carries
   * the normalized outcome (`isError`) and observes every dispatch, including
   * nested program calls.
   */
  function installObservationHooks() {
    ctx.on('tools/post-execute', async (exec, result, next) => {
      try {
        observeToolResult(exec, result)
      } catch (error) {
        ctx.logger?.warn?.('[advisor] tool observation failed', error)
      }
      return next()
    }, { global: true })

    ctx.on('agent/error', ({ agent, error }) => {
      try {
        if (!agent?.id) return
        if (deps.lifecycle.guard?.isAdvisor?.(agent.id)) return
        const sessionId = String(agent?.session?.id ?? '')
        if (!sessionId) return
        const state = signalState(sessionId)
        const message = String(error?.message ?? error ?? '')
        state.toolFailures.push({
          name: 'agent/error',
          signature: `agent-error|${message.slice(0, 120)}`,
          message: message.slice(0, 300),
        })
        if (state.toolFailures.length > 8) state.toolFailures.shift()
        if (state.repeatSignature === state.toolFailures[state.toolFailures.length - 1].signature) {
          state.repeatCount += 1
        } else {
          state.repeatSignature = state.toolFailures[state.toolFailures.length - 1].signature
          state.repeatCount = 1
        }
      } catch (error) {
        ctx.logger?.warn?.('[advisor] agent error observation failed', error)
      }
    }, { global: true })

    // The assistant's own words are the strongest "I am stuck" signal.
    ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      try {
        if (frame?.type !== 'chunk') return
        const chunk = frame.chunk
        if (chunk?.type !== 'text-delta') return
        observeAssistantText(agent, String(chunk.text ?? ''))
      } catch (error) {
        ctx.logger?.warn?.('[advisor] assistant stream observation failed', error)
      }
    }, { global: true })
  }

  installPreStep()
  installLifecycleHooks()
  installObservationHooks()

  return {
    runReview,
    syncSessionTimer,
    tickTimer,
    installPreStep,
    hasActionablePlan,
    isEffectiveProgress,
    summarizeContext,
    detectBlockedPoint: (sessionId) => detectBlockedPoint(signalState(sessionId)),
    resetSignals,
    observeStepProgress,
    dispose() {
      disposed = true
      for (const timer of timers.values()) timer.dispose?.()
      timers.clear()
      locks.clear()
      dedupe.clear()
      lastSeen.clear()
      signals.clear()
    },
    get activeLocks() { return [...locks] },
    get timerSessions() { return [...timers.keys()] },
  }
}

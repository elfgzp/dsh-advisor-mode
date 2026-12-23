/**
 * MR / CR advisory gate (advisory only, never auto-approves or blocks).
 *
 * Hands a bounded summary of the current conversation / change to the advisor
 * and asks for one of: 建议批准 / 建议打回 / 需补充证据, with a rationale and
 * actionable verification steps. Optionally posts a visible commit check via a
 * configurable MCP tool name (default `add_commit_check`) with a configurable
 * context. Hard merge gating remains a human / branch-protection decision.
 */

const VERDICTS = Object.freeze(['approve', 'request_changes', 'need_evidence'])
const VERDICT_LABELS = Object.freeze({
  approve: '建议批准',
  request_changes: '建议打回',
  need_evidence: '需补充证据',
})

/** Strip non-progress subagent noise and bound the context text. */
export function buildMrSummary(messages, extra = '') {
  const skip = new Set(['subagent-settled', 'agent-message', 'advisor-mode'])
  const lines = []
  for (const msg of messages ?? []) {
    if (skip.has(msg?.source?.kind)) continue
    const content = Array.isArray(msg?.content)
      ? msg.content.map(b => (typeof b === 'string' ? b : b?.text ?? '')).filter(Boolean).join('\n')
      : (typeof msg?.content === 'string' ? msg.content : '')
    if (!content.trim()) continue
    lines.push(`[${msg?.role ?? msg?.source?.kind ?? 'message'}] ${content}`)
  }
  const body = lines.slice(-25).join('\n').slice(0, 6000)
  return [
    '你是 MR / CR 评审顾问，只读、不执行任何改动。',
    '请严格输出以下三段：',
    '1. 结论：建议批准 / 建议打回 / 需补充证据（三选一）',
    '2. 理由：列出具体风险、遗漏或依据，引用文件/函数/行号（若可见）',
    '3. 验证/补充证据：至少 2 条可执行检查或需要主 agent 补充的材料',
    extra ? `--- 评审补充信息 ---\n${String(extra).slice(0, 2000)}` : '',
    '--- 当前会话与变更摘要 ---',
    body || '(无可用摘要)',
  ].filter(Boolean).join('\n')
}

/** Parse the advisor's verdict conservatively; unknown defaults to need_evidence. */
export function parseVerdict(text) {
  const s = String(text ?? '')
  if (/建议打回|request[_ ]?changes|不建议合并|拒绝/.test(s)) return 'request_changes'
  if (/建议批准|approve|可以合并|通过/.test(s)) return 'approve'
  return 'need_evidence'
}

/** Extract the first commit sha from a change summary or message list. */
export function extractSha(input) {
  const text = Array.isArray(input)
    ? input.map(m => typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '')).join('\n')
    : String(input ?? '')
  const match = text.match(/\b([0-9a-f]{40}|[0-9a-f]{7,12})\b/i)
  return match ? match[1] : null
}

/** Best-effort visible commit check; never throws into the advisory path. */
export async function postCommitCheck(ctx, options) {
  const { sha, verdict, text, context, projectId, targetUrl, toolName } = options
  if (!sha) return { ok: false, reason: 'no-sha' }
  const tools = ctx.tools
  const execute = tools?.execute
  if (typeof execute !== 'function') return { ok: false, reason: 'tool-execute-unavailable' }

  const state = verdict === 'approve' ? 'success'
    : verdict === 'request_changes' ? 'failure'
      : 'need_approve'
  const checkContext = context || 'dsh-advisor'
  const body = {
    name: toolName || 'add_commit_check',
    arguments: {
      project_id: projectId ?? '',
      sha,
      state,
      target_url: targetUrl ?? 'https://github.com',
      description: `[${VERDICT_LABELS[verdict]}] ${String(text ?? '').replace(/\s+/g, ' ').slice(0, 240)}`,
      context: checkContext,
      block: false,
    },
  }
  try {
    const result = await execute({
      agent: options.agent,
      calls: [body],
      signal: options.signal,
    })
    const first = result?.results?.[0]
    const perCall = first?.result ?? first
    const isError = perCall?.isError ?? result?.isError
    if (isError) {
      ctx.logger?.warn?.('[advisor] add_commit_check returned error', perCall?.error ?? perCall)
      return { ok: false, reason: 'tool-error' }
    }
    return { ok: true, state, context: checkContext, sha }
  } catch (error) {
    ctx.logger?.warn?.('[advisor] add_commit_check unavailable', error)
    return { ok: false, reason: error?.code ?? error?.name ?? 'error' }
  }
}

/**
 * Run MR advisory on the current conversation.
 * @param {object} options
 * @param {object} options.agent - exact live main Agent
 * @param {Array} [options.messages] - recent model-visible messages
 * @param {string} [options.extra] - MR description / diff summary / project & sha
 * @param {AbortSignal} [options.signal]
 * @param {object} [options.commitCheck] - `{ enabled, context, projectId, targetUrl }`
 */
export async function runMrAdvisory(ctx, deps, options) {
  const { agent, messages = [], extra = '', signal, commitCheck = {} } = options
  if (!agent?.id) return { ok: false, reason: 'missing-agent' }
  const sessionId = String(agent.session?.id ?? agent.id)
  const globalConfig = deps.getGlobalConfig()
  if (!globalConfig.globalEnabled || !deps.getSessionConfig(sessionId)?.enabled) {
    return { ok: false, reason: 'disabled' }
  }
  const prompt = buildMrSummary(messages, extra)
  const result = await deps.lifecycle.consult({ agent, prompt, reason: 'mr-advisory', signal })
  if (!result.ok) return result

  const verdict = parseVerdict(result.text)
  const check = commitCheck.enabled ?? globalConfig.mrCheckEnabled
  const posted = check
    ? await postCommitCheck(ctx, {
        agent,
        signal,
        sha: commitCheck.sha ?? extractSha(extra || messages),
        projectId: commitCheck.projectId,
        targetUrl: commitCheck.targetUrl,
        context: commitCheck.context ?? globalConfig.mrCheckContext,
        verdict,
        text: result.text,
      })
    : { ok: false, reason: 'disabled' }

  return {
    ok: true,
    verdict,
    verdictLabel: VERDICT_LABELS[verdict],
    text: result.text,
    childId: result.childId,
    commitCheck: posted,
    blocking: false,
  }
}

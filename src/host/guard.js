/**
 * Structural hard tool restriction for advisor agents.
 *
 * The `advisor` agent preset's scoped plugin removes write tools from model
 * visibility (`ctx.tools.restrict({deny})`); this host-side monotonic guard is
 * the second, non-bypassable execution barrier keyed by the exact advisor
 * agent id. It covers tools that were already captured into a ToolStep before
 * restriction, PTC nested sub-calls (denying `run_code` blocks the whole
 * programmatic execution transport), and any future write-like tool.
 *
 * Failure policy: if guard installation throws, the plugin degrades to allow
 * rather than wedging the host. Never throws into tool execution.
 */

export const DENIED_TOOLS = Object.freeze([
  'write',
  'edit',
  'apply_patch',
  'bash',
  'run_code',
  'terminal_send',
  'terminal_open',
  'terminal_close',
  'terminal_signal',
  'team_task_create',
  'team_task_update',
  'schedule_create',
  'schedule_edit',
  'dsh_comm_send',
  'dsh_comm_set_default_model',
  'upload_file',
  'upload_attachment',
  'upload_image',
  'create_story_or_task',
  'create_bug',
  'create_issue',
  'create_merge_request',
  'merge_merge_request',
  'update_merge_request',
  'update_issue',
  'update_bug',
  'update_story_or_task',
  'create_or_update_file',
  'batch_modify_files',
  'batch_edit_svn_files',
  'create_svn_file',
  'update_svn_file',
  'create_repository',
  'create_branch',
  'create_tag',
  'revert_commit',
  'saveDocument',
  'saveDocumentParts',
  'createDocument',
  'moveDocument',
  'copyDocument',
  'writeMemory',
])

/** Registered advisor agent ids (both child sessions and exact child Agent objects). */
export function createAdvisorGuard(ctx, { onDeny } = {}) {
  const advisorAgents = new Set()
  let installed = false

  const denySet = new Set(DENIED_TOOLS)

  /** Mark an exact agent as an advisor (accepts an Agent object or its id). */
  function register(agentOrId) {
    const id = typeof agentOrId === 'string' ? agentOrId : agentOrId?.id
    if (id) advisorAgents.add(String(id))
  }

  function unregister(agentOrId) {
    const id = typeof agentOrId === 'string' ? agentOrId : agentOrId?.id
    if (id) advisorAgents.delete(String(id))
  }

  function isAdvisor(agentOrId) {
    const id = typeof agentOrId === 'string' ? agentOrId : agentOrId?.id
    return id ? advisorAgents.has(String(id)) : false
  }

  try {
    const dispose = ctx.tools.guard((exec) => {
      try {
        if (!exec?.agent || !advisorAgents.has(String(exec.agent.id))) return undefined
        if (!denySet.has(exec.name)) return undefined
        const reason = `advisor-policy: write tool "${exec.name}" denied`
        ctx.logger?.info?.('[advisor] guard deny', { agentId: exec.agent.id, tool: exec.name })
        onDeny?.({ agentId: exec.agent.id, tool: exec.name, arguments: exec.arguments })
        return {
          reason,
          info: { name: 'AdvisorPolicyError', code: 'ADVISOR_WRITE_DENIED' },
        }
      } catch (error) {
        // Fail open on guard internals: a broken policy must never wedge tool calls.
        ctx.logger?.warn?.('[advisor] guard internal error, allowing call', error)
        return undefined
      }
    })
    ctx.effect(() => () => {
      installed = false
      return typeof dispose === 'function' ? dispose() : undefined
    }, 'advisor: monotonic tool guard')
    installed = true
  } catch (error) {
    ctx.logger?.warn?.('[advisor] tools.guard unavailable; preset scoped restriction remains active', error)
    installed = false
  }

  return {
    register,
    unregister,
    isAdvisor,
    get installed() { return installed },
    get size() { return advisorAgents.size },
    clear() { advisorAgents.clear() },
  }
}

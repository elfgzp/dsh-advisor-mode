/**
 * Scoped tool restriction mounted inside the `advisor` agent preset.
 *
 * V1 isolated real-process verification showed that a persona-only preset
 * does NOT reduce tools: Host-layer tools are registered outside the agent
 * scope, so the preset must mount a scoped plugin that calls
 * `ctx.tools.restrict(...)` (global `ctx.tools.restrict` throws "requires a
 * scoped context (agent.ctx)").
 *
 * With this plugin in the preset, the child agent's visible tool set went
 * from 22 to 18 and write/edit/apply_patch/bash disappeared across both the
 * initial activation and a subsequent `send_message` turn.
 */

export const DENIED_TOOLS = Object.freeze([
  'write',
  'edit',
  'apply_patch',
  'bash',
  // `run_code` is a reserved PTC program entry: `tools.restrict()` rejects
  // naming it. It is denied at execution time by `src/host/guard.js` instead
  // (which also blocks all ordered program sub-calls).
  'terminal_send',
  'terminal_open',
  'terminal_close',
  'terminal_signal',
  'team_task_create',
  'team_task_update',
  'create_goal',
  'update_goal',
  'schedule_create',
  'schedule_edit',
  'dsh_comm_send',
  'dsh_comm_set_default_model',
])

export function apply(ctx) {
  ctx.tools.restrict({ deny: [...DENIED_TOOLS] })
}

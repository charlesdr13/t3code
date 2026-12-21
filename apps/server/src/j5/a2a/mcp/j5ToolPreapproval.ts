import type { RuntimeMode } from "@t3tools/contracts";

/** The policy fields every adapter can supply, including ACP's `AcpRuntimePolicy`. */
export interface J5RuntimePolicy {
  readonly runtimeMode: RuntimeMode;
  readonly approvalPolicy?: unknown;
}

/**
 * The t3-code tools Codex and Claude pre-approve, so the roster gate stays the only human step.
 * Harnesses prompt for MCP tools not annotated read-only, and approval policy `never` (full access,
 * every saved-agent policy) rejects them. Pre-approved: the J5 verbs and `t3_thread_interrupt`,
 * whose handlers authorize each call, `j5_write_artifact`, and the Subagent verbs.
 */
export const J5_PREAPPROVED_TOOLS: ReadonlyArray<string> = [
  "j5_send_message",
  "j5_list_participants",
  "j5_spawn_agent",
  "j5_list_personas",
  "j5_read_persona",
  // Writes only a draft; saving it takes an Owner's button on the ask.
  "j5_propose_persona",
  "j5_propose_crew",
  "j5_request_crew_member",
  // Files a brief or Playbook step asks for are written by the seat into application storage.
  "j5_write_artifact",
  // Provider-native Subagents: the one way a Crew member gets more hands.
  "delegate_task",
  "task_status",
  "task_cancel",
  "t3_thread_interrupt",
  "j5_stop_crew",
  "j5_archive_crew",
  "j5_clear_own_ask",
  "j5_playbook",
  "j5_playbook_run",
];

/**
 * Interactive modes pre-approve routine communication, owner-thread playbooks, and Crew staffing.
 * `j5_playbook`'s save is a definition write the server allows only on an Owner's turn. A roster waits for the person unless the project's Crew approval is automatic, and
 * `j5_request_crew_member` adds a member directly, so a Supervised Captain can start a Full-access
 * custom member without review (Jackson accepted that, 2026-10-31).
 */
export const J5_COORDINATION_TOOLS: ReadonlyArray<string> = [
  "j5_send_message",
  "j5_clear_own_ask",
  "j5_propose_persona",
  "j5_propose_crew",
  "j5_request_crew_member",
  "j5_playbook",
  "j5_playbook_run",
];

/** Full access without a policy counts as `never`; upstream's granular Codex policy asks nothing. */
export const j5ApprovalPolicyIsNever = (runtimePolicy: J5RuntimePolicy | undefined): boolean =>
  runtimePolicy !== undefined &&
  (runtimePolicy.approvalPolicy === undefined
    ? runtimePolicy.runtimeMode === "full-access"
    : runtimePolicy.approvalPolicy === "never");

/** The bare t3-code tool names a harness should pre-approve for this runtime policy. */
export const j5PreapprovedTools = (
  runtimePolicy: J5RuntimePolicy | undefined,
): ReadonlyArray<string> =>
  j5ApprovalPolicyIsNever(runtimePolicy) ? J5_PREAPPROVED_TOOLS : J5_COORDINATION_TOOLS;

/** The `mcp__<server>__<tool>` name Claude-style harnesses match against. */
export const j5T3McpToolName = (name: string): string => `mcp__t3-code__${name}`;

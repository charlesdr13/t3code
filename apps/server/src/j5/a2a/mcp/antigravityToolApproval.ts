import type { AcpPermissionDisposition } from "@t3tools/provider-acp/server/clientPolicy";
import type * as EffectAcpSchema from "effect-acp/compat";

import { j5PreapprovedTools, type J5RuntimePolicy } from "./j5ToolPreapproval.ts";

/**
 * J5's `Tool.Readonly` tools, which Claude (every t3-code tool outside a read-only session) and
 * Codex (read-only annotation) never prompt for, but agy does. tools.test.ts pins it.
 */
export const J5_ANTIGRAVITY_READ_ONLY_TOOLS: ReadonlyArray<string> = [
  "j5_list_participants",
  "j5_list_personas",
  "j5_read_persona",
  "j5_list_artifacts",
  "j5_read_artifact",
];

// agy 1.5.8+ titles a native MCP call's prompt "Run mcp_<server>_<tool>?" and sends no MCP marker
// in `_meta` (1.5.25). Its shell and `call_mcp_tool` fallbacks are execute calls and keep prompting.
// The title can't tell server from tool, so a server the person names `t3-code_<x>` could match.
const ANTIGRAVITY_T3_MCP_PROMPT_TITLE = /^Run mcp_t3-code_(?<tool>[A-Za-z0-9_]+)\??$/;

const isPreapprovedNativeCall = (
  policy: J5RuntimePolicy,
  { toolCall }: EffectAcpSchema.RequestPermissionRequest,
): boolean => {
  if (toolCall.kind != null && toolCall.kind !== "other") return false;
  const tool = ANTIGRAVITY_T3_MCP_PROMPT_TITLE.exec(toolCall.title ?? "")?.groups?.tool;
  return (
    tool !== undefined &&
    (J5_ANTIGRAVITY_READ_ONLY_TOOLS.includes(tool) || j5PreapprovedTools(policy).includes(tool))
  );
};

/** Allows the t3-code tools Claude and Codex never prompt for in this policy; the rest keep `disposition`. */
export const withJ5AntigravityToolApproval =
  <Policy extends J5RuntimePolicy>(
    disposition: (
      policy: Policy,
      request: EffectAcpSchema.RequestPermissionRequest,
    ) => AcpPermissionDisposition,
  ) =>
  (policy: Policy, request: EffectAcpSchema.RequestPermissionRequest): AcpPermissionDisposition =>
    isPreapprovedNativeCall(policy, request) ? "allow" : disposition(policy, request);

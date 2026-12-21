import { J5_PREAPPROVED_TOOLS, j5T3McpToolName } from "./j5ToolPreapproval.ts";

/**
 * Claude's read-only pre-approvals: the shared J5 set, which holds `j5_artifact`. Read-only
 * personas run in `dontAsk`, which silently denies anything not allowed; the handlers enforce
 * persona permissions. tools.test.ts checks this list.
 */
export const J5_CLAUDE_MCP_ALLOWED_TOOLS: ReadonlyArray<string> =
  J5_PREAPPROVED_TOOLS.map(j5T3McpToolName);

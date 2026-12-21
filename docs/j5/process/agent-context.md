---
title: "Agent context and MCP tool design"
kind: process
---

# Agent context and MCP tool design

Read this before you change anything an agent reads from J5: its standing instructions, an MCP
tool's name, description or schema, a notice the server writes into a thread, or a tool result.
Every byte of it costs tokens and attention on some turn. This page says where a rule belongs so
that it costs the least and still reaches the agent at the moment it decides.

## The four layers J5 controls

1. **Tool results and refusals.** Returned right after a call: `next` hints, the active run's state
   and guidance, ready-made fields such as `link`, and the exact way out of a refusal. No cost
   until the call happens.
2. **Event envelopes and platform notices.** Written into a thread only on the turn an event
   happens: A2A message headers and footers, Crew launch and seat notices, Playbook step hand-offs,
   delegated-task completions, wakes. No standing cost, and read at the moment of action.
3. **Tool definitions and schemas.** Each tool's name, description and advertised JSON schema.
   Codex and Antigravity see them up front; Antigravity counts skills and tools against one
   shared customization budget. Claude sees tool names up front and loads a description and
   schema only when `ToolSearch` finds the tool (except the always-loaded `request_secret` and
   `send_to_user`). Deferring MCP clients see a few direct tools and load the rest through
   `tool_search` ([`McpToolExposure`](../../../apps/server/src/mcp/McpToolExposure.ts)).
4. **Standing instructions.** Present on every turn: `systemPrompt.append` on Claude,
   `turn/start` `additionalContext` entries on Codex, and `<t3_code_instructions>` on ACP
   harnesses. J5's live in [`packages/provider-core/src/j5`](../../../packages/provider-core/src/j5).
   This layer has the highest standing cost.

User and workspace content — `AGENTS.md`, saved Personas, skills, Playbook YAML, artifacts — also
reaches the agent, but it is the user's text, not one of J5's layers. Don't move J5 rules into it,
and don't restate it.

## Where a rule belongs

Start at step 1 and stop at the first step that works. State each rule once, in the one layer
where the agent makes the decision it governs.

1. **Code and tool visibility.**
   - Enforce the rule in server code instead of asking the agent to follow it.
   - Hide a tool the agent's role or state can't use with `McpSchema.EnabledWhen`.
   - Return the value the agent needs, such as `link`, instead of teaching it the syntax.
   - Do a required side effect in the server instead of telling the agent to remember it.
2. **Layer 1, tool results and refusals.**
   - The next step of a state machine, as a `next` hint.
   - Guidance for an active run, returned when the run starts or is read.
   - Delivery hints for queued or deferred messages.
   - Refusals that carry the exact recovery path: `escalation_id` and `allow_once`,
     `invalid_assignee`, and the like.
3. **Layer 2, event envelopes and notices.** Rules for a role or event that is active right now:
   Captain rules on the Crew launch notice, a member's coordination and reporting rules on its
   seat welcome, reply instructions in an incoming message's footer, wake rules on the wake
   notice.
4. **Layer 3, tool descriptions and schemas.** What the tool does, its preconditions and side
   effects, and input limits that aren't obvious once the tool is chosen. Never put here:
   - cross-tool routing ("use this instead of X"): on Claude the agent reads the description only
     after `ToolSearch` has already picked the tool;
   - anything the JSON schema already says (`type`, `enum`, `required`, bounds);
   - copies of standing instructions.
5. **Layer 4, standing instructions — last resort.** Only which J5 concepts and tools exist, when
   to choose one tool over another or over the harness's native behavior, and prohibitions that
   must hold before any tool is called. Never put here:
   - parameter-by-parameter documentation;
   - step-by-step operating manuals;
   - YAML or schema limits;
   - rules that apply only after a tool or event has started.

   Every standing rule earns its bytes with an eval.

## Designing tools and schemas

- **Fewer, broader tools.** Group related single-verb operations into one tool with an action,
  as upstream does with `preview_act`, `t3_queue` and `t3_thread_transfer`, instead of a tool per
  verb.
- **Compact schemas.** Advertised schemas go through
  [`advertisedJsonSchema.ts`](../../../apps/server/src/mcp/advertisedJsonSchema.ts), which strips
  schema noise. Don't repeat types, enums or bounds in prose.
- **Gate, don't warn.** A tool restricted by role or state is hidden with `McpSchema.EnabledWhen`,
  not listed with "do not call when X".
- **Fit every harness.** Keep wording provider-neutral across Claude, Codex, Cursor and
  Antigravity. Each Codex `additionalContext` entry stays under 4,000 bytes
  (`CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES`).
- **Keep the budget true.**
  [`agentContextBudget.json`](../../../apps/server/src/provider/agentContextBudget.json) records
  the bytes of the Claude system append, the Codex additional context and the MCP tool list. Its
  test fails until the file matches what was measured, so any growth shows as a diff in the PR,
  and the PR justifies it.
- **Leave upstream's text alone.** Upstream's instructions and tools are upstream's product. J5
  adds its own beside them; see [Editing upstream files](editing-upstream-files.md).

## Evals and review

- **Floor first.** Check a change to any layer with [`evals/j5-cli`](../../../evals/j5-cli/README.md)
  using `evals run --manifest request.json` at a pushed commit. Include a job such as
  `{"harness":"codex","suite":"core","tier":"floor"}` for each affected harness. The floor is the
  N−1 Sonnet on Claude and Sol on Codex (N where there is no N−1), resolved from
  `model-manifest.json`. It is the weakest model the evals hold J5's text to, so a rule must hold
  there.
- **Cases come from real failures.** Each case reproduces a real failure (or guards real good
  behavior), names its source, and has controls beside it; see the
  [evals README](../../../evals/README.md). Prefer fixing J5 over loosening a case.
- **Ablate.**
  - If cutting a line doesn't regress the evals and drops no real safety invariant, cut it.
  - If cutting it regresses, try Layer 1, Layer 2 or `EnabledWhen` before keeping it in Layer 4.
- **What a PR changing agent context shows:**
  - the `agentContextBudget.json` delta, and why any growth is needed;
  - floor eval scores before and after;
  - a readable view of what the agent now sees in each layer it changed, not only the diff of
    TypeScript strings.

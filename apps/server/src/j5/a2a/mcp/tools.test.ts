import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AGENT_PERSONA_REASONING_OPTION_IDS, ProviderInstanceId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import { Tool } from "effect/ai";

import { advertisedJsonSchema } from "../../../mcp/advertisedJsonSchema.ts";
import { J5DelegateTaskTool } from "../../agents/agentDelegation.ts";
import { A2A_SEND_TOOL_DESCRIPTION } from "../EnvelopeFormatter.ts";
import { J5AttachmentUploadToolkit } from "./attachments.ts";
import { J5AdaptedThreadToolkit } from "./threadTools.ts";
import {
  J5ArtifactToolkit,
  J5EnvironmentToolkit,
  J5ProjectToolkit,
  J5OrchestratorToolkit,
  J5ThreadToolkit,
} from "./upstreamCatalog.ts";
import { J5OrchestratorSurface } from "./orchestratorSurface.ts";
import { J5_CLAUDE_MCP_ALLOWED_TOOLS } from "./claudeAllowedTools.ts";
import { J5_ANTIGRAVITY_READ_ONLY_TOOLS } from "./antigravityToolApproval.ts";
import {
  J5ArchiveCrewTool,
  J5ProposeCrewTool,
  J5ProposeCrewInput,
  J5RequestCrewMemberTool,
  J5RequestCrewMemberInput,
  J5SendMessageTool,
  J5SpawnAgentInput,
  J5SpawnAgentTool,
  J5Toolkit,
  J5_PROPOSE_CREW_DESCRIPTION,
  J5_REQUEST_CREW_MEMBER_DESCRIPTION,
  J5_SPAWN_AGENT_DESCRIPTION,
} from "./tools.ts";

const decodeProposeCrew = Schema.decodeUnknownSync(J5ProposeCrewInput);
const decodeRequestCrewMember = Schema.decodeUnknownSync(J5RequestCrewMemberInput);
const decodeSpawnAgent = Schema.decodeUnknownSync(J5SpawnAgentInput);

it.each([
  {
    name: "delegate_task.persona",
    tool: J5DelegateTaskTool,
    field: "persona",
    description:
      "Persona ID to run the child as, taken from an @persona:ID mention or the Settings → Agent Setup library. The server applies its instructions, model route, reasoning, and runtime policy. Omit target and runtimeMode when passing persona, except target.environmentId to run it on a peered J5 machine.",
  },
  {
    name: "j5_spawn_agent.persona",
    tool: J5SpawnAgentTool,
    field: "persona",
    description:
      "Persona id from j5_list_personas. The spawn runs with that persona's instructions and access level. Omit provider, model, and reasoning to let the server choose from the persona's ordered entries; set them only to pin one of those entries.",
  },
  {
    name: "j5_spawn_agent.environment_id",
    tool: J5SpawnAgentTool,
    field: "environment_id",
    description:
      "A linked J5 machine from t3_environment_links: start the agent there, in a project there named by project_id (t3_project_list with that environmentId) or with scratch. Omit to start it here.",
  },
])("publishes $name in the serialized MCP schema", ({ tool, field, description }) => {
  const schema = JSON.parse(JSON.stringify(advertisedJsonSchema(tool))) as {
    properties: Record<string, unknown>;
    required: string[];
  };
  assert.deepStrictEqual(schema.properties[field], { type: "string", description });
  assert.notInclude(schema.required, field);
});

it.effect.each([
  {
    name: "j5_playbook",
    description: J5Toolkit.tools.j5_playbook.description ?? "",
    tool: J5Toolkit.tools.j5_playbook,
  },
  {
    name: "j5_playbook_run",
    description: J5Toolkit.tools.j5_playbook_run.description ?? "",
    tool: J5Toolkit.tools.j5_playbook_run,
  },
  { name: "j5_spawn_agent", description: J5_SPAWN_AGENT_DESCRIPTION, tool: J5SpawnAgentTool },
  { name: "j5_propose_crew", description: J5_PROPOSE_CREW_DESCRIPTION, tool: J5ProposeCrewTool },
  {
    name: "j5_request_crew_member",
    description: J5_REQUEST_CREW_MEMBER_DESCRIPTION,
    tool: J5RequestCrewMemberTool,
  },
])("publishes the canonical $name description byte-for-byte", ({ name, description, tool }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const document = yield* fileSystem.readFileString(
      decodeURIComponent(
        new URL("../../../../../../docs/j5/product/a2a/agent-tools.md", import.meta.url).pathname,
      ),
    );
    const section = document.split("### `" + name + "`")[1]?.split("\n### ")[0];
    const quoted = section?.match(/\*\*Description \(contract\):\*\* "([\s\S]*?)"\n\n/)?.[1];
    if (quoted === undefined)
      return yield* Effect.die(`${name} contract description is missing from agent-tools.md`);
    const documented = quoted
      .split("\n")
      .map((line) => line.trim())
      .join(" ");
    assert.equal(description, documented);
    assert.equal(tool.description, documented);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it("publishes the ratified single-target lifecycle contracts fail-closed", () => {
  assert.equal(J5SendMessageTool.description, A2A_SEND_TOOL_DESCRIPTION);
  assert.include(
    J5SendMessageTool.description ?? "",
    "To the human, only an ask: a plain send to a person is refused",
  );
  assert.equal(J5SpawnAgentTool.description, J5_SPAWN_AGENT_DESCRIPTION);
  const sp4BriefSteering =
    "In your brief, tell the new agent what it should do first and whether it should reply to you.";
  assert.equal(J5SpawnAgentTool.description?.split(sp4BriefSteering).length, 2);
  assert.notInclude(J5SpawnAgentTool.description ?? "", "j5_send_message");
  assert.notInclude(J5SpawnAgentTool.description ?? "", "expect_reply");

  const spawnSchema = Tool.getJsonSchema(J5SpawnAgentTool) as {
    readonly required?: ReadonlyArray<string>;
    readonly properties?: Readonly<Record<string, unknown>>;
  };
  assert.sameMembers([...(spawnSchema.required ?? [])], ["brief", "title", "workspace"]);
  assert.property(spawnSchema.properties ?? {}, "client_request_id");
  assert.property(spawnSchema.properties ?? {}, "persona");
  // No pre-dogfood compatibility spelling: `persona` is the only name the model sees.
  assert.notProperty(spawnSchema.properties ?? {}, "agent");
  assert.include(J5SpawnAgentTool.description ?? "", "set them only to pin one of those entries");
  // Exact on purpose: no tool answers the Inbox's worktree cleanup approval; only a person can.
  assert.sameMembers(Object.keys(J5Toolkit.tools), [
    "j5_playbook",
    "j5_playbook_holder",
    "j5_playbook_run",
    "j5_send_message",
    "j5_list_personas",
    "j5_read_persona",
    "j5_propose_persona",
    "j5_list_participants",
    "j5_propose_crew",
    "j5_request_crew_member",
    "j5_spawn_agent",
    "j5_stop_crew",
    "j5_archive_crew",
    "j5_clear_own_ask",
    "j5_crew_seat",
  ]);
  assert.include(J5ArchiveCrewTool.description ?? "", "only as a unit");
  assert.include(J5ArchiveCrewTool.description ?? "", "confirmation_token");
  assert.include(J5ArchiveCrewTool.description ?? "", "check with the user");
  assert.isTrue(Context.get(J5ArchiveCrewTool.annotations, Tool.Destructive));
  assert.isTrue(Context.get(J5ProposeCrewTool.annotations, Tool.Destructive));
  assert.isTrue(Context.get(J5RequestCrewMemberTool.annotations, Tool.Destructive));
  assert.include(J5ProposeCrewTool.description ?? "", "including approval policy never");
  assert.include(J5RequestCrewMemberTool.description ?? "", "including approval policy never");
  // Declared handoffs are written by the seat itself with the project j5_write_artifact tool
  // (artifacts live in application storage, not the sandboxed workspace), so a read-only Claude
  // persona must have it pre-approved beside the J5 verbs, as must the read-only artifact tools.
  assert.sameMembers(
    [...J5_CLAUDE_MCP_ALLOWED_TOOLS],
    [
      // A linked server's door, never an agent's, needs no pre-approval.
      ...Object.keys(J5Toolkit.tools)
        .filter((name) => name !== "j5_crew_seat" && name !== "j5_playbook_holder")
        .map((name) => `mcp__t3-code__${name}`),
      "mcp__t3-code__j5_write_artifact",
      "mcp__t3-code__delegate_task",
      "mcp__t3-code__task_status",
      "mcp__t3-code__task_cancel",
      "mcp__t3-code__t3_thread_interrupt",
      ...Object.values(J5ArtifactToolkit.tools)
        .filter((tool) => Context.get(tool.annotations, Tool.Readonly))
        .map((tool) => `mcp__t3-code__${tool.name}`),
    ],
  );
  assert.sameMembers(
    [...J5_ANTIGRAVITY_READ_ONLY_TOOLS],
    [...Object.values(J5Toolkit.tools), ...Object.values(J5ArtifactToolkit.tools)]
      .filter((tool) => Context.get(tool.annotations, Tool.Readonly))
      .map((tool) => tool.name),
  );
  assert.isFalse(Context.get(J5SpawnAgentTool.annotations, Tool.Idempotent));
});

// These are provider-facing safety hints, independent of J5's pre-approval list. This
// checks the advertised contract; actual Codex policy acceptance needs a live provider run.
it("publishes closed-world, non-destructive hints for every read-only J5 tool", () => {
  const tools = [
    ...Object.values(J5Toolkit.tools),
    ...Object.values(J5ArtifactToolkit.tools),
    ...Object.values(J5OrchestratorSurface.tools),
    ...Object.values(J5EnvironmentToolkit.tools),
    ...Object.values(J5ProjectToolkit.tools),
    ...Object.values(J5OrchestratorToolkit.tools),
    ...Object.values(J5ThreadToolkit.tools),
    ...Object.values(J5AdaptedThreadToolkit.tools),
    ...Object.values(J5AttachmentUploadToolkit.tools),
  ];
  const reads = tools.filter((tool) => Context.get(tool.annotations, Tool.Readonly));
  assert.includeMembers(
    reads.map((tool) => tool.name),
    [
      "orchestrator_capabilities",
      "t3_environment_read",
      "t3_project_read",
      "t3_thread_search",
      "j5_list_personas",
      "j5_read_persona",
      "j5_list_participants",
    ],
  );
  for (const tool of reads) {
    assert.isFalse(Context.get(tool.annotations, Tool.Destructive), tool.name);
    // Upstream marks t3_background_wait read-only only so Claude Plan mode allows it, and leaves OpenWorld at its default.
    if (tool.name === "t3_background_wait") continue;
    assert.isFalse(Context.get(tool.annotations, Tool.OpenWorld), tool.name);
  }
  for (const tool of [
    J5OrchestratorToolkit.tools.t3_thread_read,
    J5OrchestratorToolkit.tools.task_status,
  ]) {
    assert.isFalse(Context.get(tool.annotations, Tool.Readonly), tool.name);
  }
});

// Claude Code drops EVERY tool of an MCP server when one tool's input schema lacks a top-level
// `type: "object"` (verified 2026-09-10), while still reporting "connected". `Schema.Struct({})`
// encodes as a top-level anyOf, so no-input tools must omit `parameters`; an action union is
// advertised as one merged object.
it("publishes every tool with a top-level object input schema", () => {
  for (const tool of [
    ...Object.values(J5Toolkit.tools),
    ...Object.values(J5OrchestratorSurface.tools),
  ]) {
    const schema = advertisedJsonSchema(tool) as {
      readonly type?: unknown;
      readonly anyOf?: unknown;
    };
    assert.equal(schema.type, "object", `${tool.name} must publish type: "object"`);
    assert.isUndefined(schema.anyOf, `${tool.name} must not publish a top-level anyOf`);
  }
});

it("names every reasoning option id SpawnAgentService requires in j5_spawn_agent's reasoning field", () => {
  const schema = Tool.getJsonSchema(J5SpawnAgentTool) as {
    readonly properties: { readonly reasoning: unknown };
  };
  const reasoning = JSON.stringify(schema.properties.reasoning);
  for (const id of AGENT_PERSONA_REASONING_OPTION_IDS) assert.include(reasoning, id);
});

it("accepts explicit custom seat settings through both crew tools without requiring a persona", () => {
  const custom = {
    workspace: { type: "shared" as const },
    seat: "reviewer",
    reason: "Review correctness",
    instructions: "Report findings and evidence.",
    model_selection: {
      instanceId: ProviderInstanceId.make("codex-custom"),
      model: "gpt-6-astra",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
    runtime_mode: "approval-required",
  } satisfies J5RequestCrewMemberInput;
  const roster = { name: "Review", brief: "Review the change.", seats: [custom] };
  assert.deepStrictEqual(decodeProposeCrew(roster), roster);
  assert.deepStrictEqual(decodeRequestCrewMember(custom), custom);
  assert.throws(() =>
    decodeRequestCrewMember({
      ...custom,
      runtime_mode: "invented-access-mode",
    }),
  );
  assert.throws(() =>
    decodeRequestCrewMember({
      ...custom,
      model_selection: { model: "gpt-6-astra" },
    }),
  );
  // The published tool must expose canonical, typed fields rather than the legacy decoder's
  // unknown-valued source fields, so providers can actually choose a valid configuration.
  const schema = Tool.getJsonSchema(J5RequestCrewMemberTool) as {
    properties: Record<string, { anyOf?: ReadonlyArray<{ type?: string; required?: string[] }> }>;
  };
  const selection = schema.properties.model_selection?.anyOf?.find(
    (entry) => entry.type === "object",
  );
  assert.isDefined(selection);
  assert.sameMembers(selection?.required ?? [], ["instanceId", "model"]);
  assert.property(schema.properties, "runtime_mode");
});

it("refuses a blank spawn title and stores it trimmed", () => {
  const spawn = {
    brief: "Fix the flaky login test and report back.",
    provider: "codex",
    model: "gpt-5.6-sol",
    reasoning: "high",
    workspace: { type: "shared" },
  };
  assert.throws(() => decodeSpawnAgent({ ...spawn, title: "   " }));
  assert.equal(decodeSpawnAgent({ ...spawn, title: " Login fixer " }).title, "Login fixer");
});

it("says which of the two ways to get help each tool serves", () => {
  // j5_spawn_agent serves neither: it is for a Peer Agent the user asked for.
  assert.include(J5_SPAWN_AGENT_DESCRIPTION, "explicitly asks for a Peer Agent");
  assert.include(
    J5_SPAWN_AGENT_DESCRIPTION,
    "When nobody asked for one, it is not a way to get help with your own work",
  );
  assert.include(J5_SPAWN_AGENT_DESCRIPTION, "create a subagent");
  assert.include(J5_PROPOSE_CREW_DESCRIPTION, "the second of the two ways to get help");
  assert.include(J5_PROPOSE_CREW_DESCRIPTION, "Use it when the user asks for a crew");
  assert.notInclude(J5_PROPOSE_CREW_DESCRIPTION, "does not decide it");
  assert.include(J5_REQUEST_CREW_MEMBER_DESCRIPTION, "the second of the two ways to get help");
  assert.include(J5DelegateTaskTool.description, "the first of the two ways to get help");
});

it("does not advertise fixed Crew playbook step ownership", () => {
  assert.notInclude(J5_PROPOSE_CREW_DESCRIPTION, "For a crew built from a playbook");
  assert.notInclude(J5_REQUEST_CREW_MEMBER_DESCRIPTION, "unfinished steps");
});

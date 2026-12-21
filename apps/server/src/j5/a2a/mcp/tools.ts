import {
  AGENT_PERSONA_REASONING_OPTION_IDS,
  AgentPersonaAccess,
  AgentPersonaLeveledModelEntry,
  AgentPersonaModelEntryStatus,
} from "@t3tools/contracts";
import * as SpawnAgentService from "../SpawnAgentService.ts";
import * as RequestReplayService from "../RequestReplayService.ts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import { HOLDER_TOOL, HolderRequest, HolderResult } from "../../playbooks/holderHost.ts";
import { playbookTools } from "../../playbooks/mcp.ts";
import * as Schema from "effect/Schema";
import { CrewArchiveWorktree } from "@t3tools/contracts/j5";
import { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import * as TerminalManager from "../../../terminal/Manager.ts";

import {
  AgentPersonaId,
  EnvironmentId,
  ModelSelection,
  OrchestrationV2RunStatus,
  ProviderInstanceId,
  ProviderInteractionMode,
  RunId,
  RuntimeMode,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import { ServerConfig } from "../../../config.ts";
import * as McpInvocationContext from "../../../mcp/McpInvocationContext.ts";
import { McpAttachmentInput } from "../../../mcp/toolkits/attachment/input.ts";
import { OrchestratorMcpService } from "../../../mcp/OrchestratorMcpService.ts";
import { OrchestratorV2 } from "../../../orchestration-v2/Orchestrator.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { DocumentText } from "../../../provider/DocumentText.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../../../serverSettings.ts";
import {
  AgentPersonaEscalations,
  AllowOnceInput,
  BLOCKED_PERSONA_TOOL_TEXT,
} from "../../agents/agentPersonaEscalation.ts";
import { AgentPersonaDrafts } from "../../agents/agentPersonaDrafts.ts";
import { CrewMemberModels } from "../../agents/crewMemberModels.ts";
import { AgentCrewInstanceService } from "../AgentCrewInstanceService.ts";
import { ArchiveAgentService } from "../ArchiveAgentService.ts";
import { A2AArchiveFacts } from "../ArchiveFactsService.ts";
import { CrewLaunchService } from "../CrewLaunchService.ts";
import { CrewWorktrees } from "../CrewWorktrees.ts";
import { CREW_SEAT_TOOL, CrewSeatAction } from "../CrewSeatPeer.ts";
import { LinkSessionService } from "../LinkSessionService.ts";
import { linkSessionsOnly } from "./upstreamCatalog.ts";
import { ArchiveCrewService } from "../ArchiveCrewService.ts";
import {
  CREW_NAME_MAX_CHARS,
  CREW_NAME_PATTERN,
  CREW_REASON_MAX_CHARS,
  CREW_SEAT_CAP,
  CREW_SEAT_NAME_PATTERN,
  CREW_TEXT_MAX_CHARS,
} from "../crewLimits.ts";
import { CrewProposalService } from "../CrewProposalService.ts";
import { CrewStopService } from "../CrewStopService.ts";
import {
  A2A_CLEAR_OWN_ASK_TOOL_DESCRIPTION,
  A2A_LIST_TOOL_DESCRIPTION,
  A2A_SEND_TOOL_DESCRIPTION,
} from "../EnvelopeFormatter.ts";
import { A2ADeliveryWorker } from "../DeliveryWorker.ts";
import { A2AHomeRegistrar } from "../HomeRegistrar.ts";
import { A2ALedger } from "../LedgerService.ts";
import { PeerDirectory } from "../PeerDirectory.ts";
import { PeerRegistryService } from "../PeerRegistryService.ts";
import { J5LinkedSpawnFacts, J5SpawnAgentResult } from "./spawnContracts.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import { ParticipantPlacementService } from "../PlacementService.ts";
import { A2ASendService } from "../SendService.ts";
import { SpawnCompositionService } from "../SpawnCompositionService.ts";
import { GitRefName, SpawnWorkspaceService, WorktreePath } from "../spawnWorkspace.ts";
import { ThreadRegistration } from "../ThreadRegistration.ts";
import {
  AgentParticipant,
  ClearOwnAskResult,
  ExchangeId,
  HumanParticipant,
  MachineParticipant,
  ParticipantId,
  SendMessageResult,
  LedgerProjectId,
  SendMode,
  Urgency,
} from "../contracts.ts";
import {
  ForkedFromParticipantProvenance,
  SpawnedByParticipantProvenance,
  UnknownParticipantProvenance,
} from "../placementContracts.ts";

export const J5McpFailure = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
});
export type J5McpFailure = typeof J5McpFailure.Type;

export const J5SendMessageInput = Schema.Struct({
  to: ParticipantId,
  message: Schema.String.check(Schema.isNonEmpty()),
  client_request_id: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isNonEmpty()))),
  expect_reply: Schema.optional(Schema.NullOr(Schema.Boolean)),
  exchange_id: Schema.optional(Schema.NullOr(ExchangeId)),
  regarding: Schema.optional(
    Schema.NullOr(
      ExchangeId.annotate({
        description:
          "An ask you have open with this person. The message joins it and is shown beneath it, in place of a new ask.",
      }),
    ),
  ),
  intent: Schema.optional(
    Schema.NullOr(
      Schema.String.check(Schema.isNonEmpty()).annotate({
        description:
          "One line saying what an ask (expect_reply=true) is about. It labels the ask and does not change how the message is delivered.",
      }),
    ),
  ),
  urgency: Schema.optional(Schema.NullOr(Urgency)),
  escalation_id: Schema.optional(
    Schema.NullOr(
      Schema.String.check(Schema.isNonEmpty()).annotate({
        description:
          "Only on an ask to a person about a refused persona launch: the escalation_id from the refusal (yours, or as a Captain, your Crew member's). The person's Inbox shows J5's own record of the block beside your ask, and for a limit anyone who writes to your thread can lift, an Allow this once button. It goes on a new ask. While an ask carrying it is open, follow up on that ask with regarding instead: an id already on that ask is ignored, and on a follow-up to any other ask it is refused.",
      }),
    ),
  ),
  persona_draft_id: Schema.optional(
    Schema.NullOr(
      Schema.String.check(Schema.isNonEmpty()).annotate({
        description:
          "Only on an ask to a person about a persona draft: the draft_id from j5_propose_persona (yours, or as a Captain, your Crew member's). The server adds the draft's summary and any warnings to the ask, and an Owner can save it with Save persona. It goes on a new ask, never together with escalation_id. While an ask carrying it is open, follow up on that ask with regarding instead: an id already on that ask is ignored, and on a follow-up to any other ask it is refused.",
      }),
    ),
  ),
  attachments: Schema.optional(
    Schema.NullOr(
      Schema.Array(McpAttachmentInput)
        .check(Schema.isMinLength(1), Schema.isMaxLength(8))
        .annotate({
          description:
            "Files for an agent on this server: pending uploads from t3_attachment_prepare_upload, or attachments its thread already holds.",
        }),
    ),
  ),
  mode: Schema.optional(
    Schema.NullOr(
      SendMode.annotate({
        description:
          "Leave unset for ordinary delivery: into a busy agent's running turn where its provider can take it, else after the turn. queue waits for the turn to end. steer also reaches an agent that takes a message mid-turn only by restarting. restart stops the running turn and starts it again on your message.",
      }),
    ),
  ),
});
export type J5SendMessageInput = typeof J5SendMessageInput.Type;

export const J5ClearOwnAskInput = Schema.Struct({
  exchange_id: ExchangeId,
  client_request_id: Schema.String.check(Schema.isNonEmpty()),
});
export type J5ClearOwnAskInput = typeof J5ClearOwnAskInput.Type;

const J5AgentParticipant = Schema.Struct({
  kind: AgentParticipant.fields.kind,
  id: AgentParticipant.fields.id,
  thread_id: AgentParticipant.fields.threadId,
});

const J5Participant = Schema.Union([J5AgentParticipant, HumanParticipant, MachineParticipant]);

export const J5ParticipantProvenanceView = Schema.Union([
  Schema.Struct({
    kind: SpawnedByParticipantProvenance.fields.kind,
    spawned_by_participant_id: SpawnedByParticipantProvenance.fields.spawnedByParticipantId,
    source: SpawnedByParticipantProvenance.fields.source,
  }),
  Schema.Struct({
    kind: ForkedFromParticipantProvenance.fields.kind,
    source_participant_id: ForkedFromParticipantProvenance.fields.sourceParticipantId,
    source: ForkedFromParticipantProvenance.fields.source,
  }),
  UnknownParticipantProvenance,
  Schema.Struct({ kind: Schema.Literal("unrecorded") }),
  Schema.Struct({ kind: Schema.Literal("not-applicable") }),
]);
export type J5ParticipantProvenanceView = typeof J5ParticipantProvenanceView.Type;

export const J5ParticipantDirectoryRow = Schema.Struct({
  project_id: LedgerProjectId,
  /** The project's title beside its id; on the self row, the caller's own project. */
  project_title: Schema.NullOr(Schema.String),
  participant_id: ParticipantId,
  participant: J5Participant,
  self: Schema.Boolean,
  archived: Schema.Boolean,
  can_receive_message: Schema.Boolean,
  can_open_exchange: Schema.Boolean,
  accepts_urgency: Schema.Boolean,
  thread_id: Schema.NullOr(ThreadId),
  /** The agent's thread link, for mentioning it verbatim; null for a person or a machine. */
  link: Schema.NullOr(Schema.String),
  provenance: J5ParticipantProvenanceView,
  placement_parent_id: Schema.NullOr(ParticipantId),
  display_name: Schema.NullOr(Schema.String),
  /** Where the participant lives, by the server's own name; present once this server has a peer. */
  server: Schema.optionalKey(
    Schema.Struct({
      name: Schema.String,
      local: Schema.Boolean,
      /** Only on a peer server that polls this one: whether it is online; while it is not, its messages wait. */
      available: Schema.optionalKey(Schema.Boolean),
      /** When that server last polled, once it has. */
      last_available_at: Schema.optionalKey(Schema.String),
    }),
  ),
});
export type J5ParticipantDirectoryRow = typeof J5ParticipantDirectoryRow.Type;

/** The most rows one listing returns, and how many it returns when `limit` is omitted. */
const J5_LIST_PARTICIPANTS_MAX_LIMIT = 100;
export const J5_LIST_PARTICIPANTS_DEFAULT_LIMIT = 50;

/**
 * One page of one project's address book, shaped as upstream's `t3_thread_list` is: an offset
 * cursor, a capped limit and optional filters, read from current state on every call.
 */
export const J5ListParticipantsInput = Schema.Struct({
  project_id: Schema.optional(
    LedgerProjectId.annotate({
      description:
        "Project to list. Omit for your own project; find other projects with t3_project_list.",
    }),
  ),
  server: Schema.optional(
    Schema.String.check(Schema.isNonEmpty()).annotate({
      description:
        "Name of a peer server, from the result's servers, to list its agents. Omit for this server.",
    }),
  ),
  name_contains: Schema.optional(
    Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(256)).annotate({
      description: "Keep agents and machines whose display name contains this text.",
    }),
  ),
  settled: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "true keeps only settled agents, false only active ones; omit for both. This server only.",
    }),
  ),
  include_archived: Schema.optional(Schema.Boolean),
  cursor: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  limit: Schema.optional(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: J5_LIST_PARTICIPANTS_MAX_LIMIT })),
  ),
});
export type J5ListParticipantsInput = typeof J5ListParticipantsInput.Type;

export const J5ListParticipantsResult = Schema.Struct({
  participants: Schema.Array(J5ParticipantDirectoryRow),
  /** Pass as `cursor` for the next page; null on the last page. */
  next_cursor: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** How many rows match the filters across every page. */
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Every server whose agents can be listed, once this server has a peer. */
  servers: Schema.optionalKey(
    Schema.Array(Schema.Struct({ name: Schema.String, local: Schema.Boolean })),
  ),
  /** Peer servers whose address books could not be read: their agents are absent, not gone. */
  unread_peer_count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

const NonEmptyString = Schema.String.check(Schema.isNonEmpty());

/** The snake_case MCP form of a spawn's workspace choice; see `spawnWorkspace.ts`. */
export const J5SpawnWorkspace = Schema.Union([
  Schema.Struct({ type: Schema.Literal("shared") }),
  Schema.Struct({
    type: Schema.Literal("worktree"),
    base_ref: GitRefName.annotate({
      description:
        "Branch, tag, or commit the new worktree starts from; it must already exist in the Git repository in the project folder. A project folder that is not a Git repository cannot take a new worktree.",
    }),
    branch: Schema.optional(
      GitRefName.annotate({
        description:
          "New branch name. It must not exist yet. Omit and the server names it from the brief.",
      }),
    ),
    start_from_origin: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Fetch origin and start from its copy of base_ref when it has one. Defaults to false: start from local commits.",
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("existing_worktree"),
    worktree_path: WorktreePath.annotate({
      description: "Path of one of this project's worktrees; the agent works on its branch.",
    }),
  }),
]);
export type J5SpawnWorkspace = typeof J5SpawnWorkspace.Type;

/**
 * A spawn's workspace choice: a Crew seat's three, and the project's own checkout, which is
 * upstream's `root`. A spawn into another project has no "your own checkout" to share.
 */
export const J5SpawnAgentWorkspace = Schema.Union([
  ...J5SpawnWorkspace.members,
  Schema.Struct({ type: Schema.Literal("root") }),
]);
export type J5SpawnAgentWorkspace = typeof J5SpawnAgentWorkspace.Type;

export const J5SpawnAgentInput = Schema.Struct({
  brief: NonEmptyString,
  title: TrimmedNonEmptyString.annotate({
    description:
      "A short name for the agent, a few words, shown in the sidebar and Fleet. Not the brief.",
  }),
  project_id: Schema.optional(
    LedgerProjectId.annotate({
      description:
        "Project the Peer Agent joins. Omit for your own; find others with t3_project_list.",
    }),
  ),
  scratch: Schema.optional(
    Schema.Boolean.annotate({
      description:
        'Spawn without a project: the agent joins the "No project" project and works in a fresh folder of its own, outside any repository. Not with project_id; workspace must be {"type":"root"}.',
    }),
  ),
  runtime_mode: Schema.optional(
    RuntimeMode.annotate({
      description:
        "The agent's permission mode. Omit to give it yours. Not broader than your own, and not with persona, whose policy sets it.",
    }),
  ),
  interaction_mode: Schema.optional(
    ProviderInteractionMode.annotate({
      description:
        "The agent's interaction mode. Omit to give it yours. Not broader than your own.",
    }),
  ),
  attachments: Schema.optional(
    Schema.Array(McpAttachmentInput).check(Schema.isMinLength(1), Schema.isMaxLength(8)).annotate({
      description: "Files for the brief: pending uploads from t3_attachment_prepare_upload.",
    }),
  ),
  persona: Schema.optional(AgentPersonaId).annotate({
    description:
      "Persona id from j5_list_personas. The spawn runs with that persona's instructions and access level. Omit provider, model, and reasoning to let the server choose from the persona's ordered entries; set them only to pin one of those entries.",
  }),
  allow_once: Schema.optional(AllowOnceInput),
  author_threads: Schema.optional(
    Schema.Array(ThreadId).check(Schema.isMinLength(1), Schema.isMaxLength(32)).annotate({
      description:
        "Only for a persona that j5_list_personas marks independent_reviewer: the threads whose work it reviews. Omit when that is your own work and your delegate_task subagents'. The server prefers a model none of them ran on.",
    }),
  ),
  provider: Schema.optional(
    ProviderInstanceId.annotate({
      description:
        "Provider instance from orchestrator_capabilities. Required without persona; with one, omit it (and model) to let the server choose.",
    }),
  ),
  model: Schema.optional(
    NonEmptyString.annotate({
      description:
        "Model id that provider lists. Required without persona; with one, omit it (and provider) to let the server choose.",
    }),
  ),
  reasoning: Schema.optional(
    NonEmptyString.annotate({
      description: `Required when the model has a reasoning option in orchestrator_capabilities: ${new Intl.ListFormat("en", { type: "disjunction" }).format(AGENT_PERSONA_REASONING_OPTION_IDS)}, with string values. Pass one of its values. Omit it for any other model, and whenever model is omitted; a true/false thinking option is not one.`,
    }),
  ),
  workspace: J5SpawnAgentWorkspace.annotate({
    description:
      'Where the Peer Agent works, chosen every time: {"type":"shared"} is your own checkout and branch, in your own project only; {"type":"root"} the project\'s main checkout; {"type":"worktree","base_ref":...} a new worktree and branch from base_ref; {"type":"existing_worktree","worktree_path":...} one of the project\'s worktrees, on its branch.',
  }),
  // Plain, never upstream's environment target: `routed` would forward the call unchanged.
  environment_id: Schema.optional(EnvironmentId).annotate({
    description:
      "A linked J5 machine from t3_environment_links: start the agent there, in a project there named by project_id (t3_project_list with that environmentId) or with scratch. Omit to start it here.",
  }),
  linked_spawn: Schema.optional(
    J5LinkedSpawnFacts.annotate({
      description: "Set by a linked J5 machine's server; ignored otherwise.",
    }),
  ),
  client_request_id: Schema.optional(NonEmptyString),
});
export type J5SpawnAgentInput = typeof J5SpawnAgentInput.Type;

export const J5ReadPersonaInput = Schema.Struct({
  persona_id: AgentPersonaId.annotate({ description: "Persona id from j5_list_personas." }),
});

export const J5ReadPersonaResult = Schema.Struct({
  id: AgentPersonaId,
  yaml: Schema.String,
  digest: Schema.String,
  origin: Schema.Literals(["folder", "imported"]),
  folder_file: Schema.NullOr(Schema.String),
  overrides_folder: Schema.Boolean,
  disabled: Schema.Boolean,
});

const DraftText = (description: string) =>
  Schema.optional(Schema.String.check(Schema.isNonEmpty()).annotate({ description }));

export const J5ProposePersonaInput = Schema.Struct({
  mode: Schema.Literals(["create", "edit"]).annotate({
    description:
      "create: a new persona, with every field below. edit: a persona you read with j5_read_persona, with expected_digest and only the fields that change.",
  }),
  persona_id: AgentPersonaId.annotate({
    description:
      "The new persona's id (lowercase letters, digits and hyphens), or the id of the one you edit; an edit never changes it.",
  }),
  expected_digest: DraftText("Edit only: the digest j5_read_persona returned."),
  display_name: DraftText("Name shown in Settings and rosters."),
  description: DraftText("One line on what the persona is for."),
  instructions: DraftText("The persona's full instructions."),
  access: Schema.optional(AgentPersonaAccess),
  models: Schema.optional(
    Schema.Array(AgentPersonaLeveledModelEntry).annotate({
      description:
        "The ordered model entries, in the form j5_read_persona's modelRoute uses; the first that can run is used.",
    }),
  ),
  independent_reviewer: Schema.optional(
    Schema.Boolean.annotate({
      description: "A reviewer that prefers a model that didn't write the work it reviews.",
    }),
  ),
});

export const J5ProposePersonaResult = Schema.Struct({
  draft_id: Schema.String,
  summary: Schema.String,
  warnings: Schema.Array(Schema.String),
});

export const J5ListAgentsResult = Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({ path: Schema.String, message: Schema.String })),
  personas: Schema.Array(
    Schema.Struct({
      id: AgentPersonaId,
      display_name: NonEmptyString,
      description: NonEmptyString,
      access: NonEmptyString,
      independent_reviewer: Schema.Boolean,
      availability: Schema.Literals(["available", "blocked", "disabled"]),
      entries: Schema.Array(AgentPersonaModelEntryStatus),
      selected_entry_index: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    }),
  ),
});

/**
 * Bounds keep a runaway Captain from filing megabyte briefs into the gate and the snapshot, and
 * names stay one line each because the platform writes them into the notices whose fields the
 * Captain's card parses (see `crewLimits.ts`).
 */
const CrewName = NonEmptyString.check(
  Schema.isMaxLength(CREW_NAME_MAX_CHARS),
  Schema.isPattern(CREW_NAME_PATTERN),
);
const CrewSeatName = NonEmptyString.check(
  Schema.isMaxLength(CREW_NAME_MAX_CHARS),
  Schema.isPattern(CREW_SEAT_NAME_PATTERN),
);
const CrewReason = NonEmptyString.check(Schema.isMaxLength(CREW_REASON_MAX_CHARS));
const CrewText = NonEmptyString.check(Schema.isMaxLength(CREW_TEXT_MAX_CHARS));
const CrewSeatPersona = AgentPersonaId.annotate({
  description:
    "Persona id from j5_list_personas. Omit for a custom seat with required instructions and optional model_selection/runtime_mode overrides; an omitted model_selection inherits the Captain's and an omitted runtime_mode is full-access on a roster the user approves and the Captain's own access otherwise. Saved personas are proposed with their own configuration; the human may edit their runtime before approval.",
});

const CrewSeatModelSelection = Schema.toType(ModelSelection).annotate({
  description:
    "Custom seats only: provider instance and model from orchestrator_capabilities. Set options to an array of {id, value} using that model's advertised reasoning option. Omit to inherit the Captain's model selection.",
});
const CrewSeatWorkspace = J5SpawnWorkspace.annotate({
  description:
    'Where the seat works, chosen for every seat, with the same three choices as j5_spawn_agent: {"type":"shared"} (your checkout), {"type":"worktree","base_ref":...}, or {"type":"existing_worktree","worktree_path":...}. A new worktree\'s base_ref is resolved to a commit when the proposal is accepted and the worktree starts from that commit, so renaming or moving the branch later changes nothing; a base_ref that does not resolve is refused. In a project that tracks several repositories, that commit pins only the repository in the project folder; each other tracked repository is resolved when the worktree is prepared, so it can have moved since the proposal. Name your own branch to start from your checkout\'s current commit; uncommitted changes are not included.',
});
const CrewSeatReviews = Schema.Array(CrewSeatName)
  .check(Schema.isMinLength(1), Schema.isMaxLength(CREW_SEAT_CAP))
  .annotate({
    description:
      "Only for a persona that j5_list_personas marks independent_reviewer: the seats (or, for an addition, the members) whose work it reviews. Omit to review every seat and member that is not a reviewer itself. The server prefers a model none of them runs on.",
  });
const CrewSeatReplaces = CrewSeatName.annotate({
  description:
    "Optional: the seat of a live member this one replaces, for example to run its work on a different model. The old member is stopped and leaves the Crew. Not your own seat as Captain.",
});
const CrewSeatRuntimeMode = RuntimeMode.annotate({
  description:
    "Custom seats only: access mode. Omit for full-access on a roster the user approves, or for the Captain's own access when the seat is approved automatically, which also caps it.",
});

const crewSeatHost = {
  environment_id: Schema.optional(
    EnvironmentId.annotate({
      description:
        "A linked J5 machine from t3_environment_links: seat the member there, in its project named by project_id (t3_project_list with that environmentId), on a new worktree or one of its worktrees. Omit to seat it here.",
    }),
  ),
  project_id: Schema.optional(
    LedgerProjectId.annotate({
      description: "With environment_id: the project there the seat joins.",
    }),
  ),
};

export const J5CrewSeatInput = Schema.Struct({
  seat: CrewSeatName,
  persona: Schema.optional(CrewSeatPersona),
  allow_once: Schema.optional(AllowOnceInput),
  model_selection: Schema.optional(CrewSeatModelSelection),
  runtime_mode: Schema.optional(CrewSeatRuntimeMode),
  reason: CrewReason,
  instructions: Schema.optional(CrewText),
  reviews: Schema.optional(CrewSeatReviews),
  workspace: CrewSeatWorkspace,
  ...crewSeatHost,
});

export const J5ProposeCrewInput = Schema.Struct({
  name: CrewName,
  brief: CrewText,
  seats: Schema.Array(J5CrewSeatInput).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CREW_SEAT_CAP),
  ),
  client_request_id: Schema.optional(NonEmptyString),
});
export type J5ProposeCrewInput = typeof J5ProposeCrewInput.Type;

export const J5RequestCrewMemberInput = Schema.Struct({
  crew_instance_id: Schema.optional(NonEmptyString),
  seat: CrewSeatName,
  persona: Schema.optional(CrewSeatPersona),
  allow_once: Schema.optional(AllowOnceInput),
  model_selection: Schema.optional(CrewSeatModelSelection),
  runtime_mode: Schema.optional(CrewSeatRuntimeMode),
  reason: CrewReason,
  brief: Schema.optional(CrewText),
  instructions: Schema.optional(CrewText),
  reviews: Schema.optional(CrewSeatReviews),
  replaces: Schema.optional(CrewSeatReplaces),
  workspace: CrewSeatWorkspace,
  ...crewSeatHost,
  client_request_id: Schema.optional(NonEmptyString),
});
export type J5RequestCrewMemberInput = typeof J5RequestCrewMemberInput.Type;

export const J5CrewProposalResult = Schema.Struct({
  proposal_id: NonEmptyString,
  status: Schema.Literals(["open", "approved", "declined"]),
  approval_mode: Schema.optional(Schema.Literals(["human", "automatic"])),
  crew_instance_id: Schema.NullOr(NonEmptyString),
  members: Schema.Array(
    Schema.Struct({
      seat: NonEmptyString,
      persona_id: Schema.NullOr(AgentPersonaId),
      participant_id: ParticipantId,
      thread_id: ThreadId,
      link: Schema.String,
    }),
  ),
});

export const J5StopCrewInput = Schema.Struct({
  client_request_id: Schema.optional(NonEmptyString),
  crew_instance_id: NonEmptyString,
});
export type J5StopCrewInput = typeof J5StopCrewInput.Type;

export const J5StopCrewResult = Schema.Struct({
  crew_instance_id: NonEmptyString,
  members: Schema.Array(
    Schema.Struct({
      seat: NonEmptyString,
      participant_id: ParticipantId,
      result: Schema.Literals([
        "interrupt_requested",
        "already_idle",
        "archived",
        "never_created",
        "stop_owed",
        "not_followed",
      ]),
    }),
  ),
});

const J5_STOP_CREW_DESCRIPTION =
  "Stop a Crew you command the way a user Stop does, seat by seat: each seat's running turn is interrupted now, turns already queued behind it, messages you sent it included, are held until a person resumes its queue or the next message reaches it (that message resumes the queue and runs after them, in order), its pull request watches end, and the tasks it delegated stop too. Nothing settles or is retired, and every seat can be messaged again afterwards. A member on another machine is stopped there. If that machine doesn't answer, its result is stop_owed and the stop is retried until it lands. If this machine no longer follows it, its result is not_followed: it may still be running there. Only someone on that machine can stop it; linking the machines again doesn't change that. Captain-only. Reuse client_request_id to retry safely.";

export const J5ArchiveResult = Schema.Literals(["archived", "already_archived"]);

export const J5ArchiveOpenExchangeFact = Schema.Struct({
  exchange_id: ExchangeId,
  direction: Schema.Literals(["inbound", "outbound"]),
  reply_obligation: Schema.Literals(["participant-owes-reply", "counterparty-owes-reply"]),
  counterparty_id: ParticipantId,
  intent: Schema.String,
  urgency: Schema.NullOr(Urgency),
  opened_at: Schema.String,
});

export const J5ArchiveRunningTurnFact = Schema.Struct({
  run_id: RunId,
  status: OrchestrationV2RunStatus,
});

export const J5ArchiveCrewInput = Schema.Struct({
  client_request_id: Schema.optional(NonEmptyString),
  crew_instance_id: NonEmptyString,
  confirmation_token: Schema.optional(NonEmptyString),
});
export type J5ArchiveCrewInput = typeof J5ArchiveCrewInput.Type;

export const J5ArchiveCrewResult = Schema.Struct({
  status: J5ArchiveResult,
  crew_instance_id: NonEmptyString,
  members: Schema.Array(
    Schema.Struct({
      seat: NonEmptyString,
      participant_id: ParticipantId,
      // never_created: the seat's thread never came to exist, so the unit retired past it.
      result: Schema.Literals([
        "archived",
        "already_archived",
        "never_created",
        "archive_owed",
        "not_followed",
      ]),
    }),
  ),
  // The worktrees J5 created for the Crew's seats on a new worktree, and what the archive did
  // with each: removed (clean and merged), kept with a reason, or a removal that failed.
  worktrees: Schema.Array(CrewArchiveWorktree),
});

export const J5ArchiveCrewMemberFacts = Schema.Struct({
  seat: NonEmptyString,
  participant_id: ParticipantId,
  already_archived: Schema.Boolean,
  open_exchanges: Schema.Array(J5ArchiveOpenExchangeFact),
  running_turn: Schema.NullOr(J5ArchiveRunningTurnFact),
});

export const J5ArchiveCrewFailure = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  members: Schema.optional(Schema.Array(J5ArchiveCrewMemberFacts)),
  confirmation_token: Schema.optional(Schema.NullOr(Schema.String)),
  archived_seats: Schema.optional(Schema.Array(NonEmptyString)),
  failed_seat: Schema.optional(NonEmptyString),
});
export type J5ArchiveCrewFailure = typeof J5ArchiveCrewFailure.Type;

export const J5_SPAWN_AGENT_DESCRIPTION =
  "Use this when the user explicitly asks for a Peer Agent or a standalone agent they will talk to, or when an outside agent or a skill you are following names it. When nobody asked for one, it is not a way to get help with your own work: create a subagent (your native Subagent tool, or delegate_task) or put members on a Crew (j5_propose_crew). Spawn a Peer Agent: a full-citizen teammate with its own top-level thread, starting on your brief as its first turn. It joins your project unless you name another with project_id or set scratch for none, and records you as its immutable spawner; in your own project it is placed under you. It is addressable the moment this returns. To start it on another J5 machine, set environment_id to one from t3_environment_links and name a project there with project_id (t3_project_list with that environmentId) or set scratch; it needs a Full access link and peering, that machine's rules and models apply, and the result names its server. In your brief, tell the new agent what it should do first and whether it should reply to you. Without a persona, choose provider and model for the work in the brief, and reasoning if the model has a reasoning option; see orchestrator_capabilities for what's available. To run a persona from j5_list_personas, set `persona` to its id: the spawn gets that persona's instructions and access level, and the server chooses from its ordered model entries when you omit provider, model, and reasoning; set them only to pin one of those entries. For a persona marked independent_reviewer, leave the model out so the server can prefer one that didn't write the work, and name the threads it reviews in author_threads when that is not your own work. A persona the user named with @persona:ID in the message that started this turn runs as saved; one you pick yourself must be within the access you run with, on an entry the project's Models for custom members checks. " +
  BLOCKED_PERSONA_TOOL_TEXT +
  " Without a persona it runs in your permission and interaction modes, or in narrower ones you set with runtime_mode and interaction_mode. Without a persona its model and reasoning level must be ones the project's Models for custom members lists allow; an ineligible one is refused with the eligible ones. Attach files to the brief with attachments. Choose its workspace every time (see the workspace field). A new worktree is prepared after this returns, and the agent begins once it is bound, possibly while the project's setup script is still running; if preparing it fails, the agent's thread shows why, and it is not retried. Reuse client_request_id to retry the same spawn safely; reusing it with any change to the request is refused, so use a fresh one for new work.";

const J5_LIST_AGENTS_DESCRIPTION =
  "List the personas in this environment: id, purpose, access level, whether each can start now, and its ordered entries (provider instance, model, options, rejection codes) with the selected entry index. Legacy entries also report the effective instance when available. Read this before choosing a persona for delegate_task, a crew roster, or j5_spawn_agent so the choice fits the task and the user's budget. independent_reviewer marks a reviewer that prefers a model that didn't write the work it reviews. Read-only.";

const J5_READ_PERSONA_DESCRIPTION =
  "Read one persona's full definition before drafting an edit: its YAML (the same as Settings' Export YAML), the digest an edit through j5_propose_persona needs, where it comes from (a team folder, or this server's own library), whether it overrides a folder persona, and whether it is turned off. Read-only.";

const J5_PROPOSE_PERSONA_DESCRIPTION =
  "Draft a persona for an Owner of this server to save: a new one (mode create, every field) or an edit of one you read with j5_read_persona (mode edit, its expected_digest, and only the fields that change; the id stays fixed). It covers what Settings → Agent Setup edits: name, description, instructions, access, ordered models and the independent-reviewer flag. The server checks the draft as Settings does and returns a draft_id, the summary the person will see, and any warnings. It saves nothing. To save it, ask the person with j5_send_message (expect_reply=true, persona_draft_id): an Owner saves it with a Save persona button on that ask, and a typed reply asks for changes, which you draft again. A Crew member sends the draft_id to its Captain, who asks. The library belongs to the server, so a saved persona is what everyone on it runs. An edit of a team (folder) persona saves as an environment override: it hides later team updates to that persona for everyone on this server, and getting the team version back takes removing the override, then restoring the team persona, in Settings. Say so in your ask; the server adds both warnings too. Removing, restoring, turning personas on or off, and folders stay in Settings. Sharing with the team is Export YAML from Settings, added to the team folder through that repo's review.";

export const J5_PROPOSE_CREW_DESCRIPTION =
  "Propose a Crew for your brief, the second of the two ways to get help (the first is a subagent). Use it when the user asks for a crew, or when workers must respond to each other, such as a builder and reviewers iterating on a change. Give independent assignments to subagents. Mix saved personas and custom seats. Call j5_list_personas to choose a saved persona. For a custom seat, omit persona and supply instructions. It gets the brief and inherits your harness, model and reasoning. Access defaults to full-access on a roster the user approves and your own access on auto-approval. Use orchestrator_capabilities to override model_selection (instanceId, model, options) or runtime_mode or both. The project's Models for custom members lists must allow each custom seat's model and reasoning level, yours included. A refusal lists eligible choices. Saved personas are proposed with their own configuration; only the human may override their runtime before approval. A persona seat marked independent_reviewer prefers a model none of the seats it reviews runs on: every seat that is not a reviewer, unless reviews names some. When a roster is auto-approved, no seat may have more access than you run with, and persona seats use only their models checked in Models for custom members. " +
  BLOCKED_PERSONA_TOOL_TEXT +
  " Every seat names its workspace, with the same three choices as j5_spawn_agent. Name the crew for what it is for and give each seat a short lowercase-hyphen name like code-reviewer. By default the user reviews and edits the roster in this thread, then approves or declines. It never waits in anyone's Inbox, so when you tell someone where to approve it, name this thread, even if another agent said Inbox. If Auto-approve new Crews is on for your project, the proposed roster is created immediately with no approval card. The result says whether it is open or approved; the launch report arrives here once creation finishes or fails. Approval creates seats without starting turns. Send each member its first assignment when it has work. If you own a playbook run, hand off steps to eligible members using the playbook tools. Reuse finished members for follow-up work in the same thread. On a roster the user approves, each seat keeps its configured access and tool approvals, which may exceed yours. You become the crew's Captain and may command several crews at once; later requests, stops, and archives name the crew they mean. Use j5_send_message for member-to-member, member-to-Captain, and Captain-to-Captain coordination, including findings and direct results; artifacts do not gate these conversations. Members run their own review loops and message you only for a review pass, a blocker, a disagreement they could not settle, or their final result or step report; you resolve technical disagreements within the agreed scope and ask the user only when product intent or their judgment is needed. Reuse client_request_id to retry safely; a changed request is refused, so use a fresh one for new work. This tool works under every sandbox and approval policy, including approval policy never; never refuse the brief because approvals are disabled.";

export const J5_REQUEST_CREW_MEMBER_DESCRIPTION =
  "Put one more member on a Crew, the second of the two ways to get help: add one seat directly to a running crew you command when the work needs expertise the roster lacks. No human approval is needed, regardless of Auto-approve new Crews. Give a seat name, a persona id from j5_list_personas or required instructions for a custom seat, a reason identifying the missing expertise, and its workspace (the same choices as j5_propose_crew). Custom seats inherit your model selection and your own access unless you set model_selection or a narrower runtime_mode; a custom seat's model and reasoning level must be ones the project's Models for custom members lists allow. Saved personas use their own configuration, held to the models that list checks and to no more access than you run with; a refusal names the limit. " +
  BLOCKED_PERSONA_TOOL_TEXT +
  " A persona marked independent_reviewer prefers a model none of the members it reviews runs on: every member that is not a reviewer, unless reviews names some. Optionally give a brief; otherwise the seat gets the Crew's brief. To put a member's work on a different model, such as a reviewer whose model just wrote the work it will review, set replaces to that member's seat: the new member may reuse the seat name, and once it launches it is told where the old member's thread is. A playbook run owner explicitly assigns any step the old member held. The replaced member is stopped and leaves the Crew, and its thread stays readable. If the new member fails to launch, nothing changes, except that an allow_once it used is spent. The result returns the updated roster or refuses the seat with its name and reason; creation is reported separately here. The new member waits for its first assignment; send it with j5_send_message when the work is ready. Each member's configured access still controls tool approvals. Captain-only: a member sends the concern to its Captain with j5_send_message. Reuse client_request_id to retry safely; a changed request is refused, so use a fresh one for new work. Works under every approval policy, including approval policy never.";

const J5_ARCHIVE_CREW_DESCRIPTION =
  "Retire a whole Crew you command. Crews archive only as a unit; members are never retired one by one. A clean archive completes immediately; otherwise the call refuses with the facts and a confirmation_token. Before retrying with that token, check with the user through j5_send_message with expect_reply=true. Archiving removes the worktrees J5 created for the Crew's seats when they are clean, committed, merged, used by no other thread or project, and have no open session or terminal, and keeps every branch and pull request. Anything else stays and is listed in the result's worktrees with its reason: uncommitted_changes, unmerged_commits, shared, in_use, task_folder (a folder of several repositories, left for the server's storage cleanup), unverified (a check could not run), or failed (the removal itself failed). Worktrees from before this existed, the Captain's checkout, and existing worktrees a seat was pointed at are never removed. A member on another machine is archived there; its worktrees there aren't in this result. If that machine doesn't answer, its result is archive_owed and the archive is retried until it lands. If this machine no longer follows it, its result is not_followed: it may still be running there. Only someone on that machine can archive it; linking the machines again doesn't change that. Ledgers stay readable. Reuse client_request_id to retry safely.";

// McpToolAccess reads the calling thread before any tool that needs one, so each of those
// tools depends on ThreadManagementService whether or not its handler does.
const sendDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService,
  A2ASendService,
  A2AHomeRegistrar,
  A2ADeliveryWorker,
  SecureRandom.SecureRandom,
  OrchestratorV2,
  // The receiver backlog read behind the send result's deliveryNotice.
  SqlClient.SqlClient,
  // Attachments are claimed into the receiver's thread before the message is committed.
  ServerConfig,
  FileSystem.FileSystem,
  DocumentText,
  // A steer or restart to an agent on a peer server needs that server to support it.
  PeerDirectory,
  PeerRegistryService,
  // An ask about a refused persona carries the escalation's trusted summary.
  AgentPersonaEscalations,
  // An ask carrying a persona draft carries its trusted summary.
  AgentPersonaDrafts,
];

const placementDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService,
  A2ASendService,
  ParticipantPlacementService,
  OrchestratorV2,
  PeerDirectory,
  A2ALedger,
  // Tells a project that does not exist from one with nobody in it.
  ProjectService,
];

const spawnDependencies = [
  SpawnAgentService.SpawnAgentService,
  McpInvocationContext.McpInvocationContext,
  A2ASendService,
  SecureRandom.SecureRandom,
  A2AHomeRegistrar,
  ThreadRegistration,
  A2ALedger,
  SpawnCompositionService,
  RequestReplayService.RequestReplayService,
  // Resolves the workspace, binds the request key to it, and starts the brief.
  SpawnWorkspaceService,
  ThreadManagementService,
  OrchestratorMcpService,
  // A Crew member is refused before anything is created (members never spawn Peer Agents).
  AgentCrewInstanceService,
  ProviderRegistry,
  // A plain agent's model is held to the project's list of models for custom members.
  CrewMemberModels,
  // A refused persona is recorded as an escalation, and a granted one is spent.
  AgentPersonaEscalations,
  // Another project, the "No project" project and its per-thread folder, and brief attachments.
  ProjectService,
  ManagedProjectFolders,
  ServerConfig,
  FileSystem.FileSystem,
  DocumentText,
  // A spawn on a linked J5 machine: the link, its call, peering, and the route recorded here.
  PeerLinks.PeerLinks,
  PeerMcpClient.PeerMcpClient,
  PeerRegistryService,
  SqlClient.SqlClient,
];

const crewProposalDependencies = [
  McpInvocationContext.McpInvocationContext,
  A2ASendService,
  SecureRandom.SecureRandom,
  A2AHomeRegistrar,
  ThreadRegistration,
  A2ALedger,
  ThreadManagementService,
  AgentCrewInstanceService,
  CrewProposalService,
  ProjectService,
];

const listAgentsDependencies = [McpInvocationContext.McpInvocationContext, ProviderRegistry];

const proposePersonaDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService,
  A2AHomeRegistrar,
  AgentPersonaDrafts,
];

const stopCrewDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService,
  A2ASendService,
  SecureRandom.SecureRandom,
  A2ALedger,
  CrewStopService,
];

const archiveCrewDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService,
  A2ASendService,
  SecureRandom.SecureRandom,
  A2ALedger,
  ArchiveCrewService,
];

/** Tools that act as an agent-to-agent participant, which a delegated child never is (ThreadRegistration). */
const participantsOnly = (): boolean =>
  McpInvocationContext.hiddenFromOutsideClients() && McpInvocationContext.hiddenFromSubagents();

export const J5SendMessageTool = Tool.make("j5_send_message", {
  description: A2A_SEND_TOOL_DESCRIPTION,
  parameters: J5SendMessageInput,
  success: SendMessageResult,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: sendDependencies,
})
  .annotate(Tool.Title, "Send a cross-agent message")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

const J5ListParticipantsTool = Tool.make("j5_list_participants", {
  description: A2A_LIST_TOOL_DESCRIPTION,
  parameters: J5ListParticipantsInput,
  success: J5ListParticipantsResult,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: placementDependencies,
})
  .annotate(Tool.Title, "List cross-agent messaging participants")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

export const J5SpawnAgentTool = Tool.make("j5_spawn_agent", {
  description: J5_SPAWN_AGENT_DESCRIPTION,
  parameters: J5SpawnAgentInput,
  success: J5SpawnAgentResult,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: spawnDependencies,
})
  .annotate(Tool.Title, "Spawn a Peer Agent")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromSubagents);

export const J5ProposeCrewTool = Tool.make("j5_propose_crew", {
  description: J5_PROPOSE_CREW_DESCRIPTION,
  parameters: J5ProposeCrewInput,
  success: J5CrewProposalResult,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: crewProposalDependencies,
})
  .annotate(Tool.Title, "Propose a Crew")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, participantsOnly);

export const J5RequestCrewMemberTool = Tool.make("j5_request_crew_member", {
  description: J5_REQUEST_CREW_MEMBER_DESCRIPTION,
  parameters: J5RequestCrewMemberInput,
  success: J5CrewProposalResult,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: crewProposalDependencies,
})
  .annotate(Tool.Title, "Request a crew member")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true)
  .annotate(McpSchema.EnabledWhen, participantsOnly);

const J5ListAgentsTool = Tool.make("j5_list_personas", {
  description: J5_LIST_AGENTS_DESCRIPTION,
  success: J5ListAgentsResult,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: listAgentsDependencies,
})
  .annotate(Tool.Title, "List personas")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const J5ReadPersonaTool = Tool.make("j5_read_persona", {
  description: J5_READ_PERSONA_DESCRIPTION,
  parameters: J5ReadPersonaInput,
  success: J5ReadPersonaResult,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: [McpInvocationContext.McpInvocationContext],
})
  .annotate(Tool.Title, "Read a persona")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false);

const J5ProposePersonaTool = Tool.make("j5_propose_persona", {
  description: J5_PROPOSE_PERSONA_DESCRIPTION,
  parameters: J5ProposePersonaInput,
  success: J5ProposePersonaResult,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: proposePersonaDependencies,
})
  .annotate(Tool.Title, "Draft a persona")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, participantsOnly);

const J5StopCrewTool = Tool.make("j5_stop_crew", {
  description: J5_STOP_CREW_DESCRIPTION,
  parameters: J5StopCrewInput,
  success: J5StopCrewResult,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: stopCrewDependencies,
})
  .annotate(Tool.Title, "Stop a Crew's running seats")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, participantsOnly);

export const J5ArchiveCrewTool = Tool.make("j5_archive_crew", {
  description: J5_ARCHIVE_CREW_DESCRIPTION,
  parameters: J5ArchiveCrewInput,
  success: J5ArchiveCrewResult,
  failure: J5ArchiveCrewFailure,
  failureMode: "return",
  dependencies: archiveCrewDependencies,
})
  .annotate(Tool.Title, "Retire a Crew as a unit")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, participantsOnly);

const J5ClearOwnAskTool = Tool.make("j5_clear_own_ask", {
  description: A2A_CLEAR_OWN_ASK_TOOL_DESCRIPTION,
  parameters: J5ClearOwnAskInput,
  success: ClearOwnAskResult,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService,
    A2ASendService,
    A2ADeliveryWorker,
  ],
})
  .annotate(Tool.Title, "Withdraw your open ask")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, participantsOnly);

/**
 * A linked J5 server's door for the Crew seats its Captains keep here. Hidden from every agent;
 * the request rides opaque and each action decodes its own, so the tool list stays small.
 */
const J5CrewSeatTool = Tool.make(CREW_SEAT_TOOL, {
  description: "For a linked J5 server's Crews; not for agents.",
  parameters: Schema.Struct({ action: CrewSeatAction, request: Schema.Unknown }),
  success: Schema.Unknown,
  failure: J5McpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    CrewLaunchService,
    ProviderRegistry,
    ServerSettingsService,
    SpawnWorkspaceService,
    ArchiveAgentService,
    A2AArchiveFacts,
    CrewWorktrees,
    AgentCrewInstanceService,
    LinkSessionService,
    ProjectService,
    ThreadManagementService,
    // A seat with a program running in its Terminal panel does not settle with its Captain.
    TerminalManager.TerminalManager,
    // The routes to a seat's crewmates.
    SqlClient.SqlClient,
  ],
})
  .annotate(Tool.Title, "Crew seat for a linked server")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, linkSessionsOnly);

/** Shared J5 toolkit bootstrap. Later J5 milestones append their tools here. */
export const J5Toolkit = Toolkit.make(
  ...playbookTools,
  J5SendMessageTool,
  J5ListParticipantsTool,
  J5SpawnAgentTool,
  J5ListAgentsTool,
  J5ReadPersonaTool,
  J5ProposePersonaTool,
  J5ProposeCrewTool,
  J5RequestCrewMemberTool,
  J5StopCrewTool,
  J5ArchiveCrewTool,
  J5ClearOwnAskTool,
  J5CrewSeatTool,
  Tool.make(HOLDER_TOOL, {
    parameters: HolderRequest,
    success: HolderResult,
    failure: J5McpFailure,
    failureMode: "return",
    dependencies: [
      McpInvocationContext.McpInvocationContext,
      ThreadManagementService,
      LinkSessionService,
      PeerRegistryService,
      SqlClient.SqlClient,
    ],
  }).annotate(McpSchema.EnabledWhen, linkSessionsOnly),
);

import { personaCompactionForInstance } from "../agents/agentPersonaAssignment.ts";
import { agentPersonaPolicy, type AgentPersonaDefinition } from "../agents/agentPersonas.ts";
import { CrewSeatWorkspace, J5_TOOLS_REFUSED, refusesJ5Tools } from "@t3tools/contracts/j5";
import {
  agentPersonaEntryMatches,
  agentPersonaTargetUnavailableReason,
} from "../agents/agentPersonaRouting.ts";
import { crewModelSelectionProblem } from "../agents/agentModelSelection.ts";
import {
  hostSeatToken,
  describeCrewSeatRuntime,
  materializeCrewModelSelection,
} from "./crewRuntimePreview.ts";
import type { CrewProposalSeatRuntime, CrewWorkspaceOptions } from "@t3tools/contracts/j5";
import { AgentPersonaBlockCode, isProviderAvailable } from "@t3tools/contracts";
import type {
  EnvironmentId,
  ModelSelection,
  OrchestrationV2AgentPersonaCommandAssignment,
  OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  AgentPersonaEscalations,
  allowOnceTooOldThere,
  newEscalationId,
} from "../agents/agentPersonaEscalation.ts";
import { findAgentPersonaDefinition } from "../agents/agentPersonaLaunch.ts";
import { CrewMemberModels } from "../agents/crewMemberModels.ts";
import {
  agentAccessOf,
  AgentPersonaPickError,
  type AgentAccess,
  type AgentPersonaPickCaller,
  assertWithinCallerAccess,
  personaToSend,
  pickAgentPersona,
  resolveCallerAccess,
  RUNTIME_MODE_LABEL,
} from "../agents/agentPersonaPick.ts";
import {
  resolveReviewAuthors,
  reviewIndependenceOf,
  withReviewIndependenceNote,
  type ReviewAuthorsRequest,
} from "../agents/agentPersonaReviewIndependence.ts";
import {
  AgentPersonaLibraryError,
  makeAgentPersonaLibrary,
} from "../agents/agentPersonaLibrary.ts";
import {
  providerCanEnforceAgentPersonaAuthority,
  translateAgentPersonaProviderPolicy,
} from "../agents/agentPersonaProviderPolicy.ts";
import {
  AgentCrewInstanceService,
  replacementProblem,
  type AgentCrewInstance,
  type CrewRosterEntry,
  crewRosterOf,
  type CrewSeatHost,
  type NewAgentCrewMember,
} from "./AgentCrewInstanceService.ts";
import {
  callCrewSeat,
  crewSeatLink,
  crewSeatPeerServices,
  crewSeatRoutes,
  CrewSeatAuthorsResult,
  type CrewSeatAuthorsRequest,
  CrewSeatLaunchResult,
  CrewSeatPinResult,
  CrewSeatPreviewResult,
  type CrewSeatPreviewRequest,
  sendSeatRoster,
  type CrewSeatLaunchRequest,
} from "./CrewSeatPeer.ts";
import { crewSeatHostView } from "./crewSeatHostView.ts";
import { recordPeerRoute } from "./peerCounterparty.ts";
import { PeerRegistryService } from "./PeerRegistryService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { j5AnalyticsRecorder } from "../analytics/recorder.ts";
import { participantIdForThread } from "./HomeRegistrar.ts";
import { SpawnCompositionService } from "./SpawnCompositionService.ts";
import {
  type ResolvedSpawnWorkspace,
  type SpawnWorkspaceChoice,
  SpawnWorkspaceService,
  namedBaseRefs,
  namedWorktreePaths,
  resolveSpawnWorkspace,
  SpawnWorkspaceError,
  spawnCreateCommandId,
  spawnThreadCheckout,
} from "./spawnWorkspace.ts";
import { getThreadRecordsIfPresent } from "./threadProjectionReads.ts";
import { CREW_SEAT_CAP } from "./crewLimits.ts";
import { LedgerProjectId, type ParticipantId } from "./contracts.ts";
import {
  crewSeatRequestKey,
  spawnCrewInstanceId,
  lifecycleCommandId,
  spawnFirstTurnText,
  spawnHomeCommandId,
  spawnPlacementCommandId,
  spawnThreadId,
  spawnTitle,
} from "./spawnIds.ts";

/**
 * One approved seat: who fills it, why, and any wiring text its brief carries verbatim. A null
 * agent is a custom seat: the human can override its runtime; an omitted model selection inherits
 * the Captain's. Omitted access is Full access on a roster the person approves, and the Captain's
 * own access on an auto-approved one.
 */
export interface CrewLaunchSeat {
  readonly name: string;
  readonly agentId: string | null;
  readonly reason: string | null;
  readonly instructions?: string | undefined;
  /** Replaces the persona's own instructions for this seat; set only by the person's roster card. */
  readonly personaInstructions?: string | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  /** For an independent reviewer: the seats or members it reviews; default every non-reviewer. */
  readonly reviews?: ReadonlyArray<string> | undefined;
  /** Where the seat works, chosen for every seat. */
  readonly workspace: SpawnWorkspaceChoice;
  /** A granted escalation the Captain retries this persona seat with; only an agent's pick reads it. */
  readonly allowOnce?: string | undefined;
  /** The linked J5 machine the seat lives on, and its project there; absent for a seat here. */
  readonly host?: CrewSeatHost | undefined;
}

/**
 * What seats resolve against: the Captain's own thread here, or what the server of a Captain on
 * another machine sent with a seat for this one. Either way this machine's providers, lists,
 * repository and persona snapshots apply.
 */
export interface CrewSeatOrigin {
  readonly captain?: CrewCaptain;
  /** Only a Captain on this server can own a local playbook run. */
  readonly ownerThreadId?: ThreadId;
  /** The project the seats join here: its lists and its repository. */
  readonly projectId: ProjectId;
  /** What a custom seat runs on when it names no model. */
  readonly modelSelection: ModelSelection;
  /** Whose access an agent's pick is held to. */
  readonly caller: AgentPersonaPickCaller;
  /** Whose refusals are recorded as escalations; none for a Captain whose server can't ask about one. */
  readonly escalateFor: ParticipantId | undefined;
  /** The id a Captain's server on another machine chose for a refusal here. */
  readonly elsewhereEscalationId?: string | undefined;
  /** The link's level, for a Captain on another machine. */
  readonly ceiling?: RuntimeMode | undefined;
  /** Personas sent from the Captain's library, in place of this one's. */
  readonly definitions?: ReadonlyMap<string, AgentPersonaDefinition> | undefined;
  /** The models of the work a reviewer reviews, sent with seats from another machine. */
  readonly reviewAuthorModels?: ReadonlyArray<string> | undefined;
  readonly reviewAuthorsPartlyUnknown?: boolean | undefined;
}

const originOf = (captain: CrewCaptain): CrewSeatOrigin => ({
  captain,
  ownerThreadId: captain.thread.id,
  projectId: captain.thread.projectId,
  modelSelection: captain.thread.modelSelection,
  caller: { thread: captain.thread },
  escalateFor: captain.participantId,
});

/** Where a seat's thread is made: beside its Captain, or on the machine a seat was sent to. */
interface CrewSeatHome {
  readonly ledgerProjectId: LedgerProjectId;
  readonly projectTitle: string;
  readonly projectId: ProjectId;
  readonly interactionMode: OrchestrationV2AppThread["interactionMode"];
  /** The checkout a shared seat works in; a seat on another machine has none. */
  readonly checkout: { readonly branch: string | null; readonly worktreePath: string | null };
  readonly captainParticipantId: ParticipantId;
  readonly captainThreadId: ThreadId;
  /** The Captain's machine, by its environment and project there, when that is not this one. */
  readonly peerSpawner?:
    | {
        readonly environmentId: EnvironmentId;
        readonly projectId: LedgerProjectId;
        readonly serverName: string;
      }
    | undefined;
}

/** A seat a Captain on another machine sent, with what this machine holds it to. */
export interface CrewHostSeatLaunchInput {
  readonly previewToken?: string | undefined;
  readonly captainServer: {
    readonly environmentId: EnvironmentId;
    readonly name: string;
    /** The Captain's access, already within the link's level towards this machine. */
    readonly access: AgentAccess;
    /** The link's own level towards this machine, which no seat runs above, a person's pick included. */
    readonly linkLevel: RuntimeMode;
  };
  readonly pick: CrewSeatPick;
  readonly crew: {
    readonly instanceId: string;
    readonly displayName: string;
    readonly brief: string;
  };
  readonly captain: {
    readonly participantId: ParticipantId;
    readonly threadId: ThreadId;
    readonly ledgerProjectId: LedgerProjectId;
    readonly interactionMode: OrchestrationV2AppThread["interactionMode"];
    readonly modelSelection: ModelSelection;
  };
  readonly roster: ReadonlyArray<CrewRosterEntry>;
  readonly seat: CrewLaunchSeat;
  readonly definition: AgentPersonaDefinition | undefined;
  readonly reviewAuthorModels: ReadonlyArray<string>;
  readonly reviewAuthorsPartlyUnknown?: boolean | undefined;
  readonly threadId: ThreadId;
  readonly project: { readonly id: ProjectId; readonly title: string };
  /** The id the Captain's server chose for a refusal here; none from an older J5. */
  readonly escalationId?: string | undefined;
}

export type CrewHostPreviewInput = Omit<CrewHostSeatLaunchInput, "roster" | "crew" | "threadId">;

const homeOf = (captain: CrewCaptain): CrewSeatHome => ({
  ledgerProjectId: captain.projectId,
  projectTitle: captain.projectTitle,
  projectId: captain.thread.projectId,
  interactionMode: captain.thread.interactionMode,
  checkout: captain.thread,
  captainParticipantId: captain.participantId,
  captainThreadId: captain.thread.id,
});

/**
 * Hard cap per Crew, initial roster and additions together. The proposal gate checks it when a
 * roster or request is filed (counting pending requests); additions are also enforced inside the
 * store's reservation transaction so two approvals landing together cannot both slip under it.
 */
export { CREW_SEAT_CAP };

export interface CrewCaptain {
  readonly projectId: LedgerProjectId;
  readonly projectTitle: string;
  readonly participantId: ParticipantId;
  readonly thread: OrchestrationV2AppThread;
}

/** One immutable resolution shared by preview, approval validation, and thread creation. */
export interface ResolvedCrewLaunchSeat {
  readonly remote?: { readonly request: CrewSeatPreviewRequest; readonly token: string };
  readonly seat: CrewLaunchSeat;
  readonly assignment: OrchestrationV2AgentPersonaCommandAssignment | null;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
  readonly agentDisplayName: string;
  readonly workspace: ResolvedSpawnWorkspace;
  readonly runtime: CrewProposalSeatRuntime;
}

export interface CrewLaunchInput {
  readonly providerSessionId: string;
  readonly requestKey: string;
  readonly captain: CrewCaptain;
  readonly displayName: string;
  readonly seats: ReadonlyArray<CrewLaunchSeat>;
  readonly resolvedSeats?: ReadonlyArray<ResolvedCrewLaunchSeat>;
  /** Who chose the seats: the person, on a card they approved, or an agent. */
  readonly pick: CrewSeatPick;
  readonly brief: string;
  /**
   * Runs once the Crew is recorded and before any seat spawns, so the caller can bind its own
   * record (the proposal) to the instance and resolve it. A failure here aborts the launch with
   * no seat spawned; recording is idempotent, so the same approval can be made again.
   */
  readonly onRecorded?: (
    instance: AgentCrewInstance,
  ) => Effect.Effect<void, CrewLaunchOperationError>;
}

export interface CrewAddSeatsInput {
  readonly providerSessionId: string;
  readonly requestKey: string;
  readonly captain: CrewCaptain;
  readonly instance: AgentCrewInstance;
  readonly seats: ReadonlyArray<CrewLaunchSeat>;
  readonly resolvedSeats?: ReadonlyArray<ResolvedCrewLaunchSeat>;
  /** Who chose the seats: the person, on a card they approved, or an agent. */
  readonly pick: CrewSeatPick;
  /** The brief the new seats start on; defaults to the Crew's original brief. */
  readonly brief?: string | undefined;
  /**
   * Runs once the seats are reserved and before any spawns, like `onRecorded` on a launch. A
   * failure releases the reservation, so the request can be approved again.
   */
  readonly onReserved?: (
    instance: AgentCrewInstance,
  ) => Effect.Effect<void, CrewLaunchOperationError>;
  /**
   * Set when the one added seat replaces a live seat. Nothing is reserved: the seat launches, and
   * only a seat that was created is swapped in, so a failed launch moves nothing.
   */
  readonly replacement?: CrewSeatReplacement | undefined;
}

export interface CrewSeatReplacement {
  readonly seatName: string;
}

/** The line a replacement's first turn carries about the seat it takes over. */
const crewReplacementLine = (input: {
  readonly seatName: string;
  readonly model: string | null;
  readonly threadId: string;
  readonly environmentId: EnvironmentId | undefined;
}) =>
  `You replace seat ${input.seatName}${input.model === null ? "" : `, which ran on ${input.model}`}. Its thread is ${input.threadId}. Read it with t3_thread_read${input.environmentId ? ` using environmentId ${input.environmentId}` : ""} before continuing.`;

/**
 * How one approved seat's launch went: `created` when its thread and home exist and it is waiting for work;
 * `not_created` when its thread was never created, so its row is dropped and nothing can message
 * it; `not_started` when the thread exists but its home or placement did not go through.
 */
export type CrewSeatLaunchOutcome =
  | { readonly seatName: string; readonly kind: "created" }
  | { readonly seatName: string; readonly kind: "not_created"; readonly detail: string }
  | { readonly seatName: string; readonly kind: "not_started"; readonly detail: string };

export interface CrewLaunchResult {
  /** The Crew as launched: seats that were never created are no longer on it. */
  readonly instance: AgentCrewInstance;
  readonly seats: ReadonlyArray<CrewSeatLaunchOutcome>;
}

export class CrewLaunchSeatUnavailableError extends Schema.TaggedError<CrewLaunchSeatUnavailableError>()(
  "CrewLaunchSeatUnavailableError",
  {
    seatName: Schema.String,
    agentId: Schema.String,
    detail: Schema.String,
    /** Why a persona seat was refused, the same code its other launch paths give. */
    blockCode: Schema.optional(AgentPersonaBlockCode),
    /** The block recorded for it, when one was. */
    escalationId: Schema.optional(Schema.String),
    /** What to do instead, for a refusal that isn't about the persona. */
    nextStep: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `Seat ${this.seatName} (agent ${this.agentId}) is unavailable: ${this.detail} Nothing was spawned.`;
  }
}

/** A custom seat's model or reasoning level is not on the project's "Models for custom members" lists. */
class CrewLaunchModelNotEligibleError extends Schema.TaggedError<CrewLaunchModelNotEligibleError>()(
  "CrewLaunchModelNotEligibleError",
  {
    seatName: Schema.String,
    detail: Schema.String,
    /** For a persona seat, the code its other launch paths give the same block. */
    blockCode: Schema.optional(AgentPersonaBlockCode),
    /** The block recorded for it, when one was. */
    escalationId: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `Seat ${this.seatName}: ${this.detail} Nothing was spawned.`;
  }
}

/** The Crew is full; the seats it holds already reach the cap once the request is counted. */
class CrewLaunchCapError extends Schema.TaggedError<CrewLaunchCapError>()("CrewLaunchCapError", {
  crewInstanceId: Schema.String,
  held: Schema.Number,
  adding: Schema.Number,
  cap: Schema.Number,
}) {
  override get message(): string {
    return `Crew ${this.crewInstanceId} holds ${this.held} seats; adding ${this.adding} would exceed the cap of ${this.cap}. Nothing was spawned.`;
  }
}

/** A seat name the reservation could not take: another participant already holds it. */
class CrewLaunchSeatConflictError extends Schema.TaggedError<CrewLaunchSeatConflictError>()(
  "CrewLaunchSeatConflictError",
  { crewInstanceId: Schema.String, seatNames: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Crew ${this.crewInstanceId} already holds ${this.seatNames.length === 1 ? "a seat" : "seats"} named ${this.seatNames.join(", ")} filled by a different agent. Nothing was spawned.`;
  }
}

export class CrewLaunchOperationError extends Schema.TaggedError<CrewLaunchOperationError>()(
  "CrewLaunchOperationError",
  {
    phase: Schema.String,
    seatName: Schema.NullOr(Schema.String),
    createdSeats: Schema.Array(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const cause = this.cause instanceof Error ? this.cause.message : String(this.cause);
    const seat = this.seatName === null ? "" : ` seat ${this.seatName}`;
    return `Crew launch failed while ${this.phase}${seat}: ${cause} Seats created so far: ${this.createdSeats.join(", ") || "none"}.`;
  }
}

export type CrewLaunchError =
  | CrewLaunchSeatUnavailableError
  | CrewLaunchModelNotEligibleError
  | CrewLaunchCapError
  | CrewLaunchSeatConflictError
  | CrewLaunchOperationError;

/**
 * Who chose the roster: the person, on a card they approved (edited or not), or an agent, on an
 * auto-approved roster or addition. An agent's seats are held to the Captain's access.
 */
export type CrewSeatPick = "person" | "agent";

type CrewAuthors = Pick<AgentCrewInstance, "id" | "members" | "replaced">;

export interface CrewLaunchServiceShape {
  readonly resolveSeats: (
    captain: CrewCaptain,
    seats: ReadonlyArray<CrewLaunchSeat>,
    pick: CrewSeatPick,
    /** The Crew the seats join, for an addition: its members, live or replaced, are authors a reviewer may review. */
    crew?: CrewAuthors | null,
  ) => Effect.Effect<ReadonlyArray<ResolvedCrewLaunchSeat>, CrewLaunchError>;
  /**
   * Each seat's workspace choice as it should be stored: a new worktree's base resolved to a
   * commit and saved on the choice, anything else as given. Refuses a base that resolves to
   * nothing, naming the seat. Only worktree seats are read from the repository.
   */
  readonly pinWorkspaces: (
    captain: CrewCaptain,
    seats: ReadonlyArray<CrewLaunchSeat>,
  ) => Effect.Effect<ReadonlyArray<SpawnWorkspaceChoice>, SpawnWorkspaceError>;
  /**
   * Launch an approved roster once: seats resolve, the instance is recorded with every planned
   * seat, `onRecorded` runs, then every seat is attempted and briefed. A seat that fails does not
   * stop the next one; each seat's outcome is returned, and a seat whose thread was never created
   * is dropped from the record so the roster matches what exists.
   */
  readonly launch: (input: CrewLaunchInput) => Effect.Effect<CrewLaunchResult, CrewLaunchError>;
  /** Spawn approved additional seats under the Captain of an existing Crew, the same way. */
  readonly addSeats: (input: CrewAddSeatsInput) => Effect.Effect<CrewLaunchResult, CrewLaunchError>;
  /**
   * On the machine a seat lives on: resolve, record, brief and create one seat whose Crew and
   * Captain are on another machine, by the same steps as a seat beside its Captain. Its thread id
   * comes from the Captain's server, which reserved the member row under it.
   */
  readonly previewHostSeat: (
    input: CrewHostPreviewInput,
  ) => Effect.Effect<CrewSeatPreviewResult, CrewLaunchError>;
  readonly launchHostSeat: (
    input: CrewHostSeatLaunchInput,
  ) => Effect.Effect<
    { readonly outcome: CrewSeatLaunchOutcome; readonly agentDisplayName: string },
    CrewLaunchError
  >;
  /**
   * What the roster card can offer a seat's workspace: the Captain's branch, the directory
   * its base-branch picker searches, and the project's worktrees. An unreadable repository offers none.
   */
  readonly workspaceOptions: (captain: CrewCaptain) => Effect.Effect<CrewWorkspaceOptions>;
}

export class CrewLaunchService extends Context.Service<CrewLaunchService, CrewLaunchServiceShape>()(
  "t3/j5/a2a/CrewLaunchService",
) {}

export const layer = Layer.effect(
  CrewLaunchService,
  Effect.gen(function* () {
    const threadManagement = yield* ThreadManagementService;
    const composition = yield* SpawnCompositionService;
    const crews = yield* AgentCrewInstanceService;
    const recordAnalytics = yield* j5AnalyticsRecorder;
    const registry = yield* ProviderRegistry;
    const adapters = yield* ProviderAdapterRegistryV2;
    const agents = yield* makeAgentPersonaLibrary;
    const spawnWorkspace = yield* SpawnWorkspaceService;
    const memberModels = yield* CrewMemberModels;
    const escalations = yield* AgentPersonaEscalations;
    const { peerClient, links, peers, environment } = yield* crewSeatPeerServices;

    /** One read of the Captain's repository for what these seats name; null when all are shared. */
    const inspectWorkspaces = (origin: CrewSeatOrigin, seats: ReadonlyArray<CrewLaunchSeat>) =>
      seats.every((seat) => seat.workspace.type === "shared")
        ? Effect.succeed(null)
        : spawnWorkspace.inspect({
            projectId: origin.projectId,
            checkBranches: seats.some(
              (seat) => seat.workspace.type === "worktree" && seat.workspace.branch !== undefined,
            ),
            baseRefs: namedBaseRefs(seats.map((seat) => seat.workspace)),
            pinBases: true,
            existingWorktreePaths: namedWorktreePaths(seats.map((seat) => seat.workspace)),
          });

    const pinRemote = Effect.fn("j5.a2a.crewLaunch.pinRemote")(function* (
      captain: CrewCaptain,
      host: CrewSeatHost,
      workspace: Extract<SpawnWorkspaceChoice, { type: "worktree" }>,
    ) {
      if (
        Option.isNone(peerClient) ||
        Option.isNone(links) ||
        Option.isNone(peers) ||
        Option.isNone(environment)
      )
        return yield* new SpawnWorkspaceError({
          detail: "This server can't reach linked machines.",
          nextStep: "Seat the member on this machine.",
        });
      const fail = (error: { detail: string; next?: string | undefined }) =>
        new SpawnWorkspaceError({
          detail: error.detail,
          nextStep: error.next ?? "Check the base ref on the seat's machine and retry.",
        });
      yield* crewSeatLink(host.environmentId).pipe(
        Effect.provideService(PeerLinks.PeerLinks, links.value),
        Effect.provideService(PeerRegistryService, peers.value),
        Effect.mapError(fail),
      );
      const { baseCommit } = yield* callCrewSeat({
        environmentId: host.environmentId,
        action: "pin",
        request: { project_id: host.projectId, workspace },
        sender: {
          environmentId: yield* environment.value.getEnvironmentId,
          threadId: captain.thread.id,
          title: captain.thread.title,
        },
        limits: {
          runtimeMode: captain.thread.runtimeMode,
          interactionMode: captain.thread.interactionMode,
        },
        success: CrewSeatPinResult,
      }).pipe(
        Effect.provideService(PeerMcpClient.PeerMcpClient, peerClient.value),
        Effect.mapError(fail),
      );
      return { ...workspace, baseCommit };
    });

    const pinWorkspaces = Effect.fn("j5.a2a.crewLaunch.pinWorkspaces")(function* (
      captain: CrewCaptain,
      seats: ReadonlyArray<CrewLaunchSeat>,
    ) {
      const checkout = yield* inspectWorkspaces(
        originOf(captain),
        seats.filter((seat) => seat.workspace.type === "worktree" && seat.host === undefined),
      );

      return yield* Effect.forEach(
        seats,
        (seat): Effect.Effect<SpawnWorkspaceChoice, SpawnWorkspaceError> => {
          const { workspace } = seat;
          // A seat on another machine pins its base against that machine's repository.
          if (workspace.type !== "worktree") return Effect.succeed(workspace);
          const pinned: Effect.Effect<
            SpawnWorkspaceChoice | ResolvedSpawnWorkspace,
            SpawnWorkspaceError
          > =
            seat.host === undefined
              ? Effect.fromResult(resolveSpawnWorkspace(checkout!, workspace))
              : pinRemote(captain, seat.host, workspace);
          return pinned.pipe(
            Effect.map((resolved) =>
              resolved.type === "worktree" && resolved.baseCommit !== undefined
                ? { ...workspace, baseCommit: resolved.baseCommit }
                : workspace,
            ),
            Effect.mapError(
              (error) =>
                new SpawnWorkspaceError({
                  detail: `Seat "${seat.name}": ${error.detail}`,
                  nextStep: error.nextStep,
                }),
            ),
          );
        },
      );
    });

    /** Whether the seat's adapter can stop for the person's approval; undefined when it can't say. */
    const seatAsksForApprovals = (instanceId: ProviderInstanceId) =>
      adapters.getMetadata === undefined
        ? Effect.undefined
        : adapters.getMetadata(instanceId).pipe(
            Effect.map(
              ({ capabilities: { approvals } }) =>
                approvals.supportsCommandApproval ||
                approvals.supportsFileReadApproval ||
                approvals.supportsFileChangeApproval ||
                approvals.supportsApplyPatchApproval,
            ),
            Effect.orElseSucceed(() => undefined),
          );
    // Resolve every seat before creating anything: a Crew launches whole or not at all.
    const resolveSeatsWithPick = Effect.fn("j5.a2a.crewLaunch.resolveSeats")(function* (
      origin: CrewSeatOrigin,
      seats: ReadonlyArray<CrewLaunchSeat>,
      pick: CrewSeatPick,
      crew: CrewAuthors | null,
    ) {
      const agentPick = pick === "agent";
      // Read once: an agent's seats are held to the Captain's access and the project's lists.
      const limit = agentPick
        ? yield* resolveCallerAccess(origin.caller).pipe(
            Effect.mapError(
              (cause) =>
                new CrewLaunchOperationError({
                  phase: "reading the Captain's access",
                  seatName: null,
                  createdSeats: [],
                  cause,
                }),
            ),
          )
        : undefined;
      const caller = limit === undefined ? origin.caller : { access: limit };
      const eligible = agentPick ? yield* memberModels.eligibility(origin.projectId) : undefined;
      const providers = yield* registry.getProviders;
      const now = yield* Clock.currentTimeMillis;
      // Every seat's workspace resolves against one read of the Captain's repository, here at
      // preview, so the approval token binds what each seat will get. Shared seats need none.
      const checkout = yield* inspectWorkspaces(
        origin,
        seats.filter((seat) => seat.host === undefined),
      );
      // A persona sent from the Captain's machine is the only definition of it; this library
      // plays no part.
      const definitionOf = (agentId: string) => {
        if (origin.definitions === undefined) return findAgentPersonaDefinition(agentId, agents);
        const sent = origin.definitions.get(agentId);
        return sent === undefined
          ? Effect.fail(
              new AgentPersonaLibraryError({
                code: "persona_not_found",
                message: `Persona ${agentId} was not sent with the seat.`,
              }),
            )
          : Effect.succeed(sent);
      };
      const resolveWorkspace = (seat: CrewLaunchSeat) =>
        Effect.fromResult(
          checkout === null
            ? Result.succeed({ type: "shared" } as const)
            : resolveSpawnWorkspace(checkout, seat.workspace),
        ).pipe(
          Effect.mapError(
            (error) =>
              new CrewLaunchSeatUnavailableError({
                seatName: seat.name,
                agentId: seat.agentId ?? "custom seat",
                detail: `${error.detail} ${error.nextStep}`,
              }),
          ),
        );
      const resolved = new Map<string, ResolvedCrewLaunchSeat>();
      const reviewerIds = seats.some(({ agentId }) => agentId !== null)
        ? new Set(
            (origin.definitions !== undefined
              ? { definitions: [...origin.definitions.values()] }
              : yield* agents.catalog().pipe(
                  Effect.mapError(
                    (cause) =>
                      new CrewLaunchOperationError({
                        phase: "reading the persona library",
                        seatName: null,
                        createdSeats: [],
                        cause,
                      }),
                  ),
                )
            ).definitions.flatMap(({ id, independentReviewer }) =>
              independentReviewer === true ? [id] : [],
            ),
          )
        : new Set<string>();
      const isReviewer = (seat: CrewLaunchSeat) =>
        seat.agentId !== null && reviewerIds.has(seat.agentId);
      // A reviewer's authors are the seats and members it reviews; by default every one that is
      // not a reviewer itself. A replaced member's work is still in the Crew's, so it counts too.
      // Seats on this roster resolve first, so their models are known.
      const reviewAuthors = Effect.fn("j5.a2a.crewLaunch.reviewAuthors")(function* (
        seat: CrewLaunchSeat,
      ) {
        const members = [...(crew?.members ?? []), ...(crew?.replaced ?? [])];
        // A name the person renamed or removed on the card is dropped; with none left, the default.
        const named = seat.reviews?.filter(
          (name) =>
            seats.some((other) => other.name === name) ||
            members.some((member) => member.seatName === name),
        );
        const reviews = named === undefined || named.length === 0 ? undefined : named;
        const reviewed = (name: string) =>
          name !== seat.name && (reviews === undefined || reviews.includes(name));
        const rosterSeats = seats.filter(
          (other) => reviewed(other.name) && (reviews !== undefined || !isReviewer(other)),
        );
        const authors = members.filter((member) => reviewed(member.seatName));
        const remote = yield* Effect.forEach(
          authors.flatMap(({ host, threadId }) => (host === undefined ? [] : [{ host, threadId }])),
          ({ host, threadId }) =>
            Effect.gen(function* () {
              const unknown = { models: [], partlyUnknown: true };
              const captain = origin.captain;
              if (!crew || !captain || Option.isNone(peerClient) || Option.isNone(environment))
                return unknown;
              // The last shell cannot tell us its assignment, past runs or delegates.
              return yield* callCrewSeat({
                environmentId: host.environmentId,
                action: "authors",
                request: {
                  thread_id: threadId,
                  crew_instance_id: crew.id,
                  skip_reviewer: reviews === undefined,
                } satisfies typeof CrewSeatAuthorsRequest.Type,
                sender: {
                  environmentId: yield* environment.value.getEnvironmentId,
                  threadId: captain.thread.id,
                  title: captain.thread.title,
                },
                limits: {
                  runtimeMode: limit?.runtimeMode ?? captain.thread.runtimeMode,
                  interactionMode: captain.thread.interactionMode,
                },
                success: CrewSeatAuthorsResult,
              }).pipe(
                Effect.provideService(PeerMcpClient.PeerMcpClient, peerClient.value),
                Effect.timeout("5 seconds"),
                Effect.orElseSucceed(() => unknown),
              );
            }),
          { concurrency: 8 },
        );
        return {
          threads: authors
            .filter((member) => !member.host)
            .map((member) => ({
              threadId: member.threadId,
              skipReviewer: reviews === undefined,
            })),
          models: [
            ...(origin.reviewAuthorModels ?? []),
            ...remote.flatMap(({ models }) => models),
            ...rosterSeats.flatMap((other) => resolved.get(other.name)?.modelSelection.model ?? []),
          ],
          partlyUnknown:
            origin.reviewAuthorsPartlyUnknown === true ||
            remote.some(({ partlyUnknown }) => partlyUnknown) ||
            rosterSeats.some((other) => !resolved.has(other.name)),
        } satisfies ReviewAuthorsRequest;
      });
      // `custom` seats run on whatever the project's lists of models and reasoning levels for
      // custom members allow. A persona seat that keeps its persona's own model and level is not
      // custom and skips the lists.
      const resolveSelection = Effect.fn("j5.a2a.crewLaunch.resolveSelection")(function* (
        seat: CrewLaunchSeat,
        selection: ModelSelection,
        custom: boolean,
      ) {
        const provider = providers.find(
          (candidate) => candidate.instanceId === selection.instanceId,
        );
        const problem =
          provider === undefined
            ? "is no longer configured"
            : !isProviderAvailable(provider)
              ? "is unavailable"
              : !provider.enabled || provider.status === "disabled"
                ? "is disabled"
                : !provider.installed
                  ? "is not installed"
                  : provider.status === "error"
                    ? "reports an error"
                    : provider.auth.status === "unauthenticated"
                      ? "is signed out"
                      : !provider.models.some((model) => model.slug === selection.model)
                        ? `does not advertise ${selection.model}`
                        : null;
        if (problem !== null)
          return yield* new CrewLaunchSeatUnavailableError({
            seatName: seat.name,
            agentId: seat.agentId ?? "custom seat",
            detail: `Provider ${selection.instanceId} ${problem}.`,
          });
        const modelSelection = materializeCrewModelSelection(selection, provider!);
        const optionProblem =
          seat.modelSelection === undefined
            ? null
            : crewModelSelectionProblem(modelSelection, provider!);
        if (optionProblem !== null)
          return yield* new CrewLaunchSeatUnavailableError({
            seatName: seat.name,
            agentId: seat.agentId ?? "custom seat",
            detail: optionProblem,
          });
        if (custom)
          yield* memberModels.assertEligible({ projectId: origin.projectId, selection }).pipe(
            Effect.mapError(
              (error) =>
                new CrewLaunchModelNotEligibleError({
                  seatName: seat.name,
                  detail: error.message,
                }),
            ),
          );
        return { modelSelection, provider: provider! };
      });
      for (const seat of [
        ...seats.filter((seat) => !isReviewer(seat)),
        ...seats.filter(isReviewer),
      ]) {
        const agentId = seat.agentId;
        const pickRefused = (error: AgentPersonaPickError) =>
          new CrewLaunchSeatUnavailableError({
            seatName: seat.name,
            agentId: agentId ?? "custom seat",
            detail: error.message,
            blockCode: error.code,
            escalationId: error.escalationId,
          });
        const review = isReviewer(seat) ? yield* reviewAuthors(seat) : undefined;
        if (seat.host !== undefined && origin.captain !== undefined) {
          resolved.set(seat.name, yield* previewRemoteSeat(origin.captain, seat, pick, review));
          continue;
        }
        if (agentId === null) {
          const selection = seat.modelSelection ?? origin.modelSelection;
          const { modelSelection, provider } = yield* resolveSelection(seat, selection, true);
          // On a card the person approves, a seat nobody configured runs in Full access, so it
          // never stops for approvals in a thread the person is not watching; they see and can
          // change it there. Without the card, a seat gets no more than its Captain runs with.
          const runtimeMode = seat.runtimeMode ?? limit?.runtimeMode ?? "full-access";
          if (agentPick)
            yield* assertWithinCallerAccess(
              `Custom seat ${seat.name}`,
              { runtimeMode },
              caller,
            ).pipe(Effect.mapError(pickRefused));
          if (
            provider!.driver === "acpRegistry" &&
            (runtimeMode === "auto" || runtimeMode === "auto-accept-edits")
          )
            return yield* new CrewLaunchSeatUnavailableError({
              seatName: seat.name,
              agentId: "custom seat",
              // Without the card, Full access is allowed only when the Captain runs with it.
              detail:
                limit === undefined || limit.runtimeMode === "full-access"
                  ? "This ACP harness cannot enforce the selected access mode. Choose Supervised or Full access."
                  : "This ACP harness cannot enforce the selected access mode, and Full access is broader than the Captain's. Set runtime_mode to approval-required (Supervised).",
            });
          if (refusesJ5Tools(provider!.driver, runtimeMode))
            return yield* new CrewLaunchSeatUnavailableError({
              seatName: seat.name,
              agentId: "custom seat",
              // Without the card, only Supervised is narrower than an Auto-accept edits Captain.
              detail:
                limit?.runtimeMode === "auto-accept-edits"
                  ? `${J5_TOOLS_REFUSED} Set runtime_mode to approval-required; on Cursor it runs like Auto.`
                  : `${J5_TOOLS_REFUSED} Choose Full access or Auto.`,
            });
          // Custom seats carry the selected access mode, without a persona sandbox assignment.
          const workspace = yield* resolveWorkspace(seat);
          const asksForApprovals = yield* seatAsksForApprovals(modelSelection.instanceId);
          resolved.set(seat.name, {
            seat,
            assignment: null,
            modelSelection,
            workspace,
            runtime: {
              ...describeCrewSeatRuntime(
                seat.name,
                modelSelection,
                provider!,
                runtimeMode,
                null,
                asksForApprovals,
              ),
              workspace,
            },
            runtimeMode,
            agentDisplayName: "custom",
          });
          continue;
        }
        const prepared = yield* Effect.gen(function* () {
          if (seat.modelSelection === undefined) {
            const { assignment: prepared } = yield* pickAgentPersona({
              personaId: agentId,
              definition: origin.definitions?.get(agentId),
              source: pick,
              ownerThreadId: origin.ownerThreadId,
              caller,
              projectId: origin.projectId,
              runtimeMode: seat.runtimeMode,
              eligible,
              reviewAuthors: review,
              // A card the person previews shows the refusal to them, so only the Captain's
              // own pick escalates.
              escalateFor: agentPick ? origin.escalateFor : undefined,
              elsewhereEscalationId: origin.elsewhereEscalationId,
              ceiling: origin.ceiling,
              allowOnce: seat.allowOnce,
            });
            return {
              ...prepared,
              resolvedModelSelection: (yield* resolveSelection(
                seat,
                prepared.resolvedModelSelection,
                false,
              )).modelSelection,
              ...(seat.runtimeMode === undefined ? {} : { runtimeModeOverride: seat.runtimeMode }),
            };
          }
          const definition = yield* definitionOf(agentId).pipe(
            Effect.mapError(
              (error) =>
                new CrewLaunchSeatUnavailableError({
                  seatName: seat.name,
                  agentId,
                  detail: error.message,
                  blockCode: error.code,
                }),
            ),
          );
          // Editing any field on the roster card freezes the model it showed into the seat, and
          // that is the fallback route when the primary's provider was signed out at proposal
          // time. A seat counts as keeping the persona's model and level by matching either route,
          // never by its absence.
          const frozen = seat.modelSelection;
          const frozenProvider = providers.find(
            (candidate) => candidate.instanceId === frozen.instanceId,
          );
          const matchingIndex =
            definition?.modelRoute.findIndex(
              (target) =>
                frozenProvider !== undefined &&
                agentPersonaEntryMatches(
                  target,
                  materializeCrewModelSelection(frozen, frozenProvider),
                  frozenProvider.driver,
                ),
            ) ?? -1;
          const keepsPersonaModel = matchingIndex >= 0;
          // An agent's pick is held to the lists whichever entry it froze.
          const { modelSelection, provider } = yield* resolveSelection(
            seat,
            seat.modelSelection,
            !keepsPersonaModel || agentPick,
          );
          if (
            seat.runtimeMode === undefined &&
            !providerCanEnforceAgentPersonaAuthority(
              provider.driver,
              agentPersonaPolicy(definition),
            )
          )
            return yield* new CrewLaunchSeatUnavailableError({
              seatName: seat.name,
              agentId,
              detail:
                "This harness cannot enforce the persona's default access. Select an explicit access mode.",
              blockCode: "models_exhausted",
            });
          const declared = definition.modelRoute[matchingIndex];
          if (declared !== undefined) {
            const unavailable = agentPersonaTargetUnavailableReason(provider, declared, now);
            if (unavailable !== undefined)
              return yield* new CrewLaunchSeatUnavailableError({
                seatName: seat.name,
                agentId,
                detail: `Persona entry ${matchingIndex + 1} is unavailable: ${unavailable}.`,
                blockCode: "models_exhausted",
              });
          }
          if (agentPick)
            yield* assertWithinCallerAccess(
              `Persona ${agentId}`,
              seat.runtimeMode === undefined
                ? agentAccessOf(
                    translateAgentPersonaProviderPolicy(
                      agentPersonaPolicy(definition),
                      provider.driver,
                    ),
                  )
                : { runtimeMode: seat.runtimeMode },
              caller,
            );
          const definitionDigest = yield* agents.snapshot(definition);
          // The person chose this model on the card, so it is noted, never reordered.
          const reviewIndependence =
            review !== undefined
              ? reviewIndependenceOf(
                  yield* resolveReviewAuthors(review),
                  modelSelection.model,
                  "person",
                )
              : undefined;
          return {
            personaId: agentId,
            definitionVersion: definition.version,
            definitionDigest,
            displayName: definition.displayName,
            authorityPolicy: agentPersonaPolicy(definition),
            resolvedRoute: keepsPersonaModel
              ? matchingIndex === 0
                ? ("primary" as const)
                : ("fallback" as const)
              : ("override" as const),
            ...(keepsPersonaModel ? { resolvedEntryIndex: matchingIndex } : {}),
            ...personaCompactionForInstance(definition, provider.driver, modelSelection.instanceId),
            resolvedDriver: provider.driver,
            resolvedModelSelection: modelSelection,
            ...(seat.runtimeMode === undefined ? {} : { runtimeModeOverride: seat.runtimeMode }),
            pickSource: { kind: pick },
            ...(reviewIndependence === undefined ? {} : { reviewIndependence }),
          };
        }).pipe(
          // The lists refuse a persona's own entries as they refuse a model chosen on the card.
          Effect.mapError((error) =>
            error._tag === "CrewLaunchModelNotEligibleError" ||
            error._tag === "CrewLaunchSeatUnavailableError"
              ? error
              : // A blocked persona keeps the code every launch path gives it.
                error._tag === "AgentPersonaPickError" && error.constraint === "model-not-eligible"
                ? new CrewLaunchModelNotEligibleError({
                    seatName: seat.name,
                    detail: error.message,
                    blockCode: error.code,
                    escalationId: error.escalationId,
                  })
                : new CrewLaunchSeatUnavailableError({
                    seatName: seat.name,
                    agentId,
                    detail: error.message,
                    blockCode: "code" in error ? error.code : undefined,
                    escalationId: "escalationId" in error ? error.escalationId : undefined,
                  }),
          ),
        );
        // The person's edited text runs instead of the persona's, never beside it: the seat's
        // assignment points at a snapshot of the persona with that text.
        const assignment =
          seat.personaInstructions === undefined
            ? prepared
            : yield* agents.readSnapshot(prepared).pipe(
                Effect.flatMap((definition) =>
                  agents.snapshot({ ...definition, instructions: seat.personaInstructions! }),
                ),
                Effect.flatMap((definitionDigest) =>
                  definitionDigest === undefined
                    ? Effect.fail(
                        new AgentPersonaLibraryError({
                          message: "Persona snapshot storage is unavailable.",
                        }),
                      )
                    : Effect.succeed({ ...prepared, definitionDigest, instructionsEdited: true }),
                ),
                Effect.mapError(
                  (error) =>
                    new CrewLaunchSeatUnavailableError({
                      seatName: seat.name,
                      agentId,
                      detail: error.message,
                    }),
                ),
              );
        // Explicit runtime choices override the persona sandbox for both human-approved and
        // automatic launches; behavior instructions stay pinned to the original snapshot.
        const policy = translateAgentPersonaProviderPolicy(
          assignment.authorityPolicy,
          assignment.resolvedDriver,
        );
        const runtimeMode = seat.runtimeMode ?? policy.runtimeMode;
        if (
          assignment.resolvedDriver === "acpRegistry" &&
          (runtimeMode === "auto" || runtimeMode === "auto-accept-edits")
        )
          return yield* new CrewLaunchSeatUnavailableError({
            seatName: seat.name,
            agentId,
            detail:
              "This ACP harness cannot enforce the selected access mode. Choose Supervised or Full access.",
          });
        if (refusesJ5Tools(assignment.resolvedDriver, runtimeMode))
          return yield* new CrewLaunchSeatUnavailableError({
            seatName: seat.name,
            agentId,
            detail: `${J5_TOOLS_REFUSED} Choose Full access or Auto.`,
          });
        // A snapshot that cannot be read fails the seat here, before it launches.
        yield* agents.readSnapshot(assignment).pipe(
          Effect.mapError(
            (error) =>
              new CrewLaunchSeatUnavailableError({
                seatName: seat.name,
                agentId,
                detail: error.message,
              }),
          ),
        );
        const workspace = yield* resolveWorkspace(seat);
        const asksForApprovals = yield* seatAsksForApprovals(
          assignment.resolvedModelSelection.instanceId,
        );
        resolved.set(seat.name, {
          seat,
          assignment,
          modelSelection: assignment.resolvedModelSelection,
          workspace,
          runtime: {
            ...describeCrewSeatRuntime(
              seat.name,
              assignment.resolvedModelSelection,
              providers.find(
                (provider) => provider.instanceId === assignment.resolvedModelSelection.instanceId,
              )!,
              runtimeMode,
              assignment,
              asksForApprovals,
            ),
            workspace,
          },
          runtimeMode,
          agentDisplayName: assignment.displayName ?? agentId,
        });
      }
      return seats.map((seat) => resolved.get(seat.name)!);
    });
    // The pick check reads the same eligibility lists, providers and threads this launcher holds.
    const resolveSeatsFrom = (
      origin: CrewSeatOrigin,
      seats: ReadonlyArray<CrewLaunchSeat>,
      pick: CrewSeatPick,
      crew: CrewAuthors | null = null,
    ) =>
      resolveSeatsWithPick(origin, seats, pick, crew).pipe(
        Effect.provideService(CrewMemberModels, memberModels),
        Effect.provideService(ProviderRegistry, registry),
        Effect.provideService(ThreadManagementService, threadManagement),
        Effect.provideService(AgentPersonaEscalations, escalations),
      );
    const resolveSeats = (
      captain: CrewCaptain,
      seats: ReadonlyArray<CrewLaunchSeat>,
      pick: CrewSeatPick,
      crew: CrewAuthors | null = null,
    ) => resolveSeatsFrom(originOf(captain), seats, pick, crew);

    /** A seat let past its limit once spends that allowance as it launches. */
    const spendAllowances = (resolved: ReadonlyArray<ResolvedCrewLaunchSeat>) =>
      Effect.forEach(
        resolved.filter(
          ({ seat, assignment }) =>
            seat.allowOnce !== undefined && assignment?.pickSource?.kind === "allow-once",
        ),
        ({ seat }) =>
          escalations.use(seat.allowOnce!).pipe(
            Effect.mapError(
              (error) =>
                new CrewLaunchSeatUnavailableError({
                  seatName: seat.name,
                  agentId: seat.agentId ?? "custom seat",
                  detail: error.message,
                }),
            ),
          ),
        { discard: true },
      );

    const plan = (
      providerSessionId: string,
      requestKey: string,
      seats: ReadonlyArray<ResolvedCrewLaunchSeat>,
    ) =>
      seats.map((entry) => {
        const stableInput = {
          providerSessionId,
          requestKey: crewSeatRequestKey(requestKey, entry.seat.name),
        };
        const threadId = spawnThreadId(stableInput);
        return {
          ...entry,
          stableInput,
          threadId,
          participantId: participantIdForThread(threadId),
        };
      });
    type Planned = ReturnType<typeof plan>[number];

    const detailOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

    /** Create one seat's thread and commit its home and placement. */
    const startSeat = Effect.fn("j5.a2a.crewLaunch.startSeat")(function* (
      home: CrewSeatHome,
      member: Planned,
    ) {
      const seatName = member.seat.name;
      const create = yield* Effect.result(
        threadManagement.dispatch({
          type: "thread.create",
          createdBy: "agent",
          creationSource: "mcp",
          commandId: spawnCreateCommandId(member.stableInput, member.workspace.type),
          threadId: member.threadId,
          projectId: home.projectId,
          // The seat's name alone: the sidebar group and the Crew chip already say which Crew.
          title: spawnTitle(seatName),
          modelSelection: member.modelSelection,
          runtimeMode: member.runtimeMode,
          interactionMode: home.interactionMode,
          ...(member.assignment === null ? {} : { agentPersonaAssignment: member.assignment }),
          ...spawnThreadCheckout(member.workspace, home.checkout),
        }),
      );
      const child = yield* Effect.result(
        getThreadRecordsIfPresent(threadManagement, member.threadId, []),
      );
      if (Result.isFailure(child))
        return {
          seatName,
          kind: "not_started",
          detail: `reading the seat thread failed: ${detailOf(child.failure)}`,
        } satisfies CrewSeatLaunchOutcome;
      if (child.success === null)
        return {
          seatName,
          kind: "not_created",
          detail: Result.isFailure(create)
            ? detailOf(create.failure)
            : "the thread did not appear after it was created",
        } satisfies CrewSeatLaunchOutcome;
      const facts = yield* Effect.result(
        composition.recordFacts({
          homeCommandId: spawnHomeCommandId(member.stableInput),
          placementCommandId: spawnPlacementCommandId(member.stableInput),
          projectId: home.ledgerProjectId,
          threadId: member.threadId,
          provenance: {
            kind: "spawned-by",
            spawnedByParticipantId: home.captainParticipantId,
            source: "j5_spawn",
            ...(home.peerSpawner === undefined
              ? {}
              : { spawnedByEnvironmentId: home.peerSpawner.environmentId }),
          },
          // A Captain on another machine is recorded as a linked spawner is: the seat is a root here.
          ...(home.peerSpawner === undefined
            ? {}
            : {
                peerSpawner: {
                  environmentId: home.peerSpawner.environmentId,
                  projectId: home.peerSpawner.projectId,
                },
              }),
          createdAt: DateTime.formatIso(child.success.thread.createdAt),
        }),
      );
      if (Result.isFailure(facts))
        return {
          seatName,
          kind: "not_started",
          detail: `recording its home and placement failed: ${detailOf(facts.failure)}`,
        } satisfies CrewSeatLaunchOutcome;
      return { seatName, kind: "created" } satisfies CrewSeatLaunchOutcome;
    });

    /**
     * Create each seat's thread and commit its home and placement, carrying on past a seat that
     * fails. A failed create is checked against the store: only a thread that never came to exist
     * is `not_created`; one that exists without its home is `not_started`.
     */
    const spawnSeats = Effect.fn("j5.a2a.crewLaunch.spawnSeats")(function* (
      home: CrewSeatHome,
      planned: ReadonlyArray<Planned>,
    ) {
      const outcomes: Array<CrewSeatLaunchOutcome> = [];
      const created: Array<Planned> = [];
      for (const member of planned) {
        const seatName = member.seat.name;
        // Seats go through the same start guard as j5_spawn_agent (see `withSpawnStart`), so every
        // door that creates a spawn thread keeps its invariant. A Crew's launches are already
        // serialized, so its in-flight refusal is not expected here. Their first assignments arrive
        // separately.
        const started = yield* Effect.result(
          spawnWorkspace.withSpawnStart(
            {
              stableInput: member.stableInput,
              threadId: member.threadId,
            },
            startSeat(home, member),
          ),
        );
        if (Result.isFailure(started)) {
          outcomes.push({ seatName, kind: "not_started", detail: detailOf(started.failure) });
          continue;
        }
        outcomes.push(started.success);
        if (started.success.kind === "created") created.push(member);
      }
      return { outcomes, created };
    });

    const sql = yield* SqlClient.SqlClient;
    const encodeWorkspace = Schema.encodeEffect(Schema.fromJsonString(CrewSeatWorkspace));
    /** The roster a seat is first told, from the Crew's record and the seats launching now. */
    const rosterOf = (instance: AgentCrewInstance, planned: ReadonlyArray<Planned>) =>
      crewRosterOf(instance).map((entry) => {
        const launching = planned.find((member) => member.seat.name === entry.seat);
        return launching === undefined
          ? entry
          : { ...entry, agentDisplayName: launching.agentDisplayName };
      });

    /**
     * Tells each seat of the Crew on another machine its current roster, which it reads at its
     * next delivery there as a seat here does. Not retried: the seat's follower sends it again
     * when the host's copy is behind.
     */
    const tellHostRosters = Effect.fn("j5.a2a.crewLaunch.tellHostRosters")(function* (
      captain: CrewCaptain,
      instance: AgentCrewInstance,
      except: ReadonlyArray<string> = [],
    ) {
      const hosted = instance.members.filter(
        (member) => member.host !== undefined && !except.includes(member.seatName),
      );
      if (hosted.length === 0) return;
      if (Option.isNone(peerClient) || Option.isNone(environment)) return;
      const here = yield* environment.value.getEnvironmentId;
      yield* Effect.forEach(
        hosted,
        (member) =>
          sendSeatRoster({
            instance,
            member: { ...member, host: member.host! },
            here,
            captain: {
              threadId: captain.thread.id,
              title: captain.thread.title,
              limits: {
                runtimeMode: captain.thread.runtimeMode,
                interactionMode: captain.thread.interactionMode,
              },
            },
          }).pipe(
            Effect.provideService(PeerMcpClient.PeerMcpClient, peerClient.value),
            Effect.catchCause((cause) =>
              Effect.logWarning("J5 could not tell a Crew seat on another machine its roster", {
                crewInstanceId: instance.id,
                seat: member.seatName,
                cause,
              }),
            ),
          ),
        { discard: true },
      );
    });

    /** Store each seat's first turn, which its first assignment carries in front of it. */
    const briefSeats = Effect.fn("j5.a2a.crewLaunch.briefSeats")(function* (
      home: CrewSeatHome,
      crew: {
        readonly displayName: string;
        readonly instanceId: string;
        readonly roster: ReadonlyArray<CrewRosterEntry>;
      },
      planned: ReadonlyArray<Planned>,
      brief: string,
    ) {
      const { roster } = crew;
      for (const member of planned) {
        const text = spawnFirstTurnText({
          brief: withReviewIndependenceNote(brief, member.assignment),
          participantId: member.participantId,
          projectId: home.ledgerProjectId,
          projectTitle: home.projectTitle,
          spawnedByParticipantId: home.captainParticipantId,
          spawnerThreadId: home.captainThreadId,
          ...(home.peerSpawner === undefined ? {} : { spawnerServer: home.peerSpawner.serverName }),
          crew: {
            displayName: crew.displayName,
            instanceId: crew.instanceId,
            seatName: member.seat.name,
            seatInstructions: member.seat.instructions,
            captainParticipantId: home.captainParticipantId,
            roster,
          },
        });
        const workspaceJson = yield* encodeWorkspace(member.workspace);
        yield* sql`
          INSERT INTO j5_crew_seat_context (thread_id, first_turn_text, workspace, agent_display_name)
          VALUES (${member.threadId}, ${text}, ${workspaceJson}, ${member.agentDisplayName})
          ON CONFLICT (thread_id) DO NOTHING
        `;
      }
    });

    /**
     * Create the reserved seats with their approved context, then drop seats that were never created.
     * Every seat is attempted; the outcomes say what became of each.
     */
    const spawnAndBrief = Effect.fn("j5.a2a.crewLaunch.spawnAndBrief")(function* (
      captain: CrewCaptain,
      instance: AgentCrewInstance,
      planned: ReadonlyArray<Planned>,
      brief: string,
      addition: boolean,
      /** False when nothing was reserved, so there is no row to drop for a seat never created. */
      reserved = true,
    ) {
      const local = planned.filter((member) => member.seat.host === undefined);
      const roster = rosterOf(instance, planned);
      yield* briefSeats(
        homeOf(captain),
        {
          displayName: instance.displayName,
          instanceId: instance.id,
          roster,
        },
        local,
        brief,
      ).pipe(
        Effect.mapError(
          (cause) =>
            new CrewLaunchOperationError({
              phase: "prepare seat context",
              seatName: null,
              createdSeats: [],
              cause,
            }),
        ),
      );
      const spawned = yield* spawnSeats(homeOf(captain), local);
      for (const member of planned)
        if (member.seat.host !== undefined)
          spawned.outcomes.push(yield* launchRemoteSeat(captain, instance, member, brief, roster));
      const notCreated = spawned.outcomes.flatMap((outcome) =>
        outcome.kind === "not_created" ? [outcome.seatName] : [],
      );
      // A row the store refused to delete is dropped by the launch report, which removes every
      // row this proposal minted whose thread does not exist before it measures the seats.
      if (reserved && notCreated.length > 0)
        yield* crews.removeMembers(instance.id, notCreated).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("J5 crew launch could not drop seats that were never created", {
              crewInstanceId: instance.id,
              seats: notCreated,
              cause,
            }),
          ),
        );
      const seats = spawned.outcomes;
      const outcomes = (kind: CrewSeatLaunchOutcome["kind"]) =>
        seats.filter((seat) => seat.kind === kind).length;
      yield* recordAnalytics("j5.crew.launched", {
        addition,
        seats: planned.length,
        personaSeats: planned.filter((member) => member.seat.agentId !== null).length,
        worktreeSeats: planned.filter((member) => member.workspace.type === "worktree").length,
        fullAccessSeats: planned.filter((member) => member.runtimeMode === "full-access").length,
        models: new Set(planned.map((member) => member.modelSelection.model)).size,
        hasPlaybook: false,
        created: outcomes("created"),
        notCreated: outcomes("not_created"),
        notStarted: outcomes("not_started"),
      });
      return {
        instance: (yield* crews.read(instance.id).pipe(Effect.orElseSucceed(() => null))) ?? {
          ...instance,
          members: instance.members.filter((member) => !notCreated.includes(member.seatName)),
        },
        seats,
      } satisfies CrewLaunchResult;
    });

    const launch: CrewLaunchServiceShape["launch"] = Effect.fn("j5.a2a.crewLaunch.launch")(
      function* (input) {
        const resolved =
          input.resolvedSeats ?? (yield* resolveSeats(input.captain, input.seats, input.pick));
        yield* spendAllowances(resolved);
        const planned = plan(input.providerSessionId, input.requestKey, resolved);
        const recordError = (phase: string) => (cause: unknown) =>
          new CrewLaunchOperationError({ phase, seatName: null, createdSeats: [], cause });
        const crewInstanceId = spawnCrewInstanceId({
          providerSessionId: input.providerSessionId,
          requestKey: input.requestKey,
        });
        // An approval whose link or resolution failed recorded the Crew and spawned nothing. If
        // the person renamed seats before approving again, the earlier names are still on the
        // record with no thread behind them; drop them so the record holds only this roster.
        const earlier = yield* crews
          .read(crewInstanceId)
          .pipe(Effect.mapError(recordError("reading the earlier record")));
        const stale = (earlier?.members ?? []).filter(
          (member) =>
            !planned.some(
              ({ seat }) =>
                seat.name === member.seatName &&
                seat.host?.environmentId === member.host?.environmentId &&
                seat.host?.projectId === member.host?.projectId,
            ),
        );
        if (stale.length > 0)
          yield* crews
            .removeMembers(
              crewInstanceId,
              stale.map((member) => member.seatName),
            )
            .pipe(Effect.mapError(recordError("releasing renamed seats")));
        // Record the unit before any seat exists: every planned seat is named under its
        // deterministic ids, and a member's own crew request is refused from its first turn.
        const instance = yield* crews
          .record({
            id: crewInstanceId,
            projectId: input.captain.projectId,
            captainParticipantId: input.captain.participantId,
            captainThreadId: input.captain.thread.id,
            displayName: input.displayName,
            brief: input.brief,
            createdAt: DateTime.formatIso(yield* DateTime.now),
            members: planned.map((member) => ({
              seatName: member.seat.name,
              agentId: member.seat.agentId,
              participantId: member.participantId,
              threadId: member.threadId,
              reason: member.seat.reason,
              host: member.seat.host,
              agentDisplayName: member.agentDisplayName,
            })),
          })
          .pipe(Effect.mapError(recordError("recording the crew")));
        if (input.onRecorded !== undefined) yield* input.onRecorded(instance);
        const result = yield* spawnAndBrief(input.captain, instance, planned, input.brief, false);
        if (result.seats.some((seat) => seat.kind === "not_created"))
          yield* tellHostRosters(input.captain, result.instance);
        return result;
      },
      (launch, input) =>
        // One unit step from the record through creation, so a unit archive waits for every
        // seat to exist before it reads the roster.
        crews.serialize(
          spawnCrewInstanceId({
            providerSessionId: input.providerSessionId,
            requestKey: input.requestKey,
          }),
          launch,
        ),
    );

    /**
     * Launch one seat in place of a live one, holding the Crew's lock like any addition. Checked
     * again here under the lock; the swap is one store write after the seat's thread exists. Until
     * then it is no member, and a seat that is no member takes no message, so nothing reaches it.
     */
    const replaceSeat = Effect.fn("j5.a2a.crewLaunch.replaceSeat")(function* (
      input: CrewAddSeatsInput,
      replacement: CrewSeatReplacement,
      planned: ReadonlyArray<Planned>,
    ) {
      const failed = (phase: string) => (cause: unknown) =>
        new CrewLaunchOperationError({ phase, seatName: null, createdSeats: [], cause });
      const requested = planned[0];
      if (requested === undefined || planned.length !== 1)
        return yield* failed("replacing a seat")("a replacement launches exactly one seat");
      const current = yield* crews
        .read(input.instance.id)
        .pipe(Effect.mapError(failed("reading the crew")));
      if (current === null)
        return yield* failed("replacing a seat")(`crew ${input.instance.id} no longer exists`);
      // Refusals, as the request's own checks would have refused it: nothing has spawned yet.
      const refused = (detail: string) =>
        new CrewLaunchSeatUnavailableError({
          seatName: requested.seat.name,
          agentId: requested.seat.agentId ?? "custom seat",
          detail,
        });
      const problem = replacementProblem(current, replacement.seatName, requested.seat.name);
      if (problem !== null) return yield* refused(problem);
      const old = current.members.find(({ seatName }) => seatName === replacement.seatName)!;
      const member = requested;
      const newMember = {
        seatName: member.seat.name,
        agentId: member.seat.agentId,
        participantId: member.participantId,
        threadId: member.threadId,
        reason: member.seat.reason,
        host: member.seat.host,
        agentDisplayName: member.agentDisplayName,
      };
      const model = old.host
        ? crewSeatHostView({ ...old, host: old.host }, null).shell?.modelSelection.model
        : (yield* getThreadRecordsIfPresent(threadManagement, old.threadId, []).pipe(
            Effect.orElseSucceed(() => null),
          ))?.thread.modelSelection.model;
      const oldEnvironment =
        old.host?.environmentId ??
        (Option.isSome(environment) ? yield* environment.value.getEnvironmentId : undefined);
      if (input.onReserved !== undefined) yield* input.onReserved(current);
      // The brief's roster reads as it will once the swap lands.
      const briefed = {
        ...current,
        members: current.members.map((seat) =>
          seat.seatName === old.seatName
            ? { ...newMember, addedVersion: current.version + 1 }
            : seat,
        ),
      };
      const launched = yield* spawnAndBrief(
        input.captain,
        briefed,
        [member],
        `${input.brief ?? current.brief}\n\n${crewReplacementLine({
          seatName: old.seatName,
          model: model ?? null,
          environmentId:
            old.host?.environmentId === member.seat.host?.environmentId
              ? undefined
              : oldEnvironment,
          threadId: old.threadId,
        })}`,
        true,
        false,
      );
      if (launched.seats.some((seat) => seat.kind !== "created")) {
        // A thread that exists without its home is no member and takes no message; it is archived
        // so nothing is left beside the seat it failed to replace.
        if (
          member.seat.host === undefined &&
          launched.seats.some((seat) => seat.kind === "not_started")
        )
          yield* threadManagement
            .dispatch({
              type: "thread.archive",
              commandId: lifecycleCommandId({
                ...member.stableInput,
                operation: "replacement-not-started",
              }),
              threadId: member.threadId,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  "J5 crew replacement could not archive a seat that didn't start",
                  {
                    crewInstanceId: current.id,
                    threadId: member.threadId,
                    cause,
                  },
                ),
              ),
            );
        return { instance: current, seats: launched.seats } satisfies CrewLaunchResult;
      }
      const swapped = yield* crews
        .replaceMember(current.id, {
          seatName: old.seatName,
          participantId: old.participantId,
          member: newMember,
          replacedAt: DateTime.formatIso(yield* DateTime.now),
        })
        .pipe(Effect.mapError(failed("swapping in the replacement")));
      if (swapped.status !== "replaced")
        return yield* failed("swapping in the replacement")(
          swapped.status === "missing" ? `crew ${current.id} no longer exists` : swapped.detail,
        );
      return { instance: swapped.instance, seats: launched.seats } satisfies CrewLaunchResult;
    });

    // One unit step from the reservation through the briefs, like a launch.
    const addSeats: CrewLaunchServiceShape["addSeats"] = Effect.fn("j5.a2a.crewLaunch.addSeats")(
      function* (input) {
        const resolved =
          input.resolvedSeats ??
          (yield* resolveSeats(input.captain, input.seats, input.pick, input.instance));
        yield* spendAllowances(resolved);
        const planned = plan(input.providerSessionId, input.requestKey, resolved);
        if (input.replacement !== undefined) {
          const replaced = yield* replaceSeat(input, input.replacement, planned);
          yield* tellHostRosters(input.captain, replaced.instance);
          return replaced;
        }
        const reserved = yield* reserveSeats(
          input,
          planned.map((member) => ({
            seatName: member.seat.name,
            agentId: member.seat.agentId,
            participantId: member.participantId,
            threadId: member.threadId,
            reason: member.seat.reason,
            host: member.seat.host,
            agentDisplayName: member.agentDisplayName,
          })),
        );
        const launched = yield* spawnAndBrief(
          input.captain,
          reserved,
          planned,
          input.brief ?? reserved.brief,
          true,
        );
        yield* tellHostRosters(
          input.captain,
          launched.instance,
          launched.seats.map((seat) => seat.seatName),
        );
        return launched;
      },
      (addition, input) => crews.serialize(input.instance.id, addition),
    );

    /**
     * Reserve added seats before anything spawns: the store decides the cap and the version in one
     * transaction, so two approvals landing together cannot both pass. Then `onReserved`, whose
     * failure releases the rows so the same request can be approved again.
     */
    const reserveSeats = Effect.fn("j5.a2a.crewLaunch.reserveSeats")(function* (
      input: CrewAddSeatsInput,
      members: ReadonlyArray<NewAgentCrewMember>,
    ) {
      const reservation = yield* crews
        .addMembers(input.instance.id, members, { maxSeats: CREW_SEAT_CAP })
        .pipe(
          Effect.mapError(
            (cause) =>
              new CrewLaunchOperationError({
                phase: "reserving the added seats",
                seatName: null,
                createdSeats: [],
                cause,
              }),
          ),
        );
      if (reservation.status === "missing" || reservation.instance === null)
        return yield* new CrewLaunchOperationError({
          phase: "reserving the added seats",
          seatName: null,
          createdSeats: [],
          cause: `crew ${input.instance.id} no longer exists`,
        });
      if (reservation.status === "archived")
        return yield* new CrewLaunchOperationError({
          phase: "reserving the added seats",
          seatName: null,
          createdSeats: [],
          cause: `crew ${input.instance.id} is retired`,
        });
      if (reservation.status === "conflict")
        return yield* new CrewLaunchSeatConflictError({
          crewInstanceId: input.instance.id,
          seatNames: reservation.conflicts,
        });
      if (reservation.status === "cap-exceeded")
        return yield* new CrewLaunchCapError({
          crewInstanceId: input.instance.id,
          held: reservation.instance.members.length,
          adding: members.length,
          cap: CREW_SEAT_CAP,
        });
      const reserved = reservation.instance;
      if (input.onReserved !== undefined)
        yield* input.onReserved(reserved).pipe(
          Effect.tapError(() =>
            crews
              .removeMembers(
                reserved.id,
                members.map((member) => member.seatName),
              )
              .pipe(Effect.ignore),
          ),
        );
      return reserved;
    });

    const previewRemoteSeat = Effect.fn("j5.a2a.crewLaunch.previewRemoteSeat")(function* (
      captain: CrewCaptain,
      seat: CrewLaunchSeat,
      pick: CrewSeatPick,
      review: ReviewAuthorsRequest | undefined,
    ): Effect.fn.Return<ResolvedCrewLaunchSeat, CrewLaunchError> {
      const host = seat.host!;
      // Each refusal names its own next step; only a persona's own refusal (`blockCode`) keeps the
      // persona one.
      const refuse = (
        detail: string,
        next: { readonly nextStep: string } | { readonly blockCode: AgentPersonaBlockCode },
      ) =>
        new CrewLaunchSeatUnavailableError({
          seatName: seat.name,
          agentId: seat.agentId ?? "custom seat",
          detail,
          ...next,
        });
      const retry = { nextStep: "Retry j5_request_crew_member." };
      if (
        Option.isNone(peerClient) ||
        Option.isNone(links) ||
        Option.isNone(peers) ||
        Option.isNone(environment)
      )
        return yield* refuse("This server can't reach linked machines.", {
          nextStep: "Seat the member on this machine.",
        });
      const linked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(PeerMcpClient.PeerMcpClient, peerClient.value),
          Effect.provideService(PeerLinks.PeerLinks, links.value),
          Effect.provideService(PeerRegistryService, peers.value),
        );
      const label = yield* linked(crewSeatLink(host.environmentId)).pipe(
        Effect.mapError((error) =>
          refuse(error.detail, { nextStep: error.next ?? retry.nextStep }),
        ),
      );
      const { personaAllowOnce } = yield* peers.value
        .capabilities(host.environmentId)
        .pipe(
          Effect.mapError((error) =>
            refuse(`What "${label}" can do cannot be read now: ${error.message}`, retry),
          ),
        );
      if (seat.allowOnce !== undefined && personaAllowOnce !== true)
        return yield* refuse(allowOnceTooOldThere(label), {
          nextStep: "Retry without allow_once.",
        });
      const escalationId =
        pick === "agent" && personaAllowOnce === true ? newEscalationId() : undefined;
      if (seat.workspace.type === "shared")
        return yield* refuse(`workspace {"type":"shared"} is your own checkout, on this machine.`, {
          nextStep: `Retry with a new worktree in the project on "${label}", or one of its worktrees.`,
        });
      // The persona goes from this library; one it lacks or has turned off is refused here.
      const definition =
        seat.agentId === null
          ? undefined
          : yield* personaToSend({
              personaId: seat.agentId,
              ...(pick === "agent" ? { escalateFor: captain.participantId } : {}),
            }).pipe(
              Effect.provideService(AgentPersonaEscalations, escalations),
              Effect.mapError((error) =>
                refuse(error.message, error.code === undefined ? retry : { blockCode: error.code }),
              ),
            );
      const access = yield* resolveCallerAccess({ thread: captain.thread }).pipe(
        Effect.mapError((error) => refuse(error.message, retry)),
      );
      // A reviewer's authors are this Crew's seats here; their models go in their place.
      const authors =
        review !== undefined
          ? yield* resolveReviewAuthors(review).pipe(
              Effect.provideService(ThreadManagementService, threadManagement),
              Effect.mapError((error) => refuse(error.message, retry)),
            )
          : { models: [], partlyUnknown: false };
      const here = yield* environment.value.getEnvironmentId;
      const request = {
        captain: {
          participant_id: captain.participantId,
          thread_id: captain.thread.id,
          project_id: captain.projectId,
          interaction_mode: captain.thread.interactionMode,
          model_selection: captain.thread.modelSelection,
        },
        seat: {
          name: seat.name,
          ...(seat.agentId === null ? {} : { persona: seat.agentId }),
          ...(definition === undefined ? {} : { persona_definition: definition }),
          reason: seat.reason,
          ...(seat.personaInstructions === undefined
            ? {}
            : { persona_instructions: seat.personaInstructions }),
          ...(seat.instructions === undefined ? {} : { instructions: seat.instructions }),
          ...(seat.modelSelection === undefined ? {} : { model_selection: seat.modelSelection }),
          ...(seat.runtimeMode === undefined ? {} : { runtime_mode: seat.runtimeMode }),
          ...(seat.reviews === undefined ? {} : { reviews: seat.reviews }),
          workspace: seat.workspace,
          ...(seat.allowOnce === undefined ? {} : { allow_once: seat.allowOnce }),
        },
        ...(escalationId === undefined ? {} : { escalation_id: escalationId }),
        project_id: host.projectId,
        pick_source: pick,
        caller_access: {
          runtime_mode: access.runtimeMode,
          ...(access.sandbox === undefined ? {} : { sandbox: access.sandbox }),
        },
        review_author_models: authors.models,
        ...(authors.partlyUnknown ? { review_authors_partly_unknown: true } : {}),
      } satisfies CrewSeatPreviewRequest;
      const launched = yield* linked(
        callCrewSeat({
          environmentId: host.environmentId,
          action: "preview",
          request,
          sender: {
            environmentId: here,
            threadId: captain.thread.id,
            title: captain.thread.title,
          },
          // An agent's pick runs there within these; a person's, which they approved, within the link's level.
          limits: {
            runtimeMode: pick === "person" ? captain.thread.runtimeMode : access.runtimeMode,
            interactionMode: captain.thread.interactionMode,
          },
          success: CrewSeatPreviewResult,
        }),
      ).pipe(Effect.result);
      if (Result.isFailure(launched)) {
        if (launched.failure.refused && seat.agentId !== null && escalationId !== undefined)
          yield* escalations
            .noteElsewhere({
              escalationId,
              callerParticipantId: captain.participantId,
              personaId: seat.agentId,
              hostEnvironmentId: host.environmentId,
              refusal: launched.failure.detail,
            })
            .pipe(
              Effect.mapError((error) =>
                refuse(
                  `On "${label}": ${launched.failure.detail} It could not be noted here, so it can't be asked about: ${error.message}`,
                  retry,
                ),
              ),
            );
        return yield* refuse(`On "${label}": ${launched.failure.detail}`, {
          nextStep: `Retry j5_request_crew_member once that is resolved on "${label}", or seat the member on this machine.`,
        });
      }
      const { runtime, token, project } = launched.success;
      const workspace = runtime.workspace;
      if (
        !workspace ||
        workspace.type === "shared" ||
        (workspace.type === "worktree" && !workspace.baseCommit) ||
        (workspace.type === "existing_worktree" && !workspace.branch)
      )
        return yield* refuse(`"${label}" returned an incomplete workspace.`, retry);
      return {
        seat,
        assignment: null,
        agentDisplayName: definition?.displayName ?? "custom",
        workspace:
          workspace.type === "worktree"
            ? { ...workspace, startFromOrigin: workspace.startFromOrigin ?? false }
            : { ...workspace, branch: workspace.branch! },
        modelSelection: runtime.modelSelection,
        runtimeMode: runtime.runtimeMode,
        runtime: { ...runtime, host: { ...host, machine: label, project } },
        remote: { request, token },
      };
    });

    const launchRemoteSeat = Effect.fn("j5.a2a.crewLaunch.launchRemoteSeat")(function* (
      captain: CrewCaptain,
      instance: AgentCrewInstance,
      member: Planned,
      brief: string,
      roster: ReadonlyArray<CrewRosterEntry>,
    ): Effect.fn.Return<CrewSeatLaunchOutcome> {
      const { seat, threadId, participantId } = member;
      const host = seat.host!;
      const label = member.runtime.host!.machine;
      const remote = member.remote!;
      if (Option.isNone(peerClient) || Option.isNone(environment))
        return {
          seatName: seat.name,
          kind: "not_created",
          detail: "This server can't reach linked machines.",
        };
      const here = yield* environment.value.getEnvironmentId;
      const request = {
        ...remote.request,
        preview_token: remote.token,
        thread_id: threadId,
        routes: crewSeatRoutes({
          instance,
          here,
          hostEnvironmentId: host.environmentId,
          seatParticipantId: participantId,
        }),
        crew: { instance_id: instance.id, display_name: instance.displayName, brief },
        roster,
      } satisfies CrewSeatLaunchRequest;
      const launched = yield* callCrewSeat({
        environmentId: host.environmentId,
        action: "launch",
        request,
        sender: { environmentId: here, threadId: captain.thread.id, title: captain.thread.title },
        limits: {
          runtimeMode:
            request.pick_source === "person"
              ? captain.thread.runtimeMode
              : request.caller_access.runtime_mode,
          interactionMode: captain.thread.interactionMode,
        },
        success: CrewSeatLaunchResult,
      }).pipe(Effect.provideService(PeerMcpClient.PeerMcpClient, peerClient.value), Effect.result);
      if (Result.isFailure(launched) && launched.failure.refused)
        return {
          seatName: seat.name,
          kind: "not_created",
          detail: `On "${label}": ${launched.failure.detail}`,
        };
      const outcome: CrewSeatLaunchOutcome = Result.isFailure(launched)
        ? {
            seatName: seat.name,
            kind: "not_started",
            detail: `"${label}" gave no answer to act on, so seat thread ${threadId} may or may not exist there: ${launched.failure.detail}`,
          }
        : launched.success.kind === "created"
          ? { seatName: seat.name, kind: "created" }
          : {
              seatName: seat.name,
              kind: launched.success.kind,
              detail: `On "${label}": ${launched.success.detail ?? "no reason was given"}`,
            };
      if (outcome.kind !== "not_created") {
        const route = yield* recordPeerRoute(sql, {
          participantId,
          environmentId: host.environmentId,
          projectId: LedgerProjectId.make(host.projectId),
          recordedAt: DateTime.formatIso(yield* DateTime.now),
        }).pipe(Effect.result);
        if (Result.isFailure(route))
          return {
            seatName: seat.name,
            kind: "not_started",
            detail: `Could not record a route to "${label}": ${route.failure.message}`,
          };
      }
      return outcome;
    });

    const resolveHostSeat = Effect.fn("j5.a2a.crewLaunch.resolveHostSeat")(function* (
      input: CrewHostPreviewInput,
    ) {
      if (input.seat.workspace.type === "shared")
        return yield* new CrewLaunchSeatUnavailableError({
          seatName: input.seat.name,
          agentId: input.seat.agentId ?? "custom seat",
          detail: "Choose a worktree on the seat's machine.",
        });
      const [resolved] = yield* resolveSeatsFrom(
        {
          projectId: input.project.id,
          modelSelection: input.captain.modelSelection,
          caller: { access: input.captainServer.access },
          // Recorded here for its Captain to ask about there, unless its server can't.
          escalateFor: input.escalationId === undefined ? undefined : input.captain.participantId,
          elsewhereEscalationId: input.escalationId,
          // A grant never lifts a seat above its Captain's mode, already within the link's level.
          ceiling:
            input.pick === "person"
              ? input.captainServer.linkLevel
              : input.captainServer.access.runtimeMode,
          definitions: new Map(
            input.definition === undefined ? [] : [[input.definition.id, input.definition]],
          ),
          reviewAuthorModels: input.reviewAuthorModels,
          reviewAuthorsPartlyUnknown: input.reviewAuthorsPartlyUnknown,
        },
        [input.seat],
        input.pick,
      );
      // An agent's pick never runs above its Captain's mode now, a grant recorded earlier included.
      if (
        input.pick === "agent" &&
        runtimeModeRank(resolved!.runtimeMode) >
          runtimeModeRank(input.captainServer.access.runtimeMode)
      )
        return yield* new CrewLaunchSeatUnavailableError({
          seatName: input.seat.name,
          agentId: input.seat.agentId ?? "custom seat",
          detail: `It would run with ${RUNTIME_MODE_LABEL[resolved!.runtimeMode]}, broader than its Captain's own mode (${RUNTIME_MODE_LABEL[input.captainServer.access.runtimeMode]}). Pick a persona within that mode, or ask the person to raise the Captain's mode.`,
        });
      // A person's pick runs as configured, as the person approved each seat's access on the card,
      // but never above the link's own level (AC37).
      if (runtimeModeRank(resolved!.runtimeMode) > runtimeModeRank(input.captainServer.linkLevel))
        return yield* new CrewLaunchSeatUnavailableError({
          seatName: input.seat.name,
          agentId: input.seat.agentId ?? "custom seat",
          detail: `It would run with ${resolved!.runtimeMode}, broader than the link from the Captain's machine allows here (${input.captainServer.linkLevel}). Set the seat's access within that level, or link the machines again with broader access.`,
        });
      return resolved!;
    });

    const previewHostSeat = Effect.fn("j5.a2a.crewLaunch.previewHostSeat")(function* (
      input: CrewHostPreviewInput,
    ) {
      const resolved = yield* resolveHostSeat(input);
      return {
        runtime: resolved.runtime,
        token: hostSeatToken(input.project, resolved),
        project: input.project.title,
      };
    });

    const launchHostSeat: CrewLaunchServiceShape["launchHostSeat"] = Effect.fn(
      "j5.a2a.crewLaunch.launchHostSeat",
    )(function* (input) {
      const failed = (phase: string) => (cause: unknown) =>
        new CrewLaunchOperationError({ phase, seatName: input.seat.name, createdSeats: [], cause });
      // The id is the Captain's server's to mint, but never one a thread here already holds
      // unless it is this seat, launched before.
      const existing = yield* getThreadRecordsIfPresent(threadManagement, input.threadId, []).pipe(
        Effect.mapError(failed("reading the seat's thread")),
      );
      const recordedBefore = yield* crews
        .readHostSeat(input.threadId)
        .pipe(Effect.mapError(failed("reading the seat record")));
      if (existing !== null && recordedBefore === null)
        return yield* new CrewLaunchSeatUnavailableError({
          seatName: input.seat.name,
          agentId: input.seat.agentId ?? "custom seat",
          detail: `Thread ${input.threadId} already exists here and is not this seat.`,
        });
      // Another Crew's seat, or one another server's Captain holds, is refused before anything
      // resolves or escalates.
      if (
        recordedBefore !== null &&
        (recordedBefore.crewInstanceId !== input.crew.instanceId ||
          recordedBefore.seatName !== input.seat.name ||
          recordedBefore.captainEnvironmentId !== input.captainServer.environmentId)
      )
        return yield* new CrewLaunchSeatUnavailableError({
          seatName: input.seat.name,
          agentId: input.seat.agentId ?? "custom seat",
          detail: `Thread ${input.threadId} is already recorded here as another Crew's seat.`,
        });
      const resolved = yield* resolveHostSeat(input);
      if (
        input.previewToken !== undefined &&
        input.previewToken !== hostSeatToken(input.project, resolved)
      )
        return yield* new CrewLaunchSeatUnavailableError({
          seatName: input.seat.name,
          agentId: input.seat.agentId ?? "custom seat",
          detail:
            "The seat's settings or workspace changed after preview. Review the roster again.",
        });
      const stableInput = {
        providerSessionId: `crew-seat:${input.captainServer.environmentId}`,
        requestKey: input.threadId,
      };
      const member = {
        ...resolved!,
        stableInput,
        threadId: input.threadId,
        participantId: participantIdForThread(input.threadId),
      };
      const ledgerProjectId = LedgerProjectId.make(input.project.id);
      const home: CrewSeatHome = {
        ledgerProjectId,
        projectTitle: input.project.title,
        projectId: input.project.id,
        interactionMode: input.captain.interactionMode,
        checkout: { branch: null, worktreePath: null },
        captainParticipantId: input.captain.participantId,
        captainThreadId: input.captain.threadId,
        peerSpawner: {
          environmentId: input.captainServer.environmentId,
          projectId: input.captain.ledgerProjectId,
          serverName: input.captainServer.name,
        },
      };
      yield* spendAllowances([member]);
      // Recorded before the thread exists, as a Crew is recorded before its seats: the seat rules
      // apply from its first turn.
      const recorded = yield* crews
        .recordHostSeat({
          threadId: input.threadId,
          participantId: member.participantId,
          crewInstanceId: input.crew.instanceId,
          crewDisplayName: input.crew.displayName,
          seatName: input.seat.name,
          captainEnvironmentId: input.captainServer.environmentId,
          captainParticipantId: input.captain.participantId,
          captainThreadId: input.captain.threadId,
          roster: input.roster,
          createdAt: DateTime.formatIso(yield* DateTime.now),
        })
        .pipe(Effect.mapError(failed("recording the seat")));
      if (recorded === "conflict")
        return yield* new CrewLaunchSeatUnavailableError({
          seatName: input.seat.name,
          agentId: input.seat.agentId ?? "custom seat",
          detail: `Thread ${input.threadId} is already recorded here as another Crew's seat.`,
        });
      yield* briefSeats(
        home,
        {
          displayName: input.crew.displayName,
          instanceId: input.crew.instanceId,
          roster: input.roster,
        },
        [member],
        input.crew.brief,
      ).pipe(Effect.mapError(failed("prepare seat context")));
      const { outcomes } = yield* spawnSeats(home, [member]);
      return { outcome: outcomes[0]!, agentDisplayName: member.agentDisplayName };
    });

    // Only the card's select lists; every seat's workspace is bound from a fresh read above, at
    // preview and again at approval, where the token refuses a launch that no longer matches.
    const workspaceOptions: CrewLaunchServiceShape["workspaceOptions"] = (captain) =>
      spawnWorkspace.workspaceOptions({
        projectId: captain.thread.projectId,
        worktreePath: captain.thread.worktreePath,
      });

    return CrewLaunchService.of({
      launch,
      addSeats,
      launchHostSeat,
      previewHostSeat,
      resolveSeats,
      pinWorkspaces,
      workspaceOptions,
    });
  }),
);

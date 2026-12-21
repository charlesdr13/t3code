import {
  CommandId,
  EnvironmentId,
  ModelSelection,
  OrchestrationV2ProviderFailure,
  OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInteractionMode,
  RunId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { CrewProposalSeatRuntime } from "@t3tools/contracts/j5";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  type AgentCrewInstance,
  type AgentCrewMember,
  CrewRosterEntry,
  crewRosterOf,
  type CrewSeatHost,
} from "./AgentCrewInstanceService.ts";
import { ArchiveAgentConsequenceFacts } from "./ArchiveAgentService.ts";
import { LedgerProjectId, ParticipantId } from "./contracts.ts";
import { PeerRegistryService } from "./PeerRegistryService.ts";
import { SpawnWorkspaceChoice } from "./spawnWorkspace.ts";

/**
 * The one J5 peer tool a Captain's server calls on the machine a seat lives on. Each action runs
 * there the same Crew code a seat here gets; its request rides opaque so every agent's copy of
 * the tool list stays small, and is decoded per action.
 */
export const CREW_SEAT_TOOL = "j5_crew_seat";

// The server builds the Crew services with these. A socket invoking them has no peer client.
export const crewSeatPeerServices = Effect.gen(function* () {
  return {
    peerClient: yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient),
    links: yield* Effect.serviceOption(PeerLinks.PeerLinks),
    peers: yield* Effect.serviceOption(PeerRegistryService),
    environment: yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment),
  };
});

export const CrewSeatAction = Schema.Literals([
  "launch",
  "preview",
  "options",
  "pin",
  "roster",
  "watch",
  "stop",
  "facts",
  "authors",
  "archive",
  "settle",
  "restore",
]);
export type CrewSeatAction = typeof CrewSeatAction.Type;

/**
 * Where a crewmate lives, so a seat on the other machine can message it as a seat here can: on
 * the Captain's server, or on a third machine that holds it.
 */
const CrewSeatRoute = Schema.Struct({
  participant_id: ParticipantId,
  environment_id: EnvironmentId,
  project_id: LedgerProjectId,
});
export type CrewSeatRoute = typeof CrewSeatRoute.Type;

export const CrewSeatPinRequest = Schema.Struct({
  project_id: ProjectId,
  workspace: SpawnWorkspaceChoice,
});
export const CrewSeatPinResult = Schema.Struct({
  baseCommit: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/)),
});

/** A seat for the other machine to create in a project of its own, with its Crew's facts. */
export const CrewSeatPreviewRequest = Schema.Struct({
  captain: Schema.Struct({
    participant_id: ParticipantId,
    thread_id: ThreadId,
    project_id: LedgerProjectId,
    interaction_mode: ProviderInteractionMode,
    model_selection: ModelSelection,
  }),

  seat: Schema.Struct({
    name: Schema.String,
    persona: Schema.optional(Schema.String),
    /** Decoded where it is picked, as every persona sent between machines is. */
    persona_definition: Schema.optional(Schema.Unknown),
    reason: Schema.NullOr(Schema.String),
    instructions: Schema.optional(Schema.String),
    persona_instructions: Schema.optional(Schema.String),
    model_selection: Schema.optional(ModelSelection),
    runtime_mode: Schema.optional(RuntimeMode),
    reviews: Schema.optional(Schema.Array(Schema.String)),
    workspace: SpawnWorkspaceChoice,
    allow_once: Schema.optional(Schema.String),
  }),
  /** The id the Captain's server chose for a refusal here, so its Captain can ask about it. */
  escalation_id: Schema.optional(Schema.String),
  project_id: ProjectId,
  pick_source: Schema.Literals(["person", "agent"]),
  caller_access: Schema.Struct({
    runtime_mode: RuntimeMode,
    sandbox: Schema.optional(Schema.Literals(["readOnly", "workspaceWrite"])),
  }),
  review_author_models: Schema.Array(Schema.String),
  review_authors_partly_unknown: Schema.optional(Schema.Boolean),
});
export type CrewSeatPreviewRequest = typeof CrewSeatPreviewRequest.Type;

export const CrewSeatPreviewResult = Schema.Struct({
  runtime: CrewProposalSeatRuntime,
  token: Schema.String,
  project: Schema.String,
});
export type CrewSeatPreviewResult = typeof CrewSeatPreviewResult.Type;

export const CrewSeatLaunchRequest = Schema.Struct({
  ...CrewSeatPreviewRequest.fields,
  preview_token: Schema.optional(Schema.String),
  roster: Schema.Array(CrewRosterEntry),
  routes: Schema.Array(CrewSeatRoute),
  crew: Schema.Struct({
    instance_id: Schema.String,
    display_name: Schema.String,
    brief: Schema.String,
  }),
  /** Minted by the Captain's server, which reserved its member row under it. */
  thread_id: ThreadId,
});
export type CrewSeatLaunchRequest = typeof CrewSeatLaunchRequest.Type;

export const CrewSeatLaunchResult = Schema.Struct({
  kind: Schema.Literals(["created", "not_created", "not_started"]),
  detail: Schema.optional(Schema.String),
  agent_display_name: Schema.String,
});
export type CrewSeatLaunchResult = typeof CrewSeatLaunchResult.Type;

/** The roster a seat there is told at its next delivery, replacing the one it holds. */
export const CrewSeatRosterRequest = Schema.Struct({
  thread_id: ThreadId,
  crew_instance_id: Schema.String,
  roster: Schema.Array(CrewRosterEntry),
  routes: Schema.Array(CrewSeatRoute),
});

/**
 * The crewmates a seat on `hostEnvironmentId` reaches through another server: every member but
 * itself and those beside it there, the Captain included.
 */
export const crewSeatRoutes = (input: {
  readonly instance: AgentCrewInstance;
  readonly here: EnvironmentId;
  readonly hostEnvironmentId: EnvironmentId;
  readonly seatParticipantId: ParticipantId;
}): ReadonlyArray<CrewSeatRoute> =>
  [
    {
      participantId: input.instance.captainParticipantId,
      environmentId: input.here,
      projectId: input.instance.projectId,
    },
    ...input.instance.members.map((member) => ({
      participantId: member.participantId,
      environmentId: member.host?.environmentId ?? input.here,
      projectId:
        member.host === undefined
          ? input.instance.projectId
          : LedgerProjectId.make(member.host.projectId),
    })),
  ]
    .filter(
      (route) =>
        route.participantId !== input.seatParticipantId &&
        route.environmentId !== input.hostEnvironmentId,
    )
    .map((route) => ({
      participant_id: route.participantId,
      environment_id: route.environmentId,
      project_id: route.projectId,
    }));
export type CrewSeatRosterRequest = typeof CrewSeatRosterRequest.Type;

export const CrewSeatRosterResult = Schema.Struct({ updated: Schema.Boolean });

/** The longest one `watch` waits before answering unchanged. */
export const CREW_SEAT_WATCH_MAX_MS = 10 * 60 * 1_000;

/**
 * Waits until what the seat's Captain shows of it differs from `seen` (or answers now with none),
 * then answers with that: its thread's shell, whether it waits for its first assignment, and
 * each failed run's facts for its Captain's notice. A running turn's every event wakes nothing.
 */
export const CrewSeatWatchRequest = Schema.Struct({
  thread_id: ThreadId,
  crew_instance_id: Schema.String,
  /** The `state_key` of the last answer; null at first. */
  seen: Schema.NullOr(Schema.String),
  /** The newest run its Captain was told about or found nothing to tell of; null at first. */
  runs_after: Schema.NullOr(Schema.Number),
  timeout_ms: Schema.Number,
});
export type CrewSeatWatchRequest = typeof CrewSeatWatchRequest.Type;

export const CrewSeatWatchResult = Schema.Struct({
  /** What the Captain shows of the seat, compared, so an unchanged seat waits. */
  state_key: Schema.String,
  shell: OrchestrationV2ThreadShell,
  not_started: Schema.Boolean,
  /** The ordinal the Captain has now heard through: never past a run still going; null before any. */
  runs_seen_through: Schema.NullOr(Schema.Number),
  /**
   * The runs that failed after `runs_after`, oldest first, ten at most; with no `runs_after`, only
   * a failed latest run, so a Captain is never told a seat's history again.
   */
  failed_runs: Schema.Array(
    Schema.Struct({
      run_id: RunId,
      ordinal: Schema.Number,
      failure: Schema.NullOr(OrchestrationV2ProviderFailure),
      reply: Schema.NullOr(Schema.String),
    }),
  ),
});
export type CrewSeatWatchResult = typeof CrewSeatWatchResult.Type;

export class CrewSeatPeerError extends Schema.TaggedError<CrewSeatPeerError>()(
  "CrewSeatPeerError",
  {
    code: Schema.String,
    detail: Schema.String,
    /** The other machine answered with a refusal, so it made nothing; false when the outcome is unknown. */
    refused: Schema.Boolean,
    /** What the Captain does instead, when this machine refused before asking. */
    next: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

/**
 * Whether a host's answer means this machine follows the seat no more: its link refuses or was
 * removed here, or its thread is gone there once shown (one never shown may still be on its way).
 * The follower, Stop and Archive all ask this, so none owes an act to a seat the others gave up.
 */
export const seatEnded = Effect.fn("j5.a2a.crewSeatPeer.seatEnded")(function* (
  member: Pick<AgentCrewMember, "hostFollow"> & { readonly host: CrewSeatHost },
  error: CrewSeatPeerError,
  links: PeerLinks.PeerLinks["Service"] | undefined,
) {
  if (error.code === "capability_denied") return true;
  if (error.code === "thread_not_found") return member.hostFollow?.readAt != null;
  // A link removed here refuses as any bad request does, so the link itself says it is final.
  if (error.code !== "invalid_request" || links === undefined) return false;
  const link = yield* links.get(member.host.environmentId).pipe(Effect.option);
  return Option.isSome(link) && Option.isNone(link.value);
});

/**
 * Whether a seat can live on that machine: linked here with Full access (a seat there uses J5's
 * tools), peered (it messages its Crew), and running a J5 that holds seats for another machine.
 * Returns the link's name.
 */
export const crewSeatLink = Effect.fn("j5.a2a.crewSeatLink")(function* (
  environmentId: EnvironmentId,
) {
  const refuse = (code: string, detail: string, next: string) =>
    Effect.fail(new CrewSeatPeerError({ code, detail, refused: true, next }));
  const unreadable = (what: string) => (error: { readonly message: string }) =>
    new CrewSeatPeerError({
      code: "orchestration_error",
      detail: `${what} cannot be read now: ${error.message}`,
      refused: true,
      next: "Retry j5_request_crew_member.",
    });
  const links = yield* PeerLinks.PeerLinks;
  if (!(yield* links.enabled))
    return yield* refuse(
      "capability_denied",
      "Linked environments are turned off here.",
      "Turn them on in Settings → Labs.",
    );
  const link = yield* links
    .get(environmentId)
    .pipe(Effect.mapError(unreadable(`The link to ${environmentId}`)));
  const peers = yield* PeerRegistryService;
  const peered = yield* peers
    .get(environmentId)
    .pipe(Effect.mapError(unreadable(`Peering with ${environmentId}`)));
  if (Option.isNone(link))
    // A pair linked for messages only has no actions in this direction: say what it lacks.
    return yield* peered === null
      ? refuse(
          "invalid_request",
          `No linked machine has environment id ${environmentId}.`,
          "Call t3_environment_links and retry with one of its environment ids.",
        )
      : refuse(
          "capability_denied",
          `"${peered.label}" is linked for messages only from this machine, and a Crew seat there needs Full access, so it can use J5's tools there.`,
          "Set this direction to Full access on the pair's row, or seat the member on this machine.",
        );
  const { label, access } = link.value;
  if (access !== "full-access")
    return yield* refuse(
      "capability_denied",
      `"${label}" was linked with ${access} access, and a Crew seat there needs Full access, so it can use J5's tools there.`,
      "Link it again with Full access, or seat the member on this machine.",
    );
  if (peered === null)
    return yield* refuse(
      "capability_denied",
      `This server is not peered with "${label}", so a seat there could not message its Crew.`,
      "Peer the two machines, then retry.",
    );
  const there = yield* peers
    .capabilities(environmentId)
    .pipe(Effect.mapError(unreadable(`What "${label}" can do`)));
  if (there.crewSeat !== true)
    return yield* refuse(
      "capability_denied",
      `"${label}" runs an older J5 that can't hold a Crew seat for another machine.`,
      "Update J5 there, or seat the member on this machine. If it was just updated, try again once the two machines have reconnected.",
    );
  return label;
});

/** Calls one action of the seat tool on that machine, for the Captain's thread here. */
export const callCrewSeat = <S extends Schema.Decoder<unknown>>(input: {
  readonly environmentId: EnvironmentId;
  readonly action: CrewSeatAction;
  readonly request: unknown;
  readonly sender: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
  };
  readonly limits: PeerMcpClient.PeerCallLimits;
  readonly success: S;
}) =>
  PeerMcpClient.PeerMcpClient.pipe(
    Effect.flatMap((client) =>
      client.call({
        environmentId: input.environmentId,
        tool: CREW_SEAT_TOOL,
        arguments: { action: input.action, request: input.request },
        limits: input.limits,
        sender: input.sender,
        success: input.success,
      }),
    ),
    Effect.mapError((error) => {
      // J5's own refusals there aren't upstream failure codes, so they arrive as their JSON text.
      const refused =
        error.code === "orchestration_error" ? decodeJ5Failure(error.message) : Option.none();
      // Only a refusal there, or a link it never let through, proves nothing was made; a bare
      // `orchestration_error` may follow a commit there, so its outcome is unknown.
      return Option.isSome(refused)
        ? new CrewSeatPeerError({
            code: refused.value.code,
            detail: refused.value.message,
            refused: true,
          })
        : new CrewSeatPeerError({
            code: error.code,
            detail: error.message,
            refused: REFUSAL_CODES.has(error.code),
          });
    }),
  );

const REFUSAL_CODES = new Set(["capability_denied", "invalid_request", "thread_not_found"]);

const decodeJ5Failure = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String, message: Schema.String })),
);

/**
 * Tells one seat on another machine its Crew's current roster and the routes to its crewmates,
 * which it reads at its next delivery there. The Captain's thread names the call.
 */
export const sendSeatRoster = (input: {
  readonly instance: AgentCrewInstance;
  readonly member: Pick<AgentCrewMember, "threadId" | "participantId"> & {
    readonly host: CrewSeatHost;
  };
  readonly here: EnvironmentId;
  readonly captain: {
    readonly threadId: ThreadId;
    readonly title: string;
    readonly limits: PeerMcpClient.PeerCallLimits;
  };
}) =>
  callCrewSeat({
    environmentId: input.member.host.environmentId,
    action: "roster",
    request: {
      thread_id: input.member.threadId,
      crew_instance_id: input.instance.id,
      roster: crewRosterOf(input.instance),
      routes: crewSeatRoutes({
        instance: input.instance,
        here: input.here,
        hostEnvironmentId: input.member.host.environmentId,
        seatParticipantId: input.member.participantId,
      }),
    } satisfies CrewSeatRosterRequest,
    sender: {
      environmentId: input.here,
      threadId: input.captain.threadId,
      title: input.captain.title,
    },
    limits: input.captain.limits,
    success: CrewSeatRosterResult,
  });

/** Every act on one seat names it, and the Crew it sits in, so the host checks both. */
const SeatAct = {
  thread_id: ThreadId,
  crew_instance_id: Schema.String,
};

export const CrewSeatStopRequest = Schema.Struct({
  ...SeatAct,
  command_id: CommandId,
  /** The Captain stopped it; a person's stop keeps upstream's "Stopped by user". */
  by_agent: Schema.Boolean,
  replaced_by: Schema.optional(Schema.String),
});
export type CrewSeatStopRequest = typeof CrewSeatStopRequest.Type;
export const CrewSeatStopResult = Schema.Struct({
  result: Schema.Literals(["interrupt_requested", "already_idle", "archived"]),
});

export const CrewSeatAuthorsRequest = Schema.Struct({
  ...SeatAct,
  skip_reviewer: Schema.Boolean,
});
export const CrewSeatAuthorsResult = Schema.Struct({
  models: Schema.Array(Schema.String),
  partlyUnknown: Schema.Boolean,
});

export const CrewSeatFactsRequest = Schema.Struct(SeatAct);
export type CrewSeatFactsRequest = typeof CrewSeatFactsRequest.Type;
/** What archiving the seat would end there, for the Crew's confirmation before anything retires. */
export const CrewSeatFactsResult = Schema.Struct({
  already_archived: Schema.Boolean,
  // Lazy: ArchiveAgentService can still be initialising here through an import cycle.
  facts: Schema.suspend((): typeof ArchiveAgentConsequenceFacts => ArchiveAgentConsequenceFacts),
  delegating: Schema.Boolean,
});

export const CrewSeatArchiveRequest = Schema.Struct({
  ...SeatAct,
  request_key: Schema.String,
  archived_at: Schema.String,
  interrupt_command_id: CommandId,
  archive_command_id: CommandId,
  /** An owed archive stops the seat's delegated tasks first, where a Crew's archive refuses. */
  stop_first: Schema.Boolean,
});
export type CrewSeatArchiveRequest = typeof CrewSeatArchiveRequest.Type;
export const CrewSeatArchiveResult = Schema.Struct({
  result: Schema.Literals(["archived", "already_archived"]),
});

export const CrewSeatSettleRequest = Schema.Struct({
  ...SeatAct,
  to: Schema.Literals(["settle", "unsettle"]),
  command_id: CommandId,
});
export type CrewSeatSettleRequest = typeof CrewSeatSettleRequest.Type;
export const CrewSeatSettleResult = Schema.Struct({ moved: Schema.Boolean });

export const CrewSeatRestoreRequest = Schema.Struct({ ...SeatAct, command_id: CommandId });
export type CrewSeatRestoreRequest = typeof CrewSeatRestoreRequest.Type;
export const CrewSeatRestoreResult = Schema.Struct({ restored: Schema.Boolean });

/** How long an act waits for the host before it is owed (stop, archive) or given up (the rest). */
const SEAT_ACT_TIMEOUT = Duration.seconds(30);

/**
 * Who a Captain's server acts as on a seat's host: the Captain's thread, at its own modes. Its
 * shell gone or unreadable, the Crew's name and the narrowest modes stand in.
 */
export const captainOf = Effect.fn("j5.a2a.crewSeat.captainOf")(function* (
  instance: AgentCrewInstance,
) {
  const shell = yield* (yield* ThreadManagementService)
    .getThreadShell(instance.captainThreadId)
    .pipe(Effect.orElseSucceed(() => null));
  return {
    threadId: instance.captainThreadId,
    title: shell?.title ?? instance.displayName,
    limits: {
      runtimeMode: shell?.runtimeMode ?? "approval-required",
      interactionMode: shell?.interactionMode ?? "default",
    },
  } as const;
});

/**
 * One act on a seat on another machine, run there by the same code a seat here gets. A host that
 * doesn't answer in time fails unrefused, so the act's outcome there is unknown.
 */
export const actOnSeatHost = Effect.fn("j5.a2a.crewSeat.actOnSeatHost")(function* <
  S extends Schema.Decoder<unknown>,
>(input: {
  readonly instance: AgentCrewInstance;
  readonly member: { readonly threadId: ThreadId; readonly host: CrewSeatHost };
  readonly action: Exclude<CrewSeatAction, "options" | "preview" | "launch" | "roster" | "watch">;
  readonly request: object;
  readonly success: S;
}) {
  const here = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const captain = yield* captainOf(input.instance);
  return yield* callCrewSeat({
    environmentId: input.member.host.environmentId,
    action: input.action,
    request: {
      thread_id: input.member.threadId,
      crew_instance_id: input.instance.id,
      ...input.request,
    },
    sender: { environmentId: here, threadId: captain.threadId, title: captain.title },
    limits: captain.limits,
    success: input.success,
  }).pipe(
    Effect.timeoutOption(SEAT_ACT_TIMEOUT),
    Effect.flatMap(
      Option.match({
        onNone: () =>
          Effect.fail(
            new CrewSeatPeerError({
              code: "peer_unreachable",
              detail: `The seat's machine didn't answer within ${Duration.format(SEAT_ACT_TIMEOUT)}.`,
              refused: false,
            }),
          ),
        onSome: Effect.succeed,
      }),
    ),
  );
});

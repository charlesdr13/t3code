import {
  EnvironmentId,
  ProjectId,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import type { CrewSeatHostOptions } from "@t3tools/contracts/j5";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { ServerSettingsService } from "../../../serverSettings.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { SpawnWorkspaceService, namedBaseRefs, resolveSpawnWorkspace } from "../spawnWorkspace.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { runtimeModeRank } from "../../../mcp/delegatedTaskModes.ts";
import { clientModeCeiling, McpInvocationContext } from "../../../mcp/McpInvocationContext.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import {
  personaBlockedThereNextStep,
  receivedPersonaDefinition,
} from "../../agents/agentPersonaPick.ts";
import {
  AgentCrewInstanceService,
  type CrewHostSeat,
  type CrewRosterEntry,
} from "../AgentCrewInstanceService.ts";
import { ArchiveAgentService } from "../ArchiveAgentService.ts";
import { A2AArchiveFacts } from "../ArchiveFactsService.ts";
import { resolveReviewAuthors } from "../../agents/agentPersonaReviewIndependence.ts";
import { CrewLaunchService } from "../CrewLaunchService.ts";
import { archiveSeat, moveSeat, restoreSeat, stopSeat } from "../crewSeatActs.ts";
import { CrewWorktrees } from "../CrewWorktrees.ts";
import {
  CrewSeatArchiveRequest,
  CrewSeatArchiveResult,
  CrewSeatAuthorsRequest,
  type CrewSeatAuthorsResult,
  CrewSeatFactsRequest,
  CrewSeatFactsResult,
  CrewSeatLaunchRequest,
  CrewSeatPreviewRequest,
  CrewSeatPinRequest,
  CrewSeatRestoreRequest,
  CrewSeatRestoreResult,
  CrewSeatSettleRequest,
  CrewSeatSettleResult,
  CrewSeatStopRequest,
  CrewSeatStopResult,
  type CrewSeatLaunchResult,
  CrewSeatRosterRequest,
  type CrewSeatAction,
  type CrewSeatRoute,
  CREW_SEAT_WATCH_MAX_MS,
  CrewSeatWatchRequest,
  CrewSeatWatchResult,
} from "../CrewSeatPeer.ts";
import { seatRunFacts } from "../CrewSeatFinishNotifier.ts";
import {
  isTerminalRunStatus,
  ThreadManagementService,
} from "../../../orchestration-v2/ThreadManagementService.ts";
import { LinkSessionService } from "../LinkSessionService.ts";
import { PeerDirectory } from "../PeerDirectory.ts";
import { recordPeerRoute } from "../peerCounterparty.ts";
import { j5Writes } from "./outsideAgent.ts";

const decodePin = Schema.decodeUnknownEffect(CrewSeatPinRequest);
const decodeOptions = Schema.decodeUnknownEffect(
  Schema.Struct({ project_id: Schema.optional(ProjectId) }),
);
const decodePreview = Schema.decodeUnknownEffect(CrewSeatPreviewRequest);
const decodeLaunch = Schema.decodeUnknownEffect(CrewSeatLaunchRequest);
const decodeRoster = Schema.decodeUnknownEffect(CrewSeatRosterRequest);
const decodeWatch = Schema.decodeUnknownEffect(CrewSeatWatchRequest);
/** The most failed runs one watch tells of; the rest follow in the next answers, oldest first. */
const FAILED_RUNS_MAX = 10;

/**
 * The failed runs to tell the Captain after `runsAfter`, oldest first, and the ordinal it has then
 * heard through: never past a run still going, so its failure is told once it ends. On the first
 * look (`runsAfter` null) only a failed latest run is told, never the seat's history.
 */
export const runsToTell = (runs: ReadonlyArray<OrchestrationV2Run>, runsAfter: number | null) => {
  const ordered = runs.toSorted((a, b) => a.ordinal - b.ordinal);
  const failed: Array<OrchestrationV2Run> = [];
  let seenThrough = runsAfter;
  for (const run of ordered) {
    if (runsAfter !== null && run.ordinal <= runsAfter) continue;
    if (!isTerminalRunStatus(run.status)) break;
    if (run.status === "failed" && (runsAfter !== null || run === ordered.at(-1))) failed.push(run);
    seenThrough = run.ordinal;
    if (failed.length === FAILED_RUNS_MAX) break;
  }
  return { failed, seenThrough };
};
const encodeWatchResult = Schema.encodeEffect(Schema.toCodecJson(CrewSeatWatchResult));
const encodeFactsResult = Schema.encodeEffect(Schema.toCodecJson(CrewSeatFactsResult));

class CrewSeatRefusal extends Schema.TaggedError<CrewSeatRefusal>()("CrewSeatRefusal", {
  code: Schema.String,
  message: Schema.String,
}) {}

const refuse = (code: string, message: string) =>
  Effect.fail(new CrewSeatRefusal({ code, message }));

/**
 * Why a seat launch here failed, as the Captain's server is told it: only the reason, since that
 * server says which seat was unavailable. A persona blocked here is lifted here, so the Captain
 * there has an ask to make of it only when it was recorded under the id its server sent.
 */
export const launchRefusal = (
  error: {
    readonly _tag: string;
    readonly message: string;
    readonly detail?: string;
    readonly blockCode?: string | undefined;
    readonly escalationId?: string | undefined;
  },
  escalationId?: string,
) => {
  const reason =
    error._tag === "CrewLaunchSeatUnavailableError" && error.detail !== undefined
      ? error.detail
      : error.message;
  const recorded = escalationId !== undefined && error.escalationId === escalationId;
  return new CrewSeatRefusal({
    code: error._tag,
    message:
      error.blockCode === undefined || recorded
        ? reason
        : `${reason} ${personaBlockedThereNextStep}`,
  });
};

/**
 * The server a link's session speaks for, by the claim it made when the link was set up, never by
 * a header a request carries. Only that server's Captains have seats here to act on.
 */
const captainServer = Effect.fn("j5.a2a.crewSeat.captainServer")(function* () {
  const scope = yield* McpInvocationContext;
  const client = scope.client;
  if (client?.linked !== true)
    return yield* refuse(
      "capability_denied",
      "Only a linked J5 server can act on its Crew seats here.",
    );
  const holder = yield* (yield* LinkSessionService)
    .holderOf(client.sessionId)
    .pipe(
      Effect.mapError(
        (error) => new CrewSeatRefusal({ code: "orchestration_error", message: error.message }),
      ),
    );
  if (holder === null)
    return yield* refuse(
      "capability_denied",
      "This link never said which server holds it, so its Crew seats can't be told apart. Link the two machines again from web or desktop.",
    );
  const environmentId = EnvironmentId.make(holder);
  const directory = yield* Effect.serviceOption(PeerDirectory);
  const name = Option.isNone(directory)
    ? environmentId
    : yield* directory.value.serverStatus(environmentId).pipe(
        Effect.map((status) => status.name),
        Effect.orElseSucceed(() => environmentId),
      );
  return { environmentId, name, client };
});

const pin = Effect.fn("j5.a2a.crewSeat.pin")(function* (raw: unknown) {
  yield* captainServer();
  const { project_id, workspace } = yield* decodePin(raw).pipe(Effect.mapError(failedHere));
  if (workspace.type !== "worktree")
    return yield* refuse("invalid_request", "Only a new worktree has a base to pin.");
  const checkout = yield* (yield* SpawnWorkspaceService).inspect({
    projectId: project_id,
    checkBranches: workspace.branch !== undefined,
    baseRefs: namedBaseRefs([workspace]),
    pinBases: true,
    existingWorktreePaths: [],
  });
  const resolved = yield* Effect.fromResult(resolveSpawnWorkspace(checkout, workspace)).pipe(
    Effect.mapError(failedHere),
  );
  if (resolved.type !== "worktree" || !resolved.baseCommit)
    return yield* refuse("invalid_request", "The base commit could not be resolved here.");
  return { baseCommit: resolved.baseCommit };
});

const options = Effect.fn("j5.a2a.crewSeat.options")(function* (raw: unknown) {
  yield* captainServer();
  const { project_id } = yield* decodeOptions(raw).pipe(Effect.mapError(failedHere));
  const projects = (yield* (yield* ProjectService)
    .listShells()
    .pipe(Effect.mapError(failedHere))).map(({ id, title }) => ({ id, title }));
  if (project_id === undefined || !projects.some(({ id }) => id === project_id))
    return { projects };
  const workspace = yield* (yield* SpawnWorkspaceService).workspaceOptions({
    projectId: project_id,
    worktreePath: null,
  });
  const settings = yield* (yield* ServerSettingsService).getSettings.pipe(
    Effect.mapError(failedHere),
  );
  const lists = resolveProjectSettings(settings, project_id).settings;
  // Leave provider account details, skills and runtime paths on the host.
  const providers = (yield* (yield* ProviderRegistry).getProviders)
    .filter(
      (p) =>
        p.enabled &&
        p.installed &&
        p.status === "ready" &&
        p.availability !== "unavailable" &&
        p.auth.status !== "unauthenticated",
    )
    .map(
      ({
        instanceId,
        driver,
        displayName,
        enabled,
        installed,
        status,
        auth,
        checkedAt,
        models,
      }) => ({
        instanceId,
        driver,
        displayName,
        enabled,
        installed,
        status,
        auth: { status: auth.status },
        checkedAt,
        models,
        version: null,
        skills: [],
        slashCommands: [],
      }),
    );
  return {
    projects,
    selected: {
      id: project_id,
      workspace,
      providers,
      models: lists.crewMemberModels,
      reasoning: lists.crewMemberReasoning,
    },
  } satisfies CrewSeatHostOptions;
});

const hostInput = Effect.fn("j5.a2a.crewSeat.hostInput")(function* (
  request: CrewSeatPreviewRequest,
) {
  const server = yield* captainServer();
  const definition =
    request.seat.persona === undefined
      ? undefined
      : receivedPersonaDefinition(request.seat.persona_definition, request.seat.persona);
  if (definition !== undefined && Result.isFailure(definition))
    return yield* refuse(
      "invalid_request",
      `${definition.failure.state} ${definition.failure.next}`,
    );
  const project = yield* (yield* ProjectService)
    .getById(request.project_id)
    .pipe(
      Effect.mapError(
        (error) => new CrewSeatRefusal({ code: "orchestration_error", message: error.message }),
      ),
    );
  if (Option.isNone(project))
    return yield* refuse(
      "invalid_request",
      `This machine has no project ${request.project_id}. Call t3_project_list with this machine's environmentId and retry with one of its project ids.`,
    );
  // An agent's pick runs within the narrower of the Captain's access and the modes its server sent;
  // any seat, a person's pick included, within the link's own level towards this machine.
  const narrowed = clientModeCeiling(server.client).runtimeMode;
  const sent = request.caller_access.runtime_mode;
  return {
    captainServer: {
      environmentId: server.environmentId,
      name: server.name,
      access: {
        runtimeMode: runtimeModeRank(sent) < runtimeModeRank(narrowed) ? sent : narrowed,
        sandbox: request.caller_access.sandbox,
      },
      linkLevel: clientModeCeiling({ ...server.client, narrowedTo: undefined }).runtimeMode,
    },
    pick: request.pick_source,
    captain: {
      participantId: request.captain.participant_id,
      threadId: request.captain.thread_id,
      ledgerProjectId: request.captain.project_id,
      interactionMode: request.captain.interaction_mode,
      modelSelection: request.captain.model_selection,
    },
    seat: {
      name: request.seat.name,
      agentId: request.seat.persona ?? null,
      reason: request.seat.reason,
      instructions: request.seat.instructions,
      personaInstructions: request.seat.persona_instructions,
      modelSelection: request.seat.model_selection,
      runtimeMode: request.seat.runtime_mode,
      reviews: request.seat.reviews,
      workspace: request.seat.workspace,
      allowOnce: request.seat.allow_once,
    },
    definition: definition === undefined ? undefined : definition.success,
    reviewAuthorModels: request.review_author_models,
    reviewAuthorsPartlyUnknown: request.review_authors_partly_unknown,
    project: { id: project.value.id, title: project.value.title },
    escalationId: request.escalation_id,
  };
});

const preview = Effect.fn("j5.a2a.crewSeat.preview")(function* (raw: unknown) {
  const request = yield* decodePreview(raw).pipe(
    Effect.mapError(
      () =>
        new CrewSeatRefusal({
          code: "invalid_request",
          message: "The seat request didn't match this version of J5. Update both machines.",
        }),
    ),
  );
  const input = yield* hostInput(request);
  return yield* (yield* CrewLaunchService)
    .previewHostSeat(input)
    .pipe(Effect.mapError((error) => launchRefusal(error, request.escalation_id)));
});

const launch = Effect.fn("j5.a2a.crewSeat.launch")(function* (raw: unknown) {
  const request = yield* decodeLaunch(raw).pipe(
    Effect.mapError(
      () =>
        new CrewSeatRefusal({
          code: "invalid_request",
          message: "The seat request didn't match this version of J5. Update both machines.",
        }),
    ),
  );
  const input = yield* hostInput(request);
  // Before the seat exists: a route alone is harmless, and a failure to write one then makes
  // nothing, so the Captain's server is right to read it as a refusal.
  yield* recordRoutes(request.routes, {
    roster: request.roster,
    captain: request.captain.participant_id,
  });
  const { outcome, agentDisplayName } = yield* (yield* CrewLaunchService)
    .launchHostSeat({
      ...input,
      previewToken: request.preview_token,
      roster: request.roster,
      threadId: request.thread_id,
      crew: {
        instanceId: request.crew.instance_id,
        displayName: request.crew.display_name,
        brief: request.crew.brief,
      },
    })
    .pipe(Effect.mapError((error) => launchRefusal(error, request.escalation_id)));
  return {
    kind: outcome.kind,
    ...(outcome.kind === "created" ? {} : { detail: outcome.detail }),
    agent_display_name: agentDisplayName,
  } satisfies CrewSeatLaunchResult;
});

/** So a seat here messages its crewmates, on its Captain's server or a third machine, at once. */
const recordRoutes = Effect.fn("j5.a2a.crewSeat.recordRoutes")(function* (
  routes: ReadonlyArray<CrewSeatRoute>,
  crew: { readonly roster: ReadonlyArray<CrewRosterEntry>; readonly captain: string },
) {
  const sql = yield* SqlClient.SqlClient;
  const recordedAt = DateTime.formatIso(yield* DateTime.now);
  // Only the seat's own crewmates and Captain: a route read here decides whose messages an
  // inbound peer may carry, so a seat's request never moves an agent outside its Crew.
  const crewmates = new Set([crew.captain, ...crew.roster.map((entry) => entry.participantId)]);
  yield* Effect.forEach(
    routes.filter((route) => crewmates.has(route.participant_id)),
    (route) =>
      recordPeerRoute(sql, {
        participantId: route.participant_id,
        environmentId: route.environment_id,
        projectId: route.project_id,
        recordedAt,
      }),
    { discard: true },
  ).pipe(
    Effect.mapError(
      (error) => new CrewSeatRefusal({ code: "orchestration_error", message: error.message }),
    ),
  );
});

/** The seat here a request names. A seat answers only to the server of its own Captain. */
const ownSeat = Effect.fn("j5.a2a.crewSeat.ownSeat")(function* (
  captainEnvironmentId: EnvironmentId,
  threadId: ThreadId,
  crewInstanceId: string,
) {
  const seat = yield* (yield* AgentCrewInstanceService)
    .readHostSeat(threadId)
    .pipe(
      Effect.mapError(
        (error) => new CrewSeatRefusal({ code: "orchestration_error", message: error.message }),
      ),
    );
  if (
    seat === null ||
    seat.crewInstanceId !== crewInstanceId ||
    seat.captainEnvironmentId !== captainEnvironmentId
  )
    return yield* refuse("thread_not_found", `No seat of crew ${crewInstanceId} is here.`);
  return seat;
});

/**
 * What the seat's Captain shows of it: answered at once without `seen`, else once that differs
 * from `seen` or the wait runs out. A gone thread is final for the Captain's follower.
 */
const watch = Effect.fn("j5.a2a.crewSeat.watch")(function* (raw: unknown) {
  const server = yield* captainServer();
  const request = yield* decodeWatch(raw).pipe(
    Effect.mapError(
      () =>
        new CrewSeatRefusal({
          code: "invalid_request",
          message: "The watch didn't match this version of J5. Update both machines.",
        }),
    ),
  );
  yield* ownSeat(server.environmentId, request.thread_id, request.crew_instance_id);
  const threads = yield* ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  return yield* Effect.gen(function* () {
    const threadId = request.thread_id;
    // What the Captain shows of the seat, without its folder or who opened it here.
    const read = Effect.gen(function* () {
      const shell = yield* threads.getThreadShell(threadId);
      if (shell === null || shell.deletedAt !== null)
        return yield* refuse("thread_not_found", `Seat thread ${threadId} is gone from here.`);
      const { opens: _opens, ...rest } = shell;
      const shown = { ...rest, worktreePath: null };
      const [context] = yield* sql<{ readonly delivered_roster: string | null }>`
        SELECT delivered_roster FROM j5_crew_seat_context WHERE thread_id = ${threadId}
      `;
      const notStarted = context !== undefined && context.delivered_roster === null;
      const at = (value: DateTime.Utc | null | undefined) =>
        value == null ? "" : DateTime.formatIso(value);
      const key = [
        shown.title,
        shown.status,
        shown.activityRunStatus ?? "",
        shown.latestRunId ?? "",
        shown.activeRunId ?? "",
        shown.lastError ?? "",
        shown.pendingRuntimeRequest?.id ?? "",
        at(shown.archivedAt),
        shown.settledOverride ?? "",
        at(shown.settledAt),
        String(notStarted),
      ].join("\u0000");
      return { shell: shown, notStarted, key };
    });
    let sequence = yield* threads.getThreadEventSequence(threadId);
    let current = yield* read;
    const deadline =
      (yield* Clock.currentTimeMillis) + Math.min(request.timeout_ms, CREW_SEAT_WATCH_MAX_MS);
    const tell = threads
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.map(({ runs }) => runsToTell(runs, request.runs_after)));
    let telling = yield* tell;
    let waited = false;
    // Each event wakes an unchanged seat's wait, which answers only once what the Captain shows
    // has changed or the wait runs out. Failures still to tell, as a next page, answer at once.
    while (request.seen !== null && current.key === request.seen && telling.failed.length === 0) {
      const remaining = deadline - (yield* Clock.currentTimeMillis);
      if (remaining <= 0) break;
      const moved = yield* threads
        .streamStoredEventsFrom({ threadId, afterSequence: sequence })
        .pipe(Stream.runHead, Effect.timeoutOption(Duration.millis(remaining)));
      if (Option.isNone(moved) || Option.isNone(moved.value)) break;
      waited = true;
      sequence = yield* threads.getThreadEventSequence(threadId);
      current = yield* read;
    }
    if (waited) telling = yield* tell;
    const { failed, seenThrough } = telling;
    const failedRuns = yield* Effect.forEach(failed, (run) =>
      threads
        .getThreadRecords(threadId, ["runs", "turnItems", "messages"], {
          turnItemRunId: run.id,
          turnItemTypes: ["error", "assistant_message"],
          messageRoles: ["assistant"],
          messageRunIds: [run.id],
        })
        .pipe(
          Effect.map((projection) => {
            const facts = seatRunFacts(projection, run);
            return {
              run_id: run.id,
              ordinal: run.ordinal,
              failure: facts.failure,
              reply: facts.reply,
            };
          }),
        ),
    );
    return yield* encodeWatchResult({
      state_key: current.key,
      shell: current.shell,
      not_started: current.notStarted,
      runs_seen_through: seenThrough,
      failed_runs: failedRuns,
    });
  }).pipe(
    Effect.mapError((error) =>
      error._tag === "CrewSeatRefusal"
        ? error
        : new CrewSeatRefusal({ code: "orchestration_error", message: String(error) }),
    ),
  );
});

const roster = Effect.fn("j5.a2a.crewSeat.roster")(function* (raw: unknown) {
  const server = yield* captainServer();
  const request = yield* decodeRoster(raw).pipe(
    Effect.mapError(
      () =>
        new CrewSeatRefusal({
          code: "invalid_request",
          message: "The roster didn't match this version of J5. Update both machines.",
        }),
    ),
  );
  const crews = yield* AgentCrewInstanceService;
  const seat = yield* ownSeat(server.environmentId, request.thread_id, request.crew_instance_id);
  yield* crews
    .updateHostSeatRoster(request.thread_id, request.roster)
    .pipe(
      Effect.mapError(
        (error) => new CrewSeatRefusal({ code: "orchestration_error", message: error.message }),
      ),
    );
  yield* recordRoutes(request.routes, {
    roster: request.roster,
    captain: seat.captainParticipantId,
  });
  return { updated: true };
});

/** An act's request, decoded, from the seat's own Captain's server, on its own seat here. */
const seatAct = Effect.fn("j5.a2a.crewSeat.seatAct")(function* <
  A extends {
    readonly thread_id: ThreadId;
    readonly crew_instance_id: string;
  },
>(raw: unknown, schema: Schema.Decoder<A>) {
  const server = yield* captainServer();
  const request = yield* Schema.decodeUnknownEffect(schema)(raw).pipe(
    Effect.mapError(
      () =>
        new CrewSeatRefusal({
          code: "invalid_request",
          message: "The seat act didn't match this version of J5. Update both machines.",
        }),
    ),
  );
  const seat = yield* ownSeat(server.environmentId, request.thread_id, request.crew_instance_id);
  return { request, seat };
});

const failedHere = (error: { readonly message: string }) =>
  new CrewSeatRefusal({ code: "orchestration_error", message: error.message });

/** A seat recorded here with no thread: its launch may still be making it, so nothing is done yet. */
const notHereYet = (threadId: ThreadId) =>
  refuse("thread_not_found", `Seat thread ${threadId} is not here.`);

const stop = Effect.fn("j5.a2a.crewSeat.stop")(function* (raw: unknown) {
  const { request, seat } = yield* seatAct(raw, CrewSeatStopRequest);
  const result = yield* stopSeat(
    { seatName: seat.seatName, threadId: seat.threadId },
    { commandId: request.command_id, byAgent: request.by_agent },
  ).pipe(Effect.mapError(failedHere));
  if (result === "never_created") return yield* notHereYet(seat.threadId);
  if (request.replaced_by !== undefined)
    yield* (yield* AgentCrewInstanceService)
      .setHostSeatRetired(
        seat.threadId,
        DateTime.formatIso(yield* DateTime.now),
        request.replaced_by,
      )
      .pipe(Effect.mapError(failedHere));
  return { result } satisfies typeof CrewSeatStopResult.Type;
});

/** Where the seat's agent lives here, for the archive's facts and the archive itself. */
const seatHome = Effect.fn("j5.a2a.crewSeat.seatHome")(function* (threadId: ThreadId) {
  const home = yield* (yield* A2AArchiveFacts)
    .readForThread(threadId)
    .pipe(Effect.mapError(failedHere));
  return home.state === "registered" ? home.projectId : null;
});

const authors = Effect.fn("j5.a2a.crewSeat.authors")(function* (raw: unknown) {
  const { request, seat } = yield* seatAct(raw, CrewSeatAuthorsRequest);
  const { models, partlyUnknown } = yield* resolveReviewAuthors({
    threads: [{ threadId: seat.threadId, named: true, skipReviewer: request.skip_reviewer }],
  }).pipe(Effect.mapError(failedHere));
  return { models, partlyUnknown } satisfies typeof CrewSeatAuthorsResult.Type;
});

const facts = Effect.fn("j5.a2a.crewSeat.facts")(function* (raw: unknown) {
  const { seat } = yield* seatAct(raw, CrewSeatFactsRequest);
  const archiveAgent = yield* ArchiveAgentService;
  const projectId = yield* seatHome(seat.threadId);
  const state =
    projectId === null
      ? null
      : yield* archiveAgent
          .readFacts({ projectId, participantId: seat.participantId, threadId: seat.threadId })
          .pipe(Effect.mapError(failedHere));
  if (state === null) return yield* notHereYet(seat.threadId);
  return yield* encodeFactsResult({
    already_archived: state.threadArchived && state.retired,
    facts: state.facts,
    delegating: yield* archiveAgent.runsDelegatedTasks(seat.threadId),
  }).pipe(Effect.mapError(failedHere));
});

/**
 * Archives the seat here as its Crew's archive does, then closes its sessions and cleans up the
 * worktrees this machine recorded for it. An owed archive stops it first, delegated tasks
 * included, and is refused while those still run; its Captain's server keeps it owed and resends.
 */
const archive = Effect.fn("j5.a2a.crewSeat.archive")(function* (raw: unknown) {
  const { request, seat } = yield* seatAct(raw, CrewSeatArchiveRequest);
  return yield* (yield* AgentCrewInstanceService).serialize(
    seat.crewInstanceId,
    archiveHere(request, seat),
  );
});

// Under the Crew's lock here, so a restore sent after an archive its Captain stopped waiting for
// runs after it, cleanup included, and never before.
const archiveHere = Effect.fnUntraced(function* (
  request: CrewSeatArchiveRequest,
  seat: CrewHostSeat,
) {
  const crews = yield* AgentCrewInstanceService;
  const worktrees = yield* CrewWorktrees;
  const projectId = yield* seatHome(seat.threadId);
  if (projectId === null) return yield* notHereYet(seat.threadId);
  if (request.stop_first) {
    yield* stopSeat(seat, { commandId: request.interrupt_command_id, byAgent: true }).pipe(
      Effect.mapError(failedHere),
    );
    if (yield* (yield* ArchiveAgentService).runsDelegatedTasks(seat.threadId))
      return yield* refuse(
        "orchestration_error",
        "The seat's delegated tasks are still stopping; its archive is sent again.",
      );
  }
  const { result, sessions } = yield* archiveSeat(seat, {
    projectId,
    callerParticipantId: seat.captainParticipantId,
    providerSessionId: `crew-seat:${seat.captainEnvironmentId}`,
    clientRequestKey: request.request_key,
    archivedAt: request.archived_at,
    interruptCommandId: request.interrupt_command_id,
    archiveCommandId: request.archive_command_id,
  }).pipe(Effect.mapError(failedHere));
  yield* crews
    .setHostSeatRetired(seat.threadId, request.archived_at)
    .pipe(Effect.mapError(failedHere));
  yield* worktrees.closeSessions(sessions);
  // Archived on its own, the seat has its own approval, kept under its thread, which also stands in
  // for its Captain's on the other machine.
  yield* worktrees.cleanup({
    seats: [{ seatName: seat.seatName, threadId: seat.threadId }],
    crew: {
      crewInstanceId: seat.threadId,
      archivedAt: request.archived_at,
      crewName: seat.crewDisplayName,
      projectId,
      captainThreadId: seat.threadId,
    },
  });
  return { result } satisfies typeof CrewSeatArchiveResult.Type;
});

const settle = Effect.fn("j5.a2a.crewSeat.settle")(function* (raw: unknown) {
  const { request, seat } = yield* seatAct(raw, CrewSeatSettleRequest);
  const moved = yield* moveSeat(seat, request.to, request.command_id).pipe(
    Effect.mapError(failedHere),
  );
  return { moved } satisfies typeof CrewSeatSettleResult.Type;
});

/** Brings the seat back with its Crew: its thread, its seat record, and its worktrees in use. */
const restore = Effect.fn("j5.a2a.crewSeat.restore")(function* (raw: unknown) {
  const { request, seat } = yield* seatAct(raw, CrewSeatRestoreRequest);
  const crews = yield* AgentCrewInstanceService;
  const worktrees = yield* CrewWorktrees;
  return yield* crews.serialize(
    seat.crewInstanceId,
    Effect.gen(function* () {
      const restored = yield* restoreSeat(seat, request.command_id);
      yield* crews.setHostSeatRetired(seat.threadId, null);
      yield* worktrees.withdrawCleanup(seat.threadId);
      return { restored } satisfies typeof CrewSeatRestoreResult.Type;
    }).pipe(Effect.mapError(failedHere)),
  );
});

/** Each action, for its tests. */
export const crewSeatActions = {
  preview,
  launch,
  roster,
  watch,
  stop,
  authors,
  facts,
  archive,
  settle,
  restore,
};

/** `j5_crew_seat` on the machine a seat lives on: each action runs the Crew code a seat here gets. */
export const crewSeatHandler = j5Writes(
  (input: { readonly action: CrewSeatAction; readonly request: unknown }) =>
    Effect.gen(function* () {
      // Exhaustive over the actions, so a new one is a type error until it has its handler.
      switch (input.action) {
        case "pin":
          return yield* pin(input.request);
        case "options":
          return yield* options(input.request);
        case "preview":
          return yield* preview(input.request);
        case "launch":
          return yield* launch(input.request);
        case "roster":
          return yield* roster(input.request);
        case "watch":
          return yield* watch(input.request);
        case "stop":
          return yield* stop(input.request);
        case "authors":
          return yield* authors(input.request);
        case "facts":
          return yield* facts(input.request);
        case "archive":
          return yield* archive(input.request);
        case "settle":
          return yield* settle(input.request);
        case "restore":
          return yield* restore(input.request);
      }
    }).pipe(Effect.mapError((error) => ({ code: error.code, message: error.message }))),
);

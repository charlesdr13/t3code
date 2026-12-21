import { assert, it } from "@effect/vitest";
import { AgentPersonaEscalations } from "../agents/agentPersonaEscalation.ts";
import { agentPersonaEscalationsTestLayer } from "../test-support/agentPersonaEscalations.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";
import { SqlError, UnknownError } from "effect/sql/SqlError";
import { stringify } from "yaml";

import { ServerConfig } from "../../config.ts";
import { ServerEnvironment } from "../../environment/ServerEnvironment.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { PeerMcpClient } from "../../peer/PeerMcpClient.ts";
import { PeerRegistryService } from "./PeerRegistryService.ts";
import { ownPeerCapabilities } from "./peerProtocol.ts";
import { findPeerRoute } from "./peerCounterparty.ts";
import { AnalyticsService } from "../../telemetry/AnalyticsService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "../../orchestration-v2/Orchestrator.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
} from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ProviderAdapterRegistryV2 } from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import {
  createAgentPersonaLibrary,
  makeAgentPersonaLibrary,
} from "../agents/agentPersonaLibrary.ts";
import { resolveAgentPersonaRuntime } from "../agents/agentPersonaRuntime.ts";
import { AGENT_PERSONA_ACCESS_REPAIR, BUILT_IN_AGENT_PERSONAS } from "../agents/agentPersonas.ts";
import { personaLibraryLayer } from "../test-support/personaLibrary.ts";
import { crewMemberModelsLayer } from "../test-support/crewMemberModels.ts";
import { crewSeatFromInput } from "./mcp/handlers.ts";
import { J5ProposeCrewInput } from "./mcp/tools.ts";
import { playbookStoreTestLayer } from "../playbooks/testFixtures.ts";
import { seedPersonas, seedPlaybookOwners } from "../playbooks/testFixtures.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  AgentCrewInstanceService,
  layer as crewInstanceLayer,
  type AgentCrewInstance,
} from "./AgentCrewInstanceService.ts";
import {
  AgentCrewProposalService,
  layer as proposalStoreLayer,
  type CrewProposalSeat,
} from "./AgentCrewProposalService.ts";
import { CrewLaunchReporter } from "./CrewLaunchReporter.ts";
import {
  CrewLaunchOperationError,
  CrewLaunchSeatUnavailableError,
  CrewLaunchService,
  layer as crewLaunchLayer,
  type CrewCaptain,
  type CrewLaunchSeat,
  type ResolvedCrewLaunchSeat,
} from "./CrewLaunchService.ts";
import {
  CREW_SEAT_CAP,
  CrewProposalService,
  layer as crewProposalLayer,
  type ResolveCrewProposalInput,
  type RequestCrewMemberInput,
} from "./CrewProposalService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { A2ALedger, layer as ledgerLayer } from "./LedgerService.ts";
import { A2AHomeConflictError, participantIdForThread } from "./HomeRegistrar.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { runJ5A2AMigrations } from "./Migrations.ts";
import { SpawnCompositionService } from "./SpawnCompositionService.ts";
import {
  SpawnWorkspaceError,
  type ResolvedSpawnWorkspace,
  type SpawnWorkspaceChoice,
} from "./spawnWorkspace.ts";
import { fakeSpawnWorkspaceLayer } from "./test-support/spawnWorkspaceFakes.ts";
import { crewSeatRequestKey, lifecycleId, spawnCrewInstanceId, spawnThreadId } from "./spawnIds.ts";
import { CREW_PROPOSAL_SESSION } from "./crewSeatIds.ts";
import { ParticipantId, LedgerProjectId } from "./contracts.ts";

const launchablePersonas = Object.values(BUILT_IN_AGENT_PERSONAS).filter(
  ({ authority }) =>
    authority.defaultPolicy !== "diagnostic" && authority.defaultPolicy !== "publish-only",
);

const projectId = LedgerProjectId.make("ledger:crew-proposal");
const captainThread = ThreadId.make("thread:captain");
const captainId = ParticipantId.make("agent:j5:a2a:thread:captain");
const createdAt = DateTime.makeUnsafe("2026-09-09T16:00:00.000Z");
const thread = (id: ThreadId): OrchestrationV2AppThread =>
  ({
    id,
    projectId: ProjectId.make("project:crew-proposal"),
    title: `Thread ${id}`,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdAt,
    archivedAt: null,
    deletedAt: null,
  }) as unknown as OrchestrationV2AppThread;
const captain: CrewCaptain = {
  projectId,
  projectTitle: "Proposal project",
  participantId: captainId,
  thread: thread(captainThread),
};

const launchFailure = (cause: unknown) =>
  new CrewLaunchOperationError({ phase: "test launcher", seatName: null, createdSeats: [], cause });

const decodeProposeCrewInput = Schema.decodeUnknownEffect(J5ProposeCrewInput);

/**
 * The fake repository's bases. A ref resolves to `fakeCommit(ref)` unless a test moved it or took
 * it away; a saved commit exists unless a test removed it. Tests use their own ref names.
 */
const repo = { moved: new Map<string, string>(), gone: new Set<string>() };
const fakeCommit = (ref: string) => Buffer.from(ref).toString("hex").padEnd(40, "0").slice(0, 40);

/** A base as the launcher resolves it: its saved commit while it exists, else the ref now. */
const fakeBaseCommit = (workspace: { baseRef: string; baseCommit?: string | undefined }) =>
  workspace.baseCommit === undefined
    ? repo.gone.has(workspace.baseRef)
      ? null
      : (repo.moved.get(workspace.baseRef) ?? fakeCommit(workspace.baseRef))
    : repo.gone.has(workspace.baseCommit)
      ? null
      : workspace.baseCommit;

/** The launcher's resolution is tested on its own; here a seat's choice passes through as given. */
const fakeWorkspace = (seat: CrewLaunchSeat): ResolvedSpawnWorkspace =>
  seat.workspace.type === "worktree"
    ? {
        type: "worktree",
        baseRef: seat.workspace.baseRef,
        ...(fakeBaseCommit(seat.workspace) === null
          ? {}
          : { baseCommit: fakeBaseCommit(seat.workspace)! }),
        startFromOrigin: false,
      }
    : seat.workspace.type === "existing_worktree"
      ? {
          type: "existing_worktree",
          worktreePath: seat.workspace.worktreePath,
          branch: "fix/login",
        }
      : { type: "shared" };

/** What the fake launcher offers the card: the Captain on main, with one worktree. */
const fakeWorkspaceOptions = {
  currentBranch: "main",
  cwd: "/repo",
  worktrees: [{ path: "/repo-worktrees/feature", branch: "fix/login" }],
};

/**
 * The launcher is exercised by its own test; here it records members so the gate can be proven.
 * Like the real one it records the Crew before any seat spawns and reports it through
 * `onRecorded`; a display name of "Boom" fails before recording, "Boom after record" fails after.
 * "Slow spawn" signals `slowSpawn.recorded` once recorded and spawns when `slowSpawn.release` is set.
 */
const fakeLauncher = (
  crews: AgentCrewInstanceService["Service"],
  slowSpawn: {
    readonly recorded: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  },
) =>
  Layer.mock(CrewLaunchService)({
    workspaceOptions: () => Effect.succeed(fakeWorkspaceOptions),
    pinWorkspaces: (_captain, seats) =>
      Effect.forEach(seats, (seat): Effect.Effect<SpawnWorkspaceChoice, SpawnWorkspaceError> => {
        const { workspace } = seat;
        if (workspace.type !== "worktree") return Effect.succeed(workspace);
        const baseCommit = fakeBaseCommit(workspace);
        return baseCommit === null
          ? Effect.fail(
              new SpawnWorkspaceError({
                detail: `Seat "${seat.name}": Base ref '${workspace.baseRef}' doesn't resolve to a commit in this repository.`,
                nextStep: "Name an existing branch, tag, or commit for workspace.base_ref.",
              }),
            )
          : Effect.succeed({ ...workspace, baseCommit });
      }),
    resolveSeats: (captain, seats) => {
      const unresolved = seats.find(
        (seat) => seat.workspace.type === "worktree" && fakeBaseCommit(seat.workspace) === null,
      );
      if (unresolved !== undefined)
        return Effect.fail(
          new CrewLaunchSeatUnavailableError({
            seatName: unresolved.name,
            agentId: unresolved.agentId ?? "custom seat",
            detail: "Its base doesn't resolve to a commit.",
          }),
        );
      return Effect.succeed(
        seats.map(
          (seat) =>
            ({
              seat,
              assignment: null,
              modelSelection: seat.modelSelection ?? captain.thread.modelSelection,
              runtimeMode: seat.runtimeMode ?? captain.thread.runtimeMode,
              agentDisplayName: seat.agentId ?? "custom",
              workspace: fakeWorkspace(seat),
              runtime: {
                seat: seat.name,
                provider: "Codex",
                harness: "Codex",
                model: (seat.modelSelection ?? captain.thread.modelSelection).model,
                reasoning: "High",
                access: "Full access",
                modelSelection: seat.modelSelection ?? captain.thread.modelSelection,
                runtimeMode: seat.runtimeMode ?? captain.thread.runtimeMode,
                workspace: fakeWorkspace(seat),
              },
            }) satisfies ResolvedCrewLaunchSeat,
        ),
      );
    },
    launch: (input) =>
      input.displayName === "Boom"
        ? Effect.fail(launchFailure(new Error("provider unavailable")))
        : crews
            .record({
              id: spawnCrewInstanceId(input),
              projectId: input.captain.projectId,
              captainParticipantId: input.captain.participantId,
              captainThreadId: input.captain.thread.id,
              displayName: input.displayName,
              brief: input.brief,
              createdAt: DateTime.formatIso(createdAt),
              members: input.seats.map((seat) => ({
                seatName: seat.name,
                agentId: seat.agentId,
                participantId: ParticipantId.make(`agent:j5:a2a:thread:${seat.name}`),
                threadId: ThreadId.make(`thread:${seat.name}`),
                reason: seat.reason,
              })),
            })
            .pipe(
              Effect.mapError(launchFailure),
              Effect.tap((instance) => input.onRecorded?.(instance) ?? Effect.void),
              Effect.tap(() =>
                input.displayName === "Slow spawn"
                  ? Deferred.succeed(slowSpawn.recorded, undefined).pipe(
                      Effect.andThen(Deferred.await(slowSpawn.release)),
                    )
                  : Effect.void,
              ),
              // Launch once: a seat that fails to spawn is an outcome, not an error. "Boom after
              // record" loses its second seat, which the real launcher drops from the record.
              Effect.flatMap((instance) =>
                input.displayName === "Boom after record"
                  ? crews.removeMembers(instance.id, [input.seats[1]!.name]).pipe(
                      Effect.mapError(launchFailure),
                      Effect.andThen(crews.read(instance.id).pipe(Effect.mapError(launchFailure))),
                      Effect.map((current) => ({
                        instance: current!,
                        seats: input.seats.map((seat, index) =>
                          index === 1
                            ? {
                                seatName: seat.name,
                                kind: "not_created" as const,
                                detail: "second seat failed to spawn",
                              }
                            : { seatName: seat.name, kind: "created" as const },
                        ),
                      })),
                    )
                  : Effect.succeed({
                      instance,
                      seats: input.seats.map((seat) => ({
                        seatName: seat.name,
                        kind: "created" as const,
                      })),
                    }),
              ),
            ),
    // Additions reserve rows under the real deterministic ids before spawning, like the launcher,
    // then resolve the proposal through `onReserved` before any seat spawns.
    addSeats: (input) =>
      Effect.gen(function* () {
        const outcome = yield* crews.addMembers(
          input.instance.id,
          input.seats.map((seat) => {
            const threadId = spawnThreadId({
              providerSessionId: input.providerSessionId,
              requestKey: crewSeatRequestKey(input.requestKey, seat.name),
            });
            return {
              seatName: seat.name,
              agentId: seat.agentId,
              participantId: participantIdForThread(threadId),
              threadId,
              reason: seat.reason,
            };
          }),
        );
        if (outcome.instance === null) return yield* launchFailure(new Error("crew is gone"));
        if (input.onReserved !== undefined)
          yield* input.onReserved(outcome.instance).pipe(
            Effect.tapError(() =>
              crews
                .removeMembers(
                  outcome.instance!.id,
                  input.seats.map((seat) => seat.name),
                )
                .pipe(Effect.ignore),
            ),
          );
        return {
          instance: outcome.instance,
          seats: input.seats.map((seat) => ({ seatName: seat.name, kind: "created" as const })),
        };
      }).pipe(Effect.mapError(launchFailure)),
  });

const withPreview = (gate: CrewProposalService["Service"]): CrewProposalService["Service"] => ({
  ...gate,
  resolve: (input: ResolveCrewProposalInput) =>
    Effect.gen(function* () {
      if (input.decision === "decline") return yield* gate.resolve(input);
      const preview = yield* gate.preview({
        proposalId: input.proposalId,
        ...(input.seats === undefined ? {} : { seats: input.seats }),
      });
      return yield* gate.resolve({ ...input, approvalToken: preview.approvalToken });
    }),
});

// Seed a pre-upgrade pending addition to exercise the legacy preview and human-resolution path.
const legacyAddition = (input: RequestCrewMemberInput) =>
  Effect.gen(function* () {
    const crews = yield* AgentCrewInstanceService;
    const instance = (yield* crews.read(input.crewInstanceId!))!;
    const proposal = yield* (yield* AgentCrewProposalService).create({
      id: lifecycleId({
        kind: "crew",
        operation: "proposal",
        providerSessionId: "j5-crew-proposal",
        requestKey: input.requestKey,
      }),
      projectId: input.captain.projectId,
      captainParticipantId: input.captain.participantId,
      captainThreadId: input.captain.thread.id,
      crewInstanceId: instance.id,
      kind: "addition",
      brief: input.brief ?? instance.brief,
      displayName: instance.displayName,
      requestedSeats: [input.seat],
      createdAt: DateTime.formatIso(createdAt),
      playbook: instance.playbook,
    });
    return { proposal, instance };
  });

/** A live Crew of `size` scout seats, approved through the gate; the seat names are s0, s1, ... */
const seedCrew = (gate: CrewProposalService["Service"], requestKey: string, size: number) =>
  Effect.gen(function* () {
    const opened = yield* gate.propose({
      requestKey,
      captain,
      displayName: `Crew ${requestKey}`,
      brief: "Fill the seats.",
      seats: Array.from({ length: size }, (_, index) => ({
        workspace: { type: "shared" as const },
        seat: `s${index}`,
        agentId: "scout",
        reason: "Holds a seat",
      })),
    });
    const approved = yield* gate.resolve({ proposalId: opened.proposal.id, decision: "approve" });
    return approved.instance as AgentCrewInstance;
  });

/** How the gate refuses an addition the Crew cannot seat, whichever door it came through. */
const assertCrewFull = (error: { readonly _tag: string; readonly message: string }) => {
  assert.equal(error._tag, "CrewProposalRequestError");
  assert.include(error.message, "is full");
  assert.include(error.message, "propose a new crew");
};

const fixtureWithDatabase = Effect.fn("test.crewProposal.fixture")(function* (
  filename: string,
  options: {
    readonly beforeCreate?: Effect.Effect<void>;
    readonly beforeAdmit?: Effect.Effect<void>;
    readonly afterCreate?: Effect.Effect<void, SqlError>;
    readonly afterAdmit?: Effect.Effect<void, SqlError>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  } = {},
) {
  const database = NodeSqliteClient.layer({ filename });
  const storage = Layer.mergeAll(crewInstanceLayer, proposalStoreLayer, ledgerLayer).pipe(
    Layer.provideMerge(database),
  );
  const context = yield* Layer.build(storage);
  const crews = Context.get(context, AgentCrewInstanceService);
  yield* runMigrations().pipe(Effect.provide(context));
  yield* runJ5A2AMigrations().pipe(Effect.provide(context));
  yield* Effect.provide(
    Effect.gen(function* () {
      yield* (yield* A2ALedger).ensureProject({
        projectId: projectId,
        createdAt: DateTime.formatIso(createdAt),
      });
    }),
    context,
  );
  const captainModel = yield* Ref.make("gpt-5.6-sol");
  const notices = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
  // Seat threads whose archive the store refuses, to prove a decline whose cleanup fails stays open.
  const noticeFailure = yield* Ref.make(false);
  const archiveFailures = yield* Ref.make<ReadonlySet<string>>(new Set());
  // Seat threads that never came to exist (a not-found), and ones whose read the store cannot answer.
  const missingThreads = yield* Ref.make<ReadonlySet<string>>(new Set());
  const unreadableThreads = yield* Ref.make<ReadonlySet<string>>(new Set());
  // Threads the person archived, and ones they deleted (the store keeps the row, stamped).
  const archivedThreads = yield* Ref.make<ReadonlySet<string>>(new Set());
  const deletedThreads = yield* Ref.make<ReadonlySet<string>>(new Set());
  // An approval is told to the Captain by the launch report, once its seats have started; here the
  // reporter records which proposals it was handed.
  const watched = yield* Ref.make<ReadonlyArray<string>>([]);
  // While set, a resolution lands nothing: the store answers as if the row were no longer open.
  const resolveFailure = yield* Ref.make(false);
  // While set, the proposal-to-Crew link write fails with a database error.
  const attachFailure = yield* Ref.make(false);
  const slowSpawn = {
    recorded: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
  };
  const store = Context.get(context, AgentCrewProposalService);
  const flakyStore = Layer.succeed(AgentCrewProposalService, {
    ...store,
    create: (input) =>
      (options.beforeCreate ?? Effect.void).pipe(
        Effect.andThen(store.create(input)),
        Effect.tap(() => options.afterCreate ?? Effect.void),
      ),
    admit: (input, limits) =>
      (options.beforeAdmit ?? Effect.void).pipe(
        Effect.andThen(store.admit(input, limits)),
        Effect.tap(() => options.afterAdmit ?? Effect.void),
      ),
    resolve: (input) =>
      Ref.get(resolveFailure).pipe(
        Effect.flatMap((failing) => (failing ? Effect.succeed(null) : store.resolve(input))),
      ),
    attachInstance: (id, crewInstanceId) =>
      Ref.get(attachFailure).pipe(
        Effect.flatMap((failing) =>
          failing
            ? Effect.fail(
                new SqlError({
                  reason: new UnknownError({ cause: new Error("disk I/O error") }),
                }),
              )
            : store.attachInstance(id, crewInstanceId),
        ),
      ),
  });
  const layer = crewProposalLayer.pipe(
    Layer.provideMerge(agentPersonaEscalationsTestLayer()),
    Layer.provideMerge(ServerSettings.layerTest(options.settings)),
    Layer.provideMerge(flakyStore),
    Layer.provideMerge(fakeLauncher(crews, slowSpawn)),
    Layer.provideMerge(
      Layer.mock(CrewLaunchReporter)({
        watch: (proposalId) => Ref.update(watched, (items) => [...items, proposalId]),
      }),
    ),
    Layer.provideMerge(
      Layer.mock(ThreadManagementService)({
        getThreadRecords: (threadId) =>
          Effect.gen(function* () {
            // The orchestrator wraps the store's failure either way; the cause tells them apart.
            if ((yield* Ref.get(missingThreads)).has(threadId))
              return yield* new OrchestratorProjectionError({
                threadId,
                cause: new ProjectionStoreThreadNotFoundError({ threadId }),
              });
            if ((yield* Ref.get(unreadableThreads)).has(threadId))
              return yield* new OrchestratorProjectionError({
                threadId,
                cause: new ProjectionStoreReadError({ threadId }),
              });
            return {
              thread: {
                ...thread(threadId),
                archivedAt: (yield* Ref.get(archivedThreads)).has(threadId) ? createdAt : null,
                deletedAt: (yield* Ref.get(deletedThreads)).has(threadId) ? createdAt : null,
                modelSelection: {
                  ...thread(threadId).modelSelection,
                  model: yield* Ref.get(captainModel),
                },
              },
            } as unknown as OrchestrationV2ThreadProjection;
          }),
        dispatch: (command) =>
          Effect.gen(function* () {
            if (
              (command.type === "thread.archive" &&
                (yield* Ref.get(archiveFailures)).has(command.threadId)) ||
              (command.type === "message.dispatch" && (yield* Ref.get(noticeFailure)))
            )
              return yield* new OrchestratorDispatchError({
                commandId: command.commandId,
                commandType: command.type,
              });
            yield* Ref.update(notices, (items) => [...items, command]);
            return { events: [], effects: [] } as never;
          }),
      }),
    ),
    Layer.provideMerge(playbookStoreTestLayer),
    Layer.provideMerge(Layer.succeedContext(context)),
    Layer.provideMerge(personaLibraryLayer("j5-crew-proposal-", launchablePersonas)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return {
    layer,
    notices,
    watched,
    archiveFailures,
    missingThreads,
    unreadableThreads,
    archivedThreads,
    deletedThreads,
    noticeFailure,
    resolveFailure,
    attachFailure,
    captainModel,
    slowSpawn,
  };
});
const fixtureWithSettings = (settings: Parameters<typeof ServerSettings.layerTest>[0] = {}) =>
  fixtureWithDatabase(":memory:", { settings });

const fixture = fixtureWithSettings();

it.effect(
  "counts the person's roster decision, telling an edited roster from an unchanged one",
  () =>
    Effect.gen(function* () {
      const { layer } = yield* fixture;
      const recorded: Array<Readonly<Record<string, unknown>>> = [];
      const analytics = Layer.succeed(
        AnalyticsService,
        AnalyticsService.of({
          record: (event, properties = {}) =>
            Effect.sync(() => {
              recorded.push({ event, ...properties });
              return true;
            }),
          flush: Effect.void,
          recordOwners: () => Effect.void,
        }),
      );
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const seat = (name: string) => ({
          workspace: { type: "shared" as const },
          seat: name,
          agentId: name,
          reason: `Does the ${name} work`,
        });
        const asked = yield* gate.propose({
          requestKey: "analytics-approved",
          captain,
          displayName: "Approved Crew",
          brief: "Fix the flaky login test.",
          seats: [seat("builder")],
        });
        yield* gate.resolve({
          proposalId: asked.proposal.id,
          decision: "approve",
          seats: [seat("builder")],
        });
        const edited = yield* gate.propose({
          requestKey: "analytics-edited",
          captain,
          displayName: "Edited Crew",
          brief: "Fix the flaky login test.",
          seats: [seat("builder"), seat("critic")],
        });
        // The person drops the critic and adds a security pass.
        yield* gate.resolve({
          proposalId: edited.proposal.id,
          decision: "approve",
          seats: [seat("builder"), seat("sentry")],
        });
        const moved = yield* gate.propose({
          requestKey: "analytics-workspace",
          captain,
          displayName: "Moved Crew",
          brief: "Fix the flaky login test.",
          seats: [seat("builder")],
        });
        // Only the seat's workspace changes, to a worktree of its own.
        yield* gate.resolve({
          proposalId: moved.proposal.id,
          decision: "approve",
          seats: [{ ...seat("builder"), workspace: { type: "worktree", baseRef: "main" } }],
        });
        const refused = yield* gate.propose({
          requestKey: "analytics-declined",
          captain,
          displayName: "Declined Crew",
          brief: "Rewrite everything.",
          seats: [seat("builder")],
        });
        yield* gate.resolve({ proposalId: refused.proposal.id, decision: "decline" });
      }).pipe(Effect.provide(layer.pipe(Layer.provide(analytics))));

      const resolved = { event: "feature.used", feature: "crew.proposal.resolve" };
      assert.deepStrictEqual(recorded, [
        { ...resolved, variant: "approve" },
        { ...resolved, variant: "edit" },
        { ...resolved, variant: "edit" },
        { ...resolved, variant: "decline" },
      ]);
    }),
);

it.effect(
  "holds a roster until the human approves, honours human-added seats, and hands the launch to the report",
  () =>
    Effect.gen(function* () {
      const { layer, notices, watched } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const store = yield* AgentCrewProposalService;
        const seats = [
          {
            workspace: { type: "shared" as const },
            seat: "builder",
            agentId: "builder",
            reason: "Implements the fix",
          },
          {
            workspace: { type: "shared" as const },
            seat: "critic",
            agentId: "critic",
            reason: "Reviews it",
          },
        ];
        const open = yield* gate.propose({
          requestKey: "propose-1",
          captain,
          displayName: "Login Fix Crew",
          brief: "Fix the flaky login test.",
          seats,
        });
        assert.equal(open.proposal.status, "open");
        assert.isNull(open.instance);
        assert.lengthOf(yield* store.listOpen(), 1);
        assert.lengthOf(yield* Ref.get(notices), 0);

        const replay = yield* gate.propose({
          requestKey: "propose-1",
          captain,
          displayName: "Login Fix Crew",
          brief: "Fix the flaky login test.",
          seats,
        });
        assert.equal(replay.proposal.id, open.proposal.id);
        assert.lengthOf(yield* store.listOpen(), 1);

        const approved = yield* gate.resolve({
          proposalId: open.proposal.id,
          decision: "approve",
          seats: [
            ...seats,
            {
              workspace: { type: "shared" as const },
              seat: "sentry",
              agentId: "sentry",
              reason: "Human added a security pass",
            },
          ],
        });
        assert.equal(approved.proposal.status, "approved");
        assert.deepStrictEqual(
          approved.instance?.members.map((member) => member.seatName),
          ["builder", "critic", "sentry"],
        );
        assert.lengthOf(yield* store.listOpen(), 0);
        // Nothing is said to the Captain yet: the launch report speaks once the seats are up.
        assert.lengthOf(
          (yield* Ref.get(notices)).filter((command) => command.type === "message.dispatch"),
          0,
        );
        assert.deepStrictEqual(yield* Ref.get(watched), [open.proposal.id]);
        assert.isNull((yield* store.read(open.proposal.id))!.reportedAt);

        const again = yield* gate
          .resolve({ proposalId: open.proposal.id, decision: "approve" })
          .pipe(Effect.flip);
        assert.equal(again._tag, "CrewProposalNotOpenError");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("gates new rosters on the human and adds members directly with the seat cap", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = withPreview(yield* CrewProposalService);
      const opened = yield* gate.propose({
        requestKey: "gate-1",
        captain,
        displayName: "Release Crew",
        brief: "Follow the release runbook.",
        seats: [
          {
            workspace: { type: "shared" as const },
            seat: "builder",
            agentId: "builder",
            reason: "Release step 1",
          },
        ],
      });
      assert.equal(opened.proposal.status, "open");
      assert.isNull(opened.instance);
      const approvedOutcome = yield* gate.resolve({
        proposalId: opened.proposal.id,
        decision: "approve",
      });
      assert.equal(approvedOutcome.proposal.status, "approved");
      const instance = approvedOutcome.instance as AgentCrewInstance;

      const request = yield* gate.requestMember({
        requestKey: "add-1",
        captain,
        crewInstanceId: null,
        seat: {
          workspace: { type: "shared" as const },
          seat: "critic",
          agentId: "critic",
          reason: "Needs review",
        },
        brief: null,
      });
      assert.equal(request.proposal.status, "approved");
      assert.equal(request.proposal.approvalMode, "automatic");
      assert.lengthOf(request.instance!.members, 2);
      assert.equal(request.proposal.kind, "addition");
      assert.equal(request.proposal.crewInstanceId, instance.id);
      assert.equal(request.proposal.brief, "Follow the release runbook.");

      const duplicate = yield* gate
        .requestMember({
          requestKey: "add-2",
          captain,
          crewInstanceId: instance.id,
          seat: {
            workspace: { type: "shared" as const },
            seat: "builder",
            agentId: "scout",
            reason: "Duplicate seat name",
          },
          brief: null,
        })
        .pipe(Effect.flip);
      assert.include(duplicate.message, "already has a seat named builder");

      const unknown = yield* gate
        .requestMember({
          requestKey: "add-3",
          captain,
          crewInstanceId: instance.id,
          seat: {
            workspace: { type: "shared" as const },
            seat: "ghost",
            agentId: "nobody",
            reason: "Not in library",
          },
          brief: null,
        })
        .pipe(Effect.flip);
      assert.include(unknown.message, "[persona_not_found] Unknown persona nobody");

      const unreviewable = yield* gate
        .requestMember({
          requestKey: "add-reviews-unknown",
          captain,
          crewInstanceId: instance.id,
          seat: {
            workspace: { type: "shared" as const },
            seat: "second-critic",
            agentId: "critic",
            reason: "Reviews the builder",
            reviews: ["builder", "ghost"],
          },
          brief: null,
        })
        .pipe(Effect.flip);
      assert.include(unreviewable.message, 'reviews "ghost", which is not a seat on this crew');

      // A reviewer resolves after the seats it reviews, so it can't review another reviewer.
      yield* (yield* makeAgentPersonaLibrary).importFiles({
        files: ["first-reviewer", "second-reviewer"].map((id) => ({
          name: `${id}.yaml`,
          content: stringify({ ...BUILT_IN_AGENT_PERSONAS.critic, id, independentReviewer: true }),
        })),
        replaceExisting: false,
      });
      const reviewerSeat = (seat: string, reviews?: ReadonlyArray<string>) => ({
        workspace: { type: "shared" as const },
        seat,
        agentId: seat,
        reason: "Reviews",
        ...(reviews === undefined ? {} : { reviews }),
      });
      const chained = yield* gate
        .propose({
          requestKey: "reviewer-reviews-reviewer",
          captain,
          displayName: "Review Crew",
          brief: "Review the change.",
          seats: [
            reviewerSeat("first-reviewer"),
            reviewerSeat("second-reviewer", ["first-reviewer"]),
          ],
        })
        .pipe(Effect.flip);
      assert.include(
        chained.message,
        'Seat second-reviewer reviews "first-reviewer", another independent reviewer on this roster',
      );

      // A custom seat has nothing but its instructions to run on, so it cannot be filed without them.
      const bare = yield* gate
        .requestMember({
          requestKey: "add-custom-bare",
          captain,
          crewInstanceId: instance.id,
          seat: {
            workspace: { type: "shared" as const },
            seat: "scribe",
            agentId: null,
            reason: "Keeps notes",
          },
          brief: null,
        })
        .pipe(Effect.flip);
      assert.include(bare.message, "A custom seat needs instructions");

      const blank = yield* gate
        .requestMember({
          requestKey: "add-custom-blank",
          captain,
          crewInstanceId: instance.id,
          seat: {
            workspace: { type: "shared" as const },
            seat: "scribe",
            agentId: null,
            reason: "Keeps notes",
            instructions: " \n\t ",
          },
          brief: null,
        })
        .pipe(Effect.flip);
      assert.include(blank.message, "Seat instructions");

      // A custom seat names no agent, so the library is not consulted; it is filed like any other.
      const custom = yield* gate.requestMember({
        requestKey: "add-custom",
        captain,
        crewInstanceId: instance.id,
        seat: {
          workspace: { type: "shared" as const },
          seat: "scribe",
          agentId: null,
          reason: "Keeps notes",
          instructions: "Write the running notes.",
        },
        brief: null,
      });
      assert.equal(custom.proposal.status, "approved");
      assert.isNull(custom.proposal.requestedSeats[0]?.agentId);
      assert.lengthOf(custom.instance!.members, 3);
      const replay = yield* gate.requestMember({
        requestKey: "add-1",
        captain,
        crewInstanceId: instance.id,
        seat: request.proposal.requestedSeats[0]!,
        brief: null,
      });
      assert.equal(replay.proposal.id, request.proposal.id);
      assert.lengthOf(replay.instance!.members, 3);
      assert.lengthOf(yield* (yield* AgentCrewProposalService).listOpen(), 0);

      const tooMany = yield* gate
        .propose({
          requestKey: "cap-1",
          captain,
          displayName: "Too Big",
          brief: "x",
          seats: Array.from({ length: CREW_SEAT_CAP + 1 }, (_, index) => ({
            workspace: { type: "shared" as const },
            seat: `s${index}`,
            agentId: "scout",
            reason: "r",
          })),
        })
        .pipe(Effect.flip);
      assert.include(tooMany.message, `at most ${CREW_SEAT_CAP} seats`);

      const notCaptain = yield* gate
        .requestMember({
          requestKey: "add-4",
          captain: { ...captain, participantId: ParticipantId.make("agent:j5:a2a:thread:other") },
          crewInstanceId: instance.id,
          seat: {
            workspace: { type: "shared" as const },
            seat: "x",
            agentId: "scout",
            reason: "r",
          },
          brief: null,
        })
        .pipe(Effect.flip);
      assert.include(notCaptain.message, "command no live crew");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "resolves a proposal before spawning and refuses approved seats the roster already has",
  () =>
    Effect.gen(function* () {
      const { layer, resolveFailure } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const proposals = yield* AgentCrewProposalService;

        // A failure before the Crew is recorded launches nothing and leaves the proposal open.
        const boom = yield* gate.propose({
          requestKey: "boom-1",
          captain,
          displayName: "Boom",
          brief: "This launch fails.",
          seats: [
            {
              workspace: { type: "shared" as const },
              seat: "builder",
              agentId: "builder",
              reason: "r",
            },
          ],
        });
        const failed = yield* gate
          .resolve({ proposalId: boom.proposal.id, decision: "approve" })
          .pipe(Effect.flip);
        assert.equal(failed._tag, "CrewLaunchOperationError");
        assert.equal((yield* proposals.read(boom.proposal.id))?.status, "open");

        const roster = yield* gate.propose({
          requestKey: "claim-1",
          captain,
          displayName: "Claim Crew",
          brief: "Build it.",
          seats: [
            {
              workspace: { type: "shared" as const },
              seat: "builder",
              agentId: "builder",
              reason: "Builds",
            },
          ],
        });
        const approved = yield* gate.resolve({
          proposalId: roster.proposal.id,
          decision: "approve",
        });
        assert.equal(approved.proposal.status, "approved");
        assert.equal(approved.proposal.crewInstanceId, approved.instance?.id);

        // A second approval finds the proposal resolved and never spawns again.
        const again = yield* gate
          .resolve({ proposalId: roster.proposal.id, decision: "approve" })
          .pipe(Effect.flip);
        assert.equal(again._tag, "CrewProposalNotOpenError");

        // The human edits an addition on the card into a seat name the crew already has.
        const addition = yield* legacyAddition({
          requestKey: "claim-add-1",
          captain,
          crewInstanceId: approved.instance!.id,
          seat: {
            workspace: { type: "shared" as const },
            seat: "critic",
            agentId: "critic",
            reason: "Reviews",
          },
          brief: null,
        });
        const duplicate = yield* gate
          .resolve({
            proposalId: addition.proposal.id,
            decision: "approve",
            seats: [
              {
                workspace: { type: "shared" as const },
                seat: "builder",
                agentId: "critic",
                reason: "Renamed on the card",
              },
            ],
          })
          .pipe(Effect.flip);
        assert.include(duplicate.message, "already has a seat named builder");
        assert.equal((yield* proposals.read(addition.proposal.id))?.status, "open");
        assert.lengthOf(
          (yield* (yield* AgentCrewInstanceService).read(approved.instance!.id))!.members,
          1,
        );

        // An addition whose approval cannot be recorded after its seat is reserved releases the
        // reservation and stays open, so approving it again is not refused as a name clash.
        const flaky = yield* legacyAddition({
          requestKey: "flaky-add-1",
          captain,
          crewInstanceId: approved.instance!.id,
          seat: {
            workspace: { type: "shared" as const },
            seat: "sentry",
            agentId: "critic",
            reason: "Security pass",
          },
          brief: null,
        });
        yield* Ref.set(resolveFailure, true);
        const firstTry = yield* gate
          .resolve({ proposalId: flaky.proposal.id, decision: "approve" })
          .pipe(Effect.flip);
        yield* Ref.set(resolveFailure, false);
        assert.equal(firstTry._tag, "CrewLaunchOperationError");
        assert.equal((yield* proposals.read(flaky.proposal.id))?.status, "open");
        assert.sameMembers(
          (yield* (yield* AgentCrewInstanceService).read(approved.instance!.id))!.members.map(
            ({ seatName }) => seatName,
          ),
          ["builder"],
        );
        const secondTry = yield* gate.resolve({
          proposalId: flaky.proposal.id,
          decision: "approve",
        });
        assert.equal(secondTry.proposal.status, "approved");
        assert.lengthOf(secondTry.instance!.members, 2);
        // A different proposal asking for that same seat name is still a clash.
        const clash = yield* gate
          .requestMember({
            requestKey: "clash-add-1",
            captain,
            crewInstanceId: approved.instance!.id,
            seat: {
              workspace: { type: "shared" as const },
              seat: "sentry",
              agentId: "critic",
              reason: "r",
            },
            brief: null,
          })
          .pipe(Effect.flip);
        assert.include(clash.message, "already has a seat named sentry");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("holds every door to the same seat shape and seats nobody into a retired Crew", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = withPreview(yield* CrewProposalService);
      const crews = yield* AgentCrewInstanceService;
      const opened = yield* gate.propose({
        requestKey: "shape-1",
        captain,
        displayName: "Shape Crew",
        brief: "Mind the names.",
        seats: [
          {
            workspace: { type: "shared" as const },
            seat: "builder",
            agentId: "builder",
            reason: "Builds",
          },
        ],
      });
      // The card can submit any string; the rule the MCP schema enforces holds here too.
      for (const seat of ["", "Two Words", "colon:name", "x".repeat(101)]) {
        const refused = yield* gate
          .resolve({
            proposalId: opened.proposal.id,
            decision: "approve",
            seats: [
              {
                workspace: { type: "shared" as const },
                seat,
                agentId: "builder",
                reason: "Builds",
              },
            ],
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "CrewProposalRequestError", seat);
      }
      const tooLong = yield* gate
        .resolve({
          proposalId: opened.proposal.id,
          decision: "approve",
          seats: [
            {
              workspace: { type: "shared" as const },
              seat: "builder",
              agentId: "builder",
              reason: "r".repeat(501),
            },
          ],
        })
        .pipe(Effect.flip);
      assert.equal(tooLong._tag, "CrewProposalRequestError");

      const approved = yield* gate.resolve({ proposalId: opened.proposal.id, decision: "approve" });
      const addition = yield* legacyAddition({
        requestKey: "shape-add-1",
        captain,
        crewInstanceId: approved.instance!.id,
        seat: {
          workspace: { type: "shared" as const },
          seat: "critic",
          agentId: "critic",
          reason: "Reviews",
        },
        brief: null,
      });
      const rawGate = yield* CrewProposalService;
      const duplicateSeats = [
        {
          workspace: { type: "shared" as const },
          seat: "builder",
          agentId: "critic",
          reason: "Already held",
        },
      ];
      const duplicatePreview = yield* rawGate
        .preview({ proposalId: addition.proposal.id, seats: duplicateSeats })
        .pipe(Effect.flip);
      const duplicateApproval = yield* rawGate
        .resolve({ proposalId: addition.proposal.id, decision: "approve", seats: duplicateSeats })
        .pipe(Effect.flip);
      assert.equal(duplicatePreview._tag, "CrewProposalRequestError");
      assert.include(duplicatePreview.message, "already has a seat named builder");
      assert.equal(duplicateApproval.message, duplicatePreview.message);
      // j5_archive_crew retires the Crew while the request still sits in the inbox.
      yield* crews.markArchived(approved.instance!.id, "2026-09-09T17:00:00.000Z");
      const late = yield* gate
        .resolve({ proposalId: addition.proposal.id, decision: "approve" })
        .pipe(Effect.flip);
      assert.equal(late._tag, "CrewProposalRequestError");
      assert.include(late.message, "retired");
      const retiredPreview = yield* rawGate
        .preview({ proposalId: addition.proposal.id })
        .pipe(Effect.flip);
      const retiredApproval = yield* rawGate
        .resolve({ proposalId: addition.proposal.id, decision: "approve" })
        .pipe(Effect.flip);
      assert.equal(retiredPreview._tag, "CrewProposalRequestError");
      assert.equal(retiredPreview.message, late.message);
      assert.equal(retiredApproval.message, retiredPreview.message);
      assert.lengthOf((yield* crews.read(approved.instance!.id))!.members, 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a decision that races another device's on the same gate is refused, not undone", () =>
  Effect.gen(function* () {
    const { layer, watched } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = withPreview(yield* CrewProposalService);
      const proposals = yield* AgentCrewProposalService;
      const roster = yield* gate.propose({
        requestKey: "race-1",
        captain,
        displayName: "Race Pair",
        brief: "Two devices decide at once.",
        seats: [
          {
            workspace: { type: "shared" as const },
            seat: "builder",
            agentId: "builder",
            reason: "Builds",
          },
          {
            workspace: { type: "shared" as const },
            seat: "critic",
            agentId: "critic",
            reason: "Reviews",
          },
        ],
      });
      // Device A approves while device B declines: exactly one resolution lands.
      const [approval, decline] = yield* Effect.all(
        [
          Effect.result(gate.resolve({ proposalId: roster.proposal.id, decision: "approve" })),
          Effect.result(gate.resolve({ proposalId: roster.proposal.id, decision: "decline" })),
        ],
        { concurrency: "unbounded" },
      );
      const outcomes = [approval, decline].map((result) =>
        Result.isSuccess(result) ? result.success.proposal.status : result.failure._tag,
      );
      assert.sameMembers(
        outcomes,
        outcomes.includes("approved")
          ? ["approved", "CrewProposalNotOpenError"]
          : ["declined", "CrewProposalNotOpenError"],
      );
      const final = (yield* proposals.read(roster.proposal.id))!;
      assert.include(["approved", "declined"], final.status);
      // Only a winning approval launches and is reported.
      assert.deepStrictEqual(
        yield* Ref.get(watched),
        final.status === "approved" ? [roster.proposal.id] : [],
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "an approval launches once: a seat that is never created is reported, and nothing can resolve it again",
  () =>
    Effect.gen(function* () {
      const { layer, watched } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const proposals = yield* AgentCrewProposalService;
        const crews = yield* AgentCrewInstanceService;
        const roster = yield* gate.propose({
          requestKey: "once-1",
          captain,
          displayName: "Boom after record",
          brief: "The second seat never spawns.",
          seats: [
            {
              workspace: { type: "shared" as const },
              seat: "builder",
              agentId: "builder",
              reason: "Builds",
            },
            {
              workspace: { type: "shared" as const },
              seat: "critic",
              agentId: "critic",
              reason: "Reviews",
            },
          ],
        });
        // The approval resolves the card even though one seat was never created.
        const approved = yield* gate.resolve({
          proposalId: roster.proposal.id,
          decision: "approve",
        });
        assert.equal(approved.proposal.status, "approved");
        assert.deepStrictEqual(
          approved.instance?.members.map((member) => member.seatName),
          ["builder"],
        );
        assert.deepStrictEqual(
          (yield* crews.read(approved.instance!.id))!.members.map((member) => member.seatName),
          ["builder"],
        );
        assert.deepStrictEqual(yield* Ref.get(watched), [roster.proposal.id]);
        // Neither a second approval nor a decline follows; nothing is launched or retired.
        for (const decision of ["approve", "decline"] as const) {
          const again = yield* gate
            .resolve({ proposalId: roster.proposal.id, decision })
            .pipe(Effect.flip);
          assert.equal(again._tag, "CrewProposalNotOpenError");
        }
        assert.isNull((yield* crews.read(approved.instance!.id))!.archivedAt);
        assert.equal((yield* proposals.read(roster.proposal.id))!.status, "approved");
        assert.lengthOf(yield* Ref.get(watched), 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("a failed decline notice leaves the decision retryable", () =>
  Effect.gen(function* () {
    const { layer, noticeFailure, notices } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const store = yield* AgentCrewProposalService;
      const open = yield* gate.propose({
        requestKey: "decline-notice-failure",
        captain,
        displayName: "Review",
        brief: "Review the change",
        seats: [
          {
            workspace: { type: "shared" as const },
            seat: "critic",
            agentId: "critic",
            reason: "Review",
          },
        ],
      });
      yield* Ref.set(noticeFailure, true);
      yield* gate.resolve({ proposalId: open.proposal.id, decision: "decline" }).pipe(Effect.flip);
      assert.equal((yield* store.read(open.proposal.id))?.status, "open");
      yield* Ref.set(noticeFailure, false);
      const result = yield* gate.resolve({ proposalId: open.proposal.id, decision: "decline" });
      assert.equal(result.proposal.status, "declined");
      assert.lengthOf(yield* Ref.get(notices), 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "requires the displayed runtime token and refuses changed defaults or edited seats before claiming approval",
  () =>
    Effect.gen(function* () {
      const { layer, captainModel } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = yield* CrewProposalService;
        const store = yield* AgentCrewProposalService;
        const crews = yield* AgentCrewInstanceService;
        const open = yield* gate.propose({
          requestKey: "preview-token",
          captain,
          displayName: "Review",
          brief: "Review changes",
          seats: [
            {
              workspace: { type: "shared" as const },
              seat: "reader",
              agentId: null,
              reason: "Read",
              instructions: "Read changes",
            },
          ],
        });
        const proposalId = open.proposal.id;
        const preview = yield* gate.preview({ proposalId });
        assert.equal(preview.seats[0]?.model, "gpt-5.6-sol");
        const missing = yield* gate.resolve({ proposalId, decision: "approve" }).pipe(Effect.flip);
        assert.equal(missing._tag, "CrewProposalRequestError");
        const edited = yield* gate
          .resolve({
            proposalId,
            decision: "approve",
            approvalToken: preview.approvalToken,
            seats: [{ ...open.proposal.requestedSeats[0]!, instructions: "Write changes" }],
          })
          .pipe(Effect.flip);
        assert.equal(edited._tag, "CrewProposalRequestError");
        yield* Ref.set(captainModel, "gpt-6-astra");
        const stale = yield* gate
          .resolve({ proposalId, decision: "approve", approvalToken: preview.approvalToken })
          .pipe(Effect.flip);
        assert.equal(stale._tag, "CrewProposalRequestError");
        assert.equal((yield* store.read(proposalId))?.status, "open");
        assert.lengthOf(yield* crews.listLive(), 0);
        const refreshed = yield* gate.preview({ proposalId });
        assert.equal(refreshed.seats[0]?.model, "gpt-6-astra");
        const approved = yield* gate.resolve({
          proposalId,
          decision: "approve",
          approvalToken: refreshed.approvalToken,
        });
        assert.equal(approved.proposal.status, "approved");
        const addition = yield* legacyAddition({
          requestKey: "preview-addition",
          captain,
          crewInstanceId: approved.instance!.id,
          brief: null,
          seat: {
            workspace: { type: "shared" as const },
            seat: "writer",
            agentId: null,
            reason: "Write",
            instructions: "Write notes",
          },
        });
        const additionPreview = yield* gate.preview({ proposalId: addition.proposal.id });
        yield* Ref.set(captainModel, "gpt-5.6-sol");
        const staleAddition = yield* gate
          .resolve({
            proposalId: addition.proposal.id,
            decision: "approve",
            approvalToken: additionPreview.approvalToken,
          })
          .pipe(Effect.flip);
        assert.equal(staleAddition._tag, "CrewProposalRequestError");
        assert.lengthOf((yield* crews.read(approved.instance!.id))!.members, 1);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "carries a seat's workspace from j5_propose_crew through storage, preview, and approval",
  () =>
    Effect.gen(function* () {
      const { layer } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = yield* CrewProposalService;
        const store = yield* AgentCrewProposalService;
        const input = yield* decodeProposeCrewInput({
          name: "Pair",
          brief: "Ship it",
          seats: [
            {
              seat: "builder",
              persona: "builder",
              reason: "Implements",
              environment_id: "environment:build",
              project_id: "project:app",
              workspace: { type: "worktree", base_ref: "release", branch: "fix/login" },
            },
          ],
        });
        const proposed = input.seats.map(crewSeatFromInput);
        assert.deepStrictEqual(proposed[0]?.host, {
          environmentId: "environment:build",
          projectId: "project:app",
        });
        assert.deepStrictEqual(proposed[0]?.workspace, {
          type: "worktree",
          baseRef: "release",
          branch: "fix/login",
        });
        // A Captain may choose a saved persona's workspace; only its runtime is the human's to change.
        const open = yield* gate.propose({
          requestKey: "workspace-round-trip",
          captain,
          displayName: input.name,
          brief: input.brief,
          seats: proposed,
        });
        const baseCommit = fakeCommit("release");
        assert.deepStrictEqual((yield* store.read(open.proposal.id))?.requestedSeats, [
          {
            ...proposed[0]!,
            workspace: { type: "worktree", baseRef: "release", branch: "fix/login", baseCommit },
          },
        ]);
        const first = yield* gate.preview({ proposalId: open.proposal.id });
        // Every preview carries what the card offers: the Captain's branch, where it works, worktrees.
        assert.deepStrictEqual(first.workspaceOptions, fakeWorkspaceOptions);
        assert.deepStrictEqual(first.seats[0]?.workspace, {
          type: "worktree",
          baseRef: "release",
          baseCommit,
          startFromOrigin: false,
        });
        const { host: _host, ...local } = proposed[0]!;
        const shared = [{ ...local, workspace: { type: "shared" as const } }];
        const stale = yield* gate
          .resolve({
            proposalId: open.proposal.id,
            decision: "approve",
            seats: shared,
            approvalToken: first.approvalToken,
          })
          .pipe(Effect.flip);
        assert.equal(stale._tag, "CrewProposalRequestError");
        const current = yield* gate.preview({ proposalId: open.proposal.id, seats: shared });
        assert.notEqual(current.approvalToken, first.approvalToken);
        yield* gate.resolve({
          proposalId: open.proposal.id,
          decision: "approve",
          seats: shared,
          approvalToken: current.approvalToken,
        });
        assert.deepStrictEqual((yield* store.read(open.proposal.id))?.approvedSeats, shared);
        // A seat with no workspace, as one recorded before they were required, is refused.
        const { workspace: _workspace, ...unplaced } = shared[0]!;
        const refused = yield* gate
          .propose({
            requestKey: "workspace-missing",
            captain,
            displayName: "Pair",
            brief: "Ship it",
            seats: [unplaced],
          })
          .pipe(Effect.flip);
        assert.include(refused.message, "A seat needs a workspace");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "persists custom runtime overrides through proposal storage, human edits, and approval",
  () =>
    Effect.gen(function* () {
      const { layer } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = yield* CrewProposalService;
        const store = yield* AgentCrewProposalService;
        const proposed = {
          workspace: { type: "shared" as const },
          seat: "custom-reviewer",
          agentId: null,
          reason: "Reviews",
          instructions: "Review the change",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claude-work"),
            model: "claude-sonnet",
            options: [{ id: "effort", value: "high" }],
          },
          runtimeMode: "approval-required" as const,
        };
        const open = yield* gate.propose({
          requestKey: "custom-config-recovery",
          captain,
          displayName: "Custom Review",
          brief: "Review",
          seats: [proposed],
        });
        assert.deepStrictEqual((yield* store.read(open.proposal.id))?.requestedSeats, [proposed]);
        const first = yield* gate.preview({ proposalId: open.proposal.id });
        assert.deepStrictEqual(first.seats[0]?.modelSelection, proposed.modelSelection);
        assert.equal(first.seats[0]?.runtimeMode, "approval-required");
        const edited = {
          ...proposed,
          runtimeMode: "full-access" as const,
          modelSelection: { ...proposed.modelSelection, options: [{ id: "effort", value: "low" }] },
        };
        const stale = yield* gate
          .resolve({
            proposalId: open.proposal.id,
            decision: "approve",
            seats: [edited],
            approvalToken: first.approvalToken,
          })
          .pipe(Effect.flip);
        assert.equal(stale._tag, "CrewProposalRequestError");
        const current = yield* gate.preview({ proposalId: open.proposal.id, seats: [edited] });
        assert.deepStrictEqual(current.seats[0]?.modelSelection, edited.modelSelection);
        assert.equal(current.seats[0]?.runtimeMode, edited.runtimeMode);
        const savedSeat = { ...edited, agentId: "critic" };
        const savedOverride = yield* gate.preview({
          proposalId: open.proposal.id,
          seats: [savedSeat],
        });
        assert.deepStrictEqual(savedOverride.seats[0]?.modelSelection, edited.modelSelection);
        assert.equal(savedOverride.seats[0]?.runtimeMode, edited.runtimeMode);
        assert.notEqual(savedOverride.approvalToken, current.approvalToken);
        const stalePersona = yield* gate
          .resolve({
            proposalId: open.proposal.id,
            seats: [savedSeat],
            decision: "approve",
            approvalToken: current.approvalToken,
          })
          .pipe(Effect.flip);
        assert.equal(stalePersona._tag, "CrewProposalRequestError");
        const approved = yield* gate.resolve({
          proposalId: open.proposal.id,
          seats: [savedSeat],
          decision: "approve",
          approvalToken: savedOverride.approvalToken,
        });
        assert.equal(approved.proposal.status, "approved");
        assert.deepStrictEqual((yield* store.read(open.proposal.id))?.approvedSeats, [savedSeat]);
        const agentOverride = yield* gate
          .propose({
            requestKey: "agent-saved-override",
            captain,
            displayName: "Review",
            brief: "Review",
            seats: [savedSeat],
          })
          .pipe(Effect.flip);
        assert.equal(agentOverride._tag, "CrewProposalRequestError");
        assert.include(agentOverride.message, "only the human can override");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "two requests racing at eleven held seats admit exactly one, and the winner's retry is not a thirteenth",
  () =>
    Effect.gen(function* () {
      const { layer } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const proposals = yield* AgentCrewProposalService;
        const crews = yield* AgentCrewInstanceService;
        const instance = yield* seedCrew(gate, "race-cap", 11);
        const request = (requestKey: string, seat: string) =>
          gate.requestMember({
            requestKey,
            captain,
            crewInstanceId: instance.id,
            seat: {
              workspace: { type: "shared" as const },
              seat,
              agentId: "scout",
              reason: "Wants the last seat",
            },
            brief: null,
          });

        // Both count eleven rows and no open request unless the count and the filing are one
        // decision: exactly one may be filed.
        const outcomes = yield* Effect.all(
          [Effect.result(request("race-a", "left")), Effect.result(request("race-b", "right"))],
          { concurrency: "unbounded" },
        );
        const admitted = outcomes.filter(Result.isSuccess).map((result) => result.success);
        const refused = outcomes.filter(Result.isFailure).map((result) => result.failure);
        assert.lengthOf(admitted, 1);
        assert.lengthOf(refused, 1);
        assert.equal(admitted[0]!.proposal.status, "approved");
        assertCrewFull(refused[0]!);
        assert.include(refused[0]!.message, `holds 12 of ${CREW_SEAT_CAP} seats`);
        const openAdditions = (yield* proposals.listForCaptain(captainId)).filter(
          (proposal) => proposal.crewInstanceId === instance.id && proposal.status === "open",
        );
        assert.lengthOf(openAdditions, 0);
        assert.lengthOf((yield* crews.read(instance.id))!.members, 12);

        // The request holding seat twelve is found by its key before anything is counted, so a
        // retry is the same request, not a thirteenth seat.
        const winner = admitted[0]!.proposal;
        const winnerKey = winner.requestedSeats[0]!.seat === "left" ? "race-a" : "race-b";
        const replay = yield* request(winnerKey, winner.requestedSeats[0]!.seat);
        assert.equal(replay.proposal.id, winner.id);
        assert.equal(replay.proposal.status, "approved");
        assert.lengthOf(
          (yield* proposals.listForCaptain(captainId)).filter(
            (proposal) => proposal.crewInstanceId === instance.id && proposal.status === "open",
          ),
          0,
        );
        const approved = admitted[0]!;
        assert.equal(approved.proposal.status, "approved");
        assert.lengthOf(approved.instance!.members, 12);
        // Replayed after its seat launched: the seat name is now a member, and the retry still
        // gets its own proposal back rather than a clash or a full-crew refusal.
        const afterLaunch = yield* request(winnerKey, winner.requestedSeats[0]!.seat);
        assert.equal(afterLaunch.proposal.id, winner.id);
        assert.equal(afterLaunch.proposal.status, "approved");
        assert.lengthOf(afterLaunch.instance!.members, 12);
        // The loser's key never filed anything, so its retry is counted afresh and still refused.
        assertCrewFull(
          yield* request(winnerKey === "race-a" ? "race-b" : "race-a", "late").pipe(Effect.flip),
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "a roster whose Crew link cannot be written fails its approval and is never reported",
  () =>
    Effect.gen(function* () {
      const { layer, attachFailure, watched } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const proposals = yield* AgentCrewProposalService;
        const opened = yield* gate.propose({
          requestKey: "link-fails",
          captain,
          displayName: "Unlinked Crew",
          brief: "Build it.",
          seats: [
            {
              workspace: { type: "shared" as const },
              seat: "maker",
              agentId: "builder",
              reason: "Builds",
            },
          ],
        });
        yield* Ref.set(attachFailure, true);
        // The launch report finds its Crew through the link, so a swallowed failure would launch
        // seats the Captain is never told about; the approval fails instead, before any spawn.
        const failed = yield* gate
          .resolve({ proposalId: opened.proposal.id, decision: "approve" })
          .pipe(Effect.flip);
        assert.equal(failed._tag, "CrewLaunchOperationError");
        assert.include(failed.message, `linking proposal ${opened.proposal.id}`);
        const after = (yield* proposals.read(opened.proposal.id))!;
        assert.notEqual(after.status, "approved");
        assert.isNull(after.crewInstanceId);
        assert.deepStrictEqual(yield* Ref.get(watched), []);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "an approval whose request is interrupted after the Crew is recorded still launches and reports",
  () =>
    Effect.gen(function* () {
      const { layer, slowSpawn, watched } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const proposals = yield* AgentCrewProposalService;
        const crews = yield* AgentCrewInstanceService;
        const opened = yield* gate.propose({
          requestKey: "client-left",
          captain,
          displayName: "Slow spawn",
          brief: "Build it.",
          seats: [
            {
              workspace: { type: "shared" as const },
              seat: "maker",
              agentId: "builder",
              reason: "Builds",
            },
          ],
        });
        const approving = yield* gate
          .resolve({ proposalId: opened.proposal.id, decision: "approve" })
          .pipe(Effect.forkChild);
        yield* Deferred.await(slowSpawn.recorded);
        // The client disconnects while seats spawn: the RPC server interrupts its request fiber.
        const leaving = yield* Fiber.interrupt(approving).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(slowSpawn.release, undefined);
        yield* Fiber.join(leaving);
        const after = (yield* proposals.read(opened.proposal.id))!;
        assert.equal(after.status, "approved");
        const crew = (yield* crews.read(after.crewInstanceId!))!;
        assert.deepStrictEqual(
          crew.members.map(({ seatName }) => seatName),
          ["maker"],
        );
        // The approved launch ran to its report rather than stopping with the request.
        assert.deepStrictEqual(yield* Ref.get(watched), [opened.proposal.id]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "a Crew whose approval failed after it was recorded takes no added member until the card is resolved",
  () =>
    Effect.gen(function* () {
      const { layer, attachFailure, resolveFailure } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const crews = yield* AgentCrewInstanceService;
        const proposals = yield* AgentCrewProposalService;
        const seat = (name: string) => ({
          workspace: { type: "shared" as const },
          seat: name,
          agentId: "builder",
          reason: `Does the ${name} work`,
        });
        // The link write fails, or the link lands and the resolution write fails: either way the
        // Crew is on record and its card is still open.
        for (const failure of [attachFailure, resolveFailure]) {
          const [requestKey, maker] =
            failure === attachFailure ? ["unlinked", "maker"] : ["unresolved", "fixer"];
          const opened = yield* gate.propose({
            requestKey,
            captain,
            displayName: "Invoice Export Crew",
            brief: "Export invoices.",
            seats: [seat(maker)],
          });
          yield* Ref.set(failure, true);
          yield* gate
            .resolve({ proposalId: opened.proposal.id, decision: "approve" })
            .pipe(Effect.flip);
          yield* Ref.set(failure, false);
          const crewInstanceId = spawnCrewInstanceId({
            providerSessionId: CREW_PROPOSAL_SESSION,
            requestKey: opened.proposal.id,
          });
          assert.isNotNull(yield* crews.read(crewInstanceId));

          // A member added now would outlive a decline, or drop off a renamed roster, unstopped.
          const addDocs = gate.requestMember({
            requestKey: `${requestKey}-docs`,
            captain,
            crewInstanceId,
            seat: seat("docs"),
            brief: null,
          });
          const refused = yield* addDocs.pipe(Effect.flip);
          assert.equal(refused._tag, "CrewProposalRequestError");
          assert.include(refused.message, "still waiting for the person to approve");
          assert.isNull(
            yield* proposals.read(
              lifecycleId({
                kind: "crew",
                operation: "proposal",
                providerSessionId: CREW_PROPOSAL_SESSION,
                requestKey: `${requestKey}-docs`,
              }),
            ),
          );
          assert.deepStrictEqual(
            (yield* crews.read(crewInstanceId))!.members.map(({ seatName }) => seatName),
            [maker],
          );

          if (failure === attachFailure) {
            // Declining the card retires the Crew, so the same request still adds nobody.
            yield* gate.resolve({ proposalId: opened.proposal.id, decision: "decline" });
            assert.isNotNull((yield* crews.read(crewInstanceId))!.archivedAt);
            const retried = yield* addDocs.pipe(Effect.flip);
            assert.equal(retried._tag, "CrewProposalRequestError");
            assert.include(retried.message, "You command no live crew");
          } else {
            // Once the card is approved, the same request adds the member.
            yield* gate.resolve({ proposalId: opened.proposal.id, decision: "approve" });
            const added = yield* addDocs;
            assert.equal(added.proposal.status, "approved");
          }
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "an automatic roster whose approval failed after it was recorded sends its Captain back to propose",
  () =>
    Effect.gen(function* () {
      const { layer, attachFailure } = yield* fixtureWithSettings({ crewAutoApprove: true });
      yield* Effect.gen(function* () {
        const gate = yield* CrewProposalService;
        const crews = yield* AgentCrewInstanceService;
        const seat = (name: string) => ({
          workspace: { type: "shared" as const },
          seat: name,
          agentId: "builder",
          reason: `Does the ${name} work`,
        });
        const roster = {
          requestKey: "automatic-unlinked",
          captain,
          displayName: "Invoice Export Crew",
          brief: "Export invoices.",
          seats: [seat("maker")],
        };
        yield* Ref.set(attachFailure, true);
        yield* gate.propose(roster).pipe(Effect.flip);
        yield* Ref.set(attachFailure, false);
        const crewInstanceId = spawnCrewInstanceId({
          providerSessionId: CREW_PROPOSAL_SESSION,
          requestKey: lifecycleId({
            kind: "crew",
            operation: "proposal",
            providerSessionId: CREW_PROPOSAL_SESSION,
            requestKey: roster.requestKey,
          }),
        });
        assert.isNotNull(yield* crews.read(crewInstanceId));

        // No card reaches the person, so the refusal sends the Captain to finish the start itself.
        const addDocs = gate.requestMember({
          requestKey: "automatic-unlinked-docs",
          captain,
          crewInstanceId,
          seat: seat("docs"),
          brief: null,
        });
        const refused = yield* addDocs.pipe(Effect.flip);
        assert.equal(refused._tag, "CrewProposalRequestError");
        assert.include(refused.message, "didn't finish starting");
        assert.notInclude(refused.message, "approve");

        const started = yield* gate.propose(roster);
        assert.equal(started.proposal.status, "approved");
        assert.equal(started.instance!.id, crewInstanceId);
        const added = yield* addDocs;
        assert.equal(added.proposal.status, "approved");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("a roster left open while its Captain was archived is refused, and still declines", () =>
  Effect.gen(function* () {
    const { layer, archivedThreads, watched } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const crews = yield* AgentCrewInstanceService;
      const opened = yield* gate.propose({
        requestKey: "archived-captain",
        captain,
        displayName: "Late Crew",
        brief: "Pick up after the Captain.",
        seats: [
          {
            workspace: { type: "shared" as const },
            seat: "builder",
            agentId: "builder",
            reason: "Builds",
          },
        ],
      });
      yield* Ref.set(archivedThreads, new Set([captainThread]));

      // The card's preview and its approval both meet the refusal, naming the Captain.
      const previewed = yield* gate.preview({ proposalId: opened.proposal.id }).pipe(Effect.flip);
      assert.equal(previewed._tag, "CrewProposalRequestError");
      assert.include(previewed.message, `Captain Thread ${captainThread} is archived`);
      const refused = yield* gate
        .resolve({ proposalId: opened.proposal.id, decision: "approve", approvalToken: "stale" })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewProposalRequestError");
      assert.include(refused.message, "Unarchive the Captain");
      assert.isNull(
        yield* crews.read(
          spawnCrewInstanceId({
            providerSessionId: CREW_PROPOSAL_SESSION,
            requestKey: opened.proposal.id,
          }),
        ),
      );
      assert.lengthOf(yield* Ref.get(watched), 0);

      const declined = yield* gate.resolve({ proposalId: opened.proposal.id, decision: "decline" });
      assert.equal(declined.proposal.status, "declined");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "a roster or addition left open while its Captain was deleted is refused, and declines untold",
  () =>
    Effect.gen(function* () {
      const { layer, deletedThreads, missingThreads, notices } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const crews = yield* AgentCrewInstanceService;
        const instance = yield* seedCrew(gate, "deleted-captain-crew", 1);
        const roster = yield* gate.propose({
          requestKey: "deleted-captain",
          captain,
          displayName: "Orphan Crew",
          brief: "Nobody commands this.",
          seats: [
            {
              workspace: { type: "shared" as const },
              seat: "builder",
              agentId: "builder",
              reason: "Builds",
            },
          ],
        });
        const addition = yield* legacyAddition({
          requestKey: "deleted-captain-add",
          captain,
          crewInstanceId: instance.id,
          seat: {
            workspace: { type: "shared" as const },
            seat: "critic",
            agentId: "critic",
            reason: "Reviews",
          },
          brief: null,
        });
        yield* Ref.set(deletedThreads, new Set([captainThread]));
        const toldBefore = (yield* Ref.get(notices)).length;

        for (const proposalId of [roster.proposal.id, addition.proposal.id]) {
          const refused = yield* gate
            .resolve({ proposalId, decision: "approve" })
            .pipe(Effect.flip);
          assert.equal(refused._tag, "CrewProposalRequestError");
          assert.include(refused.message, `Captain Thread ${captainThread} has been deleted`);
        }
        assert.isNull(
          yield* crews.read(
            spawnCrewInstanceId({
              providerSessionId: CREW_PROPOSAL_SESSION,
              requestKey: roster.proposal.id,
            }),
          ),
        );
        assert.deepStrictEqual(
          (yield* crews.read(instance.id))!.members.map((member) => member.seatName),
          ["s0"],
        );

        // A Captain the store no longer holds at all reads the same way.
        yield* Ref.set(missingThreads, new Set([captainThread]));
        const gone = yield* gate
          .resolve({ proposalId: roster.proposal.id, decision: "approve" })
          .pipe(Effect.flip);
        assert.include(gone.message, `Captain ${captainId} has been deleted`);

        for (const proposalId of [roster.proposal.id, addition.proposal.id]) {
          const declined = yield* gate.resolve({ proposalId, decision: "decline" });
          assert.equal(declined.proposal.status, "declined");
        }
        assert.lengthOf(yield* Ref.get(notices), toldBefore);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

// These fixtures also exercise legacy proposals that stored a fixed playbook plan.
const codex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-09T00:00:00Z",
  availability: "available",
  slashCommands: [],
  skills: [],
  models: [
    {
      slug: "gpt-5.6-sol",
      name: "gpt-5.6-sol",
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            label: "Reasoning",
            type: "select",
            options: [{ id: "high", label: "high" }],
          },
        ],
      },
    },
  ],
};
const release = () => ({
  title: "Release",
  description: "Ship a change.",
  steps: [
    { id: "plan", title: "Plan", prompt: "Plan it.", persona: "planner" },
    { id: "build", title: "Build", prompt: "Build it." },
    { id: "review", title: "Review", prompt: "Review it." },
  ],
});
const custom = (seat: string, steps?: ReadonlyArray<string>) => ({
  workspace: { type: "shared" as const },
  seat,
  agentId: null,
  reason: `Seat ${seat}`,
  instructions: `Do the ${seat} work.`,
  ...(steps === undefined ? {} : { steps }),
});

// The Captain's tool calls go through the tools' own input schemas.
const decodeProposeCrew = Schema.decodeUnknownEffect(J5ProposeCrewInput);

const playbookFixtureWithSettings = (
  overrides: Parameters<typeof ServerSettings.layerTest>[0] = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "j5-crew-playbook-" });
    yield* fs.makeDirectory(path.join(workspaceRoot, ".j5/playbooks"), { recursive: true });
    const writePlaybook = (name: string, text: string) =>
      fs.writeFileString(path.join(workspaceRoot, ".j5/playbooks", `${name}.yaml`), text);
    yield* writePlaybook("release", stringify(release()));
    const database = NodeSqliteClient.layer({ filename: ":memory:" });
    const storage = Layer.mergeAll(crewInstanceLayer, proposalStoreLayer, ledgerLayer).pipe(
      Layer.provideMerge(database),
    );
    const context = yield* Layer.build(storage);
    yield* Effect.provide(
      Effect.gen(function* () {
        yield* runJ5A2AMigrations();
        yield* seedPlaybookOwners([captainThread]);
        yield* (yield* A2ALedger).ensureProject({
          projectId: projectId,
          createdAt: DateTime.formatIso(createdAt),
        });
      }),
      context,
    );
    const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
    // Armed, provider reads wait until two approvals have both passed validation, so they race
    // for the member store rather than one refusing in the other's wake.
    const barrier = yield* Ref.make<Deferred.Deferred<void> | null>(null);
    const arrivals = yield* Ref.make(0);
    const providers = yield* Ref.make<ReadonlyArray<ServerProvider>>([codex]);
    const captainRuntimeMode = yield* Ref.make<RuntimeMode>("full-access");
    // Set, a seat's home can't be recorded, so its launch fails after its thread exists.
    const factsFault = yield* Ref.make(false);
    // Runs before each orchestrator command lands, so a test can hold or fail one.
    const dispatchHook = yield* Ref.make<
      (command: OrchestrationV2ServerCommand) => Effect.Effect<void, OrchestratorDispatchError>
    >(() => Effect.void);
    // Runs as each unit step asks for a Crew's lock, before it waits for it.
    const lockHook = yield* Ref.make<(id: string) => Effect.Effect<void>>(() => Effect.void);
    const storedCrews = Context.get(context, AgentCrewInstanceService);
    const services = Context.add(
      context,
      AgentCrewInstanceService,
      AgentCrewInstanceService.of({
        ...storedCrews,
        serialize: <A, E, R>(id: string, effect: Effect.Effect<A, E, R>) =>
          Ref.get(lockHook).pipe(
            Effect.flatMap((hook) => hook(id)),
            Effect.andThen(storedCrews.serialize(id, effect)),
          ),
      }),
    );
    // One settings layer object, so a test's settings change reaches the launcher's model check.
    const settingsLayer = ServerSettings.layerTest(overrides);
    const layer = crewProposalLayer.pipe(
      Layer.provideMerge(settingsLayer),
      // The launcher reads approval capabilities; with no adapters it can't say.
      Layer.provideMerge(
        crewLaunchLayer.pipe(
          Layer.provide(
            Layer.succeed(
              ProviderAdapterRegistryV2,
              ProviderAdapterRegistryV2.of({
                get: () => Effect.die("unused"),
                list: () => Effect.succeed([]),
              }),
            ),
          ),
        ),
      ),
      Layer.provideMerge(agentPersonaEscalationsTestLayer()),
      Layer.provideMerge(
        crewMemberModelsLayer({
          providers: [codex],
          settingsLayer,
          projectTitle: "Billing Migration",
        }),
      ),
      Layer.provideMerge(Layer.mock(CrewLaunchReporter)({ watch: () => Effect.void })),
      Layer.provideMerge(playbookStoreTestLayer),
      Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: { isRepo: true, refName: "main" } })),
      Layer.provideMerge(
        Layer.mock(ThreadManagementService)({
          getThreadRecords: (threadId) =>
            Ref.get(captainRuntimeMode).pipe(
              Effect.map(
                (runtimeMode) =>
                  ({
                    thread:
                      threadId === captainThread
                        ? { ...thread(threadId), runtimeMode }
                        : thread(threadId),
                  }) as never,
              ),
            ),
          dispatch: (command) =>
            Ref.get(dispatchHook).pipe(
              Effect.flatMap((hook) => hook(command)),
              Effect.andThen(Ref.update(commands, (items) => [...items, command])),
              Effect.as({ events: [], effects: [] } as never),
            ),
          stopDelegatedTasks: () => Effect.void,
        }),
      ),
      Layer.provideMerge(
        Layer.mock(SpawnCompositionService)({
          recordFacts: (input) =>
            Ref.get(factsFault).pipe(
              Effect.flatMap((fault) =>
                fault
                  ? Effect.fail(
                      new A2AHomeConflictError({
                        threadId: input.threadId,
                        existingProjectId: "project:elsewhere",
                        requestedProjectId: input.projectId,
                      }),
                    )
                  : Effect.succeed({
                      home: { projectId, participantId: participantIdForThread(input.threadId) },
                      placement: {
                        projectId,
                        participantId: participantIdForThread(input.threadId),
                        provenance: input.provenance,
                        placementParentId: captainId,
                        createdEventSeq: 1,
                        updatedEventSeq: 1,
                      },
                    }),
              ),
            ),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(ProviderRegistry)({
          getProviders: Effect.gen(function* () {
            const gate = yield* Ref.get(barrier);
            if (gate !== null) {
              if ((yield* Ref.updateAndGet(arrivals, (count) => count + 1)) === 2)
                yield* Deferred.succeed(gate, undefined);
              yield* Deferred.await(gate);
            }
            return yield* Ref.get(providers);
          }),
        }),
      ),
      Layer.provideMerge(Layer.succeedContext(services)),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "j5-crew-playbook-state-" }),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const armBarrier = Effect.gen(function* () {
      yield* Ref.set(arrivals, 0);
      yield* Ref.set(barrier, yield* Deferred.make<void>());
    });
    return {
      layer,
      workspaceRoot,
      writePlaybook,
      commands,
      armBarrier,
      providers,
      captainRuntimeMode,
      factsFault,
      dispatchHook,
      lockHook,
    };
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
const playbookFixture = playbookFixtureWithSettings();

it.effect("the roster card reaches linked seats without peer services on the socket", () =>
  Effect.gen(function* () {
    const { layer } = yield* playbookFixture;
    const environmentId = EnvironmentId.make("environment:builder");
    const host = { environmentId, projectId: ProjectId.make("project:build") };
    const machine = { environmentId, label: "Builder" };
    const workspace = { type: "worktree" as const, baseRef: "main" };
    const linked = Layer.mergeAll(
      Layer.mock(ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:captain")),
      }),
      Layer.mock(PeerLinks)({
        enabled: Effect.succeed(true),
        get: () => Effect.succeedSome({ ...machine, access: "full-access" } as never),
      }),
      Layer.mock(PeerRegistryService)({
        list: () => Effect.succeed([machine] as never),
        get: () => Effect.succeed(machine as never),
        capabilities: () => Effect.succeed(ownPeerCapabilities),
      }),
      Layer.mock(PeerMcpClient)({
        call: ({ arguments: args }) => {
          const { action } = args as { action: string };
          if (action === "preview")
            return Effect.succeed({
              token: "binding",
              project: "Build",
              runtime: {
                seat: "scribe",
                modelSelection: captain.thread.modelSelection,
                runtimeMode: "full-access",
                workspace: { ...workspace, baseCommit: "a".repeat(40) },
              },
            }) as never;
          if (action === "launch")
            return Effect.succeed({ kind: "created", agent_display_name: "custom" }) as never;
          return Effect.die(`Unexpected seat action ${action}`);
        },
      }),
    );
    // The server builds these services once. The socket only receives their public methods.
    const server = yield* Layer.build(layer.pipe(Layer.provide(linked)));
    const gate = Context.get(server, CrewProposalService);
    const { proposal } = yield* gate.propose({
      requestKey: "linked-roster",
      captain,
      displayName: "Release",
      brief: "Prepare the release.",
      seats: [custom("scribe")],
    });
    const proposalId = proposal.id;
    const destinations = yield* gate.preview({ proposalId, destinations: {} });
    assert.deepStrictEqual(destinations.machines, [machine]);
    const seats = [{ ...custom("scribe"), host, workspace }];
    const preview = yield* gate.preview({ proposalId, seats });
    assert.equal(preview.seats[0]?.host?.machine, machine.label);
    const approved = yield* gate.resolve({
      proposalId,
      seats,
      decision: "approve",
      approvalToken: preview.approvalToken,
    });
    const member = approved.instance!.members[0]!;
    assert.deepStrictEqual(member.host, host);
    const route = yield* findPeerRoute(
      Context.get(server, SqlClient.SqlClient),
      member.participantId,
    );
    assert.equal(route?.environmentId, environmentId);
  }).pipe(Effect.scoped),
);

/** Proposes an ordinary release Crew; legacy step hints must be ignored. */
const proposeRelease = (
  gate: CrewProposalService["Service"],
  workspaceRoot: string,
  requestKey = "release",
) =>
  gate.propose({
    requestKey,
    captain,
    displayName: "Release Crew",
    brief: "Ship the change.",
    playbook: { name: "release", workspaceRoot },
    seats: [custom("planner", ["plan"]), custom("builder", ["build"])],
  });

it.effect(
  "approves a legacy proposal and adds and replaces members after its YAML is deleted",
  () =>
    Effect.gen(function* () {
      const { layer, workspaceRoot } = yield* playbookFixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const sql = yield* SqlClient.SqlClient;
        const opened = yield* proposeRelease(gate, workspaceRoot);
        const filename = (yield* Path.Path).join(workspaceRoot, ".j5/playbooks/release.yaml");
        yield* sql`UPDATE j5_agent_crew_proposal
        SET playbook_name = 'release', playbook_definition_path = ${filename},
          requested_seats = ${JSON.stringify([custom("planner", ["plan"]), custom("builder", ["build"])])}
        WHERE id = ${opened.proposal.id}`;
        yield* (yield* FileSystem.FileSystem).remove(filename);
        const preview = yield* gate.preview({ proposalId: opened.proposal.id });
        assert.isUndefined(preview.playbook);
        assert.deepStrictEqual(
          preview.seats.map((seat) => seat.seat),
          ["planner", "builder"],
        );
        const approved = yield* gate.resolve({
          proposalId: opened.proposal.id,
          decision: "approve",
          approvalToken: preview.approvalToken,
        });
        assert.equal(approved.proposal.status, "approved");
        const crewId = approved.instance!.id;
        const addition = yield* gate.requestMember({
          requestKey: "legacy-add",
          captain,
          crewInstanceId: crewId,
          seat: custom("reviewer", ["plan"]),
          brief: null,
        });
        assert.equal(addition.proposal.status, "approved");
        const replacement = yield* gate.requestMember({
          requestKey: "legacy-replace",
          captain,
          crewInstanceId: crewId,
          seat: { ...custom("planner-2", ["plan"]), replaces: "planner" },
          brief: null,
        });
        assert.equal(replacement.proposal.status, "approved");
        const crew = (yield* (yield* AgentCrewInstanceService).read(crewId))!;
        assert.deepStrictEqual(
          crew.members.map((member) => member.seatName),
          ["planner-2", "builder", "reviewer"],
        );
        assert.deepStrictEqual(
          crew.members.map((member) => member.playbookStepIds),
          [undefined, undefined, undefined],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect.each(["approve", "decline"] as const)(
  "replays the requested roster after %s and human edits",
  (decision) =>
    Effect.gen(function* () {
      const { layer, notices } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const store = yield* AgentCrewProposalService;
        const input = {
          requestKey: "roster-replay",
          captain,
          displayName: "Replay Crew",
          brief: "Original brief",
          seats: [custom("writer")],
        };
        const original = yield* gate.propose(input);
        const replay = yield* gate.propose(input);
        assert.equal(replay.proposal.id, original.proposal.id);
        for (const change of [
          { displayName: "Changed" },
          { brief: "Changed" },
          { seats: [{ ...input.seats[0]!, reason: "Changed" }] },
          { seats: [{ ...input.seats[0]!, instructions: "Changed" }] },
          {
            seats: [
              {
                ...input.seats[0]!,
                modelSelection: { instanceId: ProviderInstanceId.make("other"), model: "other" },
              },
            ],
          },
          {
            seats: [
              { ...input.seats[0]!, workspace: { type: "worktree" as const, baseRef: "main" } },
            ],
          },
        ]) {
          const refused = yield* gate.propose({ ...input, ...change }).pipe(Effect.flip);
          assert.equal(refused._tag, "CrewProposalRequestError");
          assert.include(refused.message, original.proposal.id);
          assert.include(refused.message, "fresh client_request_id");
        }
        assert.lengthOf(yield* store.listForCaptain(captainId), 1);
        assert.lengthOf(yield* Ref.get(notices), 0);
        const resolved = yield* gate.resolve({
          proposalId: original.proposal.id,
          decision,
          ...(decision === "approve" ? { seats: [custom("editor")] } : {}),
        });
        const noticesBefore = yield* Ref.get(notices);
        const finalReplay = yield* gate.propose(input);
        assert.equal(finalReplay.proposal.id, original.proposal.id);
        assert.equal(finalReplay.proposal.status, resolved.proposal.status);
        assert.equal(finalReplay.instance?.id ?? null, resolved.instance?.id ?? null);
        assert.deepStrictEqual(yield* Ref.get(notices), noticesBefore);
        if (decision === "approve") {
          assert.equal(finalReplay.proposal.approvedSeats?.[0]?.seat, "editor");
          const changed = yield* gate
            .propose({ ...input, seats: [custom("editor")] })
            .pipe(Effect.flip);
          assert.include(changed.message, "different request");
        }
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each(["approve", "decline"] as const)(
  "replays a pending addition after %s with the original crew and omitted brief",
  (decision) =>
    Effect.gen(function* () {
      const { layer, notices } = yield* fixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const firstCrew = yield* seedCrew(gate, "first-crew", 1);
        const secondCrew = yield* seedCrew(gate, "second-crew", 1);
        const input = {
          requestKey: "addition-replay",
          captain,
          crewInstanceId: firstCrew.id,
          brief: null,
          seat: custom("writer"),
        };
        const original = yield* legacyAddition(input);
        assert.equal(original.proposal.brief, firstCrew.brief);
        for (const change of [
          { crewInstanceId: secondCrew.id },
          { brief: "Changed" },
          { seat: { ...input.seat, reason: "Changed" } },
          { seat: { ...input.seat, instructions: "Changed" } },
          { seat: { ...input.seat, workspace: { type: "worktree" as const, baseRef: "main" } } },
        ]) {
          const refused = yield* gate.requestMember({ ...input, ...change }).pipe(Effect.flip);
          assert.equal(refused._tag, "CrewProposalRequestError");
          assert.include(refused.message, original.proposal.id);
          assert.include(refused.message, firstCrew.id);
          assert.include(refused.message, "fresh client_request_id");
        }
        const resolved = yield* gate.resolve({
          proposalId: original.proposal.id,
          decision,
          ...(decision === "approve" ? { seats: [custom("editor")] } : {}),
        });
        const noticesBefore = yield* Ref.get(notices);
        const replay = yield* gate.requestMember(input);
        assert.equal(replay.proposal.id, original.proposal.id);
        assert.equal(replay.proposal.status, resolved.proposal.status);
        assert.equal(replay.instance?.id, firstCrew.id);
        assert.deepStrictEqual(yield* Ref.get(notices), noticesBefore);
        assert.lengthOf(yield* (yield* AgentCrewProposalService).listForCaptain(captainId), 3);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("replays an automatic addition with the original crew and omitted brief", () =>
  Effect.gen(function* () {
    const { layer, notices } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = withPreview(yield* CrewProposalService);
      const firstCrew = yield* seedCrew(gate, "first-crew", 1);
      const secondCrew = yield* seedCrew(gate, "second-crew", 1);
      const input = {
        requestKey: "addition-replay",
        captain,
        crewInstanceId: firstCrew.id,
        brief: null,
        seat: custom("writer"),
      };
      const original = yield* gate.requestMember(input);
      assert.equal(original.proposal.status, "approved");
      assert.equal(original.proposal.brief, firstCrew.brief);
      for (const change of [
        { crewInstanceId: secondCrew.id },
        { brief: "Changed" },
        { seat: { ...input.seat, reason: "Changed" } },
        { seat: { ...input.seat, instructions: "Changed" } },
        { seat: { ...input.seat, workspace: { type: "worktree" as const, baseRef: "main" } } },
      ]) {
        const refused = yield* gate.requestMember({ ...input, ...change }).pipe(Effect.flip);
        assert.equal(refused._tag, "CrewProposalRequestError");
        assert.include(refused.message, original.proposal.id);
        assert.include(refused.message, firstCrew.id);
        assert.include(refused.message, "fresh client_request_id");
      }
      const noticesBefore = yield* Ref.get(notices);
      const replay = yield* gate.requestMember(input);
      assert.equal(replay.proposal.id, original.proposal.id);
      assert.equal(replay.proposal.status, "approved");
      assert.equal(replay.instance?.id, firstCrew.id);
      assert.lengthOf(replay.instance!.members, 2);
      assert.deepStrictEqual(yield* Ref.get(notices), noticesBefore);
      assert.lengthOf(yield* (yield* AgentCrewProposalService).listForCaptain(captainId), 3);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "an identical roster retry survives a disabled persona, while a fresh request is still validated",
  () =>
    Effect.gen(function* () {
      const { layer } = yield* fixture;
      yield* Effect.gen(function* () {
        const stateDir = yield* seedPersonas([{ id: "replay-persona", enabled: true }]);
        const library = createAgentPersonaLibrary({
          fs: yield* FileSystem.FileSystem,
          path: yield* Path.Path,
          stateDir,
        });
        const gate = yield* CrewProposalService;
        const input = {
          requestKey: "persona-replay",
          captain,
          displayName: "Persona Crew",
          brief: "Original",
          seats: [{ ...custom("writer"), agentId: "replay-persona" }],
        };
        const original = yield* gate.propose(input);
        yield* library.setEnabled("replay-persona", false);
        assert.equal((yield* gate.propose(input)).proposal.id, original.proposal.id);
        const fresh = yield* gate
          .propose({ ...input, requestKey: "fresh-persona" })
          .pipe(Effect.flip);
        assert.equal(fresh._tag, "CrewLaunchSeatUnavailableError");
        assert.include(fresh.message, "[persona_disabled] Persona replay-persona is disabled");
        const corrected = yield* gate.propose({
          ...input,
          requestKey: "fresh-persona",
          seats: [custom("writer")],
        });
        assert.notEqual(corrected.proposal.id, original.proposal.id);
        const changed = yield* gate.propose({ ...input, brief: "Changed" }).pipe(Effect.flip);
        assert.include(changed.message, "different request");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("a seat naming an invalid persona is told how to repair it, not that it's missing", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = path.join(stateDir, "personas");
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFileString(
        path.join(folder, "broken.yaml"),
        stringify({ ...BUILT_IN_AGENT_PERSONAS.scout, id: "broken-persona", access: "diagnostic" }),
      );
      const refused = yield* (yield* CrewProposalService)
        .propose({
          requestKey: "invalid-persona",
          captain,
          displayName: "Invalid Crew",
          brief: "Inspect",
          seats: [{ ...custom("checker"), agentId: "broken-persona" }],
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchSeatUnavailableError");
      if (refused._tag !== "CrewLaunchSeatUnavailableError") return;
      assert.equal(refused.blockCode, "persona_invalid");
      assert.include(refused.message, "broken.yaml");
      assert.include(refused.message, AGENT_PERSONA_ACCESS_REPAIR);
      // The Captain's ask about it carries J5's record, with nothing an Owner could grant.
      const escalationId = /escalation_id: (escalation-[0-9a-f-]+)/.exec(refused.message)![1]!;
      const escalations = yield* AgentPersonaEscalations;
      yield* escalations.linkAsk({ escalationId, exchangeId: "exchange:invalid-persona" });
      assert.include(
        (yield* escalations.grantable("exchange:invalid-persona").pipe(Effect.flip)).message,
        "can't be allowed once",
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { kind: "roster", different: false },
  { kind: "roster", different: true },
  { kind: "addition", different: false },
  { kind: "addition", different: true },
] as const)(
  "concurrent $kind requests (different=$different) retain one proposal and compare the winning row",
  ({ kind, different }) =>
    Effect.gen(function* () {
      const { layer } = yield* fixtureWithDatabase(":memory:");
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const crew = kind === "addition" ? yield* seedCrew(gate, "nearly-full", 11) : null;
        const call = (brief: string) =>
          kind === "roster"
            ? gate.propose({
                requestKey: "same-key",
                captain,
                displayName: "Concurrent Crew",
                brief,
                seats: [custom("writer")],
              })
            : gate.requestMember({
                requestKey: "same-key",
                captain,
                crewInstanceId: crew!.id,
                brief,
                seat: custom("writer"),
              });
        // The proposal's lock serializes same-key requests; the second reads the first's stored row.
        const results = yield* Effect.all(
          [
            call("Original").pipe(Effect.result),
            call(different ? "Changed" : "Original").pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        const successes = results.filter(Result.isSuccess);
        const failures = results.filter(Result.isFailure);
        assert.lengthOf(successes, different ? 1 : 2);
        assert.lengthOf(failures, different ? 1 : 0);
        const original = successes[0]!.success.proposal;
        if (different) {
          assert.equal(failures[0]?.failure._tag, "CrewProposalRequestError");
          assert.include(failures[0]!.failure.message, original.id);
          assert.include(failures[0]!.failure.message, "fresh client_request_id");
          if (crew !== null) assert.include(failures[0]!.failure.message, crew.id);
        }
        const proposals = yield* (yield* AgentCrewProposalService).listForCaptain(captainId);
        assert.lengthOf(proposals, kind === "addition" ? 2 : 1);
        assert.lengthOf(
          proposals.filter((proposal) => proposal.id === original.id),
          1,
        );
        const replay =
          original.kind === "roster"
            ? yield* gate.propose({
                requestKey: "same-key",
                captain,
                displayName: "Concurrent Crew",
                brief: original.brief,
                seats: [custom("writer")],
              })
            : yield* gate.requestMember({
                requestKey: "same-key",
                captain,
                crewInstanceId: crew!.id,
                brief: original.brief,
                seat: custom("writer"),
              });
        assert.equal(replay.proposal.id, original.id);
        if (crew !== null)
          assert.lengthOf((yield* (yield* AgentCrewInstanceService).read(crew.id))!.members, 12);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect.each(["roster", "addition"] as const)(
  "replays a committed %s after a lost response and database reopen",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), "crew-replay.sqlite");
      const failResponse = yield* Ref.make(false);
      const loseResponse = Ref.get(failResponse).pipe(
        Effect.flatMap((fail) =>
          fail
            ? Effect.fail(
                new SqlError({
                  reason: new UnknownError({ cause: new Error("response lost after commit") }),
                }),
              )
            : Effect.void,
        ),
      );
      const saved = yield* Effect.scoped(
        Effect.gen(function* () {
          const { layer } = yield* fixtureWithDatabase(filename, {
            afterCreate: loseResponse,
            afterAdmit: loseResponse,
          });
          return yield* Effect.gen(function* () {
            const gate = withPreview(yield* CrewProposalService);
            const crew = kind === "addition" ? yield* seedCrew(gate, "persisted-crew", 1) : null;
            const request = {
              requestKey: "persisted-request",
              captain,
              displayName: "Persisted Crew",
              brief: "Original persisted brief",
              seats: [custom("writer")],
            };
            const memberRequest = {
              requestKey: request.requestKey,
              captain,
              crewInstanceId: crew?.id ?? null,
              brief: null,
              seat: custom("writer"),
            };
            yield* Ref.set(failResponse, true);
            const failure = yield* (
              kind === "roster" ? gate.propose(request) : gate.requestMember(memberRequest)
            ).pipe(Effect.flip);
            assert.equal(failure._tag, "CrewProposalOperationError");
            assert.include(failure.message, "recording the proposal");
            const rows = yield* (yield* AgentCrewProposalService).listForCaptain(captainId);
            const original = rows.find((proposal) => proposal.kind === kind)!;
            assert.isDefined(original);
            assert.equal(original.status, "open");
            assert.lengthOf(rows, kind === "roster" ? 1 : 2);
            return { original, request, memberRequest };
          }).pipe(Effect.provide(layer));
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { layer, notices } = yield* fixtureWithDatabase(filename, {
            beforeCreate: Effect.die(
              new Error("A persisted retry must read the original instead of creating again"),
            ),
            beforeAdmit: Effect.die(
              new Error("A persisted retry must read the original instead of admitting again"),
            ),
          });
          yield* Effect.gen(function* () {
            const gate = yield* CrewProposalService;
            const replay =
              kind === "roster"
                ? yield* gate.propose(saved.request)
                : yield* gate.requestMember(saved.memberRequest);
            assert.equal(replay.proposal.id, saved.original.id);
            assert.equal(replay.proposal.brief, saved.original.brief);
            const changed = yield* (
              kind === "roster"
                ? gate.propose({ ...saved.request, brief: "Changed" })
                : gate.requestMember({ ...saved.memberRequest, brief: "Changed" })
            ).pipe(Effect.flip);
            assert.equal(changed._tag, "CrewProposalRequestError");
            assert.include(changed.message, saved.original.id);
            assert.include(changed.message, "fresh client_request_id");
            assert.lengthOf(yield* Ref.get(notices), 0);
            assert.lengthOf(
              yield* (yield* AgentCrewProposalService).listForCaptain(captainId),
              kind === "roster" ? 1 : 2,
            );
          }).pipe(Effect.provide(layer));
        }),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("validation refusals leave proposal retry keys available for a corrected request", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = withPreview(yield* CrewProposalService);
      const roster = {
        requestKey: "corrected-roster",
        captain,
        displayName: "Corrected Crew",
        brief: "Original",
        seats: [{ ...custom("writer"), instructions: undefined }],
      };
      const refused = yield* gate.propose(roster).pipe(Effect.flip);
      assert.equal(refused._tag, "CrewProposalRequestError");
      assert.include(refused.message, "instructions");
      assert.lengthOf(yield* (yield* AgentCrewProposalService).listForCaptain(captainId), 0);
      const opened = yield* gate.propose({ ...roster, seats: [custom("writer")] });
      const approved = yield* gate.resolve({ proposalId: opened.proposal.id, decision: "approve" });
      const addition = {
        requestKey: "corrected-addition",
        captain,
        crewInstanceId: approved.instance!.id,
        brief: null,
        seat: custom("writer"),
      };
      const duplicate = yield* gate.requestMember(addition).pipe(Effect.flip);
      assert.equal(duplicate._tag, "CrewProposalRequestError");
      assert.include(duplicate.message, "already has a seat");
      const corrected = yield* gate.requestMember({ ...addition, seat: custom("editor") });
      assert.equal(corrected.proposal.requestedSeats[0]?.seat, "editor");
      assert.lengthOf(yield* (yield* AgentCrewProposalService).listForCaptain(captainId), 2);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("compares normalized workspace defaults while preserving requested roster order", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const input = {
        requestKey: "normalized-roster",
        captain,
        displayName: "Workspace Crew",
        brief: "Original",
        seats: [
          { ...custom("writer"), workspace: { type: "worktree" as const, baseRef: "main" } },
          {
            ...custom("editor"),
            workspace: {
              type: "existing_worktree" as const,
              worktreePath: "/repo-worktrees/editor/",
            },
          },
        ],
      };
      const original = yield* gate.propose(input);
      const replay = yield* gate.propose({
        ...input,
        seats: [
          {
            ...input.seats[0]!,
            workspace: { type: "worktree", baseRef: "main", startFromOrigin: false },
          },
          {
            ...input.seats[1]!,
            workspace: { type: "existing_worktree", worktreePath: "/repo-worktrees/editor" },
          },
        ],
      });
      assert.equal(replay.proposal.id, original.proposal.id);
      const reordered = yield* gate
        .propose({ ...input, seats: input.seats.toReversed() })
        .pipe(Effect.flip);
      assert.equal(reordered._tag, "CrewProposalRequestError");
      assert.include(reordered.message, original.proposal.id);
      assert.lengthOf(yield* (yield* AgentCrewProposalService).listForCaptain(captainId), 1);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("identical richly populated custom seats replay after their stored JSON round trip", () =>
  Effect.gen(function* () {
    const { layer } = yield* playbookFixture;
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const input = yield* decodeProposeCrew({
        name: "Rich Replay",
        brief: "Preserve every seat choice",
        seats: [
          {
            seat: "writer",
            reason: "Write the implementation",
            instructions: "Keep the launch choices exactly as requested.",
            model_selection: {
              instanceId: "codex",
              model: "gpt-5.6-sol",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            runtime_mode: "approval-required",
            workspace: {
              type: "worktree",
              base_ref: "main",
              branch: "feature/replay",
              start_from_origin: false,
            },
          },
        ],
      });
      const request = {
        requestKey: "rich-replay",
        captain,
        displayName: input.name,
        brief: input.brief,
        seats: input.seats.map(crewSeatFromInput),
      };
      const original = yield* gate.propose(request);
      const stored = yield* (yield* AgentCrewProposalService).read(original.proposal.id);
      assert.deepStrictEqual(stored?.requestedSeats[0]?.modelSelection?.options, [
        { id: "reasoningEffort", value: "high" },
      ]);
      const replay = yield* gate.propose(request);
      assert.deepStrictEqual(replay.proposal, original.proposal);
      assert.lengthOf(yield* (yield* AgentCrewProposalService).listForCaptain(captainId), 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("auto-approves a roster once and keeps each seat's requested access", () =>
  Effect.gen(function* () {
    const { layer, watched } = yield* fixtureWithSettings({ crewAutoApprove: true });
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const input = {
        requestKey: "automatic-roster",
        captain,
        displayName: "Automatic",
        brief: "Review",
        seats: [
          {
            workspace: { type: "shared" as const },
            seat: "reviewer",
            agentId: null,
            reason: "Review",
            instructions: "Review the change",
            runtimeMode: "approval-required" as const,
          },
        ],
      };
      const [first, duplicate] = yield* Effect.all([gate.propose(input), gate.propose(input)], {
        concurrency: "unbounded",
      });
      assert.equal(first.proposal.status, "approved");
      assert.equal(first.proposal.approvalMode, "automatic");
      assert.equal(first.proposal.approvedSeats![0]!.runtimeMode, "approval-required");
      assert.equal(first.instance!.id, duplicate.instance!.id);
      assert.lengthOf(yield* (yield* AgentCrewProposalService).listOpen(), 0);
      yield* settings.updateSettings({ crewAutoApprove: false });
      const replay = yield* gate.propose(input);
      assert.equal(replay.proposal.status, "approved");
      assert.equal(replay.instance!.id, first.instance!.id);
      assert.deepStrictEqual(yield* Ref.get(watched), [first.proposal.id]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("project approval overrides beat the environment setting in both directions", () =>
  Effect.gen(function* () {
    for (const global of [false, true]) {
      const { layer } = yield* fixtureWithSettings({
        crewAutoApprove: global,
        projectSettingsOverrides: { [captain.thread.projectId]: { crewAutoApprove: !global } },
      });
      yield* Effect.gen(function* () {
        const gate = yield* CrewProposalService;
        const outcome = yield* gate.propose({
          requestKey: `override-${global}`,
          captain,
          displayName: "Override",
          brief: "Review",
          seats: [
            {
              workspace: { type: "shared" as const },
              seat: "scout",
              agentId: "scout",
              reason: "Inspect",
            },
          ],
        });
        assert.equal(outcome.proposal.status, global ? "open" : "approved");
      }).pipe(Effect.provide(layer));
    }
  }).pipe(Effect.scoped),
);

it.effect("turning on auto-approval leaves an existing human proposal open on retry", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const input = {
        requestKey: "existing-human",
        captain,
        displayName: "Human",
        brief: "Inspect",
        seats: [
          {
            workspace: { type: "shared" as const },
            seat: "scout",
            agentId: "scout",
            reason: "Inspect",
          },
        ],
      };
      const first = yield* gate.propose(input);
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        crewAutoApprove: true,
      });
      const replay = yield* gate.propose(input);
      assert.equal(replay.proposal.id, first.proposal.id);
      assert.equal(replay.proposal.status, "open");
      assert.isNull(replay.instance);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "holds an automatic roster's and an addition's custom seats to the Captain's access, not a card the person approves",
  () =>
    Effect.gen(function* () {
      const { layer, commands, captainRuntimeMode } = yield* playbookFixtureWithSettings({
        crewAutoApprove: true,
      });
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const supervised = {
          ...captain,
          thread: { ...captain.thread, runtimeMode: "approval-required" as const },
        };
        yield* Ref.set(captainRuntimeMode, "approval-required");
        const created = (seat: string) =>
          Ref.get(commands).pipe(
            Effect.map((all) =>
              all
                .flatMap((command) => (command.type === "thread.create" ? [command] : []))
                .find((command) => command.title === seat),
            ),
          );
        const aboveCaptain =
          "would run with Full access, which is broader than the Supervised its caller runs with";

        const above = yield* gate
          .propose({
            requestKey: "capped-roster",
            captain: supervised,
            displayName: "Capped",
            brief: "Inspect",
            seats: [{ ...custom("scribe"), runtimeMode: "full-access" as const }],
          })
          .pipe(Effect.flip);
        assert.include(above.message, `Custom seat scribe ${aboveCaptain}`);

        // With no access named, the seat gets the Captain's.
        const launched = yield* gate.propose({
          requestKey: "capped-default",
          captain: supervised,
          displayName: "Default",
          brief: "Inspect",
          seats: [custom("scribe")],
        });
        assert.equal(launched.proposal.status, "approved");
        assert.equal((yield* created("scribe"))?.runtimeMode, "approval-required");

        const addition = yield* gate
          .requestMember({
            requestKey: "capped-addition",
            captain: supervised,
            crewInstanceId: launched.instance!.id,
            seat: { ...custom("helper"), runtimeMode: "full-access" as const },
            brief: null,
          })
          .pipe(Effect.flip);
        assert.include(addition.message, `Custom seat helper ${aboveCaptain}`);

        // A roster the person approves keeps today's Full access default.
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          crewAutoApprove: false,
        });
        const asked = yield* gate.propose({
          requestKey: "card-roster",
          captain: supervised,
          displayName: "Card",
          brief: "Inspect",
          seats: [custom("notes")],
        });
        assert.equal(asked.proposal.status, "open");
        yield* gate.resolve({ proposalId: asked.proposal.id, decision: "approve" });
        assert.equal((yield* created("notes"))?.runtimeMode, "full-access");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("refuses a signed-out provider before recording an automatic launch or addition", () =>
  Effect.gen(function* () {
    const { layer, providers, commands } = yield* playbookFixtureWithSettings({
      crewAutoApprove: true,
    });
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const store = yield* AgentCrewProposalService;
      const input = {
        requestKey: "sign-in-roster",
        captain,
        displayName: "Sign in",
        brief: "Inspect",
        seats: [custom("scout")],
      };
      yield* Ref.set(providers, [{ ...codex, auth: { status: "unauthenticated" } }]);
      const refused = yield* gate.propose(input).pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchSeatUnavailableError");
      assert.include(refused.message, "scout");
      assert.include(refused.message, "signed out");
      assert.lengthOf(yield* store.listForCaptain(captainId), 0);
      yield* Ref.set(providers, [codex]);
      const launched = yield* gate.propose(input);
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        crewAutoApprove: false,
      });
      const commandsBefore = (yield* Ref.get(commands)).length;
      yield* Ref.set(providers, [{ ...codex, auth: { status: "unauthenticated" } }]);
      const addition = yield* gate
        .requestMember({
          requestKey: "sign-in-addition",
          captain,
          crewInstanceId: launched.instance!.id,
          seat: custom("reviewer"),
          brief: null,
        })
        .pipe(Effect.flip);
      assert.include(addition.message, "reviewer");
      assert.include(addition.message, "signed out");
      assert.lengthOf(yield* store.listForCaptain(captainId), 1);
      assert.lengthOf(
        (yield* (yield* AgentCrewInstanceService).read(launched.instance!.id))!.members,
        1,
      );
      assert.lengthOf(yield* Ref.get(commands), commandsBefore);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

const codexSol = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" };

it.effect("refuses a model off the list before recording an automatic launch or addition", () =>
  Effect.gen(function* () {
    const { layer, commands } = yield* playbookFixtureWithSettings({
      crewAutoApprove: true,
      crewMemberModels: [],
    });
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const store = yield* AgentCrewProposalService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const input = {
        requestKey: "model-roster",
        captain,
        displayName: "Models",
        brief: "Inspect",
        seats: [custom("scout")],
      };
      // The Captain's own model is what the custom seat inherits, and nothing is checked.
      const refused = yield* gate.propose(input).pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      assert.include(refused.message, "scout");
      assert.include(refused.message, "Models for custom members in Agent Setup");
      assert.lengthOf(yield* store.listForCaptain(captainId), 0);
      assert.lengthOf(yield* Ref.get(commands), 0);
      yield* settings.updateSettings({ crewMemberModels: [codexSol] });
      const launched = yield* gate.propose(input);
      assert.equal(launched.proposal.status, "approved");
      yield* settings.updateSettings({ crewMemberModels: [] });
      const commandsBefore = (yield* Ref.get(commands)).length;
      const addition = yield* gate
        .requestMember({
          requestKey: "model-addition",
          captain,
          crewInstanceId: launched.instance!.id,
          seat: custom("reviewer"),
          brief: null,
        })
        .pipe(Effect.flip);
      assert.equal(addition._tag, "CrewLaunchModelNotEligibleError");
      assert.lengthOf(
        (yield* (yield* AgentCrewInstanceService).read(launched.instance!.id))!.members,
        1,
      );
      assert.lengthOf(yield* Ref.get(commands), commandsBefore);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a retry of an accepted launch or addition is not held to a list saved since", () =>
  Effect.gen(function* () {
    const { layer, commands } = yield* playbookFixtureWithSettings({ crewAutoApprove: true });
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const input = {
        requestKey: "accepted-roster",
        captain,
        displayName: "Accepted",
        brief: "Inspect",
        seats: [custom("scout")],
      };
      const launched = yield* gate.propose(input);
      const addition = {
        requestKey: "accepted-addition",
        captain,
        crewInstanceId: launched.instance!.id,
        seat: custom("reviewer"),
        brief: null,
      };
      const added = yield* gate.requestMember(addition);
      const commandsBefore = (yield* Ref.get(commands)).length;
      // The person saves a list that leaves out the model both seats already run on.
      yield* settings.updateSettings({ crewMemberModels: [] });
      const replayedLaunch = yield* gate.propose(input);
      const replayedAddition = yield* gate.requestMember(addition);
      assert.equal(replayedLaunch.proposal.id, launched.proposal.id);
      assert.equal(replayedAddition.proposal.id, added.proposal.id);
      assert.lengthOf(yield* Ref.get(commands), commandsBefore);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a preview refuses a seat whose model is off the list until it is checked", () =>
  Effect.gen(function* () {
    const { layer } = yield* playbookFixtureWithSettings({ crewMemberModels: [] });
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const opened = yield* gate.propose({
        requestKey: "model-preview",
        captain,
        displayName: "Preview",
        brief: "Inspect",
        seats: [custom("scout")],
      });
      assert.equal(opened.proposal.status, "open");
      const refused = yield* gate.preview({ proposalId: opened.proposal.id }).pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      yield* settings.updateSettings({ crewMemberModels: [codexSol] });
      const preview = yield* gate.preview({ proposalId: opened.proposal.id });
      assert.equal(preview.seats[0]?.modelSelection.model, "gpt-5.6-sol");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "direct additions preserve supervised access and launch only once on concurrent retries",
  () =>
    Effect.gen(function* () {
      const { layer, commands } = yield* playbookFixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const opened = yield* gate.propose({
          requestKey: "supervised-crew",
          captain,
          displayName: "Supervised",
          brief: "Inspect",
          seats: [custom("builder")],
        });
        const crew = (yield* gate.resolve({ proposalId: opened.proposal.id, decision: "approve" }))
          .instance!;
        const input = {
          requestKey: "supervised-addition",
          captain,
          crewInstanceId: crew.id,
          seat: { ...custom("reviewer"), runtimeMode: "approval-required" as const },
          brief: null,
        };
        const outcomes = yield* Effect.all([gate.requestMember(input), gate.requestMember(input)], {
          concurrency: "unbounded",
        });
        assert.equal(outcomes[0]!.proposal.status, "approved");
        assert.equal(outcomes[0]!.proposal.id, outcomes[1]!.proposal.id);
        assert.lengthOf(outcomes[1]!.instance!.members, 2);
        const starts = (yield* Ref.get(commands)).filter(
          (command) => command.type === "thread.create" && command.title === "reviewer",
        );
        assert.lengthOf(starts, 1);
        assert.equal(
          starts[0]?.type === "thread.create" ? starts[0].runtimeMode : null,
          "approval-required",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "an approved edit replaces the persona's instructions and leaves what the agent filed alone",
  () =>
    Effect.gen(function* () {
      const { layer, commands } = yield* playbookFixture;
      yield* Effect.gen(function* () {
        const gate = withPreview(yield* CrewProposalService);
        const library = yield* makeAgentPersonaLibrary;
        const { stateDir } = yield* ServerConfig;
        yield* createAgentPersonaLibrary({
          fs: yield* FileSystem.FileSystem,
          path: yield* Path.Path,
          stateDir,
        }).createPersona({
          id: "surveyor",
          displayName: "Surveyor",
          description: "Looks around.",
          instructions: "Survey the whole repository.",
          access: "read-only",
          modelRoute: [
            {
              driver: ProviderDriverKind.make("codex"),
              model: "gpt-5.6-sol",
              reasoningEffort: "high",
            },
            {
              driver: ProviderDriverKind.make("claudeAgent"),
              model: "claude-opus-5-5",
              reasoningEffort: "high",
            },
          ],
        });
        const filed = {
          workspace: { type: "shared" as const },
          seat: "surveyor",
          agentId: "surveyor",
          reason: "Looks around",
        };
        const request = {
          requestKey: "persona-edit",
          captain,
          displayName: "Persona edit",
          brief: "Look around.",
          seats: [filed],
        };
        const opened = yield* gate.propose(request);
        yield* gate.resolve({
          proposalId: opened.proposal.id,
          decision: "approve",
          seats: [{ ...filed, personaInstructions: "Only read the README." }],
        });

        const stored = yield* (yield* AgentCrewProposalService).read(opened.proposal.id);
        assert.notProperty(stored!.requestedSeats[0]!, "personaInstructions");
        assert.equal(stored!.approvedSeats![0]!.personaInstructions, "Only read the README.");
        // What the agent filed still replays, whatever the person later changed.
        assert.equal((yield* gate.propose(request)).proposal.id, opened.proposal.id);

        const created = (yield* Ref.get(commands)).find(
          (command) => command.type === "thread.create",
        );
        assert.equal(created?.type, "thread.create");
        const runtime = yield* resolveAgentPersonaRuntime(
          { agentPersonaAssignment: created!.agentPersonaAssignment!, runtimeMode: "full-access" },
          library,
        );
        assert.include(runtime.agentPersonaInstructions!, "Only read the README.");
        assert.notInclude(runtime.agentPersonaInstructions!, "Survey the whole repository.");
        const brief = (yield* Ref.get(commands)).find(
          (command) => command.type === "message.dispatch",
        );
        assert.notInclude(
          brief?.type === "message.dispatch" ? brief.text : "",
          "<seat_instructions>",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

const builderOn = (baseRef: string, seat = "builder") => ({
  ...custom(seat),
  workspace: { type: "worktree" as const, baseRef },
});

const baseCommitOf = (seat: CrewProposalSeat | undefined) =>
  seat?.workspace?.type === "worktree" ? seat.workspace.baseCommit : undefined;

it.effect("a base is pinned to its commit when proposed, and a renamed branch can't unpin it", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const store = yield* AgentCrewProposalService;
      const open = yield* gate.propose({
        requestKey: "pin-rename",
        captain,
        displayName: "Pinned",
        brief: "Build",
        seats: [builderOn("pin-rename-branch")],
      });
      const pin = fakeCommit("pin-rename-branch");
      assert.equal(baseCommitOf(open.proposal.requestedSeats[0]), pin);

      // The branch is renamed after the proposal was accepted and before it is previewed.
      repo.gone.add("pin-rename-branch");
      const shown = yield* gate.preview({ proposalId: open.proposal.id });
      const workspace = shown.seats[0]?.workspace;
      assert.equal(workspace?.type === "worktree" && workspace.baseCommit, pin);

      // It stays renamed through approval, so the commit saved on the proposal is what launches.
      const approved = yield* gate.resolve({
        proposalId: open.proposal.id,
        decision: "approve",
        approvalToken: shown.approvalToken,
      });
      assert.equal(approved.proposal.status, "approved");
      assert.equal(baseCommitOf((yield* store.read(open.proposal.id))?.approvedSeats?.[0]), pin);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a ref that resolves to nothing is refused when proposed, and stores nothing", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      repo.gone.add("pin-stale-branch");
      const roster = yield* gate
        .propose({
          requestKey: "pin-stale",
          captain,
          displayName: "Stale",
          brief: "Build",
          seats: [builderOn("pin-stale-branch")],
        })
        .pipe(Effect.flip);
      assert.equal(roster._tag, "CrewProposalRequestError");
      assert.include(roster.message, 'Seat "builder"');
      assert.include(roster.message, "'pin-stale-branch'");
      assert.include(roster.message, "Name an existing branch, tag, or commit");
      const launched = yield* gate.propose({
        requestKey: "pin-stale-crew",
        captain,
        displayName: "Crew",
        brief: "Build",
        seats: [custom("lead")],
      });
      const addition = yield* gate
        .requestMember({
          requestKey: "pin-stale-addition",
          captain,
          crewInstanceId: launched.instance?.id ?? null,
          seat: builderOn("pin-stale-branch"),
          brief: null,
        })
        .pipe(Effect.flip);
      assert.equal(addition._tag, "CrewProposalRequestError");
      const proposals = yield* (yield* AgentCrewProposalService).listForCaptain(captainId);
      assert.deepStrictEqual(
        proposals.map(({ requestedSeats }) => requestedSeats[0]?.seat),
        ["lead"],
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("editing a base resolves and previews a new commit that needs its own approval", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const store = yield* AgentCrewProposalService;
      const open = yield* gate.propose({
        requestKey: "pin-edit",
        captain,
        displayName: "Edit",
        brief: "Build",
        seats: [builderOn("pin-edit-old")],
      });
      const original = yield* gate.preview({ proposalId: open.proposal.id });
      // The card drops the saved commit when the base is edited.
      const edited = [builderOn("pin-edit-new")];
      const next = yield* gate.preview({ proposalId: open.proposal.id, seats: edited });
      const workspace = next.seats[0]?.workspace;
      assert.equal(
        workspace?.type === "worktree" && workspace.baseCommit,
        fakeCommit("pin-edit-new"),
      );
      assert.notEqual(next.approvalToken, original.approvalToken);
      const stale = yield* gate
        .resolve({
          proposalId: open.proposal.id,
          decision: "approve",
          seats: edited,
          approvalToken: original.approvalToken,
        })
        .pipe(Effect.flip);
      assert.equal(stale._tag, "CrewProposalRequestError");
      yield* gate.resolve({
        proposalId: open.proposal.id,
        decision: "approve",
        seats: edited,
        approvalToken: next.approvalToken,
      });
      assert.equal(
        baseCommitOf((yield* store.read(open.proposal.id))?.approvedSeats?.[0]),
        fakeCommit("pin-edit-new"),
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a retry keeps the original pin, and changed arguments are still a conflict", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const input = {
        requestKey: "pin-retry",
        captain,
        displayName: "Retry",
        brief: "Build",
        seats: [builderOn("pin-retry-branch")],
      };
      const first = yield* gate.propose(input);
      // The branch moves on; an identical retry finds the stored proposal and its pin.
      repo.moved.set("pin-retry-branch", "9".repeat(40));
      const retry = yield* gate.propose(input);
      assert.deepStrictEqual(retry.proposal, first.proposal);
      assert.equal(baseCommitOf(retry.proposal.requestedSeats[0]), fakeCommit("pin-retry-branch"));
      const changed = yield* gate
        .propose({ ...input, seats: [builderOn("pin-retry-other")] })
        .pipe(Effect.flip);
      assert.include(changed.message, "different request");
      assert.deepStrictEqual(
        (yield* (yield* AgentCrewProposalService).read(first.proposal.id))?.requestedSeats,
        first.proposal.requestedSeats,
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("automatic approval and direct additions launch from the pinned commit", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixtureWithSettings({ crewAutoApprove: true });
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const roster = yield* gate.propose({
        requestKey: "pin-auto",
        captain,
        displayName: "Auto",
        brief: "Build",
        seats: [builderOn("pin-auto-branch")],
      });
      assert.equal(roster.proposal.status, "approved");
      assert.equal(baseCommitOf(roster.proposal.approvedSeats?.[0]), fakeCommit("pin-auto-branch"));
      const addition = yield* gate.requestMember({
        requestKey: "pin-auto-addition",
        captain,
        crewInstanceId: roster.instance!.id,
        seat: builderOn("pin-auto-addition-branch", "second"),
        brief: null,
      });
      assert.equal(addition.proposal.status, "approved");
      assert.equal(
        baseCommitOf(addition.proposal.approvedSeats?.[0]),
        fakeCommit("pin-auto-addition-branch"),
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("an open proposal from before pins is pinned by its first preview, never guessed", () =>
  Effect.gen(function* () {
    const { layer } = yield* fixture;
    yield* Effect.gen(function* () {
      const gate = yield* CrewProposalService;
      const store = yield* AgentCrewProposalService;
      const legacy = (id: string, baseRef: string) =>
        store.create({
          id: `legacy-${id}`,
          projectId: captain.projectId,
          captainParticipantId: captain.participantId,
          captainThreadId: captain.thread.id,
          crewInstanceId: null,
          kind: "roster",
          brief: "Build",
          displayName: "Legacy",
          requestedSeats: [builderOn(baseRef)],
          createdAt: DateTime.formatIso(createdAt),
        });
      const open = yield* legacy("live", "pin-legacy-branch");
      const shown = yield* gate.preview({ proposalId: open.id });
      const workspace = shown.seats[0]?.workspace;
      assert.equal(
        workspace?.type === "worktree" && workspace.baseCommit,
        fakeCommit("pin-legacy-branch"),
      );
      // Nothing is written to the open row; approval binds what the preview showed.
      assert.isUndefined(baseCommitOf((yield* store.read(open.id))?.requestedSeats[0]));
      yield* gate.resolve({
        proposalId: open.id,
        decision: "approve",
        approvalToken: shown.approvalToken,
      });
      assert.equal(
        baseCommitOf((yield* store.read(open.id))?.approvedSeats?.[0]),
        fakeCommit("pin-legacy-branch"),
      );

      // Its ref already gone: the preview says so and the proposal needs an edit or a decline.
      repo.gone.add("pin-legacy-gone");
      const stale = yield* legacy("gone", "pin-legacy-gone");
      const refused = yield* gate.preview({ proposalId: stale.id }).pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchSeatUnavailableError");
      assert.include(refused.message, "builder");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("replacing a member stops the old thread even if the caller disconnects", () =>
  Effect.gen(function* () {
    const { layer, commands, lockHook } = yield* playbookFixture;
    yield* Effect.gen(function* () {
      const gate = withPreview(yield* CrewProposalService);
      const opened = yield* gate.propose({
        requestKey: "plain-crew",
        captain,
        displayName: "Pair",
        brief: "Fix it.",
        seats: [custom("builder"), custom("critic")],
      });
      const approved = yield* gate.resolve({ proposalId: opened.proposal.id, decision: "approve" });
      const old = approved.instance!.members.find(({ seatName }) => seatName === "critic")!;
      const crews = yield* AgentCrewInstanceService;
      const crewId = approved.instance!.id;
      yield* crews.addMembers(crewId, [
        {
          seatName: "sitter",
          agentId: null,
          participantId: ParticipantId.make("agent:j5:a2a:thread:sitter"),
          threadId: ThreadId.make("thread:sitter"),
          reason: "Runs the iOS build",
          host: {
            environmentId: EnvironmentId.make("environment:mac"),
            projectId: ProjectId.make("project:mac-app"),
          },
        },
      ]);
      const elsewhere = yield* gate.requestMember({
        requestKey: "replace-sitter",
        captain,
        crewInstanceId: crewId,
        seat: { ...custom("sitter"), replaces: "sitter" },
        brief: null,
      });
      const withSitter = yield* crews.read(crewId);
      const former = withSitter!.replaced![0]!;
      assert.equal(former.host?.environmentId, "environment:mac");
      assert.equal(former.hostOwed?.stop?.byAgent, true);
      assert.isUndefined(
        elsewhere.instance!.members.find((seat) => seat.seatName === "sitter")!.host,
      );
      const sent = (yield* Ref.get(commands)).length;
      const unknown = yield* gate
        .requestMember({
          requestKey: "replace-ghost",
          captain,
          crewInstanceId: crewId,
          seat: { ...custom("ghost"), replaces: "ghost" },
          brief: null,
        })
        .pipe(Effect.flip);
      assert.include(
        unknown.message,
        "Name a live member's seat to replace: builder, critic, sitter.",
      );
      assert.deepStrictEqual(yield* crews.read(crewId), withSitter);
      assert.equal((yield* Ref.get(commands)).length, sent);
      yield* crews.removeMembers(crewId, ["sitter"]);
      const asked = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Ref.set(lockHook, (id) =>
        id === crewId
          ? Ref.set(lockHook, () => Effect.void).pipe(
              Effect.andThen(Deferred.succeed(asked, undefined)),
              Effect.andThen(Deferred.await(release)),
            )
          : Effect.void,
      );
      const replacing = yield* gate
        .requestMember({
          requestKey: "replace-critic",
          captain,
          crewInstanceId: approved.instance!.id,
          seat: { ...custom("critic"), replaces: "critic" },
          brief: null,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      const leaving = yield* Fiber.interrupt(replacing).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(leaving);
      const replaced = (yield* crews.read(crewId))!;
      assert.deepStrictEqual(
        replaced.members.map(({ seatName }) => seatName),
        ["builder", "critic"],
      );
      assert.notEqual(replaced.members[1]!.participantId, old.participantId);
      assert.deepStrictEqual(
        (yield* Ref.get(commands)).flatMap((command) =>
          command.type === "thread.stop" ? [command.threadId] : [],
        ),
        [old.threadId],
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("of two replacements of one seat, the second is refused and its request declined", () =>
  Effect.gen(function* () {
    const { layer, lockHook } = yield* playbookFixture;
    yield* Effect.gen(function* () {
      const gate = withPreview(yield* CrewProposalService);
      const proposals = yield* AgentCrewProposalService;
      const opened = yield* gate.propose({
        requestKey: "twice-crew",
        captain,
        displayName: "Pair",
        brief: "Fix it.",
        seats: [custom("builder"), custom("reviewer")],
      });
      const approved = yield* gate.resolve({ proposalId: opened.proposal.id, decision: "approve" });
      const crewId = approved.instance!.id;
      const replace = (requestKey: string, seat: string) =>
        gate.requestMember({
          requestKey,
          captain,
          crewInstanceId: crewId,
          seat: { ...custom(seat), replaces: "reviewer" },
          brief: null,
        });
      // Both pass their checks; the first takes the Crew while the second waits for it.
      yield* Ref.set(lockHook, (id) =>
        id === crewId
          ? Ref.set(lockHook, () => Effect.void).pipe(
              Effect.andThen(replace("first", "reviewer-a")),
              Effect.orDie,
              Effect.asVoid,
            )
          : Effect.void,
      );
      const second = yield* replace("second", "reviewer-b").pipe(Effect.flip);
      assert.include(second.message, "Seat reviewer was already replaced.");
      const declined = (yield* proposals.listForCaptain(captainId)).filter(
        (proposal) => proposal.status === "open",
      );
      assert.lengthOf(declined, 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("two replacements on a full Crew both go through", () =>
  Effect.gen(function* () {
    const { layer, lockHook } = yield* playbookFixture;
    yield* Effect.gen(function* () {
      const gate = withPreview(yield* CrewProposalService);
      const opened = yield* gate.propose({
        requestKey: "full-crew",
        captain,
        displayName: "Full",
        brief: "Fix it.",
        seats: Array.from({ length: CREW_SEAT_CAP }, (_, index) => custom(`seat-${index}`)),
      });
      const approved = yield* gate.resolve({ proposalId: opened.proposal.id, decision: "approve" });
      const crewId = approved.instance!.id;
      const replace = (requestKey: string, seat: string, replaces: string) =>
        gate.requestMember({
          requestKey,
          captain,
          crewInstanceId: crewId,
          seat: { ...custom(seat), replaces },
          brief: null,
        });
      // The first is still an open request when the second is filed.
      yield* Ref.set(lockHook, (id) =>
        id === crewId
          ? Ref.set(lockHook, () => Effect.void).pipe(
              Effect.andThen(replace("second", "seat-1b", "seat-1")),
              Effect.orDie,
              Effect.asVoid,
            )
          : Effect.void,
      );
      const first = yield* replace("first", "seat-0b", "seat-0");
      const names = first.instance!.members.map(({ seatName }) => seatName);
      assert.lengthOf(names, CREW_SEAT_CAP);
      assert.includeMembers(names, ["seat-0b", "seat-1b"]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

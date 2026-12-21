import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  OrchestratorMcpFailure,
  ProjectId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "../../orchestration-v2/Orchestrator.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
} from "../../orchestration-v2/ProjectionStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { OrchestrationEffectWorkerV2 } from "../../orchestration-v2/EffectWorker.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as LaunchHarness from "../test-support/threadLaunchHarness.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  AgentCrewInstanceService,
  layer as crewInstanceLayer,
} from "./AgentCrewInstanceService.ts";
import { A2AArchiveFacts } from "./ArchiveFactsService.ts";
import { CrewStopService, layer as crewStopLayer } from "./CrewStopService.ts";
import { participantIdForThread } from "./HomeRegistrar.ts";
import { A2ALedger, layer as ledgerLayer } from "./LedgerService.ts";
import { runJ5A2AMigrations } from "./Migrations.ts";
import { LedgerProjectId, ParticipantId } from "./contracts.ts";

const projectId = LedgerProjectId.make("ledger:crew-stop");
const captainThread = ThreadId.make("thread:captain");
const builderThread = ThreadId.make("thread:builder");
const criticThread = ThreadId.make("thread:critic");
const retiredThread = ThreadId.make("thread:retired");
const createdAt = DateTime.makeUnsafe("2026-09-14T20:00:00.000Z");

const projection = (threadId: ThreadId): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: threadId,
      projectId: ProjectId.make("project:crew-stop"),
      archivedAt: threadId === retiredThread ? "2026-09-14T19:00:00.000Z" : null,
    },
    // Only the builder has a turn to stop.
    runs: threadId === builderThread ? [{ id: "run:builder", ordinal: 1, status: "running" }] : [],
  }) as unknown as OrchestrationV2ThreadProjection;

it.effect("stops every live seat, for the Captain or a person, and nobody else", () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      Layer.mergeAll(ledgerLayer, crewInstanceLayer).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    );
    yield* runJ5A2AMigrations().pipe(Effect.provide(context));
    yield* Context.get(context, A2ALedger).ensureProject({
      projectId: projectId,
      createdAt: DateTime.formatIso(createdAt),
    });
    const captain = participantIdForThread(captainThread);
    yield* Context.get(context, AgentCrewInstanceService).record({
      id: "crew:stop",
      projectId,
      captainParticipantId: captain,
      captainThreadId: captainThread,
      displayName: "Stop Crew",
      brief: "Work.",
      createdAt: DateTime.formatIso(createdAt),
      members: [
        {
          seatName: "builder",
          agentId: "builder",
          participantId: participantIdForThread(builderThread),
          threadId: builderThread,
          reason: null,
        },
        {
          seatName: "critic",
          agentId: "critic",
          participantId: participantIdForThread(criticThread),
          threadId: criticThread,
          reason: null,
        },
        {
          seatName: "retired",
          agentId: "scout",
          participantId: participantIdForThread(retiredThread),
          threadId: retiredThread,
          reason: null,
        },
      ],
    });
    const interrupts = yield* Ref.make<ReadonlyArray<string>>([]);
    const delegatedStopFails = yield* Ref.make(false);
    const layer = crewStopLayer.pipe(
      Layer.provideMerge(
        Layer.mock(ThreadManagementService)({
          getThreadRecords: (threadId) => Effect.succeed(projection(threadId)),
          dispatch: (command) =>
            Ref.update(interrupts, (items) => [
              ...items,
              command.type === "thread.stop"
                ? `${command.type}:${command.threadId}:${command.commandId}:${command.reason ?? "no reason"}`
                : command.type,
            ]).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
          // A delegate on a linked machine has no thread here, so thread.stop leaves it to this.
          stopDelegatedTasks: (input) =>
            Effect.flatMap(Ref.getAndSet(delegatedStopFails, false), (fails) =>
              fails
                ? Effect.fail(
                    new OrchestratorDispatchError({
                      commandId: input.commandId,
                      commandType: "delegated_task.remote.complete",
                    }),
                  )
                : Ref.update(interrupts, (items) => [
                    ...items,
                    `delegates:${input.threadId}:${input.commandId}`,
                  ]),
            ),
        }),
      ),
      // Every seat here has a thread, so no home is read.
      Layer.provideMerge(Layer.mock(A2AArchiveFacts)({})),
      Layer.provideMerge(Layer.succeedContext(context)),
    );
    yield* Effect.gen(function* () {
      const service = yield* CrewStopService;
      const commandIds = (seatName: string) => ({
        interruptCommandId: CommandId.make(`stop:${seatName}`),
      });

      const stopped = yield* service.stop({
        callerParticipantId: captain,
        projectId,
        crewInstanceId: "crew:stop",
        commandIds,
      });
      assert.deepStrictEqual(
        stopped.members.map(({ seatName, result }) => [seatName, result]),
        [
          ["builder", "interrupt_requested"],
          ["critic", "already_idle"],
          ["retired", "archived"],
        ],
      );
      // The archived seat is never stopped; live seats get upstream's Stop under the caller's
      // deterministic ids, idle or not, so a held queue and delegated tasks stop too.
      // The Captain's Stop reads as an agent's; without a reason the timeline says "Stopped by user".
      assert.deepStrictEqual(yield* Ref.get(interrupts), [
        `thread.stop:${builderThread}:stop:builder:Stopped by an agent`,
        `delegates:${builderThread}:stop:builder`,
        `thread.stop:${criticThread}:stop:critic:Stopped by an agent`,
        `delegates:${criticThread}:stop:critic`,
      ]);

      // A person stops the same Crew without a participant id, and the Stop stays theirs.
      const byHuman = yield* service.stop({
        callerParticipantId: null,
        projectId: null,
        crewInstanceId: "crew:stop",
        commandIds,
      });
      assert.lengthOf(byHuman.members, 3);
      assert.deepStrictEqual((yield* Ref.get(interrupts)).slice(4), [
        `thread.stop:${builderThread}:stop:builder:no reason`,
        `delegates:${builderThread}:stop:builder`,
        `thread.stop:${criticThread}:stop:critic:no reason`,
        `delegates:${criticThread}:stop:critic`,
      ]);

      // A delegate stop that fails fails the Crew stop, and a retry under the same ids repeats it.
      yield* Ref.set(delegatedStopFails, true);
      const failed = yield* Effect.result(
        service.stop({
          callerParticipantId: captain,
          projectId,
          crewInstanceId: "crew:stop",
          commandIds,
        }),
      );
      assert.isTrue(failed._tag === "Failure");
      yield* service.stop({
        callerParticipantId: captain,
        projectId,
        crewInstanceId: "crew:stop",
        commandIds,
      });
      assert.deepStrictEqual((yield* Ref.get(interrupts)).slice(8), [
        `thread.stop:${builderThread}:stop:builder:Stopped by an agent`,
        `thread.stop:${builderThread}:stop:builder:Stopped by an agent`,
        `delegates:${builderThread}:stop:builder`,
        `thread.stop:${criticThread}:stop:critic:Stopped by an agent`,
        `delegates:${criticThread}:stop:critic`,
      ]);

      // A member, or any other agent, is refused and pointed at the Captain.
      const refused = yield* service
        .stop({
          callerParticipantId: participantIdForThread(builderThread),
          projectId,
          crewInstanceId: "crew:stop",
          commandIds,
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewStopRequestError");
      assert.include(refused.message, "only its Captain or the human");
      const wrongProject = yield* service
        .stop({
          callerParticipantId: captain,
          projectId: LedgerProjectId.make("project:other"),
          crewInstanceId: "crew:stop",
          commandIds,
        })
        .pipe(Effect.flip);
      assert.include(wrongProject.message, "lives in project");
      const missing = yield* service
        .stop({
          callerParticipantId: null,
          projectId: null,
          crewInstanceId: "crew:nope",
          commandIds,
        })
        .pipe(Effect.flip);
      assert.equal(missing._tag, "CrewStopNotFoundError");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

/**
 * A Crew whose first seat's row was recorded but whose thread never came to exist, ahead of a
 * seat with a running turn. `ghost` reads as the test says: missing (not-found with no home),
 * unreadable (the store fails), or homed (a home with no thread behind it).
 */
const ghostFixture = (ghost: "missing" | "unreadable" | "homed") =>
  Effect.gen(function* () {
    const ghostThread = ThreadId.make("thread:ghost");
    const context = yield* Layer.build(
      Layer.mergeAll(ledgerLayer, crewInstanceLayer).pipe(
        Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
      ),
    );
    yield* runJ5A2AMigrations().pipe(Effect.provide(context));
    yield* Context.get(context, A2ALedger).ensureProject({
      projectId: projectId,
      createdAt: DateTime.formatIso(createdAt),
    });
    yield* Context.get(context, AgentCrewInstanceService).record({
      id: "crew:ghost",
      projectId,
      captainParticipantId: participantIdForThread(captainThread),
      captainThreadId: captainThread,
      displayName: "Ghost Crew",
      brief: "Work.",
      createdAt: DateTime.formatIso(createdAt),
      members: [ghostThread, builderThread].map((threadId) => ({
        seatName: threadId === ghostThread ? "ghost" : "builder",
        agentId: "builder",
        participantId: participantIdForThread(threadId),
        threadId,
        reason: null,
      })),
    });
    const interrupts = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = crewStopLayer.pipe(
      Layer.provideMerge(
        Layer.mock(ThreadManagementService)({
          getThreadRecords: (threadId) =>
            threadId !== ghostThread
              ? Effect.succeed(projection(threadId))
              : Effect.fail(
                  new OrchestratorProjectionError({
                    threadId,
                    cause:
                      ghost === "unreadable"
                        ? new ProjectionStoreReadError({ threadId })
                        : new ProjectionStoreThreadNotFoundError({ threadId }),
                  }),
                ),
          dispatch: (command) =>
            Ref.update(interrupts, (items) =>
              command.type === "thread.stop" ? [...items, command.threadId] : items,
            ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
          stopDelegatedTasks: () => Effect.void,
        }),
      ),
      Layer.provideMerge(
        Layer.mock(A2AArchiveFacts)({
          readForThread: (threadId) =>
            Effect.succeed(
              ghost === "homed"
                ? {
                    state: "registered",
                    threadId,
                    projectId,
                    participantId: participantIdForThread(threadId),
                    retired: false,
                    archived: false,
                    openExchanges: [],
                    placementSubtree: { state: "none" },
                  }
                : {
                    state: "not-an-a2a-participant",
                    threadId,
                    openExchanges: [],
                    placementSubtree: { state: "not-applicable" },
                  },
            ),
        }),
      ),
      Layer.provideMerge(Layer.succeedContext(context)),
    );
    const stop = CrewStopService.pipe(
      Effect.flatMap((service) =>
        service.stop({
          callerParticipantId: null,
          projectId: null,
          crewInstanceId: "crew:ghost",
          commandIds: (seatName) => ({ interruptCommandId: CommandId.make(`stop:${seatName}`) }),
        }),
      ),
      Effect.provide(layer),
    );
    return { stop, interrupts };
  });

it.effect(
  "a seat that was never created ahead of a running seat still lets the stop reach it",
  () =>
    Effect.gen(function* () {
      const { stop, interrupts } = yield* ghostFixture("missing");
      const stopped = yield* stop;
      assert.deepStrictEqual(
        stopped.members.map(({ seatName, result }) => [seatName, result]),
        [
          ["ghost", "never_created"],
          ["builder", "interrupt_requested"],
        ],
      );
      assert.deepStrictEqual(yield* Ref.get(interrupts), [builderThread]);
    }).pipe(Effect.scoped),
);

it.effect("a seat the store cannot read, or a home with no thread, fails the stop loudly", () =>
  Effect.gen(function* () {
    for (const ghost of ["unreadable", "homed"] as const) {
      const { stop, interrupts } = yield* ghostFixture(ghost);
      const failure = yield* stop.pipe(Effect.flip);
      assert.equal(failure._tag, "CrewStopOperationError", ghost);
      assert.include(failure.message, "seat ghost", ghost);
      assert.lengthOf(yield* Ref.get(interrupts), 0, ghost);
    }
  }).pipe(Effect.scoped),
);

it.effect("stops a seat on another machine there, and owes the stop while it doesn't answer", () =>
  Effect.gen(function* () {
    const sitterThread = ThreadId.make("thread:sitter");
    const calls: Array<{ readonly action: string; readonly request: unknown }> = [];
    const answer = { next: Effect.void as Effect.Effect<unknown, OrchestratorMcpFailure> };
    const database = NodeSqliteClient.layer({ filename: ":memory:" });
    const layer = crewStopLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.mock(ThreadManagementService)({ getThreadShell: () => Effect.succeed(null) }),
          Layer.mock(A2AArchiveFacts)({}),
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: (input) => {
              const { action, request } = input.arguments as {
                readonly action: string;
                readonly request: unknown;
              };
              calls.push({ action, request });
              return answer.next as never;
            },
          }),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:work")),
          }),
        ),
      ),
      Layer.provideMerge(crewInstanceLayer.pipe(Layer.provide(database))),
      Layer.provideMerge(ledgerLayer.pipe(Layer.provide(database))),
      Layer.provideMerge(database),
    );
    yield* Effect.gen(function* () {
      yield* runJ5A2AMigrations();
      yield* (yield* A2ALedger).ensureProject({
        projectId,
        createdAt: DateTime.formatIso(createdAt),
      });
      const crews = yield* AgentCrewInstanceService;
      yield* crews.record({
        id: "crew:far",
        projectId,
        captainParticipantId: participantIdForThread(captainThread),
        captainThreadId: captainThread,
        displayName: "Far Crew",
        brief: "Build on the Mac.",
        createdAt: DateTime.formatIso(createdAt),
        members: [
          {
            seatName: "sitter",
            agentId: null,
            participantId: participantIdForThread(sitterThread),
            threadId: sitterThread,
            reason: null,
            host: {
              environmentId: EnvironmentId.make("environment:mac"),
              projectId: ProjectId.make("project:mac-app"),
            },
          },
        ],
      });
      const stop = (
        callerParticipantId: ReturnType<typeof participantIdForThread> | null,
        crewInstanceId = "crew:far",
      ) =>
        CrewStopService.pipe(
          Effect.flatMap((service) =>
            service.stop({
              callerParticipantId,
              projectId: null,
              crewInstanceId,
              commandIds: (seatName) => ({
                interruptCommandId: CommandId.make(`stop:${seatName}`),
              }),
            }),
          ),
        );

      // Answered there: the host ran the same stop, for the Captain.
      answer.next = Effect.succeed({ result: "interrupt_requested" });
      const answered = yield* stop(participantIdForThread(captainThread));
      assert.equal(answered.members[0]?.result, "interrupt_requested");
      assert.deepStrictEqual(calls, [
        {
          action: "stop",
          request: {
            thread_id: sitterThread,
            crew_instance_id: "crew:far",
            command_id: "stop:sitter",
            by_agent: true,
          },
        },
      ]);

      // Unanswered: owed, and kept for the follower to send.
      answer.next = Effect.fail(
        new OrchestratorMcpFailure({
          code: "peer_unreachable",
          message: "The linked environment stopped answering.",
        }),
      );
      assert.equal((yield* stop(null)).members[0]?.result, "stop_owed");
      assert.deepStrictEqual((yield* crews.read("crew:far"))!.members[0]?.hostOwed, {
        stop: { commandId: "stop:sitter", byAgent: false },
      });

      // Not there but never shown: its launch may still land, so the stop stays owed.
      answer.next = Effect.fail(
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: JSON.stringify({ code: "thread_not_found", message: "No seat of crew here." }),
        }),
      );
      assert.equal((yield* stop(null)).members[0]?.result, "stop_owed");

      // Shown once and no longer there: this machine no longer follows it (Jackson, 2026-12-02).
      yield* crews.recordHostRead("crew:far", (yield* crews.read("crew:far"))!.members[0]!, {
        shellJson: "{}",
        notStarted: false,
        readAt: DateTime.formatIso(createdAt),
      });
      assert.equal((yield* stop(null)).members[0]?.result, "not_followed");

      // That answer also ended following here, so it is not asked again.
      assert.isNotNull((yield* crews.read("crew:far"))!.members[0]?.hostFollow?.goneAt ?? null);
      answer.next = Effect.die("a seat no longer followed is not asked");
      assert.equal((yield* stop(null)).members[0]?.result, "not_followed");

      // A link that refuses (lowered, revoked, its maker suspended) ends following at once, before
      // the follower notices: not_followed, and nothing owed.
      const lanternThread = ThreadId.make("thread:lantern");
      yield* crews.record({
        id: "crew:lowered",
        projectId,
        captainParticipantId: participantIdForThread(captainThread),
        captainThreadId: captainThread,
        displayName: "Lowered Crew",
        brief: "Build on the Mac.",
        createdAt: DateTime.formatIso(createdAt),
        members: [
          {
            seatName: "lantern",
            agentId: null,
            participantId: participantIdForThread(lanternThread),
            threadId: lanternThread,
            reason: null,
            host: {
              environmentId: EnvironmentId.make("environment:mac"),
              projectId: ProjectId.make("project:mac-app"),
            },
          },
        ],
      });
      answer.next = Effect.fail(
        new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "The linked environment no longer accepts this link.",
        }),
      );
      assert.equal((yield* stop(null, "crew:lowered")).members[0]?.result, "not_followed");
      const lantern = (yield* crews.read("crew:lowered"))!.members[0];
      assert.isUndefined(lantern?.hostOwed?.stop);
      assert.isNotNull(lantern?.hostFollow?.goneAt ?? null);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("replaying a Crew stop does not dispatch a second real interrupt", () => {
  const harness = LaunchHarness.makeHarness();
  return Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const threadManagement = yield* ThreadManagementService;
    const effectWorker = yield* OrchestrationEffectWorkerV2;
    const threadId = ThreadId.make("runtime-layer-crew-stop-thread");
    const modelSelection = LaunchHarness.modelSelection;

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("runtime-layer-crew-stop-create"),
      threadId,
      projectId: LaunchHarness.projectId,
      title: "Pending interrupt",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("runtime-layer-crew-stop-message"),
      threadId,
      messageId: MessageId.make("runtime-layer-crew-stop-message"),
      text: "Do not reach the provider.",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
    });

    const starting = yield* orchestrator.getThreadProjection(threadId);
    const run = starting.runs[0];
    assert.isDefined(run);
    assert.equal(run.status, "starting");

    const commandId = CommandId.make("crew-stop:builder");
    const input = {
      callerParticipantId: null,
      projectId: null,
      crewInstanceId: "crew:stop",
      commandIds: () => ({ interruptCommandId: commandId }),
    };
    const stopLayer = crewStopLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ThreadManagementService, threadManagement),
          Layer.mock(A2AArchiveFacts)({}),
          Layer.mock(AgentCrewInstanceService)({
            serialize: (_id, effect) => effect,
            read: () =>
              Effect.succeed({
                id: "crew:stop",
                projectId: LedgerProjectId.make("project:stop"),
                captainParticipantId: ParticipantId.make("captain"),
                captainThreadId: threadId,
                displayName: "Stop",
                brief: "Stop safely",
                version: 1,
                createdAt: "2026-06-22T00:00:00.000Z",
                archivedAt: null,
                members: [
                  {
                    seatName: "builder",
                    agentId: "builder",
                    participantId: ParticipantId.make("builder"),
                    threadId,
                    addedVersion: 1,
                    reason: null,
                  },
                ],
              }),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const stop = yield* CrewStopService;
      assert.equal((yield* stop.stop(input)).members[0]?.result, "interrupt_requested");
      const sequence = yield* orchestrator.getThreadEventSequence(threadId);
      assert.equal((yield* stop.stop(input)).members[0]?.result, "already_idle");
      // Exercise the persisted command receipt too, after the run has become terminal.
      yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId });
      assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
      const interrupted = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(interrupted.runs[0]?.status, "interrupted");
      assert.lengthOf(
        interrupted.turnItems.filter((item) => item.type === "run_interrupt_request"),
        1,
      );
      assert.isFalse(yield* effectWorker.runOnce());
    }).pipe(Effect.provide(stopLayer));
  }).pipe(Effect.provide(Layer.merge(harness.layer, harness.orchestrator)));
});

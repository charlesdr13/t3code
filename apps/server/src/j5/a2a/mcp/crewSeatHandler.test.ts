import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import {
  McpInvocationContext,
  type McpInvocationScope,
} from "../../../mcp/McpInvocationContext.ts";
import { AgentCrewInstanceService, layer as crewLayer } from "../AgentCrewInstanceService.ts";
import { ArchiveAgentService } from "../ArchiveAgentService.ts";
import { A2AArchiveFacts } from "../ArchiveFactsService.ts";
import { CrewWorktrees } from "../CrewWorktrees.ts";
import { participantIdForThread } from "../HomeRegistrar.ts";
import { LinkSessionService } from "../LinkSessionService.ts";
import { runJ5A2AMigrations } from "../Migrations.ts";
import { LedgerProjectId } from "../contracts.ts";
import { findPeerRoute } from "../peerCounterparty.ts";
import { crewSeatActions, launchRefusal, runsToTell } from "./crewSeatHandler.ts";
import { CrewSeatWatchResult } from "../CrewSeatPeer.ts";
import { OrchestratorProjectionError } from "../../../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreThreadNotFoundError } from "../../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { agentThreadShell } from "../../test-support/threadShell.ts";
import { CrewLaunchSeatUnavailableError } from "../CrewLaunchService.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const seatThread = ThreadId.make("thread:hosted");
const work = EnvironmentId.make("environment:work");
const builder = participantIdForThread(ThreadId.make("thread:builder"));
const outsider = participantIdForThread(ThreadId.make("thread:outsider"));
const farProject = LedgerProjectId.make("ledger:far");
// Each link's session, by the server it claimed to be held by; one never said.
const holders = new Map<string, string>([
  ["work-session", work],
  ["laptop-session", "environment:laptop"],
]);
const layer = Layer.mergeAll(
  database,
  crewLayer.pipe(Layer.provide(database)),
  Layer.mock(LinkSessionService)({
    holderOf: (sessionId) => Effect.succeed(holders.get(sessionId) ?? null),
  }),
  // The seat's thread here, in its folder and searched for here. Each event it waits on moves it
  // to the next status.
  Layer.mock(ThreadManagementService)({
    getThreadEventSequence: () => Effect.succeed(waits.count),
    getThreadShell: () =>
      Effect.succeed({
        ...agentThreadShell(seatThread, waits.statuses[waits.count] ?? "running"),
        worktreePath: "/Users/someone/app",
        opens: { openedAt: 1, score: 1, picks: [{ query: "signing", at: 1 }] },
      }),
    getThreadRecords: () =>
      Effect.succeed({
        thread: { id: seatThread },
        runs: waits.runs,
        turnItems: [],
        messages: [],
      } as never),
    streamStoredEventsFrom: () => {
      waits.count += 1;
      return Stream.make({} as never);
    },
  }),
);
const waits = {
  count: 0,
  statuses: ["completed", "completed", "running"] as const satisfies ReadonlyArray<
    OrchestrationV2ThreadShell["status"]
  >,
  runs: [] as Array<OrchestrationV2Run>,
};
const decodeOverTheLink = Schema.decodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(CrewSeatWatchResult)),
);
const scope = (client: McpInvocationScope["client"]): McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:mac"),
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
  requestNamespace: "client:any",
  thread: undefined,
  client,
});
const linked = (sessionId: string) =>
  scope({ sessionId, label: "Linked", access: "full-access", linked: true });
const roster = (by: McpInvocationScope, crewInstanceId = "crew:far") =>
  crewSeatActions
    .roster({
      thread_id: seatThread,
      crew_instance_id: crewInstanceId,
      roster: [{ seat: "sitter", participantId: "p", agentDisplayName: "custom", reason: null }],
      routes: [],
    })
    .pipe(Effect.provideService(McpInvocationContext, by), Effect.flip);

it.effect("a seat here answers only to the server its Captain's link session names", () =>
  Effect.gen(function* () {
    yield* runJ5A2AMigrations();
    yield* (yield* AgentCrewInstanceService).recordHostSeat({
      threadId: seatThread,
      participantId: participantIdForThread(seatThread),
      crewInstanceId: "crew:far",
      crewDisplayName: "Release",
      seatName: "sitter",
      captainEnvironmentId: work,
      captainParticipantId: participantIdForThread(ThreadId.make("thread:far-captain")),
      captainThreadId: ThreadId.make("thread:far-captain"),
      roster: [],
      createdAt: "2026-11-28T12:00:00.000Z",
    });
    // Not a link, a link that never said who holds it, another server, another Crew: refused.
    const notLinked = yield* roster(
      scope({ sessionId: "s", label: "Agent", access: "full-access" }),
    );
    assert.equal(notLinked.code, "capability_denied");
    assert.include((yield* roster(linked("unclaimed-session"))).message, "never said which server");
    // A header naming the Captain's server changes nothing: the session's own claim decides.
    const otherServer = yield* roster(
      scope({
        sessionId: "laptop-session",
        label: "Laptop",
        access: "full-access",
        linked: true,
        senderThread: { environmentId: work, threadId: ThreadId.make("thread:x"), title: "x" },
      }),
    );
    assert.equal(otherServer.code, "thread_not_found");
    assert.equal((yield* roster(linked("work-session"), "crew:other")).code, "thread_not_found");
    assert.deepStrictEqual(
      (yield* (yield* AgentCrewInstanceService).readHostSeat(seatThread))?.roster,
      [],
    );

    const authorFacts = (session: string, reviewer: boolean, skipReviewer: boolean) =>
      crewSeatActions
        .authors({
          thread_id: seatThread,
          crew_instance_id: "crew:far",
          skip_reviewer: skipReviewer,
        })
        .pipe(
          Effect.provideService(McpInvocationContext, linked(session)),
          Effect.provide(
            Layer.mock(ThreadManagementService)({
              getThreadRecords: (id) =>
                Effect.succeed(
                  (id === seatThread
                    ? {
                        thread: {
                          deletedAt: null,
                          modelSelection: { model: "current" },
                          agentPersonaAssignment: {
                            resolvedModelSelection: { model: "assigned" },
                            reviewIndependence: reviewer ? {} : undefined,
                          },
                        },
                        runs: [{ modelSelection: { model: "previous" } }],
                        subagents: [
                          { origin: "app_owned", childThreadId: ThreadId.make("thread:delegate") },
                        ],
                      }
                    : {
                        thread: { deletedAt: null, modelSelection: { model: "delegate" } },
                        runs: [],
                        subagents: [{ origin: "provider_native" }],
                      }) as never,
                ),
            }),
          ),
        );
    assert.equal(
      (yield* authorFacts("laptop-session", false, true).pipe(Effect.flip)).code,
      "thread_not_found",
    );
    const history = {
      models: ["current", "previous", "assigned", "delegate"],
      partlyUnknown: true,
    };
    assert.deepStrictEqual(yield* authorFacts("work-session", false, true), history);
    assert.deepStrictEqual(yield* authorFacts("work-session", true, true), {
      models: [],
      partlyUnknown: false,
    });
    assert.deepStrictEqual(yield* authorFacts("work-session", true, false), history);

    const updated = yield* crewSeatActions
      .roster({
        thread_id: seatThread,
        crew_instance_id: "crew:far",
        roster: [
          { seat: "sitter", participantId: "p", agentDisplayName: "custom", reason: null },
          { seat: "builder", participantId: builder, agentDisplayName: "Builder", reason: null },
        ],
        routes: [
          { participant_id: builder, environment_id: work, project_id: farProject },
          // Not on the roster: its route here is not this seat's to move.
          { participant_id: outsider, environment_id: work, project_id: farProject },
        ],
      })
      .pipe(Effect.provideService(McpInvocationContext, linked("work-session")));
    assert.deepStrictEqual(updated, { updated: true });
    assert.lengthOf((yield* (yield* AgentCrewInstanceService).readHostSeat(seatThread))!.roster, 2);
    // Its crewmate on the Captain's server is reachable from here at once; nobody else moves.
    const sql = yield* SqlClient.SqlClient;
    assert.equal((yield* findPeerRoute(sql, builder))?.environmentId, work);
    assert.isNull(yield* findPeerRoute(sql, outsider));
  }).pipe(Effect.provide(layer)),
);

it.effect("a watch answers the seat's shell in a form its Captain's server decodes", () =>
  Effect.gen(function* () {
    yield* runJ5A2AMigrations();
    yield* (yield* AgentCrewInstanceService).recordHostSeat({
      threadId: seatThread,
      participantId: participantIdForThread(seatThread),
      crewInstanceId: "crew:far",
      crewDisplayName: "Release",
      seatName: "sitter",
      captainEnvironmentId: work,
      captainParticipantId: participantIdForThread(ThreadId.make("thread:far-captain")),
      captainThreadId: ThreadId.make("thread:far-captain"),
      roster: [],
      createdAt: "2026-11-28T12:00:00.000Z",
    });
    const watch = (seen: string | null, runsAfter: number | null = null) =>
      crewSeatActions
        .watch({
          thread_id: seatThread,
          crew_instance_id: "crew:far",
          seen,
          runs_after: runsAfter,
          timeout_ms: 1_000,
        })
        .pipe(Effect.provideService(McpInvocationContext, linked("work-session")));
    // Over the link the answer is JSON text, decoded there by the result's own codec.
    const text = JSON.stringify(yield* watch(null));
    const decoded = yield* decodeOverTheLink(text);
    assert.equal(decoded.shell.status, "completed");
    assert.isTrue(DateTime.isDateTime(decoded.shell.createdAt));
    assert.deepStrictEqual(decoded.failed_runs, []);
    assert.equal(waits.count, 0, "with nothing seen, it answers at once");
    // Neither the seat's folder nor what was searched for here leaves this machine.
    assert.isNull(decoded.shell.worktreePath);
    assert.notInclude(text, "/Users/someone");
    assert.notInclude(text, "signing");
    // Caught up: an event that changes nothing shown waits on; it answers once the seat runs.
    const moved = yield* decodeOverTheLink(JSON.stringify(yield* watch(decoded.state_key)));
    assert.equal(waits.count, 2);
    assert.equal(moved.shell.status, "running");
    assert.notEqual(moved.state_key, decoded.state_key);
    // Twelve failures over a sleep, nothing shown changing since: both pages answer at once.
    waits.runs = Array.from(
      { length: 12 },
      (_, index) =>
        ({
          id: RunId.make(`run:${index + 2}`),
          ordinal: index + 2,
          status: "failed",
        }) as OrchestrationV2Run,
    );
    const first = yield* decodeOverTheLink(JSON.stringify(yield* watch(moved.state_key, 1)));
    assert.lengthOf(first.failed_runs, 10);
    assert.equal(first.runs_seen_through, 11);
    const second = yield* decodeOverTheLink(
      JSON.stringify(yield* watch(first.state_key, first.runs_seen_through)),
    );
    assert.deepStrictEqual(
      second.failed_runs.map((run) => run.ordinal),
      [12, 13],
    );
    assert.equal(waits.count, 2, "owed failures never wait on a change");
  }).pipe(Effect.provide(layer)),
);

it("tells each failed run once it ends, oldest page first, never moving past a run still going", () => {
  const run = (ordinal: number, status: OrchestrationV2Run["status"]) =>
    ({ id: RunId.make(`run:${ordinal}`), ordinal, status }) as OrchestrationV2Run;
  const told = (result: ReturnType<typeof runsToTell>) => ({
    failed: result.failed.map((failed) => failed.ordinal),
    seenThrough: result.seenThrough,
  });
  // First look: only a failed latest run, never the history before it.
  assert.deepStrictEqual(told(runsToTell([run(1, "failed"), run(2, "failed")], null)), {
    failed: [2],
    seenThrough: 2,
  });
  // Seen running, then failed: the cursor waited before it, so its failure is told.
  const running = told(runsToTell([run(1, "completed"), run(2, "running")], null));
  assert.deepStrictEqual(running, { failed: [], seenThrough: 1 });
  assert.deepStrictEqual(told(runsToTell([run(1, "completed"), run(2, "failed")], 1)), {
    failed: [2],
    seenThrough: 2,
  });
  // Twelve missed failures: the oldest ten, then the rest from where that page ended.
  const missed = Array.from({ length: 12 }, (_, index) => run(index + 2, "failed"));
  const page = told(runsToTell(missed, 1));
  assert.deepStrictEqual(page, { failed: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11], seenThrough: 11 });
  assert.deepStrictEqual(told(runsToTell(missed, page.seenThrough)), {
    failed: [12, 13],
    seenThrough: 13,
  });
});

it("tells the Captain's server only why a seat here was refused, once", () => {
  const detail =
    "It would run with full-access, broader than the link from the Captain's machine allows here (approval-required).";
  const refused = new CrewLaunchSeatUnavailableError({
    seatName: "sitter",
    agentId: "builder",
    detail,
  });
  assert.deepStrictEqual(
    { code: launchRefusal(refused).code, message: launchRefusal(refused).message },
    { code: "CrewLaunchSeatUnavailableError", message: detail },
  );
  // A persona blocked here is unblocked here.
  const blocked = new CrewLaunchSeatUnavailableError({
    seatName: "sitter",
    agentId: "builder",
    detail: "Persona builder is turned off.",
    blockCode: "persona_disabled",
  });
  assert.equal(
    launchRefusal(blocked).message,
    "Persona builder is turned off. It is blocked on that machine: have it unblocked there, or run the work on your own machine.",
  );
  // One recorded under the id the Captain's server sent is asked about there.
  const recorded = new CrewLaunchSeatUnavailableError({
    seatName: "sitter",
    agentId: "builder",
    detail: "[models_exhausted] Blocked. escalation_id: escalation-sent.",
    blockCode: "models_exhausted",
    escalationId: "escalation-sent",
  });
  assert.equal(
    launchRefusal(recorded, "escalation-sent").message,
    "[models_exhausted] Blocked. escalation_id: escalation-sent.",
  );
});

it.effect("acts here only on its Captain's own seat, once it has a thread, one act at a time", () =>
  Effect.gen(function* () {
    const present = yield* Ref.make(false);
    const steps = yield* Ref.make<ReadonlyArray<string>>([]);
    const step = (name: string) => Ref.update(steps, (items) => [...items, name]);
    const archiving = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const actLayer = Layer.mergeAll(
      database,
      crewLayer.pipe(Layer.provide(database)),
      Layer.mock(LinkSessionService)({
        holderOf: (sessionId) => Effect.succeed(holders.get(sessionId) ?? null),
      }),
      Layer.mock(A2AArchiveFacts)({
        readForThread: (threadId) =>
          Ref.get(present).pipe(
            Effect.map((here) =>
              here
                ? {
                    state: "registered" as const,
                    threadId,
                    projectId: farProject,
                    participantId: participantIdForThread(threadId),
                    retired: false,
                    archived: false,
                    openExchanges: [],
                    placementSubtree: { state: "none" as const },
                  }
                : {
                    state: "not-an-a2a-participant" as const,
                    threadId,
                    openExchanges: [] as const,
                    placementSubtree: { state: "not-applicable" as const },
                  },
            ),
          ),
      }),
      Layer.mock(ArchiveAgentService)({
        archive: () =>
          step("archive").pipe(
            Effect.andThen(Deferred.succeed(archiving, undefined)),
            Effect.andThen(Deferred.await(finish)),
            Effect.as("archived" as const),
          ),
      }),
      Layer.mock(CrewWorktrees)({
        liveSessions: () => Effect.succeed([]),
        closeSessions: () => Effect.void,
        // Its own approval, so another seat of the Crew archived here never shares or loses one.
        cleanup: ({ crew }) => step(`cleanup ${crew?.crewInstanceId}`).pipe(Effect.as([])),
        withdrawCleanup: (key) => step(`withdraw ${key}`),
      }),
      Layer.mock(ThreadManagementService)({
        getThreadRecords: (threadId) =>
          Ref.get(present).pipe(
            Effect.flatMap((here) =>
              here
                ? Effect.succeed({ thread: { archivedAt: "2026-11-29T13:00:00.000Z" } } as never)
                : Effect.fail(
                    new OrchestratorProjectionError({
                      threadId,
                      cause: new ProjectionStoreThreadNotFoundError({ threadId }),
                    }),
                  ),
            ),
          ),
        dispatch: () => step("restore").pipe(Effect.as({ sequence: 1 } as never)),
      }),
    );
    const seat = { thread_id: seatThread, crew_instance_id: "crew:far" };
    const stop = { ...seat, command_id: "stop:sitter", by_agent: true };
    const archive = {
      ...seat,
      request_key: "archive:far",
      archived_at: "2026-11-29T13:00:00.000Z",
      interrupt_command_id: "interrupt:sitter",
      archive_command_id: "archive:sitter",
      stop_first: false,
    };
    const restore = { ...seat, command_id: "restore:sitter" };
    const by = (session: string) => Effect.provideService(McpInvocationContext, linked(session));
    yield* Effect.gen(function* () {
      yield* runJ5A2AMigrations();
      const crews = yield* AgentCrewInstanceService;
      yield* crews.recordHostSeat({
        threadId: seatThread,
        participantId: participantIdForThread(seatThread),
        crewInstanceId: "crew:far",
        crewDisplayName: "Release",
        seatName: "sitter",
        captainEnvironmentId: work,
        captainParticipantId: participantIdForThread(ThreadId.make("thread:far-captain")),
        captainThreadId: ThreadId.make("thread:far-captain"),
        roster: [],
        createdAt: "2026-11-28T12:00:00.000Z",
      });
      // Another server's Captain, and a seat recorded here whose thread isn't made yet.
      for (const session of ["laptop-session", "work-session"])
        for (const act of [
          crewSeatActions.stop(stop),
          crewSeatActions.facts(seat),
          crewSeatActions.archive(archive),
        ])
          assert.equal((yield* act.pipe(by(session), Effect.flip)).code, "thread_not_found");
      assert.equal(
        (yield* crewSeatActions.restore(restore).pipe(by("laptop-session"), Effect.flip)).code,
        "thread_not_found",
      );
      assert.deepStrictEqual(yield* Ref.get(steps), []);

      // A restore sent while an archive still runs here waits for it, cleanup included.
      yield* Ref.set(present, true);
      const archived = yield* crewSeatActions
        .archive(archive)
        .pipe(by("work-session"), Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(archiving);
      const restored = yield* crewSeatActions
        .restore(restore)
        .pipe(by("work-session"), Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(finish, undefined);
      assert.deepStrictEqual(yield* Fiber.join(archived), { result: "archived" });
      assert.deepStrictEqual(yield* Fiber.join(restored), { restored: true });
      assert.deepStrictEqual(yield* Ref.get(steps), [
        "archive",
        `cleanup ${seatThread}`,
        "restore",
        `withdraw ${seatThread}`,
      ]);
      assert.isNull((yield* crews.readHostSeat(seatThread))!.retiredAt);
      yield* crewSeatActions.stop({ ...stop, replaced_by: "successor" }).pipe(by("work-session"));
      assert.isNull(yield* crews.findMembership(participantIdForThread(seatThread)));
      yield* crewSeatActions.restore(restore).pipe(by("work-session"));
      assert.isNull(yield* crews.findMembership(participantIdForThread(seatThread)));
    }).pipe(Effect.provide(actLayer));
  }),
);

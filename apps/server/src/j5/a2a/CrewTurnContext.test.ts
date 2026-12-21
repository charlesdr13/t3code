import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as Crews from "./AgentCrewInstanceService.ts";
import * as CrewTurnContext from "./CrewTurnContext.ts";
import { participantIdForThread } from "./HomeRegistrar.ts";
import { A2ALedger, layer as ledgerLayer } from "./LedgerService.ts";
import { runJ5A2AMigrations } from "./Migrations.ts";
import { LedgerProjectId } from "./contracts.ts";
import { spawnFirstTurnText } from "./spawnIds.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const services = Layer.mergeAll(
  database,
  Crews.layer.pipe(Layer.provide(database)),
  ledgerLayer.pipe(Layer.provide(database)),
  // The seat records what it was told through a dispatch these tests do not inspect.
  Layer.mock(Orchestrator.OrchestratorV2)({
    dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
  }),
);
const layer = Layer.mergeAll(services, CrewTurnContext.layer.pipe(Layer.provide(services)));

const seatThread = ThreadId.make("thread:crew-builder");
const driver = ProviderDriverKind.make("codex");
const runId = RunId.make("run:crew-builder");

const recordSeat = Effect.gen(function* () {
  yield* runJ5A2AMigrations();
  const projectId = LedgerProjectId.make("project:crew-start");
  const captainThreadId = ThreadId.make("thread:captain");
  yield* (yield* A2ALedger).ensureProject({ projectId, createdAt: "2026-10-27T12:00:00.000Z" });
  yield* (yield* Crews.AgentCrewInstanceService).record({
    id: "crew:start",
    projectId,
    captainThreadId,
    captainParticipantId: participantIdForThread(captainThreadId),
    displayName: "Start crew",
    brief: "Shared goal",
    createdAt: "2026-10-27T12:00:00.000Z",
    members: [
      {
        seatName: "builder",
        agentId: null,
        threadId: seatThread,
        participantId: participantIdForThread(seatThread),
        reason: "Build the fix",
      },
    ],
  });
  const text = spawnFirstTurnText({
    brief: "Shared goal",
    participantId: participantIdForThread(seatThread),
    projectId,
    projectTitle: "Project",
    spawnedByParticipantId: participantIdForThread(captainThreadId),
    crew: {
      displayName: "Start crew",
      instanceId: "crew:start",
      seatName: "builder",
      captainParticipantId: participantIdForThread(captainThreadId),
      roster: [],
    },
  });
  yield* (yield* SqlClient.SqlClient)`
    INSERT INTO j5_crew_seat_context (thread_id, first_turn_text, workspace)
    VALUES (${seatThread}, ${text}, '{"type":"shared"}')`;
});

const deliveredRoster = Effect.gen(function* () {
  const rows = yield* (yield* SqlClient.SqlClient)<{ readonly delivered_roster: string | null }>`
    SELECT delivered_roster FROM j5_crew_seat_context WHERE thread_id = ${seatThread}`;
  return rows[0]!.delivered_roster;
});

const turn = (input: {
  readonly text: string;
  readonly inlineContextLength?: number;
  readonly resume?: true;
  readonly nativeId?: string;
}) =>
  ({
    threadId: seatThread,
    runId,
    providerThread: {
      id: ProviderThreadId.make("provider-thread:crew-builder"),
      nativeThreadRef: { driver, nativeId: input.nativeId ?? "native:first", strength: "strong" },
    },
    message: { messageId: MessageId.make("message:crew"), text: input.text, attachments: [] },
    ...(input.inlineContextLength === undefined
      ? {}
      : { inlineContextLength: input.inlineContextLength }),
    ...(input.resume === undefined ? {} : { resume: input.resume }),
  }) as unknown as ProviderAdapter.ProviderAdapterV2TurnInput;

/** A provider session that records what it was sent; `refuse` fails the next start. */
const fakeSession = () => {
  const sent: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
  let refuse = false;
  const take = (input: ProviderAdapter.ProviderAdapterV2TurnInput) =>
    refuse
      ? Effect.fail(
          new ProviderAdapter.ProviderAdapterTurnStartError({
            driver,
            threadId: input.threadId,
            providerThreadId: input.providerThread.id,
            runId: input.runId,
          }),
        ).pipe(Effect.ensuring(Effect.sync(() => void (refuse = false))))
      : Effect.sync(() => void sent.push(input));
  const session = {
    driver,
    startTurn: take,
    compactThread: take,
    resumeTurn: () => Effect.die("a native resume is not decorated"),
  } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
  return { session, sent, refuseNext: () => void (refuse = true) };
};

it.effect(
  "a seat's first turn carries its introduction between inline context and the request, as a prompt",
  () =>
    Effect.gen(function* () {
      yield* recordSeat;
      const fake = fakeSession();
      const seat = (yield* CrewTurnContext.CrewTurnContext).starting(fake.session);
      const inline = "History so far.\n\n";
      yield* seat.startTurn(
        turn({ text: `${inline}Build the fix.`, inlineContextLength: inline.length, resume: true }),
      );

      const [first] = fake.sent;
      assert.isTrue(first!.message.text.startsWith(`${inline}<j5_crew_delivery_context>`));
      assert.include(first!.message.text, "<spawner_brief>\nShared goal\n</spawner_brief>");
      assert.isTrue(first!.message.text.endsWith("Build the fix."));
      assert.strictEqual(
        first!.inlineContextLength,
        first!.message.text.length - "Build the fix.".length,
      );
      assert.notProperty(first, "resume");
      assert.isNotNull(yield* deliveredRoster);
    }).pipe(Effect.provide(layer)),
);

it.effect("a refused send or a compaction leaves the introduction owed for the next prompt", () =>
  Effect.gen(function* () {
    yield* recordSeat;
    const fake = fakeSession();
    const seat = (yield* CrewTurnContext.CrewTurnContext).starting(fake.session);
    fake.refuseNext();
    const refused = yield* Effect.flip(seat.startTurn(turn({ text: "Build the fix." })));
    assert.strictEqual(refused._tag, "ProviderAdapterTurnStartError");
    assert.isNull(yield* deliveredRoster);

    // No adapter sends a compaction's text, so the model would never read the context.
    yield* seat.compactThread!(turn({ text: "/compact" }));
    assert.strictEqual(fake.sent[0]!.message.text, "/compact");
    assert.isNull(yield* deliveredRoster);

    yield* seat.startTurn(turn({ text: "Build the fix." }));
    assert.include(fake.sent[1]!.message.text, "<spawner_brief>");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "the introduction is sent again on a replaced provider conversation, not on an unchanged one",
  () =>
    Effect.gen(function* () {
      yield* recordSeat;
      const fake = fakeSession();
      const seat = (yield* CrewTurnContext.CrewTurnContext).starting(fake.session);
      yield* seat.startTurn(turn({ text: "Build the fix." }));
      yield* seat.startTurn(turn({ text: "Build the fix." }));
      yield* seat.startTurn(turn({ text: "Build the fix.", nativeId: "native:rebuilt" }));
      yield* seat.startTurn(turn({ text: "Build the fix.", nativeId: "native:rebuilt" }));

      const texts = fake.sent.map((input) => input.message.text);
      assert.include(texts[0], "<spawner_brief>");
      assert.strictEqual(texts[1], "Build the fix.");
      assert.include(texts[2], "<spawner_brief>\nShared goal\n</spawner_brief>");
      assert.strictEqual(texts[3], "Build the fix.");
    }).pipe(Effect.provide(layer)),
);

it.effect("a hosted seat hears only net changes on its next accepted delivery", () =>
  Effect.gen(function* () {
    yield* recordSeat;
    const crews = yield* Crews.AgentCrewInstanceService;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM j5_agent_crew_member`;
    yield* sql`DELETE FROM j5_agent_crew_instance`;
    const captainThreadId = ThreadId.make("thread:far-captain");
    const member = (seat: string) => ({
      seat,
      participantId: participantIdForThread(ThreadId.make(`thread:crew-${seat}`)),
      agentDisplayName: "custom",
      reason: null,
    });
    yield* crews.recordHostSeat({
      threadId: seatThread,
      participantId: participantIdForThread(seatThread),
      crewInstanceId: "crew:start",
      crewDisplayName: "Start crew",
      seatName: "builder",
      captainEnvironmentId: EnvironmentId.make("environment:far"),
      captainThreadId,
      captainParticipantId: participantIdForThread(captainThreadId),
      roster: [member("builder"), member("critic")],
      createdAt: "2026-10-27T12:00:00.000Z",
    });
    const fake = fakeSession();
    const seat = (yield* CrewTurnContext.CrewTurnContext).starting(fake.session);
    yield* seat.startTurn(turn({ text: "Start." }));
    yield* crews.updateHostSeatRoster(seatThread, [member("builder"), member("temporary")]);
    yield* crews.updateHostSeatRoster(seatThread, [member("builder"), member("reviewer")]);
    assert.lengthOf(fake.sent, 1);
    fake.refuseNext();
    yield* seat.startTurn(turn({ text: "Continue." })).pipe(Effect.flip);
    yield* seat.startTurn(turn({ text: "Continue." }));
    const changed = fake.sent[1]!.message.text;
    assert.include(changed, "left: critic:");
    assert.include(changed, "joined: reviewer:");
    assert.notInclude(changed, "temporary");
    yield* seat.startTurn(turn({ text: "Finish." }));
    assert.equal(fake.sent[2]!.message.text, "Finish.");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a member replaced before its first turn receives ordinary prompts without a Crew introduction",
  () =>
    Effect.gen(function* () {
      yield* recordSeat;
      const crews = yield* Crews.AgentCrewInstanceService;
      const threadId = ThreadId.make("thread:successor");
      yield* crews.replaceMember("crew:start", {
        seatName: "builder",
        participantId: participantIdForThread(seatThread),
        replacedAt: "2026-10-27T13:00:00.000Z",
        member: {
          seatName: "builder",
          participantId: participantIdForThread(threadId),
          threadId,
          agentId: null,
          reason: "Continue",
        },
      });
      const fake = fakeSession();
      const seat = (yield* CrewTurnContext.CrewTurnContext).starting(fake.session);
      yield* seat.startTurn(turn({ text: "A new task." }));
      assert.equal(fake.sent[0]!.message.text, "A new task.");
    }).pipe(Effect.provide(layer)),
);

it.effect("only a seat's session is decorated", () =>
  Effect.gen(function* () {
    yield* recordSeat;
    const context = yield* CrewTurnContext.CrewTurnContext;
    const { session } = fakeSession();
    const ordinary = ThreadId.make("thread:ordinary");
    assert.strictEqual(
      yield* CrewTurnContext.seatSession(Option.some(context), ordinary, session),
      session,
    );
    assert.strictEqual(
      yield* CrewTurnContext.seatSession(Option.none(), seatThread, session),
      session,
    );
    const seat = yield* CrewTurnContext.seatSession(Option.some(context), seatThread, session);
    assert.notStrictEqual(seat.startTurn, session.startTurn);
    assert.strictEqual(seat.compactThread, session.compactThread);
    assert.strictEqual(seat.resumeTurn, session.resumeTurn);
  }).pipe(Effect.provide(layer)),
);

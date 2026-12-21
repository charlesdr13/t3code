import { assert, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { AgentCrewInstanceService, layer as crewLayer } from "./AgentCrewInstanceService.ts";
import { A2ALedger, layer as ledgerLayer } from "./LedgerService.ts";
import { runJ5A2AMigrations } from "./Migrations.ts";
import { ParticipantId, LedgerProjectId } from "./contracts.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const testLayer = Layer.mergeAll(
  database,
  ledgerLayer.pipe(Layer.provide(database)),
  crewLayer.pipe(Layer.provide(database)),
);
const createdAt = "2026-09-09T16:00:00.000Z";

it.effect("records a crew once, exposes membership, and lists by captain", () =>
  Effect.gen(function* () {
    yield* runJ5A2AMigrations();
    const projectId = LedgerProjectId.make("project:crew-instances");
    yield* (yield* A2ALedger).ensureProject({ projectId: projectId, createdAt });
    const service = yield* AgentCrewInstanceService;
    const captain = ParticipantId.make("agent:j5:a2a:captain");
    const input = {
      id: "crew:j5:a2a:mcp:session:spawn-crew:req",
      projectId,
      captainParticipantId: captain,
      captainThreadId: ThreadId.make("thread:captain"),
      displayName: "Review Pair",
      brief: "Implement and review the login fix.",
      createdAt,
      members: [
        {
          seatName: "builder",
          agentId: "builder",
          participantId: ParticipantId.make("agent:j5:a2a:thread:builder"),
          threadId: ThreadId.make("thread:builder"),
          reason: "Implements the fix",
        },
        {
          seatName: "critic",
          agentId: "critic",
          participantId: ParticipantId.make("agent:j5:a2a:thread:critic"),
          threadId: ThreadId.make("thread:critic"),
          reason: null,
        },
      ],
    };
    const first = yield* service.record(input);
    const replay = yield* service.record({ ...input, displayName: "Changed later" });
    assert.deepStrictEqual(replay, first);
    assert.equal(first.displayName, "Review Pair");
    assert.deepStrictEqual(
      first.members.map(({ seatName }) => seatName),
      ["builder", "critic"],
    );
    assert.isNull(first.archivedAt);
    assert.deepStrictEqual(yield* service.findMembership(input.members[1]!.participantId), {
      crewInstanceId: input.id,
      seatName: "critic",
    });
    assert.isNull(yield* service.findMembership(captain));
    assert.deepStrictEqual(yield* service.read(input.id), first);
    assert.isNull(yield* service.read("missing"));
    assert.deepStrictEqual(
      yield* service.listForCaptain({ projectId, captainParticipantId: captain }),
      [first],
    );
    assert.deepStrictEqual(
      yield* service.listForCaptain({
        projectId,
        captainParticipantId: ParticipantId.make("agent:j5:a2a:other"),
      }),
      [],
    );
    assert.deepStrictEqual(
      yield* service.listInvolving({
        threadIds: [ThreadId.make("thread:critic")],
        participantIds: [],
      }),
      [first],
    );
    assert.deepStrictEqual(
      yield* service.listInvolving({ threadIds: [], participantIds: [captain] }),
      [first],
    );
    assert.deepStrictEqual(
      yield* service.listInvolving({
        threadIds: [ThreadId.make("thread:unrelated")],
        participantIds: [ParticipantId.make("agent:j5:a2a:other")],
      }),
      [],
    );
    assert.deepStrictEqual(yield* service.listLive(), [first]);
    yield* service.markArchived(input.id, "2026-09-09T17:00:00.000Z");
    yield* service.markArchived(input.id, "2026-09-09T18:00:00.000Z");
    assert.equal((yield* service.read(input.id))?.archivedAt, "2026-09-09T17:00:00.000Z");
    assert.deepStrictEqual(yield* service.listLive(), []);
    // A retired Crew's seat is a plain agent again: it may spawn, propose, and be archived alone.
    assert.isNull(yield* service.findMembership(input.members[1]!.participantId));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps a seat on another machine as a pointer, and holds a seat here to its record", () =>
  Effect.gen(function* () {
    yield* runJ5A2AMigrations();
    const projectId = LedgerProjectId.make("project:crew-hosts");
    yield* (yield* A2ALedger).ensureProject({ projectId, createdAt });
    const service = yield* AgentCrewInstanceService;
    // The Captain's side: the member row names the machine and project the seat lives in.
    const host = {
      environmentId: EnvironmentId.make("environment:mac"),
      projectId: ProjectId.make("project:mac-app"),
    };
    const crew = yield* service.record({
      id: "crew:hosts",
      projectId,
      captainParticipantId: ParticipantId.make("agent:j5:a2a:captain"),
      captainThreadId: ThreadId.make("thread:captain"),
      displayName: "Release",
      brief: "Ship the build.",
      createdAt,
      members: [
        {
          seatName: "sitter",
          agentId: null,
          participantId: ParticipantId.make("agent:j5:a2a:thread:sitter"),
          threadId: ThreadId.make("thread:sitter"),
          reason: "Runs the iOS build",
          host,
        },
      ],
    });
    assert.deepStrictEqual(crew.members[0]?.host, host);

    // The host's side: a seat whose Crew is elsewhere is a member by its seat record.
    const seat = {
      threadId: ThreadId.make("thread:hosted"),
      participantId: ParticipantId.make("agent:j5:a2a:thread:hosted"),
      crewInstanceId: "crew:elsewhere",
      crewDisplayName: "Elsewhere",
      seatName: "sitter",
      captainEnvironmentId: EnvironmentId.make("environment:work"),
      captainParticipantId: ParticipantId.make("agent:j5:a2a:thread:far-captain"),
      captainThreadId: ThreadId.make("thread:far-captain"),
      roster: [
        {
          seat: "sitter",
          participantId: "agent:j5:a2a:thread:hosted",
          agentDisplayName: "custom",
          reason: null,
        },
      ],
      createdAt,
    };
    assert.isNull(yield* service.findMembership(seat.participantId));
    assert.equal(yield* service.recordHostSeat(seat), "recorded");
    assert.equal(yield* service.recordHostSeat(seat), "recorded");
    assert.equal(
      yield* service.recordHostSeat({ ...seat, crewInstanceId: "crew:other" }),
      "conflict",
    );
    assert.equal(
      yield* service.recordHostSeat({
        ...seat,
        captainEnvironmentId: EnvironmentId.make("environment:stranger"),
      }),
      "conflict",
    );
    assert.deepStrictEqual(yield* service.findMembership(seat.participantId), {
      crewInstanceId: "crew:elsewhere",
      seatName: "sitter",
    });
    const roster = [
      ...seat.roster,
      {
        seat: "critic",
        participantId: "agent:j5:a2a:thread:critic",
        agentDisplayName: "Critic",
        reason: "Reviews",
      },
    ];
    yield* service.updateHostSeatRoster(seat.threadId, roster);
    assert.deepStrictEqual((yield* service.readHostSeat(seat.threadId))?.roster, roster);
    yield* service.setHostSeatRetired(seat.threadId, createdAt, "critic");
    yield* service.setHostSeatRetired(seat.threadId, null);
    assert.isNull(yield* service.findMembership(seat.participantId));
  }).pipe(Effect.provide(testLayer)),
);

it.effect("decides concurrent additions inside one transaction so the cap holds", () =>
  Effect.gen(function* () {
    yield* runJ5A2AMigrations();
    const projectId = LedgerProjectId.make("project:crew-cap");
    yield* (yield* A2ALedger).ensureProject({ projectId: projectId, createdAt });
    const service = yield* AgentCrewInstanceService;
    const seat = (name: string) => ({
      seatName: name,
      agentId: "scout",
      participantId: ParticipantId.make(`agent:j5:a2a:thread:${name}`),
      threadId: ThreadId.make(`thread:${name}`),
      reason: null,
    });
    const instance = yield* service.record({
      id: "crew:cap",
      projectId,
      captainParticipantId: ParticipantId.make("agent:j5:a2a:captain-cap"),
      captainThreadId: ThreadId.make("thread:captain-cap"),
      displayName: "Nearly Full",
      brief: "Fill up.",
      createdAt,
      members: Array.from({ length: 11 }, (_, index) => seat(`s${index}`)),
    });
    assert.lengthOf(instance.members, 11);
    // Two approvals landing together: exactly one may take the twelfth seat.
    const [left, right] = yield* Effect.all(
      [
        service.addMembers("crew:cap", [seat("left")], { maxSeats: 12 }),
        service.addMembers("crew:cap", [seat("right")], { maxSeats: 12 }),
      ],
      { concurrency: "unbounded" },
    );
    assert.sameMembers([left.status, right.status], ["added", "cap-exceeded"]);
    const after = (yield* service.read("crew:cap"))!;
    assert.lengthOf(after.members, 12);
    assert.equal(after.version, 2);
    assert.equal(new Set(after.members.map((member) => member.addedVersion)).size, 2);
    // Ordinals stay unique because the base was decided under the same transaction.
    const ordinals = yield* (yield* SqlClient.SqlClient)<{ readonly unique_ordinals: number }>`
      SELECT COUNT(DISTINCT ordinal) AS unique_ordinals FROM j5_agent_crew_member
      WHERE crew_instance_id = 'crew:cap'
    `;
    assert.equal(Number(ordinals[0]?.unique_ordinals), 12);
    // Replaying the winner is idempotent and never counts against the cap again.
    const replay = yield* service.addMembers(
      "crew:cap",
      [seat(left.status === "added" ? "left" : "right")],
      { maxSeats: 12 },
    );
    assert.equal(replay.status, "added");
    assert.equal(replay.instance?.version, 2);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("refuses a same-name seat under a different identity, and any seat once retired", () =>
  Effect.gen(function* () {
    yield* runJ5A2AMigrations();
    const projectId = LedgerProjectId.make("project:crew-conflict");
    yield* (yield* A2ALedger).ensureProject({ projectId: projectId, createdAt });
    const service = yield* AgentCrewInstanceService;
    const seat = (name: string, identity: string) => ({
      seatName: name,
      agentId: "scout",
      participantId: ParticipantId.make(`agent:j5:a2a:thread:${identity}`),
      threadId: ThreadId.make(`thread:${identity}`),
      reason: null,
    });
    yield* service.record({
      id: "crew:conflict",
      projectId,
      captainParticipantId: ParticipantId.make("agent:j5:a2a:captain-conflict"),
      captainThreadId: ThreadId.make("thread:captain-conflict"),
      displayName: "Contested",
      brief: "Hold the line.",
      createdAt,
      members: [seat("reviewer", "reviewer-a")],
    });
    // Two open additions named the same seat: the second is not the first replayed.
    const clash = yield* service.addMembers("crew:conflict", [seat("reviewer", "reviewer-b")]);
    assert.equal(clash.status, "conflict");
    if (clash.status === "conflict") assert.deepStrictEqual(clash.conflicts, ["reviewer"]);
    assert.lengthOf((yield* service.read("crew:conflict"))!.members, 1);
    // The same identity replays as a no-op addition.
    const replay = yield* service.addMembers("crew:conflict", [seat("reviewer", "reviewer-a")]);
    assert.equal(replay.status, "added");
    // A retired Crew seats nobody, whatever the request.
    yield* service.markArchived("crew:conflict", "2026-09-09T17:00:00.000Z");
    const late = yield* service.addMembers("crew:conflict", [seat("late", "late")]);
    assert.equal(late.status, "archived");
    assert.lengthOf((yield* service.read("crew:conflict"))!.members, 1);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("brings back only a Crew that retired with its Captain", () =>
  Effect.gen(function* () {
    yield* runJ5A2AMigrations();
    const projectId = LedgerProjectId.make("project:crew-restore");
    yield* (yield* A2ALedger).ensureProject({ projectId: projectId, createdAt });
    const service = yield* AgentCrewInstanceService;
    const captainThreadId = ThreadId.make("thread:restore-captain");
    const record = (id: string) =>
      service.record({
        id,
        projectId,
        captainParticipantId: ParticipantId.make("agent:j5:a2a:restore-captain"),
        captainThreadId,
        displayName: id,
        brief: "Keep going.",
        createdAt,
        members: [],
      });
    yield* record("crew:with-captain");
    yield* record("crew:on-its-own");
    yield* service.markArchived("crew:with-captain", "2026-09-09T17:00:00.000Z", {
      withCaptain: true,
    });
    yield* service.markArchived("crew:on-its-own", "2026-09-09T17:00:00.000Z");
    assert.deepStrictEqual(
      (yield* service.listRetiredWithCaptain(captainThreadId)).map(({ id }) => id),
      ["crew:with-captain"],
    );
    assert.deepStrictEqual(
      (yield* service.listRetiredWithCaptain(ThreadId.make("thread:other"))).map(({ id }) => id),
      [],
    );
    assert.isFalse(yield* service.restoreWithCaptain("crew:on-its-own"));
    assert.isTrue(yield* service.restoreWithCaptain("crew:with-captain"));
    assert.isNull((yield* service.read("crew:with-captain"))?.archivedAt);
    assert.isNotNull((yield* service.read("crew:on-its-own"))?.archivedAt);
    // Restoring twice is a no-op, and a later archive on its own does not come back.
    assert.isFalse(yield* service.restoreWithCaptain("crew:with-captain"));
    yield* service.markArchived("crew:with-captain", "2026-09-09T18:00:00.000Z");
    assert.deepStrictEqual(yield* service.listRetiredWithCaptain(captainThreadId), []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("ignores legacy fixed ownership while adding members", () =>
  Effect.gen(function* () {
    yield* runJ5A2AMigrations();
    const projectId = LedgerProjectId.make("project:legacy-steps");
    yield* (yield* A2ALedger).ensureProject({ projectId, createdAt });
    const service = yield* AgentCrewInstanceService;
    const member = (seatName: string) => ({
      seatName,
      agentId: null,
      participantId: ParticipantId.make(`agent:j5:a2a:thread:${seatName}`),
      threadId: ThreadId.make(`thread:${seatName}`),
      reason: null,
    });
    const id = "crew:legacy-steps";
    yield* service.record({
      id,
      projectId,
      captainParticipantId: ParticipantId.make("agent:j5:a2a:captain"),
      captainThreadId: ThreadId.make("thread:captain"),
      displayName: "Legacy Crew",
      brief: "Ship it.",
      createdAt,
      members: [member("planner")],
    });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE j5_agent_crew_member SET playbook_step_ids = '["plan"]'
      WHERE crew_instance_id = ${id} AND seat_name = 'planner'`;
    assert.isUndefined((yield* service.read(id))?.members[0]?.playbookStepIds);
    const added = yield* service.addMembers(id, [
      { ...member("builder"), playbookStepIds: ["plan"] },
    ]);
    assert.equal(added.status, "added");
    assert.deepStrictEqual(
      (yield* service.read(id))?.members.map((seat) => seat.playbookStepIds),
      [undefined, undefined],
    );
    const rows = yield* sql<{ seat_name: string; playbook_step_ids: string | null }>`
      SELECT seat_name, playbook_step_ids FROM j5_agent_crew_member
      WHERE crew_instance_id = ${id} ORDER BY ordinal`;
    assert.deepStrictEqual(
      rows.map((row) => [row.seat_name, row.playbook_step_ids]),
      [
        ["planner", '["plan"]'],
        ["builder", null],
      ],
    );
  }).pipe(Effect.provide(testLayer)),
);

it.effect("swaps a replacement in for a seat without transferring legacy fixed steps", () =>
  Effect.gen(function* () {
    yield* runJ5A2AMigrations();
    const projectId = LedgerProjectId.make("project:crew-replace");
    yield* (yield* A2ALedger).ensureProject({ projectId, createdAt });
    const service = yield* AgentCrewInstanceService;
    const seat = (name: string, steps: ReadonlyArray<string>) => ({
      seatName: name,
      agentId: "scout",
      participantId: ParticipantId.make(`agent:j5:a2a:thread:${name}`),
      threadId: ThreadId.make(`thread:${name}`),
      reason: null,
      playbookStepIds: steps,
    });
    const id = "crew:replace";
    yield* service.record({
      id,
      projectId,
      captainParticipantId: ParticipantId.make("agent:j5:a2a:captain"),
      captainThreadId: ThreadId.make("thread:captain"),
      displayName: "Release",
      brief: "Ship it.",
      createdAt,
      members: [seat("builder", ["plan", "build", "fix"]), seat("reviewer", ["review"])],
    });
    yield* (yield* SqlClient.SqlClient)`UPDATE j5_agent_crew_member
      SET playbook_step_ids = '["plan","build","fix"]'
      WHERE crew_instance_id = ${id} AND seat_name = 'builder'`;
    yield* service.markArchived(id, "2026-09-09T17:00:00.000Z", { withCaptain: true });
    yield* service.restoreWithCaptain(id);
    // The new member reuses the seat name; `plan` is finished and stays on the old member.
    const replacement = {
      ...seat("builder", []),
      participantId: ParticipantId.make("agent:j5:a2a:thread:builder-2"),
      threadId: ThreadId.make("thread:builder-2"),
    };
    const input = {
      seatName: "builder",
      participantId: ParticipantId.make("agent:j5:a2a:thread:builder"),
      member: replacement,
      replacedAt: "2026-09-09T18:00:00.000Z",
    };
    const swapped = yield* service.replaceMember(id, input);
    assert.equal(swapped.status, "replaced");
    const crew = (yield* service.read(id))!;
    assert.deepStrictEqual(
      crew.members.map((member) => [member.seatName, member.participantId, member.playbookStepIds]),
      [
        ["builder", replacement.participantId, undefined],
        ["reviewer", ParticipantId.make("agent:j5:a2a:thread:reviewer"), undefined],
      ],
    );
    assert.deepStrictEqual(crew.replaced, [
      {
        seatName: "builder",
        agentId: "scout",
        participantId: input.participantId,
        threadId: ThreadId.make("thread:builder"),
        replacedBySeat: "builder",
        replacedByParticipantId: replacement.participantId,
        replacedAt: input.replacedAt,
      },
    ]);
    assert.equal(crew.version, 2);
    // A plain agent now: no membership, no seat toward the cap, and it stays out on a restore.
    assert.isNull(yield* service.findMembership(input.participantId));
    assert.deepStrictEqual(yield* service.findMembership(replacement.participantId), {
      crewInstanceId: id,
      seatName: "builder",
    });
    const added = yield* service.addMembers(id, [seat("scribe", [])], { maxSeats: 3 });
    assert.equal(added.status, "added");
    // A replay of the same swap writes nothing; a second replacement of the old member is refused.
    assert.equal((yield* service.replaceMember(id, input)).status, "replaced");
    const again = yield* service.replaceMember(id, {
      ...input,
      member: {
        ...replacement,
        participantId: ParticipantId.make("agent:j5:a2a:thread:builder-3"),
      },
    });
    assert.equal(again.status, "refused");
    assert.equal((yield* service.read(id))!.version, 3);
    yield* service.markArchived(id, "2026-09-09T19:00:00.000Z", { withCaptain: true });
    yield* service.restoreWithCaptain(id);
    const restored = (yield* service.read(id))!;
    assert.isFalse(restored.members.some((member) => member.participantId === input.participantId));
    assert.isNull(yield* service.findMembership(input.participantId));
  }).pipe(Effect.provide(testLayer)),
);

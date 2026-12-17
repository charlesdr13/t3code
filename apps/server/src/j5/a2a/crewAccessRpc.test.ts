import { assert, it } from "@effect/vitest";
import { RuntimeRequestId, type ThreadId } from "@t3tools/contracts";
import { LEVEL_PERMISSIONS, type PersonLevel, type PersonScope } from "@t3tools/contracts/j5";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { Access } from "../sharing/Access.ts";
import { PersonAccess } from "../sharing/PersonAccess.ts";
import { OTHER_PROJECT, PROJECT, device, thread } from "../sharing/test-support/accessHarness.ts";
import { conversationLayer } from "../sharing/test-support/conversationHarness.ts";
import { makeClientActionRpcHandlers } from "./clientActionRpc.ts";
import { ClientActionsService } from "./ClientActionsService.ts";
import { makeClientReadRpcHandlers } from "./clientReadRpc.ts";
import { ClientReadsService } from "./ClientReadsService.ts";
import { EnvironmentLinkService } from "./EnvironmentLinkService.ts";
import { participantIdForThread } from "./HomeRegistrar.ts";
import { PeerAdminService } from "./PeerAdminService.ts";
import { layer as readChangesLayer } from "./ReadChanges.ts";

/**
 * Who reads and answers a Crew's prompts (Crews AC23, Shared conversations AC11), and who lets an
 * agent's blocked persona past once: the access
 * checks of the real handlers, over real people and levels, with the Crew services stood in for.
 */

const AT = "2026-10-18T00:00:00.000Z";
const CAPTAIN = "thread:captain" as ThreadId;
const SEAT = "thread:seat" as ThreadId;
const ELSEWHERE = "thread:elsewhere" as ThreadId;

// A persona launch in this project refused for an agent on another machine.
const BLOCK = {
  projectId: PROJECT,
  view: {
    escalationId: "escalation-1",
    personaId: "reviewer",
    waivable: "model-not-eligible" as const,
    status: "open" as const,
    summary: "Persona reviewer is blocked.",
  },
};

const crewServices = Layer.mergeAll(
  Layer.mock(ClientReadsService)({
    personaBlock: () => Effect.succeed(BLOCK),
    crewProposals: Effect.succeed({
      proposals: [{ id: "proposal:roster", captainThreadId: CAPTAIN } as never],
    }),
    crewRuntimeRequests: Effect.succeed({
      requests: [{ threadId: SEAT, requestId: "request:seat", crewInstanceId: "crew:1" } as never],
    }),
    crewArchiveWorktrees: (crewInstanceIds) =>
      Effect.succeed(
        crewInstanceIds.map((crewInstanceId) => ({
          crewInstanceId,
          captainThreadId: CAPTAIN,
          seat: "builder",
          path: "/wt/builder",
          branch: "j5/builder",
          verdict: "remove" as const,
          reason: null,
        })),
      ),
    // Answers with the threads the handler's reach check passes, so a test reads that reach.
    spawnedChildren: (_threadIds, reaches) =>
      Effect.filter([CAPTAIN, SEAT, ELSEWHERE], reaches).pipe(
        Effect.map((reached) => ({ entries: [], spawnedByAgent: reached })),
      ),
  }),
  Layer.mock(ClientActionsService)({
    previewCrewProposal: () =>
      Effect.succeed({ proposalId: "proposal:roster", seats: [], approvalToken: "" }),
    personaBlock: () => Effect.succeed(BLOCK),
    allowPersonaBlock: () => Effect.succeed({ ...BLOCK.view, status: "granted" as const }),
    resolveCrewProposal: () => Effect.succeed({ proposal: {} as never, crewInstanceId: null }),
    respondCrewRuntimeRequest: (input) =>
      Effect.succeed({ threadId: input.threadId, requestId: input.requestId }),
    archiveCrew: (input) =>
      Effect.succeed({
        crewInstanceId: input.crewInstanceId,
        status: "archived",
        members: [],
        worktrees: [],
      }),
    allowPersonaOnce: () => Effect.succeed({ result: {} as never }),
    declinePersona: () => Effect.succeed({ result: {} as never }),
  }),
  Layer.mock(PeerAdminService)({}),
  Layer.mock(EnvironmentLinkService)({}),
  readChangesLayer,
);

/** A person's device, with the levels given through the access core. */
const connection = Effect.fn("test.connection")(function* (
  name: string,
  levels: ReadonlyArray<{ readonly scope: PersonScope; readonly level: PersonLevel }>,
) {
  const people = yield* PersonAccess;
  const access = yield* Access;
  const person = yield* people.createPerson({ displayName: name });
  for (const held of levels) yield* access.setLevel({ personId: person.personId, ...held });
  const { identity } = yield* device(person.personId, LEVEL_PERMISSIONS.collaborator);
  return { ...identity, personId: person.personId };
});

const handlersFor = (session: { readonly sessionId: string; readonly subject: string }) =>
  Effect.gen(function* () {
    const reads = yield* makeClientReadRpcHandlers(session as never);
    const actions = yield* makeClientActionRpcHandlers(session as never);
    return { reads, actions };
  }).pipe(Effect.provide(crewServices));

/** The Captain's thread with its seat beneath it, and an open roster it proposed. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* thread(CAPTAIN);
  yield* thread(SEAT, PROJECT, { parent: CAPTAIN, relationship: "subagent" });
  yield* sql`
    INSERT OR IGNORE INTO j5_a2a_project_ledger (project_id, created_at) VALUES (${PROJECT}, ${AT})
  `;
  yield* sql`
    INSERT INTO j5_agent_crew_proposal (
      id, project_id, captain_participant_id, captain_thread_id, crew_instance_id, kind, status,
      brief, display_name, requested_seats, approved_seats, created_at
    ) VALUES (
      'proposal:roster', ${PROJECT}, 'agent:captain', ${CAPTAIN}, NULL, 'roster', 'open',
      'Review.', 'Review', '[]', NULL, ${AT}
    )
  `;
});

const outcome = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.as("allowed"),
    Effect.catch((error) => Effect.succeed(`refused: ${error.message}`)),
  );

it.effect("a Viewer of the Captain sees the roster's prompt and cannot decide it (AC11)", () =>
  Effect.gen(function* () {
    yield* seed;
    const viewer = yield* connection("Vic", [
      { scope: { kind: "thread", threadId: CAPTAIN }, level: "viewer" },
    ]);
    const { reads, actions } = yield* handlersFor(viewer);
    assert.match(
      yield* outcome(
        actions["j5.crews.previewProposal"]({ proposalId: "proposal:roster", destinations: {} }),
      ),
      /^refused: You cannot write to this thread/,
    );
    const listed = yield* reads["j5.crews.listProposals"]();
    assert.deepStrictEqual(
      listed.proposals.map((proposal) => proposal.id),
      ["proposal:roster"],
    );
    assert.match(
      yield* outcome(
        actions["j5.crews.resolveProposal"]({ proposalId: "proposal:roster", decision: "decline" }),
      ),
      /^refused: You cannot write to this thread/,
    );
  }).pipe(Effect.provide(conversationLayer)),
);

it.effect("a Collaborator on a seat alone receives and answers that seat's approvals", () =>
  Effect.gen(function* () {
    yield* seed;
    const onSeat = yield* connection("Sam", [
      { scope: { kind: "thread", threadId: SEAT }, level: "collaborator" },
    ]);
    const { reads, actions } = yield* handlersFor(onSeat);
    const list = reads["j5.crews.listRuntimeRequests"]();
    const listed = yield* list;
    assert.deepStrictEqual(
      listed.requests.map((request) => request.threadId),
      [SEAT],
    );
    const answer = actions["j5.crews.respondRuntimeRequest"]({
      threadId: SEAT,
      requestId: RuntimeRequestId.make("request:seat"),
      decision: "accept",
    });
    assert.strictEqual(yield* outcome(answer), "allowed");
    // The Captain's own roster is not theirs to decide.
    assert.match(
      yield* outcome(
        actions["j5.crews.resolveProposal"]({ proposalId: "proposal:roster", decision: "decline" }),
      ),
      /^refused/,
    );
    // The same connection loses the host's approval when its seat becomes read-only.
    yield* (yield* Access).setLevel({
      personId: onSeat.personId,
      scope: { kind: "thread", threadId: SEAT },
      level: "viewer",
    });
    assert.deepStrictEqual((yield* list).requests, []);
    assert.match(yield* outcome(answer), /^refused: You cannot write to this thread/);
  }).pipe(Effect.provide(conversationLayer)),
);

it.effect("only an Owner archives a Crew, for now", () =>
  Effect.gen(function* () {
    yield* seed;
    const wide = yield* connection("Wendy", [{ scope: { kind: "server" }, level: "collaborator" }]);
    const owner = yield* connection("Olga", [{ scope: { kind: "server" }, level: "owner" }]);
    const archive = (session: typeof wide) =>
      handlersFor(session).pipe(
        Effect.flatMap(({ actions }) =>
          outcome(actions["j5.crews.archive"]({ crewInstanceId: "crew:1" } as never)),
        ),
      );
    assert.match(yield* archive(wide), /^refused: Only an Owner/);
    assert.strictEqual(yield* archive(owner), "allowed");
  }).pipe(Effect.provide(conversationLayer)),
);

it.effect("whoever writes to the asking agent's thread allows its persona once, or not", () =>
  Effect.gen(function* () {
    yield* seed;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO j5_a2a_exchange (
        project_id, exchange_id, sender_id, receiver_id, status, intent, opened_seq, created_at,
        updated_at
      ) VALUES (
        ${PROJECT}, 'ask:persona', ${participantIdForThread(CAPTAIN)}, 'human:someone', 'open',
        'Allow the reviewer once?', 1, ${AT}, ${AT}
      )
    `;
    const answer =
      (method: "j5.inbox.allowPersonaOnce" | "j5.inbox.declinePersona") =>
      (session: { readonly sessionId: string; readonly subject: string }) =>
        handlersFor(session).pipe(
          Effect.flatMap(({ actions }) =>
            outcome(actions[method]({ exchangeId: "ask:persona", clientRequestId: "answer-1" })),
          ),
        );
    const writer = yield* connection("Cole", [
      { scope: { kind: "thread", threadId: CAPTAIN }, level: "collaborator" },
    ]);
    const viewer = yield* connection("Vera", [
      { scope: { kind: "thread", threadId: CAPTAIN }, level: "viewer" },
    ]);
    // Writing to a seat is not writing to the Captain that asked.
    const onSeat = yield* connection("Sid", [
      { scope: { kind: "thread", threadId: SEAT }, level: "collaborator" },
    ]);
    for (const take of [answer("j5.inbox.allowPersonaOnce"), answer("j5.inbox.declinePersona")]) {
      assert.strictEqual(yield* take(writer), "allowed");
      assert.match(yield* take(viewer), /^refused: You cannot write to this thread/);
      assert.match(yield* take(onSeat), /^refused: You cannot write to this thread/);
    }
  }).pipe(Effect.provide(conversationLayer)),
);

it.effect("shows a Crew's worktree paths to whoever reaches its Captain, and to no one else", () =>
  Effect.gen(function* () {
    yield* seed;
    const onCaptain = yield* connection("Cara", [
      { scope: { kind: "thread", threadId: CAPTAIN }, level: "viewer" },
    ]);
    const elsewhere = yield* connection("Eli", [
      { scope: { kind: "thread", threadId: "thread:unrelated" as ThreadId }, level: "viewer" },
    ]);
    const read = (session: typeof onCaptain) =>
      handlersFor(session).pipe(
        Effect.flatMap(({ reads }) =>
          reads["j5.archive.readCrewWorktrees"]({ crewInstanceIds: ["crew:1"] }),
        ),
      );
    // The captain id the service reports is for filtering only; the client never sees it.
    assert.deepStrictEqual((yield* read(onCaptain)).worktrees, [
      {
        crewInstanceId: "crew:1",
        seat: "builder",
        path: "/wt/builder",
        branch: "j5/builder",
        verdict: "remove",
        reason: null,
      },
    ]);
    assert.deepStrictEqual((yield* read(elsewhere)).worktrees, []);
  }).pipe(Effect.provide(conversationLayer)),
);

it.effect(
  "tells each person of the spawned agents they reach, and no more after a level goes",
  () =>
    Effect.gen(function* () {
      yield* seed;
      yield* thread(ELSEWHERE, OTHER_PROJECT);
      const reached = (session: { readonly sessionId: string; readonly subject: string }) =>
        handlersFor(session).pipe(
          Effect.flatMap(({ reads }) =>
            reads["j5.fleet.listSpawnedChildren"]({ threadIds: [CAPTAIN, SEAT, ELSEWHERE] }),
          ),
          Effect.map((answer) => answer.spawnedByAgent),
        );
      const onSeat = yield* connection("Tia", [
        { scope: { kind: "thread", threadId: SEAT }, level: "viewer" },
      ]);
      assert.deepStrictEqual(yield* reached(onSeat), [SEAT]);

      const project = { kind: "project", projectId: PROJECT } as const;
      const onProject = yield* connection("Pat", [{ scope: project, level: "viewer" }]);
      // One set of handlers, as one connection holds, so reach is read per request.
      const { reads: projectReads } = yield* handlersFor(onProject);
      const reachedOnProject = projectReads["j5.fleet.listSpawnedChildren"]({
        threadIds: [CAPTAIN, SEAT, ELSEWHERE],
      }).pipe(Effect.map((answer) => answer.spawnedByAgent));
      assert.deepStrictEqual(yield* reachedOnProject, [CAPTAIN, SEAT]);

      // Down to the seat alone: the next read on the same connection follows.
      const access = yield* Access;
      const { personId } = onProject;
      yield* access.setLevel({
        personId,
        scope: { kind: "thread", threadId: SEAT },
        level: "viewer",
      });
      yield* access.removeLevel({ personId, scope: project });
      assert.deepStrictEqual(yield* reachedOnProject, [SEAT]);
    }).pipe(Effect.provide(conversationLayer)),
);

it.effect("a block for an agent elsewhere is allowed by whoever writes in its project (AC38)", () =>
  Effect.gen(function* () {
    yield* seed;
    const request = { escalationId: BLOCK.view.escalationId };
    const tried = Effect.fn("test.tried")(function* (
      name: string,
      levels: Parameters<typeof connection>[1],
    ) {
      const { reads, actions } = yield* handlersFor(yield* connection(name, levels));
      return {
        mayAllow: yield* reads["j5.inbox.readPersonaBlock"](request).pipe(
          Effect.map(({ mayAllow }) => mayAllow),
          Effect.orElseSucceed(() => "refused"),
        ),
        allow: yield* actions["j5.inbox.allowPersonaBlock"](request).pipe(
          Effect.map(({ escalation }) => escalation.status),
          Effect.orElseSucceed(() => "refused"),
        ),
      };
    });
    const inProject = { kind: "project" as const, projectId: PROJECT };
    const elsewhere = { kind: "project" as const, projectId: OTHER_PROJECT };
    assert.deepStrictEqual(yield* tried("Cole", [{ scope: inProject, level: "collaborator" }]), {
      mayAllow: true,
      allow: "granted",
    });
    // Reading the block shows the other machine's reasons, so only those who may allow it read it.
    assert.deepStrictEqual(yield* tried("Vic", [{ scope: inProject, level: "viewer" }]), {
      mayAllow: "refused",
      allow: "refused",
    });
    assert.deepStrictEqual(yield* tried("Otto", [{ scope: elsewhere, level: "collaborator" }]), {
      mayAllow: "refused",
      allow: "refused",
    });
  }).pipe(Effect.provide(conversationLayer)),
);

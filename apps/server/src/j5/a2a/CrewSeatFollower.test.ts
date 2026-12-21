import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadShell,
  type PeerLink,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { AgentCrewInstanceService, layer as crewLayer } from "./AgentCrewInstanceService.ts";
import { CrewSeatFinishNotifier, type SeatRunFacts } from "./CrewSeatFinishNotifier.ts";
import { CrewSeatFollower, layer as followerLayer } from "./CrewSeatFollower.ts";
import { CREW_SEAT_WATCH_MAX_MS } from "./CrewSeatPeer.ts";
import { A2ALedger, layer as ledgerLayer } from "./LedgerService.ts";
import { runJ5A2AMigrations } from "./Migrations.ts";
import { ReadChanges } from "./ReadChanges.ts";
import { agentThreadShell } from "../test-support/threadShell.ts";
import { LedgerProjectId, ParticipantId } from "./contracts.ts";

const NOW = DateTime.makeUnsafe("2026-11-29T12:00:00.000Z");
const seatThread = ThreadId.make("thread:sitter");
const mac = EnvironmentId.make("environment:mac");
const projectId = LedgerProjectId.make("ledger:follow");

const macLink: PeerLink = {
  environmentId: mac,
  label: "Mac",
  urls: [],
  access: "full-access",
  linkedAt: NOW,
  expiresAt: DateTime.add(NOW, { days: 30 }),
  lastReachedAt: null,
  lastError: null,
};

const shell = (status: OrchestrationV2ThreadShell["status"]) =>
  agentThreadShell(seatThread, status);

it.effect(
  "keeps what the host shows of a seat, tells a failed run once, and marks a gone seat",
  () =>
    Effect.gen(function* () {
      const calls: Array<{ readonly action: string; readonly request: unknown }> = [];
      const told: Array<SeatRunFacts> = [];
      const answer = {
        next: Effect.void as Effect.Effect<unknown, OrchestratorMcpFailure>,
        roster: Effect.succeed({ updated: true }) as Effect.Effect<unknown, OrchestratorMcpFailure>,
        act: Effect.succeed({ result: "archived" }) as Effect.Effect<
          unknown,
          OrchestratorMcpFailure
        >,
        linked: true,
      };
      const database = NodeSqliteClient.layer({ filename: ":memory:" });
      const layer = followerLayer.pipe(
        Layer.provideMerge(crewLayer.pipe(Layer.provide(database))),
        Layer.provideMerge(ledgerLayer.pipe(Layer.provide(database))),
        Layer.provideMerge(database),
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.mock(PeerMcpClient.PeerMcpClient)({
              call: (input) => {
                const { action, request } = input.arguments as {
                  readonly action: string;
                  readonly request: unknown;
                };
                calls.push({ action, request });
                return (
                  action === "watch"
                    ? answer.next
                    : action === "roster"
                      ? answer.roster
                      : answer.act
                ) as never;
              },
            }),
            Layer.mock(PeerLinks.PeerLinks)({
              get: () => Effect.sync(() => (answer.linked ? Option.some(macLink) : Option.none())),
            }),
            Layer.mock(ServerEnvironment.ServerEnvironment)({
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:work")),
            }),
            Layer.mock(CrewSeatFinishNotifier)({
              reportFailedRun: (_instance, _seat, facts) =>
                Effect.sync(() => void told.push(facts)),
            }),
            Layer.mock(ThreadManagementService)({ getThreadShell: () => Effect.succeed(null) }),
            Layer.succeed(
              ReadChanges,
              ReadChanges.of({ notify: () => Effect.void, changes: Stream.empty }),
            ),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        yield* runJ5A2AMigrations();
        yield* (yield* A2ALedger).ensureProject({ projectId, createdAt: DateTime.formatIso(NOW) });
        const crews = yield* AgentCrewInstanceService;
        const follower = yield* CrewSeatFollower;
        const recorded = {
          id: "crew:follow",
          projectId,
          captainParticipantId: ParticipantId.make("agent:j5:a2a:thread:captain"),
          captainThreadId: ThreadId.make("thread:captain"),
          displayName: "Release",
          brief: "Ship the build.",
          createdAt: DateTime.formatIso(NOW),
          members: [
            {
              seatName: "sitter",
              agentId: null,
              participantId: ParticipantId.make("agent:j5:a2a:thread:sitter"),
              threadId: seatThread,
              reason: "Runs the build",
              host: { environmentId: mac, projectId: ProjectId.make("project:mac-app") },
            },
          ],
        };
        const crew = yield* crews.record(recorded);
        const member = () =>
          crews.read(crew.id).pipe(
            Effect.map((instance) => {
              const found = instance!.members[0]!;
              return { instance: instance!, member: { ...found, host: found.host! } };
            }),
          );
        // Before any read, as after a launch the host never answered, nothing is known of it.
        assert.isUndefined((yield* member()).member.hostFollow);
        const fresh = { seen: null, rosterOwed: true };
        const notFound = Effect.fail(
          new OrchestratorMcpFailure({ code: "thread_not_found", message: "Seat thread gone." }),
        );

        // Never shown yet, the seat may still be on its way there: absent is retried, not gone.
        answer.next = notFound;
        const unseen = yield* member();
        const early = yield* Effect.flip(
          follower.followOnce(unseen.instance, unseen.member, fresh),
        );
        assert.equal(early.code, "thread_not_found");
        assert.isUndefined((yield* member()).member.hostFollow);
        // Likewise what it is owed: kept until its launch lands there, then sent.
        answer.act = notFound;
        const waiting = { stop: { commandId: "stop:waiting", byAgent: true } };
        yield* crews.oweHost(crew.id, crew.members[0]!, waiting);
        const unmade = yield* member();
        yield* Effect.flip(follower.payOwed(unmade.instance, unmade.member));
        assert.deepStrictEqual((yield* member()).member.hostOwed, waiting);
        // A link that ended takes what it was owed with it, so its seat is gone and nothing waits.
        answer.act = Effect.fail(
          new OrchestratorMcpFailure({ code: "capability_denied", message: "Link revoked." }),
        );
        const revoked = yield* crews.record({
          ...recorded,
          id: "crew:revoked",
          members: recorded.members.map((seat) => ({
            ...seat,
            participantId: ParticipantId.make("agent:j5:a2a:thread:runner"),
            threadId: ThreadId.make("thread:runner"),
          })),
        });
        yield* crews.oweHost(revoked.id, revoked.members[0]!, waiting);
        const ending = (yield* crews.read(revoked.id))!;
        const ended = ending.members[0]!;
        yield* follower.payOwed(ending, { ...ended, host: ended.host! });
        const after = (yield* crews.read(revoked.id))!.members[0]!;
        assert.isUndefined(after.hostOwed);
        assert.include(after.hostFollow!.goneReason!, "Link revoked.");
        yield* crews.clearHostOwed(crew.id, crew.members[0]!, waiting);
        assert.isUndefined((yield* member()).member.hostOwed);
        answer.act = Effect.succeed({ result: "archived" });

        // A failed run there: kept, told once, and the roster sent on the first look.
        answer.next = Effect.succeed({
          state_key: "failed:run:1",
          shell: shell("failed"),
          not_started: false,
          runs_seen_through: 1,
          failed_runs: [
            {
              run_id: RunId.make("run:1"),
              ordinal: 1,
              failure: null,
              reply: "The iOS build failed: no signing identity.",
            },
          ],
        });
        calls.length = 0;
        const first = yield* member();
        assert.deepStrictEqual(yield* follower.followOnce(first.instance, first.member, fresh), {
          seen: "failed:run:1",
          rosterOwed: false,
        });
        const kept = (yield* member()).member.hostFollow!;
        assert.include(kept.shellJson!, '"status":"failed"');
        assert.isFalse(kept.notStarted);
        assert.isNotNull(kept.readAt);
        assert.deepStrictEqual(
          calls.map(({ action }) => action),
          ["watch", "roster"],
        );
        assert.lengthOf(told, 1);
        assert.equal(told[0]?.reply, "The iOS build failed: no signing identity.");

        // The next look asks past what it saw, and a run already told is not told again.
        calls.length = 0;
        const again = yield* member();
        const cursor = { seen: "failed:run:1", rosterOwed: false };
        yield* follower.followOnce(again.instance, again.member, cursor);
        assert.deepStrictEqual(calls, [
          {
            action: "watch",
            request: {
              thread_id: seatThread,
              crew_instance_id: crew.id,
              seen: "failed:run:1",
              runs_after: 1,
              timeout_ms: CREW_SEAT_WATCH_MAX_MS,
            },
          },
        ]);
        assert.lengthOf(told, 1);

        // A roster that didn't land stays owed for the next look.
        answer.roster = Effect.fail(
          new OrchestratorMcpFailure({ code: "orchestration_error", message: "Asleep." }),
        );
        const owed = yield* member();
        assert.deepStrictEqual(
          yield* follower.followOnce(owed.instance, owed.member, { ...cursor, rosterOwed: true }),
          { seen: "failed:run:1", rosterOwed: true },
        );

        // A stop and an archive its host didn't answer: sent until each lands, the archive
        // stopping the seat first.
        yield* crews.oweHost(crew.id, crew.members[0]!, {
          stop: { commandId: "stop:sitter", byAgent: false },
        });
        yield* crews.oweHost(crew.id, crew.members[0]!, {
          archive: {
            requestKey: "archive:far",
            archivedAt: "2026-11-29T13:00:00.000Z",
            interruptCommandId: "interrupt:sitter",
            archiveCommandId: "archive:sitter",
          },
        });
        answer.act = Effect.fail(
          new OrchestratorMcpFailure({ code: "peer_unreachable", message: "Asleep." }),
        );
        const owing = yield* member();
        yield* Effect.flip(follower.payOwed(owing.instance, owing.member));
        assert.isDefined((yield* member()).member.hostOwed?.stop);
        answer.act = Effect.succeed({ result: "archived" });
        calls.length = 0;
        const woken = yield* member();
        yield* follower.payOwed(woken.instance, woken.member);
        assert.isUndefined((yield* member()).member.hostOwed);
        assert.deepStrictEqual(
          calls.map(({ action }) => action),
          ["stop", "archive"],
        );
        assert.isTrue((calls[1]!.request as { readonly stop_first: boolean }).stop_first);

        // A stop owed while an older one is on its way: the older landing doesn't settle it.
        yield* crews.oweHost(crew.id, crew.members[0]!, {
          stop: { commandId: "stop:older", byAgent: false },
        });
        const paying = yield* member();
        answer.act = crews
          .oweHost(crew.id, crew.members[0]!, { stop: { commandId: "stop:newer", byAgent: true } })
          .pipe(Effect.orDie, Effect.as({ result: "already_idle" }));
        yield* follower.payOwed(paying.instance, paying.member);
        assert.equal((yield* member()).member.hostOwed?.stop?.commandId, "stop:newer");
        answer.act = Effect.succeed({ result: "already_idle" });
        const newer = yield* member();
        yield* follower.payOwed(newer.instance, newer.member);
        assert.isUndefined((yield* member()).member.hostOwed);

        const swap = yield* crews.record({
          ...recorded,
          id: "crew:swap",
          members: [
            {
              ...recorded.members[0]!,
              participantId: ParticipantId.make("agent:former"),
              threadId: ThreadId.make("thread:former"),
            },
          ],
        });
        const old = swap.members[0]!;
        yield* crews.replaceMember(swap.id, {
          seatName: old.seatName,
          participantId: old.participantId,
          replacedAt: DateTime.formatIso(NOW),
          member: {
            ...old,
            participantId: ParticipantId.make("agent:successor"),
            threadId: ThreadId.make("thread:successor"),
          },
        });
        const former = (yield* crews.read(swap.id))!.replaced![0]!;
        yield* crews.oweHost(swap.id, former, waiting);
        const swapped = (yield* crews.read(swap.id))!;
        const owingFormer = swapped.replaced![0]!;
        yield* follower.payOwed(swapped, { ...owingFormer, host: owingFormer.host! });
        assert.include(calls.at(-1)!.request as object, {
          thread_id: old.threadId,
          replaced_by: old.seatName,
        });
        assert.isUndefined((yield* crews.read(swap.id))!.replaced![0]!.hostOwed);

        // An archive its Crew's restore dropped after this look read it is not sent.
        const archive = {
          requestKey: "archive:dropped",
          archivedAt: "2026-11-29T13:00:00.000Z",
          interruptCommandId: "interrupt:dropped",
          archiveCommandId: "archive:dropped",
        };
        yield* crews.oweHost(crew.id, crew.members[0]!, { archive });
        const beforeRestore = yield* member();
        yield* crews.clearHostOwed(crew.id, crew.members[0]!, { archive });
        calls.length = 0;
        yield* follower.payOwed(beforeRestore.instance, beforeRestore.member);
        assert.deepStrictEqual(calls, []);

        // A call its link refused: retried while the link stands, gone once it was removed. What
        // the seat was owed goes with it.
        const removedLink = Effect.fail(
          new OrchestratorMcpFailure({ code: "invalid_request", message: "Not linked." }),
        );
        for (const [id, owes] of [
          ["looked", false],
          ["owed", true],
        ] as const) {
          const removed = yield* crews.record({
            ...recorded,
            id: `crew:${id}`,
            members: recorded.members.map((seat) => ({
              ...seat,
              participantId: ParticipantId.make(`agent:j5:a2a:thread:${id}`),
              threadId: ThreadId.make(`thread:${id}`),
            })),
          });
          if (owes) yield* crews.oweHost(removed.id, removed.members[0]!, waiting);
          const read = crews.read(removed.id).pipe(
            Effect.map((instance) => {
              const found = instance!.members[0]!;
              return { instance: instance!, member: { ...found, host: found.host! } };
            }),
          );
          const { instance, member: unlinked } = yield* read;
          answer.next = removedLink;
          answer.act = removedLink;
          const look = owes
            ? follower.payOwed(instance, unlinked)
            : follower.followOnce(instance, unlinked, fresh);
          answer.linked = true;
          assert.equal((yield* Effect.flip(look)).code, "invalid_request");
          answer.linked = false;
          yield* look;
          const dropped = (yield* read).member;
          assert.isUndefined(dropped.hostOwed);
          assert.include(dropped.hostFollow!.goneReason!, "Not linked.");
        }
        answer.linked = true;

        // The seat is gone there once it was shown: its row stays, marked gone, following stops.
        answer.next = notFound;
        const last = yield* member();
        assert.equal(yield* follower.followOnce(last.instance, last.member, cursor), "gone");
        const gone = (yield* member()).member.hostFollow!;
        assert.isNotNull(gone.goneAt);
        assert.include(gone.goneReason!, "Seat thread gone.");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("follows a seat again when its Crew came back as its follower was ending", () =>
  Effect.gen(function* () {
    const revisions = yield* Queue.unbounded<number>();
    const watched = yield* Deferred.make<void>();
    const paying = yield* Deferred.make<void>();
    const held = yield* Deferred.make<void>();
    const scanned = yield* Queue.unbounded<void>();
    const acts: Array<string> = [];
    const database = NodeSqliteClient.layer({ filename: ":memory:" });
    const crewsLayer = Layer.effect(
      AgentCrewInstanceService,
      Effect.gen(function* () {
        const store = yield* AgentCrewInstanceService;
        return AgentCrewInstanceService.of({
          ...store,
          listFollowed: () =>
            store.listFollowed().pipe(Effect.tap(() => Queue.offer(scanned, undefined))),
          // The follower has read the retired Crew, and waits for the lock the restore holds.
          serialize: (id, effect) =>
            Deferred.succeed(paying, undefined).pipe(
              Effect.andThen(Deferred.await(held)),
              Effect.andThen(store.serialize(id, effect)),
            ),
        });
      }),
    ).pipe(Layer.provide(crewLayer.pipe(Layer.provide(database))));
    const archive = {
      requestKey: "archive:far",
      archivedAt: "2026-11-29T13:00:00.000Z",
      interruptCommandId: "interrupt:sitter",
      archiveCommandId: "archive:sitter",
    };
    const services = followerLayer.pipe(
      Layer.provideMerge(crewsLayer),
      Layer.provideMerge(ledgerLayer.pipe(Layer.provide(database))),
      Layer.provideMerge(database),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: (input) => {
              const { action } = input.arguments as { readonly action: string };
              acts.push(action);
              return (
                action === "watch"
                  ? Deferred.succeed(watched, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.succeed({ updated: true })
              ) as never;
            },
          }),
          Layer.mock(PeerLinks.PeerLinks)({}),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:work")),
          }),
          Layer.mock(CrewSeatFinishNotifier)({}),
          Layer.mock(ThreadManagementService)({ getThreadShell: () => Effect.succeed(null) }),
          Layer.succeed(
            ReadChanges,
            ReadChanges.of({
              notify: () => Effect.void,
              changes: Stream.fromQueue(revisions).pipe(Stream.map((crew) => ({ crew }) as never)),
            }),
          ),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      yield* runJ5A2AMigrations();
      yield* (yield* A2ALedger).ensureProject({ projectId, createdAt: DateTime.formatIso(NOW) });
      const crews = yield* AgentCrewInstanceService;
      const crew = yield* crews.record({
        id: "crew:back",
        projectId,
        captainParticipantId: ParticipantId.make("agent:j5:a2a:thread:captain"),
        captainThreadId: ThreadId.make("thread:captain"),
        displayName: "Release",
        brief: "Ship the build.",
        createdAt: DateTime.formatIso(NOW),
        members: [
          {
            seatName: "sitter",
            agentId: null,
            participantId: ParticipantId.make("agent:j5:a2a:thread:sitter"),
            threadId: seatThread,
            reason: null,
            host: { environmentId: mac, projectId: ProjectId.make("project:mac-app") },
          },
        ],
      });
      yield* crews.markArchived(crew.id, archive.archivedAt, { withCaptain: true });
      yield* crews.oweHost(crew.id, crew.members[0]!, { archive });
      yield* CrewSeatFollower;
      yield* Queue.offer(revisions, 1);
      yield* Deferred.await(paying);
      yield* Queue.take(scanned);

      // The restore: the debt dropped, the Crew live, its change scanned while it is still followed.
      yield* crews.clearHostOwed(crew.id, crew.members[0]!, { archive });
      assert.isTrue(yield* crews.restoreWithCaptain(crew.id));
      yield* Queue.offer(revisions, 2);
      yield* Queue.take(scanned);
      yield* Deferred.succeed(held, undefined);

      yield* Deferred.await(watched);
      assert.notInclude(acts, "archive");
    }).pipe(Effect.provide(services));
  }).pipe(Effect.scoped),
);

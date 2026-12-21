import { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { forkParked } from "../../serverActivation.ts";
import {
  AgentCrewInstanceService,
  type AgentCrewInstance,
  type CrewThread,
  crewThreads,
  type CrewSeatHost,
  type CrewSeatOwedArchive,
  type CrewSeatOwedStop,
} from "./AgentCrewInstanceService.ts";
import { CrewSeatFinishNotifier } from "./CrewSeatFinishNotifier.ts";
import {
  actOnSeatHost,
  callCrewSeat,
  captainOf,
  CrewSeatArchiveResult,
  CrewSeatStopResult,
  CREW_SEAT_WATCH_MAX_MS,
  CrewSeatWatchResult,
  CrewSeatPeerError,
  seatEnded,
  sendSeatRoster,
} from "./CrewSeatPeer.ts";
import { ReadChanges } from "./ReadChanges.ts";

/** A host that stops answering is retried, backing off to this, as upstream's follower does. */
const FOLLOW_MAX_BACKOFF = Duration.minutes(5);
/** How the follower retries. */
const CrewSeatFollowRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "t3/j5/a2a/CrewSeatFollower/RetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, FOLLOW_MAX_BACKOFF)),
        ),
      ),
  },
);

const encodeShell = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadShell)),
);

type HostedMember = CrewThread & { readonly host: CrewSeatHost };

/** Where a follow stands: the seat state last shown, and whether its roster is owed. */
interface FollowCursor {
  readonly seen: string | null;
  readonly rosterOwed: boolean;
}

/**
 * Follows every Crew seat on another machine for its Captain here, as upstream's remote-delegate
 * follower does for a task, but never finishing with a run, since a seat lasts: what the host shows,
 * each failed run, and the roster on each (re)start. It stops, marking the seat gone, when its link
 * refuses or its thread ends there.
 */
export class CrewSeatFollower extends Context.Service<
  CrewSeatFollower,
  {
    /** One look at a seat: what the host shows of it now, then the follow's own steps. For tests. */
    readonly followOnce: (
      instance: AgentCrewInstance,
      member: HostedMember,
      cursor: FollowCursor,
    ) => Effect.Effect<
      { readonly seen: string; readonly rosterOwed: boolean } | "gone",
      CrewSeatPeerError
    >;
    /** Sends what the seat is owed, settling each act that lands. For tests. */
    readonly payOwed: (
      instance: AgentCrewInstance,
      member: HostedMember,
    ) => Effect.Effect<void, CrewSeatPeerError>;
  }
>()("t3/j5/a2a/CrewSeatFollower") {}

const make = Effect.gen(function* () {
  const crews = yield* AgentCrewInstanceService;
  const threads = yield* ThreadManagementService;
  const notifier = yield* CrewSeatFinishNotifier;
  const changes = yield* ReadChanges;
  const retry = yield* CrewSeatFollowRetrySchedule;
  const links = yield* PeerLinks.PeerLinks;

  /** A step here that failed: retried like an unanswered host, never a stop to following. */
  const local = (what: string) => (cause: unknown) =>
    new CrewSeatPeerError({
      code: "orchestration_error",
      detail: `${what} failed here: ${cause instanceof Error ? cause.message : String(cause)}`,
      refused: false,
    });

  const markGone = (instance: AgentCrewInstance, member: HostedMember) =>
    Effect.fnUntraced(function* (error: CrewSeatPeerError) {
      yield* crews
        .markHostGone(instance.id, member, {
          goneAt: DateTime.formatIso(yield* DateTime.now),
          reason: error.detail,
        })
        .pipe(Effect.mapError(local("Marking the seat gone")));
      return "gone" as const;
    });

  /** An answer that ends the seat marks it gone; any other fails, to be retried. */
  const goneIfEnded = (instance: AgentCrewInstance, member: HostedMember) =>
    Effect.fnUntraced(function* (error: CrewSeatPeerError) {
      if (!(yield* seatEnded(member, error, links))) return yield* error;
      return yield* markGone(instance, member)(error);
    });

  /**
   * Sends each stop or archive the seat is owed (Crews AC19, AC21). One that landed is settled, as
   * is every one of a seat that ended there; any other answer fails the step, so following backs
   * off and sends it again. An owed archive stops the seat's delegated tasks first, and is read and
   * sent under the Crew's lock, so a restore that drops it never runs between the two.
   */
  const payOwed = Effect.fn("j5.a2a.crewSeatFollower.payOwed")(function* (
    instance: AgentCrewInstance,
    member: HostedMember,
  ) {
    const owed = member.hostOwed;
    if (owed === undefined) return;
    const settle = (
      act: { readonly stop: CrewSeatOwedStop } | { readonly archive: CrewSeatOwedArchive },
    ) =>
      crews
        .clearHostOwed(instance.id, member, act)
        .pipe(Effect.mapError(local("Settling an owed act")));
    const send = <S extends Schema.Decoder<unknown>>(
      current: HostedMember,
      action: "stop" | "archive",
      request: object,
      success: S,
    ) =>
      current.hostFollow?.goneAt != null
        ? Effect.void
        : actOnSeatHost({ instance, member: current, action, request, success }).pipe(
            Effect.provideService(ThreadManagementService, threads),
            Effect.asVoid,
            Effect.catch((error) => goneIfEnded(instance, current)(error).pipe(Effect.asVoid)),
          );
    if (owed.stop !== undefined) {
      yield* send(
        member,
        "stop",
        {
          command_id: owed.stop.commandId,
          by_agent: owed.stop.byAgent,
          ...("replacedAt" in member ? { replaced_by: member.replacedBySeat } : {}),
        },
        CrewSeatStopResult,
      );
      yield* settle({ stop: owed.stop });
    }
    if (owed.archive !== undefined)
      yield* crews.serialize(
        instance.id,
        Effect.gen(function* () {
          const current = yield* crews
            .read(instance.id)
            .pipe(Effect.mapError(local("Reading the Crew")));
          const fresh =
            current === null
              ? undefined
              : crewThreads(current).find(
                  (candidate) =>
                    candidate.seatName === member.seatName &&
                    candidate.threadId === member.threadId,
                );
          const archive = fresh?.hostOwed?.archive;
          if (fresh?.host === undefined || archive === undefined) return;
          yield* send(
            { ...fresh, host: fresh.host },
            "archive",
            {
              request_key: archive.requestKey,
              archived_at: archive.archivedAt,
              interrupt_command_id: archive.interruptCommandId,
              archive_command_id: archive.archiveCommandId,
              stop_first: true,
            },
            CrewSeatArchiveResult,
          );
          yield* settle({ archive });
        }),
      );
  });

  const followOnce = Effect.fn("j5.a2a.crewSeatFollower.followOnce")(function* (
    instance: AgentCrewInstance,
    member: HostedMember,
    cursor: FollowCursor,
  ) {
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const here = yield* environment.getEnvironmentId;
    const captain = yield* captainOf(instance).pipe(
      Effect.provideService(ThreadManagementService, threads),
    );
    const watched = yield* callCrewSeat({
      environmentId: member.host.environmentId,
      action: "watch",
      request: {
        thread_id: member.threadId,
        crew_instance_id: instance.id,
        seen: cursor.seen,
        runs_after: member.hostFollow?.runOrdinal ?? null,
        timeout_ms: CREW_SEAT_WATCH_MAX_MS,
      },
      sender: { environmentId: here, threadId: captain.threadId, title: captain.title },
      limits: captain.limits,
      success: Schema.toCodecJson(CrewSeatWatchResult),
    }).pipe(Effect.catch(goneIfEnded(instance, member)));
    if (watched === "gone") return "gone";
    // A watch can outlive a replacement or an addition. Never send the roster it started with.
    const current = yield* crews.read(instance.id).pipe(Effect.mapError(local("Reading the Crew")));
    if (!current?.members.some((seat) => seat.threadId === member.threadId)) return "gone";
    yield* crews
      .recordHostRead(instance.id, member, {
        shellJson: encodeShell(watched.shell),
        notStarted: watched.not_started,
        readAt: DateTime.formatIso(yield* DateTime.now),
      })
      .pipe(Effect.mapError(local("Keeping what the host showed")));
    // Owed from each (re)start until a send lands: the host's copy may be behind.
    const rosterOwed = cursor.rosterOwed
      ? yield* sendSeatRoster({ instance: current, member, here, captain }).pipe(
          Effect.as(false),
          Effect.orElseSucceed(() => true),
        )
      : false;
    // Each failed run in order, and the cursor moved only after its notice, so none is skipped.
    let toldRunId: string | null = null;
    for (const failed of watched.failed_runs) {
      if (failed.run_id !== member.hostFollow?.toldRunId)
        yield* notifier
          .reportFailedRun(instance, member.seatName, {
            threadId: member.threadId,
            runId: failed.run_id,
            runStatus: "failed",
            failure: failed.failure,
            reply: failed.reply,
          })
          .pipe(Effect.mapError(local("Telling the Captain")));
      toldRunId = failed.run_id;
      yield* crews
        .markHostRunsSeen(instance.id, member, { ordinal: failed.ordinal, toldRunId })
        .pipe(Effect.mapError(local("Recording the run told")));
    }
    if (watched.runs_seen_through !== null)
      yield* crews
        .markHostRunsSeen(instance.id, member, {
          ordinal: watched.runs_seen_through,
          toldRunId,
        })
        .pipe(Effect.mapError(local("Recording the runs seen")));
    return { seen: watched.state_key, rosterOwed };
  });

  const following = new Set<string>();

  /** Follows one seat until it is gone, leaves the roster, or its Crew retires. Whether it ended so. */
  const follow = (instanceId: string, threadId: string) =>
    Effect.suspend(() => {
      let cursor: FollowCursor = { seen: null, rosterOwed: true };
      const step = Effect.gen(function* () {
        const instance = yield* crews
          .read(instanceId)
          .pipe(Effect.mapError(local("Reading the Crew")));
        const member =
          instance === null
            ? undefined
            : crewThreads(instance).find((candidate) => candidate.threadId === threadId);
        if (instance === null || member?.host === undefined) return true;
        const hosted = { ...member, host: member.host };
        // What the seat is owed goes first, so a retired Crew's seat is archived there too.
        yield* payOwed(instance, hosted);
        if (
          "replacedAt" in member ||
          instance.archivedAt !== null ||
          member.hostFollow?.goneAt != null
        )
          return true;
        const result = yield* followOnce(instance, hosted, cursor);
        if (result === "gone") return true;
        cursor = { seen: result.seen, rosterOwed: result.rosterOwed };
        return false;
      });
      return step.pipe(
        // A failed look starts again from a fresh read, re-sending the roster.
        Effect.tapError(() =>
          Effect.sync(() => {
            cursor = { seen: null, rosterOwed: true };
          }),
        ),
        Effect.retry(retry),
        Effect.repeat({ while: (done) => !done }),
        Effect.ensuring(Effect.sync(() => following.delete(threadId))),
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logError("J5 stopped following a Crew seat on another machine", { cause }).pipe(
            Effect.as(false),
          ),
        ),
      );
    });

  return { followOnce, payOwed, follow, following, changes };
});

export const layer = Layer.effect(
  CrewSeatFollower,
  Effect.gen(function* () {
    const { followOnce, payOwed, follow, following, changes } = yield* make;
    const crews = yield* AgentCrewInstanceService;
    // Followers live as long as this service, so shutting down stops them.
    const followers = yield* Scope.Scope;
    const peerClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
    const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    // A server that can't reach linked machines has no seats elsewhere to follow.
    if (Option.isSome(peerClient) && Option.isSome(environment)) {
      const linked = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(PeerMcpClient.PeerMcpClient, peerClient.value),
          Effect.provideService(ServerEnvironment.ServerEnvironment, environment.value),
        );
      // Every seat elsewhere not yet followed that is live or owed an act; a new one, or a new
      // debt, appears with a `crew` change.
      const scan: Effect.Effect<void> = Effect.gen(function* () {
        for (const instance of yield* crews.listFollowed())
          for (const member of crewThreads(instance))
            if (
              member.host !== undefined &&
              ((!("replacedAt" in member) &&
                instance.archivedAt === null &&
                member.hostFollow?.goneAt == null) ||
                member.hostOwed !== undefined) &&
              !following.has(member.threadId)
            ) {
              following.add(member.threadId);
              yield* linked(follow(instance.id, member.threadId)).pipe(
                // It may have come back while this one was ending, its change already scanned.
                Effect.flatMap((ended) => (ended ? scan : Effect.void)),
                Effect.forkIn(followers),
              );
            }
      }).pipe(Effect.ignoreCause({ log: true }));
      yield* forkParked(
        changes.changes.pipe(
          Stream.map((revisions) => revisions.crew),
          Stream.changes,
          Stream.runForEach(() => scan),
        ),
      );
    }
    // The test doors reach linked machines as following does; without them, unanswered.
    const reach = <A>(
      effect: Effect.Effect<
        A,
        CrewSeatPeerError,
        PeerMcpClient.PeerMcpClient | ServerEnvironment.ServerEnvironment
      >,
    ) =>
      Option.isSome(peerClient) && Option.isSome(environment)
        ? effect.pipe(
            Effect.provideService(PeerMcpClient.PeerMcpClient, peerClient.value),
            Effect.provideService(ServerEnvironment.ServerEnvironment, environment.value),
          )
        : Effect.fail(
            new CrewSeatPeerError({
              code: "peer_unreachable",
              detail: "This server can't reach linked machines.",
              refused: false,
            }),
          );
    return CrewSeatFollower.of({
      followOnce: Effect.fn("CrewSeatFollower.followOnce")(function* (instance, member, cursor) {
        return yield* reach(followOnce(instance, member, cursor));
      }),
      payOwed: Effect.fn("CrewSeatFollower.payOwed")(function* (instance, member) {
        return yield* reach(payOwed(instance, member));
      }),
    });
  }),
);

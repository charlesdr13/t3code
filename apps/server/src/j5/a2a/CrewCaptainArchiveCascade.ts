import type { OrchestrationV2StoredEvent, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import {
  AgentCrewInstanceService,
  crewArchiveThreads,
  type AgentCrewInstance,
  type CrewThread,
  crewThreads,
  type CrewSeatHost,
} from "./AgentCrewInstanceService.ts";
import { ArchiveCrewService } from "./ArchiveCrewService.ts";
import { moveSeat, restoreSeat } from "./crewSeatActs.ts";
import { actOnSeatHost, CrewSeatRestoreResult, CrewSeatSettleResult } from "./CrewSeatPeer.ts";
import { CrewWorktrees } from "./CrewWorktrees.ts";
import { participantIdForThread } from "./HomeRegistrar.ts";
import { crewSeatRequestKey, lifecycleCommandId } from "./spawnIds.ts";

const CASCADE_SESSION = "j5-captain-archive-cascade";

export interface CrewCaptainArchiveCascadeShape {
  /**
   * When a Captain's lifecycle event commits, carry its Crews with it: archive or delete retires
   * its live Crews as units, unarchive brings back the Crews its archive retired, and settle or
   * unsettle does the same to every seat of its live Crews. Returns the ids of the Crews it acted
   * on, or null when the event was not a Captain's.
   */
  readonly handleStoredEvent: (
    stored: OrchestrationV2StoredEvent,
  ) => Effect.Effect<ReadonlyArray<string> | null>;
  /**
   * The boot sweep, for an archive or delete the stream missed while the server was down: retire
   * live Crews whose Captain is archived or gone. Returns the ids of the Crews it retired.
   */
  readonly reconcile: Effect.Effect<ReadonlyArray<string>>;
}

export class CrewCaptainArchiveCascade extends Context.Service<
  CrewCaptainArchiveCascade,
  CrewCaptainArchiveCascadeShape
>()("t3/j5/a2a/CrewCaptainArchiveCascade") {}

/**
 * A Crew never outlives its Captain (Crews AC17). Upstream's command has committed when J5 sees it,
 * from any door, so this reactor carries the Crews along: an archive retires them as units, stamped
 * so the unarchive restores them; settle and unsettle go to each seat. Command ids derive from
 * Captain, Crew, seat and occurrence, so replays converge. A failed Crew is logged, skipped.
 */
export const layer = Layer.effect(
  CrewCaptainArchiveCascade,
  Effect.gen(function* () {
    const crews = yield* AgentCrewInstanceService;
    const archives = yield* ArchiveCrewService;
    const worktrees = yield* CrewWorktrees;
    const threads = yield* ThreadManagementService;
    const peerClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
    const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const terminals = yield* TerminalManager.TerminalManager;
    const provideThreads = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(ThreadManagementService, threads),
        Effect.provideService(TerminalManager.TerminalManager, terminals),
      );

    /**
     * A settle or restore of a seat on another machine runs there by the same code. One its host
     * doesn't answer is not retried (Crews AC17); one gone there has nothing to bring along.
     */
    const onHost = (
      instance: AgentCrewInstance,
      member: CrewThread & { readonly host: CrewSeatHost },
      action: "settle" | "restore",
      request: object,
    ) =>
      member.hostFollow?.goneAt != null || Option.isNone(peerClient) || Option.isNone(environment)
        ? Effect.void
        : actOnSeatHost({
            instance,
            member,
            action,
            request,
            success: action === "settle" ? CrewSeatSettleResult : CrewSeatRestoreResult,
          }).pipe(
            Effect.provideService(PeerMcpClient.PeerMcpClient, peerClient.value),
            Effect.provideService(ServerEnvironment.ServerEnvironment, environment.value),
            provideThreads,
            Effect.asVoid,
            Effect.catch((error) =>
              Effect.logWarning(
                "J5 could not carry a Captain's act to a Crew seat on another machine",
                {
                  crewInstanceId: instance.id,
                  seatName: member.seatName,
                  action,
                  detail: error.detail,
                },
              ),
            ),
          );

    const retire = Effect.fn("j5.a2a.captainArchiveCascade.retire")(function* (
      captainThreadId: ThreadId,
      instance: AgentCrewInstance,
      occurrence: string,
    ) {
      const requestKey = `${captainThreadId}:${instance.id}:${occurrence}`;
      const archivedAt = DateTime.formatIso(yield* DateTime.now);
      const outcome = yield* archives.archive({
        providerSessionId: CASCADE_SESSION,
        callerParticipantId: null,
        projectId: instance.projectId,
        crewInstanceId: instance.id,
        clientRequestKey: requestKey,
        confirmationSatisfied: true,
        archivedAt,
        withCaptain: true,
        commandIds: (seatName) => ({
          interruptCommandId: lifecycleCommandId({
            providerSessionId: CASCADE_SESSION,
            requestKey: crewSeatRequestKey(requestKey, seatName),
            operation: "archive-crew-interrupt",
          }),
          archiveCommandId: lifecycleCommandId({
            providerSessionId: CASCADE_SESSION,
            requestKey: crewSeatRequestKey(requestKey, seatName),
            operation: "archive-crew-thread",
          }),
        }),
      });
      yield* Effect.logInfo("J5 Captain archived; its Crew retired as a unit", {
        captainThreadId,
        crewInstanceId: instance.id,
        status: outcome.status,
      });
    });

    /** Run one Crew's step once; a failure is logged and reads as not acted on. */
    const once = <E>(
      captainThreadId: ThreadId,
      instance: AgentCrewInstance,
      step: Effect.Effect<void, E>,
    ) =>
      step.pipe(
        Effect.as(true),
        Effect.catchCause((cause) =>
          Effect.logWarning("J5 Captain lifecycle cascade failed for a Crew", {
            captainThreadId,
            crewInstanceId: instance.id,
            cause,
          }).pipe(Effect.as(false)),
        ),
      );

    const seatCommandId = (
      captainThreadId: ThreadId,
      instance: AgentCrewInstance,
      seatName: string,
      operation: string,
      occurrence: string,
    ) =>
      lifecycleCommandId({
        providerSessionId: CASCADE_SESSION,
        requestKey: crewSeatRequestKey(`${captainThreadId}:${instance.id}:${occurrence}`, seatName),
        operation,
      });

    /**
     * Settle or unsettle every seat of one live Crew that is not already there, except an archived
     * seat or one with no live thread. Settle skips a seat upstream's auto-settle would leave alone
     * (see `seatFollowsCaptainSettle`). Unsettle only reaches settled seats, so a seat that never
     * settled keeps upstream's automatic settlement.
     */
    const moveSeats = Effect.fn("j5.a2a.captainArchiveCascade.moveSeats")(function* (
      captainThreadId: ThreadId,
      instance: AgentCrewInstance,
      to: "settle" | "unsettle",
      occurrence: string,
    ) {
      let moved = false;
      for (const member of instance.members) {
        const commandId = seatCommandId(
          captainThreadId,
          instance,
          member.seatName,
          `captain-${to}`,
          occurrence,
        );
        if (member.host !== undefined) {
          yield* onHost(instance, { ...member, host: member.host }, "settle", {
            to,
            command_id: commandId,
          });
          continue;
        }
        if (yield* moveSeat(member, to, commandId).pipe(provideThreads)) moved = true;
      }
      if (moved)
        yield* Effect.logInfo(`J5 Captain ${to}d; its Crew's seats followed`, {
          captainThreadId,
          crewInstanceId: instance.id,
        });
    });

    /**
     * Bring back a Crew that retired with its Captain: unarchive each archived seat (the lifecycle
     * reactor restores its agent), then clear the Crew's stamp last, so a restore cut short leaves
     * it retired and archiving and unarchiving the Captain again resumes it.
     */
    const restore = Effect.fn("j5.a2a.captainArchiveCascade.restore")(function* (
      captainThreadId: ThreadId,
      instance: AgentCrewInstance,
      occurrence: string,
    ) {
      yield* crews.serialize(
        instance.id,
        Effect.gen(function* () {
          // Read under the lock: its follower sends an owed archive under the same one.
          const current = (yield* crews.read(instance.id)) ?? instance;
          // Replaced members' threads come back too; they stay replaced, off the roster.
          for (const member of crewArchiveThreads(current)) {
            const commandId = seatCommandId(
              captainThreadId,
              instance,
              member.seatName,
              "captain-unarchive",
              occurrence,
            );
            const seat = crewThreads(current).find(
              (candidate) => candidate.threadId === member.threadId,
            );
            if (seat?.host !== undefined) {
              // The Crew is back, so an archive still owed to the seat is no longer its to land.
              if (seat.hostOwed?.archive !== undefined)
                yield* crews.clearHostOwed(instance.id, seat, {
                  archive: seat.hostOwed.archive,
                });
              yield* onHost(instance, { ...seat, host: seat.host }, "restore", {
                command_id: commandId,
              });
              continue;
            }
            yield* restoreSeat(member, commandId).pipe(provideThreads);
          }
          // Its worktrees are in use again: an open approval to remove them is moot.
          if (yield* crews.restoreWithCaptain(instance.id))
            yield* worktrees.withdrawCleanup(instance.id);
        }),
      );
      yield* Effect.logInfo("J5 Captain unarchived; its Crew came back with it", {
        captainThreadId,
        crewInstanceId: instance.id,
      });
    });

    const commandedBy = Effect.fn("j5.a2a.captainArchiveCascade.commandedBy")(function* (
      threadId: ThreadId,
    ) {
      // Placement and membership rows may already be gone for a deleted thread; the Crew
      // record names its Captain's thread directly, so the lookup needs no home.
      const involving = yield* crews.listInvolving({
        threadIds: [threadId],
        participantIds: [participantIdForThread(threadId)],
      });
      return involving.filter((instance) => instance.captainThreadId === threadId);
    });

    const handleStoredEvent: CrewCaptainArchiveCascadeShape["handleStoredEvent"] = Effect.fn(
      "j5.a2a.captainArchiveCascade.handleStoredEvent",
    )(
      function* (stored) {
        const event = stored.event;
        const threadId = event.threadId;
        const occurrence = String(event.id);
        const acted: Array<string> = [];
        switch (event.type) {
          case "thread.archived":
          case "thread.deleted": {
            const live = (yield* commandedBy(threadId)).filter(
              (instance) => instance.archivedAt === null,
            );
            if (live.length === 0) return null;
            for (const instance of live)
              if (yield* once(threadId, instance, retire(threadId, instance, occurrence)))
                acted.push(instance.id);
            return acted;
          }
          case "thread.unarchived": {
            const retired = yield* crews.listRetiredWithCaptain(threadId);
            if (retired.length === 0) return null;
            for (const instance of retired)
              if (yield* once(threadId, instance, restore(threadId, instance, occurrence)))
                acted.push(instance.id);
            return acted;
          }
          case "thread.settled":
          case "thread.unsettled": {
            const live = (yield* commandedBy(threadId)).filter(
              (instance) => instance.archivedAt === null,
            );
            if (live.length === 0) return null;
            const to = event.type === "thread.settled" ? "settle" : "unsettle";
            for (const instance of live)
              if (yield* once(threadId, instance, moveSeats(threadId, instance, to, occurrence)))
                acted.push(instance.id);
            return acted;
          }
          default:
            return null;
        }
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("J5 Captain lifecycle cascade skipped", { cause }).pipe(Effect.as(null)),
      ),
    );

    /**
     * When the Captain's thread was archived or deleted, as an ISO timestamp; null while it is
     * live. A deleted thread keeps its projection with `deletedAt` set, so both read as facts; a
     * projection that cannot be read is the store's problem, and the sweep leaves that Captain's
     * Crews alone this pass.
     */
    const captainGoneAt = Effect.fn("j5.a2a.captainArchiveCascade.captainGoneAt")(function* (
      instance: AgentCrewInstance,
    ) {
      const read = yield* Effect.result(threads.getThreadRecords(instance.captainThreadId, []));
      if (Result.isFailure(read)) {
        yield* Effect.logWarning("J5 Captain archive sweep could not read a Captain thread", {
          captainThreadId: instance.captainThreadId,
          crewInstanceId: instance.id,
          cause: read.failure,
        });
        return null;
      }
      const goneAt = read.success.thread.deletedAt ?? read.success.thread.archivedAt;
      return goneAt === null ? null : DateTime.formatIso(goneAt);
    });

    const reconcile: CrewCaptainArchiveCascadeShape["reconcile"] = Effect.gen(function* () {
      const retired: Array<string> = [];
      for (const instance of yield* crews.listLive()) {
        // A defect while reading one Captain skips that Crew, not the sweep.
        const goneAt = yield* captainGoneAt(instance).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("J5 Captain archive sweep could not read a Captain thread", {
              captainThreadId: instance.captainThreadId,
              crewInstanceId: instance.id,
              cause,
            }).pipe(Effect.as(null)),
          ),
        );
        if (goneAt === null) continue;
        // The Captain's archive time names this occurrence, so a Captain archived again after an
        // unarchive gets fresh command ids. One Crew's failed retirement is logged and left for
        // the next boot; the sweep still reaches every other orphaned Crew.
        const occurrence = `sweep:${goneAt}`;
        const captain = instance.captainThreadId;
        if (yield* once(captain, instance, retire(captain, instance, occurrence)))
          retired.push(instance.id);
      }
      if (retired.length > 0)
        yield* Effect.logInfo("J5 Captain archive sweep retired orphaned Crews", { retired });
      return retired;
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("J5 Captain archive sweep failed", { cause }).pipe(Effect.as([])),
      ),
    );

    return CrewCaptainArchiveCascade.of({ handleStoredEvent, reconcile });
  }),
);

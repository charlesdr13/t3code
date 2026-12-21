import type { CommandId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import {
  AgentCrewInstanceService,
  type AgentCrewInstance,
  type CrewThread,
  type CrewSeatHost,
} from "./AgentCrewInstanceService.ts";
import { A2AArchiveFacts } from "./ArchiveFactsService.ts";
import type { ParticipantId, LedgerProjectId } from "./contracts.ts";
import { type SeatStopResult, stopSeat } from "./crewSeatActs.ts";
import {
  actOnSeatHost,
  crewSeatPeerServices,
  CrewSeatStopResult as HostStopResult,
  seatEnded,
} from "./CrewSeatPeer.ts";

/**
 * `never_created`: the seat's row was recorded but its thread never came to exist. `stop_owed`: a
 * seat on another machine whose host didn't answer; the stop is sent until it lands.
 * `not_followed`: one this machine no longer follows, which may still be running there.
 */
export type CrewSeatStopResult = SeatStopResult | "stop_owed" | "not_followed";

export interface StopCrewInput {
  /** The Captain calling over MCP, or null when a person stops the Crew from the app. */
  readonly callerParticipantId: ParticipantId | null;
  /** The caller's project when an agent calls; the Crew must live there. */
  readonly projectId: LedgerProjectId | null;
  readonly crewInstanceId: string;
  /** Deterministic per seat so a retried stop cannot stop twice. */
  readonly commandIds: (seatName: string) => { readonly interruptCommandId: CommandId };
}

export interface StopCrewOutcome {
  readonly crewInstanceId: string;
  readonly members: ReadonlyArray<{
    readonly seatName: string;
    readonly participantId: ParticipantId;
    readonly result: CrewSeatStopResult;
  }>;
}

export class CrewStopNotFoundError extends Schema.TaggedError<CrewStopNotFoundError>()(
  "CrewStopNotFoundError",
  { crewInstanceId: Schema.String },
) {
  override get message() {
    return `Crew ${this.crewInstanceId} does not exist.`;
  }
}

class CrewStopRequestError extends Schema.TaggedError<CrewStopRequestError>()(
  "CrewStopRequestError",
  { detail: Schema.String, nextStep: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

export class CrewStopOperationError extends Schema.TaggedError<CrewStopOperationError>()(
  "CrewStopOperationError",
  { phase: Schema.String, seatName: Schema.NullOr(Schema.String), cause: Schema.Defect() },
) {
  override get message() {
    return `Stopping the crew failed while ${this.phase}${this.seatName === null ? "" : ` (seat ${this.seatName})`}: ${this.cause instanceof Error ? this.cause.message : String(this.cause)}`;
  }
}

export type CrewStopError = CrewStopNotFoundError | CrewStopRequestError | CrewStopOperationError;

export interface CrewStopServiceShape {
  /**
   * Stop every seat the way upstream's Stop does (`thread.stop`); nothing settles or archives, and
   * the Crew stays live so any seat can be messaged again. Only the Captain or a person may stop a
   * Crew: stopping is a controller's act, and a member owns nothing about its crewmates' turns.
   */
  readonly stop: (input: StopCrewInput) => Effect.Effect<StopCrewOutcome, CrewStopError>;
}

export class CrewStopService extends Context.Service<CrewStopService, CrewStopServiceShape>()(
  "t3/j5/a2a/CrewStopService",
) {}

/**
 * A seat on another machine is stopped there by the same code. One its host doesn't answer is
 * owed, and its follower sends it until it lands. One this machine no longer follows may still
 * run there, and only its machine can stop it (Jackson, 2026-12-02).
 */
export const stopOnHost = Effect.fn("j5.a2a.crewStop.stopOnHost")(function* (
  { peerClient, environment, links }: Effect.Success<typeof crewSeatPeerServices>,
  instance: AgentCrewInstance,
  member: CrewThread & { readonly host: CrewSeatHost },
  commandId: CommandId,
  byAgent: boolean,
) {
  const crews = yield* AgentCrewInstanceService;
  const threads = yield* ThreadManagementService;

  if (member.hostFollow?.goneAt != null) return "not_followed" as const;
  const owe = crews
    .oweHost(instance.id, member, {
      stop: { commandId, byAgent },
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new CrewStopOperationError({
            phase: "recording a stop owed",
            seatName: member.seatName,
            cause,
          }),
      ),
      Effect.as("stop_owed" as const),
    );
  if (Option.isNone(peerClient) || Option.isNone(environment)) return yield* owe;
  const stopped = yield* actOnSeatHost({
    instance,
    member,
    action: "stop",
    request: {
      command_id: commandId,
      by_agent: byAgent,
      ...("replacedAt" in member ? { replaced_by: member.replacedBySeat } : {}),
    },
    success: HostStopResult,
  }).pipe(
    Effect.provideService(PeerMcpClient.PeerMcpClient, peerClient.value),
    Effect.provideService(ServerEnvironment.ServerEnvironment, environment.value),
    Effect.provideService(ThreadManagementService, threads),
    Effect.result,
  );
  if (stopped._tag === "Success") return stopped.success.result;
  // An answer that ends the seat ends following here at once; any other owes the stop.
  if (!(yield* seatEnded(member, stopped.failure, Option.getOrUndefined(links)))) return yield* owe;
  yield* crews
    .markHostGone(instance.id, member, {
      goneAt: DateTime.formatIso(yield* DateTime.now),
      reason: stopped.failure.detail,
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new CrewStopOperationError({
            phase: "marking a seat no longer followed",
            seatName: member.seatName,
            cause,
          }),
      ),
    );
  return "not_followed" as const;
});

export const layer = Layer.effect(
  CrewStopService,
  Effect.gen(function* () {
    const crews = yield* AgentCrewInstanceService;
    const threads = yield* ThreadManagementService;
    const archiveFacts = yield* A2AArchiveFacts;
    const hostServices = yield* crewSeatPeerServices;
    // Under the Crew's unit lock, like archive, so a seat mid-spawn is never read as missing.
    const stop: CrewStopServiceShape["stop"] = Effect.fn("j5.a2a.crewStop.stop")(
      function* (input) {
        const instance = yield* crews
          .read(input.crewInstanceId)
          .pipe(
            Effect.mapError(
              (cause) =>
                new CrewStopOperationError({ phase: "reading the crew", seatName: null, cause }),
            ),
          );
        if (instance === null)
          return yield* new CrewStopNotFoundError({ crewInstanceId: input.crewInstanceId });
        if (input.projectId !== null && instance.projectId !== input.projectId)
          return yield* new CrewStopRequestError({
            detail: `Crew ${instance.id} lives in project ${instance.projectId}, and the caller is in project ${input.projectId}.`,
            nextStep: "A Captain stops a Crew from the Crew's own project.",
          });
        if (
          input.callerParticipantId !== null &&
          instance.captainParticipantId !== input.callerParticipantId
        )
          return yield* new CrewStopRequestError({
            detail: `Crew ${instance.id} is commanded by ${instance.captainParticipantId}; only its Captain or the human may stop it.`,
            nextStep:
              "Ask the Captain with j5_send_message, or stop one agent with t3_thread_interrupt and stop: true.",
          });
        if (instance.archivedAt !== null)
          return yield* new CrewStopRequestError({
            detail: `Crew ${instance.id} was archived at ${instance.archivedAt}; there is nothing running to stop.`,
            nextStep: "Nothing to do.",
          });
        const byAgent = input.callerParticipantId !== null;
        const members = yield* Effect.forEach(
          instance.members,
          (member) =>
            Effect.gen(function* () {
              const commandId = input.commandIds(member.seatName).interruptCommandId;
              const result: CrewSeatStopResult =
                member.host === undefined
                  ? yield* stopSeat(member, { commandId, byAgent }).pipe(
                      Effect.provideService(ThreadManagementService, threads),
                      Effect.provideService(A2AArchiveFacts, archiveFacts),
                      Effect.mapError(
                        (error) =>
                          new CrewStopOperationError({
                            phase: error.phase,
                            seatName: member.seatName,
                            cause: error.cause,
                          }),
                      ),
                    )
                  : yield* stopOnHost(
                      hostServices,
                      instance,
                      { ...member, host: member.host },
                      commandId,
                      byAgent,
                    ).pipe(
                      Effect.provideService(AgentCrewInstanceService, crews),
                      Effect.provideService(ThreadManagementService, threads),
                    );
              return { seatName: member.seatName, participantId: member.participantId, result };
            }),
          { concurrency: 1 },
        );
        return { crewInstanceId: instance.id, members };
      },
      (unit, input) => crews.serialize(input.crewInstanceId, unit),
    );

    return CrewStopService.of({ stop });
  }),
);

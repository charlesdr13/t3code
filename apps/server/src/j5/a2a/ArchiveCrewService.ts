import { CommandId, MessageId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as Mac from "effect/crypto/Mac";

import * as PayloadSigner from "../../auth/PayloadSigner.ts";
import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { base64UrlDecodeUtf8, base64UrlEncode } from "../../auth/utils.ts";
import type { CrewArchiveWorktree } from "@t3tools/contracts/j5";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import {
  AgentCrewInstanceService,
  crewArchiveThreads,
  type AgentCrewInstance,
  type CrewThread,
  crewThreads,
  type CrewSeatHost,
} from "./AgentCrewInstanceService.ts";
import {
  ArchiveAgentConsequenceFacts,
  ArchiveAgentService,
  type ArchiveAgentResult,
} from "./ArchiveAgentService.ts";
import { ParticipantId, LedgerProjectId } from "./contracts.ts";
import {
  actOnSeatHost,
  CrewSeatArchiveResult,
  CrewSeatFactsResult,
  CrewSeatPeerError,
  seatEnded,
} from "./CrewSeatPeer.ts";
import { CrewWorktrees, type CrewSeatSession } from "./CrewWorktrees.ts";
import { lifecycleCommandId, lifecycleId } from "./spawnIds.ts";

const TOKEN_VERSION = "j5-crew-archive-confirmation/v1" as const;
const TOKEN_SECRET_NAME = "j5-a2a-archive-confirmation-v1";
const TOKEN_SECRET_BYTES = 32;
const ARCHIVED_NOTE_SESSION = "crew-archived-by-person";

/** One member's consequences, keyed by seat so the Captain can see who is waiting on whom. */
const ArchiveCrewMemberFacts = Schema.Struct({
  seatName: Schema.String,
  participantId: ParticipantId,
  threadId: ThreadId,
  alreadyArchived: Schema.Boolean,
  /**
   * The seat's row was recorded but its thread never came to exist (a launch or addition that
   * failed before reaching it). Nothing runs there, so the unit retires past it.
   */
  neverCreated: Schema.Boolean,
  // Lazy: ArchiveAgentService can still be initialising here through an import cycle.
  facts: Schema.suspend((): typeof ArchiveAgentConsequenceFacts => ArchiveAgentConsequenceFacts),
});
export type ArchiveCrewMemberFacts = typeof ArchiveCrewMemberFacts.Type;

const ArchiveCrewConsequenceFacts = Schema.Struct({
  members: Schema.Array(ArchiveCrewMemberFacts),
});
export type ArchiveCrewConsequenceFacts = typeof ArchiveCrewConsequenceFacts.Type;

export interface ArchiveCrewInput {
  readonly providerSessionId: string;
  /** The Captain calling over MCP, or null when a person archives the Crew from the app. */
  readonly callerParticipantId: ParticipantId | null;
  /** The project the caller named; null when the person's route only knows the Crew. */
  readonly projectId: LedgerProjectId | null;
  readonly crewInstanceId: string;
  readonly clientRequestKey: string;
  readonly confirmationToken?: string;
  /**
   * The person already confirmed a dialog that listed every seat's consequences, so no token is
   * issued or checked. Never set on the Captain's path, where the signed token is the confirmation.
   */
  readonly confirmationSatisfied?: boolean;
  readonly archivedAt: string;
  /** Set by the Captain cascade: the Crew comes back when its Captain is unarchived. */
  readonly withCaptain?: boolean;
  /** Per-seat command ids derive from the caller's request key so retries replay each member. */
  readonly commandIds: (seatName: string) => {
    readonly interruptCommandId: CommandId;
    readonly archiveCommandId: CommandId;
  };
}

export interface ArchiveCrewMemberResult {
  readonly seatName: string;
  readonly participantId: ParticipantId;
  /**
   * `archive_owed`: a seat on another machine whose host didn't answer; sent until it lands.
   * `not_followed`: one this machine no longer follows, which may still be running there.
   */
  readonly result: ArchiveAgentResult | "never_created" | "archive_owed" | "not_followed";
}

export interface ArchiveCrewOutcome {
  readonly status: ArchiveAgentResult;
  readonly members: ReadonlyArray<ArchiveCrewMemberResult>;
  /**
   * What the archive did with each worktree J5 created for the Crew's seats. Cleanup runs after
   * the archive commits and never fails it, so this reports removals, worktrees kept with the
   * reason, and removals that failed.
   */
  readonly worktrees: ReadonlyArray<CrewArchiveWorktree>;
}

export class ArchiveCrewNotFoundError extends Schema.TaggedError<ArchiveCrewNotFoundError>()(
  "ArchiveCrewNotFoundError",
  { crewInstanceId: Schema.String },
) {
  override get message(): string {
    return `Crew ${this.crewInstanceId} is not recorded in this environment. Call j5_list_participants to inspect the roster; only Crews launched from an approved roster can be archived as a unit.`;
  }
}

export class ArchiveCrewNotCaptainError extends Schema.TaggedError<ArchiveCrewNotCaptainError>()(
  "ArchiveCrewNotCaptainError",
  {
    crewInstanceId: Schema.String,
    captainParticipantId: ParticipantId,
    callerParticipantId: ParticipantId,
  },
) {
  override get message(): string {
    return `Crew ${this.crewInstanceId} is commanded by ${this.captainParticipantId}, not by ${this.callerParticipantId}. Only the Captain archives a Crew (R19); send the Captain an ask instead.`;
  }
}

class ArchiveCrewProjectMismatchError extends Schema.TaggedError<ArchiveCrewProjectMismatchError>()(
  "ArchiveCrewProjectMismatchError",
  { crewInstanceId: Schema.String, projectId: LedgerProjectId, expected: LedgerProjectId },
) {
  override get message(): string {
    return `Crew ${this.crewInstanceId} lives in project ${this.expected}, and the caller is in project ${this.projectId}. A Captain archives a Crew from the Crew's own project.`;
  }
}

export class ArchiveCrewConfirmationRequiredError extends Schema.TaggedError<ArchiveCrewConfirmationRequiredError>()(
  "ArchiveCrewConfirmationRequiredError",
  { facts: ArchiveCrewConsequenceFacts, confirmationToken: Schema.String },
) {
  override get message(): string {
    const waiting = this.facts.members.reduce(
      (count, member) => count + member.facts.openExchanges.length,
      0,
    );
    const running = this.facts.members.filter((member) => member.facts.runningTurn !== null).length;
    return `Archiving this Crew would end active work: ${waiting} open exchange(s) and ${running} running turn(s) across its seats. Review every listed member fact, check with the user before retiring a Crew that others are waiting on, then retry j5_archive_crew with the confirmation_token.`;
  }
}

export class ArchiveCrewConfirmationStaleError extends Schema.TaggedError<ArchiveCrewConfirmationStaleError>()(
  "ArchiveCrewConfirmationStaleError",
  { facts: ArchiveCrewConsequenceFacts, confirmationToken: Schema.NullOr(Schema.String) },
) {
  override get message(): string {
    return this.confirmationToken === null
      ? "The confirmation_token is stale because the Crew no longer has consequential work. Retry j5_archive_crew without a token."
      : "The confirmation_token is stale because the Crew's facts changed. Review the current member facts and retry j5_archive_crew with the new confirmation_token.";
  }
}

class ArchiveCrewConfirmationTokenError extends Schema.TaggedError<ArchiveCrewConfirmationTokenError>()(
  "ArchiveCrewConfirmationTokenError",
  { reason: Schema.Literals(["malformed", "unsupported-version"]) },
) {
  override get message(): string {
    return this.reason === "unsupported-version"
      ? "The confirmation_token uses an unsupported version. Call j5_archive_crew without a token to receive a current refusal."
      : "The confirmation_token is malformed or has an invalid signature. Call j5_archive_crew without a token to receive a current refusal.";
  }
}

export class ArchiveCrewPartialFailureError extends Schema.TaggedError<ArchiveCrewPartialFailureError>()(
  "ArchiveCrewPartialFailureError",
  {
    crewInstanceId: Schema.String,
    archivedSeats: Schema.Array(Schema.String),
    failedSeat: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const cause = this.cause instanceof Error ? this.cause.message : String(this.cause);
    return `j5_archive_crew retired seat(s) ${this.archivedSeats.join(", ") || "none"} of Crew ${this.crewInstanceId} but stopped at seat ${this.failedSeat}: ${cause} Retry j5_archive_crew with the same client_request_id and confirmation_token; retired seats replay as already archived and the rest continue.`;
  }
}

/**
 * Upstream refuses to archive a thread with running delegated tasks. Checked for every seat before
 * any is archived, so the unit never stops partway on it.
 */
export class ArchiveCrewDelegatedTasksError extends Schema.TaggedError<ArchiveCrewDelegatedTasksError>()(
  "ArchiveCrewDelegatedTasksError",
  { crewInstanceId: Schema.String, seats: Schema.Array(Schema.String) },
) {
  override get message(): string {
    return `Crew ${this.crewInstanceId} was not archived: seat(s) ${this.seats.join(", ")} still have running delegated tasks. Stop those seats (their tasks stop with them) or wait, then archive again. Nothing was archived.`;
  }
}

export type ArchiveCrewError =
  | ArchiveCrewDelegatedTasksError
  | ArchiveCrewNotFoundError
  | ArchiveCrewNotCaptainError
  | ArchiveCrewProjectMismatchError
  | ArchiveCrewConfirmationRequiredError
  | ArchiveCrewConfirmationStaleError
  | ArchiveCrewConfirmationTokenError
  | ArchiveCrewPartialFailureError;

const TokenMember = Schema.Struct({
  seat: Schema.String,
  participant_id: ParticipantId,
  open_exchange_ids: Schema.Array(Schema.String),
  running_turn_id: Schema.NullOr(Schema.String),
});
const TokenPayload = Schema.Struct({
  version: Schema.Literal(TOKEN_VERSION),
  provider_session_id: Schema.String,
  caller_participant_id: Schema.NullOr(ParticipantId),
  project_id: Schema.NullOr(LedgerProjectId),
  crew_instance_id: Schema.String,
  members: Schema.Array(TokenMember),
});
type TokenPayload = typeof TokenPayload.Type;
const TokenPayloadJson = Schema.fromJsonString(TokenPayload);
const decodeTokenPayloadJson = Schema.decodeUnknownEffect(TokenPayloadJson);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeTokenPayloadJson = Schema.encodeSync(TokenPayloadJson);

const payloadFor = (input: ArchiveCrewInput, facts: ArchiveCrewConsequenceFacts): TokenPayload => ({
  version: TOKEN_VERSION,
  provider_session_id: input.providerSessionId,
  caller_participant_id: input.callerParticipantId,
  project_id: input.projectId,
  crew_instance_id: input.crewInstanceId,
  members: facts.members.map((member) => ({
    seat: member.seatName,
    participant_id: member.participantId,
    open_exchange_ids: member.facts.openExchanges
      .map((exchange) => String(exchange.exchangeId))
      .toSorted(),
    running_turn_id:
      member.facts.runningTurn === null ? null : String(member.facts.runningTurn.runId),
  })),
});

type HostedMember = CrewThread & { readonly host: CrewSeatHost };

/** The seat on another machine behind this thread, if it is one. */
const hostedMember = (
  instance: AgentCrewInstance,
  threadId: ThreadId,
): HostedMember | undefined => {
  const member = crewThreads(instance).find((candidate) => candidate.threadId === threadId);
  return member?.host === undefined ? undefined : { ...member, host: member.host };
};

/** The seats whose threads exist; a seat that never came to exist has no worktree to look at. */
const createdSeats = (facts: ArchiveCrewConsequenceFacts) =>
  facts.members
    .filter((member) => !member.neverCreated)
    .map((member) => ({ seatName: member.seatName, threadId: member.threadId }));

/** Who the worktree approval is filed for. */
const approvalCrew = (instance: AgentCrewInstance, archivedAt: string) => ({
  crewInstanceId: instance.id,
  archivedAt: instance.archivedAt ?? archivedAt,
  crewName: instance.displayName,
  projectId: instance.projectId,
  captainThreadId: instance.captainThreadId,
});

const hasConsequences = (facts: ArchiveCrewConsequenceFacts) =>
  facts.members.some(
    (member) => member.facts.openExchanges.length > 0 || member.facts.runningTurn !== null,
  );

/** Retrying after a partial archive sees fewer consequences, never new ones; that still counts as confirmed. */
const isForwardOnlyRecovery = (confirmed: TokenPayload, current: TokenPayload): boolean => {
  if (
    confirmed.provider_session_id !== current.provider_session_id ||
    confirmed.caller_participant_id !== current.caller_participant_id ||
    confirmed.project_id !== current.project_id ||
    confirmed.crew_instance_id !== current.crew_instance_id
  ) {
    return false;
  }
  return current.members.every((member) => {
    const before = confirmed.members.find((candidate) => candidate.seat === member.seat);
    if (before === undefined) return false;
    const confirmedExchanges = new Set(before.open_exchange_ids);
    return (
      member.open_exchange_ids.every((id) => confirmedExchanges.has(id)) &&
      (member.running_turn_id === null || member.running_turn_id === before.running_turn_id)
    );
  });
};

/** One live Crew a Captain commands, with every seat's consequences, for the person's archive dialog. */
export interface ArchiveCrewCaptainFacts {
  readonly instance: AgentCrewInstance;
  readonly facts: ArchiveCrewConsequenceFacts;
}

export interface ArchiveCrewServiceShape {
  readonly archive: (
    input: ArchiveCrewInput,
  ) => Effect.Effect<ArchiveCrewOutcome, ArchiveCrewError>;
  /**
   * The live Crews directly under a Captain and their seats' open Exchanges and running turns,
   * read without mutation. A Captain is never archived alone (Crews AC17), so the person's
   * archive dialog shows these before the Crews retire ahead of their Captain.
   */
  readonly readCaptainFacts: (input: {
    readonly projectId: LedgerProjectId;
    readonly captainParticipantId: ParticipantId;
  }) => Effect.Effect<ReadonlyArray<ArchiveCrewCaptainFacts>, ArchiveCrewPartialFailureError>;
}

export class ArchiveCrewService extends Context.Service<
  ArchiveCrewService,
  ArchiveCrewServiceShape
>()("t3/j5/a2a/ArchiveCrewService") {}

/**
 * Crews archive only as a unit (R14) and only by their Captain (R19). The Captain sees every
 * member's open Exchanges and running turn in one refusal, confirms once with a signed token over
 * those facts, and then each member retires through the ordinary single-agent archive with its own
 * confirmation already satisfied. The platform composes nothing for a successor; it only records.
 */
export const layer = Layer.effect(
  ArchiveCrewService,
  Effect.gen(function* () {
    const archiveAgent = yield* ArchiveAgentService;
    const crews = yield* AgentCrewInstanceService;
    const worktrees = yield* CrewWorktrees;
    const secrets = yield* ServerSecretStore;
    const secret = secrets
      .getOrCreateRandom(TOKEN_SECRET_NAME, TOKEN_SECRET_BYTES)
      .pipe(Effect.orDie);
    const mac = yield* Mac.Mac;
    const signer = secret.pipe(
      Effect.flatMap(PayloadSigner.fromSecret),
      Effect.provideService(Mac.Mac, mac),
    );
    const peerClient = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
    const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const threads = yield* Effect.serviceOption(ThreadManagementService);
    const links = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks.PeerLinks));

    /** An act on a seat's host; where this server can't reach linked machines, unanswered. */
    const onHost = <S extends Schema.Decoder<unknown>>(
      instance: AgentCrewInstance,
      member: HostedMember,
      action: "facts" | "archive",
      request: object,
      success: S,
    ) =>
      Option.isNone(peerClient) || Option.isNone(environment) || Option.isNone(threads)
        ? Effect.fail(
            new CrewSeatPeerError({
              code: "peer_unreachable",
              detail: "This server can't reach linked machines.",
              refused: false,
            }),
          )
        : actOnSeatHost({ instance, member, action, request, success }).pipe(
            Effect.provideService(PeerMcpClient.PeerMcpClient, peerClient.value),
            Effect.provideService(ServerEnvironment.ServerEnvironment, environment.value),
            Effect.provideService(ThreadManagementService, threads.value),
          );

    /**
     * What archiving a seat on another machine would end, read there. One gone there, or whose
     * archive is already owed, is archived as far as this Crew goes; one the host doesn't answer
     * shows no facts, and its archive is owed.
     */
    const hostFacts = Effect.fn("j5.a2a.archiveCrew.hostFacts")(function* (
      instance: AgentCrewInstance,
      member: HostedMember,
    ) {
      const settled = member.hostFollow?.goneAt != null || member.hostOwed?.archive !== undefined;
      const none = { openExchanges: [], runningTurn: null };
      if (settled)
        return {
          alreadyArchived: true,
          neverCreated: false,
          facts: none,
          delegating: false,
          answered: true,
          endedBy: undefined,
        };
      const read = yield* onHost(instance, member, "facts", {}, CrewSeatFactsResult).pipe(
        Effect.result,
      );
      if (Result.isFailure(read)) {
        // An answer that ends the seat leaves nothing to archive from here; any other owes it.
        const ended = yield* seatEnded(member, read.failure, links);
        return {
          alreadyArchived: ended,
          neverCreated: false,
          facts: none,
          delegating: false,
          answered: ended,
          endedBy: ended ? read.failure.detail : undefined,
        };
      }
      return {
        alreadyArchived: read.success.already_archived,
        neverCreated: false,
        facts: read.success.facts,
        delegating: read.success.delegating,
        answered: true,
        endedBy: undefined,
      };
    });

    /**
     * Archives a seat on another machine there, by the same code. One its host doesn't answer is
     * owed: its follower sends it, stopping the seat's delegated tasks first, until it lands.
     */
    const archiveOnHost = Effect.fn("j5.a2a.archiveCrew.archiveOnHost")(function* (
      instance: AgentCrewInstance,
      member: HostedMember,
      input: ArchiveCrewInput,
      /** Its facts went unanswered just now, so the archive is owed without asking again. */
      unanswered: boolean,
    ) {
      if (member.hostFollow?.goneAt != null) return "not_followed" as const;
      if (member.hostOwed?.archive !== undefined) return "archive_owed" as const;
      const ids = input.commandIds(member.seatName);
      const owed = {
        requestKey: input.clientRequestKey,
        archivedAt: input.archivedAt,
        interruptCommandId: ids.interruptCommandId,
        archiveCommandId: ids.archiveCommandId,
      };
      const owe = crews
        .oweHost(instance.id, member, { archive: owed })
        .pipe(Effect.as("archive_owed" as const));
      if (unanswered) return yield* owe;
      const archived = yield* onHost(
        instance,
        member,
        "archive",
        {
          request_key: owed.requestKey,
          archived_at: owed.archivedAt,
          interrupt_command_id: owed.interruptCommandId,
          archive_command_id: owed.archiveCommandId,
          stop_first: false,
        },
        CrewSeatArchiveResult,
      ).pipe(Effect.result);
      if (Result.isSuccess(archived)) return archived.success.result;
      if (!(yield* seatEnded(member, archived.failure, links))) return yield* owe;
      yield* crews.markHostGone(instance.id, member, {
        goneAt: DateTime.formatIso(yield* DateTime.now),
        reason: archived.failure.detail,
      });
      return "not_followed" as const;
    });

    const issueToken = Effect.fn("j5.a2a.archiveCrew.issueToken")(function* (
      payload: TokenPayload,
    ) {
      const encoded = base64UrlEncode(encodeTokenPayloadJson(payload));
      return `${encoded}.${yield* (yield* signer).sign(encoded)}`;
    });

    const parseToken = Effect.fn("j5.a2a.archiveCrew.parseToken")(function* (token: string) {
      const parts = token.split(".");
      if (parts.length !== 2 || parts[0] === "" || parts[1] === "")
        return yield* new ArchiveCrewConfirmationTokenError({ reason: "malformed" });
      const [encoded, signature] = parts as [string, string];
      if (!(yield* (yield* signer).verify(encoded, signature)))
        return yield* new ArchiveCrewConfirmationTokenError({ reason: "malformed" });
      const text = yield* Effect.result(
        Effect.try({
          try: () => base64UrlDecodeUtf8(encoded),
          catch: () => new ArchiveCrewConfirmationTokenError({ reason: "malformed" }),
        }),
      );
      if (Result.isFailure(text))
        return yield* new ArchiveCrewConfirmationTokenError({ reason: "malformed" });
      const unknown = yield* Effect.result(decodeUnknownJson(text.success));
      if (Result.isFailure(unknown))
        return yield* new ArchiveCrewConfirmationTokenError({ reason: "malformed" });
      const value = unknown.success;
      if (
        typeof value === "object" &&
        value !== null &&
        "version" in value &&
        value.version !== TOKEN_VERSION
      )
        return yield* new ArchiveCrewConfirmationTokenError({ reason: "unsupported-version" });
      const payload = yield* Effect.result(decodeTokenPayloadJson(text.success));
      if (Result.isFailure(payload))
        return yield* new ArchiveCrewConfirmationTokenError({ reason: "malformed" });
      return payload.success;
    });

    const readFacts = Effect.fn("j5.a2a.archiveCrew.readFacts")(function* (
      instance: AgentCrewInstance,
    ) {
      const members: Array<ArchiveCrewMemberFacts> = [];
      const delegatingElsewhere: Array<string> = [];
      // Seats elsewhere whose host gave no facts: asked again to archive, it would only wait again.
      const unansweredElsewhere = new Set<string>();
      // Seats elsewhere whose host's answer ended them: no longer followed, and not asked again.
      const endedElsewhere = new Map<string, { member: HostedMember; reason: string }>();
      // A member the Captain replaced retires with the Crew its worktree was made for.
      for (const member of crewArchiveThreads(instance)) {
        const hosted = hostedMember(instance, member.threadId);
        if (hosted !== undefined) {
          const { delegating, answered, endedBy, ...remote } = yield* hostFacts(instance, hosted);
          if (!answered) unansweredElsewhere.add(member.seatName);
          if (endedBy !== undefined)
            endedElsewhere.set(member.seatName, { member: hosted, reason: endedBy });
          if (delegating) delegatingElsewhere.push(member.seatName);
          members.push({
            seatName: member.seatName,
            participantId: member.participantId,
            threadId: member.threadId,
            ...remote,
          });
          continue;
        }
        const state = yield* archiveAgent
          .readFacts({
            projectId: instance.projectId,
            participantId: member.participantId,
            threadId: member.threadId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ArchiveCrewPartialFailureError({
                  crewInstanceId: instance.id,
                  archivedSeats: [],
                  failedSeat: member.seatName,
                  cause,
                }),
            ),
          );
        members.push({
          seatName: member.seatName,
          participantId: member.participantId,
          threadId: member.threadId,
          alreadyArchived: state !== null && state.threadArchived && state.retired,
          neverCreated: state === null,
          facts: state?.facts ?? { openExchanges: [], runningTurn: null },
        });
      }
      return {
        facts: { members } satisfies ArchiveCrewConsequenceFacts,
        delegatingElsewhere,
        unansweredElsewhere,
        endedElsewhere,
      };
    });

    // The roster is read, confirmed, and retired as one unit step, so an approved launch or
    // addition either lands before the read and retires with the rest, or waits and meets the
    // retired stamp before it reserves a seat.
    const archiveUnit = Effect.fn("j5.a2a.archiveCrew.archiveUnit")(
      function* (input: ArchiveCrewInput) {
        const decodedToken =
          input.confirmationToken === undefined
            ? undefined
            : yield* parseToken(input.confirmationToken);
        const instance = yield* crews.read(input.crewInstanceId).pipe(Effect.orDie);
        if (instance === null)
          return yield* new ArchiveCrewNotFoundError({ crewInstanceId: input.crewInstanceId });
        if (input.projectId !== null && instance.projectId !== input.projectId)
          return yield* new ArchiveCrewProjectMismatchError({
            crewInstanceId: instance.id,
            projectId: input.projectId,
            expected: instance.projectId,
          });
        // A person is not a participant and holds the authority the gate gave them; only an
        // agent caller has to be the Captain (R19).
        if (
          input.callerParticipantId !== null &&
          instance.captainParticipantId !== input.callerParticipantId
        )
          return yield* new ArchiveCrewNotCaptainError({
            crewInstanceId: instance.id,
            captainParticipantId: instance.captainParticipantId,
            callerParticipantId: input.callerParticipantId,
          });

        const { facts, delegatingElsewhere, unansweredElsewhere, endedElsewhere } =
          yield* readFacts(instance);
        // A seat whose host's answer ended it is no longer followed from here on, and isn't asked again.
        const endedAt = DateTime.formatIso(yield* DateTime.now);
        yield* Effect.forEach(
          endedElsewhere,
          ([, { member, reason }]) =>
            crews.markHostGone(instance.id, member, { goneAt: endedAt, reason }).pipe(Effect.orDie),
          { discard: true },
        );
        if (
          instance.archivedAt !== null &&
          facts.members.every((member) => member.alreadyArchived || member.neverCreated)
        ) {
          return {
            status: "already_archived" as const,
            members: facts.members.map((member) => {
              const hosted = hostedMember(instance, member.threadId);
              const notFollowed =
                hosted?.hostFollow?.goneAt != null || endedElsewhere.has(member.seatName);
              const owed = hosted?.hostOwed?.archive !== undefined && !notFollowed;
              return {
                seatName: member.seatName,
                participantId: member.participantId,
                result: member.neverCreated
                  ? ("never_created" as const)
                  : owed
                    ? ("archive_owed" as const)
                    : notFollowed
                      ? ("not_followed" as const)
                      : ("already_archived" as const),
              };
            }),
            seats: createdSeats(facts),
            crew: approvalCrew(instance, input.archivedAt),
            sessions: [] as ReadonlyArray<CrewSeatSession>,
          };
        }

        const payload = payloadFor(input, facts);
        if (
          input.confirmationSatisfied !== true &&
          decodedToken === undefined &&
          hasConsequences(facts)
        ) {
          return yield* new ArchiveCrewConfirmationRequiredError({
            facts,
            confirmationToken: yield* issueToken(payload),
          });
        }
        if (
          input.confirmationSatisfied !== true &&
          decodedToken !== undefined &&
          encodeTokenPayloadJson(decodedToken) !== encodeTokenPayloadJson(payload) &&
          !isForwardOnlyRecovery(decodedToken, payload)
        ) {
          return yield* new ArchiveCrewConfirmationStaleError({
            facts,
            confirmationToken: hasConsequences(facts) ? yield* issueToken(payload) : null,
          });
        }

        // A seat on another machine answered for its own tasks with its facts.
        const delegating: Array<string> = [...delegatingElsewhere];
        for (const member of facts.members) {
          if (member.neverCreated || member.alreadyArchived) continue;
          if (hostedMember(instance, member.threadId) !== undefined) continue;
          if (yield* archiveAgent.runsDelegatedTasks(member.threadId))
            delegating.push(member.seatName);
        }
        if (
          input.withCaptain === true &&
          (yield* archiveAgent.runsDelegatedTasks(instance.captainThreadId))
        )
          delegating.push("Captain");
        if (delegating.length > 0)
          return yield* new ArchiveCrewDelegatedTasksError({
            crewInstanceId: instance.id,
            seats: delegating,
          });

        const results: Array<ArchiveCrewMemberResult> = [];
        const sessions: Array<CrewSeatSession> = [];
        for (const member of facts.members) {
          if (member.neverCreated) {
            results.push({
              seatName: member.seatName,
              participantId: member.participantId,
              result: "never_created",
            });
            continue;
          }
          const hosted = hostedMember(instance, member.threadId);
          if (hosted !== undefined && endedElsewhere.has(member.seatName)) {
            results.push({
              seatName: member.seatName,
              participantId: member.participantId,
              result: "not_followed",
            });
            continue;
          }
          if (hosted !== undefined) {
            results.push({
              seatName: member.seatName,
              participantId: member.participantId,
              result: yield* archiveOnHost(
                instance,
                { ...hosted, seatName: member.seatName },
                input,
                unansweredElsewhere.has(member.seatName),
              ).pipe(
                Effect.mapError(
                  (cause) =>
                    new ArchiveCrewPartialFailureError({
                      crewInstanceId: instance.id,
                      archivedSeats: results
                        .filter(
                          ({ result }) => result !== "never_created" && result !== "not_followed",
                        )
                        .map(({ seatName }) => seatName),
                      failedSeat: member.seatName,
                      cause,
                    }),
                ),
              ),
            });
            continue;
          }
          const ids = input.commandIds(member.seatName);
          // Before the archive: committing it removes the binding that names the session.
          sessions.push(
            ...(yield* worktrees.liveSessions([
              { seatName: member.seatName, threadId: member.threadId },
            ])),
          );
          const result = yield* archiveAgent
            .archive({
              providerSessionId: input.providerSessionId,
              // The single-agent archive only folds the caller into a token it never issues
              // here (confirmation is already satisfied); a person's archive runs under the
              // Captain's identity because the unit retires as the Captain's Crew.
              callerParticipantId: input.callerParticipantId ?? instance.captainParticipantId,
              target: {
                projectId: instance.projectId,
                participantId: member.participantId,
                threadId: member.threadId,
              },
              clientRequestKey: input.clientRequestKey,
              confirmationSatisfied: true,
              archivedAt: input.archivedAt,
              interruptCommandId: ids.interruptCommandId,
              archiveCommandId: ids.archiveCommandId,
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ArchiveCrewPartialFailureError({
                    crewInstanceId: instance.id,
                    archivedSeats: results
                      .filter(
                        ({ result }) => result !== "never_created" && result !== "not_followed",
                      )
                      .map(({ seatName }) => seatName),
                    failedSeat: member.seatName,
                    cause,
                  }),
              ),
            );
          results.push({ seatName: member.seatName, participantId: member.participantId, result });
        }
        yield* crews
          .markArchived(instance.id, input.archivedAt, { withCaptain: input.withCaptain === true })
          .pipe(Effect.orDie);
        return {
          status: "archived" as const,
          members: results,
          seats: createdSeats(facts),
          crew: approvalCrew(instance, input.archivedAt),
          sessions,
        };
      },
      (unit, input) => crews.serialize(input.crewInstanceId, unit),
    );

    /**
     * The Captain didn't make this archive, so it would otherwise plan around seats that are gone.
     * Queued behind its running turn like J5's other notices; ids derive from the archive stamp.
     */
    const noteToCaptain = Effect.fn("j5.a2a.archiveCrew.noteToCaptain")(function* (
      crew: ReturnType<typeof approvalCrew>,
    ) {
      if (Option.isNone(threads)) return;
      const stable = {
        providerSessionId: ARCHIVED_NOTE_SESSION,
        requestKey: `${crew.crewInstanceId}:${crew.archivedAt}`,
      };
      yield* threads.value
        .dispatch({
          type: "message.dispatch",
          createdBy: "system",
          creationSource: "server",
          commandId: lifecycleCommandId({ ...stable, operation: "crew-archived" }),
          threadId: crew.captainThreadId,
          messageId: MessageId.make(
            lifecycleId({ ...stable, kind: "message", operation: "crew-archived" }),
          ),
          text: `The person archived your Crew ${crew.crewName} (${crew.crewInstanceId}).`,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("J5 Crew archive note to the Captain failed", {
              crewInstanceId: crew.crewInstanceId,
              cause,
            }),
          ),
        );
    });

    // After the unit's step commits and its lock is released, so a slow check or removal holds
    // nothing. Also on the already-archived replay: a worktree kept because a session was still
    // open, or because a check failed, gets another look when the archive is asked for again.
    const archive: ArchiveCrewServiceShape["archive"] = Effect.fn("j5.a2a.archiveCrew.archive")(
      function* (input) {
        const { seats, sessions, crew, ...outcome } = yield* archiveUnit(input);
        // The person's archive, not the cascade that archives the Captain with its Crew.
        if (
          outcome.status === "archived" &&
          input.callerParticipantId === null &&
          input.withCaptain !== true
        )
          yield* noteToCaptain(crew);
        // Each seat's session is closed before the cleanup looks for one open in its worktree.
        yield* worktrees.closeSessions(sessions);
        const removed = yield* worktrees.cleanup({ seats, crew });
        return { ...outcome, worktrees: removed };
      },
    );

    const readCaptainFacts: ArchiveCrewServiceShape["readCaptainFacts"] = Effect.fn(
      "j5.a2a.archiveCrew.readCaptainFacts",
    )(function* (input) {
      const commanded = yield* crews.listForCaptain(input).pipe(Effect.orDie);
      const live = commanded.filter((instance) => instance.archivedAt === null);
      return yield* Effect.forEach(
        live,
        (instance) => readFacts(instance).pipe(Effect.map(({ facts }) => ({ instance, facts }))),
        { concurrency: 1 },
      );
    });

    return ArchiveCrewService.of({ archive, readCaptainFacts });
  }),
);

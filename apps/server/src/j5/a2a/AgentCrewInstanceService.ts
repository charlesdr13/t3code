import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import * as KeyedLock from "@t3tools/shared/KeyedLock";
import type { CrewPlaybookRef } from "./AgentCrewProposalService.ts";
import { ParticipantId, type LedgerProjectId } from "./contracts.ts";
import { ReadChanges } from "./ReadChanges.ts";

export interface AgentCrewMember {
  readonly notStarted?: boolean;
  readonly seatName: string;
  /** The saved agent the seat runs as; null for a custom seat that runs as the Captain. */
  readonly agentId: string | null;
  readonly participantId: ParticipantId;
  readonly threadId: ThreadId;
  /** The instance version this seat joined at; 1 for the approved roster. */
  readonly addedVersion: number;
  readonly reason: string | null;
  /** Legacy compatibility field; runtime playbook ownership lives on the run. */
  readonly playbookStepIds?: ReadonlyArray<string> | undefined;
  /** The linked J5 machine the seat lives on, and its project there; absent for a seat here. */
  readonly host?: CrewSeatHost | undefined;
  /** The name the seat launched under, here or on its host; absent for one from before that was recorded. */
  readonly agentDisplayName?: string | undefined;
  /** What its Captain's server last read of a seat on another machine; absent until first read. */
  readonly hostFollow?: CrewSeatHostFollow | undefined;
  /** A stop or archive its host didn't answer, sent until it lands; absent when none is owed. */
  readonly hostOwed?: CrewSeatHostOwed | undefined;
}

export const CrewSeatOwedStop = Schema.Struct({
  commandId: Schema.String,
  /** The Captain stopped it; a person's stop keeps upstream's "Stopped by user". */
  byAgent: Schema.Boolean,
});
export type CrewSeatOwedStop = typeof CrewSeatOwedStop.Type;

export const CrewSeatOwedArchive = Schema.Struct({
  requestKey: Schema.String,
  archivedAt: Schema.String,
  interruptCommandId: Schema.String,
  archiveCommandId: Schema.String,
});
export type CrewSeatOwedArchive = typeof CrewSeatOwedArchive.Type;

export interface CrewSeatHostOwed {
  readonly stop?: CrewSeatOwedStop | undefined;
  readonly archive?: CrewSeatOwedArchive | undefined;
}

const OwedStopJson = Schema.fromJsonString(CrewSeatOwedStop);
const OwedArchiveJson = Schema.fromJsonString(CrewSeatOwedArchive);
const decodeOwedStop = Schema.decodeUnknownSync(OwedStopJson);
const decodeOwedArchive = Schema.decodeUnknownSync(OwedArchiveJson);
const encodeOwedStop = Schema.encodeSync(OwedStopJson);
const encodeOwedArchive = Schema.encodeSync(OwedArchiveJson);

/**
 * A seat on another machine as its host last showed it. `shellJson` is the seat thread's shell
 * there, encoded, and reads "as of" `readAt` once the host stops answering. A gone seat's link or
 * thread ended there; it is no longer followed.
 */
export interface CrewSeatHostFollow {
  readonly shellJson: string | null;
  readonly notStarted: boolean;
  readonly readAt: string | null;
  readonly goneAt: string | null;
  readonly goneReason: string | null;
  /** The failed run there its Captain was last told of, so it is told once. */
  readonly toldRunId: string | null;
  /** The newest run there accounted for; null before the first. */
  readonly runOrdinal: number | null;
}

export interface CrewSeatHost {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export type NewAgentCrewMember = Omit<AgentCrewMember, "addedVersion">;

/** A member the Captain replaced: off the live roster and now a plain agent. */
export interface AgentCrewReplacedMember extends Omit<AgentCrewMember, "addedVersion" | "reason"> {
  readonly replacedBySeat: string;
  readonly replacedByParticipantId: ParticipantId;
  readonly replacedAt: string;
}

export type CrewThread = AgentCrewMember | AgentCrewReplacedMember;

export const crewThreads = (instance: AgentCrewInstance): ReadonlyArray<CrewThread> => [
  ...instance.members,
  ...(instance.replaced ?? []),
];

export interface AgentCrewInstance {
  readonly id: string;
  readonly projectId: LedgerProjectId;
  readonly captainParticipantId: ParticipantId;
  readonly captainThreadId: ThreadId;
  readonly displayName: string;
  readonly brief: string;
  readonly version: number;
  readonly createdAt: string;
  readonly archivedAt: string | null;
  /** Set at approval and never changed afterwards; the store always sets it, null when none. */
  readonly playbook?: CrewPlaybookRef | null | undefined;
  readonly members: ReadonlyArray<AgentCrewMember>;
  /** Members the Captain replaced, oldest first; the store always sets it. */
  readonly replaced?: ReadonlyArray<AgentCrewReplacedMember> | undefined;
}

export interface RecordAgentCrewInput {
  readonly id: string;
  readonly projectId: LedgerProjectId;
  readonly captainParticipantId: ParticipantId;
  readonly captainThreadId: ThreadId;
  readonly displayName: string;
  readonly brief: string;
  readonly createdAt: string;
  readonly playbook?: CrewPlaybookRef | null | undefined;
  readonly members: ReadonlyArray<NewAgentCrewMember>;
}

export interface AgentCrewMembership {
  readonly crewInstanceId: string;
  readonly notStarted?: boolean;
  readonly seatName: string;
}

/** One seat of a Crew as its members are told it. */
export const CrewRosterEntry = Schema.Struct({
  seat: Schema.String,
  participantId: Schema.String,
  agentDisplayName: Schema.String,
  reason: Schema.NullOr(Schema.String),
});
export type CrewRosterEntry = typeof CrewRosterEntry.Type;
/**
 * The roster a Crew's seats are told: each seat, the name it launched under (a seat from before
 * that was recorded falls back to its persona id), and its responsibility.
 */
export const crewRosterOf = (
  instance: Pick<AgentCrewInstance, "members">,
): ReadonlyArray<CrewRosterEntry> =>
  instance.members.map((member) => ({
    seat: member.seatName,
    participantId: member.participantId,
    agentDisplayName: member.agentDisplayName ?? member.agentId ?? "custom",
    reason: member.reason,
  }));
const RosterJson = Schema.fromJsonString(Schema.Array(CrewRosterEntry));
const encodeRosterJson = Schema.encodeSync(RosterJson);
const decodeRosterJson = Schema.decodeUnknownSync(RosterJson);

/**
 * A seat here whose Crew and Captain are on another machine: what this server holds the seat to,
 * and briefs it from. The Crew itself lives with its Captain.
 */
export interface CrewHostSeat {
  readonly threadId: ThreadId;
  readonly participantId: ParticipantId;
  readonly crewInstanceId: string;
  readonly crewDisplayName: string;
  readonly seatName: string;
  readonly captainEnvironmentId: EnvironmentId;
  readonly captainParticipantId: ParticipantId;
  readonly captainThreadId: ThreadId;
  readonly roster: ReadonlyArray<CrewRosterEntry>;
  readonly createdAt: string;
  readonly retiredAt: string | null;
}

interface HostSeatRow {
  readonly thread_id: string;
  readonly participant_id: string;
  readonly crew_instance_id: string;
  readonly crew_display_name: string;
  readonly seat_name: string;
  readonly captain_environment_id: string;
  readonly captain_participant_id: string;
  readonly captain_thread_id: string;
  readonly roster_json: string;
  readonly created_at: string;
  readonly retired_at: string | null;
}

const hostSeatFromRow = (row: HostSeatRow): CrewHostSeat => ({
  threadId: ThreadId.make(row.thread_id),
  participantId: ParticipantId.make(row.participant_id),
  crewInstanceId: row.crew_instance_id,
  crewDisplayName: row.crew_display_name,
  seatName: row.seat_name,
  captainEnvironmentId: EnvironmentId.make(row.captain_environment_id),
  captainParticipantId: ParticipantId.make(row.captain_participant_id),
  captainThreadId: ThreadId.make(row.captain_thread_id),
  roster: decodeRosterJson(row.roster_json),
  createdAt: row.created_at,
  retiredAt: row.retired_at,
});

export type AddMembersOutcome =
  | { readonly status: "added"; readonly instance: AgentCrewInstance }
  /** Wrote nothing: the seats would pass the cap. */
  | { readonly status: "cap-exceeded"; readonly instance: AgentCrewInstance }
  /** Wrote nothing: a requested seat name is already held by a different participant. */
  | {
      readonly status: "conflict";
      readonly instance: AgentCrewInstance;
      readonly conflicts: ReadonlyArray<string>;
    }
  /** Wrote nothing: the Crew is retired, so nothing joins it. */
  | { readonly status: "archived"; readonly instance: AgentCrewInstance }
  | { readonly status: "missing"; readonly instance: null };

/**
 * Every thread a Crew's archive takes with it: its seats, then the members its Captain replaced.
 * A replaced member goes under "<seat> (replaced)", numbered from the second, which no seat name
 * can take, so a seat and the member it replaced never share a label or a command id.
 */
export const crewArchiveThreads = (instance: Pick<AgentCrewInstance, "members" | "replaced">) => {
  const seen = new Map<string, number>();
  return [
    ...instance.members.map(({ seatName, participantId, threadId }) => ({
      seatName,
      participantId,
      threadId,
    })),
    ...(instance.replaced ?? []).map(({ seatName, participantId, threadId }) => {
      const count = (seen.get(seatName) ?? 0) + 1;
      seen.set(seatName, count);
      return {
        seatName: count === 1 ? `${seatName} (replaced)` : `${seatName} (replaced ${count})`,
        participantId,
        threadId,
      };
    }),
  ];
};

export interface ReplaceMemberInput {
  readonly seatName: string;
  readonly participantId: ParticipantId;
  readonly member: NewAgentCrewMember;
  readonly replacedAt: string;
}

export type ReplaceMemberOutcome =
  | { readonly status: "replaced"; readonly instance: AgentCrewInstance }
  /** Wrote nothing: the replacement is no longer possible; `detail` says why. */
  | { readonly status: "refused"; readonly instance: AgentCrewInstance; readonly detail: string }
  | { readonly status: "missing"; readonly instance: null };

/**
 * Why a member can't replace this seat of a live Crew, or null. The new member may take the
 * replaced seat's name, since the swap frees it in the same write.
 */
export const replacementProblem = (
  instance: Pick<AgentCrewInstance, "id" | "archivedAt" | "members" | "replaced">,
  replacedSeat: string,
  newSeat: string,
): string | null => {
  if (instance.archivedAt !== null) return `Crew ${instance.id} is retired.`;
  const member = instance.members.find((candidate) => candidate.seatName === replacedSeat);
  if (member === undefined)
    return (instance.replaced ?? []).some((member) => member.seatName === replacedSeat)
      ? `Seat ${replacedSeat} was already replaced.`
      : `Crew ${instance.id} has no seat named ${replacedSeat}.`;
  if (newSeat !== replacedSeat && instance.members.some((member) => member.seatName === newSeat))
    return `The crew already has a seat named ${newSeat}.`;
  return null;
};

export interface AgentCrewInstanceServiceShape {
  /**
   * Idempotent by instance id: a launch retry with the same request key records nothing new.
   */
  readonly record: (input: RecordAgentCrewInput) => Effect.Effect<AgentCrewInstance, SqlError>;
  /**
   * Append approved seats and bump the version; idempotent per seat identity, so a replay reports
   * `added` and writes nothing. The cap, name clashes, the retired stamp, the version and the
   * ordinal base are decided in one transaction with an optimistic version check, so two additions
   * approved at once cannot both slip under the cap or take one name.
   */
  readonly addMembers: (
    id: string,
    members: ReadonlyArray<NewAgentCrewMember>,
    options?: { readonly maxSeats?: number | undefined },
  ) => Effect.Effect<AddMembersOutcome, SqlError>;
  readonly read: (id: string) => Effect.Effect<AgentCrewInstance | null, SqlError>;
  /**
   * Drop seats from the roster by name, whether or not a thread was ever created for them. The
   * caller has already archived any thread behind them: a failed launch or addition that the
   * person declines, or a seat renamed on the card before a retry, leaves rows a Crew must not
   * keep, and the store does not know which of them got as far as a home.
   */
  readonly removeMembers: (
    id: string,
    seatNames: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<string>, SqlError>;
  /**
   * Swap a launched member in for a live seat in one write: the new member takes the seat's place
   * and the old one leaves the roster. Idempotent per pair; a replay reports `replaced` and writes nothing.
   */
  readonly replaceMember: (
    id: string,
    input: ReplaceMemberInput,
  ) => Effect.Effect<ReplaceMemberOutcome, SqlError>;
  /**
   * Records a seat here whose Captain is on another machine. A retry of the same seat keeps the
   * first record; a seat record for another Crew or seat under this thread is refused.
   */
  readonly recordHostSeat: (
    seat: Omit<CrewHostSeat, "retiredAt">,
  ) => Effect.Effect<"recorded" | "conflict", SqlError>;
  readonly readHostSeat: (threadId: ThreadId) => Effect.Effect<CrewHostSeat | null, SqlError>;
  /** A seat here archived with its Crew is a plain agent again, until its Crew comes back. */
  readonly setHostSeatRetired: (
    threadId: ThreadId,
    retiredAt: string | null,
    replacedBy?: string,
  ) => Effect.Effect<void, SqlError>;
  /** Replaces a seat record's roster with the one its Captain's server sent. */
  readonly updateHostSeatRoster: (
    threadId: ThreadId,
    roster: ReadonlyArray<CrewRosterEntry>,
  ) => Effect.Effect<void, SqlError>;
  /** Keeps what a seat's host showed of it, read at `readAt`. */
  readonly recordHostRead: (
    crewInstanceId: string,
    member: CrewThread,
    read: { readonly shellJson: string; readonly notStarted: boolean; readonly readAt: string },
  ) => Effect.Effect<void, SqlError>;
  /** A seat whose link or thread ended there; its row stays on the roster, marked gone. */
  readonly markHostGone: (
    crewInstanceId: string,
    member: CrewThread,
    gone: { readonly goneAt: string; readonly reason: string },
  ) => Effect.Effect<void, SqlError>;
  /**
   * How far through the seat's runs there its Captain has been told: every failed run up to
   * `ordinal`, the last of them `toldRunId` when there was one.
   */
  readonly markHostRunsSeen: (
    crewInstanceId: string,
    member: CrewThread,
    seen: { readonly ordinal: number; readonly toldRunId: string | null },
  ) => Effect.Effect<void, SqlError>;
  /** Keeps a stop or archive the seat's host didn't answer, replacing one of the same kind. */
  readonly oweHost: (
    crewInstanceId: string,
    member: CrewThread,
    owed: { readonly stop: CrewSeatOwedStop } | { readonly archive: CrewSeatOwedArchive },
  ) => Effect.Effect<void, SqlError>;
  /** This owed act landed, or can't any more. A newer one of its kind, owed meanwhile, stays. */
  readonly clearHostOwed: (
    crewInstanceId: string,
    member: CrewThread,
    owed: { readonly stop: CrewSeatOwedStop } | { readonly archive: CrewSeatOwedArchive },
  ) => Effect.Effect<void, SqlError>;
  /** Live Crews, and retired ones with an act still owed to a seat on another machine. */
  readonly listFollowed: () => Effect.Effect<ReadonlyArray<AgentCrewInstance>, SqlError>;
  /** Which live Crew a participant sits in, if any; a retired Crew's seat is a plain agent again. */
  readonly findMembership: (
    participantId: ParticipantId,
  ) => Effect.Effect<AgentCrewMembership | null, SqlError>;
  readonly listForCaptain: (input: {
    readonly projectId: LedgerProjectId;
    readonly captainParticipantId: ParticipantId;
  }) => Effect.Effect<ReadonlyArray<AgentCrewInstance>, SqlError>;
  readonly listForProject: (
    projectId: LedgerProjectId,
  ) => Effect.Effect<ReadonlyArray<AgentCrewInstance>, SqlError>;
  /** Every Crew not yet retired, across projects; the boot reconciliation walks this. */
  readonly listLive: () => Effect.Effect<ReadonlyArray<AgentCrewInstance>, SqlError>;
  /** Every Crew that any of these threads sits in or that any of these participants commands. */
  readonly listInvolving: (input: {
    readonly threadIds: ReadonlyArray<ThreadId>;
    readonly participantIds: ReadonlyArray<ParticipantId>;
  }) => Effect.Effect<ReadonlyArray<AgentCrewInstance>, SqlError>;
  /**
   * Idempotent: the first archive timestamp wins. `withCaptain` records that the Crew retired
   * because its Captain was archived, so unarchiving the Captain brings it back.
   */
  readonly markArchived: (
    id: string,
    archivedAt: string,
    options?: { readonly withCaptain?: boolean },
  ) => Effect.Effect<void, SqlError>;
  /** The retired Crews that retired with the Captain on this thread. */
  readonly listRetiredWithCaptain: (
    captainThreadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<AgentCrewInstance>, SqlError>;
  /** Makes a Crew that retired with its Captain live again; false when it was not one. */
  readonly restoreWithCaptain: (id: string) => Effect.Effect<boolean, SqlError>;
  /**
   * Run one unit step on a Crew with no other unit step on it (a launch or addition through its
   * briefs, a unit archive through the retired stamp), so a seat is either created before an
   * archive reads the roster or refused after the stamp. In-process only: a restart drops
   * interrupted steps, and an archive cut short never reached the stamp, so its Crew stays live.
   */
  readonly serialize: <A, E, R>(
    id: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
}

export class AgentCrewInstanceService extends Context.Service<
  AgentCrewInstanceService,
  AgentCrewInstanceServiceShape
>()("t3/j5/a2a/AgentCrewInstanceService") {}

interface InstanceRow {
  readonly id: string;
  readonly project_id: string;
  readonly captain_participant_id: string;
  readonly captain_thread_id: string;
  readonly display_name: string;
  readonly brief: string;
  readonly version: number;
  readonly created_at: string;
  readonly archived_at: string | null;
  readonly playbook_name: string | null;
  readonly playbook_definition_path: string | null;
}

interface ReplacedRow extends HostRow {
  readonly crew_instance_id: string;
  readonly participant_id: string;
  readonly seat_name: string;
  readonly agent_id: string | null;
  readonly thread_id: string;
  readonly replaced_by_seat: string;
  readonly replaced_by_participant_id: string;
  readonly replaced_at: string;
}

interface MemberRow extends HostRow {
  readonly crew_instance_id: string;
  readonly not_started: number | null;
  readonly seat_name: string;
  readonly agent_id: string | null;
  readonly participant_id: string;
  readonly thread_id: string;
  readonly ordinal: number;
  readonly added_version: number;
  readonly reason: string | null;
  readonly agent_display_name: string | null;
}

interface HostRow {
  readonly host_environment_id: string | null;
  readonly host_project_id: string | null;
  readonly host_shell_json: string | null;
  readonly host_not_started?: number | null;
  readonly host_read_at: string | null;
  readonly host_gone_at: string | null;
  readonly host_gone_reason: string | null;
  readonly host_told_run_id?: string | null;
  readonly host_run_ordinal?: number | null;
  readonly host_owed_stop_json: string | null;
  readonly host_owed_archive_json: string | null;
}

const hostFromRow = (row: HostRow) =>
  row.host_environment_id === null || row.host_project_id === null
    ? {}
    : {
        host: {
          environmentId: EnvironmentId.make(row.host_environment_id),
          projectId: ProjectId.make(row.host_project_id),
        },
        ...(row.host_read_at === null && row.host_gone_at === null
          ? {}
          : {
              hostFollow: {
                shellJson: row.host_shell_json,
                notStarted: row.host_not_started === 1,
                readAt: row.host_read_at,
                goneAt: row.host_gone_at,
                goneReason: row.host_gone_reason,
                toldRunId: row.host_told_run_id ?? null,
                runOrdinal: row.host_run_ordinal ?? null,
              },
            }),
        ...(row.host_owed_stop_json === null && row.host_owed_archive_json === null
          ? {}
          : {
              hostOwed: {
                ...(row.host_owed_stop_json === null
                  ? {}
                  : { stop: decodeOwedStop(row.host_owed_stop_json) }),
                ...(row.host_owed_archive_json === null
                  ? {}
                  : { archive: decodeOwedArchive(row.host_owed_archive_json) }),
              },
            }),
      };

const memberFromRow = (row: MemberRow): AgentCrewMember => ({
  ...(row.not_started == null ? {} : { notStarted: row.not_started === 1 }),
  seatName: row.seat_name,
  agentId: row.agent_id,
  participantId: ParticipantId.make(row.participant_id),
  threadId: ThreadId.make(row.thread_id),
  addedVersion: row.added_version,
  reason: row.reason,
  ...(row.agent_display_name == null ? {} : { agentDisplayName: row.agent_display_name }),
  ...hostFromRow(row),
});

const replacedFromRow = (row: ReplacedRow): AgentCrewReplacedMember => ({
  seatName: row.seat_name,
  agentId: row.agent_id,
  participantId: ParticipantId.make(row.participant_id),
  threadId: ThreadId.make(row.thread_id),
  replacedBySeat: row.replaced_by_seat,
  replacedByParticipantId: ParticipantId.make(row.replaced_by_participant_id),
  replacedAt: row.replaced_at,
  ...hostFromRow(row),
});

const instanceFromRows = (
  row: InstanceRow,
  members: ReadonlyArray<MemberRow>,
  replaced: ReadonlyArray<ReplacedRow>,
): AgentCrewInstance => ({
  id: row.id,
  projectId: row.project_id as LedgerProjectId,
  captainParticipantId: ParticipantId.make(row.captain_participant_id),
  captainThreadId: ThreadId.make(row.captain_thread_id),
  displayName: row.display_name,
  brief: row.brief,
  version: row.version,
  createdAt: row.created_at,
  archivedAt: row.archived_at,
  playbook:
    row.playbook_name === null || row.playbook_definition_path === null
      ? null
      : { name: row.playbook_name, definitionPath: row.playbook_definition_path },
  members: members
    .filter((member) => member.crew_instance_id === row.id)
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .map(memberFromRow),
  replaced: replaced
    .filter((member) => member.crew_instance_id === row.id)
    .toSorted((left, right) => left.replaced_at.localeCompare(right.replaced_at))
    .map(replacedFromRow),
});

export const layer: Layer.Layer<AgentCrewInstanceService, never, SqlClient.SqlClient> =
  Layer.effect(
    AgentCrewInstanceService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const readMany = Effect.fn("j5.a2a.agentCrewInstances.readMany")(function* (
        rows: ReadonlyArray<InstanceRow>,
      ) {
        if (rows.length === 0) return [];
        const members = yield* sql<MemberRow>`
          SELECT member.*,
            COALESCE(context.agent_display_name, member.host_agent_display_name) AS agent_display_name,
            CASE WHEN context.thread_id IS NULL THEN NULL
            WHEN context.delivered_roster IS NULL THEN 1 ELSE 0 END AS not_started
          FROM j5_agent_crew_member AS member
          LEFT JOIN j5_crew_seat_context AS context ON context.thread_id = member.thread_id
          WHERE crew_instance_id IN ${sql.in(rows.map(({ id }) => id))}
        `;
        const replaced = yield* sql<ReplacedRow>`
          SELECT *
          FROM j5_agent_crew_replaced_member
          WHERE crew_instance_id IN ${sql.in(rows.map(({ id }) => id))}
        `;
        return rows.map((row) => instanceFromRows(row, members, replaced));
      });

      const read = Effect.fn("j5.a2a.agentCrewInstances.read")(function* (id: string) {
        const rows = yield* sql<InstanceRow>`
          SELECT * FROM j5_agent_crew_instance WHERE id = ${id} LIMIT 1
        `;
        return (yield* readMany(rows))[0] ?? null;
      });

      const insertMembers = Effect.fn("j5.a2a.agentCrewInstances.insertMembers")(function* (
        id: string,
        members: ReadonlyArray<NewAgentCrewMember>,
        version: number,
        firstOrdinal: number,
      ) {
        for (const [index, member] of members.entries()) {
          yield* sql`
            INSERT OR IGNORE INTO j5_agent_crew_member (
              crew_instance_id, seat_name, agent_id, participant_id, thread_id, ordinal,
              added_version, reason, host_environment_id, host_project_id,
              host_agent_display_name
            ) VALUES (
              ${id}, ${member.seatName}, ${member.agentId}, ${member.participantId},
              ${member.threadId}, ${firstOrdinal + index}, ${version}, ${member.reason},
              ${member.host?.environmentId ?? null}, ${member.host?.projectId ?? null},
              ${member.host === undefined ? null : (member.agentDisplayName ?? null)}
            )
          `;
        }
      });

      const record = Effect.fn("j5.a2a.agentCrewInstances.record")(function* (
        input: RecordAgentCrewInput,
      ) {
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT OR IGNORE INTO j5_agent_crew_instance (
                id, project_id, captain_participant_id, captain_thread_id, display_name, brief,
                version, created_at, archived_at
              ) VALUES (
                ${input.id}, ${input.projectId}, ${input.captainParticipantId},
                ${input.captainThreadId}, ${input.displayName}, ${input.brief}, 1,
                ${input.createdAt}, NULL
              )
            `;
            yield* insertMembers(input.id, input.members, 1, 0);
          }),
        );
        return (yield* read(input.id))!;
      });

      const addMembers = Effect.fn("j5.a2a.agentCrewInstances.addMembers")(function* (
        id: string,
        members: ReadonlyArray<NewAgentCrewMember>,
        options: { readonly maxSeats?: number | undefined } = {},
      ) {
        // Everything that decides the outcome is read and written inside the transaction; the
        // version predicate catches a writer that slipped between a read and its bump anyway.
        const attempt = sql.withTransaction(
          Effect.gen(function* () {
            const current = yield* read(id);
            if (current === null) return { status: "missing", instance: null } as const;
            if (current.archivedAt !== null)
              return { status: "archived", instance: current } as const;
            const conflicts = members
              .filter((member) =>
                current.members.some(
                  (existing) =>
                    existing.seatName === member.seatName &&
                    existing.participantId !== member.participantId,
                ),
              )
              .map((member) => member.seatName);
            if (conflicts.length > 0)
              return { status: "conflict", instance: current, conflicts } as const;
            const fresh = members.filter(
              (member) =>
                !current.members.some((existing) => existing.seatName === member.seatName),
            );
            if (fresh.length === 0) return { status: "added", instance: current } as const;
            if (
              options.maxSeats !== undefined &&
              current.members.length + fresh.length > options.maxSeats
            )
              return { status: "cap-exceeded", instance: current } as const;
            const version = current.version + 1;
            const bumped = yield* sql<{ readonly id: string }>`
              UPDATE j5_agent_crew_instance SET version = ${version}
              WHERE id = ${id} AND version = ${current.version}
              RETURNING id
            `;
            if (bumped.length === 0) return null;
            const ordinals = yield* sql<{ readonly next: number }>`
              SELECT COALESCE(MAX(ordinal), -1) + 1 AS next FROM j5_agent_crew_member
              WHERE crew_instance_id = ${id}
            `;
            yield* insertMembers(id, fresh, version, Number(ordinals[0]?.next ?? 0));
            return { status: "added", instance: (yield* read(id))! } as const;
          }),
        );
        for (let tries = 0; tries < 4; tries += 1) {
          const outcome = yield* attempt;
          if (outcome !== null) return outcome;
        }
        return yield* Effect.die(new Error(`crew ${id} version kept moving during addMembers`));
      });

      const replaceMember = Effect.fn("j5.a2a.agentCrewInstances.replaceMember")(function* (
        id: string,
        input: ReplaceMemberInput,
      ) {
        const attempt = sql.withTransaction(
          Effect.gen(function* () {
            const current = yield* read(id);
            if (current === null) return { status: "missing", instance: null } as const;
            if (
              (current.replaced ?? []).some(
                (member) =>
                  member.participantId === input.participantId &&
                  member.replacedByParticipantId === input.member.participantId,
              )
            )
              return { status: "replaced", instance: current } as const;
            const problem = replacementProblem(current, input.seatName, input.member.seatName);
            const old = current.members.find((member) => member.seatName === input.seatName);
            if (problem !== null || old === undefined || old.participantId !== input.participantId)
              return {
                status: "refused",
                instance: current,
                detail: problem ?? `Seat ${input.seatName} is now held by another member.`,
              } as const;
            const incoming = input.member;
            const version = current.version + 1;
            const bumped = yield* sql<{ readonly id: string }>`
              UPDATE j5_agent_crew_instance SET version = ${version}
              WHERE id = ${id} AND version = ${current.version}
              RETURNING id
            `;
            if (bumped.length === 0) return null;
            const [ordinal] = yield* sql<{ readonly ordinal: number }>`
              DELETE FROM j5_agent_crew_member
              WHERE crew_instance_id = ${id} AND seat_name = ${old.seatName}
              RETURNING ordinal
            `;
            yield* sql`
              INSERT INTO j5_agent_crew_replaced_member (
                crew_instance_id, participant_id, seat_name, agent_id, thread_id, added_version,
                reason, replaced_by_seat, replaced_by_participant_id, replaced_at,
                host_environment_id, host_project_id, host_shell_json, host_read_at,
                host_gone_at, host_gone_reason, host_owed_archive_json
              ) VALUES (
                ${id}, ${old.participantId}, ${old.seatName}, ${old.agentId}, ${old.threadId},
                ${old.addedVersion}, ${old.reason},
                ${incoming.seatName}, ${incoming.participantId}, ${input.replacedAt},
                ${old.host?.environmentId ?? null}, ${old.host?.projectId ?? null},
                ${old.hostFollow?.shellJson ?? null}, ${old.hostFollow?.readAt ?? null},
                ${old.hostFollow?.goneAt ?? null}, ${old.hostFollow?.goneReason ?? null},
                ${old.hostOwed?.archive === undefined ? null : encodeOwedArchive(old.hostOwed.archive)}
              )
            `;
            yield* insertMembers(id, [incoming], version, Number(ordinal?.ordinal ?? 0));
            return { status: "replaced", instance: (yield* read(id))! } as const;
          }),
        );
        for (let tries = 0; tries < 4; tries += 1) {
          const outcome = yield* attempt;
          if (outcome !== null) return outcome;
        }
        return yield* Effect.die(new Error(`crew ${id} version kept moving during replaceMember`));
      });

      const findMembership = Effect.fn("j5.a2a.agentCrewInstances.findMembership")(function* (
        participantId: ParticipantId,
      ) {
        // A seat here whose Captain is on another machine is a member too, by its seat record.
        const rows = yield* sql<{ readonly crew_instance_id: string; readonly seat_name: string }>`
          SELECT member.crew_instance_id, member.seat_name
          FROM j5_agent_crew_member member
          JOIN j5_agent_crew_instance instance ON instance.id = member.crew_instance_id
          WHERE member.participant_id = ${participantId} AND instance.archived_at IS NULL
          UNION ALL
          SELECT crew_instance_id, seat_name FROM j5_crew_host_seat
          WHERE participant_id = ${participantId} AND retired_at IS NULL
          LIMIT 1
        `;
        const row = rows[0];
        return row === undefined
          ? null
          : { crewInstanceId: row.crew_instance_id, seatName: row.seat_name };
      });

      const recordHostSeat = Effect.fn("j5.a2a.agentCrewInstances.recordHostSeat")(function* (
        seat: Omit<CrewHostSeat, "retiredAt">,
      ) {
        yield* sql`
          INSERT OR IGNORE INTO j5_crew_host_seat (
            thread_id, participant_id, crew_instance_id, crew_display_name, seat_name,
            captain_environment_id, captain_participant_id, captain_thread_id, roster_json,
            created_at
          ) VALUES (
            ${seat.threadId}, ${seat.participantId}, ${seat.crewInstanceId},
            ${seat.crewDisplayName}, ${seat.seatName}, ${seat.captainEnvironmentId},
            ${seat.captainParticipantId}, ${seat.captainThreadId}, ${encodeRosterJson(seat.roster)},
            ${seat.createdAt}
          )
        `;
        const [stored] = yield* sql<HostSeatRow>`
          SELECT * FROM j5_crew_host_seat WHERE thread_id = ${seat.threadId}
        `;
        return stored !== undefined &&
          stored.crew_instance_id === seat.crewInstanceId &&
          stored.seat_name === seat.seatName &&
          stored.captain_environment_id === seat.captainEnvironmentId
          ? ("recorded" as const)
          : ("conflict" as const);
      });

      const readHostSeat = Effect.fn("j5.a2a.agentCrewInstances.readHostSeat")(function* (
        threadId: ThreadId,
      ) {
        const [row] = yield* sql<HostSeatRow>`
          SELECT * FROM j5_crew_host_seat WHERE thread_id = ${threadId}
        `;
        return row === undefined ? null : hostSeatFromRow(row);
      });

      const setHostSeatRetired = Effect.fn("j5.a2a.agentCrewInstances.setHostSeatRetired")(
        function* (threadId: ThreadId, retiredAt: string | null, replacedBy?: string) {
          yield* sql`UPDATE j5_crew_host_seat SET retired_at = ${retiredAt}, replaced_by_seat = ${replacedBy ?? null}
            WHERE thread_id = ${threadId} AND replaced_by_seat IS NULL`;
        },
      );

      const updateHostSeatRoster = Effect.fn("j5.a2a.agentCrewInstances.updateHostSeatRoster")(
        function* (threadId: ThreadId, roster: ReadonlyArray<CrewRosterEntry>) {
          yield* sql`
            UPDATE j5_crew_host_seat SET roster_json = ${encodeRosterJson(roster)}
            WHERE thread_id = ${threadId}
          `;
        },
      );

      const memberTable = (member: CrewThread) =>
        sql("replacedAt" in member ? "j5_agent_crew_replaced_member" : "j5_agent_crew_member");

      const recordHostRead = Effect.fn("j5.a2a.agentCrewInstances.recordHostRead")(function* (
        crewInstanceId: string,
        member: CrewThread,
        read: { readonly shellJson: string; readonly notStarted: boolean; readonly readAt: string },
      ) {
        yield* sql`
          UPDATE j5_agent_crew_member
          SET host_shell_json = ${read.shellJson}, host_not_started = ${read.notStarted ? 1 : 0},
            host_read_at = ${read.readAt}
          WHERE crew_instance_id = ${crewInstanceId} AND thread_id = ${member.threadId}
            AND host_environment_id IS NOT NULL
        `;
      });

      const markHostGone = Effect.fn("j5.a2a.agentCrewInstances.markHostGone")(function* (
        crewInstanceId: string,
        member: CrewThread,
        gone: { readonly goneAt: string; readonly reason: string },
      ) {
        yield* sql`
          UPDATE ${memberTable(member)}
          SET host_gone_at = ${gone.goneAt}, host_gone_reason = ${gone.reason}
          WHERE crew_instance_id = ${crewInstanceId} AND thread_id = ${member.threadId}
            AND host_environment_id IS NOT NULL AND host_gone_at IS NULL
        `;
      });

      const markHostRunsSeen = Effect.fn("j5.a2a.agentCrewInstances.markHostRunsSeen")(function* (
        crewInstanceId: string,
        member: CrewThread,
        seen: { readonly ordinal: number; readonly toldRunId: string | null },
      ) {
        yield* sql`
          UPDATE j5_agent_crew_member
          SET host_run_ordinal = ${seen.ordinal},
            host_told_run_id = COALESCE(${seen.toldRunId}, host_told_run_id)
          WHERE crew_instance_id = ${crewInstanceId} AND thread_id = ${member.threadId}
            AND host_environment_id IS NOT NULL
        `;
      });

      const oweHost = Effect.fn("j5.a2a.agentCrewInstances.oweHost")(function* (
        crewInstanceId: string,
        member: CrewThread,
        owed: { readonly stop: CrewSeatOwedStop } | { readonly archive: CrewSeatOwedArchive },
      ) {
        if ("stop" in owed)
          yield* sql`
            UPDATE ${memberTable(member)} SET host_owed_stop_json = ${encodeOwedStop(owed.stop)}
            WHERE crew_instance_id = ${crewInstanceId} AND thread_id = ${member.threadId}
              AND host_environment_id IS NOT NULL
          `;
        else
          yield* sql`
            UPDATE ${memberTable(member)} SET host_owed_archive_json = ${encodeOwedArchive(owed.archive)}
            WHERE crew_instance_id = ${crewInstanceId} AND thread_id = ${member.threadId}
              AND host_environment_id IS NOT NULL
          `;
      });

      const clearHostOwed = Effect.fn("j5.a2a.agentCrewInstances.clearHostOwed")(function* (
        crewInstanceId: string,
        member: CrewThread,
        owed: { readonly stop: CrewSeatOwedStop } | { readonly archive: CrewSeatOwedArchive },
      ) {
        if ("stop" in owed)
          yield* sql`
            UPDATE ${memberTable(member)} SET host_owed_stop_json = NULL
            WHERE crew_instance_id = ${crewInstanceId} AND thread_id = ${member.threadId}
              AND host_owed_stop_json = ${encodeOwedStop(owed.stop)}
          `;
        else
          yield* sql`
            UPDATE ${memberTable(member)} SET host_owed_archive_json = NULL
            WHERE crew_instance_id = ${crewInstanceId} AND thread_id = ${member.threadId}
              AND host_owed_archive_json = ${encodeOwedArchive(owed.archive)}
          `;
      });

      const listFollowed = Effect.fn("j5.a2a.agentCrewInstances.listFollowed")(function* () {
        const rows = yield* sql<InstanceRow>`
          SELECT * FROM j5_agent_crew_instance
          WHERE archived_at IS NULL OR id IN (
            SELECT crew_instance_id FROM j5_agent_crew_replaced_member
            WHERE host_owed_stop_json IS NOT NULL OR host_owed_archive_json IS NOT NULL
            UNION ALL SELECT crew_instance_id FROM j5_agent_crew_member
            WHERE host_owed_stop_json IS NOT NULL OR host_owed_archive_json IS NOT NULL
          )
          ORDER BY created_at, id
        `;
        return yield* readMany(rows);
      });

      const listForCaptain = Effect.fn("j5.a2a.agentCrewInstances.listForCaptain")(
        function* (input: {
          readonly projectId: LedgerProjectId;
          readonly captainParticipantId: ParticipantId;
        }) {
          const rows = yield* sql<InstanceRow>`
          SELECT * FROM j5_agent_crew_instance
          WHERE project_id = ${input.projectId}
            AND captain_participant_id = ${input.captainParticipantId}
          ORDER BY created_at, id
        `;
          return yield* readMany(rows);
        },
      );

      const listForProject = Effect.fn("j5.a2a.agentCrewInstances.listForProject")(function* (
        projectId: LedgerProjectId,
      ) {
        const rows = yield* sql<InstanceRow>`
          SELECT * FROM j5_agent_crew_instance WHERE project_id = ${projectId}
          ORDER BY created_at, id
        `;
        return yield* readMany(rows);
      });

      const listLive = Effect.fn("j5.a2a.agentCrewInstances.listLive")(function* () {
        const rows = yield* sql<InstanceRow>`
          SELECT * FROM j5_agent_crew_instance WHERE archived_at IS NULL
          ORDER BY created_at, id
        `;
        return yield* readMany(rows);
      });

      const listInvolving = Effect.fn("j5.a2a.agentCrewInstances.listInvolving")(function* (input: {
        readonly threadIds: ReadonlyArray<ThreadId>;
        readonly participantIds: ReadonlyArray<ParticipantId>;
      }) {
        if (input.threadIds.length === 0 && input.participantIds.length === 0) return [];
        const ids = new Set<string>();
        if (input.threadIds.length > 0) {
          const memberRows = yield* sql<{ readonly crew_instance_id: string }>`
            SELECT DISTINCT crew_instance_id FROM j5_agent_crew_member
            WHERE thread_id IN ${sql.in([...input.threadIds])}
          `;
          for (const row of memberRows) ids.add(row.crew_instance_id);
        }
        if (input.participantIds.length > 0) {
          const captainRows = yield* sql<{ readonly id: string }>`
            SELECT id FROM j5_agent_crew_instance
            WHERE captain_participant_id IN ${sql.in([...input.participantIds])}
          `;
          for (const row of captainRows) ids.add(row.id);
        }
        if (ids.size === 0) return [];
        const rows = yield* sql<InstanceRow>`
          SELECT * FROM j5_agent_crew_instance WHERE id IN ${sql.in([...ids])}
          ORDER BY created_at, id
        `;
        return yield* readMany(rows);
      });

      const markArchived = Effect.fn("j5.a2a.agentCrewInstances.markArchived")(function* (
        id: string,
        archivedAt: string,
        options?: { readonly withCaptain?: boolean },
      ) {
        yield* sql`
          UPDATE j5_agent_crew_instance
          SET archived_at = ${archivedAt},
            retired_with_captain = ${options?.withCaptain === true ? 1 : 0}
          WHERE id = ${id} AND archived_at IS NULL
        `;
      });

      const listRetiredWithCaptain = Effect.fn("j5.a2a.agentCrewInstances.listRetiredWithCaptain")(
        function* (captainThreadId: ThreadId) {
          const rows = yield* sql<InstanceRow>`
            SELECT * FROM j5_agent_crew_instance
            WHERE archived_at IS NOT NULL AND retired_with_captain = 1
              AND captain_thread_id = ${captainThreadId}
            ORDER BY created_at, id
          `;
          return yield* readMany(rows);
        },
      );

      const restoreWithCaptain = Effect.fn("j5.a2a.agentCrewInstances.restoreWithCaptain")(
        function* (id: string) {
          const rows = yield* sql<{ readonly id: string }>`
            UPDATE j5_agent_crew_instance SET archived_at = NULL, retired_with_captain = 0
            WHERE id = ${id} AND archived_at IS NOT NULL AND retired_with_captain = 1
            RETURNING id
          `;
          return rows.length > 0;
        },
      );

      const removeMembers = Effect.fn("j5.a2a.agentCrewInstances.removeMembers")(function* (
        id: string,
        seatNames: ReadonlyArray<string>,
      ) {
        if (seatNames.length === 0) return [];
        const rows = yield* sql<{ readonly seat_name: string }>`
          DELETE FROM j5_agent_crew_member
          WHERE crew_instance_id = ${id} AND seat_name IN ${sql.in([...seatNames])}
          RETURNING seat_name
        `;
        return rows.map((row) => row.seat_name);
      });

      // Keyed and reference-counted, so a Crew's lock is gone once no step holds or awaits it.
      const units = yield* KeyedLock.make<string>();
      const serialize: AgentCrewInstanceServiceShape["serialize"] = (id, effect) =>
        units.withLock(id, effect);

      return AgentCrewInstanceService.of({
        serialize,
        record,
        addMembers,
        read,
        recordHostSeat,
        readHostSeat,
        updateHostSeatRoster,
        setHostSeatRetired,
        recordHostRead,
        markHostGone,
        markHostRunsSeen,
        oweHost,
        clearHostOwed,
        listFollowed,
        findMembership,
        removeMembers,
        replaceMember,
        listForCaptain,
        listForProject,
        listLive,
        listInvolving,
        markArchived,
        listRetiredWithCaptain,
        restoreWithCaptain,
      });
    }),
  );

/**
 * The layer the server runs: the store above, with every write that changed a Crew or its seats
 * moving the `crew` revision clients re-read on. Each write commits before its method returns.
 */
export const layerNotifying = Layer.effect(
  AgentCrewInstanceService,
  Effect.gen(function* () {
    const store = yield* AgentCrewInstanceService;
    const changes = yield* ReadChanges;
    const changed = changes.notify("crew");
    return AgentCrewInstanceService.of({
      ...store,
      record: Effect.fn("AgentCrewInstanceService.record")(function (input) {
        return store.record(input).pipe(Effect.tap(() => changed));
      }),
      addMembers: Effect.fn("AgentCrewInstanceService.addMembers")(function (id, members, options) {
        return store
          .addMembers(id, members, options)
          .pipe(Effect.tap((outcome) => (outcome.status === "added" ? changed : Effect.void)));
      }),
      setHostSeatRetired: Effect.fn("AgentCrewInstanceService.setHostSeatRetired")(function (
        ...args
      ) {
        return store.setHostSeatRetired(...args).pipe(Effect.tap(() => changed));
      }),
      // What a seat's host shows is part of its Crew's state, so clients re-read it.
      recordHostRead: Effect.fn("AgentCrewInstanceService.recordHostRead")(
        function (id, member, read) {
          return store.recordHostRead(id, member, read).pipe(Effect.tap(() => changed));
        },
      ),
      markHostGone: Effect.fn("AgentCrewInstanceService.markHostGone")(function (id, member, gone) {
        return store.markHostGone(id, member, gone).pipe(Effect.tap(() => changed));
      }),
      // A newly owed act may be on a retired Crew, which the follower then takes up again.
      oweHost: Effect.fn("AgentCrewInstanceService.oweHost")(function (id, member, owed) {
        return store.oweHost(id, member, owed).pipe(Effect.tap(() => changed));
      }),
      removeMembers: Effect.fn("AgentCrewInstanceService.removeMembers")(function (id, seatNames) {
        return store
          .removeMembers(id, seatNames)
          .pipe(Effect.tap((removed) => (removed.length > 0 ? changed : Effect.void)));
      }),
      replaceMember: Effect.fn("AgentCrewInstanceService.replaceMember")(function (id, input) {
        return store
          .replaceMember(id, input)
          .pipe(Effect.tap((outcome) => (outcome.status === "replaced" ? changed : Effect.void)));
      }),
      markArchived: Effect.fn("AgentCrewInstanceService.markArchived")(
        function (id, archivedAt, options) {
          return store.markArchived(id, archivedAt, options).pipe(Effect.tap(() => changed));
        },
      ),
      restoreWithCaptain: Effect.fn("AgentCrewInstanceService.restoreWithCaptain")(function (id) {
        return store
          .restoreWithCaptain(id)
          .pipe(Effect.tap((restored) => (restored ? changed : Effect.void)));
      }),
    });
  }),
).pipe(Layer.provide(layer));

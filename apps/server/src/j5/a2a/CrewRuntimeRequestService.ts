import {
  type CommandId,
  type ProviderApprovalDecision,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import type { CrewRuntimeRequestItem, NativeQuestionInboxItem } from "@t3tools/contracts/j5";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { inboxAnswerableApprovals } from "@t3tools/shared/j5/crewRuntimeRequests";
import { OrchestratorV2Error } from "../../orchestration-v2/Orchestrator.ts";
import {
  ThreadManagementService,
  ThreadManagementProviderInstanceDisabledError,
} from "../../orchestration-v2/ThreadManagementService.ts";
import { getThreadRecordsIfPresent } from "./threadProjectionReads.ts";
import { makeNativeQuestionInboxRead } from "./nativeQuestionInboxRead.ts";

/** A seat's thread, and the Crew that holds the seat. */
interface CrewSeatThread {
  readonly threadId: ThreadId;
  readonly crewInstanceId: string;
  readonly crewName: string;
  readonly projectId: string | null;
  readonly seat: string;
}

export { inboxAnswerableApprovals } from "@t3tools/shared/j5/crewRuntimeRequests";

class CrewRuntimeRequestNotFoundError extends Schema.TaggedError<CrewRuntimeRequestNotFoundError>()(
  "CrewRuntimeRequestNotFoundError",
  { threadId: ThreadId, requestId: RuntimeRequestId },
) {
  override get message() {
    return `No pending approval ${this.requestId} on a live Crew seat's thread ${this.threadId}.`;
  }
}

/** The request exists but can no longer take this answer: answered, expired, or not resumable. */
export class CrewRuntimeRequestConflictError extends Schema.TaggedError<CrewRuntimeRequestConflictError>()(
  "CrewRuntimeRequestConflictError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}

/** The answer could not be sent for a reason other than the request's state; the route logs it. */
class CrewRuntimeRequestDispatchError extends Schema.TaggedError<CrewRuntimeRequestDispatchError>()(
  "CrewRuntimeRequestDispatchError",
  { cause: Schema.Union([OrchestratorV2Error, ThreadManagementProviderInstanceDisabledError]) },
) {
  override get message() {
    return "The answer could not be sent.";
  }
}

/** Reading the Crews or a thread failed; never read as "nothing pending" or "not found". */
type CrewRuntimeRequestReadError = SqlError | OrchestratorV2Error;

export interface RespondToCrewRuntimeRequestInput {
  readonly threadId: ThreadId;
  readonly requestId: RuntimeRequestId;
  readonly decision: ProviderApprovalDecision;
  /** Fresh per answer, so a second answer is refused by the request's state, not deduplicated. */
  readonly commandId: CommandId;
}

export interface CrewRuntimeRequestServiceShape {
  readonly questions: Effect.Effect<
    ReadonlyArray<NativeQuestionInboxItem>,
    CrewRuntimeRequestReadError
  >;
  /** Every approval the Inbox can answer on a live Crew's seat threads, oldest first. */
  readonly list: Effect.Effect<ReadonlyArray<CrewRuntimeRequestItem>, CrewRuntimeRequestReadError>;
  readonly respond: (
    input: RespondToCrewRuntimeRequestInput,
  ) => Effect.Effect<
    void,
    | CrewRuntimeRequestNotFoundError
    | CrewRuntimeRequestConflictError
    | CrewRuntimeRequestDispatchError
    | CrewRuntimeRequestReadError
  >;
}

export class CrewRuntimeRequestService extends Context.Service<
  CrewRuntimeRequestService,
  CrewRuntimeRequestServiceShape
>()("t3/j5/a2a/CrewRuntimeRequestService") {}

/**
 * The Captain is the thread the person watches, so its requests stay inline; a seat runs out of
 * view, so its provider approvals reach the Inbox (Crews AC9), answered with the composer's
 * `runtime-request.respond`. Listed are approvals the provider can still take, for live seats only;
 * the question links list placed agents' native questions, solo Peer Agents included.
 */
export const layer = Layer.effect(
  CrewRuntimeRequestService,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadManagementService;
    const questions = yield* makeNativeQuestionInboxRead;

    /**
     * One entry per seat thread, even when more than one Crew record names it. A thread that
     * captains any live Crew is left out: the person answers it in place.
     */
    const liveSeatThreads = Effect.gen(function* () {
      // Only the host owns the approval. A remote roster pointer can name a different thread here.
      const rows = yield* sql<CrewSeatThread>`
        WITH live AS (
          SELECT id, display_name, project_id, captain_thread_id, created_at
          FROM j5_agent_crew_instance WHERE archived_at IS NULL
        ), seats AS (
          SELECT m.thread_id, m.seat_name, c.id AS crew_id, c.display_name, c.project_id, c.created_at
          FROM j5_agent_crew_member m JOIN live c ON c.id = m.crew_instance_id
          WHERE m.host_environment_id IS NULL
          UNION ALL
          SELECT thread_id, seat_name, crew_instance_id, crew_display_name, NULL, created_at
          FROM j5_crew_host_seat WHERE retired_at IS NULL
        )
        SELECT thread_id AS threadId, seat_name AS seat, crew_id AS crewInstanceId,
          display_name AS crewName, project_id AS projectId
        FROM seats WHERE thread_id NOT IN (SELECT captain_thread_id FROM live)
        ORDER BY created_at, crew_id
      `;
      const seats = new Map<ThreadId, CrewSeatThread>();
      for (const row of rows) if (!seats.has(row.threadId)) seats.set(row.threadId, row);
      return seats;
    });

    /**
     * A reserved seat may have no thread yet, and an archived one takes no answers; both read as
     * null. Any other store failure propagates, so an outage is an error, not an empty Inbox.
     */
    const liveProjection = (threadId: ThreadId) =>
      getThreadRecordsIfPresent(threads, threadId, ["runtimeRequests", "turnItems"], {
        turnItemTypes: ["approval_request"],
      }).pipe(
        Effect.map((projection) =>
          projection !== null &&
          projection.thread.archivedAt === null &&
          projection.thread.deletedAt === null
            ? projection
            : null,
        ),
      );

    const list: CrewRuntimeRequestServiceShape["list"] = Effect.gen(function* () {
      const seats = yield* liveSeatThreads;
      // Independent reads, so a Crew's threads are read side by side rather than one by one.
      const perThread = yield* Effect.forEach(
        seats.values(),
        (entry) =>
          liveProjection(entry.threadId).pipe(
            Effect.map((projection): Array<CrewRuntimeRequestItem> =>
              projection === null
                ? []
                : inboxAnswerableApprovals(projection).map((approval) => ({
                    ...approval,
                    ...entry,
                    projectId: entry.projectId ?? projection.thread.projectId,
                    threadTitle: projection.thread.title,
                  })),
            ),
          ),
        { concurrency: 8 },
      );
      return perThread
        .flat()
        .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
    });

    const respond: CrewRuntimeRequestServiceShape["respond"] = Effect.fn(
      "j5.a2a.crewRuntimeRequest.respond",
    )(function* (input) {
      const notFound = new CrewRuntimeRequestNotFoundError({
        threadId: input.threadId,
        requestId: input.requestId,
      });
      if (!(yield* liveSeatThreads).has(input.threadId)) return yield* notFound;
      const projection = yield* liveProjection(input.threadId);
      if (projection === null) return yield* notFound;
      // The same selection `list` shows, so a request the Inbox never listed is never answered.
      const listed = inboxAnswerableApprovals(projection).some(
        (entry) => entry.requestId === input.requestId,
      );
      if (!listed) {
        const resolved = projection.runtimeRequests.find(
          (entry) => entry.id === input.requestId && entry.status !== "pending",
        );
        if (resolved === undefined) return yield* notFound;
        return yield* new CrewRuntimeRequestConflictError({
          detail: `This request is already ${resolved.status}; it may have been answered on another device.`,
        });
      }
      yield* threads
        .dispatch({
          type: "runtime-request.respond",
          commandId: input.commandId,
          threadId: input.threadId,
          requestId: input.requestId,
          decision: input.decision,
        })
        .pipe(
          // The decider refuses with its reason as a string ("... is resolved", "Provider session
          // ... was not found"): a conflict the person can read. Any other cause is a failure to
          // send, reported as one.
          Effect.mapError((error) =>
            (error._tag === "OrchestratorDispatchError" ||
              error._tag === "OrchestratorCommandRejectedError") &&
            typeof error.cause === "string"
              ? new CrewRuntimeRequestConflictError({
                  detail: `The request could not be answered: ${error.cause}`,
                })
              : new CrewRuntimeRequestDispatchError({ cause: error }),
          ),
        );
    });

    return CrewRuntimeRequestService.of({ list, respond, questions });
  }),
);

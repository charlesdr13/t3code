import { MessageId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { participantIdForThread } from "../a2a/HomeRegistrar.ts";
import { LinkSessionService } from "../a2a/LinkSessionService.ts";
import { PeerRegistryService } from "../a2a/PeerRegistryService.ts";
import { lifecycleCommandId, lifecycleId } from "../a2a/spawnIds.ts";
import { agentStopReason, stopThread } from "../a2a/stopThread.ts";
import { getThreadRecordsIfPresent } from "../a2a/threadProjectionReads.ts";
import { crewStepNoticeText } from "./crewStepNotice.ts";

export const HOLDER_TOOL = "j5_playbook_holder";
const HolderAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("inspect") }),
  Schema.Struct({ kind: Schema.Literal("stop"), runId: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("deliver"),
    runId: Schema.String,
    requestId: Schema.String,
    persona: Schema.NullOr(Schema.String),
    step: Schema.Struct({
      playbookName: Schema.String,
      playbookTitle: Schema.String,
      stepId: Schema.String,
      stepTitle: Schema.String,
      position: Schema.Number,
      total: Schema.Number,
      prompt: Schema.String,
    }),
  }),
]);
export type HolderAction = typeof HolderAction.Type;
const decodeAction = Schema.decodeUnknownEffect(HolderAction);
export const HolderRequest = Schema.Struct({
  threadId: ThreadId,
  crewId: Schema.NullOr(Schema.String),
  // The linked server knows the action schema. Keep saved step fields out of the MCP catalog.
  action: Schema.Unknown,
});
export const HolderResult = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("ready"),
    name: Schema.String,
    persona: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({ state: Schema.Literals(["delivered", "stop_requested", "already_idle"]) }),
  Schema.Struct({
    state: Schema.Literals(["gone", "archived", "unreachable"]),
    reason: Schema.String,
  }),
]);
export type HolderResult = typeof HolderResult.Type;

export type HolderActionError = Effect.Error<
  ReturnType<ThreadManagementService["Service"]["dispatch"]>
>;

export const actOnHolder = Effect.fn("PlaybookCrewRelay.actOnHolder")(function* (
  threads: ThreadManagementService["Service"],
  threadId: ThreadId,
  ownerParticipantId: string,
  action: HolderAction,
): Effect.fn.Return<HolderResult, HolderActionError> {
  const target = yield* getThreadRecordsIfPresent(threads, threadId, []);
  if (target === null || target.thread.deletedAt !== null)
    return { state: "gone", reason: "The holder thread is unavailable." };
  if (target.thread.archivedAt !== null)
    return { state: "archived", reason: "The holder thread is archived." };
  const persona = target.thread.agentPersonaAssignment?.personaId ?? null;
  if (action.kind === "inspect") return { state: "ready", name: target.thread.title, persona };
  if (action.kind === "stop") {
    const stopped = yield* stopThread(threads, {
      commandId: lifecycleCommandId({
        providerSessionId: "j5-playbook-cancel",
        requestKey: action.runId,
        operation: "stop-holder",
      }),
      threadId,
      reason: agentStopReason("Playbook cancelled"),
    });
    const interrupted = stopped.storedEvents.some(
      ({ event }) =>
        (event.type === "run.updated" && event.payload.status === "interrupted") ||
        (event.type === "turn-item.updated" &&
          event.payload.type === "run_interrupt_request" &&
          event.payload.providerTurnId !== null),
    );
    return { state: interrupted ? "stop_requested" : "already_idle" };
  }
  if (action.persona !== null && persona !== action.persona)
    return { state: "gone", reason: "The holder does not run the required persona." };
  const key = {
    providerSessionId: "j5-playbook-step",
    requestKey: `${action.runId}:${action.requestId}`,
    operation: "playbook-step",
  };
  yield* threads.dispatch({
    type: "message.dispatch",
    createdBy: "system",
    creationSource: "server",
    commandId: lifecycleCommandId(key),
    threadId,
    messageId: MessageId.make(lifecycleId({ ...key, kind: "message" })),
    text: crewStepNoticeText({ ...action.step, ownerParticipantId }),
    attachments: [],
    modelSelection: target.thread.modelSelection,
    dispatchMode: { type: "queue_after_active" },
  });
  return { state: "delivered" };
});

export const serveHolder = Effect.fn("PlaybookCrewRelay.serveHolder")(function* (
  request: typeof HolderRequest.Type,
) {
  const { client } = yield* McpInvocationContext;
  const sender = client?.senderThread;
  const gone = (reason: string) => ({ state: "gone", reason }) as const;
  if (
    client?.linked !== true ||
    client.access !== "full-access" ||
    sender === undefined ||
    (yield* (yield* LinkSessionService).holderOf(client.sessionId)) !== sender.environmentId ||
    (yield* (yield* PeerRegistryService).get(sender.environmentId))?.inboundSession !== "active"
  )
    return gone(
      "A playbook handoff needs a Full access link with messaging to the owner's machine.",
    );
  const owner = participantIdForThread(sender.threadId);
  const sql = yield* SqlClient.SqlClient;
  const { threadId, crewId } = request;
  const action = yield* decodeAction(request.action);
  const participantId = participantIdForThread(threadId);
  // Every Crew member also has spawn provenance. A retired seat must never pass as a plain Peer.
  const [seat] = yield* sql<{
    crew_instance_id: string;
    captain_environment_id: string;
    captain_participant_id: string;
    retired_at: string | null;
  }>`SELECT crew_instance_id, captain_environment_id, captain_participant_id, retired_at
     FROM j5_crew_host_seat WHERE thread_id = ${threadId} AND participant_id = ${participantId}`;
  if (seat || crewId !== null) {
    if (
      !seat ||
      seat.crew_instance_id !== crewId ||
      seat.captain_environment_id !== sender.environmentId ||
      seat.captain_participant_id !== owner ||
      seat.retired_at !== null
    )
      return gone("The holder is no longer an active member of this Captain's Crew.");
  } else {
    const [spawn] = yield* sql`SELECT 1 FROM j5_a2a_participant_placement
      WHERE participant_id = ${participantId} AND provenance_kind = 'spawned-by'
        AND provenance_source = 'j5_spawn' AND provenance_participant_id = ${owner}
        AND spawner_environment_id = ${sender.environmentId}`;
    if (!spawn) return gone("The playbook owner did not spawn this Peer on this machine.");
  }
  return yield* actOnHolder(yield* ThreadManagementService, threadId, owner, action);
});

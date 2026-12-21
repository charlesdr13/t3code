import {
  EnvironmentId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PeerLinks } from "../../peer/PeerLinks.ts";
import { PeerMcpClient } from "../../peer/PeerMcpClient.ts";
import { participantIdForThread, threadIdForParticipant } from "../a2a/HomeRegistrar.ts";
import { PeerRegistryService } from "../a2a/PeerRegistryService.ts";
import { playbookError, storageError } from "./definition.ts";
import { HOLDER_TOOL, type HolderAction, HolderResult } from "./holderHost.ts";

const HolderHost = Schema.Struct({
  environmentId: EnvironmentId,
  crewId: Schema.NullOr(Schema.String),
  name: Schema.String,
  persona: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type HolderHost = typeof HolderHost.Type;
export const decodeHost = Schema.decodeUnknownSync(Schema.fromJsonString(HolderHost));

const invalid = (reason: string) => playbookError("invalid_assignee", reason);
const gone = (reason: string) => ({ state: "gone", reason }) as const;

export const makeLinkedHolders = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const links = Option.getOrUndefined(yield* Effect.serviceOption(PeerLinks));
  const peers = Option.getOrUndefined(yield* Effect.serviceOption(PeerRegistryService));
  const client = Option.getOrUndefined(yield* Effect.serviceOption(PeerMcpClient));

  const member = Effect.fn("PlaybookStore.member")(function* (
    owner: ThreadId,
    participant: string,
  ) {
    const [replaced] = yield* sql`SELECT 1 FROM j5_agent_crew_replaced_member
      WHERE participant_id = ${participant}`;
    if (replaced)
      return gone("The holder was replaced. Assign this step to an active member or take it back.");
    const [seat] = yield* sql<{
      crew_instance_id: string;
      captain_thread_id: string;
      seat_name: string;
      archived_at: string | null;
      host_environment_id: string | null;
      host_gone_at: string | null;
    }>`SELECT member.crew_instance_id, instance.captain_thread_id, member.seat_name,
        instance.archived_at, member.host_environment_id, member.host_gone_at
      FROM j5_agent_crew_member member JOIN j5_agent_crew_instance instance ON instance.id = member.crew_instance_id
      WHERE member.participant_id = ${participant}`;
    if (seat && seat.captain_thread_id !== owner)
      return gone("The run owner does not captain this Crew.");
    if (seat?.archived_at != null)
      return { state: "archived", reason: "The holder's Crew is archived." } as const;
    if (seat?.host_gone_at != null)
      return gone(
        "The holder is no longer followed on its machine. Assign this step to another agent or take it back.",
      );
    return { state: "eligible", seat } as const;
  }, Effect.mapError(storageError));

  const call = Effect.fn("PlaybookStore.callHolder")(function* (
    owner: ThreadId,
    threadId: ThreadId,
    host: Pick<HolderHost, "environmentId" | "crewId">,
    action: HolderAction,
  ) {
    const { environmentId, crewId } = host;
    if (!links || !peers || !client || !(yield* links.enabled))
      return gone("Linked environments are unavailable here.");
    const link = Option.getOrUndefined(yield* links.get(environmentId));
    if (
      !link ||
      link.access !== "full-access" ||
      DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now) ||
      (yield* peers.get(environmentId))?.inboundSession !== "active"
    )
      return gone("The holder's machine no longer has a Full access link with messaging.");
    const [caller] = yield* sql<{
      title: string;
      runtime_mode: RuntimeMode;
      interaction_mode: ProviderInteractionMode;
    }>`
      SELECT title, runtime_mode, interaction_mode FROM orchestration_v2_projection_threads
      WHERE thread_id = ${owner}`;
    const unreachable = {
      state: "unreachable",
      reason: `The holder's machine "${link.label}" did not answer.`,
    } as const;
    return yield* client
      .call({
        environmentId,
        tool: HOLDER_TOOL,
        arguments: { threadId, crewId, action },
        sender: {
          environmentId: yield* peers.selfEnvironmentId,
          threadId: owner,
          title: caller?.title ?? "Playbook owner",
        },
        limits: {
          runtimeMode: caller?.runtime_mode ?? "approval-required",
          interactionMode: caller?.interaction_mode ?? "default",
        },
        success: HolderResult,
      })
      .pipe(
        Effect.timeoutOption("30 seconds"),
        Effect.map(Option.getOrElse(() => unreachable)),
        Effect.catch((error) =>
          Effect.succeed(error.code === "peer_unreachable" ? unreachable : gone(error.message)),
        ),
      );
  }, Effect.mapError(storageError));

  // Only a recorded launch can stand in for the host when it cannot answer. A route alone proves nothing.
  const prepare = Effect.fn("PlaybookStore.prepareLinkedHolder")(function* (
    owner: ThreadId,
    assignee: string,
  ) {
    const threadId = threadIdForParticipant(assignee);
    if (threadId === null) return null;
    const status = yield* member(owner, assignee);
    if (status.state !== "eligible") return yield* invalid(status.reason);
    const { seat } = status;
    const [route] = seat
      ? []
      : yield* sql<{
          environment_id: string;
          owner: string | null;
          name: string | null;
        }>`SELECT environment_id, spawn_json ->> '$.owner' AS owner,
          spawn_json ->> '$.name' AS name
        FROM j5_a2a_peer_route WHERE participant_id = ${assignee}
        AND NOT EXISTS (SELECT 1 FROM j5_a2a_membership WHERE participant_id = ${assignee})`;
    const machine = seat?.host_environment_id ?? route?.environment_id;
    if (!machine) return null;
    const target = {
      environmentId: EnvironmentId.make(machine),
      crewId: seat?.crew_instance_id ?? null,
    };
    const result = yield* call(owner, threadId, target, { kind: "inspect" });
    if (result.state === "ready") return { ...target, name: result.name, persona: result.persona };
    if (result.state === "unreachable") {
      if (seat) return { ...target, name: seat.seat_name };
      if (route?.owner === participantIdForThread(owner) && route.name)
        return { ...target, name: route.name };
    }
    return yield* invalid(
      "reason" in result ? result.reason : "The holder could not be verified on its machine.",
    );
  }, Effect.mapError(storageError));

  return { prepare, member, call };
});

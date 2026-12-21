import { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { LedgerProjectId, Participant, ParticipantId } from "./contracts.ts";

const Identifier = Schema.String.check(Schema.isNonEmpty());
const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

export const PlacementCommandId = Identifier.pipe(Schema.brand("J5A2APlacementCommandId"));
export type PlacementCommandId = typeof PlacementCommandId.Type;

export const PlacementActor = Schema.Literals(["human", "agent", "platform"]);
export type PlacementActor = typeof PlacementActor.Type;

export const SpawnedByParticipantProvenance = Schema.Struct({
  kind: Schema.Literal("spawned-by"),
  spawnedByParticipantId: ParticipantId,
  source: Schema.Literals(["upstream_lineage", "j5_spawn"]),
  /** Set when the spawner's thread lives on that linked machine. Kept out of the replay fingerprint. */
  spawnedByEnvironmentId: Schema.optionalKey(EnvironmentId),
});
export type SpawnedByParticipantProvenance = typeof SpawnedByParticipantProvenance.Type;

export const ForkedFromParticipantProvenance = Schema.Struct({
  kind: Schema.Literal("forked-from"),
  sourceParticipantId: ParticipantId,
  source: Schema.Literal("upstream_lineage"),
});
export type ForkedFromParticipantProvenance = typeof ForkedFromParticipantProvenance.Type;

export const UnknownParticipantProvenance = Schema.Struct({
  kind: Schema.Literal("unknown"),
  source: Schema.Literal("native_or_unobserved"),
});
export type UnknownParticipantProvenance = typeof UnknownParticipantProvenance.Type;

export const ParticipantProvenance = Schema.Union([
  SpawnedByParticipantProvenance,
  ForkedFromParticipantProvenance,
  UnknownParticipantProvenance,
]);
export type ParticipantProvenance = typeof ParticipantProvenance.Type;

/** `unknown` is recorded provenance; `unrecorded` means no placement event exists yet. */
export const ParticipantProvenanceView = Schema.Union([
  SpawnedByParticipantProvenance,
  ForkedFromParticipantProvenance,
  UnknownParticipantProvenance,
  Schema.Struct({ kind: Schema.Literal("unrecorded") }),
  Schema.Struct({ kind: Schema.Literal("not-applicable") }),
]);
export type ParticipantProvenanceView = typeof ParticipantProvenanceView.Type;

export const ParticipantPlacement = Schema.Struct({
  projectId: LedgerProjectId,
  participantId: ParticipantId,
  provenance: ParticipantProvenance,
  placementParentId: Schema.NullOr(ParticipantId),
  createdEventSeq: PositiveInt,
  updatedEventSeq: PositiveInt,
});
export type ParticipantPlacement = typeof ParticipantPlacement.Type;

export const PlacementCreatedEvent = Schema.Struct({
  seq: PositiveInt,
  commandId: PlacementCommandId,
  projectId: LedgerProjectId,
  participantId: ParticipantId,
  kind: Schema.Literal("participant.placement_created"),
  actor: PlacementActor,
  provenance: ParticipantProvenance,
  previousParentId: Schema.Null,
  placementParentId: Schema.NullOr(ParticipantId),
  createdAt: Schema.String,
});
export type PlacementCreatedEvent = typeof PlacementCreatedEvent.Type;

/**
 * Reserved ledger vocabulary; A6 ships no reparent producer. The future
 * human-reparent surface must follow R21 and the A6 ticket's "Retired human
 * reparent recovery note". Frozen implementation chain: 8fb7139d161aed2f7f9bb8d9d31e4130a3dd604a.
 */
export const PlacementReparentedEvent = Schema.Struct({
  seq: PositiveInt,
  commandId: PlacementCommandId,
  projectId: LedgerProjectId,
  participantId: ParticipantId,
  kind: Schema.Literal("participant.reparented"),
  actor: Schema.Literal("human"),
  actorSessionId: AuthSessionId,
  actorSubject: Schema.String.check(Schema.isNonEmpty()),
  authMethod: Schema.Literal("browser-session-cookie"),
  provenance: Schema.Null,
  previousParentId: Schema.NullOr(ParticipantId),
  placementParentId: Schema.NullOr(ParticipantId),
  createdAt: Schema.String,
});
export type PlacementReparentedEvent = typeof PlacementReparentedEvent.Type;

export const PlacementEvent = Schema.Union([PlacementCreatedEvent, PlacementReparentedEvent]);
export type PlacementEvent = typeof PlacementEvent.Type;

export const RecordParticipantPlacementInput = Schema.Struct({
  commandId: PlacementCommandId,
  projectId: LedgerProjectId,
  participantId: ParticipantId,
  actor: PlacementActor,
  provenance: ParticipantProvenance,
  createdAt: Schema.String,
});
export type RecordParticipantPlacementInput = typeof RecordParticipantPlacementInput.Type;

export const ParticipantPlacementView = Schema.Struct({
  projectId: LedgerProjectId,
  participant: Participant,
  participantId: ParticipantId,
  threadId: Schema.NullOr(ThreadId),
  provenance: ParticipantProvenanceView,
  placementParentId: Schema.NullOr(ParticipantId),
  /** When the participant was archived (reversible), from its membership row; absent or null while live. */
  archivedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type ParticipantPlacementView = typeof ParticipantPlacementView.Type;

export interface PlacementMutationResult {
  readonly event: PlacementEvent;
  readonly placement: ParticipantPlacement;
  readonly committed: boolean;
}

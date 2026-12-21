import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import Migration0001 from "./migrations/001_EpicCommunicationLedger.ts";
import Migration0002 from "./migrations/002_SendDeliverReply.ts";
import Migration0003 from "./migrations/003_SquadronRename.ts";
import Migration0004 from "./migrations/004_SilenceNoticeChannel.ts";
import Migration0005 from "./migrations/005_ImmutableThreadHome.ts";
import Migration0006 from "./migrations/006_HumanNode.ts";
import Migration0007 from "./migrations/007_ParticipantPlacement.ts";
import Migration0008 from "./migrations/008_LifecycleClosure.ts";
import Migration0009 from "./migrations/009_SquadronProjectReferences.ts";
import Migration0011 from "./migrations/011_ReversibleLifecycle.ts";
import Migration0012 from "./migrations/012_AgentHandoffs.ts";
import Migration0010 from "./migrations/010_OpenInboxCountIndex.ts";
import Migration0013 from "./migrations/013_MachineParticipants.ts";
import Migration0014 from "./migrations/014_AgentCrews.ts";
import Migration0015 from "./migrations/015_CustomCrewSeats.ts";
import Migration0016 from "./migrations/016_CrewProposalClaims.ts";
import Migration0017 from "./migrations/017_EnsureCustomCrewSeats.ts";
import Migration0018 from "./migrations/018_AgentLedPlaybooks.ts";
import Migration0019 from "./migrations/019_PlaybookRunMaintenance.ts";
import Migration0020 from "./migrations/020_CrewAlertExchanges.ts";
import Migration0021 from "./migrations/021_CrewProposalsResolveOnce.ts";
import Migration0022 from "./migrations/022_CrewRetiredWithCaptain.ts";
import Migration0023 from "./migrations/023_Peers.ts";
import Migration0024 from "./migrations/024_PeerDeliveryOrigin.ts";
import Migration0025 from "./migrations/025_PeerDeliveryReceiver.ts";
import Migration0026 from "./migrations/026_PeerRouteIndexes.ts";
import Migration0027 from "./migrations/027_PeerSenderLabelRecency.ts";
import Migration0028 from "./migrations/028_CrewPlaybooks.ts";
import Migration0029 from "./migrations/029_CrewPlaybookRuns.ts";
import Migration0030 from "./migrations/030_PeerPollMode.ts";
import Migration0031 from "./migrations/031_LedgerRekeysToProjects.ts";
import Migration0032 from "./migrations/032_PeerRosterSaysProject.ts";
import Migration0033 from "./migrations/033_OutsideAgents.ts";
import Migration0034 from "./migrations/034_PeopleAndGrants.ts";
import Migration0035 from "./migrations/035_GuestLinks.ts";
import Migration0036 from "./migrations/036_OpenLinks.ts";
import Migration0037 from "./migrations/037_PersonNames.ts";
import Migration0038 from "./migrations/038_OpenLinkJoins.ts";
import Migration0039 from "./migrations/039_PeopleAndLevels.ts";
import Migration0040 from "./migrations/040_Links.ts";
import Migration0041 from "./migrations/041_SharedConversation.ts";
import Migration0042 from "./migrations/042_EveryoneHereAsks.ts";
import Migration0043 from "./migrations/043_TaskSchedulers.ts";
import Migration0044 from "./migrations/044_QueuedMessageEdits.ts";
import Migration0045 from "./migrations/045_McpClientApprovers.ts";
import Migration0046 from "./migrations/046_LocalDeliveryOrder.ts";
import Migration0047 from "./migrations/047_RequestReplay.ts";
import Migration0048 from "./migrations/048_CrewApprovalMode.ts";
import Migration0049 from "./migrations/049_CrewSeatActivation.ts";
import Migration0050 from "./migrations/050_CrewWorktrees.ts";
import Migration0051 from "./migrations/051_CrewWorktreeCleanup.ts";
import Migration0052 from "./migrations/052_PersonAsksStayDistinct.ts";
import Migration0053 from "./migrations/053_CrewSeatReplacement.ts";
import Migration0054 from "./migrations/054_PersonaEscalations.ts";
import Migration0055 from "./migrations/055_PersonaDrafts.ts";
import Migration0056 from "./migrations/056_PromptAnswerSettled.ts";
import Migration0057 from "./migrations/057_ParticipantMoved.ts";
import Migration0058 from "./migrations/058_PeerLines.ts";
import Migration0059 from "./migrations/059_LinkSessions.ts";
import Migration0060 from "./migrations/060_PeerRoutes.ts";
import Migration0061 from "./migrations/061_Identity.ts";
import Migration0062 from "./migrations/062_IdentityAppReturn.ts";
import Migration0063 from "./migrations/063_IdentityRequests.ts";
import Migration0065 from "./migrations/065_IdentityJoin.ts";
import Migration0066 from "./migrations/066_IdentityPolicyLeave.ts";
import Migration0067 from "./migrations/067_Suspension.ts";
import Migration0068 from "./migrations/068_PairedOnMachine.ts";
import Migration0069 from "./migrations/069_Invitations.ts";
import Migration0070 from "./migrations/070_CrewSeatsElsewhere.ts";
import Migration0071 from "./migrations/071_CrewSeatFollow.ts";
import Migration0072 from "./migrations/072_CrewSeatOwed.ts";
import Migration0073 from "./migrations/073_PersonaEscalationsElsewhere.ts";
import Migration0075 from "./migrations/075_IdentityLeft.ts";
import Migration0076 from "./migrations/076_PersonNamesFromAccounts.ts";
import Migration0077 from "./migrations/077_IdentityLeftSessions.ts";
import Migration0078 from "./migrations/078_PersonNamesHeld.ts";
import Migration0079 from "./migrations/079_PlaybookRunSnapshots.ts";
import Migration0080 from "./migrations/080_PlaybookRunRevisions.ts";
import Migration0081 from "./migrations/081_PlaybookRuntimeHolders.ts";
import Migration0082 from "./migrations/082_PlaybookCancellation.ts";
import Migration0083 from "./migrations/083_PlaybookCheckpoints.ts";
import Migration0084 from "./migrations/084_PlaybookRequiredPersonas.ts";
import Migration0085 from "./migrations/085_ReplacedCrewHosts.ts";
import Migration0086 from "./migrations/086_PlaybookLinkedHolders.ts";

export const J5_A2A_MIGRATIONS_TABLE = "j5_a2a_migrations";

// Every entry already in this list is persisted migration history: keep its id, file, and
// manifest name unchanged. Applied migrations are skipped by id and never rerun.
export const migrationEntries = [
  [1, "EpicCommunicationLedger", Migration0001],
  [2, "SendDeliverReply", Migration0002],
  [3, "SquadronRename", Migration0003],
  [4, "SilenceNoticeChannel", Migration0004],
  [5, "ImmutableThreadHome", Migration0005],
  [6, "HumanNode", Migration0006],
  [7, "ParticipantPlacement", Migration0007],
  [8, "LifecycleClosure", Migration0008],
  [9, "SquadronProjectReferences", Migration0009],
  [10, "OpenInboxCountIndex", Migration0010],
  [11, "ReversibleLifecycle", Migration0011],
  [12, "AgentHandoffs", Migration0012],
  [13, "MachineParticipants", Migration0013],
  [14, "AgentCrews", Migration0014],
  [15, "CustomCrewSeats", Migration0015],
  // 16 sits below 15 in the stack that introduced both (the claims change under the custom-seats
  // change). Ids are never renumbered once a development database has run them: the migrator
  // skips every id at or below the latest applied.
  [16, "CrewProposalClaims", Migration0016],
  // Covers databases that ran the lower stack through 16 before 15 became available.
  [17, "EnsureCustomCrewSeats", Migration0017],
  [18, "AgentLedPlaybooks", Migration0018],
  [19, "PlaybookRunMaintenance", Migration0019],
  [20, "CrewAlertExchanges", Migration0020],
  [21, "CrewProposalsResolveOnce", Migration0021],
  [22, "CrewRetiredWithCaptain", Migration0022],
  [23, "Peers", Migration0023],
  [24, "PeerDeliveryOrigin", Migration0024],
  [25, "PeerDeliveryReceiver", Migration0025],
  [26, "PeerRouteIndexes", Migration0026],
  [27, "PeerSenderLabelRecency", Migration0027],
  [28, "CrewPlaybooks", Migration0028],
  [29, "CrewPlaybookRuns", Migration0029],
  [30, "PeerPollMode", Migration0030],
  [31, "LedgerRekeysToProjects", Migration0031],
  [32, "PeerRosterSaysProject", Migration0032],
  [33, "OutsideAgents", Migration0033],
  [34, "PeopleAndGrants", Migration0034],
  [35, "GuestLinks", Migration0035],
  [36, "OpenLinks", Migration0036],
  // 37 sits in the layer below 36 in the stack that introduced both; ids are never renumbered.
  [37, "PersonNames", Migration0037],
  [38, "OpenLinkJoins", Migration0038],
  [39, "PeopleAndLevels", Migration0039],
  [40, "Links", Migration0040],
  [41, "SharedConversation", Migration0041],
  [42, "EveryoneHereAsks", Migration0042],
  [43, "TaskSchedulers", Migration0043],
  [44, "QueuedMessageEdits", Migration0044],
  [45, "McpClientApprovers", Migration0045],
  [46, "LocalDeliveryOrder", Migration0046],
  [47, "RequestReplay", Migration0047],
  [48, "CrewApprovalMode", Migration0048],
  [49, "CrewSeatActivation", Migration0049],
  [50, "CrewWorktrees", Migration0050],
  [51, "CrewWorktreeCleanup", Migration0051],
  [52, "PersonAsksStayDistinct", Migration0052],
  [53, "CrewSeatReplacement", Migration0053],
  [54, "PersonaEscalations", Migration0054],
  [55, "PersonaDrafts", Migration0055],
  [56, "PromptAnswerSettled", Migration0056],
  [57, "ParticipantMoved", Migration0057],
  [58, "PeerLines", Migration0058],
  [59, "LinkSessions", Migration0059],
  [60, "PeerRoutes", Migration0060],
  [61, "Identity", Migration0061],
  [62, "IdentityAppReturn", Migration0062],
  [63, "IdentityRequests", Migration0063],
  [65, "IdentityJoin", Migration0065],
  [66, "IdentityPolicyLeave", Migration0066],
  [67, "Suspension", Migration0067],
  [68, "PairedOnMachine", Migration0068],
  [69, "Invitations", Migration0069],
  [70, "CrewSeatsElsewhere", Migration0070],
  [71, "CrewSeatFollow", Migration0071],
  [72, "CrewSeatOwed", Migration0072],
  [73, "PersonaEscalationsElsewhere", Migration0073],
  [75, "IdentityLeft", Migration0075],
  [76, "PersonNamesFromAccounts", Migration0076],
  [77, "IdentityLeftSessions", Migration0077],
  [78, "PersonNamesHeld", Migration0078],
  [79, "PlaybookRunSnapshots", Migration0079],
  [80, "PlaybookRunRevisions", Migration0080],
  [81, "PlaybookRuntimeHolders", Migration0081],
  [82, "PlaybookCancellation", Migration0082],
  [83, "PlaybookCheckpoints", Migration0083],
  [84, "PlaybookRequiredPersonas", Migration0084],
  [85, "ReplacedCrewHosts", Migration0085],
  [86, "PlaybookLinkedHolders", Migration0086],
] as const;

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

const run = Migrator.make({});

export interface RunJ5A2AMigrationsOptions {
  readonly toMigrationInclusive?: number;
}

/** Whether this lane has a migration to run: the migrator runs every id above the newest recorded. */
export const hasPendingJ5A2AMigrations = Effect.fn("hasPendingJ5A2AMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${J5_A2A_MIGRATIONS_TABLE}
  `;
  if (tables.length === 0) return true;
  const rows = yield* sql<{ readonly latestId: number | null }>`
    SELECT MAX(migration_id) AS latestId FROM ${sql(J5_A2A_MIGRATIONS_TABLE)}
  `;
  return (rows[0]?.latestId ?? 0) < Math.max(...migrationEntries.map(([id]) => id));
});

/**
 * J5 migrations deliberately use a separate tracking table and id space so an
 * upstream migration can never be skipped after a fork rebase.
 */
export const runJ5A2AMigrations = Effect.fn("runJ5A2AMigrations")(function* (
  options: RunJ5A2AMigrationsOptions = {},
) {
  return yield* run({
    table: J5_A2A_MIGRATIONS_TABLE,
    loader: makeMigrationLoader(options.toMigrationInclusive),
  });
});

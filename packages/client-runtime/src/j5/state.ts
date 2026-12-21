import {
  type ClientGuardedRpcTag,
  J5_ARTIFACT_WS_METHODS,
  type EnvironmentId,
} from "@t3tools/contracts";
import {
  J5_CLIENT_ACTION_WS_METHODS,
  J5_CLIENT_READ_WS_METHODS,
  J5_PLAYBOOK_WS_METHODS,
  type J5ReadRevisionKey,
} from "@t3tools/contracts/j5";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { translatableMessage } from "../errors/translatable.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  EnvironmentRpcUnavailableError,
  type EnvironmentRpcInput,
  type EnvironmentUnaryRpcTag,
  request,
} from "../rpc/client.ts";
import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";
import { connectionIsKnownNarrow } from "./sharing.ts";

const defectText = (defect: unknown) => (defect instanceof Error ? defect.message : String(defect));

/** A server too old to have the method answers with an "Unknown request tag" defect. */
const isUnknownRequestTag = (cause: Cause.Cause<unknown>, tag: string) =>
  cause.reasons.some(
    (reason) =>
      Cause.isDieReason(reason) &&
      defectText(reason.defect).includes(`Unknown request tag: ${tag}`),
  );

/** That defect as a failure the control or view shows, in the words upstream uses for a server that must be updated. */
const needsNewerServer = (environmentId: EnvironmentId, subject: "action" | "view") =>
  new EnvironmentRpcUnavailableError({
    environmentId,
    ...translatableMessage(
      subject === "action"
        ? msg(
            "This action needs a newer server. Update the server hosting this environment, then try again.",
          )
        : msg(
            "This view needs a newer server. Update the server hosting this environment, then try again.",
          ),
    ),
  });

/**
 * A J5 action as a permission-aware command: `permissionAtom` says whether the session may run it,
 * and the same grant is checked again when it runs.
 */
const createJ5ActionCommand = <R, E, TTag extends EnvironmentUnaryRpcTag>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  label: string,
  tag: TTag,
) => {
  const command = createEnvironmentRpcCommand(runtime, { label, tag });
  const run: typeof command.run = (registry, target) =>
    command.run(registry, target).pipe(
      Effect.catchCauseIf(
        (cause) => isUnknownRequestTag(cause, tag),
        () => Effect.fail(needsNewerServer(target.environmentId, "action")),
      ),
    );
  return { ...command, run };
};

type J5ReadTag = Exclude<EnvironmentUnaryRpcTag, ClientGuardedRpcTag>;

/**
 * The J5 reads a client still sends for a person who reaches less than the whole server: those
 * the server answers for the person's scope (`j5/sharing/AccessGate.ts`'s allow-list, plus the
 * inbox and Crew reads). A read the server starts to allow must be added here too.
 */
const READS_A_NARROW_PERSON_SENDS: ReadonlySet<string> = new Set([
  J5_ARTIFACT_WS_METHODS.listArtifacts,
  J5_PLAYBOOK_WS_METHODS.readLibrary,
  J5_PLAYBOOK_WS_METHODS.listThreadRuns,
  J5_CLIENT_READ_WS_METHODS.readParticipantIdentities,
  J5_CLIENT_READ_WS_METHODS.listHumanInbox,
  J5_CLIENT_READ_WS_METHODS.readOpenInboxCount,
  J5_CLIENT_READ_WS_METHODS.listCrewProposals,
  J5_CLIENT_READ_WS_METHODS.readPersonaBlock,
  J5_CLIENT_READ_WS_METHODS.listCrewRuntimeRequests,
  J5_CLIENT_READ_WS_METHODS.listCrewMemberships,
  J5_CLIENT_READ_WS_METHODS.listSpawnedChildren,
]);

/**
 * One J5 read over the environment's socket. Once the connection is known to be a narrowed
 * person's, only `READS_A_NARROW_PERSON_SENDS` go out, since the server refuses the rest (People
 * and access AC23). The check does not wait for that answer, so no one's reads are delayed.
 */
const j5Read = Effect.fn("j5.read")(function* <TTag extends J5ReadTag>(
  tag: TTag,
  input: EnvironmentRpcInput<TTag>,
) {
  const supervisor = yield* EnvironmentSupervisor;
  if (!READS_A_NARROW_PERSON_SENDS.has(tag) && (yield* connectionIsKnownNarrow)) {
    return yield* new EnvironmentRpcUnavailableError({
      environmentId: supervisor.target.environmentId,
      ...translatableMessage(msg("This is not shared with you on this server.")),
    });
  }
  return yield* request(tag, input).pipe(
    Effect.catchCauseIf(
      (cause) => isUnknownRequestTag(cause, tag),
      () => Effect.fail(needsNewerServer(supervisor.target.environmentId, "view")),
    ),
  );
});

/** J5 uses the same environment registry, query lifecycle, and command dispatch as other features. */
export function createJ5EnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  // Which reads the server says went out of date. A query that names its revisions here re-reads
  // when one of them moves, and holds this subscription open for as long as it is mounted.
  const readChanges = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "j5:read-changes",
    tag: J5_CLIENT_READ_WS_METHODS.subscribeReadChanges,
  });
  // One value per set of revisions, so a query re-reads only when a revision it depends on moved.
  const readRevisions = Atom.family((key: string) => {
    const [environmentId, ...keys] = JSON.parse(key) as [EnvironmentId, ...J5ReadRevisionKey[]];
    return Atom.make((get) => {
      const revisions = Option.getOrNull(
        AsyncResult.value(get(readChanges({ environmentId, input: {} }))),
      );
      return revisions === null ? null : keys.map((name) => revisions[name]).join(":");
    }).pipe(Atom.withLabel(`j5:read-revisions:${key}`));
  });
  const rereadOn =
    (...keys: ReadonlyArray<J5ReadRevisionKey>) =>
    (target: { readonly environmentId: EnvironmentId }) =>
      readRevisions(JSON.stringify([target.environmentId, ...keys]));
  const playbookChanges = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "j5:playbook-changes",
    tag: J5_PLAYBOOK_WS_METHODS.subscribeChanges,
    idleTtlMs: 0,
  });
  const progressChanges = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const playbook = get(playbookChanges({ environmentId, input: {} }));
      const inbox = get(rereadOn("inbox")({ environmentId }));
      return `${Option.getOrNull(AsyncResult.value(playbook))}:${inbox}`;
    }),
  );
  return {
    readChanges,
    /** A `refreshTrigger` for a read made elsewhere that one of the server's revisions covers. */
    rereadOn,
    playbookChanges,
    playbookRuns: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "j5:playbook-runs",
      tag: J5_PLAYBOOK_WS_METHODS.listRuns,
      execute: (input) => j5Read(J5_PLAYBOOK_WS_METHODS.listRuns, input),
      staleTimeMs: 2_500,
    }),
    playbookLibrary: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "j5:playbook-library",
      tag: J5_PLAYBOOK_WS_METHODS.readLibrary,
      refreshTrigger: (target) =>
        playbookChanges({ environmentId: target.environmentId, input: {} }),
      execute: (input) => j5Read(J5_PLAYBOOK_WS_METHODS.readLibrary, input),
      staleTimeMs: 0,
    }),
    playbookSources: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "j5:playbook-sources",
      tag: J5_PLAYBOOK_WS_METHODS.readSources,
      refreshTrigger: (target) =>
        playbookChanges({ environmentId: target.environmentId, input: {} }),
      execute: (input) => j5Read(J5_PLAYBOOK_WS_METHODS.readSources, input),
      staleTimeMs: 0,
    }),
    savePlaybook: createJ5ActionCommand(
      runtime,
      "j5:save-playbook",
      J5_PLAYBOOK_WS_METHODS.savePlaybook,
    ),
    setPlaybookFolders: createJ5ActionCommand(
      runtime,
      "j5:playbook-folders",
      J5_PLAYBOOK_WS_METHODS.setFolders,
    ),
    deletePlaybook: createJ5ActionCommand(
      runtime,
      "j5:delete-playbook",
      J5_PLAYBOOK_WS_METHODS.deletePlaybook,
    ),
    listArtifacts: createEnvironmentRpcCommand(runtime, {
      label: "j5:list-artifacts",
      tag: J5_ARTIFACT_WS_METHODS.listArtifacts,
      execute: (input) => j5Read(J5_ARTIFACT_WS_METHODS.listArtifacts, input),
    }),
    deleteArtifact: createJ5ActionCommand(
      runtime,
      "j5:delete-artifact",
      J5_ARTIFACT_WS_METHODS.deleteArtifact,
    ),
    deleteAllArtifacts: createJ5ActionCommand(
      runtime,
      "j5:delete-all-artifacts",
      J5_ARTIFACT_WS_METHODS.deleteAllArtifacts,
    ),
    exportPlaybook: createEnvironmentRpcCommand(runtime, {
      label: "j5:export-playbook",
      tag: J5_PLAYBOOK_WS_METHODS.exportPlaybook,
    }),
    renamePlaybook: createJ5ActionCommand(
      runtime,
      "j5:rename-playbook",
      J5_PLAYBOOK_WS_METHODS.renamePlaybook,
    ),
    playbooks: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "j5:playbooks",
      refreshTrigger: (target) => progressChanges(target.environmentId),
      tag: J5_PLAYBOOK_WS_METHODS.listThreadRuns,
      execute: (input) => j5Read(J5_PLAYBOOK_WS_METHODS.listThreadRuns, input),
      staleTimeMs: 2_500,
    }),
    inbox: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "j5:inbox",
      tag: J5_CLIENT_READ_WS_METHODS.listHumanInbox,
      execute: (input) => j5Read(J5_CLIENT_READ_WS_METHODS.listHumanInbox, input),
      staleTimeMs: 7_500,
      refreshTrigger: rereadOn("inbox"),
    }),
    // A block this environment holds, for an ask on another one.
    personaBlock: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "j5:persona-block",
      tag: J5_CLIENT_READ_WS_METHODS.readPersonaBlock,
      execute: (input) => j5Read(J5_CLIENT_READ_WS_METHODS.readPersonaBlock, input),
      staleTimeMs: 7_500,
      refreshTrigger: rereadOn("inbox"),
    }),
    openCount: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "j5:inbox-count",
      tag: J5_CLIENT_READ_WS_METHODS.readOpenInboxCount,
      execute: (input) => j5Read(J5_CLIENT_READ_WS_METHODS.readOpenInboxCount, input),
      staleTimeMs: 7_500,
      refreshTrigger: rereadOn("inbox"),
    }),
    // The Fleet page reads every connected environment's roster: its agents and their open
    // Exchanges, and its Crews with their seats.
    fleet: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "j5:fleet",
      tag: J5_CLIENT_READ_WS_METHODS.readFleet,
      execute: (input) => j5Read(J5_CLIENT_READ_WS_METHODS.readFleet, input),
      staleTimeMs: 30_000,
      refreshTrigger: rereadOn("crew", "fleet"),
    }),
    // The sidebar asks about the rows it shows, a batch at a time (`scopedThreadReadStore`).
    listCrewMemberships: createEnvironmentRpcCommand(runtime, {
      label: "j5:crew-memberships",
      tag: J5_CLIENT_READ_WS_METHODS.listCrewMemberships,
      execute: (input) => j5Read(J5_CLIENT_READ_WS_METHODS.listCrewMemberships, input),
    }),
    listSpawnedChildren: createEnvironmentRpcCommand(runtime, {
      label: "j5:spawned-children",
      tag: J5_CLIENT_READ_WS_METHODS.listSpawnedChildren,
      execute: (input) => j5Read(J5_CLIENT_READ_WS_METHODS.listSpawnedChildren, input),
    }),
    // What the archive dialog lists before a thread is archived, and the names it lists them by.
    readPreArchiveFacts: createEnvironmentRpcCommand(runtime, {
      label: "j5:pre-archive-facts",
      tag: J5_CLIENT_READ_WS_METHODS.readPreArchiveFacts,
      execute: (input) => j5Read(J5_CLIENT_READ_WS_METHODS.readPreArchiveFacts, input),
    }),
    // What archiving a Crew would do with its seats' worktrees; shown beside the facts above.
    readCrewArchiveWorktrees: createEnvironmentRpcCommand(runtime, {
      label: "j5:crew-archive-worktrees",
      tag: J5_CLIENT_READ_WS_METHODS.readCrewArchiveWorktrees,
      execute: (input) => j5Read(J5_CLIENT_READ_WS_METHODS.readCrewArchiveWorktrees, input),
    }),
    readParticipantIdentities: createEnvironmentRpcCommand(runtime, {
      label: "j5:participant-identities",
      tag: J5_CLIENT_READ_WS_METHODS.readParticipantIdentities,
      execute: (input) => j5Read(J5_CLIENT_READ_WS_METHODS.readParticipantIdentities, input),
    }),
    // Crew gates are read per environment like the inbox; a Captain on any connected server
    // reaches the human's bell and thread.
    crewProposals: createEnvironmentQueryAtomFamily(runtime, {
      label: "j5:crew-proposals",
      staleTimeMs: 7_500,
      refreshTrigger: rereadOn("crew"),
      execute: (_input: Record<string, never>) =>
        j5Read(J5_CLIENT_READ_WS_METHODS.listCrewProposals, {}).pipe(
          Effect.map((response) => response.proposals),
        ),
    }),
    previewCrewProposal: createJ5ActionCommand(
      runtime,
      "j5:preview-crew-proposal",
      J5_CLIENT_ACTION_WS_METHODS.previewCrewProposal,
    ),
    resolveCrewProposal: createJ5ActionCommand(
      runtime,
      "j5:resolve-crew-proposal",
      J5_CLIENT_ACTION_WS_METHODS.resolveCrewProposal,
    ),
    archiveCrew: createJ5ActionCommand(
      runtime,
      "j5:archive-crew",
      J5_CLIENT_ACTION_WS_METHODS.archiveCrew,
    ),
    // Seat approvals and placed agents' native-question links, refreshed by request and roster changes.
    crewRuntimeRequests: createEnvironmentQueryAtomFamily(runtime, {
      label: "j5:crew-runtime-requests",
      staleTimeMs: 7_500,
      refreshTrigger: rereadOn("crew", "runtimeRequests", "fleet", "sharing"),
      execute: (_input: Record<string, never>) =>
        j5Read(J5_CLIENT_READ_WS_METHODS.listCrewRuntimeRequests, {}),
    }),
    // The Inbox's worktree cleanup approval: one per Crew archive that kept unfinished worktrees.
    crewWorktreeCleanups: createEnvironmentQueryAtomFamily(runtime, {
      label: "j5:crew-worktree-cleanups",
      staleTimeMs: 7_500,
      refreshTrigger: rereadOn("inbox"),
      execute: (input: { readonly status: "open" | "decided" }) =>
        j5Read(J5_CLIENT_READ_WS_METHODS.listCrewWorktreeCleanups, input),
    }),
    // The Inbox's item for an Owner while anyone on the server is suspended (Inbox AC28).
    suspendedPeople: createEnvironmentQueryAtomFamily(runtime, {
      label: "j5:suspended-people",
      staleTimeMs: 7_500,
      refreshTrigger: rereadOn("inbox", "sharing"),
      execute: (_input: Record<string, never>) =>
        j5Read(J5_CLIENT_READ_WS_METHODS.listSuspendedPeople, {}),
    }),
    answerCrewWorktreeCleanup: createJ5ActionCommand(
      runtime,
      "j5:answer-crew-worktree-cleanup",
      J5_CLIENT_ACTION_WS_METHODS.answerCrewWorktreeCleanup,
    ),
    respondCrewRuntimeRequest: createJ5ActionCommand(
      runtime,
      "j5:respond-crew-runtime-request",
      J5_CLIENT_ACTION_WS_METHODS.respondCrewRuntimeRequest,
    ),
    stopCrew: createJ5ActionCommand(runtime, "j5:stop-crew", J5_CLIENT_ACTION_WS_METHODS.stopCrew),
    answerHumanExchange: createJ5ActionCommand(
      runtime,
      "j5:answer-exchange",
      J5_CLIENT_ACTION_WS_METHODS.answerHumanExchange,
    ),
    allowPersonaOnce: createJ5ActionCommand(
      runtime,
      "j5:allow-persona-once",
      J5_CLIENT_ACTION_WS_METHODS.allowPersonaOnce,
    ),
    allowPersonaBlock: createJ5ActionCommand(
      runtime,
      "j5:allow-persona-block",
      J5_CLIENT_ACTION_WS_METHODS.allowPersonaBlock,
    ),
    declinePersona: createJ5ActionCommand(
      runtime,
      "j5:decline-persona",
      J5_CLIENT_ACTION_WS_METHODS.declinePersona,
    ),
    savePersonaDraft: createJ5ActionCommand(
      runtime,
      "j5:save-persona-draft",
      J5_CLIENT_ACTION_WS_METHODS.savePersonaDraft,
    ),
    // Polls, backlogs and errors change while Connections stays open; each moves the `peers`
    // revision. A polling peer's heartbeat moves it well inside the two-minute online window.
    peers: createEnvironmentQueryAtomFamily(runtime, {
      label: "j5:peers",
      staleTimeMs: 30_000,
      refreshTrigger: rereadOn("peers"),
      execute: (_input: Record<string, never>) =>
        j5Read(J5_CLIENT_READ_WS_METHODS.listPeers, {}).pipe(
          Effect.map((response) => response.peers),
        ),
    }),
    issuePeerCredential: createJ5ActionCommand(
      runtime,
      "j5:issue-peer-credential",
      J5_CLIENT_ACTION_WS_METHODS.issuePeerCredential,
    ),
    addPeer: createJ5ActionCommand(runtime, "j5:add-peer", J5_CLIENT_ACTION_WS_METHODS.addPeer),
    listPeerAddresses: createJ5ActionCommand(
      runtime,
      "j5:peer-addresses",
      J5_CLIENT_ACTION_WS_METHODS.listPeerAddresses,
    ),
    probePeer: createJ5ActionCommand(
      runtime,
      "j5:probe-peer",
      J5_CLIENT_ACTION_WS_METHODS.probePeer,
    ),
    removePeer: createJ5ActionCommand(
      runtime,
      "j5:remove-peer",
      J5_CLIENT_ACTION_WS_METHODS.removePeer,
    ),
    changePeerOrigin: createJ5ActionCommand(
      runtime,
      "j5:change-peer-origin",
      J5_CLIENT_ACTION_WS_METHODS.changePeerOrigin,
    ),
    forgetEnvironmentLink: createJ5ActionCommand(
      runtime,
      "j5:forget-environment-link",
      J5_CLIENT_ACTION_WS_METHODS.forgetEnvironmentLink,
    ),
  };
}

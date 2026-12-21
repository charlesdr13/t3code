import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts";
import {
  J5ActionError,
  J5_CLIENT_ACTION_WS_METHODS,
  type AddPeerRequest,
  type AllowPersonaOnceRequest,
  type SavePersonaDraftRequest,
  type AnswerHumanExchangeRequest,
  type ChangePeerOriginRequest,
  type CrewArchiveRequest,
  type CrewProposalPreviewRequest,
  type CrewProposalResolveRequest,
  type CrewRuntimeRequestRespondRequest,
  type CrewStopRequest,
  type CrewWorktreeCleanupAnswerRequest,
  type DeclinePersonaRequest,
  type ForgetEnvironmentLinkRequest,
  type IssuePeerCredentialRequest,
  type PeerProbeRequest,
  type PersonaBlockRequest,
  type RemovePeerRequest,
} from "@t3tools/contracts/j5";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { failAsJ5ActionError } from "../rpcActionError.ts";
import { connectionPersonId } from "../sharing/connectionPerson.ts";
import {
  projectReach,
  requireOwner,
  requireReaches,
  requireWrites,
} from "../sharing/connectionWriter.ts";
import { PersonAccess, type SessionIdentity, reachPersonId } from "../sharing/PersonAccess.ts";
import { SharedConversation } from "../sharing/SharedConversation.ts";
import { SharedThreads } from "../sharing/SharedThreads.ts";
import { PLAYBOOK_PERSONA_EXCHANGE_PREFIX } from "@t3tools/contracts/j5";
import { ClientActionsService } from "./ClientActionsService.ts";
import { crewCaptainThread } from "./crewCaptainThread.ts";
import { EnvironmentLinkService } from "./EnvironmentLinkService.ts";
import { threadIdForParticipant } from "./HomeRegistrar.ts";
import { PeerAdminService, peerAdminRefusal } from "./PeerAdminService.ts";

const METHODS = J5_CLIENT_ACTION_WS_METHODS;

/**
 * Each method's scope, spread into upstream's table through `wsRpcScopes.ts`. Acting for the
 * person needs operate scope; the preview only reads; a peer is one more authorized session, so
 * peering carries the `access:write` scope Settings → Connections does.
 */
export const CLIENT_ACTION_RPC_SCOPES = {
  [METHODS.previewCrewProposal]: AuthOrchestrationReadScope,
  [METHODS.resolveCrewProposal]: AuthOrchestrationOperateScope,
  [METHODS.stopCrew]: AuthOrchestrationOperateScope,
  [METHODS.archiveCrew]: AuthSettingsWriteScope,
  [METHODS.respondCrewRuntimeRequest]: AuthOrchestrationOperateScope,
  [METHODS.answerHumanExchange]: AuthOrchestrationOperateScope,
  [METHODS.allowPersonaOnce]: AuthOrchestrationOperateScope,
  [METHODS.declinePersona]: AuthOrchestrationOperateScope,
  [METHODS.allowPersonaBlock]: AuthOrchestrationOperateScope,
  [METHODS.savePersonaDraft]: AuthSettingsWriteScope,
  [METHODS.answerCrewWorktreeCleanup]: AuthSettingsWriteScope,
  [METHODS.issuePeerCredential]: AuthAccessWriteScope,
  [METHODS.addPeer]: AuthAccessWriteScope,
  [METHODS.removePeer]: AuthAccessWriteScope,
  [METHODS.changePeerOrigin]: AuthAccessWriteScope,
  [METHODS.listPeerAddresses]: AuthAccessWriteScope,
  [METHODS.probePeer]: AuthAccessWriteScope,
  [METHODS.forgetEnvironmentLink]: AuthAccessWriteScope,
} as const;

const ESCALATION_ANSWER_REFUSALS = [
  // requireWrites' refusal.
  "J5ActionError",
  "AgentPersonaEscalationError",
  "A2AExchangeNotOpenError",
  "A2AExchangeAlreadyAnsweredError",
  "A2AAskAnsweredError",
  "A2AAskNotYoursError",
];

const ARCHIVE_PARTIAL =
  "Archiving the crew stopped partway; the seats already retired stay retired. Try again.";

const proposalFailure = failAsJ5ActionError({
  refusals: [
    "CrewProposalNotFoundError",
    "CrewProposalNotOpenError",
    "CrewProposalRequestError",
    "CrewLaunchSeatUnavailableError",
    "CrewLaunchModelNotEligibleError",
    "CrewLaunchCapError",
    "CrewLaunchSeatConflictError",
  ],
  failed: "Crew proposal operation failed.",
});

const peerFailure = (operation: string) => (error: Parameters<typeof peerAdminRefusal>[0]) => {
  const refusal = peerAdminRefusal(error);
  const failure = Effect.fail(new J5ActionError({ code: refusal.code, message: refusal.message }));
  return refusal.internal
    ? Effect.logError(`J5 A2A peer ${operation} failed`, { cause: error }).pipe(
        Effect.andThen(failure),
      )
    : failure;
};

/** Handlers for `J5ClientActionRpcGroup`: each calls one service method and maps its failure. */
export const makeClientActionRpcHandlers = Effect.fn("j5.makeClientActionRpcHandlers")(function* (
  session: SessionIdentity,
) {
  const actions = yield* ClientActionsService;
  const peers = yield* PeerAdminService;
  const links = yield* EnvironmentLinkService;
  const people = yield* PersonAccess;
  const shared = yield* SharedThreads;
  const conversation = yield* SharedConversation;
  const sql = yield* SqlClient.SqlClient;
  // An answer is the connection's own person's, whatever the client sends.
  const personOf = connectionPersonId(session).pipe(Effect.provideService(PersonAccess, people));
  /**
   * A Crew's roster, its further seats and its stopping belong to everyone who can write to its
   * Captain's thread (Crews AC23); a seat's approval, to everyone who can write to the seat's.
   * A request naming nothing that exists goes on, and the action refuses it as not found.
   */
  const services = <A, E>(effect: Effect.Effect<A, E, PersonAccess | SharedThreads>) =>
    effect.pipe(
      Effect.provideService(PersonAccess, people),
      Effect.provideService(SharedThreads, shared),
    );
  const forCaptainOf = (target: Parameters<typeof crewCaptainThread>[1]) =>
    services(requireWrites(session, crewCaptainThread(sql, target)));
  // A Viewer reads a roster's prompt and how it was answered, with nothing to press (AC11).
  const readsCaptainOf = (target: Parameters<typeof crewCaptainThread>[1]) =>
    services(requireReaches(session, crewCaptainThread(sql, target)));
  // Whoever could pick a persona in the asking agent's thread may let its pick past once.
  const writesAskingThread = (exchangeId: string) =>
    services(
      requireWrites(
        session,
        Effect.suspend(
          () => sql<{ readonly sender_id: string }>`
            SELECT sender_id FROM j5_a2a_exchange WHERE exchange_id = ${exchangeId} LIMIT 1
          `,
        ).pipe(
          Effect.map((rows) =>
            rows[0] === undefined ? null : threadIdForParticipant(rows[0].sender_id),
          ),
        ),
      ),
    );
  return {
    [METHODS.previewCrewProposal]: (input: CrewProposalPreviewRequest) =>
      (input.destinations !== undefined || input.seats?.some((seat) => seat.host !== undefined)
        ? forCaptainOf
        : readsCaptainOf)({ kind: "proposal", proposalId: input.proposalId }).pipe(
        Effect.andThen(actions.previewCrewProposal(input).pipe(Effect.catch(proposalFailure))),
      ),
    [METHODS.resolveCrewProposal]: (input: CrewProposalResolveRequest) =>
      forCaptainOf({ kind: "proposal", proposalId: input.proposalId }).pipe(
        Effect.andThen(people.sessionReach(session).pipe(Effect.orElseSucceed(() => null))),
        // In a shared conversation the Captain is told who decided (Shared conversations AC10).
        Effect.flatMap((reach) =>
          conversation.rosterDecider(
            reach === null ? null : reachPersonId(reach),
            input.proposalId,
          ),
        ),
        Effect.flatMap((decidedBy) =>
          actions.resolveCrewProposal(input, decidedBy).pipe(Effect.catch(proposalFailure)),
        ),
      ),
    [METHODS.stopCrew]: (input: CrewStopRequest) =>
      forCaptainOf({ kind: "crew", crewInstanceId: input.crewInstanceId }).pipe(
        Effect.andThen(actions.stopCrew(input)),
        Effect.catch(
          failAsJ5ActionError({
            refusals: ["J5ActionError", "CrewStopNotFoundError", "CrewStopRequestError"],
            failed: "Stopping the crew failed.",
          }),
        ),
      ),
    [METHODS.archiveCrew]: (input: CrewArchiveRequest) =>
      services(requireOwner(session)).pipe(
        Effect.andThen(actions.archiveCrew(input)),
        Effect.catch((error) =>
          error._tag === "ArchiveCrewPartialFailureError"
            ? // A failure, but one the client shows in the server's words: what stays retired.
              Effect.logError(ARCHIVE_PARTIAL, { cause: error }).pipe(
                Effect.andThen(
                  Effect.fail(new J5ActionError({ code: error._tag, message: ARCHIVE_PARTIAL })),
                ),
              )
            : failAsJ5ActionError({ failed: "Archiving the crew failed." })(error),
        ),
      ),
    [METHODS.respondCrewRuntimeRequest]: (input: CrewRuntimeRequestRespondRequest) =>
      // A seat's own prompt is answered by whoever writes to the seat's thread, which includes
      // everyone who writes to its Captain's.
      services(requireWrites(session, Effect.succeed(input.threadId))).pipe(
        Effect.andThen(people.sessionReach(session).pipe(Effect.orElseSucceed(() => null))),
        Effect.flatMap((reach) => {
          const personId = reach === null ? null : reachPersonId(reach);
          return actions.respondCrewRuntimeRequest(
            input,
            personId === null ? undefined : (answer) => conversation.claimAnswer(personId, answer),
          );
        }),
        Effect.catch(
          failAsJ5ActionError({
            refusals: [
              "J5ActionError",
              "CrewRuntimeRequestNotFoundError",
              "CrewRuntimeRequestConflictError",
            ],
            failed: "Answering the request failed.",
          }),
        ),
      ),
    [METHODS.answerHumanExchange]: (input: AnswerHumanExchangeRequest) =>
      (input.exchangeId.startsWith(PLAYBOOK_PERSONA_EXCHANGE_PREFIX)
        ? services(requireOwner(session, "answers the playbook's persona picks")).pipe(
            Effect.andThen(personOf),
          )
        : personOf
      ).pipe(
        Effect.flatMap((personId) =>
          actions
            .answerHumanExchange({ ...input, personId }, (reply) =>
              conversation.recordReply(personId, reply),
            )
            .pipe(
              Effect.catch(
                failAsJ5ActionError({
                  failed: "Human inbox operation failed.",
                }),
              ),
            ),
        ),
      ),
    // Anyone may still reply in text, which allows nothing.
    [METHODS.allowPersonaOnce]: (input: AllowPersonaOnceRequest) =>
      writesAskingThread(input.exchangeId).pipe(
        Effect.andThen(personOf),
        Effect.flatMap((personId) =>
          actions.allowPersonaOnce({ ...input, personId }, (reply) =>
            conversation.recordReply(personId, reply),
          ),
        ),
        Effect.catch(
          failAsJ5ActionError({
            refusals: ESCALATION_ANSWER_REFUSALS,
            failed: "Allowing the persona once failed.",
          }),
        ),
      ),
    // The same people, on the same ask: it answers with a fixed reply and grants nothing.
    [METHODS.declinePersona]: (input: DeclinePersonaRequest) =>
      writesAskingThread(input.exchangeId).pipe(
        Effect.andThen(personOf),
        Effect.flatMap((personId) =>
          actions.declinePersona({ ...input, personId }, (reply) =>
            conversation.recordReply(personId, reply),
          ),
        ),
        Effect.catch(
          failAsJ5ActionError({
            refusals: ESCALATION_ANSWER_REFUSALS,
            failed: "Not allowing the persona failed.",
          }),
        ),
      ),
    // The ask is on another machine, so it is the launch's own project here that is checked.
    [METHODS.allowPersonaBlock]: Effect.fn("j5.a2a.clientActionRpc.allowPersonaBlock")(
      function* (input: PersonaBlockRequest) {
        const { projectId } = yield* actions.personaBlock(input.escalationId);
        if ((yield* services(projectReach(session, projectId))) !== "write")
          return yield* new J5ActionError({
            code: "NotShared",
            message: "You cannot write to this project, so this is not yours to allow.",
          });
        const escalation = yield* actions.allowPersonaBlock({
          escalationId: input.escalationId,
          grantedBy: yield* personOf,
        });
        return { escalation, mayAllow: true };
      },
      Effect.catch(
        failAsJ5ActionError({
          refusals: ESCALATION_ANSWER_REFUSALS,
          failed: "Allowing the persona once failed.",
        }),
      ),
    ),
    // The persona library is the Owner's to change; anyone may still reply in text.
    [METHODS.savePersonaDraft]: (input: SavePersonaDraftRequest) =>
      services(requireOwner(session, "saves a persona")).pipe(
        Effect.andThen(personOf),
        Effect.flatMap((personId) =>
          actions.savePersonaDraft({ ...input, personId }, (reply) =>
            conversation.recordReply(personId, reply),
          ),
        ),
        Effect.catch(
          failAsJ5ActionError({
            refusals: [
              // requireOwner's refusal.
              "J5ActionError",
              "AgentPersonaDraftError",
              "A2AExchangeNotOpenError",
              "A2AExchangeAlreadyAnsweredError",
              "A2AAskAnsweredError",
              "A2AAskNotYoursError",
            ],
            failed: "Saving the persona failed.",
          }),
        ),
      ),
    // Removing worktrees is the Owner's call, like archiving the Crew that left them.
    [METHODS.answerCrewWorktreeCleanup]: (input: CrewWorktreeCleanupAnswerRequest) =>
      services(requireOwner(session)).pipe(
        Effect.andThen(actions.answerCrewWorktreeCleanup(input)),
        Effect.catch(
          failAsJ5ActionError({
            refusals: [
              "J5ActionError",
              "CrewWorktreeCleanupNotFoundError",
              "CrewWorktreeCleanupAnsweredError",
              "CrewWorktreeCleanupPathError",
            ],
            failed: "Answering the worktree cleanup failed.",
          }),
        ),
      ),
    [METHODS.issuePeerCredential]: (input: IssuePeerCredentialRequest) =>
      peers.issueCredential(input).pipe(Effect.catch(peerFailure("credential issuance"))),
    [METHODS.addPeer]: (input: AddPeerRequest) =>
      peers.add(input).pipe(Effect.catch(peerFailure("add"))),
    [METHODS.removePeer]: (input: RemovePeerRequest) =>
      peers.remove(input).pipe(Effect.catch(peerFailure("remove"))),
    [METHODS.changePeerOrigin]: (input: ChangePeerOriginRequest) =>
      peers.changeOrigin(input).pipe(Effect.catch(peerFailure("address change"))),
    [METHODS.listPeerAddresses]: () => peers.addresses,
    [METHODS.probePeer]: (input: PeerProbeRequest) => peers.probe(input),
    [METHODS.forgetEnvironmentLink]: (input: ForgetEnvironmentLinkRequest) =>
      links
        .forget(input)
        .pipe(
          Effect.mapError(
            (error) => new J5ActionError({ code: error.reason, message: error.message }),
          ),
        ),
  };
});

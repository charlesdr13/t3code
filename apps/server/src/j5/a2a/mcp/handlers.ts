import * as Clock from "effect/Clock";
import * as Layer from "effect/Layer";
import * as SpawnAgentService from "../SpawnAgentService.ts";
import {
  J5PeerToolError,
  J5PersonaBlockedError,
  preflightSpawnCaller,
  resolveCallerMembership,
  stateError,
} from "../AgentCaller.ts";
import {
  type AgentPersonaId,
  type ChatAttachment,
  EnvironmentId,
  ProjectId,
} from "@t3tools/contracts";
import { serveHolder } from "../../playbooks/holderHost.ts";
import { playbookHandlers } from "../../playbooks/mcp.ts";
import { crewSeatHandler } from "./crewSeatHandler.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  McpInvocationContext,
  type McpInvocationScope,
  type McpThreadInvocationScope,
  requireThreadScope,
  threadLinkFor,
} from "../../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../../mcp/McpToolAccess.ts";

import {
  assertTargetWithinLimits,
  type CallerLimits,
  loadCaller,
} from "../../../mcp/threadAccess.ts";

import { OrchestratorV2 } from "../../../orchestration-v2/Orchestrator.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";

import { ProjectService } from "../../../project/ProjectService.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import {
  definitionDigest,
  definitionYaml,
  makeAgentPersonaLibrary,
} from "../../agents/agentPersonaLibrary.ts";
import { buildAgentPersonaCatalog } from "../../agents/agentPersonaRouting.ts";

import { AgentCrewInstanceService } from "../AgentCrewInstanceService.ts";
import type { ArchiveAgentConsequenceFacts } from "../ArchiveAgentService.ts";
import {
  ArchiveCrewConfirmationRequiredError,
  ArchiveCrewConfirmationStaleError,
  ArchiveCrewPartialFailureError,
  ArchiveCrewService,
  type ArchiveCrewConsequenceFacts,
} from "../ArchiveCrewService.ts";
import {
  CrewProposalService,
  type CrewProposalError,
  type CrewProposalOutcome,
} from "../CrewProposalService.ts";
import { CrewStopService } from "../CrewStopService.ts";
import { A2ADeliveryWorker } from "../DeliveryWorker.ts";
import { A2AHomeRegistrar, participantIdForThread } from "../HomeRegistrar.ts";
import { A2ALedger } from "../LedgerService.ts";
import { PeerDirectory } from "../PeerDirectory.ts";
import { PeerRegistryService } from "../PeerRegistryService.ts";
import { ParticipantPlacementService } from "../PlacementService.ts";
import { withDeliveryNotice } from "../receiverBacklog.ts";
import { A2ASendService } from "../SendService.ts";
import { sendClaimingAttachments } from "./attachments.ts";
import {
  outsideAgentCaller,
  sendAsOutsideAgent,
  spawnAndBrief,
  actsAsThreadCaller,
  j5Writes,
} from "./outsideAgent.ts";

import { spawnWorkspaceFromInput } from "../spawnWorkspace.ts";

import { crewSeatRequestKey, lifecycleCommandId, stablePart } from "../spawnIds.ts";
import {
  CommCommandId,
  isHumanParticipantId,
  LedgerProjectId,
  type ParticipantDirectoryRow,
} from "../contracts.ts";
import { AgentPersonaEscalations } from "../../agents/agentPersonaEscalation.ts";
import {
  AgentPersonaDrafts,
  type AgentPersonaDraftRequest,
  personaDraftNext,
} from "../../agents/agentPersonaDrafts.ts";
import type { ParticipantProvenanceView } from "../placementContracts.ts";
import {
  J5_LIST_PARTICIPANTS_DEFAULT_LIMIT,
  J5Toolkit,
  type J5ArchiveCrewFailure,
  type J5McpFailure,
  type J5PersonaInput,
  type J5ProposeCrewInput,
  type J5ProposePersonaInput,
} from "./tools.ts";

const isJ5PersonaBlockedError = Schema.is(J5PersonaBlockedError);
const isJ5PeerToolError = Schema.is(J5PeerToolError);
const isArchiveCrewConfirmationRequiredError = Schema.is(ArchiveCrewConfirmationRequiredError);
const isArchiveCrewConfirmationStaleError = Schema.is(ArchiveCrewConfirmationStaleError);
const isArchiveCrewPartialFailureError = Schema.is(ArchiveCrewPartialFailureError);

const failure = (error: unknown): J5McpFailure => ({
  code:
    isJ5PersonaBlockedError(error) || isJ5PeerToolError(error)
      ? error.code
      : typeof error === "object" && error !== null && "_tag" in error
        ? String(error._tag)
        : "J5A2AError",
  message: error instanceof Error ? error.message : String(error),
});

const projectArchiveFacts = (facts: ArchiveAgentConsequenceFacts) => ({
  open_exchanges: facts.openExchanges.map((exchange) => ({
    exchange_id: exchange.exchangeId,
    direction: exchange.direction,
    reply_obligation: exchange.replyObligation,
    counterparty_id: exchange.counterpartyId,
    intent: exchange.intent,
    urgency: exchange.urgency,
    opened_at: exchange.openedAt,
  })),
  running_turn:
    facts.runningTurn === null
      ? null
      : { run_id: facts.runningTurn.runId, status: facts.runningTurn.status },
});

const projectCrewArchiveFacts = (facts: ArchiveCrewConsequenceFacts) => ({
  members: facts.members.map((member) => ({
    seat: member.seatName,
    participant_id: member.participantId,
    already_archived: member.alreadyArchived,
    ...projectArchiveFacts(member.facts),
  })),
});

const archiveCrewFailure = (error: unknown): J5ArchiveCrewFailure => {
  const base = failure(error);
  if (isArchiveCrewConfirmationRequiredError(error) || isArchiveCrewConfirmationStaleError(error)) {
    return {
      ...base,
      ...projectCrewArchiveFacts(error.facts),
      confirmation_token: error.confirmationToken,
    };
  }
  if (isArchiveCrewPartialFailureError(error)) {
    return {
      ...base,
      archived_seats: [...error.archivedSeats],
      failed_seat: error.failedSeat,
    };
  }
  return base;
};

const projectProvenance = (provenance: ParticipantProvenanceView) => {
  switch (provenance.kind) {
    case "spawned-by":
      return {
        kind: provenance.kind,
        spawned_by_participant_id: provenance.spawnedByParticipantId,
        source: provenance.source,
      } as const;
    case "forked-from":
      return {
        kind: provenance.kind,
        source_participant_id: provenance.sourceParticipantId,
        source: provenance.source,
      } as const;
    default:
      return provenance;
  }
};

/**
 * The ledger command id for a send or a clear. `toolName` is the id's own segment, not the tool's
 * registered name: it keeps the value these ids were written with before the tools gained their
 * `j5_` prefix, so a retry with the same client_request_id still finds its first command.
 */
const commandIdForRequest = (input: {
  readonly toolName: "send_message" | "clear_own_ask";
  readonly providerSessionId: string;
  readonly requestKey: string;
}) => {
  return CommCommandId.make(
    `command:j5:a2a:mcp:${stablePart(input.providerSessionId)}:${stablePart(input.toolName)}:${stablePart(input.requestKey)}`,
  );
};

/**
 * The calling thread's scope, for a handler that has already ruled out an outside agent or is
 * declared `actsAsCaller`. Tools an outside agent is refused use `actsAsThreadCaller`, which names
 * its legal move.
 */
const callerScope = McpInvocationContext.pipe(
  Effect.flatMap((scope) => requireThreadScope(scope, "This tool")),
);

/** Crew requests come from a Peer Agent with a home that is not itself a crew member (R20). */
const preflightCrewCaptain = Effect.fn("j5.a2a.mcp.preflightCrewCaptain")(function* (
  scope: McpThreadInvocationScope,
  command: "j5_propose_crew" | "j5_request_crew_member",
) {
  const caller = yield* preflightSpawnCaller(scope);
  const membership = yield* (yield* AgentCrewInstanceService)
    .findMembership(caller.participantId)
    .pipe(
      Effect.mapError((error) =>
        stateError(
          `Crew membership for ${caller.participantId} cannot be read: ${error.message}.`,
          `Retry ${command} once crew records are readable.`,
        ),
      ),
    );
  if (membership !== null) {
    return yield* stateError(
      `Caller ${caller.participantId} is seat ${membership.seatName} of crew ${membership.crewInstanceId}; crew members cannot request crews or seats.`,
      "Send your Captain an ask describing the extra hands you need.",
    );
  }
  const parent = yield* (yield* ThreadManagementService)
    .getThreadRecords(scope.thread.threadId, [])
    .pipe(
      Effect.mapError((error) =>
        stateError(
          `Caller thread ${scope.thread.threadId} cannot be read for ${command}: ${error.message}.`,
          `Read the caller thread state and retry ${command} after it is available.`,
        ),
      ),
    );
  return {
    projectId: caller.projectId,
    projectTitle: caller.project.name,
    participantId: caller.participantId,
    thread: parent.thread,
  };
});

const crewProposalNextStep = (error: CrewProposalError) =>
  error._tag === "CrewProposalRequestError"
    ? error.nextStep
    : error._tag === "CrewLaunchSeatUnavailableError"
      ? (error.nextStep ??
        "Or choose a different persona from j5_persona list that fits the work, then retry.")
      : error._tag === "CrewLaunchModelNotEligibleError"
        ? "Give that custom member one of the eligible models or levels above, or leave its model unset to use yours if yours is eligible, then retry."
        : error._tag === "CrewLaunchCapError"
          ? "The crew is full. Work with the seats it has, or propose a new crew for the extra work."
          : error._tag === "CrewLaunchSeatConflictError"
            ? "Choose a seat name the crew does not already use, then retry."
            : "Retry with the same client_request_id; recovery is forward-only.";

/** A refused persona seat keeps its code, as on every other persona launch path. */
const crewProposalRefusal = (error: CrewProposalError) =>
  (error._tag === "CrewLaunchSeatUnavailableError" ||
    error._tag === "CrewLaunchModelNotEligibleError") &&
  error.blockCode !== undefined
    ? new J5PersonaBlockedError({
        code: error.blockCode,
        state: error.message,
        nextCommand: crewProposalNextStep(error),
      })
    : stateError(
        error._tag === "CrewProposalRequestError" ? error.detail : error.message,
        crewProposalNextStep(error),
      );

const projectCrewProposal = (outcome: CrewProposalOutcome, scope: McpInvocationScope) => ({
  proposal_id: outcome.proposal.id,
  status: outcome.proposal.status,
  approval_mode: outcome.proposal.approvalMode ?? "human",
  crew_instance_id: outcome.instance?.id ?? null,
  members: (outcome.instance?.members ?? []).map((member) => ({
    seat: member.seatName,
    persona_id: member.agentId,
    participant_id: member.participantId,
    thread_id: member.threadId,
    link: threadLinkFor(
      { environmentId: member.host?.environmentId ?? scope.environmentId, client: scope.client },
      member.threadId,
    ),
  })),
});

const crewSeatTargetProblem = (
  seat: J5ProposeCrewInput["seats"][number],
  environmentId: string,
) => {
  const elsewhere = seat.environment_id !== undefined && seat.environment_id !== environmentId;
  if (elsewhere !== (seat.project_id !== undefined))
    return stateError(
      elsewhere
        ? "A seat on another machine joins a project there, so name it with project_id."
        : seat.environment_id === undefined
          ? "project_id names a project on another machine, and environment_id names none."
          : "project_id names a project on another machine, and environment_id names this one.",
      elsewhere
        ? "Call t3_project_list with that environmentId and retry with one of its project ids as project_id."
        : "Retry without project_id to seat the member here, or with the environment_id it belongs to.",
    );
  return undefined;
};

/** One j5_propose_crew seat as the proposal service takes it; unset fields stay unset. */
export const crewSeatFromInput = (seat: J5ProposeCrewInput["seats"][number]) => ({
  seat: seat.seat,
  agentId: seat.persona ?? null,
  reason: seat.reason,
  ...(seat.allow_once === undefined ? {} : { allowOnce: seat.allow_once }),
  ...(seat.instructions === undefined ? {} : { instructions: seat.instructions }),
  ...(seat.model_selection === undefined ? {} : { modelSelection: seat.model_selection }),
  ...(seat.runtime_mode === undefined ? {} : { runtimeMode: seat.runtime_mode }),
  ...(seat.reviews === undefined ? {} : { reviews: seat.reviews }),
  workspace: spawnWorkspaceFromInput(seat.workspace),
  ...(seat.environment_id !== undefined && seat.project_id !== undefined
    ? {
        host: { environmentId: seat.environment_id, projectId: ProjectId.make(seat.project_id) },
      }
    : {}),
});

const personaCatalog = (retry: string) =>
  Effect.flatMap(makeAgentPersonaLibrary, (library) =>
    library
      .catalog()
      .pipe(
        Effect.mapError((error) =>
          stateError(
            `The persona library cannot be read: ${error.message}`,
            `Ask the user to fix the persona library in Settings → Agent Setup, then retry ${retry}.`,
          ),
        ),
      ),
  );

const listPersonas = Effect.gen(function* () {
  const current = yield* personaCatalog("j5_persona list");
  const providers = yield* (yield* ProviderRegistry).getProviders;
  const disabled = new Set(current.disabledIds);
  const catalog = buildAgentPersonaCatalog(
    providers,
    current.definitions,
    yield* Clock.currentTimeMillis,
  );
  return {
    diagnostics: current.diagnostics,
    personas: catalog.personas.map((persona) => {
      const isDisabled = disabled.has(persona.personaId);
      const available = !isDisabled && persona.availability.status === "available";
      return {
        id: persona.personaId,
        display_name: persona.displayName,
        description: persona.description,
        access: persona.defaultAuthorityPolicy,
        independent_reviewer: persona.independentReviewer === true,
        availability: isDisabled
          ? ("disabled" as const)
          : available
            ? ("available" as const)
            : ("blocked" as const),
        entries: persona.modelEntries ?? [],
        selected_entry_index:
          persona.availability.status === "available" && !isDisabled
            ? (persona.availability.resolvedEntryIndex ??
              (persona.availability.resolvedRoute === "primary" ? 0 : 1))
            : null,
      };
    }),
  };
});

const readPersona = Effect.fn("j5.a2a.mcp.readPersona")(function* (personaId: AgentPersonaId) {
  const current = yield* personaCatalog("j5_persona read");
  const definition = current.definitions.find(({ id }) => id === personaId);
  if (definition === undefined)
    return yield* stateError(
      current.removedSources.some(({ id }) => id === personaId)
        ? `${personaId} is removed in this environment.`
        : `There is no persona ${personaId} here.`,
      "Check j5_persona list for the personas you can read; only an Owner restores a removed one, in Settings → Agent Setup.",
    );
  const imported = current.importedIds.includes(definition.id);
  return {
    id: definition.id,
    yaml: definitionYaml(definition),
    digest: definitionDigest(definition),
    origin: imported ? ("imported" as const) : ("folder" as const),
    folder_file: current.sourcePaths.get(definition.id) ?? null,
    overrides_folder: imported && current.sourcePaths.has(definition.id),
    disabled: current.disabledIds.includes(definition.id),
  };
});

const proposePersona = Effect.fn("j5.a2a.mcp.proposePersona")(function* (
  input: J5ProposePersonaInput,
  scope: McpThreadInvocationScope,
) {
  // A subagent has no j5_send_message, so nobody could ever be asked to save its draft.
  if (scope.thread.subagent === true)
    return yield* stateError(
      "A subagent cannot ask the person, so it cannot have a persona draft saved.",
      "Put the persona you would propose in your result for the agent that started you.",
    );
  const proposerParticipantId = yield* (yield* A2AHomeRegistrar)
    .getHomeForThread(scope.thread.threadId)
    .pipe(
      Effect.map((home) => home.participantId),
      Effect.catchTags({
        A2AHomeNotFoundError: () => Effect.succeed(participantIdForThread(scope.thread.threadId)),
      }),
    );
  const fields = {
    ...(input.display_name === undefined ? {} : { displayName: input.display_name }),
    ...(input.description === undefined ? {} : { description: input.description }),
    ...(input.instructions === undefined ? {} : { instructions: input.instructions }),
    ...(input.access === undefined ? {} : { access: input.access }),
    ...(input.models === undefined ? {} : { modelRoute: input.models }),
    ...(input.independent_reviewer === undefined
      ? {}
      : { independentReviewer: input.independent_reviewer }),
  };
  let draft: AgentPersonaDraftRequest;
  if (input.mode === "create") {
    const { displayName, description, instructions, access, modelRoute } = fields;
    if (
      displayName === undefined ||
      description === undefined ||
      instructions === undefined ||
      access === undefined ||
      modelRoute === undefined
    )
      return yield* stateError(
        "A new persona needs display_name, description, instructions, access and models.",
        "Retry j5_persona propose with mode create and every one of them.",
      );
    draft = {
      mode: "create",
      personaId: input.persona_id,
      fields: { ...fields, displayName, description, instructions, access, modelRoute },
    };
  } else {
    if (input.expected_digest === undefined)
      return yield* stateError(
        "An edit needs expected_digest, from the j5_persona read you drafted it from.",
        "Call j5_persona read, then retry j5_persona propose with its digest.",
      );
    draft = {
      mode: "edit",
      personaId: input.persona_id,
      expectedDigest: input.expected_digest,
      changes: fields,
    };
  }
  const result = yield* (yield* AgentPersonaDrafts)
    .propose({ proposerParticipantId, proposerThreadId: scope.thread.threadId, draft })
    .pipe(
      Effect.mapError((error) =>
        stateError(error.message, "Fix the draft and retry j5_persona propose."),
      ),
    );
  return {
    draft_id: result.draftId,
    summary: result.summary,
    warnings: result.warnings,
    next: personaDraftNext(result.draftId),
  };
});

const handlers = {
  ...playbookHandlers,
  // Declared `writes` so an outside agent is admitted and a read-only client is refused. A thread
  // caller gets the checks `actsAsCaller` gave it, and `writes` also requires the orchestration
  // capability, which every provider session J5 starts carries.
  j5_send_message: j5Writes((input) =>
    Effect.gen(function* () {
      const outside = yield* outsideAgentCaller;
      if (outside !== undefined) {
        return yield* sendAsOutsideAgent(outside, input, (requestKey) =>
          commandIdForRequest({
            toolName: "send_message",
            providerSessionId: outside.scope.requestNamespace,
            requestKey,
          }),
        );
      }
      const scope = yield* callerScope;
      // The send below registers a caller that has no home yet and refuses a Subagent.
      const callerParticipantId = yield* (yield* A2AHomeRegistrar)
        .getHomeForThread(scope.thread.threadId)
        .pipe(
          Effect.map((home) => home.participantId),
          Effect.catchTags({
            A2AHomeNotFoundError: () =>
              Effect.succeed(participantIdForThread(scope.thread.threadId)),
          }),
        );
      if (input.to === callerParticipantId) {
        return yield* stateError(
          `j5_send_message cannot target your own participant_id ${callerParticipantId}; self-messaging is not supported.`,
          "Call j5_list_participants to find the intended recipient, or use schedule_task if you need a future trigger for yourself.",
        );
      }
      // An ask about a refused persona launch; the Inbox shows J5's record of it apart from the text.
      let escalationId = input.escalation_id ?? undefined;
      // An ask carries at most one Owner action.
      let personaDraftId = input.persona_draft_id ?? undefined;
      if (escalationId !== undefined && personaDraftId !== undefined)
        return yield* stateError(
          "An ask carries escalation_id or persona_draft_id, not both.",
          "Send one ask per decision: retry with only one of them.",
        );
      // J5's record stays on the ask that opened the Inbox item: a follow-up to that ask already
      // has it, so the id is dropped, and any other follow-up is refused.
      if (input.regarding != null && (escalationId ?? personaDraftId) !== undefined) {
        const recordField = escalationId !== undefined ? "escalation_id" : "persona_draft_id";
        const linked =
          escalationId !== undefined
            ? yield* (yield* AgentPersonaEscalations)
                .linkedAsk(escalationId)
                .pipe(
                  Effect.mapError((error) =>
                    stateError(
                      error.message,
                      "Check the escalation_id from the refusal and retry.",
                    ),
                  ),
                )
            : personaDraftId !== undefined
              ? yield* (yield* AgentPersonaDrafts)
                  .linkedAsk(personaDraftId)
                  .pipe(
                    Effect.mapError((error) =>
                      stateError(
                        error.message,
                        "Check the draft_id from j5_persona propose and retry.",
                      ),
                    ),
                  )
              : null;
        if (linked !== input.regarding)
          return yield* stateError(
            `${recordField} opens its own Inbox item, so it can't go on a regarding follow-up to another ask.`,
            `Retry without regarding: send a new ask to the person with expect_reply=true, intent, urgency and ${recordField}.`,
          );
        escalationId = undefined;
        personaDraftId = undefined;
      }
      if (escalationId !== undefined) {
        if (input.expect_reply !== true || !isHumanParticipantId(input.to))
          return yield* stateError(
            "escalation_id goes only on an ask to a person.",
            "Retry j5_send_message to the person with expect_reply=true, intent and urgency, or, as a Crew member, tell your Captain the escalation_id in an ordinary message.",
          );
        yield* (yield* AgentPersonaEscalations)
          .authorizeAsk({ escalationId, askerParticipantId: callerParticipantId })
          .pipe(
            Effect.mapError((error) =>
              stateError(error.message, "Check the escalation_id from the refusal and retry."),
            ),
          );
      }
      if (personaDraftId !== undefined) {
        if (input.expect_reply !== true || !isHumanParticipantId(input.to))
          return yield* stateError(
            "persona_draft_id goes only on an ask to a person.",
            "Retry j5_send_message to the person with expect_reply=true, intent and urgency, or, as a Crew member, tell your Captain the draft_id in an ordinary message.",
          );
        yield* (yield* AgentPersonaDrafts)
          .authorizeAsk({ draftId: personaDraftId, askerParticipantId: callerParticipantId })
          .pipe(
            Effect.mapError((error) =>
              stateError(error.message, "Check the draft_id from j5_persona propose and retry."),
            ),
          );
      }
      const crypto = yield* SecureRandom.SecureRandom;
      const service = yield* A2ASendService;
      const worker = yield* A2ADeliveryWorker;
      // Only a steer or a restart is checked below; the default and `queue` need no mode check.
      const mode = input.mode ?? "queue";
      const attachments = input.attachments ?? [];
      // A plain message needs nothing read first. A file is claimed into the receiver's
      // thread, so its receiver must be an agent on this server. A steer or a restart acts on the
      // receiver's turn: here this server checks it, and on a peer server that server does.
      const receiver =
        mode === "queue" && attachments.length === 0
          ? undefined
          : (yield* service.listParticipants(scope.thread.threadId)).find(
              (row) => row.participantId === input.to,
            );
      const receiverThreadId =
        receiver?.participant.kind === "agent" ? receiver.participant.threadId : undefined;
      let modeLimit: CallerLimits | undefined;
      if (receiverThreadId === undefined && (mode !== "queue" || attachments.length > 0)) {
        const refusal = (what: string) =>
          stateError(
            `${what} only an agent on this server, and ${input.to} is not one.`,
            // A machine takes no message at all and a person takes only an ask, so the
            // retry is not promised to work: the listing says what the recipient accepts.
            `Call j5_list_participants to see what ${input.to} accepts; if it takes messages, retry j5_send_message without ${attachments.length > 0 ? "attachments" : "mode"}.`,
          );
        if (attachments.length > 0) return yield* refusal("attachments reach");
        // Not a participant of this server: an agent on a peer server, if it is anyone.
        const remote =
          receiver !== undefined
            ? []
            : (yield* (yield* PeerDirectory).resolveAgent(input.to)).agents.filter(
                (agent) => !agent.archived,
              );
        const peer = remote.length === 1 ? remote[0] : undefined;
        if (peer === undefined) {
          return yield* stateError(
            `mode=${mode} reaches only an agent, on this server or a peer server, and ${input.to} is not one.`,
            `Call j5_list_participants to see what ${input.to} accepts; if it takes messages, retry j5_send_message without mode.`,
          );
        }
        // An older server would queue the message and say nothing, so it is refused here.
        if (
          (yield* (yield* PeerRegistryService).capabilities(peer.environmentId)).landing !== true
        ) {
          return yield* stateError(
            `${peer.environmentLabel} runs a J5 version that cannot ${mode} a message, so mode=${mode} is refused for ${input.to}.`,
            `Retry j5_send_message without mode, or ask the user to update J5 on ${peer.environmentLabel}.`,
          );
        }
        // That server knows its agent's modes and checks this limit when the message arrives.
        modeLimit = (yield* loadCaller()).limits;
      }
      if (receiverThreadId !== undefined && mode !== "queue") {
        // Steering or restarting another agent's turn is a write to its thread, so upstream's
        // rule applies: the target must run within the caller's modes. A queued send has none.
        const target = yield* (yield* ThreadManagementService)
          .getThreadShell(receiverThreadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (target === null) {
          return yield* stateError(
            `The thread of ${input.to} cannot be read to check mode=${mode}.`,
            "Retry j5_send_message, or send without mode.",
          );
        }
        modeLimit = (yield* loadCaller()).limits;
        yield* assertTargetWithinLimits(modeLimit, target).pipe(
          Effect.mapError((error) =>
            stateError(
              `mode=${mode} is refused: ${input.to} runs with broader permissions than you do: ${error.message}`,
              "Retry j5_send_message without mode; an ordinary message needs no permission check.",
            ),
          ),
        );
      }
      const acceptedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
      const requestKey = input.client_request_id ?? (yield* crypto.uuidV4().pipe(Effect.orDie));
      const send = (claimed?: ReadonlyArray<ChatAttachment>) =>
        service.send({
          commandId: commandIdForRequest({
            toolName: "send_message",
            providerSessionId: scope.thread.providerSessionId,
            requestKey,
          }),
          senderThreadId: scope.thread.threadId,
          to: input.to,
          message: input.message,
          ...(input.expect_reply == null ? {} : { expectReply: input.expect_reply }),
          ...(input.exchange_id == null ? {} : { exchangeId: input.exchange_id }),
          ...(input.regarding == null ? {} : { regarding: input.regarding }),
          ...(input.intent == null ? {} : { intent: input.intent }),
          ...(input.urgency == null ? {} : { urgency: input.urgency }),
          ...(input.mode == null ? {} : { mode: input.mode }),
          ...(modeLimit === undefined ? {} : { modeLimit }),
          ...(claimed === undefined ? {} : { attachments: claimed }),
          acceptedAt,
        });
      const result =
        receiverThreadId === undefined || attachments.length === 0
          ? yield* send()
          : yield* sendClaimingAttachments(receiverThreadId, attachments, send);
      if (escalationId !== undefined && result.exchangeId !== null)
        yield* (yield* AgentPersonaEscalations).linkAsk({
          escalationId,
          exchangeId: result.exchangeId,
        });
      if (personaDraftId !== undefined && result.exchangeId !== null)
        yield* (yield* AgentPersonaDrafts).linkAsk({
          draftId: personaDraftId,
          exchangeId: result.exchangeId,
        });
      yield* worker.notify;
      // Only the ask's Allow once or Save persona button acts on it, so a chat "yes" must not withdraw it.
      const { ifAnsweredInThread: _hint, ...withoutHint } = result;
      const sent =
        escalationId === undefined && personaDraftId === undefined ? result : withoutHint;
      return yield* withDeliveryNotice(sent, {
        receiverId: input.to,
        callerThreadId: scope.thread.threadId,
        mode: input.mode ?? undefined,
      });
    }).pipe(Effect.mapError(failure)),
  ),
  j5_crew_seat: crewSeatHandler,
  j5_playbook_holder: j5Writes((input: Parameters<typeof serveHolder>[0]) =>
    serveHolder(input).pipe(
      Effect.mapError((error) => ({
        code: "orchestration_error",
        message: error instanceof Error ? error.message : String(error),
      })),
    ),
  ),
  j5_clear_own_ask: actsAsThreadCaller(
    "j5_clear_own_ask",
    "An outside agent cannot ask, so it has no ask to withdraw.",
    (input, scope) =>
      Effect.gen(function* () {
        const service = yield* A2ASendService;
        const acceptedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
        const cleared = yield* service.clearOwnAsk({
          commandId: commandIdForRequest({
            toolName: "clear_own_ask",
            providerSessionId: scope.thread.providerSessionId,
            requestKey: input.client_request_id,
          }),
          senderThreadId: scope.thread.threadId,
          exchangeId: input.exchange_id,
          acceptedAt,
        });
        // A withdrawal addressed to a peer is a pending delivery; wake the worker as a send does.
        const { withdrawalQueued, ...result } = cleared;
        if (withdrawalQueued) yield* (yield* A2ADeliveryWorker).notify;
        return result;
      }).pipe(Effect.mapError(failure)),
  ),
  j5_list_participants: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext;
      const outside = yield* outsideAgentCaller;
      const callerThreadId =
        outside === undefined ? (yield* callerScope).thread.threadId : undefined;
      const service = yield* A2ASendService;
      const orchestrator = yield* OrchestratorV2;
      const includeArchived = input.include_archived ?? false;
      // An outside agent has no row and no project of its own, so it names the project.
      if (callerThreadId === undefined && input.project_id === undefined) {
        return yield* stateError(
          "An outside agent has no project of its own, so j5_list_participants needs a project_id.",
          "Call t3_project_list and retry j5_list_participants with one of its project ids.",
        );
      }
      const directory =
        callerThreadId === undefined
          ? // An outside agent sends plain messages only, so nobody accepts an Exchange or an
            // urgency from it, and a person, who takes only asks, accepts nothing.
            (yield* service.listParticipantsWithoutCaller({
              includeArchived,
              ...(input.project_id === undefined
                ? {}
                : { peopleProjectId: LedgerProjectId.make(input.project_id) }),
            })).map((row) => ({ ...row, canOpenExchange: false, acceptsUrgency: false }))
          : yield* service.listParticipants(callerThreadId, includeArchived);
      // A project's title beside its id places a participant. Titles are
      // enrichment: a read that fails leaves them null rather than taking the
      // address book with it.
      const projectTitles = new Map(
        (yield* (yield* A2ALedger).listProjectLedgers().pipe(Effect.orElseSucceed(() => []))).map(
          (project) => [project.id, project.name] as const,
        ),
      );
      // Agents on peer servers are listed by naming their server. Once this server has a peer,
      // every row names the server it lives on; with none, no row does. A peer that did not
      // answer is reported, never omitted.
      const remote = yield* (yield* PeerDirectory).listAgents();
      const servers =
        remote.selfName === null
          ? {}
          : {
              servers: [
                { name: remote.selfName, local: true },
                ...[
                  ...new Set([
                    ...remote.agents.map((agent) => agent.environmentLabel),
                    ...remote.unreadPeers.map((peer) => peer.label),
                  ]),
                ]
                  .toSorted()
                  .map((name) => ({ name, local: false })),
              ],
            };
      const self =
        callerThreadId === undefined
          ? undefined
          : directory.find(
              (row) =>
                row.participant.kind === "agent" && row.participant.threadId === callerThreadId,
            );
      const people = directory.filter((row) => row.participant.kind === "human");
      // People belong to no project, so their rows carry the project being listed.
      const personRowsIn = (listed: ParticipantDirectoryRow["projectId"] | undefined) =>
        people.map((row) => ({
          project_id: listed ?? row.projectId,
          project_title: projectTitles.get(listed ?? row.projectId) ?? null,
          participant_id: row.participantId,
          participant: { kind: "human" as const, id: row.participantId },
          self: false,
          archived: row.archived,
          can_receive_message: row.canReceiveMessage,
          can_open_exchange: row.canOpenExchange,
          accepts_urgency: row.acceptsUrgency,
          thread_id: null,
          link: null,
          provenance: projectProvenance({ kind: "not-applicable" } as const),
          placement_parent_id: null,
          display_name: row.displayName ?? null,
          ...(remote.selfName === null ? {} : { server: { name: remote.selfName, local: true } }),
        }));
      const nameContains = input.name_contains?.toLocaleLowerCase();
      const named = (displayName: string | null) =>
        nameContains === undefined ||
        (displayName !== null && displayName.toLocaleLowerCase().includes(nameContains));
      const page = <Row>(rows: ReadonlyArray<Row>) => {
        const cursor = input.cursor ?? 0;
        const participants = rows.slice(
          cursor,
          cursor + (input.limit ?? J5_LIST_PARTICIPANTS_DEFAULT_LIMIT),
        );
        return {
          unread_peer_count: remote.unreadPeers.length,
          participants,
          next_cursor:
            cursor + participants.length < rows.length ? cursor + participants.length : null,
          total: rows.length,
          ...servers,
        };
      };

      // A name selects a peer server whenever one carries it, even this server's own name:
      // peers name themselves, and this server's agents are the listing with no name at all.
      const namesPeer =
        input.server !== undefined &&
        servers.servers?.some((server) => !server.local && server.name === input.server) === true;
      if (input.server !== undefined && !namesPeer && input.server !== remote.selfName) {
        return yield* stateError(
          `This server has no peer server named ${input.server}.`,
          "Call j5_list_participants without server and choose a name from the result's servers.",
        );
      }
      if (namesPeer) {
        if (input.settled !== undefined) {
          return yield* stateError(
            "Whether an agent is settled is known for this server's agents only.",
            "Retry j5_list_participants without settled, or without server.",
          );
        }
        const remoteRows = remote.agents
          .filter((agent) => agent.environmentLabel === input.server)
          .filter((agent) => input.project_id === undefined || agent.projectId === input.project_id)
          .filter((agent) => includeArchived || !agent.archived)
          .filter((agent) => named(agent.displayName))
          .map((agent) => ({
            project_id: agent.projectId,
            project_title: agent.projectTitle,
            participant_id: agent.participantId,
            participant: {
              kind: "agent" as const,
              id: agent.participantId,
              thread_id: agent.threadId,
            },
            self: false,
            archived: agent.archived,
            // An outside agent reaches this server's agents only.
            can_receive_message:
              callerThreadId !== undefined && !agent.archived && agent.canReceiveMessage,
            can_open_exchange:
              callerThreadId !== undefined && !agent.archived && agent.canReceiveMessage,
            accepts_urgency: false,
            thread_id: agent.threadId,
            // The thread lives on that server, so its link names that server's environment.
            link: threadLinkFor(
              { environmentId: EnvironmentId.make(agent.environmentId), client: scope.client },
              agent.threadId,
            ),
            provenance: projectProvenance({ kind: "unrecorded" } as const),
            placement_parent_id: null,
            display_name: agent.displayName,
            server: {
              name: agent.environmentLabel,
              local: false,
              // Only a server that polls this one has its availability measured.
              ...(agent.available === null ? {} : { available: agent.available }),
              ...(agent.available === null || agent.lastAvailableAt === null
                ? {}
                : { last_available_at: agent.lastAvailableAt }),
            },
          }));
        return page([...personRowsIn(self?.projectId), ...remoteRows]);
      }

      // A caller's project is its own row's. Every thread joins its project's ledger when it is
      // created, so only a caller the ledger has not seen yet lists no project at all.
      const projectId = input.project_id ?? self?.projectId;
      if (input.project_id !== undefined) {
        const project = yield* (yield* ProjectService)
          .getById(ProjectId.make(input.project_id))
          .pipe(
            Effect.mapError((error) =>
              stateError(
                `Project ${input.project_id} cannot be read now: ${error.message}.`,
                "Retry j5_list_participants.",
              ),
            ),
          );
        if (Option.isNone(project)) {
          return yield* stateError(
            `This server has no project ${input.project_id}.`,
            "Call t3_project_list and retry j5_list_participants with one of its project ids.",
          );
        }
      }
      const snapshot = yield* Effect.option(
        orchestrator.getShellSnapshot({
          threadIds: directory.flatMap((row) =>
            row.participant.kind === "agent" && row.projectId === projectId
              ? [row.participant.threadId]
              : [],
          ),
        }),
      );
      const threads = new Map(
        Option.match(snapshot, {
          onNone: () => [],
          onSome: ({ archivedThreads, threads }) =>
            [...threads, ...archivedThreads].map((thread) => [thread.id, thread] as const),
        }),
      );
      const placements = yield* ParticipantPlacementService;
      const placementByParticipant = new Map(
        (projectId === undefined
          ? []
          : // A project nobody has worked in yet has no ledger, so nothing is placed in it.
            yield* placements
              .listParticipants(projectId)
              .pipe(Effect.catchTags({ PlacementProjectNotFoundError: () => Effect.succeed([]) }))
        ).map((row) => [row.participantId, row] as const),
      );
      const localRows = directory
        .filter((row) => row.participant.kind !== "human" && row.projectId === projectId)
        .map((row) => {
          const placement = placementByParticipant.get(row.participantId);
          const thread =
            row.participant.kind === "agent" ? threads.get(row.participant.threadId) : undefined;
          const isSelf = row === self;
          return {
            thread,
            row: {
              project_id: row.projectId,
              project_title: projectTitles.get(row.projectId) ?? null,
              participant_id: row.participantId,
              participant:
                row.participant.kind === "agent"
                  ? {
                      kind: row.participant.kind,
                      id: row.participant.id,
                      thread_id: row.participant.threadId,
                    }
                  : row.participant,
              self: isSelf,
              archived: row.archived,
              can_receive_message: !isSelf && row.canReceiveMessage,
              can_open_exchange: !isSelf && row.canOpenExchange,
              accepts_urgency: row.acceptsUrgency,
              thread_id: row.participant.kind === "agent" ? row.participant.threadId : null,
              link:
                row.participant.kind === "agent"
                  ? threadLinkFor(scope, row.participant.threadId)
                  : null,
              provenance: projectProvenance(
                placement?.provenance ??
                  (row.participant.kind !== "agent"
                    ? ({ kind: "not-applicable" } as const)
                    : ({ kind: "unrecorded" } as const)),
              ),
              placement_parent_id: placement?.placementParentId ?? null,
              display_name:
                row.participant.kind === "agent"
                  ? (thread?.title ?? null)
                  : row.participant.kind === "machine"
                    ? row.participant.name
                    : (row.displayName ?? null),
              ...(remote.selfName === null
                ? {}
                : { server: { name: remote.selfName, local: true } }),
            },
          };
        })
        // Your own row is kept whatever the filters say, so a listing always shows who is asking.
        .filter(
          ({ row, thread }) =>
            row.self ||
            (named(row.display_name) &&
              (input.settled === undefined ||
                row.participant.kind !== "agent" ||
                (thread?.settledOverride === "settled") === input.settled)),
        )
        // Yourself first, then newest first as upstream lists threads; machines have no thread.
        .toSorted(
          (left, right) =>
            Number(right.row.self) - Number(left.row.self) ||
            (right.thread === undefined ? 0 : DateTime.toEpochMillis(right.thread.updatedAt)) -
              (left.thread === undefined ? 0 : DateTime.toEpochMillis(left.thread.updatedAt)) ||
            right.row.participant_id.localeCompare(left.row.participant_id),
        )
        .map(({ row }) => row);
      const [first, ...rest] = localRows;
      return page(
        first?.self === true
          ? [first, ...personRowsIn(projectId), ...rest]
          : [...personRowsIn(projectId), ...localRows],
      );
    }).pipe(Effect.mapError(failure)),
  ),
  // Declared `writes`, as send and stop are, so an outside agent is admitted and a read-only
  // client is refused. The spawn service holds the chosen modes to the caller's limits: a
  // thread's own modes, or the level an outside agent's sign-in was approved at.
  j5_spawn_agent: j5Writes((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext;
      return yield* (yield* SpawnAgentService.SpawnAgentService).spawn(input, scope);
    }).pipe(Effect.mapError(failure)),
  ),
  j5_propose_crew: actsAsThreadCaller(
    "j5_propose_crew",
    spawnAndBrief("propose the Crew"),
    (input, scope) =>
      Effect.gen(function* () {
        const crypto = yield* SecureRandom.SecureRandom;
        const captain = yield* preflightCrewCaptain(scope, "j5_propose_crew");
        for (const seat of input.seats) {
          const problem = crewSeatTargetProblem(seat, scope.environmentId);
          if (problem !== undefined) return yield* problem;
        }
        const requestKey = input.client_request_id ?? (yield* crypto.uuidV4().pipe(Effect.orDie));
        const outcome = yield* (yield* CrewProposalService)
          .propose({
            requestKey: `${scope.thread.providerSessionId}:${requestKey}`,
            captain,
            displayName: input.name,
            brief: input.brief,
            seats: input.seats.map(crewSeatFromInput),
          })
          .pipe(Effect.mapError(crewProposalRefusal));
        return projectCrewProposal(outcome, scope);
      }).pipe(Effect.mapError(failure)),
  ),
  j5_request_crew_member: actsAsThreadCaller(
    "j5_request_crew_member",
    spawnAndBrief("propose the Crew and ask for the seat"),
    (input, scope) =>
      Effect.gen(function* () {
        const crypto = yield* SecureRandom.SecureRandom;
        const captain = yield* preflightCrewCaptain(scope, "j5_request_crew_member");
        const problem = crewSeatTargetProblem(input, scope.environmentId);
        if (problem !== undefined) return yield* problem;
        const requestKey = input.client_request_id ?? (yield* crypto.uuidV4().pipe(Effect.orDie));
        const outcome = yield* (yield* CrewProposalService)
          .requestMember({
            requestKey: `${scope.thread.providerSessionId}:${requestKey}`,
            captain,
            crewInstanceId: input.crew_instance_id ?? null,
            seat: {
              ...crewSeatFromInput(input),
              ...(input.replaces === undefined ? {} : { replaces: input.replaces }),
            },
            brief: input.brief ?? null,
          })
          .pipe(Effect.mapError(crewProposalRefusal));
        return projectCrewProposal(outcome, scope);
      }).pipe(Effect.mapError(failure)),
  ),
  j5_persona: McpToolAccess.either(
    (input: J5PersonaInput) => input.action !== "propose",
    McpToolAccess.reads((input: J5PersonaInput) =>
      Effect.gen(function* () {
        if (input.action === "read") return yield* readPersona(input.persona_id);
        return yield* listPersonas;
      }).pipe(Effect.mapError(failure)),
    ),
    actsAsThreadCaller(
      "j5_persona propose",
      "An outside agent cannot ask the person, so it cannot have a persona draft saved; tell the person what to change in Settings → Agent Setup.",
      (input: J5PersonaInput, scope) =>
        (input.action === "propose"
          ? proposePersona(input, scope)
          : stateError("Not a draft.", "Retry j5_persona with action propose.")
        ).pipe(Effect.mapError(failure)),
    ),
  ),
  j5_stop_crew: actsAsThreadCaller(
    "j5_stop_crew",
    "Only a Crew's Captain stops it: message the Captain with j5_send_message, or stop one agent with t3_thread_interrupt and stop: true.",
    (input, scope) =>
      Effect.gen(function* () {
        const crypto = yield* SecureRandom.SecureRandom;
        const caller = yield* resolveCallerMembership(scope);
        const requestKey = input.client_request_id ?? (yield* crypto.uuidV4().pipe(Effect.orDie));
        const outcome = yield* (yield* CrewStopService)
          .stop({
            callerParticipantId: caller.participantId,
            projectId: caller.projectId,
            crewInstanceId: input.crew_instance_id,
            commandIds: (seatName) => ({
              interruptCommandId: lifecycleCommandId({
                providerSessionId: scope.thread.providerSessionId,
                requestKey: crewSeatRequestKey(requestKey, seatName),
                operation: "stop-crew-interrupt",
              }),
            }),
          })
          .pipe(
            Effect.mapError((error) =>
              stateError(
                error.message,
                error._tag === "CrewStopNotFoundError"
                  ? "Check crew_instance_id against the <j5_crew_gate> roster notice and retry."
                  : error._tag === "CrewStopRequestError"
                    ? error.nextStep
                    : "Retry j5_stop_crew with the same client_request_id; seats already interrupted stay interrupted.",
              ),
            ),
          );
        return {
          crew_instance_id: outcome.crewInstanceId,
          members: outcome.members.map((member) => ({
            seat: member.seatName,
            participant_id: member.participantId,
            result: member.result,
          })),
        };
      }).pipe(Effect.mapError(failure)),
  ),
  j5_archive_crew: actsAsThreadCaller(
    "j5_archive_crew",
    "Only a Crew's Captain archives it: message the Captain with j5_send_message and ask it to.",
    (input, scope) =>
      Effect.gen(function* () {
        const crypto = yield* SecureRandom.SecureRandom;
        const caller = yield* resolveCallerMembership(scope);
        const requestKey = input.client_request_id ?? (yield* crypto.uuidV4().pipe(Effect.orDie));
        const archivedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
        const outcome = yield* (yield* ArchiveCrewService).archive({
          providerSessionId: scope.thread.providerSessionId,
          callerParticipantId: caller.participantId,
          projectId: caller.projectId,
          crewInstanceId: input.crew_instance_id,
          clientRequestKey: requestKey,
          ...(input.confirmation_token === undefined
            ? {}
            : { confirmationToken: input.confirmation_token }),
          archivedAt,
          commandIds: (seatName) => ({
            interruptCommandId: lifecycleCommandId({
              providerSessionId: scope.thread.providerSessionId,
              requestKey: crewSeatRequestKey(requestKey, seatName),
              operation: "archive-crew-interrupt",
            }),
            archiveCommandId: lifecycleCommandId({
              providerSessionId: scope.thread.providerSessionId,
              requestKey: crewSeatRequestKey(requestKey, seatName),
              operation: "archive-crew-thread",
            }),
          }),
        });
        return {
          status: outcome.status,
          crew_instance_id: input.crew_instance_id,
          members: outcome.members.map((member) => ({
            seat: member.seatName,
            participant_id: member.participantId,
            result: member.result,
          })),
          worktrees: outcome.worktrees,
        };
      }).pipe(Effect.mapError(archiveCrewFailure)),
  ),
} satisfies McpToolAccess.Handlers<typeof J5Toolkit.tools>;

/** What `/mcp` registers: every J5 tool with its access declared. */
export const layer = McpToolAccess.toLayer(J5Toolkit, handlers);

/** The same handlers as a plain layer, for tests that call a tool without registering it. */
export const J5ToolkitHandlersLive = McpToolAccess.HandlersLayer.layer(layer).pipe(
  Layer.provideMerge(SpawnAgentService.layer),
);

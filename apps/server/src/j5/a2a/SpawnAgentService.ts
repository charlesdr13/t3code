import * as SpawnCompositionService from "./SpawnCompositionService.ts";
import {
  AgentPersonaEscalations,
  allowOnceTooOldThere,
  newEscalationId,
} from "../agents/agentPersonaEscalation.ts";
import * as AgentCrewInstanceService from "./AgentCrewInstanceService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import {
  type AgentPersonaDefinition,
  type EnvironmentId,
  isAgentPersonaReasoningOptionId,
  type ModelSelection,
  type OrchestratorMcpFailure,
  ProjectId,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import { assertNotLinked } from "../../mcp/linkOrigin.ts";
import { linkedEnvironmentsOff } from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { UnreachableCalls } from "./line/UnreachableCallsService.ts";
import { recordPeerRoute } from "./peerCounterparty.ts";
import { PeerDirectory } from "./PeerDirectory.ts";
import { PeerRegistryService } from "./PeerRegistryService.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import type { SqlError } from "effect/sql/SqlError";
import {
  requireThreadScope,
  threadLinkFor,
  type McpClientCaller,
  type McpInvocationScope,
  type McpThreadInvocationScope,
} from "../../mcp/McpInvocationContext.ts";
import { loadCaller, readCaller } from "../../mcp/threadAccess.ts";

import { resolveAttachmentReferences } from "../../mcp/toolkits/attachment/handlers.ts";
import {
  AttachmentClaimError,
  claimPendingAttachments,
  validateAttachmentLimits,
} from "../../orchestration-v2/AttachmentClaims.ts";
import {
  type DispatchModes,
  exceededDispatchModeLimit,
} from "../../orchestration-v2/DispatchModeLimit.ts";

import { J5_TOOLS_REFUSED, refusesJ5Tools } from "@t3tools/contracts/j5";
import { CrewMemberModels } from "../agents/crewMemberModels.ts";
import {
  personaBlockedThereNextStep,
  personaToSend,
  receivedPersonaDefinition,
  pickAgentPersona,
  resolveCallerAccess,
  turnPickSource,
  type AgentAccess,
  type AgentPersonaPickCaller,
  type AgentPersonaPickSourceKind,
} from "../agents/agentPersonaPick.ts";
import {
  resolveReviewAuthors,
  withReviewIndependenceNote,
  type ReviewAuthorsRequest,
} from "../agents/agentPersonaReviewIndependence.ts";

import {
  J5PeerToolError,
  J5PersonaBlockedError,
  preflightSpawnCaller,
  stateError,
} from "./AgentCaller.ts";
import { participantIdForThread } from "./HomeRegistrar.ts";
import { outsideAgentParticipantId, LedgerProjectId } from "./contracts.ts";
import {
  outsideAgentCaller,
  outsideSpawnHasNoCheckout,
  outsideSpawnNeedsProject,
} from "./mcp/outsideAgent.ts";
import type { J5SpawnAgentInput } from "./mcp/tools.ts";
import { J5SpawnAgentResult, type J5LinkedSpawnFacts } from "./mcp/spawnContracts.ts";

import * as RequestReplayService from "./RequestReplayService.ts";
import * as SpawnWorkspace from "./spawnWorkspace.ts";
import {
  spawnThreadId,
  spawnHomeCommandId,
  spawnPlacementCommandId,
  spawnTitle,
  spawnMessageId,
  spawnFirstTurnText,
  peerSpawnRequestKey,
} from "./spawnIds.ts";
import { ChatAttachmentId, type ChatAttachment, type ThreadId } from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import { planAttachmentClaim, resolveAttachmentPath } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
export class SpawnAgentService extends Context.Service<
  SpawnAgentService,
  {
    readonly spawn: (
      input: J5SpawnAgentInput,
      scope: McpInvocationScope,
    ) => ReturnType<typeof spawn>;
  }
>()("t3/j5/a2a/SpawnAgentService") {}

const selectSpawnModel = Effect.fn("j5.a2a.mcp.selectSpawnModel")(function* (
  scope: McpInvocationScope,
  input: {
    readonly provider: string;
    readonly model: string;
    readonly reasoning?: string | undefined;
  },
) {
  // The default listing is a short list; a search by the model id reaches the whole catalog.
  const capabilities = yield* (yield* OrchestratorMcpService.OrchestratorMcpService)
    .capabilities(scope, { search: input.model })
    .pipe(
      Effect.mapError((error) =>
        stateError(
          `Provider capabilities are unavailable for j5_spawn_agent: ${error.message}.`,
          "Call orchestrator_capabilities, choose an available provider, model, and reasoning option, then retry j5_spawn_agent.",
        ),
      ),
    );
  const provider = capabilities.providers.find(
    (candidate) => candidate.providerInstanceId === input.provider,
  );
  if (provider === undefined) {
    return yield* stateError(
      `Provider ${input.provider} is not present in current orchestrator capabilities.`,
      "Call orchestrator_capabilities and retry j5_spawn_agent with a listed provider.",
    );
  }
  if (provider.constraints.length > 0) {
    return yield* stateError(
      `Provider ${input.provider} is currently unavailable: ${provider.constraints.join(" ")}`,
      "Call orchestrator_capabilities and retry j5_spawn_agent with an unconstrained provider.",
    );
  }
  const model = provider.models.find((candidate) => candidate.id === input.model);
  if (model === undefined) {
    return yield* stateError(
      `Model ${input.model} is not listed for provider ${input.provider}.`,
      "Call orchestrator_capabilities, passing search to find models it leaves out, and retry j5_spawn_agent with a model id it lists for that provider.",
    );
  }
  const reasoningDescriptor = model.options?.find(
    (descriptor) =>
      isAgentPersonaReasoningOptionId(descriptor.id) &&
      descriptor.values.every((value) => typeof value === "string"),
  );
  if (reasoningDescriptor === undefined) {
    if (input.reasoning === undefined) {
      return {
        selection: {
          instanceId: provider.providerInstanceId,
          model: model.id,
        } satisfies ModelSelection,
        driver: provider.driverKind,
      };
    }
    const options = (model.options ?? []).map(
      (option) => `${option.id} (${option.values.join(", ")})`,
    );
    return yield* stateError(
      `Model ${input.model} on provider ${input.provider} has no reasoning option, so reasoning ${input.reasoning} cannot apply. ${options.length === 0 ? "It has no options." : `Its options: ${options.join("; ")}.`}`,
      "Retry j5_spawn_agent without reasoning.",
    );
  }
  if (input.reasoning === undefined) {
    return yield* stateError(
      `Model ${input.model} on provider ${input.provider} needs a reasoning level, and none was given.`,
      `Retry j5_spawn_agent with reasoning set to one of: ${reasoningDescriptor.values.join(", ")}.`,
    );
  }
  if (!reasoningDescriptor.values.includes(input.reasoning)) {
    return yield* stateError(
      `Reasoning ${input.reasoning} is not listed for model ${input.model} on provider ${input.provider}.`,
      `Call orchestrator_capabilities and retry j5_spawn_agent with one of: ${reasoningDescriptor.values.join(", ")}.`,
    );
  }
  return {
    selection: {
      instanceId: provider.providerInstanceId,
      model: model.id,
      options: [{ id: reasoningDescriptor.id, value: input.reasoning }],
    } satisfies ModelSelection,
    driver: provider.driverKind,
  };
});

/**
 * A persona spawn runs on an entry the server chooses from the persona's list, or on the one the
 * spawner pinned, and the persona's access becomes the agent's. Who picked sets the limits: a
 * person's pick (the turn's @persona mention) runs as saved; an agent's is held to the project's
 * Models for custom members and to the caller's own access.
 */
const prepareSpawnPersona = Effect.fn("j5.a2a.mcp.prepareSpawnPersona")(function* (
  input: {
    readonly persona: string;
    readonly model?: string | undefined;
    readonly reasoning?: string | undefined;
    readonly allow_once?: string | undefined;
  },
  selected: ModelSelection | undefined,
  pick: {
    readonly source: AgentPersonaPickSourceKind;
    readonly ownerThreadId?: ThreadId | undefined;
    readonly caller: AgentPersonaPickCaller;
    readonly projectId: ProjectId;
    readonly reviewAuthors: ReviewAuthorsRequest;
    readonly escalateFor: string | undefined;
    readonly elsewhereEscalationId: string | undefined;
    readonly ceiling: RuntimeMode | undefined;
    /** The definition a linked server sent from its library. */
    readonly definition?: AgentPersonaDefinition | undefined;
    /** The spawner is on a linked server, so a block is lifted here, not there. */
    readonly blockedElsewhere?: boolean;
  },
) {
  const { blockedElsewhere, ...pickInput } = pick;
  const { assignment, runtimeMode } = yield* pickAgentPersona({
    personaId: input.persona,
    ...pickInput,
    allowOnce: input.allow_once,
    ...(selected === undefined || input.model === undefined
      ? {}
      : {
          pinned: {
            instanceId: selected.instanceId,
            model: input.model,
            reasoning: input.reasoning,
          },
        }),
  }).pipe(
    Effect.mapError((error) => {
      const state = `Persona ${input.persona} cannot be spawned as requested: ${error.message}`;
      if (error.code === undefined)
        return stateError(
          state,
          selected === undefined
            ? "Fix the request and retry j5_spawn_agent, or choose another persona from j5_persona list."
            : "Call orchestrator_capabilities, then retry j5_spawn_agent with a provider, model, and reasoning from that persona's ordered model entries, or omit them to let the server choose.",
        );
      return new J5PersonaBlockedError({
        code: error.code,
        state,
        nextCommand: blockedElsewhere
          ? error.escalationId === undefined
            ? personaBlockedThereNextStep
            : "Or run the work on your own machine."
          : error.constraint !== null && "approvedLevel" in pick.caller
            ? "Or retry with a persona within that level, or sign in again and have the person approve a higher one."
            : `Or choose another persona from j5_persona list that fits the work, or ask the person to pick this one themselves with @persona:${input.persona}.`,
      });
    }),
  );
  return { assignment, modelSelection: assignment.resolvedModelSelection, runtimeMode };
});

/**
 * The calling thread as a spawner: its home, its project and its checkout. An outside agent has
 * none of these, so `j5_spawn_agent` reads this for a thread caller only.
 */
const preflightThreadSpawner = Effect.fn("j5.a2a.mcp.preflightThreadSpawner")(function* (
  scope: McpThreadInvocationScope,
) {
  const caller = yield* preflightSpawnCaller(scope);
  // Only a Captain grows a Crew: a seat
  // that wants more hands escalates to its Captain; its own helpers are subagents.
  const membership = yield* (yield* AgentCrewInstanceService.AgentCrewInstanceService)
    .findMembership(caller.participantId)
    .pipe(
      Effect.mapError((error) =>
        stateError(
          `Crew membership for ${caller.participantId} cannot be read: ${error.message}.`,
          "Retry j5_spawn_agent once crew records are readable.",
        ),
      ),
    );
  if (membership !== null) {
    return yield* stateError(
      `Caller ${caller.participantId} is seat ${membership.seatName} of crew ${membership.crewInstanceId}; crew members cannot spawn Peer Agents.`,
      "Ask your Captain for the seat with j5_send_message, or run the work yourself as a subagent with delegate_task.",
    );
  }
  const parent = yield* (yield* ThreadManagementService.ThreadManagementService)
    .getThreadRecords(scope.thread.threadId, [])
    .pipe(
      Effect.mapError((error) =>
        stateError(
          `Caller thread ${scope.thread.threadId} cannot be read for j5_spawn_agent: ${error.message}.`,
          "Read the caller thread state and retry j5_spawn_agent after it is available.",
        ),
      ),
    );
  return {
    participantId: caller.participantId,
    // Retry keys are the provider session's, as they were before outside agents could spawn.
    requestNamespace: scope.thread.providerSessionId,
    home: {
      ledgerProject: { id: caller.projectId, title: caller.project.name },
      thread: parent.thread,
    },
    outside: undefined,
  };
});

/** Read-only preflight; claiming repeats the checks because uploads can change before dispatch. */
const preflightSpawnUploads = Effect.fn("j5.a2a.mcp.preflightSpawnUploads")(function* (
  threadId: ThreadId,
  attachments: ReadonlyArray<ChatAttachment>,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  yield* Effect.forEach(
    attachments,
    (attachment) =>
      Effect.gen(function* () {
        const claim = planAttachmentClaim({
          attachmentsDir: config.attachmentsDir,
          threadId,
          attachmentId: attachment.id,
        });
        if (!claim.ok)
          return yield* new AttachmentClaimError({
            message: `Attachment cannot be sent: ${claim.reason}.`,
          });
        const info = yield* fs.stat(claim.currentPath).pipe(
          Effect.mapError(
            (cause) =>
              new AttachmentClaimError({
                message: `Attachment cannot be sent: attachment not found.`,
                cause,
              }),
          ),
        );
        if (Number(info.size) !== attachment.sizeBytes)
          return yield* new AttachmentClaimError({
            message: `Attachment cannot be sent: stored size does not match.`,
          });
        const expectedPath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: {
            ...attachment,
            id: ChatAttachmentId.make(claim.finalId),
            mimeType: attachment.mimeType.toLowerCase(),
          },
        });
        if (expectedPath !== claim.finalPath)
          return yield* new AttachmentClaimError({
            message: `Attachment cannot be sent: attachment type does not match the upload.`,
          });
      }),
    { concurrency: 1, discard: true },
  );
});

/** A spawn a linked J5 server makes for one of its agents: the agent its header names, the facts it sent. */
const linkedSpawner = Effect.fn("j5.a2a.mcp.linkedSpawner")(function* (
  client: McpClientCaller,
  input: J5SpawnAgentInput,
) {
  const sender = client.senderThread;
  const facts = input.linked_spawn;
  if (sender === undefined || facts === undefined)
    return yield* stateError(
      "A linked machine starts an agent here only for one of its own agents, and this call named none.",
      "Call j5_spawn_agent with environment_id from an agent on that machine, so its server names the agent.",
    );
  // The agent's replies ride this server's peering with the spawner's, which can be half removed.
  const peered = yield* (yield* PeerRegistryService)
    .get(sender.environmentId)
    .pipe(
      Effect.mapError((error) =>
        stateError(`Peering here cannot be read now: ${error.message}`, "Retry j5_spawn_agent."),
      ),
    );
  if (peered === null)
    return yield* stateError(
      "This server is not peered with yours, so an agent started here could not reply to you.",
      "Set up messaging on the pair's row in Sharing & access on either machine, then retry.",
    );
  const directory = yield* Effect.serviceOption(PeerDirectory);
  const serverName = Option.isNone(directory)
    ? sender.environmentId
    : yield* directory.value.serverStatus(sender.environmentId).pipe(
        Effect.map((status) => status.name),
        Effect.orElseSucceed(() => sender.environmentId),
      );
  return { sender, facts, serverName };
});

/** The persona a linked server sent from its library; this library plays no part. */
const linkedPersonaDefinition = (facts: J5LinkedSpawnFacts, personaId: string) => {
  const received = receivedPersonaDefinition(facts.persona_definition, personaId);
  return Result.isSuccess(received)
    ? Effect.succeed(received.success)
    : Effect.fail(stateError(received.failure.state, received.failure.next));
};

/** The narrower of the access a linked server sent for its agent and the link's level here. */
const linkedCallerAccess = (facts: J5LinkedSpawnFacts, linkLevel: RuntimeMode): AgentAccess => ({
  runtimeMode:
    runtimeModeRank(facts.caller_access.runtime_mode) < runtimeModeRank(linkLevel)
      ? facts.caller_access.runtime_mode
      : linkLevel,
  sandbox: facts.caller_access.sandbox,
});

// J5McpFailure's shape, declared here: importing values from tools.ts would close an import cycle.
const decodeRemoteJ5Failure = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ code: Schema.String, message: Schema.String })),
);

/**
 * `j5_spawn_agent` on a linked J5 machine. The call goes through `PeerMcpClient` itself, not
 * upstream's forwarding, which scopes and checks only camelCase arguments; this scopes the snake-case
 * key and sends the facts the other machine can't read from the sender header.
 */
const spawnOnPeer = Effect.fn("j5.a2a.spawnOnPeer")(function* (
  input: J5SpawnAgentInput,
  environmentId: EnvironmentId,
  scope: McpInvocationScope,
) {
  if (scope.thread === undefined)
    return yield* stateError(
      scope.client?.linked === true
        ? "Only an agent in a thread on this machine can start one on another; a linked machine's call can't be passed on."
        : "An outside agent starts agents on this machine only: another machine would have no agent to name as the spawner, and no way to reach you with a reply.",
      "Retry j5_spawn_agent without environment_id.",
    );
  if (input.attachments !== undefined)
    return yield* stateError(
      "Attachments are uploads waiting on this machine, so they can't go with an agent started on another one.",
      "Retry without attachments, and send the files to the agent once it runs.",
    );
  if (input.workspace.type === "shared")
    return yield* stateError(
      'workspace {"type":"shared"} is your own checkout, on this machine.',
      'Retry with workspace {"type":"root"} for the project\'s main checkout there, a new worktree, or one of its worktrees.',
    );
  if (input.project_id === undefined && input.scratch !== true)
    return yield* stateError(
      "An agent on another machine joins a project there, so j5_spawn_agent needs to be told which.",
      "Call t3_project_list with that environmentId and retry with one of its project ids as project_id, or with scratch.",
    );
  const spawner = yield* preflightThreadSpawner(yield* requireThreadScope(scope, "This tool"));
  const thread = spawner.home.thread;
  const peerFailure = (error: OrchestratorMcpFailure) =>
    new J5PeerToolError({ code: error.code, message: error.message });
  const links = yield* PeerLinks.PeerLinks;
  if (!(yield* links.enabled)) return yield* peerFailure(linkedEnvironmentsOff);
  const { caller } = yield* readCaller().pipe(Effect.mapError(peerFailure));
  yield* assertNotLinked({ scope, caller }, "start agents on other machines").pipe(
    Effect.mapError(peerFailure),
  );
  const unreadable = (what: string) => (error: { readonly message: string }) =>
    stateError(`${what} cannot be read now: ${error.message}`, "Retry j5_spawn_agent.");
  const link = yield* links
    .get(environmentId)
    .pipe(Effect.mapError(unreadable(`The link to ${environmentId}`)));
  if (Option.isNone(link))
    return yield* stateError(
      `No linked machine has environment id ${environmentId}.`,
      "Call t3_environment_links and retry with one of its environment ids.",
    );
  const { label, access } = link.value;
  if (access !== "full-access")
    return yield* stateError(
      `"${label}" was linked with ${access} access, and starting an agent there needs Full access, so the agent can use J5's tools there.`,
      "Link it again with Full access, or start the agent here without environment_id.",
    );
  const peers = yield* PeerRegistryService;
  const peered = yield* peers
    .get(environmentId)
    .pipe(Effect.mapError(unreadable(`Peering with "${label}"`)));
  if (peered === null)
    return yield* stateError(
      `This server is not peered with "${label}", so an agent started there could not message you or reply.`,
      "Peer the two machines so they can message each other, then retry.",
    );
  // An older J5 there would take the spawner for an outside agent that can't be replied to, or
  // look a persona up in its own library.
  const there = yield* peers
    .capabilities(environmentId)
    .pipe(Effect.mapError(unreadable(`What "${label}" can do`)));
  if (there.spawn !== true || (input.persona !== undefined && there.personaDefinition !== true))
    return yield* stateError(
      there.spawn !== true
        ? `"${label}" runs an older J5 that can't start a Peer Agent for another machine.`
        : `"${label}" runs an older J5 that can't start a Peer Agent with a persona from another machine.`,
      "Update J5 there, or start the agent on your own machine without environment_id. If it was just updated, try again once the two machines have reconnected.",
    );
  if (input.allow_once !== undefined && there.personaAllowOnce !== true)
    return yield* stateError(allowOnceTooOldThere(label), "Retry without allow_once.");
  const escalationId = there.personaAllowOnce === true ? newEscalationId() : undefined;
  // The persona goes from this library; one it lacks or has turned off is refused here.
  const definition =
    input.persona === undefined
      ? undefined
      : yield* personaToSend({
          personaId: input.persona,
          escalateFor: spawner.participantId,
        }).pipe(
          Effect.mapError((error) => {
            const state = `Persona ${input.persona} cannot be spawned as requested: ${error.message}`;
            return error.code === undefined
              ? stateError(state, "Retry j5_spawn_agent.")
              : new J5PersonaBlockedError({
                  code: error.code,
                  state,
                  nextCommand: `Or choose another persona from j5_persona list that fits the work, or ask the person to pick this one themselves with @persona:${input.persona}.`,
                });
          }),
        );

  const pickSource =
    input.persona === undefined
      ? "agent"
      : yield* turnPickSource(thread.id, input.persona).pipe(
          Effect.mapError((error) =>
            stateError(error.message, "Retry j5_spawn_agent once the thread is readable."),
          ),
        );
  const callerAccess = yield* resolveCallerAccess({ thread }).pipe(
    Effect.mapError((error) => stateError(error.message, "Retry j5_spawn_agent.")),
  );
  // Only an independent reviewer reads its authors, and their threads are here, so their models go.
  const authors =
    input.persona === undefined
      ? { models: [], partlyUnknown: false }
      : yield* resolveReviewAuthors({
          threads:
            input.author_threads === undefined
              ? [{ threadId: thread.id }]
              : input.author_threads.map((threadId) => ({ threadId, named: true })),
        }).pipe(
          Effect.mapError((error) =>
            stateError(error.message, "Retry j5_spawn_agent with author_threads you can read."),
          ),
        );
  const requestKey =
    input.client_request_id ??
    (yield* (yield* SecureRandom.SecureRandom).uuidV4().pipe(Effect.orDie));
  const {
    environment_id: _environment,
    author_threads: _authors,
    linked_spawn: _facts,
    ...request
  } = input;
  const call = (yield* PeerMcpClient.PeerMcpClient).call({
    environmentId,
    tool: "j5_spawn_agent",
    arguments: {
      ...request,
      client_request_id: peerSpawnRequestKey(spawner.requestNamespace, requestKey),
      linked_spawn: {
        spawner_project_id: spawner.home.ledgerProject.id,
        ...(definition === undefined ? {} : { persona_definition: definition }),
        pick_source: pickSource,
        caller_access: {
          runtime_mode: callerAccess.runtimeMode,
          ...(callerAccess.sandbox === undefined ? {} : { sandbox: callerAccess.sandbox }),
        },
        author_models: authors.models,
        authors_partly_unknown: authors.partlyUnknown,
        ...(escalationId === undefined ? {} : { escalation_id: escalationId }),
      } satisfies J5LinkedSpawnFacts,
    },
    // A persona never runs there above the link or the thread it is asked from, a person's pick
    // included (Jackson, 2026-11-27).
    limits: {
      runtimeMode: pickSource === "person" ? thread.runtimeMode : callerAccess.runtimeMode,
      interactionMode: thread.interactionMode,
    },
    sender: { environmentId: scope.environmentId, threadId: thread.id, title: thread.title },
    success: J5SpawnAgentResult,
  });
  const unanswered = yield* Effect.serviceOption(UnreachableCalls);
  const escalations = yield* AgentPersonaEscalations;
  const toldHere = (error: OrchestratorMcpFailure) => {
    // J5's own refusals there aren't upstream failure codes, so they arrive as their JSON text.
    const refused =
      error.code === "orchestration_error" ? decodeRemoteJ5Failure(error.message) : Option.none();
    return new J5PeerToolError(
      Option.isSome(refused)
        ? {
            code: refused.value.code,
            // A retry key that machine names is its own derived one, which this caller can't pass.
            message: `On "${label}": ${refused.value.message} Retry j5_spawn_agent with client_request_id "${requestKey}"; it returns the same agent if the spawn already started.`,
          }
        : {
            code: error.code,
            message:
              error.code === "peer_unreachable"
                ? `"${label}": ${error.message} Retry j5_spawn_agent with client_request_id "${requestKey}"; it returns the same agent if the spawn already started.`
                : `"${label}": ${error.message}`,
          },
    );
  };
  const result = yield* (
    Option.isSome(unanswered)
      ? unanswered.value.observe(
          { threadId: thread.id, environmentId, tool: "j5_spawn_agent" },
          call,
        )
      : call
  ).pipe(
    Effect.catch((error) =>
      (input.persona === undefined || escalationId === undefined
        ? Effect.void
        : escalations.noteElsewhere({
            escalationId,
            callerParticipantId: spawner.participantId,
            personaId: input.persona,
            hostEnvironmentId: environmentId,
            refusal: error.message,
          })
      ).pipe(
        Effect.mapError((cause) =>
          stateError(
            `"${label}" refused the persona: ${error.message} It could not be noted here, so it can't be asked about: ${cause.message}`,
            "Retry j5_spawn_agent.",
          ),
        ),
        Effect.andThen(Effect.fail(toldHere(error))),
      ),
    ),
  );
  // So a message to the new agent goes there at once, before any traffic has shown the way.
  yield* recordPeerRoute(yield* SqlClient.SqlClient, {
    participantId: result.participant_id,
    environmentId,
    projectId: result.project_id,
    spawn: {
      owner: result.placement.provenance.spawned_by_participant_id,
      name: spawnTitle(input.title),
    },
    recordedAt: DateTime.formatIso(yield* DateTime.now),
  }).pipe(
    Effect.mapError((error) =>
      stateError(
        `Peer Agent ${result.participant_id} started on "${label}", but the way to it could not be recorded here: ${error.message}`,
        // A generated key exists only here, so the retry must be told it.
        `Retry j5_spawn_agent with client_request_id "${requestKey}" to record it; that returns the same agent.`,
      ),
    ),
  );
  return { ...result, server: label };
});

const spawn = Effect.fn("j5.a2a.spawnAgent")(function* (
  input: J5SpawnAgentInput,
  scope: McpInvocationScope,
) {
  if (input.environment_id !== undefined && input.environment_id !== scope.environmentId)
    return yield* spawnOnPeer(input, input.environment_id, scope);
  const crypto = yield* SecureRandom.SecureRandom;
  // An outside agent has no thread, home, project or checkout: it is recorded as the spawner
  // and the new agent sits at the top level of the project it names. So is an agent on a linked
  // J5 server, named by the link's sender header.
  const outside = yield* outsideAgentCaller;
  const linked =
    outside?.client.linked === true ? yield* linkedSpawner(outside.client, input) : undefined;
  const spawner =
    outside === undefined
      ? yield* preflightThreadSpawner(yield* requireThreadScope(scope, "This tool"))
      : {
          participantId:
            linked === undefined
              ? outsideAgentParticipantId(outside.client.sessionId)
              : participantIdForThread(linked.sender.threadId),
          // A new sign-in is a new session, so it is a new set of retry keys. A linked server
          // scopes its keys to its caller before they leave.
          requestNamespace: scope.requestNamespace,
          home: undefined,
          outside,
        };
  const { home } = spawner;
  const requestKey = input.client_request_id ?? (yield* crypto.uuidV4().pipe(Effect.orDie));
  const stableInput = { providerSessionId: spawner.requestNamespace, requestKey };
  const threadId = spawnThreadId(stableInput);
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const spawnReadFailure = (error: { readonly message: string }) =>
    stateError(
      `Peer Agent thread ${threadId} could not be read: ${error.message}`,
      "Retry j5_spawn_agent with the same client_request_id once it is readable.",
    );
  const existing = yield* threadManagement
    .getThreadShell(threadId)
    .pipe(Effect.mapError(spawnReadFailure));
  const workspaceRequest =
    input.workspace.type === "worktree"
      ? { ...input.workspace, start_from_origin: input.workspace.start_from_origin ?? false }
      : input.workspace.type === "existing_worktree"
        ? {
            ...input.workspace,
            worktree_path: input.workspace.worktree_path.replace(/[\\/]+$/, ""),
          }
        : input.workspace;
  const request = {
    ...input,
    client_request_id: undefined,
    // Recomputed by the spawner's server on every call (a later turn's pick source, narrowed
    // access), and a retry never picks again, so it is no part of the request a key binds.
    linked_spawn: undefined,
    title: input.title,
    scratch: input.scratch ?? false,
    workspace: workspaceRequest,
  };
  const replayService = yield* RequestReplayService.RequestReplayService;
  const replayFailure = (error: SqlError | RequestReplayService.RequestReplayConflictError) => {
    switch (error._tag) {
      case "SqlError":
        return stateError(
          `The spawn's client_request_id could not be checked: ${error.message}`,
          "Retry j5_spawn_agent with the same client_request_id.",
        );
      case "RequestReplayConflictError":
        return stateError(error.message, "Inspect the original target before starting new work.");
    }
  };
  // A generated key can never be retried, so it has nothing to bind.
  const replayable = input.client_request_id !== undefined;
  if (replayable)
    yield* replayService.check(threadId, request).pipe(Effect.mapError(replayFailure));
  // Refuse invalid uploads before acceptance so corrected metadata can reuse the key.
  if (input.attachments !== undefined) {
    const attachments = input.attachments;
    yield* resolveAttachmentReferences(attachments, []).pipe(
      Effect.flatMap(validateAttachmentLimits),
      Effect.andThen(
        new Set(attachments.map((attachment) => attachment.id)).size === attachments.length
          ? Effect.void
          : new AttachmentClaimError({ message: "Duplicate attachment ids are not allowed." }),
      ),
      // Accepted retries may outlive their pending upload; only a new child needs preflight.
      Effect.andThen(
        existing === null ? preflightSpawnUploads(threadId, attachments) : Effect.void,
      ),
      Effect.mapError((error) =>
        stateError(
          `Peer Agent was not created: ${error.message}`,
          "Retry j5_spawn_agent with corrected attachments; the same client_request_id still works.",
        ),
      ),
    );
  }
  const personaId = input.persona;
  // A persona's entries are a model list of their own, so with one the model may be left to the server.
  if ((input.provider === undefined) !== (input.model === undefined))
    return yield* stateError(
      "provider and model go together: give both, or (with persona) neither.",
      "Retry j5_spawn_agent with both provider and model, or with persona and neither.",
    );
  if (input.model === undefined && input.reasoning !== undefined)
    return yield* stateError(
      "reasoning applies to a model you choose, and none was given.",
      "Retry j5_spawn_agent without reasoning, or with provider and model too.",
    );
  if (personaId === undefined && input.model === undefined)
    return yield* stateError(
      "A Peer Agent without a persona needs a provider and model.",
      "Call orchestrator_capabilities, then retry j5_spawn_agent with provider and model, or name a persona.",
    );
  const chosen =
    existing !== null || input.provider === undefined || input.model === undefined
      ? undefined
      : yield* selectSpawnModel(scope, {
          provider: input.provider,
          model: input.model,
          reasoning: input.reasoning,
        });
  const selected = existing?.modelSelection ?? chosen?.selection;
  // A persona's policy sets its permissions. Without one the agent gets the caller's modes,
  // or the ones the caller chose, which upstream's rule keeps within the caller's own.
  if (personaId !== undefined && input.runtime_mode !== undefined) {
    return yield* stateError(
      `Persona ${personaId} sets its own permission mode, so runtime_mode cannot be chosen for it.`,
      "Retry j5_spawn_agent without runtime_mode, or without persona.",
    );
  }
  const { limits } = yield* loadCaller();
  const interactionMode =
    existing?.interactionMode ??
    input.interaction_mode ??
    home?.thread.interactionMode ??
    limits.interactionMode;
  {
    // Each mode is held to the caller's own only where the caller chose it, so choosing an
    // interaction mode does not put a persona's permission mode under the ceiling.
    const exceeded = exceededDispatchModeLimit(limits, {
      runtimeMode: input.runtime_mode ?? limits.runtimeMode,
      interactionMode: input.interaction_mode ?? limits.interactionMode,
    });
    if (exceeded !== undefined) {
      return yield* stateError(
        `The ${exceeded === "runtime" ? `permission mode ${input.runtime_mode}` : `interaction mode ${interactionMode}`} is broader than your own.`,
        "Retry j5_spawn_agent with a mode no broader than yours, or omit it to give the agent your own.",
      );
    }
  }
  const firstAttempt = existing === null;
  // A retry finishes its first attempt's agent in that agent's modes, checked against what the
  // caller may touch now, since its modes can narrow. A persona's agent runs under its own policy
  // unless an outside agent's approved level caps it. The start checks after reading the thread
  // again, so an agent a concurrent attempt created counts too.
  const replayExceedsCaller = (caller: DispatchModes, thread: DispatchModes) => {
    // A linked spawner's first attempt held the persona to the link's level, and a new link is a
    // new session with new keys, so its persona's retry is exempt as a local one is.
    if (personaId !== undefined && (outside === undefined || linked !== undefined))
      return Effect.void;
    const exceeded = exceededDispatchModeLimit(caller, thread);
    return exceeded === undefined
      ? Effect.void
      : Effect.fail(
          stateError(
            `Peer Agent ${participantIdForThread(threadId)} already exists with a ${exceeded === "runtime" ? "permission" : "interaction"} mode broader than yours is now.`,
            "Ask the user to start that agent, or spawn a new one with a fresh client_request_id.",
          ),
        );
  };

  // The project the agent joins: the caller's, another one, or upstream's "No project".
  if (input.scratch === true && input.project_id !== undefined) {
    return yield* stateError(
      "scratch spawns an agent without a project, so it cannot be combined with project_id.",
      "Retry j5_spawn_agent with one of them.",
    );
  }
  const target =
    input.scratch === true
      ? yield* (yield* ManagedProjectFolders.ManagedProjectFolders).ensureScratchProject.pipe(
          Effect.map(({ projectId }) => projectId),
          Effect.mapError((error) =>
            stateError(
              `An agent without a project cannot be spawned here: ${error.message}`,
              "Retry j5_spawn_agent with a project_id, or without scratch for your own project.",
            ),
          ),
        )
      : input.project_id !== undefined
        ? ProjectId.make(input.project_id)
        : home === undefined
          ? yield* outsideSpawnNeedsProject
          : home.thread.projectId;
  // The spawner's own project and checkout, when the agent joins that project.
  const own = home !== undefined && target === home.thread.projectId ? home : undefined;
  const elsewhere = own === undefined;
  const targetProject =
    own !== undefined
      ? own.ledgerProject
      : yield* (yield* ProjectService.ProjectService).getById(target).pipe(
          Effect.mapError((error) =>
            stateError(
              `Project ${target} cannot be read now: ${error.message}.`,
              "Retry j5_spawn_agent.",
            ),
          ),
          Effect.flatMap(
            Option.match({
              onNone: () =>
                Effect.fail(
                  stateError(
                    `This server has no project ${target}.`,
                    "Call t3_project_list and retry j5_spawn_agent with one of its project ids.",
                  ),
                ),
              onSome: (project) =>
                Effect.succeed({ id: LedgerProjectId.make(project.id), title: project.title }),
            }),
          ),
        );
  // A retry finishes the agent its first attempt created, so only a first attempt is picked.
  const persona =
    personaId === undefined || existing !== null
      ? undefined
      : yield* prepareSpawnPersona({ ...input, persona: personaId }, selected, {
          source:
            linked !== undefined
              ? linked.facts.pick_source
              : home === undefined
                ? "agent"
                : yield* turnPickSource(home.thread.id, personaId).pipe(
                    Effect.mapError((error) =>
                      stateError(
                        error.message,
                        "Retry j5_spawn_agent once the thread is readable.",
                      ),
                    ),
                  ),
          ownerThreadId: home?.thread.id,
          caller:
            linked !== undefined
              ? { access: linkedCallerAccess(linked.facts, limits.runtimeMode) }
              : home === undefined
                ? { approvedLevel: limits.runtimeMode }
                : { thread: home.thread },
          projectId: target,
          // An outside agent can't ask the person, so its refusal records no escalation. A linked
          // machine's agent asks there, about the id its server sent.
          escalateFor:
            home !== undefined || linked?.facts.escalation_id !== undefined
              ? spawner.participantId
              : undefined,
          elsewhereEscalationId: linked?.facts.escalation_id,
          ceiling: linked === undefined ? undefined : limits.runtimeMode,
          // An outside agent has no thread of its own, so with none named its authors are unknown.
          // A linked server sends the models of the threads it named, or of its caller's own.
          reviewAuthors:
            linked !== undefined
              ? {
                  threads: [],
                  models: linked.facts.author_models,
                  partlyUnknown: linked.facts.authors_partly_unknown,
                }
              : input.author_threads === undefined
                ? { threads: home === undefined ? [] : [{ threadId: home.thread.id }] }
                : {
                    threads: input.author_threads.map((threadId) => ({ threadId, named: true })),
                  },
          ...(linked === undefined
            ? {}
            : { definition: yield* linkedPersonaDefinition(linked.facts, personaId) }),
          blockedElsewhere: linked !== undefined,
        });
  // A person's pick runs as saved, but never above the link and the asking thread's modes.
  if (persona !== undefined && linked !== undefined) {
    const exceeded = exceededDispatchModeLimit(limits, {
      runtimeMode: persona.runtimeMode,
      interactionMode: limits.interactionMode,
    });
    if (exceeded !== undefined)
      return yield* stateError(
        `Persona ${personaId} runs in ${persona.runtimeMode}, broader than the link from your machine and your thread's own mode allow here (${limits.runtimeMode}).`,
        "Retry with a persona within that level, ask from a thread that runs with more access, or link the machines again with broader access.",
      );
  }
  // A plain agent's selection is required above, and a persona's comes from its pick.
  const modelSelection = existing?.modelSelection ?? persona?.modelSelection ?? selected!;
  // With no mode chosen the agent gets the caller's: its thread's, or its approved level.
  const runtimeMode =
    existing?.runtimeMode ??
    input.runtime_mode ??
    persona?.runtimeMode ??
    home?.thread.runtimeMode ??
    limits.runtimeMode;
  // A retry finishes the agent its first attempt checked.
  const driver = persona?.assignment.resolvedDriver ?? chosen?.driver;
  if (driver !== undefined && refusesJ5Tools(driver, runtimeMode))
    return yield* stateError(
      J5_TOOLS_REFUSED,
      "Retry j5_spawn_agent with runtime_mode auto or full-access where your own mode allows it, or approval-required, which on Cursor runs like Auto.",
    );
  // A plain agent runs on a model and level the project's lists allow; a persona's pick has
  // already applied them when an agent picked it.
  if (personaId === undefined && firstAttempt)
    yield* (yield* CrewMemberModels)
      .assertEligible({ projectId: target, selection: modelSelection })
      .pipe(
        Effect.mapError((error) =>
          stateError(
            error.message,
            "Retry j5_spawn_agent with one of the eligible models or levels, or name a persona.",
          ),
        ),
      );
  if (input.scratch === true && input.workspace.type !== "root") {
    return yield* stateError(
      "An agent without a project works in a folder of its own, not in a checkout or a worktree.",
      'Retry j5_spawn_agent with workspace {"type":"root"}.',
    );
  }
  if (home === undefined && input.workspace.type === "shared") {
    return yield* outsideSpawnHasNoCheckout;
  }
  if (elsewhere && input.workspace.type === "shared") {
    return yield* stateError(
      `Your own checkout belongs to your project, and this agent joins project ${target}.`,
      'Retry j5_spawn_agent with workspace {"type":"root"} for that project\'s main checkout, or a worktree of it.',
    );
  }
  const spawnWorkspace = yield* SpawnWorkspace.SpawnWorkspaceService;
  // The project's main checkout binds nothing, so it travels as the shared type with no
  // checkout to share: one create command, and nothing asked of git.
  const choice =
    input.workspace.type === "root"
      ? ({ type: "shared" } as const)
      : SpawnWorkspace.spawnWorkspaceFromInput(input.workspace);
  // A replay must not refuse the branch its own first attempt created, so a named branch is
  // checked for only before the thread exists.
  const checkBranches = choice.type === "worktree" && choice.branch !== undefined && firstAttempt;
  // Sharing a checkout asks nothing of git.
  const checkout =
    choice.type === "shared"
      ? null
      : yield* spawnWorkspace.inspect({
          projectId: target,
          checkBranches,
          baseRefs: SpawnWorkspace.namedBaseRefs([choice]),
          pinBases: false,
          existingWorktreePaths: SpawnWorkspace.namedWorktreePaths([choice]),
        });
  const workspace = yield* Effect.fromResult(
    checkout === null
      ? Result.succeed({ type: "shared" } as const)
      : SpawnWorkspace.resolveSpawnWorkspace(checkout, choice),
  ).pipe(
    Effect.mapError((error) =>
      stateError(`Peer Agent was not created: ${error.detail}`, error.nextStep),
    ),
  );
  return yield* spawnWorkspace
    .withSpawnStart(
      { stableInput, threadId },
      Effect.gen(function* () {
        // A shared-type thread binds the caller's checkout or the main one; as in upstream's
        // launch, a main-checkout thread gets its own folder only in "No project". Claimed
        // here, in the one-at-a-time start and before the thread exists, so a replay replays
        // its create. The thread is looked for again: an earlier attempt may have created it.
        const current = yield* threadManagement
          .getThreadShell(threadId)
          .pipe(Effect.mapError(spawnReadFailure));
        if (current !== null) {
          yield* spawnWorkspace.assertExistingWorkspace({ stableInput, workspace: workspace.type });
          yield* replayExceedsCaller((yield* loadCaller()).limits, current);
        }
        if (replayable)
          yield* replayService
            .bind({
              id: threadId,
              target: `Peer Agent ${participantIdForThread(threadId)} on thread ${threadId}`,
              request,
            })
            .pipe(Effect.mapError(replayFailure));

        const sharedCheckout =
          current !== null
            ? current
            : input.workspace.type !== "root" && home !== undefined
              ? home.thread
              : {
                  branch: null,
                  worktreePath: Option.getOrNull(
                    yield* (yield* ManagedProjectFolders.ManagedProjectFolders)
                      .folderForThread({ projectId: target, threadId, text: input.brief })
                      .pipe(
                        Effect.mapError((error) =>
                          stateError(
                            `A folder for the agent could not be made: ${error.message}`,
                            "Retry j5_spawn_agent with the same client_request_id.",
                          ),
                        ),
                      ),
                  ),
                };
        // The allowance is spent on the launch it allowed, once, before the thread exists.
        if (current === null && persona?.assignment.pickSource?.kind === "allow-once")
          yield* (yield* AgentPersonaEscalations)
            .use(input.allow_once!)
            .pipe(
              Effect.mapError((error) =>
                stateError(
                  `Peer Agent was not created: ${error.message}`,
                  "Escalate again with j5_send_message if the launch still needs the exception.",
                ),
              ),
            );
        yield* threadManagement
          .dispatch({
            type: "thread.create",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: SpawnWorkspace.spawnCreateCommandId(stableInput, workspace.type),
            threadId,
            projectId: target,
            title: spawnTitle(input.title),
            modelSelection: current?.modelSelection ?? modelSelection,
            runtimeMode: current?.runtimeMode ?? runtimeMode,
            interactionMode: current?.interactionMode ?? interactionMode,
            ...(persona === undefined ? {} : { agentPersonaAssignment: persona.assignment }),
            ...(current === null
              ? SpawnWorkspace.spawnThreadCheckout(workspace, sharedCheckout)
              : { branch: current.branch, worktreePath: current.worktreePath }),
          })
          .pipe(
            Effect.mapError((error) =>
              stateError(
                `Peer Agent thread ${threadId} could not be created: ${error.message}.`,
                error._tag === "OrchestratorCommandPreviouslyRejectedError"
                  ? "Inspect the rejection, correct the request, and retry j5_spawn_agent with a fresh client_request_id; the rejected key is permanently bound."
                  : "Inspect the caller thread and provider state, then retry j5_spawn_agent with the same client_request_id.",
              ),
            ),
          );
        const child = yield* threadManagement
          .getThreadRecords(threadId, [])
          .pipe(
            Effect.mapError((error) =>
              stateError(
                `Created Peer Agent thread ${threadId} is not readable: ${error.message}.`,
                "Retry j5_spawn_agent with the same client_request_id so registration can continue safely.",
              ),
            ),
          );
        const facts = yield* (yield* SpawnCompositionService.SpawnCompositionService)
          .recordFacts({
            homeCommandId: spawnHomeCommandId(stableInput),
            placementCommandId: spawnPlacementCommandId(stableInput),
            projectId: targetProject.id,
            threadId,
            provenance: {
              kind: "spawned-by",
              spawnedByParticipantId: spawner.participantId,
              source: "j5_spawn",
              ...(linked === undefined
                ? {}
                : { spawnedByEnvironmentId: linked.sender.environmentId }),
            },
            ...(linked !== undefined
              ? {
                  peerSpawner: {
                    environmentId: linked.sender.environmentId,
                    projectId: linked.facts.spawner_project_id,
                  },
                }
              : outside === undefined
                ? {}
                : { outsideSpawnerName: outside.client.label }),
            createdAt: DateTime.formatIso(child.thread.createdAt),
          })
          .pipe(
            Effect.mapError((error) =>
              stateError(
                `Peer Agent thread ${threadId} exists as a visible orphan without committed home/placement facts or a started brief: ${error.message}.`,
                "Retry j5_spawn_agent with the same client_request_id only after repairing transient state; otherwise ask the human operator to retire or repair the orphan after A9 lifecycle support lands.",
              ),
            ),
          );
        // In the spawner's own project the agent sits under it; in another it is a root, as
        // is every agent an outside agent starts.
        if (
          facts.placement.provenance.kind !== "spawned-by" ||
          facts.placement.provenance.source !== "j5_spawn" ||
          (facts.placement.placementParentId === null) !== elsewhere
        ) {
          return yield* stateError(
            `Peer Agent ${facts.home.participantId} committed placement facts that do not satisfy the J5 spawn contract.`,
            "Call j5_list_participants to inspect committed placement truth and ask the human operator to repair the inconsistent record.",
          );
        }
        // The brief's files are claimed into the new thread, which now exists. Once the brief's
        // receipt shows it accepted, they are the thread's already: claiming again would copy them
        // a second time, and fails once the pending upload is swept. A thread without that
        // receipt never got its brief, so a retry still claims.
        const briefAccepted =
          current !== null &&
          (yield* spawnWorkspace
            .briefAccepted({ stableInput, workspace: workspace.type })
            .pipe(
              Effect.mapError((error) =>
                stateError(
                  `Peer Agent ${facts.home.participantId} is registered and addressable, but whether its brief started could not be read: ${error.message}`,
                  "Retry j5_spawn_agent with the same client_request_id.",
                ),
              ),
            ));
        const attachments =
          input.attachments === undefined || briefAccepted
            ? []
            : (yield* resolveAttachmentReferences(input.attachments, []).pipe(
                Effect.flatMap((references) =>
                  claimPendingAttachments({ threadId, attachments: references }),
                ),
                Effect.mapError((error) =>
                  stateError(
                    `Peer Agent ${facts.home.participantId} is registered and addressable, but its brief's attachments could not be claimed: ${error.message}`,
                    "Retry j5_spawn_agent with the same client_request_id and the original attachment ids after repairing the upload; use a fresh client_request_id for a changed brief.",
                  ),
                ),
              )).attachments;
        const briefMessageId = spawnMessageId(stableInput);
        yield* spawnWorkspace
          .startBrief({
            workspace,
            stableInput,
            ledgerProjectId: facts.home.projectId,
            projectId: target,
            threadId,
            title: spawnTitle(input.title),
            messageId: briefMessageId,
            text: spawnFirstTurnText({
              brief: withReviewIndependenceNote(input.brief, child.thread.agentPersonaAssignment),
              participantId: facts.home.participantId,
              projectId: facts.home.projectId,
              projectTitle: targetProject.title,
              spawnedByParticipantId: spawner.participantId,
              ...(linked !== undefined
                ? { spawnerServer: linked.serverName }
                : outside === undefined
                  ? { spawnerThreadId: scope.thread?.threadId }
                  : { outsideAgentName: outside.client.label }),
            }),
            modelSelection: child.thread.modelSelection,
            runtimeMode: child.thread.runtimeMode,
            interactionMode: child.thread.interactionMode,
            attachments,
          })
          .pipe(
            Effect.mapError((error) =>
              stateError(
                `Peer Agent ${facts.home.participantId} is registered and addressable, but its brief did not start: ${error.message}.`,
                "Retry j5_spawn_agent with the same client_request_id to start the same brief safely.",
              ),
            ),
          );
        // Found by the brief's message: someone may message the new thread before its brief starts.
        const briefRun = (yield* threadManagement
          .getThreadRecords(threadId, ["runs"])
          .pipe(
            Effect.mapError((error) =>
              stateError(
                `Peer Agent ${facts.home.participantId} started, but its thread cannot be read: ${error.message}.`,
                "Retry j5_spawn_agent with the same client_request_id to read the same result.",
              ),
            ),
          )).runs.find((run) => run.userMessageId === briefMessageId);
        return {
          participant_id: facts.home.participantId,
          thread_id: threadId,
          link: threadLinkFor(scope, threadId),
          run_id: briefRun?.id ?? null,
          project_id: facts.home.projectId,
          project_title: targetProject.title,
          placement: {
            placement_parent_id: facts.placement.placementParentId,
            provenance: {
              kind: "spawned-by" as const,
              spawned_by_participant_id: facts.placement.provenance.spawnedByParticipantId,
              source: facts.placement.provenance.source,
            },
          },
        };
      }),
    )
    .pipe(
      Effect.catchTags({
        SpawnWorkspaceError: (error) =>
          Effect.fail(stateError(`Peer Agent was not created: ${error.detail}`, error.nextStep)),
      }),
    );
});

export const layer = Layer.succeed(SpawnAgentService, SpawnAgentService.of({ spawn }));

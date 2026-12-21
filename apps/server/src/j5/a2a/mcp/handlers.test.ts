import * as FileSystem from "effect/FileSystem";
import { AgentPersonaDrafts } from "../../agents/agentPersonaDrafts.ts";
import { AgentPersonaEscalations } from "../../agents/agentPersonaEscalation.ts";
import { agentPersonaDraftsTestLayer } from "../../test-support/agentPersonaDrafts.ts";
import { agentPersonaEscalationsTestLayer } from "../../test-support/agentPersonaEscalations.ts";
import * as Path from "effect/Path";
import { stringify as toYaml } from "yaml";
import { makeAgentPersonaLibrary } from "../../agents/agentPersonaLibrary.ts";
import { resolveAgentPersonaRuntime } from "../../agents/agentPersonaRuntime.ts";
import { BUILT_IN_AGENT_PERSONAS } from "../../agents/agentPersonas.ts";
import { personaLibraryLayer } from "../../test-support/personaLibrary.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import {
  ProjectionStoreV2,
  layer as ProjectionStoreLayer,
} from "../../../orchestration-v2/ProjectionStore.ts";
import {
  EnvironmentId,
  EventId,
  MessageId,
  RunId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type RuntimeMode,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../../../config.ts";
import {
  McpInvocationContext,
  type McpInvocationScope,
} from "../../../mcp/McpInvocationContext.ts";
import { liveThreadShell } from "../../../mcp/McpToolAccess.testkit.ts";
import { OrchestratorMcpService } from "../../../mcp/OrchestratorMcpService.ts";
import {
  OrchestratorCommandPreviouslyRejectedError,
  OrchestratorProjectionError,
  OrchestratorV2,
} from "../../../orchestration-v2/Orchestrator.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ProviderRegistry } from "../../../provider/ProviderRegistry.ts";
import { permissiveCrewMemberModels } from "../../test-support/crewMemberModels.ts";
import { AgentCrewInstanceService } from "../AgentCrewInstanceService.ts";
import {
  ArchiveCrewConfirmationRequiredError,
  ArchiveCrewService,
  type ArchiveCrewInput,
} from "../ArchiveCrewService.ts";
import {
  CrewStopNotFoundError,
  CrewStopOperationError,
  CrewStopService,
  type CrewStopError,
  type StopCrewInput,
  type StopCrewOutcome,
} from "../CrewStopService.ts";
import {
  CrewProposalRequestError,
  CrewProposalService,
  type CrewProposalOutcome,
} from "../CrewProposalService.ts";
import type { CrewProposal, CrewProposalSeat } from "../AgentCrewProposalService.ts";
import { A2ADeliveryWorker } from "../DeliveryWorker.ts";
import {
  A2AHomeNotFoundError,
  A2AHomeRegistrar,
  participantIdForThread,
} from "../HomeRegistrar.ts";
import { A2ALedger } from "../LedgerService.ts";
import { PeerDirectory, noneLayer as peerDirectoryNoneLayer } from "../PeerDirectory.ts";
import { PeerRegistryService } from "../PeerRegistryService.ts";
import { PeerLinks } from "../../../peer/PeerLinks.ts";
import { PeerMcpClient } from "../../../peer/PeerMcpClient.ts";
import {
  ParticipantPlacementService,
  PlacementProjectNotFoundError,
  PlacementStorageError,
} from "../PlacementService.ts";
import { A2AHomeMembershipStateError, A2ASendService } from "../SendService.ts";
import { SpawnCompositionService } from "../SpawnCompositionService.ts";
import { ThreadRegistration } from "../ThreadRegistration.ts";
import {
  type ClearOwnAskInput,
  ExchangeId,
  LedgerMessageId,
  ParticipantId,
  LedgerProjectId,
  type ParticipantDirectoryRow,
  type SendMessageInput,
} from "../contracts.ts";
import { PlaybookStore } from "../../playbooks/PlaybookStore.ts";
import { ManagedProjectFolders } from "../../../project/ManagedProjectFolders.ts";
import { ProjectService } from "../../../project/ProjectService.ts";
import { fakeSpawnWorkspaceLayer, noRepository } from "../test-support/spawnWorkspaceFakes.ts";
import { J5ToolkitHandlersLive } from "./handlers.ts";
import {
  J5ListParticipantsResult,
  J5Toolkit,
  type J5ProposeCrewInput,
  type J5RequestCrewMemberInput,
  type J5SpawnAgentInput,
} from "./tools.ts";
import { noDocumentTextLayer } from "../../test-support/documentText.ts";

const launchablePersonas = Object.values(BUILT_IN_AGENT_PERSONAS).filter(
  ({ authority }) =>
    authority.defaultPolicy !== "diagnostic" && authority.defaultPolicy !== "publish-only",
);

const decodeJ5ListParticipantsResult = Schema.decodeUnknownEffect(J5ListParticipantsResult);
const hasKey = (value: unknown, key: string): boolean => {
  if (Array.isArray(value)) return value.some((item) => hasKey(item, key));
  if (typeof value !== "object" || value === null) return false;
  const record = value as Readonly<Record<string, unknown>>;
  return key in record || Object.values(record).some((item) => hasKey(item, key));
};
const forbiddenCamelCaseKeys = [
  "projectId",
  "participantId",
  "threadId",
  "placementParentId",
  "spawnedByParticipantId",
  "sourceParticipantId",
  "canReceiveMessage",
  "canOpenExchange",
  "acceptsUrgency",
] as const;

const invocation = {
  environmentId: EnvironmentId.make("environment:j5:mcp-handler"),
  threadId: ThreadId.make("thread:j5:mcp-handler"),
  providerSessionId: "provider-session:j5:mcp-handler",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 1,
};
/** The scope the handlers see: `invocation` as an agent calling from its own thread. */
const scope: McpInvocationScope = {
  environmentId: invocation.environmentId,
  capabilities: invocation.capabilities,
  issuedAt: invocation.issuedAt,
  requestNamespace: invocation.providerSessionId,
  thread: {
    threadId: invocation.threadId,
    providerSessionId: invocation.providerSessionId,
    providerInstanceId: invocation.providerInstanceId,
  },
  client: undefined,
};
/** CrewStopService keeps its request refusal private; this one has its tag and shape. */
class CrewStopRequestRefusal extends Schema.TaggedError<CrewStopRequestRefusal>()(
  "CrewStopRequestError",
  { detail: Schema.String, nextStep: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}
/**
 * `ThreadManagementService` with the one lookup the access gate makes before every tool that
 * acts as its caller: the calling thread, in the middle of a turn.
 */
const threadManagementMock = (
  service: Partial<ThreadManagementService["Service"]> = {},
): Layer.Layer<ThreadManagementService> =>
  Layer.mock(ThreadManagementService)({
    getThreadShell: (threadId) =>
      Effect.succeed(threadId === invocation.threadId ? liveThreadShell(threadId) : null),
    ...service,
  });

/** The send service's methods for a caller with no thread; these tests call as a thread. */
const unusedOutsideAgentSends = {
  outsideAgentReceiver: () => Effect.die("unused"),
  sendAsOutsideAgent: () => Effect.die("unused"),
  listParticipantsWithoutCaller: () => Effect.die("unused"),
};

const projectId = ProjectId.make("project:j5:mcp-handler");
const createdAt = DateTime.makeUnsafe("2026-08-30T16:00:00.000Z");

const projection = (threadId: ThreadId): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: threadId,
      projectId,
      title: `Title ${threadId}`,
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.6-sol",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdAt,
      deletedAt: null,
    },
    runs: [],
    subagents: [],
  }) as unknown as OrchestrationV2ThreadProjection;

const missingProjectId = ProjectId.make("project:j5:mcp-directory:gone");
/** The send tool claims attachments into the server's attachment store; none of these tests send one. */
const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "j5-mcp-handlers-",
}).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
/** A spawn on a linked machine needs these; tests of a spawn here never reach them. */
const noPeerSpawn = Layer.mergeAll(
  Layer.mock(PeerLinks)({}),
  Layer.mock(PeerMcpClient)({}),
  Layer.mock(PeerRegistryService)({}),
  SqlitePersistence.layerMemory,
);
const unusedLifecycleDependencies = Layer.mergeAll(
  noDocumentTextLayer,
  Layer.mock(A2AHomeRegistrar)({
    getHomeForThread: (threadId) => Effect.fail(new A2AHomeNotFoundError({ threadId })),
  }),
  Layer.mock(A2ALedger)({
    listProjectLedgers: () =>
      Effect.succeed([
        {
          id: LedgerProjectId.make("ledger:j5:mcp-directory"),
          name: "Directory project",
          createdAt: DateTime.formatIso(createdAt),
        },
      ]),
  }),
  Layer.mock(SpawnCompositionService)({}),
  threadManagementMock({}),
  Layer.mock(OrchestratorMcpService)({}),
  Layer.mock(AgentCrewInstanceService)({
    findMembership: () => Effect.succeed(null),
    listForCaptain: () => Effect.succeed([]),
  }),
  Layer.mock(ArchiveCrewService)({}),
  Layer.mock(CrewStopService)({}),
  Layer.mock(CrewProposalService)({}),
  peerDirectoryNoneLayer,
  Layer.mock(ProjectService)({
    getById: (id) =>
      Effect.succeed(
        id === missingProjectId
          ? Option.none()
          : Option.some({
              id,
              title: "Directory project",
              workspaceRoot: "/tmp/j5-mcp-directory",
              defaultModelSelection: null,
              scripts: [],
              createdAt: DateTime.formatIso(createdAt),
              updatedAt: DateTime.formatIso(createdAt),
              deletedAt: null,
            }),
      ),
  }),
  serverConfigLayer,
  Layer.mock(PeerRegistryService)({}),
  Layer.mock(ThreadRegistration)({}),
  agentPersonaEscalationsTestLayer(),
  agentPersonaDraftsTestLayer(),
);

it.effect("namespaces mutating-tool idempotency and sender identity from authenticated scope", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(Object.keys(J5Toolkit.tools).sort(), [
      "j5_archive_crew",
      "j5_clear_own_ask",
      "j5_crew_seat",
      "j5_list_participants",
      "j5_persona",
      "j5_playbook",
      "j5_playbook_holder",
      "j5_playbook_run",
      "j5_propose_crew",
      "j5_request_crew_member",
      "j5_send_message",
      "j5_spawn_agent",
      "j5_stop_crew",
    ]);
    const sends = yield* Ref.make<ReadonlyArray<SendMessageInput>>([]);
    const clears = yield* Ref.make<ReadonlyArray<ClearOwnAskInput>>([]);
    const participantId = ParticipantId.make("agent:j5:mcp-handler");
    const callerParticipantId = participantIdForThread(invocation.threadId);
    const multiMembershipRecipientId = ParticipantId.make("agent:j5:mcp-multi-membership-target");
    const sendService = Layer.succeed(
      A2ASendService,
      A2ASendService.of({
        ...unusedOutsideAgentSends,
        send: (input) =>
          input.to === multiMembershipRecipientId
            ? Effect.fail(
                new A2AHomeMembershipStateError({
                  threadId: invocation.threadId,
                  expectedProjectId: "project:j5:mcp-home",
                  expectedParticipantId: callerParticipantId,
                  activeHomes: ["project:j5:mcp-home", "project:j5:mcp-extra"],
                }),
              )
            : Ref.update(sends, (items) => [...items, input]).pipe(
                Effect.as({
                  messageId: LedgerMessageId.make("message:j5:mcp-handler"),
                  exchangeId: null,
                  exchangeState: "none" as const,
                  joinedExistingExchange: false,
                  durableAtSeq: 1,
                }),
              ),
        sendAsMachine: () => Effect.die("unused"),
        clearOwnAsk: (input) =>
          Ref.update(clears, (items) => [...items, input]).pipe(
            Effect.as({
              exchangeId: input.exchangeId,
              closureKind: "sender-cleared" as const,
              closedAt: input.acceptedAt,
              withdrawalQueued: false,
            }),
          ),
        listParticipants: () =>
          Effect.die(new Error("j5_send_message must not resolve the participant directory")),
      }),
    );
    const dependencies = Layer.mergeAll(
      sendService,
      Layer.mock(ParticipantPlacementService)({}),
      Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
      Layer.mock(OrchestratorV2)({}),
      unusedLifecycleDependencies,
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      SqlitePersistence.layerMemory,
    );
    const layer = J5ToolkitHandlersLive.pipe(
      Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
      Layer.provideMerge(dependencies),
    );

    yield* Effect.gen(function* () {
      const toolkit = yield* J5Toolkit;
      const call = (args: Schema.Json) =>
        toolkit
          .handle("j5_send_message", args)
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provideService(McpInvocationContext, scope),
          );
      const callClear = (exchangeId: ExchangeId, clientRequestId: string) =>
        toolkit
          .handle("j5_clear_own_ask", {
            exchange_id: exchangeId,
            client_request_id: clientRequestId,
          })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provideService(McpInvocationContext, scope),
          );
      const sendArguments = {
        to: participantId,
        message: "Idempotent MCP send",
        client_request_id: "shared-logical-request-1",
      };
      yield* call(sendArguments);
      yield* call(sendArguments);
      yield* call({
        to: participantId,
        message: "Omitted optional MCP fields stay absent.",
      });
      yield* call({
        to: participantId,
        message: "Null optional MCP fields stay absent.",
        client_request_id: null,
        expect_reply: null,
        exchange_id: null,
        intent: null,
        urgency: null,
      });
      const selfSend = yield* call({
        to: callerParticipantId,
        message: "This must be rejected before storage.",
      });
      assert.isTrue(selfSend.isFailure);
      const selfSendMessage = (selfSend.result as unknown as { readonly message: string }).message;
      assert.include(selfSendMessage, callerParticipantId);
      assert.include(selfSendMessage, "j5_list_participants");
      assert.include(selfSendMessage, "schedule_task");
      assert.notInclude(selfSendMessage, "Memo");
      const multiMembership = yield* call({
        to: multiMembershipRecipientId,
        message: "Preserve the sender membership error.",
      });
      assert.isTrue(multiMembership.isFailure);
      assert.deepInclude(multiMembership.result, {
        code: "A2AHomeMembershipStateError",
      });
      const multiMembershipMessage = (
        multiMembership.result as unknown as { readonly message: string }
      ).message;
      assert.include(multiMembershipMessage, "is registered as");
      assert.include(multiMembershipMessage, "but its active membership is");
      const captured = yield* Ref.get(sends);
      assert.lengthOf(captured, 4);
      assert.equal(captured[0]?.commandId, captured[1]?.commandId);
      assert.equal(
        captured[0]?.commandId,
        "command:j5:a2a:mcp:provider-session%3Aj5%3Amcp-handler:send_message:shared-logical-request-1",
      );
      assert.equal(captured[0]?.senderThreadId, invocation.threadId);
      for (const input of captured.slice(2)) {
        assert.notProperty(input, "expectReply");
        assert.notProperty(input, "exchangeId");
        assert.notProperty(input, "intent");
        assert.notProperty(input, "urgency");
      }
      const exchangeId = ExchangeId.make("exchange:j5:mcp-handler:clear");
      yield* callClear(exchangeId, "shared-logical-request-1");
      yield* callClear(exchangeId, "shared-logical-request-1");
      const capturedClears = yield* Ref.get(clears);
      assert.lengthOf(capturedClears, 2);
      assert.equal(capturedClears[0]?.commandId, capturedClears[1]?.commandId);
      assert.equal(
        capturedClears[0]?.commandId,
        "command:j5:a2a:mcp:provider-session%3Aj5%3Amcp-handler:clear_own_ask:shared-logical-request-1",
      );
      assert.notEqual(captured[0]?.commandId, capturedClears[0]?.commandId);
      assert.equal(capturedClears[0]?.senderThreadId, invocation.threadId);
      assert.equal(capturedClears[0]?.exchangeId, exchangeId);
    }).pipe(Effect.provide(layer));
  }),
);
it.effect(
  "checks a steer or restart against the caller's modes and a queued send against nothing",
  () =>
    Effect.gen(function* () {
      const ledgerProjectId = LedgerProjectId.make("project:j5:mcp-send-mode");
      const callerParticipantId = ParticipantId.make("agent:j5:mcp-send-mode-caller");
      const targetParticipantId = ParticipantId.make("agent:j5:mcp-send-mode-target");
      const personParticipantId = ParticipantId.make("human:mcp-send-mode");
      const targetThreadId = ThreadId.make("thread:j5:mcp-send-mode-target");
      const sends = yield* Ref.make<ReadonlyArray<SendMessageInput>>([]);
      const callerRuntimeMode = yield* Ref.make<RuntimeMode>("full-access");
      const remoteParticipantId = ParticipantId.make("agent:j5:a2a:thread:send-mode-remote");
      const peerLands = yield* Ref.make(false);
      const row = (
        participant: ParticipantDirectoryRow["participant"],
      ): ParticipantDirectoryRow => ({
        projectId: ledgerProjectId,
        participantId: participant.id,
        participant,
        archived: false,
        canReceiveMessage: participant.kind === "agent",
        canOpenExchange: true,
        acceptsUrgency: participant.kind === "human",
      });
      const dependencies = Layer.mergeAll(
        noDocumentTextLayer,
        agentPersonaEscalationsTestLayer(),
        agentPersonaDraftsTestLayer(),
        Layer.succeed(
          A2ASendService,
          A2ASendService.of({
            ...unusedOutsideAgentSends,
            send: (input) =>
              Ref.update(sends, (items) => [...items, input]).pipe(
                Effect.as({
                  messageId: LedgerMessageId.make("message:j5:mcp-send-mode"),
                  exchangeId: null,
                  exchangeState: "none" as const,
                  joinedExistingExchange: false,
                  durableAtSeq: 1,
                  ...(input.expectReply === true ? { ifAnsweredInThread: "withdraw hint" } : {}),
                }),
              ),
            sendAsMachine: () => Effect.die("unused"),
            clearOwnAsk: () => Effect.die("unused"),
            listParticipants: () =>
              Effect.succeed([
                row({ kind: "agent", id: callerParticipantId, threadId: invocation.threadId }),
                row({ kind: "agent", id: targetParticipantId, threadId: targetThreadId }),
                row({ kind: "human", id: personParticipantId }),
              ]),
          }),
        ),
        Layer.mock(ParticipantPlacementService)({}),
        Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
        Layer.mock(OrchestratorV2)({}),
        // The target runs in full access; the caller's mode is the variable.
        threadManagementMock({
          getThreadShell: (threadId) =>
            Ref.get(callerRuntimeMode).pipe(
              Effect.map((runtimeMode) =>
                threadId === invocation.threadId
                  ? liveThreadShell(threadId, { runtimeMode })
                  : threadId === targetThreadId
                    ? liveThreadShell(threadId)
                    : null,
              ),
            ),
        }),
        Layer.mock(A2AHomeRegistrar)({
          getHomeForThread: (threadId) => Effect.fail(new A2AHomeNotFoundError({ threadId })),
        }),
        Layer.mock(A2ALedger)({}),
        Layer.mock(SpawnCompositionService)({}),
        Layer.mock(OrchestratorMcpService)({}),
        Layer.mock(AgentCrewInstanceService)({}),
        Layer.mock(ArchiveCrewService)({}),
        Layer.mock(CrewStopService)({}),
        Layer.mock(CrewProposalService)({}),
        // One agent lives on a peer server, which may or may not land a message as asked.
        Layer.mock(PeerDirectory)({
          resolveAgent: (participantId) =>
            Effect.succeed({
              agents:
                participantId === remoteParticipantId
                  ? [
                      {
                        environmentId: "environment-home",
                        environmentLabel: "Home",
                        projectId: LedgerProjectId.make("project:home"),
                        projectTitle: "Home project",
                        participantId,
                        threadId: ThreadId.make("thread:send-mode-remote"),
                        displayName: "Remote builder",
                        archived: false,
                        canReceiveMessage: true,
                        available: null,
                        lastAvailableAt: null,
                      },
                    ]
                  : [],
              unreadPeers: [],
              selfName: "Work VM",
            }),
        }),
        Layer.mock(PeerRegistryService)({
          capabilities: () =>
            Ref.get(peerLands).pipe(Effect.map((landing) => (landing ? { landing } : {}))),
        }),
        Layer.mock(ProjectService)({}),
        serverConfigLayer,
        Layer.mock(ThreadRegistration)({}),
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
        SqlitePersistence.layerMemory,
      );
      const layer = J5ToolkitHandlersLive.pipe(
        Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
        Layer.provideMerge(dependencies),
      );

      yield* Effect.gen(function* () {
        const toolkit = yield* J5Toolkit;
        const call = (args: Schema.Json) =>
          toolkit
            .handle("j5_send_message", args)
            .pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.provideService(McpInvocationContext, scope),
            );
        const message = "Land this the way I asked.";

        assert.isFalse(
          (yield* call({ to: targetParticipantId, message, mode: "steer" })).isFailure,
        );
        assert.isFalse(
          (yield* call({ to: targetParticipantId, message, mode: "queue" })).isFailure,
        );
        assert.deepStrictEqual(
          (yield* Ref.get(sends)).map((send) => send.mode),
          ["steer", "queue"],
          "an asked-for queue is recorded, as the default is not queue",
        );

        const toPerson = yield* call({ to: personParticipantId, message, mode: "steer" });
        assert.isTrue(toPerson.isFailure);
        assert.include(JSON.stringify(toPerson.encodedResult), "reaches only an agent");

        yield* Ref.set(callerRuntimeMode, "approval-required");
        for (const mode of ["steer", "restart"] as const) {
          const refused = yield* call({ to: targetParticipantId, message, mode });
          assert.isTrue(refused.isFailure);
          assert.include(JSON.stringify(refused.encodedResult), "broader permissions than you do");
        }
        // A peer server checks its own agent's modes, so the caller's limit travels with the
        // message. A server too old to land a message as asked would queue it and say
        // nothing, so the tool refuses instead.
        const tooOld = yield* call({ to: remoteParticipantId, message, mode: "steer" });
        assert.isTrue(tooOld.isFailure);
        assert.include(JSON.stringify(tooOld.encodedResult), "Home runs a J5 version that cannot");
        yield* Ref.set(peerLands, true);
        assert.isFalse(
          (yield* call({ to: remoteParticipantId, message, mode: "restart" })).isFailure,
        );
        const remoteSend = (yield* Ref.get(sends)).at(-1)!;
        assert.equal(remoteSend.mode, "restart");
        assert.deepStrictEqual(remoteSend.modeLimit, {
          runtimeMode: "approval-required",
          interactionMode: "default",
        });
        // The same narrower caller may still send the message to wait its turn.
        assert.isFalse((yield* call({ to: targetParticipantId, message })).isFailure);
        assert.lengthOf(yield* Ref.get(sends), 4);

        // An ask about a refused persona is the agent's words alone; J5's record of the block
        // travels as data on the Inbox item, where the agent's text can't reach it.
        const escalationId = yield* (yield* AgentPersonaEscalations).record({
          callerParticipantId: participantIdForThread(invocation.threadId),
          personaId: "reviewer",
          code: "persona_disabled",
          summary: "Persona reviewer is disabled in this environment.",
          waivable: null,
          scope: null,
        });
        const notAnAsk = yield* call({
          to: targetParticipantId,
          message,
          escalation_id: escalationId,
        });
        assert.isTrue(notAnAsk.isFailure);
        assert.include(JSON.stringify(notAnAsk.encodedResult), "only on an ask to a person");
        const escalationAsk = yield* call({
          to: personParticipantId,
          message: "May reviewer run?",
          expect_reply: true,
          intent: "Re-enable reviewer?",
          urgency: "soon",
          escalation_id: escalationId,
        });
        assert.isFalse(escalationAsk.isFailure);
        // Only the Inbox button acts on this ask, so the agent is not told to withdraw it.
        assert.notInclude(JSON.stringify(escalationAsk.encodedResult), "ifAnsweredInThread");
        const ask = (yield* Ref.get(sends)).at(-1)!;
        assert.equal(ask.message, "May reviewer run?");
        // J5's record stays on the ask that opened the Inbox item, so a follow-up to another ask
        // can't carry it.
        const openAsk = ExchangeId.make("exchange:j5:mcp-send-mode:open-ask");
        const sentBefore = (yield* Ref.get(sends)).length;
        const followUp = yield* call({
          to: personParticipantId,
          message: "Any word on reviewer?",
          regarding: openAsk,
          escalation_id: escalationId,
        });
        assert.isTrue(followUp.isFailure);
        const followUpError = JSON.stringify(followUp.encodedResult);
        assert.include(followUpError, "can't go on a regarding follow-up to another ask");
        assert.include(
          followUpError,
          "new ask to the person with expect_reply=true, intent, urgency",
        );
        assert.lengthOf(yield* Ref.get(sends), sentBefore);
        // On a follow-up to the ask it already sits on, the id is dropped and the follow-up goes.
        yield* (yield* AgentPersonaEscalations).linkAsk({ escalationId, exchangeId: openAsk });
        assert.isFalse(
          (yield* call({
            to: personParticipantId,
            message: "Any word on reviewer?",
            regarding: openAsk,
            escalation_id: escalationId,
          })).isFailure,
        );
        assert.equal((yield* Ref.get(sends)).at(-1)!.regarding, openAsk);

        // An ask carrying a persona draft carries the draft's trusted summary, and only that.
        const { draftId } = yield* (yield* AgentPersonaDrafts).propose({
          proposerParticipantId: participantIdForThread(invocation.threadId),
          proposerThreadId: invocation.threadId,
          draft: {
            mode: "create",
            personaId: "release-notes",
            fields: {
              displayName: "Release Notes",
              description: "Writes release notes.",
              instructions: "Summarize the merged changes.",
              access: "read-only",
              modelRoute: [
                {
                  driver: ProviderDriverKind.make("codex"),
                  model: "gpt-5",
                  reasoningEffort: "high",
                },
              ],
            },
          },
        });
        const personAsk = {
          to: personParticipantId,
          message: "Save release-notes?",
          expect_reply: true,
          intent: "Save the release-notes persona?",
          urgency: "soon",
        } as const;
        const both = yield* call({
          ...personAsk,
          escalation_id: escalationId,
          persona_draft_id: draftId,
        });
        assert.isTrue(both.isFailure);
        assert.include(JSON.stringify(both.encodedResult), "not both");
        const plainAsk = yield* call(personAsk);
        assert.include(JSON.stringify(plainAsk.encodedResult), "withdraw hint");
        const draftAskResult = yield* call({ ...personAsk, persona_draft_id: draftId });
        assert.isFalse(draftAskResult.isFailure);
        assert.notInclude(JSON.stringify(draftAskResult.encodedResult), "ifAnsweredInThread");
        // J5's summary rides on the Inbox item, not in the agent's words.
        const draftAsk = (yield* Ref.get(sends)).at(-1)!;
        assert.equal(draftAsk.message, "Save release-notes?");
        // A draft never rides a follow-up to an ask it isn't on.
        const draftAskId = ExchangeId.make("exchange:j5:mcp-send-mode:draft-ask");
        const draftSentBefore = (yield* Ref.get(sends)).length;
        const draftFollowUp = yield* call({
          to: personParticipantId,
          message: "Revised draft attached.",
          regarding: draftAskId,
          persona_draft_id: draftId,
        });
        assert.isTrue(draftFollowUp.isFailure);
        assert.include(
          JSON.stringify(draftFollowUp.encodedResult),
          "persona_draft_id opens its own Inbox item, so it can't go on a regarding follow-up to another ask",
        );
        assert.lengthOf(yield* Ref.get(sends), draftSentBefore);
        // On a follow-up to the ask it already sits on, the id is dropped and the follow-up goes.
        yield* (yield* AgentPersonaDrafts).linkAsk({ draftId, exchangeId: draftAskId });
        assert.isFalse(
          (yield* call({
            to: personParticipantId,
            message: "Any thoughts on the draft?",
            regarding: draftAskId,
            persona_draft_id: draftId,
          })).isFailure,
        );
        assert.equal((yield* Ref.get(sends)).at(-1)!.regarding, draftAskId);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("keeps participant listing placement-read-only", () =>
  Effect.gen(function* () {
    const ledgerProjectId = LedgerProjectId.make("project:j5:mcp-placement-handler");
    const callerParticipantId = ParticipantId.make("agent:j5:mcp-placement-caller");
    const forkedParticipantId = ParticipantId.make("agent:j5:mcp-placement-forked");
    const personParticipantId = ParticipantId.make("human:placement-person");
    const displayParentId = ParticipantId.make("agent:j5:mcp-display-parent");
    const forkSourceId = ParticipantId.make("agent:j5:mcp-fork-source");
    const placementWrites = yield* Ref.make(0);
    const callerRow = {
      projectId: ledgerProjectId,
      participantId: callerParticipantId,
      participant: {
        kind: "agent" as const,
        id: callerParticipantId,
        threadId: invocation.threadId,
      },
      archived: false,
      canReceiveMessage: true,
      canOpenExchange: true,
      acceptsUrgency: false,
    } satisfies ParticipantDirectoryRow;
    const forkedRow = {
      projectId: ledgerProjectId,
      participantId: forkedParticipantId,
      participant: {
        kind: "agent" as const,
        id: forkedParticipantId,
        threadId: ThreadId.make("thread:j5:mcp-placement-forked"),
      },
      archived: false,
      canReceiveMessage: true,
      canOpenExchange: true,
      acceptsUrgency: false,
    } satisfies ParticipantDirectoryRow;
    const humanRow = {
      projectId: ledgerProjectId,
      participantId: personParticipantId,
      participant: { kind: "human" as const, id: personParticipantId },
      archived: false,
      canReceiveMessage: true,
      canOpenExchange: true,
      acceptsUrgency: true,
      // The server's owner, who has set their name.
      displayName: "Jackson Miller",
    } satisfies ParticipantDirectoryRow;
    const sendService = Layer.succeed(
      A2ASendService,
      A2ASendService.of({
        ...unusedOutsideAgentSends,
        send: () => Effect.die("j5_send_message is outside this placement-handler test"),
        clearOwnAsk: () => Effect.die("j5_clear_own_ask is outside this placement-handler test"),
        sendAsMachine: () => Effect.die("unused"),
        listParticipants: () => Effect.succeed([callerRow, forkedRow, humanRow]),
      }),
    );
    const placementService = Layer.mock(ParticipantPlacementService)({
      recordCreation: () =>
        Ref.update(placementWrites, (count) => count + 1).pipe(
          Effect.andThen(Effect.die("the read handler must not repair placement")),
        ),
      listParticipants: () =>
        Effect.succeed([
          {
            projectId: ledgerProjectId,
            participantId: callerParticipantId,
            participant: callerRow.participant,
            threadId: invocation.threadId,
            provenance: {
              kind: "spawned-by" as const,
              spawnedByParticipantId: displayParentId,
              source: "j5_spawn" as const,
            },
            placementParentId: displayParentId,
          },
          {
            projectId: ledgerProjectId,
            participantId: forkedParticipantId,
            participant: forkedRow.participant,
            threadId: forkedRow.participant.threadId,
            provenance: {
              kind: "forked-from" as const,
              sourceParticipantId: forkSourceId,
              source: "upstream_lineage" as const,
            },
            placementParentId: callerParticipantId,
          },
        ]),
    });
    const dependencies = Layer.mergeAll(
      sendService,
      placementService,
      Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
      Layer.mock(OrchestratorV2)({
        getShellSnapshot: () =>
          Effect.fail(new OrchestratorProjectionError({ threadId: invocation.threadId })),
      }),
      unusedLifecycleDependencies,
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
    );
    const layer = J5ToolkitHandlersLive.pipe(
      Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
      Layer.provideMerge(dependencies),
    );

    yield* Effect.gen(function* () {
      const toolkit = yield* J5Toolkit;
      const callList = () =>
        toolkit
          .handle("j5_list_participants", {})
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provideService(McpInvocationContext, scope),
          );
      const listed = yield* callList();
      const listedRows = (yield* decodeJ5ListParticipantsResult(listed.encodedResult)).participants;
      assert.deepStrictEqual(listedRows[0]?.provenance, {
        kind: "spawned-by",
        spawned_by_participant_id: displayParentId,
        source: "j5_spawn",
      });
      assert.equal(listedRows[0]?.self, true);
      assert.equal(listedRows[0]?.can_receive_message, false);
      assert.equal(listedRows[0]?.can_open_exchange, false);
      assert.equal(listedRows[0]?.placement_parent_id, displayParentId);
      // The caller, then the people, then the project's other agents.
      assert.deepStrictEqual(
        listedRows.map((row) => row.participant_id),
        [callerParticipantId, personParticipantId, forkedParticipantId],
      );
      assert.deepStrictEqual(listedRows[1]?.provenance, { kind: "not-applicable" });
      assert.equal(listedRows[1]?.placement_parent_id, null);
      assert.equal(listedRows[1]?.self, false);
      // An agent reads the owner's name where a person's row had none, and the row is otherwise
      // the one it always was: the same fields as any other row.
      assert.equal(listedRows[1]?.display_name, "Jackson Miller");
      assert.deepStrictEqual(listedRows[1]?.participant, {
        kind: "human",
        id: personParticipantId,
      });
      assert.deepStrictEqual(
        Object.keys(listedRows[1] ?? {}).toSorted(),
        Object.keys(listedRows[2] ?? {}).toSorted(),
      );
      assert.deepStrictEqual(listedRows[2]?.provenance, {
        kind: "forked-from",
        source_participant_id: forkSourceId,
        source: "upstream_lineage",
      });
      assert.equal(listedRows[2]?.placement_parent_id, callerParticipantId);
      assert.equal(listedRows[2]?.self, false);
      for (const camelCaseKey of forbiddenCamelCaseKeys) {
        assert.isFalse(hasKey(listed.encodedResult, camelCaseKey));
      }
      assert.equal(yield* Ref.get(placementWrites), 0);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("lists active and archived agent titles with one ambient shell snapshot", () =>
  Effect.gen(function* () {
    const ledgerProjectId = LedgerProjectId.make("ledger:j5:mcp-directory");
    const activeThreadId = ThreadId.make("thread:j5:mcp-directory:active");
    const archivedThreadId = ThreadId.make("thread:j5:mcp-directory:archived");
    const missingThreadId = ThreadId.make("thread:j5:mcp-directory:missing");
    const activeParticipantId = ParticipantId.make("agent:j5:mcp-directory:active");
    const archivedParticipantId = ParticipantId.make("agent:j5:mcp-directory:archived");
    const missingParticipantId = ParticipantId.make("agent:j5:mcp-directory:missing");
    const humanParticipantId = ParticipantId.make("human:j5:mcp-directory");
    const row = (participant: ParticipantDirectoryRow["participant"]): ParticipantDirectoryRow => ({
      projectId: ledgerProjectId,
      participantId: participant.id,
      participant,
      archived: false,
      canReceiveMessage: true,
      canOpenExchange: true,
      acceptsUrgency: participant.kind === "human",
    });
    const callerParticipantId = ParticipantId.make("agent:j5:mcp-directory:caller");
    const otherLedgerProjectId = LedgerProjectId.make("ledger:j5:mcp-directory:other");
    const emptyLedgerProjectId = LedgerProjectId.make("ledger:j5:mcp-directory:empty");
    const elsewhereParticipantId = ParticipantId.make("agent:j5:mcp-directory:elsewhere");
    const elsewhereThreadId = ThreadId.make("thread:j5:mcp-directory:elsewhere");
    const rows = [
      row({ kind: "agent", id: callerParticipantId, threadId: invocation.threadId }),
      row({ kind: "agent", id: activeParticipantId, threadId: activeThreadId }),
      row({ kind: "agent", id: archivedParticipantId, threadId: archivedThreadId }),
      row({ kind: "agent", id: missingParticipantId, threadId: missingThreadId }),
      row({ kind: "human", id: humanParticipantId }),
      // Another project's agent: listed only when that project is named.
      {
        ...row({ kind: "agent", id: elsewhereParticipantId, threadId: elsewhereThreadId }),
        projectId: otherLedgerProjectId,
      },
    ];
    const now = DateTime.makeUnsafe("2026-08-29T12:00:00.000Z");
    const modelSelection = {
      instanceId: invocation.providerInstanceId,
      model: "gpt-5.6-sol",
    } satisfies ModelSelection;
    const projectId = ProjectId.make("project:j5:mcp-directory");
    const shell = (input: {
      readonly id: ThreadId;
      readonly title: string;
      readonly archivedAt: DateTime.Utc | null;
      readonly settled?: boolean;
    }): OrchestrationV2ThreadShell => ({
      createdBy: "agent",
      creationSource: "mcp",
      id: input.id,
      projectId,
      title: input.title,
      providerInstanceId: invocation.providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: input.id,
      },
      forkedFrom: null,
      latestRunId: null,
      activeRunId: null,
      status: "idle",
      pendingRuntimeRequest: null,
      latestVisibleMessage: null,
      latestUserMessageAt: null,
      hasActionableProposedPlan: false,
      itemCount: 0,
      visibleItemCount: 0,
      createdAt: now,
      // The settled thread is the one touched last, so it lists first among the agents.
      updatedAt: input.settled === true ? DateTime.add(now, { minutes: 1 }) : now,
      archivedAt: input.archivedAt,
      settledOverride: input.settled === true ? "settled" : null,
      settledAt: input.settled === true ? now : null,
      deletedAt: null,
    });
    const activeShell = shell({
      id: activeThreadId,
      title: "Release reviewer",
      archivedAt: null,
    });
    const archivedShell = shell({
      id: archivedThreadId,
      title: "Archived researcher",
      archivedAt: now,
      settled: true,
    });
    const sendService = Layer.succeed(
      A2ASendService,
      A2ASendService.of({
        ...unusedOutsideAgentSends,
        send: () => Effect.die("unused"),
        clearOwnAsk: () => Effect.die("unused"),
        sendAsMachine: () => Effect.die("unused"),
        listParticipants: () => Effect.succeed(rows),
      }),
    );
    const shellSnapshotCalls = yield* Ref.make(0);
    const shellSnapshotThreadIds = yield* Ref.make<ReadonlyArray<ThreadId> | undefined>(undefined);
    const orchestrator = Layer.mock(OrchestratorV2)({
      getShellSnapshot: (options) =>
        Ref.set(shellSnapshotThreadIds, options?.threadIds).pipe(
          Effect.andThen(Ref.update(shellSnapshotCalls, (calls) => calls + 1)),
          Effect.as({
            schemaVersion: 2,
            snapshotSequence: 1,
            threads: [activeShell],
            archivedThreads: [archivedShell],
          }),
        ),
    });
    const layer = J5ToolkitHandlersLive.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          sendService,
          orchestrator,
          Layer.mock(ParticipantPlacementService)({
            // A project nobody has worked in yet has no ledger to place anything in.
            listParticipants: (projectId) =>
              projectId === emptyLedgerProjectId
                ? Effect.fail(new PlacementProjectNotFoundError({ projectId }))
                : Effect.succeed([]),
          }),
          Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
          unusedLifecycleDependencies,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
        ),
      ),
    );

    const call = (input: Schema.Json) =>
      Effect.gen(function* () {
        const toolkit = yield* J5Toolkit;
        return yield* toolkit
          .handle("j5_list_participants", input)
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provideService(McpInvocationContext, scope),
          );
      }).pipe(Effect.provide(layer));
    const list = (input: Schema.Json) =>
      call(input).pipe(
        Effect.flatMap((response) => decodeJ5ListParticipantsResult(response.encodedResult)),
      );
    const ids = (listing: typeof J5ListParticipantsResult.Type) =>
      listing.participants.map((participant) => participant.participant_id);
    const result = yield* call({});
    const directory = yield* decodeJ5ListParticipantsResult(result.encodedResult);
    assert.equal(yield* Ref.get(shellSnapshotCalls), 1);
    assert.deepStrictEqual(
      yield* Ref.get(shellSnapshotThreadIds),
      rows.flatMap((row) =>
        row.participant.kind === "agent" && row.projectId === ledgerProjectId
          ? [row.participant.threadId]
          : [],
      ),
    );
    assert.equal(directory.total, 5);
    assert.equal(directory.next_cursor, null);

    assert.deepStrictEqual(directory.participants, [
      {
        project_id: ledgerProjectId,
        project_title: "Directory project",
        participant_id: callerParticipantId,
        participant: { kind: "agent", id: callerParticipantId, thread_id: invocation.threadId },
        self: true,
        archived: false,
        can_receive_message: false,
        can_open_exchange: false,
        accepts_urgency: false,
        thread_id: invocation.threadId,
        // The link upstream's tools return: the thread in this environment, ready to mention.
        link: `<t3-thread://v2/environment:j5:mcp-handler/${invocation.threadId}>`,
        provenance: { kind: "unrecorded" },
        placement_parent_id: null,
        display_name: null,
      },
      {
        project_id: ledgerProjectId,
        project_title: "Directory project",
        participant_id: humanParticipantId,
        participant: { kind: "human", id: humanParticipantId },
        self: false,
        archived: false,
        can_receive_message: true,
        can_open_exchange: true,
        accepts_urgency: true,
        thread_id: null,
        link: null,
        provenance: { kind: "not-applicable" },
        placement_parent_id: null,
        display_name: null,
      },
      {
        project_id: ledgerProjectId,
        project_title: "Directory project",
        participant_id: archivedParticipantId,
        participant: { kind: "agent", id: archivedParticipantId, thread_id: archivedThreadId },
        self: false,
        archived: false,
        can_receive_message: true,
        can_open_exchange: true,
        accepts_urgency: false,
        thread_id: archivedThreadId,
        link: `<t3-thread://v2/environment:j5:mcp-handler/${archivedThreadId}>`,
        provenance: { kind: "unrecorded" },
        placement_parent_id: null,
        display_name: "Archived researcher",
      },
      {
        project_id: ledgerProjectId,
        project_title: "Directory project",
        participant_id: activeParticipantId,
        participant: { kind: "agent", id: activeParticipantId, thread_id: activeThreadId },
        self: false,
        archived: false,
        can_receive_message: true,
        can_open_exchange: true,
        accepts_urgency: false,
        thread_id: activeThreadId,
        link: `<t3-thread://v2/environment:j5:mcp-handler/${activeThreadId}>`,
        provenance: { kind: "unrecorded" },
        placement_parent_id: null,
        display_name: "Release reviewer",
      },
      {
        project_id: ledgerProjectId,
        project_title: "Directory project",
        participant_id: missingParticipantId,
        participant: { kind: "agent", id: missingParticipantId, thread_id: missingThreadId },
        self: false,
        archived: false,
        can_receive_message: true,
        can_open_exchange: true,
        accepts_urgency: false,
        thread_id: missingThreadId,
        link: `<t3-thread://v2/environment:j5:mcp-handler/${missingThreadId}>`,
        provenance: { kind: "unrecorded" },
        placement_parent_id: null,
        display_name: null,
      },
    ]);
    for (const camelCaseKey of forbiddenCamelCaseKeys) {
      assert.isFalse(hasKey(result.encodedResult, camelCaseKey));
    }

    const firstPage = yield* list({ limit: 2 });
    assert.deepStrictEqual(ids(firstPage), [callerParticipantId, humanParticipantId]);
    assert.equal(firstPage.next_cursor, 2);
    assert.equal(firstPage.total, 5);
    const lastPage = yield* list({ limit: 2, cursor: 4 });
    assert.deepStrictEqual(ids(lastPage), [missingParticipantId]);
    assert.equal(lastPage.next_cursor, null);

    assert.deepStrictEqual(
      ids(yield* list({ name_contains: "RELEASE" })),
      [callerParticipantId, humanParticipantId, activeParticipantId],
      "the name filter ignores case, and keeps the caller and the people",
    );
    assert.deepStrictEqual(ids(yield* list({ settled: true })), [
      callerParticipantId,
      humanParticipantId,
      archivedParticipantId,
    ]);
    assert.deepStrictEqual(ids(yield* list({ settled: false })), [
      callerParticipantId,
      humanParticipantId,
      activeParticipantId,
      missingParticipantId,
    ]);

    const elsewhere = yield* list({ project_id: otherLedgerProjectId });
    assert.deepStrictEqual(
      ids(elsewhere),
      [humanParticipantId, elsewhereParticipantId],
      "another project lists its own agents, and the people",
    );
    assert.deepStrictEqual(
      elsewhere.participants.map((row) => row.project_id),
      [otherLedgerProjectId, otherLedgerProjectId],
      "a person's row carries the project being listed, not the caller's",
    );
    assert.deepStrictEqual(
      ids(yield* list({ project_id: emptyLedgerProjectId })),
      [humanParticipantId],
      "a project with no agents yet lists the people",
    );
    const gone = yield* call({ project_id: LedgerProjectId.make(missingProjectId) });
    assert.isTrue(gone.isFailure);
    assert.include(JSON.stringify(gone.encodedResult), `no project ${missingProjectId}`);
  }),
);

it.effect("returns null display names when the ambient shell snapshot fails", () =>
  Effect.gen(function* () {
    const ledgerProjectId = LedgerProjectId.make("project:j5:mcp-directory:snapshot-failure");
    const agentParticipantId = ParticipantId.make("agent:j5:mcp-directory:snapshot-failure");
    const humanParticipantId = ParticipantId.make("human:j5:mcp-directory:snapshot-failure");
    const rows: ReadonlyArray<ParticipantDirectoryRow> = [
      {
        projectId: ledgerProjectId,
        participantId: agentParticipantId,
        participant: {
          kind: "agent",
          id: agentParticipantId,
          threadId: invocation.threadId,
        },
        archived: false,
        canReceiveMessage: true,
        canOpenExchange: true,
        acceptsUrgency: false,
      },
      {
        projectId: ledgerProjectId,
        participantId: humanParticipantId,
        participant: { kind: "human", id: humanParticipantId },
        archived: false,
        canReceiveMessage: true,
        canOpenExchange: true,
        acceptsUrgency: true,
      },
    ];
    const sendService = Layer.succeed(
      A2ASendService,
      A2ASendService.of({
        ...unusedOutsideAgentSends,
        send: () => Effect.die("unused"),
        clearOwnAsk: () => Effect.die("unused"),
        sendAsMachine: () => Effect.die("unused"),
        listParticipants: () => Effect.succeed(rows),
      }),
    );
    const shellSnapshotCalls = yield* Ref.make(0);
    const orchestrator = Layer.mock(OrchestratorV2)({
      getShellSnapshot: () =>
        Ref.update(shellSnapshotCalls, (calls) => calls + 1).pipe(
          Effect.andThen(
            Effect.fail(new OrchestratorProjectionError({ threadId: invocation.threadId })),
          ),
        ),
    });
    const layer = J5ToolkitHandlersLive.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          sendService,
          orchestrator,
          Layer.mock(ParticipantPlacementService)({
            listParticipants: () => Effect.succeed([]),
          }),
          Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
          unusedLifecycleDependencies,
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
        ),
      ),
    );

    const result = yield* Effect.gen(function* () {
      const toolkit = yield* J5Toolkit;
      return yield* toolkit
        .handle("j5_list_participants", {})
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(McpInvocationContext, scope),
        );
    }).pipe(Effect.provide(layer));
    const directory = yield* decodeJ5ListParticipantsResult(result.encodedResult);

    assert.equal(yield* Ref.get(shellSnapshotCalls), 1);
    assert.deepStrictEqual(
      directory.participants.map(({ display_name }) => display_name),
      [null, null],
    );
  }),
);

it.effect("preflights home before creation and records facts before the one stable brief", () =>
  Effect.gen(function* () {
    const ledgerProjectId = LedgerProjectId.make("project:j5:mcp-spawn");
    const projectTitle = "Release proof project";
    const callerParticipantId = ParticipantId.make("agent:j5:mcp-spawn-caller");
    const childParticipantId = ParticipantId.make("agent:j5:mcp-spawn-child");
    const failFacts = yield* Ref.make(false);
    const order = yield* Ref.make<ReadonlyArray<string>>([]);
    const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
    const facts = yield* Ref.make<
      ReadonlyArray<{
        readonly homeCommandId: string;
        readonly placementCommandId: string;
        readonly spawnedByParticipantId: ParticipantId;
        readonly threadId: ThreadId;
      }>
    >([]);
    const callerRow = {
      projectId: ledgerProjectId,
      participantId: callerParticipantId,
      participant: {
        kind: "agent" as const,
        id: callerParticipantId,
        threadId: invocation.threadId,
      },
      archived: false,
      canReceiveMessage: true,
      canOpenExchange: true,
      acceptsUrgency: false,
    } satisfies ParticipantDirectoryRow;
    const sendService = Layer.succeed(
      A2ASendService,
      A2ASendService.of({
        ...unusedOutsideAgentSends,
        send: () => Effect.die("j5_send_message is outside this spawn test"),
        clearOwnAsk: () => Effect.die("j5_clear_own_ask is outside this spawn test"),
        sendAsMachine: () => Effect.die("unused"),
        listParticipants: () => Effect.succeed([callerRow]),
      }),
    );
    const homeService = Layer.mock(A2AHomeRegistrar)({
      getHomeForThread: () =>
        Effect.succeed({ projectId: ledgerProjectId, participantId: callerParticipantId }),
    });
    const ledger = Layer.mock(A2ALedger)({
      readProjectLedger: () =>
        Effect.succeed({
          id: ledgerProjectId,
          name: projectTitle,
          createdAt: DateTime.formatIso(createdAt),
        }),
    });
    const composition = Layer.mock(SpawnCompositionService)({
      recordFacts: (input) =>
        Ref.get(failFacts).pipe(
          Effect.flatMap((fail) =>
            fail
              ? Effect.fail(
                  new PlacementStorageError({
                    operation: "record spawn facts",
                    cause: new Error("injected placement failure"),
                  }),
                )
              : Effect.all(
                  [
                    Ref.update(order, (items) => [...items, "facts"]),
                    Ref.update(facts, (items) => [
                      ...items,
                      {
                        homeCommandId: input.homeCommandId,
                        placementCommandId: input.placementCommandId,
                        spawnedByParticipantId:
                          input.provenance.kind === "spawned-by"
                            ? input.provenance.spawnedByParticipantId
                            : callerParticipantId,
                        threadId: input.threadId,
                      },
                    ]),
                  ],
                  { discard: true },
                ).pipe(
                  Effect.as({
                    home: { projectId: ledgerProjectId, participantId: childParticipantId },
                    placement: {
                      projectId: ledgerProjectId,
                      participantId: childParticipantId,
                      provenance: {
                        kind: "spawned-by" as const,
                        spawnedByParticipantId: callerParticipantId,
                        source: "j5_spawn" as const,
                      },
                      placementParentId: callerParticipantId,
                      createdEventSeq: 1,
                      updatedEventSeq: 1,
                    },
                  }),
                ),
          ),
        ),
    });
    const threadManagement = threadManagementMock({
      // Someone else's messages reached the new thread before and after its brief.
      getThreadRecords: (threadId) =>
        Ref.get(commands).pipe(
          Effect.map((dispatched) => {
            const brief = dispatched.find(
              (command) => command.type === "message.dispatch" && command.threadId === threadId,
            );
            return brief?.type !== "message.dispatch"
              ? projection(threadId)
              : ({
                  ...projection(threadId),
                  runs: [
                    { id: RunId.make("run:someone-before"), userMessageId: "message:before" },
                    { id: RunId.make("run:brief"), userMessageId: brief.messageId },
                    { id: RunId.make("run:someone-after"), userMessageId: "message:after" },
                  ],
                } as never);
          }),
        ),
      dispatch: (command) =>
        command.type === "thread.create" && String(command.commandId).includes("spawn-rejected")
          ? Effect.fail(
              new OrchestratorCommandPreviouslyRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                detail: "injected rejected creation",
              }),
            )
          : Effect.all(
              [
                Ref.update(commands, (items) => [...items, command]),
                Ref.update(order, (items) => [...items, command.type]),
              ],
              { discard: true },
            ).pipe(Effect.as({ events: [], effects: [] } as never)),
    });
    const capabilitySearches: Array<string | undefined> = [];
    const orchestrator = Layer.mock(OrchestratorMcpService)({
      capabilities: (_scope, input) =>
        Effect.suspend(() => {
          capabilitySearches.push(input?.search);
          return Effect.succeed({
            parentThreadId: invocation.threadId,
            inheritedProviderInstanceId: invocation.providerInstanceId,
            inheritedModel: "gpt-5.6-sol",
            runtimeMode: "full-access",
            interactionMode: "default",
            providers: [
              {
                providerInstanceId: ProviderInstanceId.make("codex-luna"),
                driverKind: ProviderDriverKind.make("codex"),
                displayName: "Codex Luna",
                models: [
                  {
                    id: "gpt-5.6-luna",
                    label: "GPT-5.6 Luna",
                    options: [{ id: "reasoningEffort", values: ["medium", "high"] }],
                  },
                  {
                    id: "grok-custom-optionless",
                    label: "Grok Custom Optionless",
                  },
                ],
                canRunChildTask: true,
                canRunCrossProviderChildTask: true,
                constraints: [],
              },
            ],
            features: {
              appOwnedSubagents: true,
              asyncPolling: true,
              cancellation: true,
              batchThreadCreation: true,
              threadManagement: true,
              incrementalThreadRead: true,
              scheduledTasks: true,
              maxBatchThreads: 8,
            },
          });
        }),
    });
    const dependencies = Layer.mergeAll(
      noDocumentTextLayer,
      sendService,
      homeService,
      ledger,
      composition,
      threadManagement,
      orchestrator,
      Layer.mock(ParticipantPlacementService)({}),
      Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      permissiveCrewMemberModels,
      agentPersonaEscalationsTestLayer(),
      agentPersonaDraftsTestLayer(),
      Layer.mock(AgentCrewInstanceService)({ findMembership: () => Effect.succeed(null) }),
      Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
      Layer.mock(ArchiveCrewService)({}),
      Layer.mock(CrewStopService)({}),
      Layer.mock(CrewProposalService)({}),

      Layer.mock(ThreadRegistration)({
        ensureRegistered: () =>
          Effect.succeed({ projectId: ledgerProjectId, participantId: callerParticipantId }),
      }),
      Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "/tmp/j5-mcp-named-projects" }),
      Layer.mock(ProjectService)({}),
      serverConfigLayer,
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
    );
    const layer = J5ToolkitHandlersLive.pipe(
      Layer.provideMerge(noPeerSpawn),
      Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
      Layer.provideMerge(dependencies),
    );

    yield* Effect.gen(function* () {
      const toolkit = yield* J5Toolkit;
      const call = (args: Schema.Json) =>
        toolkit
          .handle("j5_spawn_agent", args)
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provideService(McpInvocationContext, scope),
          );
      const args = {
        workspace: { type: "shared" as const },
        brief: "Prove the post-#18 verb slice and report the result.",
        title: "Verb slice prover",
        provider: ProviderInstanceId.make("codex-luna"),
        model: "gpt-5.6-luna",
        reasoning: "high",
        client_request_id: "spawn-peer-1",
      } satisfies J5SpawnAgentInput;
      const first = yield* call(args);
      const replay = yield* call(args);
      assert.isFalse(first.isFailure);
      assert.deepStrictEqual(replay.result, first.result);
      assert.deepStrictEqual(first.result, {
        participant_id: childParticipantId,
        thread_id: (first.result as { readonly thread_id: ThreadId }).thread_id,
        link: `<t3-thread://v2/environment:j5:mcp-handler/${(first.result as { readonly thread_id: ThreadId }).thread_id}>`,
        // The brief's own run, found by its message, not the first or the newest.
        run_id: RunId.make("run:brief"),
        project_id: ledgerProjectId,
        project_title: projectTitle,
        placement: {
          placement_parent_id: callerParticipantId,
          provenance: {
            kind: "spawned-by",
            spawned_by_participant_id: callerParticipantId,
            source: "j5_spawn",
          },
        },
      });
      assert.deepStrictEqual(yield* Ref.get(order), [
        "thread.create",
        "facts",
        "message.dispatch",
        "thread.create",
        "facts",
        "message.dispatch",
      ]);
      const capturedCommands = yield* Ref.get(commands);
      assert.equal(capturedCommands[0]?.commandId, capturedCommands[2]?.commandId);
      assert.equal(capturedCommands[1]?.commandId, capturedCommands[3]?.commandId);
      const capturedFacts = yield* Ref.get(facts);
      assert.deepStrictEqual(capturedFacts[1], capturedFacts[0]);
      const create = capturedCommands[0];
      assert.equal(create?.type, "thread.create");
      if (create?.type === "thread.create") {
        assert.notProperty(create, "parentThreadId");
        assert.equal(create.title, args.title);
        assert.deepStrictEqual(create.modelSelection, {
          instanceId: ProviderInstanceId.make("codex-luna"),
          model: "gpt-5.6-luna",
          options: [{ id: "reasoningEffort", value: "high" }],
        });
      }
      const firstTurn = capturedCommands[1];
      assert.equal(firstTurn?.type, "message.dispatch");
      if (firstTurn?.type === "message.dispatch") {
        assert.equal(
          firstTurn.text,
          `<j5_spawn_context>\nPlatform-provided identity facts:\nparticipant_id: ${childParticipantId}\nproject_id: ${ledgerProjectId}\nproject_title: ${projectTitle}\nspawned_by: ${callerParticipantId}\nspawner_thread_id: ${invocation.threadId}\n</j5_spawn_context>\n\n<spawner_brief>\n${args.brief}\n</spawner_brief>`,
        );
      }
      const replayTurn = capturedCommands[3];
      assert.equal(replayTurn?.type, "message.dispatch");
      if (firstTurn?.type === "message.dispatch" && replayTurn?.type === "message.dispatch") {
        assert.equal(replayTurn.commandId, firstTurn.commandId);
        assert.equal(replayTurn.messageId, firstTurn.messageId);
        assert.equal(replayTurn.text, firstTurn.text);
      }
      assert.equal(capturedFacts[0]?.spawnedByParticipantId, callerParticipantId);
      // orchestrator_capabilities lists a short set by default; a spawn searches the whole catalog.
      assert.equal(capabilitySearches[0], "gpt-5.6-luna");
      const invalidReasoning = yield* call({
        ...args,
        reasoning: "ultra",
        client_request_id: "spawn-invalid-reasoning",
      });
      assert.isTrue(invalidReasoning.isFailure);
      assert.include(
        (invalidReasoning.result as unknown as { readonly message: string }).message,
        "Reasoning ultra is not listed",
      );
      assert.lengthOf(yield* Ref.get(commands), 4);

      const optionless = yield* call({
        ...args,
        model: "grok-custom-optionless",
        client_request_id: "spawn-optionless-model",
      });
      assert.isTrue(optionless.isFailure);
      assert.include(
        (optionless.result as unknown as { readonly message: string }).message,
        "Model grok-custom-optionless on provider codex-luna has no reasoning option",
      );
      assert.lengthOf(yield* Ref.get(commands), 4);

      const rejected = yield* call({
        ...args,
        client_request_id: "spawn-rejected-create",
      });
      assert.isTrue(rejected.isFailure);
      assert.include(
        (rejected.result as unknown as { readonly message: string }).message,
        "fresh client_request_id; the rejected key is permanently bound",
      );
      assert.lengthOf(yield* Ref.get(commands), 4);

      yield* Ref.set(failFacts, true);
      const orphaned = yield* call({
        ...args,
        client_request_id: "spawn-facts-fail",
      });
      assert.isTrue(orphaned.isFailure);
      const orphanedMessage = (orphaned.result as unknown as { readonly message: string }).message;
      assert.include(orphanedMessage, "visible orphan without committed home/placement facts");
      assert.include(orphanedMessage, "after A9 lifecycle support lands");
      assert.lengthOf(yield* Ref.get(commands), 5);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("refuses spawn before thread creation when the caller is a Subagent", () =>
  Effect.gen(function* () {
    const dispatches = yield* Ref.make(0);
    const dependencies = Layer.mergeAll(
      noDocumentTextLayer,
      Layer.mock(A2AHomeRegistrar)({
        getHomeForThread: (threadId) => Effect.fail(new A2AHomeNotFoundError({ threadId })),
      }),
      Layer.mock(A2ALedger)({}),
      Layer.mock(A2ASendService)({}),
      Layer.mock(SpawnCompositionService)({}),
      Layer.mock(ParticipantPlacementService)({}),
      Layer.mock(OrchestratorMcpService)({}),
      peerDirectoryNoneLayer,
      threadManagementMock({
        dispatch: () => Ref.update(dispatches, (count) => count + 1).pipe(Effect.as({} as never)),
      }),
      Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      permissiveCrewMemberModels,
      agentPersonaEscalationsTestLayer(),
      agentPersonaDraftsTestLayer(),
      Layer.mock(AgentCrewInstanceService)({ findMembership: () => Effect.succeed(null) }),
      Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
      Layer.mock(ArchiveCrewService)({}),
      Layer.mock(CrewStopService)({}),
      Layer.mock(CrewProposalService)({}),

      // Registration answers null for a thread that is never a participant.
      Layer.mock(ThreadRegistration)({ ensureRegistered: () => Effect.succeed(null) }),
      Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "/tmp/j5-mcp-named-projects" }),
      Layer.mock(ProjectService)({}),
      serverConfigLayer,
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
    );
    const layer = J5ToolkitHandlersLive.pipe(
      Layer.provideMerge(noPeerSpawn),
      Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
      Layer.provideMerge(dependencies),
    );

    yield* Effect.gen(function* () {
      const toolkit = yield* J5Toolkit;
      const result = yield* toolkit
        .handle("j5_spawn_agent", {
          workspace: { type: "shared" as const },
          brief: "This must never start.",
          title: "Never starts",
          provider: ProviderInstanceId.make("codex-luna"),
          model: "gpt-5.6-luna",
          reasoning: "high",
        })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(McpInvocationContext, scope),
        );
      assert.isTrue(result.isFailure);
      assert.include(
        (result.result as unknown as { readonly message: string }).message,
        "is a Subagent and is not an agent-to-agent participant",
      );
      assert.equal(yield* Ref.get(dispatches), 0);
    }).pipe(Effect.provide(layer));
  }),
);

const personaProvider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{ readonly slug: string; readonly options: ReadonlyArray<string> }>,
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-09-09T00:00:00Z",
  availability: "available",
  slashCommands: [],
  skills: [],
  models: models.map((model) => ({
    slug: model.slug,
    name: model.slug,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: driver === "codex" ? "reasoningEffort" : "effort",
          label: "Reasoning",
          type: "select",
          options: model.options.map((id) => ({ id, label: id })),
        },
      ],
    },
  })),
});

const personaCapabilityProvider = (provider: ServerProvider) => ({
  providerInstanceId: provider.instanceId,
  driverKind: provider.driver,
  displayName: String(provider.instanceId),
  models: provider.models.map((model) => ({
    id: model.slug,
    label: model.name,
    options: model.capabilities?.optionDescriptors?.map((descriptor) => ({
      id: descriptor.id,
      values:
        descriptor.type === "select"
          ? descriptor.options.map((option) => option.id)
          : [false, true],
    })),
  })),
  canRunChildTask: true,
  canRunCrossProviderChildTask: true,
  constraints: [],
});

it.effect("spawns a saved agent as a Peer Agent only within its declared routes", () =>
  Effect.gen(function* () {
    const ledgerProjectId = LedgerProjectId.make("project:j5:mcp-spawn-persona");
    const personaCallerRuntimeMode = yield* Ref.make<RuntimeMode>("full-access");
    // What a person typed to start the caller's running turn, if anything.
    const personTurn = yield* Ref.make<string | null>(null);
    const callerParticipantId = ParticipantId.make("agent:j5:mcp-spawn-persona-caller");
    const childParticipantId = ParticipantId.make("agent:j5:mcp-spawn-persona-child");
    const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
    const codex = personaProvider("codex", "codex", [
      { slug: "gpt-5.6-terra", options: ["medium", "high"] },
      { slug: "gpt-5.6-sol", options: ["high"] },
    ]);
    const claudeWithLevels = personaProvider("claudeAgent", "claudeAgent", [
      { slug: "claude-opus-5", options: ["high"] },
    ]);
    const claude: ServerProvider = {
      ...claudeWithLevels,
      models: [
        ...claudeWithLevels.models,
        {
          slug: "claude-haiku-4-5",
          name: "claude-haiku-4-5",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              { id: "thinking", label: "Thinking", type: "boolean", currentValue: true },
            ],
          },
        },
      ],
    };
    const personaProviders = yield* Ref.make<ReadonlyArray<ServerProvider>>([codex, claude]);
    const callerRow = {
      projectId: ledgerProjectId,
      participantId: callerParticipantId,
      participant: {
        kind: "agent" as const,
        id: callerParticipantId,
        threadId: invocation.threadId,
      },
      archived: false,
      canReceiveMessage: true,
      canOpenExchange: true,
      acceptsUrgency: false,
    } satisfies ParticipantDirectoryRow;
    const dependencies = Layer.mergeAll(
      noDocumentTextLayer,
      Layer.mock(A2ASendService)({ listParticipants: () => Effect.succeed([callerRow]) }),
      Layer.mock(A2AHomeRegistrar)({
        getHomeForThread: () =>
          Effect.succeed({ projectId: ledgerProjectId, participantId: callerParticipantId }),
      }),
      Layer.mock(A2ALedger)({
        readProjectLedger: () =>
          Effect.succeed({
            id: ledgerProjectId,
            name: "Persona",
            createdAt: DateTime.formatIso(createdAt),
          }),
      }),
      Layer.mock(SpawnCompositionService)({
        recordFacts: (input) =>
          Effect.succeed({
            home: { projectId: ledgerProjectId, participantId: childParticipantId },
            placement: {
              projectId: ledgerProjectId,
              participantId: childParticipantId,
              provenance: input.provenance,
              // An outside agent is in no project, so it is nobody's placement parent.
              placementParentId:
                input.provenance.kind === "spawned-by" && input.outsideSpawnerName === undefined
                  ? input.provenance.spawnedByParticipantId
                  : null,
              createdEventSeq: 1,
              updatedEventSeq: 1,
            },
          }),
      }),
      threadManagementMock({
        getThreadRecords: (threadId) =>
          Effect.all([
            Ref.get(commands),
            Ref.get(personaCallerRuntimeMode),
            Ref.get(personTurn),
          ]).pipe(
            Effect.map(([all, runtimeMode, typed]) => {
              const create = all.find(
                (command) => command.type === "thread.create" && command.threadId === threadId,
              );
              if (create?.type === "thread.create")
                return {
                  ...projection(threadId),
                  thread: { ...projection(threadId).thread, ...create, id: threadId },
                };
              if (threadId !== invocation.threadId) return projection(threadId);
              const messageId = MessageId.make("caller-turn-message");
              return {
                ...projection(threadId),
                thread: { ...projection(threadId).thread, runtimeMode },
                runs:
                  typed === null
                    ? []
                    : [
                        {
                          id: "caller-run",
                          ordinal: 1,
                          status: "running",
                          userMessageId: messageId,
                        },
                      ],
                messages:
                  typed === null
                    ? []
                    : [
                        {
                          id: messageId,
                          role: "user",
                          createdBy: "user",
                          creationSource: "web",
                          text: typed,
                        },
                      ],
              } as never;
            }),
          ),
        getThreadShell: (threadId) =>
          Ref.get(personaCallerRuntimeMode).pipe(
            Effect.map((runtimeMode) =>
              threadId === invocation.threadId ? liveThreadShell(threadId, { runtimeMode }) : null,
            ),
          ),
        dispatch: (command) =>
          Ref.update(commands, (items) => [...items, command]).pipe(
            Effect.as({ events: [], effects: [] } as never),
          ),
      }),
      Layer.mock(OrchestratorMcpService)({
        capabilities: () =>
          Effect.succeed({
            parentThreadId: invocation.threadId,
            inheritedProviderInstanceId: invocation.providerInstanceId,
            inheritedModel: "gpt-5.6-sol",
            runtimeMode: "full-access",
            interactionMode: "default",
            providers: [personaCapabilityProvider(codex), personaCapabilityProvider(claude)],
            features: {
              appOwnedSubagents: true,
              asyncPolling: true,
              cancellation: true,
              batchThreadCreation: true,
              threadManagement: true,
              incrementalThreadRead: true,
              scheduledTasks: true,
              maxBatchThreads: 8,
            },
          }),
      }),
      Layer.mock(ProviderRegistry)({ getProviders: Ref.get(personaProviders) }),
      permissiveCrewMemberModels,
      agentPersonaEscalationsTestLayer(),
      agentPersonaDraftsTestLayer(),
      Layer.mock(AgentCrewInstanceService)({ findMembership: () => Effect.succeed(null) }),
      Layer.mock(ParticipantPlacementService)({}),
      Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
      Layer.mock(ArchiveCrewService)({}),
      Layer.mock(CrewStopService)({}),
      Layer.mock(CrewProposalService)({}),
      Layer.mock(ThreadRegistration)({
        ensureRegistered: () =>
          Effect.succeed({ projectId: ledgerProjectId, participantId: callerParticipantId }),
      }),

      Layer.mock(ManagedProjectFolders)({
        namedProjectsRoot: "/tmp/j5-mcp-named-projects",
        // Only the "No project" project gives a thread a folder of its own.
        folderForThread: () => Effect.succeedNone,
      }),
      Layer.mock(ProjectService)({
        getById: (id) =>
          Effect.succeedSome({
            id,
            title: "Persona",
            workspaceRoot: "/tmp/j5-mcp-spawn-persona",
            defaultModelSelection: null,
            scripts: [],
            createdAt: DateTime.formatIso(createdAt),
            updatedAt: DateTime.formatIso(createdAt),
            deletedAt: null,
          }),
      }),
      personaLibraryLayer("j5-mcp-spawn-persona-", launchablePersonas),
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
    const layer = J5ToolkitHandlersLive.pipe(
      Layer.provideMerge(noPeerSpawn),
      Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
      Layer.provideMerge(dependencies),
    );

    yield* Effect.gen(function* () {
      const toolkit = yield* J5Toolkit;
      const call = (args: Schema.Json, caller: McpInvocationScope = scope) =>
        toolkit
          .handle("j5_spawn_agent", args)
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provideService(McpInvocationContext, caller),
          );
      const failureMessage = (response: { readonly result: unknown }) =>
        (response.result as { readonly message: string }).message;
      const createdThreads = () =>
        Ref.get(commands).pipe(
          Effect.map((items) =>
            items.flatMap((command) => (command.type === "thread.create" ? [command] : [])),
          ),
        );
      const briefs = () =>
        Ref.get(commands).pipe(
          Effect.map((items) =>
            items.flatMap((command) => (command.type === "message.dispatch" ? [command] : [])),
          ),
        );
      const scout = {
        workspace: { type: "shared" as const },
        brief: "Collect evidence about the auth flow and report back.",
        title: "Auth scout",
        persona: "scout",
        provider: ProviderInstanceId.make("codex"),
        model: "gpt-5.6-terra",
        reasoning: "high",
        client_request_id: "spawn-persona-primary",
      } satisfies J5SpawnAgentInput;

      const primary = yield* call(scout);
      assert.isFalse(primary.isFailure, failureMessage(primary));
      const created = yield* createdThreads();
      assert.lengthOf(created, 1);
      const assignment = created[0]!.agentPersonaAssignment;
      assert.isDefined(assignment);
      assert.equal(assignment?.personaId, "scout");
      assert.equal(assignment?.displayName, "Scout");
      assert.equal(assignment?.resolvedRoute, "primary");
      assert.equal(assignment?.resolvedDriver, "codex");
      assert.equal(assignment?.authorityPolicy, "read-only");
      assert.match(assignment?.definitionDigest ?? "", /^[a-f0-9]{64}$/);
      const expectedSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.6-terra",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      assert.deepStrictEqual(created[0]!.modelSelection, expectedSelection);
      assert.deepStrictEqual(assignment?.resolvedModelSelection, expectedSelection);
      assert.equal(created[0]!.runtimeMode, "approval-required");
      assert.deepStrictEqual((yield* briefs())[0]!.modelSelection, expectedSelection);

      const fallback = yield* call({
        ...scout,
        provider: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5",
        client_request_id: "spawn-persona-fallback",
      });
      assert.isFalse(fallback.isFailure, failureMessage(fallback));
      const fallbackCreate = (yield* createdThreads())[1]!;
      assert.equal(fallbackCreate.agentPersonaAssignment?.resolvedRoute, "fallback");
      assert.equal(fallbackCreate.agentPersonaAssignment?.resolvedDriver, "claudeAgent");
      assert.deepStrictEqual(fallbackCreate.modelSelection, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5",
        options: [{ id: "effort", value: "high" }],
      });

      const plain = yield* call({
        workspace: { type: "shared" as const },
        brief: "No saved agent here.",
        title: "Plain agent",
        provider: ProviderInstanceId.make("codex"),
        model: "gpt-5.6-sol",
        reasoning: "high",
        client_request_id: "spawn-persona-plain",
      });
      assert.isFalse(plain.isFailure, failureMessage(plain));
      const plainCreate = (yield* createdThreads())[2]!;
      assert.notProperty(plainCreate, "agentPersonaAssignment");
      assert.equal(plainCreate.runtimeMode, "full-access");

      const commandCount = (yield* Ref.get(commands)).length;
      const outOfRoute = yield* call({
        ...scout,
        reasoning: "medium",
        client_request_id: "spawn-persona-out-of-route",
      });
      assert.isTrue(outOfRoute.isFailure);
      assert.include(failureMessage(outOfRoute), "Agent scout allows only");
      assert.include(failureMessage(outOfRoute), "outside its declared routes");
      assert.include(failureMessage(outOfRoute), "omit them to let the server choose");

      // A route always names a level, so a persona never runs without one and none is inferred.
      const { reasoning: _reasoning, ...scoutWithoutReasoning } = scout;
      const noLevelOnRoute = yield* call({
        ...scoutWithoutReasoning,
        client_request_id: "spawn-persona-no-level-on-route",
      });
      assert.isTrue(noLevelOnRoute.isFailure);
      assert.include(failureMessage(noLevelOnRoute), "needs a reasoning level");
      const modelWithoutLevels = yield* call({
        ...scoutWithoutReasoning,
        provider: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5",
        client_request_id: "spawn-persona-model-without-levels",
      });
      assert.isTrue(modelWithoutLevels.isFailure);
      assert.include(failureMessage(modelWithoutLevels), "Agent scout allows only");
      assert.include(
        failureMessage(modelWithoutLevels),
        "claudeAgent claude-haiku-4-5 (no reasoning) is outside its declared routes",
      );

      const unenforceable = yield* call({
        ...scout,
        persona: "builder",
        provider: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-5",
        client_request_id: "spawn-persona-unenforceable",
      });
      assert.isTrue(unenforceable.isFailure);
      assert.include(
        failureMessage(unenforceable),
        "cannot enforce its workspace-write permissions on claudeAgent",
      );

      const unknown = yield* call({
        ...scout,
        persona: "nobody",
        client_request_id: "spawn-persona-unknown",
      });
      assert.isTrue(unknown.isFailure);
      // Every persona launch path gives the same code and text for the same block.
      assert.equal((unknown.result as { readonly code: string }).code, "persona_not_found");
      assert.include(
        failureMessage(unknown),
        "[persona_not_found] Unknown persona nobody in this environment.",
      );
      assert.include(
        failureMessage(unknown),
        "Never recreate a blocked persona as a custom worker",
      );
      assert.lengthOf(yield* Ref.get(commands), commandCount);

      // A persona that declares full access spawns with the ordinary full-access mode.
      const library = yield* makeAgentPersonaLibrary;
      yield* library.importFiles({
        files: [
          {
            name: "operator.yaml",
            content: toYaml({
              ...BUILT_IN_AGENT_PERSONAS.scout,
              id: "operator",
              displayName: "Operator",
              authority: { defaultPolicy: "full-access", allowedPolicies: ["full-access"] },
              modelRoute: BUILT_IN_AGENT_PERSONAS.scout.modelRoute.map((target) => ({ ...target })),
            }),
          },
        ],
        replaceExisting: false,
      });
      const operator = yield* call({
        ...scout,
        persona: "operator",
        client_request_id: "spawn-persona-full-access",
      });
      assert.isFalse(operator.isFailure, failureMessage(operator));
      const operatorCreate = (yield* createdThreads()).at(-1)!;
      assert.equal(operatorCreate.agentPersonaAssignment?.authorityPolicy, "full-access");
      assert.equal(operatorCreate.runtimeMode, "full-access");
      const operatorPolicy = yield* resolveAgentPersonaRuntime(
        {
          agentPersonaAssignment: operatorCreate.agentPersonaAssignment!,
          runtimeMode: operatorCreate.runtimeMode,
        },
        library,
      );
      assert.equal(operatorPolicy.runtimeMode, "full-access");
      assert.notProperty(operatorPolicy, "sandboxPolicy");
      assert.notProperty(operatorPolicy, "approvalPolicy");

      // An agent may not pick a persona with more access than it runs with itself.
      yield* Ref.set(personaCallerRuntimeMode, "approval-required");
      const createdBeforeAgentPick = (yield* createdThreads()).length;
      const agentPick = yield* call({
        ...scout,
        persona: "operator",
        client_request_id: "spawn-persona-agent-pick",
      });
      assert.isTrue(agentPick.isFailure);
      assert.include(
        failureMessage(agentPick),
        "it would run with Full access, which is broader than the Supervised its caller runs with",
      );
      assert.include(failureMessage(agentPick), "@persona:operator");
      assert.lengthOf(yield* createdThreads(), createdBeforeAgentPick);

      // A persona the person picked with @persona sets its permission mode, above the caller's
      // own if it says so. The caller may still choose a narrower interaction mode, and may not
      // choose the permissions.
      yield* Ref.set(personTurn, "Spawn @persona:operator to fix the build.");
      const planned = yield* call({
        ...scout,
        persona: "operator",
        interaction_mode: "plan",
        client_request_id: "spawn-persona-plan",
      });
      assert.isFalse(planned.isFailure, failureMessage(planned));
      const plannedCreate = (yield* createdThreads()).at(-1)!;
      assert.equal(plannedCreate.runtimeMode, "full-access");
      assert.equal(plannedCreate.interactionMode, "plan");
      assert.deepStrictEqual(plannedCreate.agentPersonaAssignment?.pickSource, { kind: "person" });
      yield* Ref.set(personTurn, null);
      const chosen = yield* call({
        ...scout,
        persona: "operator",
        runtime_mode: "approval-required",
        client_request_id: "spawn-persona-chosen",
      });
      assert.isTrue(chosen.isFailure);
      assert.include(failureMessage(chosen), "sets its own permission mode");

      // An outside agent's approved level caps a persona too, which a thread caller's does not.
      const outside: McpInvocationScope = {
        ...scope,
        requestNamespace: "client:session-persona",
        thread: undefined,
        client: {
          sessionId: "session-persona",
          label: "Claude Code",
          access: "approval-required",
        },
      };
      const elsewhere = {
        project_id: LedgerProjectId.make(projectId),
        workspace: { type: "root" as const },
      };
      const createdBefore = (yield* createdThreads()).length;
      const above = yield* call(
        { ...scout, ...elsewhere, persona: "operator", client_request_id: "outside-operator" },
        outside,
      );
      assert.isTrue(above.isFailure);
      assert.include(
        failureMessage(above),
        "it would run with Full access, which is broader than the Supervised its caller runs with",
      );
      assert.include(failureMessage(above), "a persona within that level");
      assert.include(failureMessage(above), "sign in again");
      assert.lengthOf(yield* createdThreads(), createdBefore, "a refused spawn creates nothing");

      const within = yield* call(
        { ...scout, ...elsewhere, client_request_id: "outside-scout" },
        outside,
      );
      assert.isFalse(within.isFailure, failureMessage(within));
      const withinCreate = (yield* createdThreads()).at(-1)!;
      assert.equal(withinCreate.agentPersonaAssignment?.personaId, "scout");
      assert.equal(withinCreate.runtimeMode, "approval-required");
      yield* library.importFiles({
        files: [
          {
            name: "unpinned.yaml",
            content: toYaml({
              ...BUILT_IN_AGENT_PERSONAS.scout,
              id: "unpinned",
              modelRoute: [
                { instanceId: "missing", model: "unavailable" },
                { instanceId: "codex", model: "missing" },
                { instanceId: "codex", model: "gpt-5.6-terra" },
              ],
            }),
          },
        ],
        replaceExisting: false,
      });
      const unpinned = yield* call({
        ...scout,
        persona: "unpinned",
        client_request_id: "spawn-unpinned",
      });
      assert.isFalse(unpinned.isFailure, failureMessage(unpinned));
      const unpinnedCreate = (yield* createdThreads()).at(-1)!;
      assert.equal(unpinnedCreate.agentPersonaAssignment?.resolvedEntryIndex, 2);
      assert.deepStrictEqual(unpinnedCreate.modelSelection.options, [
        { id: "reasoningEffort", value: "high" },
      ]);

      // An independent reviewer left to the server avoids its caller's model, and one pinned to
      // the caller's model keeps it and says so. An outside agent naming no threads has no authors.
      yield* library.importFiles({
        files: [
          {
            name: "reviewer.yaml",
            content: toYaml({
              ...BUILT_IN_AGENT_PERSONAS.scout,
              id: "reviewer",
              independentReviewer: true,
              modelRoute: ["gpt-5.6-sol", "gpt-5.6-terra"].map((model) => ({
                instanceId: "codex",
                model,
                options: [{ id: "reasoningEffort", value: "high" }],
              })),
            }),
          },
        ],
        replaceExisting: false,
      });
      const { provider: _provider, model: _model, reasoning: _level, ...unmodeled } = scout;
      const lastBrief = () => briefs().pipe(Effect.map((items) => items.at(-1)!.text));
      const review = yield* call({
        ...unmodeled,
        persona: "reviewer",
        client_request_id: "spawn-reviewer",
      });
      assert.isFalse(review.isFailure, failureMessage(review));
      const reviewCreate = (yield* createdThreads()).at(-1)!;
      assert.equal(reviewCreate.modelSelection.model, "gpt-5.6-terra");
      assert.deepStrictEqual(reviewCreate.agentPersonaAssignment?.reviewIndependence, {
        outcome: "different-model",
        authorModels: ["gpt-5.6-sol"],
        authorThreadIds: [invocation.threadId],
        partlyUnknown: false,
        modelChosenBy: "server",
      });
      assert.include(
        yield* lastBrief(),
        "Review independence: you run on gpt-5.6-terra; the authors ran on gpt-5.6-sol.",
      );
      const pinnedReview = yield* call({
        ...scout,
        persona: "reviewer",
        model: "gpt-5.6-sol",
        client_request_id: "spawn-reviewer-pinned",
      });
      assert.isFalse(pinnedReview.isFailure, failureMessage(pinnedReview));
      const pinnedCreate = (yield* createdThreads()).at(-1)!;
      assert.equal(pinnedCreate.modelSelection.model, "gpt-5.6-sol");
      assert.equal(
        pinnedCreate.agentPersonaAssignment?.reviewIndependence?.outcome,
        "same-model-as-author",
      );
      assert.include(
        yield* lastBrief(),
        "you run on the same model as the author (gpt-5.6-sol), because it was chosen explicitly.",
      );
      const outsideReview = yield* call(
        { ...unmodeled, ...elsewhere, persona: "reviewer", client_request_id: "outside-reviewer" },
        outside,
      );
      assert.isFalse(outsideReview.isFailure, failureMessage(outsideReview));
      const outsideCreate = (yield* createdThreads()).at(-1)!;
      assert.equal(outsideCreate.modelSelection.model, "gpt-5.6-sol");
      assert.equal(
        outsideCreate.agentPersonaAssignment?.reviewIndependence?.outcome,
        "unknown-authors",
      );
      assert.include(yield* lastBrief(), "the authors of this work are unknown.");
      const plainUnmodeled = yield* call({
        workspace: { type: "shared" as const },
        brief: "No persona and no model.",
        title: "Plain agent",
        client_request_id: "spawn-plain-no-model",
      });
      assert.isTrue(plainUnmodeled.isFailure);
      assert.include(failureMessage(plainUnmodeled), "needs a provider and model");

      yield* library.importFiles({
        files: [
          {
            name: "options.yaml",
            content: toYaml({
              ...BUILT_IN_AGENT_PERSONAS.scout,
              id: "options",
              modelRoute: [
                {
                  instanceId: "claudeAgent",
                  model: "claude-haiku-4-5",
                  options: [{ id: "thinking", value: true }],
                },
              ],
            }),
          },
        ],
        replaceExisting: false,
      });
      const options = yield* call({
        ...scoutWithoutReasoning,
        provider: ProviderInstanceId.make("claudeAgent"),
        model: "claude-haiku-4-5",
        persona: "options",
        client_request_id: "spawn-options",
      });
      assert.isFalse(options.isFailure, failureMessage(options));
      assert.deepStrictEqual((yield* createdThreads()).at(-1)!.modelSelection.options, [
        { id: "thinking", value: true },
      ]);
      const beforeLimited = (yield* createdThreads()).length;
      yield* Ref.set(personaProviders, [
        {
          ...codex,
          usageLimits: {
            checkedAt: "2026-11-03T00:00:00Z",
            windows: [
              {
                id: "secondary",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 100,
                resetsAt: "2030-01-01T00:00:00Z",
              },
            ],
          },
        },
        claude,
      ]);
      const limited = yield* call({
        ...scout,
        persona: "unpinned",
        client_request_id: "spawn-limited-entry",
      });
      assert.isTrue(limited.isFailure);
      assert.include(failureMessage(limited), "is at its usage limit");
      assert.lengthOf(yield* createdThreads(), beforeLimited);
      yield* Ref.set(personaProviders, [codex, claude]);

      assert.lengthOf(yield* createdThreads(), beforeLimited);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "archives a crew as a unit with one confirmation, and stops it, through its captain",
  () =>
    Effect.gen(function* () {
      const ledgerProjectId = LedgerProjectId.make("project:j5:mcp-archive-crew");
      const callerParticipantId = ParticipantId.make("agent:j5:mcp-archive-crew-captain");
      const memberParticipantId = ParticipantId.make("agent:j5:mcp-archive-crew-member");
      const archiveCalls = yield* Ref.make<ReadonlyArray<ArchiveCrewInput>>([]);
      const stopCalls = yield* Ref.make<ReadonlyArray<StopCrewInput>>([]);
      const callerRow = {
        projectId: ledgerProjectId,
        participantId: callerParticipantId,
        participant: {
          kind: "agent" as const,
          id: callerParticipantId,
          threadId: invocation.threadId,
        },
        archived: false,
        canReceiveMessage: true,
        canOpenExchange: true,
        acceptsUrgency: false,
      } satisfies ParticipantDirectoryRow;
      const memberRow = {
        projectId: ledgerProjectId,
        participantId: memberParticipantId,
        participant: {
          kind: "agent" as const,
          id: memberParticipantId,
          threadId: ThreadId.make("thread:j5:mcp-archive-crew-member"),
        },
        archived: false,
        canReceiveMessage: true,
        canOpenExchange: true,
        acceptsUrgency: false,
      } satisfies ParticipantDirectoryRow;
      const facts = {
        members: [
          {
            seatName: "builder",
            participantId: memberParticipantId,
            threadId: memberRow.participant.threadId,
            alreadyArchived: false,
            neverCreated: false,
            facts: {
              openExchanges: [
                {
                  exchangeId: ExchangeId.make("exchange:j5:mcp-archive-crew"),
                  direction: "inbound" as const,
                  replyObligation: "participant-owes-reply" as const,
                  counterpartyId: callerParticipantId,
                  intent: "Review the login fix",
                  urgency: null,
                  openedAt: DateTime.formatIso(createdAt),
                },
              ],
              runningTurn: null,
            },
          },
        ],
      };
      const dependencies = Layer.mergeAll(
        Layer.mock(A2ASendService)({
          listParticipants: () => Effect.succeed([callerRow, memberRow]),
        }),
        Layer.mock(A2AHomeRegistrar)({}),
        Layer.mock(A2ALedger)({}),
        Layer.mock(SpawnCompositionService)({}),
        threadManagementMock({}),
        Layer.mock(OrchestratorMcpService)({}),
        Layer.mock(ProviderRegistry)({}),
        permissiveCrewMemberModels,
        agentPersonaEscalationsTestLayer(),
        agentPersonaDraftsTestLayer(),
        Layer.mock(ParticipantPlacementService)({}),
        Layer.mock(AgentCrewInstanceService)({}),
        Layer.mock(CrewProposalService)({}),
        Layer.mock(ArchiveCrewService)({
          archive: (input) =>
            Ref.update(archiveCalls, (items) => [...items, input]).pipe(
              Effect.andThen(
                input.confirmationToken === undefined
                  ? Effect.fail(
                      new ArchiveCrewConfirmationRequiredError({
                        facts,
                        confirmationToken: "crew-token",
                      }),
                    )
                  : Effect.succeed({
                      status: "archived" as const,
                      members: [
                        {
                          seatName: "builder",
                          participantId: memberParticipantId,
                          result: "archived" as const,
                        },
                      ],
                      worktrees: [
                        {
                          path: "/wt/builder",
                          branch: "j5/builder",
                          outcome: "kept" as const,
                          reason: "unmerged_commits" as const,
                        },
                      ],
                    }),
              ),
            ),
        }),
        Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
        Layer.mock(CrewStopService)({
          stop: (input) =>
            Ref.update(stopCalls, (items) => [...items, input]).pipe(
              Effect.andThen((): Effect.Effect<StopCrewOutcome, CrewStopError> =>
                input.crewInstanceId === "crew:j5:missing"
                  ? Effect.fail(new CrewStopNotFoundError({ crewInstanceId: input.crewInstanceId }))
                  : input.crewInstanceId === "crew:j5:elsewhere"
                    ? Effect.fail(
                        new CrewStopRequestRefusal({
                          detail: "Crew crew:j5:elsewhere lives in another project.",
                          nextStep: "A Captain stops a Crew from the Crew's own project.",
                        }),
                      )
                    : input.crewInstanceId === "crew:j5:broken"
                      ? Effect.fail(
                          new CrewStopOperationError({
                            phase: "interrupting seats",
                            seatName: "builder",
                            cause: new Error("orchestrator unavailable"),
                          }),
                        )
                      : Effect.succeed({
                          crewInstanceId: input.crewInstanceId,
                          members: [
                            {
                              seatName: "builder",
                              participantId: memberParticipantId,
                              result: "interrupt_requested" as const,
                            },
                          ],
                        }),
              ),
            ),
        }),
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      );
      const layer = J5ToolkitHandlersLive.pipe(
        Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
        Layer.provideMerge(dependencies),
      );

      yield* Effect.gen(function* () {
        const toolkit = yield* J5Toolkit;
        const message = (response: { readonly result: unknown }) =>
          (response.result as { readonly message: string }).message;
        const call = (tool: "j5_archive_crew" | "j5_stop_crew", args: Schema.Json) =>
          toolkit
            .handle(tool, args)
            .pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.provideService(McpInvocationContext, scope),
            );
        const run = (args: Schema.Json) => call("j5_archive_crew", args);
        const refused = yield* run({
          crew_instance_id: "crew:j5:test",
          client_request_id: "archive-crew-1",
        });
        assert.isTrue(refused.isFailure);
        const refusal = refused.result as {
          readonly code: string;
          readonly confirmation_token: string;
          readonly members: ReadonlyArray<{
            readonly seat: string;
            readonly participant_id: string;
            readonly already_archived: boolean;
            readonly open_exchanges: ReadonlyArray<{ readonly exchange_id: string }>;
            readonly running_turn: unknown;
          }>;
        };
        assert.equal(refusal.code, "ArchiveCrewConfirmationRequiredError");
        assert.equal(refusal.confirmation_token, "crew-token");
        assert.deepStrictEqual(
          refusal.members.map((member) => [
            member.seat,
            member.participant_id,
            member.already_archived,
            member.open_exchanges.map(({ exchange_id }) => exchange_id),
            member.running_turn,
          ]),
          [["builder", memberParticipantId, false, ["exchange:j5:mcp-archive-crew"], null]],
        );
        assert.include(message(refused), "check with the user");

        const confirmed = yield* run({
          crew_instance_id: "crew:j5:test",
          client_request_id: "archive-crew-1",
          confirmation_token: "crew-token",
        });
        assert.isFalse(confirmed.isFailure, message(confirmed));
        assert.deepStrictEqual(confirmed.result, {
          status: "archived",
          crew_instance_id: "crew:j5:test",
          members: [{ seat: "builder", participant_id: memberParticipantId, result: "archived" }],
          worktrees: [
            {
              path: "/wt/builder",
              branch: "j5/builder",
              outcome: "kept",
              reason: "unmerged_commits",
            },
          ],
        });
        const calls = yield* Ref.get(archiveCalls);
        assert.lengthOf(calls, 2);
        assert.equal(calls[1]?.callerParticipantId, callerParticipantId);
        assert.equal(
          calls[1]?.projectId,
          ledgerProjectId,
          "the Crew is archived in the caller's project",
        );
        assert.equal(calls[1]?.clientRequestKey, "archive-crew-1");
        const ids = calls[1]!.commandIds("builder");
        assert.include(ids.archiveCommandId, "archive-crew-thread");
        assert.include(ids.archiveCommandId, encodeURIComponent("archive-crew-1/seat/builder"));
        assert.notEqual(ids.archiveCommandId, calls[1]!.commandIds("critic").archiveCommandId);

        const stop = (crewInstanceId: string) =>
          call("j5_stop_crew", {
            crew_instance_id: crewInstanceId,
            client_request_id: "stop-crew-1",
          });
        const stopped = yield* stop("crew:j5:test");
        assert.isFalse(stopped.isFailure, message(stopped));
        assert.deepStrictEqual(stopped.result, {
          crew_instance_id: "crew:j5:test",
          members: [
            { seat: "builder", participant_id: memberParticipantId, result: "interrupt_requested" },
          ],
        });
        const missing = yield* stop("crew:j5:missing");
        const elsewhere = yield* stop("crew:j5:elsewhere");
        const broken = yield* stop("crew:j5:broken");
        const retried = yield* stop("crew:j5:test");
        assert.deepStrictEqual(retried.result, stopped.result);
        assert.deepStrictEqual(
          [missing, elsewhere, broken].map((response) => [response.isFailure, message(response)]),
          [
            [
              true,
              "Crew crew:j5:missing does not exist. Check crew_instance_id against the <j5_crew_gate> roster notice and retry.",
            ],
            [
              true,
              "Crew crew:j5:elsewhere lives in another project. A Captain stops a Crew from the Crew's own project.",
            ],
            [
              true,
              "Stopping the crew failed while interrupting seats (seat builder): orchestrator unavailable Retry j5_stop_crew with the same client_request_id; seats already interrupted stay interrupted.",
            ],
          ],
        );
        const stops = yield* Ref.get(stopCalls);
        assert.deepStrictEqual(
          stops.map((input) => [input.callerParticipantId, input.projectId, input.crewInstanceId]),
          [
            [callerParticipantId, ledgerProjectId, "crew:j5:test"],
            [callerParticipantId, ledgerProjectId, "crew:j5:missing"],
            [callerParticipantId, ledgerProjectId, "crew:j5:elsewhere"],
            [callerParticipantId, ledgerProjectId, "crew:j5:broken"],
            [callerParticipantId, ledgerProjectId, "crew:j5:test"],
          ],
        );
        const interrupt = stops[0]!.commandIds("builder").interruptCommandId;
        assert.include(interrupt, "stop-crew-interrupt");
        assert.include(interrupt, encodeURIComponent("stop-crew-1/seat/builder"));
        assert.notEqual(interrupt, stops[0]!.commandIds("critic").interruptCommandId);
        assert.equal(
          stops[4]!.commandIds("builder").interruptCommandId,
          interrupt,
          "a retry with the same client_request_id cannot stop a seat twice",
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("lists every ordered model entry with structured reasons and chosen index", () =>
  Effect.gen(function* () {
    const codex = personaProvider("codex", "codex", [
      { slug: "gpt-5.6-terra", options: ["high"] },
      { slug: "gpt-5.6-sol", options: ["high"] },
    ]);
    const dependencies = Layer.mergeAll(
      Layer.mock(A2ASendService)({}),
      Layer.mock(A2AHomeRegistrar)({}),
      Layer.mock(A2ALedger)({}),
      Layer.mock(SpawnCompositionService)({}),
      threadManagementMock({}),
      Layer.mock(OrchestratorMcpService)({}),
      Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([codex]) }),
      permissiveCrewMemberModels,
      agentPersonaEscalationsTestLayer(),
      agentPersonaDraftsTestLayer(),
      Layer.mock(AgentCrewInstanceService)({ findMembership: () => Effect.succeed(null) }),
      Layer.mock(ParticipantPlacementService)({}),
      Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),

      Layer.mock(ArchiveCrewService)({}),
      Layer.mock(CrewStopService)({}),
      Layer.mock(CrewProposalService)({}),
      personaLibraryLayer("j5-mcp-list-agents-", launchablePersonas),
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
    const layer = J5ToolkitHandlersLive.pipe(
      Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
      Layer.provideMerge(dependencies),
    );
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig;
      const folder = path.join(config.stateDir, "personas");
      yield* fs.makeDirectory(folder, { recursive: true });
      const diagnosticCanary = "persona-diagnostic-canary-not-a-real-secret";
      yield* fs.writeFileString(
        path.join(folder, "broken.yaml"),
        `instructions: [${diagnosticCanary}`,
      );
      yield* fs.writeFileString(
        path.join(folder, "ordered-list.yaml"),
        toYaml({
          ...BUILT_IN_AGENT_PERSONAS.scout,
          id: "ordered-list",
          modelRoute: [
            { instanceId: "absent-account", model: "gpt-5.6-terra" },
            { instanceId: "codex", model: "not-offered" },
            {
              instanceId: "codex",
              model: "gpt-5.6-terra",
              options: [{ id: "reasoningEffort", value: "high" }],
            },
            { instanceId: "codex", model: "also-not-offered" },
          ],
        }),
      );
      const toolkit = yield* J5Toolkit;
      const response = yield* toolkit
        .handle("j5_persona", { action: "list" })
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(McpInvocationContext, scope),
        );
      assert.isFalse(response.isFailure);
      const diagnostics = (
        response.result as {
          readonly diagnostics: ReadonlyArray<{ readonly path: string; readonly message: string }>;
        }
      ).diagnostics;
      assert.lengthOf(diagnostics, 1);
      assert.include(diagnostics[0]!.path, "broken.yaml");
      assert.include(diagnostics[0]!.message, "YAMLParseError");
      assert.notInclude(JSON.stringify(response.result), diagnosticCanary);
      const { personas } = response.result as {
        readonly personas: ReadonlyArray<{
          readonly id: string;
          readonly access: string;
          readonly availability: string;
          readonly entries: ReadonlyArray<{
            readonly modelSelection?: { readonly instanceId: string; readonly model: string };
            readonly failures: ReadonlyArray<string>;
          }>;
          readonly selected_entry_index: number | null;
        }>;
      };
      assert.lengthOf(personas, launchablePersonas.length + 1);
      const ordered = personas.find((persona) => persona.id === "ordered-list");
      assert.equal(ordered?.selected_entry_index, 2);
      assert.deepStrictEqual(
        ordered?.entries.map(({ failures }) => failures),
        [["provider-not-configured"], ["model-not-advertised"], [], ["model-not-advertised"]],
      );
      assert.equal(ordered?.entries[2]?.modelSelection?.instanceId, "codex");
      const scout = personas.find((persona) => persona.id === "scout");
      assert.deepStrictEqual(
        [
          scout?.access,
          scout?.availability,
          scout?.selected_entry_index,
          scout?.entries[0]?.modelSelection?.instanceId,
        ],
        ["read-only", "available", 0, "codex"],
      );
      assert.isUndefined(personas.find((persona) => persona.id === "publisher"));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("reads a team persona and drafts an edit of it without touching the library", () =>
  Effect.gen(function* () {
    const dependencies = Layer.mergeAll(
      Layer.mock(A2ASendService)({}),
      Layer.mock(A2AHomeRegistrar)({
        getHomeForThread: (threadId) => Effect.fail(new A2AHomeNotFoundError({ threadId })),
      }),
      Layer.mock(A2ALedger)({}),
      Layer.mock(SpawnCompositionService)({}),
      threadManagementMock({}),
      Layer.mock(OrchestratorMcpService)({}),
      Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      permissiveCrewMemberModels,
      agentPersonaEscalationsTestLayer(),
      Layer.mock(AgentCrewInstanceService)({ findMembership: () => Effect.succeed(null) }),
      Layer.mock(ParticipantPlacementService)({}),
      Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
      Layer.mock(ArchiveCrewService)({}),
      Layer.mock(CrewStopService)({}),
      Layer.mock(CrewProposalService)({}),
      personaLibraryLayer("j5-mcp-read-persona-", launchablePersonas),
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
    const layer = J5ToolkitHandlersLive.pipe(
      Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
      // The drafts store reads the same library the tools do.
      Layer.provideMerge(agentPersonaDraftsTestLayer()),
      Layer.provideMerge(dependencies),
    );
    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig;
      const folder = path.join(config.stateDir, "personas");
      const file = path.join(folder, "team-reviewer.yaml");
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFileString(
        file,
        toYaml({
          ...BUILT_IN_AGENT_PERSONAS.scout,
          id: "team-reviewer",
          authority: undefined,
          access: "read-only",
        }),
      );
      const toolkit = yield* J5Toolkit;
      const handle = (params: unknown, caller = scope) =>
        toolkit
          .handle("j5_persona", params as never)
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provideService(McpInvocationContext, caller),
          );
      const read = yield* handle({ action: "read", persona_id: "team-reviewer" });
      assert.isFalse(read.isFailure);
      const persona = read.result as {
        readonly yaml: string;
        readonly digest: string;
        readonly origin: string;
        readonly folder_file: string | null;
        readonly overrides_folder: boolean;
      };
      assert.deepStrictEqual(
        [persona.origin, persona.folder_file, persona.overrides_folder],
        ["folder", file, false],
      );
      assert.include(persona.yaml, "id: team-reviewer");

      const proposed = yield* handle({
        action: "propose",
        mode: "edit",
        persona_id: "team-reviewer",
        expected_digest: persona.digest,
        description: "Reviews changes, strictly.",
      });
      assert.isFalse(proposed.isFailure, JSON.stringify(proposed.encodedResult));
      const draft = proposed.result as {
        readonly draft_id: string;
        readonly summary: string;
        readonly warnings: ReadonlyArray<string>;
        readonly next: string;
      };
      assert.include(draft.summary, '- Description: "');
      assert.include(draft.next, `persona_draft_id="${draft.draft_id}"`);
      assert.lengthOf(draft.warnings, 2);
      // Only the Owner's Save persona writes the library; the folder file is never written.
      const library = yield* makeAgentPersonaLibrary;
      assert.notInclude((yield* library.catalog()).importedIds, "team-reviewer");
      assert.notInclude(yield* fs.readFileString(file), "strictly");

      const incomplete = yield* handle({
        action: "propose",
        mode: "create",
        persona_id: "release-notes",
        display_name: "Release Notes",
      });
      assert.isTrue(incomplete.isFailure);
      assert.include(JSON.stringify(incomplete.encodedResult), "needs display_name, description");
      const unknown = yield* handle({ action: "read", persona_id: "nobody" });
      assert.isTrue(unknown.isFailure);
      assert.include(JSON.stringify(unknown.encodedResult), "There is no persona nobody here.");
      // A subagent reads personas but has no j5_send_message to have a draft saved with.
      const subagent = { ...scope, thread: { ...scope.thread!, subagent: true } };
      const fromSubagent = yield* handle(
        { action: "propose", mode: "create", persona_id: "release-notes" },
        subagent,
      );
      assert.include(
        JSON.stringify(fromSubagent.encodedResult),
        "A subagent cannot ask the person",
      );
      assert.isFalse(
        (yield* handle({ action: "read", persona_id: "team-reviewer" }, subagent)).isFailure,
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("routes crew proposals through a captain that is not itself a crew member", () =>
  Effect.gen(function* () {
    const ledgerProjectId = LedgerProjectId.make("project:j5:mcp-propose");
    const callerParticipantId = ParticipantId.make("agent:j5:mcp-propose-captain");
    const proposals = yield* Ref.make<ReadonlyArray<string>>([]);
    const proposedSeats = yield* Ref.make<ReadonlyArray<CrewProposalSeat>>([]);
    const addedSeats = yield* Ref.make<ReadonlyArray<CrewProposalSeat>>([]);
    const membership = yield* Ref.make<{ crewInstanceId: string; seatName: string } | null>(null);
    const callerRow = {
      projectId: ledgerProjectId,
      participantId: callerParticipantId,
      participant: {
        kind: "agent" as const,
        id: callerParticipantId,
        threadId: invocation.threadId,
      },
      archived: false,
      canReceiveMessage: true,
      canOpenExchange: true,
      acceptsUrgency: false,
    } satisfies ParticipantDirectoryRow;
    const proposal = (requestKey: string, kind: "roster" | "addition"): CrewProposal => ({
      id: `proposal:${requestKey}`,
      projectId: ledgerProjectId,
      captainParticipantId: callerParticipantId,
      captainThreadId: invocation.threadId,
      crewInstanceId: kind === "addition" ? "crew:1" : null,
      kind,
      status: "open",
      brief: "Fix the flaky login test.",
      displayName: "Login Fix Crew",
      requestedSeats: [
        {
          workspace: { type: "shared" as const },
          seat: "builder",
          agentId: "builder",
          reason: "Implements",
        },
      ],
      approvedSeats: null,
      createdAt: "2026-09-09T16:00:00.000Z",
      resolvedAt: null,
      reportedAt: null,
    });
    const dependencies = Layer.mergeAll(
      noDocumentTextLayer,
      Layer.mock(A2ASendService)({ listParticipants: () => Effect.succeed([callerRow]) }),
      Layer.mock(A2AHomeRegistrar)({
        getHomeForThread: () =>
          Effect.succeed({ projectId: ledgerProjectId, participantId: callerParticipantId }),
      }),
      Layer.mock(A2ALedger)({
        readProjectLedger: () =>
          Effect.succeed({
            id: ledgerProjectId,
            name: "Propose",
            createdAt: DateTime.formatIso(createdAt),
          }),
      }),
      Layer.mock(SpawnCompositionService)({}),
      threadManagementMock({
        getThreadRecords: (threadId) => Effect.succeed(projection(threadId)),
      }),
      Layer.mock(OrchestratorMcpService)({}),
      Layer.mock(ProviderRegistry)({}),
      permissiveCrewMemberModels,
      agentPersonaEscalationsTestLayer(),
      agentPersonaDraftsTestLayer(),
      Layer.mock(AgentCrewInstanceService)({
        findMembership: () => Ref.get(membership),
        listForCaptain: () => Effect.succeed([]),
      }),
      Layer.mock(CrewProposalService)({
        propose: (input) =>
          input.displayName === "Refused Crew"
            ? Effect.fail(
                new CrewProposalRequestError({
                  detail: "Crew proposals take at most 8 seats.",
                  nextStep: "Propose fewer seats.",
                }),
              )
            : Ref.update(proposals, (items) => [...items, input.requestKey]).pipe(
                Effect.as({
                  proposal: proposal(input.requestKey, "roster"),
                  instance: null,
                } satisfies CrewProposalOutcome),
                Effect.tap(() => Ref.set(proposedSeats, input.seats)),
              ),
        requestMember: (input) =>
          Ref.update(proposals, (items) => [...items, input.requestKey]).pipe(
            Effect.tap(() => Ref.update(addedSeats, (seats) => [...seats, input.seat])),
            Effect.as({
              proposal: {
                ...proposal(input.requestKey, "addition"),
                status: "approved" as const,
              },
              instance: {
                id: "crew:1",
                projectId: ledgerProjectId,
                captainParticipantId: callerParticipantId,
                captainThreadId: invocation.threadId,
                displayName: "Login Fix Crew",
                brief: "Fix the flaky login test.",
                version: 2,
                createdAt: "2026-09-09T16:00:00.000Z",
                archivedAt: null,
                members: [
                  {
                    seatName: input.seat.seat,
                    agentId: input.seat.agentId,
                    participantId: ParticipantId.make("agent:j5:a2a:thread:new"),
                    threadId: ThreadId.make("thread:new"),
                    addedVersion: 2,
                    reason: input.seat.reason,
                  },
                ],
              },
            } satisfies CrewProposalOutcome),
          ),
      }),
      Layer.mock(ParticipantPlacementService)({}),
      Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
      Layer.mock(ThreadRegistration)({
        ensureRegistered: () =>
          Effect.succeed({ projectId: ledgerProjectId, participantId: callerParticipantId }),
      }),

      Layer.mock(ArchiveCrewService)({}),
      Layer.mock(CrewStopService)({}),
      Layer.mock(PlaybookStore)({}),
      Layer.mock(ProjectService)({}),
      Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "/tmp/j5-mcp-named-projects" }),
      serverConfigLayer,
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
    );
    const layer = J5ToolkitHandlersLive.pipe(
      Layer.provideMerge(noPeerSpawn),
      Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
      Layer.provideMerge(dependencies),
    );
    yield* Effect.gen(function* () {
      const toolkit = yield* J5Toolkit;
      const run = <K extends "j5_propose_crew" | "j5_request_crew_member" | "j5_spawn_agent">(
        tool: K,
        args: K extends "j5_propose_crew"
          ? J5ProposeCrewInput
          : K extends "j5_spawn_agent"
            ? J5SpawnAgentInput
            : J5RequestCrewMemberInput,
      ) =>
        toolkit
          .handle(tool, args as never)
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provideService(McpInvocationContext, scope),
          );
      const message = (response: { readonly result: unknown }) =>
        (response.result as { readonly message: string }).message;

      const customSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex-custom"),
        model: "gpt-6-astra",
        options: [{ id: "reasoningEffort", value: "high" }],
      };
      const proposed = yield* run("j5_propose_crew", {
        name: "Login Fix Crew",
        brief: "Fix the flaky login test.",
        seats: [
          {
            workspace: { type: "shared" as const },
            seat: "builder",
            persona: "builder",
            reason: "Implements",
          },
          {
            workspace: { type: "shared" as const },
            seat: "reviewer",
            reason: "Reviews correctness",
            instructions: "Review and report concrete risks.",
            model_selection: customSelection,
            runtime_mode: "approval-required",
          },
          {
            workspace: { type: "shared" as const },
            seat: "researcher",
            reason: "Researches",
            instructions: "Inspect related behavior.",
          },
        ],
        client_request_id: "propose-1",
      });
      assert.isFalse(proposed.isFailure, message(proposed));
      assert.deepStrictEqual(proposed.result, {
        proposal_id: `proposal:${invocation.providerSessionId}:propose-1`,
        status: "open",
        approval_mode: "human",
        crew_instance_id: null,
        members: [],
      });

      assert.deepStrictEqual(yield* Ref.get(proposedSeats), [
        {
          workspace: { type: "shared" as const },
          seat: "builder",
          agentId: "builder",
          reason: "Implements",
        },
        {
          workspace: { type: "shared" as const },
          seat: "reviewer",
          agentId: null,
          reason: "Reviews correctness",
          instructions: "Review and report concrete risks.",
          modelSelection: customSelection,
          runtimeMode: "approval-required",
        },
        {
          workspace: { type: "shared" as const },
          seat: "researcher",
          agentId: null,
          reason: "Researches",
          instructions: "Inspect related behavior.",
        },
      ]);

      const added = yield* run("j5_request_crew_member", {
        workspace: { type: "shared" as const },
        seat: "security",
        reason: "Security pass",
        instructions: "Review authorization boundaries.",
        model_selection: customSelection,
        runtime_mode: "auto-accept-edits",
        client_request_id: "add-1",
      });
      assert.isFalse(added.isFailure, message(added));
      const addedResult = added.result as unknown as {
        status: string;
        crew_instance_id: string;
        members: ReadonlyArray<{ readonly link: string }>;
      };
      assert.equal(addedResult.status, "approved");
      assert.equal(addedResult.crew_instance_id, "crew:1");
      assert.lengthOf(addedResult.members, 1);
      assert.equal(
        addedResult.members[0]?.link,
        `<t3-thread://v2/${invocation.environmentId}/thread:new>`,
      );
      assert.deepStrictEqual(yield* Ref.get(addedSeats), [
        {
          workspace: { type: "shared" as const },
          seat: "security",
          agentId: null,
          reason: "Security pass",
          instructions: "Review authorization boundaries.",
          modelSelection: customSelection,
          runtimeMode: "auto-accept-edits",
        },
      ]);

      const overCap = yield* run("j5_propose_crew", {
        name: "Refused Crew",
        brief: "x",
        seats: [
          { workspace: { type: "shared" as const }, seat: "s", persona: "scout", reason: "r" },
        ],
      });
      assert.isTrue(overCap.isFailure);
      assert.equal(message(overCap).split("Propose fewer seats.").length - 1, 1);

      yield* Ref.set(membership, { crewInstanceId: "crew:1", seatName: "builder" });
      const refused = yield* run("j5_propose_crew", {
        name: "Nested",
        brief: "x",
        seats: [
          { workspace: { type: "shared" as const }, seat: "s", persona: "scout", reason: "r" },
        ],
      });
      assert.isTrue(refused.isFailure);
      assert.include(message(refused), "crew members cannot request crews or seats");
      assert.lengthOf(yield* Ref.get(proposals), 2);
      // Nor may a seat spawn a solo Peer Agent: only the Captain grows a Crew, through the gate.
      const spawned = yield* run("j5_spawn_agent", {
        workspace: { type: "shared" as const },
        brief: "Help me",
        title: "Helper",
        provider: "codex",
        model: "gpt-5.6-terra",
        reasoning: "high",
      } as J5SpawnAgentInput);
      assert.isTrue(spawned.isFailure);
      assert.include(message(spawned), "crew members cannot spawn Peer Agents");
      assert.include(message(spawned), "delegate_task");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "lists a peer server's agents when it is named and reports the peers it could not read",
  () =>
    Effect.gen(function* () {
      const ledgerProjectId = LedgerProjectId.make("project:j5:mcp-peer-list");
      const callerParticipantId = ParticipantId.make("agent:j5:mcp-peer-caller");
      const remoteParticipantId = ParticipantId.make("agent:j5:a2a:thread:support");
      const archivedRemoteId = ParticipantId.make("agent:j5:a2a:thread:retired");
      const twinParticipantId = ParticipantId.make("agent:j5:a2a:thread:twin");
      const callerRow = {
        projectId: ledgerProjectId,
        participantId: callerParticipantId,
        participant: {
          kind: "agent" as const,
          id: callerParticipantId,
          threadId: invocation.threadId,
        },
        archived: false,
        canReceiveMessage: true,
        canOpenExchange: true,
        acceptsUrgency: false,
      } satisfies ParticipantDirectoryRow;
      const remoteAgent = {
        environmentId: "environment-home",
        environmentLabel: "Home",
        projectId: LedgerProjectId.make("project:home-support"),
        projectTitle: "L2 Support Rotation",
        participantId: remoteParticipantId,
        threadId: ThreadId.make("thread:support"),
        displayName: "Support triage",
        archived: false,
        canReceiveMessage: true,
        // Home is a peer this server sends to directly, so nothing measures it.
        available: null,
        lastAvailableAt: null,
      };
      const dependencies = Layer.mergeAll(
        Layer.succeed(
          A2ASendService,
          A2ASendService.of({
            ...unusedOutsideAgentSends,
            send: () => Effect.die("unused"),
            clearOwnAsk: () => Effect.die("unused"),
            sendAsMachine: () => Effect.die("unused"),
            listParticipants: () => Effect.succeed([callerRow]),
          }),
        ),
        Layer.mock(ParticipantPlacementService)({ listParticipants: () => Effect.succeed([]) }),
        Layer.succeed(
          PeerDirectory,
          PeerDirectory.of({
            listAgents: () =>
              Effect.succeed({
                agents: [
                  remoteAgent,
                  {
                    ...remoteAgent,
                    participantId: archivedRemoteId,
                    threadId: ThreadId.make("thread:retired"),
                    displayName: "Retired",
                    archived: true,
                    canReceiveMessage: false,
                    available: false,
                    lastAvailableAt: "2026-10-02T09:00:00.000Z",
                  },
                  // A peer may carry the same name as this server; names are not unique.
                  {
                    ...remoteAgent,
                    environmentId: "environment-twin",
                    environmentLabel: "Work VM",
                    participantId: twinParticipantId,
                    threadId: ThreadId.make("thread:twin"),
                    displayName: "Twin",
                  },
                ],
                unreadPeers: [
                  { environmentId: "environment-mac", label: "Mac", reason: "ECONNREFUSED" },
                ],
                selfName: "Work VM",
              }),
            resolveAgent: () => Effect.die("unused"),
            snapshotAgent: () => Effect.succeed(null),
            serverStatus: () => Effect.die("unused"),
          }),
        ),
        Layer.mock(A2ADeliveryWorker)({ notify: Effect.void }),
        Layer.mock(OrchestratorV2)({
          getShellSnapshot: () =>
            Effect.fail(new OrchestratorProjectionError({ threadId: invocation.threadId })),
        }),
        Layer.mock(A2AHomeRegistrar)({}),
        Layer.mock(A2ALedger)({ listProjectLedgers: () => Effect.succeed([]) }),
        Layer.mock(SpawnCompositionService)({}),
        threadManagementMock({}),
        Layer.mock(OrchestratorMcpService)({}),
        Layer.mock(AgentCrewInstanceService)({
          findMembership: () => Effect.succeed(null),
          listForCaptain: () => Effect.succeed([]),
        }),
        Layer.mock(ArchiveCrewService)({}),
        Layer.mock(CrewStopService)({}),
        Layer.mock(CrewProposalService)({}),
        Layer.mock(ProjectService)({}),
        Layer.mock(ThreadRegistration)({}),
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
      );
      const layer = J5ToolkitHandlersLive.pipe(
        Layer.provideMerge(fakeSpawnWorkspaceLayer({ checkout: noRepository })),
        Layer.provideMerge(dependencies),
      );

      yield* Effect.gen(function* () {
        const toolkit = yield* J5Toolkit;
        const callList = (input: Schema.Json) =>
          toolkit
            .handle("j5_list_participants", input)
            .pipe(
              Stream.unwrap,
              Stream.run(Sink.last()),
              Effect.flatMap(Effect.fromOption),
              Effect.provideService(McpInvocationContext, scope),
            );
        const list = (input: Schema.Json) =>
          callList(input).pipe(
            Effect.flatMap((response) => decodeJ5ListParticipantsResult(response.encodedResult)),
          );
        const local = yield* list({});
        assert.deepStrictEqual(
          local.participants.map((row) => [row.participant_id, row.project_id]),
          [[callerParticipantId, ledgerProjectId]],
          "this server's agents only, until a peer server is named",
        );
        assert.equal(local.participants[0]!.project_title, null);
        assert.deepStrictEqual(local.participants[0]!.server, { name: "Work VM", local: true });
        assert.deepStrictEqual(
          local.servers,
          [
            { name: "Work VM", local: true },
            { name: "Home", local: false },
            { name: "Mac", local: false },
            { name: "Work VM", local: false },
          ],
          "every server is named, the one that did not answer included",
        );
        assert.equal(local.unread_peer_count, 1, "an unread peer is counted");
        assert.isFalse(hasKey(local, "unread_peers"));

        const listed = yield* list({ server: "Home" });
        assert.deepStrictEqual(
          listed.participants.map((row) => [row.participant_id, row.project_id]),
          [[remoteParticipantId, "project:home-support"]],
          "an archived remote agent is hidden until asked for, like a local one",
        );
        const remoteRow = listed.participants[0]!;
        assert.equal(remoteRow.display_name, "Support triage");
        assert.equal(remoteRow.project_title, "L2 Support Rotation");
        assert.equal(remoteRow.can_receive_message, true);
        assert.equal(remoteRow.can_open_exchange, true);
        assert.equal(remoteRow.self, false);
        assert.equal(remoteRow.thread_id, "thread:support");
        // Its thread lives on Home, so its link names Home's environment, not this one.
        assert.equal(remoteRow.link, "<t3-thread://v2/environment-home/thread:support>");
        assert.deepStrictEqual(remoteRow.provenance, { kind: "unrecorded" });
        assert.isFalse(hasKey(remoteRow, "environment_id"), "a server is named, never its id");
        assert.deepStrictEqual(
          remoteRow.server,
          { name: "Home", local: false },
          "nothing measures a peer this server sends to, so the row claims nothing",
        );

        const withArchived = yield* list({ server: "Home", include_archived: true });
        assert.deepStrictEqual(
          withArchived.participants.map((row) => [row.participant_id, row.archived]),
          [
            [remoteParticipantId, false],
            [archivedRemoteId, true],
          ],
        );
        assert.equal(withArchived.participants[1]!.can_receive_message, false);
        assert.deepStrictEqual(
          withArchived.participants[1]!.server,
          {
            name: "Home",
            local: false,
            available: false,
            last_available_at: "2026-10-02T09:00:00.000Z",
          },
          "an agent on a peer that polls, and is offline, says so, and since when",
        );
        assert.deepStrictEqual(
          (yield* list({ server: "Home", project_id: ledgerProjectId })).participants,
          [],
          "a project filter applies to the named server's agents",
        );

        // A peer that shares this server's name is still reachable by that name; this
        // server's own agents are the listing with no name.
        assert.deepStrictEqual(
          (yield* list({ server: "Work VM" })).participants.map((row) => row.participant_id),
          [twinParticipantId],
        );
        const unknown = yield* callList({ server: "Elsewhere" });
        assert.isTrue(unknown.isFailure);
        assert.include(JSON.stringify(unknown.encodedResult), "no peer server named Elsewhere");
        const settledRemote = yield* callList({ server: "Home", settled: true });
        assert.isTrue(settledRemote.isFailure);
      }).pipe(Effect.provide(layer));
    }),
);

// j5_list_participants joins the shells of its project's agents: active and archived alike, and a
// project with no agents asks for none.
it.effect(
  "a shell snapshot by thread ids returns active and archived shells, and none for none",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStoreV2;
      const now = DateTime.makeUnsafe("2026-09-17T09:00:00.000Z");
      const instanceId = ProviderInstanceId.make("codex");
      const seed = (name: string, archivedAt: DateTime.Utc | null) => {
        const threadId = ThreadId.make(`thread:by-ids:${name}`);
        return store
          .apply({
            id: EventId.make(`event:by-ids:${name}`),
            type: "thread.created",
            threadId,
            occurredAt: now,
            payload: {
              id: threadId,
              projectId: ProjectId.make("project:by-ids"),
              title: name,
              providerInstanceId: instanceId,
              modelSelection: { instanceId, model: "gpt-5.4" },
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: null,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
              archivedAt,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
          })
          .pipe(Effect.as(threadId));
      };
      const active = yield* seed("active", null);
      const archived = yield* seed("archived", now);
      yield* seed("elsewhere", null);

      const chosen = yield* store.getShellSnapshot({ threadIds: [active, archived] });
      assert.deepStrictEqual(
        chosen.threads.map((thread) => thread.id),
        [active],
      );
      assert.deepStrictEqual(
        chosen.archivedThreads.map((thread) => thread.id),
        [archived],
      );
      const none = yield* store.getShellSnapshot({ threadIds: [] });
      assert.deepStrictEqual([none.threads, none.archivedThreads], [[], []]);
    }).pipe(
      Effect.provide(ProjectionStoreLayer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
);

import {
  AgentCrewInstanceService,
  layer as crewInstanceLayer,
} from "./AgentCrewInstanceService.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import { PlacementCommandId } from "./placementContracts.ts";
import { dispatchCommand } from "../../orchestration-v2/ThreadMessageIntake.ts";
import { J5AdaptedThreadToolkit, J5AdaptedThreadHandlersLive } from "./mcp/threadTools.ts";
import { claimPersonQueuedEdit } from "./queuedEdits.ts";
import {
  A2ASilenceDetector,
  manualLayer as silenceDetectorManualLayer,
  removedNoticeMessage,
} from "./SilenceDetector.ts";
import { ParticipantPlacementService } from "./PlacementService.ts";
import { J5ThreadRegistrationLayer } from "./runtimeLayer.ts";
import { ChatAttachmentId, EnvironmentId } from "@t3tools/contracts";
import * as Sink from "effect/Sink";
import * as Schema from "effect/Schema";
import { createPendingAttachmentId, resolveAttachmentPath } from "../../attachmentStore.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { sendClaimingAttachments } from "./mcp/attachments.ts";
import { MessageSentPayload } from "./contracts.ts";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import { GitVcsDriver } from "../../vcs/GitVcsDriver.ts";
import * as Cause from "effect/Cause";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import { EnvironmentAuth } from "../../auth/EnvironmentAuth.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { ServerConfig } from "../../config.ts";
import { layer as mcpSessionRegistryTestLayer } from "../../mcp/McpSessionRegistry.testkit.ts";
import {
  OrchestrationEffectWorkerV2,
  type OrchestrationEffectWorkerV2Shape,
} from "../../orchestration-v2/EffectWorker.ts";
import { EventSinkV2 } from "../../orchestration-v2/EventSink.ts";
import { OrchestratorV2 } from "../../orchestration-v2/Orchestrator.ts";
import * as LaunchHarness from "../test-support/threadLaunchHarness.ts";
import {
  ProviderAdapterSteerRunError,
  type ProviderAdapterV2Event,
  type ProviderAdapterV2InterruptInput,
  type ProviderAdapterV2,
  type ProviderAdapterV2SteerInput,
  type ProviderAdapterV2TurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import {
  layerEventSink as OrchestrationV2EventSinkLayerLive,
  layer as UpstreamOrchestrationV2LayerLive,
  layerProjectService as ProjectServiceLayerLive,
} from "../../orchestration-v2/runtimeLayer.ts";
import * as ProviderTurnStartServiceTestkit from "../../orchestration-v2/ProviderTurnStartService.testkit.ts";
import { ProjectEnrichmentService } from "../../project/ProjectEnrichmentService.ts";
import { SourceControlProviderRegistry } from "../../sourceControl/SourceControlProviderRegistry.ts";
import { WorkspacePaths } from "../../workspace/WorkspacePaths.ts";
import { CLAUDE_PROVIDER } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import {
  latestSteerableRun,
  ThreadManagementService,
  type ThreadManagementSendMode,
  isActiveRun,
} from "../../orchestration-v2/ThreadManagementService.ts";
import {
  ThreadLifecycleService,
  layer as threadLifecycleServiceLayer,
} from "../test-support/threadLifecycle.ts";
import { layerMemory as SqlitePersistenceMemory } from "../../persistence/Sqlite.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import {
  A2ADeliveryHeldError,
  A2ADeliveryTransport,
  autoSteeringRun,
  deliveryMessageId,
  deliverySendMode,
  formatAgentDeliveryEnvelope,
  live as deliveryTransportLive,
} from "./DeliveryTransport.ts";
import {
  A2ADeliveryWorker,
  heldQueueRecheckMs,
  manualLayer as deliveryWorkerLayer,
} from "./DeliveryWorker.ts";
import { A2AHumanInbox, layer as humanInboxLayer } from "./HumanInboxService.ts";
import { layer as peerRegistryLayer } from "./PeerRegistryService.ts";
import {
  A2AHomeRegistrar,
  participantIdForThread,
  layer as homeRegistrarLayer,
} from "./HomeRegistrar.ts";
import { deliveryCommandId } from "./DeliveryTransport.ts";
import { EffectOutboxV2 } from "../../orchestration-v2/EffectOutbox.ts";
import { ProviderRuntimeRecoveryService } from "../../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import { limitRecoveryCommand } from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import { ProviderSessionManagerV2 } from "../../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadSettlement from "../../orchestration-v2/ThreadSettlementService.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { GitManager } from "../../git/GitManager.ts";
import * as ProjectSetupScriptRunner from "../../project/ProjectSetupScriptRunner.ts";
import * as TerminalManager from "../../terminal/Manager.ts";
import { PullRequestService } from "../../pullRequest/PullRequestService.ts";
import {
  formatClosedHumanEnvelope,
  formatOutsideAgentEnvelope,
  formatPeerEnvelope,
} from "./EnvelopeFormatter.ts";
import { A2ALedger, layer as ledgerLayer } from "./LedgerService.ts";
import { readReceiverBacklog, withDeliveryNotice } from "./receiverBacklog.ts";
import { noneLayer as peerDirectoryNoneLayer } from "./PeerDirectory.ts";
import { A2ALifecycleService, manualLayer as lifecycleServiceLayer } from "./LifecycleService.ts";
import {
  selfContainedLayer as threadRegistrationLayer,
  ThreadRegistration,
} from "./ThreadRegistration.ts";
import {
  A2ASenderNotJoinedError,
  A2ASenderRetiredError,
  A2ASendService,
  layer as sendServiceLayer,
} from "./SendService.ts";
import {
  CommCommandId,
  CorrelationId,
  LedgerProjectId,
  ExchangeId,
  outsideAgentParticipantId,
  LedgerMessageId,
  ParticipantId,
  type AgentParticipant,
} from "./contracts.ts";
import { noDocumentTextLayer } from "../test-support/documentText.ts";

const dispatchIntakeCommand = (command: Parameters<typeof dispatchCommand>[0]) =>
  dispatchCommand(command, { managesProviders: true });
const decodeSentFact = Schema.decodeUnknownEffect(Schema.fromJsonString(MessageSentPayload));
const decodeToolFailure = Schema.decodeUnknownEffect(
  Schema.Struct({ code: Schema.String, message: Schema.String }),
);
const decodeForkResult = Schema.decodeUnknownEffect(Schema.Struct({ targetThreadId: ThreadId }));

const OrchestrationV2LayerLive = UpstreamOrchestrationV2LayerLive.pipe(
  Layer.provideMerge(J5ThreadRegistrationLayer),
);

const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-j5-a2a-delivery-transport-",
});

// The live transport carries the peer side too; this test never crosses servers,
// so the registry is real but empty and the HTTP client is never called.
const peerRegistryTestLayer = peerRegistryLayer.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Layer.mock(EnvironmentAuth)({ listSessions: () => Effect.succeed([]) })),
  Layer.provide(
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:a2a-integration")),
    }),
  ),
);
const deliveryTransportLayer = deliveryTransportLive.pipe(
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(peerRegistryTestLayer),
);

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const vcsDriverRegistryTestLayer = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(serverConfigLayer),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const checkpointStoreTestLayer = CheckpointStore.layer.pipe(
  Layer.provide(vcsDriverRegistryTestLayer),
);

const driver = ProviderDriverKind.make("codex");

interface DeliveryInvocation {
  readonly messageId: MessageId;
  readonly mode: ThreadManagementSendMode;
  readonly createdBy: "user" | "agent" | "system";
}

/** The fake provider's view of one started turn, so a test can drive its tool batch and ending. */
interface FakeActiveTurn {
  readonly events: PubSub.PubSub<ProviderAdapterV2Event>;
  readonly threadId: ThreadId;
  readonly runId: ProviderAdapterV2TurnInput["runId"];
  readonly runOrdinal: ProviderAdapterV2TurnInput["runOrdinal"];
  readonly rootNodeId: ProviderAdapterV2TurnInput["rootNodeId"];
  readonly attemptId: ProviderAdapterV2TurnInput["attemptId"];
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly providerTurn: OrchestrationV2ProviderTurn;
}

interface DeliveryHarness {
  readonly resumedThreads: Ref.Ref<ReadonlyArray<OrchestrationV2ProviderThread>>;
  readonly startedInputs: Ref.Ref<ReadonlyArray<ProviderAdapterV2TurnInput>>;
  readonly staleProjection: Ref.Ref<OrchestrationV2ThreadProjection | undefined>;
  readonly deliveryInvocations: Ref.Ref<ReadonlyArray<DeliveryInvocation>>;
  readonly steerInputs: Ref.Ref<ReadonlyArray<ProviderAdapterV2SteerInput>>;
  readonly interruptInputs: Ref.Ref<ReadonlyArray<ProviderAdapterV2InterruptInput>>;
  readonly activeTurns: Ref.Ref<ReadonlyMap<ThreadId, FakeActiveTurn>>;
  /** Provider turns that ended; a steer into one is refused, as the Claude and Codex adapters do. */
  readonly endedTurns: Ref.Ref<ReadonlySet<string>>;
  /** Settles once the delivery transport starts waiting on a steer effect's outcome. */
  readonly steerObserverWaiting: Deferred.Deferred<void>;
  /** The fake session's steer cancels in-flight tools, as Cursor's does. */
  readonly steeringInterruptsTools?: boolean;
}

const makeOrchestrationAdapter = (harness: DeliveryHarness): ProviderAdapterV2["Service"] => ({
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (sessionInput) =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<ProviderAdapterV2Event>();
      const now = yield* DateTime.now;
      const providerSession: OrchestrationV2ProviderSession = {
        id: sessionInput.providerSessionId,
        driver,
        providerInstanceId: modelSelection.instanceId,
        status: "ready",
        cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
        model: sessionInput.modelSelection.model,
        capabilities: {
          ...CodexProviderCapabilitiesV2,
          turns: {
            ...CodexProviderCapabilitiesV2.turns,
            activeSteeringInterruptsTools: harness.steeringInterruptsTools === true,
          },
        },
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };

      return {
        instanceId: modelSelection.instanceId,
        driver,
        providerSessionId: sessionInput.providerSessionId,
        providerSession,
        events: Stream.fromPubSub(events),
        ensureThread: (input) =>
          Effect.gen(function* () {
            const createdAt = yield* DateTime.now;
            return {
              id: ProviderThreadId.make(`provider-thread:${input.threadId}`),
              driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId: sessionInput.providerSessionId,
              appThreadId: input.threadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: `native-thread:${input.threadId}`,
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt,
              updatedAt: createdAt,
            } satisfies OrchestrationV2ProviderThread;
          }),
        resumeThread: ({ providerThread }) =>
          Ref.update(harness.resumedThreads, (threads) => [...threads, providerThread]).pipe(
            Effect.as(providerThread),
          ),
        startTurn: (input) =>
          Effect.gen(function* () {
            yield* Ref.update(harness.startedInputs, (inputs) => [...inputs, input]);
            const startedAt = yield* DateTime.now;
            yield* PubSub.publish(events, {
              type: "provider_session.updated",
              driver,
              providerSession: { ...providerSession, status: "running", updatedAt: startedAt },
            });
            const providerTurnId = ProviderTurnId.make(`provider-turn:${input.attemptId}`);
            const providerTurn: OrchestrationV2ProviderTurn = {
              id: providerTurnId,
              providerThreadId: input.providerThread.id,
              nodeId: input.rootNodeId,
              runAttemptId: input.attemptId,
              nativeTurnRef: {
                driver,
                nativeId: `native-turn:${input.attemptId}`,
                strength: "strong",
              },
              ordinal: input.providerTurnOrdinal,
              status: "running",
              startedAt,
              completedAt: null,
            };
            yield* Ref.update(harness.activeTurns, (existing) =>
              new Map(existing).set(input.threadId, {
                events,
                threadId: input.threadId,
                runId: input.runId,
                runOrdinal: input.runOrdinal,
                rootNodeId: input.rootNodeId,
                attemptId: input.attemptId,
                providerThreadId: input.providerThread.id,
                providerTurnId,
                providerTurn,
              }),
            );
            yield* PubSub.publish(events, { type: "provider_turn.updated", driver, providerTurn });
          }),
        steerTurn: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.get(harness.endedTurns)).has(input.providerTurnId)) {
              return yield* new ProviderAdapterSteerRunError({
                driver,
                providerThreadId: input.providerThread.id,
                providerTurnId: input.providerTurnId,
                cause: `Provider turn ${input.providerTurnId} is not active and cannot be steered.`,
              });
            }
            yield* Ref.update(harness.steerInputs, (existing) => [...existing, input]);
          }),
        interruptTurn: (input) =>
          Effect.gen(function* () {
            yield* Ref.update(harness.interruptInputs, (existing) => [...existing, input]);
            if (input.requestRuntimeRestart !== true) return;
            // Stop's interrupt ends the running turn, as the Codex adapter reports it.
            const active = [...(yield* Ref.get(harness.activeTurns)).values()].find(
              (turn) => turn.providerTurnId === input.providerTurnId,
            );
            if (active === undefined) return;
            yield* PubSub.publish(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                ...active.providerTurn,
                status: "interrupted",
                completedAt: yield* DateTime.now,
              },
            });
            yield* PubSub.publish(events, {
              type: "turn.terminal",
              driver,
              providerThreadId: active.providerThreadId,
              providerTurnId: active.providerTurnId,
              runOrdinal: active.runOrdinal,
              status: "interrupted",
              failure: null,
              threadDisposition: "reusable",
            });
          }),
        respondToRuntimeRequest: () =>
          Effect.die("respondToRuntimeRequest is unused by the A2 delivery seam test"),
        readThreadSnapshot: () =>
          Effect.die("readThreadSnapshot is unused by the A2 delivery seam test"),
        rollbackThread: () => Effect.die("rollbackThread is unused by the A2 delivery seam test"),
        forkThread: () => Effect.die("forkThread is unused by the A2 delivery seam test"),
      };
    }),
});

const makeTestLayer = (
  harness: DeliveryHarness,
  settings: Parameters<typeof ServerSettingsService.layerTest>[0] = {},
) => {
  const orchestrationAdapter = makeOrchestrationAdapter(harness);
  const providerInstance = {
    instanceId: modelSelection.instanceId,
    driverKind: driver,
    continuationIdentity: {
      driverKind: driver,
      continuationKey: "codex:j5-a2a-delivery-test",
    },
    displayName: "Codex A2 delivery test",
    enabled: true,
    // No supportedRuntimeModes: every runtime mode runs as stored.
    // Signed in with no custom endpoint: a usage limit without a reset time reads this.
    snapshot: {
      getSnapshot: Effect.succeed({ auth: { status: "authenticated" } }),
    } as unknown as ProviderInstance["snapshot"],
    orchestrationAdapter,
    textGeneration: {} as ProviderInstance["textGeneration"],
  } satisfies ProviderInstance;
  const providerInstanceRegistryTestLayer = Layer.merge(
    ModelManifest.layerTest,
    Layer.succeed(ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  );
  const orchestrationTestLayer = Layer.merge(
    OrchestrationV2LayerLive,
    OrchestrationV2EventSinkLayerLive,
  ).pipe(
    Layer.provide(Layer.mock(GitWorkflow.GitWorkflowService)({})),
    Layer.provide(
      Layer.mock(SourceControlProviderRegistry)({
        resolveLink: () => Effect.die("unused title link"),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: () => Effect.succeedNone,
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(mcpSessionRegistryTestLayer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(checkpointStoreTestLayer),
    Layer.provide(serverConfigLayer),
    Layer.provideMerge(ServerSettingsService.layerTest(settings)),
    Layer.provide(providerInstanceRegistryTestLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(SqlitePersistenceMemory),
  );
  const recordingThreadManagement = Layer.effect(
    ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService;
      return ThreadManagementService.of({
        ...threads,
        getThreadRecords: (threadId, fields, filter) =>
          Ref.get(harness.staleProjection).pipe(
            Effect.filterOrElse(
              (stale) => stale !== undefined,
              () => threads.getThreadRecords(threadId, fields, filter),
            ),
          ),
        sendToThread: (input) =>
          Ref.update(harness.deliveryInvocations, (existing) => [
            ...existing,
            { messageId: input.messageId, mode: input.mode, createdBy: input.createdBy },
          ]).pipe(Effect.andThen(threads.sendToThread(input))),
      });
    }),
  );
  const observedOutbox = Layer.effect(
    EffectOutboxV2,
    Effect.gen(function* () {
      const outbox = yield* EffectOutboxV2;
      return EffectOutboxV2.of({
        ...outbox,
        awaitSettled: (effectId) =>
          Deferred.succeed(harness.steerObserverWaiting, undefined).pipe(
            Effect.andThen(outbox.awaitSettled(effectId)),
          ),
      });
    }),
  );
  const recordedDeliveryTransport = deliveryTransportLayer.pipe(
    Layer.provide(recordingThreadManagement),
    Layer.provide(observedOutbox),
  );

  return Layer.merge(ledgerLayer, recordedDeliveryTransport).pipe(
    Layer.provideMerge(orchestrationTestLayer),
  );
};

const makeLifecycleTestLayer = (harness: DeliveryHarness) => {
  const base = makeTestLayer(harness);
  const send = sendServiceLayer.pipe(Layer.provide(peerDirectoryNoneLayer), Layer.provide(base));
  const worker = deliveryWorkerLayer.pipe(Layer.provide(base));
  const lifecycle = lifecycleServiceLayer.pipe(Layer.provide(worker), Layer.provide(base));
  const threadLifecycle = threadLifecycleServiceLayer.pipe(Layer.provide(base));
  const registration = threadRegistrationLayer.pipe(Layer.provide(base));
  return Layer.mergeAll(base, send, worker, lifecycle, threadLifecycle, registration);
};

const makeHarness = Effect.gen(function* () {
  return {
    resumedThreads: yield* Ref.make<ReadonlyArray<OrchestrationV2ProviderThread>>([]),
    startedInputs: yield* Ref.make<ReadonlyArray<ProviderAdapterV2TurnInput>>([]),
    staleProjection: yield* Ref.make<OrchestrationV2ThreadProjection | undefined>(undefined),
    deliveryInvocations: yield* Ref.make<ReadonlyArray<DeliveryInvocation>>([]),
    steerInputs: yield* Ref.make<ReadonlyArray<ProviderAdapterV2SteerInput>>([]),
    interruptInputs: yield* Ref.make<ReadonlyArray<ProviderAdapterV2InterruptInput>>([]),
    activeTurns: yield* Ref.make<ReadonlyMap<ThreadId, FakeActiveTurn>>(new Map()),
    endedTurns: yield* Ref.make<ReadonlySet<string>>(new Set()),
    steerObserverWaiting: yield* Deferred.make<void>(),
  } satisfies DeliveryHarness;
});

const seedTarget = (
  suffix: string,
  model = modelSelection.model,
  registrar?: A2AHomeRegistrar["Service"],
  existingLedgerProjectId?: LedgerProjectId,
  existingProjectId?: ProjectId,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const ledger = yield* A2ALedger;
    const threadId = ThreadId.make(`thread:j5-a2a-delivery-${suffix}`);
    const projectId = existingProjectId ?? ProjectId.make(`project:j5-a2a-delivery-${suffix}`);
    const ledgerProjectId =
      existingLedgerProjectId ?? LedgerProjectId.make(`ledger:j5-a2a-delivery-${suffix}`);
    const senderId = ParticipantId.make(`agent:j5-a2a-delivery-${suffix}-sender`);
    const receiverId =
      registrar === undefined
        ? ParticipantId.make(`agent:j5-a2a-delivery-${suffix}-receiver`)
        : participantIdForThread(threadId);
    const exchangeId = ExchangeId.make(`exchange:j5-a2a-delivery-${suffix}`);
    const messageId = LedgerMessageId.make(`message:j5-a2a-delivery-${suffix}`);
    const createdAt = "2026-08-17T12:00:00.000Z";
    const message = `Reply through the real ${suffix} delivery seam.`;
    const workspace = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
      prefix: `j5-a2a-delivery-${suffix}-`,
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:j5-a2a-delivery-${suffix}-create-thread`),
      threadId,
      projectId,
      title: `J5 A2A ${suffix} delivery target`,
      modelSelection: { ...modelSelection, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: workspace,
    });
    if (existingLedgerProjectId === undefined) {
      yield* ledger.ensureProject({ projectId: ledgerProjectId, createdAt });
    }
    if (registrar === undefined) {
      yield* ledger.appendEvents({
        commandId: CommCommandId.make(`command:j5-a2a-delivery-${suffix}-join-target`),
        projectId: ledgerProjectId,
        acceptedAt: createdAt,
        events: [
          {
            kind: "participant.joined",
            sender: null,
            receiver: receiverId,
            exchangeId: null,
            correlationId: null,
            payload: {
              participant: { kind: "agent", id: receiverId, threadId },
            },
            createdAt,
          },
        ],
      });
    } else {
      yield* registrar.registerAtCreation({
        commandId: CommCommandId.make(`command:j5-a2a-delivery-${suffix}-register`),
        projectId: ledgerProjectId,
        threadId,
        createdAt,
      });
    }

    return {
      threadId,
      projectId,
      ledgerProjectId: ledgerProjectId,
      senderId,
      receiverId,
      exchangeId,
      messageId,
      message,
      delivery: {
        originProjectId: ledgerProjectId,
        receiverProjectId: ledgerProjectId,
        messageId,
        senderId,
        receiverId,
        exchangeId,
        exchangeRole: "ask" as const,
        message,
        envelopeChannel: "peer" as const,
      },
    };
  });

it.effect.each(["gpt-5.4", "gpt-6-astra"])(
  "starts an idle %s recipient immediately under upstream's auto mode",
  (idleModel) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService;
        const transport = yield* A2ADeliveryTransport;
        const target = yield* seedTarget("idle", idleModel);

        yield* transport.deliverAgent(target.delivery);
        yield* transport.deliverAgent(target.delivery);

        const projection = yield* threads.getThreadProjection(target.threadId);
        const upstreamMessageId = deliveryMessageId(target.messageId);
        const deliveredMessages = projection.messages.filter(
          (candidate) => candidate.id === upstreamMessageId,
        );
        assert.lengthOf(deliveredMessages, 1);
        assert.equal(
          deliveredMessages[0]?.text,
          formatPeerEnvelope({
            senderId: target.senderId,
            originProjectId: target.ledgerProjectId,
            exchangeId: target.exchangeId,
            message: target.message,
          }),
        );
        assert.lengthOf(projection.runs, 1);
        assert.equal(
          projection.turnItems.find(
            (
              candidate,
            ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
              candidate.type === "user_message" && candidate.messageId === upstreamMessageId,
          )?.inputIntent,
          "turn_start",
        );
        assert.deepStrictEqual(
          (yield* Ref.get(harness.deliveryInvocations))
            .filter((invocation) => invocation.messageId === upstreamMessageId)
            .map((invocation) => invocation.mode),
          ["auto", "auto"],
        );
        const worker = yield* OrchestrationEffectWorkerV2;
        const sink = yield* EventSinkV2;
        const running = yield* sink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "provider-turn.updated" &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* worker.runOnce();
        yield* Fiber.join(running);
        // A receipt stays valid after its run becomes steerable.
        yield* transport.deliverAgent(target.delivery);
        assert.lengthOf(yield* Ref.get(harness.steerInputs), 0);
        assert.lengthOf((yield* threads.getThreadProjection(target.threadId)).runs, 1);
      }).pipe(Effect.provide(makeTestLayer(harness)));
    }),
);

/** Runs outbox effects as they become available until the awaited receipt lands. */
const runWorkerUntil = <A, E>(
  worker: OrchestrationEffectWorkerV2Shape,
  receipt: Fiber.Fiber<A, E>,
) =>
  Effect.gen(function* () {
    // Only the wait is raced; a claimed effect always runs to completion so
    // its lease and provider session are never abandoned mid-flight.
    while (receipt.pollUnsafe() === undefined) {
      yield* Effect.raceFirst(Fiber.join(receipt), worker.awaitWork);
      yield* worker.drain();
    }
    return yield* Fiber.join(receipt);
  });

/** Emits one fake shell tool call inside the active turn, the way the #73 repro's Bash and sibling calls appear. */
const publishCommandExecution = (
  turn: FakeActiveTurn,
  input: {
    readonly ordinal: number;
    readonly command: string;
    readonly status: "running" | "completed";
    readonly startedAt: DateTime.Utc;
    readonly completedAt: DateTime.Utc | null;
  },
) =>
  PubSub.publish(turn.events, {
    type: "turn_item.updated",
    driver,
    turnItem: {
      id: TurnItemId.make(`turn-item:${turn.threadId}:${turn.runOrdinal}:${input.ordinal}`),
      threadId: turn.threadId,
      runId: turn.runId,
      nodeId: turn.rootNodeId,
      providerThreadId: turn.providerThreadId,
      providerTurnId: turn.providerTurnId,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: turn.runOrdinal * 100 + input.ordinal,
      status: input.status,
      title: null,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      updatedAt: input.completedAt ?? input.startedAt,
      type: "command_execution",
      input: input.command,
      ...(input.status === "completed" ? { output: "", exitCode: 0 } : {}),
    },
  });

it.effect.each(["gpt-6-astra", "gpt-6.1-sol", "gpt-5.6-sol", "gpt-5.4"])(
  "delivers updates into a running %s turn without restarting its tools",
  (model) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService;
        const transport = yield* A2ADeliveryTransport;
        const worker = yield* OrchestrationEffectWorkerV2;
        const sink = yield* EventSinkV2;
        const target = yield* seedTarget(model, model);
        const active = yield* threads.sendToThread({
          projectId: target.projectId,
          threadId: target.threadId,
          commandId: CommandId.make(`command:${model}:start`),
          messageId: MessageId.make(`message:${model}:start`),
          text: "Finish the original build while receiving updates.",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        // Starting/preparing is not a live provider turn, so `auto` would queue.
        const starting = yield* threads.getThreadProjection(target.threadId);
        assert.isUndefined(autoSteeringRun(starting));
        const running = yield* sink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "provider-turn.updated" &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* worker.runOnce();
        yield* Fiber.join(running);
        const projection = yield* threads.getThreadProjection(target.threadId);
        assert.equal(autoSteeringRun(projection)?.id, active.run.id);
        assert.equal(deliverySendMode(projection, "peer", undefined), "auto");
        assert.equal(deliverySendMode(projection, "peer", "queue"), "queue");
        for (const channel of ["silence_notice", "lifecycle_notice"] as const) {
          assert.equal(deliverySendMode(projection, channel, undefined), "queue");
        }
        assert.isUndefined(autoSteeringRun({ ...projection, providerSessions: [] }));
        assert.isUndefined(
          autoSteeringRun({
            ...projection,
            thread: { ...projection.thread, archivedAt: yield* DateTime.now },
          }),
        );
        assert.isUndefined(
          autoSteeringRun({
            ...projection,
            providerSessions: projection.providerSessions.map((session) => ({
              ...session,
              capabilities: {
                ...session.capabilities,
                turns: { ...session.capabilities.turns, supportsActiveSteering: false },
              },
            })),
          }),
        );
        const asClaude = (supportsActiveSteering: boolean) => ({
          ...projection,
          providerThreads: projection.providerThreads.map((thread) => ({
            ...thread,
            driver: CLAUDE_PROVIDER,
          })),
          providerSessions: projection.providerSessions.map((session) => ({
            ...session,
            driver: CLAUDE_PROVIDER,
            capabilities: {
              ...session.capabilities,
              turns: {
                ...session.capabilities.turns,
                supportsActiveSteering,
                activeSteeringInterruptsTools: false,
              },
            },
          })),
        });
        assert.equal(autoSteeringRun(asClaude(true))?.id, active.run.id);
        assert.isUndefined(autoSteeringRun(asClaude(false)));
        assert.isUndefined(autoSteeringRun({ ...projection, providerTurns: [] }));
        // Upstream's `auto` queues behind compaction rather than steering it.
        assert.isUndefined(
          autoSteeringRun({
            ...projection,
            messages: projection.messages.map((message) =>
              message.id === active.message.id ? { ...message, text: "/compact" } : message,
            ),
          }),
        );
        const turn = (yield* Ref.get(harness.activeTurns)).get(target.threadId)!;
        const startedAt = yield* DateTime.now;
        yield* publishCommandExecution(turn, {
          ordinal: 1,
          command: "long build",
          status: "running",
          startedAt,
          completedAt: null,
        });
        const firstDelivery = yield* transport
          .deliverAgent(target.delivery)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* runWorkerUntil(worker, firstDelivery);
        yield* transport.deliverAgent(target.delivery);
        const secondId = LedgerMessageId.make(`message:${model}:second`);
        const secondInput = {
          ...target.delivery,
          messageId: secondId,
          exchangeRole: "reply",
          message: "The answer to your question.",
        } as const;
        const secondDelivery = yield* transport
          .deliverAgent(secondInput)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* runWorkerUntil(worker, secondDelivery);
        const steers = yield* Ref.get(harness.steerInputs);
        assert.lengthOf(steers, 2);
        // A steered delivery carries the ordinary envelope and nothing else.
        assert.sameDeepMembers(
          steers.map((input) => [input.message.messageId, input.message.text]),
          [
            [deliveryMessageId(target.messageId), formatAgentDeliveryEnvelope(target.delivery)],
            [deliveryMessageId(secondId), formatAgentDeliveryEnvelope(secondInput)],
          ],
        );
        for (const steer of steers) {
          assert.equal(steer.runId, active.run.id);
          assert.equal(steer.providerTurnId, turn.providerTurnId);
        }
        const toolCompleted = yield* sink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "turn-item.updated" &&
              stored.event.payload.type === "command_execution" &&
              stored.event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* publishCommandExecution(turn, {
          ordinal: 1,
          command: "long build",
          status: "completed",
          startedAt,
          completedAt: yield* DateTime.now,
        });
        yield* Fiber.join(toolCompleted);
        const after = yield* threads.getThreadProjection(target.threadId);
        assert.lengthOf(after.runs, 1);
        assert.equal(after.runs[0]?.status, "running");
        assert.lengthOf(after.attempts, 1);
        assert.lengthOf(yield* Ref.get(harness.interruptInputs), 0);
        assert.lengthOf(
          after.messages.filter((message) => message.id === deliveryMessageId(target.messageId)),
          1,
        );
        // Platform notices wait for the turn; they never steer.
        for (const channel of ["silence_notice", "lifecycle_notice"] as const) {
          yield* transport.deliverAgent({
            ...target.delivery,
            messageId: LedgerMessageId.make(`message:${model}:${channel}`),
            envelopeChannel: channel,
          });
        }
        assert.isFalse(yield* worker.runOnce());
        assert.lengthOf(yield* Ref.get(harness.steerInputs), 2);
        const withNotices = yield* threads.getThreadProjection(target.threadId);
        assert.equal(withNotices.runs.filter((run) => run.status === "queued").length, 2);
        // Upstream holds a merged thread open for an agent's tool send; a notice is the platform's.
        for (const channel of ["silence_notice", "lifecycle_notice"]) {
          const noticeId = deliveryMessageId(LedgerMessageId.make(`message:${model}:${channel}`));
          assert.equal(
            withNotices.messages.find((message) => message.id === noticeId)?.createdBy,
            "system",
          );
        }
        // A provider turn can finish between the eligibility read and dispatch.
        // Keep the stale eligibility snapshot while the real projection moves on.
        const ended = yield* sink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "provider-turn.updated" &&
              stored.event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* PubSub.publish(turn.events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            ...projection.providerTurns[0]!,
            status: "completed",
            completedAt: yield* DateTime.now,
          },
        });
        yield* Fiber.join(ended);
        yield* Ref.set(harness.staleProjection, projection);
        const racedDelivery = {
          ...target.delivery,
          messageId: LedgerMessageId.make(`message:${model}:race`),
        };
        for (let retry = 0; retry < 2; retry++) yield* transport.deliverAgent(racedDelivery);
        yield* Ref.set(harness.staleProjection, undefined);
        const afterRace = yield* threads.getThreadProjection(target.threadId);
        assert.lengthOf(
          afterRace.messages.filter(
            (message) => message.id === deliveryMessageId(racedDelivery.messageId),
          ),
          1,
        );
        const queuedFollowUps = afterRace.runs.filter(
          (run) => run.userMessageId === deliveryMessageId(racedDelivery.messageId),
        );
        assert.lengthOf(queuedFollowUps, 1);
        assert.equal(queuedFollowUps[0]!.status, "queued");
        assert.lengthOf(yield* Ref.get(harness.interruptInputs), 0);
      }).pipe(Effect.provide(makeTestLayer(harness)));
    }),
);

/** Starts a user turn on the target and returns once its provider turn is running. */
const startBusyTurn = Effect.fn("A2AIntegration.startBusyTurn")(function* (target: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}) {
  const threads = yield* ThreadManagementService;
  const worker = yield* OrchestrationEffectWorkerV2;
  const sink = yield* EventSinkV2;
  const running = yield* sink.stream({ threadId: target.threadId }).pipe(
    Stream.filter(
      (stored) =>
        stored.event.type === "provider-turn.updated" && stored.event.payload.status === "running",
    ),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
  yield* threads.sendToThread({
    projectId: target.projectId,
    commandId: CommandId.make(`command:${target.threadId}:busy-start`),
    threadId: target.threadId,
    messageId: MessageId.make(`message:${target.threadId}:busy-start`),
    text: "Stay busy while peers write.",
    attachments: [],
    mode: "auto",
    createdBy: "user",
    creationSource: "web",
  });
  yield* runWorkerUntil(worker, running);
});

it.effect("lands a message the way its sender asked, on any model", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagementService;
      const transport = yield* A2ADeliveryTransport;
      const worker = yield* OrchestrationEffectWorkerV2;
      const runsFor = (threadId: ThreadId, messageId: LedgerMessageId) =>
        threads
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.runs.filter((run) => run.userMessageId === deliveryMessageId(messageId)),
            ),
          );

      // An idle receiver has no turn to steer or restart: the message starts one.
      const idle = yield* seedTarget("mode-idle");
      yield* transport.deliverAgent({ ...idle.delivery, mode: "steer" });
      assert.lengthOf(yield* runsFor(idle.threadId, idle.messageId), 1);
      assert.lengthOf(yield* Ref.get(harness.steerInputs), 0);

      const busy = yield* seedTarget("mode-busy", "gpt-6-astra");
      yield* startBusyTurn(busy);
      const running = (yield* threads.getThreadProjection(busy.threadId)).runs[0]!;

      // An asked-for queue waits behind the running turn, where the default would steer. The
      // worker runs alongside, so a delivery that steered anyway is acknowledged and shows here.
      const queuedId = LedgerMessageId.make("message:mode-busy:queued");
      yield* runWorkerUntil(
        worker,
        yield* transport
          .deliverAgent({ ...busy.delivery, messageId: queuedId, mode: "queue" })
          .pipe(Effect.forkChild({ startImmediately: true })),
      );
      assert.deepStrictEqual(
        (yield* runsFor(busy.threadId, queuedId)).map((run) => run.status),
        ["queued"],
      );

      const steeredId = LedgerMessageId.make("message:mode-busy:steered");
      const steered = yield* transport
        .deliverAgent({ ...busy.delivery, messageId: steeredId, mode: "steer" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* runWorkerUntil(worker, steered);
      const steers = yield* Ref.get(harness.steerInputs);
      assert.deepStrictEqual(
        steers.map((input) => [input.runId, input.message.messageId]),
        [[running.id, deliveryMessageId(steeredId)]],
      );
      assert.lengthOf(
        yield* runsFor(busy.threadId, steeredId),
        0,
        "a steer opens no turn of its own",
      );

      const restartedId = LedgerMessageId.make("message:mode-busy:restarted");
      const restarted = { ...busy.delivery, messageId: restartedId, mode: "restart" } as const;
      // A retry of the same delivery repeats nothing.
      for (let attempt = 0; attempt < 2; attempt++) yield* transport.deliverAgent(restarted);
      yield* worker.drain();
      const after = yield* threads.getThreadProjection(busy.threadId);
      assert.lengthOf(
        after.messages.filter((message) => message.id === deliveryMessageId(restartedId)),
        1,
      );
      // Upstream restarts the turn it interrupted: the same run, on a new attempt, now answering
      // the restart message.
      assert.deepStrictEqual(
        (yield* runsFor(busy.threadId, restartedId)).map((run) => run.id),
        [running.id],
      );
      assert.lengthOf(
        after.attempts.filter((attempt) => attempt.runId === running.id),
        2,
      );
      assert.lengthOf(
        yield* Ref.get(harness.interruptInputs),
        1,
        "interrupted once, retry included",
      );
      assert.lengthOf(yield* Ref.get(harness.steerInputs), 1);

      // The sender's limit travels with the message. A receiver raised above it before
      // delivery is not steered: upstream refuses under the thread's lock, and the message
      // waits its turn like any other.
      const limited = yield* seedTarget("mode-limited");
      yield* startBusyTurn(limited);
      const limitedId = LedgerMessageId.make("message:mode-limited:steer");
      for (let attempt = 0; attempt < 2; attempt++) {
        yield* transport.deliverAgent({
          ...limited.delivery,
          messageId: limitedId,
          mode: "steer",
          modeLimit: { runtimeMode: "approval-required", interactionMode: "default" },
        });
      }
      assert.deepStrictEqual(
        (yield* runsFor(limited.threadId, limitedId)).map((run) => run.status),
        ["queued"],
      );
      assert.lengthOf(yield* Ref.get(harness.steerInputs), 1);

      // A restart aimed at a turn that ends before the dispatch is refused by upstream, and a
      // refused command stays refused. The message must still arrive, once.
      const raced = yield* seedTarget("mode-raced");
      yield* startBusyTurn(raced);
      const sink = yield* EventSinkV2;
      const stale = yield* threads.getThreadProjection(raced.threadId);
      const ended = yield* sink.stream({ threadId: raced.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "provider-turn.updated" &&
            stored.event.payload.status === "completed",
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* PubSub.publish((yield* Ref.get(harness.activeTurns)).get(raced.threadId)!.events, {
        type: "provider_turn.updated",
        driver,
        providerTurn: {
          ...stale.providerTurns[0]!,
          status: "completed",
          completedAt: yield* DateTime.now,
        },
      });
      yield* Fiber.join(ended);
      const racedId = LedgerMessageId.make("message:mode-raced:restart");
      yield* Ref.set(harness.staleProjection, stale);
      yield* transport.deliverAgent({ ...raced.delivery, messageId: racedId, mode: "restart" });
      yield* Ref.set(harness.staleProjection, undefined);
      yield* transport.deliverAgent({ ...raced.delivery, messageId: racedId, mode: "restart" });
      const afterRace = yield* threads.getThreadProjection(raced.threadId);
      assert.lengthOf(
        afterRace.messages.filter((message) => message.id === deliveryMessageId(racedId)),
        1,
      );
      assert.lengthOf(yield* runsFor(raced.threadId, racedId), 1);
    }).pipe(Effect.provide(makeTestLayer(harness)));
  }),
);

// Register D51: steering Cursor can cancel a running tool while reporting it succeeded.
it.effect("waits for the turn by default where a steer would interrupt running tools", () =>
  Effect.gen(function* () {
    const harness = { ...(yield* makeHarness), steeringInterruptsTools: true };
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagementService;
      const transport = yield* A2ADeliveryTransport;
      const worker = yield* OrchestrationEffectWorkerV2;
      const send = yield* A2ASendService;
      const deliveries = yield* A2ADeliveryWorker;
      const caller = yield* seedTarget("interrupts-caller");
      const target = yield* seedTarget(
        "interrupts",
        modelSelection.model,
        undefined,
        caller.ledgerProjectId,
      );
      yield* startBusyTurn(target);
      const running = (yield* threads.getThreadProjection(target.threadId)).runs[0]!;

      const sent = yield* send.send({
        commandId: CommCommandId.make("command:j5-a2a-delivery-interrupts-default"),
        senderThreadId: caller.threadId,
        to: target.receiverId,
        message: "An update while your tool runs.",
        acceptedAt: "2026-11-23T00:00:00.000Z",
      });
      assert.deepStrictEqual(
        yield* readReceiverBacklog({
          receiverId: target.receiverId,
          callerThreadId: caller.threadId,
          sentMessageId: sent.messageId,
        }),
        { type: "behind_turn", threadId: target.threadId, waiting: 1, fromCaller: 1 },
      );
      // The worker runs alongside, so a delivery that steered anyway is acknowledged and shows.
      yield* runWorkerUntil(
        worker,
        yield* deliveries.drain.pipe(Effect.forkChild({ startImmediately: true })),
      );
      const after = yield* threads.getThreadProjection(target.threadId);
      assert.deepStrictEqual(
        after.runs
          .filter((run) => run.userMessageId === deliveryMessageId(sent.messageId))
          .map((run) => run.status),
        ["queued"],
      );
      assert.lengthOf(yield* Ref.get(harness.steerInputs), 0);

      const steeredId = LedgerMessageId.make("message:j5-a2a-delivery-interrupts-steer");
      yield* runWorkerUntil(
        worker,
        yield* transport
          .deliverAgent({ ...target.delivery, messageId: steeredId, mode: "steer" })
          .pipe(Effect.forkChild({ startImmediately: true })),
      );
      assert.deepStrictEqual(
        (yield* Ref.get(harness.steerInputs)).map((input) => [
          input.runId,
          input.message.messageId,
        ]),
        [[running.id, deliveryMessageId(steeredId)]],
      );
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

// Upstream's `auto` queues a send to a run that Stop has reached instead of steering it.
it.effect("queues a message for a run that is stopping instead of failing it for good", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagementService;
      const transport = yield* A2ADeliveryTransport;
      const worker = yield* OrchestrationEffectWorkerV2;
      const target = yield* seedTarget("stopping");
      yield* startBusyTurn(target);
      const running = (yield* threads.getThreadProjection(target.threadId)).runs[0]!;
      // Until the worker runs Stop's interrupt, the run still reads as running and steerable, but
      // Stop's request is recorded, so `auto` queues and the sender is told it waits.
      yield* threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stopping:stop"),
        threadId: target.threadId,
      });
      const stopping = yield* threads.getThreadProjection(target.threadId);
      assert.equal(latestSteerableRun(stopping)?.id, running.id);
      assert.isUndefined(autoSteeringRun(stopping));

      // The delivery joins the queue, and a retry finds the queued message.
      const ownRuns = threads
        .getThreadProjection(target.threadId)
        .pipe(
          Effect.map((projection) =>
            projection.runs
              .filter((run) => run.userMessageId === deliveryMessageId(target.messageId))
              .map((run) => run.status),
          ),
        );
      for (let attempt = 0; attempt < 2; attempt++) yield* transport.deliverAgent(target.delivery);
      assert.deepStrictEqual(yield* ownRuns, ["queued"]);
      // Once Stop lands, it starts, as upstream's own send in that window does.
      yield* worker.drain();
      assert.deepStrictEqual(yield* ownRuns, ["running"]);
      const after = yield* threads.getThreadProjection(target.threadId);
      assert.lengthOf(
        after.messages.filter((message) => message.id === deliveryMessageId(target.messageId)),
        1,
      );
      assert.lengthOf(yield* Ref.get(harness.steerInputs), 0);
    }).pipe(Effect.provide(makeTestLayer(harness)));
  }),
);

it.effect("measures the backlog a send waits behind on a busy receiver", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const send = yield* A2ASendService;
      const worker = yield* A2ADeliveryWorker;
      const caller = yield* seedTarget("backlog-caller");
      const other = yield* seedTarget(
        "backlog-other",
        modelSelection.model,
        undefined,
        caller.ledgerProjectId,
      );
      const target = yield* seedTarget(
        "backlog",
        modelSelection.model,
        undefined,
        caller.ledgerProjectId,
      );
      let sequence = 0;
      // Asked to wait, as a default send would steer into the busy turn.
      const sendInput = (from: typeof caller, name: string) => ({
        commandId: CommCommandId.make(`command:j5-a2a-delivery-backlog-${name}`),
        senderThreadId: from.threadId,
        to: target.receiverId,
        message: `Update ${name}`,
        mode: "queue" as const,
        acceptedAt: `2026-09-24T00:00:0${sequence++}.000Z`,
      });
      const backlogFor = (sent: { readonly messageId: LedgerMessageId }) =>
        readReceiverBacklog({
          receiverId: target.receiverId,
          callerThreadId: caller.threadId,
          sentMessageId: sent.messageId,
          mode: "queue",
        });

      // An idle receiver takes the message at once: nothing to warn about.
      const firstInput = sendInput(caller, "first");
      const first = yield* send.send(firstInput);
      assert.isUndefined(yield* backlogFor(first));
      // Nor once the message has started its own run.
      yield* worker.drain;
      assert.isUndefined(yield* backlogFor(first));
      yield* startPendingTestTurn(target.threadId);
      yield* finishTestTurn(harness, target.threadId);

      yield* startBusyTurn(target);
      // A replayed send of a message that has already run reports the current state.
      const replay = yield* send.send(firstInput);
      assert.equal(replay.messageId, first.messageId);
      assert.isUndefined(yield* backlogFor(replay));
      // Committed sends the worker has not handed over yet are waiting too.
      yield* send.send(sendInput(caller, "second"));
      const third = yield* send.send(sendInput(caller, "third"));
      assert.deepStrictEqual(yield* backlogFor(third), {
        type: "behind_turn",
        threadId: target.threadId,
        waiting: 2,
        fromCaller: 2,
      });
      // Queued runs and pending deliveries add up; another sender's count is not the caller's.
      yield* worker.drain;
      yield* send.send(sendInput(other, "other"));
      assert.deepStrictEqual(yield* backlogFor(third), {
        type: "behind_turn",
        threadId: target.threadId,
        waiting: 3,
        fromCaller: 2,
      });

      // Only agents on this server are measured.
      assert.isUndefined(
        yield* readReceiverBacklog({
          receiverId: ParticipantId.make("agent:j5-a2a-delivery-backlog-elsewhere"),
          callerThreadId: caller.threadId,
          sentMessageId: third.messageId,
        }),
      );
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

it.effect("counts a message queued before an Astra turn became steerable", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagementService;
      const transport = yield* A2ADeliveryTransport;
      const target = yield* seedTarget("backlog-astra-queued", "gpt-6-astra");
      yield* threads.sendToThread({
        projectId: target.projectId,
        threadId: target.threadId,
        commandId: CommandId.make("command:j5-a2a-delivery-backlog-astra-queued-start"),
        messageId: MessageId.make("message:j5-a2a-delivery-backlog-astra-queued-start"),
        text: "Start",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      });
      const sink = yield* EventSinkV2;
      const running = yield* sink.stream({ threadId: target.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "provider-turn.updated" &&
            stored.event.payload.status === "running",
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      // Accepted while the turn is still starting, so it queues rather than steers.
      yield* transport.deliverAgent(target.delivery);
      yield* runWorkerUntil(yield* OrchestrationEffectWorkerV2, running);
      const projection = yield* threads.getThreadProjection(target.threadId);
      assert.equal(
        projection.runs.find((run) => run.userMessageId === deliveryMessageId(target.messageId))
          ?.status,
        "queued",
      );
      assert.deepStrictEqual(
        yield* readReceiverBacklog({
          receiverId: target.receiverId,
          callerThreadId: ThreadId.make("thread:j5-a2a-delivery-backlog-astra-queued-caller"),
          sentMessageId: target.messageId,
        }),
        { type: "behind_turn", threadId: target.threadId, waiting: 1, fromCaller: 0 },
      );
    }).pipe(Effect.provide(makeTestLayer(harness)));
  }),
);

it.effect.each(["gpt-5.4", "gpt-6-astra"])(
  "reports no backlog for a default send to a running %s turn, and the wait for an asked queue",
  (model) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const send = yield* A2ASendService;
        const suffix = `backlog-steer-${model.replaceAll(".", "-")}`;
        const caller = yield* seedTarget(`${suffix}-caller`);
        const target = yield* seedTarget(suffix, model, undefined, caller.ledgerProjectId);
        yield* startBusyTurn(target);
        const sendAs = (name: string, mode?: "queue") =>
          send.send({
            commandId: CommCommandId.make(`command:j5-a2a-delivery-${suffix}-${name}`),
            senderThreadId: caller.threadId,
            to: target.receiverId,
            message: `Update ${name}`,
            ...(mode === undefined ? {} : { mode }),
            acceptedAt: "2026-09-24T00:00:00.000Z",
          });
        const backlogFor = (messageId: LedgerMessageId, mode?: "queue") =>
          readReceiverBacklog({
            receiverId: target.receiverId,
            callerThreadId: caller.threadId,
            sentMessageId: messageId,
            mode,
          });
        const steered = yield* sendAs("steered");
        assert.isUndefined(yield* backlogFor(steered.messageId));
        // It lands in the running turn, so it is no turn of its own for a later queue to wait on.
        yield* runWorkerUntil(
          yield* OrchestrationEffectWorkerV2,
          yield* (yield* A2ADeliveryWorker).drain.pipe(
            Effect.forkChild({ startImmediately: true }),
          ),
        );
        assert.lengthOf(yield* Ref.get(harness.steerInputs), 1);
        const queued = yield* sendAs("queued", "queue");
        assert.deepStrictEqual(yield* backlogFor(queued.messageId, "queue"), {
          type: "behind_turn",
          threadId: target.threadId,
          waiting: 1,
          fromCaller: 1,
        });
        // Once Stop reaches the turn, `auto` queues, so a default send is told it waits too.
        yield* (yield* ThreadManagementService).dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`command:j5-a2a-delivery-${suffix}-stop`),
          threadId: target.threadId,
        });
        const afterStop = yield* sendAs("after-stop");
        assert.deepStrictEqual(yield* backlogFor(afterStop.messageId), {
          type: "behind_turn",
          threadId: target.threadId,
          waiting: 2,
          fromCaller: 2,
        });
      }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
    }),
);

it.effect(
  "queues behind a busy recipient's active turn when asked to, and never aborts its running tool batch",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const eventSink = yield* EventSinkV2;
        const worker = yield* OrchestrationEffectWorkerV2;
        const threads = yield* ThreadManagementService;
        const transport = yield* A2ADeliveryTransport;
        const target = yield* seedTarget("busy");
        const active = yield* threads.sendToThread({
          projectId: target.projectId,
          commandId: CommandId.make("command:j5-a2a-delivery-busy-start"),
          threadId: target.threadId,
          messageId: MessageId.make("message:j5-a2a-delivery-busy-start"),
          text: "Stay active until the peer message arrives.",
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        });
        assert.equal(active.delivery, "started");

        const runningEvent = yield* eventSink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "provider-turn.updated" &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        assert.isTrue(yield* worker.runOnce());
        yield* Fiber.join(runningEvent);
        const busyProjection = yield* threads.getThreadProjection(target.threadId);
        assert.equal(latestSteerableRun(busyProjection)?.id, active.run.id);
        const turn = (yield* Ref.get(harness.activeTurns)).get(target.threadId);
        assert.isDefined(turn);

        // Issue #73's deterministic shape: a long shell call is in flight and its
        // sibling has not started when the peer message lands mid-turn.
        const toolStartedAt = yield* DateTime.now;
        yield* publishCommandExecution(turn!, {
          ordinal: 1,
          command: "sleep 20",
          status: "running",
          startedAt: toolStartedAt,
          completedAt: null,
        });

        yield* transport.deliverAgent({ ...target.delivery, mode: "queue" });
        yield* transport.deliverAgent({ ...target.delivery, mode: "queue" });
        // Queueing schedules no provider effect: nothing steers or interrupts.
        assert.isFalse(yield* worker.runOnce());

        const upstreamMessageId = deliveryMessageId(target.messageId);
        const queuedProjection = yield* threads.getThreadProjection(target.threadId);
        const deliveredMessages = queuedProjection.messages.filter(
          (candidate) => candidate.id === upstreamMessageId,
        );
        assert.lengthOf(deliveredMessages, 1);
        assert.equal(
          deliveredMessages[0]?.text,
          formatPeerEnvelope({
            senderId: target.senderId,
            originProjectId: target.ledgerProjectId,
            exchangeId: target.exchangeId,
            message: target.message,
          }),
        );
        assert.lengthOf(queuedProjection.runs, 2);
        const queuedRun = queuedProjection.runs.find(
          (candidate) => candidate.userMessageId === upstreamMessageId,
        );
        assert.equal(queuedRun?.status, "queued");
        assert.equal(deliveredMessages[0]?.runId, queuedRun?.id);
        assert.equal(
          queuedProjection.runs.find((candidate) => candidate.id === active.run.id)?.status,
          "running",
        );
        assert.isUndefined(
          queuedProjection.turnItems.find(
            (candidate) =>
              candidate.type === "user_message" && candidate.messageId === upstreamMessageId,
          ),
        );
        assert.deepStrictEqual(
          (yield* Ref.get(harness.deliveryInvocations))
            .filter((invocation) => invocation.messageId === upstreamMessageId)
            .map((invocation) => invocation.mode),
          ["queue", "queue"],
        );
        assert.lengthOf(yield* Ref.get(harness.steerInputs), 0);
        assert.lengthOf(yield* Ref.get(harness.interruptInputs), 0);

        // The sibling starts after the incoming message and completes normally,
        // then the long call and the turn end on their own.
        const activeCompleted = yield* eventSink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.runId === active.run.id &&
              stored.event.payload.status === "completed",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const toolCompletedAt = yield* DateTime.now;
        yield* publishCommandExecution(turn!, {
          ordinal: 2,
          command: "echo sibling",
          status: "completed",
          startedAt: toolCompletedAt,
          completedAt: toolCompletedAt,
        });
        yield* publishCommandExecution(turn!, {
          ordinal: 1,
          command: "sleep 20",
          status: "completed",
          startedAt: toolStartedAt,
          completedAt: toolCompletedAt,
        });
        yield* PubSub.publish(turn!.events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: turn!.providerTurnId,
            providerThreadId: turn!.providerThreadId,
            nodeId: turn!.rootNodeId,
            runAttemptId: turn!.attemptId,
            nativeTurnRef: {
              driver,
              nativeId: `native-turn:${turn!.attemptId}`,
              strength: "strong",
            },
            ordinal: turn!.runOrdinal,
            status: "completed",
            startedAt: toolStartedAt,
            completedAt: toolCompletedAt,
          },
        });
        yield* PubSub.publish(turn!.events, {
          type: "turn.terminal",
          driver,
          providerThreadId: turn!.providerThreadId,
          providerTurnId: turn!.providerTurnId,
          runOrdinal: turn!.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        // Completion lands once the worker captures the run's checkpoint.
        yield* runWorkerUntil(worker, activeCompleted);

        // The queued delivery becomes the next turn only after the active one ends.
        const queuedRunning = yield* eventSink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.runId === queuedRun?.id &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* runWorkerUntil(worker, queuedRunning);

        const projection = yield* threads.getThreadProjection(target.threadId);
        assert.equal(
          projection.runs.find((candidate) => candidate.id === active.run.id)?.status,
          "completed",
        );
        assert.deepStrictEqual(
          projection.turnItems
            .filter((candidate) => candidate.type === "command_execution")
            .map((candidate) => candidate.status),
          ["completed", "completed"],
        );
        assert.equal(
          projection.runs.find((candidate) => candidate.id === queuedRun?.id)?.status,
          "running",
        );
        assert.equal(
          projection.turnItems.find(
            (
              candidate,
            ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }> =>
              candidate.type === "user_message" && candidate.messageId === upstreamMessageId,
          )?.inputIntent,
          "queued_turn",
        );
        assert.lengthOf(yield* Ref.get(harness.steerInputs), 0);
        assert.lengthOf(yield* Ref.get(harness.interruptInputs), 0);
      }).pipe(Effect.provide(makeTestLayer(harness)));
    }),
);

it.effect("attributes human-origin delivery to the user actor", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const threads = yield* ThreadManagementService;
      const transport = yield* A2ADeliveryTransport;
      const target = yield* seedTarget("human-origin");
      const humanMessageId = LedgerMessageId.make("message:j5-a2a-delivery-human-origin");
      const personId = ParticipantId.make("human:transport-person");
      const message = "Human-authored answer delivered through A2A.";

      // The inbox answer is the only person-originated message: a closing reply.
      yield* transport.deliverAgent({
        ...target.delivery,
        messageId: humanMessageId,
        senderId: personId,
        exchangeRole: "reply",
        message,
      });

      const upstreamMessageId = deliveryMessageId(humanMessageId);
      const projection = yield* threads.getThreadProjection(target.threadId);
      const delivered = projection.messages.find((candidate) => candidate.id === upstreamMessageId);
      assert.equal(delivered?.createdBy, "user");
      assert.equal(
        delivered?.text,
        formatClosedHumanEnvelope({
          senderId: personId,
          message,
        }),
      );
      assert.deepStrictEqual(
        (yield* Ref.get(harness.deliveryInvocations)).filter(
          (invocation) => invocation.messageId === upstreamMessageId,
        ),
        [{ messageId: upstreamMessageId, mode: "auto", createdBy: "user" }],
      );
    }).pipe(Effect.provide(makeTestLayer(harness)));
  }),
);

it.effect(
  "delivers an outside agent's message under its own envelope, with no sending thread",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService;
        const transport = yield* A2ADeliveryTransport;
        const sql = yield* SqlClient.SqlClient;
        const target = yield* seedTarget("outside-origin");
        const outsideId = outsideAgentParticipantId("transport-session");
        const messageId = LedgerMessageId.make("message:j5-a2a-delivery-outside-origin");
        const message = "The deploy is red.";
        yield* sql`
        INSERT INTO j5_a2a_outside_agent (participant_id, name, created_at)
        VALUES (${outsideId}, 'Claude Code (laptop)', '2026-10-12T12:00:00.000Z')
      `;

        yield* transport.deliverAgent({
          ...target.delivery,
          messageId,
          senderId: outsideId,
          exchangeId: null,
          exchangeRole: "none",
          message,
        });

        const upstreamMessageId = deliveryMessageId(messageId);
        const projection = yield* threads.getThreadProjection(target.threadId);
        const delivered = projection.messages.find(
          (candidate) => candidate.id === upstreamMessageId,
        );
        assert.equal(
          delivered?.text,
          formatOutsideAgentEnvelope({
            senderId: outsideId,
            senderName: "Claude Code (laptop)",
            message,
          }),
        );
        assert.equal(delivered?.createdBy, "agent");
        assert.notExists(delivered?.senderThreadId);
      }).pipe(Effect.provide(makeTestLayer(harness)));
    }),
);

it.effect("routes real archive and delete commands through lifecycle closure exactly once", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const orchestrator = yield* OrchestratorV2;
      const threads = yield* ThreadManagementService;
      const threadLifecycle = yield* ThreadLifecycleService;
      const ledger = yield* A2ALedger;
      const send = yield* A2ASendService;
      const lifecycle = yield* A2ALifecycleService;
      const sql = yield* SqlClient.SqlClient;
      const ledgerProjectId = LedgerProjectId.make("project:j5-a2a-lifecycle-command-path");
      const sender: AgentParticipant = {
        kind: "agent",
        id: ParticipantId.make("agent:j5-a2a-lifecycle-command-path-sender"),
        threadId: ThreadId.make("thread:j5-a2a-lifecycle-command-path-sender"),
      };
      const receiver: AgentParticipant = {
        kind: "agent",
        id: ParticipantId.make("agent:j5-a2a-lifecycle-command-path-receiver"),
        threadId: ThreadId.make("thread:j5-a2a-lifecycle-command-path-receiver"),
      };
      const createdAt = "2026-08-29T14:00:00.000Z";

      for (const [index, participant] of [sender, receiver].entries()) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:j5-a2a-lifecycle-command-path-create:${index}`),
          threadId: participant.threadId,
          projectId: ProjectId.make(`project:j5-a2a-lifecycle-command-path:${index}`),
          title: `J5 A2A lifecycle command path ${index}`,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
      }
      yield* ledger.ensureProject({ projectId: ledgerProjectId, createdAt });
      for (const [index, participant] of [sender, receiver].entries()) {
        yield* ledger.append({
          commandId: CommCommandId.make(`command:j5-a2a-lifecycle-command-path-join:${index}`),
          projectId: ledgerProjectId,
          acceptedAt: createdAt,
          event: {
            kind: "participant.joined",
            sender: null,
            receiver: participant.id,
            exchangeId: null,
            correlationId: null,
            payload: { participant },
            createdAt,
          },
        });
      }
      const opened = yield* send.send({
        commandId: CommCommandId.make("command:j5-a2a-lifecycle-command-path-open"),
        senderThreadId: sender.threadId,
        to: receiver.id,
        message: "Archive the reply-owing participant through the real lifecycle command.",
        expectReply: true,
        intent: "Prove the production archive bridge",
        acceptedAt: createdAt,
      });

      const storedLifecycleEvents = yield* threads.streamStoredEventsFrom().pipe(
        Stream.filter(
          (stored) =>
            stored.event.threadId === receiver.threadId &&
            (stored.event.type === "thread.archived" || stored.event.type === "thread.deleted"),
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* threadLifecycle.archive({
        commandId: CommandId.make("command:j5-a2a-lifecycle-command-path-archive"),
        threadId: receiver.threadId,
      });
      yield* threadLifecycle.unarchive({
        commandId: CommandId.make("command:j5-a2a-lifecycle-command-path-unarchive"),
        threadId: receiver.threadId,
      });
      yield* threadLifecycle.delete({
        commandId: CommandId.make("command:j5-a2a-lifecycle-command-path-delete"),
        threadId: receiver.threadId,
      });
      const stored = yield* Fiber.join(storedLifecycleEvents);
      assert.deepStrictEqual(
        Array.from(stored, (event) => event.event.type),
        ["thread.archived", "thread.deleted"],
      );
      for (const event of stored) yield* lifecycle.handleStoredEvent(event);

      const state = yield* sql<{
        readonly status: string;
        readonly dropped_events: number;
        readonly terminal_notices: number;
        readonly participant_deleted_events: number;
      }>`
        SELECT
          exchange.status,
          (
            SELECT COUNT(*)
            FROM j5_a2a_comm_event
            WHERE kind = 'exchange.dropped' AND exchange_id = ${opened.exchangeId}
          ) AS dropped_events,
          (
            SELECT COUNT(*)
            FROM j5_a2a_delivery
            WHERE exchange_role = 'terminal_notice' AND exchange_id = ${opened.exchangeId}
          ) AS terminal_notices,
          (
            SELECT COUNT(*)
            FROM j5_a2a_comm_event
            WHERE kind = 'participant.deleted' AND receiver = ${receiver.id}
          ) AS participant_deleted_events
        FROM j5_a2a_exchange AS exchange
        WHERE exchange.exchange_id = ${opened.exchangeId}
      `;
      assert.deepStrictEqual(state, [
        {
          status: "dropped",
          dropped_events: 1,
          terminal_notices: 1,
          participant_deleted_events: 1,
        },
      ]);
      assert.deepStrictEqual(yield* ledger.listMembership(ledgerProjectId), [
        {
          projectId: ledgerProjectId,
          participant: sender,
          joinedSeq: 1,
          updatedSeq: 1,
        },
      ]);
      const retiredSend = yield* Effect.flip(
        send.send({
          commandId: CommCommandId.make("command:j5-a2a-lifecycle-command-path-retired-send"),
          senderThreadId: receiver.threadId,
          to: sender.id,
          message: "Upstream unarchive must not revive A2A participation.",
          acceptedAt: createdAt,
        }),
      );
      assert.instanceOf(retiredSend, A2ASenderRetiredError);
      assert.include(retiredSend.message, "participant.left");
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

it.effect.each(
  (["completed", "interrupted", "failed"] as const).flatMap((terminal) =>
    // A steer Astra takes unasked, and one a sender asked for on another model.
    ([false, true] as const).map((asked) => ({ terminal, asked })),
  ),
)(
  "settles a committed steer truthfully after $terminal before execution (asked for: $asked)",
  ({ terminal, asked }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService;
        const transport = yield* A2ADeliveryTransport;
        const worker = yield* OrchestrationEffectWorkerV2;
        const sink = yield* EventSinkV2;
        const model = asked ? modelSelection.model : "gpt-6-astra";
        const seeded = yield* seedTarget(`post-commit-race-${terminal}-${String(asked)}`, model);
        const target = {
          ...seeded,
          delivery: asked ? { ...seeded.delivery, mode: "steer" as const } : seeded.delivery,
        };
        const running = yield* sink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "provider-turn.updated" &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* threads.sendToThread({
          projectId: target.projectId,
          threadId: target.threadId,
          commandId: CommandId.make("command:post-commit-race:start"),
          messageId: MessageId.make("message:post-commit-race:start"),
          text: "Inspect until the update arrives.",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.runOnce();
        yield* Fiber.join(running);
        const projection = yield* threads.getThreadProjection(target.threadId);
        const turn = (yield* Ref.get(harness.activeTurns)).get(target.threadId)!;
        const committed = yield* sink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "turn-item.updated" &&
              stored.event.payload.type === "user_message" &&
              stored.event.payload.inputIntent === "steer",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const delivery = yield* transport
          .deliverAgent(target.delivery)
          .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
        yield* Fiber.join(committed);
        const ended = yield* sink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "provider-turn.updated" &&
              stored.event.payload.status === terminal,
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* PubSub.publish(turn.events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            ...projection.providerTurns[0]!,
            status: terminal,
            completedAt: yield* DateTime.now,
          },
        });
        // The run waits on its finalization while the steer runs: upstream's continuing-run check
        // (pingdotgg/t3code#25611) lets it reach the adapter, which refuses an ended turn.
        yield* Ref.update(harness.endedTurns, (ended) =>
          new Set(ended).add(projection.providerTurns[0]!.id),
        );
        yield* Fiber.join(ended);
        // Drive the real worker's five attempts with controlled time, never sleeps.
        for (const delay of [0, 100, 200, 400, 800]) {
          yield* TestClock.adjust(delay);
          yield* worker.drain();
        }
        const outcome = yield* Fiber.join(delivery);
        assert.equal(outcome._tag, terminal === "completed" ? "Success" : "Failure");
        for (let retry = 0; retry < 2; retry++) {
          if (terminal === "completed") yield* transport.deliverAgent(target.delivery);
          else
            assert.equal(
              (yield* transport.deliverAgent(target.delivery).pipe(Effect.flip))._tag,
              "A2ADeliveryTransportError",
            );
        }
        const after = yield* threads.getThreadProjection(target.threadId);
        assert.lengthOf(after.runs, terminal === "completed" ? 2 : 1);
        const messages = after.messages.filter(
          (message) => message.id === deliveryMessageId(target.messageId),
        );
        assert.lengthOf(messages, 1);
        if (terminal === "completed") {
          const followUp = after.runs.find((run) => run.userMessageId === messages[0]!.id);
          assert.equal(followUp?.modelSelection.model, model);
        }
        assert.lengthOf(yield* Ref.get(harness.steerInputs), 0);
        assert.lengthOf(yield* Ref.get(harness.interruptInputs), 0);
        // Cancelling reads the steer's outcome, whichever command it was dispatched under: a
        // steer no provider took was never delivered, though its message sits in the thread.
        if (terminal !== "completed") {
          assert.equal(
            yield* transport.cancelAgent({
              receiverId: target.delivery.receiverId,
              messageId: target.messageId,
            }),
            "cancelled",
          );
        }
      }).pipe(Effect.provide(makeTestLayer(harness)));
    }),
);

it.effect.each(["default", "steer"] as const)(
  "bounds a missing %s acknowledgment and recognizes a later success without reinjection",
  (mode) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const threads = yield* ThreadManagementService;
        const transport = yield* A2ADeliveryTransport;
        const worker = yield* OrchestrationEffectWorkerV2;
        const sink = yield* EventSinkV2;
        const target = yield* seedTarget("receipt-timeout", "gpt-6-astra");
        const running = yield* sink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "provider-turn.updated" &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* threads.sendToThread({
          projectId: target.projectId,
          threadId: target.threadId,
          commandId: CommandId.make("command:receipt-timeout:start"),
          messageId: MessageId.make("message:receipt-timeout:start"),
          text: "Inspect until the update arrives.",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.runOnce();
        yield* Fiber.join(running);
        // A default delivery steers through upstream's `auto`; both wait on the same observer.
        const steered =
          mode === "steer" ? ({ ...target.delivery, mode } as const) : target.delivery;
        const delivery = yield* transport
          .deliverAgent(steered)
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(harness.steerObserverWaiting);
        // Leave the native effect pending: no provider receipt is available.
        yield* TestClock.adjust("30 seconds");
        const failure = yield* Fiber.join(delivery);
        assert.equal(failure._tag, "A2ADeliveryTransportError");
        assert.isTrue(Cause.isTimeoutError(failure.cause));
        assert.lengthOf(yield* Ref.get(harness.steerInputs), 0);
        // Timing out only detaches the observer. The original effect can settle.
        yield* worker.drain();
        yield* transport.deliverAgent(steered);
        assert.lengthOf(yield* Ref.get(harness.steerInputs), 1);
        const after = yield* threads.getThreadProjection(target.threadId);
        assert.lengthOf(after.runs, 1);
        assert.lengthOf(
          after.messages.filter((message) => message.id === deliveryMessageId(target.messageId)),
          1,
        );
      }).pipe(Effect.provide(makeTestLayer(harness)));
    }),
);

it.effect(
  "carries a registered agent's ask through the human inbox and returns one durable reply",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const base = makeTestLayer(harness);
      const joined = Layer.mergeAll(
        sendServiceLayer.pipe(Layer.provide(peerDirectoryNoneLayer)),
        deliveryWorkerLayer,
        humanInboxLayer,
        homeRegistrarLayer,
      ).pipe(Layer.provideMerge(base));
      yield* Effect.gen(function* () {
        const ledger = yield* A2ALedger;
        const registrar = yield* A2AHomeRegistrar;
        const send = yield* A2ASendService;
        const inbox = yield* A2AHumanInbox;
        const delivery = yield* A2ADeliveryWorker;
        const orchestrator = yield* OrchestratorV2;
        const worker = yield* OrchestrationEffectWorkerV2;
        const outbox = yield* EffectOutboxV2;
        const sink = yield* EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const createdAt = DateTime.formatIso(yield* DateTime.now);
        const target = yield* seedTarget("human-roundtrip", modelSelection.model, registrar);
        const home = yield* registrar.getHomeForThread(target.threadId);
        assert.equal(home.projectId, target.ledgerProjectId);
        assert.equal(home.participantId, target.receiverId);
        const personId = ParticipantId.make("human:joined-message-path");
        yield* sql`
        INSERT INTO j5_a2a_human_person (person_id, is_local_operator, created_at)
        VALUES (${personId}, 1, ${createdAt})
      `;
        yield* sql`
        INSERT INTO j5_a2a_person_level (person_id, scope_kind, scope_id, level, created_at, updated_at)
        VALUES (${personId}, 'server', '', 'owner', ${createdAt}, ${createdAt})
      `;
        const ask = {
          commandId: CommCommandId.make("command:joined-message-path:ask"),
          senderThreadId: target.threadId,
          to: personId,
          message: "Please verify the scoped delivery result.",
          expectReply: true,
          intent: "Review the delivery result",
          urgency: "blocking" as const,
          acceptedAt: createdAt,
        };
        const accepted = yield* send.send(ask);
        assert.equal(accepted.exchangeState, "open");
        assert.deepStrictEqual(yield* send.send(ask), accepted);
        assert.deepStrictEqual(yield* inbox.list(personId), []);
        assert.lengthOf(yield* Ref.get(harness.startedInputs), 0);
        const milestones = yield* delivery.drain;
        assert.deepStrictEqual(
          milestones.map(({ messageId, state }) => ({ messageId, state })),
          [{ messageId: accepted.messageId, state: "delivered" }],
        );
        const obligations = yield* inbox.list(personId);
        assert.lengthOf(obligations, 1);
        assert.equal(obligations[0]?.exchangeId, accepted.exchangeId);
        const answer = {
          commandId: CommCommandId.make("command:joined-message-path:answer"),
          personId,
          exchangeId: accepted.exchangeId!,
          message: "Verified the intended recipient and the durable receipt.",
          acceptedAt: createdAt,
        };
        // As a shared conversation records a reply when it is accepted: who sent it, by the
        // name and level they had then, and the note due, which the delivery then carries.
        const note =
          "<j5_shared_conversation>\nWho can write: Jackson (owner).\n</j5_shared_conversation>";
        const replied = yield* inbox.answer(answer, (reply) =>
          sql`
            INSERT INTO j5_a2a_message_author (
              thread_id, message_id, person_id, display_name, level, note, told_json,
              stored_prefix, created_at
            ) VALUES (
              ${reply.threadId}, ${deliveryMessageId(reply.messageId)}, ${personId}, 'Jackson',
              'owner', ${note}, '[]', '', ${createdAt}
            )
          `.pipe(Effect.asVoid, Effect.orDie),
        );
        // Renamed after the reply was accepted: it still reaches the agent under the old name.
        yield* sql`UPDATE j5_a2a_human_person SET display_name = 'Jack' WHERE person_id = ${personId}`;
        assert.deepStrictEqual(yield* inbox.answer(answer), replied);
        assert.equal(replied.exchangeState, "closed");
        assert.deepStrictEqual(yield* inbox.list(personId), []);
        assert.lengthOf(yield* inbox.list(personId, "answered"), 1);
        assert.lengthOf((yield* orchestrator.getThreadProjection(target.threadId)).messages, 0);
        const replyMilestones = yield* delivery.drain;
        assert.deepStrictEqual(
          replyMilestones.map(({ messageId, state }) => ({ messageId, state })),
          [{ messageId: replied.messageId, state: "delivered" }],
        );
        const upstreamMessageId = deliveryMessageId(replied.messageId);
        const receipt = yield* sql<{ readonly aggregate_id: string; readonly status: string }>`
        SELECT aggregate_id, status FROM orchestration_command_receipts
        WHERE command_id = ${deliveryCommandId(replied.messageId)}
      `;
        assert.deepStrictEqual(receipt, [{ aggregate_id: target.threadId, status: "accepted" }]);
        assert.lengthOf(yield* Ref.get(harness.startedInputs), 0);
        const effects = yield* outbox.listByCommandId(deliveryCommandId(replied.messageId));
        const start = effects.find((effect) => effect.request.type === "provider-turn.start");
        assert.isDefined(start);
        assert.equal(start?.status, "pending");
        const running = yield* sink.stream({ threadId: target.threadId }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "provider-turn.updated" &&
              stored.event.payload.status === "running",
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        yield* worker.drain();
        yield* Fiber.join(running);
        yield* outbox.awaitSettled(start!.id);
        assert.equal(Option.getOrThrow(yield* outbox.get(start!.id)).status, "succeeded");
        const inputs = yield* Ref.get(harness.startedInputs);
        assert.lengthOf(inputs, 1);
        assert.equal(inputs[0]?.threadId, target.threadId);
        assert.equal(inputs[0]?.message.messageId, upstreamMessageId);
        assert.include(inputs[0]!.message.text, answer.message);
        assert.isTrue(
          inputs[0]!.message.text.startsWith(
            `${note}\n[Message from Jackson (owner) (${personId})]\n\n${answer.message}`,
          ),
          inputs[0]!.message.text,
        );
        assert.equal(inputs[0]?.message.createdBy, "user");
        // The reply's record is keyed by the id the delivered message carries.
        assert.lengthOf(
          yield* sql`
            SELECT 1 FROM j5_a2a_message_author WHERE message_id = ${inputs[0]!.message.messageId}
          `,
          1,
        );
        assert.deepStrictEqual(yield* delivery.drain, []);
        assert.equal(yield* worker.drain(), 0);
        assert.deepStrictEqual(yield* send.send(ask), accepted);
        assert.deepStrictEqual(yield* inbox.answer(answer), replied);
        const facts = yield* ledger.readEvents({
          projectId: target.ledgerProjectId,
          cursor: { afterSeq: 0 },
          limit: 100,
        });
        assert.equal(facts.events.filter((event) => event.kind === "exchange.opened").length, 1);
        assert.equal(facts.events.filter((event) => event.kind === "exchange.closed").length, 1);
        assert.lengthOf((yield* orchestrator.getThreadProjection(target.threadId)).messages, 1);
      }).pipe(Effect.provide(joined));
    }),
);

it.effect("refuses an unavailable participant without dispatching to a fallback recipient", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const target = yield* seedTarget("refused-route");
      const transport = yield* A2ADeliveryTransport;
      const threads = yield* ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const error = yield* transport
        .deliverAgent({ ...target.delivery, receiverId: ParticipantId.make("agent:unavailable") })
        .pipe(Effect.flip);
      if (error._tag !== "A2ADeliveryTransportError") return yield* Effect.die(error);
      assert.equal(error.operation, "deliver agent");
      assert.include(String(error.cause), "membership disappeared before delivery");
      assert.deepStrictEqual(yield* Ref.get(harness.deliveryInvocations), []);
      assert.deepStrictEqual(yield* Ref.get(harness.startedInputs), []);
      const projection = yield* threads.getThreadProjection(target.threadId);
      assert.lengthOf(projection.messages, 0);
      assert.lengthOf(projection.runs, 0);
      assert.deepStrictEqual(
        yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM orchestration_command_receipts
          WHERE command_id = ${deliveryCommandId(target.messageId)}
        `,
        [{ count: 0 }],
      );
    }).pipe(Effect.provide(makeTestLayer(harness)));
  }),
);

it.effect.each([
  {
    crossProject: false,
    label:
      "dispatches a same-project peer ask and reply once through the accepted ledger operation",
  },
  {
    crossProject: true,
    label: "dispatches a cross-project peer ask and reply once, closing the asker's Exchange",
  },
])("$label", ({ crossProject }) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const base = makeTestLayer(harness);
    const joined = Layer.mergeAll(
      sendServiceLayer.pipe(Layer.provide(peerDirectoryNoneLayer)),
      deliveryWorkerLayer,
      homeRegistrarLayer,
    ).pipe(Layer.provideMerge(base));
    yield* Effect.gen(function* () {
      const registrar = yield* A2AHomeRegistrar;
      const sender = yield* seedTarget("joined-sender", modelSelection.model, registrar);
      const receiver = yield* seedTarget(
        "joined-receiver",
        modelSelection.model,
        registrar,
        crossProject ? undefined : sender.ledgerProjectId,
      );
      const send = yield* A2ASendService;
      const delivery = yield* A2ADeliveryWorker;
      const orchestrator = yield* OrchestratorV2;
      const worker = yield* OrchestrationEffectWorkerV2;
      const sink = yield* EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const ask = {
        commandId: CommCommandId.make("command:cross-project:joined-ask"),
        senderThreadId: sender.threadId,
        to: receiver.receiverId,
        message: "Confirm receipt from your own project.",
        expectReply: true,
        intent: "Check cross-project delivery",
        acceptedAt: DateTime.formatIso(yield* DateTime.now),
      };
      const accepted = yield* send.send(ask);
      assert.deepStrictEqual(yield* send.send(ask), accepted);
      assert.equal(accepted.exchangeState, "open");
      assert.lengthOf((yield* orchestrator.getThreadProjection(receiver.threadId)).messages, 0);
      assert.lengthOf(yield* Ref.get(harness.startedInputs), 0);
      const milestones = yield* delivery.drain;
      assert.deepStrictEqual(
        milestones.map(({ messageId, state }) => ({ messageId, state })),
        [{ messageId: accepted.messageId, state: "delivered" }],
      );
      const receipt = yield* sql<{ readonly aggregate_id: string; readonly status: string }>`
        SELECT aggregate_id, status FROM orchestration_command_receipts
        WHERE command_id = ${deliveryCommandId(accepted.messageId)}
      `;
      assert.deepStrictEqual(receipt, [{ aggregate_id: receiver.threadId, status: "accepted" }]);
      const running = yield* sink.stream({ threadId: receiver.threadId }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "provider-turn.updated" &&
            stored.event.payload.status === "running",
        ),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* worker.drain();
      yield* Fiber.join(running);
      const inputs = yield* Ref.get(harness.startedInputs);
      assert.lengthOf(inputs, 1);
      assert.equal(inputs[0]?.threadId, receiver.threadId);
      assert.equal(inputs[0]?.message.messageId, deliveryMessageId(accepted.messageId));
      assert.include(inputs[0]!.message.text, ask.message);
      const replyInput = {
        commandId: CommCommandId.make("command:cross-project:joined-reply"),
        senderThreadId: receiver.threadId,
        to: sender.receiverId,
        exchangeId: accepted.exchangeId!,
        message: "Confirmed from the recipient's project.",
        acceptedAt: ask.acceptedAt,
      };
      const reply = yield* send.send(replyInput);
      assert.equal(reply.exchangeState, "closed");
      assert.deepStrictEqual(yield* send.send(replyInput), reply);
      const replyMilestones = yield* delivery.drain;
      assert.deepStrictEqual(
        replyMilestones.map(({ messageId, state }) => ({ messageId, state })),
        [{ messageId: reply.messageId, state: "delivered" }],
      );
      assert.deepStrictEqual(yield* delivery.drain, []);
      const origin = yield* orchestrator.getThreadProjection(sender.threadId);
      assert.equal(
        origin.messages.filter((message) => message.id === deliveryMessageId(reply.messageId))
          .length,
        1,
      );
      assert.deepStrictEqual(
        yield* sql<{ readonly project_id: string; readonly status: string }>`
        SELECT project_id, status FROM j5_a2a_exchange WHERE exchange_id = ${accepted.exchangeId}
      `,
        [{ project_id: sender.ledgerProjectId, status: "closed" }],
      );
      assert.deepStrictEqual(yield* send.send(ask), accepted);
      assert.deepStrictEqual(yield* send.send(replyInput), reply);
      assert.lengthOf(yield* Ref.get(harness.startedInputs), 1);
    }).pipe(Effect.provide(joined));
  }),
);

const startPendingTestTurn = Effect.fn("A2AIntegration.startPendingTestTurn")(function* (
  threadId: ThreadId,
) {
  const sink = yield* EventSinkV2;
  const worker = yield* OrchestrationEffectWorkerV2;
  const projection = yield* (yield* ThreadManagementService).getThreadProjection(threadId);
  const runId = projection.runs.at(-1)!.id;
  const running = yield* sink.stream({ threadId }).pipe(
    Stream.filter(
      (stored) =>
        stored.event.type === "provider-turn.updated" &&
        stored.event.runId === runId &&
        stored.event.payload.status === "running",
    ),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
  yield* runWorkerUntil(worker, running);
});

const finishTestTurn = Effect.fn("A2AIntegration.finishTestTurn")(function* (
  harness: DeliveryHarness,
  threadId: ThreadId,
  failure: OrchestrationV2ProviderFailure | null = null,
) {
  const turn = (yield* Ref.get(harness.activeTurns)).get(threadId)!;
  const sink = yield* EventSinkV2;
  const worker = yield* OrchestrationEffectWorkerV2;
  const completed = yield* sink.stream({ threadId }).pipe(
    Stream.filter(
      (stored) =>
        stored.event.type === "run.updated" &&
        stored.event.runId === turn.runId &&
        stored.event.payload.status === (failure === null ? "completed" : "failed"),
    ),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
  const terminal = {
    type: "turn.terminal",
    driver,
    providerThreadId: turn.providerThreadId,
    providerTurnId: turn.providerTurnId,
    runOrdinal: turn.runOrdinal,
    threadDisposition: "reusable",
  } as const;
  yield* PubSub.publish(
    turn.events,
    failure === null
      ? { ...terminal, status: "completed", failure }
      : { ...terminal, status: "failed", failure, failureItemOrdinal: 1 },
  );
  yield* runWorkerUntil(worker, completed);
});

const makeMessageLifecycleLayer = (
  harness: DeliveryHarness,
  settings: Parameters<typeof ServerSettingsService.layerTest>[0] = {},
) => {
  const base = makeTestLayer(harness, settings);
  const messages = Layer.mergeAll(
    sendServiceLayer.pipe(Layer.provide(peerDirectoryNoneLayer)),
    deliveryWorkerLayer,
    humanInboxLayer,
    homeRegistrarLayer,
  ).pipe(Layer.provideMerge(base));
  return Layer.mergeAll(lifecycleServiceLayer, threadLifecycleServiceLayer).pipe(
    Layer.provideMerge(messages),
  );
};

it.effect(
  "keeps an open human obligation through upstream settlement and wakes once on its reply",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-09-01T12:00:00Z"));
      const harness = yield* makeHarness;
      const base = makeMessageLifecycleLayer(harness, { sidebarAutoSettleAfterDays: 1 });
      const settlement = Layer.effect(
        ThreadSettlement.ThreadSettlementServiceV2,
        ThreadSettlement.make,
      ).pipe(
        Layer.provide(ProjectionStore.layer),
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectStore.ProjectStoreV2)({
              listShells: () => Effect.succeed([]),
            }),
            Layer.mock(GitManager)({}),
            Layer.mock(PullRequestService)({
              subscribeMerges: Effect.succeed(Stream.never),
              subscribeRefreshes: Stream.never,
            }),
            Layer.mock(TerminalManager.TerminalManager)({
              closeOnSettle: () => Effect.void,
              hasActiveSubprocess: () => Effect.succeed(false),
            }),
            Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
              runForThread: () => Effect.succeed({ status: "no-script" } as const),
            }),
          ),
        ),
        Layer.provideMerge(base),
      );
      yield* Effect.gen(function* () {
        const registrar = yield* A2AHomeRegistrar;
        const target = yield* seedTarget("settlement-reply", modelSelection.model, registrar);
        const threads = yield* ThreadManagementService;
        yield* threads.sendToThread({
          commandId: CommandId.make("command:settlement:initial"),
          projectId: target.projectId,
          threadId: target.threadId,
          messageId: MessageId.make("message:settlement:initial"),
          text: "Prepare a result for human review.",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        yield* startPendingTestTurn(target.threadId);
        yield* finishTestTurn(harness, target.threadId);
        const sql = yield* SqlClient.SqlClient;
        const personId = ParticipantId.make("human:settlement-review");
        const acceptedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO j5_a2a_human_person (person_id, is_local_operator, created_at) VALUES (${personId}, 1, ${acceptedAt})`;
        yield* sql`INSERT INTO j5_a2a_person_level (person_id, scope_kind, scope_id, level, created_at, updated_at) VALUES (${personId}, 'server', '', 'owner', ${acceptedAt}, ${acceptedAt})`;
        const send = yield* A2ASendService;
        const delivery = yield* A2ADeliveryWorker;
        const inbox = yield* A2AHumanInbox;
        const ask = yield* send.send({
          commandId: CommCommandId.make("command:settlement:ask"),
          senderThreadId: target.threadId,
          to: personId,
          message: "Please review the prepared result.",
          expectReply: true,
          intent: "Review prepared result",
          urgency: "blocking",
          acceptedAt,
        });
        yield* delivery.drain;
        const before = yield* threads.getThreadProjection(target.threadId);
        const obligation = yield* inbox.list(personId);
        assert.lengthOf(obligation, 1);
        yield* TestClock.setTime(Date.parse("2026-09-03T12:00:00Z"));
        const sink = yield* EventSinkV2;
        const settledReceipt = yield* sink.stream({ threadId: target.threadId }).pipe(
          Stream.filter((stored) => stored.event.type === "thread.settled"),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const service = yield* ThreadSettlement.ThreadSettlementServiceV2;
        yield* service.start();
        const settled = yield* Fiber.join(settledReceipt);
        assert.isTrue(Option.isSome(settled));
        if (Option.isSome(settled))
          assert.isFalse(yield* (yield* A2ALifecycleService).handleStoredEvent(settled.value));
        const after = yield* threads.getThreadProjection(target.threadId);
        assert.equal(after.thread.settledOverride, "settled");
        assert.deepStrictEqual(after.messages, before.messages);
        assert.deepStrictEqual(yield* inbox.list(personId), obligation);
        assert.deepStrictEqual(
          yield* sql`SELECT status FROM j5_a2a_exchange WHERE exchange_id = ${ask.exchangeId}`,
          [{ status: "open" }],
        );
        const answerInput = {
          commandId: CommCommandId.make("command:settlement:reply"),
          personId,
          exchangeId: ask.exchangeId!,
          message: "Reviewed; proceed with the result.",
          acceptedAt: DateTime.formatIso(yield* DateTime.now),
        };
        const answer = yield* inbox.answer(answerInput);
        assert.deepStrictEqual(yield* inbox.answer(answerInput), answer);
        yield* delivery.drain;
        const awake = yield* threads.getThreadProjection(target.threadId);
        assert.isNull(awake.thread.settledOverride);
        assert.lengthOf(
          awake.messages.filter((message) => message.id === deliveryMessageId(answer.messageId)),
          1,
        );
        yield* startPendingTestTurn(target.threadId);
        assert.lengthOf(yield* Ref.get(harness.startedInputs), 2);
        assert.deepStrictEqual(yield* delivery.drain, []);
        assert.deepStrictEqual(yield* inbox.list(personId), []);
        assert.deepStrictEqual(
          yield* sql`SELECT status FROM j5_a2a_exchange WHERE exchange_id = ${ask.exchangeId}`,
          [{ status: "closed" }],
        );
      }).pipe(Effect.provide(settlement));
    }),
);

it.effect.each([false, true])(
  "recovers a delivered human reply without reopening its exchange (restart opt-in=%s)",
  (enabled) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const target = yield* seedTarget(
          "restart-reply",
          modelSelection.model,
          yield* A2AHomeRegistrar,
        );
        const send = yield* A2ASendService;
        const inbox = yield* A2AHumanInbox;
        const delivery = yield* A2ADeliveryWorker;
        const threads = yield* ThreadManagementService;
        const sql = yield* SqlClient.SqlClient;
        const personId = ParticipantId.make("human:restart-review");
        const acceptedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO j5_a2a_human_person (person_id, is_local_operator, created_at) VALUES (${personId}, 1, ${acceptedAt})`;
        yield* sql`INSERT INTO j5_a2a_person_level (person_id, scope_kind, scope_id, level, created_at, updated_at) VALUES (${personId}, 'server', '', 'owner', ${acceptedAt}, ${acceptedAt})`;
        const askInput = {
          commandId: CommCommandId.make("command:restart:ask"),
          senderThreadId: target.threadId,
          to: personId,
          message: "Please review before I continue.",
          expectReply: true,
          intent: "Review before continuing",
          urgency: "blocking" as const,
          acceptedAt,
        };
        const ask = yield* send.send(askInput);
        yield* delivery.drain;
        const answerInput = {
          commandId: CommCommandId.make("command:restart:reply"),
          personId,
          exchangeId: ask.exchangeId!,
          message: "Reviewed; finish the remaining work.",
          acceptedAt,
        };
        const answer = yield* inbox.answer(answerInput);
        yield* delivery.drain;
        yield* startPendingTestTurn(target.threadId);
        const before = yield* threads.getThreadProjection(target.threadId);
        const sourceRun = before.runs[0]!;
        const nativeRef = before.providerThreads.find(
          (thread) => thread.id === sourceRun.providerThreadId,
        )!.nativeThreadRef;
        const recovered = yield* (yield* ProviderRuntimeRecoveryService).recover;
        assert.equal(recovered.terminalizedRuns, 1);
        const continuationEffect = yield* (yield* EffectOutboxV2).get(
          `effect:restart-continuation:${sourceRun.id}`,
        );
        assert.equal(Option.isSome(continuationEffect), enabled);
        if (Option.isSome(continuationEffect))
          assert.equal(continuationEffect.value.status, "pending");
        // Recovery leaves restart continuation parked until the ordinary worker starts.
        assert.lengthOf(yield* Ref.get(harness.startedInputs), 1);
        yield* (yield* ProviderSessionManagerV2).shutdown;
        yield* (yield* OrchestrationEffectWorkerV2).drain();
        const after = yield* threads.getThreadProjection(target.threadId);
        assert.equal(after.runs.find((run) => run.id === sourceRun.id)?.status, "cancelled");
        const continuationId = MessageId.make(`message:restart-continuation:${sourceRun.id}`);
        assert.lengthOf(
          after.messages.filter((message) => message.id === continuationId),
          enabled ? 1 : 0,
        );
        assert.lengthOf(
          after.messages.filter((message) => message.id === deliveryMessageId(answer.messageId)),
          1,
        );
        assert.deepStrictEqual(yield* inbox.answer(answerInput), answer);
        assert.deepStrictEqual(yield* send.send(askInput), ask);
        assert.deepStrictEqual(yield* delivery.drain, []);
        assert.deepStrictEqual(
          yield* sql`SELECT status FROM j5_a2a_exchange WHERE exchange_id = ${ask.exchangeId}`,
          [{ status: "closed" }],
        );
        assert.deepStrictEqual(yield* inbox.list(personId), []);
        if (enabled) {
          yield* startPendingTestTurn(target.threadId);
          const inputs = yield* Ref.get(harness.startedInputs);
          assert.lengthOf(inputs, 2);
          assert.equal(inputs[1]?.message.messageId, continuationId);
          assert.deepStrictEqual(inputs[1]?.providerThread.nativeThreadRef, nativeRef);
          assert.deepStrictEqual(
            (yield* Ref.get(harness.resumedThreads)).at(-1)?.nativeThreadRef,
            nativeRef,
          );
        } else {
          assert.lengthOf(yield* Ref.get(harness.startedInputs), 1);
          assert.equal(yield* (yield* OrchestrationEffectWorkerV2).drain(), 0);
        }
      }).pipe(
        Effect.provide(
          makeMessageLifecycleLayer(harness, { continueThreadsAfterServerUpdate: enabled }),
        ),
      );
    }),
);

it.effect.each(["archive", "delete"] as const)(
  "does not execute a prepared restart continuation after recipient %s",
  (terminal) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const target = yield* seedTarget(
          `restart-${terminal}`,
          modelSelection.model,
          yield* A2AHomeRegistrar,
        );
        yield* (yield* A2ADeliveryTransport).deliverAgent(target.delivery);
        yield* startPendingTestTurn(target.threadId);
        const recovery = yield* ProviderRuntimeRecoveryService;
        yield* recovery.prepareForShutdown;
        yield* (yield* ThreadLifecycleService)[terminal]({
          commandId: CommandId.make(`command:restart:${terminal}`),
          threadId: target.threadId,
        });
        yield* recovery.recover;
        yield* (yield* ProviderSessionManagerV2).shutdown;
        yield* (yield* OrchestrationEffectWorkerV2).drain();
        const after = yield* (yield* ThreadManagementService).getThreadProjection(target.threadId);
        assert.isNotNull(terminal === "archive" ? after.thread.archivedAt : after.thread.deletedAt);
        assert.lengthOf(
          after.messages.filter((message) =>
            String(message.id).startsWith("message:restart-continuation:"),
          ),
          0,
        );
        // Upstream removes a deleted thread's history.
        assert.lengthOf(after.runs, terminal === "delete" ? 0 : 1);
        assert.lengthOf(yield* Ref.get(harness.startedInputs), 1);
      }).pipe(
        Effect.provide(
          makeMessageLifecycleLayer(harness, { continueThreadsAfterServerUpdate: true }),
        ),
      );
    }),
);

const replayLifecycleThrough = Effect.fn("A2AIntegration.replayLifecycleThrough")(function* (
  sequence: number,
) {
  const threads = yield* ThreadManagementService;
  const boundedThreads = ThreadManagementService.of({
    ...threads,
    streamStoredEventsFrom: (input) =>
      (input?.afterSequence ?? 0) >= sequence
        ? Stream.empty
        : threads
            .streamStoredEventsFrom(input)
            .pipe(Stream.takeUntil((stored) => stored.sequence >= sequence)),
  });
  yield* Effect.gen(function* () {
    yield* (yield* A2ALifecycleService).replayCommittedEvents;
  }).pipe(
    Effect.provide(Layer.fresh(lifecycleServiceLayer)),
    Effect.provideService(ThreadManagementService, boundedThreads),
  );
});

it.effect(
  "closes only the removed project's obligations once through real project deletion and cursor replay",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const base = makeMessageLifecycleLayer(harness);
      const enrichment = {
        repositoryIdentity: null,
        faviconPath: null,
        repositoryIdentityResolved: true,
      };
      const projects = ProjectServiceLayerLive.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ProjectEnrichmentService)({
              getAvailable: () => Effect.succeed(enrichment),
              peek: () => Effect.succeed(enrichment),
              invalidate: () => Effect.void,
            }),
            Layer.mock(WorkspacePaths)({ normalizeWorkspaceRoot: (root) => Effect.succeed(root) }),
          ),
        ),
        Layer.provide(serverConfigLayer),
        Layer.provideMerge(base),
      );
      yield* Effect.gen(function* () {
        const registrar = yield* A2AHomeRegistrar;
        const first = yield* seedTarget("project-remove-first", modelSelection.model, registrar);
        const second = yield* seedTarget(
          "project-remove-second",
          modelSelection.model,
          registrar,
          first.ledgerProjectId,
          first.projectId,
        );
        const survivor = yield* seedTarget(
          "project-remove-survivor",
          modelSelection.model,
          registrar,
          first.ledgerProjectId,
        );
        const projectService = yield* ProjectService.ProjectService;
        const filesystem = yield* FileSystem.FileSystem;
        yield* projectService.create({
          commandId: CommandId.make("command:project-remove:create"),
          projectId: first.projectId,
          title: "Disposable project removal",
          workspaceRoot: yield* filesystem.makeTempDirectoryScoped({
            prefix: "j5-project-remove-",
          }),
        });
        const send = yield* A2ASendService;
        const delivery = yield* A2ADeliveryWorker;
        const inbox = yield* A2AHumanInbox;
        const sql = yield* SqlClient.SqlClient;
        const personId = ParticipantId.make("human:project-remove");
        const acceptedAt = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO j5_a2a_human_person (person_id, is_local_operator, created_at) VALUES (${personId}, 1, ${acceptedAt})`;
        yield* sql`INSERT INTO j5_a2a_person_level (person_id, scope_kind, scope_id, level, created_at, updated_at) VALUES (${personId}, 'server', '', 'owner', ${acceptedAt}, ${acceptedAt})`;
        const peerAsk = yield* send.send({
          commandId: CommCommandId.make("command:project-remove:peer-ask"),
          senderThreadId: survivor.threadId,
          to: first.receiverId,
          message: "Return the project result.",
          expectReply: true,
          intent: "Return project result",
          acceptedAt,
        });
        const humanAsk = yield* send.send({
          commandId: CommCommandId.make("command:project-remove:human-ask"),
          senderThreadId: second.threadId,
          to: personId,
          message: "Review this project's result.",
          expectReply: true,
          intent: "Review project result",
          urgency: "blocking",
          acceptedAt,
        });
        const survivingAsk = yield* send.send({
          commandId: CommCommandId.make("command:project-remove:surviving-ask"),
          senderThreadId: survivor.threadId,
          to: personId,
          message: "Keep this unrelated request.",
          expectReply: true,
          intent: "Unrelated surviving request",
          urgency: "soon",
          acceptedAt,
        });
        yield* delivery.drain;
        assert.lengthOf(yield* inbox.list(personId), 2);
        const threads = yield* ThreadManagementService;
        const storedDeletions = yield* threads.streamStoredEventsFrom().pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "thread.deleted" &&
              [first.threadId, second.threadId].includes(stored.event.threadId),
          ),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        const deletion = {
          commandId: CommandId.make("command:project-remove:delete"),
          projectId: first.projectId,
          force: true,
        };
        yield* projectService.delete(deletion);
        const stored = yield* Fiber.join(storedDeletions);
        assert.lengthOf(stored, 2);
        const lastSequence = Math.max(...stored.map((event) => event.sequence));
        // Rebuild the bridge service twice, retaining the database cursor as a restart would.
        yield* replayLifecycleThrough(lastSequence);
        yield* replayLifecycleThrough(lastSequence);
        for (const event of stored) yield* (yield* A2ALifecycleService).handleStoredEvent(event);
        // A retried delete replays its receipt; it deletes nothing a second time.
        assert.isNotNull((yield* projectService.delete(deletion)).deletedAt);
        yield* delivery.drain;
        assert.deepStrictEqual(yield* delivery.drain, []);
        const memberships = yield* (yield* A2ALedger).listMembership(first.ledgerProjectId);
        assert.deepStrictEqual(
          memberships.map((membership) => membership.participant.id),
          [survivor.receiverId],
        );
        assert.deepStrictEqual(
          (yield* inbox.list(personId)).map((row) => row.exchangeId),
          [survivingAsk.exchangeId],
        );
        for (const exchangeId of [peerAsk.exchangeId, humanAsk.exchangeId]) {
          const rows = yield* sql`
          SELECT status,
            (SELECT COUNT(*) FROM j5_a2a_comm_event WHERE kind = 'exchange.dropped' AND exchange_id = ${exchangeId}) AS dropped,
            (SELECT COUNT(*) FROM j5_a2a_delivery WHERE exchange_role = 'terminal_notice' AND exchange_id = ${exchangeId}) AS notices
          FROM j5_a2a_exchange WHERE exchange_id = ${exchangeId}`;
          assert.deepStrictEqual(rows, [{ status: "dropped", dropped: 1, notices: 1 }]);
        }
        for (const target of [first, second]) {
          assert.isNotNull((yield* threads.getThreadProjection(target.threadId)).thread.deletedAt);
          assert.deepStrictEqual(
            yield* sql`SELECT COUNT(*) AS count FROM j5_a2a_comm_event WHERE kind = 'participant.deleted' AND receiver = ${target.receiverId}`,
            [{ count: 1 }],
          );
        }
        const outside = yield* threads.getThreadProjection(survivor.threadId);
        assert.isNull(outside.thread.deletedAt);
        assert.lengthOf(outside.messages, 1);
        assert.lengthOf(yield* Ref.get(harness.startedInputs), 0);
        const oldAnswer = yield* inbox
          .answer({
            commandId: CommCommandId.make("command:project-remove:late-answer"),
            personId,
            exchangeId: humanAsk.exchangeId!,
            message: "This late answer cannot revive removed work.",
            acceptedAt,
          })
          .pipe(Effect.exit);
        assert.equal(oldAnswer._tag, "Failure");
      }).pipe(Effect.provide(projects));
    }),
);

it.effect.each([false, true])(
  "cancels accepted queued delivery permanently across archive/unarchive (sender archived=%s)",
  (archiveSender) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const source = yield* seedTarget("cancel-source");
        const target = yield* seedTarget("cancel-target");
        const threads = yield* ThreadManagementService;
        const lifecycle = yield* A2ALifecycleService;
        const threadLifecycle = yield* ThreadLifecycleService;
        yield* threads.sendToThread({
          projectId: target.projectId,
          threadId: target.threadId,
          commandId: CommandId.make("cancel:active"),
          messageId: MessageId.make("cancel:active"),
          text: "Existing work",
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "web",
        });
        yield* startPendingTestTurn(target.threadId);
        const sent = yield* (yield* A2ASendService).send({
          commandId: CommCommandId.make("cancel:send"),
          senderThreadId: source.threadId,
          to: target.receiverId,
          message: "Must not execute if cancelled",
          mode: "queue",
          acceptedAt: "2026-09-12T00:00:00.000Z",
        });
        // A real dispatch receipt exists, but the process has not yet committed its A2A outcome.
        yield* (yield* A2ADeliveryTransport).deliverAgent({
          ...target.delivery,
          originProjectId: source.ledgerProjectId,
          senderId: source.receiverId,
          messageId: sent.messageId,
          exchangeId: null,
          exchangeRole: "none",
          message: "Must not execute if cancelled",
          mode: "queue",
        });
        const queued = (yield* threads.getThreadProjection(target.threadId)).runs.find(
          (run) => run.userMessageId === deliveryMessageId(sent.messageId),
        )!;
        assert.equal(queued.status, "queued");
        const archived = archiveSender ? source : target;
        yield* threadLifecycle.archive({
          commandId: CommandId.make("cancel:archive"),
          threadId: archived.threadId,
        });
        // Upstream archive cancels the recipient's queue, but cannot withdraw outgoing work.
        assert.equal(
          (yield* threads.getThreadProjection(target.threadId)).runs.find(
            (run) => run.id === queued.id,
          )?.status,
          archiveSender ? "queued" : "cancelled",
        );
        yield* lifecycle.archiveParticipant({
          participantId: archived.receiverId,
          archivedAt: "2026-09-12T00:01:00.000Z",
        });
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT status FROM j5_a2a_delivery WHERE message_id = ${sent.messageId}`,
          [{ status: "cancelled" }],
        );
        yield* threadLifecycle.unarchive({
          commandId: CommandId.make("cancel:unarchive"),
          threadId: archived.threadId,
        });
        yield* finishTestTurn(harness, target.threadId);
        assert.equal(yield* (yield* OrchestratorV2).resumeQueuedRuns, 0);
        yield* (yield* OrchestrationEffectWorkerV2).drain();
        const after = yield* threads.getThreadProjection(target.threadId);
        assert.equal(after.runs.find((run) => run.id === queued.id)?.status, "cancelled");
        assert.lengthOf(
          (yield* Ref.get(harness.startedInputs)).filter((input) => input.runId === queued.id),
          0,
        );
        assert.lengthOf(yield* (yield* A2ADeliveryWorker).drain, 0);
      }).pipe(Effect.provide(makeMessageLifecycleLayer(harness)));
    }),
);

it.effect(
  "records an already accepted idle-target run as delivered when archive leaves it executing",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const source = yield* seedTarget("accepted-source");
        const target = yield* seedTarget("accepted-idle");
        const sent = yield* (yield* A2ASendService).send({
          commandId: CommCommandId.make("accepted:send"),
          senderThreadId: source.threadId,
          to: target.receiverId,
          message: "Accepted immediate work",
          acceptedAt: "2026-09-12T00:00:00.000Z",
        });
        yield* (yield* A2ADeliveryTransport).deliverAgent({
          ...target.delivery,
          originProjectId: source.ledgerProjectId,
          senderId: source.receiverId,
          messageId: sent.messageId,
          exchangeId: null,
          exchangeRole: "none",
          message: "Accepted immediate work",
        });
        yield* startPendingTestTurn(target.threadId);
        const threads = yield* ThreadManagementService;
        const run = (yield* threads.getThreadProjection(target.threadId)).runs.find(
          (entry) => entry.userMessageId === deliveryMessageId(sent.messageId),
        )!;
        assert.equal(run.status, "running");
        yield* (yield* ThreadLifecycleService).archive({
          commandId: CommandId.make("accepted:archive"),
          threadId: target.threadId,
        });
        yield* (yield* A2ALifecycleService).archiveParticipant({
          participantId: target.receiverId,
          archivedAt: "2026-09-12T00:01:00.000Z",
        });
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT status FROM j5_a2a_delivery WHERE message_id = ${sent.messageId}`,
          [{ status: "delivered" }],
        );
        assert.equal(
          (yield* threads.getThreadProjection(target.threadId)).runs.find(
            (entry) => entry.id === run.id,
          )?.status,
          "running",
        );
        assert.lengthOf(
          yield* sql`SELECT 1 FROM j5_a2a_comm_event WHERE kind = 'message.cancelled' AND json_extract(payload, '$.messageId') = ${sent.messageId}`,
          0,
        );
        yield* finishTestTurn(harness, target.threadId);
        assert.lengthOf(yield* Ref.get(harness.startedInputs), 1);
      }).pipe(Effect.provide(makeMessageLifecycleLayer(harness)));
    }),
);

it.effect(
  "delivers a message's claimed attachments from the ledger after the pending upload is gone",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const base = makeMessageLifecycleLayer(harness).pipe(
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provideMerge(noDocumentTextLayer),
      );
      const layer = base;
      yield* Effect.gen(function* () {
        const registrar = yield* A2AHomeRegistrar;
        const sender = yield* seedTarget("attachment-sender", modelSelection.model, registrar);
        const target = yield* seedTarget(
          "attachment-target",
          modelSelection.model,
          registrar,
          sender.ledgerProjectId,
          sender.projectId,
        );
        const threads = yield* ThreadManagementService;
        yield* threads.sendToThread({
          commandId: CommandId.make("command:attachment:sender-start"),
          projectId: sender.projectId,
          threadId: sender.threadId,
          messageId: MessageId.make("message:attachment:sender-start"),
          text: "Send a file to the other agent.",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        yield* startPendingTestTurn(sender.threadId);
        const config = yield* ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const attachment = {
          type: "image" as const,
          id: ChatAttachmentId.make(createPendingAttachmentId()!),
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 3,
        };
        const pendingPath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment,
        });
        assert.isNotNull(pendingPath);
        yield* fs.writeFile(pendingPath!, new Uint8Array([1, 2, 3]));
        const send = yield* A2ASendService;
        // The handler's own steps: claim into the receiver's thread, then commit the message.
        const call = (service: A2ASendService["Service"], commandSuffix: string) =>
          sendClaimingAttachments(target.threadId, [attachment], (claimed) =>
            service.send({
              commandId: CommCommandId.make(`command:j5:a2a:attachments:${commandSuffix}`),
              senderThreadId: sender.threadId,
              to: target.receiverId,
              message: "Inspect this screenshot.",
              attachments: claimed,
              acceptedAt: "2026-08-17T12:00:00.000Z",
            }),
          ).pipe(
            Effect.provideService(McpInvocationContext, {
              environmentId: EnvironmentId.make("environment:attachment-test"),
              requestNamespace: "attachment-test",
              thread: {
                threadId: sender.threadId,
                providerSessionId: "attachment-test",
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"] as const),
              issuedAt: 1,
            }),
          );
        const filesBefore = yield* fs.readDirectory(config.attachmentsDir);
        // A send the ledger refuses gives its claimed files back.
        const refused = yield* Effect.exit(
          call(
            {
              ...send,
              send: (input) =>
                Effect.gen(function* () {
                  assert.lengthOf(
                    yield* fs.readDirectory(config.attachmentsDir).pipe(Effect.orDie),
                    filesBefore.length + 1,
                  );
                  // An ask without an intent: a refusal a full send adds to the old tool's.
                  return yield* send.send({ ...input, expectReply: true });
                }),
            },
            "refused",
          ),
        );
        assert.isTrue(Exit.isFailure(refused));
        assert.deepEqual(
          (yield* fs.readDirectory(config.attachmentsDir)).sort(),
          [...filesBefore].sort(),
        );
        assert.isTrue(yield* fs.exists(pendingPath!));
        const accepted = yield* call(send, "accepted");
        const sql = yield* SqlClient.SqlClient;
        const facts = yield* sql<{
          readonly payload: string;
        }>`SELECT payload FROM j5_a2a_comm_event WHERE seq = ${accepted.durableAtSeq}`;
        const sent = yield* decodeSentFact(facts[0]!.payload);
        assert.lengthOf(sent.attachments ?? [], 1);
        const canonical = sent.attachments![0]!;
        assert.notEqual(canonical.id, attachment.id);
        yield* fs.remove(pendingPath!);
        const delivery = yield* A2ADeliveryWorker;
        assert.deepEqual(
          (yield* delivery.drain).map(({ messageId, state }) => ({ messageId, state })),
          [{ messageId: accepted.messageId, state: "delivered" }],
        );
        const projection = yield* threads.getThreadProjection(target.threadId);
        const delivered = projection.messages.filter(
          (message) => message.id === deliveryMessageId(accepted.messageId),
        );
        assert.lengthOf(delivered, 1);
        assert.deepEqual(delivered[0]!.attachments, [canonical]);
        const storedPath = resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: canonical,
        });
        assert.deepEqual(yield* fs.readFile(storedPath!), new Uint8Array([1, 2, 3]));
        assert.deepEqual(yield* delivery.drain, []);
        yield* startPendingTestTurn(target.threadId);
        const targetInput = (yield* Ref.get(harness.startedInputs)).find(
          (input) => input.threadId === target.threadId,
        );
        assert.isDefined(targetInput);
        assert.deepEqual(targetInput!.message.attachments, [canonical]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "registers forks through both intake and MCP and retries post-commit facts without another fork",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const base = makeMessageLifecycleLayer(harness).pipe(
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provideMerge(noDocumentTextLayer),
      );
      yield* Effect.gen(function* () {
        const registrar = yield* A2AHomeRegistrar;
        const source = yield* seedTarget("fork-source", modelSelection.model, registrar);
        const threads = yield* ThreadManagementService;
        const sendSource = (suffix: string) =>
          threads.sendToThread({
            commandId: CommandId.make(`command:fork-source:${suffix}`),
            projectId: source.projectId,
            threadId: source.threadId,
            messageId: MessageId.make(`message:fork-source:${suffix}`),
            text: "Source context",
            attachments: [],
            mode: "queue",
            createdBy: "user",
            creationSource: "web",
          });
        const first = yield* sendSource("first");
        yield* startPendingTestTurn(source.threadId);
        yield* finishTestTurn(harness, source.threadId);
        const sourcePoint = { type: "run" as const, runId: first.run.id };
        const fork = {
          type: "thread.fork" as const,
          commandId: CommandId.make("command:fork-intake"),
          sourceThreadId: source.threadId,
          targetThreadId: ThreadId.make("thread:fork-intake"),
          sourcePoint,
          createdBy: "user" as const,
          creationSource: "web" as const,
        };
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TEMP TRIGGER fail_fork_placement BEFORE INSERT ON j5_a2a_placement_event
        BEGIN SELECT RAISE(ABORT, 'injected placement failure'); END`;
        const failed = yield* dispatchIntakeCommand(fork).pipe(Effect.flip);
        assert.include(failed.message, "Replay command command:fork-intake");
        assert.equal(
          (yield* threads.getThreadProjection(fork.targetThreadId)).thread.id,
          fork.targetThreadId,
        );
        assert.equal(
          (yield* registrar.getHomeForThread(fork.targetThreadId).pipe(Effect.flip))._tag,
          "A2AHomeNotFoundError",
        );
        yield* sql`DROP TRIGGER fail_fork_placement`;
        const repaired = yield* dispatchIntakeCommand(fork);
        const replay = yield* dispatchIntakeCommand(fork);
        assert.equal(repaired.sequence, replay.sequence);
        const home = yield* registrar.getHomeForThread(fork.targetThreadId);
        assert.equal(home.projectId, source.ledgerProjectId);
        const placement = yield* (yield* ParticipantPlacementService).readPlacement(home);
        assert.deepEqual(placement?.provenance, {
          kind: "forked-from",
          sourceParticipantId: source.receiverId,
          source: "upstream_lineage",
        });
        assert.isNull(placement?.placementParentId);
        const placementFacts = yield* sql<{
          readonly count: number;
        }>`SELECT COUNT(*) AS count FROM j5_a2a_placement_event WHERE participant_id = ${home.participantId}`;
        assert.equal(placementFacts[0]!.count, 1);
        const group = yield* seedTarget(
          "fork-group",
          modelSelection.model,
          registrar,
          source.ledgerProjectId,
          source.projectId,
        );
        yield* (yield* ParticipantPlacementService).recordCreation({
          commandId: PlacementCommandId.make("command:fork-source-placement"),
          projectId: source.ledgerProjectId,
          participantId: source.receiverId,
          actor: "agent",
          createdAt: "2026-08-17T12:00:00.000Z",
          provenance: {
            kind: "spawned-by",
            spawnedByParticipantId: group.receiverId,
            source: "j5_spawn",
          },
        });
        yield* sendSource("second");
        yield* startPendingTestTurn(source.threadId);
        const toolkit = yield* J5AdaptedThreadToolkit;
        const invokeFork = toolkit
          .handle("t3_thread_transfer", { action: "fork", sourcePoint })
          .pipe(
            Stream.unwrap,
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provideService(McpInvocationContext, {
              environmentId: EnvironmentId.make("environment:fork-test"),
              requestNamespace: "fork-test",
              thread: {
                threadId: source.threadId,
                providerSessionId: "fork-test",
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"] as const),
              issuedAt: 1,
            }),
          );
        yield* sql`CREATE TEMP TRIGGER fail_mcp_fork_placement BEFORE INSERT ON j5_a2a_placement_event
          BEGIN SELECT RAISE(ABORT, 'injected MCP placement failure'); END`;
        const mcpFailure = yield* invokeFork;
        assert.isTrue(mcpFailure.isFailure);
        const repair = yield* decodeToolFailure(mcpFailure.result);
        assert.equal(repair.code, "orchestration_error");
        assert.include(
          repair.message,
          "exists but its placement under its source could not be recorded",
        );
        assert.include(repair.message, "Replay command mcp:");
        yield* sql`DROP TRIGGER fail_mcp_fork_placement`;
        const output = yield* invokeFork;
        assert.isFalse(output.isFailure);
        const mcpFork = yield* decodeForkResult(output.result);
        assert.notEqual(mcpFork.targetThreadId, fork.targetThreadId);
        const mcpHome = yield* registrar.getHomeForThread(mcpFork.targetThreadId);
        assert.equal(mcpHome.projectId, source.ledgerProjectId);
        assert.equal(
          (yield* (yield* ParticipantPlacementService).readPlacement(mcpHome))?.placementParentId,
          group.receiverId,
        );
        const mismatch = yield* seedTarget("fork-other-project", modelSelection.model, registrar);
        const merge = {
          ...fork,
          type: "thread.merge_back" as const,
          commandId: CommandId.make("command:fork-mismatch"),
          targetThreadId: mismatch.threadId,
        };
        const before = yield* threads.getThreadProjection(source.threadId);
        // J5 adds no merge-back rule: another project's thread is refused by upstream alone.
        assert.notInclude(
          (yield* dispatchIntakeCommand(merge).pipe(Effect.flip)).message,
          "J5 thread lineage",
        );
        assert.deepEqual(
          (yield* threads.getThreadProjection(source.threadId)).contextTransfers,
          before.contextTransfers,
        );
        // Matching registration passes J5 admission; upstream still owns lineage validation.
        const sameHome = yield* seedTarget(
          "fork-unrelated-same-home",
          modelSelection.model,
          registrar,
          source.ledgerProjectId,
          source.projectId,
        );
        const rejected = yield* threads
          .dispatch({
            ...merge,
            commandId: CommandId.make("command:fork-unrelated"),
            targetThreadId: sameHome.threadId,
          })
          .pipe(Effect.flip);
        assert.notInclude(rejected.message, "J5 thread lineage");
        yield* finishTestTurn(harness, source.threadId);
        const native = {
          threadId: ThreadId.make("thread:fork-native"),
          projectId: source.projectId,
        };
        yield* (yield* OrchestratorV2).dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:fork-native:create"),
          ...native,
          title: "Native source without membership",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: (yield* threads.getThreadProjection(source.threadId)).thread.worktreePath,
          createdBy: "user",
          creationSource: "web",
        });
        const nativeRun = yield* threads.sendToThread({
          commandId: CommandId.make("command:fork-native:start"),
          projectId: native.projectId,
          threadId: native.threadId,
          messageId: MessageId.make("message:fork-native:start"),
          text: "Native context",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        yield* startPendingTestTurn(native.threadId);
        yield* finishTestTurn(harness, native.threadId);
        const nativeFork = {
          ...fork,
          commandId: CommandId.make("command:fork-native"),
          sourceThreadId: native.threadId,
          targetThreadId: ThreadId.make("thread:fork-native-child"),
          sourcePoint: { type: "run" as const, runId: nativeRun.run.id },
        };
        yield* dispatchIntakeCommand(nativeFork);
        // A source with no home yet registers in its project when it forks, and so does its fork.
        const nativeHome = yield* registrar.getHomeForThread(native.threadId);
        assert.equal(nativeHome.projectId, LedgerProjectId.make(native.projectId));
        const nativeForkHome = yield* registrar.getHomeForThread(nativeFork.targetThreadId);
        assert.equal(nativeForkHome.projectId, LedgerProjectId.make(native.projectId));
        assert.deepEqual(
          (yield* (yield* ParticipantPlacementService).readPlacement(nativeForkHome))?.provenance,
          {
            kind: "forked-from",
            sourceParticipantId: nativeHome.participantId,
            source: "upstream_lineage",
          },
        );
      }).pipe(Effect.provide(J5AdaptedThreadHandlersLive.pipe(Layer.provideMerge(base))));
    }),
);

it.effect("organize refuses a Crew seat and applies reversible lifecycle once", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const base = crewInstanceLayer.pipe(
      Layer.provideMerge(makeMessageLifecycleLayer(harness)),
      Layer.provideMerge(serverConfigLayer),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const registrar = yield* A2AHomeRegistrar;
      const source = yield* seedTarget("organize-source", modelSelection.model, registrar);
      const target = yield* seedTarget(
        "organize-target",
        modelSelection.model,
        registrar,
        source.ledgerProjectId,
        source.projectId,
      );
      const threads = yield* ThreadManagementService;
      yield* threads.sendToThread({
        commandId: CommandId.make("command:organize-start"),
        projectId: source.projectId,
        threadId: source.threadId,
        messageId: MessageId.make("message:organize-start"),
        text: "Organize agents",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      });
      yield* startPendingTestTurn(source.threadId);
      const toolkit = yield* J5AdaptedThreadToolkit;
      const call = (threadId: ThreadId, action: "archive" | "unarchive") =>
        toolkit.handle("t3_thread_organize", { threadId, action }).pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(McpInvocationContext, {
            environmentId: EnvironmentId.make("environment:organize-test"),
            requestNamespace: "organize-test",
            thread: {
              threadId: source.threadId,
              providerSessionId: "organize-test",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 1,
          }),
        );
      const member = yield* seedTarget(
        "organize-member",
        modelSelection.model,
        registrar,
        source.ledgerProjectId,
        source.projectId,
      );
      yield* (yield* AgentCrewInstanceService).record({
        id: "crew:organize-guard",
        projectId: source.ledgerProjectId,
        captainParticipantId: source.receiverId,
        captainThreadId: source.threadId,
        displayName: "Organize crew",
        brief: "Protect the member",
        createdAt: "2026-08-17T12:00:00.000Z",
        members: [
          {
            seatName: "builder",
            agentId: null,
            participantId: member.receiverId,
            threadId: member.threadId,
            reason: null,
          },
        ],
      });
      const memberArchive = yield* call(member.threadId, "archive");
      assert.isTrue(memberArchive.isFailure);
      assert.include(
        (memberArchive.result as { message: string }).message,
        "never archived one by one",
      );
      assert.isNull((yield* threads.getThreadProjection(member.threadId)).thread.archivedAt);
      const send = yield* A2ASendService;
      const opened = yield* send.send({
        commandId: CommCommandId.make("command:organize-ask"),
        senderThreadId: source.threadId,
        to: target.receiverId,
        message: "Please answer",
        expectReply: true,
        intent: "Check lifecycle",
        acceptedAt: "2026-08-17T12:00:00.000Z",
      });
      const lifecycle = yield* A2ALifecycleService;
      for (const action of ["archive", "unarchive"] as const) {
        const event = yield* threads.streamStoredEventsFrom().pipe(
          Stream.filter(
            (stored) =>
              stored.event.threadId === target.threadId &&
              stored.event.type ===
                (action === "archive" ? "thread.archived" : "thread.unarchived"),
          ),
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        assert.isFalse((yield* call(target.threadId, action)).isFailure);
        const stored = yield* Fiber.join(event).pipe(Effect.flatMap(Effect.fromOption));
        yield* lifecycle.handleStoredEvent(stored);
        yield* lifecycle.handleStoredEvent(stored);
        const directory = yield* send.listParticipants(source.threadId);
        assert.equal(
          directory.some((row) => row.participantId === target.receiverId && row.canReceiveMessage),
          action === "unarchive",
        );
        const inclusive = yield* send.listParticipants(source.threadId, true);
        assert.equal(
          inclusive.find((row) => row.participantId === target.receiverId)?.archived,
          action === "archive",
        );
        assert.deepEqual(yield* registrar.getHomeForThread(target.threadId), {
          projectId: source.ledgerProjectId,
          participantId: target.receiverId,
        });
      }
      const sql = yield* SqlClient.SqlClient;
      const counts = yield* sql<{ readonly dropped: number; readonly notices: number }>`SELECT
        (SELECT COUNT(*) FROM j5_a2a_comm_event WHERE kind = 'exchange.dropped' AND exchange_id = ${opened.exchangeId}) AS dropped,
        (SELECT COUNT(*) FROM j5_a2a_delivery WHERE exchange_role = 'terminal_notice' AND exchange_id = ${opened.exchangeId}) AS notices`;
      assert.deepEqual(counts, [{ dropped: 1, notices: 1 }]);
      // Self-archive adopts upstream semantics and does not acquire a second confirmation protocol.
      assert.isFalse((yield* call(source.threadId, "archive")).isFailure);
      assert.isNotNull((yield* threads.getThreadProjection(source.threadId)).thread.archivedAt);
    }).pipe(Effect.provide(J5AdaptedThreadHandlersLive.pipe(Layer.provideMerge(base))));
  }),
);

/** Holds a target's queue the way upstream restart recovery does, behind real active work. */
const holdTargetQueue = Effect.fn("A2AIntegration.holdTargetQueue")(function* (target: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}) {
  const threads = yield* ThreadManagementService;
  yield* threads.sendToThread({
    projectId: target.projectId,
    threadId: target.threadId,
    commandId: CommandId.make(`command:held:active:${target.threadId}`),
    messageId: MessageId.make(`message:held:active:${target.threadId}`),
    text: "Active work",
    attachments: [],
    mode: "queue",
    createdBy: "user",
    creationSource: "web",
  });
  const earlier = yield* threads.sendToThread({
    projectId: target.projectId,
    threadId: target.threadId,
    commandId: CommandId.make(`command:held:earlier:${target.threadId}`),
    messageId: MessageId.make(`message:held:earlier:${target.threadId}`),
    text: "Earlier work",
    attachments: [],
    mode: "queue",
    createdBy: "user",
    creationSource: "web",
  });
  yield* (yield* EventSinkV2).write({
    events: [
      {
        id: EventId.make(`event:held:earlier:${target.threadId}`),
        type: "run.updated",
        threadId: target.threadId,
        runId: earlier.run.id,
        providerInstanceId: earlier.run.providerInstanceId,
        occurredAt: yield* DateTime.now,
        payload: { ...earlier.run, status: "queued", queueHeld: true },
      },
    ],
  });
});

it.effect(
  "resumes a busy receiver's held queue so a person's held message and the delivery run in landing order after the turn",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const target = yield* seedTarget("held-queue", "gpt-5.4");
        const threads = yield* ThreadManagementService;
        const transport = yield* A2ADeliveryTransport;
        yield* holdTargetQueue(target);
        const busy = yield* threads.getThreadProjection(target.threadId);
        const active = busy.runs.find((run) => isActiveRun(run));
        const personHeld = busy.runs.find((run) => run.queueHeld === true);
        assert.isDefined(active);
        assert.isDefined(personHeld);

        yield* transport.deliverAgent(target.delivery);
        // A retry finds the message it delivered and sends nothing new.
        yield* transport.deliverAgent(target.delivery);

        const after = yield* threads.getThreadProjection(target.threadId);
        // The running turn is left alone; both messages wait behind it, unheld, in landing order.
        assert.equal(after.runs.find((run) => run.id === active!.id)?.status, active!.status);
        const queued = after.runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => left.ordinal - right.ordinal);
        assert.deepStrictEqual(
          queued.map((run) => run.userMessageId),
          [personHeld!.userMessageId, deliveryMessageId(target.messageId)],
        );
        assert.isTrue(queued.every((run) => run.queueHeld !== true));
        assert.lengthOf(
          after.messages.filter((row) => row.id === deliveryMessageId(target.messageId)),
          1,
        );
      }).pipe(Effect.provide(makeTestLayer(harness)));
    }),
);

// Upstream's own order guard covers only queued agent messages, and a held queue not at all.
it.effect.each([
  { queue: "held", model: "gpt-5.4" },
  { queue: "unheld", model: "gpt-6-astra" },
])(
  "queues a peer update behind a person's $queue queued message instead of steering",
  ({ queue, model }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const target = yield* seedTarget(`${queue}-steer`, model);
        const threads = yield* ThreadManagementService;
        const transport = yield* A2ADeliveryTransport;
        yield* startBusyTurn(target);
        const earlier = yield* threads.sendToThread({
          projectId: target.projectId,
          threadId: target.threadId,
          commandId: CommandId.make(`command:${queue}-steer:earlier`),
          messageId: MessageId.make(`message:${queue}-steer:earlier`),
          text: "Earlier work",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        if (queue === "held") {
          yield* (yield* EventSinkV2).write({
            events: [
              {
                id: EventId.make(`event:${queue}-steer:earlier`),
                type: "run.updated",
                threadId: target.threadId,
                runId: earlier.run.id,
                providerInstanceId: earlier.run.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: { ...earlier.run, status: "queued", queueHeld: true },
              },
            ],
          });
        }
        const busy = yield* threads.getThreadProjection(target.threadId);
        const steerable = latestSteerableRun(busy);
        assert.isDefined(steerable);
        assert.isUndefined(autoSteeringRun(busy));

        yield* transport.deliverAgent(target.delivery);
        assert.lengthOf(yield* Ref.get(harness.steerInputs), 0);

        const after = yield* threads.getThreadProjection(target.threadId);
        assert.equal(after.runs.find((run) => run.id === steerable!.id)?.status, steerable!.status);
        const queued = after.runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => left.ordinal - right.ordinal);
        assert.deepStrictEqual(
          queued.map((run) => run.userMessageId),
          [earlier.run.userMessageId, deliveryMessageId(target.messageId)],
        );
        assert.isTrue(queued.every((run) => run.queueHeld !== true));
      }).pipe(Effect.provide(makeTestLayer(harness)));
    }),
);

/** Leaves a target idle with one held message: its turn ends while its queue is held. */
const idleWithHeldQueue = Effect.fn("A2AIntegration.idleWithHeldQueue")(function* (
  harness: DeliveryHarness,
  target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
  failure: OrchestrationV2ProviderFailure | null = null,
) {
  const threads = yield* ThreadManagementService;
  yield* startBusyTurn(target);
  const earlier = yield* threads.sendToThread({
    projectId: target.projectId,
    threadId: target.threadId,
    commandId: CommandId.make(`command:held-idle:earlier:${target.threadId}`),
    messageId: MessageId.make(`message:held-idle:earlier:${target.threadId}`),
    text: "Earlier work",
    attachments: [],
    mode: "queue",
    createdBy: "user",
    creationSource: "web",
  });
  yield* (yield* EventSinkV2).write({
    events: [
      {
        id: EventId.make(`event:held-idle:earlier:${target.threadId}`),
        type: "run.updated",
        threadId: target.threadId,
        runId: earlier.run.id,
        providerInstanceId: earlier.run.providerInstanceId,
        occurredAt: yield* DateTime.now,
        payload: { ...earlier.run, status: "queued", queueHeld: true },
      },
    ],
  });
  yield* finishTestTurn(harness, target.threadId, failure);
  return earlier.run.id;
});

it.effect("resumes an idle receiver's held queue so a delivery runs after the held messages", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const target = yield* seedTarget("held-idle", "gpt-5.4");
      const threads = yield* ThreadManagementService;
      const transport = yield* A2ADeliveryTransport;
      const earlierRunId = yield* idleWithHeldQueue(harness, target);
      const idle = yield* threads.getThreadProjection(target.threadId);
      assert.equal(idle.runs.find((run) => run.id === earlierRunId)?.status, "queued");

      yield* transport.deliverAgent(target.delivery);

      const after = yield* threads.getThreadProjection(target.threadId);
      assert.notEqual(after.runs.find((run) => run.id === earlierRunId)?.status, "queued");
      const delivered = after.runs.find(
        (run) => run.userMessageId === deliveryMessageId(target.messageId),
      );
      assert.equal(delivered?.status, "queued");
      assert.isNotTrue(delivered?.queueHeld);
    }).pipe(Effect.provide(makeTestLayer(harness)));
  }),
);

/** Leaves a target idle after its turn stopped on a usage limit, with one unheld message queued if asked. */
const idleOnUsageLimit = Effect.fn("A2AIntegration.idleOnUsageLimit")(function* (
  harness: DeliveryHarness,
  target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
  queued: boolean,
) {
  const threads = yield* ThreadManagementService;
  yield* startBusyTurn(target);
  const earlier = queued
    ? yield* threads.sendToThread({
        projectId: target.projectId,
        threadId: target.threadId,
        commandId: CommandId.make(`command:limited:earlier:${target.threadId}`),
        messageId: MessageId.make(`message:limited:earlier:${target.threadId}`),
        text: "Earlier work",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      })
    : undefined;
  const resetAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
  yield* finishTestTurn(harness, target.threadId, {
    class: "usage_limit",
    message: "Usage limit reached.",
    code: null,
    retryable: null,
    resetAt,
  });
  return { earlierRunId: earlier?.run.id, resetAt };
});

it.effect(
  "holds a delivery to a usage-limited agent with nothing queued, and tells its sender",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const target = yield* seedTarget("limited-empty");
        const threads = yield* ThreadManagementService;
        const transport = yield* A2ADeliveryTransport;
        yield* idleOnUsageLimit(harness, target, false);

        const error = yield* transport.deliverAgent(target.delivery).pipe(Effect.flip);

        assert.instanceOf(error, A2ADeliveryHeldError);
        const after = yield* threads.getThreadProjection(target.threadId);
        assert.isFalse(
          after.messages.some((row) => row.id === deliveryMessageId(target.messageId)),
        );
        assert.isFalse(after.runs.some((run) => run.status === "queued" || isActiveRun(run)));
        assert.equal(
          yield* sendNoticeTo("limited-empty", target),
          `${target.receiverId} hit its provider's usage limit and is paused until a person continues it. Your message is saved and will run then, in the order it was sent. Don't send it again.`,
        );
      }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
    }),
);

it.effect.each(["upstream", "a person"] as const)(
  "holds a delivery behind messages queued before a usage limit and runs it after them once %s continues the agent",
  (continuedBy) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const target = yield* seedTarget(`limited-queued-${continuedBy.replace(" ", "-")}`);
        const threads = yield* ThreadManagementService;
        const orchestrator = yield* OrchestratorV2;
        const transport = yield* A2ADeliveryTransport;
        const { earlierRunId, resetAt } = yield* idleOnUsageLimit(harness, target, true);
        const limited = yield* threads.getThreadProjection(target.threadId);
        const earlier = limited.runs.find((run) => run.id === earlierRunId);
        assert.equal(earlier?.status, "queued");
        assert.isNotTrue(earlier?.queueHeld);

        assert.instanceOf(
          yield* transport.deliverAgent(target.delivery).pipe(Effect.flip),
          A2ADeliveryHeldError,
        );
        assert.isFalse(
          (yield* threads.getThreadProjection(target.threadId)).messages.some(
            (row) => row.id === deliveryMessageId(target.messageId),
          ),
        );

        if (continuedBy === "upstream") {
          // What the usage-limit sweep does: arm the recovery, then continue past the reset.
          const shell = () =>
            orchestrator
              .getShellSnapshot()
              .pipe(
                Effect.map((snapshot) =>
                  snapshot.threads.find((thread) => thread.id === target.threadId)!,
                ),
              );
          yield* threads.dispatch(
            limitRecoveryCommand(
              yield* shell(),
              true,
              DateTime.toEpochMillis(yield* DateTime.now),
            )!,
          );
          yield* TestClock.adjust("2 minutes");
          yield* threads.dispatch(
            limitRecoveryCommand(yield* shell(), true, Date.parse(resetAt) + 1)!,
          );
        } else {
          yield* threads.sendToThread({
            projectId: target.projectId,
            threadId: target.threadId,
            commandId: CommandId.make("command:limited-queued:person-continue"),
            messageId: MessageId.make("message:limited-queued:person-continue"),
            text: "Carry on.",
            attachments: [],
            mode: "auto",
            createdBy: "user",
            creationSource: "web",
          });
        }
        yield* startPendingTestTurn(target.threadId);

        yield* transport.deliverAgent(target.delivery);

        const continued = yield* threads.getThreadProjection(target.threadId);
        const delivered = continued.runs.find(
          (run) => run.userMessageId === deliveryMessageId(target.messageId),
        );
        assert.equal(delivered?.status, "queued");
        assert.isAbove(
          delivered!.queuePosition!,
          continued.runs.find((run) => run.id === earlierRunId)!.queuePosition!,
        );
        // Upstream ends a run before its checkpoint capture; the queue moves once that commits.
        const earlierLeftQueue = yield* (yield* EventSinkV2)
          .stream({ threadId: target.threadId })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.runId === earlierRunId &&
                stored.event.payload.status !== "queued",
            ),
            Stream.runHead,
            Effect.forkChild({ startImmediately: true }),
          );
        yield* finishTestTurn(harness, target.threadId);
        yield* runWorkerUntil(yield* OrchestrationEffectWorkerV2, earlierLeftQueue);
        const after = yield* threads.getThreadProjection(target.threadId);
        assert.notEqual(after.runs.find((run) => run.id === earlierRunId)?.status, "queued");
        assert.equal(
          after.runs.find((run) => run.userMessageId === deliveryMessageId(target.messageId))
            ?.status,
          "queued",
        );
      }).pipe(Effect.provide(makeTestLayer(harness)));
    }),
);

/** The delivery seam with the silence detector, which wakes held deliveries when a run starts. */
const makeWakeTestLayer = (harness: DeliveryHarness) =>
  silenceDetectorManualLayer.pipe(
    Layer.provideMerge(crewInstanceLayer),
    Layer.provideMerge(makeLifecycleTestLayer(harness)),
    Layer.provideMerge(serverConfigLayer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

/** A person continues a usage-limited target; returns the stored event of the run it started. */
const continueByPerson = Effect.fn("A2AIntegration.continueByPerson")(function* (target: {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
}) {
  const started = yield* (yield* EventSinkV2).stream({ threadId: target.threadId }).pipe(
    Stream.filter(
      (stored) =>
        (stored.event.type === "run.created" || stored.event.type === "run.updated") &&
        stored.event.payload.status === "starting",
    ),
    Stream.runHead,
    Effect.forkChild({ startImmediately: true }),
  );
  yield* (yield* ThreadManagementService).sendToThread({
    projectId: target.projectId,
    threadId: target.threadId,
    commandId: CommandId.make(`command:continue:${target.threadId}`),
    messageId: MessageId.make(`message:continue:${target.threadId}`),
    text: "Carry on.",
    attachments: [],
    mode: "auto",
    createdBy: "user",
    creationSource: "web",
  });
  return Option.getOrThrow(yield* Fiber.join(started));
});

const queuePositionOf = Effect.fn("A2AIntegration.queuePositionOf")(function* (
  threadId: ThreadId,
  messageId: LedgerMessageId,
) {
  const run = (yield* (yield* ThreadManagementService).getThreadProjection(threadId)).runs.find(
    (candidate) => candidate.userMessageId === deliveryMessageId(messageId),
  );
  return run?.status === "queued" ? run.queuePosition : undefined;
});

/** A target stopped on a usage limit and a caller in its project that sends it updates. */
const limitedTargetWithCaller = Effect.fn("A2AIntegration.limitedTargetWithCaller")(function* (
  harness: DeliveryHarness,
  suffix: string,
) {
  const send = yield* A2ASendService;
  const target = yield* seedTarget(suffix);
  const caller = yield* seedTarget(
    `${suffix}-caller`,
    modelSelection.model,
    undefined,
    target.ledgerProjectId,
  );
  yield* idleOnUsageLimit(harness, target, false);
  const sendUpdate = (name: string) =>
    send.send({
      commandId: CommCommandId.make(`command:j5-a2a-delivery-${suffix}-${name}`),
      senderThreadId: caller.threadId,
      to: target.receiverId,
      message: `Update ${name}`,
      acceptedAt: "2026-09-24T00:00:00.000Z",
    });
  return { target, sendUpdate };
});

it.effect("hands held messages over in send order, together, as soon as the agent continues", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const worker = yield* A2ADeliveryWorker;
      const { target, sendUpdate } = yield* limitedTargetWithCaller(harness, "wake-order");

      // A is held and rechecked until its next recheck is eight minutes out.
      const a = yield* sendUpdate("a");
      yield* worker.drain;
      for (let attempt = 1; attempt <= 3; attempt++) {
        yield* TestClock.adjust(heldQueueRecheckMs(attempt));
        yield* worker.drain;
      }
      // B, sent later, is held with its first recheck a minute out: before A's.
      const b = yield* sendUpdate("b");
      yield* worker.drain;
      assert.isUndefined(yield* queuePositionOf(target.threadId, a.messageId));
      assert.isUndefined(yield* queuePositionOf(target.threadId, b.messageId));

      const started = yield* continueByPerson(target);
      yield* (yield* A2ASilenceDetector).handleStoredEvent(started);
      // No time passes: the wake hands both over now, A first.
      yield* worker.drain;
      const positionA = yield* queuePositionOf(target.threadId, a.messageId);
      const positionB = yield* queuePositionOf(target.threadId, b.messageId);
      assert.isDefined(positionA);
      assert.isDefined(positionB);
      assert.isBelow(positionA!, positionB!);
    }).pipe(Effect.provide(makeWakeTestLayer(harness)));
  }),
);

it.effect("keeps a message sent just after the agent continues behind the ones held for it", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const worker = yield* A2ADeliveryWorker;
      const { target, sendUpdate } = yield* limitedTargetWithCaller(harness, "wake-after-lift");
      const a = yield* sendUpdate("a");
      yield* worker.drain;

      const started = yield* continueByPerson(target);
      // Sent between the lift and the wake: it waits behind A instead of overtaking it.
      const c = yield* sendUpdate("c");
      yield* worker.drain;
      assert.isUndefined(yield* queuePositionOf(target.threadId, a.messageId));
      assert.isUndefined(yield* queuePositionOf(target.threadId, c.messageId));

      yield* (yield* A2ASilenceDetector).handleStoredEvent(started);
      yield* worker.drain;
      const positionA = yield* queuePositionOf(target.threadId, a.messageId);
      const positionC = yield* queuePositionOf(target.threadId, c.messageId);
      assert.isDefined(positionA);
      assert.isDefined(positionC);
      assert.isBelow(positionA!, positionC!);
    }).pipe(Effect.provide(makeWakeTestLayer(harness)));
  }),
);

it.effect(
  "starts a delivery at once on an idle agent whose last turn failed for another reason",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const target = yield* seedTarget("failed-other");
        const threads = yield* ThreadManagementService;
        const transport = yield* A2ADeliveryTransport;
        yield* startBusyTurn(target);
        yield* finishTestTurn(harness, target.threadId, {
          class: "provider_error",
          message: "The provider failed.",
          code: null,
          retryable: null,
        });

        yield* transport.deliverAgent(target.delivery);

        const delivered = (yield* threads.getThreadProjection(target.threadId)).runs.find(
          (run) => run.userMessageId === deliveryMessageId(target.messageId),
        );
        assert.isDefined(delivered);
        assert.isTrue(isActiveRun(delivered!));
      }).pipe(Effect.provide(makeTestLayer(harness)));
    }),
);

it.effect("keeps a delivery unsent while a usage limit blocks the receiver's held queue", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const target = yield* seedTarget("held-limited", "gpt-5.4");
      const threads = yield* ThreadManagementService;
      const transport = yield* A2ADeliveryTransport;
      const earlierRunId = yield* idleWithHeldQueue(harness, target, {
        class: "usage_limit",
        message: "Usage limit reached.",
        code: null,
        retryable: null,
      });

      const error = yield* transport.deliverAgent(target.delivery).pipe(Effect.flip);

      assert.instanceOf(error, A2ADeliveryHeldError);
      const after = yield* threads.getThreadProjection(target.threadId);
      assert.equal(after.runs.find((run) => run.id === earlierRunId)?.status, "queued");
      assert.isFalse(after.messages.some((row) => row.id === deliveryMessageId(target.messageId)));
    }).pipe(Effect.provide(makeTestLayer(harness)));
  }),
);

/** Leaves a target idle with one held message after a run that failed to set up its worktree. */
const idleAfterFailedWorktreeSetup = Effect.fn("A2AIntegration.idleAfterFailedWorktreeSetup")(
  function* (
    harness: DeliveryHarness,
    target: { readonly projectId: ProjectId; readonly threadId: ThreadId },
  ) {
    const earlierRunId = yield* idleWithHeldQueue(harness, target, {
      class: "provider_error",
      message: "Worktree setup failed.",
      code: null,
      retryable: null,
    });
    // The failed run had been preparing a worktree that never got bound to the thread.
    yield* (yield* OrchestratorV2).dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`command:held-worktree:unbind:${target.threadId}`),
      threadId: target.threadId,
      worktreePath: null,
    });
    const failed = (yield* (yield* ThreadManagementService).getThreadProjection(
      target.threadId,
    )).runs.find((run) => run.status === "failed")!;
    yield* (yield* EventSinkV2).write({
      events: [
        {
          id: EventId.make(`event:held-worktree:preparation:${target.threadId}`),
          type: "run.updated",
          threadId: target.threadId,
          runId: failed.id,
          providerInstanceId: failed.providerInstanceId,
          occurredAt: yield* DateTime.now,
          payload: {
            ...failed,
            // Upstream holds the queue only for a run whose worktree was never made.
            startedAt: null,
            workspacePreparation: { type: "worktree", baseRef: "main", startFromOrigin: false },
          },
        },
      ],
    });
    return earlierRunId;
  },
);

it.effect("keeps a delivery unsent while a failed worktree setup holds the receiver's queue", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const target = yield* seedTarget("held-worktree", "gpt-5.4");
      const threads = yield* ThreadManagementService;
      const transport = yield* A2ADeliveryTransport;
      const earlierRunId = yield* idleAfterFailedWorktreeSetup(harness, target);

      const error = yield* transport.deliverAgent(target.delivery).pipe(Effect.flip);

      assert.instanceOf(error, A2ADeliveryHeldError);
      const after = yield* threads.getThreadProjection(target.threadId);
      assert.isNull(after.thread.worktreePath);
      assert.equal(after.runs.find((run) => run.id === earlierRunId)?.status, "queued");
      assert.isFalse(after.messages.some((row) => row.id === deliveryMessageId(target.messageId)));
    }).pipe(Effect.provide(makeTestLayer(harness)));
  }),
);

/** Sends to the target from a seeded caller and returns the send result's notice. */
const sendNoticeTo = Effect.fn("A2AIntegration.sendNoticeTo")(function* (
  suffix: string,
  target: { readonly ledgerProjectId: LedgerProjectId; readonly receiverId: ParticipantId },
) {
  const caller = yield* seedTarget(
    `${suffix}-caller`,
    modelSelection.model,
    undefined,
    target.ledgerProjectId,
  );
  const sent = yield* (yield* A2ASendService).send({
    commandId: CommCommandId.make(`command:j5-a2a-delivery-${suffix}-notice`),
    senderThreadId: caller.threadId,
    to: target.receiverId,
    message: "An update",
    acceptedAt: "2026-09-24T00:00:00.000Z",
  });
  return (yield* withDeliveryNotice(sent, {
    receiverId: target.receiverId,
    callerThreadId: caller.threadId,
  })).deliveryNotice;
});

it.effect(
  "tells the sender a busy receiver with a held queue takes its message after the turn",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const target = yield* seedTarget("notice-held-busy");
        yield* holdTargetQueue(target);
        // The delivery resumes the held queue, so the message waits only behind the turn.
        assert.equal(
          yield* sendNoticeTo("notice-held-busy", target),
          `${target.receiverId} is in the middle of a turn, with 1 message(s) waiting for it (1 from you). It will handle each one as a separate turn after its current turn ends, so put any further updates for it in one message. Until then, your message is queued in thread ${target.threadId}: edit or cancel it there with t3_queue.`,
        );
      }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
    }),
);

it.effect("tells the sender a failed worktree setup keeps its message waiting", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const target = yield* seedTarget("notice-held-worktree");
      yield* idleAfterFailedWorktreeSetup(harness, target);
      assert.equal(
        yield* sendNoticeTo("notice-held-worktree", target),
        `${target.receiverId}'s queue is on hold, so your message waits until a person resumes it. It will run then, in the order it was sent. Don't send it again.`,
      );
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

it.effect("tells the sender a usage limit pauses the receiver until a person continues it", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const target = yield* seedTarget("notice-limit-paused");
      yield* idleWithHeldQueue(harness, target, {
        class: "usage_limit",
        message: "Usage limit reached.",
        code: null,
        retryable: null,
        resetAt: "2099-01-01T00:00:00.000Z",
      });
      assert.equal(
        yield* sendNoticeTo("notice-limit-paused", target),
        `${target.receiverId} hit its provider's usage limit and is paused until a person continues it. Your message is saved and will run then, in the order it was sent. Don't send it again.`,
      );
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

it.effect("tells the sender when upstream continues a usage-limited receiver", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const target = yield* seedTarget("notice-limit-auto");
      const resetAt = "2099-01-01T00:00:00.000Z";
      yield* idleWithHeldQueue(harness, target, {
        class: "usage_limit",
        message: "Usage limit reached.",
        code: null,
        retryable: null,
        resetAt,
      });
      const limited = (yield* (yield* ThreadManagementService).getThreadProjection(
        target.threadId,
      )).runs.find((run) => run.status === "failed")!;
      // What the thread's "Resume at reset" does.
      yield* (yield* OrchestratorV2).dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:notice-limit-auto:arm"),
        threadId: target.threadId,
        limitRecovery: { runId: limited.id, resetAt, autoResume: true },
      });
      assert.equal(
        yield* sendNoticeTo("notice-limit-auto", target),
        `${target.receiverId} hit its provider's usage limit and continues automatically at ${resetAt}. Your message is saved and will run then, in the order it was sent. Don't send it again.`,
      );
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

it.effect("adds no notice for an idle receiver whose held queue the delivery resumes", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const target = yield* seedTarget("notice-held-idle");
      yield* idleWithHeldQueue(harness, target);
      assert.isUndefined(yield* sendNoticeTo("notice-held-idle", target));
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

it.effect("delivers a peer message at once to a busy receiver, resuming its held queue", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const source = yield* seedTarget("held-worker-source");
      const target = yield* seedTarget(
        "held-worker-target",
        modelSelection.model,
        undefined,
        source.ledgerProjectId,
      );
      const threads = yield* ThreadManagementService;
      const worker = yield* A2ADeliveryWorker;
      const sql = yield* SqlClient.SqlClient;
      yield* holdTargetQueue(target);
      const sent = yield* (yield* A2ASendService).send({
        commandId: CommCommandId.make("held-worker:send"),
        senderThreadId: source.threadId,
        to: target.receiverId,
        message: "Wait behind the held queue",
        acceptedAt: "2026-09-24T00:00:00.000Z",
      });
      assert.equal((yield* worker.runOnce)?.state, "delivered");
      assert.isNull(yield* worker.runOnce);
      assert.lengthOf(yield* worker.listAlarms, 0);
      assert.deepStrictEqual(
        yield* sql`SELECT status FROM j5_a2a_delivery WHERE message_id = ${sent.messageId}`,
        [{ status: "delivered" }],
      );
      const messages = (yield* threads.getThreadProjection(target.threadId)).messages.filter(
        (row) => row.id === deliveryMessageId(sent.messageId),
      );
      assert.lengthOf(messages, 1);
      // Upstream links the peer message to its sending thread.
      assert.equal(messages[0]?.senderThreadId, source.threadId);
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

// Registration: a thread becomes a participant in its project however it came to exist.
const registrationFixture = Effect.fn("A2AIntegration.registrationFixture")(function* (
  prefix: string,
) {
  const orchestrator = yield* OrchestratorV2;
  const threads = yield* ThreadManagementService;
  const sink = yield* EventSinkV2;
  const projectId = ProjectId.make(`project:${prefix}`);
  const threadId = (name: string) => ThreadId.make(`thread:${prefix}:${name}`);
  const create = (
    name: string,
    createdBy: "user" | "system",
    creationSource: "web" | "mobile" | "server",
  ) =>
    orchestrator.dispatch({
      type: "thread.create",
      createdBy,
      creationSource,
      commandId: CommandId.make(`command:${prefix}:create:${name}`),
      threadId: threadId(name),
      projectId,
      title: `Registration ${name}`,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
  yield* create("web", "user", "web");
  yield* create("mobile", "user", "mobile");
  yield* create("system-start", "system", "server");
  const template = (yield* threads.getThreadProjection(threadId("web"))).thread;
  // Both importers write `thread.created` straight to the event sink, past the command path.
  const write = (name: string, thread: typeof template) =>
    sink.write({
      events: [
        {
          id: EventId.make(`event:${prefix}:${name}:created`),
          type: "thread.created",
          threadId: thread.id,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: thread.createdAt,
          payload: thread,
        },
      ],
    });
  yield* write("imported", {
    ...template,
    id: threadId("imported"),
    createdBy: "system",
    creationSource: "server",
    historyOrigin: "v1_import",
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId("imported"),
    },
  });
  yield* write("subagent", {
    ...template,
    id: threadId("subagent"),
    lineage: {
      parentThreadId: threadId("web"),
      relationshipToParent: "subagent",
      rootThreadId: threadId("web"),
    },
  });
  // None registers, as a subagent does not: a side chat, a workflow's agent step, and a task
  // another environment sent.
  yield* write("side-chat", {
    ...template,
    id: threadId("side-chat"),
    lineage: {
      parentThreadId: threadId("web"),
      relationshipToParent: "fork",
      rootThreadId: threadId("web"),
      sideChat: true,
    },
  });
  yield* write("workflow-step", {
    ...template,
    id: threadId("workflow-step"),
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId("workflow-step"),
      workflowStep: true,
    },
  });
  yield* write("delegated-from", {
    ...template,
    id: threadId("delegated-from"),
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:other"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Elsewhere",
    },
  });
  return { projectId, threadId };
});

const registeredProjects = Effect.fn("A2AIntegration.registeredProjects")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly thread_id: string;
    readonly project_id: string;
    readonly archived: number;
  }>`
    SELECT
      json_extract(joined.payload, '$.participant.threadId') AS thread_id,
      joined.project_id,
      COALESCE((
        SELECT membership.archived_at IS NOT NULL FROM j5_a2a_membership AS membership
        WHERE membership.thread_id = json_extract(joined.payload, '$.participant.threadId')
      ), 0) AS archived
    FROM j5_a2a_comm_event AS joined
    WHERE joined.kind = 'participant.joined'
    ORDER BY thread_id
  `;
});

const eventStoreHead = Effect.fn("A2AIntegration.eventStoreHead")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly head: number }>`
    SELECT COALESCE(MAX(sequence), 0) AS head FROM orchestration_events
  `;
  return rows[0]?.head ?? 0;
});

it.effect("registers a thread in its project however it was created, and never a Subagent", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const { projectId, threadId } = yield* registrationFixture("registration-created");
      const threadLifecycle = yield* ThreadLifecycleService;
      // Archived before the daemon reaches its creation: it must still register, as archived.
      yield* threadLifecycle.archive({
        commandId: CommandId.make("command:registration-created:archive"),
        threadId: threadId("mobile"),
      });

      yield* replayLifecycleThrough(yield* eventStoreHead());

      assert.deepStrictEqual(yield* registeredProjects(), [
        { thread_id: threadId("imported"), project_id: projectId, archived: 0 },
        { thread_id: threadId("mobile"), project_id: projectId, archived: 1 },
        { thread_id: threadId("system-start"), project_id: projectId, archived: 0 },
        { thread_id: threadId("web"), project_id: projectId, archived: 0 },
      ]);
      // Reading the same events again registers nobody twice.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE j5_a2a_lifecycle_cursor SET after_sequence = 0`;
      yield* replayLifecycleThrough(yield* eventStoreHead());
      assert.lengthOf(yield* registeredProjects(), 4);
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

it.effect(
  "registers the threads an upgrade finds without a home, and leaves Subagents and deleted threads out",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const { projectId, threadId } = yield* registrationFixture("registration-existing");
        const threadLifecycle = yield* ThreadLifecycleService;
        const lifecycle = yield* A2ALifecycleService;
        const send = yield* A2ASendService;
        const sql = yield* SqlClient.SqlClient;
        yield* threadLifecycle.archive({
          commandId: CommandId.make("command:registration-existing:archive"),
          threadId: threadId("mobile"),
        });
        yield* threadLifecycle.delete({
          commandId: CommandId.make("command:registration-existing:delete"),
          threadId: threadId("system-start"),
        });
        // A server from before the upgrade read past these events without registering anyone.
        yield* sql`UPDATE j5_a2a_lifecycle_cursor SET after_sequence = ${yield* eventStoreHead()}`;
        assert.deepStrictEqual(yield* registeredProjects(), []);

        assert.strictEqual(yield* lifecycle.registerExistingThreads, 3);

        assert.deepStrictEqual(yield* registeredProjects(), [
          { thread_id: threadId("imported"), project_id: projectId, archived: 0 },
          { thread_id: threadId("mobile"), project_id: projectId, archived: 1 },
          { thread_id: threadId("web"), project_id: projectId, archived: 0 },
        ]);
        assert.strictEqual(yield* lifecycle.registerExistingThreads, 0);
        // A Subagent that calls a tool is told what it is, and is still not registered.
        const refused = yield* Effect.flip(send.listParticipants(threadId("subagent")));
        assert.instanceOf(refused, A2ASenderNotJoinedError);
        assert.include(refused.message, "Subagents are not participants");
        assert.lengthOf(yield* registeredProjects(), 3);
      }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
    }),
);

it.effect("registers an older thread on its first agent-to-agent call", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const { projectId, threadId } = yield* registrationFixture("registration-lazy");
      const send = yield* A2ASendService;
      assert.deepStrictEqual(yield* registeredProjects(), []);

      const directory = yield* send.listParticipants(threadId("web"));

      assert.deepStrictEqual(
        directory.map((row) => [row.projectId, row.participantId]),
        [[LedgerProjectId.make(projectId), participantIdForThread(threadId("web"))]],
      );
      assert.deepStrictEqual(yield* registeredProjects(), [
        { thread_id: threadId("web"), project_id: projectId, archived: 0 },
      ]);
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

it.effect("registers an archived older thread as archived, in one step or not at all", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      const { projectId, threadId } = yield* registrationFixture("registration-archived");
      const threadLifecycle = yield* ThreadLifecycleService;
      const lifecycle = yield* A2ALifecycleService;
      const registration = yield* ThreadRegistration;
      const sql = yield* SqlClient.SqlClient;
      for (const archived of ["mobile", "web"]) {
        yield* threadLifecycle.archive({
          commandId: CommandId.make(`command:registration-archived:archive-${archived}`),
          threadId: threadId(archived),
        });
      }
      // A server from before the upgrade read past these events without registering anyone.
      yield* sql`UPDATE j5_a2a_lifecycle_cursor SET after_sequence = ${yield* eventStoreHead()}`;

      // Something other than the lifecycle service registers it: a fork, or a tool call.
      yield* registration.ensureRegistered(threadId("mobile"));

      assert.deepStrictEqual(yield* registeredProjects(), [
        { thread_id: threadId("mobile"), project_id: projectId, archived: 1 },
      ]);

      // The archive fails after the join was written: the join must not be left behind.
      yield* sql`
        CREATE TRIGGER fail_archive_fact BEFORE INSERT ON j5_a2a_comm_event
        WHEN NEW.kind = 'participant.archived'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END
      `;
      yield* Effect.flip(registration.ensureRegistered(threadId("web")));
      yield* sql`DROP TRIGGER fail_archive_fact`;

      assert.lengthOf(yield* registeredProjects(), 1);
      assert.deepStrictEqual(
        yield* sql`SELECT 1 FROM j5_a2a_membership WHERE thread_id = ${threadId("web")}`,
        [],
      );

      // The next start registers it, archived, with the two nobody had registered yet.
      assert.strictEqual(yield* lifecycle.registerExistingThreads, 3);

      assert.deepStrictEqual(yield* registeredProjects(), [
        { thread_id: threadId("imported"), project_id: projectId, archived: 0 },
        { thread_id: threadId("mobile"), project_id: projectId, archived: 1 },
        { thread_id: threadId("system-start"), project_id: projectId, archived: 0 },
        { thread_id: threadId("web"), project_id: projectId, archived: 1 },
      ]);
      assert.strictEqual(yield* lifecycle.registerExistingThreads, 0);
    }).pipe(Effect.provide(makeLifecycleTestLayer(harness)));
  }),
);

const makeNoProjectLayer = (harness: DeliveryHarness) => {
  const enrichment = {
    repositoryIdentity: null,
    faviconPath: null,
    repositoryIdentityResolved: true,
  };
  const projects = ProjectServiceLayerLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectEnrichmentService)({
          getAvailable: () => Effect.succeed(enrichment),
          peek: () => Effect.succeed(enrichment),
          invalidate: () => Effect.void,
        }),
        Layer.mock(WorkspacePaths)({ normalizeWorkspaceRoot: (root) => Effect.succeed(root) }),
      ),
    ),
    Layer.provide(serverConfigLayer),
    Layer.provideMerge(makeLifecycleTestLayer(harness)),
  );
  return ManagedProjectFolders.layer.pipe(
    // Upstream offers No project only when its home is outside a Git checkout.
    Layer.provide(
      Layer.mock(GitWorkflow.GitWorkflowService)({
        repositoryRoot: () => Effect.succeed(null),
      }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver)({})),
    Layer.provide(serverConfigLayer),
    Layer.provideMerge(projects),
  );
};

/** Two threads in No project, each in a folder of its own, and one in an ordinary project. */
const noProjectFixture = Effect.fn("A2AIntegration.noProjectFixture")(function* () {
  const scratch = yield* ManagedProjectFolders.ManagedProjectFolders;
  const orchestrator = yield* OrchestratorV2;
  const projectService = yield* ProjectService.ProjectService;
  const filesystem = yield* FileSystem.FileSystem;
  const { projectId: noProject } = yield* scratch.ensureScratchProject;
  const ordinaryProject = ProjectId.make("project:no-project:ordinary");
  yield* projectService.create({
    commandId: CommandId.make("command:no-project:create-ordinary"),
    projectId: ordinaryProject,
    title: "Ordinary",
    workspaceRoot: yield* filesystem.makeTempDirectoryScoped({
      prefix: "j5-no-project-ordinary-",
    }),
  });
  const threadId = (name: string) => ThreadId.make(`thread:no-project:${name}`);
  const create = (name: string, projectId: ProjectId, worktreePath: string | null) =>
    orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:no-project:create:${name}`),
      threadId: threadId(name),
      projectId,
      title: `No project ${name}`,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
    });
  const folders = new Map<string, string>();
  for (const name of ["first", "second"]) {
    const folder = Option.getOrThrow(
      yield* scratch.folderForThread({
        projectId: noProject,
        threadId: threadId(name),
        text: `Scratch ${name}`,
      }),
    );
    folders.set(name, folder);
    yield* create(name, noProject, folder);
  }
  yield* create("ordinary", ordinaryProject, null);
  return {
    noProject,
    ordinaryProject,
    threadId,
    folders,
    first: participantIdForThread(threadId("first")),
    second: participantIdForThread(threadId("second")),
    ordinary: participantIdForThread(threadId("ordinary")),
  };
});

it.effect(
  "a thread in upstream's No project project joins, lists, sends and receives like any other",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const registration = yield* ThreadRegistration;
        const send = yield* A2ASendService;
        const worker = yield* A2ADeliveryWorker;
        const threads = yield* ThreadManagementService;
        const { noProject, ordinaryProject, threadId, first, second, ordinary } =
          yield* noProjectFixture();

        // Registration: each joins the ledger of the project it was created in.
        yield* replayLifecycleThrough(yield* eventStoreHead());
        assert.deepStrictEqual(yield* registeredProjects(), [
          { thread_id: threadId("first"), project_id: noProject, archived: 0 },
          { thread_id: threadId("ordinary"), project_id: ordinaryProject, archived: 0 },
          { thread_id: threadId("second"), project_id: noProject, archived: 0 },
        ]);
        assert.deepStrictEqual(yield* registration.ensureRegistered(threadId("first")), {
          projectId: LedgerProjectId.make(noProject),
          participantId: first,
        });

        // The address book places its agents under the project's title, "No project".
        const ledgers = yield* (yield* A2ALedger).listProjectLedgers();
        assert.deepStrictEqual(
          ledgers.map((ledger) => [ledger.id, ledger.name]).toSorted(),
          [
            [LedgerProjectId.make(noProject), "No project"],
            [LedgerProjectId.make(ordinaryProject), "Ordinary"],
          ].toSorted(),
        );
        for (const caller of ["first", "ordinary"]) {
          assert.deepStrictEqual(
            (yield* send.listParticipants(threadId(caller)))
              .map((row) => [row.projectId, row.participantId, row.canOpenExchange])
              .toSorted(),
            [
              [LedgerProjectId.make(noProject), first, true],
              [LedgerProjectId.make(noProject), second, true],
              [LedgerProjectId.make(ordinaryProject), ordinary, true],
            ].toSorted(),
          );
        }

        // Sending: from and to a thread in No project, inside its ledger and across projects.
        const sendFrom = (from: string, to: ParticipantId, expectReply: boolean) =>
          send.send({
            commandId: CommCommandId.make(`command:no-project:send:${from}:${to}`),
            senderThreadId: threadId(from),
            to,
            message: `From ${from}`,
            acceptedAt: "2026-11-08T00:00:00.000Z",
            ...(expectReply ? { expectReply, intent: `Answer ${from}` } : {}),
          });
        const sent = [
          { from: "first", to: "second", result: yield* sendFrom("first", second, true) },
          { from: "first", to: "ordinary", result: yield* sendFrom("first", ordinary, false) },
          { from: "ordinary", to: "first", result: yield* sendFrom("ordinary", first, true) },
        ];
        assert.deepStrictEqual(
          (yield* worker.drain).map((milestone) => milestone.state),
          ["delivered", "delivered", "delivered"],
        );

        // The envelope names the sender's project by id and title, so a sender in No project
        // reads as one in a project called "No project".
        for (const { from, to, result } of sent) {
          const delivered = (yield* threads.getThreadProjection(threadId(to))).messages.find(
            (message) => message.id === deliveryMessageId(result.messageId),
          );
          const origin =
            from === "ordinary" ? `${ordinaryProject} (Ordinary)` : `${noProject} (No project)`;
          assert.include(
            delivered?.text,
            `[Cross-agent message from ${participantIdForThread(threadId(from))} in project ${origin}. J5 Code`,
          );
          assert.equal(delivered?.senderThreadId, threadId(from));
        }
      }).pipe(Effect.provide(makeNoProjectLayer(harness)));
    }),
);

it.effect(
  "moves an agent whose thread Turn into project moves, keeping its id and its open Exchanges",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const orchestrator = yield* OrchestratorV2;
        const projectService = yield* ProjectService.ProjectService;
        const registration = yield* ThreadRegistration;
        const send = yield* A2ASendService;
        const worker = yield* A2ADeliveryWorker;
        const threads = yield* ThreadManagementService;
        const threadLifecycle = yield* ThreadLifecycleService;
        const ledger = yield* A2ALedger;
        const sql = yield* SqlClient.SqlClient;
        const { noProject, ordinaryProject, threadId, folders, first, second, ordinary } =
          yield* noProjectFixture();
        yield* replayLifecycleThrough(yield* eventStoreHead());
        const sendFrom = (
          from: string,
          to: ParticipantId,
          name: string,
          options: { readonly expectReply?: true; readonly exchangeId?: ExchangeId } = {},
        ) =>
          send.send({
            commandId: CommCommandId.make(`command:no-project-move:${name}`),
            senderThreadId: threadId(from),
            to,
            message: `${name} from ${from}`,
            // Waits its turn, so delivery order is what this test reads.
            mode: "queue",
            acceptedAt: "2026-11-09T00:00:00.000Z",
            ...(options.expectReply ? { expectReply: true, intent: `Answer ${name}` } : {}),
            ...(options.exchangeId === undefined ? {} : { exchangeId: options.exchangeId }),
          });

        // Open in both directions before the move: first owes second a reply, and waits on ordinary.
        const owed = yield* sendFrom("second", first, "owed", { expectReply: true });
        const awaited = yield* sendFrom("first", ordinary, "awaited", { expectReply: true });
        yield* worker.drain;
        // Upstream moves only a thread with no work in progress.
        yield* startPendingTestTurn(threadId("first"));
        yield* finishTestTurn(harness, threadId("first"));
        // Committed before the move and delivered after it: upstream's check sees neither.
        const queuedTo = yield* sendFrom("second", first, "queued-to");
        const queuedFrom = yield* sendFrom("first", second, "queued-from");

        // Turn into project, as upstream's ScratchThreadPromotion does it.
        const promoted = ProjectId.make("project:no-project:promoted");
        yield* projectService.create({
          commandId: CommandId.make("command:no-project-move:create-promoted"),
          projectId: promoted,
          title: "Promoted",
          workspaceRoot: folders.get("first")!,
        });
        yield* orchestrator.dispatch({
          type: "thread.project.adopt-folder",
          commandId: CommandId.make("command:no-project-move:adopt"),
          threadId: threadId("first"),
          projectId: promoted,
        });
        yield* replayLifecycleThrough(yield* eventStoreHead());

        const memberships = () =>
          sql<{ readonly project_id: string; readonly archived: number }>`
            SELECT project_id, archived_at IS NOT NULL AS archived FROM j5_a2a_membership
            WHERE participant_id = ${first}
          `;
        assert.deepStrictEqual(yield* memberships(), [{ project_id: promoted, archived: 0 }]);
        assert.deepStrictEqual(yield* registration.ensureRegistered(threadId("first")), {
          projectId: LedgerProjectId.make(promoted),
          participantId: first,
        });
        assert.deepStrictEqual(
          (yield* ledger.listMembership(LedgerProjectId.make(promoted))).map(
            (row) => row.participant.id,
          ),
          [first],
        );
        assert.deepStrictEqual(
          (yield* ledger.listMembership(LedgerProjectId.make(noProject))).map(
            (row) => row.participant.id,
          ),
          [second],
        );
        assert.deepStrictEqual(
          (yield* send.listParticipants(threadId("ordinary")))
            .map((row) => [row.projectId, row.participantId, row.canReceiveMessage])
            .toSorted(),
          [
            [LedgerProjectId.make(promoted), first, true],
            [LedgerProjectId.make(noProject), second, true],
            [LedgerProjectId.make(ordinaryProject), ordinary, true],
          ].toSorted(),
        );

        // A further ask to the same agent joins the Exchange it opened before the move.
        const further = yield* sendFrom("first", ordinary, "further", { expectReply: true });
        assert.equal(further.exchangeId, awaited.exchangeId);
        assert.isTrue(further.joinedExistingExchange);

        // Both Exchanges still close, and new messages reach it and name its new project.
        const reply = yield* sendFrom("first", second, "reply", { exchangeId: owed.exchangeId! });
        const answer = yield* sendFrom("ordinary", first, "answer", {
          exchangeId: awaited.exchangeId!,
        });
        const later = yield* sendFrom("second", first, "later");
        const fresh = yield* sendFrom("first", second, "fresh");
        // Messages sent after the move wait behind the two queued before it, as send order holds.
        yield* worker.drain;
        assert.deepStrictEqual(yield* sql`SELECT DISTINCT status FROM j5_a2a_delivery`, [
          { status: "delivered" },
        ]);
        for (const exchangeId of [owed.exchangeId!, awaited.exchangeId!]) {
          assert.deepStrictEqual(
            yield* sql`SELECT status FROM j5_a2a_exchange WHERE exchange_id = ${exchangeId}`,
            [{ status: "closed" }],
          );
        }
        const deliveredMessage = (to: string, messageId: LedgerMessageId) =>
          threads
            .getThreadProjection(threadId(to))
            .pipe(
              Effect.map((projection) =>
                projection.messages.find((message) => message.id === deliveryMessageId(messageId)),
              ),
            );
        const delivered = (to: string, messageId: LedgerMessageId) =>
          deliveredMessage(to, messageId).pipe(Effect.map((message) => message?.text));
        assert.include(yield* delivered("first", queuedTo.messageId), `${second} in project`);
        // A message it sent before the move still links to its thread.
        assert.equal(
          (yield* deliveredMessage("second", queuedFrom.messageId))?.senderThreadId,
          threadId("first"),
        );
        assert.include(
          yield* delivered("second", reply.messageId),
          `${first} in project ${promoted} (Promoted)`,
        );
        assert.include(yield* delivered("first", answer.messageId), `${ordinary} in project`);
        assert.include(yield* delivered("first", later.messageId), `${second} in project`);
        assert.include(
          yield* delivered("second", fresh.messageId),
          `${first} in project ${promoted} (Promoted)`,
        );

        // Reading upstream's events again moves nothing twice.
        const moveFacts = () =>
          sql`SELECT project_id FROM j5_a2a_comm_event WHERE kind = 'participant.moved' ORDER BY project_id`;
        const recorded = yield* moveFacts();
        assert.lengthOf(recorded, 2);
        yield* sql`UPDATE j5_a2a_lifecycle_cursor SET after_sequence = 0`;
        yield* replayLifecycleThrough(yield* eventStoreHead());
        assert.deepStrictEqual(yield* moveFacts(), recorded);
        assert.deepStrictEqual(yield* memberships(), [{ project_id: promoted, archived: 0 }]);

        // Its lifecycle follows it: archiving the thread archives it in its new project.
        yield* threadLifecycle.archive({
          commandId: CommandId.make("command:no-project-move:archive"),
          threadId: threadId("first"),
        });
        yield* replayLifecycleThrough(yield* eventStoreHead());
        assert.deepStrictEqual(yield* memberships(), [{ project_id: promoted, archived: 1 }]);
      }).pipe(Effect.provide(makeNoProjectLayer(harness)));
    }),
);

it.effect(
  "an agent edits only its own queued message, inside its envelope, and the ledger follows every edit",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      const base = silenceDetectorManualLayer.pipe(
        Layer.provideMerge(crewInstanceLayer),
        Layer.provideMerge(makeMessageLifecycleLayer(harness)),
        Layer.provideMerge(serverConfigLayer),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provideMerge(noDocumentTextLayer),
      );
      yield* Effect.gen(function* () {
        const registrar = yield* A2AHomeRegistrar;
        const send = yield* A2ASendService;
        const worker = yield* A2ADeliveryWorker;
        const threads = yield* ThreadManagementService;
        const orchestrator = yield* OrchestratorV2;
        const detector = yield* A2ASilenceDetector;
        const sql = yield* SqlClient.SqlClient;
        const editor = yield* seedTarget("edit-sender", modelSelection.model, registrar);
        const seed = (suffix: string) =>
          seedTarget(
            suffix,
            modelSelection.model,
            registrar,
            editor.ledgerProjectId,
            editor.projectId,
          );
        const other = yield* seed("edit-other");
        const receiver = yield* seed("edit-receiver");
        yield* startBusyTurn(editor);
        yield* startBusyTurn(receiver);

        const sendFrom = (from: typeof editor, name: string) =>
          send.send({
            commandId: CommCommandId.make(`command:edit:${name}`),
            senderThreadId: from.threadId,
            to: receiver.receiverId,
            message: `Original ${name}`,
            // Queued, as an edit reaches only a queued message.
            mode: "queue",
            acceptedAt: "2026-10-24T00:00:00.000Z",
          });
        const own = yield* sendFrom(editor, "own");
        const others = yield* sendFrom(other, "others");
        const promoted = yield* sendFrom(other, "promoted");
        yield* worker.drain;
        yield* threads.sendToThread({
          commandId: CommandId.make("command:edit:person"),
          projectId: receiver.projectId,
          threadId: receiver.threadId,
          messageId: MessageId.make("message:edit:person"),
          text: "A person's queued words",
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        const queued = (messageId: MessageId) =>
          threads.getThreadProjection(receiver.threadId).pipe(
            Effect.map((projection) => {
              const message = projection.messages.find((entry) => entry.id === messageId)!;
              const run = projection.runs.find((entry) => entry.id === message.runId)!;
              return { message, run };
            }),
          );
        const ownQueued = yield* queued(deliveryMessageId(own.messageId));
        assert.equal(ownQueued.run.status, "queued");

        const scope = {
          environmentId: EnvironmentId.make("environment:edit-test"),
          requestNamespace: "edit-test",
          thread: {
            threadId: editor.threadId,
            providerSessionId: "edit-test",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 1,
        };
        const edit = (queuedRunId: (typeof ownQueued)["run"]["id"], text: string) =>
          Effect.gen(function* () {
            const toolkit = yield* J5AdaptedThreadToolkit;
            return yield* toolkit
              .handle("t3_queue", {
                action: "edit",
                threadId: receiver.threadId,
                queuedRunId,
                text,
              })
              .pipe(
                Stream.unwrap,
                Stream.run(Sink.last()),
                Effect.flatMap(Effect.fromOption),
                Effect.provideService(McpInvocationContext, scope),
              );
          }).pipe(Effect.provide(J5AdaptedThreadHandlersLive));
        const removals = yield* Effect.provide(J5AdaptedThreadToolkit, J5AdaptedThreadHandlersLive);
        const asEditor = <A, E, R>(stream: Stream.Stream<A, E, R>) =>
          stream.pipe(
            Stream.run(Sink.last()),
            Effect.flatMap(Effect.fromOption),
            Effect.provideService(McpInvocationContext, scope),
          );
        /** Upstream's latest record of the message, as the event stream carries it. */
        const latestUpdate = (messageId: MessageId, afterSequence: number) =>
          orchestrator
            .streamStoredEventsFrom({
              threadId: receiver.threadId,
              afterSequence,
              eventType: "message.updated",
            })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "message.updated" && stored.event.payload.id === messageId,
              ),
              Stream.take(1),
              Stream.runHead,
              Effect.flatMap(Effect.fromOption),
            );
        const ledgerRow = (messageId: LedgerMessageId) =>
          sql<{
            readonly message_text: string;
            readonly edited_by: string | null;
          }>`SELECT message_text, edited_by FROM j5_a2a_delivery WHERE message_id = ${messageId}`.pipe(
            Effect.map((rows) => rows[0]),
          );

        const sink = yield* EventSinkV2;
        // The sender edits its own message: the envelope stays, only the body changes.
        const beforeOwnEdit = yield* sink.latestSequence();
        const edited = yield* edit(ownQueued.run.id, "Rewritten own");
        assert.isFalse(edited.isFailure);
        const ownAfter = yield* queued(deliveryMessageId(own.messageId));
        assert.equal(
          ownAfter.message.text,
          ownQueued.message.text.replace("Original own", "Rewritten own"),
        );
        assert.match(ownAfter.message.text, /^\[Cross-agent message from /);
        const ownUpdate = yield* latestUpdate(deliveryMessageId(own.messageId), beforeOwnEdit);
        yield* detector.handleStoredEvent(ownUpdate);
        yield* detector.handleStoredEvent(ownUpdate);
        assert.deepEqual(yield* ledgerRow(own.messageId), {
          message_text: "Rewritten own",
          edited_by: editor.receiverId,
        });
        const editEvents = yield* sql<{ readonly sender: string | null }>`
          SELECT sender FROM j5_a2a_comm_event
          WHERE kind = 'message.edited'
            AND json_extract(payload, '$.messageId') = ${own.messageId}
        `;
        assert.deepEqual(editEvents, [{ sender: editor.receiverId }]);

        // An agent that hands back the whole envelope it read gets one envelope, not two.
        const reread = (yield* queued(deliveryMessageId(own.messageId))).message.text;
        const beforeAgain = yield* sink.latestSequence();
        assert.isFalse(
          (yield* edit(ownQueued.run.id, reread.replace("Rewritten own", "Rewritten again")))
            .isFailure,
        );
        assert.equal(
          (yield* queued(deliveryMessageId(own.messageId))).message.text,
          ownQueued.message.text.replace("Original own", "Rewritten again"),
        );
        const againUpdate = yield* latestUpdate(deliveryMessageId(own.messageId), beforeAgain);
        // A restart replays both edits from the detector's last checkpoint: the first must not be
        // applied over the second.
        for (const stored of [againUpdate, ownUpdate, againUpdate]) {
          yield* detector.handleStoredEvent(stored);
        }
        assert.deepEqual(yield* ledgerRow(own.messageId), {
          message_text: "Rewritten again",
          edited_by: editor.receiverId,
        });

        // Another agent's message and a person's are refused, with what the agent can do instead.
        const othersQueued = yield* queued(deliveryMessageId(others.messageId));
        const refusedOthers = yield* edit(othersQueued.run.id, "Hijacked");
        assert.isTrue(refusedOthers.isFailure);
        const othersFailure = yield* decodeToolFailure(refusedOthers.result);
        assert.equal(othersFailure.code, "capability_denied");
        assert.include(othersFailure.message, other.receiverId);
        assert.include(othersFailure.message, "cancel, reorder and promote_to_steer");
        const personQueued = yield* queued(MessageId.make("message:edit:person"));
        const refusedPerson = yield* edit(personQueued.run.id, "Hijacked");
        assert.isTrue(refusedPerson.isFailure);
        assert.include(
          (yield* decodeToolFailure(refusedPerson.result)).message,
          "A person wrote this queued message",
        );
        // Upstream's rule holds for an agent's own plain message too: no edit into a sign-out.
        yield* threads.sendToThread({
          commandId: CommandId.make("command:edit:own-plain"),
          projectId: receiver.projectId,
          threadId: receiver.threadId,
          messageId: MessageId.make("message:edit:own-plain"),
          senderThreadId: editor.threadId,
          text: "An agent's plain queued words",
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const ownPlainQueued = yield* queued(MessageId.make("message:edit:own-plain"));
        const refusedSignOut = yield* edit(ownPlainQueued.run.id, "/logout");
        assert.isTrue(refusedSignOut.isFailure);
        assert.equal(
          (yield* decodeToolFailure(refusedSignOut.result)).message,
          "A queued message cannot be edited into a provider sign-out.",
        );
        assert.equal(
          (yield* queued(deliveryMessageId(others.messageId))).message.text,
          othersQueued.message.text,
        );

        // A person edits a delivery from the UI: the whole text, through the command intake.
        const person = ParticipantId.make("human:edit-person");
        const personEdit = {
          type: "queued-run.edit" as const,
          commandId: CommandId.make("command:edit:by-person"),
          threadId: receiver.threadId,
          runId: othersQueued.run.id,
          text: othersQueued.message.text.replace("Original others", "Tidied by a person"),
        };
        yield* claimPersonQueuedEdit(personEdit, person);
        const beforePersonEdit = yield* sink.latestSequence();
        yield* dispatchIntakeCommand(personEdit);
        yield* detector.handleStoredEvent(
          yield* latestUpdate(deliveryMessageId(others.messageId), beforePersonEdit),
        );
        assert.deepEqual(yield* ledgerRow(others.messageId), {
          message_text: "Tidied by a person",
          edited_by: person,
        });

        // A person who rewrites the header leaves an envelope J5 no longer recognises: the ledger
        // keeps their whole text, and the sender can no longer edit inside it.
        const beforeRewrite = yield* sink.latestSequence();
        const rewritten = (yield* queued(deliveryMessageId(own.messageId))).message.text.replace(
          "[Cross-agent message from ",
          "[Forwarded from ",
        );
        const rewrite = {
          type: "queued-run.edit" as const,
          commandId: CommandId.make("command:edit:rewrite"),
          threadId: receiver.threadId,
          runId: ownQueued.run.id,
          text: rewritten,
        };
        yield* claimPersonQueuedEdit(rewrite, person);
        yield* dispatchIntakeCommand(rewrite);
        const rewriteUpdates = yield* orchestrator
          .streamStoredEventsFrom({
            threadId: receiver.threadId,
            afterSequence: beforeRewrite,
            eventType: "message.updated",
          })
          .pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "message.updated" &&
                stored.event.payload.id === deliveryMessageId(own.messageId) &&
                stored.event.payload.text === rewritten,
            ),
            Stream.take(1),
            Stream.runHead,
            Effect.flatMap(Effect.fromOption),
          );
        yield* detector.handleStoredEvent(rewriteUpdates);
        assert.deepEqual(yield* ledgerRow(own.messageId), {
          message_text: rewritten,
          edited_by: person,
        });
        const refusedRewrite = yield* edit(ownQueued.run.id, "Inside a rewritten envelope");
        assert.isTrue(refusedRewrite.isFailure);
        assert.include(
          (yield* decodeToolFailure(refusedRewrite.result)).message,
          "no longer has the J5 envelope",
        );

        // Cancel and promote are upstream's, for any message, and the sender hears as before.
        const removedNotices = () =>
          sql<{ readonly receiver_id: string; readonly message_text: string }>`
            SELECT receiver_id, message_text FROM j5_a2a_delivery
            WHERE envelope_channel = 'silence_notice'
          `;
        const terminal = (runId: (typeof ownQueued)["run"]["id"]) =>
          orchestrator
            .streamStoredEventsFrom({ threadId: receiver.threadId, eventType: "run.updated" })
            .pipe(
              Stream.filter(
                (stored) =>
                  stored.event.type === "run.updated" &&
                  stored.event.payload.id === runId &&
                  stored.event.payload.completedAt !== null,
              ),
              Stream.take(1),
              Stream.runHead,
              Effect.flatMap(Effect.fromOption),
            );
        const promotedQueued = yield* queued(deliveryMessageId(promoted.messageId));
        const receiverRun = (yield* threads.getThreadProjection(receiver.threadId)).runs.find(
          (run) => run.status === "running",
        )!;
        assert.isFalse(
          (yield* asEditor(
            Stream.unwrap(
              removals.handle("t3_queue", {
                action: "promote_to_steer",
                threadId: receiver.threadId,
                queuedRunId: promotedQueued.run.id,
                targetRunId: receiverRun.id,
              }),
            ),
          )).isFailure,
        );
        yield* (yield* OrchestrationEffectWorkerV2).drain();
        yield* detector.handleStoredEvent(yield* terminal(promotedQueued.run.id));
        assert.lengthOf(yield* removedNotices(), 0);

        // Only an edit is recorded: not a message joining the queue (one from a peer server
        // included, whose envelope J5 cannot render again), not a promotion, and not a rename of
        // the sender's project since delivery.
        const fromPeer = LedgerMessageId.make("message:edit:from-peer");
        yield* (yield* A2ALedger).append({
          commandId: CommCommandId.make("command:edit:from-peer"),
          projectId: editor.ledgerProjectId,
          acceptedAt: "2026-10-24T00:00:00.000Z",
          event: {
            kind: "message.received",
            sender: participantIdForThread(ThreadId.make("thread:edit-peer-sender")),
            receiver: receiver.receiverId,
            exchangeId: null,
            correlationId: CorrelationId.make("correlation:edit:from-peer"),
            payload: {
              originProjectId: LedgerProjectId.make("project:edit-peer-origin"),
              originEnvironmentId: "environment:edit-peer",
              message: {
                messageId: fromPeer,
                text: "From a peer server",
                originProjectId: LedgerProjectId.make("project:edit-peer-origin"),
                receiverProjectId: editor.ledgerProjectId,
                exchangeRole: "none",
                envelopeChannel: "peer",
              },
            },
            createdAt: "2026-10-24T00:00:00.000Z",
          },
        });
        yield* worker.drain;
        const received = yield* queued(deliveryMessageId(fromPeer));
        assert.equal(
          received.run.status,
          "queued",
          "the peer's message waits in the receiver's queue",
        );
        // On a Crew seat's first assignment, this makes ThreadLaunch check the seat's own access.
        assert.equal(received.message.createdBy, "agent");
        assert.notExists(received.message.senderThreadId);
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at
          ) VALUES (
            ${editor.ledgerProjectId}, 'Renamed since delivery', '/tmp', '[]',
            '2026-10-24T00:00:00.000Z', '2026-10-24T00:00:00.000Z'
          )
        `;
        const editsSoFar = () =>
          sql<{ readonly message_id: string; readonly text: string }>`
            SELECT json_extract(payload, '$.messageId') AS message_id,
              json_extract(payload, '$.text') AS text
            FROM j5_a2a_comm_event WHERE kind = 'message.edited' ORDER BY seq
          `;
        const recorded = yield* editsSoFar();
        const heads = yield* sql<{ readonly head: number }>`
          SELECT MAX(sequence) AS head FROM orchestration_events
          WHERE stream_id = ${receiver.threadId}
        `;
        const everyUpdate = yield* sink.stream({ threadId: receiver.threadId }).pipe(
          Stream.takeUntil((stored) => stored.sequence >= heads[0]!.head),
          Stream.filter((stored) => stored.event.type === "message.updated"),
          Stream.runCollect,
        );
        for (const stored of everyUpdate) yield* detector.handleStoredEvent(stored);
        assert.deepEqual(yield* editsSoFar(), recorded);
        assert.equal((yield* ledgerRow(fromPeer))?.message_text, "From a peer server");
        assert.isNull((yield* ledgerRow(promoted.messageId))?.edited_by);

        assert.isFalse(
          (yield* asEditor(
            Stream.unwrap(
              removals.handle("t3_queue", {
                action: "cancel",
                threadId: receiver.threadId,
                queuedRunId: othersQueued.run.id,
              }),
            ),
          )).isFailure,
        );
        yield* detector.handleStoredEvent(yield* terminal(othersQueued.run.id));
        const notices = yield* removedNotices();
        assert.lengthOf(notices, 1);
        // Every claim went with the edit it named.
        assert.deepEqual(yield* sql`SELECT command_id FROM j5_a2a_queued_edit_claim`, []);
        assert.equal(notices[0]?.receiver_id, other.receiverId);
        assert.include(
          notices[0]?.message_text,
          removedNoticeMessage(receiver.receiverId, others.messageId, "Tidied by a person", person),
        );
      }).pipe(Effect.provide(base));
    }),
);

// FORK.md case 3: J5's internal delivery relies on upstream's command receipts to send exactly once.
it.effect("replays an internal thread send without injecting a second message", () => {
  const harness = LaunchHarness.makeHarness();
  return Effect.gen(function* () {
    const threadManagement = yield* ThreadManagementService;
    const threadId = ThreadId.make("runtime-layer-idempotent-thread-send");
    const projectId = LaunchHarness.projectId;
    const messageId = MessageId.make("runtime-layer-idempotent-thread-send-message");

    yield* threadManagement.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("runtime-layer-idempotent-thread-send-create"),
      threadId,
      projectId,
      title: "Idempotent internal send",
      modelSelection: LaunchHarness.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: "/tmp/runtime-layer-idempotent-thread-send",
    });

    const input = {
      projectId,
      commandId: CommandId.make("runtime-layer-idempotent-thread-send-command"),
      threadId,
      messageId,
      text: "Deliver exactly once",
      attachments: [],
      mode: "auto" as const,
      createdBy: "agent" as const,
      creationSource: "mcp" as const,
    };
    const first = yield* threadManagement.sendToThread(input);
    const replay = yield* threadManagement.sendToThread(input);
    const projection = yield* threadManagement.getThreadProjection(threadId);

    assert.equal(replay.dispatch.sequence, first.dispatch.sequence);
    assert.deepEqual(replay.dispatch.storedEvents, first.dispatch.storedEvents);
    assert.equal(replay.message.id, first.message.id);
    assert.equal(replay.run.id, first.run.id);
    assert.equal(projection.messages.filter((message) => message.id === messageId).length, 1);
    assert.equal(projection.runs.filter((run) => run.userMessageId === messageId).length, 1);
  }).pipe(Effect.provide(Layer.merge(harness.layer, harness.orchestrator)));
});

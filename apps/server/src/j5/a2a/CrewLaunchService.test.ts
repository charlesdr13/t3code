import * as SqlClient from "effect/sql/SqlClient";
import { AgentPersonaEscalations } from "../agents/agentPersonaEscalation.ts";
import { agentPersonaEscalationsTestLayer } from "../test-support/agentPersonaEscalations.ts";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  OrchestratorMcpFailure,
  OrchestrationV2ThreadShell,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadProjection,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { agentThreadShell } from "../test-support/threadShell.ts";

import { makeAgentPersonaLibrary } from "../agents/agentPersonaLibrary.ts";
import { BUILT_IN_AGENT_PERSONAS, type AgentPersonaDefinition } from "../agents/agentPersonas.ts";
import { withReviewIndependenceNote } from "../agents/agentPersonaReviewIndependence.ts";
import { stringify as toYaml } from "yaml";
import { resolveAgentPersonaRuntime } from "../agents/agentPersonaRuntime.ts";
import { guardAgentPersonaThreadCreate } from "../agents/agentPersonaOrchestration.ts";
import { ServerSecretStore } from "../../auth/ServerSecretStore.ts";
import { personaLibraryLayer } from "../test-support/personaLibrary.ts";
import { CrewMemberModels } from "../agents/crewMemberModels.ts";
import {
  crewMemberModelsLayer,
  permissiveCrewMemberModels,
} from "../test-support/crewMemberModels.ts";
import { AnalyticsService } from "../../telemetry/AnalyticsService.ts";
import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "../../orchestration-v2/Orchestrator.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
} from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import {
  ProviderAdapterRegistryLookupError,
  ProviderAdapterRegistryV2,
} from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import { ClaudeProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import { CursorProviderCapabilitiesV2 } from "@t3tools/provider-cursor/testing";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  AgentCrewInstanceService,
  layer as crewInstanceLayer,
  type AgentCrewInstance,
} from "./AgentCrewInstanceService.ts";
import { ArchiveAgentService } from "./ArchiveAgentService.ts";
import { playbookStoreTestLayer } from "../playbooks/testFixtures.ts";
import { ArchiveCrewService, layer as archiveCrewLayer } from "./ArchiveCrewService.ts";
import { CrewWorktrees } from "./CrewWorktrees.ts";
import { crewApprovalToken, describeCrewSeatRuntime } from "./crewRuntimePreview.ts";
import {
  CrewLaunchOperationError,
  CrewLaunchService,
  layer as crewLaunchLayer,
} from "./CrewLaunchService.ts";
import { A2AHomeConflictError, participantIdForThread } from "./HomeRegistrar.ts";
import { crewSeatRequestKey, spawnThreadId } from "./spawnIds.ts";
import { A2ALedger, layer as ledgerLayer } from "./LedgerService.ts";
import { runJ5A2AMigrations } from "./Migrations.ts";
import { findPeerRoute } from "./peerCounterparty.ts";
import { ownPeerCapabilities } from "./peerProtocol.ts";
import type { PeerCapabilities } from "@t3tools/contracts/j5";
import { PeerRegistryService } from "./PeerRegistryService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import { SpawnCompositionService } from "./SpawnCompositionService.ts";
import {
  type FakeCheckout,
  fakeSha,
  fakeSpawnWorkspaceLayer,
} from "./test-support/spawnWorkspaceFakes.ts";
import type { ThreadLaunchInput } from "../../orchestration-v2/ThreadLaunchService.ts";
import type { ResolvedSpawnWorkspace, SpawnWorkspaceChoice } from "./spawnWorkspace.ts";
import { ParticipantId, LedgerProjectId } from "./contracts.ts";

const launchablePersonas = Object.values(BUILT_IN_AGENT_PERSONAS).filter(
  ({ authority }) =>
    authority.defaultPolicy !== "diagnostic" && authority.defaultPolicy !== "publish-only",
);

const savedBriefs = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ readonly thread_id: string; readonly first_turn_text: string }>`
    SELECT thread_id, first_turn_text FROM j5_crew_seat_context ORDER BY rowid
  `;
});

const projectId = LedgerProjectId.make("ledger:crew-launch");
const captainThread = ThreadId.make("thread:captain");
const captainId = ParticipantId.make("agent:captain");
const createdAt = DateTime.makeUnsafe("2026-09-09T16:00:00.000Z");

const provider = (
  instanceId: string,
  driver: string,
  models: ReadonlyArray<{
    slug: string;
    options: ReadonlyArray<string>;
    /** The option the model runs at when a selection names none. */
    defaultOption?: string;
    /** A model that advertises no reasoning option at all. */
    noReasoning?: true;
  }>,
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
      optionDescriptors: model.noReasoning
        ? []
        : [
            {
              id: driver === "codex" ? "reasoningEffort" : "effort",
              label: "Reasoning",
              type: "select",
              options: model.options.map((id) => ({
                id,
                label: id,
                ...(id === model.defaultOption ? { isDefault: true } : {}),
              })),
            },
          ],
    },
  })),
});

const thread = (id: ThreadId): OrchestrationV2AppThread =>
  ({
    id,
    projectId: ProjectId.make("project:crew-launch"),
    title: `Thread ${id}`,
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: "/repo",
    createdAt,
    archivedAt: null,
  }) as unknown as OrchestrationV2AppThread;

const fixture = Effect.gen(function* () {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const storage = Layer.mergeAll(ledgerLayer, crewInstanceLayer).pipe(Layer.provideMerge(database));
  const context = yield* Layer.build(storage);
  yield* runJ5A2AMigrations().pipe(Effect.provide(context));
  yield* Effect.provide(
    Effect.gen(function* () {
      yield* (yield* A2ALedger).ensureProject({
        projectId: projectId,
        createdAt: DateTime.formatIso(createdAt),
      });
    }),
    context,
  );
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationV2ServerCommand>>([]);
  const captain = {
    projectId,
    projectTitle: "Launch project",
    participantId: captainId,
    thread: thread(captainThread),
  };
  return { context, commands, captain };
});

const threadManagementFake = (
  commands: Ref.Ref<ReadonlyArray<OrchestrationV2ServerCommand>>,
  unreadableOnce: Set<string>,
  archived: Set<string>,
  realThreads: boolean,
  failBriefOnce: Set<string>,
  beforeDispatch: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<void, OrchestratorDispatchError>,
) =>
  Layer.mock(ThreadManagementService)({
    getThreadRecords: (threadId) =>
      realThreads
        ? Ref.get(commands).pipe(
            Effect.flatMap((commands) => {
              const created = commands.find(
                (command) => command.type === "thread.create" && command.threadId === threadId,
              );
              return created?.type === "thread.create"
                ? Effect.succeed({
                    thread: { ...thread(threadId), ...created },
                    messages: commands.flatMap((command) =>
                      command.type === "message.dispatch" && command.threadId === threadId
                        ? [{ id: command.messageId, text: command.text }]
                        : [],
                    ),
                  } as unknown as OrchestrationV2ThreadProjection)
                : Effect.fail(
                    new OrchestratorProjectionError({
                      threadId,
                      cause: new ProjectionStoreThreadNotFoundError({ threadId }),
                    }),
                  );
            }),
          )
        : unreadableOnce.delete(threadId)
          ? Effect.fail(
              new OrchestratorProjectionError({
                threadId,
                cause: new ProjectionStoreReadError({ threadId }),
              }),
            )
          : Effect.succeed({
              messages: [],
              runs: [],
              subagents: [],
              thread: {
                ...thread(threadId),
                archivedAt: archived.has(threadId) ? createdAt : null,
                deletedAt: null,
              },
            } as unknown as OrchestrationV2ThreadProjection),
    dispatch: (command) =>
      Effect.gen(function* () {
        yield* beforeDispatch(command);
        if (command.type === "message.dispatch" && failBriefOnce.delete(command.threadId))
          return yield* new OrchestratorDispatchError({
            commandId: command.commandId,
            commandType: command.type,
          });
        yield* Ref.update(commands, (items) => {
          if (command.type === "thread.archive") archived.add(command.threadId);
          return [...items, command];
        });
        return { events: [], effects: [] } as never;
      }),
  });

/** Adapter capabilities by instance id; an instance not listed can't say, as with no adapter. */
const adapterRegistry = (
  capabilities: Readonly<Record<string, OrchestrationV2ProviderCapabilities>> = {},
) => {
  const metadata = (instanceId: ProviderInstanceId) => {
    const found = capabilities[instanceId];
    return found === undefined
      ? Effect.fail(new ProviderAdapterRegistryLookupError({ instanceId }))
      : Effect.succeed({
          driver: ProviderDriverKind.make("test"),
          continuationKey: instanceId,
          enabled: true,
          capabilities: found,
        });
  };
  return Layer.succeed(
    ProviderAdapterRegistryV2,
    ProviderAdapterRegistryV2.of({
      get: (instanceId) => Effect.fail(new ProviderAdapterRegistryLookupError({ instanceId })),
      list: () => Effect.succeed([]),
      getMetadata: metadata,
    }),
  );
};

const dependencies = (
  commands: Ref.Ref<ReadonlyArray<OrchestrationV2ServerCommand>>,
  providers: ReadonlyArray<ServerProvider>,
  /** Seat threads whose first home registration fails, to leave a launch half done. */
  failHomeOnce: Set<string> = new Set(),
  /** Seat threads whose projection the store cannot read, once; a not-found is not among them. */
  unreadableOnce: Set<string> = new Set(),
  archived: Set<string> = new Set(),
  realThreads = false,
  failBriefOnce: Set<string> = new Set(),
  /** Runs before each command lands, so a test can hold a spawn open. */
  beforeDispatch: (
    command: OrchestrationV2ServerCommand,
  ) => Effect.Effect<void, OrchestratorDispatchError> = () => Effect.void,
  // The Captain works in a worktree, so every seat shares it unless a test overrides one.
  workspace: Parameters<typeof fakeSpawnWorkspaceLayer>[0] = {
    checkout: { isRepo: true, refName: "main" },
  },
  // Every model is eligible unless a test saves a list.
  memberModels: Layer.Layer<CrewMemberModels> = permissiveCrewMemberModels,
) =>
  Layer.mergeAll(
    memberModels,
    agentPersonaEscalationsTestLayer(),
    fakeSpawnWorkspaceLayer(workspace).pipe(
      Layer.provideMerge(
        threadManagementFake(
          commands,
          unreadableOnce,
          archived,
          realThreads,
          failBriefOnce,
          beforeDispatch,
        ),
      ),
    ),
    Layer.mock(SpawnCompositionService)({
      recordFacts: (input) =>
        failHomeOnce.delete(input.threadId)
          ? Effect.fail(
              new A2AHomeConflictError({
                threadId: input.threadId,
                existingProjectId: "project:elsewhere",
                requestedProjectId: input.projectId,
              }),
            )
          : Effect.succeed({
              home: { projectId, participantId: participantIdForThread(input.threadId) },
              placement: {
                projectId,
                participantId: participantIdForThread(input.threadId),
                provenance: input.provenance,
                placementParentId:
                  input.provenance.kind === "spawned-by"
                    ? input.provenance.spawnedByParticipantId
                    : null,
                createdEventSeq: 1,
                updatedEventSeq: 1,
              },
            }),
    }),
    Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed(providers) }),
    adapterRegistry(),
  );

it.effect("creates approved seats and additions without starting turns", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const codex = provider("codex", "codex", [
      { slug: "gpt-5.6-sol", options: ["high"] },
      { slug: "gpt-5.6-terra", options: ["high"] },
    ]);
    const launches: Array<Readonly<Record<string, unknown>>> = [];
    const layer = crewLaunchLayer.pipe(
      Layer.provide(
        Layer.succeed(
          AnalyticsService,
          AnalyticsService.of({
            record: (event, properties = {}) =>
              Effect.sync(() => {
                launches.push({ event, ...properties });
                return true;
              }),
            flush: Effect.void,
            recordOwners: () => Effect.void,
          }),
        ),
      ),
      Layer.provideMerge(dependencies(commands, [codex])),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-crew-launch-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const crews = yield* AgentCrewInstanceService;

      // An invalid Publisher is absent from the launchable library, so its roster launches nothing.
      const refused = yield* launcher
        .launch({
          providerSessionId: "session",
          requestKey: "launch-1",
          pick: "person",
          captain,
          displayName: "Release Crew",
          seats: [
            {
              workspace: { type: "shared" as const },
              name: "builder",
              agentId: "builder",
              reason: "Implements",
            },
            {
              workspace: { type: "shared" as const },
              name: "publisher",
              agentId: "publisher",
              reason: "Publishes",
            },
          ],
          brief: "Ship the login fix.",
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchSeatUnavailableError");
      assert.lengthOf(yield* Ref.get(commands), 0);

      const { instance } = yield* launcher.launch({
        providerSessionId: "session",
        requestKey: "launch-1",
        pick: "person",
        captain,
        displayName: "Review Pair",
        seats: [
          {
            workspace: { type: "shared" as const },
            name: "builder",
            agentId: "builder",
            reason: "Implements",
            instructions: "Send code to critic.",
          },
          {
            workspace: { type: "shared" as const },
            name: "critic",
            agentId: "critic",
            reason: "Reviews",
          },
        ],
        brief: "Ship the login fix.",
      });
      assert.equal(instance.version, 1);
      assert.equal(instance.captainThreadId, captainThread);
      assert.deepStrictEqual(
        instance.members.map((member) => [member.seatName, member.addedVersion]),
        [
          ["builder", 1],
          ["critic", 1],
        ],
      );
      const captured = yield* Ref.get(commands);
      assert.deepStrictEqual(
        captured.map((command) => command.type),
        ["thread.create", "thread.create"],
      );
      const builderBrief = {
        type: "message.dispatch",
        text: (yield* savedBriefs)[0]!.first_turn_text,
      };
      assert.isTrue(instance.members.every((member) => member.notStarted));
      if (builderBrief?.type === "message.dispatch") {
        assert.include(builderBrief.text, "your_seat: builder");
        assert.include(builderBrief.text, `captain_participant_id: ${captainId}`);
        assert.include(builderBrief.text, "- critic: participant_id=");
        assert.include(builderBrief.text, "<seat_instructions>\nSend code to critic.");
        assert.include(builderBrief.text, "<spawner_brief>\nShip the login fix.");
      }
      assert.isNotNull(yield* crews.findMembership(instance.members[1]!.participantId));

      const { instance: grown } = yield* launcher.addSeats({
        providerSessionId: "session",
        requestKey: "add-1",
        pick: "person",
        captain,
        instance,
        seats: [
          {
            workspace: { type: "shared" as const },
            name: "sentry",
            agentId: "sentry",
            reason: "Security pass",
          },
        ],
      });
      assert.equal(grown.version, 2);
      assert.deepStrictEqual(
        grown.members.map((member) => [member.seatName, member.addedVersion]),
        [
          ["builder", 1],
          ["critic", 1],
          ["sentry", 2],
        ],
      );
      assert.isTrue(
        (yield* Ref.get(commands)).every((command) => command.type !== "message.dispatch"),
      );
      const sentryBrief = {
        type: "message.dispatch",
        text: (yield* savedBriefs).at(-1)!.first_turn_text,
      };
      if (sentryBrief?.type === "message.dispatch") {
        assert.include(sentryBrief.text, "your_seat: sentry");
        assert.include(sentryBrief.text, "- builder: participant_id=");
        assert.include(sentryBrief.text, "<spawner_brief>\nShip the login fix.");
      }
    }).pipe(Effect.provide(layer));
    // The refused roster launched nothing, so it reports nothing; the Crew and its addition do.
    const shape = { event: "j5.crew.launched", hasPlaybook: false, notCreated: 0, notStarted: 0 };
    assert.deepStrictEqual(
      launches.map(({ worktreeSeats: _w, fullAccessSeats: _f, models: _m, ...rest }) => rest),
      [
        { ...shape, addition: false, seats: 2, personaSeats: 2, created: 2 },
        { ...shape, addition: true, seats: 1, personaSeats: 1, created: 1 },
      ],
    );
  }).pipe(Effect.scoped),
);

it.effect(
  "a custom seat runs on the Captain's model in Full access with no saved agent behind it",
  () =>
    Effect.gen(function* () {
      const { context, commands, captain } = yield* fixture;
      const codex = provider("codex", "codex", [
        { slug: "gpt-5.6-sol", options: ["high"] },
        { slug: "gpt-5.6-terra", options: ["high"] },
      ]);
      const layer = crewLaunchLayer.pipe(
        Layer.provideMerge(dependencies(commands, [codex])),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(personaLibraryLayer("j5-crew-custom-", launchablePersonas)),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const { instance } = yield* launcher.launch({
          providerSessionId: "session",
          requestKey: "launch-custom",
          pick: "person",
          captain,
          displayName: "Notes Crew",
          seats: [
            {
              workspace: { type: "shared" as const },
              name: "critic",
              agentId: "critic",
              reason: "Reviews",
            },
            {
              workspace: { type: "shared" as const },
              name: "scribe",
              agentId: null,
              reason: "Keeps notes",
              instructions: "Write the running notes.",
            },
          ],
          brief: "Review the login fix.",
        });
        assert.deepStrictEqual(
          instance.members.map((member) => [member.seatName, member.agentId]),
          [
            ["critic", "critic"],
            ["scribe", null],
          ],
        );
        const captured = yield* Ref.get(commands);
        const created = captured.find(
          (command) => command.type === "thread.create" && command.title === "scribe",
        );
        assert.equal(created?.type, "thread.create");
        if (created?.type === "thread.create") {
          // No definition to run as: the Captain's own route, Full access, and no persona assignment.
          assert.isUndefined(created.agentPersonaAssignment);
          assert.deepStrictEqual(created.modelSelection, captain.thread.modelSelection);
          assert.equal(created.runtimeMode, "full-access");
        }
        assert.isFalse(captured.some((command) => command.type === "message.dispatch"));
        const brief = (yield* savedBriefs).find((row) =>
          row.first_turn_text.includes("your_seat: scribe"),
        )!.first_turn_text;
        assert.include(brief, "<seat_instructions>\nWrite the running notes.");
        assert.notInclude(brief, "<seat_obligation>");
        assert.include(brief, "persona=custom");
        const [stored] = yield* (yield* SqlClient.SqlClient)<{
          readonly agent_display_name: string | null;
        }>`SELECT agent_display_name FROM j5_crew_seat_context WHERE first_turn_text LIKE '%your_seat: scribe%'`;
        assert.equal(stored?.agent_display_name, "custom");

        // A persona Captain runs under its persona's policy (workspace write, auto-accept-edits here)
        // and has the person supervising it. On a card the person approves, its custom seat still
        // defaults to Full access.
        const personaCaptain = {
          ...captain,
          thread: {
            ...captain.thread,
            runtimeMode: "approval-required",
            agentPersonaAssignment: {
              personaId: "builder",
              definitionVersion: 1,
              authorityPolicy: "workspace-write",
              resolvedRoute: "primary",
              resolvedDriver: "codex",
              resolvedModelSelection: captain.thread.modelSelection,
            },
          } as typeof captain.thread,
        };
        yield* launcher.launch({
          providerSessionId: "session",
          requestKey: "launch-custom-2",
          captain: personaCaptain,
          pick: "person",
          displayName: "Notes Crew 2",
          seats: [
            {
              workspace: { type: "shared" as const },
              name: "scribe",
              agentId: null,
              reason: "Keeps notes",
              instructions: "Notes.",
            },
          ],
          brief: "Review the login fix.",
        });
        const underPersona = (yield* Ref.get(commands)).findLast(
          (command) => command.type === "thread.create" && command.title === "scribe",
        );
        assert.equal(underPersona?.type, "thread.create");
        if (underPersona?.type === "thread.create") {
          assert.equal(underPersona.runtimeMode, "full-access");
          assert.isUndefined(underPersona.agentPersonaAssignment);
        }

        // Approved automatically, the same seat gets no more than its Captain runs with: the
        // Captain's effective access when it names none, and a refusal when it names more.
        const scribe = {
          workspace: { type: "shared" as const },
          name: "scribe",
          agentId: null,
          reason: "Keeps notes",
          instructions: "Notes.",
        };
        const [automatic] = yield* launcher.resolveSeats(personaCaptain, [scribe], "agent");
        assert.equal(automatic?.runtimeMode, "auto-accept-edits");
        assert.isNull(automatic?.assignment ?? null);
        const above = yield* launcher
          .resolveSeats(personaCaptain, [{ ...scribe, runtimeMode: "full-access" }], "agent")
          .pipe(Effect.flip);
        assert.include(
          above.message,
          "Custom seat scribe would run with Full access, which is broader than the Repository write its caller runs with.",
        );
        // A read-only Captain cannot have a custom seat at all, since every one can write.
        const readOnlyCaptain = {
          ...personaCaptain,
          thread: {
            ...personaCaptain.thread,
            agentPersonaAssignment: {
              ...personaCaptain.thread.agentPersonaAssignment!,
              personaId: "scout",
              authorityPolicy: "read-only",
            },
          } as typeof captain.thread,
        };
        const readOnly = yield* launcher
          .resolveSeats(readOnlyCaptain, [scribe], "agent")
          .pipe(Effect.flip);
        assert.include(readOnly.message, "broader than the Read only its caller runs with");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "a seat whose provider is signed out is refused at spawn, before anything is created",
  () =>
    Effect.gen(function* () {
      const { context, commands, captain } = yield* fixture;
      const signedOut = {
        ...provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]),
        auth: { status: "unauthenticated" as const },
      };
      const layer = crewLaunchLayer.pipe(
        Layer.provideMerge(dependencies(commands, [signedOut])),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(personaLibraryLayer("j5-crew-launch-", launchablePersonas)),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const refused = yield* launcher
          .launch({
            providerSessionId: "session",
            requestKey: "signed-out-1",
            pick: "person",
            captain,
            displayName: "Signed Out",
            seats: [
              {
                workspace: { type: "shared" as const },
                name: "builder",
                agentId: "builder",
                reason: "Implements",
              },
            ],
            brief: "Ship it.",
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "CrewLaunchSeatUnavailableError");
        assert.include(refused.message, "signed out");
        assert.lengthOf(yield* Ref.get(commands), 0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("custom seats refuse unavailable providers before recording or spawning", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const available = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]);
    for (const providers of [
      [],
      [{ ...available, auth: { status: "unauthenticated" as const } }],
      [{ ...available, enabled: false }],
      [{ ...available, models: [] }],
    ]) {
      const testLayer = crewLaunchLayer.pipe(
        Layer.provideMerge(dependencies(commands, providers)),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(personaLibraryLayer("j5-custom-unavailable-", launchablePersonas)),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const error = yield* launcher
          .launch({
            providerSessionId: "session",
            requestKey: "unavailable-custom",
            pick: "person",
            captain,
            displayName: "Notes",
            seats: [
              {
                workspace: { type: "shared" as const },
                name: "scribe",
                agentId: null,
                reason: "Notes",
                instructions: "Take notes.",
              },
            ],
            brief: "Review.",
          })
          .pipe(Effect.flip);
        assert.equal(error._tag, "CrewLaunchSeatUnavailableError");
        assert.lengthOf(yield* Ref.get(commands), 0);
        assert.lengthOf(yield* (yield* AgentCrewInstanceService).listLive(), 0);
      }).pipe(Effect.provide(testLayer));
    }
  }).pipe(Effect.scoped),
);

it.effect(
  "previews actual routes and pins custom defaults; approved launches keep that exact runtime",
  () =>
    Effect.gen(function* () {
      const { context, commands, captain } = yield* fixture;
      const codex = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high", "low"] }]);
      const withDefaults: ServerProvider = {
        ...codex,
        displayName: "Codex",
        models: codex.models.map((model) => ({
          ...model,
          capabilities: {
            optionDescriptors: [
              {
                id: "reasoningEffort",
                label: "Reasoning",
                type: "select",
                currentValue: "high",
                options: [
                  { id: "high", label: "High" },
                  { id: "low", label: "Low" },
                ],
              },
            ],
          },
        })),
      };
      const providers = [withDefaults];
      const layer = crewLaunchLayer.pipe(
        Layer.provideMerge(
          dependencies(commands, providers, new Set(), new Set(), new Set(), true),
        ),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(personaLibraryLayer("j5-preview-runtime-", launchablePersonas)),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const seats = [
          {
            workspace: { type: "shared" as const },
            name: "scribe",
            agentId: null,
            reason: "Notes",
            instructions: "Take notes",
          },
        ];
        const resolvedSeats = yield* launcher.resolveSeats(captain, seats, "person");
        assert.deepStrictEqual(resolvedSeats[0]?.runtime, {
          seat: "scribe",
          provider: "OpenAI",
          harness: "Codex",
          model: "gpt-5.6-sol",
          reasoning: "High",
          access: "Full access",
          modelSelection: {
            ...captain.thread.modelSelection,
            options: [{ id: "reasoningEffort", value: "high" }],
          },
          runtimeMode: "full-access",
          workspace: { type: "shared" },
        });
        assert.deepStrictEqual(resolvedSeats[0]?.modelSelection.options, [
          { id: "reasoningEffort", value: "high" },
        ]);
        const input = {
          providerSessionId: "session",
          requestKey: "runtime-pinned",
          pick: "person" as const,
          captain,
          displayName: "Notes",
          seats,
          resolvedSeats,
          brief: "Review",
        };
        // A changed provider default after validation cannot alter the approved launch.
        providers[0] = {
          ...withDefaults,
          models: withDefaults.models.map((model) => ({
            ...model,
            capabilities: {
              optionDescriptors: [
                {
                  id: "reasoningEffort",
                  label: "Reasoning",
                  type: "select",
                  currentValue: "low",
                  options: [
                    { id: "high", label: "High" },
                    { id: "low", label: "Low" },
                  ],
                },
              ],
            },
          })),
        };
        yield* launcher.launch(input);
        const create = (yield* Ref.get(commands)).find(
          (command) => command.type === "thread.create",
        );
        assert.equal(create?.type, "thread.create");
        if (create?.type === "thread.create")
          assert.deepStrictEqual(create.modelSelection, resolvedSeats[0]?.modelSelection);
        const saved = yield* launcher.resolveSeats(
          captain,
          [
            {
              workspace: { type: "shared" as const },
              name: "builder",
              agentId: "builder",
              reason: "Build",
            },
          ],
          "person",
        );
        assert.equal(saved[0]?.assignment?.resolvedDriver, "codex");
        assert.equal(saved[0]?.runtime.harness, "Codex");
        assert.equal(saved[0]?.runtime.access, "Repository write");
        const accessOnly = (yield* launcher.resolveSeats(
          captain,
          [
            {
              workspace: { type: "shared" as const },
              name: "builder",
              agentId: "builder",
              reason: "Build",
              runtimeMode: "full-access",
            },
          ],
          "person",
        ))[0]!;
        assert.deepStrictEqual(accessOnly.modelSelection, saved[0]?.modelSelection);
        assert.equal(accessOnly.assignment?.resolvedRoute, saved[0]?.assignment?.resolvedRoute);
        assert.equal(accessOnly.runtime.access, "Full access");
        const accessPolicy = yield* resolveAgentPersonaRuntime(
          {
            agentPersonaAssignment: accessOnly.assignment!,
            runtimeMode: accessOnly.runtimeMode,
          },
          yield* makeAgentPersonaLibrary,
        );
        assert.equal(accessPolicy.runtimeMode, "full-access");
        assert.notProperty(accessPolicy, "sandboxPolicy");

        assert.equal(
          saved[0]?.modelSelection.model,
          saved[0]?.assignment?.resolvedModelSelection.model,
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.each([
  ["codex", "Codex", undefined, "OpenAI", "Codex"],
  ["claudeAgent", "Claude", undefined, "Anthropic", "Claude Code"],
  ["claudeAgent", "Claude Code", undefined, "Anthropic", "Claude Code"],
  ["codex", "Work account", undefined, "OpenAI (Work account)", "Codex"],
  ["codex", "Codex", "Other vendor", "Other vendor", "Codex"],
  ["opencode", "Team account", "OpenAI", "OpenAI (Team account)", "OpenCode"],
])(
  "runtime provider label for %s / %s respects the model vendor and configured instance",
  (driver, displayName, subProvider, expectedProvider, expectedHarness) => {
    const configured = provider("instance", driver!, [{ slug: "model", options: ["high"] }]);
    const runtime = describeCrewSeatRuntime(
      "seat",
      { instanceId: configured.instanceId, model: "model" },
      {
        ...configured,
        displayName: displayName!,
        models: configured.models.map((model) => ({
          ...model,
          ...(subProvider === undefined ? {} : { subProvider }),
        })),
      },
      "full-access",
      null,
    );
    assert.equal(runtime.provider, expectedProvider);
    assert.equal(runtime.harness, expectedHarness);
  },
);

it.effect(
  "custom runtime overrides select the advertised harness, model, reasoning, and access without fallback",
  () =>
    Effect.gen(function* () {
      const { context, commands, captain } = yield* fixture;
      const providers = [
        provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]),
        provider("claude-work", "claudeAgent", [
          { slug: "claude-sonnet", options: ["high", "low"] },
        ]),
        provider("acp", "acpRegistry", [{ slug: "model", options: [] }]),
        provider("cursor", "cursor", [{ slug: "composer", options: [] }]),
      ];
      const layer = crewLaunchLayer.pipe(
        Layer.provide(
          adapterRegistry({
            "claude-work": ClaudeProviderCapabilitiesV2,
            cursor: CursorProviderCapabilitiesV2,
          }),
        ),
        Layer.provideMerge(
          dependencies(commands, providers, new Set(), new Set(), new Set(), true),
        ),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(personaLibraryLayer("j5-custom-runtime-", launchablePersonas)),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const custom = {
          workspace: { type: "shared" as const },
          name: "reviewer",
          agentId: null,
          reason: "Review",
          instructions: "Read changes",
          modelSelection: {
            instanceId: ProviderInstanceId.make("claude-work"),
            model: "claude-sonnet",
            options: [{ id: "effort", value: "low" }],
          },
          runtimeMode: "approval-required" as const,
        };
        const resolvedSeats = yield* launcher.resolveSeats(captain, [custom], "person");
        const resolved = resolvedSeats[0]!;
        assert.deepStrictEqual(resolved.modelSelection, custom.modelSelection);
        assert.equal(resolved.runtimeMode, "approval-required");
        assert.equal(resolved.runtime.harness, "Claude Code");
        assert.equal(resolved.runtime.reasoning, "low");
        assert.equal(resolved.runtime.access, "Supervised");
        assert.deepStrictEqual(resolved.runtime.modelSelection, custom.modelSelection);
        assert.equal(resolved.runtime.runtimeMode, custom.runtimeMode);
        assert.isTrue(resolved.runtime.asksForApprovals);
        // Cursor has no approvals, so its Supervised seat never stops for the person.
        const [cursorSeat] = yield* launcher.resolveSeats(
          captain,
          [
            {
              ...custom,
              name: "cursor-reviewer",
              modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer" },
            },
          ],
          "person",
        );
        assert.isFalse(cursorSeat!.runtime.asksForApprovals);
        const { instance } = yield* launcher.launch({
          providerSessionId: "session",
          requestKey: "custom-override",
          pick: "person",
          captain,
          displayName: "Review",
          seats: [custom],
          resolvedSeats,
          brief: "Review",
        });
        const created = (yield* Ref.get(commands)).find(
          (command) => command.type === "thread.create",
        );
        assert.equal(created?.type, "thread.create");
        if (created?.type === "thread.create") {
          assert.deepStrictEqual(created.modelSelection, custom.modelSelection);
          assert.equal(created.runtimeMode, custom.runtimeMode);
          assert.isUndefined(created.agentPersonaAssignment);
        }
        const additional = { ...custom, name: "scribe", runtimeMode: "full-access" as const };
        const addedResolved = yield* launcher.resolveSeats(captain, [additional], "person");
        yield* launcher.addSeats({
          providerSessionId: "session",
          requestKey: "custom-override-add",
          pick: "person",
          captain,
          instance,
          seats: [additional],
          resolvedSeats: addedResolved,
        });
        const added = (yield* Ref.get(commands)).findLast(
          (command) => command.type === "thread.create",
        );
        if (added?.type === "thread.create") {
          assert.deepStrictEqual(added.modelSelection, additional.modelSelection);
          assert.equal(added.runtimeMode, "full-access");
        }
        for (const modelSelection of [
          { ...custom.modelSelection, instanceId: ProviderInstanceId.make("missing") },
          { ...custom.modelSelection, model: "missing" },
          { ...custom.modelSelection, options: [{ id: "effort", value: "unsupported" }] },
          { ...custom.modelSelection, options: [{ id: "effort", value: true }] },
          { ...custom.modelSelection, options: [{ id: "unknown", value: "high" }] },
          {
            ...custom.modelSelection,
            options: [
              { id: "effort", value: "low" },
              { id: "effort", value: "high" },
            ],
          },
        ]) {
          const invalid = yield* launcher
            .resolveSeats(captain, [{ ...custom, modelSelection }], "person")
            .pipe(Effect.flip);
          assert.equal(invalid._tag, "CrewLaunchSeatUnavailableError");
        }
        const invalidAccess = yield* launcher
          .resolveSeats(
            captain,
            [
              {
                ...custom,
                modelSelection: { instanceId: ProviderInstanceId.make("acp"), model: "model" },
                runtimeMode: "auto-accept-edits",
              },
            ],
            "person",
          )
          .pipe(Effect.flip);
        assert.equal(invalidAccess._tag, "CrewLaunchSeatUnavailableError");
        assert.include(invalidAccess.message, "Choose Supervised or Full access");
        // Neither configured provider advertises Critic's saved model: the human override
        // still launches, preserving its snapshot and behavior on the selected harness.
        const personaSeat = {
          ...custom,
          name: "saved-reviewer",
          agentId: "critic",
          runtimeMode: "full-access" as const,
        };
        const personaOverride = yield* launcher.resolveSeats(captain, [personaSeat], "person");
        const saved = personaOverride[0]!;
        assert.equal(saved.assignment?.resolvedRoute, "override");
        assert.deepStrictEqual(saved.modelSelection, custom.modelSelection);
        assert.equal(saved.runtime.access, "Full access");
        assert.isTrue(saved.runtime.asksForApprovals);
        const library = yield* makeAgentPersonaLibrary;
        const policy = yield* resolveAgentPersonaRuntime(
          { agentPersonaAssignment: saved.assignment!, runtimeMode: saved.runtimeMode },
          library,
        );
        assert.equal(policy.runtimeMode, "full-access");
        assert.notProperty(policy, "sandboxPolicy");
        assert.notProperty(policy, "approvalPolicy");
        assert.notInclude(policy.agentPersonaInstructions!, "Never commit or push.");
        const original = yield* library.readSnapshot(saved.assignment!);
        assert.include(policy.agentPersonaInstructions!, original.instructions);
        yield* launcher.addSeats({
          providerSessionId: "session",
          requestKey: "saved-override-add",
          pick: "person",
          captain,
          instance,
          seats: [personaSeat],
          resolvedSeats: personaOverride,
        });
        const savedCommand = (yield* Ref.get(commands)).findLast(
          (command) => command.type === "thread.create",
        );
        assert.equal(savedCommand?.type, "thread.create");
        if (savedCommand?.type === "thread.create") {
          assert.deepStrictEqual(savedCommand.modelSelection, personaSeat.modelSelection);
          assert.equal(savedCommand.runtimeMode, "full-access");
          assert.deepStrictEqual(savedCommand.agentPersonaAssignment, saved.assignment);
          yield* guardAgentPersonaThreadCreate(savedCommand, library, () =>
            Effect.succeed("claudeAgent"),
          );
        }
        for (const selection of [
          { ...custom.modelSelection, model: "missing" },
          { ...custom.modelSelection, options: [{ id: "effort", value: "unsupported" }] },
        ]) {
          const invalid = yield* launcher
            .resolveSeats(captain, [{ ...personaSeat, modelSelection: selection }], "person")
            .pipe(Effect.flip);
          assert.equal(invalid._tag, "CrewLaunchSeatUnavailableError");
        }
        const modelOnly = (yield* launcher.resolveSeats(
          captain,
          [{ ...personaSeat, runtimeMode: undefined }],
          "person",
        ))[0]!;
        const defaultPolicy = yield* resolveAgentPersonaRuntime(
          { agentPersonaAssignment: modelOnly.assignment!, runtimeMode: modelOnly.runtimeMode },
          library,
        );
        assert.equal(modelOnly.runtime.access, "Read only");
        assert.equal(
          "sandboxPolicy" in defaultPolicy ? defaultPolicy.sandboxPolicy?.type : undefined,
          "readOnly",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it("runtime previews show advertised variant and boolean thinking choices", () => {
  const configured = provider("instance", "opencode", [{ slug: "model", options: [] }]);
  const selected = { instanceId: configured.instanceId, model: "model" };
  const variantProvider: ServerProvider = {
    ...configured,
    models: configured.models.map((model) => ({
      ...model,
      capabilities: {
        optionDescriptors: [
          {
            id: "variant",
            label: "Reasoning",
            type: "select",
            options: [{ id: "deep", label: "Deep reasoning" }],
          },
        ],
      },
    })),
  };
  assert.equal(
    describeCrewSeatRuntime(
      "seat",
      { ...selected, options: [{ id: "variant", value: "deep" }] },
      variantProvider,
      "auto",
      null,
    ).reasoning,
    "Deep reasoning",
  );
  const thinkingProvider: ServerProvider = {
    ...configured,
    models: configured.models.map((model) => ({
      ...model,
      capabilities: {
        optionDescriptors: [
          { id: "thinking", label: "Thinking", type: "boolean", currentValue: false },
        ],
      },
    })),
  };
  assert.equal(
    describeCrewSeatRuntime(
      "seat",
      { ...selected, options: [{ id: "thinking", value: true }] },
      thinkingProvider,
      "auto",
      null,
    ).reasoning,
    "On",
  );
  assert.equal(
    describeCrewSeatRuntime("seat", selected, thinkingProvider, "auto", null).reasoning,
    "Off",
  );
});

it.effect(
  "an unset custom seat resolves to Full access whatever the Captain runs; a persona seat keeps its policy and an explicit mode wins",
  () =>
    Effect.gen(function* () {
      const { context, commands, captain } = yield* fixture;
      const layer = crewLaunchLayer.pipe(
        Layer.provideMerge(
          dependencies(commands, [
            provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]),
            provider("acp", "acpRegistry", [{ slug: "model", options: [] }]),
          ]),
        ),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(personaLibraryLayer("j5-custom-access-", launchablePersonas)),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const custom = {
          workspace: { type: "shared" as const },
          name: "reviewer",
          agentId: null,
          reason: "Review",
          instructions: "Review",
        };
        const acp = {
          ...custom,
          name: "acp-reviewer",
          modelSelection: { instanceId: ProviderInstanceId.make("acp"), model: "model" },
        };
        for (const runtimeMode of ["approval-required", "auto", "auto-accept-edits"] as const) {
          // An ACP seat launches: the Full access default is a mode the harness enforces, unlike an
          // inherited Auto or Accept edits, which it refuses.
          const resolved = yield* launcher.resolveSeats(
            { ...captain, thread: { ...captain.thread, runtimeMode } },
            [
              custom,
              acp,
              {
                workspace: { type: "shared" as const },
                name: "builder",
                agentId: "builder",
                reason: "Build",
              },
            ],
            "person",
          );
          assert.deepStrictEqual(
            resolved.map((seat) => [seat.seat.name, seat.runtimeMode, seat.runtime.access]),
            [
              ["reviewer", "full-access", "Full access"],
              ["acp-reviewer", "full-access", "Full access"],
              ["builder", "auto-accept-edits", "Repository write"],
            ],
          );
        }
        const explicit = yield* launcher.resolveSeats(
          captain,
          [
            { ...custom, runtimeMode: "approval-required" },
            { ...acp, runtimeMode: "approval-required" },
          ],
          "person",
        );
        assert.deepStrictEqual(
          explicit.map((seat) => seat.runtimeMode),
          ["approval-required", "approval-required"],
        );
        // An explicit mode the ACP harness cannot enforce is still refused.
        for (const runtimeMode of ["auto", "auto-accept-edits"] as const) {
          const failure = yield* launcher
            .resolveSeats(captain, [{ ...acp, runtimeMode }], "person")
            .pipe(Effect.flip);
          assert.equal(failure._tag, "CrewLaunchSeatUnavailableError");
          assert.include(failure.message, "cannot enforce the selected access mode");
        }
        // Approved automatically under an Auto Captain, the seat inherits Auto, which the harness
        // refuses; Full access would be above the Captain, so the refusal names Supervised.
        const automatic = yield* launcher
          .resolveSeats(
            { ...captain, thread: { ...captain.thread, runtimeMode: "auto" } },
            [acp],
            "agent",
          )
          .pipe(Effect.flip);
        assert.include(automatic.message, "Set runtime_mode to approval-required (Supervised).");
        assert.notInclude(automatic.message, "Choose Supervised or Full access");
        const [supervised] = yield* launcher.resolveSeats(
          { ...captain, thread: { ...captain.thread, runtimeMode: "auto" } },
          [{ ...acp, runtimeMode: "approval-required" }],
          "agent",
        );
        assert.equal(supervised!.runtimeMode, "approval-required");
        assert.lengthOf(yield* Ref.get(commands), 0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("a full-access persona seat runs full access unless the seat overrides it", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(
        dependencies(commands, [
          provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]),
        ]),
      ),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-full-access-seat-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const library = yield* makeAgentPersonaLibrary;
      const route = {
        driver: ProviderDriverKind.make("codex"),
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
      };
      yield* library.importFiles({
        files: [
          {
            name: "operator.yaml",
            content: toYaml({
              ...BUILT_IN_AGENT_PERSONAS.scout,
              id: "operator",
              displayName: "Operator",
              authority: { defaultPolicy: "full-access", allowedPolicies: ["full-access"] },
              modelRoute: [{ ...route }, { ...route }],
            }),
          },
        ],
        replaceExisting: false,
      });
      const seat = {
        name: "operator",
        agentId: "operator",
        reason: "Operate",
        workspace: { type: "shared" as const },
      };
      const [unset] = yield* launcher.resolveSeats(captain, [seat], "person");
      assert.deepStrictEqual(
        [unset!.runtimeMode, unset!.runtime.access],
        ["full-access", "Full access"],
      );
      assert.equal(unset!.assignment?.authorityPolicy, "full-access");
      const unsetPolicy = yield* resolveAgentPersonaRuntime(
        { agentPersonaAssignment: unset!.assignment!, runtimeMode: unset!.runtimeMode },
        library,
      );
      assert.equal(unsetPolicy.runtimeMode, "full-access");
      assert.notProperty(unsetPolicy, "sandboxPolicy");
      assert.notProperty(unsetPolicy, "approvalPolicy");
      // An explicit seat mode still wins over the persona's policy.
      const [overridden] = yield* launcher.resolveSeats(
        captain,
        [{ ...seat, runtimeMode: "approval-required" }],
        "person",
      );
      assert.deepStrictEqual(
        [overridden!.runtimeMode, overridden!.runtime.access],
        ["approval-required", "Supervised"],
      );
      // The override, not the persona's unrestricted policy, reaches the provider runtime.
      const overriddenPolicy = yield* resolveAgentPersonaRuntime(
        {
          agentPersonaAssignment: overridden!.assignment!,
          runtimeMode: overridden!.runtimeMode,
        },
        library,
      );
      assert.equal(overriddenPolicy.runtimeMode, "approval-required");
      assert.notProperty(overriddenPolicy, "sandboxPolicy");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a persona seat's edited instructions replace the persona's own at launch", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(
        dependencies(commands, [
          provider("codex", "codex", [{ slug: "gpt-5.6-terra", options: ["high"] }]),
        ]),
      ),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-edited-persona-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const library = yield* makeAgentPersonaLibrary;
      const seat = {
        name: "scout",
        agentId: "scout",
        reason: "Look around",
        workspace: { type: "shared" as const },
      };
      const instructionsOf = (resolved: (typeof plain)[number]) =>
        resolveAgentPersonaRuntime(
          { agentPersonaAssignment: resolved.assignment!, runtimeMode: resolved.runtimeMode },
          library,
        ).pipe(Effect.map(({ agentPersonaInstructions }) => agentPersonaInstructions!));
      const plain = yield* launcher.resolveSeats(captain, [seat], "person");
      const edited = yield* launcher.resolveSeats(
        captain,
        [{ ...seat, personaInstructions: "Only read the README." }],
        "person",
      );
      const original = BUILT_IN_AGENT_PERSONAS.scout.instructions;
      assert.include(yield* instructionsOf(plain[0]!), original);
      const replaced = yield* instructionsOf(edited[0]!);
      assert.include(replaced, "Only read the README.");
      assert.notInclude(replaced, original);
      assert.equal(edited[0]!.assignment!.personaId, plain[0]!.assignment!.personaId);
      assert.equal(edited[0]!.assignment!.instructionsEdited, true);
      assert.notProperty(plain[0]!.assignment!, "instructionsEdited");
      assert.notEqual(
        edited[0]!.assignment!.definitionDigest,
        plain[0]!.assignment!.definitionDigest,
      );
      // A seat with no edit resolves exactly as it always did, so its approval token is unchanged.
      assert.deepStrictEqual(yield* launcher.resolveSeats(captain, [seat], "person"), plain);
      const proposal = {
        id: "proposal:edit",
        brief: "Look around.",
        displayName: "Edit",
      } as unknown as Parameters<typeof crewApprovalToken>[0];
      assert.notEqual(
        crewApprovalToken(proposal, captain, plain),
        crewApprovalToken(proposal, captain, edited),
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "a reviewer seat avoids its Crew's authors' models unless the person chose its model",
  () =>
    Effect.gen(function* () {
      const { context, commands, captain } = yield* fixture;
      const models = ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-5.6-luna"];
      const entry = (model: string) => ({
        instanceId: ProviderInstanceId.make("codex"),
        model,
        options: [{ id: "reasoningEffort", value: "high" }],
      });
      const reviewer: AgentPersonaDefinition = {
        ...BUILT_IN_AGENT_PERSONAS.scout,
        id: "reviewer",
        independentReviewer: true,
        modelRoute: [entry("gpt-5.6-terra"), entry("gpt-5.6-sol"), entry("gpt-5.6-luna")],
      };
      const layer = crewLaunchLayer.pipe(
        Layer.provideMerge(
          dependencies(commands, [
            provider(
              "codex",
              "codex",
              models.map((slug) => ({ slug, options: ["high"] })),
            ),
          ]),
        ),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(
          personaLibraryLayer("j5-crew-reviewer-", [...launchablePersonas, reviewer]),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const shared = { type: "shared" as const };
        const builder = {
          name: "builder",
          agentId: null,
          reason: "Implements",
          instructions: "Build it.",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-terra" },
          workspace: shared,
        };
        // A custom seat with no model of its own runs on the Captain's, gpt-5.6-sol.
        const helper = { ...builder, name: "helper", modelSelection: undefined };
        const review = {
          name: "review",
          agentId: "reviewer",
          reason: "Reviews",
          workspace: shared,
        };
        const modelOf = (seats: ReadonlyArray<{ readonly modelSelection: { model: string } }>) =>
          seats.at(-1)!.modelSelection.model;

        // The reviewer resolves after the seats it reviews, though it is listed first.
        const roster = yield* launcher.resolveSeats(captain, [review, builder, helper], "agent");
        assert.deepStrictEqual(
          roster.map(({ seat }) => seat.name),
          ["review", "builder", "helper"],
        );
        assert.equal(roster[0]!.modelSelection.model, "gpt-5.6-luna");
        assert.deepStrictEqual(roster[0]!.assignment!.reviewIndependence, {
          outcome: "different-model",
          authorModels: ["gpt-5.6-terra", "gpt-5.6-sol"],
          authorThreadIds: [],
          partlyUnknown: false,
          modelChosenBy: "server",
        });

        const narrowed = yield* launcher.resolveSeats(
          captain,
          [builder, helper, { ...review, reviews: ["builder"] }],
          "person",
        );
        assert.equal(modelOf(narrowed), "gpt-5.6-sol");
        // A name the person renamed away on the card is dropped; with none left, the default.
        const renamed = yield* launcher.resolveSeats(
          captain,
          [builder, helper, { ...review, reviews: ["gone"] }],
          "person",
        );
        assert.equal(modelOf(renamed), "gpt-5.6-luna");

        // A model the person set on the card is used as is, and noted.
        const edited = yield* launcher.resolveSeats(
          captain,
          [
            builder,
            {
              ...review,
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-5.6-terra",
                options: [{ id: "reasoningEffort", value: "high" }],
              },
            },
          ],
          "person",
        );
        assert.equal(modelOf(edited), "gpt-5.6-terra");
        assert.equal(edited[1]!.assignment!.reviewIndependence?.outcome, "same-model-as-author");
        assert.equal(edited[1]!.assignment!.reviewIndependence?.modelChosenBy, "person");
        assert.include(
          withReviewIndependenceNote("Review it.", edited[1]!.assignment),
          "(gpt-5.6-terra), because it was set on the roster card.",
        );

        // An addition reviews the Crew's members, read from their threads.
        const member = ThreadId.make("thread:builder");
        const added = yield* launcher.resolveSeats(captain, [review], "agent", {
          id: "crew:review",
          members: [
            {
              seatName: "builder",
              agentId: null,
              participantId: participantIdForThread(member),
              threadId: member,
              reason: "Implements",
            } as unknown as AgentCrewInstance["members"][number],
          ],
        });
        assert.equal(modelOf(added), "gpt-5.6-terra");
        assert.deepStrictEqual(added[0]!.assignment!.reviewIndependence?.authorThreadIds, [member]);

        yield* launcher.launch({
          providerSessionId: "session",
          requestKey: "reviewer-launch",
          captain,
          pick: "agent",
          displayName: "Review Pair",
          seats: [builder, review],
          brief: "Ship the login fix.",
        });
        const briefs = yield* savedBriefs;
        assert.include(
          briefs.at(-1)!.first_turn_text,
          "Ship the login fix.\n\nReview independence: you run on gpt-5.6-sol; the authors ran on gpt-5.6-terra.",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("refuses persona seats whose effective ACP access the harness cannot enforce", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(
        dependencies(commands, [provider("acp", "acpRegistry", [{ slug: "model", options: [] }])]),
      ),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-persona-acp-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const seat = {
        workspace: { type: "shared" as const },
        name: "builder",
        agentId: "builder",
        reason: "Build",
        modelSelection: { instanceId: ProviderInstanceId.make("acp"), model: "model" },
      };
      // A workspace-write persona with no override: the harness cannot enforce its default.
      const inherited = yield* launcher.resolveSeats(captain, [seat], "person").pipe(Effect.flip);
      assert.equal(inherited._tag, "CrewLaunchSeatUnavailableError");
      assert.include(inherited.message, "cannot enforce the persona's default access");
      // An explicit auto mode is refused on the persona branch as it is for custom seats.
      for (const runtimeMode of ["auto", "auto-accept-edits"] as const) {
        const overridden = yield* launcher
          .resolveSeats(captain, [{ ...seat, runtimeMode }], "person")
          .pipe(Effect.flip);
        assert.equal(overridden._tag, "CrewLaunchSeatUnavailableError");
        assert.include(overridden.message, "cannot enforce the selected access mode");
      }
      // Modes the harness enforces itself pass, and the approval-bound preview records them.
      const allowed = yield* launcher.resolveSeats(
        captain,
        [{ ...seat, runtimeMode: "approval-required" }],
        "person",
      );
      assert.equal(allowed[0]?.runtimeMode, "approval-required");
      assert.lengthOf(yield* Ref.get(commands), 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("refuses Cursor seats in Auto-accept edits, where Cursor refuses J5's tools", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(
        dependencies(commands, [
          provider("cursor", "cursor", [{ slug: "composer", options: [] }]),
          provider("claude", "claudeAgent", [{ slug: "claude-haiku", options: ["low"] }]),
        ]),
      ),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-cursor-modes-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const cursor = {
        workspace: { type: "shared" as const },
        name: "cursor-reviewer",
        agentId: null,
        reason: "Review",
        instructions: "Review",
        modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer" },
      };
      const persona = {
        workspace: { type: "shared" as const },
        name: "builder",
        agentId: "builder",
        reason: "Build",
        modelSelection: cursor.modelSelection,
      };
      for (const seat of [cursor, persona]) {
        const failure = yield* launcher
          .resolveSeats(captain, [{ ...seat, runtimeMode: "auto-accept-edits" }], "person")
          .pipe(Effect.flip);
        assert.equal(failure._tag, "CrewLaunchSeatUnavailableError");
        assert.include(failure.message, "Cursor can't use J5's tools in Auto-accept edits");
      }
      // Approved automatically, or added by the Captain, an unset seat inherits the Captain's mode.
      const inherited = yield* launcher
        .resolveSeats(
          { ...captain, thread: { ...captain.thread, runtimeMode: "auto-accept-edits" } },
          [cursor],
          "agent",
        )
        .pipe(Effect.flip);
      assert.include(inherited.message, "Cursor can't use J5's tools in Auto-accept edits");
      assert.include(
        inherited.message,
        "Set runtime_mode to approval-required; on Cursor it runs like Auto.",
      );
      const allowed = yield* launcher.resolveSeats(
        captain,
        [
          ...(["approval-required", "auto", "full-access"] as const).map((runtimeMode) => ({
            ...cursor,
            name: `cursor-${runtimeMode}`,
            runtimeMode,
          })),
          {
            ...cursor,
            name: "claude-reviewer",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claude"),
              model: "claude-haiku",
              options: [{ id: "effort", value: "low" }],
            },
            runtimeMode: "auto-accept-edits" as const,
          },
        ],
        "person",
      );
      assert.deepStrictEqual(
        allowed.map((seat) => [seat.seat.name, seat.runtimeMode]),
        [
          ["cursor-approval-required", "approval-required"],
          ["cursor-auto", "auto"],
          ["cursor-full-access", "full-access"],
          ["claude-reviewer", "auto-accept-edits"],
        ],
      );
      assert.lengthOf(yield* Ref.get(commands), 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("pins non-reasoning provider defaults for persona seats without overrides", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const codex = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]);
    const configured = (fastMode: boolean): ServerProvider => ({
      ...codex,
      models: codex.models.map((model) => ({
        ...model,
        capabilities: {
          optionDescriptors: [
            ...model.capabilities!.optionDescriptors!,
            {
              id: "fastMode",
              label: "Fast",
              type: "boolean",
              currentValue: fastMode,
            },
          ],
        },
      })),
    });
    const providers = [configured(true)];
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(dependencies(commands, providers)),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-persona-defaults-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const seats = [
        {
          workspace: { type: "shared" as const },
          name: "builder",
          agentId: "builder",
          reason: "Build",
        },
      ];
      const before = (yield* launcher.resolveSeats(captain, seats, "person"))[0]!;
      assert.deepStrictEqual(
        before.modelSelection.options?.find((option) => option.id === "fastMode"),
        { id: "fastMode", value: true },
      );
      assert.deepStrictEqual(before.assignment?.resolvedModelSelection, before.modelSelection);
      providers[0] = configured(false);
      const after = (yield* launcher.resolveSeats(captain, seats, "person"))[0]!;
      assert.equal(before.runtime.reasoning, after.runtime.reasoning);
      assert.deepStrictEqual(
        after.modelSelection.options?.find((option) => option.id === "fastMode"),
        { id: "fastMode", value: false },
      );
      assert.notDeepEqual(before, after);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

const unitFixture = Effect.gen(function* () {
  const { context, commands, captain } = yield* fixture;
  const codex = provider("codex", "codex", [
    { slug: "gpt-5.6-sol", options: ["high"] },
    { slug: "gpt-5.6-terra", options: ["high"] },
  ]);
  const entered = yield* Queue.unbounded<string>();
  const archivedSeats = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const factsRead = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
  const holdArchive = yield* Ref.make<Effect.Effect<void>>(Effect.void);
  const holdDispatch = yield* Ref.make<
    (command: OrchestrationV2ServerCommand) => Effect.Effect<void, OrchestratorDispatchError>
  >(() => Effect.void);
  const real = Context.get(context, AgentCrewInstanceService);
  const crews = Layer.succeed(AgentCrewInstanceService, {
    ...real,
    serialize: (id, effect) =>
      Queue.offer(entered, id).pipe(Effect.andThen(real.serialize(id, effect))),
  });
  const created = (threadId: ThreadId) =>
    Ref.get(commands).pipe(
      Effect.map((items) =>
        items.some((command) => command.type === "thread.create" && command.threadId === threadId),
      ),
    );
  const archiveAgent = Layer.mock(ArchiveAgentService)({
    runsDelegatedTasks: () => Effect.succeed(false),
    readFacts: (target) =>
      Effect.gen(function* () {
        yield* Ref.update(factsRead, (items) => [...items, target.threadId]);
        if (!(yield* created(target.threadId))) return null;
        const archived = (yield* Ref.get(archivedSeats)).includes(target.threadId);
        return {
          facts: { openExchanges: [], runningTurn: null },
          threadArchived: archived,
          retired: archived,
        };
      }),
    archive: (input) =>
      Effect.gen(function* () {
        yield* Effect.flatten(Ref.get(holdArchive));
        yield* Ref.update(archivedSeats, (items) => [...items, input.target.threadId]);
        return "archived" as const;
      }),
  });
  const layer = Layer.mergeAll(
    crewLaunchLayer,
    archiveCrewLayer.pipe(
      Layer.provide(archiveAgent),
      Layer.provide(playbookStoreTestLayer),
      Layer.provide(
        Layer.mock(CrewWorktrees)({
          cleanup: () => Effect.succeed([]),
          liveSessions: () => Effect.succeed([]),
          closeSessions: () => Effect.void,
        }),
      ),
      Layer.provide(
        Layer.mock(ServerSecretStore)({
          getOrCreateRandom: () => Effect.succeed(new Uint8Array(32).fill(7)),
        }),
      ),
    ),
  ).pipe(
    Layer.provideMerge(crews),
    Layer.provideMerge(
      dependencies(commands, [codex], new Set(), new Set(), new Set(), true, new Set(), (command) =>
        Ref.get(holdDispatch).pipe(Effect.flatMap((hold) => hold(command))),
      ),
    ),
    Layer.provideMerge(Layer.succeedContext(context)),
    Layer.provideMerge(personaLibraryLayer("j5-crew-unit-", launchablePersonas)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const archiveInput = (crewInstanceId: string) => ({
    providerSessionId: "session",
    callerParticipantId: null,
    projectId: null,
    crewInstanceId,
    clientRequestKey: "archive-1",
    confirmationSatisfied: true,
    archivedAt: "2026-09-09T17:00:00.000Z",
    commandIds: (seat: string) => ({
      interruptCommandId: CommandId.make(`interrupt:${seat}`),
      archiveCommandId: CommandId.make(`archive:${seat}`),
    }),
  });
  const seatThread = (requestKey: string, seat: string) =>
    spawnThreadId({
      providerSessionId: "session",
      requestKey: crewSeatRequestKey(requestKey, seat),
    });
  const launchPair = Effect.gen(function* () {
    const launcher = yield* CrewLaunchService;
    const { instance } = yield* launcher.launch({
      providerSessionId: "session",
      requestKey: "unit-1",
      pick: "person",
      captain,
      displayName: "Review Pair",
      seats: [
        {
          workspace: { type: "shared" as const },
          name: "builder",
          agentId: "builder",
          reason: "Implements",
        },
      ],
      brief: "Ship the login fix.",
    });
    return instance;
  });
  const addSentry = (instance: AgentCrewInstance) =>
    Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const { instance: grown } = yield* launcher.addSeats({
        providerSessionId: "session",
        requestKey: "add-sentry",
        pick: "person",
        captain,
        instance,
        seats: [
          {
            workspace: { type: "shared" as const },
            name: "sentry",
            agentId: "sentry",
            reason: "Security pass",
          },
        ],
      });
      return grown;
    });
  return {
    layer,
    commands,
    entered,
    archivedSeats,
    factsRead,
    holdArchive,
    holdDispatch,
    archiveInput,
    seatThread,
    launchPair,
    addSentry,
    captain,
  };
});

it.effect(
  "a roster whose middle seat fails to create launches the others, drops its row, and reports every seat",
  () =>
    Effect.gen(function* () {
      const unit = yield* unitFixture;
      yield* Effect.gen(function* () {
        const crews = yield* AgentCrewInstanceService;
        const launcher = yield* CrewLaunchService;
        const critic = unit.seatThread("trio", "critic");
        yield* Ref.set(unit.holdDispatch, (command) =>
          command.type === "thread.create" && command.threadId === critic
            ? Effect.fail(
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                }),
              )
            : Effect.void,
        );
        const launched = yield* launcher.launch({
          providerSessionId: "session",
          requestKey: "trio",
          pick: "person",
          captain: unit.captain,
          displayName: "Trio",
          seats: [
            {
              workspace: { type: "shared" as const },
              name: "builder",
              agentId: "builder",
              reason: "Implements",
            },
            {
              workspace: { type: "shared" as const },
              name: "critic",
              agentId: "critic",
              reason: "Reviews",
            },
            {
              workspace: { type: "shared" as const },
              name: "sentry",
              agentId: "sentry",
              reason: "Security pass",
            },
          ],
          brief: "Ship the login fix.",
        });
        // The seat after the failure was still attempted.
        assert.deepStrictEqual(
          launched.seats.map((outcome) => [outcome.seatName, outcome.kind]),
          [
            ["builder", "created"],
            ["critic", "not_created"],
            ["sentry", "created"],
          ],
        );
        assert.deepStrictEqual(
          launched.instance.members.map((member) => member.seatName),
          ["builder", "sentry"],
        );
        assert.deepStrictEqual(
          (yield* crews.read(launched.instance.id))!.members.map((member) => member.seatName),
          ["builder", "sentry"],
        );
        assert.isFalse(
          (yield* Ref.get(unit.commands)).some((command) => command.type === "message.dispatch"),
        );
        assert.isTrue(launched.instance.members.every((member) => member.notStarted));
      }).pipe(Effect.provide(unit.layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "an addition approved while the unit archive runs is refused before any seat of it exists",
  () =>
    Effect.gen(function* () {
      const unit = yield* unitFixture;
      yield* Effect.gen(function* () {
        const archive = yield* ArchiveCrewService;
        const crews = yield* AgentCrewInstanceService;
        const instance = yield* unit.launchPair;
        yield* Queue.clear(unit.entered);

        // The archive has read the roster and is retiring its first member when the addition,
        // already past the gate's checks, asks to reserve its seat. This proves the outcome, not
        // the lock: without it the addition may still happen to reserve after the stamp. The
        // mid-spawn test below is the one that fails without the lock.
        const archiving = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(
          unit.holdArchive,
          Deferred.succeed(archiving, undefined).pipe(Effect.andThen(Deferred.await(release))),
        );
        const archiveFiber = yield* archive
          .archive(unit.archiveInput(instance.id))
          .pipe(Effect.forkChild);
        yield* Deferred.await(archiving);
        const addFiber = yield* unit.addSentry(instance).pipe(Effect.flip, Effect.forkChild);
        assert.deepStrictEqual(
          [yield* Queue.take(unit.entered), yield* Queue.take(unit.entered)],
          [instance.id, instance.id],
        );
        yield* Deferred.succeed(release, undefined);

        const archived = yield* Fiber.join(archiveFiber);
        assert.equal(archived.status, "archived");
        assert.deepStrictEqual(
          archived.members.map((member) => member.seatName),
          ["builder"],
        );
        const refused = yield* Fiber.join(addFiber);
        assert.equal(refused._tag, "CrewLaunchOperationError");
        assert.include(refused.message, "is retired");

        const sentry = unit.seatThread("add-sentry", "sentry");
        const commands = yield* Ref.get(unit.commands);
        assert.isFalse(
          commands.some((command) => "threadId" in command && command.threadId === sentry),
        );
        const after = (yield* crews.read(instance.id))!;
        assert.isNotNull(after.archivedAt);
        assert.deepStrictEqual(
          after.members.map((member) => member.seatName),
          ["builder"],
        );
      }).pipe(Effect.provide(unit.layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "a unit archive that arrives while an addition spawns reads the roster after the seat exists and retires it",
  () =>
    Effect.gen(function* () {
      const unit = yield* unitFixture;
      yield* Effect.gen(function* () {
        const archive = yield* ArchiveCrewService;
        const crews = yield* AgentCrewInstanceService;
        const instance = yield* unit.launchPair;
        yield* Queue.clear(unit.entered);
        const sentry = unit.seatThread("add-sentry", "sentry");

        // The addition has reserved its row and its seat thread is being created.
        const spawning = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        yield* Ref.set(unit.holdDispatch, (command) =>
          command.type === "thread.create" && command.threadId === sentry
            ? Deferred.succeed(spawning, undefined).pipe(Effect.andThen(Deferred.await(release)))
            : Effect.void,
        );
        const addFiber = yield* unit.addSentry(instance).pipe(Effect.forkChild);
        yield* Deferred.await(spawning);
        const reserved = (yield* crews.read(instance.id))!;
        assert.deepStrictEqual(
          reserved.members.map((member) => member.seatName),
          ["builder", "sentry"],
        );

        const archiveFiber = yield* archive
          .archive(unit.archiveInput(instance.id))
          .pipe(Effect.forkChild);
        assert.deepStrictEqual(
          [yield* Queue.take(unit.entered), yield* Queue.take(unit.entered)],
          [instance.id, instance.id],
        );
        // Waiting on the addition, the archive has not read a single seat.
        assert.lengthOf(yield* Ref.get(unit.factsRead), 0);
        yield* Deferred.succeed(release, undefined);

        const grown = yield* Fiber.join(addFiber);
        assert.deepStrictEqual(
          grown.members.map((member) => member.seatName),
          ["builder", "sentry"],
        );
        const archived = yield* Fiber.join(archiveFiber);
        assert.equal(archived.status, "archived");
        assert.deepStrictEqual(
          archived.members.map((member) => [member.seatName, member.result]),
          [
            ["builder", "archived"],
            ["sentry", "archived"],
          ],
        );
        assert.include(yield* Ref.get(unit.archivedSeats), sentry);
        assert.isNotNull((yield* crews.read(instance.id))!.archivedAt);
      }).pipe(Effect.provide(unit.layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "an addition whose seat was never created drops its row, and a unit archive still finishes over a row a restart left",
  () =>
    Effect.gen(function* () {
      const unit = yield* unitFixture;
      yield* Effect.gen(function* () {
        const archive = yield* ArchiveCrewService;
        const crews = yield* AgentCrewInstanceService;
        const instance = yield* unit.launchPair;
        const sentry = unit.seatThread("add-sentry", "sentry");
        yield* Ref.set(unit.holdDispatch, (command) =>
          command.type === "thread.create" && command.threadId === sentry
            ? Effect.fail(
                new OrchestratorDispatchError({
                  commandId: command.commandId,
                  commandType: command.type,
                }),
              )
            : Effect.void,
        );
        // Launch once: the failed create is reported, not raised, and its row is dropped.
        const launcher = yield* CrewLaunchService;
        const added = yield* launcher.addSeats({
          providerSessionId: "session",
          requestKey: "add-sentry",
          pick: "person",
          captain: unit.captain,
          instance,
          seats: [
            {
              workspace: { type: "shared" as const },
              name: "sentry",
              agentId: "sentry",
              reason: "Security pass",
            },
          ],
        });
        assert.deepStrictEqual(
          added.seats.map((outcome) => [outcome.seatName, outcome.kind]),
          [["sentry", "not_created"]],
        );
        assert.deepStrictEqual(
          (yield* crews.read(instance.id))!.members.map((member) => member.seatName),
          ["builder"],
        );

        // A server that stopped between reserving the seat and dropping it leaves the row with no
        // thread behind it; the unit archive still finishes and says the seat never ran.
        yield* crews.addMembers(instance.id, [
          {
            seatName: "sentry",
            agentId: "sentry",
            participantId: participantIdForThread(sentry),
            threadId: sentry,
            reason: "Security pass",
          },
        ]);
        const archived = yield* archive.archive(unit.archiveInput(instance.id));
        assert.equal(archived.status, "archived");
        assert.deepStrictEqual(
          archived.members.map((member) => [member.seatName, member.result]),
          [
            ["builder", "archived"],
            ["sentry", "never_created"],
          ],
        );
        assert.notInclude(yield* Ref.get(unit.archivedSeats), sentry);
        const retired = (yield* crews.read(instance.id))!;
        assert.isNotNull(retired.archivedAt);
        // The reserved row stays on the retired roster; the result says it never ran.
        assert.deepStrictEqual(
          retired.members.map((member) => member.seatName),
          ["builder", "sentry"],
        );
      }).pipe(Effect.provide(unit.layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "an addition whose approval cannot be recorded releases its reservation and spawns nothing",
  () =>
    Effect.gen(function* () {
      const unit = yield* unitFixture;
      yield* Effect.gen(function* () {
        const crews = yield* AgentCrewInstanceService;
        const launcher = yield* CrewLaunchService;
        const instance = yield* unit.launchPair;
        const sentry = unit.seatThread("add-sentry", "sentry");
        const created = yield* Ref.make<ReadonlyArray<string>>([]);
        yield* Ref.set(unit.holdDispatch, (command) =>
          command.type === "thread.create"
            ? Ref.update(created, (ids) => [...ids, command.threadId])
            : Effect.void,
        );
        const failed = yield* launcher
          .addSeats({
            providerSessionId: "session",
            requestKey: "add-sentry",
            pick: "person",
            captain: unit.captain,
            instance,
            seats: [
              {
                workspace: { type: "shared" as const },
                name: "sentry",
                agentId: "sentry",
                reason: "Security pass",
              },
            ],
            onReserved: () =>
              Effect.fail(
                new CrewLaunchOperationError({
                  phase: "approving proposal",
                  seatName: null,
                  createdSeats: [],
                  cause: new Error("disk full"),
                }),
              ),
          })
          .pipe(Effect.flip);
        assert.equal(failed._tag, "CrewLaunchOperationError");
        assert.notInclude(yield* Ref.get(created), sentry);
        assert.deepStrictEqual(
          (yield* crews.read(instance.id))!.members.map((member) => member.seatName),
          ["builder"],
        );
      }).pipe(Effect.provide(unit.layer));
    }).pipe(Effect.scoped),
);

it.effect("ignores a legacy fixed plan when launching and adding seats", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const codex = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]);
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(dependencies(commands, [codex])),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-crew-steps-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const crews = yield* AgentCrewInstanceService;
      const custom = (name: string, steps?: ReadonlyArray<string>) => ({
        workspace: { type: "shared" as const },
        name,
        agentId: null,
        reason: `Seat ${name}`,
        instructions: `Do the ${name} work.`,
        ...(steps === undefined ? {} : { steps }),
      });
      const { instance } = yield* launcher.launch({
        providerSessionId: "session",
        requestKey: "playbook-crew",
        pick: "person",
        captain,
        displayName: "Release Crew",
        seats: [custom("planner", ["plan"]), custom("helper")],
        brief: "Ship it.",
      });
      assert.isNull(instance.playbook);
      // Step ownership lives on the run now; a seat's legacy steps are never recorded.
      assert.deepStrictEqual(
        instance.members.map(({ seatName, playbookStepIds }) => [seatName, playbookStepIds]),
        [
          ["planner", undefined],
          ["helper", undefined],
        ],
      );
      const briefs = (yield* savedBriefs).map((row) => row.first_turn_text);
      assert.isFalse(
        (yield* Ref.get(commands)).some((command) => command.type === "message.dispatch"),
      );
      assert.notInclude(briefs[0], "<seat_playbook>");
      assert.notInclude(briefs[1], "<seat_playbook>");

      const added = yield* launcher.addSeats({
        providerSessionId: "session",
        requestKey: "rival",
        pick: "person",
        captain,
        instance,
        seats: [custom("rival", ["plan"])],
      });
      assert.equal(added.instance.members.length, 3);
      assert.deepStrictEqual(
        (yield* crews.read(instance.id))?.members.map(({ seatName, playbookStepIds }) => [
          seatName,
          playbookStepIds,
        ]),
        [
          ["planner", undefined],
          ["helper", undefined],
          ["rival", undefined],
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a relaunch after a failed link records no legacy seat steps", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const codex = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]);
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(dependencies(commands, [codex])),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-crew-relaunch-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const crews = yield* AgentCrewInstanceService;
      const input = {
        providerSessionId: "session",
        requestKey: "relaunch",
        pick: "person" as const,
        captain,
        displayName: "Release Crew",
        brief: "Ship it.",
      };
      const seat = (steps?: ReadonlyArray<string>) => ({
        workspace: { type: "shared" as const },
        name: "planner",
        agentId: null,
        reason: "Plans",
        instructions: "Plan it.",
        ...(steps === undefined ? {} : { steps }),
      });
      const failed = yield* launcher
        .launch({
          ...input,
          seats: [seat(["plan"])],
          onRecorded: () =>
            Effect.fail(
              new CrewLaunchOperationError({
                phase: "linking the proposal",
                seatName: null,
                createdSeats: [],
                cause: "disk I/O error",
              }),
            ),
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "CrewLaunchOperationError");
      const { instance } = yield* launcher.launch({ ...input, seats: [seat()] });
      assert.deepStrictEqual(
        (yield* crews.read(instance.id))?.members.map(({ seatName, playbookStepIds }) => [
          seatName,
          playbookStepIds,
        ]),
        [["planner", undefined]],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("launches each seat in the workspace it names, and refuses one git can't give", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const launches = yield* Ref.make<ReadonlyArray<ThreadLaunchInput>>([]);
    const codex = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]);
    const layerFor = (checkout: FakeCheckout) =>
      crewLaunchLayer.pipe(
        Layer.provideMerge(
          dependencies(
            commands,
            [codex],
            new Set(),
            new Set(),
            new Set(),
            false,
            new Set(),
            () => Effect.void,
            { checkout, launches },
          ),
        ),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(personaLibraryLayer("j5-crew-launch-", launchablePersonas)),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
    const seat = (name: string, workspace: SpawnWorkspaceChoice) => ({
      name,
      agentId: null,
      reason: "Works",
      instructions: `Be the ${name}`,
      workspace,
    });
    const seats = [
      seat("builder", { type: "worktree", baseRef: "j5/main" }),
      seat("reviewer", { type: "existing_worktree", worktreePath: "/repo-worktrees/feature/" }),
      seat("scribe", { type: "shared" }),
    ];

    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      // Outside a git repository only the shared seat could resolve, so nothing is created.
      const refused = yield* launcher
        .launch({
          providerSessionId: "session",
          requestKey: "no-repo",
          pick: "person",
          captain,
          displayName: "Trio",
          seats,
          brief: "Ship it.",
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchSeatUnavailableError");
      assert.include(refused.message, "not a git repository");
      assert.lengthOf(yield* Ref.get(commands), 0);
      assert.deepStrictEqual(yield* launcher.workspaceOptions(captain), {
        currentBranch: null,
        cwd: null,
        worktrees: [],
      });
    }).pipe(Effect.provide(layerFor({ isRepo: false, refName: null })));

    const repo: FakeCheckout = {
      isRepo: true,
      refName: "j5/main",
      localBranchNames: ["release"],
      worktrees: [{ path: "/repo-worktrees/feature", branch: "fix/login" }],
    };
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      // A path git doesn't list as a worktree is refused, naming the ones it does.
      const unknown = yield* launcher
        .resolveSeats(
          captain,
          [seat("reviewer", { type: "existing_worktree", worktreePath: "/elsewhere" })],
          "person",
        )
        .pipe(Effect.flip);
      assert.include(unknown.message, "isn't one of this project's worktrees");
      assert.include(unknown.message, "/repo-worktrees/feature");
      assert.deepStrictEqual(yield* launcher.workspaceOptions(captain), {
        currentBranch: "j5/main",
        // The branch picker searches where the Captain works; no list travels with the preview.
        cwd: "/repo",
        worktrees: [{ path: "/repo-worktrees/feature", branch: "fix/login" }],
      });

      const resolved = yield* launcher.resolveSeats(captain, seats, "person");
      assert.deepStrictEqual(
        resolved.map((entry) => entry.runtime.workspace),
        [
          {
            type: "worktree",
            baseRef: "j5/main",
            baseCommit: fakeSha(repo, "j5/main"),
            startFromOrigin: false,
          },
          {
            type: "existing_worktree",
            worktreePath: "/repo-worktrees/feature",
            branch: "fix/login",
          },
          { type: "shared" },
        ],
      );
      yield* launcher.launch({
        providerSessionId: "session",
        requestKey: "trio",
        pick: "person",
        captain,
        displayName: "Trio",
        seats,
        resolvedSeats: resolved,
        brief: "Ship it.",
      });
      const threadOf = (name: string) =>
        spawnThreadId({
          providerSessionId: "session",
          requestKey: crewSeatRequestKey("trio", name),
        });
      const captured = yield* Ref.get(commands);
      const createOf = (name: string) =>
        captured.find(
          (command) => command.type === "thread.create" && command.threadId === threadOf(name),
        );
      const builder = createOf("builder");
      const reviewer = createOf("reviewer");
      const scribe = createOf("scribe");
      if (builder?.type === "thread.create") {
        assert.isNull(builder.worktreePath);
        assert.include(builder.commandId, "spawn-create-worktree");
      }
      // The existing worktree binds at creation, on the branch git has there.
      if (reviewer?.type === "thread.create") {
        assert.equal(reviewer.worktreePath, "/repo-worktrees/feature");
        assert.equal(reviewer.branch, "fix/login");
        assert.include(reviewer.commandId, "spawn-create-existing");
      }
      if (scribe?.type === "thread.create") {
        assert.equal(scribe.worktreePath, captain.thread.worktreePath);
        assert.equal(scribe.branch, captain.thread.branch);
      }
      assert.isFalse(captured.some((command) => command.type === "message.dispatch"));
      assert.deepStrictEqual(yield* Ref.get(launches), []);
      const sql = yield* SqlClient.SqlClient;
      const contexts = yield* sql<{ readonly workspace: string }>`
        SELECT workspace FROM j5_crew_seat_context WHERE thread_id = ${threadOf("builder")}
      `;
      assert.include(contexts[0]!.workspace, '"baseRef":"j5/main"');
      assert.include(contexts[0]!.workspace, `"baseCommit":"${fakeSha(repo, "j5/main")}"`);
    }).pipe(Effect.provide(layerFor(repo)));
  }),
);

it.effect("binds an existing worktree's live branch, so a stale preview can't approve", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const codex = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]);
    const live = yield* Ref.make<FakeCheckout>({
      isRepo: true,
      refName: "j5/main",
      worktrees: [{ path: "/repo-worktrees/builder", branch: "fix/login" }],
    });
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(
        dependencies(
          commands,
          [codex],
          new Set(),
          new Set(),
          new Set(),
          false,
          new Set(),
          () => Effect.void,
          { checkout: { isRepo: false, refName: null }, liveCheckout: live },
        ),
      ),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-crew-launch-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const reviewer = (worktreePath: string) => ({
      name: "reviewer",
      agentId: null,
      reason: "Reviews",
      instructions: "Review it",
      workspace: { type: "existing_worktree" as const, worktreePath },
    });
    const proposal = {
      id: "proposal:fresh",
      brief: "Review it.",
      displayName: "Review",
    } as unknown as Parameters<typeof crewApprovalToken>[0];
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      // The preview binds the builder's worktree on fix/login and reads the card's lists.
      const shown = yield* launcher.resolveSeats(
        captain,
        [reviewer("/repo-worktrees/builder")],
        "person",
      );
      yield* launcher.workspaceOptions(captain);
      assert.equal(
        shown[0]?.workspace.type === "existing_worktree" && shown[0].workspace.branch,
        "fix/login",
      );
      // From its own shell, the builder switches branch and adds a worktree, within upstream's
      // ref cache and refresh-coalescing window, which never hear about either.
      yield* Ref.set(live, {
        isRepo: true,
        refName: "j5/main",
        worktrees: [
          { path: "/repo-worktrees/builder", branch: "fix/signup" },
          { path: "/repo-worktrees/scout", branch: "spike" },
        ],
      });
      // The card's lists may still be the cached ones; nothing is bound from them.
      assert.deepStrictEqual((yield* launcher.workspaceOptions(captain)).worktrees, [
        { path: "/repo-worktrees/builder", branch: "fix/login" },
      ]);
      // Approval reads the worktree's branch live from the checkout, past the cached snapshot.
      const approving = yield* launcher.resolveSeats(
        captain,
        [reviewer("/repo-worktrees/builder")],
        "person",
      );
      assert.deepStrictEqual(approving[0]?.runtime.workspace, {
        type: "existing_worktree",
        worktreePath: "/repo-worktrees/builder",
        branch: "fix/signup",
      });
      // Membership comes from the cached snapshot, so a worktree added inside its window is
      // refused once; retrying after it refreshes finds it.
      const tooNew = yield* launcher
        .resolveSeats(captain, [reviewer("/repo-worktrees/scout")], "person")
        .pipe(Effect.flip);
      assert.include(tooNew.message, "isn't one of this project's worktrees");
      // The token the stale preview showed no longer matches, so the gate asks for a fresh one.
      assert.notEqual(
        crewApprovalToken(proposal, captain, shown),
        crewApprovalToken(proposal, captain, approving),
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("pins a new worktree's base commit, and a moved or renamed branch can't change it", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const codex = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]);
    const release = "1".repeat(40);
    const live = yield* Ref.make<FakeCheckout>({
      isRepo: true,
      refName: "j5/main",
      commits: { release },
    });
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(
        dependencies(
          commands,
          [codex],
          new Set(),
          new Set(),
          new Set(),
          false,
          new Set(),
          () => Effect.void,
          { checkout: { isRepo: false, refName: null }, liveCheckout: live },
        ),
      ),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-crew-launch-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const builder = (workspace: SpawnWorkspaceChoice) => ({
      name: "builder",
      agentId: null,
      reason: "Builds",
      instructions: "Build it",
      workspace,
    });
    const baseOf = (seats: ReadonlyArray<{ readonly workspace: ResolvedSpawnWorkspace }>) =>
      seats[0]?.workspace.type === "worktree" ? seats[0].workspace.baseCommit : undefined;
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const [pinned] = yield* launcher.pinWorkspaces(captain, [
        builder({ type: "worktree", baseRef: "release" }),
      ]);
      assert.deepStrictEqual(pinned, { type: "worktree", baseRef: "release", baseCommit: release });

      // The branch moves, then is renamed away: the saved commit still resolves and is what shows.
      yield* Ref.set(live, {
        isRepo: true,
        refName: "j5/main",
        commits: { release: "2".repeat(40) },
      });
      assert.equal(
        baseOf(yield* launcher.resolveSeats(captain, [builder(pinned!)], "person")),
        release,
      );
      yield* Ref.set(live, { isRepo: true, refName: "j5/main", missingRefs: ["release"] });
      assert.equal(
        baseOf(yield* launcher.resolveSeats(captain, [builder(pinned!)], "person")),
        release,
      );

      // A seat saved before pins existed has none, so the ref is read now and shown for approval.
      const legacy = yield* launcher
        .resolveSeats(captain, [builder({ type: "worktree", baseRef: "release" })], "person")
        .pipe(Effect.flip);
      assert.include(legacy.message, "Base ref 'release' doesn't resolve to a commit");
      assert.include(legacy.message, "builder");
      yield* Ref.set(live, {
        isRepo: true,
        refName: "j5/main",
        commits: { release: "3".repeat(40) },
      });
      assert.equal(
        baseOf(
          yield* launcher.resolveSeats(
            captain,
            [builder({ type: "worktree", baseRef: "release" })],
            "person",
          ),
        ),
        "3".repeat(40),
      );

      // A submitted ref that resolves to nothing is refused naming the seat, so nothing is stored.
      yield* Ref.set(live, { isRepo: true, refName: "j5/main", missingRefs: ["j5/2969a292"] });
      const stale = yield* launcher
        .pinWorkspaces(captain, [builder({ type: "worktree", baseRef: "j5/2969a292" })])
        .pipe(Effect.flip);
      assert.equal(
        stale.detail,
        `Seat "builder": Base ref 'j5/2969a292' doesn't resolve to a commit in this repository.`,
      );

      // A saved commit that is truly gone fails naming the revision, with no fallback to the ref.
      yield* Ref.set(live, { isRepo: true, refName: "j5/main", missingRefs: [release] });
      const gone = yield* launcher
        .resolveSeats(captain, [builder(pinned!)], "person")
        .pipe(Effect.flip);
      assert.include(
        gone.message,
        `Base commit ${release.slice(0, 8)} (from 'release') is no longer in this repository.`,
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "start_from_origin pins origin's tip when the base is chosen, and never advances it",
  () =>
    Effect.gen(function* () {
      const { context, commands, captain } = yield* fixture;
      const codex = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]);
      const fetches = yield* Ref.make<ReadonlyArray<string>>([]);
      const live = yield* Ref.make<FakeCheckout>({
        isRepo: true,
        refName: "j5/main",
        commits: { main: "a".repeat(40) },
        origin: { main: "b".repeat(40) },
      });
      const layer = crewLaunchLayer.pipe(
        Layer.provideMerge(
          dependencies(
            commands,
            [codex],
            new Set(),
            new Set(),
            new Set(),
            false,
            new Set(),
            () => Effect.void,
            { checkout: { isRepo: false, refName: null }, liveCheckout: live, fetches },
          ),
        ),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(personaLibraryLayer("j5-crew-launch-", launchablePersonas)),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const seat = (startFromOrigin: boolean) => ({
        name: "builder",
        agentId: null,
        reason: "Builds",
        instructions: "Build it",
        workspace: { type: "worktree" as const, baseRef: "main", startFromOrigin },
      });
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        // Locally the branch is a, origin's is b; from origin the pin is b, fetched first.
        const [local] = yield* launcher.pinWorkspaces(captain, [seat(false)]);
        assert.equal(local?.type === "worktree" && local.baseCommit, "a".repeat(40));
        assert.deepStrictEqual(yield* Ref.get(fetches), []);
        const [fromOrigin] = yield* launcher.pinWorkspaces(captain, [seat(true)]);
        assert.equal(fromOrigin?.type === "worktree" && fromOrigin.baseCommit, "b".repeat(40));
        assert.deepStrictEqual(yield* Ref.get(fetches), ["main"]);
        // Origin moves on; the saved commit is used without another fetch.
        yield* Ref.update(live, (checkout) => ({ ...checkout, origin: { main: "c".repeat(40) } }));
        const resolved = yield* launcher.resolveSeats(
          captain,
          [{ ...seat(true), workspace: fromOrigin as never }],
          "person",
        );
        assert.equal(
          resolved[0]?.workspace.type === "worktree" && resolved[0].workspace.baseCommit,
          "b".repeat(40),
        );
        assert.deepStrictEqual(yield* Ref.get(fetches), ["main"]);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "an unreachable origin refuses only the seat that started from it, naming that seat",
  () =>
    Effect.gen(function* () {
      const { context, commands, captain } = yield* fixture;
      const codex = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]);
      const layer = crewLaunchLayer.pipe(
        Layer.provideMerge(
          dependencies(
            commands,
            [codex],
            new Set(),
            new Set(),
            new Set(),
            false,
            new Set(),
            () => Effect.void,
            {
              checkout: {
                isRepo: true,
                refName: "j5/main",
                commits: { main: "a".repeat(40) },
                origin: { main: "b".repeat(40) },
                unreachableOriginBranches: ["main"],
              },
            },
          ),
        ),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(personaLibraryLayer("j5-crew-launch-", launchablePersonas)),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const seat = (name: string, startFromOrigin: boolean) => ({
        name,
        agentId: null,
        reason: "Builds",
        instructions: "Build it",
        workspace: { type: "worktree" as const, baseRef: "main", startFromOrigin },
      });
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        // The other seats of the roster resolve; the seat from origin is refused by name.
        const pinned = yield* launcher
          .pinWorkspaces(captain, [seat("local", false), seat("fresh", true)])
          .pipe(Effect.flip);
        assert.include(pinned.detail, 'Seat "fresh":');
        assert.include(pinned.detail, "could not be fetched");
        assert.notInclude(pinned.detail, "can't be read");
        assert.include(pinned.nextStep, "local branch");
        const [local] = yield* launcher.pinWorkspaces(captain, [seat("local", false)]);
        assert.equal(local?.type === "worktree" && local.baseCommit, "a".repeat(40));
      }).pipe(Effect.provide(layer));
    }),
);

const captainProjectId = () => ProjectId.make("project:crew-launch");

const eligibilityFixture = (input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings?: Parameters<typeof crewMemberModelsLayer>[0]["settings"];
}) =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(
        dependencies(
          commands,
          input.providers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          crewMemberModelsLayer({
            providers: input.providers,
            ...(input.settings === undefined ? {} : { settings: input.settings }),
            projectTitle: "Billing Migration",
          }),
        ),
      ),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-crew-models-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return { layer, captain, commands };
  });

const sol = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" };
const terra = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-terra" };
const codexModels = (...slugs: ReadonlyArray<string>) =>
  provider(
    "codex",
    "codex",
    slugs.map((slug) => ({ slug, options: ["high"] })),
  );
const customSeat = (name: string, modelSelection?: typeof sol) => ({
  workspace: { type: "shared" as const },
  name,
  agentId: null,
  reason: "Works",
  instructions: "Do the work.",
  ...(modelSelection === undefined ? {} : { modelSelection }),
});

it.effect("every model is eligible for a custom seat until a list is saved", () =>
  Effect.gen(function* () {
    const { layer, captain } = yield* eligibilityFixture({
      providers: [codexModels("gpt-5.6-sol", "gpt-5.6-terra")],
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const resolved = yield* launcher.resolveSeats(
        captain,
        [customSeat("inherits"), customSeat("explicit", terra)],
        "person",
      );
      assert.deepStrictEqual(
        resolved.map((seat) => seat.modelSelection.model),
        ["gpt-5.6-sol", "gpt-5.6-terra"],
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a saved list holds a custom seat to its checked models and names what to use", () =>
  Effect.gen(function* () {
    const { layer, captain, commands } = yield* eligibilityFixture({
      providers: [codexModels("gpt-5.6-sol", "gpt-5.6-terra")],
      settings: { crewMemberModels: [sol] },
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const checked = yield* launcher.resolveSeats(
        captain,
        [customSeat("inherits"), customSeat("explicit", sol)],
        "person",
      );
      assert.lengthOf(checked, 2);
      const refused = yield* launcher
        .resolveSeats(captain, [customSeat("explicit", terra)], "person")
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      for (const part of [
        "gpt-5.6-terra",
        "Billing Migration",
        "Models for custom members in Agent Setup",
        "codex/gpt-5.6-sol",
      ])
        assert.include(refused.message, part);
      // The refusal covers a launch as it does a preview, and nothing is created.
      const launched = yield* launcher
        .launch({
          providerSessionId: "session",
          requestKey: "launch-ineligible",
          pick: "person",
          captain,
          displayName: "Crew",
          seats: [customSeat("explicit", terra)],
          brief: "Work.",
        })
        .pipe(Effect.flip);
      assert.equal(launched._tag, "CrewLaunchModelNotEligibleError");
      assert.lengthOf(yield* Ref.get(commands), 0);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a model new to the catalog after the list was saved starts unchecked", () =>
  Effect.gen(function* () {
    const { layer, captain } = yield* eligibilityFixture({
      providers: [codexModels("gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.7-new")],
      // Saved when the catalog held two models, and both were checked.
      settings: { crewMemberModels: [sol, terra] },
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      yield* launcher.resolveSeats(captain, [customSeat("known", terra)], "person");
      const refused = yield* launcher
        .resolveSeats(
          captain,
          [customSeat("fresh", { instanceId: sol.instanceId, model: "gpt-5.7-new" })],
          "person",
        )
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      assert.include(refused.message, "codex/gpt-5.6-sol, codex/gpt-5.6-terra.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a custom seat that inherits the Captain's model is held to the list", () =>
  Effect.gen(function* () {
    // The Captain runs on gpt-5.6-sol, which the list leaves out.
    const { layer, captain } = yield* eligibilityFixture({
      providers: [codexModels("gpt-5.6-sol", "gpt-5.6-terra")],
      settings: { crewMemberModels: [terra] },
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const refused = yield* launcher
        .resolveSeats(captain, [customSeat("inherits")], "person")
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      assert.include(refused.message, "Model gpt-5.6-sol on codex");
      assert.include(refused.message, "codex/gpt-5.6-terra");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a saved list with nothing checked makes no model eligible", () =>
  Effect.gen(function* () {
    const { layer, captain } = yield* eligibilityFixture({
      providers: [codexModels("gpt-5.6-sol", "gpt-5.6-terra")],
      settings: { crewMemberModels: [] },
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const refused = yield* launcher
        .resolveSeats(captain, [customSeat("inherits")], "person")
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      assert.include(refused.message, "nothing is checked");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a stale entry for a model the catalog no longer lists changes nothing", () =>
  Effect.gen(function* () {
    const { layer, captain } = yield* eligibilityFixture({
      providers: [codexModels("gpt-5.6-sol", "gpt-5.6-terra")],
      settings: {
        crewMemberModels: [{ instanceId: sol.instanceId, model: "retired-model" }, sol],
      },
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      yield* launcher.resolveSeats(captain, [customSeat("inherits")], "person");
      const refused = yield* launcher
        .resolveSeats(captain, [customSeat("other", terra)], "person")
        .pipe(Effect.flip);
      assert.include(refused.message, "Eligible models: codex/gpt-5.6-sol.");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a project's own list replaces the environment's", () =>
  Effect.gen(function* () {
    const { layer, captain } = yield* eligibilityFixture({
      providers: [codexModels("gpt-5.6-sol", "gpt-5.6-terra")],
      settings: {
        crewMemberModels: [sol],
        projectSettingsOverrides: { [captainProjectId()]: { crewMemberModels: [terra] } },
      },
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      yield* launcher.resolveSeats(captain, [customSeat("allowed", terra)], "person");
      const refused = yield* launcher
        .resolveSeats(captain, [customSeat("inherits")], "person")
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a project can override a saved list with every model", () =>
  Effect.gen(function* () {
    const { layer, captain } = yield* eligibilityFixture({
      providers: [codexModels("gpt-5.6-sol", "gpt-5.6-terra")],
      settings: {
        crewMemberModels: [],
        projectSettingsOverrides: { [captainProjectId()]: { crewMemberModels: null } },
      },
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      yield* launcher.resolveSeats(
        captain,
        [customSeat("inherits"), customSeat("other", terra)],
        "person",
      );
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a persona keeps its own model off the list, until its model is overridden", () =>
  Effect.gen(function* () {
    const { layer, captain } = yield* eligibilityFixture({
      providers: [codexModels("gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna")],
      settings: { crewMemberModels: [] },
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const persona = {
        workspace: { type: "shared" as const },
        name: "builder",
        agentId: "builder",
        reason: "Builds",
      };
      const [own] = yield* launcher.resolveSeats(captain, [persona], "person");
      const personaModel = {
        instanceId: own!.modelSelection.instanceId,
        model: own!.modelSelection.model,
      };
      // Editing a field on the roster card freezes the persona's model into the seat; it is the
      // same model and level, so the seat still keeps it.
      const [frozen] = yield* launcher.resolveSeats(
        captain,
        [{ ...persona, modelSelection: own!.modelSelection, runtimeMode: "approval-required" }],
        "person",
      );
      assert.equal(frozen!.modelSelection.model, personaModel.model);
      // Naming no reasoning value is not keeping the persona's: it runs at the model's default.
      const bare = yield* launcher
        .resolveSeats(captain, [{ ...persona, modelSelection: personaModel }], "person")
        .pipe(Effect.flip);
      assert.equal(bare._tag, "CrewLaunchModelNotEligibleError");
      // A different model on the card makes it a custom choice, held to the list.
      const other = ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"].find(
        (model) => model !== personaModel.model,
      )!;
      const refused = yield* launcher
        .resolveSeats(
          captain,
          [{ ...persona, modelSelection: { instanceId: personaModel.instanceId, model: other } }],
          "person",
        )
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      assert.include(refused.message, `Model ${other} on codex`);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "a persona seat frozen on its fallback route is unchanged while the primary is back",
  () =>
    Effect.gen(function* () {
      const claudeModels = provider("claudeAgent", "claudeAgent", [
        { slug: "claude-opus-5", options: ["high"] },
        { slug: "claude-sonnet-5", options: ["high"] },
      ]);
      const { layer, captain } = yield* eligibilityFixture({
        providers: [codexModels("gpt-5.6-sol"), claudeModels],
        settings: { crewMemberModels: [] },
      });
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const persona = {
          workspace: { type: "shared" as const },
          name: "builder",
          agentId: "builder",
          reason: "Builds",
          runtimeMode: "approval-required" as const,
        };
        const claude = (model: string) => ({
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model,
          options: [{ id: "effort", value: "high" }],
        });
        // The primary (Codex) resolves again, but the card froze the fallback (Claude) route.
        const [fallback] = yield* launcher.resolveSeats(
          captain,
          [{ ...persona, modelSelection: claude("claude-opus-5") }],
          "person",
        );
        assert.equal(fallback!.modelSelection.model, "claude-opus-5");
        const refused = yield* launcher
          .resolveSeats(
            captain,
            [{ ...persona, modelSelection: claude("claude-sonnet-5") }],
            "person",
          )
          .pipe(Effect.flip);
        assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("a persona seat on either route's level is unchanged; another level is checked", () =>
  Effect.gen(function* () {
    const { layer, captain } = yield* eligibilityFixture({
      providers: [
        codexModels("gpt-5.6-sol"),
        provider("claudeAgent", "claudeAgent", [
          { slug: "claude-opus-5", options: ["high", "low"] },
        ]),
      ],
      settings: { crewMemberReasoning: [] },
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const seat = (level: string) => ({
        workspace: { type: "shared" as const },
        name: "builder",
        agentId: "builder",
        reason: "Builds",
        runtimeMode: "approval-required" as const,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus-5",
          options: [{ id: "effort", value: level }],
        },
      });
      yield* launcher.resolveSeats(captain, [seat("high")], "person");
      const refused = yield* launcher
        .resolveSeats(captain, [seat("low")], "person")
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      assert.include(refused.message, "Reasoning level low");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "an automatic seat's persona skips unchecked entries and stays within the Captain's access; the person's card does not",
  () =>
    Effect.gen(function* () {
      const claude = provider("claudeAgent", "claudeAgent", [
        { slug: "claude-opus-5", options: ["high"] },
      ]);
      const providers = [codexModels("gpt-5.6-sol", "gpt-5.6-terra"), claude];
      const listed = yield* eligibilityFixture({
        providers,
        settings: {
          crewMemberModels: [
            { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-5" },
          ],
        },
      });
      const scout = {
        workspace: { type: "shared" as const },
        name: "scout",
        agentId: "scout",
        reason: "Finds evidence",
      };
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        // Scout's first entry (Codex) is unchecked: the Captain's pick falls to its checked one.
        const [agentPick] = yield* launcher.resolveSeats(listed.captain, [scout], "agent");
        assert.equal(agentPick!.modelSelection.model, "claude-opus-5");
        assert.deepStrictEqual(agentPick!.assignment?.pickSource, { kind: "agent" });
        const [personPick] = yield* launcher.resolveSeats(listed.captain, [scout], "person");
        assert.equal(personPick!.modelSelection.model, "gpt-5.6-terra");
        assert.deepStrictEqual(personPick!.assignment?.pickSource, { kind: "person" });
      }).pipe(Effect.provide(listed.layer));

      // With none of its entries checked, the seat is refused the way a card's unchecked model is.
      const bare = yield* eligibilityFixture({ providers, settings: { crewMemberModels: [] } });
      yield* Effect.gen(function* () {
        const refused = yield* (yield* CrewLaunchService)
          .resolveSeats(bare.captain, [scout], "agent")
          .pipe(Effect.flip);
        assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
        assert.include(refused.message, "is not checked in Models for custom members");
      }).pipe(Effect.provide(bare.layer));

      const open = yield* eligibilityFixture({ providers });
      const supervised = {
        ...open.captain,
        thread: { ...open.captain.thread, runtimeMode: "approval-required" as const },
      };
      const builder = {
        workspace: { type: "shared" as const },
        name: "builder",
        agentId: "builder",
        reason: "Builds",
      };
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        // A Supervised Captain cannot have a workspace-write persona seated without the card,
        // nor any persona the Captain set a broader access on.
        const refused = yield* launcher
          .resolveSeats(supervised, [builder], "agent")
          .pipe(Effect.flip);
        assert.include(
          refused.message,
          "it would run with Repository write, which is broader than the Supervised its caller runs with",
        );
        const raised = yield* launcher
          .resolveSeats(supervised, [{ ...scout, runtimeMode: "full-access" }], "agent")
          .pipe(Effect.flip);
        assert.include(raised.message, "it would run with Full access");
        const [readOnly] = yield* launcher.resolveSeats(supervised, [scout], "agent");
        assert.equal(readOnly!.runtimeMode, "approval-required");
        // The person approving the card gives the seat its saved access.
        const [approved] = yield* launcher.resolveSeats(supervised, [builder], "person");
        assert.equal(approved!.runtimeMode, "auto-accept-edits");
      }).pipe(Effect.provide(open.layer));
    }).pipe(Effect.scoped),
);

it.effect("an automatic roster reads the project's lists once, however many seats it has", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const reads = yield* Ref.make(0);
    const counted = Layer.mock(CrewMemberModels)({
      assertEligible: () => Effect.void,
      eligibility: () => Ref.update(reads, (count) => count + 1).pipe(Effect.as(() => true)),
    });
    const providers = [
      codexModels("gpt-5.6-sol", "gpt-5.6-terra"),
      provider("claudeAgent", "claudeAgent", [{ slug: "claude-opus-5", options: ["high"] }]),
    ];
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(
        dependencies(
          commands,
          providers,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          counted,
        ),
      ),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(personaLibraryLayer("j5-crew-reads-", launchablePersonas)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const seat = (name: string) => ({
        workspace: { type: "shared" as const },
        name,
        agentId: "scout",
        reason: "Finds evidence",
      });
      const resolved = yield* launcher.resolveSeats(
        captain,
        [seat("scout-a"), seat("scout-b"), seat("scout-c"), customSeat("notes")],
        "agent",
      );
      assert.lengthOf(resolved, 4);
      assert.equal(yield* Ref.get(reads), 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a Captain's blocked persona seat escalates, and its grant launches that seat once", () =>
  Effect.gen(function* () {
    const claude = provider("claudeAgent", "claudeAgent", [
      { slug: "claude-opus-5", options: ["high"] },
    ]);
    // Neither of Scout's entries is on the project's list.
    const { layer, captain, commands } = yield* eligibilityFixture({
      providers: [codexModels("gpt-5.6-sol", "gpt-5.6-terra"), claude],
      settings: { crewMemberModels: [sol] },
    });
    const scout = {
      workspace: { type: "shared" as const },
      name: "scout",
      agentId: "scout",
      reason: "Finds evidence",
    };
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const escalations = yield* AgentPersonaEscalations;
      const refused = yield* launcher.resolveSeats(captain, [scout], "agent").pipe(Effect.flip);
      // Refused as a card's unchecked model is, with the code its other launch paths give.
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      if (refused._tag !== "CrewLaunchModelNotEligibleError") return;
      assert.equal(refused.blockCode, "models_exhausted");
      const escalationId = /escalation_id: (escalation-[0-9a-f-]+)/.exec(refused.message)![1]!;
      // The person's card has no limits to lift and escalates nothing.
      yield* launcher.resolveSeats(captain, [scout], "person");

      yield* escalations.markGranted({ escalationId, grantedBy: "human:owner" });
      const launch = (requestKey: string) =>
        launcher.launch({
          providerSessionId: "session",
          requestKey,
          captain,
          pick: "agent",
          displayName: "Evidence Crew",
          seats: [{ ...scout, allowOnce: escalationId }],
          brief: "Find the evidence.",
        });
      yield* launch("allowed-once");
      const created = (yield* Ref.get(commands)).findLast(
        (command) => command.type === "thread.create" && command.title === "scout",
      );
      assert.deepStrictEqual(
        created?.type === "thread.create" ? created.agentPersonaAssignment?.pickSource : undefined,
        { kind: "allow-once", waived: "model-not-eligible" },
      );
      // Spent on that launch: the same seat again is held to the list.
      assert.include((yield* launch("allowed-twice").pipe(Effect.flip)).message, "already used");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

const codexLevel = (level: string) => ({ instanceId: ProviderInstanceId.make("codex"), level });
const solAt = (value: string) => ({ ...sol, options: [{ id: "reasoningEffort", value }] });
const terraAt = (value: string) => ({ ...terra, options: [{ id: "reasoningEffort", value }] });
// The Captain runs on gpt-5.6-sol with no explicit level, so it runs at the model's default.
const reasoningProviders = [
  provider("codex", "codex", [
    { slug: "gpt-5.6-sol", options: ["low", "medium", "high"], defaultOption: "medium" },
    { slug: "gpt-5.6-terra", options: ["high", "xhigh"] },
    { slug: "gpt-5.6-luna", options: [], noReasoning: true },
  ]),
];

it.effect(
  "a saved level list holds a custom seat to its checked levels and names what to use",
  () =>
    Effect.gen(function* () {
      const { layer, captain, commands } = yield* eligibilityFixture({
        providers: reasoningProviders,
        settings: { crewMemberReasoning: [codexLevel("low"), codexLevel("high")] },
      });
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const checked = yield* launcher.resolveSeats(
          captain,
          [customSeat("low", solAt("low")), customSeat("high", solAt("high"))],
          "person",
        );
        assert.lengthOf(checked, 2);
        const refused = yield* launcher
          .resolveSeats(captain, [customSeat("medium", solAt("medium"))], "person")
          .pipe(Effect.flip);
        assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
        for (const part of [
          "Reasoning level medium of gpt-5.6-sol on codex",
          "Billing Migration",
          "Models for custom members in Agent Setup",
          "Eligible levels for gpt-5.6-sol: low, high.",
        ])
          assert.include(refused.message, part);
        // Another model's levels are listed for that model, not this one's.
        const terraRefused = yield* launcher
          .resolveSeats(captain, [customSeat("terra", terraAt("xhigh"))], "person")
          .pipe(Effect.flip);
        assert.include(terraRefused.message, "Eligible levels for gpt-5.6-terra: high.");
        // Approving the roster goes through the same check, and nothing is created.
        const launched = yield* launcher
          .launch({
            providerSessionId: "session",
            requestKey: "launch-ineligible-level",
            pick: "person",
            captain,
            displayName: "Crew",
            seats: [customSeat("medium", solAt("medium"))],
            brief: "Work.",
          })
          .pipe(Effect.flip);
        assert.equal(launched._tag, "CrewLaunchModelNotEligibleError");
        assert.lengthOf(yield* Ref.get(commands), 0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "a custom seat with no explicit level runs at the model's default, which is checked",
  () =>
    Effect.gen(function* () {
      // The Captain's own selection names no level, so a seat that inherits it runs at medium.
      const refusing = yield* eligibilityFixture({
        providers: reasoningProviders,
        settings: { crewMemberReasoning: [codexLevel("high")] },
      });
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const refused = yield* launcher
          .resolveSeats(refusing.captain, [customSeat("inherits")], "person")
          .pipe(Effect.flip);
        assert.include(refused.message, "Reasoning level medium of gpt-5.6-sol");
      }).pipe(Effect.provide(refusing.layer));
      const allowing = yield* eligibilityFixture({
        providers: reasoningProviders,
        settings: { crewMemberReasoning: [codexLevel("medium")] },
      });
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        yield* launcher.resolveSeats(allowing.captain, [customSeat("inherits")], "person");
      }).pipe(Effect.provide(allowing.layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "a saved empty level list makes no level eligible, but a model with none is not held",
  () =>
    Effect.gen(function* () {
      const { layer, captain } = yield* eligibilityFixture({
        providers: reasoningProviders,
        settings: { crewMemberReasoning: [] },
      });
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const refused = yield* launcher
          .resolveSeats(captain, [customSeat("inherits")], "person")
          .pipe(Effect.flip);
        assert.include(refused.message, "No reasoning level of gpt-5.6-sol is eligible");
        yield* launcher.resolveSeats(
          captain,
          [customSeat("plain", { instanceId: sol.instanceId, model: "gpt-5.6-luna" })],
          "person",
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect(
  "the model list is checked before the level, and a level new to the catalog starts unchecked",
  () =>
    Effect.gen(function* () {
      const { layer, captain } = yield* eligibilityFixture({
        providers: reasoningProviders,
        // Saved when terra offered only xhigh; high arrived later.
        settings: {
          crewMemberModels: [terra],
          crewMemberReasoning: [codexLevel("xhigh")],
        },
      });
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const modelFirst = yield* launcher
          .resolveSeats(captain, [customSeat("sol", solAt("high"))], "person")
          .pipe(Effect.flip);
        assert.include(modelFirst.message, "Model gpt-5.6-sol on codex");
        yield* launcher.resolveSeats(captain, [customSeat("known", terraAt("xhigh"))], "person");
        const fresh = yield* launcher
          .resolveSeats(captain, [customSeat("fresh", terraAt("high"))], "person")
          .pipe(Effect.flip);
        assert.include(fresh.message, "Reasoning level high of gpt-5.6-terra");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("a persona keeps its own level off the list, until its level is changed", () =>
  Effect.gen(function* () {
    const levels = ["low", "medium", "high", "xhigh"];
    const { layer, captain } = yield* eligibilityFixture({
      providers: [
        provider(
          "codex",
          "codex",
          ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"].map((slug) => ({
            slug,
            options: levels,
          })),
        ),
      ],
      settings: { crewMemberReasoning: [] },
    });
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const persona = {
        workspace: { type: "shared" as const },
        name: "builder",
        agentId: "builder",
        reason: "Builds",
      };
      const [own] = yield* launcher.resolveSeats(captain, [persona], "person");
      // The card freezes the persona's whole selection into the seat; unchanged, it is not held.
      yield* launcher.resolveSeats(
        captain,
        [{ ...persona, modelSelection: own!.modelSelection, runtimeMode: "approval-required" }],
        "person",
      );
      const personaLevel = own!.modelSelection.options?.find(
        (option) => option.id === "reasoningEffort",
      )?.value;
      const otherLevel = levels.find((level) => level !== personaLevel)!;
      const refused = yield* launcher
        .resolveSeats(
          captain,
          [
            {
              ...persona,
              modelSelection: {
                instanceId: own!.modelSelection.instanceId,
                model: own!.modelSelection.model,
                options: [{ id: "reasoningEffort", value: otherLevel }],
              },
            },
          ],
          "person",
        )
        .pipe(Effect.flip);
      assert.equal(refused._tag, "CrewLaunchModelNotEligibleError");
      assert.include(refused.message, `Reasoning level ${otherLevel}`);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect(
  "launches an indexed persona entry through Crew defaults and the thread-create guard",
  () =>
    Effect.gen(function* () {
      const { context, commands, captain } = yield* fixture;
      const basic = provider("codex", "codex", [{ slug: "ordered-crew", options: ["high"] }]);
      const advertised: ServerProvider = {
        ...basic,
        models: basic.models.map((model) => ({
          ...model,
          capabilities: {
            ...model.capabilities,
            optionDescriptors: [
              ...(model.capabilities?.optionDescriptors ?? []),
              { id: "fastMode", label: "Fast", type: "boolean" as const, currentValue: false },
            ],
          },
        })),
      };
      const limited: ServerProvider = {
        ...advertised,
        instanceId: ProviderInstanceId.make("limited"),
        usageLimits: {
          checkedAt: "2026-11-03T12:00:00Z",
          windows: [
            {
              id: "primary",
              kind: "session",
              label: "Session",
              usedPercent: 100,
              resetsAt: "2099-11-03T13:00:00Z",
            },
          ],
        },
      };
      const layer = crewLaunchLayer.pipe(
        Layer.provideMerge(dependencies(commands, [limited, advertised])),
        Layer.provideMerge(Layer.succeedContext(context)),
        Layer.provideMerge(
          personaLibraryLayer("j5-ordered-crew-", [BUILT_IN_AGENT_PERSONAS.scout]),
        ),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      yield* Effect.gen(function* () {
        const launcher = yield* CrewLaunchService;
        const library = yield* makeAgentPersonaLibrary;
        const chosen = {
          instanceId: ProviderInstanceId.make("codex"),
          model: "ordered-crew",
          options: [{ id: "reasoningEffort", value: "high" }],
        };
        yield* library.importFiles({
          files: [
            {
              name: "ordered.yaml",
              content: toYaml({
                ...BUILT_IN_AGENT_PERSONAS.scout,
                id: "ordered",
                modelRoute: [
                  { instanceId: "limited", model: chosen.model },
                  { instanceId: chosen.instanceId, model: "not-offered" },
                  chosen,
                ],
              }),
            },
          ],
          replaceExisting: false,
        });
        const seat = {
          name: "ordered",
          agentId: "ordered",
          reason: "Review",
          workspace: { type: "shared" as const },
        };
        for (const request of [seat, { ...seat, modelSelection: chosen }]) {
          const resolvedSeats = yield* launcher.resolveSeats(
            captain,
            [request, { ...request, name: "ordered-second" }],
            "person",
          );
          assert.deepStrictEqual(
            resolvedSeats.map((seat) => seat.assignment?.resolvedEntryIndex),
            [2, 2],
          );
          const resolved = resolvedSeats[0];
          assert.equal(resolved!.assignment?.resolvedEntryIndex, 2);
          assert.deepStrictEqual(resolved!.modelSelection.options, [
            ...chosen.options,
            { id: "fastMode", value: false },
          ]);
          yield* guardAgentPersonaThreadCreate(
            {
              type: "thread.create",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make("ordered-create"),
              threadId: ThreadId.make("ordered-thread"),
              projectId: captain.thread.projectId,
              title: "Ordered",
              modelSelection: resolved!.modelSelection,
              runtimeMode: resolved!.runtimeMode,
              interactionMode: "default",
              agentPersonaAssignment: resolved!.assignment!,
              branch: null,
              worktreePath: null,
            },
            library,
            () => Effect.succeed("codex"),
          );
        }
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("a reviewer added after a builder was replaced avoids both builders' models", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const models = ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-5.6-luna"];
    const entry = (model: string) => ({
      instanceId: ProviderInstanceId.make("codex"),
      model,
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    const reviewer: AgentPersonaDefinition = {
      ...BUILT_IN_AGENT_PERSONAS.scout,
      id: "reviewer",
      independentReviewer: true,
      modelRoute: [entry("gpt-5.6-terra"), entry("gpt-5.6-sol"), entry("gpt-5.6-luna")],
    };
    // The builder ran on terra, and its replacement runs on sol.
    const oldBuilder = ThreadId.make("thread:builder");
    const newBuilder = ThreadId.make("thread:builder-2");
    const modelByThread = new Map<string, string>([
      [oldBuilder, "gpt-5.6-terra"],
      [newBuilder, "gpt-5.6-sol"],
    ]);
    const authorThreads = Layer.mock(ThreadManagementService)({
      getThreadRecords: (threadId) =>
        Effect.succeed({
          messages: [],
          runs: [],
          subagents: [],
          thread: {
            ...thread(threadId),
            modelSelection: {
              instanceId: ProviderInstanceId.make("codex"),
              model: modelByThread.get(threadId) ?? "gpt-5.6-sol",
            },
            deletedAt: null,
          },
        } as unknown as OrchestrationV2ThreadProjection),
    });
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(authorThreads),
      Layer.provideMerge(
        dependencies(commands, [
          provider(
            "codex",
            "codex",
            models.map((slug) => ({ slug, options: ["high"] })),
          ),
        ]),
      ),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(
        personaLibraryLayer("j5-crew-replaced-", [...launchablePersonas, reviewer]),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const [added] = yield* launcher.resolveSeats(
        captain,
        [{ name: "review", agentId: "reviewer", reason: "Reviews", workspace: { type: "shared" } }],
        "agent",
        {
          id: "crew:replaced",
          members: [
            {
              seatName: "builder",
              agentId: null,
              participantId: participantIdForThread(newBuilder),
              threadId: newBuilder,
              addedVersion: 2,
              reason: "Implements",
            },
          ],
          replaced: [
            {
              seatName: "builder",
              agentId: null,
              participantId: participantIdForThread(oldBuilder),
              threadId: oldBuilder,
              playbookStepIds: [],
              replacedBySeat: "builder",
              replacedByParticipantId: participantIdForThread(newBuilder),
              replacedAt: DateTime.formatIso(createdAt),
            },
          ],
        },
      );
      assert.equal(added!.modelSelection.model, "gpt-5.6-luna");
      assert.deepStrictEqual(added!.assignment!.reviewIndependence?.authorModels, [
        "gpt-5.6-sol",
        "gpt-5.6-terra",
      ]);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a seat sent from a Captain on another machine is made here by the same launch", () =>
  Effect.gen(function* () {
    const { context, commands } = yield* fixture;
    const codex = provider("codex", "codex", [{ slug: "gpt-5.6-sol", options: ["high"] }]);
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(dependencies(commands, [codex], new Set(), new Set(), new Set(), true)),
      Layer.provideMerge(Layer.succeedContext(context)),
      // This machine's library lacks the persona: the one sent with the seat is all there is.
      Layer.provideMerge(
        personaLibraryLayer("j5-crew-host-seat-", [BUILT_IN_AGENT_PERSONAS.scout]),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const crews = yield* AgentCrewInstanceService;
      const seatThread = ThreadId.make("thread:j5:a2a:minted-by-captain");
      const definition = { ...BUILT_IN_AGENT_PERSONAS.builder, id: "mac-builder" };
      const input = {
        captainServer: {
          environmentId: EnvironmentId.make("environment:work"),
          name: "Work VM",
          access: { runtimeMode: "full-access" as const },
          linkLevel: "full-access" as const,
        },
        pick: "agent" as const,
        crew: { instanceId: "crew:far", displayName: "Release", brief: "Ship the iOS build." },
        captain: {
          participantId: ParticipantId.make("agent:j5:a2a:thread:far-captain"),
          threadId: ThreadId.make("thread:far-captain"),
          ledgerProjectId: LedgerProjectId.make("ledger:far"),
          interactionMode: "default" as const,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.6-sol" },
        },
        roster: [
          {
            seat: "sitter",
            participantId: participantIdForThread(seatThread),
            agentDisplayName: definition.displayName,
            reason: "Runs the build",
          },
        ],
        seat: {
          name: "sitter",
          agentId: "mac-builder",
          reason: "Runs the build",
          workspace: { type: "worktree" as const, baseRef: "main" },
        },
        definition,
        reviewAuthorModels: [],
        threadId: seatThread,
        project: { id: ProjectId.make("project:mac-app"), title: "Mac app" },
      };
      const preview = yield* launcher.previewHostSeat(input);
      assert.equal(preview.project, input.project.title);
      assert.equal(preview.runtime.workspace?.type, "worktree");
      const stale = yield* launcher
        .launchHostSeat({
          ...input,
          previewToken: preview.token,
          seat: { ...input.seat, instructions: "Updated" },
        })
        .pipe(Effect.flip);
      assert.include(stale.message, "changed after preview");
      assert.isNull(yield* crews.readHostSeat(seatThread));
      const launched = yield* launcher.launchHostSeat({ ...input, previewToken: preview.token });
      assert.equal(launched.outcome.kind, "created");
      assert.equal(launched.agentDisplayName, definition.displayName);
      const created = (yield* Ref.get(commands)).filter(
        (command) => command.type === "thread.create",
      );
      assert.lengthOf(created, 1);
      if (created[0]?.type === "thread.create") {
        assert.equal(created[0].threadId, seatThread);
        assert.equal(created[0].projectId, ProjectId.make("project:mac-app"));
        assert.equal(created[0].agentPersonaAssignment?.personaId, "mac-builder");
      }
      // The seat rules here read its record, and its brief says its Captain is on another server.
      assert.deepStrictEqual(yield* crews.findMembership(participantIdForThread(seatThread)), {
        crewInstanceId: "crew:far",
        seatName: "sitter",
      });
      const brief = (yield* savedBriefs).find(
        (row) => row.thread_id === seatThread,
      )!.first_turn_text;
      assert.include(brief, "spawner_server: Work VM");
      assert.include(brief, "your_seat: sitter");
      assert.include(brief, "<spawner_brief>\nShip the iOS build.");

      // A retry finds the seat it made and sends its create again under the same command id,
      // which the orchestrator takes once.
      assert.equal((yield* launcher.launchHostSeat(input)).outcome.kind, "created");
      assert.lengthOf(
        new Set(
          (yield* Ref.get(commands)).flatMap((command) =>
            command.type === "thread.create" ? [command.commandId] : [],
          ),
        ),
        1,
      );

      // The same id sent for another Crew's seat is refused before anything resolves.
      const otherCrew = yield* launcher
        .launchHostSeat({ ...input, crew: { ...input.crew, instanceId: "crew:other" } })
        .pipe(Effect.flip);
      assert.include(otherCrew.message, "already recorded here as another Crew's seat");

      // A person's pick runs as configured, but never above the link's own level: a custom seat
      // with no access set would get Full access, and the link here is below it.
      const custom = ThreadId.make("thread:j5:a2a:custom-seat");
      const supervised = {
        ...input,
        captainServer: {
          ...input.captainServer,
          access: { runtimeMode: "approval-required" as const },
        },
        seat: { ...input.seat, name: "custom", agentId: null, instructions: "Check the changes." },
        definition: undefined,
      };
      assert.equal(
        (yield* launcher.previewHostSeat({ ...supervised, pick: "person" })).runtime.runtimeMode,
        "full-access",
      );
      assert.equal(
        (yield* launcher.previewHostSeat({ ...supervised, pick: "agent" })).runtime.runtimeMode,
        "approval-required",
      );
      const overLink = yield* launcher
        .launchHostSeat({
          ...input,
          captainServer: { ...input.captainServer, linkLevel: "auto-accept-edits" },
          pick: "person",
          seat: { ...input.seat, name: "custom", agentId: null },
          definition: undefined,
          threadId: custom,
        })
        .pipe(Effect.flip);
      assert.include(overLink.message, "broader than the link from the Captain's machine allows");
      assert.isNull(yield* crews.readHostSeat(custom));

      const review = {
        ...input,
        definition: { ...definition, independentReviewer: true },
        seat: { ...input.seat, name: "review" },
        threadId: ThreadId.make("thread:j5:a2a:remote-review"),
        reviewAuthorModels: ["gpt-5.6-terra"],
        reviewAuthorsPartlyUnknown: true,
      };
      const shown = yield* launcher.previewHostSeat(review);
      yield* launcher.launchHostSeat({ ...review, previewToken: shown.token });
      const reviewBrief = (yield* savedBriefs).find(
        (row) => row.thread_id === review.threadId,
      )!.first_turn_text;
      assert.include(reviewBrief, "known authors ran on gpt-5.6-terra");
      assert.include(reviewBrief, "not a verified independent review");

      // A Captain that can't write: builder's Repository write is past it, so it is recorded here
      // under the id sent, and a grant here lets that seat launch once.
      const escalations = yield* AgentPersonaEscalations;
      const seatWith = (name: string, escalationId: string, allowOnce?: string) => ({
        ...input,
        captainServer: {
          ...input.captainServer,
          access: { runtimeMode: "full-access" as const, sandbox: "readOnly" as const },
        },
        seat: { ...input.seat, name, allowOnce },
        threadId: ThreadId.make(`thread:j5:a2a:${name}`),
        escalationId,
      });
      const blocked = yield* launcher
        .launchHostSeat(seatWith("blocked", "escalation-sent"))
        .pipe(Effect.flip);
      assert.include(blocked.message, "escalation_id: escalation-sent.");
      assert.equal(
        (yield* escalations.readForElsewhere("escalation-sent")).projectId,
        input.project.id,
      );
      yield* escalations.grantForElsewhere({
        escalationId: "escalation-sent",
        grantedBy: "human:mac",
      });
      const allowed = yield* launcher.launchHostSeat(
        seatWith("allowed", "escalation-unused", "escalation-sent"),
      );
      assert.equal(allowed.outcome.kind, "created");
      const spent = yield* launcher
        .launchHostSeat(seatWith("spent", "escalation-unused-2", "escalation-sent"))
        .pipe(Effect.flip);
      assert.include(spent.message, "already used");
      assert.isNull(yield* crews.readHostSeat(ThreadId.make("thread:j5:a2a:spent")));

      // A grant never takes a seat above its Captain's own mode, as for a delegate or a Peer Agent:
      // a Supervised Captain's Full-access persona is refused with nothing to allow.
      const overCaptain = yield* launcher
        .launchHostSeat({
          ...seatWith("over-captain", "escalation-over-captain"),
          captainServer: {
            ...input.captainServer,
            access: { runtimeMode: "approval-required" as const },
          },
        })
        .pipe(Effect.flip);
      assert.include(overCaptain.message, "No single exception lets it run");
      assert.include(
        (yield* escalations
          .grantForElsewhere({ escalationId: "escalation-over-captain", grantedBy: "human:mac" })
          .pipe(Effect.flip)).message,
        "can't be allowed once",
      );

      // The Captain's mode is checked again when the grant is used: lowered since, it refuses.
      yield* launcher.launchHostSeat(seatWith("lowered", "escalation-lowered")).pipe(Effect.flip);
      yield* escalations.grantForElsewhere({
        escalationId: "escalation-lowered",
        grantedBy: "human:mac",
      });
      const lowered = yield* launcher
        .launchHostSeat({
          ...seatWith("lowered-retry", "escalation-lowered-2", "escalation-lowered"),
          captainServer: {
            ...input.captainServer,
            access: { runtimeMode: "approval-required" as const, sandbox: "readOnly" as const },
          },
        })
        .pipe(Effect.flip);
      assert.include(
        lowered.message,
        "It would run with Auto-accept edits, broader than its Captain's own mode (Supervised).",
      );
      assert.isNull(yield* crews.readHostSeat(ThreadId.make("thread:j5:a2a:lowered-retry")));

      // An id a thread here already holds, that isn't a seat, is refused before anything is made.
      const taken = ThreadId.make("thread:j5:a2a:taken");
      yield* Ref.update(commands, (all) => [
        ...all,
        { type: "thread.create", threadId: taken } as OrchestrationV2ServerCommand,
      ]);
      const refused = yield* launcher
        .launchHostSeat({ ...input, threadId: taken, seat: { ...input.seat, name: "other" } })
        .pipe(Effect.flip);
      assert.include(refused.message, "already exists here and is not this seat");
      assert.isNull(yield* crews.readHostSeat(taken));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("a seat added on another machine is reserved here and made there", () =>
  Effect.gen(function* () {
    const { context, commands, captain } = yield* fixture;
    const [a, b, c] = ["gpt-5.6-terra", "gpt-5.6-sol", "gpt-5.6-luna"] as const;
    const entry = (model: string) => ({
      instanceId: ProviderInstanceId.make("codex"),
      model,
      options: [{ id: "reasoningEffort", value: "high" }],
    });
    const reviewer: AgentPersonaDefinition = {
      ...BUILT_IN_AGENT_PERSONAS.scout,
      id: "reviewer",
      independentReviewer: true,
      modelRoute: [entry(a), entry(b)],
    };
    const historyReviewer: AgentPersonaDefinition = {
      ...reviewer,
      id: "history-reviewer",
      modelRoute: [entry(b), entry(c)],
    };
    const codex = provider("codex", "codex", [
      { slug: c, options: ["high"] },
      { slug: "gpt-5.6-sol", options: ["high"] },
      { slug: "gpt-5.6-terra", options: ["high"] },
    ]);
    const mac = EnvironmentId.make("environment:mac");
    const calls: Array<Parameters<PeerMcpClient.PeerMcpClient["Service"]["call"]>[0]> = [];
    const answer = {
      linked: true,
      preview: Effect.succeed({
        token: "binding",
        project: "Mac app",
        runtime: {
          seat: "sitter",
          modelSelection: captain.thread.modelSelection,
          runtimeMode: "full-access",
          workspace: { type: "worktree", baseRef: "main", baseCommit: "a".repeat(40) },
        },
      }) as Effect.Effect<unknown, OrchestratorMcpFailure>,
      capabilities: ownPeerCapabilities as PeerCapabilities,
      next: Effect.succeed({ kind: "created", agent_display_name: "Builder" }) as Effect.Effect<
        unknown,
        OrchestratorMcpFailure
      >,
    };
    const linked = Layer.mergeAll(
      Layer.mock(PeerMcpClient.PeerMcpClient)({
        call: (input) => {
          calls.push(input);
          const { action, request } = input.arguments as {
            action: string;
            request: { seat: { name: string }; thread_id: string; skip_reviewer: boolean };
          };
          if (action === "authors") {
            if (request.thread_id === "thread:unreachable")
              return Effect.fail(
                new OrchestratorMcpFailure({ code: "peer_unreachable", message: "offline" }),
              );
            const builder = request.thread_id === "thread:remote-builder";
            return Effect.succeed({
              models: builder ? [a, b] : request.skip_reviewer ? [] : [b],
              partlyUnknown: builder,
            }) as never;
          }
          if (action === "pin") return Effect.succeed({ baseCommit: "b".repeat(40) }) as never;
          if (action === "roster") return Effect.succeed({ updated: true }) as never;
          if (action === "preview")
            return answer.preview.pipe(
              Effect.map((raw) => {
                const value = raw as { runtime: Record<string, unknown> };
                return { ...value, runtime: { ...value.runtime, seat: request.seat.name } };
              }),
            ) as never;
          return answer.next as never;
        },
      }),
      Layer.mock(PeerLinks.PeerLinks)({
        enabled: Effect.succeed(true),
        get: () =>
          answer.linked
            ? Effect.succeedSome({ label: "Mac", access: "full-access" } as never)
            : Effect.succeedNone,
      }),
      Layer.mock(PeerRegistryService)({
        get: () => Effect.succeed({ environmentId: mac, label: "Mac" } as never),
        capabilities: () => Effect.succeed(answer.capabilities),
      }),
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:work")),
      }),
    );
    const layer = crewLaunchLayer.pipe(
      Layer.provideMerge(dependencies(commands, [codex])),
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(
        personaLibraryLayer("j5-crew-add-host-", [
          ...launchablePersonas,
          reviewer,
          historyReviewer,
        ]),
      ),
      Layer.provideMerge(linked),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    yield* Effect.gen(function* () {
      const launcher = yield* CrewLaunchService;
      const crews = yield* AgentCrewInstanceService;
      const sql = yield* SqlClient.SqlClient;
      const { instance } = yield* launcher.launch({
        providerSessionId: "session",
        requestKey: "launch-host",
        pick: "agent",
        captain,
        displayName: "Release",
        seats: [
          {
            workspace: { type: "shared" as const },
            name: "critic",
            agentId: "critic",
            reason: "Reviews",
          },
        ],
        brief: "Ship the iOS build.",
      });
      const sentRequest = () =>
        (
          calls.at(-1)!.arguments as {
            readonly request: {
              readonly escalation_id?: string;
              readonly seat: { readonly allow_once?: string };
            };
          }
        ).request;
      const add = (requestKey: string, name: string, allowOnce?: string) =>
        launcher.addSeats({
          providerSessionId: "session",
          requestKey,
          pick: "agent",
          captain,
          instance,
          seats: [
            {
              workspace: { type: "worktree" as const, baseRef: "main" },
              name,
              agentId: "builder",
              reason: "Runs the build",
              host: { environmentId: mac, projectId: ProjectId.make("project:mac-app") },
              allowOnce,
            },
          ],
        });

      const added = yield* add("add-host", "sitter");
      assert.deepStrictEqual(added.seats, [{ seatName: "sitter", kind: "created" }]);
      const sitter = added.instance.members.find((member) => member.seatName === "sitter")!;
      assert.deepStrictEqual(sitter.host, {
        environmentId: mac,
        projectId: ProjectId.make("project:mac-app"),
      });
      // Nothing was created here: the seat's ids, persona and roster went to the Mac.
      assert.isFalse(
        (yield* Ref.get(commands)).some(
          (command) => command.type === "thread.create" && command.threadId === sitter.threadId,
        ),
      );
      assert.equal((calls[0]!.arguments as { action: string }).action, "preview");
      const sent = calls[1]!;
      assert.equal(sent.tool, "j5_crew_seat");
      const request = (sent.arguments as { readonly request: Record<string, unknown> }).request;
      assert.equal(request.preview_token, "binding");
      assert.equal(request.thread_id, sitter.threadId);
      assert.equal(request.project_id, "project:mac-app");
      assert.equal(
        (request.seat as { readonly persona_definition: { readonly id: string } })
          .persona_definition.id,
        "builder",
      );
      assert.deepStrictEqual(
        (request.roster as ReadonlyArray<{ readonly seat: string }>).map(({ seat }) => seat),
        ["critic", "sitter"],
      );
      // Its crewmates here, the Captain included, are reachable from the Mac.
      const critic = added.instance.members.find((member) => member.seatName === "critic")!;
      assert.sameMembers(
        (request.routes as ReadonlyArray<{ readonly participant_id: string }>).map(
          (route) => route.participant_id,
        ),
        [captainId, critic.participantId],
      );
      // Later rosters here name it as it launched there, not by its persona id.
      assert.equal(sitter.agentDisplayName, BUILT_IN_AGENT_PERSONAS.builder.displayName);
      assert.equal((yield* findPeerRoute(sql, sitter.participantId))?.environmentId, mac);

      const remote = {
        name: "second",
        agentId: "builder",
        reason: "Runs the build",
        workspace: { type: "worktree" as const, baseRef: "main" },
        host: sitter.host!,
      };
      const encodeShell = Schema.encodeEffect(
        Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadShell)),
      );

      const remoteMember = Effect.fn("test.remoteMember")(function* (
        seatName: string,
        model: string,
      ) {
        const threadId = ThreadId.make(`thread:${seatName}`);
        return {
          ...sitter,
          seatName,
          threadId,
          participantId: participantIdForThread(threadId),
          hostFollow: {
            shellJson: yield* encodeShell({
              ...agentThreadShell(threadId, "completed"),
              modelSelection: entry(model),
            }),
            notStarted: false,
            readAt: DateTime.formatIso(createdAt),
            goneAt: null,
            goneReason: null,
            toldRunId: null,
            runOrdinal: 1,
          },
        };
      });
      const review = {
        name: "review",
        agentId: reviewer.id,
        workspace: { type: "shared" as const },
        reason: "Reviews",
      };
      const previous = yield* remoteMember("previous", b);
      const existing = {
        ...instance,
        members: [previous],
        replaced: [
          {
            ...(yield* remoteMember("original", b)),
            replacedBySeat: previous.seatName,
            replacedByParticipantId: previous.participantId,
            replacedAt: DateTime.formatIso(createdAt),
          },
        ],
      };
      // Neither current nor replaced reviewers wrote the builder's work.
      const [defaultReview] = yield* launcher.resolveSeats(
        captain,
        [
          review,
          {
            ...review,
            name: "writer",
            agentId: null,
            instructions: "Build",
            modelSelection: entry(a),
          },
        ],
        "person",
        existing,
      );
      const [namedReview] = yield* launcher.resolveSeats(
        captain,
        [{ ...review, reviews: ["previous"] }],
        "person",
        existing,
      );
      // The builder's shell shows A, its delegate ran B, and a native child hid its model.
      const written = { ...instance, members: [yield* remoteMember("remote-builder", a)] };
      const [history] = yield* launcher.resolveSeats(
        captain,
        [{ ...review, agentId: historyReviewer.id }],
        "agent",
        written,
      );
      const [away] = yield* launcher.resolveSeats(
        captain,
        [{ ...remote, agentId: historyReviewer.id }],
        "person",
        written,
      );
      assert.deepStrictEqual(
        {
          defaultModel: defaultReview!.modelSelection.model,
          namedAuthors: namedReview!.assignment?.reviewIndependence?.authorModels,
          historyModel: history!.modelSelection.model,
          outcome: history!.assignment?.reviewIndependence?.outcome,
          sentModels: away!.remote?.request.review_author_models,
          sentUnknown: away!.remote?.request.review_authors_partly_unknown,
        },
        {
          defaultModel: b,
          namedAuthors: [b],
          historyModel: c,
          outcome: "unknown-authors",
          sentModels: [a, b],
          sentUnknown: true,
        },
      );
      const offline = { ...instance, members: [yield* remoteMember("unreachable", b)] };
      const [chosen] = yield* launcher.resolveSeats(
        captain,
        [{ ...review, modelSelection: entry(b) }],
        "person",
        offline,
      );
      assert.equal(chosen!.modelSelection.model, b);
      assert.isTrue(chosen!.assignment?.reviewIndependence?.partlyUnknown);
      const count = calls.length;
      yield* launcher.resolveSeats(captain, [{ ...review, agentId: "builder" }], "person", offline);
      assert.lengthOf(calls, count);
      assert.deepStrictEqual(yield* launcher.pinWorkspaces(captain, [remote]), [
        { ...remote.workspace, baseCommit: "b".repeat(40) },
      ]);
      const mixed = yield* launcher.launch({
        providerSessionId: "session",
        requestKey: "mixed",
        pick: "person",
        captain,
        displayName: "Mixed",
        seats: [
          { ...remote, name: "initial" },
          { name: "local", agentId: "critic", workspace: { type: "shared" }, reason: "Reviews" },
        ],
        brief: "Review the build.",
      });
      assert.deepStrictEqual(
        mixed.seats.map(({ kind }) => kind),
        ["created", "created"],
      );
      const old = mixed.instance.members.find(({ seatName }) => seatName === "local")!;
      const replace = (requestKey: string) =>
        launcher.addSeats({
          providerSessionId: "session",
          requestKey,
          pick: "agent",
          captain,
          instance: mixed.instance,
          seats: [remote],
          replacement: { seatName: old.seatName },
        });
      const created = answer.next;
      answer.next = Effect.succeed({
        kind: "not_created",
        agent_display_name: "Builder",
        detail: "Branch changed.",
      });
      const failed = yield* replace("failed-swap");
      assert.equal(failed.seats[0]?.kind, "not_created");
      assert.deepStrictEqual(
        (yield* crews.read(mixed.instance.id))?.members,
        mixed.instance.members,
      );
      answer.next = created;
      const swapped = yield* replace("successful-swap");
      assert.equal(swapped.instance.replaced?.[0]?.threadId, old.threadId);
      assert.equal(
        swapped.instance.members.find(({ seatName }) => seatName === "second")?.host?.environmentId,
        mac,
      );
      const lastLaunch = calls.findLast(
        (call) => (call.arguments as { action: string }).action === "launch",
      )!;
      const replacementBrief = (lastLaunch.arguments as { request: { crew: { brief: string } } })
        .request.crew.brief;
      assert.include(replacementBrief, old.threadId);
      assert.include(replacementBrief, "environment:work");
      const validPreview = answer.preview;
      // Refused there: nothing was made, so the row goes.
      answer.preview = Effect.fail(
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: JSON.stringify({
            code: "CrewLaunchModelNotEligibleError",
            message: "Not on the list there.",
          }),
        }),
      );
      const refused = yield* add("add-refused", "second").pipe(Effect.flip);
      assert.include(refused.message, 'is unavailable: On "Mac": Not on the list there. Nothing');
      // Its own next step, not the one for choosing another persona.
      assert.equal(
        refused._tag === "CrewLaunchSeatUnavailableError" ? refused.nextStep : undefined,
        'Retry j5_request_crew_member once that is resolved on "Mac", or seat the member on this machine.',
      );
      assert.isUndefined(
        (yield* crews.read(instance.id))!.members.find((member) => member.seatName === "second"),
      );

      // Blocked there under the id sent: noted here to ask about, and its grant goes back there.
      answer.preview = Effect.failSync(
        () =>
          new OrchestratorMcpFailure({
            code: "orchestration_error",
            message: JSON.stringify({
              code: "CrewLaunchModelNotEligibleError",
              message: `[models_exhausted] Blocked. escalation_id: ${sentRequest().escalation_id}.`,
            }),
          }),
      );
      const blocked = yield* add("add-blocked", "blocked").pipe(Effect.flip);
      const escalationId = String(sentRequest().escalation_id);
      assert.include(blocked.message, escalationId);
      const escalations = yield* AgentPersonaEscalations;
      yield* escalations.authorizeAsk({ escalationId, askerParticipantId: captainId });
      yield* add("add-allowed", "allowed", escalationId).pipe(Effect.flip);
      assert.equal(sentRequest().seat.allow_once, escalationId);
      assert.notEqual(sentRequest().escalation_id, escalationId);

      // A J5 there that can't take a grant is refused before any call.
      answer.capabilities = { crewSeat: true, personaDefinition: true };
      const callsBefore = calls.length;
      const tooOld = yield* add("add-too-old", "old", escalationId).pipe(Effect.flip);
      assert.include(tooOld.message, "can't take allow_once from another machine");
      assert.lengthOf(calls, callsBefore);
      answer.capabilities = ownPeerCapabilities;

      // Linked for messages only from here: refused before any call, naming what the link lacks.
      answer.linked = false;
      const messagesOnly = yield* add("add-messages-only", "messages").pipe(Effect.flip);
      assert.include(messagesOnly.message, '"Mac" is linked for messages only from this machine');
      assert.equal(
        messagesOnly._tag === "CrewLaunchSeatUnavailableError" ? messagesOnly.nextStep : undefined,
        "Set this direction to Full access on the pair's row, or seat the member on this machine.",
      );
      answer.linked = true;

      answer.preview = validPreview;
      // Unanswered: the seat may exist there, so it stays for its follower to settle.
      answer.next = Effect.fail(
        new OrchestratorMcpFailure({
          code: "peer_unreachable",
          message: "The linked environment stopped answering.",
        }),
      );
      const unanswered = yield* add("add-asleep", "third");
      assert.equal(unanswered.seats[0]?.kind, "not_started");
      assert.isDefined(unanswered.instance.members.find((member) => member.seatName === "third"));

      // A failure that isn't a refusal there may follow a commit there: kept the same way.
      answer.next = Effect.fail(
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The linked environment answered HTTP 502.",
        }),
      );
      const unknown = yield* add("add-unknown", "fourth");
      assert.equal(unknown.seats[0]?.kind, "not_started");
      assert.isDefined(unknown.instance.members.find((member) => member.seatName === "fourth"));
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

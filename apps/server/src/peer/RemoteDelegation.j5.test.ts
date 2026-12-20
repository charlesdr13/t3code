import { NodeCrypto, NodeHttpServer, NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { MessageId, NodeId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { requireThreadScope } from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import {
  ThreadLaunchService,
  type ThreadLaunchInput,
} from "../orchestration-v2/ThreadLaunchService.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProjectCloneTracker } from "../project/ProjectCloneTracker.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { SourceControlRepositoryService } from "../sourceControl/SourceControlRepositoryService.ts";
import { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import { PeerLinks } from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as RemoteDelegation from "./RemoteDelegation.ts";

const here = descriptorOf("environment-here", "Here");
const peer = descriptorOf("environment-peer", "Peer");
const parent = liveThreadShell(ThreadId.make("parent"));
const projectId = ProjectId.make("remote-project");

const remoteProject = (launches: Array<ThreadLaunchInput["agentPersona"]>) =>
  McpHttpServer.layerProjectRegistration.pipe(
    Layer.provide(
      Layer.mock(ThreadLaunchService)({
        launch: (input) =>
          Effect.sync(() => {
            launches.push(input.agentPersona);
            const shell = liveThreadShell(input.threadId!);
            return {
              threadId: shell.id,
              projection: idleThreadProjection({ ...shell, projectId }),
              resumed: false,
            };
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService)({ getThreadShell: () => Effect.succeed(null) }),
    ),
    Layer.provide(
      Layer.mock(ProjectService)({
        getById: () =>
          Effect.succeedSome({
            id: projectId,
            title: "Remote",
            workspaceRoot: "/workspace",
            repositoryIdentity: null,
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            deletedAt: null,
          }),
      }),
    ),
    Layer.provide(Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) })),
    Layer.provide(Layer.mock(ManagedProjectFolders)({ namedProjectsRoot: "/projects" })),
    Layer.provide(Layer.mock(ProjectCloneTracker)({})),
    Layer.provide(Layer.mock(SourceControlRepositoryService)({})),
    Layer.provide(Layer.mock(GitVcsDriver)({})),
    Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
    Layer.provide(DocumentText.layer),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "j5-delegate-" })),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );

const caller = RemoteDelegation.layer.pipe(
  Layer.provide(PeerForwarding.layer),
  Layer.provide(
    Layer.mock(ThreadManagementService)({
      getThreadShell: () => Effect.succeed(parent),
      getThreadRecords: () =>
        Effect.succeed({
          ...idleThreadProjection(parent),
          runs: [
            {
              id: parent.activeRunId!,
              threadId: parent.id,
              ordinal: 1,
              providerInstanceId: parent.providerInstanceId,
              modelSelection: parent.modelSelection,
              providerThreadId: null,
              userMessageId: MessageId.make("initial"),
              rootNodeId: NodeId.make("root"),
              activeAttemptId: null,
              status: "running" as const,
              requestedAt: parent.createdAt,
              startedAt: parent.createdAt,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          ],
        }),
      dispatch: () =>
        Effect.succeed({
          storedEvents: [
            { event: { type: "subagent.updated", payload: { id: NodeId.make("child") } } },
          ],
        } as never),
      getThreadEventSequence: () => Effect.never,
    }),
  ),
  Layer.provide(Layer.mock(ProjectionStoreV2)({})),
  Layer.provide(Layer.mock(ProjectService)({})),
  Layer.provide(Layer.mock(RepositoryIdentityResolver)({})),
  Layer.provideMerge(layerLinkingEnvironment(here)),
);

it.effect("refuses linked worktree isolation with advice for a J5 tool", () =>
  Effect.gen(function* () {
    const remote = yield* RemoteDelegation.RemoteDelegation;
    const scope = yield* requireThreadScope(
      {
        environmentId: here.environmentId,
        requestNamespace: "session",
        thread: {
          threadId: parent.id,
          providerInstanceId: parent.providerInstanceId,
          providerSessionId: "session",
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      },
      "delegate_task",
    );
    const failure = yield* remote
      .delegate(scope, {
        task: "Run the suite.",
        target: { environmentId: peer.environmentId, projectId },
        isolation: "worktree",
      })
      .pipe(Effect.flip);
    expect(failure.code).toBe("invalid_request");
    expect(failure.message).toBe(
      'A task in a linked environment runs in that project\'s checkout; isolation "worktree" is not supported there. Omit isolation, or use j5_spawn_agent only for an explicitly requested Peer Agent, with environment_id, project_id and workspace: { type: "worktree", base_ref: "<branch or commit>" }.',
    );
  }).pipe(Effect.provide(caller)),
);

it.effect("delivers a delegated persona with the receiving link's access level", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launches: Array<ThreadLaunchInput["agentPersona"]> = [];
      const box = yield* servePeer(peer, remoteProject(launches));
      yield* linkTo(yield* PeerLinks, box, "auto-accept-edits");
      const remote = yield* RemoteDelegation.RemoteDelegation;
      const scope = yield* requireThreadScope(
        {
          environmentId: here.environmentId,
          requestNamespace: "session",
          thread: {
            threadId: parent.id,
            providerInstanceId: parent.providerInstanceId,
            providerSessionId: "session",
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        },
        "delegate_task",
      );
      const target = { environmentId: peer.environmentId, projectId };
      yield* remote.delegate(scope, { task: "Run the suite.", target });
      const delegated = {
        pickSource: "agent" as const,
        callerAccess: { runtimeMode: "full-access" as const },
        authorModels: ["gpt-5.4"],
        authorsPartlyUnknown: false,
      };
      yield* remote.delegate(scope, {
        task: "Review the suite.",
        target,
        agentPersona: {
          personaId: "reviewer",
          delegated: { ...delegated, linkLevel: "full-access" },
        },
      });
      expect(launches).toEqual([
        undefined,
        { personaId: "reviewer", delegated: { ...delegated, linkLevel: "auto-accept-edits" } },
      ]);
    }),
  ).pipe(Effect.provide(Layer.merge(caller, NodeHttpServer.layerTest))),
);

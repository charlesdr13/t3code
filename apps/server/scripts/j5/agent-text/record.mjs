// Use the same registration callback as the server. Only seeded tools are invoked.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ServerConfig } from "../../../src/config.ts";
import { ThreadManagementService } from "../../../src/orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../../../src/project/ProjectService.ts";
import { layerJ5Toolkits } from "../../../src/j5/a2a/mcp/registration.ts";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { McpInvocationContext } from "../../../src/mcp/McpInvocationContext.ts";
import { HandlersLayer } from "../../../src/mcp/McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../../src/mcp/McpToolAccess.testkit.ts";
import * as artifactService from "../../../src/mcp/ArtifactMcpService.ts";
import { ArtifactWorkspace } from "../../../src/j5/artifacts/ArtifactWorkspace.ts";
import { PlaybookStore } from "../../../src/j5/playbooks/PlaybookStore.ts";
import { PlaybookCrewRelay } from "../../../src/j5/playbooks/PlaybookCrewRelay.ts";
import { runJ5A2AMigrations } from "../../../src/j5/a2a/Migrations.ts";
import { makePlaybookStoreForTests } from "../../../src/j5/playbooks/testFixtures.ts";
import { stringify as toYaml } from "yaml";
import { BUILT_IN_AGENT_PERSONAS } from "../../../src/j5/agents/agentPersonas.ts";
import { AgentPersonaDrafts } from "../../../src/j5/agents/agentPersonaDrafts.ts";
import * as Crews from "../../../src/j5/a2a/AgentCrewInstanceService.ts";
import {
  A2AHomeNotFoundError,
  A2AHomeRegistrar,
  participantIdForThread,
} from "../../../src/j5/a2a/HomeRegistrar.ts";
import { LinkSessionService } from "../../../src/j5/a2a/LinkSessionService.ts";
import { PeerRegistryService } from "../../../src/j5/a2a/PeerRegistryService.ts";
import { ProviderRegistry } from "../../../src/provider/ProviderRegistry.ts";

const files = new Map([
  ["notes/brief.md", "Draft a short summary."],
  ["notes/checks.md", "Check the examples."],
]);
const metadata = (path, text) => ({
  path,
  byteLength: Buffer.byteLength(text, "utf8"),
  modifiedAt: null,
});
const write = ({ relativePath, content }) => Effect.succeed(metadata(relativePath, content));
const artifacts = Layer.mock(ArtifactWorkspace)({
  list: () => Effect.succeed(Array.from(files, ([path, text]) => metadata(path, text))),
  read: ({ relativePath: path }) => {
    const content = files.get(path);
    return content === undefined
      ? Effect.fail(new Error("The artifact does not exist."))
      : Effect.succeed({
          path,
          byteLength: Buffer.byteLength(content, "utf8"),
          encoding: "utf8",
          content,
        });
  },
  write,
  writeVersioned: write,
});

const fixtures = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "agent-text-state-" }),
  NodeSqliteClient.layer({ filename: ":memory:" }),
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

export const recordExamples = Effect.fn("AgentText.recordExamples")(
  function* (examples) {
    const registry = new Map();
    layerJ5Toolkits((toolkit, handlers) => {
      for (const name of Object.keys(toolkit.tools)) {
        if (registry.has(name)) throw Error(`Duplicate registration of ${name}.`);
        registry.set(name, { toolkit, handlers });
      }
      return Layer.empty;
    });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "agent-text-" }));
    const library = path.join(root, "sample", ".j5", "playbooks");
    yield* fs.makeDirectory(library, { recursive: true });
    yield* fs.makeDirectory(path.join(root, "empty"));
    yield* fs.writeFileString(
      path.join(library, "release-notes.yaml"),
      `title: Release notes
description: Draft release notes for a sample project.
steps:
  - id: draft
    title: Draft notes
    prompt: Summarize the changes in two paragraphs.
`,
    );
    const { stateDir } = yield* ServerConfig;
    yield* fs.makeDirectory(path.join(stateDir, "personas"), { recursive: true });
    yield* fs.writeFileString(
      path.join(stateDir, "personas", "release-writer.yaml"),
      toYaml({
        ...BUILT_IN_AGENT_PERSONAS.scout,
        id: "release-writer",
        displayName: "Release Writer",
        description: "Drafts release notes for a sample project.",
      }),
    );
    // Runs live in J5's ledger tables.
    yield* runJ5A2AMigrations();
    const captain = {
      environmentId: "environment:owner",
      threadId: "thread:captain",
      title: "Captain",
    };
    const crews = yield* Crews.AgentCrewInstanceService.pipe(Effect.provide(Crews.layer));
    yield* crews.recordHostSeat({
      threadId: "thread:writer",
      participantId: participantIdForThread("thread:writer"),
      crewInstanceId: "crew:release",
      crewDisplayName: "Release notes",
      seatName: "writer",
      captainEnvironmentId: captain.environmentId,
      captainParticipantId: participantIdForThread(captain.threadId),
      captainThreadId: captain.threadId,
      roster: [],
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const store = yield* makePlaybookStoreForTests;
    const projection = (id) => Effect.succeed(idleThreadProjection(liveThreadShell(id)));
    const threads = Layer.mock(ThreadManagementService)({
      getThreadShell: (id) => Effect.succeed(liveThreadShell(id)),
      getThreadProjection: projection,
      getThreadRecords: projection,
    });
    const services = Layer.mergeAll(
      threads,
      Layer.mock(LinkSessionService)({ holderOf: () => Effect.succeed(captain.environmentId) }),
      Layer.mock(PeerRegistryService)({ get: () => Effect.succeed({ inboundSession: "active" }) }),
      Layer.succeed(PlaybookStore, store),
      Layer.mock(ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(A2AHomeRegistrar)({
        getHomeForThread: (threadId) => Effect.fail(new A2AHomeNotFoundError({ threadId })),
      }),
      // The draft store's own checks are its tests'; the viewer shows the result's shape.
      Layer.mock(AgentPersonaDrafts)({
        propose: () =>
          Effect.succeed({
            draftId: "persona-draft-1",
            summary:
              'Edit persona release-writer:\n- Description: "Drafts release notes, briefly."',
            warnings: [],
          }),
      }),
      Layer.mock(PlaybookCrewRelay)({ current: (owner, runId) => store.current(owner, runId) }),
      artifactService.layer.pipe(Layer.provide(Layer.merge(artifacts, threads))),
    );
    const calls = [];
    for (const { tool, id, input, fixture } of examples) {
      const registered = registry.get(tool);
      // checkCoverage reports stale examples alongside any missing cases.
      if (!registered) continue;
      const linked = tool === "j5_playbook_holder";
      if (
        !linked &&
        !["j5_playbook", "j5_playbook_run", "j5_artifact", "j5_persona"].includes(tool)
      ) {
        throw Error(`${tool}/${id} needs a seeded handler fixture in record.mjs`);
      }
      const dependencies = Layer.mergeAll(
        services,
        Layer.mock(ProjectService)({
          getById: () =>
            Effect.succeedSome({
              workspaceRoot: path.join(root, fixture === "empty" ? "empty" : "sample"),
            }),
        }),
      );
      const handlers = HandlersLayer.layer(registered.handlers);
      const toolkit = yield* registered.toolkit.pipe(
        Effect.provide(handlers.pipe(Layer.provide(dependencies))),
      );
      const scope = {
        environmentId: "environment:sample",
        capabilities: new Set(fixture === "denied" ? [] : ["artifacts", "orchestration"]),
        issuedAt: 1,
        requestNamespace: "sample",
        thread: linked
          ? undefined
          : {
              threadId: "thread:sample",
              providerSessionId: "sample",
              providerInstanceId: "codex",
            },
        client: linked
          ? {
              linked: true,
              sessionId: "link:release",
              label: "Release team",
              access: "full-access",
              senderThread: captain,
            }
          : undefined,
      };
      const reply = yield* toolkit
        .handle(tool, input)
        .pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provide(dependencies),
          Effect.provideService(McpInvocationContext, scope),
        );
      // The two generated directory names are different on every run.
      const result = JSON.parse(
        JSON.stringify(reply.encodedResult, (_, value) =>
          typeof value === "string"
            ? value.replaceAll(root, "<fixture>").replaceAll(stateDir, "<state>")
            : value,
        ),
      );
      calls.push({ tool, id, input, error: reply.isFailure, result });
    }
    return { registry: Array.from(registry.keys()), recordings: calls };
  },
  Effect.scoped,
  Effect.provide(fixtures),
);

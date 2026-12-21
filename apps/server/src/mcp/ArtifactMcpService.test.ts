import { assert, describe, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ArtifactWorkspace } from "../j5/artifacts/ArtifactWorkspace.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import { ArtifactMcpService, layer } from "./ArtifactMcpService.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";

const projectId = ProjectId.make("project:artifact-mcp");
const threadId = ThreadId.make("thread:artifact-mcp");
const scope = (capabilities: McpInvocationScope["capabilities"]): McpThreadInvocationScope => ({
  environmentId: EnvironmentId.make("environment:artifact-mcp"),
  capabilities,
  issuedAt: 1,
  requestNamespace: "provider-session:artifact-mcp",
  thread: {
    threadId,
    providerSessionId: "provider-session:artifact-mcp",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
});

describe("ArtifactMcpService", () => {
  it.effect("shares project artifacts with every thread-scoped provider", () => {
    const list = vi.fn(() =>
      Effect.succeed([{ path: "plan.md", byteLength: 7, modifiedAt: null }]),
    );
    const read = vi.fn(
      ({ relativePath }: { readonly projectId: ProjectId; readonly relativePath: string }) =>
        Effect.succeed({
          path: relativePath,
          byteLength: 7,
          encoding: "utf8" as const,
          content: "# Plan\n",
        }),
    );
    const writeStub = (input: {
      readonly projectId: ProjectId;
      readonly relativePath: string;
      readonly content: string;
    }) => Effect.succeed({ path: input.relativePath, byteLength: 13, modifiedAt: null });
    const write = vi.fn(writeStub);
    const writeVersioned = vi.fn(writeStub);
    const dependencies = Layer.mergeAll(
      Layer.mock(ThreadManagementService)({
        getThreadProjection: () =>
          Effect.succeed({
            thread: { projectId, deletedAt: null },
          } as OrchestrationV2ThreadProjection),
      }),
      Layer.mock(ArtifactWorkspace)({ list, read, write, writeVersioned }),
    );

    return Effect.gen(function* () {
      const service = yield* ArtifactMcpService;
      const invocation = scope(new Set(["artifacts"]));

      assert.deepStrictEqual(yield* service.list(invocation, {}), {
        entries: [{ path: "plan.md", byteLength: 7, modifiedAt: null }],
        next_cursor: null,
        total: 1,
      });
      assert.equal((yield* service.read(invocation, "plan.md")).content, "# Plan\n");
      // The logicalPath write returns round-trips through read and write.
      assert.equal((yield* service.read(invocation, "artifacts/plan.md")).path, "plan.md");
      assert.deepStrictEqual(
        yield* service.write(invocation, { path: "diagrams/flow.svg", content: "<svg></svg>" }),
        {
          artifact: { path: "diagrams/flow.svg", byteLength: 13, modifiedAt: null },
          logicalPath: "artifacts/diagrams/flow.svg",
        },
      );
      assert.equal(
        (yield* service.write(invocation, { path: "artifacts/handoffs/next.md", content: "Next" }))
          .logicalPath,
        "artifacts/handoffs/next.md",
      );

      assert.deepStrictEqual(list.mock.calls, [[projectId]]);
      assert.deepStrictEqual(read.mock.calls, [
        [{ projectId, relativePath: "plan.md" }],
        [{ projectId, relativePath: "plan.md" }],
      ]);
      assert.deepStrictEqual(write.mock.calls, [
        [{ projectId, relativePath: "diagrams/flow.svg", content: "<svg></svg>" }],
      ]);
      assert.deepStrictEqual(writeVersioned.mock.calls, [
        [{ projectId, relativePath: "handoffs/next.md", content: "Next" }],
      ]);
    }).pipe(Effect.provide(layer.pipe(Layer.provide(dependencies))));
  });

  it.effect("pages the listing in path order and keeps only paths under a prefix", () => {
    const entry = (path: string) => ({ path, byteLength: 1, modifiedAt: null });
    const entries = [
      ...Array.from({ length: 150 }, (_, index) =>
        entry(`research/${String(index).padStart(3, "0")}.md`),
      ),
      ...Array.from({ length: 160 }, (_, index) =>
        entry(`test-reports/${String(index).padStart(3, "0")}.md`),
      ),
    ];
    const dependencies = Layer.mergeAll(
      Layer.mock(ThreadManagementService)({
        getThreadProjection: () =>
          Effect.succeed({
            thread: { projectId, deletedAt: null },
          } as OrchestrationV2ThreadProjection),
      }),
      Layer.mock(ArtifactWorkspace)({ list: () => Effect.succeed(entries) }),
    );

    return Effect.gen(function* () {
      const service = yield* ArtifactMcpService;
      const invocation = scope(new Set(["artifacts"]));
      const paths = (page: { readonly entries: ReadonlyArray<{ readonly path: string }> }) =>
        page.entries.map((listed) => listed.path);

      const first = yield* service.list(invocation, {});
      assert.equal(first.entries.length, 100);
      assert.deepStrictEqual([first.next_cursor, first.total], [100, 310]);

      const last = yield* service.list(invocation, { cursor: 300, limit: 50 });
      assert.deepStrictEqual(paths(last), paths({ entries: entries.slice(300) }));
      assert.equal(last.next_cursor, null);

      // The logical `artifacts/` form an agent got from a j5_artifact write narrows the same way.
      for (const prefix of ["test-reports/", "artifacts/test-reports/"]) {
        const reports = yield* service.list(invocation, { prefix, cursor: 150, limit: 20 });
        assert.deepStrictEqual(paths(reports), paths(last));
        assert.deepStrictEqual([reports.next_cursor, reports.total], [null, 160]);
      }
    }).pipe(Effect.provide(layer.pipe(Layer.provide(dependencies))));
  });

  it.effect("rejects credentials without artifact access", () => {
    const getThreadProjection = vi.fn(() => Effect.die("should not load"));
    const dependencies = Layer.mergeAll(
      Layer.mock(ThreadManagementService)({ getThreadProjection }),
      Layer.mock(ArtifactWorkspace)({}),
    );

    return Effect.gen(function* () {
      const service = yield* ArtifactMcpService;
      const error = yield* service.list(scope(new Set(["orchestration"])), {}).pipe(Effect.flip);
      assert.equal(error.code, "capability_denied");
      assert.equal(getThreadProjection.mock.calls.length, 0);
    }).pipe(Effect.provide(layer.pipe(Layer.provide(dependencies))));
  });
});

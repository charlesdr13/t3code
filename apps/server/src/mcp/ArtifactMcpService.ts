import {
  ARTIFACT_LIST_DEFAULT_LIMIT,
  ArtifactMcpFailure,
  type ArtifactContent,
  type ArtifactListInput,
  type ArtifactListPage,
  type ArtifactWriteInput,
  type ArtifactWriteResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ArtifactWorkspace } from "../j5/artifacts/ArtifactWorkspace.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";

export class ArtifactMcpService extends Context.Service<
  ArtifactMcpService,
  {
    readonly list: (
      scope: McpThreadInvocationScope,
      input: ArtifactListInput,
    ) => Effect.Effect<ArtifactListPage, ArtifactMcpFailure>;
    readonly read: (
      scope: McpThreadInvocationScope,
      path: string,
    ) => Effect.Effect<ArtifactContent, ArtifactMcpFailure>;
    readonly write: (
      scope: McpThreadInvocationScope,
      input: ArtifactWriteInput,
    ) => Effect.Effect<ArtifactWriteResult, ArtifactMcpFailure>;
  }
>()("t3/mcp/ArtifactMcpService") {}

const failure = (code: ArtifactMcpFailure["code"], message: string) =>
  new ArtifactMcpFailure({ code, message });

// write returns logicalPath "artifacts/<path>"; accept it back so cited paths round-trip.
const toArtifactPath = (path: string) =>
  path.startsWith("artifacts/") ? path.slice("artifacts/".length) : path;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const make = Effect.gen(function* () {
  const artifacts = yield* ArtifactWorkspace;
  const threadManagement = yield* ThreadManagementService;

  const projectIdFor = Effect.fn("ArtifactMcpService.projectIdFor")(function* (
    scope: McpThreadInvocationScope,
  ) {
    if (!scope.capabilities.has("artifacts")) {
      return yield* failure(
        "capability_denied",
        "This MCP credential does not grant artifact capabilities.",
      );
    }
    const threadId = scope.thread.threadId;
    const projection = yield* threadManagement
      .getThreadProjection(threadId)
      .pipe(
        Effect.mapError((error) =>
          error._tag === "OrchestratorProjectionError"
            ? failure("thread_not_found", `Thread '${threadId}' was not found.`)
            : failure(
                "operation_failed",
                `Unable to read thread '${threadId}': ${errorMessage(error)}`,
              ),
        ),
      );
    if (projection.thread.deletedAt !== null) {
      return yield* failure("thread_not_found", `Thread '${threadId}' was not found.`);
    }
    return projection.thread.projectId;
  });

  const mapWorkspaceError = Effect.mapError((error: unknown) =>
    failure("operation_failed", errorMessage(error)),
  );

  return ArtifactMcpService.of({
    list: Effect.fn("ArtifactMcpService.list")(function* (scope, input) {
      const projectId = yield* projectIdFor(scope);
      const listed = yield* artifacts.list(projectId).pipe(mapWorkspaceError);
      // Agents pass back the logical `artifacts/...` path that a j5_artifact write returns.
      const prefix = input.prefix?.replace(/^artifacts\//, "") ?? "";
      const matching = listed.filter((entry) => entry.path.startsWith(prefix));
      const cursor = input.cursor ?? 0;
      const entries = matching.slice(cursor, cursor + (input.limit ?? ARTIFACT_LIST_DEFAULT_LIMIT));
      const end = cursor + entries.length;
      return {
        entries,
        next_cursor: end < matching.length ? end : null,
        total: matching.length,
      };
    }),
    read: Effect.fn("ArtifactMcpService.read")(function* (scope, path) {
      const projectId = yield* projectIdFor(scope);
      return yield* artifacts
        .read({ projectId, relativePath: toArtifactPath(path) })
        .pipe(mapWorkspaceError);
    }),
    write: Effect.fn("ArtifactMcpService.write")(function* (scope, input) {
      const projectId = yield* projectIdFor(scope);
      const relativePath = toArtifactPath(input.path);
      // J5: saved-agent handoffs keep every version inside the one file; other artifacts overwrite.
      const writeArtifact = relativePath.replaceAll("\\", "/").startsWith("handoffs/")
        ? artifacts.writeVersioned
        : artifacts.write;
      const artifact = yield* writeArtifact({
        projectId,
        relativePath,
        content: input.content,
      }).pipe(mapWorkspaceError);
      return { artifact, logicalPath: `artifacts/${artifact.path}` };
    }),
  });
});

export const layer = Layer.effect(ArtifactMcpService, make);

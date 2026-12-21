import { ArtifactMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { ArtifactMcpService } from "../../ArtifactMcpService.ts";
import { McpInvocationContext, requireThreadScope } from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { type ArtifactInput, ArtifactToolkit } from "./tools.ts";

/** Artifacts belong to the calling thread's project, so every action here needs a thread caller. */
const callerScope = McpInvocationContext.pipe(
  Effect.flatMap((scope) => requireThreadScope(scope, "j5_artifact")),
);

const handlers = {
  j5_artifact: McpToolAccess.either(
    (input: ArtifactInput) => input.action !== "write",
    McpToolAccess.readsAsCaller((input: ArtifactInput) =>
      Effect.gen(function* () {
        const scope = yield* callerScope;
        const service = yield* ArtifactMcpService;
        if (input.action === "read") return yield* service.read(scope, input.path);
        if (input.action === "write")
          return yield* new ArtifactMcpFailure({ code: "invalid_request", message: "Not a read." });
        const { action: _action, ...page } = input;
        return yield* service.list(scope, page);
      }),
    ),
    McpToolAccess.actsAsCaller((input: ArtifactInput) =>
      Effect.gen(function* () {
        const scope = yield* callerScope;
        const service = yield* ArtifactMcpService;
        if (input.action !== "write")
          return yield* new ArtifactMcpFailure({
            code: "invalid_request",
            message: "Not a write.",
          });
        return yield* service.write(scope, { path: input.path, content: input.content });
      }),
    ),
  ),
} satisfies McpToolAccess.Handlers<typeof ArtifactToolkit.tools>;

export const layer = McpToolAccess.toLayer(ArtifactToolkit, handlers);

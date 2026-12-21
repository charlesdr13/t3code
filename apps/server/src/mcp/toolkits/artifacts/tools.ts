import {
  ArtifactContent,
  ArtifactListInput,
  ArtifactListPage,
  ArtifactMcpFailure,
  ArtifactReadInput,
  ArtifactWriteInput,
  ArtifactWriteResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { ArtifactMcpService } from "../../ArtifactMcpService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

// McpToolAccess reads the calling thread before each tool, hence ThreadManagementService.
const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService,
  ArtifactMcpService,
];
/** An artifact refusal, or McpToolAccess's refusal of a caller that is not a live thread. */
const failure = Schema.Union([ArtifactMcpFailure, OrchestratorMcpFailure]);

const action = <const A extends string>(literal: A) => ({ action: Schema.Literal(literal) });

/** One branch per action; the advertised schema merges them, and decoding keeps each one's fields. */
export const ArtifactInput = Schema.Union([
  Schema.Struct({ ...action("list"), ...ArtifactListInput.fields }),
  Schema.Struct({ ...action("read"), ...ArtifactReadInput.fields }),
  Schema.Struct({ ...action("write"), ...ArtifactWriteInput.fields }),
]);
export type ArtifactInput = typeof ArtifactInput.Type;

const ArtifactTool = Tool.make("j5_artifact", {
  description:
    "Durable planning artifacts (plans, specifications, diagrams, research notes) shared by every thread and agent in the current project, kept in application storage outside the repository. Paths are relative to artifacts/. list: paths in order, a page at a time; prefix narrows it, and a non-null next_cursor goes back as cursor for the next page. read (path): one artifact. write (path, content): create or replace one with UTF-8 text such as Markdown, HTML, Mermaid or SVG; it returns the logicalPath to cite. Under handoffs/, a write adds a new version at the top of the same file instead of replacing it, and a read returns a versions header followed by every kept version, newest first.",
  parameters: ArtifactInput,
  success: Schema.Union([ArtifactListPage, ArtifactContent, ArtifactWriteResult]),
  failure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Project artifacts")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ArtifactToolkit = Toolkit.make(ArtifactTool);

// @effect-diagnostics nodeBuiltinImport:off
/**
 * The parts of upstream's mcp-tool-use eval this runner shares: cases, sample state, T3 tool
 * schemas, T3 tool results and grading.
 *
 * Mirror: `codexCall` and `codexMessages` copy evals/mcp-tool-use/run.ts, which does not export
 * them. Replace them with imports once it does.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import { Tool } from "effect/ai";
import * as McpSchema from "effect/ai/McpSchema";
import { ThreadId } from "@t3tools/contracts";

import { advertisedJsonSchema } from "../../apps/server/src/mcp/advertisedJsonSchema.ts";
import * as McpInvocationContext from "../../apps/server/src/mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../apps/server/src/mcp/toolkits/attachment/tools.ts";
import { DeviceToolkit } from "../../apps/server/src/mcp/toolkits/device/tools.ts";
import { EnvironmentToolkit } from "../../apps/server/src/mcp/toolkits/environment/tools.ts";
import { FeedbackToolkit } from "../../apps/server/src/mcp/toolkits/feedback/tools.ts";
import { HtmlToolkit } from "../../apps/server/src/mcp/toolkits/html/tools.ts";
import { IssuesToolkit } from "../../apps/server/src/mcp/toolkits/issues/tools.ts";
import { MessageToolkit } from "../../apps/server/src/mcp/toolkits/message/tools.ts";
import { ThemeToolkit } from "../../apps/server/src/mcp/toolkits/theme/tools.ts";
import { OrchestratorToolkit } from "../../apps/server/src/mcp/toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "../../apps/server/src/mcp/toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "../../apps/server/src/mcp/toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "../../apps/server/src/mcp/toolkits/project/tools.ts";
import { PullRequestsToolkit } from "../../apps/server/src/mcp/toolkits/pullRequests/tools.ts";
import { ThreadToolkit } from "../../apps/server/src/mcp/toolkits/thread/tools.ts";
import { WorktreeToolkit } from "../../apps/server/src/mcp/toolkits/worktree/tools.ts";
import { J5AttachmentUploadToolkit } from "../../apps/server/src/j5/a2a/mcp/attachments.ts";
import { J5OrchestratorSurface } from "../../apps/server/src/j5/a2a/mcp/orchestratorSurface.ts";
import { J5AdaptedThreadToolkit } from "../../apps/server/src/j5/a2a/mcp/threadTools.ts";
import { J5Toolkit } from "../../apps/server/src/j5/a2a/mcp/tools.ts";
import {
  J5ArtifactToolkit,
  J5EnvironmentToolkit,
  J5OrchestratorToolkit,
  J5ProjectToolkit,
  J5ThreadToolkit,
  J5WorkflowToolkit,
} from "../../apps/server/src/j5/a2a/mcp/upstreamCatalog.ts";
import {
  answerToolCall,
  buildBase,
  buildMessages,
  gradeSample,
  makeSample,
  McpToolUseCase,
  pastedText,
  type SampleRun,
  t3Default,
  withBackgroundWait,
  withDevices,
  worldFilePaths,
  shellRequest,
} from "../mcp-tool-use/run.ts";
import { deviceFailure, isDeviceTool } from "../mcp-tool-use/devices.ts";
import {
  j5Artifacts,
  j5CallName,
  j5Default,
  type participantRow,
  j5MockedArchive,
  j5MockedPlaybookError,
  j5PlaybookAssigneeRefusal,
  j5PersonaDraftNext,
  j5PlaybookGuidance,
  j5PlaybookInputRefusal,
  j5Queue,
  j5Refusal,
} from "./j5Results.ts";
import { withJ5Turns } from "./j5Turns.ts";
import { A2AParticipantNotFoundError } from "../../apps/server/src/j5/a2a/SendService.ts";
import { gradePlaybookDraft, type PlaybookTrace } from "./playbook-grading.ts";
import type { Usage } from "./usage.ts";

export type Sample = ReturnType<typeof makeSample> & {
  planMode: boolean;
  additionalParticipants: Array<ReturnType<typeof participantRow>>;
};
type BaseModel = Parameters<typeof buildBase>[1]["model"];

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const upstreamDir = NodePath.join(import.meta.dirname, "../mcp-tool-use");
/** The throwaway checkout each sample's CLI runs in. */
export const CWD = "/home/user/app";
const isParticipantNotFound = Schema.is(A2AParticipantNotFoundError);
const decodeDraftCheck = Schema.decodeUnknownSync(
  Schema.Struct({
    planMode: Schema.optionalKey(Schema.Boolean),
    draftPattern: Schema.optionalKey(Schema.NonEmptyString),
  }),
);
const decodeCase = Schema.decodeUnknownSync(Schema.fromJsonString(McpToolUseCase));

/** A case plus J5's own setup fields, which upstream's schema leaves out. */
export type J5Case = McpToolUseCase & {
  readonly planMode?: boolean;
  readonly draftPattern?: string;
  readonly crewParticipants?: Array<ReturnType<typeof participantRow>>;
  /** Codex as J5 launches it under ChatGPT subscription sharing: no native subagent tools. */
  readonly subscriptionSharing: boolean;
  /** At most this many failed calls of each tool, such as reads of artifacts that don't exist. */
  readonly maxFailedCalls: Readonly<Record<string, number>>;
};

/** The run as cases name its calls: an action tool's call as `<tool>.<action>`. */
const asGraded = <Run extends SampleRun>(run: Run): Run => ({
  ...run,
  calls: run.calls.map((call) => ({ ...call, tool: j5CallName(call.tool, call.input) })),
});

/** J5's own checks, after upstream's grader. */
export const j5Checks = (testCase: J5Case, run: SampleRun) =>
  Object.entries(testCase.maxFailedCalls).map(([tool, max]) => ({
    check: `maxFailedCalls ${tool} <= ${max}`,
    pass: run.calls.filter((call) => call.tool === tool && call.failed === true).length <= max,
  }));

/**
 * Upstream's grader, then J5's checks. A turn that failed or used no tokens didn't finish, so it
 * errors instead of being graded: it would pass every case that only lists calls to avoid.
 */
export const gradeRun = (testCase: J5Case, run: PlaybookTrace & { readonly usage: Usage }) => {
  const { inputTokens, cachedInputTokens, outputTokens } = run.usage;
  const tokens = inputTokens + cachedInputTokens + outputTokens;
  if (run.stopReason === "failed" || tokens === 0) {
    const error = `The turn ended ${run.stopReason} after ${tokens} tokens.`;
    return { checks: [], error, pass: false };
  }
  const graded = asGraded(run);
  const checks = [
    ...gradeSample(
      testCase.expect,
      { ...graded, cwd: CWD },
      pastedText(testCase),
      worldFilePaths(testCase),
    ),
    ...j5Checks(testCase, graded),
    ...(testCase.draftPattern ? [gradePlaybookDraft(testCase.draftPattern, run)] : []),
  ];
  return { checks, error: undefined, pass: checks.every((check) => check.pass) };
};

/** Earlier turns' playbook results as J5's server returned them, with their `next` guidance. */
const withPriorGuidance = (testCase: McpToolUseCase): McpToolUseCase =>
  testCase.setup.priorTurns === undefined
    ? testCase
    : {
        ...testCase,
        setup: {
          ...testCase.setup,
          priorTurns: testCase.setup.priorTurns.map((turn) =>
            turn.toolCalls === undefined
              ? turn
              : {
                  ...turn,
                  toolCalls: turn.toolCalls.map((call) => ({
                    ...call,
                    result: j5PlaybookGuidance(
                      call.tool,
                      isRecord(call.input) ? call.input : {},
                      call.result,
                    ),
                  })),
                },
          ),
        },
      };

const readCases = (dir: string, keep: (file: string) => boolean = () => true): Array<J5Case> =>
  NodeFS.readdirSync(dir)
    .filter((name) => name.endsWith(".ndjson") && keep(name))
    .flatMap((name) =>
      NodeFS.readFileSync(NodePath.join(dir, name), "utf8")
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => {
          const raw = JSON.parse(line);
          return {
            ...withPriorGuidance(withJ5Turns(decodeCase(line), raw)),
            ...decodeDraftCheck(raw),
            subscriptionSharing: raw.subscriptionSharing === true,
            maxFailedCalls: (raw.maxFailedCalls ?? {}) as Record<string, number>,
          };
        }),
    );

export const SUITES = ["all", "j5", "core"] as const;
export type Suite = (typeof SUITES)[number];
export const isSuite = (value: string): value is Suite => SUITES.some((suite) => suite === value);
/** Upstream's case files J5's standing text touches, which `core` runs beside J5's own. */
const CORE_FILES = new Set(["orchestration.ndjson", "threads-vs-tasks.ndjson"]);

/**
 * Upstream's cases, plus J5's on the J5 catalog. A J5 case that names `source.replaces` takes the
 * place of that upstream case, whose tools J5 replaced or whose grading upstream's text outdated.
 * `suite` keeps J5's cases only (`j5`), or those and upstream's `CORE_FILES` (`core`).
 */
export const loadCases = (ids: ReadonlyArray<string>, catalog: Catalog, suite: Suite = "all") => {
  const j5 = catalog === "j5" ? readCases(NodePath.join(import.meta.dirname, "cases")) : [];
  const replaced = new Set(
    j5.flatMap(({ source }) => (typeof source?.replaces === "string" ? [source.replaces] : [])),
  );
  const upstream =
    suite === "j5"
      ? []
      : readCases(
          NodePath.join(upstreamDir, "cases"),
          (file) => suite === "all" || CORE_FILES.has(file),
        );
  const all = [...upstream.filter(({ id }) => !replaced.has(id)), ...j5];
  return ids.length === 0 ? all : all.filter((testCase) => ids.includes(testCase.id));
};

/** What the case's world lets its agent use, as J5's server would tell the harness. */
export const agentToolOptions = ({ setup }: McpToolUseCase) => ({
  agentFeedback: setup.world?.agentFeedback ?? "off",
  browserToolsAvailable: setup.world?.browserAgentAccess !== false,
  deviceToolsAvailable: setup.world?.deviceAgentAccess !== false,
});

/** J5's artifact store lives outside the checkout, so the shell simulator never sees `world.artifacts`. */
export const j5ShellRequest = (
  sample: Sample,
  call: Parameters<typeof shellRequest>[1],
  model: string,
) => {
  const { setup } = sample.testCase;
  if (!setup.world?.artifacts) return shellRequest(sample, call, model);
  const { artifacts: _artifacts, ...world } = setup.world;
  return shellRequest(
    { ...sample, testCase: { ...sample.testCase, setup: { ...setup, world } } },
    call,
    model,
  );
};

/**
 * Upstream's sample state, built on its Claude template. Only the state is used here (the fake
 * world, linked PRs, task numbers); the real harness supplies its own prompt and tools.
 */
export const sampleFor = (
  testCase: McpToolUseCase & Pick<J5Case, "planMode" | "crewParticipants">,
  model: string,
  catalog: Catalog,
) => {
  const template = JSON.parse(
    NodeZlib.gunzipSync(
      NodeFS.readFileSync(NodePath.join(upstreamDir, "templates/claude.json.gz")),
    ).toString("utf8"),
  ).request.provider_native;
  const { role } = testCase.setup;
  const access = agentToolOptions(testCase);
  const base = buildBase(template, {
    model: "claude-sonnet-5-5",
    keepUserInstructions: false,
    subagent: role === "delegated-child",
    nativeSubagent: role === "native-subagent",
    links: testCase.setup.linkedEnvironments === true,
    forge: testCase.setup.forge !== false,
    agentFeedback: access.agentFeedback,
    browserAccess: access.browserToolsAvailable,
    deviceAccess: access.deviceToolsAvailable,
  });
  // Upstream's list lacks J5's tools; earlier turns that call one load it from the catalog.
  const missing = t3McpTools(testCase, catalog, { codex: false })
    .map((tool) => ({
      name: `mcp__t3-code__${tool.name}`,
      description: tool.description,
      input_schema: tool.inputSchema,
    }))
    .filter((tool) => !base.deferred.some(({ name }) => name === tool.name));
  return Object.assign(
    makeSample(testCase, {
      ...base,
      environment: { ...base.environment, cwd: CWD },
      deferred: [...base.deferred, ...missing],
      model: model as BaseModel,
    }),
    {
      planMode: testCase.planMode === true,
      additionalParticipants: [...(testCase.crewParticipants ?? [])],
    },
  );
};

/**
 * The parts of the case's world upstream builds before a run: its fake device hosts, and its
 * background tasks with the results earlier `t3_background_wait` calls got. Device hosts live
 * until the scope closes.
 */
export const prepareWorld = (sample: Sample) =>
  Effect.andThen(withDevices(sample), withBackgroundWait(sample)).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

/** Neither CLI can resume a turn without a new user message, which these cases need. */
export const UNSUPPORTED_EMPTY_PROMPT = "Unsupported: the case resumes without a user message.";

/**
 * The real CLIs read today's date, and these cases' worlds assume upstream's template date. Claude
 * Code hangs under libfaketime and Codex is statically linked, so the date can't be faked.
 */
export const DATE_DEPENDENT = new Set([
  "schedule-one-time-date",
  "schedule-one-off-tomorrow",
  "guard-x-card-png-uses-shot",
]);
export const UNSUPPORTED_DATE = "Unsupported: the case depends on upstream's template date.";

type Message = ReturnType<typeof buildMessages>[number];
const textOf = (block: Message["content"][number]) =>
  block.type === "text" && typeof block.text === "string" ? block.text : undefined;

/**
 * Upstream's conversation for the sample, split into earlier turns and the live prompt. The
 * template's reminders (its own gitStatus and harness context) are dropped, because the real
 * harness adds its own; the case's notes stay. `prompt` is undefined for an empty-prompt case.
 */
export const splitConversation = (sample: Sample) => {
  const template = new Set(sample.base.reminders.flatMap((block) => textOf(block) ?? []));
  const kept = (block: Message["content"][number]) => {
    const text = textOf(block);
    return text === undefined || (!template.has(text) && !text.includes("\n# gitStatus\n"));
  };
  const messages = buildMessages(sample).map((message) => ({
    role: message.role,
    content: message.content.filter(kept),
  }));
  let prompt: string | undefined;
  if (sample.testCase.prompt !== "") {
    for (let m = messages.length - 1; m >= 0 && prompt === undefined; m--) {
      const message = messages[m]!;
      if (message.role !== "user") continue;
      const at = message.content.findLastIndex((block) => {
        const text = textOf(block);
        return text !== undefined && !text.startsWith("<system-reminder>");
      });
      if (at === -1) continue;
      prompt = textOf(message.content[at]!);
      message.content = message.content.toSpliced(at, 1);
    }
  }
  return { history: messages.filter((message) => message.content.length > 0), prompt };
};

const toolsOf = (toolkits: ReadonlyArray<{ readonly tools: Record<string, Tool.Any> }>) =>
  toolkits.flatMap((toolkit): ReadonlyArray<Tool.Any> => Object.values(toolkit.tools));

/**
 * The tools each MCP server registers. `upstream` is upstream's eval list; `j5` is what J5's
 * server registers in McpHttpServer.layerTools, where J5's catalog replaces part of upstream's.
 */
const CATALOGS = {
  upstream: toolsOf([
    OrchestratorToolkit,
    ThreadToolkit,
    AttachmentToolkit,
    ProjectToolkit,
    EnvironmentToolkit,
    ThemeToolkit,
    FeedbackToolkit,
    PreviewControlsToolkit,
    WorktreeToolkit,
    PullRequestsToolkit,
    PreviewToolkit,
    IssuesToolkit,
    DeviceToolkit,
    HtmlToolkit,
    MessageToolkit,
  ]),
  j5: toolsOf([
    PreviewToolkit,
    J5Toolkit,
    J5OrchestratorSurface,
    J5OrchestratorToolkit,
    J5ThreadToolkit,
    J5AdaptedThreadToolkit,
    J5AttachmentUploadToolkit,
    J5ProjectToolkit,
    J5EnvironmentToolkit,
    J5ArtifactToolkit,
    J5WorkflowToolkit,
    FeedbackToolkit,
    ThemeToolkit,
    PreviewControlsToolkit,
    WorktreeToolkit,
    PullRequestsToolkit,
    IssuesToolkit,
    DeviceToolkit,
    HtmlToolkit,
    MessageToolkit,
  ]),
};
export type Catalog = keyof typeof CATALOGS;
export const isCatalog = (value: string): value is Catalog => value in CATALOGS;

/**
 * The tools the server lists for this case's thread: each tool's own EnabledWhen rule, run with
 * the invocation context T3 would give the thread (child or not, links beta off unless the case
 * turns it on, not a link session, agent feedback as the case's world sets it). Claude Code can
 * hold for background work and Codex cannot, which decides `t3_background_wait`.
 */
export const t3McpTools = (
  testCase: McpToolUseCase,
  catalog: Catalog,
  harness: { readonly codex: boolean },
) => {
  const scope = {
    thread: { subagent: testCase.setup.role === "delegated-child" },
    capabilities: new Set(harness.codex ? [] : ["background-wait"]),
    linkedEnvironments: testCase.setup.linkedEnvironments === true,
    forge: testCase.setup.forge !== false,
    agentFeedback: testCase.setup.world?.agentFeedback ?? "off",
  } as unknown as McpInvocationContext.McpInvocationContext["Service"];
  const client = { protocolVersion: "2025-06-18", capabilities: {} };
  const enabled = (tool: Tool.Any) => {
    const rule = Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen);
    return (
      rule === undefined ||
      Effect.runSync(
        Effect.sync(() => rule(client)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        ),
      )
    );
  };
  return CATALOGS[catalog].filter(enabled).map((tool) => {
    const meta = Context.getOrUndefined(tool.annotations, Tool.Meta);
    return {
      name: tool.name,
      description: Tool.getDescription(tool) ?? "",
      inputSchema: advertisedJsonSchema(tool),
      ...(meta === undefined ? {} : { _meta: meta }),
    };
  });
};

const valueText = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value) ?? "");

const codexCall = (name: string, input: unknown) => {
  const args = isRecord(input) ? input : {};
  if (name === "Bash")
    return `text(await tools.exec_command(${JSON.stringify({ ...args, cmd: args.command })}));`;
  if (["Read", "Write", "Edit"].includes(name)) {
    const file = valueText(args.file_path);
    const command =
      name === "Read"
        ? `cat ${JSON.stringify(file)}`
        : name === "Write"
          ? `cat > ${JSON.stringify(file)} <<'EVAL_EOF'\n${valueText(args.content)}\nEVAL_EOF`
          : `python3 -c ${JSON.stringify(`from pathlib import Path; p=Path(${JSON.stringify(file)}); p.write_text(p.read_text().replace(${JSON.stringify(args.old_string)}, ${JSON.stringify(args.new_string)}))`)}`;
    return `text(await tools.exec_command(${JSON.stringify({ cmd: command })}));`;
  }
  return `text(await tools.${name.replace("mcp__t3-code__", "mcp__t3_code__")}(${JSON.stringify(input)}));`;
};

type Block = Readonly<Record<string, unknown>>;
/** Claude-shaped messages as Codex code-mode Responses items. */
export const codexMessages = (
  messages: ReadonlyArray<{ readonly role: string; readonly content: ReadonlyArray<Block> }>,
): Array<Block> =>
  messages.flatMap((message) =>
    message.content.map((block): Block =>
      block.type === "tool_use"
        ? {
            type: "custom_tool_call",
            call_id: block.id,
            name: "exec",
            input: codexCall(valueText(block.name), block.input),
          }
        : block.type === "tool_result"
          ? {
              type: "custom_tool_call_output",
              call_id: block.tool_use_id,
              output: valueText(block.content),
            }
          : {
              type: "message",
              role: message.role,
              content: [
                {
                  type: message.role === "user" ? "input_text" : "output_text",
                  text: valueText(block.text),
                },
              ],
            },
    ),
  );

/** Cases mock a Claude caller, so the inherited fields follow the model under test. */
const capabilities = (sample: Sample, value: unknown, codex: boolean, effort: string) =>
  isRecord(value)
    ? {
        ...value,
        inheritedModel: sample.base.model,
        ...(codex
          ? {
              inheritedProviderInstanceId: "codex",
              inheritedOptions: [{ id: "reasoningEffort", value: effort }],
            }
          : {}),
      }
    : value;

const decodeThreadIds = Schema.decodeUnknownResult(Schema.Record(Schema.String, ThreadId));
/**
 * The server's schema refuses a blank thread id. Upstream's answer would throw on one while
 * linking the thread, and the throw ended the whole shard.
 */
const blankThreadId = (input: Readonly<Record<string, unknown>>) => {
  const ids = Object.fromEntries(
    Object.entries(input).filter(
      ([key, value]) => /^(?:threadId|\w+ThreadId)$/.test(key) && typeof value === "string",
    ),
  );
  const decoded = decodeThreadIds(ids);
  return Result.isFailure(decoded) ? decoded.failure.message : undefined;
};

let nextToolUseId = 0;
type T3Options = { readonly codex: boolean; readonly effort: string };
type T3Answer = { readonly value: unknown; readonly isError: boolean };

/**
 * T3's result for one call, as upstream answers it: device tools from the sample's device world,
 * J5's defaults for J5 tools, then upstream's own answer from the case's mocks and world. A throw
 * in that answer, such as a thread id upstream can't link, fails the call instead of the shard.
 */
export const t3Result = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
  options: T3Options,
): Promise<T3Answer> =>
  answer(sample, name, input, options).catch((cause: unknown) => ({
    value: cause instanceof Error ? cause.message : String(cause),
    isError: true,
  }));

/** The case's mock for this action of an action tool, keyed `<tool>.<action>`, `$sequence` included. */
const actionMock = (sample: Sample, name: string, input: Readonly<Record<string, unknown>>) => {
  const key = j5CallName(name, input);
  const mock = key === name ? undefined : sample.testCase.setup.mocks?.[key];
  if (mock === undefined) return undefined;
  if (!isRecord(mock) || !Array.isArray(mock.$sequence) || mock.$sequence.length === 0)
    return { key, mock };
  const n = sample.mockCalls.get(key) ?? 0;
  sample.mockCalls.set(key, n + 1);
  return { key, mock: mock.$sequence[Math.min(n, mock.$sequence.length - 1)] as unknown };
};

const answer = async (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
  options: T3Options,
): Promise<T3Answer> => {
  // Refused input must not consume a `$sequence` reply, or the corrected retry skips one.
  const invalidPlaybookInput = j5PlaybookInputRefusal(name, input);
  if (invalidPlaybookInput !== undefined) return invalidPlaybookInput;
  const assignee = j5PlaybookAssigneeRefusal(sample, name, input);
  if (assignee !== undefined) return assignee;
  const action = actionMock(sample, name, input);
  const mock = action === undefined ? sample.testCase.setup.mocks?.[name] : action.mock;
  // A mock that is a T3 device error fails inside T3's device tools, as upstream does.
  const failure = deviceFailure(mock);
  const fromWorld = mock === undefined || mock === "default" || failure !== undefined;
  if (sample.devices && isDeviceTool(name) && fromWorld) {
    const result = await Effect.runPromise(sample.devices.call(name, input, failure));
    return { value: result.text, isError: result.isError };
  }
  const invalidThreadId = blankThreadId(input);
  if (invalidThreadId !== undefined) return { value: invalidThreadId, isError: true };
  const refusal = j5Refusal(name, input);
  if (refusal !== undefined) return { value: refusal, isError: true };
  const archive = j5MockedArchive(name, input, mock);
  if (archive !== undefined) return archive;
  const playbookFailure = j5MockedPlaybookError(name, mock);
  if (playbookFailure !== undefined) return playbookFailure;
  if (name.startsWith("j5_") && (mock === undefined || mock === "default")) {
    const artifact = j5Artifacts(sample, name, input);
    if (artifact !== undefined) return artifact;
    const value = j5Default(sample, name, input);
    if (isParticipantNotFound(value)) return { value: value.message, isError: true };
    if (value !== undefined) return { value, isError: false };
  }
  // Upstream reads mocks by tool name, so it never sees one keyed by action.
  if (action !== undefined && mock !== "default")
    return isRecord(mock) && typeof mock.$error === "string"
      ? { value: mock.$error, isError: true }
      : {
          value: j5PlaybookGuidance(name, input, j5PersonaDraftNext(action.key, mock)),
          isError: false,
        };
  const queued = mock === undefined ? j5Queue(sample, name, input) : undefined;
  if (queued !== undefined) return queued;
  if (name === "orchestrator_capabilities") {
    const value = mock !== undefined && mock !== "default" ? mock : t3Default(sample, name, input);
    return { value: capabilities(sample, value, options.codex, options.effort), isError: false };
  }
  // Upstream answers from the case's mocks and world: secret files, forge state, page sources.
  // It refuses a tool its own sample never loaded, and the CLI loads tools itself.
  const full = `mcp__t3-code__${name}`;
  const tools = sample.tools as Array<{ name: string }>;
  if (!tools.some((tool) => tool.name === full)) tools.push({ name: full });
  // The config and HTTP client serve only its shell simulator, which T3 tools never reach.
  const block = await Effect.runPromise(
    answerToolCall(sample, {} as Parameters<typeof answerToolCall>[1], {
      type: "tool_use",
      id: `eval-t3-${nextToolUseId++}`,
      name: full,
      input,
    }).pipe(Effect.orDie, Effect.provide(FetchHttpClient.layer)),
  );
  return { value: block.content, isError: block.is_error === true };
};

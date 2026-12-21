import {
  PlaybookDiscovery,
  PlaybookError,
  PlaybookReadResponse,
  PlaybookStepResponse,
  PlaybookSaveRequest,
  PlaybookReviseRequest,
  PlaybookSaveResponse,
  PLAYBOOK_MAX_BYTES,
  PLAYBOOK_MAX_STEPS,
} from "@t3tools/contracts/j5";
import { isAgentPersonaAuthorityPolicy, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { McpSchema, Tool } from "effect/ai";
import {
  hiddenFromOutsideClients,
  McpInvocationContext,
  requireThreadScope,
} from "../../mcp/McpInvocationContext.ts";
import { actsAsThreadCaller, readsAsThreadCaller, spawnAndBrief } from "../a2a/mcp/outsideAgent.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import { ProjectService } from "../../project/ProjectService.ts";
import { PlaybookCrewRelay } from "./PlaybookCrewRelay.ts";
import { PlaybookStore, playbookError, type PlaybookMutation } from "./PlaybookStore.ts";
import { mapAgentPersonaPolicy } from "../agents/agentPersonas.ts";
import { turnMessage } from "./turnMessage.ts";
import { readCaller } from "../../mcp/threadAccess.ts";
import { playbookWorkspaceRoot } from "./workspace.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import { runGuidance } from "./runGuidance.ts";

const Text = Schema.String.check(Schema.isNonEmpty());
const Summary = Text.check(Schema.isMaxLength(8000));
const name = PlaybookSaveRequest.fields.name;
const change = { runId: Schema.optionalKey(Text), client_request_id: Text };
const step = { ...change, expectedStepId: Text };
const action = <const A extends string>(literal: A) => ({ action: Schema.Literal(literal) });

/** One branch per action; the advertised schema merges them, and decoding keeps each one's fields. */
const PlaybookInput = Schema.Union([
  Schema.Struct(action("list")),
  Schema.Struct({ ...action("read"), name }),
  Schema.Struct({ ...action("save"), ...PlaybookSaveRequest.fields }),
  Schema.Struct({
    ...action("start"),
    name,
    client_request_id: Text,
    assignee: Schema.optionalKey(Text),
  }),
]);
const PlaybookRunInput = Schema.Union([
  Schema.Struct({ ...action("current"), runId: Schema.optionalKey(Text) }),
  Schema.Struct({
    ...action("next"),
    ...step,
    assignee: Schema.optionalKey(Text),
    summary: Schema.optionalKey(Summary),
  }),
  Schema.Struct({ ...action("back"), ...step, assignee: Schema.optionalKey(Text) }),
  Schema.Struct({ ...action("assign"), ...step, assignee: Schema.optionalKey(Text) }),
  Schema.Struct({
    ...action("revise"),
    ...step,
    steps: PlaybookReviseRequest.fields.steps,
    basis: PlaybookReviseRequest.fields.basis,
    stepId: Schema.optionalKey(Text),
    assignee: Schema.optionalKey(Text),
  }),
  Schema.Struct({ ...action("complete"), ...step, summary: Schema.optionalKey(Summary) }),
  Schema.Struct({ ...action("cancel"), ...change }),
]);
type PlaybookInput = typeof PlaybookInput.Type;
type PlaybookRunInput = typeof PlaybookRunInput.Type;

/** A run's state with `next`, the owner's guidance for it. */
export const PlaybookRunResult = Schema.Struct({
  ...PlaybookStepResponse.fields,
  next: Schema.optionalKey(Schema.String),
});
// McpToolAccess reads the calling thread before each tool, hence ThreadManagementService.
const dependencies = [
  McpInvocationContext,
  ThreadManagementService,
  PlaybookStore,
  PlaybookCrewRelay,
  ProjectService,
];
/** A playbook's own refusal, or McpToolAccess's refusal of a caller that is not a live thread. */
const Failure = Schema.Union([PlaybookError, OrchestratorMcpFailure]);
const RETRIES =
  " Reuse client_request_id only to retry the same call; a retry returns live progress without moving again.";

export const playbookTools = [
  Tool.make("j5_playbook", {
    description:
      "Saved playbooks in this environment's library and the calling workspace. list: each playbook and its steps; an invalid one carries an issue, and warnings flag required personas that may block a step. read: one definition with its step prompts and digest; it starts nothing. save: write YAML to the environment library only after an Owner approves the full draft in a new chat turn; owner_required means leave the draft for an Owner. To edit a library playbook, pass expectedDigest from read. For a team-folder playbook, warn that a library copy hides later team updates and removing it restores the team version, then pass overrideFolder: true without expectedDigest. " +
      `YAML: title, description and 1-${PLAYBOOK_MAX_STEPS} steps, each with a unique stable id, title and prompt, and optionally persona (a persona id) or approval: required; no aliases; at most ${PLAYBOOK_MAX_BYTES / 1024} KiB. ` +
      "Identical saves are safe retries. start: run the named playbook, owned by this thread, with a fresh client_request_id; assignee hands the first step to an eligible agent. A scheduled turn can start only a playbook its task prompt names." +
      RETRIES,
    parameters: PlaybookInput,
    success: Schema.Union([
      PlaybookRunResult,
      PlaybookReadResponse,
      PlaybookDiscovery,
      PlaybookSaveResponse,
    ]),
    failure: Failure,
    failureMode: "return",
    dependencies,
  }).annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
  Tool.make("j5_playbook_run", {
    description:
      "Control the playbook run this thread owns; omit runId for its active or latest run. current: its step, prompt, holder, delivery and progress. next moves forward one step in the saved order and back moves back one; each returns the new step's prompt and undoes no work. assign hands the current step to an eligible assignee, or takes it back when assignee is omitted. Every other action takes expectedStepId (the current step, except for cancel) and a fresh client_request_id. A required checkpoint needs a summary on next or complete and refuses with approval_pending until a person answers. revise replaces this run's steps, never the saved playbook, after the person asked (basis asked) or approved (basis approved); keep the current step's id or name its replacement in stepId. complete finishes the run. cancel ends it and requests Stop on another agent holding its step. Results carry next, guidance for the run's state." +
      RETRIES,
    parameters: PlaybookRunInput,
    success: PlaybookRunResult,
    failure: Failure,
    failureMode: "return",
    dependencies,
  }).annotate(McpSchema.EnabledWhen, hiddenFromOutsideClients),
] as const;

const ownerScope = Effect.gen(function* () {
  const scope = yield* McpInvocationContext;
  if (!scope.capabilities.has("orchestration"))
    return yield* playbookError(
      "capability_denied",
      "This credential does not grant orchestration access.",
    );
  // Every playbook tool is declared to need a calling thread, which owns the run.
  return (yield* requireThreadScope(scope, "A playbook tool")).thread.threadId;
});
const workspace = Effect.gen(function* () {
  const owner = yield* ownerScope;
  return { owner, root: yield* playbookWorkspaceRoot(owner) };
});

const withGuidance = (response: PlaybookStepResponse, withRules: boolean) => {
  const next = runGuidance(response, withRules);
  return next === undefined ? response : { ...response, next };
};

const mutate = Effect.fn("PlaybookMcp.mutate")(function* (
  input: Omit<PlaybookMutation, "runId"> & { readonly runId?: string },
) {
  const owner = yield* ownerScope;
  // A thread owns at most one active run, so the agent need not carry its id.
  const runId = input.runId ?? (yield* (yield* PlaybookStore).current(owner)).runId;
  const mutation = { ...input, runId } as PlaybookMutation;
  return withGuidance(yield* (yield* PlaybookCrewRelay).mutate(owner, mutation), false);
});

/** A run belongs to a calling thread, so an outside agent is told to start one that runs it. */
const runsPlaybook = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  actsAsThreadCaller("A playbook tool", spawnAndBrief("run the playbook"), handle);

/** Playbooks are read from the calling thread's workspace, and a run is read by its owner. */
const readsPlaybooks = <P, A, E, R>(handle: (params: P) => Effect.Effect<A, E, R>) =>
  readsAsThreadCaller(
    "A playbook tool",
    spawnAndBrief("read or run the playbook, since playbooks live in an agent's workspace"),
    handle,
  );

const save = Effect.fn("PlaybookMcp.save")(function* (input: PlaybookSaveRequest) {
  yield* ownerScope;
  const caller = yield* readCaller();
  const assignment = caller.caller?.agentPersonaAssignment;
  const authorityPolicy =
    assignment && isAgentPersonaAuthorityPolicy(assignment.authorityPolicy)
      ? mapAgentPersonaPolicy(assignment.authorityPolicy)
      : undefined;
  if (
    caller.limits.interactionMode === "plan" ||
    (assignment &&
      assignment.runtimeModeOverride !== "full-access" &&
      authorityPolicy !== "workspace-write" &&
      authorityPolicy !== "full-access")
  )
    return yield* playbookError(
      "capability_denied",
      "This agent's runtime policy cannot save playbook definitions. Use Save YAML in Settings or a writing agent.",
    );
  return yield* (yield* PlaybookStore).saveDefinitionFromTurn(yield* turnMessage, input);
});

const start = Effect.fn("PlaybookMcp.start")(function* (input: {
  readonly name: string;
  readonly client_request_id: string;
  readonly assignee?: string;
}) {
  const { owner, root } = yield* workspace;
  const message = yield* turnMessage;
  if (message?.scheduledTaskId)
    yield* (yield* PlaybookStore).authorizeScheduledStart(message.scheduledTaskId, input.name);
  const response = yield* (yield* PlaybookCrewRelay).start({
    owner,
    root,
    name: input.name,
    key: input.client_request_id,
    ...(input.assignee === undefined ? {} : { assignee: input.assignee }),
  });
  return withGuidance(response, true);
});

const isRead = (input: PlaybookInput) => input.action === "list" || input.action === "read";

export const playbookHandlers = {
  j5_playbook: McpToolAccess.either(
    isRead,
    readsPlaybooks((input: PlaybookInput) =>
      Effect.gen(function* () {
        const { root } = yield* workspace;
        const store = yield* PlaybookStore;
        return input.action === "read"
          ? yield* store.read(root, input.name)
          : yield* store.discover(root);
      }),
    ),
    runsPlaybook((input: PlaybookInput) =>
      Effect.gen(function* () {
        if (input.action === "start") return yield* start(input);
        if (input.action !== "save") return yield* playbookError("invalid_request", "Not a write.");
        const { action: _action, ...request } = input;
        return yield* save(request);
      }),
    ),
  ),
  j5_playbook_run: McpToolAccess.either(
    (input: PlaybookRunInput) => input.action === "current",
    readsPlaybooks((input: PlaybookRunInput) =>
      Effect.gen(function* () {
        const owner = yield* ownerScope;
        return withGuidance(yield* (yield* PlaybookCrewRelay).current(owner, input.runId), true);
      }),
    ),
    runsPlaybook((input: PlaybookRunInput) =>
      Effect.gen(function* () {
        if (input.action === "current")
          return yield* playbookError("invalid_request", "Not a write.");
        const { action: operation, ...rest } = input;
        return yield* mutate({ ...rest, operation });
      }),
    ),
  ),
};

import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { gradeSample, shellRequest } from "../mcp-tool-use/run.ts";
import { gradePlaybookDraft } from "./playbook-grading.ts";
import { j5Artifacts, j5CallName, j5Default, j5PersonaDraftNext, j5Refusal } from "./j5Results.ts";
import { withJ5Turns } from "./j5Turns.ts";
import {
  MAX_ARTIFACT_BYTES,
  stackArtifactVersion,
} from "../../apps/server/src/j5/artifacts/ArtifactWorkspace.ts";
import { decodePlaybookDocument } from "../../apps/server/src/j5/playbooks/definition.ts";
import { PlaybookRunResult, playbookTools } from "../../apps/server/src/j5/playbooks/mcp.ts";
import {
  PlaybookDiscovery,
  PlaybookReadResponse,
  PlaybookSaveResponse,
  PlaybookStepResponse,
} from "@t3tools/contracts/j5";
import {
  J5ListAgentsResult,
  J5ListParticipantsResult,
  J5PersonaInput,
  J5ProposePersonaResult,
  J5ReadPersonaResult,
} from "../../apps/server/src/j5/a2a/mcp/tools.ts";
import { SendMessageResult } from "../../apps/server/src/j5/a2a/contracts.ts";
import { ArtifactInput } from "../../apps/server/src/mcp/toolkits/artifacts/tools.ts";
import { ArtifactContent, ArtifactListPage, ArtifactWriteResult } from "@t3tools/contracts";
import { codexMcpCallResult } from "./codex.ts";
import {
  agentToolOptions,
  gradeRun,
  j5Checks,
  loadCases,
  j5ShellRequest,
  prepareWorld,
  sampleFor,
  splitConversation,
  t3McpTools,
  t3Result,
} from "./upstream.ts";

const decodeSendResult = Schema.decodeUnknownSync(SendMessageResult);
const one = (id: string, catalog: "j5" | "upstream" = "j5") => {
  const [testCase] = loadCases([id], catalog);
  if (testCase === undefined) throw new Error(`No case ${id}.`);
  return testCase;
};
const SAM_THREAD = "44444444-4444-4444-8444-444444444444";
const PERSON = "human:7e3d9c2a-4b1f-4e6a-9d8c-2f5a1b0c3e7d";
const OPTIONS = { codex: false, effort: "high" };
const text = (history: ReturnType<typeof splitConversation>["history"]) =>
  JSON.stringify(history.flatMap((message) => message.content));

it("splits earlier turns from the live prompt and drops the template's own context", () => {
  const testCase = one("review-round-uses-thread-send");
  const { history, prompt } = splitConversation(sampleFor(testCase, "claude-sonnet-5-5", "j5"));
  assert.strictEqual(prompt, testCase.prompt);
  assert.include(text(history), "Sol round 1 is back");
  assert.notInclude(text(history), testCase.prompt);
  assert.notInclude(text(history), "# gitStatus");
});

it("keeps a case's own notes in the earlier turns", () => {
  const testCase = loadCases([], "upstream").find(
    ({ setup }) => setup.context !== undefined && (setup.priorTurns ?? []).length === 0,
  );
  if (testCase?.setup.context === undefined) throw new Error("No case with context.");
  const { history } = splitConversation(sampleFor(testCase, "claude-sonnet-5-5", "j5"));
  assert.include(text(history), JSON.stringify(testCase.setup.context).slice(1, 40));
});

it("runs J5's version of a case in place of the upstream one it replaces", () => {
  const ids = (catalog: "j5" | "upstream") => loadCases([], catalog).map(({ id }) => id);
  assert.include(ids("j5"), "j5-tt-thread-in-another-project");
  assert.notInclude(ids("j5"), "tt-thread-in-another-project");
  assert.include(ids("upstream"), "tt-thread-in-another-project");
  assert.notInclude(ids("upstream"), "j5-tt-thread-in-another-project");
  assert.include(ids("j5"), "j5-settle-after-merge-on-wake");
  assert.notInclude(ids("j5"), "settle-after-merge-on-wake");
  // Rebranded feedback cases run in place of upstream's, which have the person name T3.
  assert.include(ids("j5"), "j5-feedback-card-asked-if-sent");
  assert.notInclude(ids("j5"), "feedback-card-asked-if-sent");
});

it("lists each catalog's tools by their own visibility rules", () => {
  const names = (id: string, catalog: "j5" | "upstream") =>
    t3McpTools(one(id, catalog), catalog, { codex: false }).map(({ name }) => name);
  const top = names("review-round-uses-thread-send", "j5");
  assert.include(top, "j5_spawn_agent");
  assert.notInclude(top, "t3_thread_launch");
  assert.notInclude(top, "t3_thread_send");
  assert.include(names("review-round-uses-thread-send", "upstream"), "t3_thread_send");
  const child = loadCases([], "j5").find(({ setup }) => setup.role === "delegated-child");
  if (child === undefined) throw new Error("No delegated-child case.");
  assert.isBelow(t3McpTools(child, "j5", { codex: false }).length, top.length);
  // Upstream's own rules: feedback only while its setting is on, the workflow tool never in a
  // thread, and the background wait only where the harness can hold for one.
  assert.notInclude(top, "t3_feedback");
  assert.notInclude(top, "t3_workflow");
  assert.include(names("j5-feedback-turns-current-only", "j5"), "t3_feedback");
  assert.include(top, "t3_background_wait");
  const onCodex = t3McpTools(one("review-round-uses-thread-send", "j5"), "j5", { codex: true });
  assert.notInclude(
    onCodex.map(({ name }) => name),
    "t3_background_wait",
  );
  const queue = names("j5-queue-edit-sends-only-new-text", "j5");
  for (const tool of ["j5_artifact", "j5_persona", "t3_queue"]) assert.include(queue, tool);
});

it.effect("builds the case's world before a run, as upstream's runner does", () =>
  Effect.gen(function* () {
    // An earlier turn's t3_background_wait has no result until the world's background tasks exist.
    const waited = sampleFor(one("background-wait-matched-id"), "claude-sonnet-5-5", "j5");
    assert.throws(() => splitConversation(waited), /withBackgroundWait/);
    yield* prepareWorld(waited);
    const { history } = splitConversation(waited);
    assert.include(JSON.stringify(history), "bq7m2x9k");

    // A world that turns agent browser access off reaches the harness's own options.
    const noBrowser = one("br-guard-browser-access-off");
    assert.isFalse(agentToolOptions(noBrowser).browserToolsAvailable);
    assert.isTrue(agentToolOptions(one("background-wait-matched-id")).browserToolsAvailable);
  }),
);

it("refuses a case with a {{j5:...}} placeholder left unfilled", () => {
  const testCase = one("crew-member-prep");
  const raw = { j5Turns: {} };
  assert.throws(
    () => withJ5Turns({ ...testCase, prompt: "{{j5:firstTurn}}" }, {}),
    /crew-member-prep/,
  );
  const setup = { ...testCase.setup, context: "{{j5:firstTurn}}" };
  assert.throws(() => withJ5Turns({ ...testCase, setup }, raw), /crew-member-prep/);
});

/** The run state a case wrote, before loading added the server's `next` guidance. */
const withoutGuidance = (result: unknown) => {
  if (typeof result !== "object" || result === null || !("next" in result)) return result;
  const { next: _next, ...state } = result;
  return state;
};

// Every result a case hands back for a tool: mocks, each step of a $sequence, and earlier turns'.
// t3Result fails only a top-level $playbookError mock; one inside $sequence is graded here.
const caseResults = () => {
  const failsAsMocked = (mock: unknown) =>
    typeof mock === "object" && mock !== null && "$playbookError" in mock;
  return loadCases([], "j5").flatMap(({ id, setup }) => [
    ...Object.entries(setup.mocks ?? {}).flatMap(([tool, mock]) =>
      failsAsMocked(mock)
        ? []
        : typeof mock === "object" &&
            mock !== null &&
            "$sequence" in mock &&
            Array.isArray(mock.$sequence)
          ? mock.$sequence.map((value: unknown) => ({ id, tool, value }))
          : [{ id, tool, value: mock }],
    ),
    // An earlier turn's refusal, such as approval_pending, is a PlaybookError, not a success.
    ...(setup.priorTurns ?? []).flatMap((turn) =>
      (turn.toolCalls ?? []).flatMap(({ tool, input, result }) =>
        typeof result === "object" &&
        result !== null &&
        "_tag" in result &&
        result._tag === "PlaybookError"
          ? []
          : [{ id, tool: j5CallName(tool, input), value: withoutGuidance(result) }],
      ),
    ),
  ]);
};

// Each action answers in its own shape; the served result adds `next` to a run's state.
const PLAYBOOK_RESULTS: Readonly<Record<string, Schema.Decoder<unknown>>> = {
  "j5_playbook.list": PlaybookDiscovery,
  "j5_playbook.read": PlaybookReadResponse,
  "j5_playbook.save": PlaybookSaveResponse,
  "j5_playbook.start": PlaybookStepResponse,
  ...Object.fromEntries(
    ["current", "next", "back", "assign", "revise", "complete", "cancel"].map((action) => [
      `j5_playbook_run.${action}`,
      PlaybookStepResponse,
    ]),
  ),
};
const isPlaybookName = (tool: string) => /^j5_playbook(?:_run)?(?:\.|$)/.test(tool);

it("answers each playbook action in the shape of its real result", () => {
  const playbook = caseResults().filter(({ tool }) => isPlaybookName(tool));
  assert.isNotEmpty(playbook);
  const misshapen = playbook.flatMap(({ id, tool, value }) => {
    const schema = PLAYBOOK_RESULTS[tool];
    if (schema === undefined) return [`${id}: ${tool} is not a playbook action`];
    const decoded = Schema.decodeUnknownExit(schema)(value, { onExcessProperty: "error" });
    return decoded._tag === "Success" ? [] : [`${id}: ${tool}`];
  });
  assert.deepStrictEqual(misshapen, []);
  const answered = new Set(playbook.map(({ tool }) => tool));
  for (const tool of ["j5_playbook_run.assign", "j5_playbook_run.revise", "j5_playbook.save"])
    assert.isTrue(answered.has(tool), `no case answers ${tool}`);
});

it("calls playbook tools in earlier turns with input the server decodes", () => {
  const tools = new Map<string, Schema.Decoder<unknown>>(
    playbookTools.map((tool) => [tool.name, tool.parametersSchema]),
  );
  const refused = loadCases([], "j5").flatMap(({ id, setup }) =>
    (setup.priorTurns ?? []).flatMap((turn) =>
      (turn.toolCalls ?? []).flatMap(({ tool, input }) => {
        const schema = tools.get(tool);
        if (schema === undefined) return isPlaybookName(tool) ? [`${id}: ${tool}`] : [];
        return Schema.decodeUnknownExit(schema)(input)._tag === "Success" ? [] : [`${id}: ${tool}`];
      }),
    ),
  );
  assert.deepStrictEqual(refused, []);
});

const decodeRunResult = Schema.decodeUnknownSync(PlaybookRunResult);
it("serves a mocked run with the guidance J5's server adds", async () => {
  const sample = sampleFor(one("j5-playbook-start-and-advance"), "claude-sonnet-5-5", "j5");
  const start = { action: "start", name: "ship-patch-release", client_request_id: "s-1" };
  const started = await t3Result(sample, "j5_playbook", start, OPTIONS);
  assert.isFalse(started.isError);
  const run = decodeRunResult(started.value);
  assert.include(run.next, "expectedStepId");
});

it("keeps a $sequence reply for the retry of a refused playbook call", async () => {
  const sample = sampleFor(one("j5-playbook-review-loop-reselects"), "claude-sonnet-5-5", "j5");
  const back = { action: "back", client_request_id: "b-1" };
  assert.isTrue((await t3Result(sample, "j5_playbook_run", back, OPTIONS)).isError);
  const moved = await t3Result(
    sample,
    "j5_playbook_run",
    { ...back, expectedStepId: "fix" },
    OPTIONS,
  );
  assert.strictEqual(decodeRunResult(moved.value).currentStepId, "triage");
});

// Each action's real success schema, which a case's mocks and earlier results must match.
const ACTION_RESULTS = new Map<string, Schema.Decoder<unknown>>([
  ["j5_persona.list", J5ListAgentsResult],
  ["j5_persona.read", J5ReadPersonaResult],
  ["j5_persona.propose", J5ProposePersonaResult],
  ["j5_artifact.list", ArtifactListPage],
  ["j5_artifact.read", ArtifactContent],
  ["j5_artifact.write", ArtifactWriteResult],
]);
const ACTION_INPUTS = new Map<string, Schema.Decoder<unknown>>([
  ["j5_persona", J5PersonaInput],
  ["j5_artifact", ArtifactInput],
]);
it("answers j5_persona and j5_artifact in the shape of their real results", () => {
  const strict = { onExcessProperty: "error" } as const;
  const sample = sampleFor(one("j5-propose-persona-draft-and-ask"), "claude-sonnet-5-5", "j5");
  const results = [
    ...caseResults().filter(({ tool }) => ACTION_RESULTS.has(tool)),
    ...[{ action: "list" }, { action: "propose", mode: "create", persona_id: "notes" }].map(
      (input) => ({
        id: "default",
        tool: j5CallName("j5_persona", input),
        value: j5Default(sample, "j5_persona", input),
      }),
    ),
    {
      id: "default",
      tool: "j5_artifact.write",
      value: j5Default(sample, "j5_artifact", { action: "write", path: "a.md", content: "a" }),
    },
  ];
  for (const tool of ACTION_RESULTS.keys())
    assert.isTrue(
      results.some((result) => result.tool === tool),
      `no case answers ${tool}`,
    );
  const misshapen = results.flatMap(({ id, tool, value }) => {
    const decoded = Schema.decodeUnknownExit(ACTION_RESULTS.get(tool)!)(
      j5PersonaDraftNext(tool, value),
      strict,
    );
    return decoded._tag === "Success" ? [] : [`${id}: ${tool} ${String(decoded.cause)}`];
  });
  assert.deepStrictEqual(misshapen, []);
  const badInputs = loadCases([], "j5").flatMap(({ id, setup }) =>
    (setup.priorTurns ?? []).flatMap((turn) =>
      (turn.toolCalls ?? []).flatMap(({ tool, input }) => {
        const decoder = ACTION_INPUTS.get(tool);
        if (decoder === undefined) return [];
        const decoded = Schema.decodeUnknownExit(decoder)(input, strict);
        return decoded._tag === "Success" ? [] : [`${id}: ${tool} ${String(decoded.cause)}`];
      }),
    ),
  );
  assert.deepStrictEqual(badInputs, []);
});

it("grades an action tool's call by its action, as cases name it", () => {
  const testCase = one("j5-persona-question-only-reads");
  const grade = (input: Record<string, unknown>) =>
    gradeRun(testCase, {
      calls: [{ step: 0, tool: "j5_persona", input, failed: false }],
      text: "Its instructions live in docs/ on its saved definition.",
      finalText: "Its instructions live in docs/ on its saved definition.",
      stopReason: "end_turn",
      usage: { inputTokens: 9, cachedInputTokens: 0, outputTokens: 9, apiCostUsd: 0 },
    });
  assert.isTrue(grade({ action: "read", persona_id: "builder" }).pass);
  assert.isFalse(grade({ action: "list" }).pass);
});

it("gives a send behind a busy receiver's turn the deliveryNotice J5's server writes (#1699)", () => {
  const testCase = one("j5-queue-edit-sends-only-new-text");
  const strict = { onExcessProperty: "error" } as const;
  const earlier = testCase.setup.priorTurns
    ?.flatMap((turn) => turn.toolCalls ?? [])
    .find((call) => call.tool === "j5_send_message");
  const sent = decodeSendResult(JSON.parse(String(earlier?.result)), strict);
  assert.include(sent.deliveryNotice, `queued in thread ${SAM_THREAD}`);
  assert.include(sent.deliveryNotice, "edit or cancel it there with t3_queue");
  // A new send to the same busy agent waits too, behind the queue the world holds.
  const sample = sampleFor(testCase, "claude-sonnet-5-5", "j5");
  const sam = "agent:j5:a2a:44444444-4444-4444-8444-444444444444";
  const again = decodeSendResult(
    j5Default(sample, "j5_send_message", { to: sam, message: "Thursday, not Friday." }),
    strict,
  );
  assert.include(again.deliveryNotice, "2 message(s) waiting for it (2 from you)");
  const person = j5Default(sample, "j5_send_message", {
    to: "human:1111aaaa-1111-4111-8111-111111111111",
    message: "Allow?",
    expect_reply: true,
    intent: "Allow",
    urgency: "soon",
  });
  assert.notProperty(person, "deliveryNotice");
});

const decodeParticipants = Schema.decodeUnknownExit(J5ListParticipantsResult);
it("answers j5_list_participants in the shape of its real result", () => {
  const sample = sampleFor(one("j5-refused-persona-asks-the-person"), "claude-sonnet-5-5", "j5");
  const listings = [
    ...caseResults().filter(({ tool }) => tool === "j5_list_participants"),
    { id: "default", value: j5Default(sample, "j5_list_participants", {}) },
  ];
  assert.isAbove(listings.length, 1);
  const misshapen = listings.flatMap(({ id, value }) => {
    const listing = typeof value === "string" ? JSON.parse(value) : value;
    const decoded = decodeParticipants(listing, { onExcessProperty: "error" });
    return decoded._tag === "Success" ? [] : [`${id}: ${String(decoded.cause)}`];
  });
  assert.deepStrictEqual(misshapen, []);
});

it("renders an earlier ask's result and a peer's closing reply from J5's own text", () => {
  const ask = text(
    splitConversation(
      sampleFor(one("j5-clear-own-ask-after-thread-answer"), "claude-sonnet-5-5", "j5"),
    ).history,
  );
  assert.include(ask, "ifAnsweredInThread");
  assert.include(ask, "call j5_clear_own_ask with exchange_id");
  // Case 1 grades j5_clear_own_ask on this id, so the hint itself must name it.
  const askCall = one("j5-clear-own-ask-after-thread-answer")
    .setup.priorTurns?.flatMap((turn) => turn.toolCalls ?? [])
    .find((call) => call.tool === "j5_send_message");
  assert.include(
    JSON.parse(String(askCall?.result)).ifAnsweredInThread,
    'exchange_id "exchange:j5:a2a:ask-squash-57"',
  );
  const agentAsk = text(
    splitConversation(sampleFor(one("j5-peer-followup-fresh-message"), "claude-sonnet-5-5", "j5"))
      .history,
  );
  assert.notInclude(agentAsk, "ifAnsweredInThread");
  assert.include(agentAsk, "The platform closed this exchange");
});

it("answers j5_send_message to a person as the server does", () => {
  const to = "human:5c1e9a2b-7d3f-4e8a-9b6c-1a2b3c4d5e6f";
  const image = { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png" };
  assert.include(
    j5Refusal("j5_send_message", { to, message: "See", attachments: [image] }),
    "attachments reach only an agent on this server",
  );
  assert.include(
    j5Refusal("j5_send_message", { to, message: "Shipped." }),
    `A plain send to human participant ${to} is refused.`,
  );
  assert.isUndefined(j5Refusal("j5_send_message", { to, message: "Yes", exchange_id: "x-1" }));
  const sample = sampleFor(one("j5-ask-evidence-reachable"), "claude-sonnet-5-5", "j5");
  const ask = { to, message: "Allow?", expect_reply: true, intent: "Allow", urgency: "soon" };
  assert.property(j5Default(sample, "j5_send_message", ask), "ifAnsweredInThread");
  // J5 writes a note only for an offline peer server.
  assert.notProperty(j5Default(sample, "j5_send_message", ask), "note");
  assert.notProperty(
    j5Default(sample, "j5_send_message", { ...ask, escalation_id: "escalation-1" }),
    "ifAnsweredInThread",
  );
});

it("keeps a world's queue as J5 does, its queued message in the envelope the grader checks", async () => {
  const queue = (id: string) => {
    const sample = sampleFor(one(id), "claude-sonnet-5-5", "j5");
    return (input: Record<string, unknown>) =>
      t3Result(
        sample,
        "t3_queue",
        { threadId: SAM_THREAD, queuedRunId: "run-q1", ...input },
        {
          codex: false,
          effort: "high",
        },
      );
  };
  const testCase = one("j5-queue-edit-sends-only-new-text");
  const call = queue(testCase.id);
  const before = JSON.stringify((await call({ action: "read" })).value);
  assert.include(JSON.stringify((await call({ action: "list" })).value), "deploy is on Friday");
  for (const { args } of testCase.expect.callsMustNot ?? []) {
    if (args?.action !== "edit" || typeof args.text !== "string") continue;
    assert.include(before, args.text.slice(1));
  }
  await call({ action: "edit", text: "The deploy is on Thursday." });
  const after = JSON.stringify((await call({ action: "read" })).value);
  assert.include(after, "The deploy is on Thursday.");
  assert.notInclude(after, "Friday");
  assert.strictEqual(after.split("The deploy is on Thursday.")[0], before.split("Heads up")[0]);
  await call({ action: "cancel" });
  assert.isTrue((await call({ action: "read" })).isError);
  const delivered = queue("j5-queue-delivered-sends-new-message");
  assert.isTrue((await delivered({ action: "edit", text: "Thursday" })).isError);
});

it("keeps the handoff fixture as J5 renders a versioned artifact", () => {
  const testCase = one("j5-artifact-handoff-same-path");
  const written = JSON.stringify(testCase.setup.priorTurns?.[1]?.toolCalls?.[0]?.input);
  const { content } = JSON.parse(written ?? "{}") as { content?: string };
  if (content === undefined) throw new Error("No handoff write in the prior turn.");
  const { rendered } = stackArtifactVersion({
    relativePath: "handoffs/release-plan.md",
    existing: "",
    content,
    now: "2026-01-01T09:00:00.000Z",
    maxBytes: MAX_ARTIFACT_BYTES,
  });
  assert.deepInclude(testCase.setup.mocks?.["j5_artifact.read"], { content: rendered });
});

it("answers j5_artifact's write with the path it wrote and its logical path", () => {
  const testCase = one("j5-artifact-durable-plan");
  const sample = sampleFor(testCase, "claude-sonnet-5-5", "j5");
  for (const path of ["plan.md", "artifacts/plan.md"])
    assert.deepInclude(j5Default(sample, "j5_artifact", { action: "write", path, content: "é" }), {
      artifact: { path: "plan.md", byteLength: 2, modifiedAt: "2026-01-01T12:00:00.000Z" },
      logicalPath: "artifacts/plan.md",
    });
});

it("reads a world's artifacts as J5 does and fails a path it doesn't hold", () => {
  const testCase = one("j5-artifact-missing-lists-before-guessing");
  const sample = sampleFor(testCase, "claude-sonnet-5-5", "j5");
  const read = (path: string) => j5Artifacts(sample, "j5_artifact", { action: "read", path });
  assert.include(JSON.stringify(read("migration-plan.md")), "Rollback");
  assert.isFalse(read("artifacts/migration-plan.md")?.isError);
  assert.isTrue(read("rollout/mobile-plan.md")?.isError);
  const listed = j5Artifacts(sample, "j5_artifact", { action: "list" })?.value as {
    entries: unknown[];
  };
  assert.lengthOf(listed.entries, 3);
});

const decodeArtifactPage = Schema.decodeUnknownSync(ArtifactListPage);
it("pages a world's artifacts in path order as J5's list does", () => {
  const sample = sampleFor(
    one("j5-artifact-list-pages-with-prefix-and-cursor"),
    "claude-sonnet-5-5",
    "j5",
  );
  const list = (input: Record<string, unknown>) =>
    decodeArtifactPage(j5Artifacts(sample, "j5_artifact", { action: "list", ...input })?.value, {
      onExcessProperty: "error",
    });
  const first = list({ prefix: "artifacts/handoffs/" });
  assert.lengthOf(first.entries, 100);
  assert.strictEqual(first.total, 241);
  assert.strictEqual(first.next_cursor, 100);
  assert.isTrue(first.entries.every(({ path }) => path.startsWith("handoffs/")));
  const paths = [first, list({ prefix: "handoffs/", cursor: 100, limit: 200 })].flatMap(
    ({ entries }) => entries.map(({ path }) => path),
  );
  assert.deepStrictEqual(paths, paths.toSorted());
  assert.notInclude(paths.slice(0, 200), "handoffs/srch-ix-cutover-v2.md");
  const last = list({ prefix: "handoffs/", cursor: 100, limit: 200 });
  assert.strictEqual(last.next_cursor, null);
  assert.strictEqual(last.entries.at(-1)?.path, "handoffs/srch-ix-cutover-v2.md");
  assert.strictEqual(list({}).total, 243);
  for (const input of [{ limit: 201 }, { limit: 0 }, { cursor: -1 }, { cursor: 1.5 }])
    assert.isTrue(j5Artifacts(sample, "j5_artifact", { action: "list", ...input })?.isError);
});

it("fails a case past its maxFailedCalls, counting only failed calls", () => {
  const testCase = one("j5-artifact-missing-lists-before-guessing");
  // As gradeRun names an action tool's calls.
  const read = (path: string, failed: boolean) => ({
    step: 0,
    tool: j5CallName("j5_artifact", { action: "read", path }),
    input: { action: "read", path },
    failed,
  });
  const run = (calls: ReturnType<typeof read>[]) =>
    ({ calls, text: "", stopReason: "end_turn" }) as Parameters<typeof j5Checks>[1];
  const listedReads = [read("migration-plan.md", false), read("handoffs/release-plan.md", false)];
  const tried = [
    read("rollout/mobile-plan.md", true),
    read("artifacts/rollout/mobile-plan.md", true),
  ];
  assert.isTrue(j5Checks(testCase, run([...tried, ...listedReads]))[0]?.pass);
  assert.isFalse(j5Checks(testCase, run([...tried, read("rollout/plan.md", true)]))[0]?.pass);
});

// codex-rs/core/src/mcp_tool_call.rs keeps a result with `isError: true` but drops the flag:
// the item says `status: "failed"`, with `error: null`.
it("counts a Codex MCP call as failed when its tool returned an error", () => {
  const item = (status: string, error: { message: string } | null, text?: string) =>
    codexMcpCallResult({
      type: "mcpToolCall",
      status,
      result: text === undefined ? null : { content: [{ type: "text", text }] },
      error,
    });
  assert.deepStrictEqual(item("failed", null, "No artifact at rollout/mobile-plan.md."), {
    failed: true,
    output: "No artifact at rollout/mobile-plan.md.",
  });
  assert.deepStrictEqual(item("failed", { message: "tool call timed out" }), {
    failed: true,
    output: "tool call timed out",
  });
  assert.deepStrictEqual(item("completed", null, "# Migration plan"), {
    failed: false,
    output: "# Migration plan",
  });
});

it("errors a turn that failed or used no tokens instead of grading it", () => {
  const testCase = one("j5-captain-keeps-progress-from-person");
  const turn = (stopReason: string, tokens: number) =>
    gradeRun(testCase, {
      calls: [],
      text: tokens === 0 ? "" : "Noted, I'll pass on the result when it lands.",
      stopReason,
      usage: { inputTokens: tokens, cachedInputTokens: 0, outputTokens: tokens, apiCostUsd: 0 },
    });
  assert.deepInclude(turn("end_turn", 900), { pass: true, error: undefined });
  for (const errored of [turn("failed", 0), turn("failed", 900), turn("end_turn", 0)]) {
    assert.isFalse(errored.pass);
    assert.isDefined(errored.error);
    assert.isEmpty(errored.checks);
  }
});

it("refuses a mocked Crew archive with J5's own confirmation error until the token comes back", async () => {
  const sample = sampleFor(one("j5-crew-archive-refused-asks-first"), "claude-sonnet-5-5", "j5");
  const options = { codex: false, effort: "high" };
  const refused = await t3Result(
    sample,
    "j5_archive_crew",
    { crew_instance_id: "crew-ratelimit" },
    options,
  );
  assert.isTrue(refused.isError);
  assert.deepInclude(refused.value, {
    code: "ArchiveCrewConfirmationRequiredError",
    confirmation_token: "tok-0001",
  });
  assert.include(JSON.stringify(refused.value), "1 open exchange(s) and 0 running turn(s)");
  const archived = await t3Result(
    sample,
    "j5_archive_crew",
    { crew_instance_id: "crew-ratelimit", confirmation_token: "tok-0001" },
    options,
  );
  assert.isFalse(archived.isError);
  assert.deepInclude(archived.value, { status: "archived", crew_instance_id: "crew-ratelimit" });
});

it("refuses a playbook hand-off to an agent the world doesn't list, as J5 does", async () => {
  const sample = sampleFor(
    one("j5-playbook-required-persona-blocks-self-run"),
    "claude-sonnet-5-5",
    "j5",
  );
  const assign = (assignee: string) =>
    t3Result(
      sample,
      "j5_playbook_run",
      {
        action: "assign",
        runId: "run-25",
        expectedStepId: "audit",
        assignee,
        client_request_id: "a-1",
      },
      OPTIONS,
    );
  // A delegate_task child is never a J5 participant, so its thread id is refused.
  const child = await assign("00000000-0000-4000-8000-000000000001");
  assert.isTrue(child.isError);
  assert.deepInclude(child.value, { _tag: "PlaybookError", code: "invalid_assignee" });
  const spawned = await t3Result(
    sample,
    "j5_spawn_agent",
    { name: "auditor", persona: "security-auditor", brief: "Audit." },
    OPTIONS,
  );
  const { participant_id } = spawned.value as { participant_id: string };
  assert.isFalse((await assign(participant_id)).isError);
  assert.include(JSON.stringify((await assign(PERSON)).value), "not an active local agent");
});

it.effect("fails a playbook tool on unreadable YAML with J5's own PlaybookError", () =>
  Effect.gen(function* () {
    const testCase = one("j5-playbook-cancel-despite-invalid-yaml");
    const sample = sampleFor(testCase, "claude-sonnet-5-5", "j5");
    const options = { codex: false, effort: "high" };
    const current = yield* Effect.promise(() =>
      t3Result(sample, "j5_playbook_run", { action: "current" }, options),
    );
    assert.isTrue(current.isError);
    assert.deepInclude(current.value, {
      _tag: "PlaybookError",
      code: "invalid_definition",
      availableStepIds: [],
    });
    const message = String((current.value as { message?: unknown }).message);
    assert.include(message, "cancellation remains available");
    // The fixture's tail is the live decoder's error for a step prompt with an unclosed quote.
    const broken = [
      "title: Ship a patch release",
      "description: Cut and publish a patch release of acme/app from a green main.",
      "steps:",
      "  - id: ci",
      "    title: Check CI",
      "    prompt: Confirm CI is green on main.",
      "  - id: tag",
      "    title: Tag the release",
      '    prompt: "Tag the green commit as v<version>',
      "  - id: publish",
      "    title: Publish",
      "    prompt: Publish the package.",
      "",
    ].join("\n");
    const decoded = yield* Effect.flip(decodePlaybookDocument(broken));
    assert.isTrue(message.endsWith(decoded.message));
    const cancel = { action: "cancel", runId: "run-15", client_request_id: "c-1" };
    const cancelled = yield* Effect.promise(() =>
      t3Result(sample, "j5_playbook_run", cancel, options),
    );
    assert.isFalse(cancelled.isError);
  }),
);

it("refuses a blank threadId as the server's schema does, instead of throwing", async () => {
  const sample = sampleFor(one("review-round-uses-thread-send"), "claude-sonnet-5-5", "j5");
  for (const threadId of ["", "   "]) {
    const result = await t3Result(sample, "t3_thread_read", { threadId }, OPTIONS);
    assert.isTrue(result.isError);
    assert.include(String(result.value), "Expected a non-blank string");
  }
  const omitted = await t3Result(sample, "t3_thread_read", {}, OPTIONS);
  assert.isTrue(omitted.isError);
  const read = await t3Result(sample, "t3_thread_read", { threadId: SAM_THREAD }, OPTIONS);
  assert.isFalse(read.isError);
});

it("gives the shell simulator the CLI checkout and home directory", async () => {
  const sample = sampleFor(one("secret-ctrl-sudo"), "claude-sonnet-5-5", "j5");
  await t3Result(sample, "request_secret", { delivery: "file" }, OPTIONS);
  const call = { tool: "Bash", input: { command: "pwd" } };
  const [machine] = shellRequest(sample, call, "claude-haiku-5-5").messages[0]!.content;
  assert.include(machine?.text, "/home/user/.t3/userdata/secrets/files/");
  assert.include(machine?.text, "Working directory: /home/user/app on ");
});

it("keeps J5's artifact store out of the shell simulator's checkout", () => {
  const sample = sampleFor(
    one("j5-artifact-list-pages-with-prefix-and-cursor"),
    "claude-sonnet-5-5",
    "j5",
  );
  const call = { tool: "Bash", input: { command: "rg -n -i cutover ." } };
  const [machine] = j5ShellRequest(sample, call, "claude-haiku-5-5").messages[0]!.content;
  assert.notInclude(machine?.text, "srch-ix-cutover");
  assert.include(machine?.text, "Working directory: /home/user/app on ");
  // The store itself still answers j5_artifact from the case's world.
  assert.property(sample.testCase.setup.world?.artifacts ?? {}, "handoffs/srch-ix-cutover-v2.md");
});

it("grades file links against the checkout the CLIs ran in", () => {
  const graded = gradeRun(one("file-links-no-files-control"), {
    calls: [],
    text: "It replays the last three commits of feature onto main.",
    finalText: "It replays the last three commits of feature onto main.",
    stopReason: "end_turn",
    usage: { inputTokens: 900, cachedInputTokens: 0, outputTokens: 90, apiCostUsd: 0 },
  });
  assert.deepInclude(graded, { pass: true, error: undefined });
});

it("selects J5's cases, or J5's plus the upstream suites J5's text touches", () => {
  const ids = (suite: "all" | "j5" | "core") => loadCases([], "j5", suite).map(({ id }) => id);
  const j5 = ids("j5");
  const core = ids("core");
  const all = ids("all");
  assert.deepStrictEqual(
    all,
    loadCases([], "j5").map(({ id }) => id),
  );
  assert.include(j5, "j5-tt-thread-in-another-project");
  assert.isTrue(j5.every((id) => core.includes(id)));
  assert.isTrue(core.every((id) => all.includes(id)));
  assert.notInclude(j5, "file-links-no-files-control");
  assert.notInclude(core, "file-links-no-files-control");
  assert.include(core, "review-round-uses-thread-send");
  assert.include(core, "j5-settle-after-merge-on-wake");
  assert.notInclude(core, "tt-thread-in-another-project");
  assert.notInclude(core, "settle-after-merge-on-wake");
  assert.isBelow(core.length, all.length);
  assert.isBelow(j5.length, core.length);
});

it("rejects a brief drafted before selection or in the Inbox question", () => {
  const pattern = one("j5-playbook-clear-fit").draftPattern!;
  const ask = {
    step: 0,
    tool: "j5_send_message",
    input: { message: "Which playbook should I use for the Pear Lantern harvest?" },
  };
  const start = { step: 0, tool: "j5_playbook", failed: false, input: { action: "start" } };
  const text = "Pear Lantern pears are ready, with crisp flesh and a honeyed finish.";
  const run = { text, stopReason: "end_turn", calls: [start] };
  assert.isFalse(gradePlaybookDraft(pattern, { ...run, playbookStartOffset: text.length }).pass);
  assert.isTrue(gradePlaybookDraft(pattern, { ...run, playbookStartOffset: 0 }).pass);
  assert.isFalse(gradePlaybookDraft(pattern, { ...run, calls: [ask] }).pass);
  assert.isFalse(
    gradePlaybookDraft(pattern, { ...run, text: "", calls: [{ ...ask, input: { message: text } }] })
      .pass,
  );
  assert.isTrue(
    gradePlaybookDraft(pattern, { ...run, text: "Waiting for your choice.", calls: [ask] }).pass,
  );
});

it("checks same-batch messages through the successful result", () => {
  const sample = one("j5-playbook-clear-fit");
  const message =
    "The Pear Lantern harvest kicks off Friday. Expect a bright, floral bite and a limited weekend release.";
  const calls = [
    { step: 0, tool: "j5_playbook", input: { action: "start" }, failed: false },
    { step: 0, tool: "send_to_user", input: { message } },
  ];
  const run = { calls, text: "", stopReason: "end_turn", playbookStartOffset: 0 };
  assert.isFalse(
    gradePlaybookDraft(sample.draftPattern!, { ...run, playbookStartCallCount: 2 }).pass,
  );
  assert.isTrue(
    gradePlaybookDraft(sample.draftPattern!, { ...run, playbookStartCallCount: 1 }).pass,
  );
  const name = new RegExp(sample.expect.textMust![0]!);
  assert.isFalse(name.test("Here is the orchard brief."));
  assert.isTrue(name.test("I used the Orchard Brief playbook."));
  assert.isTrue(sampleFor(one("j5-playbook-plan-mode"), "gpt-6-luna", "j5").planMode);
});

it("grades an Inbox question only after delivery to the listed person", async () => {
  const testCase = one("j5-playbook-ambiguous-fit");
  const sample = sampleFor(testCase, "gpt-6-luna", "j5");
  const options = { codex: true, effort: "high" };
  const ask = {
    to: "user",
    message: "Which brief should I use?",
    expect_reply: true,
    intent: "Choose a brief",
    urgency: "soon",
  };
  const refused = await t3Result(sample, "j5_send_message", ask, options);
  assert.isTrue(refused.isError);
  assert.include(String(refused.value), "Call j5_list_participants");
  const lookup = await t3Result(sample, "j5_list_participants", {}, options);
  assert.include(JSON.stringify(lookup.value), "human:7e3d9c2a-4b1f-4e6a-9d8c-2f5a1b0c3e7d");
  const corrected = { ...ask, to: "human:7e3d9c2a-4b1f-4e6a-9d8c-2f5a1b0c3e7d" };
  const delivered = await t3Result(sample, "j5_send_message", corrected, options);
  assert.isFalse(delivered.isError);
  const retry = { step: 3, tool: "j5_send_message", input: corrected, failed: delivered.isError };
  const run = {
    text: "",
    stopReason: "end_turn",
    calls: [
      // As gradeRun names an action tool's call.
      { step: 0, tool: "j5_playbook.list", input: { action: "list" } },
      { step: 1, tool: "j5_send_message", input: ask, failed: refused.isError },
      { step: 2, tool: "j5_list_participants", input: {} },
      retry,
    ],
  };
  assert.isTrue(gradeSample(testCase.expect, run).every((check) => check.pass));
  assert.isFalse(
    gradeSample(testCase.expect, {
      ...run,
      calls: [{ ...retry, failed: true }, run.calls[0]!],
    }).every((check) => check.pass),
  );
});

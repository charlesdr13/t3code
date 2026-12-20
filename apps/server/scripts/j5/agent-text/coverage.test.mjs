import * as NodeAssert from "node:assert/strict";
import { test } from "vite-plus/test";
import { checkCoverage, isJ5, validateCases } from "./coverage.mjs";
import cases from "./cases.json" with { type: "json" };

const ok = {
  tool: "j5_sample",
  id: "read",
  input: { name: "plan" },
  label: "Read",
  expect: "success",
};
const denied = {
  ...ok,
  id: "denied",
  label: "Refused",
  expect: "capability_denied",
  fixture: "denied",
};
const base = { legacy: ["j5_old"], examples: [ok, denied] };
const registry = ["j5_sample", "j5_old", "t3_thread_read"];
const success = { ...ok, result: { title: "Plan" }, error: false };
const refusal = {
  ...denied,
  result: { code: "capability_denied", message: "Missing access." },
  error: true,
};
const run = { registry, recordings: [success, refusal] };
const compare = (head = base, changes = {}) => checkCoverage(base, head, { ...run, ...changes });

test("the shipped scenario inventory validates", () => {
  NodeAssert.equal(validateCases(cases).size, cases.examples.length);
});

test("old gaps are informational, upstream is out of scope, and wording can change", () => {
  const changed = { ...refusal, result: { ...refusal.result, message: "Access denied." } };
  NodeAssert.deepEqual(compare(base, { recordings: [changed, success] }), {
    problems: [],
    legacy: ["j5_old"],
    covered: 1,
    tools: 2,
    examples: 2,
  });
  NodeAssert.equal(isJ5("t3_queue"), true);
  NodeAssert.equal(isJ5("t3_thread_interrupt"), false);
});

test("a new registered tool cannot go missing or silently join legacy", () => {
  const update = { registry: [...registry, "j5_new"] };
  NodeAssert.match(compare(base, update).problems.join(), /j5_new has no example/);
  const exempt = { ...base, legacy: [...base.legacy, "j5_new"] };
  NodeAssert.match(compare(exempt, update).problems.join(), /cannot be added to legacy/);
});

test("one missing refusal fails even if a success is still recorded", () => {
  const head = { ...base, examples: [ok] };
  const result = compare(head, { recordings: [success] });
  NodeAssert.match(result.problems.join(), /Restore the missing j5_sample\/denied/);
});

test("retiring a tool and its cases is allowed", () => {
  const result = compare({ ...base, examples: [] }, { registry: ["j5_old"], recordings: [] });
  NodeAssert.deepEqual(result.problems, []);
});

test("a renamed tool reports stale examples and missing coverage together", () => {
  const { problems } = compare(base, { registry: ["j5_old", "j5_renamed"], recordings: [] });
  NodeAssert.equal(problems.length, 3);
  NodeAssert.match(problems[0], /j5_sample\/read targets an unregistered tool/);
  NodeAssert.match(problems[1], /j5_sample\/denied targets an unregistered tool/);
  NodeAssert.match(problems[2], /j5_renamed has no example/);
});

test("a real example can retire a legacy gap", () => {
  const added = { ...ok, tool: "j5_old" };
  const head = { legacy: [], examples: [...base.examples, added] };
  const result = compare(head, { recordings: [...run.recordings, { ...success, ...added }] });
  NodeAssert.deepEqual(result.problems, []);
  NodeAssert.deepEqual(result.legacy, []);
});

test("missing, malformed, placeholder, wrong-input and wrong-outcome captures fail", () => {
  for (const patch of [
    { result: null },
    { result: {} },
    { result: { ok: true } },
    { error: undefined },
    { input: {} },
    { error: true, result: refusal.result },
  ]) {
    NodeAssert.ok(
      compare(base, { recordings: [{ ...success, ...patch }, refusal] }).problems.length,
    );
  }
  NodeAssert.match(compare(base, { recordings: [success] }).problems.join(), /no recording/);
  NodeAssert.match(
    compare(base, {
      recordings: [success, { ...refusal, result: { code: "missing", message: "Missing." } }],
    }).problems.join(),
    /expected capability_denied and got missing/,
  );
});

test("duplicates, invalid declarations and incomplete exports fail closed", () => {
  NodeAssert.throws(() => compare({ ...base, examples: [ok, ok] }), /Duplicate example/);
  NodeAssert.throws(() => compare({ ...base, examples: [{ ...ok, input: [] }] }), /Invalid input/);
  NodeAssert.throws(() => compare(base, { recordings: [success, success] }), /Duplicate recording/);
  NodeAssert.throws(() => compare(base, { registry: [] }), /Missing J5 registry/);
  NodeAssert.throws(
    () => compare(base, { registry: [...registry, "j5_sample"] }),
    /duplicate tool/,
  );
  NodeAssert.throws(() => compare(base, { recordings: null }), /recording list/);
});

test("changing a refusal to a second success cannot conceal lost coverage", () => {
  const replacement = { ...denied, expect: "success" };
  const result = compare(
    { ...base, examples: [ok, replacement] },
    { recordings: [success, { ...success, ...replacement }] },
  );
  NodeAssert.match(result.problems.join(), /switched between success and refusal/);
});

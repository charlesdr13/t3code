// pnpm agent-text:check [--base-ref <branch-or-sha>] [--recordings <output.json>]
// Add stable IDs and synthetic inputs in cases.json. Remove a legacy entry on its
// first example. record.mjs runs only tool families with isolated dependencies.
import * as Effect from "effect/Effect";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeUtil from "node:util";
import { checkCoverage, validateCases } from "./coverage.mjs";
import { recordExamples } from "./record.mjs";

const manifest = "apps/server/scripts/j5/agent-text/cases.json";
const read = (file) => JSON.parse(NodeFS.readFileSync(file, "utf8"));

function baseline(ref, cases) {
  const git = (...args) => NodeChildProcess.execFileSync("git", args, { encoding: "utf8" }).trim();
  const base = git("merge-base", "HEAD", ref);
  if (git("ls-tree", "--full-tree", "--name-only", base, "--", manifest)) {
    return {
      name: "merge base " + base.slice(0, 12),
      cases: JSON.parse(git("show", base + ":" + manifest)),
    };
  }
  // Only the adoption PR lacks a previous manifest. Its legacy list needs review.
  return {
    name: "first installation (review the initial legacy list)",
    cases: { legacy: cases.legacy, examples: [] },
  };
}

function report(title, problems, legacy = []) {
  const lines = [title, ...problems.map((p) => "- " + p)];
  if (problems.length) lines.push("Fix the examples and run pnpm agent-text:check again.");
  if (legacy.length) lines.push("", "Existing gaps (informational)", legacy.join(", "));
  console.log(lines.join("\n"));
  if (process.env.GITHUB_ACTIONS === "true") {
    for (const problem of problems) {
      const escaped = problem
        .replaceAll("%", "%25")
        .replaceAll("\r", "%0D")
        .replaceAll("\n", "%0A");
      console.log(`::error file=${manifest},title=Agent text examples::${escaped}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      NodeFS.appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        "## Agent text examples\n\n" + lines.join("\n").replace(/^/gm, "    ") + "\n",
      );
    }
  }
  if (problems.length) process.exitCode = 1;
}

try {
  const { values } = NodeUtil.parseArgs({
    options: { recordings: { type: "string" }, "base-ref": { type: "string" } },
  });
  const cases = read(new URL("./cases.json", import.meta.url));
  validateCases(cases);
  const base = baseline(values["base-ref"] ?? "origin/j5/main", cases);
  const run = await Effect.runPromise(recordExamples(cases.examples));
  const result = checkCoverage(base.cases, cases, run);
  if (values.recordings && result.problems.length === 0) {
    NodeFS.writeFileSync(values.recordings, JSON.stringify(run.recordings) + "\n");
  }
  report(
    `${result.examples} recordings across ${result.covered} of ${result.tools} J5 tools. Compared with ${base.name}.\n` +
      `${result.problems.length} problems. ${result.legacy.length} existing gaps.`,
    result.problems,
    result.legacy,
  );
} catch (error) {
  // Child diagnostics already went to stderr. Never duplicate a raw trace in an annotation.
  const message =
    error.status !== undefined
      ? "Could not read the merge base. Fetch the target branch and pass --base-ref if needed."
      : error.message;
  report("Agent text examples could not be checked.", [message]);
  process.exitCode = 2;
}

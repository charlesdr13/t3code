// Run only in a disposable, read-only PR job. The checkouts and their code
// (including this program) are untrusted. Never run this in the publishing job.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const read = (file) => NodeFS.readFileSync(file, "utf8");
const fixture = (file) => read(new URL(file, import.meta.url));

function snapshot(root) {
  const sha = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  const cwd = NodePath.resolve(root, "apps/server/src/provider");
  // Reuse each revision's registration dependencies and provider adapters.
  // Stop before the assertions. Don't silently lose registrations if the fixture moves.
  const test = read(NodePath.join(cwd, "AgentContextBudget.test.ts"));
  const setup = test.split("// Claude Code loads")[0].replace(/^import .*@effect\/vitest.*$/m, "");
  if (setup.includes("it.effect(") || !setup.includes("const layerAdvertisedTools"))
    throw Error("Update the agent text capture for the new budget fixture.");

  // A PR started before the examples checker landed may have no recorder.
  const manifest = NodePath.resolve(root, "apps/server/scripts/j5/agent-text/cases.json");
  const record = NodeFS.existsSync(manifest)
    ? `
      import { recordExamples } from "../../scripts/j5/agent-text/record.mjs";
      import cases from "../../scripts/j5/agent-text/cases.json" with { type: "json" };
      const { recordings } = await Effect.runPromise(recordExamples(cases.examples));
      const labels = new Map(cases.examples.map(c => [c.tool + "/" + c.id, c.label]));
      for (const r of recordings) r.label = labels.get(r.tool + "/" + r.id);
    `
    : "const recordings = [];";
  const result = NodeChildProcess.execFileSync(
    process.execPath,
    ["--input-type=module-typescript"],
    {
      cwd,
      encoding: "utf8",
      timeout: 90000,
      maxBuffer: 4 * 1024 * 1024,
      input: [setup, record, fixture("playbooks.ts.in"), fixture("providers.ts.in")].join("\n"),
      env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
    },
  );
  // In-memory migrations log before the final JSON line.
  return { ...JSON.parse(result.trimEnd().split("\n").at(-1)), sha };
}

const [number, baseRoot, headRoot, path] = process.argv.slice(2);
const before = snapshot(baseRoot);
const after = snapshot(headRoot);
NodeFS.writeFileSync(path, JSON.stringify({ version: 1, pr: Number(number), before, after }));

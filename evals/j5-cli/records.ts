// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Manifest } from "./manifest.ts";
import type { prepare } from "./source.ts";
import {
  done,
  failed,
  preliminary,
  queue,
  regression,
  type Capacity,
  type Row,
  type Task,
} from "./schedule.ts";
import { emptyUsage, type Usage } from "./usage.ts";

export type Inputs = ReturnType<typeof prepare> & {
  notifyTo?: string | undefined;
  request: Manifest;
  runId: string;
  image: string;
  versions: { codex: string; claude: string };
  commandStartedAt?: string;
  submittedAt: string;
  capacity: Capacity;
};
export type State =
  | "running"
  | "pausing"
  | "paused"
  | "stopping"
  | "stopped"
  | "cancelling"
  | "cancelled"
  | "completed"
  | "interrupted";
export type Run = {
  dir: string;
  inputs: Inputs;
  state: State;
  reason: string | null;
  codexHold: "authentication" | "inconclusive" | null;
  finishedAt: string | null;
  jobs: ReturnType<typeof queue>;
  active: Map<number, Task>;
  usage: Usage;
  shell: Usage;
};

const add = (sum: Usage, usage: Usage | undefined) => {
  if (!usage) return;
  sum.inputTokens += usage.inputTokens;
  sum.cachedInputTokens += usage.cachedInputTokens;
  sum.outputTokens += usage.outputTokens;
  sum.apiCostUsd += usage.apiCostUsd;
};

export const atomic = (file: string, value: string) => {
  NodeFS.writeFileSync(file + ".tmp", value, { flush: true });
  NodeFS.renameSync(file + ".tmp", file);
};

export const readRows = (dir: string): Row[] => {
  const data = NodeFS.readFileSync(NodePath.join(dir, "results.jsonl"), "utf8");
  return data
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Row);
};

export const restore = (dir: string): Run => {
  const inputs = JSON.parse(
    NodeFS.readFileSync(NodePath.join(dir, "manifest.json"), "utf8"),
  ) as Inputs;
  if (inputs.plan.protocol !== 1) throw new Error("Incompatible saved run protocol");
  const rows = readRows(dir);
  const usage = emptyUsage(),
    shell = emptyUsage();
  for (const row of rows) {
    add(usage, row.usage);
    add(shell, row.shellUsage);
  }
  const status = JSON.parse(NodeFS.readFileSync(NodePath.join(dir, "status.json"), "utf8")) as Pick<
    Run,
    "state" | "reason" | "finishedAt" | "codexHold"
  >;
  return {
    dir,
    inputs,
    jobs: queue(inputs.plan, rows),
    active: new Map(),
    usage,
    shell,
    state: status.state,
    codexHold: status.codexHold ?? null,
    reason: status.reason,
    finishedAt: status.finishedAt,
  };
};

export const append = (run: Run, row: Row) => {
  NodeFS.appendFileSync(NodePath.join(run.dir, "results.jsonl"), JSON.stringify(row) + "\n", {
    flush: true,
  });
  add(run.usage, row.usage);
  add(run.shell, row.shellUsage);
};

export const failures = (run: Run) =>
  run.jobs.flatMap(({ settings, cells }) =>
    cells
      .filter((c) => preliminary(c) || failed(c) || c.errors || c.unsupported)
      .map((c) => ({
        jobId: settings.jobId,
        id: c.item.id,
        graded: c.graded,
        passed: c.passed,
        preliminary: preliminary(c),
        firstMiss: c.firstMiss,
        baseline: c.item.baseline,
        failed: failed(c),
        regression: regression(c),
        infrastructureErrors: c.errors,
        unsupported: c.unsupported,
      })),
  );

const timing = ({ inputs, finishedAt }: Run) => {
  const submitted = Date.parse(inputs.submittedAt);
  const start = Date.parse(inputs.commandStartedAt ?? inputs.submittedAt);
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  return { wallMs: end - start, preparationMs: submitted - start, scheduledMs: end - submitted };
};

const versionLabel = (version: string) => (version === "unknown" ? "unverified" : version);

const warnings = ({ dir, inputs, codexHold }: Run) => {
  const file = NodePath.join(dir, "warnings.log");
  const versions = inputs.plan.jobs.flatMap(({ jobId, harness, baseline }) => {
    const current = inputs.versions[harness];
    if (!baseline || current === baseline.cliVersion) return [];
    const prior = versionLabel(baseline.cliVersion);
    return [
      `${jobId} CLI ${prior} → ${current}. A CLI change may explain differences from baseline.`,
    ];
  });
  if (codexHold === "inconclusive")
    versions.unshift(
      "Codex recovery was inconclusive or interrupted. Check for worker errors across affected runs, then run evals resume " +
        inputs.runId,
    );
  if (codexHold === "authentication")
    versions.unshift(
      "Codex authentication failed. If nobody has renewed the shared login yet, run evals login-codex once. Then run evals resume " +
        inputs.runId,
    );
  return NodeFS.existsSync(file)
    ? versions.concat(NodeFS.readFileSync(file, "utf8").trim().split("\n"))
    : versions;
};

export const status = (run: Run) => ({
  runId: run.inputs.runId,
  dir: run.dir,
  state: run.state,
  codexHold: run.codexHold,
  codexHeld: !!run.codexHold,
  modelManifest: run.inputs.plan.modelManifest,
  reason: run.reason,
  finishedAt: run.finishedAt,
  ...timing(run),
  workers: run.active.size,
  warnings: warnings(run),
  capacity: run.inputs.capacity,
  jobs: run.jobs
    .map(({ settings, cells }) => ({
      jobId: settings.jobId,
      model: settings.model,
      harness: settings.harness,
      cases: cells.length,
      sampled: cells.filter((c) => c.graded > 0).length,
      firstMisses: cells.filter((c) => c.firstMiss).map((c) => c.item.id),
      preliminaryMisses: cells.filter(preliminary).map((c) => c.item.id),
      completed: cells.filter(done).length,
      graded: cells.reduce((n, c) => n + c.graded, 0),
      passed: cells.reduce((n, c) => n + c.passed, 0),
      failed: cells.filter(failed).length,
      regressions: cells.filter(regression).map((c) => c.item.id),
      infrastructureErrors: cells.reduce((n, c) => n + c.errors, 0),
      unsupported: cells.filter((c) => c.unsupported).length,
      running: [...run.active.values()]
        .filter((task) => task.jobId === settings.jobId)
        .map((task) => task.id),
    }))
    .toSorted((a, b) => a.jobId.localeCompare(b.jobId, undefined, { numeric: true })),
});

const tokens = (usage: Usage) =>
  `${usage.inputTokens} input, ${usage.cachedInputTokens} cached, ${usage.outputTokens} output, $${usage.apiCostUsd.toFixed(2)} reported API equivalent`;

export const save = (run: Run) => {
  const info = status(run);
  const lines = [
    "# CLI eval " + info.runId,
    "",
    run.inputs.provenance.commit +
      " · " +
      info.state +
      " · " +
      Math.round(info.wallMs / 1000) +
      `s elapsed (${Math.round(info.preparationMs / 1000)}s preparing, ${Math.round(info.scheduledMs / 1000)}s since submission)`,
    info.reason ?? "",
    ...info.warnings,
    "",
    "Agent tokens — " + tokens(run.usage),
    "",
    "Simulator tokens — " + tokens(run.shell),
  ];
  for (const job of info.jobs) {
    const { cells, settings } = run.jobs.find((j) => j.settings.jobId === job.jobId)!;
    lines.push(
      "",
      `## ${job.jobId} · ${job.harness} · ${job.model} · ${settings.effort}`,
      "",
      `CLI ${run.inputs.versions[job.harness]}` +
        (settings.baseline ? ` · baseline CLI ${versionLabel(settings.baseline.cliVersion)}` : ""),
      "",
      `${job.completed}/${job.cases} cases complete, ${job.passed}/${job.graded} samples passed, ${job.failed} cases failed, ${job.infrastructureErrors} infrastructure errors, ${job.unsupported} unsupported.`,
      "",
      "| Case | Kind | Passed / graded | Baseline | Outcome |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const c of cells) {
      const outcome = c.unsupported
        ? "unsupported"
        : !done(c)
          ? preliminary(c)
            ? "preliminary miss"
            : "pending"
          : regression(c)
            ? "observed regression"
            : failed(c)
              ? "failed"
              : "passed";
      lines.push(
        "| " +
          [
            c.item.id,
            c.item.kind,
            c.passed + "/" + c.graded,
            c.item.baseline === null ? "—" : c.item.baseline.passed + "/" + c.item.baseline.graded,
            outcome,
          ].join(" | ") +
          " |",
      );
    }
    for (const [kind, members] of Map.groupBy(cells, (c) => c.item.kind)) {
      lines.push(
        "",
        "**" +
          kind +
          "** " +
          members.reduce((n, c) => n + c.passed, 0) +
          "/" +
          members.reduce((n, c) => n + c.graded, 0) +
          " samples passed",
      );
    }
  }
  atomic(NodePath.join(run.dir, "summary.md"), lines.join("\n") + "\n");
  atomic(NodePath.join(run.dir, "status.json"), JSON.stringify(info));
  return info;
};

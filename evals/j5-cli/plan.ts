// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import type { Manifest } from "./manifest.ts";
import { type loadModelManifest, manifestModelsForHarness, resolveTier } from "./modelTier.ts";
import { loadCases } from "./upstream.ts";

type Job = Manifest["jobs"][number];
type Prior = {
  runId?: string;
  commit?: string;
  jobId?: string;
  id: string;
  model: string;
  cliVersion?: string;
  harness: string;
  catalog?: string;
  pass: boolean;
  error?: string;
};
const comparison = (job: Job, model: string) => {
  if (!job.baseline) return;
  const { path, jobId } =
    typeof job.baseline === "string" ? { path: job.baseline, jobId: undefined } : job.baseline;
  const data = NodeFS.readFileSync(path, "utf8");
  const rows = data
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Prior)
    .filter((row) => jobId === undefined || row.jobId === jobId);
  if (new Set(rows.map((row) => row.jobId)).size > 1) throw new Error("Choose one baseline jobId.");
  if (new Set(rows.map((row) => row.runId)).size > 1)
    throw new Error("Baseline job spans multiple runs.");
  if (new Set(rows.map((row) => row.commit)).size > 1)
    throw new Error("Baseline job spans multiple commits.");
  if (rows.some((row) => row.model !== model))
    throw new Error(
      "Baseline used " +
        [...new Set(rows.map((row) => row.model))].join(", ") +
        " but this job uses " +
        model +
        ". Pin a matching model.",
    );
  const cliVersions = [...new Set(rows.map((row) => row.cliVersion ?? "unknown"))];
  if (cliVersions.length > 1) throw new Error("Baseline mixes CLI versions.");
  if (
    rows.length === 0 ||
    rows.some(
      (row) =>
        row.harness !== job.harness ||
        (row.catalog ?? "j5") !== (job.catalog ?? "j5") ||
        typeof row.id !== "string" ||
        typeof row.pass !== "boolean",
    )
  ) {
    throw new Error("Baseline must contain results for the same harness, catalog and model.");
  }
  const rates = new Map<string, { passed: number; graded: number }>();
  for (const [id, members] of Map.groupBy(
    rows.filter((row) => row.error === undefined),
    (row) => row.id,
  )) {
    rates.set(id, { passed: members.filter((row) => row.pass).length, graded: members.length });
  }
  return {
    rates,
    identity: {
      sha256: NodeCrypto.createHash("sha256").update(data).digest("hex"),
      runId: rows[0]!.runId,
      commit: rows[0]!.commit,
      jobId: rows[0]!.jobId,
      cliVersion: cliVersions[0]!,
    },
  };
};

export const expand = (
  request: Manifest,
  { manifest, source }: Awaited<ReturnType<typeof loadModelManifest>>,
) => {
  const jobs = request.jobs.map((job, index) => {
    const jobId = "job-" + (index + 1);
    const {
      harness,
      catalog = "j5",
      effort = "high",
      samples,
      maxTurns = 8,
      timeoutMinutes = 10,
    } = job;
    const model = "model" in job ? job.model : resolveTier("floor", harness, manifest)[0]!;
    if (!manifestModelsForHarness(harness, manifest).includes(model))
      throw new Error(
        `${jobId}: ${harness} model ${model} is absent from the ${source} manifest. ` +
          "For an intentionally unlisted model, set EVAL_MODEL_MANIFEST to a snapshot that includes it.",
      );
    if (harness === "codex" && effort === "max") throw new Error(jobId + ": invalid Codex effort");
    const ids = "cases" in job ? job.cases : [];
    const baseline = comparison(job, model);
    const cases = loadCases(ids, catalog, "suite" in job ? job.suite : "all")
      .filter((item) => (item.setup.harness ?? harness) === harness)
      .map(({ id, kind, maxSteps }) => ({
        id,
        kind,
        maxTurns: maxSteps ?? maxTurns,
        baseline: baseline?.rates.get(id) ?? null,
      }));
    const eligible = new Set(cases.map((item) => item.id));
    const missing = ids.filter((id) => !eligible.has(id));
    if (!cases.length || missing.length || eligible.size !== cases.length)
      throw new Error(jobId + ": empty, duplicate or ineligible cases " + missing.join(", "));
    if (baseline && !cases.some((item) => item.baseline !== null))
      throw new Error(jobId + ": no matching graded baseline cases");
    return {
      jobId,
      harness,
      catalog,
      model,
      effort,
      timeoutMinutes,
      samples: samples ?? null,
      minSamples: cases.length * (samples ?? 2),
      maxSamples: cases.length * (samples ?? 3),
      baseline: baseline?.identity ?? null,
      cases,
    };
  });
  if (request.stopOnRegression && !jobs.some((job) => job.baseline))
    throw new Error("stopOnRegression requires a baseline.");
  return {
    protocol: 1,
    modelManifest: {
      source,
      sha256: NodeCrypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    },
    jobs,
    stopOnRegression: request.stopOnRegression ?? false,
  };
};
export type Plan = ReturnType<typeof expand>;
export type ResolvedJob = Plan["jobs"][number];

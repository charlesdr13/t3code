import type { Plan, ResolvedJob } from "./plan.ts";
import type { Usage } from "./usage.ts";

export type Capacity = { host: number; claude: number; codex: number; haiku: number };
export type Result = {
  pass: boolean;
  codexAuth?: "unauthorized" | "refresh_failed" | undefined;
  error?: string | undefined;
  unsupported?: boolean;
  durationMs: number;
  usage?: Usage | undefined;
  shellUsage?: Usage | undefined;
};
export type Row = Result & {
  codexAuthProbe?: boolean;
  jobId: string;
  id: string;
  sample: number;
  attempt: number;
  startedAt: string;
  slot: number;
};
type Case = ResolvedJob["cases"][number];
export type Task = Omit<ResolvedJob, "cases" | "baseline"> &
  Case & { sample: number; attempt: number };
export type Cell = {
  item: Case;
  busy: boolean;
  firstMiss: boolean;
  graded: number;
  passed: number;
  errors: number;
  authErrors: number;
  needsAuthRetry: boolean;
  attempts: number;
  unsupported: boolean;
  target: number;
  adaptive: boolean;
};

export const done = (c: Cell) => c.unsupported || c.graded >= c.target;
export const failed = (c: Cell) => done(c) && !c.unsupported && c.passed * 2 <= c.graded;
export const preliminary = (c: Cell) => !done(c) && c.graded > c.passed;
const perfect = ({ item: { baseline } }: Cell) =>
  baseline !== null && baseline.passed === baseline.graded;
export const regression = (c: Cell) => perfect(c) && failed(c);

export const record = (c: Cell, row: Result) => {
  c.busy = false;
  c.attempts++;
  c.needsAuthRetry = !!row.codexAuth;
  if (row.codexAuth) c.authErrors++;
  if (row.unsupported) c.unsupported = true;
  else if (row.error !== undefined) c.errors++;
  else {
    if (!c.graded) c.firstMiss = !row.pass;
    c.graded++;
    if (row.pass) c.passed++;
    if (c.adaptive && c.graded === 2 && c.passed === 1) c.target = 3;
  }
};

export const queue = (plan: Pick<Plan, "jobs">, rows: readonly Row[] = []) => {
  const jobs = plan.jobs.map(({ cases, ...settings }) => ({
    settings,
    cells: cases.map((item): Cell => ({
      item,
      busy: false,
      firstMiss: false,
      graded: 0,
      passed: 0,
      errors: 0,
      authErrors: 0,
      needsAuthRetry: false,
      attempts: 0,
      unsupported: false,
      target: settings.samples ?? 2,
      adaptive: settings.samples === null,
    })),
  }));
  for (const row of rows) {
    const cell = jobs
      .find((j) => j.settings.jobId === row.jobId)
      ?.cells.find((c) => c.item.id === row.id);
    if (!cell || row.attempt !== cell.attempts + 1 || row.sample !== cell.graded + 1 || done(cell))
      throw new Error("Unexpected sample record in results.jsonl");
    record(cell, row);
  }
  return jobs;
};
type Jobs = ReturnType<typeof queue>;
export const firstPass = (jobs: Jobs) =>
  jobs.every((j) => j.cells.every((c) => c.graded > 0 || c.unsupported));
export const complete = (jobs: Jobs) => jobs.every((j) => j.cells.every(done));

const priority = (c: Cell) => {
  if (c.graded > c.passed && c.graded <= 2) return 0;
  if (!c.graded) return perfect(c) ? 1 : 2;
  return 3 + c.graded;
};

export type Runnable = {
  jobs: Jobs;
  active: Map<number, Task>;
  state: string;
  codexHeld?: boolean;
};
// Rotate equal allocations, giving a new run first claim on the next released slot.
export const allocate = <R extends Runnable>(runs: R[], budget: Capacity, recovering = false) => {
  const active = runs.flatMap((r) => [...r.active.values()]);
  if (active.length >= budget.host || active.length >= budget.haiku) return;
  const available = (h: ResolvedJob["harness"]) =>
    active.filter((t) => t.harness === h).length < (recovering && h === "codex" ? 1 : budget[h]);
  const retryOnly =
    recovering &&
    runs.some(
      (r) =>
        r.state === "running" &&
        !r.codexHeld &&
        r.jobs.some((j) => j.settings.harness === "codex" && j.cells.some((c) => c.needsAuthRetry)),
    );
  for (const run of runs.toSorted((a, b) => a.active.size - b.active.size)) {
    if (run.state !== "running") continue;
    for (const job of run.jobs) {
      if (!available(job.settings.harness)) continue;
      if (job.settings.harness === "codex" && run.codexHeld) continue;
      let cell: Cell | undefined;
      for (const c of job.cells) {
        if (job.settings.harness === "codex" && retryOnly && !c.needsAuthRetry) continue;
        if (!c.busy && !done(c) && (!cell || priority(c) < priority(cell))) cell = c;
      }
      if (!cell) continue;
      runs.push(...runs.splice(runs.indexOf(run), 1));
      run.jobs.push(...run.jobs.splice(run.jobs.indexOf(job), 1));
      cell.busy = true;
      const task = {
        ...job.settings,
        ...cell.item,
        sample: cell.graded + 1,
        attempt: cell.attempts + 1,
      };
      let slot = 1;
      while (run.active.has(slot)) slot++;
      run.active.set(slot, task);
      return { run, cell, slot, task };
    }
  }
};

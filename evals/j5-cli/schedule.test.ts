import { assert, it } from "@effect/vitest";
import type { ResolvedJob } from "./plan.ts";
import { allocate, complete, queue, record, regression, type Task, type Row } from "./schedule.ts";

const job = (jobId: string, harness: "codex" | "claude", size: number): ResolvedJob => ({
  jobId,
  harness,
  catalog: "j5",
  effort: "high",
  model: "fixture",
  timeoutMinutes: 1,
  samples: 1,
  minSamples: size,
  maxSamples: size,
  baseline: null,
  cases: Array.from({ length: size }, (_, i) => ({
    id: "case-" + i,
    baseline: null,
    kind: "guard",
    maxTurns: 1,
  })),
});
const run = (...jobs: ResolvedJob[]) => ({
  jobs: queue({ jobs, protocol: 1, stopOnRegression: false }),
  active: new Map<number, Task>(),
  state: "running",
});
const budget = { host: 4, claude: 2, codex: 4, haiku: 4 };
it("immediately backfills uneven four-slot Codex jobs without duplicate samples", () => {
  const work = run(job("only", "codex", 9));
  const active = new Map<number, NonNullable<ReturnType<typeof allocate>>>();
  const completed: string[] = [];
  const fill = () => {
    for (let next = allocate([work], budget); next; next = allocate([work], budget))
      active.set(next.slot, next);
  };
  fill();
  assert.equal(active.size, 4);
  for (const slot of [2, 2, 4, 3, 4, 1, 4, 3, 2]) {
    const { task, cell } = active.get(slot)!;
    active.delete(slot);
    work.active.delete(slot);
    completed.push(task.id);
    record(cell, { pass: true, durationMs: slot });
    fill();
    assert.equal(active.size, Math.min(4, 9 - completed.length));
  }
  assert.deepStrictEqual(completed, [
    "case-1",
    "case-4",
    "case-3",
    "case-2",
    "case-6",
    "case-0",
    "case-8",
    "case-7",
    "case-5",
  ]);
  assert.isTrue(complete(work.jobs));
});

it("shares host and simulator slots across builders, then rotates eligible jobs", () => {
  const first = run(job("a", "claude", 4), job("b", "codex", 4), job("c", "claude", 4));
  const other = run(job("d", "codex", 4));
  const runs = [first, other];
  const next = () => allocate(runs, { ...budget, haiku: 3 });
  const a = next()!;
  assert.equal(a.task.jobId, "a");
  assert.equal(next()!.task.jobId, "d");
  assert.equal(next()!.task.jobId, "b");
  assert.isUndefined(next());
  assert.isUndefined(allocate(runs, { ...budget, codex: 2, claude: 1 }));
  first.active.delete(a.slot);
  record(a.cell, { pass: true, durationMs: 1 });
  assert.equal(next()!.task.jobId, "d");
  assert.equal(allocate(runs, budget)!.task.jobId, "c");
});

it("rebuilds a baseline miss and its retry from disk, then confirms a split before ordinary repeats", () => {
  const adaptive = { ...job("one", "codex", 3), samples: null };
  adaptive.cases[1]!.baseline = 1;
  const plan = { jobs: [adaptive], protocol: 1, stopOnRegression: false };
  const rows: Row[] = [];
  const attempt = (pass: boolean, error?: string) => {
    const work = { ...run(adaptive), jobs: queue(plan, rows) };
    const { task, cell } = allocate([work], budget)!;
    const row = { ...task, startedAt: "fixture", durationMs: 1, slot: 1, pass, error };
    rows.push(row);
    record(cell, row);
    return { cell, task };
  };
  assert.equal(attempt(false, "offline").task.id, "case-1");
  assert.equal(attempt(false).task.sample, 1);
  assert.isFalse(regression(attempt(true).cell));
  assert.isTrue(regression(attempt(false).cell));
  assert.equal(attempt(true).task.id, "case-0");
  assert.equal(attempt(true).task.id, "case-2");
  assert.throws(() => queue(plan, [...rows, rows[0]!]), /Unexpected sample/);
});

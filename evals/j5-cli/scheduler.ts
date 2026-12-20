// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  allocate,
  complete,
  firstPass,
  record,
  regression,
  type Capacity,
  type Result,
  type Task,
} from "./schedule.ts";
import {
  append,
  atomic,
  failures,
  readRows,
  restore,
  save,
  status,
  type Inputs,
  type Run,
} from "./records.ts";

export type Pool = {
  execute: (slot: number, task: Task) => Promise<Result>;
  close: () => Promise<void>;
};
export type Event = "first pass" | "regression" | "paused" | "final";
type Active = Run & { pool: Pool; recent: string[]; closing: boolean };
export type Command = "status" | "failures" | "case" | "pause" | "resume" | "cancel";
export const createScheduler = (
  root: string,
  budget: Capacity,
  workers: (run: Run, tokenFile?: string) => Pool,
  notify: (run: Run, event: Event, detail?: string) => void,
) => {
  const runs: Active[] = [];
  const directory = (id: string) => {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid run ID");
    return NodePath.join(root, id);
  };
  const finish = async (run: Active) => {
    if (run.closing) return;
    run.closing = true;
    try {
      await run.pool.close();
    } catch {
      run.reason = "Worker cleanup failed. Inspect Docker before resuming.";
      run.state = "pausing";
    }
    run.active.clear();
    runs.splice(runs.indexOf(run), 1);
    run.state =
      run.state === "pausing"
        ? "paused"
        : run.state === "cancelling"
          ? "cancelled"
          : run.state === "stopping"
            ? "stopped"
            : "completed";
    if (run.state !== "paused") run.finishedAt = new Date().toISOString();
    save(run);
    notify(run, run.state === "paused" ? "paused" : "final");
    pump();
  };
  const settle = (run: Active) => {
    if (!run.active.size && (run.state !== "running" || complete(run.jobs))) void finish(run);
  };
  const execute = async ({
    run,
    slot,
    cell,
    task,
  }: NonNullable<ReturnType<typeof allocate<Active>>>) => {
    const startedAt = new Date().toISOString();
    let result: Result;
    try {
      result = await run.pool.execute(slot, task);
    } catch (cause) {
      result = {
        pass: false,
        error: cause instanceof Error ? cause.message : String(cause),
        durationMs: Date.now() - Date.parse(startedAt),
      };
    }
    run.active.delete(slot);
    if (run.closing) return;
    const before = firstPass(run.jobs);
    const { model, harness, catalog, effort, id, jobId, sample, attempt, kind } = task;
    const row = {
      ...result,
      model,
      harness,
      catalog,
      effort,
      id,
      jobId,
      sample,
      attempt,
      kind,
      startedAt,
      slot,
      commit: run.inputs.provenance.commit,
      baseline: run.inputs.plan.jobs.find((job) => job.jobId === jobId)!.baseline,
      dispatchMs: Date.now() - Date.parse(startedAt),
      cliVersion: run.inputs.versions[harness],
      runId: run.inputs.runId,
    };
    append(run, row);
    record(cell, row);
    run.recent.push(
      result.unsupported ? "" : (result.error?.split("\n")[0]?.replace(/\d+/g, "#") ?? ""),
    );
    if (run.recent.length > 5) run.recent.shift();
    if (regression(cell)) {
      if (run.inputs.plan.stopOnRegression) {
        run.state = "stopping";
        run.reason = "Observed regression from baseline in " + jobId + " / " + id;
      }
      const baseline = cell.item.baseline!;
      notify(
        run,
        "regression",
        `${jobId}/${id} baseline ${baseline.passed}/${baseline.graded}, observed ${cell.passed}/${cell.graded}`,
      );
    } else if (
      run.state === "running" &&
      result.error &&
      !result.unsupported &&
      (cell.errors >= 2 || run.recent.filter((e) => e === run.recent.at(-1)).length >= 2)
    ) {
      run.state = "pausing";
      run.reason = "Repeated infrastructure errors in " + jobId + " / " + id;
    }
    if (!before && firstPass(run.jobs)) notify(run, "first pass");
    save(run);
    settle(run);
    pump();
  };
  function pump() {
    for (let next = allocate(runs, budget); next; next = allocate(runs, budget)) {
      void execute(next);
    }
  }
  const start = (run: Run, tokenFile?: string) => {
    const current: Active = {
      ...run,
      pool: workers(run, tokenFile),
      state: "running",
      reason: null,
      recent: [],
      closing: false,
    };
    if (run.inputs.plan.stopOnRegression && run.jobs.some((j) => j.cells.some(regression)))
      current.state = "stopping";
    save(current);
    runs.push(current);
    settle(current);
    pump();
    return status(current);
  };
  return {
    busy: () => runs.length > 0,
    submit: (inputs: Inputs, tokenFile?: string) => {
      const dir = directory(inputs.runId);
      if (inputs.plan.protocol !== 1) throw new Error("Incompatible worker protocol");
      NodeFS.writeFileSync(NodePath.join(dir, "results.jsonl"), "", { flag: "wx" });
      atomic(NodePath.join(dir, "manifest.json"), JSON.stringify(inputs, null, 2));
      atomic(
        NodePath.join(dir, "status.json"),
        JSON.stringify({ state: "interrupted", reason: null, finishedAt: null }),
      );
      return start(restore(dir), tokenFile);
    },
    handle: (command: Command, id: string, jobId?: string, caseId?: string, tokenFile?: string) => {
      const active = runs.find((r) => r.inputs.runId === id);
      const run = active ?? restore(directory(id));
      if (!active && ["running", "pausing", "stopping", "cancelling"].includes(run.state)) {
        run.state =
          run.state === "cancelling"
            ? "cancelled"
            : run.state === "pausing"
              ? "paused"
              : run.state === "stopping"
                ? "stopped"
                : "interrupted";
        if (run.state === "cancelled" || run.state === "stopped") {
          run.finishedAt = new Date().toISOString();
          notify(run, "final");
        }
        save(run);
      }
      if (command === "status") return status(run);
      if (command === "failures") return failures(run);
      if (command === "case") {
        if (
          !run.jobs.some(
            (j) => j.settings.jobId === jobId && j.cells.some((c) => c.item.id === caseId),
          )
        )
          throw new Error("Unknown job or case");
        return readRows(run.dir).filter((row) => row.jobId === jobId && row.id === caseId);
      }
      if (active?.closing) throw new Error("Draining workers. Check status.");
      if (command === "cancel" && active) {
        active.state = "cancelling";
        save(active);
        void finish(active);
      } else if (command === "cancel" && ["paused", "interrupted"].includes(run.state)) {
        run.state = "cancelled";
        run.finishedAt = new Date().toISOString();
        save(run);
        notify(run, "final");
      } else if (command === "pause" && active?.state === "running") {
        active.state = "pausing";
        save(active);
        settle(active);
      } else if (command === "resume" && !active && ["paused", "interrupted"].includes(run.state)) {
        return start(run, tokenFile);
      } else throw new Error("Cannot " + command + " a " + run.state + " run");
      return status(run);
    },
  };
};

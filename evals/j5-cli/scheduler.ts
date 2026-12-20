// @effect-diagnostics nodeBuiltinImport:off globalDate:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import {
  allocate,
  complete,
  done,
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
export type Event = "first pass" | "regression" | "Codex held" | "paused" | "final";
type Active = Run & { pool: Pool; recent: string[]; closing: boolean };
export type Command = "status" | "failures" | "case" | "pause" | "resume" | "cancel";
export const createScheduler = (
  root: string,
  budget: Capacity,
  workers: (run: Run, tokenFile?: string) => Pool,
  notify: (run: Run, event: Event, detail?: string) => void,
) => {
  const runs: Active[] = [];
  const holdFile = NodePath.join(root, "codex-held");
  let held: Run["codexHold"] = NodeFS.existsSync(holdFile)
    ? NodeFS.readFileSync(holdFile, "utf8") === "inconclusive"
      ? "inconclusive"
      : "authentication"
    : null;
  let probing: Active | undefined;
  let recovering = false;
  const hold = (reason: NonNullable<Run["codexHold"]>) => {
    recovering = false;
    probing = undefined;
    held = reason;
    atomic(holdFile, reason);
  };
  const clearHold = () => {
    if (!held) return;
    NodeFS.rmSync(holdFile, { force: true });
    held = null;
  };
  const release = (run: Run) => {
    if (!run.codexHold) return;
    clearHold();
    run.codexHold = null;
  };
  const pending = (run: Run, harness: Task["harness"]) =>
    run.jobs.some((j) => j.settings.harness === harness && j.cells.some((c) => !done(c)));
  const awaitingProbe = (run: Run) =>
    run.jobs.some(
      (job) => job.settings.harness === "codex" && job.cells.some((cell) => cell.needsAuthRetry),
    );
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
    if (run.state === "paused") {
      if (held && pending(run, "codex")) run.codexHold = held;
    } else {
      run.finishedAt = new Date().toISOString();
      run.codexHold = null;
    }
    save(run);
    notify(run, run.state === "paused" ? "paused" : "final");
    pump();
  };
  const settle = (run: Active) => {
    if (run.codexHold && run.state === "running" && !pending(run, "claude")) run.state = "pausing";
    if (!run.active.size && (run.state !== "running" || complete(run.jobs))) void finish(run);
  };
  const execute = async (
    { run, slot, cell, task }: NonNullable<ReturnType<typeof allocate<Active>>>,
    probe: boolean,
  ) => {
    if (probe) probing = run;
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
    if (probe && result.unsupported)
      result = {
        ...result,
        unsupported: false,
        error: result.error ?? "Unsupported recovery attempt",
      };
    const before = firstPass(run.jobs);
    const { model, harness, catalog, effort, id, jobId, sample, attempt, kind } = task;
    const row = {
      ...result,
      ...(probe ? { codexAuthProbe: true } : {}),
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
    if (!probe && harness === "codex" && result.codexAuth && !recovering) {
      // A crash before a graded probe must leave the next scheduler on hold.
      atomic(holdFile, "inconclusive");
      recovering = true;
    }
    append(run, row);
    record(cell, row);
    if (probe) {
      probing = undefined;
      recovering = false;
      if (result.codexAuth) hold("authentication");
      else if (result.error !== undefined) hold("inconclusive");
      else NodeFS.rmSync(holdFile, { force: true });
    }
    run.recent.push(
      result.unsupported || result.codexAuth
        ? ""
        : (result.error?.split("\n")[0]?.replace(/\d+/g, "#") ?? ""),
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
      !probe &&
      !result.codexAuth &&
      !result.unsupported &&
      (cell.errors - cell.authErrors >= 2 ||
        run.recent.filter((e) => e === run.recent.at(-1)).length >= 2)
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
    // If every affected sample was cancelled or paused, never substitute an unrelated sample.
    if (
      recovering &&
      !runs.some(
        (run) =>
          [...run.active.values()].some((task) => task.harness === "codex") ||
          (run.state === "running" && !run.codexHold && awaitingProbe(run)),
      )
    )
      hold("inconclusive");
    if (held) {
      for (const run of runs) {
        if (run.closing || run.codexHold || run.state !== "running" || !pending(run, "codex"))
          continue;
        run.codexHold = held;
        save(run);
        notify(run, "Codex held");
        settle(run);
      }
    }
    for (
      let next = allocate(runs, budget, recovering);
      next;
      next = allocate(runs, budget, recovering)
    ) {
      void execute(next, recovering && next.task.harness === "codex");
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
    release(current);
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
    codexLoggedIn: () => {
      if (held === "authentication") clearHold();
    },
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
      const priorState = run.state;
      const priorHold = run.codexHold;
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
          run.codexHold = null;
          run.finishedAt = new Date().toISOString();
          notify(run, "final");
        }
      }
      // A pause or scheduler interruption can precede the shared hold notification.
      if (
        !active &&
        held &&
        (run.state === "paused" || run.state === "interrupted") &&
        pending(run, "codex")
      )
        run.codexHold = held;
      if (run.state !== priorState || run.codexHold !== priorHold) save(run);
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
        if (probing === active) hold("inconclusive");
        active.state = "cancelling";
        save(active);
        void finish(active);
      } else if (command === "cancel" && ["paused", "interrupted"].includes(run.state)) {
        run.state = "cancelled";
        run.codexHold = null;
        run.finishedAt = new Date().toISOString();
        save(run);
        notify(run, "final");
      } else if (command === "pause" && active?.state === "running") {
        active.state = "pausing";
        save(active);
        settle(active);
      } else if (command === "resume" && active?.state === "running" && active.codexHold) {
        release(active);
        save(active);
        pump();
      } else if (command === "resume" && !active && ["paused", "interrupted"].includes(run.state)) {
        return start(run, tokenFile);
      } else throw new Error("Cannot " + command + " a " + run.state + " run");
      return status(run);
    },
  };
};

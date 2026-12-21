// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { dockerPool } from "./docker.ts";
import { codexAuthFailure } from "./codex.ts";
import type { Result, Task } from "./schedule.ts";
import { createScheduler, type Event, type Pool } from "./scheduler.ts";
import { exportRun, integrations } from "./integrations.ts";
import { readRows, restore, status, type Inputs, type Run } from "./records.ts";
import { decodeManifest } from "./manifest.ts";

const capacity = { host: 2, claude: 1, codex: 1, haiku: 2 };
const fixture = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "eval-pool-"));
  const runId = NodeCrypto.randomUUID();
  const dir = NodePath.join(root, runId);
  NodeFS.mkdirSync(dir);
  const commit = "b".repeat(40);
  const request = decodeManifest({
    commit,
    jobs: [
      { harness: "codex", cases: ["check"] },
      { harness: "claude", cases: ["check"] },
    ],
  });
  const inputs: Inputs = {
    request,
    runId,
    capacity,
    commandStartedAt: "2026-01-01T00:00:00.000Z",
    submittedAt: "2026-01-01T00:00:12.000Z",
    image: "fixture",
    lock: "locked",
    settings: "settings",
    versions: { codex: "fixture", claude: "fixture" },
    provenance: {
      commit,
      ref: "refs/heads/main",
      tip: commit,
      remote: "origin",
      repository: "acme/app",
    },
    plan: {
      protocol: 1,
      modelManifest: { source: "bundled", sha256: "fixture" },
      stopOnRegression: false,
      jobs: request.jobs.map(({ harness }) => ({
        harness,
        jobId: harness,
        model: "fixture",
        effort: "high",
        catalog: "j5",
        timeoutMinutes: 1,
        minSamples: 2,
        maxSamples: 3,
        samples: null,
        baseline: null,
        cases: [{ id: "check", kind: "guard", maxTurns: 2, baseline: { passed: 2, graded: 2 } }],
      })),
    },
  };
  const harness = (
    execute: Pool["execute"],
    onEvent?: (run: Run, event: Event, detail?: string) => void,
  ) => {
    const drained = Promise.withResolvers<Run>();
    const scheduler = createScheduler(
      root,
      capacity,
      () => ({ execute, close: async () => {} }),
      (run, event, detail) => {
        onEvent?.(run, event, detail);
        if (event === "paused" || event === "final") drained.resolve(run);
      },
    );
    return { ...scheduler, drained: drained.promise };
  };
  return {
    inputs,
    root,
    dir,
    runId,
    harness,
    [Symbol.dispose]: () => NodeFS.rmSync(root, { recursive: true, force: true }),
  };
};
const pass = { pass: true, durationMs: 2 };
it("recognizes terminal Codex login errors without classifying tool results or usage limits", () => {
  assert.equal(codexAuthFailure({ codexErrorInfo: "unauthorized" }), "unauthorized");
  assert.equal(
    codexAuthFailure({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } } }),
    "unauthorized",
  );
  assert.equal(
    codexAuthFailure({
      message:
        "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
    }),
    "refresh_failed",
  );
  for (const error of [
    { message: "The turn ended failed after 0 tokens." },
    { codexErrorInfo: "rateLimitExceeded" },
    { codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } },
    { type: "mcpToolCall", error: { message: "refresh_token_reused" } },
    { message: "Simulated tool received 401 Unauthorized" },
  ])
    assert.isUndefined(codexAuthFailure(error));
});

it.each(["pass", "miss", "authentication", "transport", "startup"] as const)(
  "drains shared Codex work and probes once across builders with outcome %s",
  async (outcome) => {
    using f = fixture();
    const other = NodeCrypto.randomUUID();
    const otherDir = NodePath.join(f.root, other);
    NodeFS.mkdirSync(otherDir);
    const budget = { host: 4, haiku: 4, claude: 1, codex: 4 };
    const first = f.inputs.plan.jobs[0]!;
    first.samples = 1;
    f.inputs.plan.jobs[1]!.samples = 3;
    first.cases.push({ ...first.cases[0]!, id: "two" });
    const attempts: {
      id: string;
      task: Task;
      gate: ReturnType<typeof Promise.withResolvers<Result>>;
    }[] = [];
    const notices: string[] = [];
    const terminal = new Map<string, PromiseWithResolvers<Run>>([
      [f.runId, Promise.withResolvers<Run>()],
      [other, Promise.withResolvers<Run>()],
    ]);
    const probe = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const parallel = Promise.withResolvers<void>();
    const claudeNext = Promise.withResolvers<void>();
    let automatic = false;
    const make = () =>
      createScheduler(
        f.root,
        budget,
        (run) => ({
          async execute(_, task) {
            const gate = Promise.withResolvers<Result>();
            attempts.push({ id: run.inputs.runId, task, gate });
            if (task.harness === "codex" && task.attempt === 2) probe.resolve();
            if (task.harness === "claude" && task.sample === 2) claudeNext.resolve();
            if (attempts.filter((a) => a.task.harness === "codex").length === 6) parallel.resolve();
            return automatic || (task.harness === "claude" && task.sample === 3)
              ? pass
              : gate.promise;
          },
          close: async () => {},
        }),
        (run, event) => {
          if (event === "Codex held") {
            notices.push(run.inputs.runId);
            if (notices.length === 2) held.resolve();
          }
          if (event === "paused" || event === "final") terminal.get(run.inputs.runId)!.resolve(run);
        },
      );
    const scheduler = make();
    scheduler.submit(f.inputs);
    scheduler.submit({ ...f.inputs, runId: other, plan: { ...f.inputs.plan, jobs: [first] } });
    const codex = () => attempts.filter((a) => a.task.harness === "codex");
    const claude = () => attempts.filter((a) => a.task.harness === "claude");
    assert.lengthOf(codex(), 3);
    assert.lengthOf(claude(), 1);
    const failure: Result = {
      pass: false,
      error: "Codex login failed",
      codexAuth: "unauthorized",
      durationMs: 1,
    };
    codex()[0]!.gate.resolve(failure);
    codex()[2]!.gate.resolve(failure);
    claude()[0]!.gate.resolve(pass);
    await claudeNext.promise;
    assert.lengthOf(codex(), 3);
    const marker = NodePath.join(f.root, "codex-held");
    assert.equal(NodeFS.readFileSync(marker, "utf8"), "inconclusive");
    codex()[1]!.gate.resolve(pass);
    await probe.promise;
    assert.lengthOf(codex(), 4);
    assert.equal(codex()[3]!.task.id, "check");
    assert.equal(codex()[3]!.task.sample, 1);
    assert.equal(codex()[3]!.task.attempt, 2);
    if (outcome !== "pass" && outcome !== "miss") {
      if (outcome === "startup") codex()[3]!.gate.reject(new Error("Worker startup failed"));
      else
        codex()[3]!.gate.resolve(
          outcome === "authentication"
            ? failure
            : { pass: false, durationMs: 1, error: "The turn ended failed after 0 tokens." },
        );
      await held.promise;
      assert.sameMembers(notices, [f.runId, other]);
      assert.include(scheduler.handle("status", f.runId), { state: "running", codexHeld: true });
      claude()[1]!.gate.resolve(pass);
      const paused = await Promise.all([...terminal.values()].map((d) => d.promise));
      assert.lengthOf(codex(), 4);
      for (const run of paused) {
        assert.equal(run.state, "paused");
        const warning = status(run).warnings.join(" ");
        assert.include(warning, "evals resume " + run.inputs.runId);
        if (outcome === "authentication") assert.include(warning, "evals login-codex");
        else {
          assert.include(warning, "inconclusive");
          assert.notInclude(warning, "login-codex");
        }
        assert.equal(status(run).jobs.find((j) => j.harness === "codex")!.failed, 0);
        terminal.set(run.inputs.runId, Promise.withResolvers<Run>());
      }
      automatic = true;
      const restarted = make();
      restarted.handle("resume", f.runId);
      restarted.handle("resume", other);
    } else {
      codex()[3]!.gate.resolve({ ...pass, pass: outcome === "pass" });
      await parallel.promise;
      assert.isFalse(NodeFS.existsSync(marker));
      assert.isEmpty(notices);
      for (const a of codex().slice(4)) a.gate.resolve(pass);
      claude()[1]!.gate.resolve(pass);
    }
    const finished = await Promise.all([...terminal.values()].map((d) => d.promise));
    assert.isTrue(finished.every((run) => run.state === "completed"));
    const rows = [...readRows(f.dir), ...readRows(otherDir)];
    assert.lengthOf(
      rows.filter((row) => row.codexAuthProbe),
      1,
    );
    assert.lengthOf(
      rows.filter((row) => row.codexAuth),
      outcome === "authentication" ? 3 : 2,
    );
    assert.lengthOf(
      rows.filter((row) => row.error === undefined),
      7,
    );
    assert.lengthOf(claude(), 3);
    for (const dir of [f.dir, otherDir]) {
      const graded = readRows(dir).filter((row) => row.error === undefined);
      assert.equal(
        new Set(graded.map((row) => [row.jobId, row.id, row.sample].join("/"))).size,
        graded.length,
      );
    }
  },
);

it("lets Claude retry its first outage even when it matches an inconclusive Codex probe", async () => {
  using f = fixture();
  const held = Promise.withResolvers<void>();
  const outage = { pass: false, durationMs: 1, error: "Worker startup failed" };
  const scheduler = f.harness(
    async (_, task) => {
      if (task.harness === "codex")
        return task.attempt === 1
          ? { ...outage, error: "Login failed", codexAuth: "unauthorized" }
          : outage;
      await held.promise;
      return task.attempt === 1 ? outage : pass;
    },
    (_, event) => {
      if (event === "Codex held") held.resolve();
    },
  );
  scheduler.submit(f.inputs);
  const run = await scheduler.drained;
  assert.equal(run.codexHold, "inconclusive");
  assert.include(
    status(run).jobs.find((job) => job.harness === "claude")!,
    {
      graded: 2,
      infrastructureErrors: 1,
    },
  );
  const resumed = f.harness(async (_, task) => (task.attempt === 3 ? outage : pass));
  resumed.handle("resume", f.runId);
  const completed = await resumed.drained;
  assert.equal(completed.state, "completed");
  assert.include(
    status(completed).jobs.find((job) => job.harness === "codex")!,
    {
      graded: 2,
      infrastructureErrors: 3,
    },
  );
});

it("a renewed shared login releases new submissions while held runs await resume", async () => {
  using f = fixture();
  const marker = NodePath.join(f.root, "codex-held");
  NodeFS.writeFileSync(marker, "authentication");
  const dispatched: string[] = [];
  const finished = Promise.withResolvers<Run>();
  const scheduler = f.harness(
    async (_, task) => {
      dispatched.push(task.harness);
      return pass;
    },
    (run, event) => {
      if (event === "final") finished.resolve(run);
    },
  );
  f.inputs.plan.jobs.splice(1);
  assert.equal(scheduler.submit(f.inputs).codexHold, "authentication");
  assert.equal((await scheduler.drained).state, "paused");
  scheduler.codexLoggedIn();
  assert.include(scheduler.handle("status", f.runId), { state: "paused", codexHeld: true });
  assert.isFalse(NodeFS.existsSync(marker));
  const id = NodeCrypto.randomUUID();
  NodeFS.mkdirSync(NodePath.join(f.root, id));
  assert.equal(scheduler.submit({ ...f.inputs, runId: id }).codexHold, null);
  assert.equal((await finished.promise).inputs.runId, id);
  assert.deepStrictEqual(dispatched, ["codex", "codex"]);
});

it("holds Codex across a scheduler restart during the recovery attempt", async () => {
  using f = fixture();
  const probing = Promise.withResolvers<void>();
  const interrupted = f.harness(async (_, task) => {
    if (task.attempt === 1)
      return { pass: false, error: "Login failed", codexAuth: "unauthorized", durationMs: 1 };
    probing.resolve();
    return Promise.withResolvers<Result>().promise;
  });
  interrupted.submit({
    ...f.inputs,
    plan: { ...f.inputs.plan, jobs: f.inputs.plan.jobs.slice(0, 1) },
  });
  await probing.promise;
  interrupted.codexLoggedIn();
  const id = NodeCrypto.randomUUID();
  NodeFS.mkdirSync(NodePath.join(f.root, id));
  const dispatched: string[] = [];
  const next = f.harness(async (_, task) => {
    dispatched.push(task.harness);
    return pass;
  });
  next.codexLoggedIn();
  assert.equal(next.submit({ ...f.inputs, runId: id }).codexHold, "inconclusive");
  assert.equal((await next.drained).state, "paused");
  assert.deepStrictEqual(dispatched, ["claude", "claude"]);
  const resumed = f.harness(async () => pass);
  assert.include(resumed.handle("status", f.runId), {
    state: "interrupted",
    codexHold: "inconclusive",
  });
  resumed.handle("resume", f.runId);
  assert.equal((await resumed.drained).state, "completed");
  assert.include(resumed.handle("status", id), { state: "paused" });
});

it("drains on pause, resumes pending samples across restart and cancels without losing rows", async () => {
  using f = fixture();
  const gate = Promise.withResolvers<typeof pass>();
  const first = f.harness(async (_, task) => ({
    ...(await gate.promise),
    pass: task.harness === "claude",
  }));
  assert.equal(first.submit(f.inputs).workers, 2);
  first.handle("pause", f.runId);
  gate.resolve(pass);
  const paused = await first.drained;
  assert.equal(paused.state, "paused");
  const progress = status(paused).jobs;
  assert.deepStrictEqual(
    progress.map((j) => [j.sampled, j.completed, j.failed, j.preliminaryMisses]),
    [
      [1, 0, 0, []],
      [1, 0, 0, ["check"]],
    ],
  );
  assert.deepStrictEqual(first.handle("failures", f.runId), [
    {
      jobId: "codex",
      id: "check",
      graded: 1,
      passed: 0,
      preliminary: true,
      firstMiss: true,
      baseline: { passed: 2, graded: 2 },
      failed: false,
      regression: false,
      infrastructureErrors: 0,
      unsupported: false,
    },
  ]);
  assert.equal(readRows(f.dir).length, 2);
  const next = Promise.withResolvers<typeof pass>();
  const second = f.harness(async () => next.promise);
  second.handle("resume", f.runId);
  const recovered = f.harness(async () => next.promise);
  assert.include(recovered.handle("status", f.runId), { state: "interrupted" });
  assert.include(recovered.handle("resume", f.runId), { workers: 2 });
  recovered.handle("cancel", f.runId);
  const cancelled = await recovered.drained;
  assert.equal(cancelled.state, "cancelled");
  assert.equal(readRows(f.dir).length, 2);
  assert.throws(() => recovered.handle("resume", f.runId), /cancelled/);
});

it("separates repeated outages from grades and stops all jobs on a confirmed regression", async () => {
  using f = fixture();
  f.inputs.plan.stopOnRegression = true;
  const down = f.harness(async () => ({ ...pass, pass: false, error: "offline" }));
  down.submit(f.inputs);
  const paused = await down.drained;
  assert.equal(paused.state, "paused");
  assert.isTrue(status(paused).jobs.every((j) => !j.graded && !j.failed));
  const resumed = f.harness(async (_, task) => ({ ...pass, pass: task.harness === "claude" }));
  resumed.handle("resume", f.runId);
  assert.equal((await resumed.drained).state, "stopped");
  const samples = readRows(f.dir).filter((row) => !row.error);
  assert.deepStrictEqual(
    samples.filter((row) => row.jobId === "codex").map((row) => row.sample),
    [1, 2],
  );
  assert.match(NodeFS.readFileSync(NodePath.join(f.dir, "summary.md"), "utf8"), /regression/);
  assert.include(resumed.handle("status", f.runId), { state: "stopped" });
});

it("coalesces notifications and replays stable redacted records from disk to a local receiver", async () => {
  using f = fixture();
  let received = Promise.withResolvers<string>();
  const batches: string[][] = [];
  const server = NodeHttp.createServer((req, res) => {
    let data = "";
    req.setEncoding("utf8").on("data", (chunk) => {
      data += chunk;
    });
    req.on("end", () => {
      if (req.url === "/api/j5/a2a/send") received.resolve(data);
      else if (data) batches.push(data.trim().split("\n"));
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  await using _cleanup = server;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing local receiver");
  const url = "http://127.0.0.1:" + address.port;
  const passwordFile = NodePath.join(f.root, "token");
  NodeFS.writeFileSync(passwordFile, "fixture-password");
  f.inputs.notifyTo = "agent:example";
  const prior = {
    runId: "before",
    commit: "a".repeat(40),
    jobId: "previous",
    cliVersion: "prior-cli",
    sha256: "digest",
  };
  f.inputs.plan.jobs[0]!.baseline = prior;
  f.inputs.plan.jobs[1]!.baseline = { ...prior, cliVersion: "unknown" };
  const cases = f.inputs.plan.jobs[0]!.cases;
  for (let i = 1; i <= 24; i++) cases.push({ ...cases[0]!, id: "late-" + i });
  const notify = integrations({ j5: { origin: url, tokenFile: passwordFile } });
  const runner = f.harness(
    async () => ({
      ...pass,
      pass: false,
      run: { text: "Bearer invented-token", password: "hidden-value" },
      shell: [{ output: "fixture-password" }],
    }),
    notify,
  );
  const receipt = runner.submit(f.inputs);
  const warning = "codex CLI prior-cli → fixture";
  assert.include(receipt.warnings.join(" "), warning);
  assert.include(receipt.warnings.join(" "), "claude CLI unverified → fixture");
  await runner.drained;
  assert.include(NodeFS.readFileSync(NodePath.join(f.dir, "summary.md"), "utf8"), warning);
  assert.deepStrictEqual(
    JSON.parse(NodeFS.readFileSync(NodePath.join(f.dir, "status.json"), "utf8")).warnings,
    receipt.warnings,
  );
  const run = restore(f.dir);
  for (let i = 0; i < 2; i++) await exportRun(run, { url, user: "test", passwordFile });
  assert.deepStrictEqual(
    batches.map((batch) => batch.length),
    [50, 3, 50, 3],
  );
  const ids = [batches.slice(0, 2), batches.slice(2)].map((pair) =>
    pair.flat().map((row) => JSON.parse(row).id),
  );
  const payloads = batches[0]!.map((row) => JSON.parse(JSON.parse(row).payload));
  const progress = payloads[0].status;
  assert.equal(progress.preparationMs, 12000);
  assert.equal(progress.wallMs, progress.preparationMs + progress.scheduledMs);
  assert.deepStrictEqual(payloads.find((row) => row.jobId === "codex").baseline, prior);
  assert.equal(new Set(ids[0]).size, 53);
  assert.deepStrictEqual(ids[0], ids[1]);
  assert.notMatch(JSON.stringify(batches), /fixture-password|hidden-value|invented-token/);
  const message = JSON.parse(await received.promise).message;
  assert.include(message, warning);
  assert.include(message, "first pass");
  assert.include(message, "regression");
  assert.include(message, "final");
  assert.include(message, "claude/check");
  assert.include(message, "codex/check baseline 2/2, observed 0/2");
  assert.include(message, "codex/late-24 baseline 2/2, observed 0/2");

  const deliverAgain = async () => {
    received = Promise.withResolvers<string>();
    notify({ ...run, state: "paused" }, "paused");
    notify({ ...run, state: "cancelled" }, "final");
    return JSON.parse(await received.promise);
  };
  const latest = await deliverAgain();
  assert.include(latest.message, "paused, final · cancelled");
  assert.notEqual((await deliverAgain()).clientRequestId, latest.clientRequestId);
});

it("waits for failed worker removal before cancelling its network", async () => {
  using f = fixture();
  const gate = NodePath.join(f.root, "gate");
  const log = NodePath.join(f.root, "removed");
  const tokenFile = NodePath.join(f.root, "token");
  NodeFS.writeFileSync(tokenFile, "fixture");
  NodeFS.writeFileSync(
    NodePath.join(f.root, "docker"),
    `#!${process.execPath}
const fs=require("node:fs");
const path=require("node:path");
const args=process.argv.slice(2);
if(args[0]==="exec") process.exitCode=1;
if(args[0]==="rm"||args[1]==="rm"){
  fs.appendFileSync(path.join(__dirname,"removed"),args.join(" ")+"\\n");
  if(args[0]==="rm"&&args.length===3&&args[2].endsWith("-1")){
    require("node:net").connect(path.join(__dirname,"gate")).resume();
  }
}
`,
    { mode: 0o700 },
  );
  await using server = NodeNet.createServer();
  await new Promise<void>((resolve) => server.listen(gate, resolve));
  const removing = NodeEvents.EventEmitter.once(server, "connection");
  const drained = Promise.withResolvers<Run>();
  f.inputs.plan.jobs.splice(1);
  const runner = createScheduler(
    f.root,
    capacity,
    (run) => dockerPool(run, tokenFile),
    (run) => drained.resolve(run),
  );
  vi.stubEnv("PATH", f.root);
  try {
    runner.submit(f.inputs);
    const [socket] = await removing;
    runner.handle("cancel", f.runId);
    socket.end();
    assert.equal((await drained.promise).state, "cancelled");
    const network = "j5-eval-" + f.runId;
    assert.deepStrictEqual(NodeFS.readFileSync(log, "utf8").trim().split("\n"), [
      "rm -f " + network + "-1",
      "rm -f " + network + "-egress",
      "network rm " + network,
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("serializes simultaneous first submissions and finishes both after clients disconnect", async () => {
  using f = fixture();
  const root = NodePath.join(f.root, ".j5-evals");
  NodeFS.mkdirSync(root, { mode: 0o700 });
  const tokenFile = NodePath.join(f.root, "fixture");
  NodeFS.writeFileSync(tokenFile, "fake-login");
  NodeFS.writeFileSync(
    NodePath.join(f.root, "docker"),
    `#!/bin/sh
case "$1" in
  network) if [ "$2" = create ]; then echo "$PPID" >> "$HOME/owners"; fi ;;
  exec) cat >/dev/null; echo '{"pass":true,"durationMs":1}' ;;
esac
`,
    { mode: 0o700 },
  );
  const start = () =>
    NodeChildProcess.fork(NodePath.join(import.meta.dirname, "launch.ts"), ["daemon"], {
      env: { HOME: f.root, PATH: f.root + NodePath.delimiter + process.env.PATH },
      cwd: f.root,
      execArgv: [],
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
  const children = [start(), start()];
  const submit = async (child: NodeChildProcess.ChildProcess) => {
    const [reply] = await NodeEvents.EventEmitter.once(child, "message");
    assert.deepStrictEqual(reply, { ready: true });
    child.disconnect();
    const runId = NodeCrypto.randomUUID();
    const dir = NodePath.join(root, runId);
    NodeFS.mkdirSync(dir);
    const finished = Promise.withResolvers<void>();
    const watcher = NodeFS.watch(dir, (_, name) => {
      if (
        name === "status.json" &&
        JSON.parse(NodeFS.readFileSync(NodePath.join(dir, name), "utf8")).state === "completed"
      )
        finished.resolve();
    });
    try {
      const client = NodeNet.connect(NodePath.join(root, "scheduler.sock"));
      await NodeEvents.EventEmitter.once(client, "connect");
      client.end(
        JSON.stringify({
          protocol: 1,
          message: { command: "submit", inputs: { ...f.inputs, runId }, tokenFile },
        }) + "\n",
      );
      client.resume();
      await finished.promise;
      assert.lengthOf(readRows(dir), 4);
    } finally {
      watcher.close();
    }
  };
  try {
    await Promise.all(children.map(submit));
    const owners = NodeFS.readFileSync(NodePath.join(f.root, "owners"), "utf8").trim().split("\n");
    assert.lengthOf(owners, 2);
    assert.equal(new Set(owners).size, 1);
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exit = NodeEvents.EventEmitter.once(child, "exit");
        child.kill();
        await exit;
      }),
    );
  }
});

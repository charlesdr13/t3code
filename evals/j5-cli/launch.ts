#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import { init, request, root, serve } from "./connection.ts";
import { build, dockerPool, login, removeOrphans } from "./docker.ts";
import { decodeManifest, jsonSchema } from "./manifest.ts";
import { createScheduler } from "./scheduler.ts";
import { exportRun, integrations, sanitize, type Config } from "./integrations.ts";
import { restore } from "./records.ts";
import { prepare } from "./source.ts";

const here = import.meta.dirname;
const repo = NodePath.resolve(here, "../..");
const configuration = (): Config => {
  const file = NodePath.join(root, "config.json");
  return NodeFS.existsSync(file) ? JSON.parse(NodeFS.readFileSync(file, "utf8")) : {};
};
const daemon = async () => {
  process.on("uncaughtExceptionMonitor", (error: NodeJS.ErrnoException) => {
    const entry = sanitize({
      at: new Date().toISOString(),
      code: error.code,
      syscall: error.syscall,
      error: error.stack ?? error.message,
    });
    NodeFS.appendFileSync(NodePath.join(root, "scheduler.log"), entry + "\n", { mode: 0o600 });
  });
  const config = configuration();
  const publish = integrations(config);
  const budget = {
    host: config.host ?? 4,
    claude: config.claude ?? 2,
    haiku: config.haiku ?? 4,
    codex: config.codex ?? 4,
  };
  if (Object.values(budget).some((n) => !Number.isSafeInteger(n) || n < 1))
    throw new Error("Capacity limits must be positive integers.");
  const marker = NodePath.join(root, "running");
  const scheduler = createScheduler(
    root,
    budget,
    (run, tokenFile) => {
      if (!tokenFile || !NodeFS.readFileSync(tokenFile, "utf8").trim())
        throw new Error("Set CLAUDE_TOKEN_FILE for the shell simulator.");
      NodeFS.writeFileSync(marker, "");
      return dockerPool(run, tokenFile);
    },
    (run, event, detail) => {
      publish(run, event, detail);
      if (event === "final")
        void NodeFS.promises
          .rm(NodePath.join(run.dir, "source"), { recursive: true, force: true })
          .catch(() =>
            NodeFS.appendFileSync(
              NodePath.join(run.dir, "warnings.log"),
              "Could not remove temporary source checkout.\n",
            ),
          );
      if (!scheduler.busy()) NodeFS.rmSync(marker, { force: true });
    },
  );
  await serve(
    (message) => {
      if (message.command === "codex-logged-in") return scheduler.codexLoggedIn();
      if (message.command === "submit")
        return scheduler.submit({ ...message.inputs, capacity: budget }, message.tokenFile);
      return scheduler.handle(
        message.command,
        message.id,
        message.jobId,
        message.caseId,
        message.tokenFile,
      );
    },
    scheduler.busy,
    async () => {
      if (NodeFS.existsSync(marker)) {
        await removeOrphans();
        NodeFS.rmSync(marker);
      }
    },
  );
};

const cli = async () => {
  init();
  const [command, ...args] = process.argv.slice(2);
  const tokenFile = process.env.CLAUDE_TOKEN_FILE
    ? NodePath.resolve(process.env.CLAUDE_TOKEN_FILE)
    : undefined;
  if (command === "daemon" && process.send) {
    await daemon();
    process.send({ ready: true });
    return;
  }
  if (command === "schema" && !args.length) return jsonSchema();
  if (command === "build" && !args.length) return build(here);
  if (command === "login-codex" && !args.length) {
    await login(here);
    if (NodeFS.existsSync(NodePath.join(root, "codex-held")))
      await request({ command: "codex-logged-in" });
    return;
  }
  if (
    (command === "run" || command === "dry-run") &&
    args.length === 2 &&
    args[0] === "--manifest" &&
    args[1]
  ) {
    const manifest = decodeManifest(
      JSON.parse(NodeFS.readFileSync(args[1] === "-" ? 0 : args[1], "utf8")),
    );
    const runId = NodeCrypto.randomUUID();
    const dir = NodePath.join(root, runId);
    NodeFS.mkdirSync(dir);
    try {
      const prepared = prepare(repo, dir, manifest, process.env.EVAL_GIT_REMOTE ?? "origin");
      if (command === "dry-run") return prepared;
      if (!tokenFile || !NodeFS.readFileSync(tokenFile, "utf8").trim())
        throw new Error("Set CLAUDE_TOKEN_FILE for the shell simulator.");
      const image = await build(NodePath.join(dir, "source/evals/j5-cli"));
      const inputs = {
        ...prepared,
        ...image,
        request: manifest,
        notifyTo: process.env.EVAL_NOTIFY_TO,
        runId,
        commandStartedAt: new Date(NodePerfHooks.performance.timeOrigin).toISOString(),
        submittedAt: new Date().toISOString(),
      };
      return await request({ command: "submit", inputs, tokenFile });
    } finally {
      if (!NodeFS.existsSync(NodePath.join(dir, "manifest.json")))
        NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
  const [id, jobId, caseId] = args;
  if (command === "export" && args.length === 1 && id && /^[a-f0-9-]{36}$/.test(id)) {
    const { clickHouse } = configuration();
    if (!clickHouse) throw new Error("ClickHouse is not configured.");
    const run = restore(NodePath.join(root, id));
    if (!["completed", "paused", "stopped", "cancelled"].includes(run.state))
      throw new Error("Pause or finish the run before exporting.");
    return exportRun(run, clickHouse);
  }
  if (
    id &&
    ((command === "case" && args.length === 3) ||
      ((command === "status" ||
        command === "failures" ||
        command === "pause" ||
        command === "resume" ||
        command === "cancel") &&
        args.length === 1))
  ) {
    return request({ command, id, jobId, caseId, tokenFile });
  }
  throw new Error(
    "Usage: evals run|dry-run --manifest <file|-> | schema | build | login-codex | status|failures|pause|resume|cancel|export <run> | case <run> <job> <case>",
  );
};

try {
  const output = await cli();
  if (output !== undefined) console.log(JSON.stringify(output));
} catch (cause) {
  const error = cause instanceof Error ? cause.message : String(cause);
  if (process.send) process.send({ error });
  else console.error(JSON.stringify({ error }));
  process.exitCode = 1;
}

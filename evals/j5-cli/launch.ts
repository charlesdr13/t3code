#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { init, request, root, serve } from "./connection.ts";
import { build, dockerPool, login, removeOrphans } from "./docker.ts";
import { decodeManifest, jsonSchema } from "./manifest.ts";
import { createScheduler } from "./scheduler.ts";
import { prepare } from "./source.ts";

const here = import.meta.dirname;
const repo = NodePath.resolve(here, "../..");
const daemon = async () => {
  const configFile = NodePath.join(root, "config.json");
  const config = NodeFS.existsSync(configFile)
    ? (JSON.parse(NodeFS.readFileSync(configFile, "utf8")) as {
        host?: number;
        claude?: number;
        haiku?: number;
      })
    : {};
  const budget = {
    host: config.host ?? 4,
    claude: config.claude ?? 2,
    haiku: config.haiku ?? 4,
    codex: 1,
  };
  if (Object.values(budget).some((n) => !Number.isSafeInteger(n) || n < 1))
    throw new Error("Capacity limits must be positive integers.");
  let tokenFile: string | undefined;
  const marker = NodePath.join(root, "running");
  const scheduler = createScheduler(
    root,
    budget,
    (run) => {
      if (!tokenFile || !NodeFS.readFileSync(tokenFile, "utf8").trim())
        throw new Error("Set CLAUDE_TOKEN_FILE for the shell simulator.");
      NodeFS.writeFileSync(marker, "");
      return dockerPool(run, tokenFile);
    },
    (run, event) => {
      if (event === "final")
        void NodeFS.promises.rm(NodePath.join(run.dir, "source"), { recursive: true, force: true });
      if (!scheduler.busy()) NodeFS.rmSync(marker, { force: true });
    },
  );
  await serve(
    (message) => {
      tokenFile = message.tokenFile;
      if (message.command === "submit")
        return scheduler.submit({ ...message.inputs, capacity: budget });
      return scheduler.handle(message.command, message.id, message.jobId, message.caseId);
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
  if (command === "login-codex" && !args.length) return login(here);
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
        runId,
        submittedAt: new Date().toISOString(),
      };
      return await request({ command: "submit", inputs, tokenFile });
    } finally {
      if (!NodeFS.existsSync(NodePath.join(dir, "manifest.json")))
        NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  }
  const [id, jobId, caseId] = args;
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
    "Usage: evals run|dry-run --manifest <file|-> | schema | build | login-codex | status|failures|pause|resume|cancel <run> | case <run> <job> <case>",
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

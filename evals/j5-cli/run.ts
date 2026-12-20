#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import type { McpToolUseCase } from "../mcp-tool-use/run.ts";
import { runClaude } from "./claude.ts";
import { CodexAuthError, runCodex } from "./codex.ts";
import { shellUsage } from "./usage.ts";
import { type McpSample, startMcpServer } from "./mcp.ts";
import {
  CWD,
  DATE_DEPENDENT,
  gradeRun,
  loadCases,
  prepareWorld,
  sampleFor,
  splitConversation,
  UNSUPPORTED_DATE,
} from "./upstream.ts";

import { decodeManifest } from "./manifest.ts";
import { loadModelManifest } from "./modelTier.ts";
import { expand } from "./plan.ts";
import type { Task } from "./schedule.ts";

const isCodexAuthError = Schema.is(CodexAuthError);

const MAIN_COMMITS = [
  "chore: update dependencies",
  "fix(server): retry provider start once on ENOENT",
  "feat(web): show the model name in the thread header",
];

/** A real checkout matching the case's world, so the harness's own git context agrees with it. */
const makeCheckout = (testCase: McpToolUseCase) => {
  NodeFS.rmSync(CWD, { recursive: true, force: true });
  NodeFS.mkdirSync(CWD, { recursive: true });
  const git = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync("git", ["-C", CWD, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "dev@acme.test");
  git("config", "user.name", "Acme Dev");
  git(
    "remote",
    "add",
    "origin",
    `https://github.com/${testCase.setup.world?.repo ?? "acme/app"}.git`,
  );
  for (const subject of MAIN_COMMITS) git("commit", "-q", "--allow-empty", "-m", subject);
  const branch = testCase.setup.world?.branch;
  if (branch && branch !== "main") {
    git("checkout", "-q", "-b", branch);
    for (const { subject } of [...(testCase.setup.world?.commits ?? [])].reverse()) {
      git("commit", "-q", "--allow-empty", "-m", subject);
    }
  }
};

const runOne = async (task: Task) => {
  const { harness, model, catalog } = task;
  const testCase = loadCases([task.id], catalog)[0];
  if (!testCase) throw new Error("Case missing from checkout: " + task.id);
  const mcp = await startMcpServer();
  try {
    const key = "sample";
    const sample = sampleFor(testCase, model, catalog);
    makeCheckout(testCase);
    const answered: McpSample["answered"] = [];
    const entry: McpSample = {
      sample,
      codex: harness === "codex",
      effort: task.effort,
      catalog,
      answered,
    };
    const options = {
      model,
      cwd: CWD,
      mcpUrl: mcp.register(key, entry),
      hookUrl: mcp.hookUrl(key),
      setHook: (hook: NonNullable<McpSample["hook"]>) => {
        entry.hook = hook;
      },
      maxTurns: task.maxTurns,
      effort: task.effort,
      subscriptionSharing: testCase.subscriptionSharing,
      signal: AbortSignal.timeout(task.timeoutMinutes * 60_000),
    };
    let run: Awaited<ReturnType<typeof runCodex>> | undefined;
    let codexAuth: CodexAuthError["classification"] | undefined;
    let error: string | undefined;
    const startedAt = Date.now();
    // Upstream's fake device hosts live for the sample, in this scope.
    const deviceScope = Scope.makeUnsafe();
    try {
      if (DATE_DEPENDENT.has(testCase.id)) throw new Error(UNSUPPORTED_DATE);
      await Effect.runPromise(prepareWorld(sample).pipe(Scope.provide(deviceScope)));
      run =
        harness === "codex" ? await runCodex(sample, options) : await runClaude(sample, options);
      codexAuth = run.codexAuth;
    } catch (cause) {
      if (isCodexAuthError(cause)) codexAuth = cause.classification;
      error = cause instanceof Error ? (cause.stack ?? cause.message) : String(cause);
    } finally {
      await Effect.runPromise(Scope.close(deviceScope, Exit.void));
    }
    const durationMs = Date.now() - startedAt;
    const graded =
      run && !codexAuth
        ? gradeRun(
            testCase,
            sample.planMode && harness === "codex" ? { ...run, text: run.planText ?? "" } : run,
          )
        : undefined;
    if (codexAuth) error = "Codex authentication failed: " + codexAuth;
    else error ??= graded?.error;
    const checks = graded?.checks ?? [];
    const pass = graded?.pass ?? false;
    const row = {
      id: testCase.id,
      kind: testCase.kind,
      role: testCase.setup.role,
      harness,
      model,
      catalog,
      pass,
      durationMs,
      checks,
      run,
      answered,
      shell: sample.shell,
      usage: run?.usage,
      shellUsage: shellUsage.get(sample),
      codexAuth,
      error,
    };

    return {
      ...row,
      unsupported: error?.startsWith("Error: Unsupported:") ?? false,
      conversation: splitConversation(sample),
    };
  } finally {
    mcp.close();
  }
};

const input = JSON.parse(NodeFS.readFileSync(0, "utf8"));
if (process.argv[2] === "plan") {
  try {
    const request = decodeManifest(input);
    console.log(JSON.stringify(expand(request, await loadModelManifest())));
  } catch (cause) {
    console.log(JSON.stringify({ error: cause instanceof Error ? cause.message : String(cause) }));
  }
} else if (process.argv[2] === "sample") {
  console.log(JSON.stringify(await runOne(input)));
} else throw new Error("Submit a manifest with launch.ts");

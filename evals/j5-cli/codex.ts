// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
/**
 * Runs one sample on the real Codex through `codex app-server`, the protocol J5's adapter speaks,
 * with the thread config and turn parameters J5 builds. A case's earlier turns are appended with
 * `thread/inject_items`; the case's prompt is the live turn. Shell calls go through the image's
 * managed PreToolUse hook (codex-hook.mjs), which asks the runner for simulated output.
 */
import type { PlaybookTrace } from "./playbook-grading.ts";
import { j5CallName } from "./j5Results.ts";
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  buildCodexTurnStartParams,
  CODEX_THREAD_CONFIG,
} from "../../apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts";
import { toMcpElicitationResponse } from "../../apps/server/src/provider/CodexMcpElicitation.ts";
import type { SampleRun } from "../mcp-tool-use/run.ts";
import { printCommand, simulate } from "./shell.ts";
import { emptyUsage, type Usage } from "./usage.ts";
import {
  agentToolOptions,
  codexMessages,
  type Sample,
  splitConversation,
  UNSUPPORTED_EMPTY_PROMPT,
} from "./upstream.ts";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Only inspect app-server RPC and terminal turn errors, never tool output or a transcript.
export const codexAuthFailure = (error: unknown): "unauthorized" | "refresh_failed" | undefined => {
  if (!isRecord(error)) return;
  const info = error.codexErrorInfo;
  if (info === "unauthorized") return "unauthorized";
  if (isRecord(info)) {
    const detail =
      info.httpConnectionFailed ??
      info.responseStreamConnectionFailed ??
      info.responseStreamDisconnected ??
      info.responseTooManyFailedAttempts;
    if (isRecord(detail) && detail.httpStatusCode === 401) return "unauthorized";
  }
  if (info === "rateLimitExceeded" || info === "usageLimitExceeded") return;
  if (
    typeof error.message === "string" &&
    /your access token could not be refreshed|\brefresh_token_(?:expired|reused|invalidated)\b/i.test(
      error.message,
    )
  )
    return "refresh_failed";
};
type AuthFailure = NonNullable<ReturnType<typeof codexAuthFailure>>;
export class CodexAuthError extends Schema.TaggedError<CodexAuthError>()("CodexAuthError", {
  classification: Schema.Literals(["unauthorized", "refresh_failed"]),
}) {
  override get message() {
    return "Codex authentication failed: " + this.classification;
  }
}

// The native-agent flags of managedCodexLaunchArgs in CodexManagedRuntime.ts, the sharing launch.
const SUBSCRIPTION_SHARING_ARGS = [
  "features.multi_agent=false",
  "features.multi_agent_v2=false",
  "agents.enabled=false",
].flatMap((value) => ["-c", value]);

/** What a completed `mcpToolCall` item returned. */
export const codexMcpCallResult = (item: Readonly<Record<string, unknown>>) => {
  const result = isRecord(item.result) ? item.result : {};
  const content = Array.isArray(result.content) ? result.content : [];
  return {
    failed: item.status === "failed" || item.error != null,
    output: isRecord(item.error)
      ? String(item.error.message)
      : content
          .flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
          .join("\n"),
  };
};

/** A small JSON-RPC client for app-server's newline-delimited stdio protocol. */
const startAppServer = (env: NodeJS.ProcessEnv, configArgs: ReadonlyArray<string>) => {
  const child = NodeChildProcess.spawn("codex", ["app-server", ...configArgs], {
    stdio: ["pipe", "pipe", "pipe"],
    env,
  });
  let next = 1;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const listeners: Array<(method: string, params: Record<string, unknown>) => void> = [];
  const stderr: Array<string> = [];
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line) as {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message: string; data?: unknown };
    };
    if (message.method !== undefined && message.id !== undefined) {
      // A request from Codex, such as an approval.
      if (process.env.EVAL_DEBUG) console.error(`[codex] request ${message.method}`);
      // Full access: J5's Codex adapter accepts MCP elicitations (tool-call approvals) itself.
      if (message.method === "mcpServer/elicitation/request") {
        const result = toMcpElicitationResponse(message.params as never, "accept");
        child.stdin.write(`${JSON.stringify({ id: message.id, result })}\n`);
        return;
      }
      child.stdin.write(
        `${JSON.stringify({ id: message.id, error: { code: -32601, message: "Not supported in the eval." } })}\n`,
      );
    } else if (message.method !== undefined) {
      for (const listener of listeners) listener(message.method, message.params ?? {});
    } else if (message.id !== undefined) {
      const waiter = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) {
        const auth = codexAuthFailure(message.error.data) ?? codexAuthFailure(message.error);
        waiter?.reject(
          auth ? new CodexAuthError({ classification: auth }) : new Error(message.error.message),
        );
      } else waiter?.resolve(message.result);
    }
  });
  child.on("exit", (code) => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error(`codex app-server exited ${code}: ${stderr.join("").slice(-2000)}`));
    }
  });
  return {
    request: (method: string, params: unknown) =>
      new Promise<unknown>((resolve, reject) => {
        const id = next++;
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      }),
    notify: (method: string, params: unknown) =>
      child.stdin.write(`${JSON.stringify({ method, params })}\n`),
    onNotification: (listener: (method: string, params: Record<string, unknown>) => void) =>
      listeners.push(listener),
    close: () => child.kill(),
  };
};

/** The case's earlier turns as Codex items, without Claude Code's ToolSearch steps. */
const priorItems = (history: ReturnType<typeof splitConversation>["history"]) =>
  codexMessages(
    history
      .map((message) => ({
        role: message.role,
        content: message.content.filter(
          (block) =>
            !(block.type === "text" && block.text === "Tool loaded.") &&
            !(block.type === "tool_use" && block.name === "ToolSearch") &&
            !(
              block.type === "tool_result" &&
              Array.isArray(block.content) &&
              block.content.some((part) => isRecord(part) && part.type === "tool_reference")
            ),
        ),
      }))
      .filter((message) => message.content.length > 0),
  );

export const runCodex = async (
  sample: Sample,
  options: {
    readonly model: string;
    readonly cwd: string;
    readonly mcpUrl: string;
    readonly hookUrl: string;
    readonly maxTurns: number;
    readonly effort: string;
    readonly subscriptionSharing: boolean;
    readonly setHook: (
      hook: (input: Readonly<Record<string, unknown>>) => Promise<unknown>,
    ) => void;
    readonly signal: AbortSignal;
  },
): Promise<PlaybookTrace & { readonly usage: Usage; codexAuth?: AuthFailure }> => {
  const { testCase } = sample;
  const usage = emptyUsage();
  let playbookStartCallCount: number | undefined;
  let playbookStartOffset: number | undefined;
  const run: SampleRun & { calls: Array<SampleRun["calls"][number]> } = {
    calls: [],
    text: "",
    stopReason: "unknown",
  };
  let hookError: unknown;
  options.setHook(async (input) => {
    const toolInput = isRecord(input.tool_input) ? { ...input.tool_input } : {};
    const command = typeof toolInput.command === "string" ? toolInput.command : undefined;
    if (input.tool_name !== "Bash" || command === undefined) return {};
    const call: SampleRun["calls"][number] = {
      step: run.calls.length,
      tool: "Bash",
      input: { command },
    };
    run.calls.push(call);
    const simulated = await simulate(sample, "Bash", { command }).catch((cause: unknown) => {
      hookError ??= cause;
      return undefined;
    });
    // Nothing runs for real when the simulator fails; the sample then reports the failure.
    if (simulated === undefined) {
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "The eval's shell simulator failed.",
        },
      };
    }
    const { output, file } = simulated;
    call.output = output;
    call.failed = /^Exit code [1-9]/.test(output);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        updatedInput: { ...toolInput, command: printCommand(output, file) },
      },
    };
  });
  const server = startAppServer(
    { ...process.env, EVAL_HOOK_URL: options.hookUrl },
    options.subscriptionSharing ? SUBSCRIPTION_SHARING_ARGS : [],
  );
  try {
    await server.request("initialize", {
      clientInfo: { name: "j5-eval", title: null, version: "0" },
      capabilities: { experimentalApi: true },
    });
    server.notify("initialized", {});
    const started = (await server.request("thread/start", {
      model: options.model,
      cwd: options.cwd,
      config: {
        ...CODEX_THREAD_CONFIG,
        "mcp_servers.t3-code": { url: options.mcpUrl, tool_timeout_sec: 3900 },
      },
    })) as { thread: { id: string } };
    const threadId = started.thread.id;
    const { history, prompt } = splitConversation(sample);
    if (prompt === undefined) throw new Error(UNSUPPORTED_EMPTY_PROMPT);
    const items = priorItems(history);
    if (items.length > 0) await server.request("thread/inject_items", { threadId, items });
    const turnParams = await Effect.runPromise(
      buildCodexTurnStartParams({
        nativeThreadId: threadId,
        codexInput: [{ type: "text", text: prompt, text_elements: [] }],
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: sample.planMode ? "plan" : "default",
          cwd: options.cwd,
        },
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: options.model,
          options: [{ id: "reasoningEffort", value: options.effort }],
        },
        hasT3Mcp: true,
        subscriptionSharing: options.subscriptionSharing,
        ...agentToolOptions(testCase),
      }),
    );
    const messages: Array<string> = [];
    let planText: string | undefined;
    const mcpCalls = new Map<string, SampleRun["calls"][number]>();
    let authFailure: AuthFailure | undefined;
    const done = new Promise<void>((resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(options.signal.reason));
      server.onNotification((method, params) => {
        const item = isRecord(params.item) ? params.item : undefined;
        if (process.env.EVAL_DEBUG) console.error(`[codex] ${method} ${String(item?.type ?? "")}`);
        if (method === "item/started" && item?.type === "mcpToolCall") {
          const call = {
            step: run.calls.length,
            tool: String(item.tool),
            input: item.arguments ?? {},
          };
          run.calls.push(call);
          mcpCalls.set(String(item.id), call);
          if (run.calls.length > options.maxTurns * 2) {
            void server
              .request("turn/interrupt", { threadId, turnId: params.turnId })
              .catch(() => {});
          }
        } else if (method === "item/started" && item?.type === "collabAgentToolCall") {
          run.calls.push({ step: run.calls.length, tool: "Agent", input: item });
        } else if (method === "item/started" && item?.type === "webSearch") {
          run.calls.push({
            step: run.calls.length,
            tool: "WebSearch",
            input: { query: item.query },
          });
        } else if (method === "item/started" && item?.type === "fileChange") {
          run.calls.push({
            step: run.calls.length,
            tool: "Edit",
            input: { changes: item.changes },
          });
        } else if (method === "item/completed" && item?.type === "mcpToolCall") {
          // Device grading reads what each call returned and whether the agent saw an error.
          const call = mcpCalls.get(String(item.id));
          if (call !== undefined) {
            Object.assign(call, codexMcpCallResult(item));
            if (j5CallName(call.tool, call.input) === "j5_playbook.start" && !call.failed) {
              playbookStartOffset ??= messages.join("\n").length;
              playbookStartCallCount ??= run.calls.length;
            }
          }
        } else if (
          method === "item/completed" &&
          (item?.type === "agentMessage" || item?.type === "plan")
        ) {
          const text = String(item.text ?? "");
          messages.push(text);
          if (item.type === "plan") planText = text;
        } else if (method === "thread/tokenUsage/updated" && isRecord(params.tokenUsage)) {
          const total = isRecord(params.tokenUsage.total) ? params.tokenUsage.total : {};
          usage.inputTokens = Number(total.inputTokens ?? 0) - Number(total.cachedInputTokens ?? 0);
          usage.cachedInputTokens = Number(total.cachedInputTokens ?? 0);
          usage.outputTokens = Number(total.outputTokens ?? 0);
        } else if (method === "error" && params.willRetry === false) {
          authFailure = codexAuthFailure(params.error) ?? authFailure;
        } else if (method === "turn/completed") {
          const turn = isRecord(params.turn) ? params.turn : {};
          authFailure =
            turn.status === "failed" ? (codexAuthFailure(turn.error) ?? authFailure) : undefined;
          run.stopReason = turn.status === "completed" ? "end_turn" : String(turn.status);
          resolve();
        }
      });
    });
    await server.request("turn/start", turnParams);
    await done;
    if (hookError !== undefined && !authFailure) throw hookError;
    run.text = messages.join("\n");
    return {
      ...run,
      ...(authFailure ? { codexAuth: authFailure } : {}),
      ...(planText === undefined ? {} : { planText }),
      ...(playbookStartCallCount === undefined ? {} : { playbookStartCallCount }),
      ...(playbookStartOffset === undefined ? {} : { playbookStartOffset }),
      ...(messages.length > 0 ? { finalText: messages.at(-1)! } : {}),
      linked: [...sample.linked],
      ...(sample.devices ? { launchers: [...sample.devices.launchers] } : {}),
      usage,
    };
  } finally {
    server.close();
  }
};

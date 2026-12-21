// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalFetch:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import type { Event } from "./scheduler.ts";
import { failures, status, type Run } from "./records.ts";
import type { Row as RowForExport } from "./schedule.ts";
import { digest } from "./source.ts";

export type Config = {
  host?: number;
  codex?: number;
  claude?: number;
  haiku?: number;
  clickHouse?: { url: string; user: string; passwordFile: string };
  j5?: { origin: string; tokenFile: string };
};
const secret = (path: string) => {
  const value = NodeFS.readFileSync(path, "utf8").trim();
  if (!value || /[\r\n]/.test(value)) throw new Error("Invalid credential file");
  return value;
};

const mask = "[redacted]";
export const sanitize = (value: unknown, secrets: string[] = []) =>
  JSON.stringify(value, (key, item: unknown) => {
    if (
      /(?:password|secret|credential|authorization|cookie|api[_-]?key|private[_-]?key|token)$/i.test(
        key,
      )
    )
      return mask;
    if (typeof item !== "string") return item;
    let text = item;
    for (const literal of secrets) if (literal) text = text.replaceAll(literal, mask);
    return text
      .replace(/(https?:\/\/)[^\s/]+@/gi, "$1[redacted]@")
      .replace(/\b(?:bearer\s+|sk-(?:ant-)?|gh[pousr]_|github_pat_)[\w.+\-/=]+/gi, mask)
      .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, mask)
      .replace(
        /(\b[\w-]*(?:token|secret|password|authorization|api[_-]?key)\b["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
        "$1[redacted]",
      );
  });

const post = async (url: URL, headers: Record<string, string>, body: string) => {
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
  )
    throw new Error("Use HTTPS or a loopback endpoint");
  const response = await fetch(url, {
    method: "POST",
    headers,
    body,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error("Integration returned HTTP " + response.status);
};

export const exportRun = async (run: Run, config: NonNullable<Config["clickHouse"]>) => {
  const password = secret(config.passwordFile);
  const send = async (query: string, body = "") => {
    const url = new URL(config.url);
    url.searchParams.set("query", query);
    url.searchParams.set("wait_end_of_query", "1");
    await post(url, { "X-ClickHouse-User": config.user, "X-ClickHouse-Key": password }, body);
  };
  await send(
    "CREATE TABLE IF NOT EXISTS j5_cli_evals (run_id String, id String, revision UInt64, payload String) ENGINE = ReplacingMergeTree(revision) ORDER BY (run_id, id)",
  );
  const { notifyTo: _, ...manifest } = run.inputs;
  const revision = Date.now();
  const encode = (key: string, value: unknown) =>
    JSON.stringify({
      run_id: manifest.runId,
      id: digest(manifest.runId + "/" + key),
      revision,
      payload: sanitize(value, [password]),
    });
  const { dir: _dir, ...progress } = status(run);
  let batch = [encode("manifest", { manifest, status: progress })];
  let total = 0;
  const flush = async () => {
    if (!batch.length) return;
    await send("INSERT INTO j5_cli_evals FORMAT JSONEachRow", batch.join("\n") + "\n");
    total += batch.length;
    batch = [];
  };
  const stream = NodeFS.createReadStream(NodePath.join(run.dir, "results.jsonl"));
  try {
    for await (const line of NodeReadline.createInterface({ input: stream, crlfDelay: Infinity })) {
      const row = JSON.parse(line) as RowForExport;
      batch.push(encode([row.jobId, row.id, row.sample, row.attempt].join("/"), row));
      if (batch.length >= 50) await flush();
    }
    await flush();
  } finally {
    stream.destroy();
  }
  return { runId: manifest.runId, records: total };
};

const warn = (run: Run, message: string) => {
  NodeFS.appendFileSync(NodePath.join(run.dir, "warnings.log"), message + "\n");
};

export const integrations = (config: Config) => {
  type Batch = { run: Run; events: Set<Event>; regressions: string[] };
  const pending = new Map<string, Batch>();
  const deliver = async ({ run, events, regressions }: Batch, j5: NonNullable<Config["j5"]>) => {
    const info = status(run);
    const summary = info.jobs
      .map(
        (job) =>
          `${job.jobId} ${job.sampled}/${job.cases} sampled, ${job.firstMisses.length} first misses, ${job.preliminaryMisses.length} pending confirmation, ${job.completed} complete, ${job.failed} failed, ${job.regressions.length} regressions, ${job.infrastructureErrors} infra`,
      )
      .join(", ");
    const ids = failures(run)
      .toSorted((a, b) => Number(b.regression) - Number(a.regression))
      .map((item) => item.jobId + "/" + item.id);
    const message = [
      "Eval " + info.runId + " · " + [...events].join(", ") + " · " + info.state,
      ...regressions,
      ...info.warnings,
      summary,
      info.workers + "/" + info.capacity.host + " workers",
      info.reason,
      ids.slice(0, 20).join(", "),
    ]
      .filter(Boolean)
      .join("\n");
    await post(
      new URL("/api/j5/a2a/send", j5.origin),
      { authorization: "Bearer " + secret(j5.tokenFile), "content-type": "application/json" },
      JSON.stringify({
        to: run.inputs.notifyTo,
        message,
        clientRequestId: "eval-" + NodeCrypto.randomUUID(),
      }),
    );
  };
  return (run: Run, event: Event, detail?: string) => {
    const { runId, notifyTo } = run.inputs;
    if ((event === "paused" || event === "final") && config.clickHouse) {
      void exportRun(run, config.clickHouse).catch(() =>
        warn(run, "ClickHouse export failed. Replay with evals export " + runId),
      );
    }
    if (!notifyTo || !config.j5) return;
    const prior = pending.get(runId);
    const batch: Batch = prior ?? { run, events: new Set<Event>(), regressions: [] };
    batch.run = run;
    batch.events.add(event);
    if (detail) batch.regressions.push(detail);
    if (prior) return;
    const j5 = config.j5;
    setTimeout(() => {
      pending.delete(runId);
      void deliver(batch, j5).catch(() =>
        warn(batch.run, "J5 notification failed. Use evals status " + runId),
      );
    }, 500);
    pending.set(runId, batch);
  };
};

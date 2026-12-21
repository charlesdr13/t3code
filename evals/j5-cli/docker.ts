// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import type { Pool } from "./scheduler.ts";
import type { Run } from "./records.ts";
import type { Result } from "./schedule.ts";
import { sanitize } from "./integrations.ts";

const exec = NodeUtil.promisify(NodeChildProcess.execFile);
const docker = async (...args: string[]) =>
  (await exec("docker", args, { maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
const volume = "j5-eval-codex-home:/home/user/.codex";
const allow = "api.anthropic.com,chatgpt.com,auth.openai.com";

export const build = async (here: string) => {
  const image = await docker(
    "build",
    "-q",
    "--build-arg",
    "UID=" + String(process.getuid?.() ?? 1000),
    here,
  );
  const version = async (tool: string) =>
    docker("run", "--rm", "--network", "none", image, tool, "--version");
  const versions = { codex: await version("codex"), claude: await version("claude") };
  return { image, versions };
};

export const login = async (here: string) => {
  const { image } = await build(here);
  const result = NodeChildProcess.spawnSync(
    "docker",
    ["run", "--rm", "-it", "-v", volume, image, "codex", "login", "--device-auth"],
    { stdio: "inherit" },
  );
  if (result.status !== 0) throw new Error("Codex login failed.");
};

const label = "j5.eval.uid=" + String(process.getuid?.() ?? 1000);
export const removeOrphans = async () => {
  const containers = await docker("ps", "-aq", "--filter", "label=" + label);
  if (containers) await docker("rm", "-f", ...containers.split("\n"));
  const networks = await docker("network", "ls", "-q", "--filter", "label=" + label);
  if (networks) await docker("network", "rm", ...networks.split("\n"));
};

export const dockerPool = (run: Run, tokenFile: string): Pool => {
  const { image, runId } = run.inputs;
  const source = NodePath.join(run.dir, "source");
  const here = NodePath.join(source, "evals/j5-cli");
  const network = "j5-eval-" + runId;
  const proxy = network + "-egress";
  const slots = new Map<number, { name: string; codex: boolean; failed?: boolean }>();
  let closed = false;
  let networkCreated = false,
    proxyCreated = false;
  const up = async () => {
    await docker("network", "create", "--label", label, "--internal", network);
    networkCreated = true;
    await docker(
      "run",
      "-d",
      "--label",
      label,
      "--name",
      proxy,
      "--network",
      "bridge",
      "-e",
      "EGRESS_ALLOW=" + allow,
      "-v",
      NodePath.join(here, "egress-proxy.ts") + ":/proxy.ts:ro",
      image,
      "node",
      "/proxy.ts",
    );
    proxyCreated = true;
    await docker("network", "connect", network, proxy);
  };
  let ready: Promise<void> | undefined;
  const changing = new Set<Promise<unknown>>();
  const track = <T>(change: Promise<T>) => {
    changing.add(change);
    return change.finally(() => changing.delete(change));
  };
  const start = async (slot: number, codex: boolean) => {
    const prior = slots.get(slot);
    if (prior?.codex === codex && !prior.failed) return prior.name;
    if (prior) {
      await docker("rm", "-f", prior.name);
      slots.delete(slot);
    }
    const name = network + "-" + slot;
    await docker(
      "run",
      "-d",
      "--init",
      "--label",
      label,
      "--name",
      name,
      "--network",
      network,
      "-v",
      source + ":" + source + ":ro",
      "-w",
      source,
      ...(codex ? ["-v", volume] : []),
      "-e",
      "HTTPS_PROXY=http://" + proxy + ":3128",
      "-e",
      "https_proxy=http://" + proxy + ":3128",
      image,
      "sleep",
      "infinity",
    );
    slots.set(slot, { name, codex });
    return name;
  };
  return {
    async execute(slot, task) {
      await (ready ??= up());
      if (closed) throw new Error("Cancelled");
      const name = await track(start(slot, task.harness === "codex"));
      if (closed) throw new Error("Cancelled");
      const token = NodeFS.readFileSync(tokenFile, "utf8").trim();
      if (!token) throw new Error("Empty Claude token file.");
      const args = [
        "exec",
        "-i",
        "-e",
        "CLAUDE_CODE_OAUTH_TOKEN",
        name,
        "node",
        NodePath.join(here, "run.ts"),
        "sample",
      ];
      const child = exec("docker", args, {
        env: { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: token },
        timeout: task.timeoutMinutes * 60000 + 30000,
        maxBuffer: 64 * 1024 * 1024,
      });
      child.child.stdin?.on("error", () => {}).end(JSON.stringify(task));
      try {
        const { stdout } = await child;
        const result = JSON.parse(sanitize(JSON.parse(stdout), [token])) as Result;
        if (typeof result.pass !== "boolean" || !Number.isFinite(result.durationMs))
          throw new Error("Invalid worker response");
        return result;
      } catch (cause) {
        if (!closed) {
          slots.get(slot)!.failed = true;
          await track(
            docker("rm", "-f", name).then(
              () => slots.delete(slot),
              () => false, // Leave the failed worker for start or close to remove.
            ),
          );
        }
        const detail = JSON.parse(
          sanitize(cause instanceof Error ? cause.message : String(cause), [token]),
        ) as string;
        // oxlint-disable-next-line preserve-caught-error -- the child error includes unredacted command output
        throw new Error("Worker process failed: " + detail.slice(-2000));
      }
    },
    async close() {
      closed = true;
      await Promise.allSettled([ready, ...changing]);
      const names = [...slots.values()].map((s) => s.name);
      if (proxyCreated) names.push(proxy);
      if (names.length) await docker("rm", "-f", ...names);
      if (networkCreated) await docker("network", "rm", network);
    },
  };
};

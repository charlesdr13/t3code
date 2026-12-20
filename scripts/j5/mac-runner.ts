// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off extendsNativeError:off - a standalone maintainer CLI; it throws no error through Effect.
// Runs J5's macOS release jobs on a self-hosted Mac over SSH, one on-demand job at a time
// (docs/j5/runbooks/macos-packaging.md). The Mac's details live outside the repository, in
// `$XDG_CONFIG_HOME/j5code/mac-runner.json` or the file `J5_MAC_RUNNER_CONFIG` names.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

/** The workflows' `runs-on` label set for the self-hosted Mac. */
export const RUNNER_LABELS = ["self-hosted", "macOS", "ARM64", "j5-mac"] as const;
const DEFAULT_RUNNER_DIR = "~/j5-mac-runner";
const DEFAULT_REPO = "Jacksondr5/j5code";
const DEFAULT_JOBS = 2;
/** The Default runner group, the only one a repository-level runner can join. */
const DEFAULT_RUNNER_GROUP = 1;
/** mac-runner-host.sh's exit status for a job it refused before touching the Mac, or one `stop` took over. */
const JOB_REFUSED = 3;

export class MacRunnerRefusal extends Error {}

export interface MacRunnerConfig {
  readonly path: string;
  /** An SSH destination for the Mac, such as a `~/.ssh/config` alias. */
  readonly ssh: string;
  /** The runner folder on the Mac; `~/` means the Mac user's home. */
  readonly runnerDir: string;
  /** A separate, private directory for unsigned VMs. No default or fallback to a host job. */
  readonly vmDir?: string;
  /** The `owner/name` repository whose jobs the runner takes, and the only one its guard accepts. */
  readonly repo: string;
}

export function macRunnerConfigPath(environment: NodeJS.ProcessEnv, home: string): string {
  const explicit = environment.J5_MAC_RUNNER_CONFIG?.trim();
  if (explicit) {
    return NodePath.resolve(
      explicit.startsWith("~/") ? NodePath.join(home, explicit.slice(2)) : explicit,
    );
  }
  const configHome = environment.XDG_CONFIG_HOME?.trim() || NodePath.join(home, ".config");
  return NodePath.join(configHome, "j5code", "mac-runner.json");
}

/** The settings from the file's text (undefined when there is no file), refusing what it can't use by name. */
export function parseMacRunnerConfig(input: {
  readonly path: string;
  readonly text: string | undefined;
}): MacRunnerConfig {
  const refuse = (problem: string): never => {
    throw new MacRunnerRefusal(`${input.path}: ${problem}.`);
  };
  if (input.text === undefined) {
    return refuse(`there is no file. Write one with at least {"ssh": "<ssh alias for the Mac>"}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(input.text);
  } catch (cause) {
    return refuse(`is not valid JSON: ${(cause as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return refuse("must be a JSON object");
  }
  const settings = raw as Record<string, unknown>;
  for (const key of Object.keys(settings)) {
    if (!["ssh", "runnerDir", "vmDir", "repo"].includes(key)) refuse(`${key} is not a setting`);
  }
  const string = (key: string) => {
    const value = settings[key];
    if (value === undefined) return undefined;
    return typeof value === "string" && value.trim() !== ""
      ? value.trim()
      : refuse(`${key} must be a non-empty string`);
  };
  const ssh = string("ssh") ?? refuse("ssh is required: the SSH destination for the Mac");
  if (ssh.startsWith("-")) refuse("ssh must be a destination, not an option");
  const vmDir = string("vmDir");
  const runnerDir = string("runnerDir") ?? DEFAULT_RUNNER_DIR;
  for (const [key, dir] of [
    ["runnerDir", runnerDir],
    ["vmDir", vmDir],
  ] as const) {
    if (dir === undefined) continue;
    if (!(dir.startsWith("/") || dir.startsWith("~/")) || /['\n]/.test(dir)) {
      refuse(`${key} must be an absolute path or start with ~/, without quotes`);
    }
    if (dir === "/" || dir === "~/") refuse(`${key} must be a folder of its own`);
  }
  const repo = string("repo") ?? DEFAULT_REPO;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) refuse("repo must look like owner/name");
  return { path: input.path, ssh, runnerDir, repo, ...(vmDir ? { vmDir } : {}) };
}

/** The runner folder as a word for the Mac's shell, with `~/` meaning its home. */
export const remotePath = (path: string) =>
  path.startsWith("~/") ? `"$HOME"/'${path.slice(2)}'` : `'${path}'`;

type VMCommand = {
  readonly command: "vm";
  readonly action: "start" | "stop" | "status";
  readonly sha?: string;
};

export function parseArgs(argv: ReadonlyArray<string>):
  | VMCommand
  | {
      readonly command: "setup" | "start" | "stop" | "status";
      readonly jobs: number;
    } {
  const [command, ...rest] = argv;
  if (command === "vm") {
    const [action, sha] = rest;
    if (action === "start" && rest.length === 2 && sha && /^[0-9a-f]{40}$/.test(sha))
      return { command, action, sha };
    if ((action === "stop" || action === "status") && rest.length === 1) return { command, action };
    throw new MacRunnerRefusal(
      "Usage: node scripts/j5/mac-runner.ts vm start <full j5/main SHA> | vm stop | vm status",
    );
  }
  if (command !== "setup" && command !== "start" && command !== "stop" && command !== "status") {
    throw new MacRunnerRefusal(
      "Usage: node scripts/j5/mac-runner.ts setup | start [--jobs N] | stop | status | vm",
    );
  }
  let jobs = DEFAULT_JOBS;
  for (let index = 0; index < rest.length; index++) {
    const value = rest[index + 1];
    if (command === "start" && rest[index] === "--jobs" && value !== undefined) {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 10) {
        throw new MacRunnerRefusal("--jobs takes a whole number from 1 to 10.");
      }
      jobs = Number(value);
      index++;
    } else {
      throw new MacRunnerRefusal(`${rest[index]} is not an option for ${command}.`);
    }
  }
  return { command, jobs };
}

const MAC_FILES = ["mac-runner-host.sh", "mac-runner-guard.sh", "remove-macos-signing.sh"] as const;

const ssh = (config: MacRunnerConfig, remoteCommand: string) => [
  "-o",
  "BatchMode=yes",
  "-o",
  "ServerAliveInterval=30",
  config.ssh,
  remoteCommand,
];

const hostCommand = (config: MacRunnerConfig, subcommand: string) =>
  `/bin/bash ${remotePath(config.runnerDir)}/bin/mac-runner-host.sh ${subcommand}`;

/** Copies the Mac-side scripts and the allowed repository into `<runner folder>/bin`. */
function installMacFiles(config: MacRunnerConfig) {
  const lines = ["set -euo pipefail", `bin=${remotePath(config.runnerDir)}/bin`, 'mkdir -p "$bin"'];
  for (const name of MAC_FILES) {
    const text = NodeFS.readFileSync(new URL(name, import.meta.url), "utf8");
    const delimiter = "J5_MAC_RUNNER_FILE_END";
    if (text.includes(delimiter)) throw new MacRunnerRefusal(`${name} contains ${delimiter}.`);
    lines.push(`cat >"$bin/${name}.new" <<'${delimiter}'`, text.replace(/\n$/, ""), delimiter);
    lines.push(`chmod 755 "$bin/${name}.new"`, `mv "$bin/${name}.new" "$bin/${name}"`);
  }
  lines.push(`printf '%s\\n' '${config.repo}' >"$bin/allowed-repo"`);
  const result = NodeChildProcess.spawnSync("ssh", ssh(config, "/bin/bash -s"), {
    input: `${lines.join("\n")}\n`,
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (result.status !== 0) {
    throw new MacRunnerRefusal(`Could not copy the runner scripts to ${config.ssh}; see above.`);
  }
}

function runOnMac(config: MacRunnerConfig, subcommand: string) {
  return (
    NodeChildProcess.spawnSync("ssh", ssh(config, hostCommand(config, subcommand)), {
      stdio: ["ignore", "inherit", "inherit"],
    }).status === 0
  );
}

function gh(args: ReadonlyArray<string>) {
  const result = NodeChildProcess.spawnSync("gh", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

// A public Actions queue cannot bind a JIT listener to one authorized job. Keep
// the unsigned VM off that queue and bind its only job to the reviewed main tip.
function authorizeVM(config: MacRunnerConfig, args: VMCommand) {
  if (
    config.repo !== DEFAULT_REPO ||
    process.env.GITHUB_ACTIONS ||
    process.env.GITHUB_REPOSITORY ||
    process.env.GITHUB_REF ||
    process.env.GITHUB_EVENT_NAME ||
    process.env.GITHUB_ACTOR ||
    process.env.GITHUB_TRIGGERING_ACTOR
  )
    throw new MacRunnerRefusal("VM jobs require a local owner session for " + DEFAULT_REPO + ".");
  const [owner, name] = DEFAULT_REPO.split("/");
  const result = gh([
    "api",
    "--hostname",
    "github.com",
    "graphql",
    "-f",
    `query=query {
      viewer { login id }
      repository(owner: "${owner}", name: "${name}") {
        nameWithOwner owner { id }
        ref(qualifiedName: "refs/heads/j5/main") { target { oid } }
      }
    }`,
    "--jq",
    ".data | [.viewer.login, .repository.nameWithOwner, (.viewer.id != null and .viewer.id == .repository.owner.id), .repository.ref.target.oid] | @tsv",
  ]);
  const [login, repo, ownsRepo, tip] = result.stdout.trim().split("\t");
  if (!result.ok || login !== owner || repo !== DEFAULT_REPO || ownsRepo !== "true")
    throw new MacRunnerRefusal("Could not authenticate the repository owner on github.com.");
  if (args.action === "start" && (!args.sha || tip !== args.sha))
    throw new MacRunnerRefusal("The approved commit must be the current j5/main tip.");
}

async function runVM(config: MacRunnerConfig, args: VMCommand) {
  if (!config.vmDir) throw new MacRunnerRefusal("Set vmDir to the private VM directory first.");
  authorizeVM(config, args);
  const script = NodeFS.readFileSync(new URL("mac-runner-vm.py", import.meta.url));
  // Keep stdin open as a lease. EOF, even after an abrupt controller exit, cancels the job.
  const command = `/usr/bin/python3 -I -u -c 'import sys; exec(sys.stdin.buffer.read(${script.length}))' ${remotePath(config.vmDir)} ${args.action} ${args.sha ?? ""}`;
  const child = NodeChildProcess.spawn(
    "ssh",
    ["-T", "-a", "-o", "ClearAllForwardings=yes", ...ssh(config, command)],
    {
      stdio: ["pipe", "inherit", "inherit"],
    },
  );
  const cancel = () => {
    child.stdin.end();
  };
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    child.stdin.on("error", () => child.stdin.destroy());
    child.stdin.write(script);
    return await new Promise<boolean>((resolve) => {
      child.on("error", () => resolve(false));
      child.on("close", (status) => resolve(status === 0));
    });
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}

interface RegisteredRunner {
  readonly id: number;
  readonly name: string;
  readonly status: string;
  readonly busy: boolean;
}

function labelledRunners(config: MacRunnerConfig): ReadonlyArray<RegisteredRunner> {
  const result = gh([
    "api",
    "--paginate",
    `repos/${config.repo}/actions/runners`,
    "--jq",
    `.runners[] | select([.labels[].name] | index("${RUNNER_LABELS[3]}")) | {id, name, status, busy}`,
  ]);
  if (!result.ok)
    throw new MacRunnerRefusal(`Could not list ${config.repo}'s runners: ${result.stderr.trim()}`);
  return result.stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as RegisteredRunner);
}

function deleteRunner(config: MacRunnerConfig, id: number) {
  const result = gh(["api", "-X", "DELETE", `repos/${config.repo}/actions/runners/${id}`]);
  // An ephemeral runner that took its job has already removed itself.
  if (!result.ok && !result.stderr.includes("HTTP 404")) {
    console.error(`Could not delete runner ${id}: ${result.stderr.trim()}`);
    return false;
  }
  return true;
}

/** A single-use runner registration; its config is returned only in memory. */
function generateJitConfig(config: MacRunnerConfig, name: string) {
  const result = gh([
    "api",
    "-X",
    "POST",
    `repos/${config.repo}/actions/runners/generate-jitconfig`,
    "-f",
    `name=${name}`,
    "-F",
    `runner_group_id=${DEFAULT_RUNNER_GROUP}`,
    ...RUNNER_LABELS.flatMap((label) => ["-f", `labels[]=${label}`]),
    "-f",
    "work_folder=_work",
  ]);
  if (!result.ok) {
    throw new MacRunnerRefusal(
      `Could not register a runner on ${config.repo}: ${result.stderr.trim()}`,
    );
  }
  const body = JSON.parse(result.stdout) as {
    runner: { id: number };
    encoded_jit_config: string;
  };
  return { id: body.runner.id, jitConfig: body.encoded_jit_config };
}

function stop(config: MacRunnerConfig) {
  let ok = runOnMac(config, "stop");
  for (const runner of labelledRunners(config)) {
    if (runner.busy) {
      console.error(`Runner ${runner.name} is busy with a job; it was not deleted.`);
      ok = false;
    } else if (deleteRunner(config, runner.id)) {
      console.log(`Deleted the registration of runner ${runner.name}.`);
    } else {
      ok = false;
    }
  }
  return ok;
}

async function start(config: MacRunnerConfig, jobs: number) {
  installMacFiles(config);
  let interrupted = false;
  let current: NodeChildProcess.ChildProcess | undefined;
  const onSignal = () => {
    interrupted = true;
    current?.kill("SIGTERM");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  let ok = true;
  try {
    for (let job = 1; job <= jobs; job++) {
      if (interrupted) break;
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
      const registration = generateJitConfig(config, `j5-mac-${stamp}-${job}`);
      console.log(
        `Job ${job} of ${jobs}: registered runner ${registration.id}; starting it on ${config.ssh}.`,
      );
      const child = NodeChildProcess.spawn("ssh", ssh(config, hostCommand(config, "job")), {
        stdio: ["pipe", "inherit", "inherit"],
      });
      current = child;
      child.stdin.end(`${registration.jitConfig}\n`);
      const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
      current = undefined;
      deleteRunner(config, registration.id);
      if (status === JOB_REFUSED) return false;
      if (status !== 0) {
        ok = false;
        break;
      }
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
  if (interrupted || !ok) {
    console.log("Stopping the runner and cleaning up the Mac.");
    stop(config);
    return false;
  }
  return true;
}

function status(config: MacRunnerConfig) {
  const ok = runOnMac(config, "status");
  const runners = labelledRunners(config);
  if (runners.length === 0)
    console.log(`No runner labelled ${RUNNER_LABELS[3]} is registered on ${config.repo}.`);
  for (const runner of runners) {
    console.log(`Registered: ${runner.name} (${runner.status}${runner.busy ? ", busy" : ""})`);
  }
  return ok;
}

function loadConfig() {
  const path = macRunnerConfigPath(process.env, NodeOS.homedir());
  const text = NodeFS.existsSync(path) ? NodeFS.readFileSync(path, "utf8") : undefined;
  return parseMacRunnerConfig({ path, text });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  switch (args.command) {
    case "vm":
      return runVM(config, args);
    case "setup":
      installMacFiles(config);
      return runOnMac(config, "setup");
    case "start":
      return start(config, args.jobs);
    case "stop":
      installMacFiles(config);
      return stop(config);
    case "status":
      return status(config);
  }
}

if (import.meta.main) {
  main().then(
    (ok) => {
      process.exitCode = ok ? 0 : 1;
    },
    (error: unknown) => {
      if (!(error instanceof MacRunnerRefusal)) throw error;
      console.error(error.message);
      process.exitCode = 1;
    },
  );
}

// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalDate:off extendsNativeError:off - a standalone maintainer CLI; it throws no error through Effect.
// Runs J5's macOS release jobs on a self-hosted Mac over SSH, one on-demand job at a time
// (docs/j5/runbooks/macos-packaging.md). The Mac's details live outside the repository, in
// `$XDG_CONFIG_HOME/j5code/mac-runner.json` or the file `J5_MAC_RUNNER_CONFIG` names.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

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
  /** A separate, private directory for disposable VMs. No default or fallback to a host job. */
  readonly vmDir?: string;
  /** Owner-controlled executable that seals signing inputs to the guest's temporary certificate. */
  readonly vmSigningProvider?: string;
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
    if (!["ssh", "runnerDir", "vmDir", "vmSigningProvider", "repo"].includes(key))
      refuse(`${key} is not a setting`);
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
  const vmSigningProvider = string("vmSigningProvider");
  if (vmSigningProvider && !NodePath.isAbsolute(vmSigningProvider))
    refuse("vmSigningProvider must be an absolute executable path");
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
  return {
    path: input.path,
    ssh,
    runnerDir,
    repo,
    ...(vmDir ? { vmDir } : {}),
    ...(vmSigningProvider ? { vmSigningProvider } : {}),
  };
}

/** The runner folder as a word for the Mac's shell, with `~/` meaning its home. */
export const remotePath = (path: string) =>
  path.startsWith("~/") ? `"$HOME"/'${path.slice(2)}'` : `'${path}'`;

type VMCommand = {
  readonly command: "vm";
  readonly action: "start" | "stop" | "status" | "sign";
  readonly target?: "desktop" | "cli";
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
    const [action, sha, target] = rest;
    if (
      action === "sign" &&
      rest.length === 3 &&
      sha &&
      /^[0-9a-f]{40}$/.test(sha) &&
      (target === "desktop" || target === "cli")
    )
      return { command, action, sha, target };
    if (action === "start" && rest.length === 2 && sha && /^[0-9a-f]{40}$/.test(sha))
      return { command, action, sha };
    if ((action === "stop" || action === "status") && rest.length === 1) return { command, action };
    throw new MacRunnerRefusal(
      "Usage: node scripts/j5/mac-runner.ts vm start <full j5/main SHA> | vm sign <full j5/main SHA> desktop|cli | vm stop | vm status",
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

// Keep the controller responsive to cancellation and never relay provider diagnostics.
function vmOutput(file: string, args: string[], signal?: AbortSignal, input?: string | Buffer) {
  return new Promise<Buffer | undefined>((resolve) => {
    const child = NodeChildProcess.execFile(
      file,
      args,
      { encoding: "buffer", signal, timeout: 60000 },
      (error, stdout) => resolve(error ? undefined : stdout),
    );
    child.stdin?.on("error", () => resolve(undefined));
    child.stdin?.end(input);
  });
}

// A public Actions queue cannot bind a JIT listener to one authorized job. Keep
// the VM off that queue and bind its only job to the reviewed main tip.
async function authorizeVM(config: MacRunnerConfig, args: VMCommand, signal?: AbortSignal) {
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
  const result = await vmOutput(
    "gh",
    [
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
    ],
    signal,
  );
  const [login, repo, ownsRepo, tip] = result?.toString().trim().split("\t") ?? [];
  if (login !== owner || repo !== DEFAULT_REPO || ownsRepo !== "true")
    throw new MacRunnerRefusal("Could not authenticate the repository owner on github.com.");
  if ((args.action === "start" || args.action === "sign") && (!args.sha || tip !== args.sha))
    throw new MacRunnerRefusal("The approved commit must be the current j5/main tip.");
}

async function signingEnvelope(
  config: MacRunnerConfig,
  args: VMCommand,
  certificate: string,
  signal: AbortSignal,
) {
  const provider = config.vmSigningProvider;
  if (!provider || !args.sha || !args.target)
    throw new MacRunnerRefusal("Missing VM signing configuration.");
  let pem;
  try {
    const recipient = new NodeCrypto.X509Certificate(Buffer.from(certificate, "base64"));
    pem = recipient.toString();
  } catch {
    throw new MacRunnerRefusal("Invalid guest certificate.");
  }
  await authorizeVM(config, args, signal);
  const envelope = await vmOutput(provider, [args.sha, args.target], signal, pem);
  if (!envelope?.length || envelope.length > 128 * 1024)
    throw new MacRunnerRefusal("Failed to obtain a signing envelope.");
  // OpenSSL ignores trailing bytes. Refuse any other provider output in the same stream.
  const der = await vmOutput(
    "openssl",
    ["cms", "-cmsout", "-inform", "DER", "-outform", "DER"],
    signal,
    envelope,
  );
  if (!der?.equals(envelope)) throw new MacRunnerRefusal("Expected a single DER signing envelope.");
  const cms = await vmOutput(
    "openssl",
    ["cms", "-cmsout", "-inform", "DER", "-print"],
    signal,
    envelope,
  );
  // CMS Data is syntactically valid but carries the signing inputs in plaintext.
  if (
    !cms ||
    !/^CMS_ContentInfo:\s+contentType: pkcs7-envelopedData \(1\.2\.840\.113549\.1\.7\.3\)/.test(
      cms.toString(),
    )
  )
    throw new MacRunnerRefusal("Expected encrypted CMS EnvelopedData from the signing provider.");
  return envelope.toString("base64");
}

async function runVM(config: MacRunnerConfig, args: VMCommand) {
  if (!config.vmDir) throw new MacRunnerRefusal("Set vmDir to the private VM directory first.");
  await authorizeVM(config, args);
  const signing = args.action === "sign";
  if (signing && !config.vmSigningProvider)
    throw new MacRunnerRefusal("Set vmSigningProvider in the private VM configuration.");
  const script = NodeFS.readFileSync(new URL("mac-runner-vm.py", import.meta.url));
  const guest = signing
    ? NodeFS.readFileSync(new URL("mac-runner-vm-sign.py", import.meta.url))
    : Buffer.alloc(0);
  // Keep stdin open as a lease. EOF, even after an abrupt controller exit, cancels the job.
  const command = `/usr/bin/python3 -I -u -c 'import sys; code=sys.stdin.buffer.read(${script.length}); guest=sys.stdin.buffer.read(${guest.length}); exec(code)' ${remotePath(config.vmDir)} ${args.action} ${args.sha ?? ""} ${args.target ?? ""}`;
  const child = NodeChildProcess.spawn(
    "ssh",
    [
      "-T",
      "-a",
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      ...ssh(config, command),
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  const controller = new AbortController();
  const cancel = () => {
    controller.abort();
    child.stdin.end();
  };
  const exit = new Promise<boolean>((resolve) => {
    child.on("error", () => resolve(false));
    child.on("close", (status) => {
      controller.abort();
      resolve(status === 0);
    });
  });
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    child.stdin.on("error", () => child.stdin.destroy());
    child.stdin.write(script);
    if (signing) child.stdin.write(guest);
    let sent = false;
    for await (const line of NodeReadline.createInterface({ input: child.stdout })) {
      if (signing && line.startsWith("J5-RECIPIENT ")) {
        if (sent || child.stdin.writableEnded)
          throw new MacRunnerRefusal("Unexpected signing request.");
        const envelope = await signingEnvelope(
          config,
          args,
          line.slice("J5-RECIPIENT ".length),
          controller.signal,
        );
        if (controller.signal.aborted || !child.stdin.writable) return false;
        child.stdin.write(envelope + "\n");
        sent = true;
      } else {
        console.log(line);
      }
    }
    return (await exit) && (!signing || sent);
  } finally {
    cancel();
    await exit;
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

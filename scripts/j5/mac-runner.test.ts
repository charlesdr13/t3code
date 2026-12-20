// @effect-diagnostics nodeBuiltinImport:off - runs the runner's guard script from a temporary folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";

import {
  MacRunnerRefusal,
  macRunnerConfigPath,
  parseArgs,
  parseMacRunnerConfig,
  remotePath,
} from "./mac-runner.ts";

const REPO = "Owner/repo";

const BASH = NodeChildProcess.spawnSync("bash", ["-c", "command -v bash"], {
  encoding: "utf8",
}).stdout.trim();

// Runs the guard as the runner does: a child of Runner.Worker, with a fake launchctl on PATH.
const runGuard = (env: Record<string, string>, allowedRepo: string | null = REPO) => {
  using folder = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mac-runner-guard-"));
  const path = (...parts: ReadonlyArray<string>) => NodePath.join(folder.path, ...parts);
  for (const dir of ["bin", "state", "fakebin"]) NodeFS.mkdirSync(path(dir));
  const guard = path("bin", "mac-runner-guard.sh");
  NodeFS.copyFileSync(new URL("mac-runner-guard.sh", import.meta.url), guard);
  if (allowedRepo !== null) NodeFS.writeFileSync(path("bin", "allowed-repo"), `${allowedRepo}\n`);
  NodeFS.writeFileSync(
    path("fakebin", "launchctl"),
    `#!/bin/sh\necho "$*" >> '${path("launchctl.log")}'\n`,
    { mode: 0o755 },
  );
  NodeFS.copyFileSync(BASH, path("Runner.Worker"));
  NodeFS.chmodSync(path("Runner.Worker"), 0o755);
  const result = NodeChildProcess.spawnSync(
    path("Runner.Worker"),
    ["-c", `bash '${guard}'; echo "hook exit $?"`],
    { env: { PATH: `${path("fakebin")}:${process.env.PATH ?? ""}`, ...env }, encoding: "utf8" },
  );
  const read = (file: string) => (NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8") : "");
  return {
    allowed: result.stdout.includes("hook exit 0"),
    workerKilled: result.signal === "SIGKILL",
    stderr: result.stderr,
    launchctl: read(path("launchctl.log")),
    refused: read(path("state", "refused")),
  };
};

const dispatch = (ref: string) => ({
  GITHUB_REPOSITORY: REPO,
  GITHUB_REPOSITORY_OWNER: "Owner",
  GITHUB_ACTOR: "Owner",
  GITHUB_TRIGGERING_ACTOR: "Owner",
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: ref,
});

describe("mac-runner-guard.sh", () => {
  it.each([
    ["j5/main", dispatch("refs/heads/j5/main"), true],
    ["a release branch", dispatch("refs/heads/j5/release-0.0.56"), true],
    ["a preview branch", dispatch("refs/heads/j5/preview-1.2.3-4"), true],
    ["a release tag", dispatch("refs/tags/v0.0.56"), true],
    ["a preview tag", dispatch("refs/tags/v1.2.3-preview.20250102.4"), true],
    ["a nightly tag", dispatch("refs/tags/v1.2.3-nightly.20250102.4"), true],
    ["a non-release tag", dispatch("refs/tags/v-test"), false],
    ["a nested tag", dispatch("refs/tags/v1.2.3/foo"), false],
    ["an RC tag", dispatch("refs/tags/v1.2.3-rc.1"), false],
    ["a partial date", dispatch("refs/tags/v1.2.3-nightly.2025.1"), false],
    ["an arbitrary preview", dispatch("refs/heads/j5/preview-test"), false],
    ["an extra suffix", dispatch("refs/tags/v1.2.3-nightly.20250102.4-extra"), false],
    ["a release prefix", dispatch("refs/heads/j5/release-test"), false],
    ["an incomplete preview", dispatch("refs/heads/j5/preview-1.2.3"), false],
    ["a feature branch", dispatch("refs/heads/j5code/some-feature"), false],
    ["a branch that only starts like j5/main", dispatch("refs/heads/j5/main-x"), false],
    ["a pull request ref", dispatch("refs/pull/12/merge"), false],
    ["a tag without the v", dispatch("refs/tags/0.0.56"), false],
    [
      "a pull_request event",
      { ...dispatch("refs/heads/j5/main"), GITHUB_EVENT_NAME: "pull_request" },
      false,
    ],
    [
      "PR target",
      { ...dispatch("refs/heads/j5/main"), GITHUB_EVENT_NAME: "pull_request_target" },
      false,
    ],
    ["a collaborator", { ...dispatch("refs/heads/j5/main"), GITHUB_ACTOR: "Other" }, false],
    [
      "a collaborator rerun",
      { ...dispatch("refs/heads/j5/main"), GITHUB_TRIGGERING_ACTOR: "Other" },
      false,
    ],
    ["missing actor", { ...dispatch("refs/heads/j5/main"), GITHUB_ACTOR: "" }, false],
    [
      "missing initiator",
      { ...dispatch("refs/heads/j5/main"), GITHUB_TRIGGERING_ACTOR: "" },
      false,
    ],
    [
      "unexpected owner",
      { ...dispatch("refs/heads/j5/main"), GITHUB_REPOSITORY_OWNER: "Other" },
      false,
    ],
    ["a push", { ...dispatch("refs/heads/j5/main"), GITHUB_EVENT_NAME: "push" }, false],
    ["a schedule", { ...dispatch("refs/heads/j5/main"), GITHUB_EVENT_NAME: "schedule" }, false],
    [
      "another repository",
      { ...dispatch("refs/heads/j5/main"), GITHUB_REPOSITORY: "fork/repo" },
      false,
    ],
    ["no environment", {}, false],
  ])("%s", (_name, env, allowed) => {
    const result = runGuard(env);
    assert.strictEqual(result.allowed, allowed);
    // A refused job's worker dies before it can run always() or post steps, and the runner goes too.
    assert.strictEqual(result.workerKilled, !allowed);
    assert.strictEqual(result.launchctl.includes("bootout gui/"), !allowed);
    assert.strictEqual(result.refused !== "", !allowed);
  });

  it("refuses everything when no repository is configured", () => {
    const result = runGuard(dispatch("refs/heads/j5/main"), null);
    assert.isTrue(result.workerKilled);
    assert.include(result.stderr, "no repository is configured");
  });

  it("kills nothing when its parent is not the runner's worker", () => {
    using folder = NodeFS.mkdtempDisposableSync(
      NodePath.join(NodeOS.tmpdir(), "mac-runner-guard-"),
    );
    const guard = NodePath.join(folder.path, "mac-runner-guard.sh");
    NodeFS.copyFileSync(new URL("mac-runner-guard.sh", import.meta.url), guard);
    const result = NodeChildProcess.spawnSync(
      "bash",
      ["-c", `bash '${guard}'; echo "hook exit $?"`],
      {
        env: { PATH: process.env.PATH ?? "" },
        encoding: "utf8",
      },
    );
    assert.include(result.stdout, "hook exit 1");
  });
});

describe("macRunnerConfigPath", () => {
  it("is under the config home unless a path is named", () => {
    assert.strictEqual(macRunnerConfigPath({}, "/h"), "/h/.config/j5code/mac-runner.json");
    assert.strictEqual(
      macRunnerConfigPath({ XDG_CONFIG_HOME: "/x" }, "/h"),
      "/x/j5code/mac-runner.json",
    );
    assert.strictEqual(
      macRunnerConfigPath({ J5_MAC_RUNNER_CONFIG: "~/m.json" }, "/h"),
      "/h/m.json",
    );
  });
});

describe("parseMacRunnerConfig", () => {
  const parse = (text: string | undefined) => parseMacRunnerConfig({ path: "/cfg.json", text });

  it("needs only the SSH destination", () => {
    assert.deepEqual(parse(JSON.stringify({ ssh: "mac" })), {
      path: "/cfg.json",
      ssh: "mac",
      runnerDir: "~/j5-mac-runner",
      repo: "Jacksondr5/j5code",
    });
    assert.deepEqual(parse(JSON.stringify({ ssh: "m", runnerDir: "/opt/r", repo: "a/b" })), {
      path: "/cfg.json",
      ssh: "m",
      runnerDir: "/opt/r",
      repo: "a/b",
    });
  });

  it.each([
    ["no file", undefined, "there is no file"],
    ["bad JSON", "{", "is not valid JSON"],
    ["no ssh", "{}", "ssh is required"],
    ["an ssh option", JSON.stringify({ ssh: "-oProxyCommand=x" }), "not an option"],
    [
      "a provider on PATH",
      JSON.stringify({ ssh: "m", vmSigningProvider: "provider" }),
      "absolute executable",
    ],
    ["an unknown key", JSON.stringify({ ssh: "m", host: "x" }), "host is not a setting"],
    [
      "a relative runner folder",
      JSON.stringify({ ssh: "m", runnerDir: "runner" }),
      "runnerDir must be",
    ],
    [
      "a quote in the runner folder",
      JSON.stringify({ ssh: "m", runnerDir: "~/a'b" }),
      "runnerDir must be",
    ],
    [
      "the home folder itself",
      JSON.stringify({ ssh: "m", runnerDir: "~/" }),
      "a folder of its own",
    ],
    ["a malformed repo", JSON.stringify({ ssh: "m", repo: "a/b; x" }), "owner/name"],
  ])("refuses %s", (_name, text, message) => {
    assert.throws(() => parse(text), MacRunnerRefusal, message);
  });
});

describe("remotePath", () => {
  it("expands ~/ on the Mac and quotes the rest", () => {
    assert.strictEqual(remotePath("~/j5 runner"), `"$HOME"/'j5 runner'`);
    assert.strictEqual(remotePath("/opt/r"), `'/opt/r'`);
  });
});

describe("parseArgs", () => {
  it("runs two jobs unless told otherwise", () => {
    assert.deepEqual(parseArgs(["start"]), { command: "start", jobs: 2 });
    assert.deepEqual(parseArgs(["start", "--jobs", "1"]), { command: "start", jobs: 1 });
    assert.deepEqual(parseArgs(["stop"]), { command: "stop", jobs: 2 });
  });

  it.each([
    [[]],
    [["run"]],
    [["vm", "start"]],
    [["vm", "start", "abc123"]],
    [["vm", "start", "a".repeat(40), "command"]],
    [["vm", "sign", "a".repeat(40)]],
    [["vm", "sign", "a".repeat(40), "other"]],
    [["vm", "sign", "refs/heads/j5/main", "desktop"]],
    [["vm", "stop", "base"]],
    [["start", "--jobs"]],
    [["start", "--jobs", "0"]],
    [["stop", "--jobs", "1"]],
  ])("refuses %j", (argv) => {
    assert.throws(() => parseArgs(argv), MacRunnerRefusal);
  });
});

describe("owner-only VM controller", () => {
  const sha = "a".repeat(40);
  const { repo: canonical } = parseMacRunnerConfig({
    path: "/cfg.json",
    text: '{"ssh":"example"}',
  });
  const login = canonical.split("/")[0]!;
  const owner = [login, canonical, "true", sha].join("\t");
  const run = (
    identity: string,
    env: Record<string, string> = {},
    repo?: string,
    target?: string,
  ) => {
    using folder = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "vm-"));
    const path = (file: string) => NodePath.join(folder.path, file);
    NodeFS.writeFileSync(
      path("config"),
      JSON.stringify({
        ssh: "example",
        vmDir: "~/vm",
        repo,
        vmSigningProvider: target ? path("provider") : undefined,
      }),
    );
    const executable = (name: string, script: string) =>
      NodeFS.writeFileSync(path(name), "#!/bin/sh\n" + script, { mode: 0o755 });
    executable(
      "gh",
      'if test -f "$TRACE" && test -n "$SECOND"; then echo "$SECOND"; else echo "$IDENTITY"; fi',
    );
    executable(
      "ssh",
      `
      printf "%s\\n" "$@" > "$TRACE"
      if test -n "$RECIPIENT"; then
        head -c "$SCRIPT_BYTES" >/dev/null
        echo "J5-RECIPIENT $RECIPIENT"
        if read -r envelope; then echo "$envelope" > "$TRACE.sent"; fi
      fi`,
    );
    executable(
      "provider",
      `
      echo called > "$TRACE.provider"
      echo "private fixture" >&2
      cat > "$TRACE.pem"
      case "$RESPONSE" in
        plain) echo fixture | openssl cms -data_create -binary -outform DER ;;
        cancel|valid|extra)
          if test "$RESPONSE" = cancel; then kill -TERM "$PPID"; fi
          echo fixture | openssl cms -encrypt -binary -aes256 -outform DER "$TRACE.pem"
          if test "$RESPONSE" = extra; then echo fixture; fi ;;
        *) echo "bad payload" ;;
      esac`,
    );

    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        NodePath.join(import.meta.dirname, "mac-runner.ts"),
        "vm",
        ...(target ? ["sign", sha, target] : ["start", sha]),
      ],
      {
        env: {
          PATH: `${folder.path}:${process.env.PATH ?? ""}`,
          J5_MAC_RUNNER_CONFIG: path("config"),
          IDENTITY: identity,
          TRACE: path("ssh.log"),
          SCRIPT_BYTES: String(
            NodeFS.statSync(new URL("mac-runner-vm.py", import.meta.url)).size +
              NodeFS.statSync(new URL("mac-runner-vm-sign.py", import.meta.url)).size,
          ),
          ...env,
        },
        encoding: "utf8",
      },
    );
    return {
      status: result.status,
      sent: NodeFS.existsSync(path("ssh.log.sent")),
      providerCalled: NodeFS.existsSync(path("ssh.log.provider")),
      output: result.stdout + result.stderr,
      ssh: NodeFS.existsSync(path("ssh.log")) ? NodeFS.readFileSync(path("ssh.log"), "utf8") : "",
    };
  };

  it("refuses before SSH on an unverifiable owner, fork, Actions invocation or moved main", () => {
    for (const result of [
      run(""),
      run(owner.replace(login, "Other")),
      run(owner.replace("true", "false")),
      run(owner.replace(canonical, "Other/repo")),
      run(owner.replace(sha, "b".repeat(40))),
      run(owner, { GITHUB_EVENT_NAME: "pull_request_target" }),
      run(owner, { GITHUB_ACTIONS: "true" }),
      run(owner, { GITHUB_TRIGGERING_ACTOR: "Other" }),
      run(owner, {}, "Other/repo"),
      run(owner, { GITHUB_ACTIONS: "true" }, undefined, "desktop"),
      run(owner.replace(sha, "b".repeat(40)), {}, undefined, "cli"),
    ]) {
      assert.strictEqual(result.status, 1);
      assert.strictEqual(result.ssh, "");
    }
  });

  it("requires the guest to request credentials before a signed build can succeed", () => {
    for (const target of ["desktop", "cli"]) {
      const result = run(owner, {}, undefined, target);
      assert.include(result.ssh, "sign " + sha + " " + target);
      assert.strictEqual(result.status, 1);
    }
  });

  it("checks main again before releasing credentials and silences provider errors", () => {
    const cert = NodeChildProcess.execFileSync(
      "openssl",
      [
        "req",
        "-newkey",
        "rsa:2048",
        "-x509",
        "-nodes",
        "-keyout",
        "/dev/null",
        "-subj",
        "/CN=job",
        "-outform",
        "DER",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    ).toString("base64");
    const moved = run(
      owner,
      { RECIPIENT: cert, SECOND: owner.replace(sha, "b".repeat(40)) },
      undefined,
      "desktop",
    );
    assert.strictEqual(moved.status, 1);
    assert.isFalse(moved.providerCalled);
    assert.include(moved.output, "current j5/main tip");
    const invalid = run(owner, { RECIPIENT: cert }, undefined, "desktop");
    assert.strictEqual(invalid.status, 1);
    assert.isTrue(invalid.providerCalled);
    assert.notInclude(invalid.output, "private fixture");
    assert.notInclude(invalid.output, "bad payload");
    for (const response of ["valid", "cancel", "plain", "extra"]) {
      const result = run(owner, { RECIPIENT: cert, RESPONSE: response }, undefined, "desktop");
      assert.strictEqual(result.sent, response === "valid", response);
      assert.strictEqual(result.status, response === "valid" ? 0 : 1, response);
    }
  });

  it("hands only the approved SHA to the VM command", () => {
    const result = run(owner);
    assert.strictEqual(result.status, 0);
    assert.include(result.ssh, "start " + sha);
    assert.notInclude(result.ssh, "mac-runner-host");
  });
});

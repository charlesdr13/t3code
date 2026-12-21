// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import type { Manifest } from "./manifest.ts";
import type { Plan } from "./plan.ts";

export const digest = (value: string | Buffer) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const repositoryName = (remote: string) => {
  const url = URL.parse(remote);
  if (url?.hostname) return url.hostname + url.pathname.replace(/\.git$/, "");
  const ssh = /^(?:[^@/]+@)?([\w.-]+):([^?#]+)$/.exec(remote);
  return ssh
    ? ssh[1] + "/" + ssh[2]!.replace(/\.git$/, "")
    : "local-" + digest(remote).slice(0, 16);
};

// Use the local objects as a cache only. The temporary Git directory owns every ref and the index.
export const checkout = (repo: string, dir: string, commit: string, remote: string) => {
  if (!/^[a-f0-9]{40}$/.test(commit) || !/^\w[\w./-]*$/.test(remote))
    throw new Error("Expected a full SHA and a named Git remote.");
  const source = NodePath.join(dir, "source");
  const gitDir = NodePath.join(dir, "staging.git");
  const local = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  const url = local("remote", "get-url", remote);
  const env = {
    ...process.env,
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALTERNATE_OBJECT_DIRECTORIES: local(
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "objects",
    ),
  };
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync("git", ["--git-dir", gitDir, ...args], {
      cwd: repo,
      env,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  try {
    git("init", "--bare", "-q", gitDir);
    try {
      git(
        "fetch",
        "-q",
        "--no-write-fetch-head",
        "--no-tags",
        "--",
        url,
        "+refs/heads/*:refs/heads/*",
        "+refs/tags/*:refs/tags/*",
      );
    } catch {
      throw new Error(
        "Could not fetch current branches and tags from " + remote + ". Check Git access.",
      );
    }
    let ref;
    try {
      if (git("cat-file", "-t", commit) === "commit") {
        ref = git(
          "for-each-ref",
          "--count=1",
          "--contains",
          commit,
          "--format=%(refname)",
          "refs/heads",
          "refs/tags",
        );
      }
    } catch {
      // A commit absent from both the remote and the local cache has no containing ref.
    }
    if (!ref)
      throw new Error("Push the commit to a branch or tag on " + remote + " before submitting.");
    const tip = git("rev-parse", ref + "^{commit}");
    NodeFS.mkdirSync(source);
    git("--work-tree", source, "read-tree", "-u", "--reset", commit);
    return { repository: repositoryName(url), remote, ref, tip, commit };
  } finally {
    NodeFS.rmSync(gitDir, { recursive: true, force: true });
  }
};

export const prepare = (repo: string, dir: string, request: Manifest, remote: string) => {
  const provenance = checkout(repo, dir, request.commit, remote);
  const source = NodePath.join(dir, "source");
  const runner = NodePath.join(source, "evals/j5-cli/run.ts");
  if (!NodeFS.existsSync(NodePath.join(source, "evals/j5-cli/plan.ts")))
    throw new Error("The submitted commit needs the v1 eval runner.");
  const lockfile = NodePath.join(source, "pnpm-lock.yaml");
  const lock = digest(NodeFS.readFileSync(lockfile));
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, CI: "true" };
  NodeChildProcess.execFileSync("pnpm", ["install", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: source,
    env,
    stdio: ["ignore", "ignore", "inherit"],
  });
  const output = NodeChildProcess.execFileSync(process.execPath, [runner, "plan"], {
    env: {
      ...env,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
      EVAL_MODEL_MANIFEST: process.env.EVAL_MODEL_MANIFEST,
    },
    encoding: "utf8",
    input: JSON.stringify(request),
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const plan = JSON.parse(output) as Plan | { error: string };
  if ("error" in plan) throw new Error(plan.error);
  if (plan.protocol !== 1)
    throw new Error("Incompatible eval worker protocol. Use a v1 runner commit.");
  return { provenance, lock, plan, settings: digest(output) };
};

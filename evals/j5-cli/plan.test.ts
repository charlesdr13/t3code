// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { assert, it } from "@effect/vitest";
import { decodeManifest } from "./manifest.ts";
import { expand } from "./plan.ts";
import { checkout, digest } from "./source.ts";

const commit = "a".repeat(40);
const single = { harness: "codex", suite: "j5" };
const snapshot = {
  source: "cache",
  manifest: {
    providers: {
      codex: { models: [{ slug: "gpt-88-sol" }, { slug: "gpt-89-sol" }] },
      claudeAgent: { models: [{ slug: "claude-sonnet-77" }, { slug: "claude-sonnet-78" }] },
    },
  },
} as const;
it("validates every job and expands only the requested combinations", () => {
  for (const invalid of [
    { ...single, workers: 2 },
    { ...single, cases: ["x"] },
    { ...single, tier: "floor", model: "x" },
    { ...single, samples: 0 },
    { harness: "claude", cases: [] },
  ]) {
    assert.throws(() => decodeManifest({ commit, jobs: [single, invalid] }));
  }
  const [first] = expand(decodeManifest({ commit, jobs: [single] }), snapshot).jobs;
  const id = first!.cases[0]!.id;
  const { jobs, modelManifest } = expand(
    decodeManifest({
      commit,
      jobs: [
        { harness: "codex", cases: [id], samples: 5 },
        { harness: "claude", suite: "core" },
      ],
    }),
    snapshot,
  );
  assert.deepStrictEqual(modelManifest, {
    source: "cache",
    sha256: digest(JSON.stringify(snapshot.manifest)),
  });
  assert.deepStrictEqual(
    jobs.map((job) => job.model),
    ["gpt-88-sol", "claude-sonnet-77"],
  );
  assert.deepStrictEqual(
    jobs.map((job) => job.harness),
    ["codex", "claude"],
  );
  assert.equal(jobs[0]!.maxSamples, 5);
  assert.equal(jobs[1]!.minSamples, 2 * jobs[1]!.cases.length);
  assert.throws(
    () =>
      expand(
        decodeManifest({
          commit,
          jobs: [single, { harness: "codex", cases: [id, "absent-case"] }],
        }),
        snapshot,
      ),
    /absent-case/,
  );
  const explicit = { ...single, model: "custom-sol" };
  for (const requests of [[explicit], [single, explicit]]) {
    const request = decodeManifest({ commit, jobs: requests });
    assert.throws(
      () => expand(request, snapshot),
      new RegExp("job-" + requests.length + ".*codex.*custom-sol.*cache.*EVAL_MODEL_MANIFEST"),
    );
    const plan = expand(request, {
      source: "file",
      manifest: {
        providers: {
          codex: { models: [...snapshot.manifest.providers.codex.models, { slug: "custom-sol" }] },
        },
      },
    });
    assert.equal(plan.jobs.at(-1)!.model, "custom-sol");
    assert.equal(plan.modelManifest.source, "file");
    assert.notEqual(plan.modelManifest.sha256, modelManifest.sha256);
  }
});

it("keeps one selected baseline run and revision per job", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "eval-baseline-"));
  const path = NodePath.join(dir, "prior.jsonl");
  try {
    const [job] = expand(decodeManifest({ commit, jobs: [single] }), snapshot).jobs;
    const prior = {
      runId: "prior",
      commit: "b".repeat(40),
      jobId: "job-1",
      harness: job!.harness,
      model: job!.model,
      id: job!.cases[0]!.id,
      pass: true,
    };
    const compare = (second: typeof prior) => {
      NodeFS.writeFileSync(path, [prior, second].map((row) => JSON.stringify(row)).join("\n"));
      const request = decodeManifest({
        commit,
        jobs: [{ ...single, baseline: { path, jobId: prior.jobId } }],
      });
      return expand(request, snapshot).jobs[0]!.baseline;
    };
    assert.throws(() => compare({ ...prior, model: "other-model" }), /Pin a matching model/);
    assert.throws(() => compare({ ...prior, runId: "different" }), /multiple runs/);
    assert.throws(() => compare({ ...prior, commit: "c".repeat(40) }), /multiple commits/);
    assert.include(compare({ ...prior, jobId: "job-2", runId: "other" }), {
      runId: prior.runId,
      commit: prior.commit,
      jobId: prior.jobId,
    });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

it("uses current remote ancestry including tags and leaves staged edits alone", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "eval-source-"));
  const git = (...args: string[]) =>
    NodeChildProcess.execFileSync(
      "git",
      [
        "-C",
        dir,
        "-c",
        "user.email=dev@acme.test",
        "-c",
        "user.name=Acme",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { encoding: "utf8", stdio: "pipe" },
    ).trim();
  try {
    git("init", "-qb", "main");
    git("init", "--bare", "remote.git");
    git("remote", "add", "origin", NodePath.join(dir, "remote.git"));
    const file = NodePath.join(dir, "fixture");
    NodeFS.writeFileSync(file, "pushed");
    git("add", "fixture");
    git("commit", "-qm", "fixture");
    const sha = git("rev-parse", "HEAD");
    git("commit", "-qm", "next", "--allow-empty");
    git("push", "origin", "HEAD:refs/tags/saved");
    git("commit", "-qm", "local", "--allow-empty");
    NodeFS.writeFileSync(file, "staged");
    git("add", "fixture");
    assert.throws(() => checkout(dir, dir, git("rev-parse", "HEAD"), "origin"), /Push/);
    assert.equal(checkout(dir, dir, sha, "origin").ref, "refs/tags/saved");
    NodeFS.writeFileSync(file, "later");
    assert.equal(NodeFS.readFileSync(NodePath.join(dir, "source/fixture"), "utf8"), "pushed");
    assert.equal(git("show", ":fixture"), "staged");
    git("push", "origin", ":refs/tags/saved");
    assert.throws(() => checkout(dir, dir, sha, "origin"), /Push/);
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

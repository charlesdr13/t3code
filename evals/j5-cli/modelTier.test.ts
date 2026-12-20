// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, expect, it, onTestFinished } from "@effect/vitest";

import { loadModelManifest, manifestModelsForHarness, resolveTier } from "./modelTier.ts";

const LIVE = { providers: { codex: { models: [{ slug: "gpt-7-sol", status: "current" }] } } };
const tempCache = () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "model-tier-"));
  onTestFinished(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return NodePath.join(dir, "m.json");
};
const serving = (body: unknown, calls: Array<string> = []): typeof fetch =>
  (async (url: string) => {
    calls.push(url);
    return Response.json(body);
  }) as typeof fetch;

it("resolves the bundled manifest to a Sonnet or Sol floor and a non-empty matrix", () => {
  assert.match(resolveTier("floor", "claude").join(), /^claude-sonnet-[\d-]+$/);
  assert.match(resolveTier("floor", "codex").join(), /^gpt-[\d.]+-sol$/);
  assert.isNotEmpty(resolveTier("matrix", "claude"));
  assert.isNotEmpty(resolveTier("matrix", "codex"));
});

it("picks N and N−1 per Sonnet-level family, leaving out sub-Sonnet and unparsed slugs", () => {
  const manifest = {
    providers: {
      claudeAgent: {
        models: [
          { slug: "claude-sonnet-5-5", status: "legacy" },
          { slug: "claude-sonnet-6", status: "current" },
          { slug: "claude-sonnet-5", status: "legacy" },
          { slug: "claude-haiku-6", status: "current" },
          { slug: "claude-opus-6-1", status: "current" },
          { slug: "claude-opus-6", status: "legacy" },
        ],
      },
      codex: {
        models: [
          { slug: "gpt-6.1-sol", status: "legacy" },
          { slug: "gpt-7-sol", status: "current" },
          { slug: "gpt-6-sol", status: "legacy" },
          { slug: "gpt-7-astra", status: "current" },
          { slug: "gpt-5.6-terra", status: "legacy" },
          { slug: "gpt-5.4-terra", status: "legacy" },
          { slug: "gpt-7-luna", status: "current" },
          { slug: "gpt-7-mini", status: "current" },
          { slug: "gpt-7-spark", status: "current" },
          { slug: "gpt-5.5", status: "legacy" },
          { slug: "gpt-5.3-codex-spark", status: "legacy" },
          { slug: "gpt-daybreak-blue-latest", status: "current" },
        ],
      },
    },
  };
  assert.deepStrictEqual(resolveTier("floor", "claude", manifest), ["claude-sonnet-5-5"]);
  assert.deepStrictEqual(resolveTier("floor", "codex", manifest), ["gpt-6.1-sol"]);
  assert.deepStrictEqual(resolveTier("matrix", "claude", manifest), [
    "claude-sonnet-6",
    "claude-sonnet-5-5",
    "claude-opus-6-1",
    "claude-opus-6",
  ]);
  assert.deepStrictEqual(resolveTier("matrix", "codex", manifest), [
    "gpt-7-sol",
    "gpt-6.1-sol",
    "gpt-7-astra",
    "gpt-5.6-terra",
    "gpt-5.4-terra",
  ]);
});

it("falls back to N for the floor when its family has no earlier generation", () => {
  const manifest = { providers: { codex: { models: [{ slug: "gpt-7-sol", status: "current" }] } } };
  assert.deepStrictEqual(resolveTier("floor", "codex", manifest), ["gpt-7-sol"]);
});

it("fetches the live manifest, caches it, and serves the cache while it is fresh", async () => {
  const cacheFile = tempCache();
  const calls: Array<string> = [];
  const options = { file: undefined, cacheFile, fetch: serving(LIVE, calls) };
  const live = await loadModelManifest(options);
  assert.strictEqual(live.source, "live");
  assert.deepStrictEqual(resolveTier("floor", "codex", live.manifest), ["gpt-7-sol"]);
  assert.deepStrictEqual(JSON.parse(NodeFS.readFileSync(cacheFile, "utf8")), LIVE);
  const cached = await loadModelManifest(options);
  assert.strictEqual(cached.source, "cache");
  assert.deepStrictEqual(cached.manifest, LIVE);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual((await loadModelManifest({ ...options, ttlMs: 0 })).source, "live");
});

it("falls back to the bundled manifest when the fetch fails or returns no manifest", async () => {
  const offline = (async () => {
    throw new TypeError("fetch failed");
  }) as typeof fetch;
  const notFound = (async () => new Response("", { status: 404 })) as typeof fetch;
  for (const fetch of [offline, notFound, serving({ nope: true })]) {
    const cacheFile = tempCache();
    const result = await loadModelManifest({ file: undefined, cacheFile, fetch });
    assert.strictEqual(result.source, "bundled");
    assert.deepStrictEqual(
      resolveTier("floor", "codex", result.manifest),
      resolveTier("floor", "codex"),
    );
    assert.isFalse(NodeFS.existsSync(cacheFile));
  }
});

it("reads a host-resolved manifest file without fetching", async () => {
  const file = tempCache();
  NodeFS.writeFileSync(file, JSON.stringify(LIVE));
  const calls: Array<string> = [];
  const result = await loadModelManifest({ file, fetch: serving({}, calls) });
  assert.deepStrictEqual(result, { manifest: LIVE, source: "file" });
  NodeFS.writeFileSync(file, JSON.stringify({ nope: true }));
  await expect(loadModelManifest({ file, fetch: serving({}, calls) })).rejects.toThrow(
    /not a model manifest/,
  );
  assert.isEmpty(calls);
});

it("lists every model the manifest has for a harness, for explicit model checks", () => {
  assert.deepStrictEqual(manifestModelsForHarness("codex", LIVE), ["gpt-7-sol"]);
  assert.isEmpty(manifestModelsForHarness("claude", LIVE));
  assert.include(manifestModelsForHarness("claude"), resolveTier("floor", "claude")[0]);
});

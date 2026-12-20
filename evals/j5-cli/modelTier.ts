// @effect-diagnostics nodeBuiltinImport:off globalDate:off
/**
 * Picks the models a run uses from upstream's live model manifest (the bundled one when offline),
 * so the eval follows new releases without code changes. Policy: evals run on Sonnet-level models
 * and above, newest (N) and the generation before it (N−1).
 */
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import bundledManifest from "../../apps/server/src/provider/model-manifest.json" with { type: "json" };

export type Harness = "claude" | "codex";
export const TIERS = ["floor", "matrix"] as const;
export type Tier = (typeof TIERS)[number];
export const isTier = (value: string): value is Tier => TIERS.some((tier) => tier === value);

export type Manifest = {
  readonly providers: Readonly<
    Record<string, { readonly models: ReadonlyArray<{ slug: string; status?: string }> }>
  >;
};

const MANIFEST_URL =
  "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json";
const DEFAULT_CACHE_FILE = NodePath.join(
  process.env.XDG_CACHE_HOME ?? NodePath.join(NodeOS.homedir(), ".cache"),
  "j5code/eval-model-manifest.json",
);

const isManifest = (value: unknown): value is Manifest => {
  const providers = (value as { providers?: unknown } | null)?.providers;
  return (
    typeof providers === "object" &&
    providers !== null &&
    Object.values(providers).every((provider) =>
      Array.isArray((provider as { models?: unknown } | null)?.models),
    )
  );
};
const readManifest = (file: string) => {
  const parsed: unknown = JSON.parse(NodeFS.readFileSync(file, "utf8"));
  if (!isManifest(parsed)) throw new Error(`${file} is not a model manifest.`);
  return parsed;
};

/**
 * `file` (default `$EVAL_MODEL_MANIFEST`) reads a manifest the host already resolved, as the
 * container does, since its egress allowlist has no GitHub. Otherwise a cache younger than `ttlMs`
 * wins, then upstream's live manifest (written to the cache), then the bundled one.
 */
export const loadModelManifest = async (
  options: {
    readonly file?: string | undefined;
    readonly cacheFile?: string;
    readonly ttlMs?: number;
    readonly timeoutMs?: number;
    readonly fetch?: typeof fetch;
  } = {},
): Promise<{ manifest: Manifest; source: "file" | "cache" | "live" | "bundled" }> => {
  const file = "file" in options ? options.file : process.env.EVAL_MODEL_MANIFEST;
  if (file) return { manifest: readManifest(file), source: "file" };
  const cacheFile = options.cacheFile ?? DEFAULT_CACHE_FILE;
  try {
    const age = Date.now() - Math.floor(NodeFS.statSync(cacheFile).mtimeMs);
    if (age < (options.ttlMs ?? 60 * 60_000)) {
      return { manifest: readManifest(cacheFile), source: "cache" };
    }
  } catch {
    // No cache, or an unreadable one: fetch.
  }
  try {
    const response = await (options.fetch ?? fetch)(MANIFEST_URL, {
      signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const manifest: unknown = await response.json();
    if (!isManifest(manifest)) throw new Error("Not a model manifest.");
    NodeFS.mkdirSync(NodePath.dirname(cacheFile), { recursive: true });
    NodeFS.writeFileSync(cacheFile, JSON.stringify(manifest));
    return { manifest, source: "live" };
  } catch {
    return { manifest: bundledManifest, source: "bundled" };
  }
};

// Slugs that don't match (gpt-5.5, gpt-5.3-codex-spark, daybreak previews) belong to no family.
const HARNESSES = {
  claude: {
    provider: "claudeAgent",
    slug: /^claude-(?<family>[a-z]+)-(?<version>\d+(?:-\d+)*)$/,
    floor: "sonnet",
  },
  codex: {
    provider: "codex",
    slug: /^gpt-(?<version>\d+(?:\.\d+)*)-(?<family>[a-z]+)$/,
    floor: "sol",
  },
} as const;
const BELOW_SONNET = new Set(["haiku", "luna", "mini", "spark"]);

const compareVersions = (a: ReadonlyArray<number>, b: ReadonlyArray<number>) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

/** Each Sonnet-level family's N (newest current, or newest if none is current) and N−1. */
const families = (harness: Harness, manifest: Manifest) => {
  const { provider, slug } = HARNESSES[harness];
  const parsed = (manifest.providers[provider]?.models ?? []).flatMap((model) => {
    const groups = slug.exec(model.slug)?.groups;
    if (!groups?.family || !groups.version || BELOW_SONNET.has(groups.family)) return [];
    const version = groups.version.split(/[-.]/).map(Number);
    return [
      { slug: model.slug, current: model.status === "current", family: groups.family, version },
    ];
  });
  return [...Map.groupBy(parsed, (model) => model.family)].map(([family, members]) => {
    const newest = members.toSorted((a, b) => compareVersions(b.version, a.version));
    const n = newest.find((model) => model.current) ?? newest[0]!;
    const n1 = newest.find((model) => compareVersions(model.version, n.version) < 0);
    return { family, n: n.slug, n1: n1?.slug };
  });
};

/** `floor`: N−1 (or N) of Sonnet on Claude, Sol on Codex. `matrix`: N and N−1 of every family. */
export const resolveTier = (
  tier: Tier,
  harness: Harness,
  manifest: Manifest = bundledManifest,
): ReadonlyArray<string> => {
  const resolved = families(harness, manifest);
  if (tier === "matrix") return resolved.flatMap(({ n, n1 }) => (n1 ? [n, n1] : [n]));
  const floor = resolved.find(({ family }) => family === HARNESSES[harness].floor);
  if (!floor) throw new Error(`The model manifest has no ${HARNESSES[harness].floor} model.`);
  return [floor.n1 ?? floor.n];
};

/** Every model slug the manifest lists for the harness, to check an explicit `--model`. */
export const manifestModelsForHarness = (
  harness: Harness,
  manifest: Manifest = bundledManifest,
): ReadonlyArray<string> =>
  (manifest.providers[HARNESSES[harness].provider]?.models ?? []).map((model) => model.slug);

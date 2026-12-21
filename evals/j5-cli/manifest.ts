import * as Schema from "effect/Schema";

const matching = (pattern: RegExp) =>
  Schema.String.check(
    Schema.isPattern(pattern, { toJsonSchema: () => [{ pattern: pattern.source }, true] }),
  );
const name = matching(/^\S+$/);
const count = Schema.Int.check(Schema.isGreaterThan(0));
const options = {
  harness: Schema.Literals(["codex", "claude"]),
  catalog: Schema.optionalKey(Schema.Literals(["j5", "upstream"])),
  effort: Schema.optionalKey(Schema.Literals(["low", "medium", "high", "xhigh", "max"])),
  samples: Schema.optionalKey(count),
  maxTurns: Schema.optionalKey(count),
  timeoutMinutes: Schema.optionalKey(count.check(Schema.isLessThanOrEqualTo(1440))),
  baseline: Schema.optionalKey(
    Schema.Union([
      Schema.NonEmptyString,
      Schema.Struct({ path: Schema.NonEmptyString, jobId: name }),
    ]),
  ),
};
const suite = { suite: Schema.Literals(["j5", "core", "all"]) };
const cases = { cases: Schema.NonEmptyArray(name).check(Schema.isUnique()) };
const tier = { tier: Schema.optionalKey(Schema.Literal("floor")) };
const job = Schema.Union([
  Schema.Struct({ ...options, ...suite, ...tier }),
  Schema.Struct({ ...options, ...cases, ...tier }),
  Schema.Struct({ ...options, ...suite, model: name }),
  Schema.Struct({ ...options, ...cases, model: name }),
]);
const manifest = Schema.Struct({
  commit: matching(/^[0-9a-f]{40}$/),
  jobs: Schema.NonEmptyArray(job),
  stopOnRegression: Schema.optionalKey(Schema.Boolean),
});
export type Manifest = typeof manifest.Type;
const strict = { onExcessProperty: "error" } as const;
export const decodeManifest = Schema.decodeUnknownSync(manifest, strict);
export const jsonSchema = () => {
  const { schema, definitions } = Schema.toJsonSchemaDocument(manifest, strict);
  return { $schema: "https://json-schema.org/draft/2020-12/schema", ...schema, $defs: definitions };
};

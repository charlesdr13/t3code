import * as NodeUtil from "node:util";

// Maintain this list by hand for J5-owned descriptions without the j5_ prefix,
// including t3_ tools that keep their upstream input schemas.
const overrides = new Set([
  "delegate_task",
  "orchestrator_capabilities",
  "t3_queue",
  "t3_thread_organize",
  "t3_thread_transfer",
  "t3_attachment_prepare_upload",
]);
export const isJ5 = (name) => name.startsWith("j5_") || overrides.has(name);

const object = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const token = (v) => typeof v === "string" && /^[a-zA-Z0-9_.-]+$/.test(v);
const text = (v) => typeof v === "string" && !!v.trim();
const key = (c) => c.tool + "/" + c.id;

export function validateCases(cases) {
  if (!Array.isArray(cases?.examples) || !Array.isArray(cases.legacy))
    throw Error("Expected examples and legacy lists in cases.json.");
  const legacy = new Set(cases.legacy);
  if (legacy.size !== cases.legacy.length || !cases.legacy.every((v) => token(v) && isJ5(v)))
    throw Error("Invalid or duplicate legacy tool in cases.json.");
  const examples = new Map();
  for (const c of cases.examples) {
    if (!token(c?.tool) || !isJ5(c.tool) || !token(c.id))
      throw Error("Each example needs a J5 tool and a stable id.");
    if (legacy.has(c.tool))
      throw Error(`Remove ${c.tool} from legacy when adding its first example.`);
    if (examples.has(key(c))) throw Error(`Duplicate example ${key(c)}.`);
    if (
      !object(c.input) ||
      !text(c.label) ||
      !token(c.expect) ||
      ![undefined, "empty", "denied"].includes(c.fixture)
    )
      throw Error(`Invalid input, label, expected outcome or fixture for ${key(c)}.`);
    examples.set(key(c), c);
  }
  return examples;
}

function outcome(record) {
  const { result, error } = record;
  if (!object(result) || Object.keys(result).length === 0 || typeof error !== "boolean")
    return "invalid result";
  if (error) return token(result.code) && text(result.message) ? result.code : "invalid refusal";
  if (Object.keys(result).length === 1 && Object.hasOwn(result, "ok")) return "placeholder";
  return "success";
}

export function checkCoverage(base, head, { registry, recordings }) {
  const before = validateCases(base);
  const expected = validateCases(head);
  if (
    !Array.isArray(registry) ||
    !registry.every(token) ||
    new Set(registry).size !== registry.length
  )
    throw Error("Invalid or duplicate tool in the registered catalog.");
  const tools = new Set(registry.filter(isJ5));
  if (!tools.size || !Array.isArray(recordings))
    throw Error("Missing J5 registry or recording list.");

  const problems = [];
  const seen = new Map();
  for (const r of recordings) {
    if (!token(r?.tool) || !token(r.id) || !expected.has(key(r)))
      throw Error("Unexpected recording. Check the scenario IDs in record.mjs.");
    if (seen.has(key(r))) throw Error(`Duplicate recording for ${key(r)}.`);
    seen.set(key(r), r);
  }
  const covered = new Set();
  for (const [name, c] of expected) {
    const r = seen.get(name);
    if (!tools.has(c.tool))
      problems.push(`${name} targets an unregistered tool. Remove the stale example.`);
    else if (!r) problems.push(`${name} returned no recording. Check the fixture in record.mjs.`);
    else if (!NodeUtil.isDeepStrictEqual(r.input, c.input))
      problems.push(`${name} ran with different arguments.`);
    else if (outcome(r) !== c.expect || r.error !== (c.expect !== "success"))
      problems.push(
        `${name} expected ${c.expect} and got ${outcome(r)}. Check the fixture and handler.`,
      );
    else covered.add(c.tool);
  }

  // Removing a tool retires its examples. A rename or the loss of one refusal
  // on a surviving tool must still be visible, even when its happy path passes.
  for (const [name, c] of before) {
    if (!tools.has(c.tool)) continue;
    const current = expected.get(name);
    if (!current) problems.push(`Restore the missing ${name} example in cases.json.`);
    else if ((current.expect === "success") !== (c.expect === "success"))
      problems.push(
        `${name} switched between success and refusal. Keep the original case and add the new one separately.`,
      );
  }
  const legacy = [];
  for (const name of head.legacy) {
    if (!base.legacy.includes(name))
      problems.push(`${name} cannot be added to legacy. Record an example.`);
    else if (!tools.has(name)) problems.push(`Remove unregistered ${name} from legacy.`);
    else legacy.push(name);
  }
  const declared = new Set(head.examples.map((c) => c.tool));
  for (const name of tools) {
    if (!declared.has(name) && !head.legacy.includes(name))
      problems.push(
        `${name} has no example. Add a seeded call in cases.json and its fixture in record.mjs.`,
      );
  }
  return { problems, legacy, tools: tools.size, covered: covered.size, examples: seen.size };
}

import { assert, it } from "@effect/vitest";

import { J5_ORCHESTRATION_INSTRUCTIONS } from "./orchestrationInstructions.ts";

it("leaves a run's operating rules to its tool results", () => {
  for (const obsolete of [
    "A playbook merely named in passing",
    "Playbooks in a Crew:",
    "the new member takes over the seat's unfinished playbook steps",
    "j5_stop_agent",
    "Owning a playbook run",
    "Working with saved playbooks",
    "expectedStepId",
    "client_request_id",
    "requiredPersonas",
    "overrideFolder",
  ]) {
    assert.notInclude(J5_ORCHESTRATION_INSTRUCTIONS, obsolete);
  }
});

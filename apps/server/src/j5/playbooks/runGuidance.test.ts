import type { PlaybookStepResponse } from "@t3tools/contracts/j5";
import { ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { runGuidance } from "./runGuidance.ts";

const owner = ThreadId.make("owner-thread");
const base: PlaybookStepResponse = {
  runId: "run-1",
  ownerThreadId: owner,
  definitionPath: "playbooks/release.yaml",
  currentStepId: "draft",
  status: "active",
  createdAt: "2026-12-20T12:00:00.000Z",
  updatedAt: "2026-12-20T12:00:00.000Z",
  title: "Release",
  description: "Ship a release.",
  steps: [
    { id: "draft", title: "Draft" },
    { id: "ship", title: "Ship" },
  ],
  position: 1,
  total: 2,
  currentStep: { id: "draft", title: "Draft", prompt: "Draft it.", approval: "required" },
  replayed: false,
};
const checkpoint = (status: "pending" | "approved" | "declined", reason: string | null = null) => ({
  requestId: "checkpoint-1",
  runId: "run-1",
  ownerThreadId: owner,
  stepId: "draft",
  stepTitle: "Draft",
  summary: "Drafted.",
  status,
  createdAt: "2026-12-20T12:00:00.000Z",
  answeredAt: status === "pending" ? null : "2026-12-20T12:05:00.000Z",
  reason,
});
const delivered = {
  state: "delivered" as const,
  seat: null,
  threadId: "holder",
  participantId: "agent:holder",
};

describe("runGuidance", () => {
  it.each<[string, Partial<PlaybookStepResponse>, boolean, string, string]>([
    [
      "unanswered required step",
      {},
      true,
      "pass a summary of the finished work",
      "checkpoint is approved",
    ],
    [
      "approved checkpoint",
      { checkpoint: checkpoint("approved") },
      true,
      "checkpoint is approved",
      "wait for the person",
    ],
    [
      "declined checkpoint",
      { checkpoint: checkpoint("declined", "Add the changelog.") },
      true,
      "declined. Reason: Add the changelog. Address the reason",
      "is approved",
    ],
    [
      "pending checkpoint",
      { checkpoint: checkpoint("pending") },
      true,
      "Stop and wait",
      "is approved",
    ],
    ["delivered step", { delivery: delivered }, true, "Wait for its report", "archived"],
    [
      "delivered step whose holder was later replaced",
      { delivery: { ...delivered, reason: "The holder was replaced." } },
      true,
      "j5_playbook_run assign",
      "Wait for its report",
    ],
    [
      "archived holder",
      { delivery: { ...delivered, holderArchived: true } },
      true,
      "take the step back or reassign it with assign",
      "Wait for its report",
    ],
    [
      "completed by a mutation",
      { status: "completed" as const },
      false,
      "The run is complete",
      "You own",
    ],
    [
      "cancelled by a mutation",
      { status: "cancelled" as const },
      false,
      "Stop other workers",
      "You own",
    ],
  ])("%s", (_name, patch, withRules, includes, excludes) => {
    const next = runGuidance({ ...base, ...patch }, withRules);
    assert.include(next, includes);
    assert.notInclude(next, excludes);
  });

  it("gives a finished run read back no terminal hints", () => {
    assert.isUndefined(runGuidance({ ...base, status: "completed" }, true));
    assert.isUndefined(runGuidance({ ...base, status: "cancelled" }, true));
  });
});

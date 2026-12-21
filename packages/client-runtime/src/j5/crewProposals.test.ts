import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { CrewProposal, CrewProposalSeat } from "@t3tools/contracts/j5";
import { describe, expect, it } from "vite-plus/test";

import {
  crewPreviewIsComplete,
  crewPreviewRuntimeForSeats,
  crewProposalReview,
  crewSeatStopsForApprovals,
  describeCrewSeatWorkspace,
  heldCrewApprovalSends,
  rememberPreviewedSeats,
  removeSeat,
  rosterGatesForThread,
} from "./crewProposals.ts";

const proposal = (overrides: Partial<CrewProposal>): CrewProposal => ({
  id: "proposal:1",
  projectId: "project:1",
  captainParticipantId: "agent:j5:a2a:thread:captain",
  captainThreadId: "thread:captain",
  crewInstanceId: null,
  kind: "roster",
  status: "open",
  displayName: "Review",
  brief: "Review the branch",
  requestedSeats: [{ seat: "critic", agentId: "critic", reason: "Reviews" }],
  approvedSeats: null,
  createdAt: "2026-09-10T00:00:00.000Z",
  resolvedAt: null,
  ...overrides,
});

describe("crew gate routing", () => {
  const proposals = [
    proposal({ id: "roster-here" }),
    proposal({ id: "roster-elsewhere", captainThreadId: "thread:other" }),
    proposal({ id: "addition", kind: "addition", crewInstanceId: "crew:1" }),
    proposal({ id: "resolved", status: "approved", resolvedAt: "2026-09-10T00:01:00.000Z" }),
  ];

  it("shows this thread's open roster and legacy addition gates inline", () => {
    expect(rosterGatesForThread(proposals, "thread:captain").map((p) => p.id)).toEqual([
      "roster-here",
      "addition",
    ]);
    expect(rosterGatesForThread(proposals, null)).toEqual([]);
    expect(rosterGatesForThread(proposals, "thread:none")).toEqual([]);
  });

  it("does not show automatic approvals as human gates", () => {
    expect(
      rosterGatesForThread([proposal({ approvalMode: "automatic" })], "thread:captain"),
    ).toEqual([]);
  });
});

describe("crewProposalReview", () => {
  const open = proposal({});

  it("keeps the proposal this page is answering while the list drops it", () => {
    // The server publishes the decision before the answer returns, so the list can drop the
    // proposal first; the page must not flash "Already answered" at the person who answered.
    expect(crewProposalReview([], open.id, open)).toEqual({ kind: "open", proposal: open });
    expect(crewProposalReview(null, open.id, open)).toEqual({ kind: "open", proposal: open });
  });

  it("shows the list's state when this page isn't answering", () => {
    expect(crewProposalReview(null, open.id, null)).toEqual({ kind: "loading" });
    expect(crewProposalReview([open], open.id, null)).toEqual({ kind: "open", proposal: open });
    // Answered elsewhere, or this page's own answer failed and let go.
    expect(crewProposalReview([], open.id, null)).toEqual({
      kind: "answered",
      detail: "This Crew proposal is no longer open.",
    });
    expect(crewProposalReview([proposal({ status: "declined" })], open.id, null)).toEqual({
      kind: "answered",
      detail: "This Crew proposal was declined.",
    });
  });
});

it("removes only the selected seat from the roster", () => {
  const seats = proposal({}).requestedSeats;
  expect(removeSeat(seats, "critic")).toEqual([]);
  expect(removeSeat(seats, "other")).toEqual(seats);
});

describe("crewSeatStopsForApprovals", () => {
  const custom = { agentId: null } as const;
  const persona = { agentId: "critic" } as const;
  it("flags custom seats and overridden personas whose access is short of Full access", () => {
    for (const runtimeMode of ["approval-required", "auto-accept-edits", "auto"] as const) {
      expect(crewSeatStopsForApprovals(custom, { runtimeMode })).toBe(true);
      expect(crewSeatStopsForApprovals({ ...persona, runtimeMode }, { runtimeMode })).toBe(true);
      expect(crewSeatStopsForApprovals(custom, { runtimeMode, asksForApprovals: true })).toBe(true);
    }
    expect(crewSeatStopsForApprovals(custom, { runtimeMode: "full-access" })).toBe(false);
    expect(
      crewSeatStopsForApprovals(
        { ...persona, runtimeMode: "full-access" },
        { runtimeMode: "full-access" },
      ),
    ).toBe(false);
  });

  it("leaves persona defaults and unresolved runtimes quiet", () => {
    // A read-only persona resolves to approval-required with approvals disabled: it never asks.
    expect(crewSeatStopsForApprovals(persona, { runtimeMode: "approval-required" })).toBe(false);
    expect(crewSeatStopsForApprovals(custom, undefined)).toBe(false);
    // Cursor's adapter has no approvals: its own classifier reviews each tool call instead.
    expect(
      crewSeatStopsForApprovals(custom, {
        runtimeMode: "approval-required",
        asksForApprovals: false,
      }),
    ).toBe(false);
  });
});

describe("crew seat workspace line", () => {
  it("describes each choice on the seat row", () => {
    expect(
      describeCrewSeatWorkspace({
        type: "worktree",
        baseRef: "main",
        baseCommit: "3f9c2ab1".repeat(5),
      }),
    ).toBe("New worktree from main @ 3f9c2ab1");
    expect(describeCrewSeatWorkspace({ type: "shared" })).toBe("Captain's checkout");
    expect(describeCrewSeatWorkspace({ type: "worktree", baseRef: "release" })).toBe(
      "New worktree from release",
    );
    expect(
      describeCrewSeatWorkspace({
        type: "existing_worktree",
        worktreePath: "/repo-worktrees/builder",
        branch: "fix/login",
      }),
    ).toBe("Existing worktree on fix/login");
  });
});

describe("crew preview binding", () => {
  const critic: CrewProposalSeat = { seat: "critic", agentId: "critic", reason: "Reviews" };
  const builder: CrewProposalSeat = { seat: "builder", agentId: null, reason: "Builds" };
  const runtime = (seat: string, access = "Full access") =>
    ({ seat, model: "Haiku 5.5", reasoning: "low", access }) as never;
  const preview = (seats: ReadonlyArray<string>, approvalToken = "token") => ({
    proposalId: "proposal:1",
    approvalToken,
    seats: seats.map((seat) => runtime(seat)),
  });

  it("counts only a preview of exactly the seats on screen", () => {
    expect(
      crewPreviewIsComplete(preview(["critic", "builder"]), "proposal:1", [critic, builder]),
    ).toBe(true);
    const host = {
      environmentId: EnvironmentId.make("env:build"),
      projectId: ProjectId.make("project:app"),
    };
    const remote = { ...critic, host };
    expect(crewPreviewIsComplete(preview(["critic"]), "proposal:1", [remote])).toBe(false);
    const resolved = {
      ...preview(["critic"]),
      seats: [
        {
          seat: "critic",
          workspace: { type: "worktree", baseRef: "main" },
          host: { ...host, machine: "Builder", project: "App" },
        } as never,
      ],
    };
    expect(crewPreviewIsComplete(resolved, "proposal:1", [remote])).toBe(true);
    expect(
      crewPreviewIsComplete(resolved, "proposal:1", [
        { ...remote, host: { ...host, projectId: ProjectId.make("project:other") } },
      ]),
    ).toBe(false);
    // After the person removes builder, the earlier two-seat preview must not approve one seat.
    expect(crewPreviewIsComplete(preview(["critic", "builder"]), "proposal:1", [critic])).toBe(
      false,
    );
    expect(crewPreviewIsComplete(preview(["critic"]), "proposal:1", [critic, builder])).toBe(false);
    expect(
      crewPreviewIsComplete(preview(["critic", "critic"]), "proposal:1", [critic, builder]),
    ).toBe(false);
    expect(crewPreviewIsComplete(preview(["critic"], ""), "proposal:1", [critic])).toBe(false);
    expect(crewPreviewIsComplete(preview(["critic"]), "proposal:2", [critic])).toBe(false);
  });

  it("keeps an old runtime row only for a seat whose settings are unchanged", () => {
    const rows = [runtime("critic"), runtime("builder")];
    const changed = { ...builder, runtimeMode: "approval-required" as const };
    expect(
      crewPreviewRuntimeForSeats(rows, [critic, builder], [critic, changed]).map((row) => row.seat),
    ).toEqual(["critic"]);
    expect(
      crewPreviewRuntimeForSeats(rows, [critic, builder], [critic]).map((row) => row.seat),
    ).toEqual(["critic"]);
  });

  it("remembers a removed seat's runtime, so restoring it shows the runtime again", () => {
    const both = rememberPreviewedSeats(
      [],
      [critic, builder],
      preview(["critic", "builder"]).seats,
    );
    const afterRemove = rememberPreviewedSeats(both, [critic], [runtime("critic", "Supervised")]);
    const restored = crewPreviewRuntimeForSeats(
      afterRemove.map((row) => row.runtime),
      afterRemove.map((row) => row.seat),
      [critic, builder],
    );
    expect(restored.map((row) => [row.seat, row.access])).toEqual([
      ["builder", "Full access"],
      ["critic", "Supervised"],
    ]);
  });

  it("sends a held Approve only with a preview of the seats shown, resolved as shown", () => {
    const held = {
      proposalId: "proposal:1",
      seats: [critic, builder],
      runtime: [runtime("critic"), runtime("builder")],
    };
    // The token arrives after the tap, for the same seats resolved the same way.
    expect(heldCrewApprovalSends(held, preview(["critic", "builder"], "fresh"))).toBe(true);
    // The server now resolves a seat differently: show it, and let the person approve again.
    expect(
      heldCrewApprovalSends(held, {
        ...preview([]),
        seats: [runtime("critic"), runtime("builder", "Supervised")],
      }),
    ).toBe(false);
    // Tapped before any runtime was on screen.
    expect(heldCrewApprovalSends({ ...held, runtime: [] }, preview(["critic", "builder"]))).toBe(
      false,
    );
    // A Remove or Restore between the tap and the token: the preview is of other seats.
    expect(heldCrewApprovalSends(held, preview(["critic"]))).toBe(false);
    expect(
      heldCrewApprovalSends(
        { ...held, seats: [critic], runtime: [runtime("critic")] },
        preview(["critic", "builder"]),
      ),
    ).toBe(false);
    // The preview failed, or answered for another proposal.
    expect(heldCrewApprovalSends(held, null)).toBe(false);
    expect(
      heldCrewApprovalSends(held, { ...preview(["critic", "builder"]), proposalId: "proposal:2" }),
    ).toBe(false);
  });
});

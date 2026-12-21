import type {
  CrewProposalPreviewResponse,
  CrewProposalSeat,
  CrewProposalSeatRuntime,
  CrewSeatWorkspace,
} from "@t3tools/contracts/j5";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

interface GateLike {
  readonly status: "open" | "approved" | "declined";
  readonly kind: "roster" | "addition";
  readonly captainThreadId: string;
  readonly approvalMode?: "human" | "automatic";
}

/** Initial rosters and legacy addition requests are answered in their Captain's thread. */
export const rosterGatesForThread = <T extends GateLike>(
  proposals: ReadonlyArray<T>,
  threadId: string | null | undefined,
): ReadonlyArray<T> =>
  threadId == null
    ? []
    : proposals.filter(
        (proposal) =>
          proposal.status === "open" &&
          proposal.approvalMode !== "automatic" &&
          proposal.captainThreadId === threadId,
      );

/** A roster with one seat taken out, as the person removes it on the card. */
export const removeSeat = (seats: ReadonlyArray<CrewProposalSeat>, seatName: string) =>
  seats.filter((seat) => seat.seat !== seatName);

/**
 * Whether a seat will pause for the person's approval in its own thread: any resolved access short
 * of Full access, on a provider that can ask. A saved persona on its own default policy is the
 * exception; its sandbox refuses what it may not do instead of asking. A seat whose runtime has not
 * resolved yet is not counted.
 */
export const crewSeatStopsForApprovals = (
  seat: Pick<CrewProposalSeat, "agentId" | "runtimeMode">,
  runtime: Pick<CrewProposalSeatRuntime, "runtimeMode" | "asksForApprovals"> | undefined,
): boolean =>
  runtime !== undefined &&
  runtime.runtimeMode !== "full-access" &&
  runtime.asksForApprovals !== false &&
  (seat.agentId === null || seat.runtimeMode !== undefined);

export const describeCrewSeatWorkspace = (
  workspace: CrewSeatWorkspace,
  resolve: MFunctionType = mFallback,
): string =>
  workspace.type === "shared"
    ? resolve(msg("Captain's checkout"))
    : workspace.type === "worktree"
      ? workspace.baseCommit === undefined
        ? resolve(msg("New worktree from {ref}", { ref: workspace.baseRef }))
        : resolve(
            msg("New worktree from {ref} @ {commit}", {
              ref: workspace.baseRef,
              commit: workspace.baseCommit.slice(0, 8),
            }),
          )
      : resolve(
          msg("Existing worktree on {branch}", {
            branch: workspace.branch ?? workspace.worktreePath,
          }),
        );

/**
 * Whether a runtime preview answers for exactly these seats. An approval token authorizes only the
 * roster and settings that were shown, so a partial or mismatched preview must never enable it.
 */
export const crewPreviewIsComplete = (
  data: Pick<CrewProposalPreviewResponse, "proposalId" | "approvalToken" | "seats">,
  proposalId: string,
  seats: ReadonlyArray<Pick<CrewProposalSeat, "seat" | "host">>,
): boolean =>
  data.proposalId === proposalId &&
  data.approvalToken.length > 0 &&
  data.seats.length === seats.length &&
  seats.every(
    (seat) =>
      data.seats.filter(
        (row) =>
          row.seat === seat.seat &&
          row.host?.environmentId === seat.host?.environmentId &&
          row.host?.projectId === seat.host?.projectId &&
          (!seat.host || (row.workspace !== undefined && row.workspace.type !== "shared")),
      ).length === 1,
  );

const seatSettings = (seat: CrewProposalSeat) =>
  JSON.stringify([seat.agentId, seat.modelSelection, seat.runtimeMode, seat.host, seat.workspace]);

/**
 * The previewed runtime rows still true for the seats on screen: a seat whose settings changed
 * since that preview shows nothing rather than an old runtime. These rows explain; only a complete
 * preview of the current seats carries approval authority.
 */
export const crewPreviewRuntimeForSeats = (
  previewRows: ReadonlyArray<CrewProposalSeatRuntime>,
  previewedSeats: ReadonlyArray<CrewProposalSeat>,
  seats: ReadonlyArray<CrewProposalSeat>,
): ReadonlyArray<CrewProposalSeatRuntime> =>
  previewRows.filter((runtime) => {
    const current = seats.find((seat) => seat.seat === runtime.seat);
    const previous = previewedSeats.find((seat) => seat.seat === runtime.seat);
    return (
      current !== undefined &&
      previous !== undefined &&
      seatSettings(current) === seatSettings(previous)
    );
  });

/**
 * Every seat's latest previewed runtime, so a seat removed and then restored shows its runtime
 * again. Read it back through `crewPreviewRuntimeForSeats`, which drops a seat whose settings
 * changed since.
 */
export const rememberPreviewedSeats = (
  remembered: ReadonlyArray<{
    readonly seat: CrewProposalSeat;
    readonly runtime: CrewProposalSeatRuntime;
  }>,
  previewedSeats: ReadonlyArray<CrewProposalSeat>,
  previewRows: ReadonlyArray<CrewProposalSeatRuntime>,
) => [
  ...remembered.filter((row) => !previewRows.some((runtime) => runtime.seat === row.seat.seat)),
  ...previewRows.flatMap((runtime) => {
    const seat = previewedSeats.find((candidate) => candidate.seat === runtime.seat);
    return seat === undefined ? [] : [{ seat, runtime }];
  }),
];

/**
 * Whether an Approve tapped before its token arrived may send with this preview: only one of the
 * seats the person was shown, resolving each exactly as it was shown. Otherwise the review shows
 * the new runtime and the person approves again.
 */
export const heldCrewApprovalSends = (
  held: {
    readonly proposalId: string;
    readonly seats: ReadonlyArray<CrewProposalSeat>;
    readonly runtime: ReadonlyArray<CrewProposalSeatRuntime>;
  },
  preview: Pick<CrewProposalPreviewResponse, "proposalId" | "approvalToken" | "seats"> | null,
): boolean =>
  preview !== null &&
  crewPreviewIsComplete(preview, held.proposalId, held.seats) &&
  held.seats.every((seat) => {
    const shown = held.runtime.find((row) => row.seat === seat.seat);
    const fresh = preview.seats.find((row) => row.seat === seat.seat);
    return shown !== undefined && JSON.stringify(shown) === JSON.stringify(fresh);
  });

export type CrewProposalReview<T> =
  | { readonly kind: "loading" }
  | { readonly kind: "open"; readonly proposal: T }
  | { readonly kind: "answered"; readonly detail: string };

/**
 * What the review page shows. A proposal this page is answering stays on screen until it pops,
 * however the list changes meanwhile; the list's own state shows otherwise.
 */
export const crewProposalReview = <T extends { readonly id: string; readonly status: string }>(
  listed: ReadonlyArray<T> | null,
  proposalId: string,
  answering: T | null,
  resolve: MFunctionType = mFallback,
): CrewProposalReview<T> => {
  if (answering !== null) return { kind: "open", proposal: answering };
  if (listed === null) return { kind: "loading" };
  const proposal = listed.find((candidate) => candidate.id === proposalId);
  if (proposal?.status === "open") return { kind: "open", proposal };
  return {
    kind: "answered",
    detail:
      proposal === undefined
        ? resolve(msg("This Crew proposal is no longer open."))
        : proposal.status === "approved"
          ? resolve(msg("This Crew proposal was approved."))
          : proposal.status === "declined"
            ? resolve(msg("This Crew proposal was declined."))
            : resolve(msg("This Crew proposal was {status}.", { status: proposal.status })),
  };
};

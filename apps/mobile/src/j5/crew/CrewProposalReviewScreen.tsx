import { useAtomValue } from "@effect/atom-react";
import {
  crewProposalReview,
  crewSeatStopsForApprovals,
  describeCrewSeatWorkspace,
  heldCrewApprovalSends,
  removeSeat,
} from "@t3tools/client-runtime/j5/crewProposals";
import { askWaitsForServerLine } from "@t3tools/client-runtime/j5/inbox";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type {
  CrewProposal,
  CrewProposalPreviewResponse,
  CrewProposalSeat,
  CrewProposalSeatRuntime,
} from "@t3tools/contracts/j5";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { AppBar } from "../../components/ui/AppBar";
import { useEnvironmentQuery } from "../../state/query";
import { useCanOperateThread } from "../sharing/guestAccess";
import { j5Environment } from "../state";
import { resolveCrewProposal } from "./crewProposalsClient";
import { seatAccessLabel } from "./seatAccess";
import { useServerConnection } from "./serverConnection";
import { useCrewProposalPreview } from "./useCrewProposalPreview";
import { failureText, refusalWords } from "@t3tools/client-runtime/j5/sharing";
import { m } from "../../i18n/messages";
import { serverLabel } from "../serverLabel";

type Params = StaticScreenProps<{
  readonly environmentId: string;
  readonly threadId: string;
  readonly proposalId: string;
}>;

const seatTitle = (seat: string) => seat[0]!.toUpperCase() + seat.slice(1);

/** A text action in line with the copy it belongs to; unavailable reads muted, not as a pill. */
function TextAction(props: {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: Boolean(props.disabled) }}
      disabled={props.disabled}
      hitSlop={6}
      onPress={props.onPress}
      className="min-h-9 justify-center self-start active:opacity-70"
    >
      <Text
        className={cn(
          "text-sm font-t3-medium",
          props.disabled ? "text-foreground-muted" : "text-primary-text",
        )}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function SeatRow(props: {
  readonly seat: CrewProposalSeat;
  readonly runtime: CrewProposalSeatRuntime | undefined;
  readonly runtimeLoading: boolean;
  readonly removable: boolean;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const { seat, runtime } = props;
  return (
    <View className="gap-1 border-b border-separator py-3">
      {/* Remove shares the name's line, centred on it. */}
      <View className="flex-row items-center gap-3">
        <Text className="min-w-0 flex-1 text-base font-t3-medium text-foreground">
          {seatTitle(seat.seat)}
        </Text>
        <TextAction
          label={gt("Remove", { $context: "verb, removes a seat from the Crew proposal" })}
          accessibilityLabel={gt("Remove seat {seat}", { seat: seat.seat })}
          disabled={!props.removable}
          onPress={props.onRemove}
        />
      </View>
      {/* The settings the approval binds: the server's resolved runtime for this exact seat. */}
      <Text className="text-sm text-foreground">
        {runtime
          ? [
              runtime.model.replace(/^Claude\s+/u, ""),
              runtime.reasoning,
              seatAccessLabel(runtime, resolve),
            ].join(" · ")
          : props.runtimeLoading
            ? gt("Resolving runtime…", { $context: "loading a Crew seat's model and settings" })
            : gt("Runtime unavailable", { $context: "a Crew seat's model and settings" })}
      </Text>
      <Text className="text-sm text-foreground-muted">{seat.reason}</Text>
      {seat.host ? (
        <Text className="text-sm text-foreground-muted">
          {runtime?.host
            ? [
                runtime.host.machine,
                runtime.host.project,
                ...new Set([runtime.provider, runtime.harness]),
              ].join(" · ")
            : [seat.host.environmentId, seat.host.projectId].join(" · ")}
        </Text>
      ) : null}
      {runtime?.workspace && runtime.workspace.type !== "shared" ? (
        <Text className="text-sm text-foreground-muted">
          {describeCrewSeatWorkspace(runtime.workspace, resolve)}
        </Text>
      ) : null}
      {crewSeatStopsForApprovals(seat, runtime) ? (
        <Text className="text-sm text-warning-foreground">
          <T context="a Crew seat whose agent stops to ask the person for approvals">
            Asks for approvals
          </T>
        </Text>
      ) : null}
    </View>
  );
}

function Review(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly proposal: CrewProposal;
  readonly canResolve: boolean;
  /** The Inbox's notice while the server is away; the review stays readable but takes no action. */
  readonly waitsForServer: string | null;
  /** Holds this proposal on screen while this page answers it, and lets go if the answer fails. */
  readonly onAnswering: (held: boolean) => void;
  readonly onResolved: () => void;
}) {
  const gt = useGT();
  const { proposal, environmentId } = props;
  const insets = useSafeAreaInsets();
  const [removed, setRemoved] = useState<ReadonlyArray<string>>([]);
  const [fullBrief, setFullBrief] = useState(false);
  const [busy, setBusy] = useState(false);
  const [waitingForPreview, setWaitingForPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seats = removed.reduce(removeSeat, proposal.requestedSeats);
  const preview = useCrewProposalPreview(environmentId, proposal.id, seats, !busy);
  const answering = busy || waitingForPreview;
  // Nothing to approve until a runtime is shown; after that, a re-preview after Remove or
  // Restore keeps Approve as it is, and only a failed preview stops it.
  const canApprove = props.canResolve && !answering && preview.settled && preview.error === null;

  const resolve = async (request: Parameters<typeof resolveCrewProposal>[1]) => {
    setBusy(true);
    props.onAnswering(true);
    setError(null);
    try {
      await resolveCrewProposal(environmentId, request);
      props.onResolved();
    } catch (cause) {
      setError(
        failureText(cause, serverLabel(environmentId), gt("Couldn't answer the Crew proposal."), m),
      );
      // A token is spent by the attempt; the next approval asks for a fresh preview.
      preview.refresh();
      setBusy(false);
      props.onAnswering(false);
    }
  };
  const approve = (approval: CrewProposalPreviewResponse) =>
    resolve({
      proposalId: proposal.id,
      decision: "approve",
      seats,
      approvalToken: approval.approvalToken,
    });

  // Tapped mid-preview: wait for its token, and use it only if it previews what the person saw.
  const approveWhenPreviewed = async () => {
    const held = { proposalId: proposal.id, seats, runtime: preview.runtime };
    setWaitingForPreview(true);
    const fresh = await preview.next();
    setWaitingForPreview(false);
    // A failed preview shows its own error; one that changed a seat says so.
    if (fresh === null) return;
    if (heldCrewApprovalSends(held, fresh)) await approve(fresh);
    else setError(gt("The runtime changed while it loaded. Check the seats and approve again."));
  };

  return (
    <View className="flex-1 bg-sheet">
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1 bg-sheet"
        contentContainerClassName="gap-3 px-4 py-4"
      >
        <Text className="text-xl font-t3-bold text-foreground">{proposal.displayName}</Text>
        <Text className="text-sm text-foreground-muted" numberOfLines={fullBrief ? undefined : 2}>
          {proposal.brief}
        </Text>
        <TextAction
          label={
            fullBrief
              ? gt("View less", { $context: "collapses the Crew brief" })
              : gt("View more", { $context: "expands the Crew brief" })
          }
          onPress={() => setFullBrief((full) => !full)}
        />
        <View className="border-t border-separator">
          {/* Seats wait for their runtime, so each appears in its final shape (rubric §3.6). */}
          {preview.settled ? (
            seats.map((seat) => (
              <SeatRow
                key={seat.seat}
                seat={seat}
                runtime={preview.runtime.find((row) => row.seat === seat.seat)}
                runtimeLoading={preview.loading}
                removable={props.canResolve && !answering && seats.length > 1}
                onRemove={() => setRemoved([...removed, seat.seat])}
              />
            ))
          ) : (
            <Text className="py-3 text-sm text-foreground-muted">
              <T context="loading the Crew seats' models and settings">Resolving runtime…</T>
            </Text>
          )}
        </View>
        {removed.length > 0 ? (
          <TextAction
            label={gt("Restore removed seats")}
            disabled={answering}
            onPress={() => setRemoved([])}
          />
        ) : null}
        {preview.error ? (
          <View className="gap-2">
            <Text className="text-sm text-danger-foreground">{preview.error}</Text>
            <Button
              label={gt("Refresh runtime", {
                $context: "verb, reloads the Crew seats' models and settings",
              })}
              disabled={busy}
              onPress={preview.refresh}
            />
          </View>
        ) : null}
        {error ? <Text className="text-sm text-danger-foreground">{error}</Text> : null}
        <Text className="text-sm text-foreground-muted">
          {props.waitsForServer ??
            (props.canResolve
              ? gt(
                  "To change a seat, ask the Captain in chat, or edit the proposal on web or desktop.",
                )
              : gt(
                  "Only someone who can write to the Captain's thread can approve or decline this Crew.",
                ))}
        </Text>
      </ScreenScrollView>
      <View
        className="flex-row gap-3 border-t border-separator bg-sheet px-4 pt-3"
        style={{ paddingBottom: Math.max(insets.bottom, 12) }}
      >
        <View className="flex-1">
          <Button
            label={gt("Decline", { $context: "verb, refuses the Crew proposal" })}
            fullWidth
            disabled={!props.canResolve || answering}
            onPress={() => void resolve({ proposalId: proposal.id, decision: "decline" })}
          />
        </View>
        <View className="flex-1">
          <Button
            label={
              proposal.kind === "roster"
                ? gt("Approve Crew", { $context: "verb, approves the proposed Crew" })
                : gt("Approve member", { $context: "verb, approves one proposed Crew member" })
            }
            tone="primary"
            fullWidth
            loading={answering}
            disabled={!canApprove}
            onPress={() =>
              void (preview.data === null ? approveWhenPreviewed() : approve(preview.data))
            }
          />
        </View>
      </View>
    </View>
  );
}

/** A Captain's Crew proposal: approve, decline, or remove seats first. */
export function CrewProposalReviewScreen(props: Params) {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const environmentId = props.route.params.environmentId as EnvironmentId;
  const threadId = props.route.params.threadId as ThreadId;
  const query = useEnvironmentQuery(j5Environment.crewProposals({ environmentId, input: {} }));
  const permitted = useAtomValue(j5Environment.resolveCrewProposal.permissionAtom(environmentId));
  const writesToCaptain = useCanOperateThread(environmentId, threadId);
  const server = useServerConnection(environmentId);
  // Held from this page's own answer to the pop: the list may drop it before the answer returns.
  const [answering, setAnswering] = useState<CrewProposal | null>(null);
  const review = crewProposalReview(query.data, props.route.params.proposalId, answering, resolve);
  // Android draws every page's bar in the screen; upstream's route presets hide the native one.
  const title = gt("Crew proposal", { $context: "screen title" });
  const header =
    Platform.OS === "android" ? (
      <AppBar title={title} onBack={() => navigation.goBack()} />
    ) : (
      <NativeStackScreenOptions options={{ title }} />
    );
  if (review.kind !== "open") {
    return (
      <View className="flex-1 bg-sheet">
        {header}
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          className="flex-1 bg-sheet"
          contentContainerClassName="p-4"
        >
          {query.error !== null ? (
            <View className="gap-3">
              <EmptyState
                title={gt("Couldn't load the Crew proposal")}
                detail={
                  refusalWords(query.failure, serverLabel(environmentId), resolve) ?? query.error
                }
              />
              <Button label={gt("Retry")} onPress={query.refresh} />
            </View>
          ) : review.kind === "loading" ? (
            <Text className="text-foreground-muted">
              <T>Loading the proposal…</T>
            </Text>
          ) : (
            <EmptyState
              title={gt("Already answered", { $context: "the Crew proposal was already answered" })}
              detail={review.detail}
            />
          )}
        </ScreenScrollView>
      </View>
    );
  }
  const { proposal } = review;
  return (
    <>
      {header}
      <Review
        environmentId={environmentId}
        threadId={threadId}
        proposal={proposal}
        canResolve={permitted && writesToCaptain && server.connected}
        waitsForServer={
          server.connected
            ? null
            : server.label === null
              ? gt("This server isn't connected. You can answer when it's back.")
              : askWaitsForServerLine(server.label, resolve)
        }
        onAnswering={(held) => setAnswering(held ? proposal : null)}
        onResolved={() => {
          query.refresh();
          navigation.goBack();
        }}
      />
    </>
  );
}

import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import type { CrewProposalSeatRuntime, CrewSeatWorkspace } from "@t3tools/contracts/j5";
import { T, useGT, useMessages } from "gt-react";
import { PencilIcon, Trash2Icon } from "lucide-react";
import { type ReactNode } from "react";

import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../../components/ui/tooltip";
import { Button } from "../../components/ui/button";
import { serverEnvironment } from "../../state/server";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { CUSTOM_AGENT, crewProposalRowChange, type CrewProposalRow } from "./crewProposalDraft";
import { seatAccessLabel } from "./crewSeatRuntime";
import {
  crewSeatStopsForApprovals,
  describeCrewSeatWorkspace,
} from "@t3tools/client-runtime/j5/crewProposals";

/** Where the member works; a new worktree's line carries the commit it starts from, in full on hover. */
function MemberWorkspace(props: { workspace: CrewSeatWorkspace }) {
  const { workspace } = props;
  const messages = useMessages();
  const line = describeCrewSeatWorkspace(workspace, messages);
  const className = "mt-1 break-words text-xs text-muted-foreground";
  if (workspace.type !== "worktree" || workspace.baseCommit === undefined)
    return <p className={className}>{line}</p>;
  return (
    <Tooltip>
      <TooltipTrigger render={<p className={className} />}>{line}</TooltipTrigger>
      <TooltipPopup>{workspace.baseCommit}</TooltipPopup>
    </Tooltip>
  );
}

function MemberProvider(props: {
  environmentId: EnvironmentId;
  runtime?: CrewProposalSeatRuntime | undefined;
}) {
  const providers = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ?? [];
  const entry = props.runtime?.host
    ? undefined
    : deriveProviderInstanceEntries(providers).find(
        (provider) => provider.instanceId === props.runtime?.modelSelection.instanceId,
      );
  return entry ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            tabIndex={0}
            aria-label={entry.displayName}
            className="rounded-sm focus-visible:outline-2 focus-visible:outline-ring"
          />
        }
      >
        <ProviderInstanceIcon
          driverKind={entry.driverKind}
          displayName={entry.displayName}
          accentColor={entry.accentColor}
          acpRegistryIconUrl={entry.acpRegistryIconUrl}
          iconClassName="size-6"
        />
      </TooltipTrigger>
      <TooltipPopup>{entry.displayName}</TooltipPopup>
    </Tooltip>
  ) : (
    <span className="size-6 shrink-0" aria-hidden />
  );
}

export function CrewProposalMemberRow(props: {
  readonly row: CrewProposalRow;
  readonly environmentId: EnvironmentId | null;
  readonly runtime?: CrewProposalSeatRuntime | undefined;
  readonly disabled: boolean;
  readonly canRemove: boolean;
  readonly runtimeLoading: boolean;
  readonly error?: string | undefined;
  readonly children?: ReactNode;
  readonly onOpen: (trigger: HTMLButtonElement) => void;
  readonly onRemove: () => void;
}) {
  const { row, runtime } = props;
  const gt = useGT();
  const messages = useMessages();
  const change = crewProposalRowChange(row);
  const seat = {
    agentId: row.value.agentId === CUSTOM_AGENT ? null : row.value.agentId,
    runtimeMode: row.value.runtimeMode,
  };
  return (
    <li className="flex items-start gap-2 py-3" data-testid={`crew-member-${row.id}`}>
      <div className="pt-0.5">
        {props.environmentId === null ? null : (
          <MemberProvider environmentId={props.environmentId} runtime={runtime} />
        )}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <h3 className="break-words text-sm font-medium">
            {row.value.seat
              ? row.value.seat[0]!.toUpperCase() + row.value.seat.slice(1)
              : gt("New member")}
          </h3>
          <span className="text-xs text-muted-foreground">
            {runtime
              ? [
                  runtime.model.replace(/^Claude\s+/u, ""),
                  runtime.reasoning,
                  seatAccessLabel(runtime, messages),
                ].join(" · ")
              : props.runtimeLoading
                ? gt("Resolving runtime…")
                : gt("Runtime unavailable")}
          </span>
          {change ? (
            <span className="text-xs text-muted-foreground">
              {change === "Added"
                ? gt("Added", { $context: "status of a crew member row added on the card" })
                : gt("Edited", { $context: "status of a crew member row edited on the card" })}
            </span>
          ) : null}
        </div>
        <p className="mt-0.5 line-clamp-2 break-words text-xs text-muted-foreground">
          {row.original?.reason ?? gt("Added by the user")}
        </p>
        {row.value.host ? (
          <p className="mt-1 break-words text-xs text-muted-foreground">
            {runtime?.host
              ? [
                  runtime.host.machine,
                  runtime.host.project,
                  ...new Set([runtime.provider, runtime.harness]),
                ].join(" · ")
              : [row.value.host.environmentId, row.value.host.projectId].join(" · ")}
          </p>
        ) : null}
        {runtime?.workspace && runtime.workspace.type !== "shared" ? (
          <MemberWorkspace workspace={runtime.workspace} />
        ) : null}
        {crewSeatStopsForApprovals(seat, runtime) ? (
          <p className="mt-1 text-xs text-warning">
            <T>Asks for approvals</T>
          </p>
        ) : null}
        {props.children}
        {props.error ? (
          <p className="mt-1 text-xs text-destructive" role="alert">
            {props.error}
          </p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          aria-label={gt("Edit seat {seat}", { seat: row.value.seat })}
          type="button"
          size="icon-xs"
          variant="ghost"
          disabled={props.disabled}
          onClick={(event) => props.onOpen(event.currentTarget)}
        >
          <PencilIcon className="size-3.5" />
        </Button>
        <Button
          aria-label={gt("Remove seat {seat}", { seat: row.value.seat })}
          type="button"
          size="icon-xs"
          variant="ghost"
          disabled={props.disabled || !props.canRemove}
          onClick={props.onRemove}
        >
          <Trash2Icon className="size-3.5" />
        </Button>
      </div>
    </li>
  );
}

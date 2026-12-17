import { useAtomValue } from "@effect/atom-react";
import type { ProviderApprovalDecision } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ComposerPendingApprovalActions } from "../../components/chat/ComposerPendingApprovalActions";
import { Badge } from "../../components/ui/badge";
import { notifyHumanInboxChanged } from "../a2a/humanInboxRefresh";
import { j5Environment } from "../state";
import {
  toPendingApproval,
  type ScopedCrewRuntimeRequest,
} from "@t3tools/client-runtime/j5/crewInboxRequests";
import { refreshCrewRuntimeRequests, respondCrewRuntimeRequest } from "./crewRuntimeRequestsClient";
import { failureText } from "@t3tools/client-runtime/j5/sharing";
import { serverLabel } from "../serverLabel";
import { m } from "../../i18n/messages";

const itemKey = (request: ScopedCrewRuntimeRequest) =>
  `${request.environmentId}:${request.threadId}:${request.requestId}`;

/**
 * Provider approvals from Crew seats, answered here with upstream's approval buttons instead of
 * in the seat's thread (Crews AC9); the Captain's requests stay in its thread. An answer that lost
 * a race with another device is refused by the server and the message says so; either way the
 * item re-reads and leaves once it has resolved.
 */
export function CrewRuntimeRequestsSection(props: {
  readonly requests: ReadonlyArray<ScopedCrewRuntimeRequest>;
  readonly projectNameOf: (request: ScopedCrewRuntimeRequest) => string | undefined;
  readonly onOpenThread: (request: ScopedCrewRuntimeRequest) => void;
}) {
  const gt = useGT();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (props.requests.length === 0 && error === null) return null;

  const submit = async (request: ScopedCrewRuntimeRequest, decision: ProviderApprovalDecision) => {
    setBusyKey(itemKey(request));
    setError(null);
    try {
      await respondCrewRuntimeRequest(request.environmentId, {
        threadId: request.threadId,
        requestId: request.requestId,
        decision,
      });
    } catch (cause) {
      setError(
        failureText(
          cause,
          serverLabel(request.environmentId),
          gt("Could not answer the request."),
          m,
        ),
      );
    }
    notifyHumanInboxChanged(request.environmentId);
    await refreshCrewRuntimeRequests(request.environmentId).catch(() => undefined);
    setBusyKey(null);
  };

  return (
    <section aria-label={gt("Crew agent requests")} className="mt-6">
      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">
        <T>Crew agent requests</T>
      </h2>
      {error ? (
        <p className="mb-3 text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <ul className="space-y-4">
        {props.requests.map((request) => (
          <CrewRuntimeRequestRow
            key={itemKey(request)}
            request={request}
            project={props.projectNameOf(request)}
            responding={busyKey === itemKey(request)}
            onOpenThread={props.onOpenThread}
            onRespond={submit}
          />
        ))}
      </ul>
    </section>
  );
}

/** One seat's approval. Its environment's session decides whether this client may answer it. */
function CrewRuntimeRequestRow(props: {
  readonly request: ScopedCrewRuntimeRequest;
  readonly project: string | undefined;
  readonly responding: boolean;
  readonly onOpenThread: (request: ScopedCrewRuntimeRequest) => void;
  readonly onRespond: (
    request: ScopedCrewRuntimeRequest,
    decision: ProviderApprovalDecision,
  ) => Promise<void>;
}) {
  const { request } = props;
  const gt = useGT();
  const approval = toPendingApproval(request);
  const canRespond = useAtomValue(
    j5Environment.respondCrewRuntimeRequest.permissionAtom(request.environmentId),
  );
  return (
    <li className="rounded-lg border border-border bg-card px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">{request.crewName}</span>
        <Badge variant="outline" size="sm">
          {request.seat}
        </Badge>
        <button
          type="button"
          disabled={!request.connected}
          className="min-w-0 truncate text-muted-foreground underline-offset-2 hover:underline"
          onClick={() => props.onOpenThread(request)}
        >
          {request.threadTitle}
        </button>
      </div>
      <p className="mt-1 wrap-anywhere text-muted-foreground">
        {props.project ? `${props.project} · ` : ""}
        {request.connected
          ? request.environmentLabel
          : gt("{environment} (offline)", { environment: request.environmentLabel })}
      </p>
      {/* Shaped like upstream's approval from a child thread (ChildThreadApprovals). */}
      <pre
        aria-label={gt("{requestKind} approval", { requestKind: approval.requestKind })}
        className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-xs"
      >
        {approval.detail || approval.requestKind}
      </pre>
      {approval.appName ? (
        <p className="mt-2 text-xs text-muted-foreground">{approval.appName}</p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2 text-xs">
        <ComposerPendingApprovalActions
          presentation="inline"
          requestId={request.requestId}
          isResponding={props.responding}
          canRespond={request.sourceReady && canRespond}
          options={request.options}
          onRespondToApproval={(_requestId, decision) => props.onRespond(request, decision)}
        />
      </div>
    </li>
  );
}

import { useAtomValue } from "@effect/atom-react";
import type { HostResourcesSnapshot } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { memo } from "react";

import { useDocumentVisible } from "../../hooks/useDocumentVisible";
import { formatBytes } from "../../lib/formatBytes";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { percentOf } from "../chat/ThreadDetailsMachineLoad.logic";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("sidebar:host-resources:idle"));

/** CPU, memory and swap on the primary machine, polled only while the window is visible. */
export const SidebarHostResources = memo(function SidebarHostResources() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const documentVisible = useDocumentVisible();
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) =>
      environmentId !== null && presentations.get(environmentId)?.connection.phase === "connected",
  );
  // Unsubscribing drops the sample (idleTtlMs 0), so a reconnect never shows a stale one.
  const result = useAtomValue(
    environmentId !== null && connected && documentVisible
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  if (result._tag !== "Success") return null;
  const snapshot = result.value;
  const swapTotal = snapshot.swapTotalBytes ?? 0;
  const swapFree = snapshot.swapFreeBytes ?? null;
  return (
    <div className="mx-(--sidebar-row-content-inset) flex shrink-0 flex-wrap gap-x-2 text-xs text-muted-foreground tabular-nums">
      {snapshot.cpuUtilization !== null ? (
        <span className="whitespace-nowrap">{gt`CPU ${{ percent: percentOf(snapshot.cpuUtilization) }}%`}</span>
      ) : null}
      {snapshot.totalMemoryBytes > 0 ? (
        <span className="whitespace-nowrap">
          {gt`RAM ${{ used: formatBytes(snapshot.totalMemoryBytes - snapshot.availableMemoryBytes) }} / ${{ total: formatBytes(snapshot.totalMemoryBytes) }}`}
        </span>
      ) : null}
      {swapTotal > 0 && swapFree !== null ? (
        <span className="whitespace-nowrap">
          {gt`Swap ${{ used: formatBytes(swapTotal - swapFree) }} / ${{ total: formatBytes(swapTotal) }}`}
        </span>
      ) : null}
    </div>
  );
});

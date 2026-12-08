import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";
import { Spinner } from "../ui/spinner";
import { type AgentGroups } from "../Sidebar.logic";
import { formatRelativeTimeLabel } from "../../timestampFormat";

const ENTER =
  "[[data-panel-animations=true]_&]:motion-safe:transition-opacity [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:starting:opacity-0";

type GroupId = keyof AgentGroups<unknown>;

/** Orchestrator mode's Agents section: Done / Working / Idle rows, "<project> · <title>". */
export function SidebarAgentsSection(props: {
  // lastVisitedAt may be undefined here, so this is a looser type than the shell.
  groups: AgentGroups<Omit<EnvironmentThreadShell, "lastVisitedAt">>;
  projectName: (thread: Omit<EnvironmentThreadShell, "lastVisitedAt">) => string;
  selectedKey: string | null;
  onOpen: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const labels: Record<GroupId, string> = {
    done: gt("Done", { $context: "sidebar agents group" }),
    working: gt("Working", { $context: "sidebar agents group" }),
    idle: gt("Idle", { $context: "sidebar agents group" }),
  };
  const tints: Record<GroupId, string> = {
    done: "text-info",
    working: "text-warning",
    idle: "text-sidebar-muted-foreground",
  };
  return (
    <section aria-label={gt("Agents")} data-testid="sidebar-agents" className="mt-2 flex flex-col">
      <div className="px-2 pb-1 text-xs font-medium text-sidebar-muted-foreground">
        {gt("Agents")}
      </div>
      {(["done", "working", "idle"] as const).map((id) =>
        props.groups[id].length === 0 ? null : (
          <div key={id} className={cn("flex flex-col gap-px", ENTER)}>
            <div className={cn("flex h-8 items-center gap-2 px-2 text-xs font-medium", tints[id])}>
              <span className="truncate">{labels[id]}</span>
              <span className="font-normal tabular-nums">{props.groups[id].length}</span>
            </div>
            {props.groups[id].map((thread) => {
              const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
              return (
                <button
                  key={key}
                  type="button"
                  data-testid={`sidebar-agent-${id}`}
                  aria-current={props.selectedKey === key ? "true" : undefined}
                  onClick={() => props.onOpen(scopeThreadRef(thread.environmentId, thread.id))}
                  className={cn(
                    ENTER,
                    "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-sm text-sidebar-foreground hover:bg-sidebar-row-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                    props.selectedKey === key && "bg-sidebar-row-selected",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">
                    {props.projectName(thread)} · {thread.title}
                  </span>
                  <span className="shrink-0 text-xs text-sidebar-muted-foreground tabular-nums">
                    {formatRelativeTimeLabel(thread.updatedAt ?? thread.createdAt, Date.now(), m)}
                  </span>
                  <span aria-hidden className={cn("shrink-0", tints[id])}>
                    {id === "working" ? (
                      <Spinner size="xs" />
                    ) : (
                      <span
                        className={cn(
                          "block size-2 rounded-full",
                          id === "done" ? "bg-current" : "border border-current",
                        )}
                      />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        ),
      )}
    </section>
  );
}

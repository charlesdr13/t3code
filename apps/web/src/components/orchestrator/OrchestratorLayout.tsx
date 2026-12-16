import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { Columns2Icon, PlusIcon, XIcon } from "lucide-react";
import { useLayoutEffect, useState } from "react";

import {
  MAX_PANES_PER_TAB,
  useOrchestratorTabsStore,
  type OrchestratorTab,
} from "../../orchestratorTabsStore";
import { useQuietThreadShell, useQuietThreadShells } from "../../state/entities";
import { buildThreadRouteParams, type ThreadRouteTarget } from "../../threadRoutes";
import { cn } from "~/lib/utils";
import { resolveThreadListRowStatus } from "@t3tools/client-runtime/state/thread-status";
import { ThreadRouteView } from "../ThreadRouteView";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const MOTION = "[[data-panel-animations=true]_&]:motion-safe:transition-[opacity,background-color]";

const ENTER =
  "[[data-panel-animations=true]_&]:motion-safe:transition-opacity [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:starting:opacity-0";

/** Runs a store action, then points the URL at the thread that ended up focused ("/" if none). */
function useFocusAction() {
  const navigate = useNavigate();
  return (action: (state: ReturnType<typeof useOrchestratorTabsStore.getState>) => void) => {
    action(useOrchestratorTabsStore.getState());
    const { tabs, activeTabId } = useOrchestratorTabsStore.getState();
    const tab = tabs.find((candidate) => candidate.id === activeTabId);
    const ref = tab?.panes[tab.focusedPane]?.ref;
    // replace: tab and pane moves are not history, so Back never lands on a "/" that empties a pane.
    void (ref
      ? navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(ref),
          replace: true,
        })
      : navigate({ to: "/", replace: true }));
  };
}

function TabLabel({ tab }: { tab: OrchestratorTab }) {
  const gt = useGT();
  const shell = useQuietThreadShell(tab.panes[tab.focusedPane]?.ref ?? null);
  return <>{tab.name ?? shell?.title ?? gt`New tab`}</>;
}

function TabStrip({ activeTab }: { activeTab: OrchestratorTab | undefined }) {
  const gt = useGT();
  const act = useFocusAction();
  const { tabs, activeTabId, renameTab } = useOrchestratorTabsStore();
  const shells = useQuietThreadShells();
  const [renamingId, setRenamingId] = useState<string | null>(null);
  // Dot: a thread in the tab is running or waits on the user.
  const busy = (tab: OrchestratorTab) =>
    tab.panes.some((pane) => {
      const key = pane.ref && scopedThreadKey(pane.ref);
      const shell = shells.find(
        (s) => scopedThreadKey({ environmentId: s.environmentId, threadId: s.id }) === key,
      );
      if (!shell) return false;
      const status = resolveThreadListRowStatus(shell);
      return (
        status === "working" || status === "approval" || status === "input" || status === "request"
      );
    });
  return (
    <div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2">
      <div
        role="tablist"
        aria-label={gt`Orchestrator tabs`}
        className="flex min-w-0 items-center gap-1 overflow-x-auto"
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTabId;
          return (
            <div
              key={tab.id}
              className={cn(
                "group flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-sm",
                MOTION,
                ENTER,
                active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50",
              )}
            >
              {renamingId === tab.id ? (
                <input
                  autoFocus
                  aria-label={gt`Tab name`}
                  defaultValue={tab.name ?? ""}
                  className="w-28 bg-transparent outline-none"
                  onBlur={(event) => {
                    renameTab(tab.id, event.currentTarget.value);
                    setRenamingId(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      renameTab(tab.id, event.currentTarget.value);
                      setRenamingId(null);
                    } else if (event.key === "Escape") {
                      // Restore the name first, so the blur on unmount saves nothing new.
                      event.currentTarget.value = tab.name ?? "";
                      setRenamingId(null);
                    }
                  }}
                />
              ) : (
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => act((s) => s.setActiveTab(tab.id))}
                  onDoubleClick={() => setRenamingId(tab.id)}
                  onKeyDown={(event) => {
                    if (event.key === "F2" || (event.key === "Enter" && active)) {
                      event.preventDefault();
                      setRenamingId(tab.id);
                    }
                  }}
                  className="flex max-w-40 cursor-pointer items-center gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  <span className="truncate">
                    <TabLabel tab={tab} />
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {tab.panes.filter((pane) => pane.ref).length}
                  </span>
                  {busy(tab) ? (
                    <span
                      aria-label={gt`Working`}
                      role="img"
                      className="size-1.5 rounded-full bg-warning"
                    />
                  ) : null}
                </button>
              )}
              <button
                type="button"
                aria-label={gt`Close tab`}
                onClick={() => act((s) => s.closeTab(tab.id))}
                className="cursor-pointer rounded-sm text-muted-foreground opacity-0 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring group-hover:opacity-100"
              >
                <XIcon className="size-3" />
              </button>
            </div>
          );
        })}
      </div>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`New tab`}
              onClick={() => act((s) => s.addTab(null))}
            />
          }
        >
          <PlusIcon />
        </TooltipTrigger>
        <TooltipPopup>{gt`New tab`}</TooltipPopup>
      </Tooltip>
      {activeTab ? (
        <div className="ms-auto flex items-center gap-1">
          {activeTab.panes.length > 1
            ? activeTab.panes.map((pane, index) => (
                <Button
                  key={pane.id}
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Close pane ${{ n: index + 1 }}`}
                  onClick={() => act((s) => s.closePane(activeTab.id, index))}
                >
                  <XIcon />
                  {index + 1}
                </Button>
              ))
            : null}
          <Button
            size="xs"
            variant="ghost"
            disabled={activeTab.panes.length >= MAX_PANES_PER_TAB}
            onClick={() => act((s) => s.splitTab(activeTab.id))}
          >
            <Columns2Icon />
            {gt`Split`}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Orchestrator mode's main area: the tab strip and 1-2 panes. Every pane is the same
 * ThreadRouteView under its stable pane id, so moving focus never remounts a chat. The route is
 * the truth for which pane is focused; the unfocused pane is in standby (visible, stood down).
 */
export function OrchestratorLayout({
  target,
  background,
}: {
  target: ThreadRouteTarget | null;
  background: boolean;
}) {
  const gt = useGT();
  const act = useFocusAction();
  const store = useOrchestratorTabsStore();
  const routeRef = target?.kind === "server" ? target.threadRef : null;
  const routeKey = routeRef && scopedThreadKey(routeRef);

  // Mirrors the route into the tab store before paint: the first tab, and sidebar opens filling the
  // focused pane (or switching to the pane that has it). "/" changes nothing: the focused pane just
  // renders empty, so Back onto "/" never loses a thread and Forward brings it back.
  // Closing the last tab at "/" leaves the route unchanged, so this re-runs the effect.
  const noTabs = store.tabs.length === 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the route is the source of truth for the focused pane
  useLayoutEffect(() => {
    const state = useOrchestratorTabsStore.getState();
    const ref = routeKey === null ? null : parseScopedThreadKey(routeKey);
    if (noTabs) state.ensureTab(ref);
    else if (ref) state.openThread(ref);
  }, [noTabs, routeKey]);

  const activeTab = store.tabs.find((tab) => tab.id === store.activeTabId);
  const panes = activeTab?.panes ?? [];
  const routeIndex = panes.findIndex(
    (pane) => routeKey !== null && pane.ref && scopedThreadKey(pane.ref) === routeKey,
  );
  const focusedIndex = routeIndex >= 0 ? routeIndex : (activeTab?.focusedPane ?? 0);

  return (
    <div className="flex h-dvh min-w-0 flex-1 flex-col" inert={background}>
      <TabStrip activeTab={activeTab} />
      <div className="flex min-h-0 min-w-0 flex-1">
        {panes.map((pane, index) => {
          const focused = index === focusedIndex;
          const paneTarget: ThreadRouteTarget | null = focused
            ? target
            : pane.ref
              ? { kind: "server", threadRef: pane.ref }
              : null;
          const focus = () => {
            if (!focused) act((s) => s.focusPane(activeTab!.id, index));
          };
          return (
            <div
              key={pane.id}
              data-orchestrator-pane={index}
              onPointerDownCapture={focus}
              onFocusCapture={focus}
              // contain: layout makes the pane the containing block of the chat's fixed corner
              // controls, so they sit at the pane's own top-right, below the tab strip.
              className={cn(
                "relative flex min-h-0 min-w-0 flex-1 flex-col [contain:layout] [&>main]:m-0 [&>main]:rounded-none [&>main]:shadow-none",
                ENTER,
                index > 0 && "border-s border-border",
              )}
            >
              <div
                aria-hidden
                className={cn(
                  "absolute inset-x-0 top-0 z-10 h-0.5 bg-primary",
                  MOTION,
                  focused ? "opacity-100" : "opacity-0",
                )}
              />
              {paneTarget ? (
                <ThreadRouteView
                  target={paneTarget}
                  background={background}
                  pane={{ standby: !focused }}
                />
              ) : (
                <p className="m-auto p-3 text-sm text-muted-foreground">
                  {gt`Open a thread from the sidebar to fill this pane.`}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

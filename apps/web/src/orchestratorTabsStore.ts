import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { resolveStorage } from "./lib/storage";

export const MAX_PANES_PER_TAB = 2;
const ORCHESTRATOR_TABS_STORAGE_KEY = "t3code:orchestrator-tabs:v1";

/**
 * A pane holds a thread, or a null `ref` while it waits for the next thread opened from the
 * sidebar. `id` is its stable React key: it survives focus moves and thread changes.
 */
export interface OrchestratorPane {
  id: string;
  ref: ScopedThreadRef | null;
}

export interface OrchestratorTab {
  id: string;
  /** null shows the focused thread's title instead. */
  name: string | null;
  panes: OrchestratorPane[];
  focusedPane: number;
}

interface OrchestratorTabsData {
  tabs: OrchestratorTab[];
  activeTabId: string | null;
}

interface OrchestratorTabsState extends OrchestratorTabsData {
  /** Starts the first tab (holding `ref`) when there are none. */
  ensureTab: (ref: ScopedThreadRef | null) => void;
  addTab: (ref?: ScopedThreadRef | null) => void;
  closeTab: (tabId: string) => void;
  renameTab: (tabId: string, name: string) => void;
  setActiveTab: (tabId: string) => void;
  /** Adds an empty second pane and focuses it. No-op at the limit. */
  splitTab: (tabId: string) => void;
  /** Route is "/": nothing is open, so the focused pane of the active tab is empty. */
  clearFocusedPane: () => void;
  /** Closing the last pane closes the tab. */
  closePane: (tabId: string, index: number) => void;
  focusPane: (tabId: string, index: number) => void;
  /** Sidebar open: focuses the pane already showing `ref`, else replaces the focused pane. */
  openThread: (ref: ScopedThreadRef) => void;
}

const sameThread = (a: ScopedThreadRef | null, b: ScopedThreadRef | null) =>
  a !== null && b !== null && scopedThreadKey(a) === scopedThreadKey(b);

let paneCounter = 0;
const newPane = (ref: ScopedThreadRef | null): OrchestratorPane => ({
  id: `pane-${Date.now().toString(36)}-${(paneCounter++).toString(36)}`,
  ref,
});

let tabCounter = 0;
const newTabId = () => `tab-${Date.now().toString(36)}-${(tabCounter++).toString(36)}`;

const newTab = (ref: ScopedThreadRef | null): OrchestratorTab => ({
  id: newTabId(),
  name: null,
  panes: [newPane(ref)],
  focusedPane: 0,
});

function isRef(value: unknown): value is ScopedThreadRef {
  const v = value as Partial<ScopedThreadRef> | null;
  return !!v && typeof v.environmentId === "string" && typeof v.threadId === "string";
}

export function migratePersistedOrchestratorTabs(persisted: unknown): OrchestratorTabsData {
  const candidate = (persisted ?? {}) as { tabs?: unknown; activeTabId?: unknown };
  const tabs: OrchestratorTab[] = [];
  for (const raw of Array.isArray(candidate.tabs) ? candidate.tabs : []) {
    const tab = raw as Partial<OrchestratorTab> | null;
    if (!tab || typeof tab.id !== "string" || !Array.isArray(tab.panes)) continue;
    const panes = tab.panes.slice(0, MAX_PANES_PER_TAB).map((pane): OrchestratorPane => {
      // A bare ref is the shape before panes had ids.
      const ref = isRef(pane) ? pane : isRef(pane?.ref) ? pane.ref : null;
      return { id: typeof pane?.id === "string" ? pane.id : newPane(null).id, ref };
    });
    if (panes.length === 0) continue;
    const focused = Number.isInteger(tab.focusedPane) ? (tab.focusedPane as number) : 0;
    tabs.push({
      id: tab.id,
      name: typeof tab.name === "string" ? tab.name : null,
      panes,
      focusedPane: Math.min(Math.max(0, focused), panes.length - 1),
    });
  }
  const activeTabId = tabs.some((tab) => tab.id === candidate.activeTabId)
    ? (candidate.activeTabId as string)
    : (tabs[0]?.id ?? null);
  return { tabs, activeTabId };
}

const mapTab = (
  state: OrchestratorTabsData,
  tabId: string,
  update: (tab: OrchestratorTab) => OrchestratorTab,
): Partial<OrchestratorTabsData> => ({
  tabs: state.tabs.map((tab) => (tab.id === tabId ? update(tab) : tab)),
});

export const useOrchestratorTabsStore = create<OrchestratorTabsState>()(
  persist(
    (set) => ({
      tabs: [],
      activeTabId: null,
      ensureTab: (ref) =>
        set((state) => {
          if (state.tabs.length > 0) return state;
          const tab = newTab(ref);
          return { tabs: [tab], activeTabId: tab.id };
        }),
      addTab: (ref = null) =>
        set((state) => {
          const tab = newTab(ref);
          return { tabs: [...state.tabs, tab], activeTabId: tab.id };
        }),
      closeTab: (tabId) =>
        set((state) => {
          const index = state.tabs.findIndex((tab) => tab.id === tabId);
          if (index < 0) return state;
          const tabs = state.tabs.filter((tab) => tab.id !== tabId);
          return {
            tabs,
            activeTabId:
              state.activeTabId === tabId
                ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null)
                : state.activeTabId,
          };
        }),
      renameTab: (tabId, name) =>
        set((state) => mapTab(state, tabId, (tab) => ({ ...tab, name: name.trim() || null }))),
      setActiveTab: (tabId) =>
        set((state) =>
          state.tabs.some((tab) => tab.id === tabId) ? { activeTabId: tabId } : state,
        ),
      splitTab: (tabId) =>
        set((state) =>
          mapTab(state, tabId, (tab) =>
            tab.panes.length >= MAX_PANES_PER_TAB
              ? tab
              : { ...tab, panes: [...tab.panes, newPane(null)], focusedPane: tab.panes.length },
          ),
        ),
      clearFocusedPane: () =>
        set((state) => {
          const active = state.tabs.find((tab) => tab.id === state.activeTabId);
          if (!active || active.panes[active.focusedPane]?.ref == null) return state;
          return mapTab(state, active.id, (tab) => ({
            ...tab,
            panes: tab.panes.map((pane, i) =>
              i === tab.focusedPane ? { ...pane, ref: null } : pane,
            ),
          }));
        }),
      closePane: (tabId, index) =>
        set((state) => {
          const tab = state.tabs.find((candidate) => candidate.id === tabId);
          if (!tab || index < 0 || index >= tab.panes.length) return state;
          if (tab.panes.length === 1) {
            const tabs = state.tabs.filter((candidate) => candidate.id !== tabId);
            return {
              tabs,
              activeTabId: state.activeTabId === tabId ? (tabs[0]?.id ?? null) : state.activeTabId,
            };
          }
          return mapTab(state, tabId, (current) => ({
            ...current,
            panes: current.panes.filter((_, i) => i !== index),
            focusedPane: 0,
          }));
        }),
      focusPane: (tabId, index) =>
        set((state) =>
          mapTab(state, tabId, (tab) =>
            index >= 0 && index < tab.panes.length ? { ...tab, focusedPane: index } : tab,
          ),
        ),
      openThread: (ref) =>
        set((state) => {
          const active = state.tabs.find((tab) => tab.id === state.activeTabId);
          if (!active) return state;
          const existing = active.panes.findIndex((pane) => sameThread(pane.ref, ref));
          return mapTab(state, active.id, (tab) => ({
            ...tab,
            panes:
              existing >= 0
                ? tab.panes
                : tab.panes.map((pane, i) => (i === tab.focusedPane ? { ...pane, ref } : pane)),
            focusedPane: existing >= 0 ? existing : tab.focusedPane,
          }));
        }),
    }),
    {
      name: ORCHESTRATOR_TABS_STORAGE_KEY,
      version: 1,
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      migrate: (persisted) => migratePersistedOrchestratorTabs(persisted),
      // zustand skips migrate when the version matches, so the pane cap is checked on every load.
      merge: (persisted, current) => ({
        ...current,
        ...migratePersistedOrchestratorTabs(persisted),
      }),
      partialize: (state) => ({ tabs: state.tabs, activeTabId: state.activeTabId }),
    },
  ),
);

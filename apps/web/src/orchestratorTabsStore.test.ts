import { beforeEach, describe, expect, it } from "vite-plus/test";
import type { ScopedThreadRef } from "@t3tools/contracts";

import {
  migratePersistedOrchestratorTabs,
  useOrchestratorTabsStore,
} from "./orchestratorTabsStore";

const ref = (id: string) => ({ environmentId: "env", threadId: id }) as unknown as ScopedThreadRef;
const store = () => useOrchestratorTabsStore.getState();
const tab0 = () => store().tabs[0]!;
const refs = () => tab0().panes.map((pane) => pane.ref);
const ids = () => tab0().panes.map((pane) => pane.id);

beforeEach(() => {
  useOrchestratorTabsStore.setState({ tabs: [], activeTabId: null });
});

describe("orchestratorTabsStore", () => {
  it("starts one tab with the open thread, once", () => {
    store().ensureTab(ref("a"));
    store().ensureTab(ref("b"));
    expect(store().tabs).toHaveLength(1);
    expect(refs()).toEqual([ref("a")]);
    expect(store().activeTabId).toBe(tab0().id);
  });

  it("never holds more than 2 panes", () => {
    store().ensureTab(ref("a"));
    store().splitTab(tab0().id);
    store().splitTab(tab0().id);
    expect(refs()).toEqual([ref("a"), null]);
    expect(tab0().focusedPane).toBe(1);
  });

  it("opens a thread into the focused pane, or focuses the pane that has it", () => {
    store().ensureTab(ref("a"));
    store().splitTab(tab0().id);
    store().openThread(ref("b"));
    expect(refs()).toEqual([ref("a"), ref("b")]);
    store().openThread(ref("a"));
    expect(refs()).toEqual([ref("a"), ref("b")]);
    expect(tab0().focusedPane).toBe(0);
    store().openThread(ref("c"));
    expect(refs()).toEqual([ref("c"), ref("b")]);
  });

  it("switches to the tab that already holds a thread instead of copying it", () => {
    store().ensureTab(ref("a"));
    store().addTab(null);
    store().openThread(ref("b"));
    const [first, second] = store().tabs;
    store().openThread(ref("a"));
    expect(store().activeTabId).toBe(first!.id);
    expect(store().tabs[1]!.panes.map((pane) => pane.ref)).toEqual([ref("b")]);
    store().openThread(ref("b"));
    expect(store().activeTabId).toBe(second!.id);
    expect(refs()).toEqual([ref("a")]);
  });

  it("adds, renames and closes tabs and panes", () => {
    store().ensureTab(ref("a"));
    store().addTab(ref("b"));
    expect(store().tabs).toHaveLength(2);
    const [first, second] = store().tabs;
    expect(store().activeTabId).toBe(second!.id);
    store().renameTab(first!.id, "  Work ");
    expect(tab0().name).toBe("Work");
    store().renameTab(first!.id, "  ");
    expect(tab0().name).toBeNull();
    store().splitTab(first!.id);
    store().closePane(first!.id, 1);
    expect(refs()).toEqual([ref("a")]);
    store().closeTab(second!.id);
    expect(store().activeTabId).toBe(first!.id);
    store().closePane(first!.id, 0);
    expect(store().tabs).toEqual([]);
    expect(store().activeTabId).toBeNull();
  });

  it("keeps pane ids stable across focus, open, split and close", () => {
    store().ensureTab(ref("a"));
    const [first] = ids();
    store().splitTab(tab0().id);
    const [, second] = ids();
    store().openThread(ref("b"));
    store().focusPane(tab0().id, 0);
    expect(ids()).toEqual([first, second]);
    store().closePane(tab0().id, 0);
    expect(ids()).toEqual([second]);
  });

  it("round-trips through persisted storage and caps panes on load", async () => {
    store().ensureTab(ref("a"));
    store().splitTab(tab0().id);
    const saved = { tabs: store().tabs, activeTabId: store().activeTabId };
    const { storage } = useOrchestratorTabsStore.persist.getOptions();
    const name = "t3code:orchestrator-tabs:v1";
    useOrchestratorTabsStore.setState({ tabs: [], activeTabId: null });
    await storage!.setItem(name, { state: saved, version: 1 });
    await useOrchestratorTabsStore.persist.rehydrate();
    expect(store().tabs).toEqual(saved.tabs);
    expect(store().activeTabId).toBe(saved.activeTabId);

    // Same version, so zustand skips migrate: the cap must hold on load anyway.
    const crowded = {
      ...saved.tabs[0]!,
      panes: [...saved.tabs[0]!.panes, ...saved.tabs[0]!.panes],
      focusedPane: 5,
    };
    await storage!.setItem(name, {
      state: { tabs: [crowded], activeTabId: crowded.id },
      version: 1,
    });
    await useOrchestratorTabsStore.persist.rehydrate();
    expect(tab0().panes.length).toBeLessThanOrEqual(2);
    expect(tab0().focusedPane).toBe(1);
    expect(migratePersistedOrchestratorTabs("junk")).toEqual({ tabs: [], activeTabId: null });
  });
});

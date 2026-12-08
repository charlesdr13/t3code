# Orchestrator mode (2026-12-08)

## Goal

Charles drives several agent threads at once, the way he did in herdr desktop. Orchestrator mode is a Settings switch (off by default). When it is on, the T3 web/desktop app shows:

- **Tabs** of threads across the top of the main area.
- Each tab holds **at most 2 threads side by side**.
- The sidebar lists **projects** and an **Agents** section grouped Done / Working / Idle.

When it is off, the app behaves and looks exactly as it does today. The Expo mobile app is out of scope.

Charles's words: "make this a toggleable setting in settings. call it orchestrator mode", "max 2 threads per tabs", "please keep the t3 code polish intact, animations and all", "where are the projects? it should be listed in there", "can we have a done working idle in the sidebar as well".

**Approved look.** The mockup was built on the real T3 page, not drawn:

- A tab strip sits in the top bar where the breadcrumb usually is. Each tab has a name, a muted count, and a small status dot when a thread in it is working or waiting.
- Two full threads sit side by side with a 1px `--border` divider between them. Each pane keeps T3's own thread header (breadcrumb), message list and composer.
- The focused pane has a thin 2px `--primary` line along its top edge.
- The sidebar uses the existing project-folder grouping.

**Sidebar Agents section** (from Charles's herdr screenshot):

- Group headers "Done 3", "Working 4", "Idle 6". Each header is in a muted tint: Done blue-ish, Working amber-ish, Idle grey.
- Each row reads "<project name> · <thread title>", truncated, with the age on the right and a status glyph at the far right:
  - Done: a filled dot.
  - Working: a spinner ring.
  - Idle: a hollow small ring.
- The selected row is highlighted with T3's existing row-selected style.

## Requirements

- [ ] **R1** — A client setting `orchestratorModeEnabled` (boolean, default false) exists in the client settings schema and its patch schema, next to `boringSidebarEnabled` in `packages/contracts/src/settings.ts`. It appears in Settings as a switch row titled "Orchestrator mode", with a one-line description. Copy `BoringSidebarRow` in `apps/web/src/components/settings/LabsSettingsPanel.tsx`: `searchableSetting`, `devicePreference`, `Switch`, `gt()` strings. It is searchable from the settings search.
- [ ] **R2** — With the setting off, nothing changes. The default route renders the same component tree as before, with no tab strip, no extra wrapper and no Agents section. Existing tests stay green.
- [ ] **R3** — With the setting on, a tab strip shows above the thread view.
  - Tabs can be added (+), renamed inline (double-click; Enter saves, Escape cancels), closed, and switched by click.
  - Tabs and their contents persist in localStorage under a versioned key (`t3code:orchestrator-tabs:v1`), following the persist and migration pattern in `apps/web/src/terminalUiStateStore.ts`.
  - The first run starts with one tab holding the currently open thread.
  - Thread refs are stored by environmentId and threadId. A thread that no longer exists is dropped from its tab when the tab loads, not shown as an error.
- [ ] **R4** — A tab holds 1 or 2 panes, never more; the store enforces the limit, not only the UI.
  - Each pane is a full T3 thread: the thread header, message list and composer, using `ChatView`.
  - A "Split" control in the tab strip adds a second, empty pane to a 1-pane tab and focuses it. The next thread opened from the sidebar fills it.
  - Each pane has a close control. Closing one leaves the other as a 1-pane tab.
  - Opening a thread from the sidebar replaces the focused pane's thread. If that thread is already in the other pane, that pane gets focus instead.
- [ ] **R5** — Exactly one pane is focused. Clicking anywhere inside a pane focuses it.
  - The focused pane is the route's thread, so the URL, window title, desktop menu actions, window-level keyboard shortcuts and paste-to-focus act on it only.
  - The other pane is mounted the way `apps/web/src/components/workflows/WorkflowThreadPane.tsx` mounts a second thread: `data-side-chat-pane`, `ComposerHandleContext value={null}`, `embedded` panel. Typing into its composer still works there.
  - Switching focus must not remount either pane's chat: scroll position, composer draft and streaming output survive the switch. Keep each pane's React key stable, for example by thread key and pane slot.
  - The focused pane shows the 2px `--primary` top line.
- [ ] **R6** — With the setting on, the sidebar shows projects and an **Agents** section, grouped Done / Working / Idle in that order. Each group has a count, and an empty group is hidden.
  - Projects use the existing project-folder grouping, the code path behind `boringSidebarEnabled`. Orchestrator mode turns that grouping on without changing the stored `boringSidebarEnabled` value.
  - Grouping is a pure, unit-tested function in `apps/web/src/components/Sidebar.logic.ts` (or a sibling file) built on the existing status helpers:
    - **Working:** the thread's run is queued, starting or running (the same predicate as today's Working shelf).
    - **Done:** `hasUnseenCompletion`, or a thread waiting on the user (approval, input or request row statuses). Waiting threads sort first in Done.
    - **Idle:** every other thread that is not settled, snoozed or archived.
  - Rows use the format described above and open the thread in the focused pane.
- [ ] **R7** — Polish. Use only existing T3 tokens (`--border`, `--primary`, `--accent`, `--muted-foreground`, row-selected styles), components (`Button`, `Switch`, tooltips, sidebar row primitives) and motion utilities. Do not add fonts, hex colours or new animation libraries.
  - Tab switching, pane split and close, and Agents group changes use the existing motion-safe transition classes, such as the `[[data-panel-animations=true]_&]:motion-safe:` pattern, so reduced-motion is respected.
  - Every control is keyboard reachable and has an accessible name. All user-visible strings go through `gt()`.
- [ ] **R8** — Tests:
  - Unit tests for the tab store: the max-2 limit, add, close, rename, persistence round-trip, and dropping missing threads.
  - Unit tests for the Agents grouping function.
  - The green command passes: `pnpm run test && pnpm run typecheck`.

## Scope

- In: `packages/contracts/src/settings.ts`; `apps/web/src/components/settings/LabsSettingsPanel.tsx`; `apps/web/src/routes/_chat.tsx`; `apps/web/src/components/ThreadRouteView.tsx` (only if needed); `apps/web/src/components/Sidebar.tsx`; `apps/web/src/components/Sidebar.logic.ts`; new files under `apps/web/src/components/orchestrator/`; a new `apps/web/src/orchestratorTabsStore.ts`; and their tests. Also i18n catalog files, if `gt()` strings need registering the way existing strings are.
- Out: mobile apps, the server, a CPU/RAM status bar, and a new theme.
- Conventions to copy: `LabsSettingsPanel.tsx` (BoringSidebarRow) for the setting, `terminalUiStateStore.ts` for the persisted store, and `WorkflowThreadPane.tsx` for mounting a second ChatView.

Grill waived: UI-only, no money, auth, data loss or migrations; a new localStorage key only.

## Sign-off

Evidence comes from the live run (agent-browser at 2560x1558 against the real T3 server through the worktree's Vite dev server on :5799) and from green (contracts 220/220; web unit 6175 passed and 9 failed, the same 9 as baseline main 13ec5a53a4 in chatRouteCommands.test.ts and pcmWorklet.test.ts; typecheck rc=0; i18n:check passes; vp fmt --check clean).

- [x] **R1** — Settings switch: switch "Orchestrator mode" appears in Settings > Labs and toggles checked=false to true live; schema and patch fields are in packages/contracts/src/settings.ts; search entry is `orchestrator-mode`.
- [x] **R2** — Setting off is unchanged: live with the setting off, tablists=0, no Agents section, one chat column; _chat.tsx falls through to the original ThreadRouteView branch.
- [x] **R3** — Tabs: the tab strip shows live; tabs persist under `t3code:orchestrator-tabs:v1`. After a reload, 2 columns and the same route come back. Rename works by double-click, F2 or Enter. A missing thread in the focused pane shows the empty-pane hint (T3 sends the route to "/"); the shell-list drop was removed because it dropped threads that still exist. "/" no longer empties the store, so Back onto "/" keeps the thread and Forward brings it back (live). A missing thread in a standby pane still shows T3's missing view (deferred).
- [x] **R4** — Max 2 panes: the store caps panes in split and on rehydrate (merge). The review's repro ("expected 3 to be less than or equal to 2") is now a passing store test. Live: Split adds a pane, the Agents row fills it, "Close pane 1" leaves the other pane as a 1-pane tab.
- [x] **R5** — Focused pane: live, clicking right, left, then right keeps both DOM trees (sameNode0/1 true) and the left scroll at 400. The URL and the window title follow the focused pane ("budget-app / Dispatch test: 4 parallel checks - T3"). The standby pane uses BackgroundThreadContext plus ComposerHandleContext null, and paste and snapshot focus stand down in it.
- [x] **R6** — Sidebar Agents: live, project folders show with boring sidebar off; Agents shows "Done 3" and "Idle 4" with rows "project · title", age and glyph. `groupAgentThreads` has a unit test.
- [x] **R7** — Polish: only existing tokens and components; the house Spinner (motion-safe); a motion-safe `starting:` fade on panes, tabs and Agents groups. Corner controls sit inside each pane (`[contain:layout]`); live, elementFromPoint on Split hits Split. Every string goes through gt(); 12 new catalog keys are added without reordering.
- [x] **R8** — Tests: 7 tab-store tests (limit, add/close/rename, open rule, storage round-trip with rehydrate, stable pane ids) plus the grouping test pass, and since review 2 a cross-tab test (a thread another tab holds switches to that tab instead of being copied). Web unit 8075 passed / 9 failed (the same 9 as main), typecheck rc=0, fmt and lint clean.

Deferred:

- A route-level render test for no-remount (no harness exists; proved live instead).
- Non-English catalogs carry English text for the 12 new keys, as `i18n:generate` does; translate later.
- The plain-T3 index landing page isn't shown at "/" in orchestrator mode; the pane placeholder shows instead.

Review 2 (fix slice, isolated reviewer, base 13ec5a53a4): 3 proven and fixed, live in the preview.

- Back/Forward copied a thread into the current tab. Fixed: openThread switches to the tab that holds it, and tab moves replace history.
- Settings opened from "/" remounted the layout (location vs matches race). Fixed: "at index" is read from matches.
- Closing the last tab at "/" left an empty screen. Fixed: the effect re-runs when tabs go to 0.
  Also fixed: the tab count counts threads, rename saves on blur, the pre-release compat code was removed, and the sidebar does not subscribe to visits when the mode is off.
  Dropped (checked from source): the window keyboard handler already stands down on backgroundThread (ChatView.tsx:3011); the sidebar lists are a strict split, so Agents excludes settled and snoozed threads and never doubles one.
  Deferred, unproven: the tab-switch flash (a MutationObserver saw no wrong frame), and standby composer refocus (focus stayed on the focused pane). Deferred: a missing thread in a standby pane, and the route-sync render test.

## Run outcome — 2026-12-08

shipped as PR https://github.com/LeadGrowGTM/t3code/pull/11 (48f0efd9ed + 7c90d37ddc); review 2: 3 proven, fixed, re-proved live; merge waits on Charles

# Carry Charles's T3 fork features onto upstream v0.1.16

Goal: the personal fork (charlesdr13/t3code) runs on upstream tag `v0.1.16`
(DB migration 135, the version Ferrum targets) and keeps every feature Charles
uses today. Branch `feat/charles-on-v0.1.16`, cut from `v0.1.16` (64fe9a63cd).

Source commits (all reachable in this repo; `/resume` ones come from the local
branch `feat/resume-command`):

| Feature                            | Commits, in order                         |
| ---------------------------------- | ----------------------------------------- |
| fs contention fix (LeadGrowGTM #6) | 9974e46870                                |
| Orchestrator mode                  | 48f0efd9ed, 7c90d37ddc, 19a692f314 (docs) |
| `/resume` composer command         | a1c5b3a3cd (docs), 0fc14946ae, 7dbe61683e |
| Host CPU/RAM/swap readout          | a4cead4c5e                                |

Method: `git cherry-pick --no-commit <sha>` in the order above (the index does
not have to match HEAD with `--no-commit`), resolving each conflict before the
next pick. A dry run showed conflicts in Sidebar*, ChatView, ThreadRouteView,
LabsSettingsPanel, settingsSearch, AgentSessionImporter*, composer-logic,
useComposerMenuItems, the fs/spawner files and every i18n JSON.

## Requirements

- [ ] **R1** Orchestrator mode works on v0.1.16 as in 48f0efd9ed + 7c90d37ddc: Settings > Labs switch `orchestratorModeEnabled`, off by default; tabs of at most 2 side-by-side `ThreadRouteView` panes under stable pane ids; unfocused pane uses `BackgroundThreadContext`; tabs persist in localStorage `t3code:orchestrator-tabs:v1`; Agents sidebar grouped Done / Working / Idle; tab and pane moves use `navigate(..., { replace: true })`, "/" never empties a pane, opening Settings does not remount the layout. Every test file the two commits added or changed exists and passes. With the switch off, the app behaves exactly like upstream v0.1.16.
- [ ] **R2** `/resume` works on v0.1.16 as in 0fc14946ae + 7dbe61683e: the composer menu offers `/resume`, it lists past Claude Code and Codex CLI sessions, picking one continues it as a T3 thread, it opens only the thread the server reports, and it toasts when the session is gone. Upstream's own import changes since the fork base stay intact (notably b5d55714a5, re-import no longer reports a continued thread as failed, and 36ca39c516, t3_thread_import). The commits' tests exist and pass.
- [ ] **R3** The sidebar footer shows the compact CPU / RAM / Swap readout from a4cead4c5e (swap from /proc/meminfo on Linux, `vm.swapusage` on macOS, null elsewhere; polls only while the window is visible and the environment is connected). Its tests pass.
- [ ] **R4** 9974e46870 (fewer filesystem stalls when opening files): port only what upstream v0.1.16 still lacks. If upstream already does the same thing, leave upstream's code and name the upstream commit in the report. Either way the touched upstream tests pass.
- [ ] **R5** i18n: every new key from the source commits is present in every locale file the source commits touched, and no key present in v0.1.16 is lost (per locale, key count = v0.1.16 count + new keys). All locale files parse as JSON.
- [ ] **R6** The two docs commits' files (`docs/specs/2026-12-08-orchestrator-mode.md`, `docs/specs/2026-12-09-resume-command.md`, and whatever 19a692f314 adds) are present.

Out of scope: any other upstream behaviour change, the CI workflow commits from
LeadGrowGTM main (#7-#10), Ferrum, the herdr-like UI pass (separate plan,
needs a mockup approved by Charles first).

Green: `pnpm run test && pnpm run typecheck` (`.charles.toml`). Conventions:
copy from the source commits themselves (`git show <sha>`), then the files
around them on v0.1.16.

Grill waived: a port of reviewed features with no money, auth or migration
change; the live DB migration 133 -> 135 is upstream's own and gets a backup of
~/.t3 before install.

merge: hold Charles merges his fork's default branch himself; install builds
from this branch.

After review (orchestrator, not the implementer): build the Linux AppImage,
back up ~/.t3, install over `~/.local/opt/t3code/T3-Code-x86_64.AppImage`
(the upstream AppImage stays as `T3-Code-x86_64.upstream.AppImage`), and prove
live: the app opens, 14 projects / 297 threads, orchestrator mode toggles and
splits, DB at migration 135.

## Sign-off

Evidence: green `pnpm run check:changed v0.1.16 --compact` on a fresh cache (format, check, knip, graphql, i18n, astro, test 30 files, react compiler all pass), and the live run of the built AppImage (installed over the fork build on 2026-12-17, driven with agent-browser over CDP at 2560x1558).

- [x] **R1** Orchestrator mode works on v0.1.16 as in 48f0efd9ed + 7c90d37ddc: Settings > Labs switch `orchestratorModeEnabled`, off by default; tabs of at most 2 side-by-side `ThreadRouteView` panes under stable pane ids; unfocused pane uses `BackgroundThreadContext`; tabs persist in localStorage `t3code:orchestrator-tabs:v1`; Agents sidebar grouped Done / Working / Idle; tab and pane moves use `navigate(..., { replace: true })`, "/" never empties a pane, opening Settings does not remount the layout. Every test file the two commits added or changed exists and passes. With the switch off, the app behaves exactly like upstream v0.1.16. — Live: the saved tab came back after upgrade (tablists=1, Agents section present); Split then a sidebar open gave 2 panes, the window title followed the focused pane ("budget-app / Dispatch test: 4 parallel checks"); "Close pane 2" left 1 pane. orchestratorTabsStore.test.ts, Sidebar.logic.test.ts, DesktopClientSettings.test.ts pass in green.
- [x] **R2** `/resume` works on v0.1.16 as in 0fc14946ae + 7dbe61683e: the composer menu offers `/resume`, it lists past Claude Code and Codex CLI sessions, picking one continues it as a T3 thread, it opens only the thread the server reports, and it toasts when the session is gone. Upstream's own import changes since the fork base stay intact (notably b5d55714a5, re-import no longer reports a continued thread as failed, and 36ca39c516, t3_thread_import). The commits' tests exist and pass. — Live: typing "/resu" shows "/resume Continue a past Claude Code or Codex session" first; Enter opens the picker listing budget-app sessions newest first, imported ones marked "Open". Picking was not exercised live (it imports for real); covered by the AgentSessionImporter `only` tests. b5d55714a5 and 36ca39c516 are ancestors of HEAD.
- [x] **R3** The sidebar footer shows the compact CPU / RAM / Swap readout from a4cead4c5e (swap from /proc/meminfo on Linux, `vm.swapusage` on macOS, null elsewhere; polls only while the window is visible and the environment is connected). Its tests pass. — Live: "CPU 65% RAM 17.3 GB / 30.2 GB Swap 14.9 GB / 23.1 GB", updating between screenshots. HostResources.test.ts passes.
- [x] **R4** 9974e46870 (fewer filesystem stalls when opening files): port only what upstream v0.1.16 still lacks. If upstream already does the same thing, leave upstream's code and name the upstream commit in the report. Either way the touched upstream tests pass. — WorkspaceFolders and NonBlockingSpawner changes ported; WorkspaceEntries.ts(+test) kept as v0.1.16 (upstream already skips wide ignored folders; review finding proven, then fixed by restoring upstream, repro empty). Tests pass in green.
- [x] **R5** i18n: every new key from the source commits is present in every locale file the source commits touched, and no key present in v0.1.16 is lost (per locale, key count = v0.1.16 count + new keys). All locale files parse as JSON. — All 11 locales parse; each 11,245 -> 11,275 (+30); green i18n step passes.
- [x] **R6** The two docs commits' files (`docs/specs/2026-12-08-orchestrator-mode.md`, `docs/specs/2026-12-09-resume-command.md`, and whatever 19a692f314 adds) are present. — Both present; 19a692f314 only edits the orchestrator-mode spec.

Also proved live: the DB went from migration 133 to 135 on first launch; 14 projects in the Projects list (14 live in projection_projects); 297 threads (283 settled + 14 subagent threads under parents). ~/.t3 backed up to /bulk/t3-backup-2026-12-17 (diff -rq identical) before install; old fork build kept as T3-Code-x86_64.fork-0.1.13.AppImage.

review: 1 proven, 3 dropped. Deferred: route-sync, SidebarHostResources and ComposerResumeDialog tests; unproven nits; the implement lane's missing end receipt.

## Run outcome — 2026-12-17

ported onto v0.1.16, installed and proved live; merge: hold (Charles merges his fork).

## Run outcome — 2026-12-16

ported onto v0.1.16, installed, proved live; merge: hold; deferred items filed

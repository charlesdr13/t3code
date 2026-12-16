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

# /resume: continue a past Claude Code or Codex CLI session in T3

Charles 2026-12-09, word for word: "can we add /resume support?"

## Goal

The thread composer gets a built-in `/resume` command. It opens a picker that lists this project's past
Claude Code and Codex CLI sessions, newest first. Picking one makes it a T3 thread that continues the
same provider session, then opens that thread. Under the hood this is the onboarding import
(`AgentSessionScanner` + `AgentSessionImporter`), narrowed to one session the user chooses.

Defaults taken without asking (Charles can overrule):

- It lists the sessions the existing scanner already returns for the project root: the last 30 days,
  including linked worktrees. That window is not widened.
- A session already in T3 shows as "Open" and goes straight to its existing thread, with no second import.
- The command lives only in the composer. No new sidebar or settings entry.

## Requirements

- [ ] **R1** — Server: a new read RPC `agentSessions.listForProject` (`{ projectId }`) returns the
      project's resumable sessions, newest first, capped at 100. Each row has `provider`, `providerInstanceId`,
      `providerSessionId`, `title`, `updatedAt`, `messageCount` (shown + omitted), the worktree branch or
      null, and `threadId` when it is already in T3 (`import:<instance>:<session>`), else null. It reuses
      `AgentSessionScanner.recentThreads` and the same completed-sources lookup `importRecentAgentThreads`
      uses; that lookup is pulled into one shared helper, not copied. `Skipped` and `Duplicate` outcomes
      are left out. Same auth scope and instrumentation as `agentSessions.scan`.
- [ ] **R2** — Server: `agentSessions.import` accepts an optional `only: { provider, providerSessionId }`.
      With it, only that session is imported (`importedCount` 1, or 0 if it was already in T3). Without it,
      behaviour is byte-for-byte what onboarding uses today. Thread id, title, messages, resumeCursor and
      runtime mode come from the existing import path, unchanged.
- [ ] **R3** — Web: `/resume` is a built-in slash item in `useComposerMenuItems.ts` next to `/model`,
      `/side` and `/clear`, available only when the thread has a project. A provider-reported `resume`
      command is hidden while the built-in one shows, the same way `/clear` is handled.
- [ ] **R4** — Web: choosing `/resume` clears the typed command and opens a picker built from existing
      T3 components (the house dialog or command-palette pattern; copy from the `/model` or
      `ComposerStashMenu` flow). Each row shows title, provider (Claude or Codex), relative time and
      branch if any. Rows already in T3 say "Open". There is a text filter, a loading state, an empty
      state ("No Claude Code or Codex sessions for this project in the last 30 days") and an error state.
      It is keyboard reachable: arrow keys, Enter and Escape.
- [ ] **R5** — Web: picking a row imports it (R2 `only`) unless it already has a `threadId`, then
      navigates to the thread with the existing thread-route navigation. Orchestrator mode then opens it
      in the focused pane through its existing route effect, with no special case. Failure shows the
      existing toast pattern and leaves the user where they were.
- [ ] **R6** — Every new user-facing string goes through `gt()`, and `pnpm run i18n:check` passes
      (regenerate catalogs the way the repo does).
- [ ] **R7** — Tests: a server test that `only` imports exactly one session, and a list test that
      covers newest-first, the `threadId` for already-imported sessions, and `Skipped`/`Duplicate`
      excluded (extend `AgentSessionImporter.test.ts`). A web unit test that `/resume` appears with a
      project and not without one (extend the existing `useComposerMenuItems` or `ComposerCommandMenu`
      tests).

## Scope

Files in scope: `packages/contracts/src/agentSessions.ts`, `packages/contracts/src/rpc.ts`,
`apps/server/src/project/AgentSessionImporter.ts` (+ test), `apps/server/src/ws.ts`, the method maps
that must list every WS method (`auth/RpcAuthorization.ts`, `observability/RpcInstrumentation.ts`,
`telemetry/FeatureUsage.ts`), `apps/web/src/state/agentSessions.ts`,
`apps/web/src/components/chat/useComposerMenuItems.ts`, the composer slash-command handler, one new
picker component under `apps/web/src/components/chat/`, and i18n catalogs. Leave the onboarding
WelcomePage behaviour unchanged. The mobile app is out of scope.

Conventions to copy: `/clear` and `/model` in `useComposerMenuItems.ts` and their handlers;
`agentSessionScan` / `agentSessionImport` in `apps/web/src/state/agentSessions.ts`;
`ComposerStashMenu.tsx` for a composer-launched picker.

Must keep working (green): `pnpm run typecheck`, `pnpm run fmt:check`, `pnpm run lint`,
`pnpm run i18n:check`, the server and web unit tests. On this branch's base, web has 9 known failures
(chatRouteCommands.test.ts ×8, pcmWorklet.test.ts ×1) that also fail on main; no new ones are allowed.

Grill waived: 7 requirements, no money, auth or migration. The new RPCs reuse existing auth scopes.

## Sign-off

---
title: "Merging upstream"
kind: process
---

# Merging upstream

How J5 advances to a new upstream T3 Code. FORK.md holds the rules this depends on and the advance steps, `fork/cases/` the integration cases and temporary patches, and the [pin log](../worklog/upstream-pin-log.md) every pin J5 has taken. This page is the checklist that stops an advance from missing something. The agents doing it are capable; use judgment, not ceremony.

## Shape

- **One PR.** The advance and every fork adaptation it forces land together, however large. It carries no new behavior of its own: J5 work it doesn't force lands in its own PR.
- **Advance onto the next release tag,** the first stable one after the pin even when newer ones exist, never a branch tip. When J5 needs an upstream commit no release has yet, advance onto a nightly tag that upstream CI passed instead, and record why in the pin log.
- **Freeze.** Record the fork head, the previous pin and the upstream SHA, and don't move the target mid-merge.
- **Start from earlier advances' leftovers.** Before any merge work, read the open sub-issues of earlier advances' parent issues, and the older "Missed upstream merge items". Take in the ones this advance makes due or possible, such as an issue that waits for "the next advance", and comment on the ones it fixes.
- **Follow-ups go under the advance's parent issue.** Each advance has one parent issue, labelled `theme: upstream-advance` and named for the upstream version, such as "Upstream advance: T3 Code v0.1.12". Everything agreed but not done in the advance PR becomes a sub-issue of it, filed when it is agreed, so the advance can be tracked and closed from one place. An item that waits on a later upstream release goes under that release's parent issue. Milestones are J5 releases, not advances.
- **Merge from the previous pin.** The pin must be an ancestor of `j5/main` (`git merge-base --is-ancestor <pin> origin/j5/main`), so git's merge base with the target is the pin. If it isn't, restore that ancestry in its own change first; the advance waits for it.
- **Land it as a merge commit** with upstream as a parent, never a squash or rebase. Either drops the link to upstream's history, and the next advance's merge base with it. Only an advance PR merges this way; every other PR is squash-merged. If `j5/main`'s ruleset doesn't allow merge commits, ask the maintainer: never squash, and never bypass the ruleset.

## Review before building

- **Real content delta:** diff the pin against the candidate and read the diff, not only the commit log. Summarize what upstream added, especially anything touching J5 areas.
- **Check the watch lists against the delta.** Test each "Watch for" line in the [upstream convergence watchlist](../product/upstream-convergence.md) and each retirement condition in the [register of divergences](../product/upstream.md) against what upstream shipped. A hit, or a partial one, becomes a decision for the maintainer.
- **Literal conflicts**, then the **breaks that merge cleanly**, which cause most defects:
  - **J5-owned code** that imports or calls upstream APIs that changed (typecheck an approximate merge).
  - **New upstream lint rules.** Upstream's rules apply to J5 code too: lint `apps/*/src/j5` and `packages/*/src/j5` against the candidate's rules.
  - **New upstream files** that carry branding or `~/.t3` / `T3CODE_HOME` paths. The `branding` case lists only files J5 already edits.
  - **New or changed user-visible copy** that says "T3 Code" or a bare "T3" (divergence D25). Run `git grep -nE "T3 Code|\bT3\b" -- apps packages native` on the candidate, rebrand what a person or an agent reads, and leave what BRANDING.md lists as unchanged. Docs keep upstream's wording. A rebranded English string gets a new translation key, so regenerate the web, mobile and desktop catalogs (`vp run i18n:generate` in each app), then run `node scripts/j5/rekey-branded-translations.ts --ref <candidate> --fork-ref <the fork's pre-merge commit>` to carry upstream's and J5's translations to the new keys; it names any string it has no translation for.
  - **New upstream MCP tools.** Review each one and decide whether agents get it, and check J5's access declarations against upstream's changes to `McpToolAccess` (FORK.md case 2). Check that `tool_search` still finds only what its caller is offered: since v0.1.12 upstream filters what it searches by each tool's own listing condition, which J5's tools declare too, so J5 carries no filter of its own (`registration.test.ts` pins what each kind of caller finds).
  - **New upstream permissions.** If upstream adds a permission to a level, check whether anything J5 offers needs it. If something does, devices paired before the advance lack it until their next new session (People AC16), so renew them for it at that advance by ending their sessions for renewal, which key-bound devices now take silently. If nothing needs it, note that in the pin log.
  - **New upstream features that need T3 Connect,** which J5 hides (divergence D40).
  - **New ways to archive a thread**, which must run the archive preflight.
  - **Upstream behavior** that crosses a J5 policy, such as resume, Stop, settle, queues or delivery.
  - **Codex fixtures and generated protocol:** take upstream's files whole.
  - **Muse and Kiro fixtures:** take upstream's `muse_transcript.ndjson` and `kiro_transcript.ndjson` files, then change "running in T3 Code" to "running in J5 Code" and "T3 Code's files viewer" to "J5 Code's files viewer" in each, to match J5's runtime instructions (FORK.md, "Advancing"). Their replays compare that text; other providers' fixtures don't, and stay as upstream wrote them.
  - **Upstream's workflows.** List the workflow files upstream added or changed since the old pin (`git diff --name-status <pin> <candidate> -- .github/workflows`), and keep each as upstream wrote it. GitHub can disable a workflow only once an event has run it or its file is on `j5/main`, so a new file with a `push` or `pull_request` trigger runs once, with J5's secrets in reach, when the advance branch is pushed or its PR opens. Read each of those before pushing the branch, so you know what that run will do; then disable it with `gh workflow disable -R Jacksondr5/j5code <file>` and cancel the run. Disable a new file that nothing runs before the merge right after it. J5 CI fails while any of them is active and does not rerun on its own, so rerun its failed jobs afterwards, on the advance PR or on the merge commit's push run. Read each change and decide whether J5's own `j5-*` workflows should take it, and record the decisions in the advance PR.
  - **Upstream code J5 doesn't use.** When J5 drops, replaces or rebrands away the only caller of upstream code, leave that code as upstream wrote it and list it in the J5 ignores in `knip.jsonc` (FORK.md case 95). Deleting it, or adding `export` to it, makes another conflict in every advance.
  - **What J5 hooks into upstream.** These merge cleanly and break silently. Each names the case that holds the seam (`vp run fork:why <case>`).
    - **Upstream adds a door, a sender or a page.** A new way to:
      - start a thread, fork or project gets J5's level check (`090-start-doors-follow-level`). That includes a door upstream moves: the sidebar's "Add project" went into its Projects picker at v0.1.12 and lost J5's check until it was put back;
      - list or run a thread's menu actions, as Cmd+K's thread actions do through `readMenu`, takes J5's menu seam there: the items narrowed by the person's level, and `archiveGate` before an archive (`021-archive-door-preflight`, `071-share-menu-entries`);
      - decide in the client whether a thread may be settled, snoozed or woken carries J5's level read beside upstream's permission, as `useThreadLifecycle.tsx` does since it computes its own (`069-narrowed-connection-scope`);
      - reach the Welcome page is gated on `useFirstRunSetupOffered` (`073-thread-people-client-fit`);
      - share by guest link is gated on `useCanShareWithGuest` (`092-hide-t3-connect-doors`);
      - send a `ServerConfig`, a lifecycle event, a shell item or a list of scheduled tasks goes through `GuestView`, and a new asset kind goes through `messageAssetLevel` (`069-narrowed-connection-scope`);
      - turn a pairing grant into a session goes through `j5TiedToPerson`, and a new way to issue, renew or end a session is recorded or wrapped the same way (`070-device-person-pairing`); a change to how a typed code is read changes `hashCredential` with it (`134-pairing-credential-person`);
      - mint a pairing credential, as `PeerClientPairing.layerIssuer` does for a client of a linked machine, records whose device it is or is refused: a credential with no person pairs a device that reaches nothing (`070-device-person-pairing`);
      - advertise a capability in `ServerEnvironment.ts` is checked against what J5 offers. Upstream's entries come after J5's spread and win, so one J5 withholds is withheld after them (`034-j5-ledger-capabilities`);
      - build the CLI's auth, make a pairing link, or tell a person to run `pair` takes `cliEnvironmentAuth`, `--person` and `--email` (`079-cli-pairing-person`);
      - add a Settings page needs nothing, because J5 shows a new page to Owners only. A renamed General, Appearance, SnapShots or Voice path is updated in `PAGES_FOR_EVERYONE` or `PAGES_FOR_WRITERS`. A mobile page drawn without `SettingsScreen` is registered through `ownerOnlySettingsRoute`. A server setting moved onto General is shown to everyone, so bring it to the maintainer (`072-settings-people-owners`);
      - write `onboardingCompletedAt` needs J5's call before it (`075-highlights-whats-new`);
      - submit a new command type needs a decision in J5's admission (`078-command-admission`);
      - write `"agent"` with `"mcp"` for something that is not an agent speaking to a thread breaks settlement: the settle rule counts such a message like a person's, so it holds a merged thread open. J5's own notices must never be written that way either;
      - ask a native question, or a rename of the Codex switches, needs J5's Crew spreads re-checked (`047-crew-seat-question-tools`).
    - **Upstream moves the code a J5 call sits beside.** The call goes with the work:
      - the timeline's entries and queue rows (`080-shared-conversation-timeline`, `104-hidden-crew-notices`, `109-platform-messages-queue`, `136-mcp-app-display`);
      - scheduled runs (`081-scheduled-run-author`);
      - message reads, search and prompt history (`091-shared-lines-off-surfaces`);
      - the diff panel's thread (`127-diff-panel-thread-ref`);
      - mobile linking's filter (`135-mobile-connect-sign-in`);
      - Metro's `.t3` ignore entry (`113-metro-ignores-test-home`);
      - the `trailing` slot of `WorkspaceAppBar.android.tsx`, which draws the Inbox bell and which `upstreamSeams.test.ts` does not cover, so look at the bar on Android (`102-mobile-inbox-bell`);
      - `fixPath` and the update's launcher (`053-agent-cli-on-path`);
      - the folders in `userCandidates` (`057-desktop-cli-launcher`);
      - every use of `pinnedRuntimePaths`, `runtimePaths`, `repointLaunchers` and the archive's executable name (`050-release-executable-name`);
      - provider turn start and turn control: every layer that builds them still receives `CrewTurnContext` (today only the effect executor), and the `CrewTurnContext.seatSession` call stays in `ProviderTurnStartService.ts`, which no test drives (`106-crew-turn-context`).

      If upstream renames a thread menu item, "Share thread…" moves to the end and `sharingMenu.test.ts` still passes, so check both menus in a browser (`071-share-menu-entries`).

    - **Upstream lists J5 relies on.**
      - `"artifacts"` stays in `RIGHT_PANEL_KINDS`, or upstream's migration drops every Artifacts tab (`033-artifact-storage-and-panel`).
      - `AUTH_SCOPE_OPTIONS` stays typed `AuthGrantScope`, so J5's `a2a:` scopes stay out of pairing (`035-machine-send-scope`, `048-peer-scope-and-capability`).
      - `clientRpcPermissions.ts`'s J5 spread stays last, and upstream's entries name no J5 method (`064-client-rpc-permission-scopes`).
      - Every J5 RPC group is in `J5RpcGroup`, `J5_RPC_SCOPES` and `J5_RPC_AGGREGATES`, and every J5 stream is in `J5EnvironmentSubscriptionRpcTag` (`058-j5-rpc-layer`).
      - `chat.find` keeps its `!previewFocus` condition (`126-artifact-find`).
      - Plain http to a `127.x` host is still accepted (`118-link-over-line`).
      - Every site that names `PeerLinks.layer` or `PeerMcpClient.layer` is given J5's link context (`serverLinkContextLayer`). A layer is built once, where it is first named, so a new site that lacks the context wins without it: links over a polling line and to a same-machine address then lose their tools half, as they did when v0.1.12 added a site for Workflows (`118-link-over-line`; D46, D49).
      - Upstream's sender note has no new case that J5's envelope skips (`130-delivery-sender-note`).
      - `featureUsage` maps no method J5's table keys (`096-feature-usage-fallback`).
    - **Homes and the service name.**
      - No read of `T3CODE_HOME` returns, the worktree home still outranks the ambient one, and the unit writer and the launcher reader name the same variable (`025-home-variable-separation`).
      - Nothing makes `t3code.service` J5's own name again (`041-background-service-name`).
    - **Upstream code J5's copies follow.** Read upstream's changes to these, and take what J5's versions should take:
      - `LinkedEnvironmentsSettings.tsx` (`122-links-settings-section`);
      - `LinkRequestDialog` (`123-link-offer-request-dialog`);
      - the `test-t3-app` skill (`068-web-testing-skill`).
- **Adopt new upstream features as shipped.** Recommend a divergence only when the feature breaks a J5 feature or a standing ruling, never as a precaution. When an upstream feature contradicts a J5 rule, relax the rule instead of adding a fork case.
- **Walk every case in `fork/cases/`.** For each temporary patch (a case with `upstream:`), decide keep, retire (upstream fixed it) or narrow, and delete each case whose `drop_when` has passed. `vp run fork:check` passes on the advance.
- **Walk the [register of divergences](../product/upstream.md).** For each entry, check whether upstream's change makes it unnecessary, harder to carry, or wrong. Bring any change to the maintainer; retiring a divergence is the default when upstream now does the job.
- **Port upstream's edits to the files J5 owns outright** (`AGENTS.md`, `README.md`, the PR template; see FORK.md) and to J5's standing agent instructions, `packages/provider-core/src/j5/orchestrationInstructions.ts` (FORK.md case 8). Keep J5's version and apply what fits. Upstream's changes to its own instruction text show up as a merge conflict in `packages/provider-core/src/server/orchestrationInstructions.ts`, where J5 deleted that text.
- **Rewrite** the [upstream convergence watchlist](../product/upstream-convergence.md).
- **Brief the maintainer, then bring the decisions.** First, what J5 picks up: the upstream features and behavior changes a person or an agent would notice, in a few lines each, including those that need no decision. Then the decisions, one at a time with a recommendation: watch-list hits, divergences, and upstream behavior that crosses a J5 policy. Default to adopting upstream and adjusting later if it proves bad.
- **Propose highlights.** From the briefing, pick what deserves a [highlight](../product/features/highlights.md): a J5 feature the advance visibly changes, and upstream features worth introducing. Smaller upstream changes can share one roundup entry. Bring the candidates with the briefing; the agreed entries are committed in the advance PR.

## Build and verify

- Set `J5_UPSTREAM_T3_CODE_VERSION` to the release the pinned code will ship as (FORK.md case 59). For a pin on upstream `main` that is the version its nightlies carry, one patch above upstream's `package.json`, not the `package.json` version.
- Typecheck every package, including the root `scripts` project, to zero errors. Run the full suites for server, web, client-runtime, shared, contracts, mobile and desktop.
- Run `vp run check:changed origin/j5/main`. Without the ref it compares a branch that merges upstream against upstream's `main`, and reports the whole fork as fork-surface growth.
- Run `vp run knip:check` to zero findings; J5 CI fails on any. Then remove the J5 `ignoreFiles` and `ignoreIssues` blocks from `knip.jsonc` and run it again. What it reports is the set of entries still needed. Put those back and drop the rest, because knip runs with `--no-config-hints` and never flags a stale ignore.
- Rehearse migrations through the production startup path (`layerConfig`), including the `statev2.sqlite` copy, then start the full isolated server on representative data. Record peak RSS through startup on the first and second boots, and check J5 table integrity.
- The release executable embeds the Node that the root `package.json`'s `engines.node` names: `apps/server/vite.config.ts` reads it and refuses to build an executable on any other. J5's `.nvmrc`, which tests run on, names the same version, so the two no longer differ in `node:sqlite`. When upstream moves `engines.node`, move `.nvmrc` and the pinned versions in `.github/workflows/j5-release.yml` (its `setup-node` and `VP_NODE_VERSION` for the executable, and the version its database startup step checks) with it, and run the database startup tests on the new version (`vp test run src/j5/persistence src/persistence src/serverRuntimeState.test.ts` from `apps/server`).
- Rerecord the server shard weights (FORK.md case 65): `node apps/server/scripts/update-test-shard-weights.ts` runs the server suite once, serially, and rewrites `shardWeights.json`. Start it with the live server's variables unset, as for a dev server.
- **Live-test the advance** with the [j5-live-test](../../../.agents/skills/j5-live-test/SKILL.md) skill. The brief covers the upstream change the advance was taken for, and each upstream behavior change that crosses a J5 policy (see "Review before building"), or says why one is left out.
- **Never touch the live install.** Run service tests with `HOME` and `XDG_CONFIG_HOME` pointed at a temp directory, and check that the live units' hashes are unchanged afterwards. `~/.j5code/userdata` is read-only.
- Update FORK.md's pin lines, `fork/cases/`, the pin log, BRANDING.md, the register, the watchlist, and the user migration guide if install or data changes.

## After merge

- Cut the release and migrate machines per the user guide.
- Check that every follow-up the review agreed on is a sub-issue of the advance's parent issue, and close or update the parent and its sub-issues.

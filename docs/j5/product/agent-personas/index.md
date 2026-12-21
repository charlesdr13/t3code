---
title: "Agent persona definition contract"
kind: spec
status: 1
---

# Agent persona definition contract

A **persona** is the current implementation of a user-authored [Role](../features/roles.md), not a second product concept. The library contains only user-authored definitions. The historical examples below describe legacy assignments; they are not added to the catalog.

## Delivery boundary

PR #75 defines the contract. Runtime delivery belongs to the dependent PRs; neither this document nor the backlog claims that the stack is merged or that every planned Role capability is complete.

This revision delivers folder discovery, definition validation, configurable definitions and instructions, environment-specific routing, immutable launch snapshots, and Settings folder/single-agent import across web, desktop, and mobile. Existing orchestrators remain responsible for activation, and a person can also choose a persona in the new-task composer on web, desktop, and mobile. Instruction editing, Role-library git controls, skill allowlists, posture controls, and drift indicators are follow-up work. The Roles feature document retains that long-term direction and labels these delivery limits explicitly.

Crew composition, Playbook steps, workflow gates, and lifecycle automation remain separate features. A persona file describes the agent; the per-task brief still supplies the work.

## User-authored library

- Settings → Agent Setup offers **Create persona**, which authors a personal persona (name, stable ID, description, markdown instructions, access level, an ordered model list) and stores it as an imported definition of the selected environment; the server supplies the remaining contract fields. It also offers one **Import** menu with **Persona file** (one YAML definition) and **Folder** (all YAML definitions, including subfolders). The selected files are copied into the selected environment, so the same flow works remotely. Up to 50 files of 64 KiB each are validated as one atomic batch.
- Imported agents can be edited in Settings: name, description, instructions, access level, ordered model entries with reasoning settings, Claude compaction per instance, and the independent-reviewer flag. Agents can propose edits to imported and folder personas through an [Owner-approved draft](#editing-in-conversation), which preserves Claude compaction settings. Any listed agent, including removed folder sources, can be duplicated into a personal agent or exported as YAML. Changes apply only to the imported copy and future launches, preserve enabled state, and reject stale concurrent edits.
- Every listed agent has an environment-local **On/Off** setting, including folder definitions. New imports start enabled; disabling prevents new launches and keeps the entry visible. Replacement imports preserve the setting; removing an import clears it. Source ids are disabled through a separate state file that never touches their files. Running tasks retain their snapshots.
- UI imports show a confirmation for existing IDs: each conflicting agent has a replacement toggle. Cancel imports nothing; Import selected imports new agents and overwrites only the selected existing definitions, including local edits, while preserving enabled state and saved tasks. Toggled-off agents are skipped throughout the import. New or changed conflicts require fresh confirmation. Duplicate IDs within a selection fail the batch. The trash action removes the imported copy and excludes any underlying source definition, without altering running tasks. Removed source definitions stay listed as **Removed** with a **Restore** action, so removal from Settings is reversible without any file. Source edits require reimporting unless the server reads that folder directly through configuration.
- A library combines imported copies with optional source folders on the selected environment's filesystem. Definitions are plain YAML files with markdown instruction content, editable and shareable through ordinary editors and git. Git is optional. Loading never clones, pulls, pushes, or executes a file.
- For directly configured source folders, each `.yaml` or `.yml` file in the folder tree holds one definition; subfolders are walked recursively in sorted order (dot-directories such as `.git` are skipped), matching the import picker. JSON and other file types are ignored there and JSON is rejected on import. Configuration selects folders explicitly; order is preserved and filenames are sorted. Duplicate ids fail the library read rather than silently choosing a winner.
- The default library folder is `personas` below the environment's state directory. An absent default folder, an existing empty folder, or an explicit empty folder list yields no source definitions; imports remain available. No bundled personas are added, and former example IDs are available for user-authored definitions.
- `<stateDir>/agent-personas.json` accepts `{ "folders": ["personas", "/absolute/team-library"] }`. Relative paths resolve from that environment's state directory. Configuration and source files are re-read at catalog requests and new activations; no restart or continuous watcher is required. Reopening Settings reads the library again. Settings → Agent Setup → **Library sources** lists and edits this file through J5 RPCs, shows each folder's existence and definition count, and, for folders inside a git checkout, the two permitted nudges (uncommitted changes, remote ahead) plus an open-in-editor action on web/desktop. The server only reads `git status`; it never fetches, pulls, or commits.
- Every new catalog entry carries an `origin` (`imported` or `folder` with the source file path), shown as a badge. Clients retain the legacy `bundled` origin for compatibility with older environments. A per-agent usage line (tasks, runs, completed/failed, mean completed-run duration, provider-reported tokens, last launch, resolved routes) is aggregated from existing thread, run, and provider-turn projections on request through `getAgentPersonaUsage`; nothing new is persisted.
- **Copy to environment** in a row's more menu reads the agent's YAML from the selected environment and imports it into another connected environment with the ordinary conflict confirmation; personal agents therefore stay environment-local by default and travel only on request.
- Invalid source files are excluded individually; Settings → Agent Setup and `j5_persona`'s list report their paths and validation reasons while valid personas remain available. Missing configured folders, malformed configuration, and duplicate ids produce a library error. A launch of an unavailable persona fails before thread creation. No missing or invalid source silently adds example personas.
- Source and imported definitions use the same validation. Historical definitions remain available only for resolving legacy assignments without snapshots; they do not populate the library or reserve IDs.

## Definition format

Each definition has:

| Field                                                  | Meaning                                                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                                   | Stable lowercase slug, such as `team-researcher`. Custom ids require no code changes.                                                                         |
| `version`                                              | Positive integer chosen by the author. Changing it communicates a revision; content is also fingerprinted, so same-version edits are detected at launch.      |
| `displayName`, `description`                           | Human-facing identity and a concise purpose.                                                                                                                  |
| `instructions`                                         | Nonempty markdown identity and operating principles, at most 32,768 characters. The spawner supplies the task brief separately.                               |
| `acceptedInput`                                        | Optional human-readable input summary; ordinary prompts and supporting evidence are allowed.                                                                  |
| `inputArtifacts`, `outputArtifact`, `artifacts`        | Retired. A definition that still carries them loads, and they are ignored; they stay part of the content fingerprint so stored snapshots keep their digests.  |
| `access`                                               | One of `read-only`, `workspace-write`, or `full-access`. Mutually exclusive with legacy `authority`.                                                          |
| `authority.defaultPolicy`, `authority.allowedPolicies` | Legacy storage. New launches map the default to one access level; the former allowed list grants no additional access.                                        |
| `modelRoute`                                           | A nonempty ordered list. Entries accept legacy `driver`/`model`/`reasoningEffort` or `instanceId`/`model`/`options`.                                          |
| `providerOverrides`                                    | Optional Claude compaction settings keyed by provider instance ID.                                                                                            |
| `independentReviewer`                                  | Optional `true` for a reviewer that should run on a model the work's authors didn't use (see [Independent reviewers](#independent-reviewers)). Absent is off. |

Files are limited to 64 KiB. Reading a definition never rewrites it. Legacy artifact values remain in stored identity but do not affect behavior. Snapshot digests are checked against their stored JSON bytes before decoding, so upgrades preserve running workers without migrating their snapshots.

New launches map `critic-review` to read-only and `critic-fix` to workspace-write; diagnostic and publication-only defaults are invalid, with a repair message naming the three supported levels. An unsupported policy only in the retired allowed list is ignored. Existing assignments retain their saved policy and human-approved runtime override. A legacy reviewer with an allowed fix policy therefore remains read-only for new launches, while its existing fix workers continue with their saved workspace access.

Read responses keep legacy authority and two-target summaries alongside the complete model list and access. A one-entry list repeats its entry only in that summary. Unavailable catalog entries omit legacy attempts; current clients read per-entry diagnostics from additive modelEntries. Older clients can read personas and continue tasks, but receive no legacy edit metadata. Create and edit requests require access, so an older client's edit is rejected during decoding before it can truncate a definition. Current editors receive the complete ordered model list. The legacy summary labels an absent provider as unconfigured and an unspecified reasoning option as Provider default; these labels are never execution selections. The full YAML export preserves the stored definition.

## Historical examples

These examples document historical assignments and are not selectable unless a user authors or imports a definition. Their operating instructions describe intended behavior, including no-commit or no-merge expectations; those words do not themselves enforce permissions.

| ID             | Display name | Description                                                         | Accepted input                                            | Authority                       | Primary route            | Secondary route           |
| -------------- | ------------ | ------------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------- | ------------------------ | ------------------------- |
| `scout`        | Scout        | Collects cited evidence into a Context Brief. Read-only.            | Evidence request or prompt                                | `read-only`                     | `gpt-5.6-terra`, high    | `claude-opus-5`, high     |
| `navigator`    | Navigator    | Turns a Context Brief into an implementation plan. Read-only.       | `ContextBrief`                                            | `read-only`                     | `gpt-5.6-sol`, high      | `claude-fable-5-1`, high  |
| `advocate`     | Advocate     | Checks a plan against product and design requirements.              | `PlanHandoff` plus Jira, Confluence, or Figma evidence    | `read-only`                     | `claude-sonnet-5`, high  | `gpt-5.6-terra`, high     |
| `skeptic`      | Skeptic      | Stress-tests a plan for feasibility, risk, and hidden scope.        | `PlanHandoff` plus repository evidence                    | `read-only`                     | `claude-opus-5`, high    | `gpt-5.6-terra`, high     |
| `builder`      | Builder      | Implements an approved handoff. Never commits or pushes.            | `PlanHandoff`, `DiagnosisHandoff`, or `ReviewInbox`       | `workspace-write`               | `gpt-5.6-sol`, high      | `claude-opus-5`, high     |
| `critic`       | Critic       | Reviews implementation; Fix Mode may apply targeted fixes.          | `CodeCompleteHandoff` plus governing handoff and diff     | `critic-review` or `critic-fix` | `claude-opus-5`, high    | `gpt-5.6-terra`, high     |
| `sentry`       | Sentry       | Reviews a diff for security, authorization, secrets, and PII risks. | `CodeCompleteHandoff` plus diff and relevant architecture | `read-only`                     | `claude-fable-5-1`, high | `gpt-5.6-terra`, high     |
| `publisher`    | Publisher    | Commits, pushes, and opens or updates a PR. Never merges.           | `CodeCompleteHandoff` plus resolved review findings       | `publish-only`                  | `gpt-5.6-terra`, medium  | `claude-sonnet-5`, medium |
| `investigator` | Investigator | Reproduces and diagnoses bugs without landing a fix.                | Bug report, Jira issue, or diagnostic prompt              | `diagnostic`                    | `gpt-5.6-sol`, high      | `claude-fable-5-1`, high  |
| `prosecutor`   | Prosecutor   | Challenges a diagnosis, its evidence, and proposed repair.          | `DiagnosisHandoff` plus available evidence                | `read-only`                     | `claude-opus-5`, high    | `gpt-5.6-terra`, high     |
| `herald`       | Herald       | Reads and classifies GitHub review feedback.                        | Pull request target and review state                      | `read-only`                     | `gpt-5.6-terra`, high    | `claude-sonnet-5`, high   |

## Model routing

1. Evaluate entries in declared order against the selected environment's provider snapshots, and select the first eligible entry. A new entry binds its exact provider instance; legacy driver entries prefer the canonical default instance, then configured order.
2. Require enforceable runtime permissions, an available/enabled/installed provider, an authenticated provider when authentication is reported, and the exact advertised model and supported declared options.
3. Skip observed quota exhaustion with a future reset. Only known gating windows count: Claude's and Codex's account-wide windows, and Antigravity's quota bucket for the entry's model (Gemini, or Claude & GPT shared); other model-scoped windows do not block an entry. Missing/no-reset/unsupported telemetry is unknown; retained exhausted observations from a failed probe still apply until their reset.
4. Report each entry with its rejection codes and effective selection when available. Exhaustion fails visibly with per-entry reasons. Each new assignment records the selected entry index; legacy route labels remain on the wire for older clients.

Declared option values must match. Options left unspecified may use provider defaults or an explicit spawn or human-approved Crew choice; the assignment retains the effective selection.

No model spelling is silently rewritten. Only a person can [switch the worker's model](#switching-a-workers-model) after launch. Importing a definition does not copy credentials or rewrite account identities for another environment. Legacy definitions and snapshots retain their stored shape; the decoder does not rewrite library files.

## Claude compaction

A persona may set either or both compaction fields for each Claude instance. For example, a coordinator can keep a longer history than workers using the same model.

```yaml
providerOverrides:
  claudeAgent:
    autoCompactWindow: "700000"
    idleCompaction: off
```

Omitted fields follow the instance on the machine running the thread. `autoCompactWindow` is a decimal string from `"100000"` to `"1000000"`, or `""` for Claude's default. `idleCompaction` accepts `onReturn`, `beforeCacheExpires`, `off` or `default` for the environment's global mode. No other provider settings are accepted.

The assignment carries the active instance's values from the launch snapshot. Changing effort or model on that instance keeps them, even outside the ordered list. Switching instances selects the new instance's values, and switching back restores the original ones. A child that inherits a model gets only its own persona's overrides, if any. Manual compaction is unchanged.

## Independent reviewers

A second review is worth more on a model that didn't write the work, so a persona flagged `independentReviewer` prefers one. It is a preference, never a block: no launch fails or waits on a person because of it.

- **Authors.** A launch can name the work's authors: `author_threads` on `j5_spawn_agent`, `authorThreads` on `delegate_task`, and `reviews` (seat or member names) on Crew seats and additions. Without them, a subagent or Peer Agent reviews its caller's thread, and a Crew seat reviews every other seat and member that isn't itself a reviewer. An author thread contributes its own models and those of its `delegate_task` children: the thread's current model, every run's, and its persona assignment's. A provider-native subagent's model isn't recorded, and an Auto model id (`auto`, `auto-smart`, or any provider's `default`) hides the model that ran, so either makes the authors partly unknown. A named thread that doesn't exist or is in another project, a `reviews` name that isn't on the Crew, or one naming another reviewer seat on the same roster (whose model is chosen only after the seats it reviews) is refused as a bad request.
- **Selection.** When the server chooses the model, entries on an author's model, matched by model id alone (a provider prefix such as `anthropic/` is ignored), move to the end of the list before every other check runs, so the first entry that can run on another model wins, and an author's model is used only when nothing else can run. That holds whoever picked the persona, an `@persona` mention or a roster card approved unchanged included. A model someone chose is kept: one the person set on the roster card, or one an agent pinned on `j5_spawn_agent`.
- **Record and brief.** The assignment's `reviewIndependence` records the outcome (`different-model`, `same-model-as-author`, or `unknown-authors`), the author models and threads, whether some authors are unknown, and who chose the model. The reviewer's first turn carries one line saying the same, so it knows when its review isn't independent. Both are decided once, at creation; reuse and later hand-offs don't revisit them.

Personas without the flag are unaffected: nothing is reordered, recorded, or added to their brief. A definition without the key keeps its content fingerprint, and an edit that leaves the flag out keeps the stored value, so an older client can't clear it.

## Blocked personas

A persona that can't launch stays blocked; it is never recreated as a custom worker to get around its limits.

- **Codes.** Every launch path (`delegate_task`, `j5_spawn_agent`, Crew seats and additions, the composer) refuses with the same code and text for the same block: `library_empty`, `persona_not_found`, `persona_disabled`, `persona_invalid` (with the definition's repair message), `models_exhausted` (one reason per entry, including an agent pick's model and access limits), and `library_unreadable`. J5's own tools return the code as the failure code; `delegate_task`'s failure codes are upstream's, so there the code leads the message as `[code]`. "No persona fits" is the agent's judgment from `j5_persona` list, not a code.
- **Escalation.** A refused launch an agent made records an escalation, and the refusal carries its `escalation_id`. A Crew member tells its Captain; the Captain, or any agent outside a Crew, asks the person with `j5_send_message` (`expect_reply`, `escalation_id`), which takes the caller's own escalations and, for a Captain, its members'. The escalation goes on a new ask, which opens its own Inbox item; a second ask carrying it while the first is open is refused, and so is a `regarding` follow-up to another ask, so J5's record stays on the ask that opened the item. On a follow-up to that ask, an id already on it is ignored. Once that ask is answered or cleared, a new ask may carry it. The Inbox item carries the server's own record of the block as data, shown in a panel apart from the agent's words. An outside agent can't ask, so its refusals record none and tell it to tell the person.
- **Allow this once, or Don't allow.** When lifting one limit, `model-not-eligible` or `access-above-caller`, lets some entry run, the ask offers **Don't allow** and **Allow this once** on web, desktop, and mobile to anyone who can write to the asking agent's thread: whoever could pick the persona there themselves can decide their agent's pick. Anyone else is refused. For a Captain asking for a member, that is the Captain's thread. **Allow this once** answers the ask with a fixed reply and grants the escalation; a text reply grants nothing. **Don't allow** answers it with a fixed reply that tells the agent the persona stays blocked, not to ask again about it or recreate it, and to do the work another way or ask how to proceed; it grants nothing and records nothing new, so a retry with `allow_once` is refused. The refusal tells the agent the same: if the person doesn't allow it, it stays blocked. The caller retries the same persona with `allow_once`, which is accepted once, for that caller and persona, and only when the launch passes with that one limit lifted. The grant is spent just before the worker is created, so it covers one launch attempt; if that attempt fails, the caller escalates again. The assignment records `pickSource: { kind: "allow-once", waived }`, and the escalation records who granted it. The persona is never edited, a later launch meets the limits again, and a grant never lets a persona onto a provider that can't enforce its access.
- **Pins.** A pinned model is a list of one: when it can't run, the launch escalates and never falls back to another entry.

## Personas on another machine

A persona launched on another J5 machine, as a delegate, a Peer Agent or a Crew seat ([cross-device](../cross-device.md#starting-work-on-another-machine)), comes from the **caller's** library.

- **Sent with the call.** The caller's server reads the persona from its own library and sends the whole definition with the launch. The other machine writes it as its own immutable snapshot and launches against it, as [Durable assignment and replay](#durable-assignment-and-replay) describes, and every later turn reads that snapshot there. Whether that machine's library has the persona, or has it turned off, plays no part, and a later edit in either library leaves the running agent alone. A persona the caller's library lacks, has turned off or can't read is refused on the caller's side, before the call.
- **Run under that machine's rules.** That machine resolves the model route against its own providers, enforces the access with its own sandbox, and applies its own Models for custom members and the link's level towards it, as it does for a local launch. Independent reviewers send their authors' models with the call, so the preference works there too.
- **Allow this once across machines.** A launch refused there for one of the two limits that can be lifted once records its escalation on that machine, and the refusal reaches the caller with the escalation and that machine's name. The caller's ask carries both, and is the same single Inbox item a local refusal is: it shows that machine's own record of the block, and **Allow this once** sends the grant from the person's client straight to that machine, with the granting person's own access there. Whoever can write to the launch's project on that machine, or to the whole server there, may grant it, checked there when the grant arrives; access to single threads in that project is not enough. The button says why instead when the client isn't connected to that machine or that access doesn't allow it. The caller's server never carries a grant over the link, since then a caller could lift its own limit. A grant never goes above the link's level or the mode of the agent that asked, a Crew seat's Captain included, so a block by either is not offered. The caller then retries with `allow_once`, and that machine spends the grant as it spends a local one, only on a launch into the project it was granted for.

## Deliverables

A persona says how to work, not what to produce. The assignment, a brief or a Playbook step, names the deliverable; a file it asks for is written with `j5_artifact` and shows up on the Artifacts page like any other requested work. A run owes no file: the server appends no artifact instructions, checks nothing at the end of a run, and sends no reminder. A Crew member reports its own result to its Captain; only a failed run adds a platform notice, with the run's error and the member's reply.

## Behavioral instructions and runtime permissions

A persona's instructions guide behavior; its one access level controls only the provider sandbox. New definitions and create/edit requests use `access`: `read-only`, `workspace-write`, or `full-access`. No allowed-policy list is written. Legacy definitions remain readable; their default maps to an access level while their allowed list grants no alternative launch mode.

| Access            | Enforcing providers     | Control                                                                                                            |
| ----------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `read-only`       | Codex, Claude           | Codex read-only sandbox with network disabled; Claude restricted read-only tools with non-interactive permissions. |
| `workspace-write` | Codex                   | Workspace-write sandbox with network disabled and no approval-based escalation.                                    |
| `full-access`     | All supported providers | Ordinary full-access runtime mode with no additional J5 restriction.                                               |

Restricted personas therefore require Codex, or Claude for read-only. Other model entries are marked in the editor and skipped at launch. Provider instruction-delivery support is a separate requirement. J5 adds no policy rules to persona instructions, only the note that platform tools remain available under every sandbox. Behavioral limits such as no commit, no push, targeted edits, or no merge belong in the visible instructions.

`full-access` is the absence of a J5 restriction, not authorization to push, merge, or write external systems; whatever the persona's instructions forbid stays an instruction. It is also the only policy under which the provider may reach the network, because the other policies disable it where the provider can (Codex). A Crew seat's explicit access choice still overrides it; a persona can delegate a subagent only to a persona whose permissions do not exceed its own. A Peer Agent started with `j5_spawn_agent` is not bounded by the caller's runtime policy, so a read-only persona's containment covers its own session, not the agents it spawns. Because any agent that can spawn (Crew members cannot) can start a persona, a persona that declares Full access can be started that way with no human step whenever the caller's harness does not ask before `j5_spawn_agent`: Claude callers in every mode, and Codex callers running with approvals off (a Full access thread, or any persona's runtime policy, read-only included). An ordinary Codex thread in an interactive mode such as Supervised still gets the harness's approval prompt for `j5_spawn_agent`, and other harnesses keep their own prompting. That is why the library marks Full access personas visibly. Crew seats still need the roster approval.

Routing and launch reject unsupported runtime policies. Resume also rejects unsupported policies on new snapshotted assignments. Historical assignments without snapshots retain the prior conservative read-only fallback where applicable. Ordinary threads without personas keep their existing runtime-mode behavior.

Critic's historical example defaults to `critic-review`; its former `critic-fix` choice does not widen new launches. Legacy diagnostic and publish-only definitions stay invalid until their author chooses one of the three access levels.

## Durable assignment and replay

A launch reads and validates the definition once, resolves the route, and atomically writes a content-addressed definition snapshot before issuing the existing `thread.create` command. The `thread.created` event records id, author version, display name, SHA-256 definition digest, authority selection, and resolved provider/model route. The snapshot stores the full instructions in the environment's `agent-persona-snapshots` directory; shell projections and WebSocket catalog responses carry references rather than copying prompts into every row.

The ordinary command receipt remains the replay boundary. A replay reuses its stored launch result rather than reading changed source. Forks inherit the assignment; provider-native children do not. Direct creation validates the referenced snapshot and route. Runtime instruction composition reads the same immutable snapshot, including after an environment restart. Source edits, removal, or source reconfiguration affect new launches only. Missing or modified snapshots cause an explicit failure, never adoption of a newer definition.

Backups and environment migration must preserve snapshots together with the event database. Projection rebuild preserves the assignment references without reading source folders. Pre-library built-in assignments without a digest remain readable through the version-1 compatibility path. This compatibility path does not accept arbitrary custom definitions.

## Switching a worker's model

A person can switch a persona worker's model; an agent can't. A worker that hit a usage limit, or that a person wants elsewhere, moves instead of being started over. An agent that wants another model replaces the worker: it starts a new one, or a Captain replaces the member on its [Crew](../features/crews.md).

- **Who.** A switch is a person's only when it arrives through a client's command path from a session that names a person (`CommandAdmission`, which marks the dispatch with `AgentPersonaModelSwitch`). Anyone that path lets send a model change on the thread may switch. Everything else is refused with a message to replace the worker: `t3_thread_configure`, an agent's message carrying a model, MCP and scheduled paths, and service sessions.
- **What is checked.** The same checks as a launch, run again: a signed-in provider offers the model and its options, and that provider enforces the persona's access. Any offered model passes, inside the persona's list or not; Models for custom members doesn't apply, because the pick is a person's. A reviewer may be switched onto its author's model. A refusal names its reason, and the worker stays on its model.
- **The record.** The assignment's model fields follow the thread's selection in the same event: `resolvedModelSelection`, `resolvedDriver`, `resolvedRoute` (`override`), `resolvedEntryIndex` when the new model matches a list entry, and `modelSwitchedBy: "person"`. The snapshot, digest, instructions, access, pick source and review independence don't change. Every client and the per-turn runtime check read the switched assignment, so a later turn on a provider that can no longer enforce the access is still refused.
- **How it runs.** A switch is upstream's model or provider change. A message carrying a new model applies it the way upstream applies any message's selection, including when a queued message starts; moving to another provider takes upstream's `provider.switch` handoff.

## Clients and activation

Settings → Agent Setup displays the selected environment's persona library, including empty, error, available, and blocked states. Web and mobile use shared presentation logic; desktop inherits web. Clients neither load server-local files nor resolve models. Local, remote, relay, and tunnel clients use the same authenticated catalog RPC.

Activation continues through the existing orchestrator launch contract. New tasks can select a persona, and Agent Setup edits its ordered model entries. A launched task shows its snapshotted display name and the model it runs on now, with the composer's model picker for switching it. Runtime activity for launched provider children stays in upstream's Lineage section and subagent cards, separate from the persona library.

Agents can also launch a persona as a Peer Agent: `j5_spawn_agent` accepts an optional `persona` id and refuses any provider, model, and reasoning pick outside that persona's ordered model entries. When the entry declares a reasoning level, the spawn must match it. Otherwise a model with a reasoning control accepts the explicitly requested level; a model with no reasoning control omits it. The resulting thread carries the same immutable assignment as a composer launch. See [agent tools](../a2a/agent-tools.md).

## Editing in conversation

Agents draft persona creates and edits, and an Owner saves them from the ask. The library belongs to the server, so a saved persona is what everyone on it runs, whatever their level or scope.

- **Read.** `j5_persona`'s `read` returns the definition as Export YAML writes it, its digest, its origin (`folder` with its file, or `imported`, which includes personal ones), whether it overrides a folder persona, and whether it is turned off.
- **Draft.** `j5_persona`'s `propose` takes `create` with an ID, name, description, instructions, access level, ordered models and optional independent-reviewer flag. An `edit` uses the same ID, the read's digest and only the changed fields. New drafts inherit the provider's Claude compaction settings. Edits preserve existing overrides. A draft cannot set or clear them. People do that in Settings → Agent Setup or in YAML. The server validates it with Settings' decoders and limits, stores it, and returns a `draft_id`, the summary the person will see, any warnings, and the next step: the ask below. It writes nothing to the library.
- **Ask.** The proposer, or as a Captain a member's proposer, asks the person with `j5_send_message` (`expect_reply`, `persona_draft_id`). The draft goes on a new ask, which opens its own Inbox item, and a revised draft goes as another new ask. A second ask carrying the same draft while the first is open is refused, and so is a `regarding` follow-up to another ask, so J5's record stays on the ask that opened the item; on a follow-up to that ask, an id already on it is ignored. J5's summary rides on the Inbox item, not in the agent's words, and shows as plain text in a **Recorded by J5** panel: for an edit, each changed field with a line diff of the instructions; for a create, the full definition; for a folder target, both override warnings. A drafted name or description with a line break is refused, so it can't fake a line of the summary. An ask carries `persona_draft_id` or `escalation_id`, never both.
- **Save.** **Save persona** is Owner-only (`j5.inbox.savePersonaDraft`, `settings:write`), on web and desktop. It refuses an ask already answered. An imported or personal target saves through the digest-checked Settings edit. A folder target saves as an environment override: an imported copy with the same id, on or off as the folder persona was, after checking the folder definition's digest; the folder file is never written. A create needs its id still free. A stale draft is refused with the reason, and the agent drafts again. Each draft saves once; a retry of the same request answers the ask again and writes nothing.
- **Overrides.** Saving over a folder persona hides later team updates to it for everyone on this server. Removing the override, then restoring the folder persona, brings the team version back.
- **Out of reach for agents.** Remove, restore, on/off, and library folders stay in Settings. Sharing is Export YAML, added to the team folder through its repository's review.
- **Save suggestions.** When the same kind of custom worker keeps coming up, the agent suggests saving it as a persona, without blocking its work and, in a Crew, through the Captain. Nothing saves without the ask, and nothing watches for repeats.

## Verification and remaining work

Focused verification covers imported ids, malformed and missing sources, duplicates, route eligibility, unsupported policies, snapshot integrity, source edits/removal, launch receipts, compatibility with old assignments, and shared client presentation. Server, contracts, and affected client typechecks accompany the focused tests. Browser and simulator verification require an explicit request.

Follow-up work: in-app git commit/push/pull (status nudges and open-in-editor ship; write operations are deliberately out of scope), skill allowlists, access-level editing (#779), and posture visibility. None is marked complete by this contract. A project's [Models for custom members](../features/crews.md) list is not a persona allowlist: a persona always runs on its own configured route, even on a model that list leaves out.

## History

- 2026-09-08 — revised after Jackson's review of [PR #75](https://github.com/Jacksondr5/j5code/pull/75) and Bryant's approval of folder loading first.
- 2026-09-24 — upstream removed the Agents right panel in the V2 advance (PR #262); handoff status and persona identity for delegated children moved to the chip beside their Lineage rows and subagent cards.
- 2026-09-24 — the J5 document is named "handoff artifact" to distinguish it from upstream's context handoffs.
- 2026-10-03 — a runtime policy means only what the provider's sandbox enforces (Jackson, [#439](https://github.com/Jacksondr5/j5code/issues/439)).

- 2026-11-03 — ordered model editing, per-entry eligibility and quota-aware new launches ([#778](https://github.com/Jacksondr5/j5code/issues/778)).
- 2026-11-06 — independent reviewer personas prefer a model their authors didn't run on, never blocking ([#782](https://github.com/Jacksondr5/j5code/issues/782)).
- 2026-11-06 — people can switch a persona worker's model; the launch route is no longer fixed for the task's life (Bastian's question on 28 Oct; [#783](https://github.com/Jacksondr5/j5code/issues/783)).
- 2026-11-06 — an agent that wants another model replaces the worker, and a Captain can replace a Crew member (Bryant; [#784](https://github.com/Jacksondr5/j5code/issues/784)).
- 2026-11-06 — a blocked persona refuses with one of six codes and escalates, and an Owner can allow one launch past one limit (Bryant; [#785](https://github.com/Jacksondr5/j5code/issues/785)).
- 2026-11-06 — agents draft persona creates and edits, and an Owner saves them from the ask; a folder persona's edit saves as an environment override (Bryant; [#786](https://github.com/Jacksondr5/j5code/issues/786)).
- 2026-11-22 — a Crew member reports its own result; only a failed run adds a platform notice (Jackson; [#1191](https://github.com/Jacksondr5/j5code/issues/1191)).
- 2026-11-28 — a persona launched on another machine, as a delegate, a Peer Agent or a Crew seat, comes from the caller's library and is pinned on that machine at launch, where it had been read from that machine's library; that machine still resolves model, sandbox and limits, and Allow this once for a refusal there is the same Inbox item, its grant going from the client to that machine (Jackson, 2026-11-28; [record](../../worklog/2026-11-28-crews-across-machines-session.md)).
- 2026-12-02 — a block on another machine is allowed by whoever can write to the launch's project there, or to the whole server there, only for a launch into that project, and never past the link's level or the asking agent's mode, a Crew seat's Captain included (Jackson, 2026-12-02; [#1285](https://github.com/Jacksondr5/j5code/issues/1285)).
- 2026-11-28 — anyone who can write to the asking thread can allow a refused persona once, not only an Owner (Jackson; [#1284](https://github.com/Jacksondr5/j5code/issues/1284)).
- 2026-11-28 — the same people can answer **Don't allow**, a fixed reply that keeps the persona blocked and grants nothing (Jackson; [#1292](https://github.com/Jacksondr5/j5code/issues/1292)).
- 2026-12-12 — Antigravity's quota bucket for an entry's model (Gemini, or Claude & GPT shared) is a gating window alongside Claude's and Codex's account-wide windows (Jackson; [#1586](https://github.com/Jacksondr5/j5code/issues/1586)).
- 2026-12-15 — a persona can set Claude compaction per instance so a coordinator and its workers can share an account ([decision](https://github.com/Jacksondr5/j5code/issues/1743#issuecomment-7759767269)).

---
title: "The agent tool surface — verb contracts"
kind: definition
---

# The agent tool surface

## Problem

An agent learns what it can do from its tools, and it reads a tool's description in the middle of its work, once, under pressure. If the description is written by whoever happens to implement the tool, the agent-facing product is decided by accident. This definition states each verb on the J5 agent surface — what it does, what it takes, what it returns, how it fails — and the description string is part of the contract, because the description _is_ the agent's experience of the product. [The substrate definition](substrate.md) decides which verbs exist; this one decides what each verb is.

## Definition

### Conventions for every verb

- **Naming**: snake_case verbs and parameters. Every tool J5 owns carries a `j5_` prefix, so none can be mistaken for a tool the harness ships itself (Claude Code has its own `SendMessage`). Upstream's tools keep upstream's names, including the ones J5 re-declares with its own description. A name without the prefix is not a tool: calling one returns the server's unknown-tool error. Threads recorded before the prefix still render, because the timeline reads both names.
- **Idempotency**: every mutating verb accepts an optional `client_request_id`. When supplied, retrying the same logical call replays the original result instead of acting twice; when omitted, each call is a fresh command. Every mutating verb's description carries its own one-clause reminder to reuse the id, because the description is the only text an agent reliably reads at call time.
- **Errors — the toolsmith rule**: a failure returns a code and a message, and the message names the _actual state_ and the _next command_, so a caller never has to discover state by failing twice.
- **Events**: every mutation commits its ledger and placement events in the same transaction as its state change; the call returns after that commit, and delivery and other side effects continue asynchronously.
- **Descriptions** are written for the agent reading them mid-turn: trigger first, distinct uses named, positive instruction over negation, and no more than the agent needs to act.

### `j5_send_message`

**Description:** "Send one durable message. To another agent, three uses: a **plain send** when you don't need a reply; an **ask** — set expect_reply=true with a one-line intent, opening an exchange the receiver owes a reply to; a **reply** — include the exchange_id from the ask you are answering, which closes that exchange. To the human, only an ask: a plain send to a person is refused — if nobody needs to act, say it in your own thread instead. An ask must open on the person's phone: for screenshots, link the PR that shows them, never a github.com/user-attachments URL or a local path. Set urgency only when asking the human. You may hold several asks with the human at once, and each new ask opens its own exchange; to add to an ask the human has not answered, set regarding to its exchange id instead, without intent or urgency, and the message appears beneath that ask. Use this tool only for participants already returned by j5_list_participants; when creating a Peer Agent, put any reply expectation in j5_spawn_agent's brief instead of sending a follow-up ask. Returns once the message is committed; delivery continues asynchronously — carry on with your work, and the reply arrives later as an incoming message. Without mode, whatever its text or intent says, a busy agent whose provider can take messages mid-turn without cancelling its tools gets it in the turn it is running, and others take it after that turn ends, each message as its own turn; so put related updates in one message rather than sending them one by one. The result's deliveryNotice says when your message will wait. intent only labels an ask. Leave mode out for updates and replies. mode=queue waits for the receiver's turn to end; mode=restart stops that turn and starts it again on your message; mode=steer also reaches an agent that takes a message mid-turn only by restarting. On some agents mode=steer can cancel the tool calls in flight. An idle receiver starts a turn on your message whichever mode you set. Attach files for an agent on this server with attachments: pending uploads from t3_attachment_prepare_upload, or files its thread already holds. A provider Subagent is not a participant and is refused. Reuse client_request_id to retry the same send safely."

| Input               | Type              | Required                             | Meaning                                                                                                                                                 |
| ------------------- | ----------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `to`                | ParticipantId     | yes                                  | A recipient listed by `j5_list_participants`; a person accepts only an ask                                                                              |
| `message`           | string, non-empty | yes                                  | The body; the envelope adds sender identity, project and a remote server                                                                                |
| `expect_reply`      | boolean           | no                                   | Opens an Exchange (or, between agents, joins the open one); requires `intent`                                                                           |
| `intent`            | string            | with `expect_reply`                  | One-line summary shown wherever the Exchange is listed                                                                                                  |
| `urgency`           | Urgency           | when opening an Exchange to a person | How soon the answer is needed                                                                                                                           |
| `regarding`         | ExchangeId        | no                                   | Follow up on an open Exchange you opened with this person; the message joins it                                                                         |
| `exchange_id`       | ExchangeId        | no                                   | Marks this send as the reply that closes that Exchange                                                                                                  |
| `escalation_id`     | string            | no                                   | Only on a new ask to a person: a refused persona launch, the caller's or a member's; an id already on the `regarding` ask is ignored                    |
| `persona_draft_id`  | string            | no                                   | Only on a new ask to a person: a persona draft, the caller's or a member's; never with `escalation_id`; an id already on the `regarding` ask is ignored |
| `client_request_id` | string            | no                                   | Reuse to retry safely                                                                                                                                   |
| `mode`              | SendMode          | no                                   | `queue`, `steer` or `restart`: how it lands on a mid-turn agent; left out, upstream's `auto` (see Landing)                                              |
| `attachments`       | attachment list   | no                                   | One to eight files for an agent on this server                                                                                                          |

**Landing.** `mode` carries upstream's own words and meanings for a send into a thread. Left out, it is upstream's `auto`, the ordinary delivery: a busy receiver whose provider can take a message mid-turn takes it into its running turn, and others take it after the turn ends, as a turn of its own; it also waits whenever anything is already queued for the receiver, and when a steer would interrupt the receiver's running tools, as Cursor's does ([divergence D51](../upstream.md)). A Claude receiver reads a mid-turn message once its running tool calls finish. `queue` waits for the receiver's turn to end, on a peer server too. `steer` joins the receiver's running turn, by interrupting and restarting it on a provider that can take a message no other way. `restart` interrupts that turn and restarts it with the message. A receiver with no running turn to steer or restart, or one whose provider can do neither, takes the message as any other: an idle agent starts a turn on it and a busy one queues it. `steer` and `restart` are writes to the receiver's thread, so upstream's rule applies and the receiver may not run with broader permission or interaction modes than the sender; an ordinary message has no such check, including one the receiver takes mid-turn. The check runs when the message is sent, and the sender's limit is kept with the message so that upstream checks it again at delivery, in case the receiver's modes were raised in between; a message refused then, or one whose target turn has just ended, waits for the turn.

**Landing on a peer server.** `steer` and `restart` reach an agent on a peer server too. The sender's server cannot see that agent's modes, so the sender's limit crosses with the message and the peer server applies the rule when the message arrives: an agent above the limit refuses it, and the sender gets the not-delivered notice with that reason and can send again without `mode`. A server advertises that it lands a message as asked; a peer server that does not, because it runs an older J5, would queue the message and say nothing, so the tool refuses the send in its result. Attachments still reach an agent on this server only.

**Attachments.** Each is a pending upload from `t3_attachment_prepare_upload`, or an attachment the receiver's thread already holds. They are claimed into the receiver's thread before the message is committed, and released if the send is refused before anything is committed (an unacceptable sender, receiver or request). A storage failure leaves the claims in place, because nobody knows then whether the message was committed. A person and an agent on a peer server take no attachments. This replaces J5's own version of `t3_thread_send_attachments`, which sent a thinner message through the same ledger: no ask or reply, no retry key, no landing choice.

**Result:** the message id and the Exchange's state. A new ask to a person also carries `ifAnsweredInThread`, which tells the agent to withdraw the ask with `j5_clear_own_ask` and its `exchange_id` if the person settles it in the agent's thread instead of the Inbox; a follow-up joined with `regarding` does not repeat it, and an ask carrying `escalation_id` or `persona_draft_id` omits it, because only its Inbox button acts on it. When the receiver is an agent on this server and the message will wait, the result also carries a `deliveryNotice`. Behind a turn the receiver will not take it into, the notice states how many messages are waiting for it, how many of them are the caller's, that each will run as its own turn, and the receiver's thread, where the caller can edit or cancel its queued message with `t3_queue`. A message to an agent stopped on a usage limit always waits until the agent continues. When the message waits on that limit, or on the receiver's held queue or failed worktree setup, the notice says it runs, in the order it was sent, once a person resumes or continues the receiver, or at the reset time when upstream continues it automatically, and that it should not be sent again. The notice is measured as the message is sent; a sender is not told when a receiver's queue is held later. When the recipient lives on a peer server, the result also names that server. When that server is offline, the result says the message is waiting for the recipient and when the server was last available, and its wording names the server: "Recorded. <B> is on Laptop, which is offline, last available 3 h ago; it receives this when Laptop is next available." A recipient on this server adds nothing; one on an online peer server adds only that server's name.

**Rules.** A message to the caller itself is refused. A message addressed to an [outside agent](index.md#participants) is refused for every sender, because nothing can be delivered to one. A send to a person that is neither an ask nor a follow-up is refused; a person never opens an Exchange, so there is nothing for an agent to reply to. Between agents, a further ask to a peer that already holds an open Exchange from the caller joins it as a follow-up. To a person, a further ask opens a new Exchange and a new inbox item unless it names an open one in `regarding`, in which case it joins that Exchange and is shown beneath the original ask. An ask to a person without an urgency is refused. An outside agent sends a plain message only, so `expect_reply`, `exchange_id`, `regarding`, `intent` and `urgency` are refused from it, and so is a person, who takes only asks. It reaches agents on this server only: an agent on a peer server and an id the server does not know are refused. A thread caller's receiver is held to the caller's permission modes only for `steer` and `restart`. An outside agent's receiver is held to the level the sign-in was approved at on every send, one that asks for no steer or restart included. The level is checked when the message is sent, not when it lands. An outside agent's message is recorded in the receiver's project, and its result carries no `deliveryNotice`. Attachments work the same for every sender.

**Errors**, each naming the actual state and the next command: the caller is not a participant (a provider Subagent or a deleted thread); the recipient is not addressable (pointing at `j5_list_participants`); the recipient is the caller (naming the caller's own id, and `schedule_task` for a future trigger to oneself); an ask without an intent; a send to a person that is not an ask (naming the legal move and the own-thread alternative); an ask to a person without urgency; an `exchange_id` or `regarding` that is unknown, already closed, or not the caller's (naming the Exchange's actual state); `regarding` sent to an agent, or with `exchange_id`, `intent` or `urgency` (naming what to change); `exchange_id` on the caller's own ask to a person (pointing at `regarding`); `escalation_id` or `persona_draft_id` with `regarding` to an ask it isn't on (pointing at a new ask); an `escalation_id` or `persona_draft_id` already on an open ask (naming that ask, and `regarding` or `j5_clear_own_ask`); a first message to a participant on a peer server whose address book cannot be read, or that has not polled yet (naming that reason). For an outside agent: anything but a plain message (naming a retry without those fields); a person, a peer server's agent or an unknown id (naming the legal move); a receiver that runs above the approved level (naming the level). For every sender: a message addressed to an outside agent (saying nothing can be delivered to it).

**Events:** message and Exchange events in the ledger; delivery receipts follow asynchronously.

**Not delivered.** When the recipient's server refuses a message, or the message is cancelled before it was delivered, the sender gets a platform notice saying so, naming the recipient, its server and the reason: "Your message to <B> on Laptop was not delivered: Laptop refused it; the recipient is archived or does not accept messages from this sender." The reason is the platform's own words for each refusal it knows; any other is quoted on one line as what the server said. Removing a peer server cancels everything still waiting for it, with the reason that the server is no longer peered; for a message the server may already hold, the sender is told it may not have been delivered: one a polling server had already picked up, or one sent directly whose answer never came back. A refused ask also ends its Exchange: the same notice says so, the Exchange is dropped as refused rather than as an archive, and the sender owes nothing and should not retry it.

### `j5_list_participants`

**Description:** "Your address book, one project at a time: the project's agents, and the human, with the display name to recognize them by, the participant_id to address them with, the project_id and project_title that place them, and what each accepts (messages, exchanges, urgency). Leave project_id out to list your own project; pass another project's id, from t3_project_list, to list that one. People appear in every listing. Results come a page at a time: your own row first, then the people, then agents with the most recently active first. Narrow a listing with name_contains, or with settled=true or settled=false for settled or active agents. If this server is peered with others, each row also carries `server`: the name of the server the participant lives on, and whether it is this one (`local`), and the result names every server in `servers`; pass a peer server's name as server to list that server's agents instead of this one's. When you're told to message someone by name or role, resolve them here first. Your own row is marked self=true and its project_title is the project you work in; it cannot receive messages or open exchanges from you — use schedule_task if you need a future trigger for yourself. Provider Subagents are not participants: they do not appear here and cannot be messaged. Archived agents are hidden by default; set include_archived=true to see them with archived=true. They cannot receive messages or open Exchanges. The roster changes — after you spawn, archive, unarchive, or delete an agent, call this again instead of reusing a stale listing."

| Input              | Type      | Required | Meaning                                                                  |
| ------------------ | --------- | -------- | ------------------------------------------------------------------------ |
| `project_id`       | ProjectId | no       | The project to list; the caller's own when omitted                       |
| `server`           | string    | no       | A peer server's name, to list its agents; this server when omitted       |
| `name_contains`    | string    | no       | Keep agents and machines whose display name contains this text, any case |
| `settled`          | boolean   | no       | `true` keeps settled agents, `false` active ones; both when omitted      |
| `include_archived` | boolean   | no       | Also list archived agents, each marked `archived`; default off           |
| `cursor`           | integer   | no       | Where the page starts; the previous page's `next_cursor`                 |
| `limit`            | integer   | no       | Rows in the page, 1 to 100; 50 when omitted                              |

Read-only; no events.

**Scope and paging.** A listing covers one project and follows the pattern of upstream's own listing tools (`t3_thread_list`): an offset cursor, a capped limit, optional filters, and pages read from current state, so they can shift between calls. The caller's own row comes first, then the people, then agents with the most recently active first. The caller's row and the people are kept whatever the filters say. The result carries `next_cursor` (null on the last page) and `total`, the number of rows that match. A project that does not exist is refused, and one that exists with no thread in it yet lists its people and no agents; `settled` with `server` is refused, because a peer server does not report it. An outside agent may list whatever level it signed in at, read-only included. It has no project and no row of its own, so it must pass `project_id` and no row is marked `self`. Its listing reports what it can do: an agent accepts a message and no Exchange, and a person and a peer server's agent accept nothing. Outside agents are never listed.

**Result rows:** `display_name` (the agent's thread title, or the Role name once Roles exist), `project_id` and `project_title` (on the self row, the caller's own project), `participant_id`, for an agent its `thread_id` (the id upstream's thread tools take, such as `t3_thread_interrupt`) and its `link` (the thread link upstream's tools return, naming the machine the thread lives on, for mentioning it verbatim), the participant kind, `self`, `archived`, `can_receive_message`, `can_open_exchange`, `accepts_urgency`, plus `provenance` (spawned by whom, forked from what, unrecorded, or not applicable for a person) and `placement_parent_id`. A person's row reports that it cannot receive a plain message and can be asked. A machine participant's row carries kind `machine`, its registered name as `display_name`, provenance `not-applicable`, and reports that it can receive nothing and open no Exchange. An archived agent's row, when requested, reports that it can receive nothing. A peer server's agents are listed when `server` names it, with the people; this server's agents are not in that listing. Server names are not unique: a name a peer carries always selects that peer, this server's own name included, and this server's agents are the listing with no name. Once this server has a peer, the result names every server in `servers`, and every row carries `server`: its `name`, `local` (true for this server), and, for a participant on a peer server that polls this one, `available` and, once that server has polled, `last_available_at`. Nothing measures a peer server this one sends to directly, so its rows carry neither; a server with no peers omits the field. A peer that could not be read is reported as unread in the result rather than omitted, and the rows of a peer server that polls are its last snapshot, kept while it is offline. Provenance and placement are carried for callers and the UI; they are not part of the description's pitch.

### `j5_spawn_agent`

Agents have two ways to get help: a helper that reports back to them (their provider's own subagent, or a delegate from `delegate_task`) or members on a Crew (`j5_propose_crew`, `j5_request_crew_member`). `j5_spawn_agent` serves neither. Its description keeps it for a Peer Agent or standalone agent the person explicitly asks for, and for callers that name it, such as an outside agent or a skill; when nobody asked for one it says to use a subagent or a Crew. Nothing a caller depends on was removed.

**Description (contract):** "Use this when the user explicitly asks for a Peer Agent or a standalone
agent they will talk to, or when an outside agent or a skill you are following names it. When nobody
asked for one, it is not a way to get help with your own work: create a subagent (your native
Subagent tool, or delegate_task) or put members on a Crew (j5_propose_crew). Spawn a Peer Agent: a
full-citizen teammate with its own top-level thread, starting on your brief as its first turn. It
joins your project unless you name another with project_id or set scratch for none, and records you
as its immutable spawner; in your own project it is placed under you. It is addressable the moment
this returns. To start it on another J5 machine, set environment_id to one from t3_environment_links
and name a project there with project_id (t3_project_list with that environmentId) or set scratch; it
needs a Full access link and peering, that machine's rules and models apply, and the result names its
server. In your brief, tell the new agent what it should do first and whether it should reply
to you. Without a persona, choose provider and model for the work in the brief, and reasoning if the
model has a reasoning option; see orchestrator_capabilities for what's available. To run a persona
from j5_persona list, set `persona` to its id: the spawn gets that persona's instructions and
access level, and the server chooses from its ordered model entries when you omit provider, model,
and reasoning; set them only to pin one of those entries. For a persona marked independent_reviewer,
leave the model out so the server can prefer one that didn't write the work, and name the threads it
reviews in author_threads when that is not your own work. A persona the user named with @persona:ID
in the message that started this turn runs as saved; one you pick yourself must be within the access
you run with, on an entry the project's Models for custom members checks. A refused persona stays
blocked and its refusal gives a code and an escalation_id: never recreate it as a custom worker or
plain agent to get around its limits. Escalate it instead, and retry with allow_once only after it
is allowed once. Without a persona it runs in your permission and interaction modes, or in
narrower ones you set with runtime_mode and interaction_mode. Without a persona its model and
reasoning level must be ones the project's Models for custom members lists allow; an ineligible one
is refused with the eligible ones. Attach files to the brief with attachments. Choose its workspace
every time (see the workspace field). A new worktree is prepared after this returns, and the agent
begins once it is bound, possibly while the project's setup script is still running; if preparing it
fails, the agent's thread shows why, and it is not retried. Reuse client_request_id to retry the
same spawn safely; reusing it with any change to the request is refused, so use a fresh one for new
work."

| Input               | Type                                  | Required | Meaning                                                                |
| ------------------- | ------------------------------------- | -------- | ---------------------------------------------------------------------- |
| `brief`             | string, non-empty                     | yes      | The first-turn prompt the new agent starts with                        |
| `title`             | string, non-empty                     | yes      | A short name for the agent: its thread title                           |
| `persona`           | persona id from `j5_persona` list     | no       | Persona spawn: the child carries that persona's                        |
|                     |                                       |          | immutable assignment (SP3 below)                                       |
| `author_threads`    | thread ids                            | no       | Only for an independent reviewer persona: the                          |
|                     |                                       |          | threads it reviews; the caller's by default                            |
| `allow_once`        | escalation id                         | no       | Retries a refused persona launch a person allowed                      |
|                     |                                       |          | once ([blocked personas](../agent-personas/index.md#blocked-personas)) |
| `provider`          | id from `orchestrator_capabilities`   | without  | Chosen per task — no inherit default (Jackson,                         |
|                     |                                       | persona  | 2026-08-29: inheriting is wrong more than right).                      |
|                     |                                       |          | With `persona`, omitted to let the server choose                       |
| `model`             | id from `orchestrator_capabilities`   | with     | Chosen per task                                                        |
|                     |                                       | provider |                                                                        |
| `reasoning`         | option from capabilities descriptors  | if the   | Chosen per task. Required only when the model has                      |
|                     |                                       | model    | a reasoning option                                                     |
|                     |                                       | has one  |                                                                        |
| `workspace`         | `{type: "shared"}`, `{type: "root"}`, | yes      | Where the agent works; see Workspace below                             |
|                     | `{type: "worktree", base_ref,         |          |                                                                        |
|                     | branch?, start_from_origin?}`, or     |          |                                                                        |
|                     | `{type: "existing_worktree",          |          |                                                                        |
|                     | worktree_path}`                       |          |                                                                        |
| `project_id`        | project id                            | no       | The project the agent joins; the caller's own                          |
|                     |                                       |          | when omitted. An outside agent has none, so it                         |
|                     |                                       |          | passes this or `scratch`                                               |
| `scratch`           | boolean                               | no       | No project: upstream's "No project" project and a                      |
|                     |                                       |          | folder of the agent's own                                              |
| `runtime_mode`      | permission mode                       | no       | Not broader than the caller's; not with `persona`                      |
| `interaction_mode`  | interaction mode                      | no       | Not broader than the caller's                                          |
| `attachments`       | attachment list                       | no       | One to eight pending uploads for the brief                             |
| `environment_id`    | a linked J5 machine's environment id  | no       | Start the agent on that machine; this one when                         |
|                     |                                       |          | omitted (On another machine, below)                                    |
| `client_request_id` | string, non-empty                     | no       | Supply and reuse to make retries safe                                  |

**Rules.** The new agent is an ordinary root-lineage thread created through upstream's creation seam, never through delegation. It is created in the caller's project unless the caller names another with `project_id` or sets `scratch`, and it joins that project's ledger. An [outside agent](index.md#participants) has no project, so it passes one of the two on every spawn. These are what upstream's own launch tool offers and J5's lacked (Jackson, 2026-10-11). In another project the caller is still recorded as the spawner, but the placement tree is one project's, so the agent is a root there and stays at the top level of the sidebar. An outside agent is in no project's tree, so every agent it starts is a root, with the outside agent's `outside:` id recorded as its spawner. Without a persona the agent runs in the caller's permission and interaction modes, or in ones the caller chose, which may be no broader than the caller's own. Without a persona its model must also be one the project's [Models for custom members](../features/crews.md) list allows, the project being the one the agent joins. The check runs before anything is created and only on a first attempt, so a retry that finds its agent already created is not held to a list saved since; a refusal names the model, the project and the setting and lists the eligible models. For an outside agent the caller's modes are the level its sign-in was approved at, and a read-only sign-in spawns nothing. A persona's policy sets its permissions, and who picked the persona sets its limits (Bryant, 2026-11-06; #781). The person picked it when the message that started the caller's current turn was typed by a person (web or mobile) and names it in an unquoted `@persona:ID`; then it runs as saved. Otherwise the caller picked it: its access may be no broader than the caller's effective sandbox (the runtime mode the caller's thread actually runs with, or its persona's policy), and its pinned entry must be one the project's Models for custom members checks. An outside agent's pick is always its own, held to its approved level, because that level is a promise the approval page makes about an agent the person does not watch. Either caller may still choose a narrower interaction mode for a persona. A retry finishes the agent its first attempt created, in the modes it was created with, so it is refused when those are now broader than the caller's own; a caller's modes can be narrowed between the two. A persona retry is not refused by this check, for a local caller or a linked outside agent. An outside agent's retry keys belong to its sign-in, whose level never changes. `attachments` are pending uploads, claimed into the new thread once it exists and carried by the brief. Placement and provenance are recorded atomically with creation; then the brief starts as the first turn. The new agent's first turn also states its own participant id and project as platform-provided facts, beside the brief and never inside it. When an outside agent started it, those facts name the outside agent by its label and say that `j5_send_message` cannot reply to it. Without a persona, provider and model are required and explicit, and so is reasoning when the model has a reasoning option: a select option such as `effort` or `reasoningEffort`, not a boolean such as `thinking`. A model with no reasoning option runs on its provider's defaults, and its model is still held to the project's list; it has no level to check. Passing reasoning for such a model is refused rather than dropped, naming the options it does have, and omitting it for a model with a reasoning option is refused, naming the levels. A Role's allowlist constrains the choice and an out-of-list pick is an error naming the Role, never a silent default. The brief carries the task and the reply expectation; the spawner does not follow a spawn with a reply-expected `j5_send_message` — that form is for later work owed by an existing participant. Selection guidance and brief-writing conventions live in the [Spawning Guide](../features/spawning-guide.md).

**Workspace.** The spawner chooses where a Peer Agent works every time; there is no default, because the spawner knows whether it is starting a reviewer that must see uncommitted work, a builder that must not collide, or a scout that can't collide at all (Jackson, 2026-10-03). `{type: "shared"}` is the caller's own checkout and branch, and asks nothing of git; it is refused for an agent that joins another project, and for an outside agent, which has no checkout. `{type: "root"}` is the project's main checkout, upstream's name for it, and the only choice with `scratch`. As upstream's launch does, a main-checkout thread in the "No project" project gets a fresh folder of its own, whether the caller set `scratch` or named that project by its id. `{type: "worktree"}` is a new worktree from `base_ref`, which is required and must resolve to a commit (with `start_from_origin`, an already fetched origin copy counts; the spawn checks this without fetching, and preparation does the fetch); a `branch` that already exists is refused. `{type: "existing_worktree"}` is one of the project's git worktrees other than its main checkout, named by path; the agent works on the branch git has checked out there, and any other path is refused with the valid ones listed. A choice that needs git is refused when the repository can't be read, before anything is created. A new worktree's thread is created unbound, with its registration and placement committed, so `j5_spawn_agent` returns as soon as the agent is registered and its brief accepted, not once the worktree is ready. Upstream's ThreadLaunch then creates the worktree, names a temporary `j5code/<hash>` branch and renames it from the brief in the background, and holds the brief as a preparing run until the worktree is bound and the project's setup script has started. The setup script is awaited first only when it is set to finish before the agent starts (`async: false`); otherwise the agent may begin while it is still running. If preparation fails, the agent's thread shows the failed preparation, as any upstream launch does; it is not retried or retired, and the spawner is not told. The agent is then unbound, which upstream reads as the project's checkout, so a later message to it runs there, where every Peer Agent worked before workspaces existed. J5 doesn't guard this upstream behaviour: in Jackson's install, 3 of 61 preparations failed, all on the first day, and none was messaged again (Jackson, 2026-10-06). A shared checkout or an existing worktree binds at creation, so its brief starts at once. A `client_request_id` is bound to the whole request it was first accepted with, before anything is created, and the binding survives a restart. A retry with any change, including another workspace, `base_ref` or `worktree_path`, is refused, naming the agent the first attempt created; new work needs a fresh `client_request_id`. A request refused before it is accepted, such as one with duplicate attachment ids or an unusable workspace, binds nothing, so it can be corrected under the same key. A retry of a spawn from before request binding binds its first retry when the workspace type matches its accepted create receipt, and is refused otherwise; later request changes under that key are refused. A second start for the same thread while one is in flight is refused with a retry instruction, so two concurrent retries cannot both create it. An existing worktree is looked up in upstream's ref listing, which refreshes every few seconds, so one created moments ago may be refused once; retry in a moment. Closing or archiving a Peer Agent never removes its worktree.

**On another machine.** With `environment_id` naming a linked J5 machine, the Peer Agent starts on that machine, in a project there that `project_id` names (from `t3_project_list` with that `environmentId`) or with `scratch`. The caller's server calls that machine's `j5_spawn_agent` over the link and names the caller as the spawner; the other machine accepts a named spawner only from a link session. There the agent is registered like any spawn, its spawner recorded the way an outside agent's is: the agent is a root of its project, and archiving either one leaves the other alone. Its first turn carries the same facts as a local spawn and names the spawner's server, so it can reply with `j5_send_message`. The caller's own checkout is refused, as for any other project. The other machine applies its own rules: its Models for custom members, its persona library and models, and the level of the link, which caps the spawn as an outside agent's level does; the caller's server also sends the caller's own access, and the other machine caps the spawn at the narrower of the two. A persona there never runs above the link or the thread it is asked from, a person's pick included, and one broader is refused, naming the level (Jackson, 2026-11-27). One `client_request_id`, scoped to the caller, makes a retry safe across both machines, so an answer lost on the way back never starts a second agent. Before the call returns, each machine records the route to the other's participant, so the caller can message the new agent at once and the agent can reply, even when one of them polls. This needs a Full access link, so the agent can use J5's tools there, and peering, so the two can talk. The other machine must run a J5 release that can do this; a spawn towards an older one is refused, naming it. Pending uploads and the caller's own checkout stay on the caller's machine. A persona blocked on the other machine is asked about here and allowed there ([across machines](../agent-personas/index.md#personas-on-another-machine)); the retry's `allow_once` goes with the call, and is refused towards a J5 release that can't take one. An outside agent has no agent to name as the spawner and no way to hear a reply, so it starts agents on its own machine only.

**Result:** the new agent's `participant_id`, `thread_id` and `link`, the `run_id` its brief started (null if the thread could not be read), its `project_id` and `project_title`, and its placement with the caller recorded as spawner: under the caller in the caller's own project, and with no parent in another, on another machine, or when the caller is an outside agent. An agent on another machine also carries the `server` it lives on, as an address-book row does.

**Errors**, each naming state and next command: the caller is a provider Subagent; the caller's membership is missing or ambiguous; the caller's project ledger cannot be read; the caller sits in a Crew (naming its Captain as the escalation and `delegate_task` for its own delegates; only a Captain grows a Crew, through the gate); the chosen workspace can't be used (a path that isn't one of the project's worktrees, a `base_ref` that doesn't resolve, a `branch` that exists, an unreadable repository); the model or its reasoning level, with no persona, is off the project's lists of models for custom members; the `client_request_id` is bound to a different request, or a start for it is already in flight; creation failed. On another machine: an `environment_id` that names no linked J5 machine (naming `t3_environment_links`), a link below Full access, a machine this server is not peered with, or one it cannot reach now (`peer_unreachable`, naming the machine); no `project_id` and no `scratch`; the `shared` workspace; attachments; `allow_once` for a machine whose J5 can't take it; an outside agent as the caller. A refusal on the other machine keeps its code and names the machine. For an outside agent: no `project_id` and no `scratch` (naming `t3_project_list`); the `shared` workspace (naming the three it may choose); a persona whose policy is broader than the approved level (naming the level, and a persona within it or a new sign-in at a higher level).

**Events:** participant joined, placement created.

**Persona spawn:** the persona's ordered model entries are the allowlist SP3 describes. With provider, model and reasoning omitted, the server chooses the first entry that can run, as `delegate_task` and Crews do; an independent reviewer persona prefers an entry on a model its authors didn't run on ([personas](../agent-personas/index.md#independent-reviewers); #782). A pinned provider instance and model must match an entry, and any declared reasoning level must match the requested level. An entry without a declared reasoning level accepts an explicitly requested supported value; models with no reasoning control omit it. Other declared model options are carried into the assignment. Unsupported or limited entries refuse without creating a child or silently selecting another entry. Legacy driver-wide targets remain supported. The matching entry becomes the child's immutable persona assignment, with its index, snapshot and digest, and its authority policy sets the child's runtime mode. The child's permissions
come from its own persona's policy. A persona the spawner picked itself may not be broader than the
spawner runs with; one the person picked with `@persona:` may (see Rules). An agent under the cap can
still ask a full-access peer to spawn for it: that is the peer's own pick, and it is accepted rather
than guarded. Disabled, removed, and unknown personas refuse before creation.
A plain spawn without `persona` is unchanged and inherits the parent's runtime mode as before.

### `t3_thread_interrupt` — stopping an agent

Agents stop another agent with upstream's `t3_thread_interrupt`, which J5 registers with one rule of its own. It is addressed by `threadId`, like every upstream tool that acts on a thread; an agent's `thread_id` is on its address-book row. `j5_stop_agent` is retired: once upstream gave interrupt a full Stop, the only thing J5's tool still added was the Captain's rule below.

**Description:** upstream's, as upstream ships it.

| Input             | Type     | Required | Meaning                                                                  |
| ----------------- | -------- | -------- | ------------------------------------------------------------------------ |
| `threadId`        | ThreadId | yes      | The thread to stop                                                       |
| `stop`            | boolean  | no       | `true` stops the thread as its Stop button does; otherwise only its turn |
| `runId`           | RunId    | no       | Without `stop`, the run to interrupt; the newest running one if omitted  |
| `reason`          | string   | no       | Recorded with the interrupt                                              |
| `environmentId`   | id       | no       | A linked machine, to stop a thread there                                 |
| `clientRequestId` | string   | no       | Reuse to retry safely                                                    |

**Result:** upstream's: whether an interrupt was requested, there was no active run, or the run had already ended. An interrupt acknowledgement and an observed terminal run state are separate facts; the tool never claims a turn stopped merely because interruption was requested.

**Rules.** Without `stop`, interrupt ends the running turn and the next queued turn starts. With `stop: true` it is upstream's Stop. Besides interrupting the turn, it holds the turns queued behind it, ends the thread's pull request watches and stops the tasks it delegated, so a message already queued for a stopped agent waits until a person resumes its queue or the next message is delivered to it. Upstream would start that next message at once and leave the held ones waiting; J5's delivery resumes the queue instead, so messages run in the order they were sent, with no exception for the agent that did the stopping (Jackson, 2026-10-12). Upstream does not continue a stopped run after a restart. Interrupt follows upstream's rule for a write to another thread: the target may not run with broader permission or interaction modes than the caller, so an agent in a narrower mode asks the target's Captain or the person. J5's one rule: a Captain stopping a seat of its own Crew is exempt, as it is for `j5_stop_crew`. An outside agent may stop an agent under the same rule, measured against the level its sign-in was approved at; it is never a Captain, so it has no exemption. A caller's runtime policy never gates `j5_stop_crew` or `j5_archive_crew`: a read-only persona may run them, because identity (the Captain, its own Crew) and the human's confirmation token are the gates, and the sandbox guards the workspace rather than the platform's verbs (Bryant, 2026-09-14); `j5_stop_crew` and `j5_archive_crew` are refused to an outside agent. Stop and archive are single-target; the unit cascade belongs to Crews, which stop and archive as units through their own verbs.

**Amendment (Jackson, 2026-08-29):** the A6 build cascaded over the placement subtree; that blast
radius makes the tool less useful, so stopping and thread archive are single-target. The
unit-cascade concept already has its home in the crew rulings (2026-08-21: crews spawn and archive
as units) — `j5_stop_crew`/`j5_archive_crew` arrive with Crews, and the A6 `PlacementCascadeService`
survives as their engine (a cascade of one is its degenerate case).

## `t3_thread_organize` — archive and restore

Use `action: "archive"` with an agent's `threadId`, or omit it to archive the calling thread. Upstream's access check is the only rule: the tool reaches any thread in the environment, within the limits upstream sets for the caller. The tool archives one thread, hides it from the active directory, and closes its open Exchanges through the shared lifecycle reactor. It does not interrupt an existing run. Use `t3_thread_interrupt` with `stop: true` when work must stop.

Use `action: "unarchive"` to restore the same identity. Old Exchanges remain closed and cancelled messages do not replay. Historical permanently retired agents remain retired. The human UI retains its archive warning; this tool uses upstream archive semantics without a separate confirmation-token flow. `archive_agent` has been retired.

**Errors:** upstream's own checks apply: the thread is unknown, or is not in the caller's project. J5 adds one refusal: the target is an active Crew seat, which is retired with its Crew through `j5_archive_crew` or Archive crew on the Fleet page.

**Events:** the archive, and an obligation-closure event for each Exchange it ended — loud in the ledger, not only in the dialog.

### `j5_clear_own_ask`

**Description:** "Withdraw an ask you sent: closes your open exchange without a reply message. Use when the answer already arrived outside the exchange — for example, the human answered you directly in your thread — so the obligation exits their inbox honestly. Only the exchange's sender may clear it; the closure is recorded as sender-cleared, distinct from an answered exchange. Reuse client_request_id to retry safely."

| Input               | Type       | Required                                        |
| ------------------- | ---------- | ----------------------------------------------- |
| `exchange_id`       | ExchangeId | yes — an Exchange the caller opened, still open |
| `client_request_id` | string     | yes                                             |

**Result:** the closed Exchange's state — id, closure kind `sender-cleared`, closed-at.

**Errors**, each naming state and next command: the caller is not the Exchange's sender; the Exchange is already closed; unknown Exchange.

**Events:** an Exchange-closure event distinguishable from a reply's closure, so the inbox, the Exchange projections and the communication graph render the withdrawal honestly.

### `j5_persona`

The persona library, one tool with an `action` (it replaced `j5_list_personas`, `j5_read_persona` and `j5_propose_persona` on 2026-12-20).

**Description (contract):** "This server's persona library, which everyone on it runs. list: each persona's purpose, access,
whether it can start now, and its ordered model entries; independent_reviewer marks one that prefers
a model that didn't write the work it reviews. read (persona_id): one persona's YAML as Settings
exports it, its digest, where it comes from, and whether it overrides a folder persona or is turned
off. propose (mode, persona_id): draft a persona for an Owner to save; it saves nothing. create
needs display_name, description, instructions, access and models; edit needs expected_digest from
read and only the fields that change. An edit of a team (folder) persona saves as an environment
override that hides later team updates. Removing, restoring, turning personas on or off, and sharing
stay in Settings."

- **`list`** reports each persona's purpose, access level and whether it can start now, before choosing one for delegation, a Crew roster or a Peer Agent spawn. Each persona returns its ordered `entries`: an index, the declared provider/model/options target, its effective `modelSelection` when eligible, and per-entry rejection codes. Legacy driver-wide entries report the provider instance that would serve them when one is available. `selected_entry_index` identifies the first eligible entry and is null when the persona is blocked or disabled. The listing uses the same eligibility rules as launch and Agent Setup, including known account-wide provider usage limits.
- **`read`** returns one persona before an agent drafts an edit of it: the definition as **Export YAML** writes it, the `digest` an edit needs, its `origin` (`folder` or `imported`), `folder_file` (the folder file it comes from or overrides), `overrides_folder`, and `disabled`. A removed or unknown persona is refused.
- **`propose`** drafts a persona for an Owner to save ([Editing in conversation](../agent-personas/index.md#editing-in-conversation)). `mode` is `create`, with `persona_id`, `display_name`, `description`, `instructions`, `access` and `models` all required, or `edit`, with `persona_id`, the read's `expected_digest`, and only the fields that change; `independent_reviewer` is optional in both. It validates like Settings and returns `draft_id`, the `summary` the ask will carry, `warnings` (the two override warnings for a folder persona), and `next`, which tells the agent to ask the person with `persona_draft_id` (a Crew member sends it to its Captain). It writes nothing to the library. An outside agent or a subagent can't ask, so either is refused.

`list` and `read` need no thread, so outside agents and subagents see the tool too. No agent tool removes, restores, switches on or off, or saves a persona, and none changes folders.

### `j5_propose_crew`

**Description (contract):** "Put members on a Crew, the second of the two ways to get help (the
first is a subagent). Propose the crew you need for the brief you were given. Use it when the user
asks for a crew, or when the work needs workers who must respond to each other, such as a builder
and reviewers iterating on a change; independent assignments go to subagents instead. Mix saved
personas and custom seats in the same roster: call j5_persona list when choosing a saved persona,
or leave persona unset for a custom seat with its own instructions (required) and the brief. Custom
seats inherit your harness, model, and reasoning by default and, unless you set runtime_mode, run
with full-access on a roster the user approves and with your own access when it is auto-approved; to
choose different ones, set model_selection (instanceId, model, options) and/or runtime_mode using
orchestrator_capabilities. A custom seat's model and reasoning level, yours included, must be ones
the project's Models for custom members lists allow; an ineligible one is refused with the eligible
ones. Saved personas are proposed with their own configuration; only the human may override their
runtime before approval. A persona seat marked independent_reviewer prefers a model none of the
seats it reviews runs on: every seat that is not a reviewer, unless reviews names some. When a
roster is auto-approved, no seat may have more access than you run with, and persona seats use only
their models checked in Models for custom members. A refused persona stays blocked and its refusal
gives a code and an escalation_id: never recreate it as a custom worker or plain agent to get around
its limits. Escalate it instead, and retry with allow_once only after it is allowed once. Every seat names its workspace, with the same three choices as
j5_spawn_agent. Name the crew for what it is for and give each seat a short lowercase-hyphen name
like code-reviewer. By default the user reviews and edits the roster in this thread, then approves
or declines. It never waits in anyone's Inbox, so when you tell someone where to approve it, name this thread, even if another agent said Inbox. If Auto-approve new Crews is on for your project, the proposed roster is created
immediately with no approval card. The result says whether it is open or approved; the launch report
arrives here once creation finishes or fails. Approval creates seats without starting turns. Send
each member its first assignment when it has work. If you own a playbook run, hand off steps to
eligible members using the playbook tools. Reuse finished members for follow-up work in the
same thread. On a roster the user approves, each seat keeps its configured access and tool
approvals, which may exceed yours. You become the crew's Captain and may command several crews at
once; later requests, stops, and archives name the crew they mean. Use j5_send_message for
member-to-member, member-to-Captain, and Captain-to-Captain coordination, including findings and
direct results; artifacts do not gate these conversations. Members run their own review loops and
message you only for a review pass, a blocker, a disagreement they could not settle, or their final
result or step report; you resolve technical disagreements within the agreed scope and ask the user
only when product intent or their judgment is needed. Reuse client_request_id to retry safely; a
changed request is refused, so use a fresh one for new work. This tool works under every sandbox and
approval policy, including approval policy never; never refuse the brief because approvals are
disabled."

Published with `destructiveHint: true`: depending on the project setting, this call can launch agents immediately.

| Input               | Type                                                                                                                 | Required | Meaning                                                                                                                                                                                                                                                             |
| ------------------- | -------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`              | string                                                                                                               | yes      | The Crew's display name                                                                                                                                                                                                                                             |
| `brief`             | string                                                                                                               | yes      | The shared brief included with each seat's first assignment                                                                                                                                                                                                         |
| `seats`             | 1–12 of `{seat, persona?, allow_once?, model_selection?, runtime_mode?, reason, instructions?, reviews?, workspace}` | yes      | Seat name, persona id from `j5_persona` list (none for a custom seat), an escalation a person allowed once for that persona, why, wiring, custom-seat runtime, the seats an independent reviewer reviews, and where it works (the `j5_spawn_agent` workspace shape) |
| `client_request_id` | string                                                                                                               | no       | Supply and reuse to make retries safe                                                                                                                                                                                                                               |

Bounds: `name` and `seat` up to 100 characters, `reason` up to 500, `brief` and `instructions` up
to 8,000.

Result: `proposal_id`, `status` (`open`, `approved`, `declined`),
`crew_instance_id`, and `members` (seat, persona_id, participant_id, thread_id, link) once spawned.
Semantics: the caller must have a usable home and must not sit in a Crew (R20). Seats are validated
against the library before anything is recorded: unknown or disabled personas, duplicate seat names,
or more than twelve seats refuse with the next step. Playbook step holders are chosen by the run
owner through the playbook tools, after a Crew member exists. An open roster proposal waits for the human
gate inline above the Captain's composer unless Auto-approve new Crews is enabled for the Captain's project; approval spawns the approved roster (the human may have edited it) as Peer Agents under the
caller, persona-backed where a seat names one, records the Crew snapshot with each member's reason
(with human or automatic approval recorded), and posts
a `<j5_crew_gate>` launch report into the caller's thread immediately after creation: the roster, what the user changed against the proposal, and per seat `start=waiting|started|failed|pending`, with a `seat_failed` line carrying the run's error (`not_started` when the seat's thread exists but registration failed) and a `seat_not_created` line for an approved seat whose thread was never created, which is left off the roster. A proposal resolves once: a seat that fails does not stop the others or reopen the gate. Declines post the decline at once.
Every seat names its workspace, with the same three choices as `j5_spawn_agent`, so there is no Captain-aware default (Jackson, 2026-10-03). A new worktree's base is resolved to a full commit before the proposal is stored, and the proposal keeps that commit with the requested ref as its label; a ref that doesn't resolve is refused at once, naming the seat, and renaming, moving or deleting the branch afterwards changes nothing while the commit exists. With `start_from_origin` the commit is origin's tip, fetched when the base is chosen, and preparation starts from it without fetching again; a base with no branch on origin falls back to the local ref, and when origin can't be fetched the preview refuses that seat alone, naming it, rather than pinning a stale commit, with a next step to check the connection to origin or start from the local branch. To start from the Captain's current checkout, name the branch it is on; uncommitted changes are not included. Preparation names the commit as the worktree's base, so such a worktree has no `gh-merge-base` and the setup tracker shows the commit; `gh pr create` there needs an explicit base. Each seat's workspace resolves again at preview against the Captain's repository, and the approval token binds it, as it binds the Captain's branch and worktree. A proposal stored before commits were pinned has its ref resolved at its first preview, which approval then binds; if the ref is gone the preview refuses, naming the seat and ref, and the base must be edited. Every preview also carries the Captain's current branch, the directory its branch picker searches, and its worktrees, for the roster card's editor; the branches themselves are searched live, so no list is capped. A seat the person adds starts in the Captain's checkout. A seat recorded before workspaces were required stays readable but is refused at preview and approval until one is chosen. New and added seats wait for their first assignment. A direct chat message, participant message, or playbook handoff activates the seat with its approved instructions and shared brief, the current roster with responsibilities and participant ids, and the assignment with its envelope and reply obligation intact. A new-worktree seat prepares its workspace before running that assignment; failed preparation is reported as a seat failure.
New Crews require human approval by default. **Settings → Agent Setup → Crews → Auto-approve new Crews** skips that gate, off by default and overridable per project. The server reads the Captain's project setting only for a new request; changing it leaves existing Crews and open proposals alone. Automatic approval launches the proposed configuration through the same provider, workspace, capacity, and persona checks. Tool approvals still follow each seat's access. The persisted proposal and launch report distinguish automatic approval from a human decision.
**Models for custom members** is a pair of project settings holding the checked provider models and the checked reasoning levels; until a list is saved everything it covers is eligible. A custom seat, including one that inherits the Captain's selection, must run on an eligible model at an eligible level (its explicit one, or the model's default), checked at preview, at approval, and for an automatic launch, so a roster naming another is refused whole before anything spawns, with an error naming the seat, the model or level, the project and the setting and listing the eligible ones. A model with no reasoning option has no level to check. A saved persona seat that keeps the persona's model and level skips the check; one where the person changed either on the card is checked like a custom seat. A retry of a proposal already accepted is not checked again.

### `j5_request_crew_member`

**Description (contract):** "Put one more member on a Crew, the second of the two ways to get help:
add one seat directly to a running crew you command when the work needs expertise the roster lacks.
No human approval is needed, regardless of Auto-approve new Crews. Give a seat name, a persona id
from j5_persona list or required instructions for a custom seat, a reason identifying the missing
expertise, and its workspace (the same choices as j5_propose_crew). Custom seats inherit your model
selection and your own access unless you set model_selection or a narrower runtime_mode; a custom
seat's model and reasoning level must be ones the project's Models for custom members lists allow.
Saved personas use their own configuration, held to the models that list checks and to no more
access than you run with; a refusal names the limit. A refused persona stays blocked and its refusal
gives a code and an escalation_id: never recreate it as a custom worker or plain agent to get around
its limits. Escalate it instead, and retry with allow_once only after it is allowed once. A
persona marked independent_reviewer prefers a model none of the members it reviews runs on: every
member that is not a reviewer, unless reviews names some. Optionally give a brief; otherwise the
seat gets the Crew's brief. To put a member's work on a different model, such as a reviewer whose model just
wrote the work it will review, set replaces to that member's seat: the new member may reuse the seat
name, and once it launches it is told where the old member's thread is. A playbook run owner explicitly
assigns any step the old member held. The replaced member is
stopped and leaves the Crew, and its thread stays readable. If the new member fails to launch,
nothing changes, except that an allow_once it used is spent. The result returns the updated roster
or refuses the seat with its name and reason; creation is reported separately here. The new member
waits for its first assignment; send it with j5_send_message when the work is ready. Each member's
configured access still controls tool approvals. Captain-only: a member sends the concern to its
Captain with j5_send_message. Reuse client_request_id to retry safely; a changed request is refused,
so use a fresh one for new work. Works under every approval policy, including approval policy never."

| Input                             | Type           | Required | Meaning                                                              |
| --------------------------------- | -------------- | -------- | -------------------------------------------------------------------- |
| `crew_instance_id`                | string         | no       | Required only when the caller commands more than one live Crew       |
| `seat`, `persona`                 | string         | yes      | New seat name and persona id (none for a custom seat)                |
| `model_selection`, `runtime_mode` | object, string | no       | Custom seats only; omitted, the Captain's model selection and access |
| `reason`                          | string         | yes      | The expertise the Crew needs                                         |
| `brief`                           | string         | no       | The new seat's brief; the Crew's brief when omitted                  |
| `instructions`                    | string         | no       | Seat wiring text, verbatim                                           |
| `reviews`                         | string[]       | no       | Independent reviewer personas only: the members it reviews           |
| `replaces`                        | string         | no       | A live member's seat this one replaces; never the Captain            |
| `allow_once`                      | string         | no       | An escalation a person allowed once, to retry this persona seat      |
| `workspace`                       | object         | yes      | Where the seat works; the same three choices as `j5_propose_crew`    |
| `client_request_id`               | string         | no       | Supply and reuse to make retries safe                                |

Result: as `j5_propose_crew`. Only the Captain can add a seat. The member is added directly regardless of the auto-approval setting, with the same validation, model and capacity checks as a launch, so a custom seat on a model off the project's list is refused naming the seat, the model and the setting. The result returns the updated roster or a refusal naming the seat and reason; the launch report later records its startup outcome. Retries reuse the original request and cannot add a second copy. With `replaces`, the new member launches first; only then does one write take the old member off the roster, which then interrupts its turn without a message. The playbook run owner explicitly reassigns a current step when needed. A launch that fails moves nothing. An unknown seat, an already replaced one, or the Captain is refused; a retry finishes a stop or hand-off that didn't happen. A refused automatic request repeats its original reason on retry; a revised request needs a new `client_request_id`. Existing pending addition requests remain human decisions above their Captain's composer, where they can still be approved or declined; additions never appear in the Inbox or its bell count. Member tool approvals remain in the Inbox.

### Seat finish notices

There is no Crew-specific artifact verb, and a seat owes no file. A seat reports its own result to
its Captain with `j5_send_message`; a completed run posts nothing. When a seat's run fails, the
seat finish notifier posts one platform-composed `<j5_seat_finished>` notice into the Captain's
thread: `run_status: failed` with the run's error, the seat, its Crew, its participant and
thread ids, and the `run_id`. The seat's reply, its last finished assistant message of that run,
follows in `<seat_reply>`, cut at 4,000 characters with a line saying so. Each failed run posts
one notice, and a notice that arrives while the Captain's turn runs folds into the one queued
behind it. Interrupted and cancelled runs are not failures:
`j5_stop_crew` interrupts seats so they can be briefed again, and nothing is reported then. Ids
derive from the run, so a redelivered event cannot post twice; a failed dispatch is retried by the
next failure or the boot sweep. Read-only Codex and Claude personas have `j5_artifact` pre-approved so a
seat can write a file its assignment asks for, and `delegate_task` with `task_status` and
`task_cancel` beside it, because a Crew member refused `j5_spawn_agent` is sent to
provider-native Subagents and a verb the sandbox then rejects is no way out: artifacts live in
application storage, never in the sandboxed workspace.

### `j5_stop_crew`

**Description (contract):** "Stop a Crew you command the way a user Stop does, seat by seat: each seat's running turn is interrupted now, turns already queued behind it, messages you sent it included, are held until a person resumes its queue or the next message reaches it (that message resumes the queue and runs after them, in order), its pull request watches end, and the tasks it delegated stop too. Nothing settles or is retired, and every seat can be messaged again afterwards. Captain-only. Reuse client_request_id to retry safely."

| Input               | Type              | Required | Meaning                                        |
| ------------------- | ----------------- | -------- | ---------------------------------------------- |
| `crew_instance_id`  | string            | yes      | The id from the `<j5_crew_gate>` roster notice |
| `client_request_id` | string, non-empty | no       | Supply and reuse to make retries safe          |

Result: `crew_instance_id` and `members` (seat, participant_id, result: `interrupt_requested`,
`already_idle`, or `archived`). Semantics: the unit form of stopping one agent. Only the Captain may call
it; anyone else is refused and pointed at asking the Captain; an archived Crew is refused naming
its state. Every seat is stopped through the ordinary single-agent stop, upstream's Stop; an idle seat is
reported as such and its queue is held too; nothing settles, nothing is retired, no Exchange closes, and the seats stay addressable.
The person has the same act as a **Stop crew** control on the Crew's header on the Fleet page and on
the Captain's expander in the sidebar, shown only while a seat is running; it is not a Crew
participant, so no Captain check applies to it (Bryant, 2026-09-14).

### `j5_archive_crew`

**Description (contract):** "Retire a whole Crew you command. Crews archive only as a unit; members
are never retired one by one. A clean archive completes immediately; otherwise the call refuses with
the facts and a confirmation_token. Before retrying with that token, check with the user through
j5_send_message with expect_reply=true. Archiving removes the worktrees J5 created for the Crew's
seats when they are clean, committed, merged, used by no other thread or project, and have no open
session or terminal, and keeps every branch and pull request. Anything else stays and is listed in
the result's worktrees with its reason: uncommitted_changes, unmerged_commits, shared, in_use,
task_folder (a folder of several repositories, left for the server's storage cleanup), unverified (a
check could not run), or failed (the removal itself failed). Worktrees from before this existed, the
Captain's checkout, and existing worktrees a seat was pointed at are never removed. A member on
another machine is archived there; its worktrees there aren't in this result. If that machine
doesn't answer, its result is archive_owed and the archive is retried until it lands. If this
machine no longer follows it, its result is not_followed: it may still be running there. Only
someone on that machine can archive it; linking the machines again doesn't change that. Ledgers stay
readable. Reuse client_request_id to retry safely."

| Input                | Type              | Required | Meaning                                              |
| -------------------- | ----------------- | -------- | ---------------------------------------------------- |
| `crew_instance_id`   | string            | yes      | The id from the `<j5_crew_gate>` roster notice       |
| `confirmation_token` | string            | no       | Token from the refusal; confirms exactly those facts |
| `client_request_id`  | string, non-empty | no       | Supply and reuse to make retries safe                |

Result: `status` (`archived` or `already_archived`), `crew_instance_id`, `members` (seat,
participant_id, per-member result), and `worktrees`: one entry for each worktree J5 created for a
seat on a new worktree, with its `path`, `branch`, an `outcome` of `removed`, `kept` or `failed`, and
a `reason` (`uncommitted_changes`, `unmerged_commits`, `shared`, `in_use`, `unverified`, or
`failed`) unless removed. The removal runs after every seat is archived and the Crew is marked
archived, never fails the archive, and runs again when an archived Crew is archived again, so a
worktree kept because a session or terminal was still open can be retried once it closes. Semantics: only the Captain — the participant that launched the
Crew — may archive it (R19); anyone else is refused and pointed at asking the Captain. Facts are
read for every member before anything happens. If any member has an open Exchange or a running
turn, the call refuses with a per-seat list (`members[].open_exchanges`, `members[].running_turn`,
`already_archived`) and a signed `confirmation_token` over exactly those facts. With a matching
token, members retire in seat order through the ordinary single-agent archive with their own
confirmation already satisfied (interrupt, thread archive, participant retirement, loud Exchange
terminations to every waiter), then the Crew record is marked archived. A token stays valid when
the current facts are a subset of the confirmed ones, so a retry after a partial failure finishes
the job; new work on any seat makes it stale and yields a fresh token. Partial failures name the
seats retired so far and the seat that failed; retry with the same `client_request_id` and token.

**Members are never archived one by one (R14):** `t3_thread_organize` refuses archiving an active Crew seat, just as client archive/delete does. Retire the unit through `j5_archive_crew` or Archive crew on the Fleet page. Archiving its Captain retains the crew cascade. A member's failed run is
reported to its Captain; the platform never settles a seat because its run finished, and settlement is not archive. `t3_thread_interrupt` on a member is still allowed;
stopping retires nothing.

### `j5_playbook`

**Description (contract):** "Saved playbooks in this environment's library and the calling workspace. list: each playbook and
its steps; an invalid one carries an issue, and warnings flag required personas that may block a
step. read: one definition with its step prompts and digest; it starts nothing. save: write YAML to the environment library only after an Owner approves the full draft in a new chat turn; owner_required means leave the draft for an Owner. To edit a library playbook, pass expectedDigest from read. For a team-folder playbook,
warn that a library copy hides later team updates and removing it restores the team version, then
pass overrideFolder: true without expectedDigest. YAML: title, description and 1-100 steps, each
with a unique stable id, title and prompt, and optionally persona (a persona id) or approval:
required; no aliases; at most 256 KiB. Identical saves are safe retries. start: run the named
playbook, owned by this thread, with a fresh client_request_id; assignee hands the first step to an
eligible agent. A scheduled turn can start only a playbook its task prompt names. Reuse
client_request_id only to retry the same call; a retry returns live progress without moving again."

One tool for the library and for starting a run: `action` is `list`, `read`, `save` or `start`. The
advertised schema merges the actions into one object; decoding still requires each action's own
fields. `list` and `read` only read; `save` is refused unless an environment Owner wrote the turn.

### `j5_playbook_run`

**Description (contract):** "Control the playbook run this thread owns; omit runId for its active or latest run. current: its
step, prompt, holder, delivery and progress. next moves forward one step in the saved order and back moves back one; each returns the new step's prompt and undoes no work. assign hands the current step to an eligible assignee, or takes it back when
assignee is omitted. Every other action takes expectedStepId (the current step, except for cancel)
and a fresh client_request_id. A required checkpoint needs a summary on next or complete and refuses
with approval_pending until a person answers. revise replaces this run's steps, never the saved
playbook, after the person asked (basis asked) or approved (basis approved); keep the current step's
id or name its replacement in stepId. complete finishes the run. cancel ends it and requests Stop on
another agent holding its step. Results carry next, guidance for the run's state. Reuse
client_request_id only to retry the same call; a retry returns live progress without moving again."

`action` is `current`, `next`, `back`, `assign`, `revise`, `complete` or `cancel`. Without `runId`, an
action applies to the thread's active or latest run; a thread owns at most one active run. A result carries
`next` when there is guidance: the owner's rules for the run when it starts (`j5_playbook` `start`) or is read (`current`),
and hints for its state (a pending or delivered hand-off, a checkpoint, required personas, the last
step, and a finished or cancelled run on the call that ended it). Cancellation preserves the run and its saved procedure in
history.

### Playbook run holders

The thread that starts a run owns its step pointer and is the only thread allowed to move, revise, assign, complete, or cancel it. `j5_playbook` `start` and `j5_playbook_run` `next` and `back` accept an optional `assignee` participant ID. A local, active Peer Agent spawned by the owner, or a live member of a Crew the owner captains, can hold a step. Without an assignee, the owner holds it when eligible. A required persona must match the holder's recorded launch assignment. The holder is checked and recorded in the same transaction as the step move. Playbook steps do not belong to fixed Crew seats.

Each landing records its holder and sends that step's saved prompt to the holder's thread as a `<j5_playbook_step>` notice. The `delivery` state is `captain` for an owner-held step, `delivered` once the holder receives the notice, or `pending` while delivery is unresolved. A required first step without an eligible holder reports `blocked` and withholds the step prompt. Use `j5_playbook_run` `assign` to assign it once an eligible holder is available. Pending delivery describes receipt of the step prompt. `j5_playbook_run` `current` reports the saved holder and delivery state without resending. Each landing has stable dispatch IDs, so a retry cannot duplicate the notice or silently change its target.

A revision that replaces the current step accepts the same optional assignee and records its new holder atomically; without one it returns the step to the owner. A revision retaining the current step keeps its holder. When its required persona changes, the owner can name a matching assignee in the same revision.

While a hand-off is pending, `next`, `back`, `revise` and `complete` refuse with `delivery_pending`. `assign` (optional `runId`, `expectedStepId`, `client_request_id`, optional `assignee`) can reassign the current step or take it back, even if its previous delivery is stuck because a holder was archived. It atomically supersedes the old pending landing; a retry of the old request cannot revive it. `cancel` remains available. The platform never advances the pointer on its own.

Start reports each required persona's availability. When present, `personaRequestId` identifies the grouped Inbox request and `personaRequestStatus` reports pending, approved, declined or closed. The request covers the launches that need model or access limits lifted. While approval is pending, the owner can use eligible existing holders and launch within its limits. The environment Owner's approval applies to the approved persona definitions for that run. A scheduled turn must name the playbook in its configured task prompt before it can start.

Fleet shows the active run on its owner agent, including current step, recorded holder, and pending delivery state. It keeps a recorded holder visible if that agent becomes unavailable.

### Kept upstream tools

- `orchestrator_capabilities` — providers and models (ids, labels, option descriptors) for spawn targeting, plus runtime and interaction-mode facts. It deliberately stays silent about delegation even though `delegate_task` is back on the surface: that tool's own description carries its persona use, and J5 verbs are advertised by their own descriptions.
- `delegate_task`, `task_status`, `task_cancel` — upstream's delegates: a helper for one task that reports back to its parent. J5 re-declares `delegate_task` with its own description, which names the way to get help it serves and leads with the optional `persona` (a persona id from an `@persona:ID` mention or the Settings → Agent Setup library) and presents the plain child as the fallback for cross-provider or T3-tracked work rather than the default for any subagent request. With `persona`, the server pins that persona's instructions, ordered model list, reasoning, and access level and refuses `runtimeMode` and a `target` that sets a provider, model or options; a `target` that only names a linked J5 machine, and a project there, sends the persona, with its definition, to that machine, which runs it on its own models. That machine must be peered with this one, since only J5 machines peer and a plain T3 Code machine would run a plain delegate in its place. A block there is asked about here and allowed there, and the retry's `allow_once` goes with the call; it is refused towards a machine whose J5 can't take it. The other machine must run a J5 release that can do this; a persona delegate towards an older one is refused, naming it. The machine holds a persona the parent picked to the narrower of the parent's access and the link's level, with the parent's sandbox, and runs a persona the person picked as saved there only when its policy fits within the link's level, narrowed by the delegating thread's own modes (upstream's forwarding sends them) and any ceiling that machine sets; otherwise it is refused, naming the levels. As for any delegate there, upstream finds the project there by its repository, and when none matches it refuses with `target_required`, asking for `target.projectId`. Without `persona`, the delegate is upstream's plain one, and the model it will run on, one inherited from its parent included, must be one the project's [Models for custom members](../features/crews.md) list allows. J5's wrapper hands upstream's `delegateTask` a hook that is called with that resolved model before anything is created, so the check sees what the child will really run on; a retry of a delegation already accepted is not checked again. A refusal is a `model_unavailable` error naming the model, the project and the setting and listing the eligible models, which the agent passes in `target`. A persona the person picked, with an unquoted `@persona:ID` in a message they typed to start the parent's current turn, runs on its own model with its saved access, even above a Supervised or read-only parent: J5 passes `runtimeMode: "inherit"` and the child's permissions come from its persona snapshot. A persona the parent picked itself skips entries the lists don't check and is refused, as `runtime_mode_escalation_denied`, when its access is broader than the parent's effective sandbox. An independent reviewer persona takes `authorThreads`, the threads whose work it reviews, and refuses one that doesn't exist as `invalid_request`. Upstream's `isolation: "worktree"` gives a child a checkout of its own, started from the parent's local commit, and the description says so in upstream's words. J5's description says it is the first of the two ways to get help (a subagent; the second is a Crew member). A delegate on another machine follows upstream as shipped; on a J5 machine its plain model is held to that machine's lists. A delegate is a helper under the calling thread, not a Peer Agent: it stays out of the ledger and messages no one, any follow-up is a new `delegate_task`, and `j5_spawn_agent` is the tool for a participant others talk to.
- `schedule_task` (which also updates a task since upstream folded `update_scheduled_task` into it at v0.1.3), `list_scheduled_tasks`, `delete_scheduled_task`, `run_scheduled_task_now` — consumed as-is.
- `t3_thread_list`, `t3_thread_read` — consumed as-is; if an upstream description mentions delegation, J5 re-declares that tool with corrected prose.
- `html_preview`, `html_render`, `request_secret`, `preview_dialog`, `preview_act`, `watch_pull_request`, `unwatch_pull_request` — consumed as-is. `preview_act` is upstream's one browser-control tool since v0.1.3, in place of `preview_click`, `preview_drag`, `preview_hover`, `preview_press`, `preview_scroll`, `preview_select`, `preview_type` and `preview_upload`.
- `t3_workflow_stop`, `write_pull_request_guides`, `read_pull_request_guide` — consumed as-is.
- `link_pull_requests`, `unlink_pull_requests` — upstream's new tools in v0.1.7, linking several pull requests to a thread in one call and unlinking those in the states named; consumed as-is.
- `t3_queue` — upstream's one queue tool since v0.1.3, re-declared by J5 with upstream's parameters. Its `list`, `read`, `cancel`, `reorder` and `promote_to_steer` actions work as upstream ships them, on any queued message. Its `edit` action keeps J5's rule: an agent edits only a queued message it sent, and for a message sent with `j5_send_message` it passes the new message, alone or inside the envelope the `read` action showed it, and the platform puts it inside the envelope the message was delivered with. An edit to another participant's message or a person's is refused with an error naming the three actions that still work, and so is an edit to a message whose envelope someone rewrote in the queue. The ledger records the new text of every edited agent message and who edited it, a person's edit included.
- `t3_thread_transfer` — upstream's fork, merge-back and transfer-status tool since v0.1.3, re-declared by J5 with upstream's parameters so that a fork whose placement cannot be recorded names the durable fork and its command for repair. Its `merge_back` and `status` actions work as upstream ships them.
- `t3_pending_request`, `t3_thread_configure` — consumed as-is. A placed agent's native-question notice tells its parent to read and answer with `t3_pending_request`'s `read` and `respond` actions.
- `t3_background_wait` — upstream's new tool in v0.1.3: a Claude agent names background work it waits on, so its thread stays Working. Consumed as-is; Jackson admitted it on 2026-10-27.
- `t3_project_create`, `t3_project_update`, `t3_environment_preferences_update` — consumed as-is. `t3_project_delete` is not on the J5 surface until J5 settles what deleting a project does to the state it keeps for each project.
- `t3_thread_wait` — consumed as-is. Messages and notices queue behind a running turn, so an agent that waits on another thread doesn't see them until the wait returns; upstream bounds the wait and steers agents to end their turn instead, so the cost is a wasted wait. A parent still gets its placed agents' questions and completion as notices once it ends its turn.
- `t3_thread_interrupt` — J5's version of upstream's tool, with the Captain's rule; see above.
- `t3_thread_launch` — admitted only to link sessions, the sessions another machine's server opens, because upstream's remote delegation launches a delegate here through it; agents on this machine start Peer Agents with `j5_spawn_agent`. A thread launched with `delegatedFrom` is a delegate and stays out of the ledger. J5's version holds a plain delegate to this machine's Models for custom members and resolves a persona delegate from this machine's library.
- `t3_environment_links`, `t3_environment_link`, `t3_environment_unlink` — consumed as-is: listing linked machines, asking the person to link one, and forgetting one. They cover the actions part of a link ([Cross-device](../cross-device.md), Environment links). When the person approves a request on web or desktop, messages between the two servers are set up alongside; forgetting one ends this server's actions there and leaves messages as they are. Agents see them only while the server has linked environments turned on, which linking does.
- `t3_thread_send` is not on the J5 surface: a raw send is communication the ledger can't see. `create_threads` is not either.

## Acceptance criteria

1. Every J5 verb's shipped description string is byte-identical to the description in this definition.
2. A `j5_send_message` to a person that is not an ask is refused with an error naming the legal move; an ask to a person without urgency is refused.
3. A further ask to a person opens a new Exchange and inbox item; an ask that names an open Exchange in `regarding` joins it and is shown beneath the original ask.
4. Between agents, a further ask to a peer holding an open Exchange from the caller joins it as a follow-up.
5. A `j5_send_message` to the caller itself is refused with an error naming the caller's own id.
6. `j5_list_participants` marks the caller's row `self`, reports a person's row as unable to receive a plain message and able to be asked, gives every agent row its `thread_id`, and omits provider Subagents and delegates.
7. `j5_spawn_agent` refuses a call without a persona that omits provider or model, or any call that gives only one of them, refuses one that omits reasoning for a model with a reasoning option or passes it for a model without one, naming the options, accepts one that omits it for a model without one, refuses a choice outside the Role's allowlist with an error naming the Role, and refuses a caller that sits in a Crew with an error naming escalation to its Captain.
8. A spawned agent's first turn contains its own participant id and project. A Crew seat receives its approved instructions, shared brief, current roster with responsibilities and participant ids, on its first assignment; the assignment keeps its own envelope and reply obligation. Later assignments reuse the same thread without repeating that introduction, unless the provider conversation was replaced, which sends it again. Started members receive net roster changes at the top of their next delivery, including a message steered into a running turn, without a separate turn.
9. `t3_thread_interrupt` and `t3_thread_organize` act on one target; neither cascades. `t3_thread_interrupt` with `stop: true` stops a thread as its Stop button does, and refuses a target that runs with broader permission modes than the caller unless the caller is that seat's Captain. A stopped run is never resumed after a server restart, even when restart continuation is enabled.
10. `t3_thread_organize` archives and restores any thread in the environment that upstream's access check lets the caller act on. Archive closes Exchanges through the shared reactor without a confirmation-token exchange or interrupting an existing run; human archive warnings remain.
11. `j5_clear_own_ask` closes only an Exchange the caller opened and records the closure as sender-cleared.
12. Every error from every verb names the actual state and the next command.
13. `j5_list_participants` omits archived agents unless `include_archived` is set, and then marks each one `archived` and unable to receive a message or an ask.
14. Unarchiving an archived agent restores the same participant id, placement and provenance and makes it addressable again; the Exchanges archiving closed stay closed and no cancelled delivery is replayed.
15. Retired (see History).
16. Retired (see History).
17. `j5_persona` list returns every persona with its availability and route. `j5_propose_crew` waits for human approval by default or launches directly when the Captain's project enables auto-approval. `j5_request_crew_member` adds directly in every case. Both validate seats and use the existing spawn checks, work under every sandbox and approval policy including `never`, and preserve each seat's tool approval policy.
18. Approving a proposal spawns exactly once; a second approval finds it resolved; a seat that fails to spawn is reported by name in the launch report and the other seats still start.
19. `j5_archive_crew` is Captain-only, refuses with per-seat facts and a token when any seat has an open Exchange or a running turn, and finishes a partial archive on retry; `t3_thread_organize` refuses an active Crew member, while Captain archive retains the unit cascade.
20. `j5_stop_crew` is Captain-only, stops every seat as a user Stop does and reports each seat as interrupted, already idle, or archived; it settles, retires, and closes nothing, and a non-Captain or an archived Crew is refused naming the next step. The person's Stop crew control does the same through the operate scope.
21. `j5_list_participants` lists a peer server's participants with their project when `server` names it, names every server in the result, and reports an unreadable peer there; `j5_send_message` accepts their ids exactly as local ones.
22. Once a server has a peer, every `j5_list_participants` row names the server the participant lives on and marks this server's as local, and a row on a peer server that polls this one says whether it is available and when it was last available; a server with no peers adds no server field.
23. A `j5_send_message` to a participant on a peer server names that server in its result, and, when that server is offline, says the message is waiting for the recipient and when the server was last available.
24. A message refused by the recipient's server, or cancelled before it was delivered, reaches its sender as a not-delivered notice naming the recipient, its server and the reason; a refused ask's Exchange is dropped, and that one notice says so.
25. `j5_list_participants` lists one project a page at a time: the caller's own unless `project_id` names another, at most 100 rows, with `next_cursor` and `total`; `name_contains` and `settled` narrow it, and the caller's row and the people are kept whatever the filters say.
26. `j5_send_message` lands a message as its `mode` asks: `queue` behind the receiver's turn, `steer` into it, `restart` by interrupting and restarting it; a receiver with no turn to steer or restart takes it as an ordinary message. `steer` and `restart` are refused when the receiver runs with broader permission modes than the sender, and a queued send is not.
27. `j5_send_message` carries attachments to an agent on this server on a plain send, an ask or a reply, and a send the ledger refuses releases the files it claimed.
28. `j5_spawn_agent` spawns into another project when `project_id` names it, and into no project with `scratch`; the caller is recorded as spawner and the agent is a root of its own project. The caller's own checkout is refused there, and the project's main checkout is offered.
29. `j5_spawn_agent` gives the agent the caller's permission and interaction modes, or narrower ones the caller chose; a broader choice is refused and creates nothing, and a choice of permission mode is refused with a persona.
30. `j5_spawn_agent` carries attachments on the brief, claimed into the new agent's thread.
31. A `steer` or `restart` to an agent on a peer server crosses with the sender's limit and lands there as asked; that server refuses it for an agent above the limit, and the sender is told. The tool refuses it at once for a peer server that does not advertise that it lands a message as asked.
32. An outside agent may call `j5_list_participants` at any sign-in level, and `j5_send_message`, `t3_thread_interrupt` and `j5_spawn_agent` at any level but read-only. Its sends and stops are refused when the target runs with broader permission modes than that level.
33. `j5_list_participants` refuses an outside agent that passes no `project_id`, marks no row `self` for one, lists no outside agent, and shows it no row that accepts an Exchange or an urgency and no person that accepts a message.
34. `j5_propose_crew`, `j5_request_crew_member`, `j5_stop_crew`, `j5_archive_crew`, `j5_clear_own_ask`, `j5_artifact`, `delegate_task` and the playbook tools, the ones that only read included, are not offered to an outside agent: they are not listed to it, as upstream's own thread-only tools are not, and a call to one fails as an unknown tool. `j5_persona` is listed for its reads, and its `propose` is refused.
35. `j5_spawn_agent` refuses an outside agent that passes neither `project_id` nor `scratch`, and one that asks for the `shared` workspace, each with an error naming the legal move.
36. An agent an outside agent spawns has no placement parent, records the outside agent as its spawner, and is told in its first turn that an outside agent started it and that `j5_send_message` cannot reply to it.
37. `j5_spawn_agent` gives an outside agent's spawn the level its sign-in was approved at, or a narrower mode it chose. A broader mode is refused. A persona whose policy is broader than that level is refused with an error that names both levels and the legal moves.
38. A custom Crew seat, a `j5_spawn_agent` without a persona and a `delegate_task` without a persona run only on a model and reasoning level the project's lists for custom members allow, inherited ones included; a refusal names the model or level, the project and the setting, lists the eligible ones, and creates nothing. A persona the person picked keeps its own selection unchecked, and a retry of an accepted call is not checked again.
39. Agents on this machine have `t3_thread_wait` and `t3_thread_interrupt` and do not have `t3_thread_send`, `t3_thread_launch`, `create_threads` or `j5_stop_agent`; a link session from another machine also has `t3_thread_launch`.
40. A thread a link session launches with `delegatedFrom` never becomes a participant; a plain delegate launched that way is refused on a model this machine's lists don't allow, and a persona delegate is resolved from this machine's library.
41. `delegate_task` with a persona and a `target` that names only a linked and peered J5 machine runs the persona there, held to that machine's limits, with an `allow_once` granted there; a machine that is not peered, `allow_once` for a J5 that can't take it, and a `target` that sets a provider, model or options with a persona are refused.
42. `j5_spawn_agent` with `environment_id` starts the agent on that linked and peered J5 machine, records the caller there as its spawner with no placement parent, gives it a first turn that names the spawner and its server, and returns its participant id and server; a message the caller sends it at once is delivered, its reply comes back, and a retry under the same `client_request_id` never starts a second agent. The spawn is capped by the link's level and by the caller's own access, whichever is narrower.
43. `j5_spawn_agent` with `environment_id` is refused, naming the machine, when that machine is not linked at Full access, is not peered, or cannot be reached now; nothing is started.
44. A persona an agent picks, by `j5_spawn_agent`, `delegate_task`, an auto-approved roster or a Captain's addition, uses only entries the lists check and is refused when its access is broader than the caller's effective sandbox, with one refusal (`access-above-caller`) naming both levels on every path. A persona the person picked (an `@persona:` mention in the message that started the turn, the composer, or a roster card they approve) is held to neither. Every persona assignment records who picked it.
45. `j5_send_message`, `j5_list_participants`, `j5_spawn_agent`, `j5_propose_crew`, `j5_request_crew_member`, `j5_stop_crew`, `j5_archive_crew` and `j5_clear_own_ask`, the tools that need a sender who is a participant, are not offered to a delegate: they are not listed to it, and a call to one fails as an unknown tool, while `j5_persona` and the playbook tools still are; `j5_persona`'s `propose` refuses a delegate.

## History

- 2026-08-29 — contracts adopted: descriptions as part of the contract, the toolsmith rule, single-target stop and archive, the confirmation-token archive ([record](../../worklog/2026-08-29-substrate-session.md)).
- 2026-08-30 — the spawn brief carries the task and the reply expectation; one sentence of brief steering in `spawn_agent` ([record](../../worklog/2026-08-30-spawning-guide-session.md)).
- 2026-08-31 — self-send refused; the `self` row; identity facts in the spawn's first turn; `display_name` on every row; `create_threads` and `t3_thread_start` omitted ([record](../../worklog/2026-08-31-picker-and-self-messaging-rulings.md)).
- 2026-09-02 — a person receives only asks and replies ([record](../../worklog/2026-09-02-human-addressed-sends-ruling.md)).
- 2026-09-08 — a person receives asks only; the reply form toward a person is retired with the person-originated ask.
- 2026-09-05 — several open asks per person, with explicit follow-ups through `regarding`, replacing the one-ask-per-person refusal of 2026-09-02 (issue #111).
- 2026-09-13 — the `send_message` description is the shipped string, which a test pins byte-for-byte to this definition; the sentence teaching `regarding` joins it when #111 ships, and the stale "or a reply" toward a person is removed from the runtime string.
- 2026-09-05 — a committed stop wins over restart continuation (upstream integration, PR #112).
- 2026-09-12 — archiving is reversible: unarchive restores the same identity without reopening Exchanges; deletion is a separate permanent act for people only; the address book hides archived agents unless asked (PR #132).
- 2026-09-12 — `list_squadrons` and `join_squadron` added for the one case of a native thread with no home (issue #129, PR #131).
- 2026-09-07 — rewritten from a stack of dated contract revisions into current-state contracts; every verb's build state true as of this date (all six verbs shipped; `regarding` and the person follow-up rule are issue #111).
- 2026-09-09 — `list_agents`, `propose_crew`, `request_crew_member`, and `archive_crew`: Crews composed at launch through a human gate ([record](../../worklog/2026-09-14-crews-consolidation.md)).
- 2026-09-10 — human approval is the authority for seat access; proposals and requests pre-approved for Codex under approval policy `never`; `deliver_artifact` added.
- 2026-09-14 — lifecycle verbs stay available to read-only personas by decision (Sentry S-4 closed).
- 2026-09-14 — `deliver_artifact` and the crew-only artifact reads withdrawn in favor of the shared handoff files; Codex pre-approval narrowed to a per-tool list; `archive_agent` refuses Captains of live Crews ([record](../../worklog/2026-09-14-crews-consolidation.md)).
- 2026-09-14 — `t3_thread_wait` withdrawn: blocking inside a turn starves a participant of the queued notices it is waiting for ([record](../../worklog/2026-09-14-crews-consolidation.md)).
- 2026-09-14 — `stop_crew`: the unit form of stop for the Captain over MCP and for the person as a Stop crew control; interrupts running seats only ([record](../../worklog/2026-09-14-crews-consolidation.md)).
- 2026-09-14 — `delegate_task`, `task_status`, and `task_cancel` return to the J5 surface, with a saved-agent `agent` parameter on `delegate_task` replacing the J5-only `invoke_agent` ([review](https://github.com/Jacksondr5/j5code/pull/124#issuecomment-5663559782)).
- 2026-09-15 — machine participants appear in `list_participants` as named senders that receive nothing (issue #74).
- 2026-09-16 — participants homed on peer servers appear in the address book and are addressed like local ones; AC21 ([record](../../worklog/2026-09-16-cross-server-peering-session.md)).
- 2026-09-17 — personas, not agents: `list_agents` becomes `list_personas`, the `agent` parameter on `spawn_agent`, `delegate_task`, and crew seats becomes `persona` (no alias: pre-dogfood, no legacy-compatibility code), crew results carry `persona_id`, and the mention is `@persona:ID`; "agent" keeps meaning a running participant (Bryant; [record](../../worklog/2026-09-16-crew-command-decoupling.md)).
- 2026-09-24 — the `propose_crew` and `request_crew_member` contract strings match the shipped descriptions (custom-seat `model_selection` and `runtime_mode`, direct coordination); the snapshot keeps each member's reason, since the person approves every seat; seat finish notices post on change for completed and failed runs, and `missing` means the file was checked and is not there ([#229](https://github.com/Jacksondr5/j5code/issues/229), [#234](https://github.com/Jacksondr5/j5code/issues/234)).
- 2026-09-24 — the J5 document is named "handoff artifact" to distinguish it from upstream's context handoffs.
- 2026-09-24 — `list_participants` rows carry `squadron_name` beside `squadron_id`, so an agent tells its own Squadron from one on a peer server without any server being named (PR #198).
- 2026-09-25 — a proposal resolves once (`open`, `approved`, `declined`); a seat that fails to spawn is reported in the launch report, not retried (Bryant; [#311](https://github.com/Jacksondr5/j5code/issues/311)).
- 2026-09-26 — a custom seat's omitted `runtime_mode` is `full-access` rather than the Captain's access; the `propose_crew` and `request_crew_member` copies above are resynced with the shipped strings (Jackson; [#326](https://github.com/Jacksondr5/j5code/issues/326)).
- 2026-10-02 — agents see where participants live: `list_participants` rows carry `server` once a peer exists, `send_message` results name a remote recipient's server and its availability, and a refused or cancelled delivery reaches the sender as a not-delivered notice; AC21 rewritten, AC22–AC24 added. Agents still never choose or manage a server ([record](../../worklog/2026-10-02-peering-poll-mode-session.md)).
- 2026-10-03 — `spawn_agent`, `propose_crew` seats and `request_crew_member` require a `workspace`, with no default: the caller's checkout, a new worktree from a required `base_ref` prepared by upstream's ThreadLaunch, or an existing worktree of the project. (Jackson; [#274](https://github.com/Jacksondr5/j5code/issues/274)).
- 2026-10-06 — a peer whose new worktree fails to prepare is left as upstream leaves any failed launch: its thread shows the failure, and it is not retried, retired, or guarded, and its spawner is not told. Upstream reads an unbound thread as the project's checkout, but in practice no turn has landed there, and each guard tried (a turn guard, then waiting for the checkout and retiring the peer) raised a new edge case. The turn guard and the `<j5_spawn_workspace_failed>` notice are removed, and `spawn_agent` returns once the peer is registered (Jackson on [#396](https://github.com/Jacksondr5/j5code/pull/396)).
- 2026-10-07 — Squadrons retired: every thread but a provider Subagent is a participant in its project's ledger, so `list_squadrons` and `join_squadron` are removed and AC15 and AC16 retired; `stop_agent`, `stop_crew` and `archive_crew` take no `squadron_id`; `list_participants` rows and the `spawn_agent` result carry `project_id` and `project_title`; archiving another agent follows upstream's same-project rule alone (Jackson, 2026-10-05; [#412](https://github.com/Jacksondr5/j5code/issues/412)).
- 2026-10-08 — the advance onto upstream `main`: `stop_agent` and `stop_crew` send upstream's Stop, which also holds the queue, ends pull request watches and stops delegated tasks; `t3_thread_organize` follows upstream's reach across the environment (AC10); ten new upstream tools are kept as-is (Jackson's decisions of that day; [register of divergences](../upstream.md), D2).
- 2026-10-10 — every tool J5 owns gains a `j5_` prefix (`send_message` became `j5_send_message`, and so on for the messaging, agent, Crew, persona, playbook and artifact tools), because agents on Claude reached for the harness's own `SendMessage` instead; the old names are not kept as aliases, and lines above this one use the names of their day (Jackson; [#508](https://github.com/Jacksondr5/j5code/issues/508)).
- 2026-10-11 — `j5_list_participants` lists one project a page at a time, as upstream's listing tools do: `project_id`, `server`, `name_contains`, `settled`, `cursor` and `limit` in, `next_cursor`, `total` and `servers` out. It returned every participant on the server in one answer, 152 rows on the live install (Jackson, [#519](https://github.com/Jacksondr5/j5code/issues/519)).
- 2026-10-11 — upstream's `t3_project_create`, `t3_project_update` and `t3_environment_preferences_update` join the kept upstream tools (Jackson, [#519](https://github.com/Jacksondr5/j5code/issues/519)). `t3_project_delete` waits on [#552](https://github.com/Jacksondr5/j5code/issues/552).
- 2026-10-11 — `j5_stop_agent` loses its same-project limit and gains upstream's permission rule, with a Captain stopping its own seat exempt (Jackson, [#519](https://github.com/Jacksondr5/j5code/issues/519)).
- 2026-10-11 — `j5_send_message` gains `mode` (`queue`, `steer`, `restart`, with upstream's permission rule on the last two) and `attachments`; J5's version of `t3_thread_send_attachments` is no longer registered (Jackson, [#519](https://github.com/Jacksondr5/j5code/issues/519)). Whether `queue` stays the default is revisited in [#538](https://github.com/Jacksondr5/j5code/issues/538).
- 2026-10-11 — `j5_spawn_agent` gains `project_id`, `scratch`, `runtime_mode`, `interaction_mode`, `attachments` and the `root` workspace, which upstream's launch tool offers (Jackson, [#519](https://github.com/Jacksondr5/j5code/issues/519)).
- 2026-10-12 — `steer` and `restart` reach agents on peer servers, with the permission rule applied by the receiving server (Jackson, [#519](https://github.com/Jacksondr5/j5code/issues/519)). The rule itself, confirmed by Jackson on 2026-10-12 over the 2026-09-14 and 2026-09-16 rulings: J5 follows upstream on permissions and carries no divergence there.
- 2026-10-12 — outside agents use `j5_list_participants`, `j5_send_message` and `j5_stop_agent`, capped by the level their sign-in was approved at; the tools that need a calling thread refuse them by naming the legal move; AC32–AC34 (Jackson, 2026-10-11; [#498](https://github.com/Jacksondr5/j5code/issues/498)).
- 2026-10-12 — outside agents spawn: `j5_spawn_agent` opens to an outside agent that names a project, at the top level of that project and capped by its sign-in level, personas included; AC35–AC37 (Jackson, 2026-10-11; [#498](https://github.com/Jacksondr5/j5code/issues/498)).
- 2026-10-12 — review of outside agents: `delegate_task` and the playbook reads name the legal move too; an outside agent's listing reports only what it can do; a project with no thread yet lists its people and no agents; the level is checked when a message is sent (PR #560).
- 2026-10-12 — Stop: the next message delivered to a stopped agent resumes its queue and runs after the held messages, where it used to run ahead of them; the `j5_stop_agent` and `j5_stop_crew` descriptions say so (Jackson, [#580](https://github.com/Jacksondr5/j5code/issues/580)).
- 2026-10-17 — the advance onto upstream's nightly `v0.1.1-nightly.20261017.3238`: `t3_workflow_stop`, `write_pull_request_guides` and `read_pull_request_guide` join the kept upstream tools as-is, and `delegate_task`'s description takes upstream's sentences on a child's own worktree, a wait that ends at the child's question, and runtime modes (Jackson's decisions of that day; [register of divergences](../upstream.md), D1 and D2).
- 2026-10-23 — spawn and Crew retries bind the whole request, refuse changed requests, and replay accepted work where the original workspace remains available; the `j5_spawn_agent` contract description matches the shipped string ([PR #660](https://github.com/Jacksondr5/j5code/pull/660)).
- 2026-10-24 — `j5_spawn_agent` requires a short `title`, as upstream's `t3_thread_launch` does, instead of naming the agent after the start of its brief ([#296](https://github.com/Jacksondr5/j5code/issues/296)).
- 2026-10-24 — `j5_send_message`'s `deliveryNotice` also tells the sender when its message waits on the receiver's held queue, failed worktree setup or usage limit, and that it should not be sent again (Jackson, [#272](https://github.com/Jacksondr5/j5code/issues/272)).
- 2026-10-24 — upstream's queue tools join the kept upstream tools; `t3_queue_edit` edits only a message the caller sent, inside its envelope (Jackson, [#136](https://github.com/Jacksondr5/j5code/issues/136)).
- 2026-10-24 — a pre-upgrade spawn retry binds its request when the workspace type matches its accepted create receipt and is refused otherwise (Jackson, 2026-10-24; [PR #660](https://github.com/Jacksondr5/j5code/pull/660)).
- 2026-10-27 — the advance onto upstream's stable v0.1.3, which merged 18 tools into action tools: the kept tools name `t3_queue` (J5's edit rule on its `edit` action), `t3_thread_transfer` (J5's fork error), `t3_pending_request`, `preview_act` and `schedule_task`'s updates in place of the tools they replaced, and `t3_background_wait` joins (Jackson, 2026-10-27) ([register of divergences](../upstream.md), D2).
- 2026-10-27 — custom Crew seats, a plain `j5_spawn_agent` and a plain `delegate_task` run only on a model and reasoning level the project's lists of models for custom members allow, inherited ones included; AC38 (Bryant; [#744](https://github.com/Jacksondr5/j5code/issues/744)).
- 2026-11-02 — `reasoning` on `j5_spawn_agent` is required only for a model with a reasoning option, so a model such as Claude Haiku 4.5 can be spawned ([#704](https://github.com/Jacksondr5/j5code/issues/704)).

- 2026-11-03 — persona listings report every ordered model entry and spawn matching permits supported reasoning when the entry leaves it unspecified ([#778](https://github.com/Jacksondr5/j5code/issues/778)).
- 2026-11-04 — `regarding` and the several-asks rule built on `j5_send_message`, and added to its description ([#111](https://github.com/Jacksondr5/j5code/issues/111)).
- 2026-11-06 — independent reviewer personas prefer a model their authors didn't run on: `j5_spawn_agent` takes `author_threads` and, with a persona, leaves provider and model optional; `delegate_task` takes `authorThreads`; Crew seats and additions take `reviews`; `j5_list_personas` reports `independent_reviewer` ([#782](https://github.com/Jacksondr5/j5code/issues/782)).
- 2026-11-06 — agents read a persona with `j5_read_persona`, draft a create or edit with `j5_propose_persona`, and ask with `persona_draft_id` for an Owner's Save persona ([#786](https://github.com/Jacksondr5/j5code/issues/786)).
- 2026-11-06 — who picked a persona sets its limits: an agent's pick is held to Models for custom members and to its caller's effective access on every launch path, a person's pick is held to neither, and the assignment records the pick; AC44 ([#781](https://github.com/Jacksondr5/j5code/issues/781)).
- 2026-11-07 — the agent tools after linked environments: `j5_stop_agent` retires for upstream's `t3_thread_interrupt`, whose `stop: true` is the full Stop, with J5's rule that a Captain may stop its own seats; `t3_thread_wait` is admitted again; `t3_thread_launch` is admitted to link sessions only, and threads it launches with `delegatedFrom` stay out of the ledger; the link tools are kept; `j5_list_participants` rows carry `thread_id`; `j5_spawn_agent` gains `environment_id` to start a Peer Agent on another J5 machine; a persona can be delegated to another J5 machine; a `delegate_task` child is called a delegate. AC6, AC9 and AC32 rewritten, AC39–AC43 added. The contract descriptions change when the tools do (Jackson, 2026-11-06 and 2026-11-07; [record](../../worklog/2026-11-07-agent-tool-boundary-session.md), [#952](https://github.com/Jacksondr5/j5code/issues/952)).
- 2026-11-07 — the advance onto upstream's stable v0.1.7: `link_pull_requests` and `unlink_pull_requests` join the kept upstream tools as-is, and the link tools show only while linked environments are on.
- 2026-11-09 — `j5_list_participants`, `j5_spawn_agent` and the Crew results carry each thread's `link`, as upstream's tools do, and J5's instructions take upstream's line to mention a thread by its `link`, verbatim ([#948](https://github.com/Jacksondr5/j5code/issues/948)).
- 2026-11-09 — `j5_spawn_agent`'s result names the run its brief started, which `j5 thread start --wait` follows ([#695](https://github.com/Jacksondr5/j5code/issues/695)).
- 2026-11-16 — `j5_spawn_agent` on a machine it cannot reach now fails with `peer_unreachable`, the code every unanswered link call has ([Cross-device](../cross-device.md), divergence D46; Jackson, 2026-11-10; [record](../../worklog/2026-11-10-line-to-unreachable-server-session.md)).
- 2026-11-19 — the link tools cover the actions part of a link: approving a request on web or desktop sets up messages too, and forgetting one leaves them ([Cross-device](../cross-device.md), divergence D47; Jackson, 2026-11-09; [record](../../worklog/2026-11-09-one-link-flow-session.md)).
- 2026-11-19 — a new ask to a person returns `ifAnsweredInThread`, so the agent learns to withdraw an ask the person settles in its thread; `j5_clear_own_ask`'s own description is unseen until a harness loads the deferred tool (Jackson, 2026-11-19; [#1107](https://github.com/Jacksondr5/j5code/issues/1107)).
- 2026-11-22 — at the advance onto T3 Code v0.1.11: `auto` is left out for now rather than as a harm, since upstream's default no longer aborts a running turn; the tools that need a calling thread are hidden from outside agents, as upstream hides its own, where they used to be listed and refused; AC34 (Jackson; [divergence D4](../upstream.md), [divergence D2](../upstream.md)).
- 2026-11-22 — a seat finish notice posts only for a failed run; a completed run posts nothing and the seat reports its own result (Jackson; [#1191](https://github.com/Jacksondr5/j5code/issues/1191)).
- 2026-11-23 — `mode` left out is upstream's `auto`, and `queue` is a choice a sender makes, kept across peer servers; the description says so ([#1188](https://github.com/Jacksondr5/j5code/issues/1188); [divergence D51](../upstream.md)).
- 2026-11-24 — Added `j5_playbook_revise` for user-requested changes to an active run ([#787](https://github.com/Jacksondr5/j5code/issues/787)).
- 2026-11-24 — Playbook movement accepts an assignee, and `j5_playbook_assign` changes the current holder without advancing ([#788](https://github.com/Jacksondr5/j5code/issues/788)).
- 2026-11-30 — Playbook moves use the copy saved at start, and cancel remains available for an unreadable copy ([#795](https://github.com/Jacksondr5/j5code/issues/795)).
- 2026-12-12 — the tools that need a participant as sender are not listed to a delegate; AC45 (Jackson; [#1615](https://github.com/Jacksondr5/j5code/issues/1615)).
- 2026-11-30 — Cancelling a playbook or receiving its owner’s archive or deletion stops the current non-owner holder once. Recovery records that the holder was not stopped ([#789](https://github.com/Jacksondr5/j5code/issues/789)).
- 2026-11-30 — A named step persona is required. A grouped Inbox request covers persona picks for the run. The Blocked flag clears when the owner’s other open requests close, even if the step still needs a holder ([#792](https://github.com/Jacksondr5/j5code/issues/792)).
- 2026-11-30 — Agents check saved playbooks for matching requests. Scheduled starts require the configured task to name the playbook ([#793](https://github.com/Jacksondr5/j5code/issues/793)).
- 2026-12-20 — the eleven `j5_playbook_*` tools fold into `j5_playbook` (list, read, save, start) and `j5_playbook_run` (current, next, back, assign, revise, complete, cancel), with no aliases; a run's operating rules moved from standing instructions into the `next` field of its results ([#1511](https://github.com/Jacksondr5/j5code/issues/1511)).
- 2026-12-20 — `j5_list_personas`, `j5_read_persona` and `j5_propose_persona` become `j5_persona`, and `j5_list_artifacts`, `j5_read_artifact` and `j5_write_artifact` become `j5_artifact`, each with an `action`; a draft's result carries `next`, and a queued message's `deliveryNotice` names `t3_queue` and the receiver's thread in place of a standing instruction ([#1511](https://github.com/Jacksondr5/j5code/issues/1511), [#1699](https://github.com/Jacksondr5/j5code/issues/1699)).

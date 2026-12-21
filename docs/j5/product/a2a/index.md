---
title: "Agent-to-agent communication"
kind: definition
---

# Agent-to-agent communication

## Problem

Single agents can get more done than ever before, but there are still limits. Context spent on building pushes important conversation with the user out of the window. Independent reviewers bring a fresh perspective. Frontier models waste usage on simple tasks that could be completed by cheaper ones. There is great value in letting agents talk to one another and coordinate work.

However, this must be done at the platform level. LLMs are not reliable and have their limits:

- Many A2A communication systems rely on polling or outside event triggers. The platform knows what is happening and can ensure timely delivery.
- Agents fall over all the time, the platform can notify the calling agent or user when that happens.
- When a user spawns many agents, they won't always pay attention to them all. Having a way for the agent to get in touch with the user beyond a "done" or "question" notification is needed.

Agent-to-agent communication is J5's answer: a way for agents and people to talk to each other that is **durable** (nothing is lost when a process ends), **measured** (the platform records what actually happened rather than trusting what an agent says happened), and **legible** (a person can see who is waiting on whom, for what, and since when).

## Definition

Agent-to-agent communication has four layers. Each one exists to make a specific failure impossible to hide.

### Transport

J5 carries a message by using upstream's thread injection: the message becomes text in the receiver's conversation. Formatted with the right metadata so the agents and users can understand it.

### The ledger

Every project has a **communication ledger**: an append-only record of everything that happens in communication — every message sent, every delivery outcome, every Exchange opened and closed, every silence notice, every participant joining or leaving.

The ledger is the source of truth. Nothing in it is ever edited or deleted, and every message in it is delivered. The ledger survives restarts, so a question asked before the server went down is still open when it comes back.

### The Exchange

An **Exchange** is one open question between two participants. It begins when one participant asks the other something, it stays open for as long as the other has not answered, and it ends with the answer. The platform tracks Exchanges so that _waiting_ is visible and attributable: at any moment the platform can say who owes whom an answer, about what, and for how long. This is the fact the inbox, the Fleet page and the silence notices are all built on.

An Exchange is never called a thread. A thread is a whole conversation; an Exchange is a single question that travels through conversations.

### Projections

A **projection** is a view the platform builds from the ledger — the inbox, the facts on the Fleet page, the communication graph, the playback of any earlier moment. Nothing is ever entered into a view directly. If a view is wrong, it is thrown away and rebuilt from the ledger, and it comes back the same. This is what lets the ledger be the only thing that needs to be trusted.

## How an Exchange works

There are three kinds of message.

- A **plain message** carries information and creates no obligation. Agents send these to each other freely.
- An **ask** opens an Exchange: the receiver now owes a reply. An ask carries a one-line **intent** that says what is being asked, so the question is legible wherever it is listed without opening the conversation. An ask to a person also carries an **urgency**, which says how soon the answer is needed.
- A **reply** names the Exchange it answers and closes it.

**Between agents**, one Exchange is open per pair of participants at a time. If the same agent asks the same peer again while the first question is still open, the second ask joins the open Exchange as a follow-up rather than opening a second one, so a chatty pair does not manufacture a pile of separate obligations. One reply closes the Exchange and everything that joined it.

**To a person**, an agent may hold several open asks at once, because distinct questions deserve distinct inbox items. A follow-up to a question the person has not yet answered is explicit: the agent references the open Exchange by its id — the id it received when it asked, and which every envelope on that Exchange carries — and the follow-up joins that Exchange and is shown beneath the original ask, so the person always sees the whole question.

**Closing** is mechanical. An Exchange closes when the reply arrives, when the sender withdraws its own ask, or when the receiver is retired. Whether the reply was _complete_ is not the platform's judgment: a sender who is not satisfied opens a new Exchange about the earlier one, and the platform never decides that on its behalf.

## Participants

A participant is anything that takes part over the ledger: an agent, a person, a machine participant, or an outside agent. Every thread that is not a provider-native Subagent, a delegate, or the thread an agent step of one of upstream's Workflows runs in, is an agent participant in the ledger of its project, from the moment the thread exists. A workflow step's thread answers to its run, which the server drives, so it is listed to no one, sends and receives no ledger messages, and is reached from its run. When upstream moves a thread to another project (Turn into project), its agent moves to that project's ledger with it. It keeps its id, so whoever holds the id still reaches it. Its past messages and its open Exchanges stay in the ledger where they began, and still close there. Its placement and Crew membership stay where they were. People are global — one person id, known across every project on the server — and nothing anywhere may assume there is exactly one of them. Provider-native Subagents and delegates, including a delegate another machine started here, are never participants.

A **machine participant** is a registered non-agent sender — a scheduled scraper, a watchdog, a shell script — and is how machine events enter the fleet as first-class work sources. It belongs to one project, which never changes; it has a server-unique name and, unlike an agent, no thread. It sends plain messages only, and nothing can be delivered to it, so no Exchange is ever open with it and no silence is measured about it. It acts only through a token bound to its own participant id; nothing else can send as it.

An **outside agent** is an agent J5 did not start, signed in to the server's MCP endpoint through upstream's sign-in: Claude Code or Codex in a terminal, a chat app, a bot. Each sign-in is one participant. Its id is `outside:` followed by the sign-in's session id, and it is shown by the label its client registered. Two sign-ins with the same label are two participants with the same name. It needs no registration: it exists from its first message or its first spawn, and revoking the sign-in in Settings → Connections ends it: its next call is refused. A message it already sent is still delivered. It has no thread and no project. It joins no ledger and appears in no address book. Like a machine participant it sends plain messages only, and nothing can be delivered to it, so no Exchange is ever open with it and no silence is measured about it.

An outside agent differs from every other sender in three ways. Its message is recorded in the receiver's project, because it has none of its own. It reaches agents on its own server only; to reach an agent on a peer server it signs in to that server. And the level the person approved at sign-in caps every message it sends, one that asks for no steer or restart included: the receiver may not run with broader permissions than that level. The level is checked when the message is sent, not when it lands. A queued message is still delivered if the person raises the receiver's permissions after it was sent. An agent in a thread is checked this way only when it steers or restarts another agent's turn. The sign-in level is a promise the approval page makes about an agent the person does not watch, so it holds for everything that agent does. A client approved as read-only sends nothing and starts nothing.

An outside agent can start an agent with `j5_spawn_agent`. It has no project, so it names the one the new agent joins, or asks for none. It has no checkout, so it picks a new worktree, one of the project's worktrees, or the project's main checkout. The new agent sits at the top level of its project, with the outside agent recorded as its spawner. Its first turn says an outside agent started it, names that agent by its label, and says `j5_send_message` cannot reply to it. The sign-in level caps the new agent's permissions in every case. With no mode asked for, the agent runs at that level. A persona whose policy is broader than the level is refused, which is stricter than for an agent in a thread, whose persona spawn has no ceiling.

Every participant can message every other participant that can receive: an agent receives from anyone, a person receives only asks, and a machine participant and an outside agent receive nothing. No project, no placement in a tree and no Role restricts who may talk to whom; the hierarchy carries decisions, never messages, and a Captain commands its Crews by briefing them, never by routing their messages. An agent cannot message itself. A participant may live on a peer server; the sender addresses it by the same id, the address book names the server it lives on, and the platform carries the message across as defined in [cross-device](../cross-device.md). The platform states identity facts wherever it speaks: the envelope names the sender, the address book marks the caller's own row, and a spawned agent's first turn tells it who it is.

## Delivery

Delivery is **log-first**: the ledger row is the act, and delivery is an attempt recorded against it. A successful attempt is a **delivery receipt**; a failed one is retried; a failure past the retry limit is a **delivery alarm** — a visible fact attributed to the sender, never a silent loss, and never assumed repaired because time passed or a later message got through. "Was it delivered" and "was it answered" are independent facts. When the receiver lives on a peer server, the attempt crosses to that server, which records its own received row before delivering. Across servers the receipt means the peer server accepted the message; delivering it into the thread is that server's own delivery, which retries and alarms there, attributed to the sender. Failure to reach a peer server the sender's server sends to directly retries and alarms on the sender's server; a message for a peer server that polls is stored until it polls, and its acknowledgement is the receipt. An alarmed message, a message the peer server refuses, or one cancelled before it was delivered, is reported to its sender in one not-delivered notice that names the message (by the id its send returned, and an ask also by its intent), the receiver, and why; an alarmed one may still have arrived, and the notice says so. A sender on a peer server is not told when the receiving server's own delivery into the thread alarms after its receipt. A refused ask's Exchange ends with its notice; an alarmed ask's stays open until its sender withdraws it or a reply arrives. "Peer" in this definition means another agent; another server is a **peer server**, defined in [cross-device](../cross-device.md).

Two policies govern what happens when a message reaches an agent whose turn is running, and they are independent of each other.

The **agent-side policy** is upstream's `auto`: a message to an agent whose turn is running **steers** into that turn where its provider can take it, and otherwise **queues** behind the turn and starts when it ends (Jackson, 2026-11-22). It queues too whenever anything is already queued for the receiver, so messages reach it in the order they landed, and when steering the turn would interrupt its running tools, as on Cursor ([divergence D51](../upstream.md)). A sending agent may ask on `j5_send_message` for `queue`, which always waits for the turn, or for upstream's other choices: **steering**, which also reaches a provider that takes a message mid-turn only by interrupting and restarting, and **restarting**, which interrupts the turn and restarts it with the message; those two follow upstream's rule that the receiver may not run with broader permissions than the sender (Jackson, 2026-10-11). A message steered into a turn is the ordinary envelope, whose header says J5 Code delivered it and that it is not part of the tool result it may arrive beside. On Claude it waits for the turn's running tool calls and is read at the next tool result, inside the same turn, as Claude Code does with a message typed mid-turn. What the agent does with it is the agent's judgment, exactly as with any other message; the platform adds no guidance about whose instructions win. Platform notices always queue.

A queued message costs its receiver a whole turn, so a stream of small updates becomes a stream of turns. When a sender's message will wait behind the receiver's running turn, the platform tells the sender at once, with the measured backlog, and advises one message in place of many. It advises; it never refuses or holds a send.

The receipt for a queued message records that it **joined the receiver's queue**, not that its turn started. Whether it is waiting, held, running or gone is the state of the run it became, read from that run when something needs it; the ledger keeps no second copy. A queued message that leaves the queue unread, because a person removed it or its run was cancelled before it started, is told to its sender in a platform notice that quotes how the message began, so the sender can send it again. An ask is reported on its Exchange instead, as a stopped receiver. Nothing is told for a message promoted into the running turn, which was read, or for one that went with an archived receiver. A sender on a peer server is not told: a peer server accepts a platform notice only for an Exchange (Jackson, 2026-10-12).

The **person-side policy** is upstream's: whether the person's own send steers or queues, the shortcuts for choosing, and how the composer and the queued rows present a steer follow upstream on every client (documented in upstream's `docs/user/composer.md`). J5 adds nothing to the person's steer.

## The person as a participant

A person takes part in the same protocol as an agent, with two differences that follow from being a person.

Delivery is the **inbox**, not a conversation. An ask to a person lands in their inbox, gathered across every project on the server. The person's answer, exactly as written, is the reply that closes the Exchange and reaches the asker — no relay, no summary. A person receives only asks; a plain message to a person is refused, because a plain message carries nothing the sender's own thread does not already show, and if the person must see something then seeing it _is_ the obligation. The person never opens an ask through the platform: their channel to an agent is that agent's thread, which they can open at any time, and their only act on the ledger is the answer that closes an Exchange.

Silence is **never measured about a person**. A person has no turn that ends. How long their open asks have waited is a fact the inbox and the Fleet page show; nothing nags.

## Silence

**Silence is measured; replies are asserted.** When an agent's turn ends without a reply it owed, the platform — never the agent — records a **silence notice**: the measured facts of what happened, not a conclusion about why. The facts are the turn that ended and how, whether the delivery was ever processed, every open outbound Exchange the agent holds, and any error or stop.

The platform names five kinds of silence: the turn ended without the owed reply; the turn errored; the agent was stopped, which tells the waiter not to retry; the agent is itself waiting on a person, and whether that person has seen the ask; and the agent is blocked on a peer, naming the peer. A notice informs the waiter. It never closes the Exchange, and it never claims to know whether the agent forgot or is waiting on something first — that is the waiter's judgment to make with the facts in hand.

A J5-spawned Peer Agent's native question is separate from an Exchange. The platform tells its placement parent which thread and request to read. A live question is described as blocked; a message question may leave the agent working. The parent may answer through upstream's `t3_pending_request` tool when permitted and the answer follows the task or the person's instructions; otherwise it asks the person to answer in the original thread. Resolving the question removes a notice still queued for the parent; a notice already delivered stays as history. This applies to live Crew seats too, when their harness still permits native questions. Archived or deleted threads and retired Crew seats do not raise these notices. With no reachable placement parent, no parent notice is sent; an actionable question still appears as an Inbox link to the agent's thread. Forks and ordinary threads placed under an agent do not gain this routing; J5-spawned agents retain it when their placement parent changes. A J5-spawned Captain still notifies its placement parent about its own questions, while those questions stay inline rather than being duplicated in the human Inbox. Delegates use upstream's own parent notification.

Native-question answers use upstream's `t3_pending_request` tool and response command. Access follows the caller's runtime and interaction modes across the environment; being a placement parent grants no extra permission, and being unrelated is not an additional refusal. The existing request records the answer and resolution, but does not identify the responder or create a J5 ledger act. Native questions stay outside Exchanges and their attributed replies.

A parent does independent work or ends its turn so question and completion notices can reach it. An agent may wait on another thread with upstream's `t3_thread_wait`, but notices and messages queue behind the turn that is waiting, so they reach it only once the wait returns; ending the turn gets them there sooner. Upstream's delegated-task wait returns when its delegate asks a blocking question.

Notices follow native-question updates and relevant run changes; there is no startup sweep. A question left pending across a restart needs a later qualifying event to notify its parent. Provider approvals and private secret requests do not use this notification.

## Envelopes

Every delivered message is wrapped in an **envelope**: the platform's wrapper that tells the receiving agent who sent this and from which project — and, for a sender on a peer server, which server — and what it now owes and how to discharge it. A machine participant's envelope says that the sender is automated and cannot receive a reply, so the agent acts on the message directly and takes any question to a person or a peer. An outside agent's envelope names it by its label and its id, names no project, and says that `j5_send_message` cannot reply to it. Envelope wording is versioned configuration rendered from one place, so the channels never drift, and it is written in plain words for an agent reading it in the middle of its work. A person's reply also names the ask it answers, by its intent and id, because an agent may hold several asks with that person. People reading the app see the letter, not the envelope.

## Vocabulary this definition owns

message, ask, reply, plain message, Exchange, intent, urgency, obligation, envelope, communication ledger, projection, delivery receipt, delivery alarm, silence notice, queue, steer and restart, machine participant, outside agent. The [glossary](../glossary.md) points here for each of them. Provenance and placement are organization, not communication, and are defined with the [Fleet page](../features/fleet-page.md).

## Acceptance criteria

### The ledger

1. Every message an agent or person sends through the platform is recorded in the ledger of the sender's project before the sender's call returns.
2. Nothing in a ledger is ever edited or deleted, and every recorded message is delivered; a server restart loses nothing.
3. A message between participants in different projects appears in both projects' ledgers with a shared correlation id, and a crash between the two writes leaves the sender's row visible rather than losing the message.
4. Every projection can be rebuilt from the ledger to an identical result, and a mutated projection row fails the equivalence check.

### Exchanges

5. An ask opens an Exchange between its sender and receiver, carries a one-line intent, and carries an urgency when the receiver is a person.
6. While an Exchange is open between two agents, a further ask from the same sender to the same receiver joins it as a follow-up rather than opening a second Exchange.
7. An agent may hold several open Exchanges with the same person at once, each shown as its own inbox item.
8. A follow-up to an open ask to a person references that Exchange by its id, joins it, and is shown beneath the original ask in the inbox.
9. One reply naming the Exchange closes it, together with every follow-up that joined it; the sender may withdraw its own ask; the receiver's retirement closes it with a notice to the sender; nothing else closes it.
10. A message from an agent to itself is refused with an error naming the caller's own id.
11. No project, placement, or Role restricts which participants may message each other.

### Delivery

12. Every delivery attempt is recorded; a delivery that fails past the retry limit is shown as an alarm attributed to the sender, leaves an ask's Exchange open, and is never marked repaired by time passing or by a different message succeeding. The sender is told once, in a notice that the message may not have been delivered, unless the sender is on a peer server that already holds the receipt.
13. A message to an agent whose turn is running is delivered into that turn when the receiver's provider can take it mid-turn without interrupting its running tools and nothing is queued for the receiver, as an ordinary envelope with nothing added; otherwise it is queued and delivered when the turn ends. A sender's `queue` always waits for the turn, `steer` and `restart` land as upstream lands them, and platform notices always queue. On Claude a message never cancels a running tool call.
14. How the person's steer is offered, labeled and sent — in the composer and on a queued row, including whether a send steers or queues by default — follows upstream. An agent's steer or restart is asked for on `j5_send_message` and is defined in that tool's description.
15. Platform notices are always queued, never steered.

### The person

16. An agent-to-person send that is not an ask is refused with an error naming the legal move; a person cannot open an ask through the platform.
17. An ask to a person appears in that person's inbox regardless of which project it came from.
18. A person's answer to an ask is delivered to the asker exactly as written, as the reply that closes the Exchange, and its envelope names the ask it answers by intent and id.
19. No silence notice is ever written about a person.

### Silence

20. When an agent's turn ends without a reply it owed, the platform records a silence notice holding the measured facts and delivers it to the waiter.
21. A silence notice never closes an Exchange. Pending native questions separately notify a placed agent's reachable parent; this notice is not an Exchange and disappears from the parent's queue if the question resolves before delivery.

### Envelopes

22. Every delivered message carries an envelope naming the sender, the sender's project by its id with its title beside it, the sender's server when it is a peer server, and what is owed.
23. The answer a person gives in the inbox reaches the agent wrapped in an envelope that says the Exchange is closed and no further reply is owed.

### Machine participants

24. A machine participant is registered in exactly one project under a server-unique name, its id is `machine:` followed by that name, and registering the same name again returns the existing participant rather than a second one.
25. A machine participant sends plain messages only, through the same command path and replay rules as an agent's send; a send from an unregistered machine is refused with an error naming the registration command.
26. A message addressed to a machine participant is refused with an error naming the legal move, and the address book lists every machine participant as unable to receive a message or open an Exchange.
27. A machine participant's message is delivered wrapped in an envelope that names the sender as automated and states that no reply can reach it; the thread view attributes the card to the machine's name and marks it as automation.
28. A machine participant acts only through a token whose scope is `a2a:send` and whose subject is its own participant id; a token with any other subject, or without that scope, is refused.

### Sending to a busy agent

29. A send to an agent whose turn is running, and which will not take the message into that turn, returns a notice stating how many messages are waiting for it, how many of them the caller sent, and that each will run as its own turn; a send to an idle agent or one the receiver will take mid-turn returns no notice, and no send is refused because of the backlog.

### Outside agents

30. An outside agent is one participant for each sign-in. Its id is `outside:` followed by the session id, it is shown by the label its client registered, and it needs no registration.
31. An outside agent sends plain messages only. An ask, a reply, an intent or an urgency from one is refused with an error that says it cannot receive a reply and names sending without them.
32. An outside agent's message is recorded in the receiver's project, and a retry with the same request id from the same sign-in replays the first result.
33. Every message from an outside agent is refused when, at the time it is sent, the receiver runs with broader permissions than the level the sign-in was approved at, a message that asks for no steer or restart included. A message already sent is delivered whatever changes afterwards, a revoked sign-in included. A read-only sign-in sends nothing.
34. An outside agent reaches agents on its own server only. A message to a person, to an agent on a peer server, or to an id the server does not know is refused with an error naming the legal move.
35. A message addressed to an outside agent is refused with an error naming the legal move, and no address book lists one.
36. An outside agent's message is delivered in an envelope that names the sender as an outside agent by its label and id, names no project, and states that `j5_send_message` cannot reply to it; the thread view attributes the card to its label and marks it as an outside agent.
37. An outside agent's spawn names the project the new agent joins, or asks for none. A spawn that does neither, or that asks for the caller's own checkout, is refused with an error naming the legal move.
38. An agent an outside agent starts sits at the top level of its project and records the outside agent as its spawner. Its first turn names the outside agent by its label and states that `j5_send_message` cannot reply to it.
39. An agent an outside agent starts never runs with broader permissions than the level the sign-in was approved at. With no mode asked for it runs at that level. A broader mode is refused. A persona whose policy is broader is refused with an error that names the level and the legal moves. A read-only sign-in starts nothing.
40. A retried spawn with the same request id from the same sign-in replays the first spawn. The same request id from another sign-in starts its own agent.

### Queued messages

41. A queued message from an agent on the same server that is removed from the receiver's queue before its turn starts is reported to its sender once, in a platform notice naming the receiver and quoting how the message began, and naming who edited it in the queue when that was someone else. A message promoted into the running turn, an ask, and a message that went with an archived receiver produce no such notice.
42. An agent may edit a queued message only if it sent it. Its new text goes inside the message's envelope, so the sender and header stay as they were; an edit to another participant's message or a person's is refused with an error naming cancel, reorder and promote, which work on any queued message. Every edit to a queued message from an agent, whoever makes it, is recorded in the ledger with the new text and who made it.
43. When upstream moves a thread to another project, its agent is listed in that project and no longer in the one it left, keeps its id, and can still answer and be answered on every Exchange open when it moved.

## Scenarios

- **An ask and its answer.** An agent in Billing Migration asks its Captain "which schema version do we target?" with intent "schema target". The Captain's turn ends without replying; the platform records a silence notice and delivers it to the asker, whose next turn sees that the Captain's turn ended without replying. The Captain's next turn replies; the Exchange closes; the asker sees the answer. (AC5, AC9, AC20, AC21)
- **Two questions for the user.** The same agent asks the user "merge now or after the audit?" with urgency _soon_, and separately "may I delete the old branch?". Both appear as inbox items. The agent then learns something relevant to the first question and follows up on it by name; the follow-up appears under that item. The user answers each; each Exchange closes with the exact text delivered to the agent. (AC5, AC7, AC8, AC18)
- **A busy receiver.** An agent in Website Redesign sends a plain message to a peer whose turn is running a long shell command. The message queues; the peer's turn finishes normally; the message starts its next turn. The user, watching the peer, chooses to steer instead — the control says "Steer now" on this provider — and their text is injected into the running turn. (AC13, AC14)
- **A failed delivery.** An agent asks a peer that has been archived. The delivery fails, the alarm is attributed to the asker, told to it in a not-delivered notice, and shown on its Fleet page row; the asker withdraws its ask; the alarm remains a fact but no longer counts as a problem. (AC9, AC12)
- **Across projects.** An agent in Billing Migration asks an agent in Support Rotation for an incident's status; both projects' ledgers carry the Exchange under one correlation id, and the Fleet page shows it as an open ask on both agents' rows. The same holds when the Support Rotation agent lives on a peer server; the address book names that server, and the asker addresses the agent by id all the same. (AC3)
- **A scraper wakes an agent.** The observability scraper of L2 Support Rotation, registered as the machine participant `machine:watchdog`, runs on a schedule and sends "canary 42" to the triage agent from a shell script with a client request id. The agent's thread shows a card from watchdog marked as automation; the agent acts on it and cannot reply to the watchdog. The script retries with the same id after a network blip and gets the original receipt back; nothing is delivered twice. (AC24, AC25, AC26, AC27)
- **An agent in a terminal reports in.** The user runs Claude Code in a terminal on their laptop and signs it in to the server at the level "auto-accept edits". It lists the Billing Migration project, finds the build agent, and sends "the staging deploy is red". The build agent's thread shows a card from "Claude Code" marked as an outside agent, and the envelope tells the build agent that `j5_send_message` cannot reply to it. The build agent fixes the deploy. The terminal agent then tries to message the release agent, which runs in full access, and is refused: that agent runs above the level the user approved. (AC30, AC33, AC36)
- **An agent in a terminal hands off work.** The same terminal agent finds a flaky test it has no time for. It starts an agent in the Billing Migration project, on a new worktree, with a brief to fix the test. The new agent appears at the top level of that project, marked as started by "Claude Code", and runs at "auto-accept edits" because that is the level the user approved. Its first turn tells it that an outside agent started it and that `j5_send_message` cannot reply to it. The terminal agent then tries to start a second agent with a persona that runs in full access, and is refused: the persona is above the approved level, and the error says to pick a persona within it or sign in again at a higher level. (AC37, AC38, AC39)

## History

- 2026-08-14 — the communication graph drafted; former open questions 1–4 ([record](../../worklog/2026-08-14-communication-graph-draft.md)).
- 2026-08-16 — design settled; former D1–D10, this file's earlier form.
- 2026-08-21 — design review: former R3 (closure is mechanical, completeness is the sender's judgment), R4 (notices are measured facts; labels are read-time policy), R10 (a follow-up may name an earlier Exchange), R22 (Captains are never routers), R25 (time facts in envelopes) ([record](../../worklog/2026-08-21-design-review.md)).
- 2026-08-24 — Subagent and Peer Agent distinguished; `delegate_task` excluded, so former D1's delegation edges no longer exist ([record](../../worklog/2026-08-24-spawn-terminology-session.md)).
- 2026-08-31 — self-send refused; identity facts stated by the platform ([record](../../worklog/2026-08-31-picker-and-self-messaging-rulings.md)).
- 2026-09-02 — a person receives only asks and replies ([record](../../worklog/2026-09-02-human-addressed-sends-ruling.md)).
- 2026-09-03 — agent deliveries queue; only the person steers; former QS1–QS4 ([record](../../worklog/2026-09-03-queue-vs-steer-ruling.md)). 2026-09-05 — the person-side default returns to upstream's (steer on send, an explicit queue shortcut) with the upstream integration (PR #112); the agent-side queue policy, the Astra exception and the truthful-steer guard stand, and the two policies are recorded as independent.
- 2026-09-04 — the Codex Astra exception ([record](../../worklog/2026-09-04-astra-peer-delivery.md)); 2026-09-08 — a person never opens an ask through the platform; their only ledger act is the closing answer (the 2026-08-14 design's person-as-sender is dropped; the unused person-origin envelope channel goes with it, issue #119). Same day, the delivery guidance that path appended ("continue the unfinished task… change course only when the user's instructions require it") is removed: an agent told by a peer that it should change course should not wait for a user who may never come; the model's behavior is observed instead (issue filed).
- 2026-10-12 — the Codex Astra exception covers every Codex GPT 6 model: Luna and Sol take messages during work as Astra does (Jackson, [#569](https://github.com/Jacksondr5/j5code/pull/569)).
- 2026-10-22 — the exception covers Claude: an agent's message joins a running Claude turn without cancelling its tool calls, with the turn kept open for a late message. AC13 rewritten (Bryant).
- 2026-09-05 — rewritten into the definition shape; 2026-09-07 — provenance and placement moved to the Squadron definition (they are organization, not communication). One change of substance: an agent may hold several open asks to a person, with explicit follow-ups shown in the inbox — reversing the one-ask-per-person rule of 2026-09-02 (issue #111). Former identifiers: D1 → Participants (delegation half retired); D2 → Participants; D3, D8 → The ledger, AC3; D4 → AC5; D5 → Delivery, AC1; D6 → Silence, AC20; D7 → the A2A plan; D9 → The Exchange; D10 → the Squadron definition (placement and provenance), with its obligation half being the Exchange; R3 → How an Exchange works, AC9; R4 → Silence; R21 → the Squadron definition; R22 → Participants; R25 → Envelopes, AC22; QS1–QS4 → Delivery, AC13–AC15.
- 2026-09-15 — machine participants: registered non-agent senders with an immutable Squadron home and no thread, plain sends only, never receive, token-bound identity through the `a2a:send` scope; AC24–AC28 and the scraper scenario (issue #74).
- 2026-09-24 — the truthful-steer layer is retired with the upstream V2 advance: the person's steer and queue presentation follows upstream's as-is, and AC14 keeps only the rule that a person alone steers; remaining steer UX gaps are tracked in the upstream give-back backlog (issue #276).
- 2026-09-16 — a receiver's Squadron may live on a peer server; addressing, envelopes and delivery facts are unchanged, and peering itself is defined in cross-device ([record](../../worklog/2026-09-16-cross-server-peering-session.md)).
- 2026-10-02 — a receiver on a peer server is no longer hidden: the address book names its server, the envelope of a message from a peer server names that server (AC22), and a message to a peer server that polls is stored until it polls; refused and cancelled deliveries reach the sender as not-delivered notices. Peering itself, and poll mode, are defined in cross-device ([record](../../worklog/2026-10-02-peering-poll-mode-session.md)).
- 2026-10-03 — a sender whose message will wait behind a busy receiver is told the measured backlog when it sends; AC29 (issue #424). Merging queued messages and refusing past a limit were rejected; receivers on peer servers are issue #425.
- 2026-10-07 — Squadrons retired: a thread's home is its project, which upstream fixes when the thread is created, and the ledger is keyed by project (Jackson, 2026-10-05; [#412](https://github.com/Jacksondr5/j5code/issues/412)).
- 2026-10-11 — a sending agent may ask for a steer or a restart; the queue stays the default and the GPT 6 exception stands. AC13 and AC14 rewritten: AC14 no longer says only a person steers (Jackson, [#519](https://github.com/Jacksondr5/j5code/issues/519)).
- 2026-10-12 — outside agents: an agent signed in from outside the app is a participant for each sign-in, with no thread and no project. It sends plain messages to agents on its own server, recorded in the receiver's project and capped on every send by the level the sign-in was approved at. Nothing is delivered to it. It starts agents in a project it names, at the top level, under the same cap, personas included. AC30–AC40 and the two terminal scenarios (Jackson, 2026-10-11; [#498](https://github.com/Jacksondr5/j5code/issues/498)).
- 2026-10-12 — a queued message removed before it ran is told to its sender; the delivery receipt is stated as joining the queue, with no stored queued status; AC41 (Jackson, [#504](https://github.com/Jacksondr5/j5code/issues/504)).
- 2026-10-24 — agents get upstream's queue tools: an agent edits only a message it sent, inside its envelope, and the ledger records every edit to a queued agent message with who made it; AC42, and AC41 names the editor (Jackson, [#136](https://github.com/Jacksondr5/j5code/issues/136)).
- 2026-10-18 — envelopes no longer carry the measured time (former R25). It was a bet that agents would act on elapsed time, never built; scheduled tasks, silence notices and the inbox's open-for time cover the needs it named. Whether agents should be told the time is a broader question, not one for the envelope (Jackson, [#29](https://github.com/Jacksondr5/j5code/issues/29)).
- 2026-10-18 — a delivery alarm is told to its sender in one not-delivered notice, as a refusal is; an alarmed ask's Exchange stays open for the sender to withdraw, and a sender on a peer server is not told of an alarm after its receipt. AC12 rewritten (Jackson, [#260](https://github.com/Jacksondr5/j5code/issues/260)).
- 2026-10-19 — a not-delivered notice names its message by the id the send returned, and an ask by its intent too, so a sender with several messages out can tell which one it is about (Jackson, [#670](https://github.com/Jacksondr5/j5code/issues/670)).
- 2026-10-20 — native-question answering retains upstream permission checks and unattributed response records; placed agents receive notices without raw thread waiting ([#674](https://github.com/Jacksondr5/j5code/pull/674), [#281](https://github.com/Jacksondr5/j5code/issues/281), [existing access decision](https://github.com/Jacksondr5/j5code/issues/345#issuecomment-6092125478)).
- 2026-10-27 — upstream's pending-request tools are one `t3_pending_request` tool since its stable v0.1.3.
- 2026-11-04 — a person's reply names the ask it answers in its envelope, now that several can be open; AC18 ([#111](https://github.com/Jacksondr5/j5code/issues/111)).
- 2026-11-07 — a delegate is never a participant, a delegate another machine started here included; an agent may wait on another thread with `t3_thread_wait`, at the cost of the notices queued behind its turn (Jackson, 2026-11-06 and 2026-11-07; [record](../../worklog/2026-11-07-agent-tool-boundary-session.md)).
- 2026-11-09 — an agent moves with its thread when upstream's Turn into project moves the thread; its history, open Exchanges, placement and Crew membership stay behind; AC43 (Jackson, [#539](https://github.com/Jacksondr5/j5code/issues/539)).
- 2026-11-22 — at the advance onto T3 Code v0.1.11, upstream's default no longer aborts a running turn, so the queue is J5's default for now, until it follows upstream's `auto` (Jackson; [divergence D4](../upstream.md)).
- 2026-11-23 — agents' messages follow upstream's `auto`: into a running turn where the provider can take it, unless anything is queued for the receiver or a steer would interrupt its running tools; a sender may ask for `queue`, and a mid-turn envelope says J5 Code delivered it; AC13, AC29 (Jackson, [#1188](https://github.com/Jacksondr5/j5code/issues/1188); [divergence D51](../upstream.md)).
- 2026-12-13 — the thread an agent step of upstream's Workflows runs in is not a participant, as a Subagent's and a delegate's are not (Jackson, 2026-12-13, at the advance onto T3 Code v0.1.12, which brings Workflows).

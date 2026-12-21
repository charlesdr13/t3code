# Using T3 Code's guides

J5 Code is built on T3 Code, and most of its features are T3 Code's. Their guides in
[`docs/user/`](../../user) are kept as T3 Code wrote them, so they say "T3 Code" and use T3 Code's
command, folders, and links. They apply to J5 Code with the changes on this page.

Two pages are replaced outright: [Install J5 Code](./install.md) and
[Product usage data](./telemetry.md), which also covers agent feedback.

## Names

| T3 Code's guides say                                          | In J5 Code                                                                       |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `t3`, as in `t3 serve`, `t3 update`, `t3 service install`     | `j5`, as in `j5 serve`, `j5 update`, `j5 service install`                        |
| The **t3 command** row in Settings → About                    | **j5 command**                                                                   |
| `npx t3@latest`                                               | Not available: J5 Code publishes nothing to npm                                  |
| T3 home, `~/.t3`, `T3CODE_HOME`                               | J5 home, `~/.j5code`, `J5CODE_HOME` (`T3CODE_HOME` is ignored)                   |
| `~/.t3/workflows/`, `~/.t3/userdata/settings.json`            | `~/.j5code/workflows/`, `~/.j5code/userdata/settings.json`                       |
| `t3code.service`, `com.t3tools.t3code.service`                | `j5code.service`, `codes.jackson.j5code.service`                                 |
| `~/Library/LaunchAgents/com.t3tools.t3code.service.plist`     | `~/Library/LaunchAgents/codes.jackson.j5code.service.plist`                      |
| The `t3code-<domain>-<user name>` task in Task Scheduler      | `j5code-<domain>-<user name>`                                                    |
| The worktree branch prefix `t3/`                              | `j5code/`                                                                        |
| `https://app.t3.codes/new?…` and `t3code://` links            | `https://j5.codes/new?…` and `j5code://` links                                   |
| Releases on `pingdotgg/t3code` and on npm                     | Releases on [`Jacksondr5/j5code`](https://github.com/Jacksondr5/j5code/releases) |
| The App Store, Google Play, TestFlight, and Android beta apps | None: J5 Code has no mobile app in a store                                       |

Other environment variables keep T3 Code's names, such as `T3CODE_HOST`, `T3CODE_CHANNEL`,
`T3CODE_TELEMETRY_ENABLED`, `T3CODE_ENVIRONMENT_LABEL`, which names a server, and
`T3CODE_WORKFLOWS`. T3 Connect is T3 Code's hosted relay; J5 Code doesn't offer it (see
[Features that need T3 Connect](#features-that-need-t3-connect)).

## Languages

Every J5 Code screen follows your language setting, as T3 Code's guides describe, including the
screens only J5 Code has, such as the Fleet page and the Inbox. Text a server or an agent writes,
such as an error's details or an agent's message, stays in the language it was written in.

## Providers

J5 Code works with every provider T3 Code supports. T3 Code's provider guides in
[`docs/user/`](../../user) cover each provider's setup.

J5 Code's own features are built and tested on four providers: Claude Code, Codex, Cursor and
Antigravity. J5 Code's own features include Crews, personas, Playbooks, messages between agents,
and skills.

The other providers, such as Grok, OpenCode, Kiro, Pi, Muse Code, fx and ACP Registry agents, work
as T3 Code ships them. J5 Code's features may be partial on those providers.

### Limits on the four providers

Each provider below lists what works only in part, then what isn't supported.

A persona runs only on a provider that enforces the persona's access level. You can still choose
a provider that can't enforce the persona's access level for a model entry, and save the persona.
The persona editor marks that entry. A launch skips that entry and uses the next entry that can
run. Nothing at launch says that an entry was skipped; the thread shows the model the persona runs
on. When no entry can run, the persona shows as **Blocked**, with the reason for each entry. See
the access table in [Personas](./personas.md#persona-library).

#### Claude Code

**Partial functionality**

- **Persona access.** A Read-only persona runs on Claude. A Workspace-write persona doesn't run on
  Claude. See [Personas](./personas.md#persona-library).

**Not supported**

- **Models for subagents.** Claude starts its own subagents on a model Claude chooses.
  **Models for custom members** doesn't cover those subagents. See [Crews](./personas.md#crews).

#### Codex

**Not supported**

- **Models for subagents.** Codex starts its own subagents on a model Codex chooses.
  **Models for custom members** doesn't cover those subagents. See [Crews](./personas.md#crews).

#### Cursor

**Partial functionality**

- **Messages from other agents.** When a Cursor agent is busy, a message from another agent waits
  until the Cursor agent's turn ends, because a message mid-turn can cancel the Cursor agent's
  running tool calls. When the sending agent asks to steer, the message reaches the running turn
  and may cancel the Cursor agent's running tool calls. Your own messages follow the
  **Follow-up behavior** setting. See [Peer messages in J5](./j5-peer-messages.md).
- **Modes below Full access.** Cursor below Full access needs a machine where Cursor's sandbox
  runs. When Cursor's sandbox can't run, such as on some Linux virtual machines, every Cursor turn
  outside Full access fails with a generic provider error. Tracked in
  [#1628](https://github.com/Jacksondr5/j5code/issues/1628).

**Not supported**

- **Auto-accept edits.** Cursor refuses J5 Code's tools in Auto-accept edits, without asking. A
  Cursor conversation you start in Auto-accept edits can't message other agents, propose a crew,
  or use other J5 Code tools, and the refused tool call looks like a success until you expand it.
  A Cursor crew member or Peer Agent would be cut off the same way, so J5 Code won't start a
  Cursor crew member or Peer Agent in that mode
  ([#1595](https://github.com/Jacksondr5/j5code/issues/1595)). Use Full access or Auto.
- **Read-only and Workspace-write personas.** J5 Code runs only Full access personas on Cursor, so
  a Read-only or Workspace-write persona doesn't run on Cursor. See
  [Personas](./personas.md#persona-library) and
  [#1591](https://github.com/Jacksondr5/j5code/issues/1591).
- **Supervised mode.** Cursor exposes no approvals. In Supervised and Auto, Cursor's own
  Auto-review decides each tool call, and no approval reaches you.
  Supervised on Cursor is not supported, and J5 Code can't approve its tools in advance on Cursor.
  See [Crews](./personas.md#crews) and
  [divergence D3](../product/upstream.md#d3-j5s-tools-are-pre-approved-on-codex-claude-and-antigravity-only).
- **Models for subagents.** Cursor starts its own subagents on a model Cursor chooses.
  **Models for custom members** doesn't cover those subagents. See [Crews](./personas.md#crews).

#### Antigravity

**Partial functionality**

- **Approving J5 Code's tools in advance.** J5 Code approves its own tools in advance on
  Antigravity only when Antigravity calls them as MCP tools. See
  [divergence D3](../product/upstream.md#d3-j5s-tools-are-pre-approved-on-codex-claude-and-antigravity-only).
- **Six J5 Code tools.** Antigravity reaches six J5 Code tools only through a shell command:
  `delegate_task`, `j5_send_message`, `j5_spawn_agent`, `j5_propose_crew`,
  `j5_request_crew_member` and `schedule_task`. Those calls show as **Ran command**. Below Full
  access, those calls ask for approval. Tracked in
  [#1571](https://github.com/Jacksondr5/j5code/issues/1571).

**Not supported**

- **Read-only and Workspace-write personas.** Antigravity enforces only Full access, so a Read-only
  or Workspace-write persona doesn't run on Antigravity. See
  [Personas](./personas.md#persona-library).
- **Skill catalog.** J5 Code's skill catalog installs skills for Codex, Claude and Cursor, not
  Antigravity. Antigravity keeps its own skill discovery for now. See [Skills](./skills.md).
- **Models for subagents.** Antigravity starts its own subagents on a model Antigravity chooses.
  **Models for custom members** doesn't cover those subagents. See [Crews](./personas.md#crews).

## Features that need T3 Connect

J5 Code doesn't offer T3 Connect, so the features that work only through it are left out, and
the guides that describe them don't apply:

- **Share with guest**, in [Guest links](../../user/guest-links.md), on web, desktop and mobile.
  To bring someone into a thread, share it with a person instead; see
  [People and sharing](./people-and-sharing.md).
- **Use J5 Code in another app (MCP)**, the setup in the command palette and
  **Settings → Sharing & access** that [Outside agents](../../user/outside-agents.md) starts
  with. Use its **Something else…** route instead: copy the environment's MCP URL and add it in
  the app as a remote MCP server with OAuth.
- The **Phone** section of the [Welcome page](../../user/welcome-page.md).
- Approving new devices that sign in through T3 Connect, and the notice that one signed in.
- **Send connection traces** in the mobile app.
- `j5 connect`, T3 Connect sign-in, and [T3 Connect troubleshooting](../../user/t3-connect-troubleshooting.md).

## Updating

[Updating](../../user/updating.md) works as described, except:

- Servers update from releases on GitHub (`Jacksondr5/j5code`), not from npm. **Update
  everything** asks each server for the app's own version; if that version has no J5 Code
  release, such as a development build, that server's update fails and says so.
- A server installed from npm (`@jacksondr5/j5code` 0.0.43 or earlier) cannot update itself to a
  release archive: **Update server** fails because no newer npm version exists. Follow
  [Migrating to release archives](./migrating-to-release-archives.md) on that machine once; later
  updates work from the app and with `j5 update` again.

### Updating to the release based on T3 Code 0.1.12

- `J5CODE_SERVER_NAME` is no longer read. If you set it to name a server, set
  `T3CODE_ENVIRONMENT_LABEL` to the same name instead, wherever you set the old one: a shell
  profile, a script, or the service's `service.env`. Until you do, the server goes back to its
  machine's name.
- The first start after the update takes longer than usual, because the server upgrades its
  database. The desktop app shows the progress.
- J5's mobile app needs a new build for this release.
- No level gains a permission, so no device reconnects or pairs again for this update.
- Update both servers of a link before you remove it, or change a direction's tools to **Off**.
  If only one of the two has this release, the link is still removed, but the session it held on
  the other server stays until it runs out, and J5 Code says so. Revoke it in that server's
  **Settings → Sharing & access**.

### Updating to the release based on T3 Code 0.1.11

- Owners gain one more permission. Their devices keep their sessions through the update and pick
  it up with their next new session, when their level changes or they pair again, so no device
  reconnects or pairs again for it. The permission belongs to T3 Connect, which J5 hides.

### Updating to the release based on T3 Code 0.1.7

- The server starts trimming its event log, as T3 Code 0.1.7 does, keeping recent events. Trimmed
  events can't be recovered. J5 Code keeps who answered each prompt in a shared conversation in
  its own records, so those names stay, but if you go back to an earlier J5 Code release, it shows
  answers whose events were trimmed without who gave them.
- J5's mobile app needs a new build for this release.

## Running in the background

[Running in the background](../../user/background-service.md) works as described, with these
additions:

- `service.env` cannot override `J5CODE_HOME` either.
- Where the guide says "a version before 0.1.0", read "a J5 Code version that kept its database in
  `state.sqlite`".

## Remote access over SSH

In [Remote access](../../user/remote-access.md), the desktop app's first SSH launch downloads the
J5 Code server release for the desktop app's version to `~/.j5code/runtime` on the host. The host
must be Linux x64 or an Apple Silicon Mac.

## Linked environments

In [Remote access](../../user/remote-access.md), a linked environment lets agents on one machine
use tools on another. In J5 Code on web and desktop, a link does more, and you set it up once:

- **A link also carries messages.** Agents on two linked J5 Code servers can message each other,
  in both directions. [Connecting two J5 servers](./j5-peering.md) explains how messages travel.
- **Each direction has its own Tools level.** You choose what agents on each server may do on the
  other: **Off**, which leaves messages only, or one of T3 Code's access levels. Both start at
  Supervised.
- **You don't paste a pairing code, and rarely type an address.** Add the other server to this app
  first, with **Add environment** and a pairing link that manages access. J5 Code finds the
  address each server reaches the other at; when it can't, or you know a better one, enter it
  under **Change**. Tools need an https address or a Tailscale name (ending `.ts.net`): where J5
  Code finds only a plain http address, it asks for one of those, or for that direction's tools
  to be Off. You also don't need to visit
  **Settings → Labs**: choosing a level turns on the Linked environments beta on the servers
  involved, and says which.

### Link servers

You can link two servers on the same machine, at a loopback address such as `127.0.0.1`, which
T3 Code refuses. The address must still answer as the server you picked.

1. Open **Settings → Environments → Linked environments** and choose **Link**. J5 Code also offers
   this when you add an environment; choose **Not now** to skip it.
2. Pick the server to link, and tick the servers to link it with. A server that can't be linked
   says why.
3. Each ticked server says how messages will travel between the two. J5 Code checks which server
   can reach which and picks the safer way: a server that may be off polls, so messages for it
   wait until it does. Choose **Change** to pick another way,
   or to give that pair its own Tools levels.
4. Choose the two Tools levels, then **Link**. Each pair then says whether it was linked. If
   tools could not be set up in one direction, messages still work and that direction is left
   **Off**: choose a level on the pair's row to try again.

### Change, renew or remove a link

Every pair is one row under **Linked environments**.

- **Change a level** with the pair's Tools pickers, at any time. Two servers that only exchange
  messages gain tools the same way: choose a level in place of **Off**.
- **Tools stay on while agents use them.** Tools unused for 30 days run out, and the row says when
  that will happen. Once they have run out, the row offers **Renew**; **Renew tools** is also in
  the row's menu (**⋯**). One renewal covers both directions, and messages keep working in the
  meantime.
- **Remove…**, in the row's menu, ends the link on both servers. To stop only what one server's
  agents may do on the other, set that direction to **Off**. If this app can manage only one of
  the two servers, it warns that the other keeps its side until you remove the link there too.
  If the other server can't confirm that it ended its side, such as when it is offline, J5 Code
  says so: revoke the link in that server's **Settings → Sharing & access**.

### When an agent asks for a link

An agent's link request sets up messages too, and tools in the one direction the agent asked
for. Pick the server and the level, then **Link**. If that server isn't in this app, add it under
**Environments** first. When a link's tools have run out, the agent's next request renews them.
Agents can ask once a server has its first link.

A link made in the mobile app, or with `j5 environment link`, works as T3 Code's guide describes:
one direction, with no messages. Its row on web and desktop offers **Set up messaging**. This
includes linking several environments at once, which the mobile app and
`j5 environment link --from` offer; on web and desktop, **Link several…** isn't offered, so link
each pair in turn.

### What J5 Code leaves out

T3 Code's guide describes four things J5 Code doesn't offer, for now:

- **The map.** **Settings → Environments** is a list in J5 Code, on every screen size.
- **Also link … back.** A J5 Code link already covers both directions, each with its own level.
- **Linking a machine through another one.** Add the machine to this app with **Add
  environment**, then link it.
- **Connect, from a thread on a linked machine.** A task that ran on a linked machine opens
  read-only, and only for an Owner of the server you opened it from. To work in that thread, add
  its machine to this app with **Add environment**.

## Workflows

[Workflows](../../user/workflows.md) work as described, with J5 Code's names. They are a Labs
feature, off by default, and only an Owner turns them on, in **Settings → Labs → Workflows**.

- **Files** live in `~/.j5code/workflows/`, the `workflows` folder of the J5 home, or wherever
  `T3CODE_WORKFLOWS` points. J5 Code never reads `~/.t3/workflows/`.
- **The command** is `j5 workflow`, with the same subcommands: `j5 workflow start`, `list`,
  `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks` and `store`.
- **Without a desktop,** turn workflows on with `"workflowsEnabled": true` in
  `~/.j5code/userdata/settings.json`.
- **Inside a file nothing changes.** `T3`, `T3.workflow(…)`, `Effect`, `Schema` and `Option` are
  the same, so a workflow written for T3 Code runs in J5 Code once it is in J5 Code's folder.
- **The `t3-workflows` skill** teaches an agent `~/.t3/workflows` and the `t3` command. If you
  copy it into your agent's skills folder, tell the agent J5 Code's folder and command, or it
  writes the file where J5 Code never looks.

Once workflows are on, anyone who is an Owner or a Collaborator on the whole server can follow
runs, answer their questions, and edit definitions. Someone who reaches only a project or a thread
doesn't see workflows.

Three things work differently from the guide:

- **Questions stay on the Workflows page.** A workflow's question shows under **Needs you** there.
  It doesn't appear in the J5 Code Inbox.
- **A workflow's agents aren't participants.** Other agents can't message the thread an `agent`
  step runs in. Open it from its run.
- **A step can't continue a thread on a linked J5 Code server.** A step can start a thread there.
  Continuing that thread from a later step fails at once, with a message that the tool was not
  found.

## Projects with several repositories

[Projects with several repositories](../../user/multi-repo-projects.md) work as described, with
these differences:

- **Only an Owner approves a project's worktree layout commands.** T3 Code lets anyone who can
  use the terminal approve them.
- **Worktree setup depends on who writes to a crew member first.** If you write first in chat,
  the project's setup script runs. Approving the roster alone doesn't count. If the Captain or
  another agent writes first from a thread on the member's server, J5 checks the sender's access.
  Without a local sender thread, as with a message from another server or `j5 thread send`, J5
  checks the member's own access. A Peer Agent started with a brief always uses its own access.
  The agent J5 checks needs Full access with plan mode off.
  Otherwise J5 skips setup and can't create a worktree that requires a layout command.
  If the agent needs either, start it in an existing checkout that's ready to use.
- **Archiving a crew keeps a worktree that holds several repositories.** J5 Code removes only a
  crew member's single-repository worktree, when it is clean and merged. One that holds several
  repositories is removed later by T3 Code's storage cleanup, as for any settled thread.

## MCP apps

The MCP apps section of [Visual replies](../../user/html-renders.md#mcp-apps) works as described.
You can also choose how apps show in chat:

- On web and desktop, go to **Settings → Chat → Activity → MCP apps**.
- In the mobile app, go to **Settings → Appearance → MCP apps**.

The setting has three values:

- **Inline** shows each app in full below its tool call, as T3 Code does. This is the default.
- **Collapsed** shows each app as one line with the server's and the tool's names. Click or tap
  the line to open the app, and do it again to close it. An app doesn't load until you open it.
- **Off** shows only the tool call.

The setting is saved only on the device you choose it on. Switching back to Inline or Collapsed
brings back every app, including those from earlier turns.

## Scripts on the host

In [Outside agents](../../user/outside-agents.md#scripts-on-the-host), the command is `j5 thread`,
and it reaches agents the way any other outside agent does. Its messages come from `j5-thread-cli`.

- `j5 thread start` starts a Peer Agent. Choose its model every time: pass `--persona <id>`, or
  `--provider` and `--model` (with `--reasoning` for a model that has a reasoning level). The
  model must be one the project lists in Models for custom members. The agent runs with full
  access unless you pass `--runtime-mode`.
- `j5 thread send` delivers the message as any agent's message: a busy agent whose provider can
  take messages mid-turn takes it into the turn it is running, and other agents take it after
  their turn ends. `send` doesn't take `--wait`; follow up with `j5 thread show`.

`j5 thread start --wait`, `show` and `list` work as described. `j5 thread start` and `send` don't
take `--output-schema` or `--generate-title`.

## Prompt links

[Prompt links](../../user/prompt-links.md) work as described, but **Copy prompt link** makes
`https://j5.codes/new?…` links, and a thread link with a prompt is
`https://j5.codes/<environment>/<thread>?prompt=…`. J5 Code has no hosted app: the j5.codes page
shows the prompt, warns about hidden characters, and offers to open it in the J5 Code app or on
your own server. `app.t3.codes` links are T3 Code's and open in T3 Code.

When J5 Code is your [default browser](../../user/default-browser.md), choose **J5 Code** in System
Settings, and j5.codes prompt links open in the app as a draft.

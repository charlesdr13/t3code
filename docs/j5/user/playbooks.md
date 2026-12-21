# Playbooks

Playbooks give an agent an ordered sequence of prompts. The agent does the work
in its existing thread and decides when to advance. The progress bar above the
chat box shows the current step’s position and title. This is recorded progress,
not proof that earlier work passed. Expand it to see the full procedure and who
holds the step. **Waiting for approval** means the run has an open checkpoint;
**Blocked** means the owner has another open ask to a person. Everyone viewing the
thread sees these labels, even when someone else must answer.
On the phone, the playbook card appears while a run is active.

When you upgrade from a version that did not save a copy of each run’s playbook,
active runs are cancelled. Their history includes the reason and asks you to start
them again. Finished runs keep their history.

Open **Settings → Agent Setup** to manage playbooks. Playbooks in the environment
library are available across all projects and worktrees on its environment. Choose
**Create playbook** to work with Playbook Author, or **Import YAML** to add a finished
definition without a project. A project chosen for an authoring or playbook
conversation only determines where that conversation opens. On mobile, both open a
new chat: pick the project from its heading, then send.

On web and desktop, import a YAML file from your device or paste its contents. On
mobile, paste the YAML. Names use lowercase letters, digits, and hyphens, so
`Release Plan.yaml` becomes `release-plan.yaml`. Imports never replace a different
existing definition: choose another name instead. **Export YAML** downloads the
definition on web and desktop and shares it from mobile.

The library can read additional folders on the environment's machine. Add a source
folder through the library's actions menu. Removing a source stops reading it
without deleting its files. Edit a folder definition at its source, or ask an agent to draft an edit and
approve a same-named library copy. **Copy to library** in Settings can make the same
override. The library copy hides later updates from the team folder. Deleting the
copy restores the team version. Duplicate names across team folders still show an
error. Refresh after changing files outside the app.

A project can also keep playbooks in its own `.j5/playbooks/` folder, committed with
its code. They are available only in that project and its worktrees, and override a
library playbook with the same name there. To see them in Settings, pick the project
in the **Project** menu above the list. **Copy to library** makes one available
everywhere.

**Copy to environment** saves an independent copy on another connected environment.
For ongoing sharing between machines, keep `personas/` and `playbooks/` in a git
repository and configure each environment to read its local clone's matching folder.
Commit, push, and pull with your usual git tools, then refresh the library. Creating a
playbook does not automatically publish it to other environments.

Runs keep a copy of the procedure they started with. Editing or deleting a saved
playbook affects future runs only. Existing runs continue from their copy, and
completed or cancelled runs remain in history. Older runs that predate saved copies
show their last recorded step and any cancellation reason without a step list.

On web and desktop, open **Fleet** and use its **Playbook runs** section to follow
runs across your connected environments. The overview shows
each run's owner thread, agent activity, and current step. Select a run to open
its thread, or choose **All** to include completed and cancelled runs.
Unavailable environments keep their last received progress marked as stale.

Ask your agent to create or change a playbook. Playbook Author shows the full YAML
for approval before saving. Reply in a new chat turn to approve the draft, or
cancel to leave it in the conversation. Only environment Owners can save to the
library. Collaborators can draft a playbook for an Owner to approve and save. For
a workspace-only playbook, ask the agent to write it in `.j5/playbooks/`, where
your workspace's write access applies. The playbook's name uses lowercase letters, digits, and hyphens, such as
`release-review`. The `title` is what you see in the app. For example, import this
definition as `review`, or save it as `.j5/playbooks/review.yaml`:

```yaml
title: Review a change
description: Understand, inspect, and report on a change.
steps:
  - id: understand
    title: Understand
    prompt: Read the change and identify its intended behavior.
  - id: inspect
    title: Inspect
    prompt: Check correctness and run focused checks where useful.
  - id: report
    title: Report
    persona: reviewer
    prompt: Summarize confirmed findings and remaining uncertainty.
```

Use `persona:` with a saved persona ID from Settings → Agent Setup to require that persona for the step. The owner or a worker can take the step if its thread runs that persona. A worker on a linked machine can use a model available only there. The persona must still be enabled on the owner's machine. If any qualified worker can do the job, describe the skill in the prompt and leave out `persona:`.

The run can start while a required persona is missing, turned off, or unavailable. Its step waits until the persona is available and a matching agent can take it. Settings identifies required personas that are missing or disabled. When a required persona can run but the owner agent's model or access limits restrict it, starting the run opens one approval in the owner's chat and Inbox on web and desktop. A server Owner can approve the picks for this run. The agent can then launch those saved definitions with their configured models and access.

Add `approval: required` to a step when each run needs a person's sign-off before moving on. The owner submits a summary of the finished work when it tries to leave. One request appears in the Inbox and the owner's chat on web and desktop; answering either updates both on connected devices. Owners and Collaborators who can write to the owner thread may approve or decline. Viewers can read the submitted summary in the owner thread’s expanded playbook progress. Choose **Approve** or **Decline**. You can include a reason when declining, which returns to the owner; the run stays on that step until a new request is approved. Answered checkpoints appear in the Inbox’s Answered list. Use web or desktop to answer.

Approval permits the owner's next move; it does not move the run automatically or replace Crew, persona, or tool permissions. Going back onto an approved step asks again. Retries keep the original request and decision. A person-requested or approved revision may change or remove the checkpoint. Cancelling the run or removing its owner closes any pending request. A one-off “show me first” can remain an instruction to the agent without changing the reusable playbook.

## Starting a run

Describe the work you need. Your agent can choose a playbook that clearly fits
and tell you which one it is using. If the fit is unclear or several fit, it
asks first. The run follows the scope and approvals of your request.

To choose one yourself, use `/playbook ` at the start of a message or type
`@playbook:` anywhere to pick a saved playbook. You can also ask directly, as
in “Start playbook review.” Add instructions after the name when needed. For
a scheduled task, include the playbook name in the task prompt, for example
“Summarize the release using @playbook:review.”

One playbook can be active per thread. Finishing or cancelling it makes the
thread available for another run.

Editing prompts or reordering steps in a saved playbook changes the procedure for
future runs. The current run keeps the copy it started with, even if the saved
playbook is deleted.

To change a procedure already running, ask its agent to revise the run: for example,
“Remove the deployment step from this run” or “Add a review step before reporting.”
The agent can also propose a change for you to approve. The change applies only to
this run; editing the reusable playbook is separate. If the change removes the
current step, name the step to continue on; the owner can assign that replacement
to an eligible agent or keep it. A change that keeps the current step also keeps
its holder unless a changed persona requirement calls for a new assignee. Run history shows how many revisions were made and whether the latest
was requested or approved.

Ask the agent to go back when you want to revisit a phase. Going back changes its
position, not your files or previous work. Progress survives context compaction and
provider restarts. Expand the playbook above the chat box to see its stages or
select an earlier run. The stage list marks the recorded position, including when the agent goes back.

Cancelling a run stops its current holder when that is another agent. The owner stays available, and work, artifacts, conversations, Crew, and workspaces remain. If Stop fails, the run still ends and the result gives a reason; retrying cancellation does not stop again.

Each run belongs to one thread. Archiving or deleting that thread cancels its active run. You can remove the playbook file at any time because each run keeps its own copy.

## Assigning steps

The agent that starts a playbook owns its run and advances the steps. When starting, moving forward or going back, it can assign the step to a Peer Agent it started or a member of a Crew it captains. Either can work on a linked machine with Full access and messaging. That agent receives the current step's saved instructions in its thread. The owner can also assign the current step to someone else or take it back without changing the step. A Crew seat does not automatically own a step.

Fleet shows the run beside its owner and names the current holder. “Handing off” means delivery is still pending. If the other machine is asleep, the owner can retry when it wakes. If the holder was archived or replaced, or the link ends, the owner can see why the handoff is stuck. Ask the owner to take the step back or assign it to someone else. A replacement member never inherits the step automatically.

Unarchiving the owner does not reopen a cancelled run. Archiving only its Crew leaves the run active; the owner can reassign an archived holder or take the step back. Continue after an interruption resumes the same run, step, holder, and saved procedure.

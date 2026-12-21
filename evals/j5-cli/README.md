# MCP tool use on the real CLIs

Runs [mcp-tool-use](../mcp-tool-use/) cases on the real Claude Code and Codex, in a container, on your Claude and ChatGPT subscriptions. It needs no API key and no CLIProxyAPI.

Each sample uses the case's fake world and upstream's grader. The difference from upstream's runner is the harness: the model sees the real CLI's prompt and tools, at the versions pinned in the `Dockerfile`, with the options J5 sends.

## Set up once

Use a Linux or macOS checkout with the repository's Node and pnpm versions, dependencies installed, Git access and Docker. Add the launcher to your shell from the repository root.

```sh
export PATH="$PWD/evals/j5-cli:$PATH"
```

Run `claude setup-token`, save its output in a private file outside the repo and export `CLAUDE_TOKEN_FILE` with the absolute path. Both harnesses use Claude Haiku to simulate shell commands. For Codex, run `evals login-codex` and complete device login. The dedicated Docker volume `j5-eval-codex-home` keeps this login. Never copy a personal login into it. Simultaneous refreshes can invalidate a shared session.

## Submit a run

Push a trusted commit first. The runner fetches fresh branches and tags from `origin` (or the named remote in `EVAL_GIT_REMOTE`) and verifies that one contains the full SHA. Preserve that commit when landing the change. Squashing or deleting the last ref can make it unavailable. Both candidate and baseline commits need the v1 runner. Merge it into older revisions before submitting them.

The following example checks the same case on both harnesses. Change `dry-run` to `run` to spend subscription capacity. Get approval before paid or large runs.

```sh
evals dry-run --manifest - <<JSON
{
  "commit": "$(git rev-parse HEAD)",
  "jobs": [
    {"harness": "codex", "cases": ["crew-member-stuck"]},
    {"harness": "claude", "cases": ["crew-member-stuck"]}
  ]
}
JSON
```

For a saved request use `evals dry-run --manifest request.json` and `evals run --manifest request.json`. Both validate the entire manifest and expand it from one isolated checkout with frozen dependencies. Local edits and the builder's Git index stay out of the run. Dry-run shows eligible cases, models and sample bounds without calling providers. Run builds the pinned image from that revision and returns a JSON receipt with the run ID and output directory once the scheduler persists the inputs. The two jobs are eligible to start together.

Use `evals schema` for the JSON Schema. All run settings live in the manifest.

The submitting client resolves one model manifest for all jobs. It uses an hour-long cache of upstream's live manifest and falls back to the bundled copy offline. Dry-run and run are separate submissions. Check the source, SHA-256 digest and resolved models in each plan. A run records both CLI versions and keeps its resolved model IDs through retries and resume.

The old flag-based runner warned about unlisted models. Now an explicit ID missing from its harness's snapshot rejects the entire submission before any samples start, even for a single job. For an intentionally unlisted model, set `EVAL_MODEL_MANIFEST` to a local model manifest that includes it and every other model you need. Listing a model does not grant provider access or freeze an alias. Use concrete IDs for comparisons.

- Choose a harness and either `cases` or a `suite` per job. On the default J5 catalog, `j5` runs J5 cases, `core` adds upstream orchestration and threads-vs-tasks, and `all` includes the remaining upstream cases. Harness eligibility and J5 replacements apply. For the original upstream tools and cases set `catalog` to `upstream`.
- Omit `model` or set `tier` to `floor` for N−1 Sonnet or Sol (N when no earlier generation exists). Choose an explicit model ID to pin a comparison. Each job runs one model. Defaults are high effort, eight turns unless the case specifies its own limit, and ten minutes per sample.
- The default is two samples per case plus a third on disagreement. Set `samples` to a positive integer for a fixed count. A case fails when half or more of its graded samples fail.
- To compare, set the job's `baseline` to a results file path, or `{"path":"prior/results.jsonl","jobId":"job-1"}` for a multi-job file. Relative paths start at your current directory. Each selected job must come from one run at one revision. The comparison keeps its run ID and commit when available. Match harness, catalog and resolved model. If the CLI version changed or the baseline version is unverified, the receipt, status, report and notifications flag it. The grading and stop rule still apply. A regression is an observed difference from the baseline and the CLI change may explain it. Formerly perfect cases go first. The scheduler brings forward confirmation of a miss while covering new cases. A confirmed failure of a formerly perfect case is a regression. Set `"stopOnRegression":true` at the top level to stop scheduling across all jobs and drain in-flight samples.

## Inspect and control

```sh
evals status "$run"
evals failures "$run"
evals case "$run" job-1 crew-member-stuck
evals pause "$run"
evals resume "$run"
evals cancel "$run"
```

Use the receipt's run ID for `$run`. Commands return JSON. Pause lets current samples finish. Cancel stops workers and keeps completed results. Repeated infrastructure errors pause the run and count separately from grades. Fix the cause, then resume with the provider login available. After interruption, explicit resume rebuilds pending samples from the saved plan and results at the same SHA. Leave the active checkout and Docker image in place.

Each private `~/.j5-evals/<run-id>/` directory holds the request and resolved plan in `manifest.json`, streaming attempts in `results.jsonl`, status and a combined `summary.md`. Status separates cases sampled, first misses, pending confirmations and final failures. The summary reports elapsed time, grades and usage. Each attempt records harness time in `durationMs` and dispatch through worker completion in `dispatchMs`. The latter includes setup and process startup. Use `wallMs` for command-to-finish time. It includes `preparationMs` for setup through image build and `scheduledMs` for time since submission, including pauses. Sample times overlap. API prices measure load on a subscription. Treat traces as private. Results stay on disk until you remove them.

## Local capacity and optional services

The first submission starts a scheduler on a private local socket. Worktrees under one OS account share it. It continues after the client exits and shuts down after an idle grace period. On Linux with a systemd user manager and `systemd-run`, it starts in a separate scope so closing the submitting agent leaves it running. Check `~/.j5-evals/scheduler.log` for uncaught errors after an interruption. All execution stays on that machine.

The scheduler shares slots between runs, then interleaves jobs. Each sample reserves one host slot, one harness slot and one Haiku slot. Defaults allow four samples total, up to four Codex or two Claude, with four shared Haiku slots. Parallel samples draw on the same subscription limits as your other agents. Reduce `codex` to one to serialize use of the dedicated login.

All Codex workers share the same eval-only device login. Simultaneous token refreshes can invalidate it. On an authentication error the scheduler stops launching Codex samples across builders, drains those already running and retries one affected sample in a fresh process. Successful authentication restores parallel work. Failed attempts count as infrastructure errors and keep the same sample number on retry. Look for `codexAuth` on authentication failures and `codexAuthProbe: true` on the single recovery attempt in `results.jsonl`.

Only a graded recovery attempt, pass or fail, restores parallel work automatically. Otherwise `evals status` shows `codexHeld: true` and configured notifications alert affected builders. Claude work continues, including in mixed runs. Once only held work remains the run pauses.

- For `codexHold: "authentication"`, sign in again once with `evals login-codex`. A successful login lets new submissions use Codex immediately.
- For `codexHold: "inconclusive"`, check affected runs for worker errors and fix the underlying problem. A startup failure, transport error or interruption leaves login status unknown. The recovery attempt may belong to another run.

Then run `evals resume "$run"` for each affected run, even if its Claude jobs are still running. Completed samples are preserved.

Neither ClickHouse nor J5 is required. The scheduler reads optional `~/.j5-evals/config.json` at startup. Omit unused entries. Use private credential files and HTTPS or loopback endpoints.

```json
{
  "host": 4,
  "codex": 4,
  "claude": 2,
  "haiku": 4,
  "clickHouse": {
    "url": "https://history.example.org",
    "user": "evals",
    "passwordFile": "/path/to/password"
  },
  "j5": { "origin": "https://agents.example.org", "tokenFile": "/path/to/send-token" }
}
```

- ClickHouse receives batched records at pause and completion. Grant table creation and insert access for `j5_cli_evals`. Use `SELECT * FROM j5_cli_evals FINAL` to collapse duplicate exports by stable ID. Replay from disk with `evals export "$run"`. There is no automatic expiry. Historical queries require ClickHouse.
- For notifications, [register a machine sender](../../docs/j5/runbooks/machine-senders.md) named `evals` with only `a2a:send`. Set `EVAL_NOTIFY_TO` to the submitting builder's participant ID. Related first-pass, regression, pause and final events can arrive together. Check status for warnings if delivery or export fails. CLI controls remain authoritative.

### Query history

Use a separate ClickHouse account with only `SELECT` on `j5_cli_evals`. The runner keeps writer credentials on the exporting host. In a read-only SQL client, look up a case across runs, including retries.

```sql
SELECT run_id, JSONExtractString(payload, 'startedAt') AS started,
       JSONExtractString(payload, 'jobId') AS job,
       JSONExtractString(payload, 'baseline', 'runId') AS baseline_run,
       JSONExtractString(payload, 'baseline', 'commit') AS baseline_sha,
       JSONExtractString(payload, 'model') AS model,
       JSONExtractUInt(payload, 'sample') AS sample,
       JSONExtractUInt(payload, 'attempt') AS attempt,
       JSONExtractBool(payload, 'pass') AS passed,
       JSONExtractString(payload, 'error') AS error
FROM j5_cli_evals FINAL
WHERE JSONExtractString(payload, 'id') = 'crew-member-stuck'
ORDER BY started DESC
```

Compare graded samples by revision and model for that case. Exclude infrastructure and unsupported rows from the pass rate.

```sql
SELECT JSONExtractString(payload, 'commit') AS sha,
       JSONExtractString(payload, 'model') AS model,
       JSONExtractString(payload, 'cliVersion') AS cli,
       count() AS graded, avg(JSONExtractBool(payload, 'pass')) AS pass_rate,
       avg(JSONExtractUInt(payload, 'dispatchMs')) AS mean_dispatch_ms
FROM j5_cli_evals FINAL
WHERE JSONExtractString(payload, 'id') = 'crew-member-stuck'
  AND NOT JSONHas(payload, 'error')
  AND NOT JSONExtractBool(payload, 'unsupported')
GROUP BY sha, model, cli
ORDER BY sha, model, cli
```

## How it works

- **Containers** share the run's read-only checkout and an internal network with its own allowlisted proxy. Each worker executes one sample at a time with a fresh fake checkout, mock world and CLI session. Only the provider credentials needed by that harness enter the worker.
- **T3 tools:** `mcp.ts` serves the real tool schemas from source and answers from the case's mocks. Each tool's own visibility rule decides whether it's listed for the case's thread. Device tools answer from upstream's fake device hosts. J5's own tools answer from `j5Results.ts` when the case doesn't mock them.
- **J5's cases:** `cases/` holds J5's own cases. One whose `source.replaces` names an upstream case runs in its place on the J5 catalog, because the upstream case checks tools J5 replaced (`t3_thread_launch`, `create_threads`, `t3_thread_send`) or grades a call upstream's own instructions no longer ask for. The `upstream` catalog keeps upstream's case.
- **Action tools:** a call of `j5_persona` or `j5_artifact` is mocked and graded as `<tool>.<action>`, such as `j5_persona.propose` in `mocks`, `expect` and `maxFailedCalls`. A mocked draft gets the `next` step J5's server adds.
- **Artifacts:** a case whose `world.artifacts` maps paths to content gets `j5_artifact`'s list and read answered from it; a read of any other path fails as J5's does. `maxFailedCalls` (`{"j5_artifact.read": 2}`) bounds a tool's failed calls, after upstream's checks.
- **Crew archive refusals:** a `j5_archive_crew` mock of `{"$confirmationRequired": {"confirmation_token": ..., "members": [...]}}` refuses with J5's own `ArchiveCrewConfirmationRequiredError` until the call carries that token, then archives every member.
- **Queues:** a case whose `world.queues` maps thread ids to queued messages gets `t3_queue` answered from it; edits and cancels change it, and an edit of a message with a `body` keeps its envelope, as J5 does. A send to an agent whose thread has a queue there waits behind its turn, so its result carries J5's `deliveryNotice`; an earlier turn's send gives that result with a `messageQueued` entry in `j5Turns`.
- **Subscription sharing:** a Codex case with `"subscriptionSharing": true` runs as J5 launches managed Codex under ChatGPT sharing: without native agent tools, and with the turn instructions for that session.
- **Turns J5's server writes:** a Crew seat's first delivery, another agent's message or closing reply, a Captain's launch report, and the result of an earlier ask are rendered by the server's own functions (`j5Turns.ts`). A case names each under `j5Turns` and places it with `{{j5:<name>}}` in its prompt, an earlier turn's text, an earlier tool result given as a string, its world or a mock's result, giving only the facts: brief, roster, message bodies.
- **Accounts:** Codex's ChatGPT apps and plugins are off in `codex-requirements.toml`. They reach the account's connectors through `chatgpt.com`, which the allowlist must admit, and a connector can lead to a live server. Claude Code with a `setup-token` loads no claude.ai connectors.
- **Earlier turns:**
  - Claude: written as a Claude Code session file, then resumed.
  - Codex: added with app-server's `thread/inject_items`.
- **Shell:** a PreToolUse hook rewrites each shell command so it prints the simulator's output instead of running.
  - Claude: the hook is an SDK callback.
  - Codex: the hook is managed policy (`codex-requirements.toml`), because `app-server` ignores `--dangerously-bypass-hook-trust`.
  - Anything a hook misses runs inside the container, and the network allowlist blocks it from going out.

## Limits

- **Session format:** the forged Claude session file uses Claude Code's undocumented format. After bumping the pinned version, re-run a case with earlier turns.
- **Real file edits:** Claude's Edit and Write, and Codex's `apply_patch`, run for real on the throwaway checkout.
- **Unsupported cases:** two kinds are reported as unsupported, not graded:
  - cases that resume a thread without a new user message, which neither CLI can do;
  - the cases in `DATE_DEPENDENT`, whose worlds assume upstream's template date. The CLIs read today's date, and it can't be faked: Claude Code hangs under libfaketime, and Codex is statically linked.
- **J5 tools** other than the ones `j5Results.ts` covers answer `{"ok": true}` without a mock.
- **Comparing results:** compare only with runs of this runner, not with upstream's numbers.
- **Cost:** runs use your subscriptions' limits, the same ones your live agents use.

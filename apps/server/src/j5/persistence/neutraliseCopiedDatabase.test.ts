import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrateDevDb } from "../../../scripts/migrate-dev-db.ts";
import { runMigrations } from "../../persistence/Migrations.ts";
import { runJ5A2AMigrations } from "../a2a/Migrations.ts";
import { neutraliseCopiedDatabase, neutraliseJ5State } from "./neutraliseCopiedDatabase.ts";
import { setProcessHome } from "../test-support/processEnv.ts";

const at = "2026-08-01T00:00:00.000Z";

const withDatabase = <A, E>(
  databasePath: string,
  effect: Effect.Effect<A, E, SqlClient.SqlClient>,
) => effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: databasePath })));

const WORKFLOW_JOURNAL_TABLES = [
  "cluster_messages",
  "cluster_replies",
  "cluster_runners",
  "cluster_locks",
];

/** One of each row a server acts on at start, beside the history that must survive. */
const seed = Effect.fn("test.j5.neutralise.seed")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations();
  yield* runJ5A2AMigrations();

  yield* sql`INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
    VALUES ('project', 'Project', '/tmp/project', '[]', ${at}, ${at}, NULL)`;
  yield* sql`INSERT INTO j5_a2a_project_ledger (project_id, created_at) VALUES ('project', ${at})`;
  for (const [seq, kind] of [
    [1, "exchange.opened"],
    [2, "message.sent"],
    [3, "message.delivered"],
  ] as const) {
    yield* sql`INSERT INTO j5_a2a_comm_event (seq, project_id, kind, payload, created_at)
      VALUES (${seq}, 'project', ${kind}, '{}', ${at})`;
  }

  yield* sql`INSERT INTO j5_a2a_peer
    (environment_id, label, link_mode, origin, credential, created_at, updated_at)
    VALUES
      ('env-pushed', 'Pushed', 'push', 'https://peer.example', 'peer-secret', ${at}, ${at}),
      ('env-polling', 'Polling', 'store', NULL, NULL, ${at}, ${at})`;
  yield* sql`INSERT INTO j5_a2a_peer_store_grant (session_id, environment_id, issued_at)
    VALUES ('session-peer', 'env-polling', ${at})`;
  yield* sql`INSERT INTO j5_a2a_peer_line (environment_id, slot) VALUES ('env-polling', 1)`;
  for (const [sessionId, subject, scopes] of [
    ["session-peer", "env-polling", '["a2a:peer"]'],
    ["session-machine", "machine:watchdog", '["a2a:send"]'],
    ["session-browser", "one-time-token", '["orchestration:read"]'],
  ] as const) {
    yield* sql`INSERT INTO auth_sessions (session_id, subject, scopes, method, issued_at, expires_at)
      VALUES (${sessionId}, ${subject}, ${scopes}, 'bearer-access-token', ${at}, ${at})`;
  }
  yield* sql`INSERT INTO j5_a2a_machine_participant
    (participant_id, project_id, name, joined_seq, created_at)
    VALUES ('machine:watchdog', 'project', 'watchdog', 1, ${at})`;

  for (const [messageId, status, handedOutAt] of [
    ["message-pending", "pending", null],
    ["message-retrying", "retry_scheduled", null],
    ["message-handed-out", "pending", at],
    ["message-delivered", "delivered", null],
    ["message-alarmed", "alarmed", null],
  ] as const) {
    yield* sql`INSERT INTO j5_a2a_delivery
      (project_id, message_id, command_id, sent_seq, sender_id, receiver_id, receiver_project_id,
       exchange_role, correlation_id, message_text, status, next_attempt_at, created_at,
       updated_at, envelope_channel, handed_out_at)
      VALUES ('project', ${messageId}, ${`command-${messageId}`}, 2, 'agent:a', 'agent:b',
        'project', 'none', ${`correlation-${messageId}`}, 'hello', ${status},
        ${status === "retry_scheduled" ? at : null}, ${at}, ${at}, 'peer', ${handedOutAt})`;
  }

  for (const [exchangeId, receiver, status, closedSeq] of [
    ["exchange-open", "agent:b", "open", null],
    ["exchange-human", "human:operator", "open", null],
    ["exchange-closed", "agent:b", "closed", 3],
  ] as const) {
    yield* sql`INSERT INTO j5_a2a_exchange
      (project_id, exchange_id, sender_id, receiver_id, status, intent, opened_seq, closed_seq,
       created_at, updated_at)
      VALUES ('project', ${exchangeId}, 'agent:a', ${receiver}, ${status}, 'ask', 1, ${closedSeq},
        ${at}, ${at})`;
  }

  for (const [id, archivedAt] of [
    ["crew-live", null],
    ["crew-retired", at],
  ] as const) {
    yield* sql`INSERT INTO j5_agent_crew_instance
      (id, project_id, captain_participant_id, captain_thread_id, display_name, brief, version,
       created_at, archived_at)
      VALUES (${id}, 'project', 'agent:captain', 'thread-captain', ${id}, 'brief', 1, ${at},
        ${archivedAt})`;
    yield* sql`INSERT INTO j5_agent_crew_member
      (crew_instance_id, seat_name, participant_id, thread_id, ordinal, added_version)
      VALUES (${id}, 'builder', ${`agent:${id}`}, ${`thread-${id}`}, 0, 1)`;
    yield* sql`INSERT INTO j5_crew_worktree (thread_id, project_id, path, branch, created_at)
      VALUES (${`thread-${id}`}, 'project', ${`/tmp/worktrees/${id}`}, ${id}, ${at})`;
  }
  yield* sql`UPDATE j5_agent_crew_member
    SET host_environment_id = 'env-pushed', host_owed_archive_json = '{}'
    WHERE crew_instance_id = 'crew-retired'`;
  yield* sql`INSERT INTO j5_agent_crew_replaced_member
    (crew_instance_id, participant_id, seat_name, thread_id, added_version, replaced_by_seat, replaced_by_participant_id, replaced_at, host_owed_stop_json)
    VALUES ('crew-retired', 'agent:old', 'builder', 'thread-old', 1, 'builder', 'agent:crew-retired', ${at}, '{}')`;
  // One per archive of the Crew: an earlier one, answered, and the current one, still open.
  for (const [id, archivedAt, decidedAt] of [
    ["cleanup-decided", "2026-07-01T00:00:00.000Z", at],
    ["cleanup-open", at, null],
  ] as const) {
    yield* sql`INSERT INTO j5_crew_worktree_cleanup
      (id, crew_instance_id, crew_name, project_id, captain_thread_id, archived_at, filed_at,
       decided_at, entries_json)
      VALUES (${id}, 'crew-retired', 'crew-retired', 'project', 'thread-captain', ${archivedAt},
        ${archivedAt}, ${decidedAt}, '[]')`;
  }
  for (const [id, status, resolvedAt, reportedAt] of [
    ["proposal-unreported", "approved", at, null],
    ["proposal-reported", "approved", at, at],
    ["proposal-open", "open", null, null],
  ] as const) {
    yield* sql`INSERT INTO j5_agent_crew_proposal
      (id, project_id, captain_participant_id, captain_thread_id, kind, status, brief,
       display_name, requested_seats, created_at, resolved_at, reported_at)
      VALUES (${id}, 'project', 'agent:captain', 'thread-captain', 'roster', ${status}, 'brief',
        ${id}, '[]', ${at}, ${resolvedAt}, ${reportedAt})`;
  }

  for (const [runId, status] of [
    ["run-active", "active"],
    ["run-completed", "completed"],
  ] as const) {
    yield* sql`INSERT INTO j5_playbook_run
      (run_id, owner_thread_id, definition_path, current_step_id, status, created_at, updated_at)
      VALUES (${runId}, ${`thread-${runId}`}, 'ship.md', 'build', ${status}, ${at}, ${at})`;
  }
  yield* sql`INSERT INTO j5_playbook_step_delivery (run_id, request_id, step_id, landed_at)
    VALUES ('run-active', 'request-1', 'build', ${at})`;
  yield* sql`INSERT INTO j5_identity_connect (singleton, issuer, client_id, return_urls_json, joined_at)
    VALUES (1, 'https://connect.example.test', 'j5-test-server', '[]', ${at})`;
  yield* sql`INSERT INTO j5_identity_account (account_id, issuer, subject, refresh_token)
    VALUES ('account:ada', 'https://connect.example.test', 'ada', 'invented-refresh-token')`;
  yield* sql`INSERT INTO j5_identity_join (state, issuer, registration_id, claim_token, return_url,
      return_urls_json, expires_at)
    VALUES ('join-state', 'https://connect.example.test', 'registration-1', 'invented-claim-token',
      'http://localhost:3773/api/j5/identity/callback', '[]', ${at})`;
  yield* sql`INSERT INTO j5_identity_join_refusal (singleton, host, account, refused_at)
    VALUES (1, 'connect.example.test', 'ada@example.test', ${at})`;
  yield* sql`INSERT INTO j5_identity_left_session (session_id, host, left_at)
    VALUES ('session-left', 'connect.example.test', ${at})`;

  // A waiting workflow run, its schedule and hook, and the journal the engine resumes it from,
  // which the engine creates itself on its first start.
  yield* sql`INSERT INTO workflow_runs
    (run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at, updated_at)
    VALUES ('run-waiting', 'review', 1, 'review@1', 'key', 'Review', 'waiting', ${at}, ${at})`;
  yield* sql`INSERT INTO workflow_waits
    (run_id, name, workflow, token, schema_json, opened_at)
    VALUES ('run-waiting', 'approve', 'review', 'token', '{}', ${at})`;
  yield* sql`INSERT INTO workflow_triggers (trigger_id, next_at) VALUES ('nightly', ${at})`;
  yield* sql`INSERT INTO workflow_hooks (hook_id, token) VALUES ('deploy', 'hook-secret')`;
  for (const table of WORKFLOW_JOURNAL_TABLES) {
    yield* sql`CREATE TABLE ${sql(table)} (id TEXT PRIMARY KEY)`;
    yield* sql`INSERT INTO ${sql(table)} (id) VALUES ('journal-row')`;
  }
});

/** Every row a starting server would act on, by the queries its workers run. */
const actingRows = Effect.fn("test.j5.neutralise.actingRows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const count = (from: string) =>
    sql
      .unsafe<{ readonly count: number }>(`SELECT COUNT(*) AS count FROM ${from}`)
      .pipe(Effect.map((rows) => rows[0]?.count ?? 0));
  return {
    peers: yield* count("j5_a2a_peer"),
    peerStoreGrants: yield* count("j5_a2a_peer_store_grant"),
    a2aSessions: yield* count(
      "auth_sessions WHERE subject LIKE 'machine:%' OR scopes LIKE '%a2a:%'",
    ),
    deliveries: yield* count("j5_a2a_delivery WHERE status IN ('pending', 'retry_scheduled')"),
    exchanges: yield* count(
      "j5_a2a_exchange WHERE status = 'open' AND receiver_id NOT LIKE 'human:%'",
    ),
    crews: yield* count("j5_agent_crew_instance WHERE archived_at IS NULL"),
    crewOwedActs:
      (yield* count(
        "j5_agent_crew_member WHERE host_owed_stop_json IS NOT NULL OR host_owed_archive_json IS NOT NULL",
      )) +
      (yield* count(
        "j5_agent_crew_replaced_member WHERE host_owed_stop_json IS NOT NULL OR host_owed_archive_json IS NOT NULL",
      )),
    crewWorktrees: yield* count("j5_crew_worktree"),
    crewWorktreeCleanups: yield* count("j5_crew_worktree_cleanup WHERE decided_at IS NULL"),
    crewLaunchReports: yield* count(
      "j5_agent_crew_proposal WHERE status = 'approved' AND reported_at IS NULL",
    ),
    crewProposals: yield* count(
      "j5_agent_crew_proposal WHERE status NOT IN ('approved', 'declined')",
    ),
    playbookRuns: yield* count("j5_playbook_run WHERE status = 'active'"),
    playbookStepDeliveries: yield* count("j5_playbook_step_delivery WHERE resolved_at IS NULL"),
    signInAccounts:
      (yield* count("j5_identity_account")) +
      (yield* count("j5_identity_connect")) +
      (yield* count("j5_identity_join")) +
      (yield* count("j5_identity_join_refusal")) +
      (yield* count("j5_identity_left_session")),
    workflowRuns:
      (yield* count("workflow_runs")) +
      (yield* count("workflow_waits")) +
      (yield* count("workflow_triggers")) +
      (yield* count("workflow_hooks")),
  };
});

const nothingActing = {
  peers: 0,
  peerStoreGrants: 0,
  a2aSessions: 0,
  deliveries: 0,
  exchanges: 0,
  crews: 0,
  crewOwedActs: 0,
  crewWorktrees: 0,
  crewWorktreeCleanups: 0,
  crewLaunchReports: 0,
  crewProposals: 0,
  playbookRuns: 0,
  playbookStepDeliveries: 0,
  signInAccounts: 0,
  workflowRuns: 0,
};

it.layer(NodeServices.layer)("neutraliseCopiedDatabase", (it) => {
  it.effect("stands down everything a server would act on and keeps the history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seed();

      const stoodDown = yield* neutraliseJ5State();
      assert.deepEqual(stoodDown, {
        peers: 2,
        peerStoreGrants: 1,
        a2aSessions: 2,
        deliveries: 3,
        exchanges: 1,
        crews: 1,
        crewOwedActs: 2,
        crewWorktrees: 2,
        crewWorktreeCleanups: 1,
        crewLaunchReports: 1,
        crewProposals: 1,
        playbookRuns: 1,
        playbookStepDeliveries: 1,
        signInAccounts: 1,
        workflowRuns: 1,
      });
      assert.deepEqual(yield* actingRows(), nothingActing);
      for (const table of WORKFLOW_JOURNAL_TABLES) {
        assert.deepEqual(yield* sql`SELECT id FROM ${sql(table)}`, [], table);
      }
      // A peer's line slot goes with it.
      assert.deepEqual(yield* sql`SELECT environment_id FROM j5_a2a_peer_line`, []);

      // Stood down into states the product already reads, not removed.
      assert.deepEqual(
        yield* sql`SELECT message_id, status, next_attempt_at FROM j5_a2a_delivery ORDER BY message_id`,
        [
          { message_id: "message-alarmed", status: "alarmed", next_attempt_at: null },
          { message_id: "message-delivered", status: "delivered", next_attempt_at: null },
          { message_id: "message-handed-out", status: "cancelled", next_attempt_at: null },
          { message_id: "message-pending", status: "cancelled", next_attempt_at: null },
          { message_id: "message-retrying", status: "cancelled", next_attempt_at: null },
        ],
      );
      assert.deepEqual(
        yield* sql`SELECT exchange_id, status, closed_seq FROM j5_a2a_exchange ORDER BY exchange_id`,
        [
          { exchange_id: "exchange-closed", status: "closed", closed_seq: 3 },
          // The person's inbox still has its open ask.
          { exchange_id: "exchange-human", status: "open", closed_seq: null },
          { exchange_id: "exchange-open", status: "dropped", closed_seq: 3 },
        ],
      );
      assert.deepEqual(
        yield* sql`SELECT id, archived_at IS NOT NULL AS retired, retired_with_captain
          FROM j5_agent_crew_instance ORDER BY id`,
        [
          { id: "crew-live", retired: 1, retired_with_captain: 0 },
          { id: "crew-retired", retired: 1, retired_with_captain: 0 },
        ],
      );
      // Answering one in the copy would remove the real worktrees it names.
      assert.deepEqual(yield* sql`SELECT id FROM j5_crew_worktree_cleanup`, [
        { id: "cleanup-decided" },
      ]);
      assert.deepEqual(yield* sql`SELECT id, status FROM j5_agent_crew_proposal ORDER BY id`, [
        { id: "proposal-open", status: "declined" },
        { id: "proposal-reported", status: "approved" },
        { id: "proposal-unreported", status: "approved" },
      ]);
      assert.deepEqual(yield* sql`SELECT run_id, status FROM j5_playbook_run ORDER BY run_id`, [
        { run_id: "run-active", status: "cancelled" },
        { run_id: "run-completed", status: "completed" },
      ]);
      assert.deepEqual(yield* sql`SELECT outcome FROM j5_playbook_step_delivery`, [
        { outcome: "skipped" },
      ]);

      // Untouched: the ledger, Crew seats, the machine's registration, and other sessions.
      const [history] = yield* sql<{ events: number; seats: number; machines: number }>`
        SELECT
          (SELECT COUNT(*) FROM j5_a2a_comm_event) AS events,
          (SELECT COUNT(*) FROM j5_agent_crew_member) AS seats,
          (SELECT COUNT(*) FROM j5_a2a_machine_participant) AS machines`;
      assert.deepEqual(history, { events: 3, seats: 2, machines: 1 });
      assert.deepEqual(yield* sql`SELECT session_id FROM auth_sessions`, [
        { session_id: "session-browser" },
      ]);

      // A second pass finds nothing left to do.
      assert.deepEqual(yield* neutraliseJ5State(), nothingActing);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leaves a database that never ran J5's migrations alone", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      assert.deepEqual(yield* neutraliseJ5State(), nothingActing);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses the database the copy was taken from", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "j5-neutralise-source-" });
      const source = path.join(dir, "statev2.sqlite");
      yield* withDatabase(source, seed());
      // A different spelling of the same file.
      const alias = path.join(dir, "alias.sqlite");
      yield* fs.symlink(source, alias);

      const error = yield* neutraliseCopiedDatabase({ copyPath: alias, sourcePath: source }).pipe(
        Effect.flip,
      );
      assert.equal(error._tag, "NeutraliseCopiedDatabaseRefusedError");
      assert.equal(
        error._tag === "NeutraliseCopiedDatabaseRefusedError" && error.reason,
        "is-the-source",
      );
      assert.equal((yield* withDatabase(source, actingRows())).peers, 2);
    }),
  );

  it.effect("refuses a database in an installed T3 or J5 home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "j5-neutralise-homes-" });
      yield* setProcessHome(home);
      for (const name of [".t3", ".j5code"]) {
        const stateDir = path.join(home, name, "userdata");
        yield* fs.makeDirectory(stateDir, { recursive: true });
        const installed = path.join(stateDir, "statev2.sqlite");
        yield* withDatabase(installed, seed());

        const error = yield* neutraliseCopiedDatabase({
          copyPath: installed,
          sourcePath: path.join(home, "elsewhere.sqlite"),
        }).pipe(Effect.flip);
        assert.equal(
          error._tag === "NeutraliseCopiedDatabaseRefusedError" && error.reason,
          "in-a-shared-home",
        );
        assert.equal((yield* withDatabase(installed, actingRows())).peers, 2);

        // A folder below the installed home is refused too.
        const nestedDir = path.join(stateDir, "copies");
        yield* fs.makeDirectory(nestedDir, { recursive: true });
        const nested = path.join(nestedDir, "statev2.sqlite");
        yield* withDatabase(nested, seed());
        const nestedError = yield* neutraliseCopiedDatabase({
          copyPath: nested,
          sourcePath: path.join(home, "elsewhere.sqlite"),
        }).pipe(Effect.flip);
        assert.equal(
          nestedError._tag === "NeutraliseCopiedDatabaseRefusedError" && nestedError.reason,
          "in-a-shared-home",
        );
        assert.equal((yield* withDatabase(nested, actingRows())).peers, 2);
      }
    }),
  );

  it.effect("migrate-dev-db stands J5 state down in the copy and never in its source", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceDir = yield* fs.makeTempDirectoryScoped({ prefix: "j5-neutralise-shared-" });
      const devDir = yield* fs.makeTempDirectoryScoped({ prefix: "j5-neutralise-dev-" });
      const source = path.join(sourceDir, "statev2.sqlite");
      yield* withDatabase(source, seed());
      const before = yield* withDatabase(source, actingRows());

      const result = yield* runMigrateDevDb({
        baseDir: devDir,
        source,
        projects: 5,
        threadsPerProject: 10,
      });

      assert.deepEqual(yield* withDatabase(result.databasePath, actingRows()), nothingActing);
      // The credential is not in the file at all, not merely unlinked from a table.
      assert.isFalse(Buffer.from(yield* fs.readFile(result.databasePath)).includes("peer-secret"));
      const [kept] = yield* withDatabase(
        result.databasePath,
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return yield* sql<{ events: number; exchanges: number }>`
            SELECT
              (SELECT COUNT(*) FROM j5_a2a_comm_event) AS events,
              (SELECT COUNT(*) FROM j5_a2a_exchange) AS exchanges`;
        }),
      );
      assert.deepEqual(kept, { events: 3, exchanges: 3 });
      assert.deepEqual(yield* withDatabase(source, actingRows()), before);
    }),
  );
});

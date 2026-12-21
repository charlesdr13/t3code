import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE j5_crew_host_seat ADD COLUMN replaced_by_seat TEXT`;
  yield* sql`ALTER TABLE j5_agent_crew_replaced_member ADD COLUMN host_environment_id TEXT`;
  yield* sql`ALTER TABLE j5_agent_crew_replaced_member ADD COLUMN host_project_id TEXT`;
  yield* sql`ALTER TABLE j5_agent_crew_replaced_member ADD COLUMN host_shell_json TEXT`;
  yield* sql`ALTER TABLE j5_agent_crew_replaced_member ADD COLUMN host_read_at TEXT`;
  yield* sql`ALTER TABLE j5_agent_crew_replaced_member ADD COLUMN host_gone_at TEXT`;
  yield* sql`ALTER TABLE j5_agent_crew_replaced_member ADD COLUMN host_gone_reason TEXT`;
  yield* sql`ALTER TABLE j5_agent_crew_replaced_member ADD COLUMN host_owed_stop_json TEXT`;
  yield* sql`ALTER TABLE j5_agent_crew_replaced_member ADD COLUMN host_owed_archive_json TEXT`;
});

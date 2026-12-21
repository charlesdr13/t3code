import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE j5_playbook_run ADD COLUMN holder_host_json TEXT`;
  yield* sql`ALTER TABLE j5_a2a_peer_route ADD COLUMN spawn_json TEXT`;
  yield* sql`ALTER TABLE j5_a2a_participant_placement ADD COLUMN spawner_environment_id TEXT`;
  // Older linked spawns recorded the spawner's machine only on the route home.
  yield* sql`UPDATE j5_a2a_participant_placement AS placement
    SET spawner_environment_id = route.environment_id
    FROM j5_a2a_peer_route AS route
    WHERE placement.provenance_kind = 'spawned-by' AND placement.provenance_source = 'j5_spawn'
      AND route.participant_id = placement.provenance_participant_id
      AND NOT EXISTS (SELECT 1 FROM j5_a2a_membership WHERE participant_id = route.participant_id)`;
});

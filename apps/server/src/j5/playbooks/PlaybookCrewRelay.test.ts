import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type { PlaybookDefinition, PlaybookError } from "@t3tools/contracts/j5";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import { stringify } from "yaml";

import {
  OrchestratorDispatchError,
  OrchestratorProjectionError,
} from "../../orchestration-v2/Orchestrator.ts";
import { DispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import { ProjectionStoreThreadNotFoundError } from "../../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import {
  AgentCrewInstanceService,
  layer as crewInstanceLayer,
} from "../a2a/AgentCrewInstanceService.ts";
import { participantIdForThread } from "../a2a/HomeRegistrar.ts";
import { A2ALedger, layer as ledgerLayer } from "../a2a/LedgerService.ts";
import { runJ5A2AMigrations } from "../a2a/Migrations.ts";
import { LedgerProjectId } from "../a2a/contracts.ts";
import { ServerConfig } from "../../config.ts";
import { PeerMcpClient } from "../../peer/PeerMcpClient.ts";
import { PeerLinks } from "../../peer/PeerLinks.ts";
import { McpInvocationContext } from "../../mcp/McpInvocationContext.ts";
import { LinkSessionService } from "../a2a/LinkSessionService.ts";
import { PeerRegistryService } from "../a2a/PeerRegistryService.ts";
import { recordPeerRoute } from "../a2a/peerCounterparty.ts";
import { HolderRequest, serveHolder } from "./holderHost.ts";
import { makePlaybookCrewRelay } from "./PlaybookCrewRelay.ts";
import { PlaybookStore } from "./PlaybookStore.ts";
import { makePlaybookStoreForTests } from "./testFixtures.ts";
import { seedPersonas, seedPlaybookOwners } from "./testFixtures.ts";

const projectId = LedgerProjectId.make("project:runtime-holders");
const owner = ThreadId.make("thread:playbook:owner");
const peer = ThreadId.make("thread:playbook:peer");
const crewMember = ThreadId.make("thread:playbook:crew-member");
const foreign = ThreadId.make("thread:playbook:foreign");
const ownerId = participantIdForThread(owner);
const peerId = participantIdForThread(peer);
const crewId = participantIdForThread(crewMember);
const foreignId = participantIdForThread(foreign);
const at = "2026-11-17T12:00:00.000Z";
const definition: PlaybookDefinition = {
  title: "Review a change",
  description: "Inspect, review, report.",
  steps: [
    { id: "inspect", title: "Inspect", prompt: "Read the change." },
    { id: "review", title: "Review", prompt: "Review the change." },
    { id: "report", title: "Report", prompt: "Report the result." },
  ],
};
const projection = (id: ThreadId, archived: boolean): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id,
      title: id === peer ? "Remote peer" : "Critic",
      ...(id === crewMember ? { agentPersonaAssignment: { personaId: "critic" } } : {}),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-sol" },
      archivedAt: archived ? at : null,
      deletedAt: null,
      runtimeMode: "full-access",
      interactionMode: "default",
    },
    messages: [],
    runs: [],
  }) as unknown as OrchestrationV2ThreadProjection;

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "j5-runtime-holder-" });
  yield* fs.makeDirectory(path.join(root, ".j5/playbooks"), { recursive: true });
  yield* fs.writeFileString(path.join(root, ".j5/playbooks/review.yaml"), stringify(definition));
  yield* runJ5A2AMigrations();
  yield* seedPlaybookOwners([owner, peer, crewMember, foreign]);
  const services = yield* Layer.build(Layer.mergeAll(ledgerLayer, crewInstanceLayer));
  yield* Context.get(services, A2ALedger).ensureProject({ projectId, createdAt: at });
  const register = (id: ThreadId, spawnedBy: string | null) =>
    Effect.gen(function* () {
      const participant = participantIdForThread(id);
      yield* sql`INSERT INTO j5_a2a_membership
        (project_id, participant_id, participant_kind, thread_id, joined_seq, updated_seq, payload)
        VALUES (${projectId}, ${participant}, 'agent', ${id}, 1, 1,
          ${JSON.stringify({ kind: "agent", id: participant, threadId: id })})`;
      if (spawnedBy !== null)
        yield* sql`INSERT INTO j5_a2a_participant_placement
          (project_id, participant_id, provenance_kind, provenance_participant_id,
            provenance_source, placement_parent_id, created_event_seq, updated_event_seq)
          VALUES (${projectId}, ${participant}, 'spawned-by', ${spawnedBy}, 'j5_spawn', ${spawnedBy}, 1, 1)`;
    });
  yield* register(owner, null);
  yield* register(peer, ownerId);
  yield* register(crewMember, null);
  yield* register(foreign, null);
  const crews = Context.get(services, AgentCrewInstanceService);
  yield* crews.record({
    id: "crew:runtime",
    projectId,
    captainParticipantId: ownerId,
    captainThreadId: owner,
    displayName: "Runtime Crew",
    brief: "Review together.",
    createdAt: at,
    members: [
      {
        seatName: "critic",
        agentId: null,
        participantId: crewId,
        threadId: crewMember,
        reason: null,
        playbookStepIds: [],
      },
    ],
  });
  const archived = yield* Ref.make(new Set<string>());
  const fault = yield* Ref.make(false);
  const delegatedStopFault = yield* Ref.make(false);
  const waiting = yield* Ref.make(false);
  const ownerPlan = yield* Ref.make(false);
  const limits = yield* Ref.make<ReadonlyArray<unknown>>([]);
  const dispatched = yield* Ref.make<ReadonlyArray<OrchestrationV2Command>>([]);
  const threads = ThreadManagementService.of({
    getThreadRecords: (
      id: ThreadId,
      _fields: unknown,
      filter?: { runStatuses?: readonly string[] },
    ) =>
      Effect.gen(function* () {
        if (![owner, peer, crewMember, foreign].includes(id))
          return yield* new OrchestratorProjectionError({
            threadId: id,
            cause: new ProjectionStoreThreadNotFoundError({ threadId: id }),
          });
        const result = projection(id, (yield* Ref.get(archived)).has(id));
        const plan = yield* Ref.get(ownerPlan);
        const notice = (yield* Ref.get(dispatched)).findLast(
          (item) => item.type === "message.dispatch" && item.threadId === id,
        );
        const status = (yield* Ref.get(waiting)) ? "waiting" : "running";
        return {
          ...result,
          runs:
            notice?.type === "message.dispatch" &&
            (!filter?.runStatuses || filter.runStatuses.includes(status))
              ? [
                  {
                    id: RunId.make("run:" + notice.messageId),
                    userMessageId: notice.messageId,
                    status,
                  },
                ]
              : [],
          thread: {
            ...result.thread,
            interactionMode: plan && id === owner ? ("plan" as const) : ("default" as const),
          },
        };
      }),
    dispatch: (command: OrchestrationV2Command) =>
      Effect.gen(function* () {
        if (yield* Ref.get(fault))
          return yield* new OrchestratorDispatchError({
            commandId: "commandId" in command ? command.commandId : CommandId.make("missing"),
            commandType: command.type,
          });
        if (command.type === "thread.stop") {
          const rows = yield* sql<{
            status: string;
          }>`SELECT status FROM j5_playbook_run WHERE holder_thread_id = ${command.threadId}`;
          assert.isTrue(rows.every((row) => row.status === "cancelled"));
          const limit = yield* DispatchModeLimit;
          yield* Ref.update(limits, (all) => [...all, limit]);
        }
        yield* Ref.update(dispatched, (rows) => [...rows, command]);
        return { sequence: 1, storedEvents: [] };
      }),
    stopDelegatedTasks: () =>
      Ref.get(delegatedStopFault).pipe(
        Effect.flatMap((fail) =>
          fail
            ? Effect.fail(
                new OrchestratorDispatchError({
                  commandId: CommandId.make("delegated-stop"),
                  commandType: "thread.stop",
                }),
              )
            : Effect.void,
        ),
      ),
  } as unknown as ThreadManagementService["Service"]);
  const store = yield* makePlaybookStoreForTests;
  const relay = yield* makePlaybookCrewRelay.pipe(
    Effect.provideService(PlaybookStore, store),
    Effect.provideService(AgentCrewInstanceService, crews),
    Effect.provideService(ThreadManagementService, threads),
  );
  const notices = Ref.get(dispatched).pipe(
    Effect.map((rows) => rows.filter((row) => row.type === "message.dispatch")),
  );
  const start = (key: string, assignee?: string) =>
    relay.start({
      owner,
      root,
      name: "review",
      key,
      ...(assignee === undefined ? {} : { assignee }),
    });
  const move = (
    runId: string,
    operation: "next" | "back" | "assign",
    expectedStepId: string,
    key: string,
    assignee?: string,
  ) =>
    relay.mutate(owner, {
      runId,
      operation,
      expectedStepId,
      client_request_id: key,
      ...(assignee === undefined ? {} : { assignee }),
    });
  return {
    store,
    relay,
    start,
    move,
    notices,
    fault,
    delegatedStopFault,
    archived,
    sql,
    threads,
    root,
    dispatched,
    ownerPlan,
    waiting,
    limits,
    crews,
  };
});
const TestLayer = Layer.mergeAll(
  NodeSqliteClient.layer({ filename: ":memory:" }),
  NodeServices.layer,
  NodeCrypto.layer,
);
const code = (error: PlaybookError) => error.code;

const decodeHolderRequest = Schema.decodeUnknownSync(HolderRequest);
const linkedFixture = Effect.gen(function* () {
  const here = EnvironmentId.make("work");
  const there = EnvironmentId.make("lab");
  const hostContext = yield* Layer.build(Layer.fresh(TestLayer));
  const host = yield* fixture.pipe(Effect.provide(hostContext));
  yield* host.sql`UPDATE j5_a2a_participant_placement SET spawner_environment_id = ${here} WHERE participant_id = ${peerId}`;
  yield* host.crews.recordHostSeat({
    threadId: crewMember,
    participantId: crewId,
    crewInstanceId: "crew:runtime",
    crewDisplayName: "Runtime Crew",
    seatName: "critic",
    captainEnvironmentId: here,
    captainParticipantId: ownerId,
    captainThreadId: owner,
    roster: [],
    createdAt: at,
  });
  const link = { online: true, full: true, claimedBy: here };
  const registry = Layer.mock(PeerRegistryService)({
    selfEnvironmentId: Effect.succeed(here),
    get: (id) =>
      Effect.succeed({
        environmentId: id,
        label: id,
        inboundSession: "active",
        createdAt: at,
        linkMode: "store",
        origin: null,
        credentialExpiresAt: null,
        lastPolledAt: null,
        lastError: null,
        waitingCount: 0,
        oldestWaitingAt: null,
        lineAddress: null,
      } as const),
  });
  const services = Layer.mergeAll(
    Layer.mock(LinkSessionService)({ holderOf: () => Effect.succeed(link.claimedBy) }),
    Layer.succeed(SqlClient.SqlClient, host.sql),
    Layer.succeed(ThreadManagementService, host.threads),
    registry,
  );
  const linked = Layer.mergeAll(
    Layer.mock(PeerMcpClient)({
      call: (input) => {
        assert.equal(input.environmentId, there);
        assert.equal(input.tool, "j5_playbook_holder");
        if (!link.online)
          return Effect.fail(
            new OrchestratorMcpFailure({ code: "peer_unreachable", message: "Offline" }),
          );
        return serveHolder(decodeHolderRequest(input.arguments)).pipe(
          Effect.provide(services),
          Effect.provideService(McpInvocationContext, {
            environmentId: there,
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 1,
            requestNamespace: "client:link",
            thread: undefined,
            client: {
              sessionId: "link",
              label: "Work",
              access: "full-access",
              linked: true,
              senderThread: input.sender,
            },
          }),
          Effect.flatMap(Schema.decodeUnknownEffect(input.success)),
          Effect.orDie,
        );
      },
    }),
    Layer.mock(PeerLinks)({
      enabled: Effect.succeed(true),
      get: () =>
        Effect.succeedSome({
          access: link.full ? "full-access" : "read-only",
          label: "Lab",
          environmentId: there,
          urls: [],
          linkedAt: DateTime.makeUnsafe(at),
          lastReachedAt: null,
          lastError: null,
          expiresAt: DateTime.makeUnsafe("2030-01-01T00:00:00Z"),
        } as const),
    }),
    registry,
  );
  const linkedContext = yield* Layer.build(linked);
  const local = yield* fixture.pipe(Effect.provide(linkedContext));
  yield* local.sql`DELETE FROM j5_a2a_membership WHERE participant_id IN (${peerId}, ${crewId})`;
  yield* local.sql`UPDATE j5_agent_crew_member SET host_environment_id = ${there}, host_project_id = ${projectId}
    WHERE participant_id = ${crewId}`;
  yield* recordPeerRoute(local.sql, {
    participantId: peerId,
    environmentId: there,
    projectId,
    recordedAt: at,
    spawn: { owner: ownerId, name: "Remote peer" },
  });
  return { ...local, link, host, here, there };
});

it.effect("hands off on the host, keeps the holder visible and stops only that thread once", () =>
  Effect.gen(function* () {
    const { start, move, store, relay, dispatched, host, link, here, there } = yield* linkedFixture;
    link.online = false;
    const run = yield* start("linked", peerId);
    assert.equal(run.delivery?.state, "pending");
    assert.include(run.delivery?.reason ?? "", "did not answer");
    assert.equal((yield* store.activeRunSummaries([owner]))[0]?.holderName, "Remote peer");
    assert.equal((yield* store.listForThread(owner)).runs[0]?.holderName, "Remote peer");
    link.online = true;
    assert.equal((yield* start("linked", peerId)).delivery?.state, "delivered");
    const next = yield* move(run.runId, "next", "inspect", "linked-seat", crewId);
    assert.equal(next.delivery?.seat, "critic");
    assert.equal(next.delivery?.state, "delivered");
    assert.equal((yield* store.listForThread(owner)).runs[0]?.holderName, "Critic");
    assert.deepEqual(
      (yield* host.notices).map((item) => item.threadId),
      [peer, crewMember],
    );
    assert.include((yield* host.notices)[1]!.text, `report back to ${ownerId}`);
    yield* start("linked", peerId);
    assert.lengthOf(yield* host.notices, 2);
    link.claimedBy = there;
    assert.include((yield* relay.current(owner)).delivery?.reason ?? "", "Full access link");
    link.claimedBy = here;
    const cancel = {
      operation: "cancel",
      runId: run.runId,
      client_request_id: "stop-linked",
    } as const;
    const ended = yield* relay.mutate(owner, cancel);
    assert.equal(ended.holderStop?.status, "already_idle");
    assert.deepEqual((yield* relay.mutate(owner, cancel)).holderStop, ended.holderStop);
    assert.deepEqual(
      (yield* Ref.get(host.dispatched))
        .filter((row) => row.type === "thread.stop")
        .map((row) => row.threadId),
      [crewMember],
    );
    assert.lengthOf(yield* Ref.get(dispatched), 0);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("records an unanswered Stop and never retries it against a later turn", () =>
  Effect.gen(function* () {
    const { start, relay, host, link } = yield* linkedFixture;
    const run = yield* start("remote", peerId);
    link.online = false;
    const cancel = {
      operation: "cancel",
      runId: run.runId,
      client_request_id: "lost-stop",
    } as const;
    const ended = yield* relay.mutate(owner, cancel);
    assert.equal(ended.status, "cancelled");
    assert.equal(ended.holderStop?.status, "failed");
    assert.include(ended.holderStop?.reason ?? "", "did not answer");
    link.online = true;
    assert.deepEqual((yield* relay.mutate(owner, cancel)).holderStop, ended.holderStop);
    assert.deepEqual(
      (yield* Ref.get(host.dispatched)).map((row) => row.type),
      ["message.dispatch"],
    );
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "accepts a matching host-only model but keeps local launch limits and rejects other holders",
  () =>
    Effect.gen(function* () {
      yield* seedPersonas([{ id: "critic", enabled: true, codexModel: "lab-model" }]);
      const { start, root, move, relay, host, link } = yield* linkedFixture;
      const path = yield* Path.Path;
      yield* (yield* FileSystem.FileSystem).writeFileString(
        path.join(root, ".j5/playbooks/review.yaml"),
        stringify({
          ...definition,
          steps: [
            { ...definition.steps[0], persona: "critic" },
            { ...definition.steps[1], persona: "critic" },
            { ...definition.steps[2], persona: "missing" },
          ],
        }),
      );
      const run = yield* start("review-in-lab", crewId);
      assert.deepInclude(run.requiredPersonas?.[0], {
        status: "unavailable",
        code: "models_exhausted",
      });
      assert.equal(run.delivery?.state, "delivered");
      assert.equal(
        code(yield* move(run.runId, "next", "inspect", "wrong-persona", peerId).pipe(Effect.flip)),
        "required_persona_mismatch",
      );
      assert.equal((yield* relay.current(owner)).currentStepId, "inspect");
      link.online = false;
      assert.equal(
        code(
          yield* move(run.runId, "next", "inspect", "offline-persona", crewId).pipe(Effect.flip),
        ),
        "persona_unavailable",
      );
      link.online = true;
      const next = yield* move(run.runId, "next", "inspect", "same-persona", crewId);
      assert.equal(next.delivery?.state, "delivered");
      assert.equal(
        code(yield* move(run.runId, "next", "review", "absent", crewId).pipe(Effect.flip)),
        "persona_unavailable",
      );
      assert.lengthOf(yield* host.notices, 2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), {
          prefix: "j5-linked-holder-catalog-",
        }).pipe(Layer.provideMerge(TestLayer)),
      ),
    ),
);

it.effect("checks linked lineage and does not revive a lost seat or transfer its step", () =>
  Effect.gen(function* () {
    const { start, move, relay, link, host, sql, there } = yield* linkedFixture;
    const run = yield* start("owner");
    yield* host.sql`UPDATE j5_a2a_participant_placement SET spawner_environment_id = ${there} WHERE participant_id = ${peerId}`;
    const refused = yield* move(run.runId, "next", "inspect", "wrong-host", peerId).pipe(
      Effect.flip,
    );
    assert.equal(refused.code, "invalid_assignee");
    assert.equal((yield* relay.current(owner)).currentStepId, "inspect");
    yield* host.sql`UPDATE j5_a2a_participant_placement SET spawner_environment_id = ${link.claimedBy}, provenance_participant_id = ${foreignId} WHERE participant_id = ${peerId}`;
    assert.equal(
      code(yield* move(run.runId, "next", "inspect", "foreign-owner", peerId).pipe(Effect.flip)),
      "invalid_assignee",
    );
    yield* host.sql`UPDATE j5_crew_host_seat SET retired_at = ${at} WHERE participant_id = ${crewId}`;
    const retired = yield* move(run.runId, "next", "inspect", "retired", crewId).pipe(Effect.flip);
    assert.equal(retired.code, "invalid_assignee");
    assert.include(retired.message, "no longer an active member");
    yield* host.sql`UPDATE j5_crew_host_seat SET retired_at = NULL WHERE participant_id = ${crewId}`;
    link.online = false;
    const pending = yield* move(run.runId, "next", "inspect", "to-seat", crewId);
    assert.equal(pending.delivery?.state, "pending");
    link.online = true;
    assert.equal(
      code(yield* move(run.runId, "next", "inspect", "stale").pipe(Effect.flip)),
      "step_conflict",
    );
    assert.lengthOf(yield* host.notices, 0);
    link.full = false;
    assert.include((yield* relay.current(owner)).delivery?.reason ?? "", "Full access");
    yield* sql`UPDATE j5_agent_crew_member SET host_gone_at = ${at} WHERE participant_id = ${crewId}`;
    link.full = true;
    const retry = yield* move(run.runId, "next", "inspect", "to-seat", crewId);
    assert.equal(retry.delivery?.state, "pending");
    assert.include(retry.delivery?.reason ?? "", "no longer followed");
    assert.equal((yield* relay.current(owner)).holderParticipantId, crewId);
    yield* move(run.runId, "assign", "review", "take-back");
    yield* move(run.runId, "next", "inspect", "to-seat", crewId);
    assert.equal((yield* relay.current(owner)).holderParticipantId, ownerId);
    assert.lengthOf(yield* host.notices, 0);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("keeps an unassigned run with the owner and moves without a Crew", () =>
  Effect.gen(function* () {
    const { start, move, notices, relay } = yield* fixture;
    const run = yield* start("start-owner");
    assert.equal(run.holderParticipantId, ownerId);
    assert.equal(run.delivery?.state, "captain");
    assert.equal((yield* relay.current(owner, run.runId)).delivery?.state, "captain");
    const next = yield* move(run.runId, "next", "inspect", "next-owner");
    assert.equal(next.currentStepId, "review");
    assert.equal(next.delivery?.state, "captain");
    assert.lengthOf(yield* notices, 0);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("delivers fresh steps to a spawned Peer Agent and a Crew member", () =>
  Effect.gen(function* () {
    const { start, move, notices, relay } = yield* fixture;
    const run = yield* start("start-peer", peerId);
    assert.equal(run.delivery?.state, "delivered");
    assert.equal(run.delivery?.participantId, peerId);
    const next = yield* move(run.runId, "next", "inspect", "next-crew", crewId);
    assert.equal(next.delivery?.seat, "critic");
    assert.equal(next.delivery?.participantId, crewId);
    const sent = yield* notices;
    assert.deepStrictEqual(
      sent.map((row) => row.threadId),
      [peer, crewMember],
    );
    assert.include(sent[0]!.text, "<step_prompt>\nRead the change.\n</step_prompt>");
    assert.include(sent[0]!.text, `report back to ${ownerId}`);
    assert.equal((yield* relay.current(owner, run.runId)).holderParticipantId, crewId);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("refuses foreign and archived assignees without moving or recording a request", () =>
  Effect.gen(function* () {
    const { start, move, store, sql, archived } = yield* fixture;
    const run = yield* start("start-owner");
    yield* Ref.update(archived, (ids) => new Set([...ids, peer]));
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = ${peer}`;
    for (const assignee of [
      foreignId,
      peerId,
      "human:someone",
      "machine:automation",
      "agent:j5:a2a:missing",
    ]) {
      const refused = yield* move(run.runId, "next", "inspect", `bad:${assignee}`, assignee).pipe(
        Effect.flip,
      );
      assert.equal(code(refused), "invalid_assignee");
      assert.equal((yield* store.runById(run.runId))?.currentStepId, "inspect");
    }
    const other = yield* move(run.runId, "next", "inspect", "bad:foreign", foreignId).pipe(
      Effect.flip,
    );
    assert.equal(code(other), "invalid_assignee");
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("a retry delivers once; the same request ID with another assignee conflicts", () =>
  Effect.gen(function* () {
    const { start, move, notices } = yield* fixture;
    const run = yield* start("start-peer", peerId);
    const replay = yield* start("start-peer", peerId);
    assert.isTrue(replay.replayed);
    assert.lengthOf(yield* notices, 1);
    assert.equal(code(yield* start("start-peer", crewId).pipe(Effect.flip)), "request_conflict");
    yield* move(run.runId, "next", "inspect", "next-crew", crewId);
    yield* move(run.runId, "next", "inspect", "next-crew", crewId);
    assert.lengthOf(yield* notices, 2);
    assert.equal(
      code(yield* move(run.runId, "next", "inspect", "next-crew", peerId).pipe(Effect.flip)),
      "request_conflict",
    );
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("assign replaces an archived pending target and old retries cannot revive it", () =>
  Effect.gen(function* () {
    const { start, move, relay, fault, notices, store, sql, archived } = yield* fixture;
    yield* Ref.set(fault, true);
    const run = yield* start("start-peer", peerId);
    assert.equal(run.delivery?.state, "pending");
    assert.include(run.delivery?.reason ?? "", "notice");
    assert.equal((yield* relay.current(owner, run.runId)).delivery?.state, "pending");
    const blocked = yield* move(run.runId, "next", "inspect", "next-1").pipe(Effect.flip);
    assert.equal(code(blocked), "delivery_pending");
    yield* Ref.update(archived, (ids) => new Set([...ids, peer]));
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = ${peer}`;
    const invalid = yield* move(run.runId, "assign", "inspect", "bad-takeover", foreignId).pipe(
      Effect.flip,
    );
    assert.equal(code(invalid), "invalid_assignee");
    assert.equal((yield* store.landing(run.runId, "start-peer"))?.outcome, null);
    assert.equal((yield* store.runById(run.runId))?.holderParticipantId, peerId);
    const taken = yield* move(run.runId, "assign", "inspect", "take-back");
    assert.equal(taken.delivery?.state, "captain");
    assert.equal(taken.currentStepId, "inspect");
    assert.equal((yield* store.landing(run.runId, "start-peer"))?.outcome, "skipped");
    yield* Ref.set(fault, false);
    const old = yield* start("start-peer", peerId);
    assert.equal(old.delivery?.state, "captain");
    assert.lengthOf(yield* notices, 0);
    const next = yield* move(run.runId, "next", "inspect", "next-2", crewId);
    assert.equal(next.delivery?.state, "delivered");
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("a replaced seat cannot receive a pending step or requalify as its Captain's Peer", () =>
  Effect.gen(function* () {
    const { start, crews, fault, move, notices, sql, relay } = yield* fixture;
    yield* sql`INSERT INTO j5_a2a_participant_placement
      (project_id, participant_id, provenance_kind, provenance_participant_id,
        provenance_source, placement_parent_id, created_event_seq, updated_event_seq)
      VALUES (${projectId}, ${crewId}, 'spawned-by', ${ownerId}, 'j5_spawn', ${ownerId}, 1, 1)`;
    yield* Ref.set(fault, true);
    const run = yield* start("start-critic", crewId);
    yield* crews.replaceMember("crew:runtime", {
      seatName: "critic",
      participantId: crewId,
      member: {
        seatName: "critic",
        agentId: null,
        participantId: foreignId,
        threadId: foreign,
        reason: null,
      },
      replacedAt: at,
    });
    yield* Ref.set(fault, false);
    const retry = yield* start("start-critic", crewId);
    assert.equal(retry.delivery?.state, "pending");
    assert.include(retry.delivery?.reason ?? "", "replaced");
    assert.equal((yield* relay.current(owner)).holderParticipantId, crewId);
    assert.lengthOf(yield* notices, 0);
    assert.equal(
      code(yield* move(run.runId, "assign", "inspect", "old", crewId).pipe(Effect.flip)),
      "invalid_assignee",
    );
    yield* move(run.runId, "assign", "inspect", "new", foreignId);
    assert.deepStrictEqual(
      (yield* notices).map((row) => row.threadId),
      [foreign],
    );
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("only the owner can move a run whose holder is another agent", () =>
  Effect.gen(function* () {
    const { start, relay } = yield* fixture;
    const run = yield* start("start-peer", peerId);
    const refusal = yield* relay
      .mutate(peer, {
        runId: run.runId,
        operation: "next",
        expectedStepId: "inspect",
        client_request_id: "peer-next",
      })
      .pipe(Effect.flip);
    assert.equal(code(refusal), "not_owner");
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect.each([
  { startMode: "first", operation: "assign" },
  { startMode: "first", operation: "cancel" },
  { startMode: "retry", operation: "assign" },
  { startMode: "retry", operation: "cancel" },
] as const)(
  "serializes $operation with $startMode start delivery while other runs proceed",
  ({ startMode, operation }) =>
    Effect.gen(function* () {
      const { store, crews, start, fault, threads, root, notices } = yield* fixture;
      if (startMode === "retry") {
        yield* Ref.set(fault, true);
        yield* start("start-race", peerId);
        yield* Ref.set(fault, false);
      }
      const dispatchEntered = yield* Deferred.make<void>();
      const releaseDispatch = yield* Deferred.make<void>();
      const runRead = yield* Deferred.make<void>();
      const mutationEntered = yield* Deferred.make<void>();
      const armed = yield* Ref.make(false);
      const relay = yield* makePlaybookCrewRelay.pipe(
        Effect.provideService(AgentCrewInstanceService, crews),
        Effect.provideService(PlaybookStore, {
          ...store,
          runById: (id) =>
            store
              .runById(id)
              .pipe(
                Effect.tap(() =>
                  Ref.get(armed).pipe(
                    Effect.flatMap((active) =>
                      active ? Deferred.succeed(runRead, undefined) : Effect.void,
                    ),
                  ),
                ),
              ),
          mutate: (caller, input) =>
            Deferred.succeed(mutationEntered, undefined).pipe(
              Effect.andThen(store.mutate(caller, input)),
            ),
        }),
        Effect.provideService(ThreadManagementService, {
          ...threads,
          dispatch: (command) =>
            Deferred.succeed(dispatchEntered, undefined).pipe(
              Effect.andThen(Deferred.await(releaseDispatch)),
              Effect.andThen(threads.dispatch(command)),
            ),
        }),
      );
      const starting = yield* relay
        .start({ owner, root, name: "review", key: "start-race", assignee: peerId })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(dispatchEntered);
      const current = yield* store.current(owner);
      yield* Ref.set(armed, true);
      const mutation = yield* relay
        .mutate(owner, {
          runId: current.runId,
          operation,
          expectedStepId: "inspect",
          client_request_id: "mutation-race",
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(runRead);
      const unrelated = yield* relay.start({
        owner: foreign,
        root,
        name: "review",
        key: "unrelated",
      });
      assert.equal(unrelated.delivery?.state, "captain");
      assert.isFalse(yield* Deferred.isDone(mutationEntered));
      assert.equal((yield* store.landing(current.runId, "start-race"))?.outcome, null);
      yield* Deferred.succeed(releaseDispatch, undefined);
      const started = yield* Fiber.join(starting);
      assert.equal(started.delivery?.state, "delivered");
      const changed = yield* Fiber.join(mutation);
      assert.equal(changed.status, operation === "cancel" ? "cancelled" : "active");
      assert.equal(changed.delivery?.state, operation === "assign" ? "captain" : undefined);
      assert.lengthOf(yield* notices, 1);
      assert.equal((yield* store.landing(current.runId, "start-race"))?.outcome, "delivered");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "a mutation winning the insertion-to-lock gap supersedes the start response and notice",
  () =>
    Effect.gen(function* () {
      const { store, crews, threads, root, notices } = yield* fixture;
      const inserted = yield* Deferred.make<void>();
      const releaseStart = yield* Deferred.make<void>();
      const relay = yield* makePlaybookCrewRelay.pipe(
        Effect.provideService(AgentCrewInstanceService, crews),
        Effect.provideService(PlaybookStore, {
          ...store,
          start: (...input) =>
            store
              .start(...input)
              .pipe(
                Effect.tap(() =>
                  Deferred.succeed(inserted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseStart)),
                  ),
                ),
              ),
        }),
        Effect.provideService(ThreadManagementService, threads),
      );
      const starting = yield* relay
        .start({ owner, root, name: "review", key: "start-gap", assignee: peerId })
        .pipe(Effect.forkChild);
      yield* Deferred.await(inserted);
      const run = yield* store.current(owner);
      yield* relay.mutate(owner, {
        runId: run.runId,
        operation: "assign",
        expectedStepId: "inspect",
        client_request_id: "take-back-gap",
      });
      yield* Deferred.succeed(releaseStart, undefined);
      const response = yield* Fiber.join(starting);
      assert.equal(response.holderParticipantId, ownerId);
      assert.equal(response.delivery?.state, "captain");
      assert.isFalse(response.replayed);
      assert.equal((yield* store.landing(run.runId, "start-gap"))?.outcome, "skipped");
      assert.lengthOf(yield* notices, 0);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "revises a no-Crew run to a Peer once, preserves its holder, and can return it to the owner",
  () =>
    Effect.gen(function* () {
      const { start, relay, notices, store } = yield* fixture;
      const run = yield* start("revision-owner");
      const input = {
        operation: "revise" as const,
        runId: run.runId,
        expectedStepId: "inspect",
        client_request_id: "revise-peer",
        basis: "asked" as const,
        stepId: "review",
        assignee: peerId,
        steps: definition.steps
          .slice(1)
          .map((step) => ({ ...step, prompt: `Revised ${step.id}.` })),
      };
      const { assignee, ...unassigned } = input;
      const changed = yield* relay.mutate(owner, input);
      assert.equal(changed.currentStepId, "review");
      assert.equal(changed.holderParticipantId, assignee);
      assert.equal(changed.assignedByParticipantId, ownerId);
      assert.equal(changed.delivery?.state, "delivered");
      assert.equal(changed.currentStep?.prompt, "Revised review.");
      assert.equal(changed.revisionCount, 1);
      assert.include((yield* notices)[0]?.text, "Revised review.");
      assert.equal((yield* store.landing(run.runId, "revise-peer"))?.targetParticipantId, peerId);
      assert.isTrue((yield* relay.mutate(owner, input)).replayed);
      assert.lengthOf(yield* notices, 1);
      assert.equal(
        (yield* Effect.flip(relay.mutate(owner, { ...input, assignee: crewId }))).code,
        "request_conflict",
      );
      const edit = {
        ...unassigned,
        expectedStepId: "review",
        client_request_id: "edit-held",
        steps: input.steps.map((step) => ({ ...step, prompt: `Edited ${step.id}.` })),
      };
      const edited = yield* relay.mutate(owner, edit);
      assert.equal(edited.holderParticipantId, peerId);
      assert.equal(edited.delivery?.participantId, peerId);
      assert.equal(edited.currentStep?.prompt, "Edited review.");
      assert.equal((yield* store.landing(run.runId, "edit-held"))?.targetParticipantId, peerId);
      assert.include((yield* notices)[1]?.text, "Edited review.");
      assert.isTrue((yield* relay.mutate(owner, edit)).replayed);
      yield* relay.mutate(owner, {
        ...edit,
        client_request_id: "edit-later-step",
        steps: edit.steps.map((step) =>
          step.id === "report" ? { ...step, prompt: "New report." } : step,
        ),
      });
      assert.lengthOf(yield* notices, 2);
      const returned = yield* relay.mutate(owner, {
        ...unassigned,
        expectedStepId: "review",
        client_request_id: "return-owner",
        steps: input.steps.slice(1),
        stepId: "report",
      });
      assert.equal(returned.currentStepId, "report");
      assert.equal(returned.holderParticipantId, ownerId);
      assert.equal(returned.delivery?.state, "captain");
      assert.equal(returned.revisionCount, 4);
      assert.lengthOf(yield* notices, 2);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "invalid revision assignees leave the snapshot, history, pointer and holder unchanged",
  () =>
    Effect.gen(function* () {
      const { start, relay, store, sql, notices } = yield* fixture;
      const run = yield* start("held-start", peerId);
      const before = yield* store.runById(run.runId);
      const input = {
        operation: "revise" as const,
        runId: run.runId,
        expectedStepId: "inspect",
        client_request_id: "invalid-revision",
        basis: "approved" as const,
        steps: definition.steps.map((step) => ({ ...step, prompt: "Changed prompt." })),
        assignee: peerId,
      };
      assert.equal((yield* Effect.flip(relay.mutate(owner, input))).code, "invalid_assignee");
      assert.deepStrictEqual(yield* store.runById(run.runId), before);
      assert.equal(
        (yield* Effect.flip(
          relay.mutate(owner, {
            ...input,
            steps: input.steps.slice(1),
            stepId: "review",
            assignee: foreignId,
          }),
        )).code,
        "invalid_assignee",
      );
      assert.deepStrictEqual(yield* store.runById(run.runId), before);
      assert.lengthOf(
        yield* sql`SELECT * FROM j5_playbook_revision WHERE run_id = ${run.runId}`,
        0,
      );
      assert.lengthOf(
        yield* sql`SELECT * FROM j5_playbook_request WHERE request_id = 'invalid-revision'`,
        0,
      );
      assert.isNull(yield* store.landing(run.runId, "invalid-revision"));
      assert.lengthOf(yield* notices, 1);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("refuses pending, stale, foreign and terminal no-Crew revisions", () =>
  Effect.gen(function* () {
    const { start, relay, fault, store } = yield* fixture;
    yield* Ref.set(fault, true);
    const run = yield* start("pending-revision", peerId);
    const input = {
      operation: "revise" as const,
      runId: run.runId,
      expectedStepId: "inspect",
      client_request_id: "refused-revision",
      basis: "asked" as const,
      steps: definition.steps.slice(1),
      stepId: "review",
      assignee: peerId,
    };
    assert.equal((yield* Effect.flip(relay.mutate(owner, input))).code, "delivery_pending");
    assert.equal((yield* Effect.flip(relay.mutate(foreign, input))).code, "not_owner");
    assert.equal((yield* store.current(owner)).revisionCount, 0);
    yield* Ref.set(fault, false);
    assert.equal(
      (yield* Effect.flip(relay.mutate(owner, { ...input, expectedStepId: "stale" }))).code,
      "step_conflict",
    );
    assert.equal((yield* store.current(owner)).currentStepId, "inspect");
    yield* relay.mutate(owner, {
      operation: "cancel",
      runId: run.runId,
      client_request_id: "cancel-revision",
    });
    assert.equal((yield* Effect.flip(relay.mutate(owner, input))).code, "run_terminal");
    assert.equal((yield* store.current(owner)).revisionCount, 0);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("cancels before stopping a holder once and never stops the owner", () =>
  Effect.gen(function* () {
    const { start, relay, dispatched } = yield* fixture;
    for (const assignee of [undefined, peerId]) {
      const run = yield* start(`cancel-${assignee}`, assignee);
      const input = {
        operation: "cancel",
        runId: run.runId,
        client_request_id: `end-${assignee}`,
      } as const;
      const ended = yield* relay.mutate(owner, input);
      assert.equal(ended.status, "cancelled");
      assert.equal(
        ended.holderStop?.status,
        assignee === undefined ? "owner_held" : "already_idle",
      );
      assert.deepStrictEqual((yield* relay.mutate(owner, input)).holderStop, ended.holderStop);
    }
    const stops = (yield* Ref.get(dispatched)).filter((item) => item.type === "thread.stop");
    assert.equal(stops.length, 1);
    assert.equal(stops[0]?.threadId, peer);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("persists Stop failure without failing cancellation or retrying Stop", () =>
  Effect.gen(function* () {
    const { start, relay, fault, delegatedStopFault, dispatched } = yield* fixture;
    for (const delegated of [false, true]) {
      const run = yield* start(`cancel-failure-${delegated}`, peerId);
      yield* Ref.set(delegated ? delegatedStopFault : fault, true);
      const input = {
        operation: "cancel",
        runId: run.runId,
        client_request_id: `end-failure-${delegated}`,
      } as const;
      const ended = yield* relay.mutate(owner, input);
      assert.equal(ended.status, "cancelled");
      assert.equal(ended.holderStop?.status, "failed");
      assert.isNotNull(ended.holderStop?.reason);
      yield* Ref.set(fault, false);
      yield* Ref.set(delegatedStopFault, false);
      assert.deepStrictEqual((yield* relay.mutate(owner, input)).holderStop, ended.holderStop);
    }
    assert.equal(
      (yield* Ref.get(dispatched)).filter((item) => item.type === "thread.stop").length,
      1,
    );
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("delivers a peer handoff above the owner's current mode", () =>
  Effect.gen(function* () {
    const { start, ownerPlan, dispatched } = yield* fixture;
    yield* Ref.set(ownerPlan, true);
    const run = yield* start("restricted", peerId);
    assert.equal(run.delivery?.state, "delivered");
    assert.isTrue(
      (yield* Ref.get(dispatched)).some((command) => command.type === "message.dispatch"),
    );
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("stops both a peer and a Crew holder across owner modes", () =>
  Effect.gen(function* () {
    const { start, relay, ownerPlan, limits } = yield* fixture;
    for (const assignee of [peerId, crewId]) {
      const run = yield* start(`mode-${assignee}`, assignee);
      yield* Ref.set(ownerPlan, true);
      const ended = yield* relay.mutate(owner, {
        operation: "cancel",
        runId: run.runId,
        client_request_id: `end-${assignee}`,
      });
      assert.equal(ended.holderStop?.status, "already_idle");
    }
    assert.deepStrictEqual(yield* Ref.get(limits), [undefined, undefined]);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect(
  "cancels on owner lifecycle events and boot recovery without reopening on unarchive",
  () =>
    Effect.gen(function* () {
      const { start, relay, sql, dispatched, waiting } = yield* fixture;
      for (const kind of ["archived", "deleted"] as const) {
        for (const boot of [false, true]) {
          yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL, deleted_at = NULL WHERE thread_id = ${owner}`;
          yield* Ref.set(waiting, boot);
          const run = yield* start(`${kind}-${boot}`, peerId);
          if (boot) {
            if (kind === "archived")
              yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = ${owner}`;
            else
              yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${at} WHERE thread_id = ${owner}`;
            yield* relay.reconcileOwners();
          } else
            yield* relay.handleOwnerEvent({
              sequence: 1,
              event: { type: `thread.${kind}`, threadId: owner },
            } as OrchestrationV2StoredEvent);
          const ended = yield* relay.current(owner, run.runId);
          assert.equal(ended.status, "cancelled");
          assert.equal(ended.cancelReason, `owner_${kind}`);
          yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL, deleted_at = NULL WHERE thread_id = ${owner}`;
          yield* relay.handleOwnerEvent({
            event: { type: "thread.unarchived", threadId: owner },
          } as OrchestrationV2StoredEvent);
          yield* relay.reconcileOwners();
          assert.equal((yield* relay.current(owner, run.runId)).status, "cancelled");
        }
      }
      assert.equal(
        (yield* Ref.get(dispatched)).filter((item) => item.type === "thread.stop").length,
        2,
      );
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("boot recovers an archive followed by unarchive before the notifier saw it", () =>
  Effect.gen(function* () {
    const { start, relay, store, sql } = yield* fixture;
    const run = yield* start("original", peerId);
    for (const [index, type] of ["thread.archived", "thread.unarchived"].entries()) {
      yield* sql`INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
         actor_kind, payload_json, metadata_json, application_event_version)
        VALUES (${type}, 'thread', ${owner}, ${index + 1}, ${type}, ${run.createdAt},
          'system', '{}', '{}', 2)`;
    }
    yield* relay.reconcileOwners();
    assert.equal((yield* store.runById(run.runId))?.cancelReason, "owner_archived");
    const replacement = yield* start("replacement", peerId);
    yield* relay.reconcileOwners();
    assert.equal((yield* store.runById(replacement.runId))?.status, "active");
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("reads and a refused move leave the delayed archive event to stop its holder once", () =>
  Effect.gen(function* () {
    const { start, store, relay, root, sql, dispatched, move } = yield* fixture;
    const original = yield* start("original", peerId);
    const [archive] = yield* sql<{ sequence: number }>`
      INSERT INTO orchestration_events
        (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
         actor_kind, payload_json, metadata_json, application_event_version)
      VALUES ('test:archive', 'thread', ${owner}, 1, 'thread.archived', ${at},
        'system', '{}', '{}', 2) RETURNING sequence`;
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = ${owner}`;
    assert.equal((yield* store.current(owner, original.runId)).status, "active");
    assert.equal(
      (yield* Effect.flip(move(original.runId, "next", "inspect", "archived-move"))).code,
      "thread_not_found",
    );
    const unrelated = yield* store.start(foreign, root, "review", "unrelated");
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = ${at} WHERE thread_id = ${foreign}`;

    const event = {
      sequence: archive!.sequence,
      event: { type: "thread.archived", threadId: owner },
    } as OrchestrationV2StoredEvent;
    yield* relay.handleOwnerEvent(event);
    assert.equal((yield* store.current(owner, original.runId)).cancelReason, "owner_archived");
    yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = ${owner}`;
    const replacement = yield* start("replacement", peerId);
    yield* relay.handleOwnerEvent(event);
    assert.equal((yield* store.runById(replacement.runId))?.status, "active");
    assert.equal((yield* store.runById(unrelated.runId))?.status, "active");
    assert.deepStrictEqual(
      (yield* Ref.get(dispatched))
        .filter((command) => command.type === "thread.stop")
        .map((command) => command.threadId),
      [peer],
    );
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("keeps a Crew's run active with an archived holder until the owner takes it back", () =>
  Effect.gen(function* () {
    const { start, relay, crews, archived, move } = yield* fixture;
    const run = yield* start("crew-archive", crewId);
    yield* crews.markArchived("crew:runtime", at);
    yield* Ref.update(archived, (ids) => new Set([...ids, crewMember]));
    const current = yield* relay.current(owner, run.runId);
    assert.equal(current.status, "active");
    assert.isTrue(current.delivery?.holderArchived);
    assert.include(current.delivery?.reason ?? "", "archived");
    assert.equal(current.holderThreadId, crewMember);
    const taken = yield* move(run.runId, "assign", "inspect", "take-back");
    assert.equal(taken.currentStepId, "inspect");
    assert.equal(taken.holderThreadId, owner);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

it.effect("reports a legacy missing holder without stopping anyone", () =>
  Effect.gen(function* () {
    const { start, relay, sql, dispatched } = yield* fixture;
    const run = yield* start("missing-holder");
    yield* sql`UPDATE j5_playbook_run SET holder_thread_id = NULL, holder_participant_id = NULL WHERE run_id = ${run.runId}`;
    const ended = yield* relay.mutate(owner, {
      operation: "cancel",
      runId: run.runId,
      client_request_id: "end-missing",
    });
    assert.equal(ended.holderStop?.status, "no_holder");
    assert.equal((yield* Ref.get(dispatched)).length, 0);
  }).pipe(Effect.scoped, Effect.provide(TestLayer)),
);

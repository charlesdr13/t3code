import type { ThreadId } from "@t3tools/contracts";
import { approvedPlaybookPersonaPicks } from "../playbooks/personaPickApprovals.ts";
// @effect-diagnostics nodeBuiltinImport:off - a random id; no Crypto service is wired into this layer.
import * as NodeCrypto from "node:crypto";
import {
  EnvironmentId,
  ProjectId,
  ProviderOptionSelection,
  RuntimeMode,
  type AgentPersonaBlockCode,
  type AgentPersonaEscalationElsewhere,
  type AgentPersonaEscalationView,
  type AgentPersonaPickConstraint,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { AgentCrewInstanceService } from "../a2a/AgentCrewInstanceService.ts";
import { ParticipantId } from "../a2a/contracts.ts";

/**
 * What a refusal showed the person, which bounds the one launch a grant allows: the definition
 * it was refused under, and each candidate the waiver lets run, with the access it would get.
 */
export const AgentPersonaWaiverScope = Schema.Struct({
  definitionDigest: Schema.String,
  entries: Schema.Array(
    Schema.Struct({
      entryIndex: Schema.Number,
      instanceId: Schema.String,
      model: Schema.String,
      /** The options it runs with, its reasoning level among them; a grant matches them exactly. */
      options: Schema.Array(ProviderOptionSelection),
      runtimeMode: RuntimeMode,
      sandbox: Schema.optional(Schema.Literals(["readOnly", "workspaceWrite"])),
    }),
  ),
});
export type AgentPersonaWaiverScope = typeof AgentPersonaWaiverScope.Type;
const decodeScope = Schema.decodeUnknownEffect(Schema.fromJsonString(AgentPersonaWaiverScope));
const encodeScope = Schema.encodeEffect(Schema.fromJsonString(AgentPersonaWaiverScope));

/** The rule every persona launch tool states, in the same words. */
export const BLOCKED_PERSONA_TOOL_TEXT =
  "A refused persona stays blocked and its refusal gives a code and an escalation_id: never recreate it as a custom worker or plain agent to get around its limits. Escalate it instead, and retry with allow_once only after it is allowed once.";

/** Why a retry's `allow_once` isn't sent to a linked machine that would drop it. */
export const allowOnceTooOldThere = (machine: string) =>
  `"${machine}" runs an older J5 that can't take allow_once from another machine. Update J5 there, or run the work on this machine.`;

/** The retry field on every persona launch tool. */
export const AllowOnceInput = Schema.String.check(Schema.isNonEmpty()).annotate({
  description:
    "Only to retry a persona launch the person allowed once: the escalation_id from its refusal. It lifts the one limit named there for this launch only; any later launch is held to the persona's limits again. A text reply never grants it.",
});

/** Why an escalation can't be asked about, granted, or used as asked. */
export class AgentPersonaEscalationError extends Schema.TaggedError<AgentPersonaEscalationError>()(
  "AgentPersonaEscalationError",
  { message: Schema.String },
) {}

const CONSTRAINT_TEXT: Record<AgentPersonaPickConstraint, string> = {
  "model-not-eligible": "a model Models for custom members doesn't check",
  "access-above-caller": "broader access than its caller runs with",
};

/**
 * The one text form of a refused persona launch, wherever an agent reads it. With no escalation
 * (an outside agent's launch), the caller tells the person itself.
 */
export const personaBlockText = (block: {
  readonly code: AgentPersonaBlockCode;
  readonly detail: string;
  readonly escalationId: string | null;
  readonly waivable: AgentPersonaPickConstraint | null;
  /** The caller is on a linked machine, so the limit, and who may lift it, are this one's. */
  readonly callerElsewhere?: boolean;
}) =>
  [
    `[${block.code}] ${block.detail}`,
    "Never recreate a blocked persona as a custom worker or plain child to get around this.",
    block.escalationId === null
      ? "Tell the person directly."
      : [
          `escalation_id: ${block.escalationId}.`,
          block.waivable === null
            ? "No single exception lets it run, so the cause must be fixed."
            : `Anyone who can write to ${block.callerElsewhere ? "that project on that machine, or to the whole server there," : "the asking thread"} can allow it once past ${CONSTRAINT_TEXT[block.waivable]}, with a button on the ask; a typed reply never allows it, so don't ask for one.`,
          "A Crew member tells its Captain the escalation_id; anyone else asks the person driving its thread with j5_send_message (expect_reply, escalation_id) in a new ask, not a regarding follow-up.",
          block.waivable === null
            ? ""
            : "If they allow it once, retry the same launch with allow_once set to the escalation_id. If they don't allow it, it stays blocked: don't ask again for it.",
        ]
          .filter((part) => part !== "")
          .join(" "),
  ].join(" ");

/** The fixed reply "Allow this once" answers an ask with; a block elsewhere names its machine. */
export const allowedOnceReply = (grant: {
  readonly personaId: string;
  readonly escalationId: string;
  readonly callerParticipantId: string;
  readonly lifts:
    | { readonly constraint: AgentPersonaPickConstraint }
    | { readonly machine: string };
}) =>
  `Allowed once${
    "machine" in grant.lifts
      ? ` on "${grant.lifts.machine}": ${grant.personaId}`
      : `: ${grant.personaId} past ${CONSTRAINT_TEXT[grant.lifts.constraint]}`
  }. Only ${grant.callerParticipantId}, whose launch was refused, can use it: it retries that launch with allow_once: ${grant.escalationId}. If you asked on a Crew member's behalf, send it this id.`;

/** The fixed reply "Don't allow" answers the same ask with. */
export const declinedReply = (escalation: {
  readonly personaId: string;
  readonly escalationId: string;
}) =>
  `Not allowed: ${escalation.personaId} stays blocked for this launch (${escalation.escalationId}). Don't ask again about it, and don't recreate the persona as a custom worker or plain agent. Do the work another way within your limits, or ask the person how to proceed. If you asked on a Crew member's behalf, tell it.`;

const ALLOW_ONCE_TEXT: Record<AgentPersonaPickConstraint, string> = {
  "model-not-eligible": "use a model that Models for custom members doesn't allow",
  "access-above-caller": "run with broader access than the agent that started it",
};

/** J5's own account of a block, which the person reads apart from the agent's words. */
const recordText = (row: EscalationRow) =>
  `${row.summary} ${
    row.waivable === null
      ? "No single exception lets it run, so the cause has to be fixed."
      : `Allow this once would let one launch ${ALLOW_ONCE_TEXT[row.waivable]}.`
  }`;

interface EscalationRow {
  readonly id: string;
  readonly caller_participant_id: string;
  readonly persona_id: string;
  readonly code: string;
  readonly summary: string;
  readonly waivable: AgentPersonaPickConstraint | null;
  readonly scope_json: string | null;
  readonly exchange_id: string | null;
  readonly project_id: string | null;
  readonly host_environment_id: string | null;
  readonly status: "open" | "granted" | "used";
}

const viewOf = (row: EscalationRow): AgentPersonaEscalationView => ({
  escalationId: row.id,
  personaId: row.persona_id,
  waivable: row.waivable,
  status: row.status,
  summary: recordText(row),
});

export class AgentPersonaEscalations extends Context.Service<
  AgentPersonaEscalations,
  {
    readonly approvedRunPicks: (
      owner: ThreadId,
    ) => Effect.Effect<ReadonlySet<string>, SqlError | Schema.SchemaError>;
    /** Record a refused launch; returns its id, which a caller on another machine chose itself. */
    readonly record: (input: {
      readonly callerParticipantId: string;
      readonly personaId: string;
      readonly code: AgentPersonaBlockCode;
      readonly summary: string;
      readonly waivable: AgentPersonaPickConstraint | null;
      /** Required with a waivable limit: what a grant may let run. */
      readonly scope: AgentPersonaWaiverScope | null;
      readonly elsewhere?: { readonly escalationId: string; readonly projectId: ProjectId };
    }) => Effect.Effect<string, SqlError | Schema.SchemaError>;
    /** Note a block another machine recorded under this id, its refusal naming it, to ask about here. */
    readonly noteElsewhere: (input: {
      readonly escalationId: string;
      readonly callerParticipantId: string;
      readonly personaId: string;
      readonly hostEnvironmentId: EnvironmentId;
      readonly refusal: string;
    }) => Effect.Effect<void, SqlError>;
    /** The block on another machine each of these asks carries, keyed by exchange id. */
    readonly elsewhereForExchanges: (
      exchangeIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, AgentPersonaEscalationElsewhere>, SqlError>;
    /** A block recorded here for another machine's caller, and the project its launch was for. */
    readonly readForElsewhere: (
      escalationId: string,
    ) => Effect.Effect<
      { readonly view: AgentPersonaEscalationView; readonly projectId: ProjectId },
      AgentPersonaEscalationError | SqlError
    >;
    /**
     * Whether this asker may ask about this escalation: the caller it was recorded for, or that
     * caller's Captain, and only while it is open.
     */
    readonly authorizeAsk: (input: {
      readonly escalationId: string;
      readonly askerParticipantId: string;
    }) => Effect.Effect<void, AgentPersonaEscalationError | SqlError>;
    /** The ask the escalation is linked to, if any. */
    readonly linkedAsk: (
      escalationId: string,
    ) => Effect.Effect<string | null, AgentPersonaEscalationError | SqlError>;
    /** Link the ask that carries the escalation, so the person's Inbox can offer the grant. */
    readonly linkAsk: (input: {
      readonly escalationId: string;
      readonly exchangeId: string;
    }) => Effect.Effect<void, SqlError>;
    /** The escalation each of these asks carries, keyed by exchange id. */
    readonly forExchanges: (
      exchangeIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, AgentPersonaEscalationView>, SqlError>;
    /** The ask's waivable escalation, open and ready for "Allow this once". */
    /** Granted already is fine: a retried grant replays its answer and grants nothing new. */
    readonly grantable: (exchangeId: string) => Effect.Effect<
      {
        readonly escalationId: string;
        readonly personaId: string;
        readonly callerParticipantId: string;
        /** The limit a grant here lifts, or the machine that holds the block and decides it. */
        readonly lifts:
          | { readonly constraint: AgentPersonaPickConstraint }
          | { readonly machine: string };
      },
      AgentPersonaEscalationError | SqlError
    >;
    readonly markGranted: (input: {
      readonly escalationId: string;
      readonly grantedBy: string;
    }) => Effect.Effect<void, AgentPersonaEscalationError | SqlError>;
    /** The limit a retry may waive: the grant must be unused and for this caller, persona and project. */
    readonly grantedWaiver: (input: {
      readonly escalationId: string;
      readonly callerParticipantId: string | undefined;
      readonly personaId: string;
      readonly projectId: ProjectId;
    }) => Effect.Effect<
      { readonly constraint: AgentPersonaPickConstraint; readonly scope: AgentPersonaWaiverScope },
      AgentPersonaEscalationError | SqlError
    >;
    /** "Allow this once" on a block recorded here for another machine's caller. */
    readonly grantForElsewhere: (input: {
      readonly escalationId: string;
      readonly grantedBy: string;
    }) => Effect.Effect<AgentPersonaEscalationView, AgentPersonaEscalationError | SqlError>;
    /** Spend a grant on the launch it allowed; a second launch is refused. */
    readonly use: (
      escalationId: string,
    ) => Effect.Effect<void, AgentPersonaEscalationError | SqlError>;
  }
>()("t3/j5/agents/agentPersonaEscalation/AgentPersonaEscalations") {}

/** Chosen by the machine that launches, so it knows the block another machine records. */
export const newEscalationId = () => `escalation-${NodeCrypto.randomUUID()}`;

const refuse = (message: string) => new AgentPersonaEscalationError({ message });

export const layer = Layer.effect(
  AgentPersonaEscalations,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const crews = yield* AgentCrewInstanceService;
    const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

    const exchangeIsOpen = (exchangeId: string) =>
      sql`
        SELECT 1 FROM j5_a2a_exchange WHERE exchange_id = ${exchangeId} AND status = 'open' LIMIT 1
      `.pipe(Effect.map((rows) => rows.length > 0));

    const read = Effect.fn("j5.agents.escalations.read")(function* (escalationId: string) {
      const rows = yield* sql<EscalationRow>`
        SELECT * FROM j5_persona_escalation WHERE id = ${escalationId}
      `;
      const row = rows[0];
      if (row === undefined)
        return yield* refuse(`There is no escalation ${escalationId} on this server.`);
      return row;
    });

    const record: AgentPersonaEscalations["Service"]["record"] = Effect.fn(
      "j5.agents.escalations.record",
    )(function* (input) {
      const id = input.elsewhere?.escalationId ?? newEscalationId();
      yield* sql`
        INSERT INTO j5_persona_escalation (
          id, caller_participant_id, persona_id, code, summary, waivable, scope_json, project_id,
          status, created_at
        ) VALUES (
          ${id}, ${input.callerParticipantId}, ${input.personaId}, ${input.code},
          ${input.summary}, ${input.waivable},
          ${input.scope === null ? null : yield* encodeScope(input.scope)},
          ${input.elsewhere?.projectId ?? null}, 'open', ${yield* now}
        )
      `;
      return id;
    });

    const authorizeAsk: AgentPersonaEscalations["Service"]["authorizeAsk"] = Effect.fn(
      "j5.agents.escalations.authorizeAsk",
    )(function* (input) {
      const row = yield* read(input.escalationId);
      if (row.caller_participant_id !== input.askerParticipantId) {
        const membership = yield* crews.findMembership(
          ParticipantId.make(row.caller_participant_id),
        );
        const crew = membership === null ? null : yield* crews.read(membership.crewInstanceId);
        if (crew?.captainParticipantId !== input.askerParticipantId)
          return yield* refuse(
            `Escalation ${input.escalationId} is another agent's. Ask about your own escalations, or, as a Captain, your Crew members'.`,
          );
      }
      if (row.status !== "open")
        return yield* refuse(
          `Escalation ${input.escalationId} is already ${row.status === "granted" ? "allowed once: retry the launch with allow_once" : "used"}.`,
        );
      // J5's record stays on the ask that opened the Inbox item while that ask is open.
      if (row.exchange_id !== null && (yield* exchangeIsOpen(row.exchange_id)))
        return yield* refuse(
          `Escalation ${input.escalationId} is already on open ask ${row.exchange_id}. Follow up there with regarding=${row.exchange_id} and without escalation_id, or clear it with j5_clear_own_ask, then ask again.`,
        );
    });

    const linkedAsk: AgentPersonaEscalations["Service"]["linkedAsk"] = (escalationId) =>
      read(escalationId).pipe(Effect.map((row) => row.exchange_id));

    const linkAsk: AgentPersonaEscalations["Service"]["linkAsk"] = (input) =>
      sql`
        UPDATE j5_persona_escalation SET exchange_id = ${input.exchangeId}
        WHERE id = ${input.escalationId}
      `.pipe(Effect.asVoid);

    const forExchanges: AgentPersonaEscalations["Service"]["forExchanges"] = Effect.fn(
      "j5.agents.escalations.forExchanges",
    )(function* (exchangeIds) {
      if (exchangeIds.length === 0) return new Map();
      const rows = yield* sql<EscalationRow>`
        SELECT * FROM j5_persona_escalation WHERE ${sql.in("exchange_id", exchangeIds)}
          AND host_environment_id IS NULL
      `;
      return new Map(rows.map((row) => [row.exchange_id!, viewOf(row)]));
    });

    const noteElsewhere: AgentPersonaEscalations["Service"]["noteElsewhere"] = Effect.fn(
      "j5.agents.escalations.noteElsewhere",
    )(function* (input) {
      // A refusal that recorded nothing there leaves nothing to allow.
      if (!input.refusal.includes(input.escalationId)) return;
      // The other machine holds the block itself, so its reason and limit are read there.
      yield* sql`
        INSERT INTO j5_persona_escalation (
          id, caller_participant_id, persona_id, code, summary, host_environment_id, status,
          created_at
        ) VALUES (
          ${input.escalationId}, ${input.callerParticipantId}, ${input.personaId}, 'elsewhere', '',
          ${input.hostEnvironmentId}, 'open', ${yield* now}
        )
        ON CONFLICT (id) DO NOTHING
      `;
    });

    const elsewhereForExchanges: AgentPersonaEscalations["Service"]["elsewhereForExchanges"] =
      Effect.fn("j5.agents.escalations.elsewhereForExchanges")(function* (exchangeIds) {
        if (exchangeIds.length === 0) return new Map();
        const rows = yield* sql<EscalationRow & { readonly label: string | null }>`
          SELECT escalation.*, peer.label FROM j5_persona_escalation escalation
          LEFT JOIN j5_a2a_peer peer ON peer.environment_id = escalation.host_environment_id
          WHERE ${sql.in("escalation.exchange_id", exchangeIds)}
            AND escalation.host_environment_id IS NOT NULL
        `;
        return new Map(
          rows.map((row) => [
            row.exchange_id!,
            {
              escalationId: row.id,
              personaId: row.persona_id,
              environmentId: EnvironmentId.make(row.host_environment_id!),
              environmentLabel: row.label ?? row.host_environment_id!,
              status: row.status,
            },
          ]),
        );
      });

    const readForElsewhere: AgentPersonaEscalations["Service"]["readForElsewhere"] = Effect.fn(
      "j5.agents.escalations.readForElsewhere",
    )(function* (escalationId) {
      const row = yield* read(escalationId);
      if (row.project_id === null)
        return yield* refuse(`Escalation ${escalationId} was not asked from another machine.`);
      return { view: viewOf(row), projectId: ProjectId.make(row.project_id) };
    });

    /** The one limit a grant of this block lifts; refused when there is none, or it was used. */
    const grantableLimit = Effect.fn("j5.agents.escalations.grantableLimit")(function* (
      row: EscalationRow,
    ) {
      if (row.waivable === null)
        return yield* refuse(
          `No single exception lets ${row.persona_id} run, so it can't be allowed once.`,
        );
      if (row.status === "used")
        return yield* refuse(`${row.persona_id} was already allowed once for this request.`);
      return row.waivable;
    });

    const grantable: AgentPersonaEscalations["Service"]["grantable"] = Effect.fn(
      "j5.agents.escalations.grantable",
    )(function* (exchangeId) {
      const rows = yield* sql<EscalationRow & { readonly label: string | null }>`
        SELECT escalation.*, peer.label FROM j5_persona_escalation escalation
        LEFT JOIN j5_a2a_peer peer ON peer.environment_id = escalation.host_environment_id
        WHERE escalation.exchange_id = ${exchangeId}
      `;
      const row = rows[0];
      if (row === undefined) return yield* refuse("This ask doesn't escalate a blocked persona.");
      return {
        escalationId: row.id,
        personaId: row.persona_id,
        callerParticipantId: row.caller_participant_id,
        lifts:
          row.host_environment_id === null
            ? { constraint: yield* grantableLimit(row) }
            : { machine: row.label ?? row.host_environment_id },
      };
    });

    const markGranted: AgentPersonaEscalations["Service"]["markGranted"] = Effect.fn(
      "j5.agents.escalations.markGranted",
    )(function* (input) {
      const updated = yield* sql<{ readonly id: string }>`
        UPDATE j5_persona_escalation
        SET status = 'granted', granted_by = ${input.grantedBy}, granted_at = ${yield* now}
        WHERE id = ${input.escalationId} AND status = 'open'
        RETURNING id
      `;
      if (updated.length > 0) return;
      // A replayed grant finds it granted already, which is the outcome it asked for.
      if ((yield* read(input.escalationId)).status !== "granted")
        return yield* refuse(`Escalation ${input.escalationId} was already allowed once.`);
    });

    const grantForElsewhere: AgentPersonaEscalations["Service"]["grantForElsewhere"] = Effect.fn(
      "j5.agents.escalations.grantForElsewhere",
    )(function* (input) {
      yield* readForElsewhere(input.escalationId);
      yield* grantableLimit(yield* read(input.escalationId));
      yield* markGranted(input);
      return viewOf(yield* read(input.escalationId));
    });

    const grantedWaiver: AgentPersonaEscalations["Service"]["grantedWaiver"] = Effect.fn(
      "j5.agents.escalations.grantedWaiver",
    )(function* (input) {
      const row = yield* read(input.escalationId);
      if (row.caller_participant_id !== input.callerParticipantId)
        return yield* refuse(
          `allow_once ${input.escalationId} was granted to another caller; only the agent whose launch was refused can retry with it.`,
        );
      if (row.persona_id !== input.personaId)
        return yield* refuse(
          `allow_once ${input.escalationId} is for persona ${row.persona_id}, not ${input.personaId}.`,
        );
      // A block for another machine's agent was granted by someone checked against its project.
      if (row.project_id !== null && row.project_id !== input.projectId)
        return yield* refuse(
          `allow_once ${input.escalationId} is for project ${row.project_id}, not ${input.projectId}.`,
        );
      if (row.status === "used")
        return yield* refuse(
          `allow_once ${input.escalationId} was already used; each allowance covers one launch.`,
        );
      if (row.status !== "granted" || row.waivable === null || row.scope_json === null)
        return yield* refuse(
          `allow_once ${input.escalationId} has not been allowed: only "Allow this once" on the ask grants it, never a text reply.`,
        );
      const scope = yield* decodeScope(row.scope_json).pipe(
        Effect.mapError(() =>
          refuse(`allow_once ${input.escalationId} can't be read; ask the person again.`),
        ),
      );
      return { constraint: row.waivable, scope };
    });

    const use: AgentPersonaEscalations["Service"]["use"] = Effect.fn("j5.agents.escalations.use")(
      function* (escalationId) {
        const updated = yield* sql<{ readonly id: string }>`
          UPDATE j5_persona_escalation SET status = 'used', used_at = ${yield* now}
          WHERE id = ${escalationId} AND status = 'granted'
          RETURNING id
        `;
        if (updated.length === 0)
          return yield* refuse(
            `allow_once ${escalationId} was already used; each allowance covers one launch.`,
          );
      },
    );

    return AgentPersonaEscalations.of({
      approvedRunPicks: Effect.fn("AgentPersonaEscalations.approvedRunPicks")((owner) =>
        approvedPlaybookPersonaPicks(owner).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      ),
      record,
      authorizeAsk,
      linkedAsk,
      linkAsk,
      forExchanges,
      noteElsewhere,
      elsewhereForExchanges,
      readForElsewhere,
      grantable,
      markGranted,
      grantedWaiver,
      grantForElsewhere,
      use,
    });
  }),
);

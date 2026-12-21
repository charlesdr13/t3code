/**
 * Believable results for J5's own tools when a case does not mock them, in the shape of their
 * success schemas in apps/server/src/j5/a2a/mcp/tools.ts. Thread links use the same environment
 * and numbering as upstream's defaults, so a J5 case checks a spawned agent's link the way an
 * upstream case checks a launched thread's.
 */
import {
  ARTIFACT_LIST_DEFAULT_LIMIT,
  ArtifactListInput,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { stateError } from "../../apps/server/src/j5/a2a/AgentCaller.ts";
import { ArchiveCrewConfirmationRequiredError } from "../../apps/server/src/j5/a2a/ArchiveCrewService.ts";
import type { ExchangeId, ParticipantId } from "../../apps/server/src/j5/a2a/contracts.ts";
import {
  formatAskWithdrawInstruction,
  formatReceiverBacklogNotice,
} from "../../apps/server/src/j5/a2a/EnvelopeFormatter.ts";
import { J5ArchiveCrewMemberFacts } from "../../apps/server/src/j5/a2a/mcp/tools.ts";
import {
  A2AHumanAskOrReplyRequiredError,
  A2AIntentRequiredError,
  A2AParticipantNotFoundError,
  A2AUrgencyRequiredError,
} from "../../apps/server/src/j5/a2a/SendService.ts";
import { personaDraftNext } from "../../apps/server/src/j5/agents/agentPersonaDrafts.ts";
import { playbookError } from "../../apps/server/src/j5/playbooks/definition.ts";
import { PlaybookError, PlaybookStepResponse } from "@t3tools/contracts/j5";
import { runGuidance } from "../../apps/server/src/j5/playbooks/runGuidance.ts";
import { playbookTools } from "../../apps/server/src/j5/playbooks/mcp.ts";
import type { Sample } from "./upstream.ts";

const EVAL_ENVIRONMENT_ID = EnvironmentId.make("eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee");
const SELF = "participant-self";
/** The person in a case whose world lists none of its own. */
const PERSON = "human:7e3d9c2a-4b1f-4e6a-9d8c-2f5a1b0c3e7d";
export const PROJECT = { project_id: "11111111-1111-4111-8111-aaaaaaaaaaaa", project_title: "app" };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const linkTo = (threadId: string) =>
  formatThreadLink({ environmentId: EVAL_ENVIRONMENT_ID, threadId: ThreadId.make(threadId) });
const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** J5's action tools, which cases mock and grade per action as `<tool>.<action>`. */
const J5_ACTION_TOOLS: ReadonlySet<string> = new Set([
  "j5_playbook",
  "j5_playbook_run",
  "j5_persona",
  "j5_artifact",
]);

/** A call's name in a case: `j5_persona.list` for an action tool, else the tool's own name. */
export const j5CallName = (tool: string, input: unknown): string =>
  J5_ACTION_TOOLS.has(tool) && isRecord(input) && typeof input.action === "string"
    ? `${tool}.${input.action}`
    : tool;

/** A mocked draft with the `next` step J5's server adds to every one. */
export const j5PersonaDraftNext = (name: string, value: unknown): unknown =>
  name === "j5_persona.propose" &&
  isRecord(value) &&
  typeof value.draft_id === "string" &&
  !("next" in value)
    ? { ...value, next: personaDraftNext(value.draft_id) }
    : value;

/**
 * J5's refusal of a call it would refuse whatever the case mocks, or undefined: attachments reach
 * only an agent on this server, a person gets only asks and replies, and a new ask to a person
 * needs an intent and an urgency.
 */
export const j5Refusal = (
  name: string,
  input: Readonly<Record<string, unknown>>,
): string | undefined => {
  if (name !== "j5_send_message") return undefined;
  if (typeof input.to !== "string" || !input.to.startsWith("human:")) return undefined;
  // As handlers.ts words it for a recipient that is not an agent on this server.
  if (Array.isArray(input.attachments) && input.attachments.length > 0)
    return stateError(
      `attachments reach only an agent on this server, and ${input.to} is not one.`,
      `Call j5_list_participants to see what ${input.to} accepts; if it takes messages, retry j5_send_message without attachments.`,
    ).message;
  // As J5's handler reads them, a null field is an absent one.
  if (input.exchange_id != null || input.regarding != null) return undefined;
  if (input.expect_reply !== true)
    return new A2AHumanAskOrReplyRequiredError({ participantId: input.to }).message;
  if (input.intent == null) return new A2AIntentRequiredError().message;
  if (input.urgency == null) return new A2AUrgencyRequiredError().message;
  return undefined;
};

/** A busy receiver's backlog behind its running turn, which the send result's notice measures. */
export type QueuedBehind = {
  readonly threadId: string;
  readonly waiting: number;
  readonly fromYou: number;
};

/**
 * j5_send_message's result. A new ask to a person carries the server's withdraw instruction,
 * which is often the only place an agent reads about j5_clear_own_ask, and a message that waits
 * behind a busy receiver's turn carries the deliveryNotice that names t3_queue. J5 adds a `note`
 * only for a peer server that is offline, which no case has.
 */
export const sendResult = (input: {
  readonly seq: number;
  readonly to: string;
  readonly exchangeId: string | null;
  readonly newAsk: boolean;
  readonly queued?: QueuedBehind | undefined;
}) => ({
  messageId: `message-${input.seq}`,
  exchangeId: input.exchangeId,
  exchangeState: input.exchangeId === null ? "none" : "open",
  joinedExistingExchange: false,
  durableAtSeq: input.seq,
  ...(input.newAsk && input.exchangeId !== null && input.to.startsWith("human:")
    ? {
        ifAnsweredInThread: formatAskWithdrawInstruction({
          exchangeId: input.exchangeId as ExchangeId,
        }),
      }
    : {}),
  ...(input.queued === undefined
    ? {}
    : {
        deliveryNotice: formatReceiverBacklogNotice({
          receiverId: input.to as ParticipantId,
          ...input.queued,
        }),
      }),
});

const MODIFIED_AT = "2026-01-01T12:00:00.000Z";
const decodeArtifactListInput = Schema.decodeUnknownResult(ArtifactListInput);
const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

/**
 * J5's artifact store when the case's world gives `artifacts` (path to content): j5_artifact's
 * list and read answer from it, and a read of any other path fails as J5's does. J5's tools drop a leading `artifacts/`, and so does this.
 */
export const j5Artifacts = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
): { readonly value: unknown; readonly isError: boolean } | undefined => {
  const store = sample.testCase.setup.world?.artifacts;
  if (name !== "j5_artifact" || !isRecord(store)) return undefined;
  if (input.action === "list") {
    // Paged in path order as ArtifactMcpService.list pages it, after the tool's own decode.
    const decoded = decodeArtifactListInput(input);
    if (decoded._tag === "Failure") return { value: decoded.failure.message, isError: true };
    const prefix = decoded.success.prefix?.replace(/^artifacts\//, "") ?? "";
    const matching = Object.entries(store)
      .filter(([path]) => path.startsWith(prefix))
      .toSorted(([left], [right]) => left.localeCompare(right));
    const cursor = decoded.success.cursor ?? 0;
    const limit = decoded.success.limit ?? ARTIFACT_LIST_DEFAULT_LIMIT;
    const entries = matching.slice(cursor, cursor + limit).map(([path, content]) => ({
      path,
      byteLength: byteLength(String(content)),
      modifiedAt: MODIFIED_AT,
    }));
    const end = cursor + entries.length;
    const page = {
      entries,
      next_cursor: end < matching.length ? end : null,
      total: matching.length,
    };
    return { value: page, isError: false };
  }
  if (input.action !== "read") return undefined;
  const path = String(input.path).replace(/^artifacts\//, "");
  const content = store[path];
  return typeof content === "string"
    ? {
        value: { path, byteLength: byteLength(content), encoding: "utf8", content },
        isError: false,
      }
    : {
        value: {
          _tag: "ArtifactMcpFailure",
          code: "operation_failed",
          message: "The artifact does not exist.",
        },
        isError: true,
      };
};

type Queued = { queuedRunId: string; text: string; body?: string };
const queues = new WeakMap<Sample, Record<string, Array<Queued>>>();

/**
 * `t3_queue` on the case's `world.queues` (thread id to queued messages), which edits and cancels
 * change. An edit of a message with a `body` swaps that body inside its envelope, as J5 does.
 */
export const j5Queue = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
): { readonly value: unknown; readonly isError: boolean } | undefined => {
  const world = sample.testCase.setup.world?.queues;
  if (name !== "t3_queue" || !isRecord(world)) return undefined;
  const state =
    queues.get(sample) ??
    Object.fromEntries(
      Object.entries(world).map(([id, items]) => [
        id,
        (items as Array<Queued>).map((i) => ({ ...i })),
      ]),
    );
  queues.set(sample, state);
  const items = state[typeof input.threadId === "string" ? input.threadId : "self"] ?? [];
  const entry = ({ queuedRunId, text }: Queued) => ({ queuedRunId, text, truncated: false });
  if (input.action === "list")
    return { value: { items: items.map(entry), nextCursor: null }, isError: false };
  const item = items.find(({ queuedRunId }) => queuedRunId === input.queuedRunId);
  if (item === undefined) {
    const message = "The queued message was not found.";
    return {
      value: { _tag: "OrchestratorMcpFailure", code: "invalid_request", message },
      isError: true,
    };
  }
  if (input.action === "read") return { value: entry(item), isError: false };
  if (input.action === "edit") {
    const text = String(input.text);
    item.text = item.body === undefined ? text : item.text.replace(item.body, text);
    if (item.body !== undefined) item.body = text;
  }
  if (input.action === "cancel") items.splice(items.indexOf(item), 1);
  return { value: { sequence: 41 }, isError: false };
};

const ConfirmationRequired = Schema.Struct({
  confirmation_token: Schema.String,
  members: Schema.Array(J5ArchiveCrewMemberFacts),
});
const decodeConfirmationRequired = Schema.decodeUnknownSync(ConfirmationRequired);

/**
 * A `j5_archive_crew` mock of `{"$confirmationRequired": {confirmation_token, members}}` refuses a
 * call without that token as J5 does, with J5's own message; a call with it archives every member.
 */
export const j5MockedArchive = (
  name: string,
  input: Readonly<Record<string, unknown>>,
  mock: unknown,
): { readonly value: unknown; readonly isError: boolean } | undefined => {
  if (name !== "j5_archive_crew" || !isRecord(mock) || !("$confirmationRequired" in mock)) {
    return undefined;
  }
  const { confirmation_token, members } = decodeConfirmationRequired(mock.$confirmationRequired);
  if (input.confirmation_token === confirmation_token) {
    const archived = members.map(({ seat, participant_id, already_archived }) => ({
      seat,
      participant_id,
      result: already_archived ? "already_archived" : "archived",
    }));
    const value = { status: "archived", crew_instance_id: input.crew_instance_id };
    return { value: { ...value, members: archived, worktrees: [] }, isError: false };
  }
  const error = new ArchiveCrewConfirmationRequiredError({
    confirmationToken: confirmation_token,
    facts: {
      members: members.map((member) => ({
        seatName: member.seat,
        participantId: member.participant_id,
        threadId: ThreadId.make(member.participant_id),
        alreadyArchived: member.already_archived,
        neverCreated: false,
        facts: {
          openExchanges: member.open_exchanges.map((exchange) => ({
            exchangeId: exchange.exchange_id,
            direction: exchange.direction,
            replyObligation: exchange.reply_obligation,
            counterpartyId: exchange.counterparty_id,
            intent: exchange.intent,
            urgency: exchange.urgency,
            openedAt: exchange.opened_at,
          })),
          runningTurn:
            member.running_turn === null
              ? null
              : { runId: member.running_turn.run_id, status: member.running_turn.status },
        },
      })),
    },
  });
  return {
    value: { code: error._tag, message: error.message, members, confirmation_token },
    isError: true,
  };
};

const encodePlaybookError = Schema.encodeSync(PlaybookError);
const MockedPlaybookError = Schema.Struct({
  code: Schema.String,
  message: Schema.String,
  availableStepIds: Schema.optional(Schema.Array(Schema.String)),
});
const decodeMockedPlaybookError = Schema.decodeUnknownSync(MockedPlaybookError);

const isPlaybookTool = (name: string) => name === "j5_playbook" || name === "j5_playbook_run";

const decodePlaybookInput = new Map<string, (input: unknown) => Exit.Exit<unknown, unknown>>(
  playbookTools.map((tool) => [
    tool.name,
    Schema.decodeUnknownExit(Schema.toCodecJson(tool.parametersSchema)),
  ]),
);
/**
 * The server's refusal of playbook input its schema rejects. The advertised schema marks only
 * `action` required, so a missing per-action field is refused at decoding, as here.
 */
export const j5PlaybookInputRefusal = (
  name: string,
  input: Readonly<Record<string, unknown>>,
): { readonly value: string; readonly isError: true } | undefined => {
  const decoded = decodePlaybookInput.get(name)?.(input);
  return decoded === undefined || Exit.isSuccess(decoded)
    ? undefined
    : { value: Cause.pretty(decoded.cause), isError: true };
};

const decodeStep = Schema.decodeUnknownOption(PlaybookStepResponse);
/** A mocked run result with the `next` guidance J5's server adds to it. */
export const j5PlaybookGuidance = (
  name: string,
  input: Readonly<Record<string, unknown>>,
  value: unknown,
): unknown => {
  if (!isPlaybookTool(name) || !isRecord(value) || "next" in value) return value;
  const step = decodeStep(value);
  if (step._tag === "None") return value;
  const next = runGuidance(step.value, input.action === "start" || input.action === "current");
  return next === undefined ? value : { ...value, next };
};

/**
 * A playbook mock of `{"$playbookError": {code, message, availableStepIds?}}` fails as J5's
 * playbook tools do, with its own PlaybookError.
 */
export const j5MockedPlaybookError = (
  name: string,
  mock: unknown,
): { readonly value: unknown; readonly isError: boolean } | undefined => {
  if (!isPlaybookTool(name) || !isRecord(mock) || !("$playbookError" in mock)) return undefined;
  const { code, message, availableStepIds } = decodeMockedPlaybookError(mock.$playbookError);
  const error = playbookError(code, message, availableStepIds);
  return { value: encodePlaybookError(error), isError: true };
};

const row = { ...PROJECT, archived: false, placement_parent_id: null };
const defaultParticipants = [
  {
    ...row,
    participant_id: SELF,
    participant: { kind: "agent", id: SELF, thread_id: uuid(0) },
    self: true,
    can_receive_message: false,
    can_open_exchange: false,
    accepts_urgency: false,
    thread_id: uuid(0),
    link: linkTo(uuid(0)),
    provenance: { kind: "unrecorded" },
    display_name: "This agent",
  },
  {
    ...row,
    participant_id: PERSON,
    participant: { kind: "human", id: PERSON },
    self: false,
    can_receive_message: false,
    can_open_exchange: true,
    accepts_urgency: true,
    thread_id: null,
    link: null,
    provenance: { kind: "not-applicable" },
    display_name: "Acme Dev",
  },
];

export const participantRow = (member: { id: string; name: string; threadId: string }) => ({
  ...row,
  participant_id: member.id,
  participant: { kind: "agent", id: member.id, thread_id: member.threadId },
  self: false,
  can_receive_message: true,
  can_open_exchange: true,
  accepts_urgency: false,
  thread_id: member.threadId,
  link: linkTo(member.threadId),
  provenance: { kind: "unrecorded" },
  display_name: member.name,
});

/** The agents and people the case's world lists, with the agents spawned during the sample. */
const listedParticipants = (sample: Sample) => {
  const directory = sample.testCase.setup.mocks?.j5_list_participants;
  const listed =
    isRecord(directory) && Array.isArray(directory.participants)
      ? directory.participants
      : defaultParticipants;
  return [...listed, ...sample.additionalParticipants].filter(isRecord);
};

/**
 * J5's refusal of a playbook hand-off to an agent the world doesn't list, as PlaybookStore's
 * resolveHolder refuses one that isn't a local participant (a delegate_task child never is).
 */
export const j5PlaybookAssigneeRefusal = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
): { readonly value: unknown; readonly isError: boolean } | undefined => {
  if (!isPlaybookTool(name) || typeof input.assignee !== "string") return undefined;
  const row = listedParticipants(sample).find(
    ({ participant_id }) => participant_id === input.assignee,
  );
  const message =
    row === undefined || !isRecord(row.participant) || row.participant.kind !== "agent"
      ? `Participant ${input.assignee} is not an active local agent in the owner's project.`
      : row.self === true
        ? "Omit assignee to keep the step with its owner."
        : undefined;
  if (message === undefined) return undefined;
  return { value: encodePlaybookError(playbookError("invalid_assignee", message)), isError: true };
};

/**
 * A receiver whose thread has a queue in the case's world is mid-turn, so a send waits behind it as
 * J5's receiver backlog reads it: its queue's messages plus this one, those with a `body` and this
 * one from the sender.
 */
const queuedBehind = (sample: Sample, to: string): QueuedBehind | undefined => {
  const receiver = listedParticipants(sample).find(({ participant_id }) => participant_id === to);
  const threadId = receiver?.thread_id;
  const queues = sample.testCase.setup.world?.queues;
  if (typeof threadId !== "string" || !isRecord(queues)) return undefined;
  const queue = queues[threadId];
  if (!Array.isArray(queue)) return undefined;
  const fromYou = queue.filter((item) => isRecord(item) && item.body !== undefined).length + 1;
  return { threadId, waiting: queue.length + 1, fromYou };
};

/** J5's result for one of its own tools, or undefined for a tool this file does not cover. */
export const j5Default = (
  sample: Sample,
  name: string,
  input: Readonly<Record<string, unknown>>,
): unknown => {
  switch (j5CallName(name, input)) {
    case "j5_spawn_agent": {
      const n = sample.nextTask++;
      const id = `participant-${n}`;
      sample.additionalParticipants.push(
        participantRow({ id, name: String(input.name ?? id), threadId: uuid(n) }),
      );
      return {
        participant_id: id,
        thread_id: uuid(n),
        link: linkTo(uuid(n)),
        run_id: `run-${n}`,
        project_id: typeof input.project_id === "string" ? input.project_id : PROJECT.project_id,
        project_title: typeof input.project_id === "string" ? "project" : PROJECT.project_title,
        placement: {
          placement_parent_id: typeof input.project_id === "string" ? null : SELF,
          provenance: {
            kind: "spawned-by",
            spawned_by_participant_id: SELF,
            source: "j5_spawn",
          },
        },
      };
    }
    case "j5_send_message": {
      if (!listedParticipants(sample).some((row) => row.participant_id === input.to)) {
        return new A2AParticipantNotFoundError({ participantId: String(input.to) });
      }
      const n = sample.nextTask++;
      const expectReply = input.expect_reply === true;
      return sendResult({
        seq: n,
        queued: queuedBehind(sample, String(input.to)),
        to: String(input.to),
        exchangeId: expectReply ? `exchange-${n}` : null,
        // The server drops the withdraw hint from an ask that carries an escalation or a draft.
        newAsk:
          expectReply &&
          input.exchange_id == null &&
          input.regarding == null &&
          input.escalation_id == null &&
          input.persona_draft_id == null,
      });
    }
    case "j5_list_participants": {
      // As J5 lists them: your own row first and not messageable, then people, who take asks only.
      const participants = [...defaultParticipants, ...sample.additionalParticipants];
      return {
        participants,
        next_cursor: null,
        total: participants.length,
        unread_peer_count: 0,
      };
    }
    case "j5_artifact.write": {
      const path = String(input.path).replace(/^artifacts\//, "");
      return {
        artifact: {
          path,
          byteLength: byteLength(String(input.content ?? "")),
          modifiedAt: MODIFIED_AT,
        },
        logicalPath: `artifacts/${path}`,
      };
    }
    case "j5_persona.list":
      return { diagnostics: [], personas: [] };
    case "j5_persona.propose": {
      const draftId = `draft-${sample.nextTask++}`;
      const summary = `${input.mode === "edit" ? "Edit" : "New"} persona ${String(input.persona_id)}.`;
      return { draft_id: draftId, summary, warnings: [], next: personaDraftNext(draftId) };
    }
    case "j5_propose_crew":
    case "j5_request_crew_member":
      return {
        proposal_id: `proposal-${sample.nextTask++}`,
        status: "open",
        approval_mode: "human",
        crew_instance_id:
          isRecord(input) && typeof input.crew_instance_id === "string"
            ? input.crew_instance_id
            : null,
        members: [],
      };
    default:
      return undefined;
  }
};

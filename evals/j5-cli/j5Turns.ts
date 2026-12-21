/**
 * Turns J5's server builds, rendered from source so a case never copies their text. A case names
 * each one under `j5Turns` and places it with `{{j5:<name>}}` in its prompt, an earlier turn's
 * text, or an earlier tool result given as a string; the case supplies only the facts (brief,
 * roster, message bodies).
 */
import type { ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { AgentCrewInstance } from "../../apps/server/src/j5/a2a/AgentCrewInstanceService.ts";
import type { CrewProposal } from "../../apps/server/src/j5/a2a/AgentCrewProposalService.ts";
import type {
  ExchangeId,
  LedgerProjectId,
  ParticipantId,
} from "../../apps/server/src/j5/a2a/contracts.ts";
import { crewLaunchReportText } from "../../apps/server/src/j5/a2a/crewGateNotice.ts";
import { deliveryContext } from "../../apps/server/src/j5/a2a/CrewTurnContext.ts";
import {
  formatClosedHumanEnvelope,
  formatClosedPeerEnvelope,
  formatPeerEnvelope,
} from "../../apps/server/src/j5/a2a/EnvelopeFormatter.ts";
import { spawnFirstTurnText } from "../../apps/server/src/j5/a2a/spawnIds.ts";
import { declinedReply } from "../../apps/server/src/j5/agents/agentPersonaEscalation.ts";
import { authorLabel } from "../../apps/server/src/j5/sharing/authorLabel.ts";
import { heldNameKey } from "../../apps/server/src/j5/sharing/heldNames.ts";
import { prefixOf } from "../../apps/server/src/j5/sharing/messageStamps.ts";
import { authorLine } from "../../apps/server/src/j5/sharing/SharedConversation.ts";
import { firstNote } from "../../apps/server/src/j5/sharing/sharedConversationNotes.ts";
import type { McpToolUseCase } from "../mcp-tool-use/run.ts";
import { PROJECT, participantRow, sendResult } from "./j5Results.ts";

const PeerMessage = Schema.Struct({
  from: Schema.String,
  message: Schema.String,
  exchangeId: Schema.optional(Schema.String),
});
const Member = Schema.Struct({
  seat: Schema.String,
  participantId: Schema.String,
  threadId: Schema.String,
  /** A saved persona id; a custom seat has none. */
  persona: Schema.optional(Schema.String),
  responsibility: Schema.String,
});
const Crew = Schema.Struct({
  name: Schema.String,
  instanceId: Schema.String,
  captainParticipantId: Schema.String,
  captainThreadId: Schema.String,
  brief: Schema.String,
  roster: Schema.Array(Member),
});

/** A seat's first turn: the Crew context CrewTurnContext puts ahead of the Captain's first message. */
const CrewFirstTurn = Schema.Struct({
  crewFirstTurn: Schema.Struct({ crew: Crew, seat: Schema.String, assignment: PeerMessage }),
});
/** A message from another agent, as the delivery worker wraps it. */
const PeerTurn = Schema.Struct({ peerMessage: PeerMessage });
/** Another agent's reply to this agent's ask, which closed the exchange. */
const PeerReplyTurn = Schema.Struct({
  peerReply: Schema.Struct({ from: Schema.String, message: Schema.String }),
});
/** j5_send_message's result for a new ask this agent sent, for an earlier tool result. */
const AskSent = Schema.Struct({
  askSent: Schema.Struct({ to: Schema.String, exchangeId: Schema.String, seq: Schema.Number }),
});
/** j5_send_message's result for a plain message that waits behind a busy receiver's turn. */
const MessageQueued = Schema.Struct({
  messageQueued: Schema.Struct({
    to: Schema.String,
    seq: Schema.Number,
    threadId: Schema.String,
    waiting: Schema.Number,
    fromYou: Schema.Number,
  }),
});
/** The Captain's launch report for an approved roster whose seats wait for their first work. */
const LaunchReport = Schema.Struct({
  crewLaunchReport: Schema.Struct({ crew: Crew, proposalId: Schema.String }),
});

/** A person's "Don't allow" on the agent's ask about a refused persona, as the Inbox answers it. */
const PersonaDeclined = Schema.Struct({
  personaDeclined: Schema.Struct({
    from: Schema.String,
    name: Schema.optional(Schema.String),
    exchangeId: Schema.String,
    intent: Schema.String,
    personaId: Schema.String,
    escalationId: Schema.String,
  }),
});

/**
 * A person's message in a shared conversation as the server stamps it: the note on a thread just
 * shared when `firstNote` is set, then the author's line. A name two writers hold is told with
 * the person id, as the server's record of names held would say.
 */
const SharedMessage = Schema.Struct({
  sharedMessage: Schema.Struct({
    writers: Schema.Array(
      Schema.Struct({
        personId: Schema.String,
        name: Schema.String,
        level: Schema.Literals(["owner", "collaborator"]),
      }),
    ),
    from: Schema.String,
    firstNote: Schema.optional(Schema.Boolean),
    text: Schema.String,
  }),
});

export const J5Turns = Schema.Record(
  Schema.String,
  Schema.Union([
    CrewFirstTurn,
    PeerTurn,
    PeerReplyTurn,
    AskSent,
    MessageQueued,
    LaunchReport,
    PersonaDeclined,
    SharedMessage,
  ]),
);
type J5Turn = (typeof J5Turns.Type)[string];

const envelope = (message: typeof PeerMessage.Type) =>
  formatPeerEnvelope({
    senderId: message.from as ParticipantId,
    originProjectId: PROJECT.project_id as LedgerProjectId,
    originProjectTitle: PROJECT.project_title,
    exchangeId: (message.exchangeId ?? null) as Parameters<
      typeof formatPeerEnvelope
    >[0]["exchangeId"],
    message: message.message,
  });

const sharedMessage = ({
  writers,
  from,
  firstNote: noted,
  text,
}: (typeof SharedMessage.Type)["sharedMessage"]) => {
  const keys = writers.map((writer) => heldNameKey(writer.name));
  const authors = writers.map((writer, index) => ({
    personId: writer.personId as ParticipantId,
    displayName: writer.name,
    level: writer.level,
    nameShared: keys.filter((key) => key === keys[index]).length > 1,
  }));
  const author = authors.find((writer) => writer.personId === from);
  if (author === undefined) throw new Error(`${from} is not among the writers.`);
  const note =
    noted === true
      ? firstNote(
          authors.map((writer) => ({
            personId: writer.personId,
            level: writer.level,
            label: authorLabel(writer),
          })),
          null,
        )
      : null;
  return `${prefixOf(note, authorLine(author))}${text}`;
};

const render = (turn: J5Turn): string => {
  if ("peerMessage" in turn) return envelope(turn.peerMessage);
  if ("peerReply" in turn)
    return formatClosedPeerEnvelope({
      senderId: turn.peerReply.from as ParticipantId,
      originProjectId: PROJECT.project_id as LedgerProjectId,
      originProjectTitle: PROJECT.project_title,
      message: turn.peerReply.message,
    });
  if ("askSent" in turn) return JSON.stringify(sendResult({ ...turn.askSent, newAsk: true }));
  if ("messageQueued" in turn) {
    const { to, seq, ...queued } = turn.messageQueued;
    return JSON.stringify(sendResult({ to, seq, exchangeId: null, newAsk: false, queued }));
  }
  if ("sharedMessage" in turn) return sharedMessage(turn.sharedMessage);
  if ("personaDeclined" in turn) {
    const declined = turn.personaDeclined;
    return formatClosedHumanEnvelope({
      senderId: declined.from as ParticipantId,
      senderLabel: declined.name,
      answeredAsk: { exchangeId: declined.exchangeId as ExchangeId, intent: declined.intent },
      message: declinedReply(declined),
    });
  }
  if ("crewFirstTurn" in turn) {
    const { crew, seat, assignment } = turn.crewFirstTurn;
    const self = crew.roster.find((member) => member.seat === seat);
    if (self === undefined) throw new Error(`Seat ${seat} is not on the roster.`);
    const first = spawnFirstTurnText({
      brief: crew.brief,
      participantId: self.participantId,
      projectId: PROJECT.project_id,
      projectTitle: PROJECT.project_title,
      spawnedByParticipantId: crew.captainParticipantId,
      spawnerThreadId: crew.captainThreadId,
      crew: {
        displayName: crew.name,
        instanceId: crew.instanceId,
        seatName: seat,
        captainParticipantId: crew.captainParticipantId,
        roster: crew.roster.map((member) => ({
          seat: member.seat,
          participantId: member.participantId,
          agentDisplayName: member.persona ?? "custom",
          reason: member.responsibility,
        })),
      },
    });
    return `${deliveryContext(first)}${envelope(assignment)}`;
  }
  const { crew, proposalId } = turn.crewLaunchReport;
  const seats = crew.roster.map((member) => ({
    seat: member.seat,
    agentId: member.persona ?? null,
    reason: member.responsibility,
  }));
  const proposal = {
    id: proposalId,
    kind: "roster",
    approvalMode: "human",
    displayName: crew.name,
    requestedSeats: seats,
    approvedSeats: seats,
  } as unknown as CrewProposal;
  const instance = {
    id: crew.instanceId,
    version: 1,
    members: crew.roster.map((member) => ({
      seatName: member.seat,
      agentId: member.persona ?? null,
      participantId: member.participantId as ParticipantId,
      threadId: member.threadId as ThreadId,
      addedVersion: 1,
      reason: member.responsibility,
      notStarted: true,
    })),
  } as unknown as AgentCrewInstance;
  return crewLaunchReportText({
    proposal,
    instance,
    verdicts: new Map(crew.roster.map((member) => [member.seat, { kind: "waiting" } as const])),
    windowMs: 0,
  });
};

const decodeTurns = Schema.decodeUnknownSync(J5Turns);

const resolved = (testCase: McpToolUseCase) => {
  if (JSON.stringify(testCase).includes("{{j5:"))
    throw new Error(`${testCase.id}: a {{j5:...}} placeholder is left unfilled.`);
  return testCase;
};

/** The case with each `{{j5:<name>}}` in its prompt, earlier turns, world and mocks replaced by that turn. */
export const withJ5Turns = (testCase: McpToolUseCase, raw: unknown) => {
  const spec = (raw as { readonly j5Turns?: unknown }).j5Turns;
  if (spec === undefined) return resolved(testCase);
  const turns = decodeTurns(spec);
  const fill = (text: string) =>
    text.replace(/\{\{j5:([\w-]+)\}\}/g, (_, name: string) => {
      const turn = turns[name];
      if (turn === undefined) throw new Error(`${testCase.id}: no j5Turns entry named ${name}.`);
      return render(turn);
    });
  const fillAll = (value: unknown): unknown =>
    typeof value === "string"
      ? fill(value)
      : Array.isArray(value)
        ? value.map(fillAll)
        : typeof value === "object" && value !== null
          ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fillAll(item)]))
          : value;
  return {
    ...resolved({
      ...testCase,
      prompt: fill(testCase.prompt),
      setup: {
        ...testCase.setup,
        ...(testCase.setup.mocks === undefined
          ? {}
          : { mocks: fillAll(testCase.setup.mocks) as typeof testCase.setup.mocks }),
        ...(testCase.setup.world === undefined
          ? {}
          : { world: fillAll(testCase.setup.world) as typeof testCase.setup.world }),
        ...(testCase.setup.priorTurns === undefined
          ? {}
          : {
              priorTurns: testCase.setup.priorTurns.map((turn) => ({
                ...turn,
                ...(turn.text === undefined ? {} : { text: fill(turn.text) }),
                ...(turn.toolCalls === undefined
                  ? {}
                  : {
                      toolCalls: turn.toolCalls.map((call) =>
                        typeof call.result === "string"
                          ? { ...call, result: fill(call.result) }
                          : call,
                      ),
                    }),
              })),
            }),
      },
    }),
    crewParticipants: Object.values(turns)
      .flatMap((turn) => ("crewLaunchReport" in turn ? turn.crewLaunchReport.crew.roster : []))
      .map((member) =>
        participantRow({ id: member.participantId, name: member.seat, threadId: member.threadId }),
      ),
  };
};

import {
  AgentPersonaBlockCode,
  AgentPersonaPickConstraint,
  isAgentPersonaReasoningOptionId,
  type AgentPersonaAuthorityPolicy,
  type ProviderDriverKind,
  type ProviderOptionSelection,
  type OrchestrationV2AgentPersonaCommandAssignment,
  type OrchestrationV2AppThread,
  type ProjectId,
  type ProviderInstanceId,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { mentionedPersonaIds } from "@t3tools/shared/j5/agentMention";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { exceededDispatchModeLimit } from "../../orchestration-v2/DispatchModeLimit.ts";
import {
  latestActiveRun,
  ThreadManagementService,
} from "../../orchestration-v2/ThreadManagementService.ts";
import { ProviderRegistry } from "../../provider/ProviderRegistry.ts";
import {
  AgentPersonaEscalations,
  AgentPersonaWaiverScope,
  personaBlockText,
} from "./agentPersonaEscalation.ts";
import {
  driverLabel,
  findAgentPersonaDefinition,
  prepareAgentPersonaLaunch,
} from "./agentPersonaLaunch.ts";
import {
  definitionDigest,
  makeAgentPersonaLibrary,
  type createAgentPersonaLibrary,
} from "./agentPersonaLibrary.ts";
import { translateAgentPersonaProviderPolicy } from "./agentPersonaProviderPolicy.ts";
import { resolveAgentPersonaRuntime } from "./agentPersonaRuntime.ts";
import {
  agentPersonaLimitFailures,
  type AgentPersonaEntryEligibility,
  type AgentPersonaPickLimits,
} from "./agentPersonaRouting.ts";
import { prepareAgentPersonaPeerSpawn } from "./agentPersonaSpawn.ts";
import {
  agentPersonaPolicy,
  AgentPersonaDefinition,
  type AgentPersonaId,
} from "./agentPersonas.ts";
import { CrewMemberModels } from "./crewMemberModels.ts";
import {
  resolveReviewAuthors,
  reviewIndependenceOf,
  type ReviewAuthorsRequest,
} from "./agentPersonaReviewIndependence.ts";

type Library = ReturnType<typeof createAgentPersonaLibrary>;

/** What an agent runs with: its runtime mode, and the persona sandbox that bounds it, if any. */
export interface AgentAccess {
  readonly runtimeMode: RuntimeMode;
  readonly sandbox?: "readOnly" | "workspaceWrite" | undefined;
}

/**
 * Who launches the pick: an agent's thread, an outside agent at its approved sign-in level, or
 * access already resolved for a caller that picks several times (a Crew's Captain).
 */
export type AgentPersonaPickCaller =
  | { readonly thread: Pick<OrchestrationV2AppThread, "agentPersonaAssignment" | "runtimeMode"> }
  | { readonly approvedLevel: RuntimeMode }
  | { readonly access: AgentAccess };

export type AgentPersonaPickSourceKind = "person" | "agent";

export class AgentPersonaPickError extends Schema.TaggedError<AgentPersonaPickError>()(
  "AgentPersonaPickError",
  {
    message: Schema.String,
    /** The one limit "Allow this once" could waive to let the pick run; null for any other failure. */
    constraint: Schema.NullOr(AgentPersonaPickConstraint),
    /** Why the persona was refused; absent when the failure is not the persona's, such as bad input. */
    code: Schema.optional(AgentPersonaBlockCode),
    /** The escalation recorded for the refusal; absent for an outside agent, which can't ask. */
    escalationId: Schema.optional(Schema.String),
    /** With `constraint`: the launch a grant of it would allow. */
    scope: Schema.optional(AgentPersonaWaiverScope),
  },
) {}

// Upstream's dispatch limit owns the ordering of runtime modes; compare at equal interaction modes.
const broaderThan = (child: RuntimeMode, limit: RuntimeMode) =>
  exceededDispatchModeLimit(
    { runtimeMode: limit, interactionMode: "default" },
    { runtimeMode: child, interactionMode: "default" },
  ) !== undefined;

export const RUNTIME_MODE_LABEL: Record<RuntimeMode, string> = {
  "approval-required": "Supervised",
  "auto-accept-edits": "Auto-accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

// A persona's sandbox reads as the roster card and j5_persona list name it; a plain mode by name.
const accessLabel = (access: AgentAccess) =>
  access.sandbox === "readOnly"
    ? "Read only"
    : access.sandbox === "workspaceWrite"
      ? "Repository write"
      : RUNTIME_MODE_LABEL[access.runtimeMode];

/** A persona's sandboxed policy or a plain runtime mode, as access. */
export const agentAccessOf = (policy: {
  readonly runtimeMode: RuntimeMode;
  readonly sandboxPolicy?: { readonly type: "readOnly" | "workspaceWrite" };
}): AgentAccess => ({ runtimeMode: policy.runtimeMode, sandbox: policy.sandboxPolicy?.type });

/** The caller's effective access: what its thread actually runs with, not its stored mode. */
export const resolveCallerAccess = Effect.fn("j5.agents.resolveCallerAccess")(function* (
  caller: AgentPersonaPickCaller,
) {
  if ("access" in caller) return caller.access;
  if ("approvedLevel" in caller) return { runtimeMode: caller.approvedLevel } satisfies AgentAccess;
  return yield* resolveAgentPersonaRuntime(caller.thread, yield* makeAgentPersonaLibrary).pipe(
    Effect.map(agentAccessOf),
    Effect.mapError(
      (error) => new AgentPersonaPickError({ message: error.message, constraint: null }),
    ),
  );
});

/** Never more than the caller runs with, and nothing that writes from a read-only caller. */
const withinAccess = (child: AgentAccess, limit: AgentAccess) =>
  !broaderThan(child.runtimeMode, limit.runtimeMode) &&
  (limit.sandbox !== "readOnly" || child.sandbox === "readOnly");

export const agentPersonaAccessLimit =
  (
    limit: AgentAccess,
    accessOn: (authority: AgentPersonaAuthorityPolicy, driver: ProviderDriverKind) => AgentAccess,
  ): AgentPersonaPickLimits["accessAbove"] =>
  (authority, driver) => {
    const child = accessOn(authority, driver);
    return withinAccess(child, limit)
      ? undefined
      : `on ${driverLabel(driver)} it would run with ${accessLabel(child)}, which is broader than the ${accessLabel(limit)} its caller runs with`;
  };

/**
 * The access limit on anything an agent picks. `subject` names the worker, e.g. "Custom seat
 * reviewer".
 */
export const assertWithinCallerAccess = Effect.fn("j5.agents.assertWithinCallerAccess")(function* (
  subject: string,
  child: AgentAccess,
  caller: AgentPersonaPickCaller,
) {
  const limit = yield* resolveCallerAccess(caller);
  if (withinAccess(child, limit)) return;
  return yield* new AgentPersonaPickError({
    constraint: "access-above-caller",
    message: `${subject} would run with ${accessLabel(child)}, which is broader than the ${accessLabel(limit)} its caller runs with. An agent can only start workers within its own access.`,
  });
});

const libraryRefusal = (error: {
  readonly message: string;
  readonly constraint?: AgentPersonaPickConstraint | undefined;
  readonly code?: AgentPersonaBlockCode | undefined;
}) =>
  new AgentPersonaPickError({
    message: error.message,
    constraint: error.constraint ?? null,
    ...(error.code === undefined ? {} : { code: error.code }),
  });

/**
 * The authors of the work an independent reviewer reviews; undefined for any other persona, whose
 * launch reads no threads, and for a disabled or unknown one, which the launch refuses for that.
 * A named author thread that does not exist, or is in another project, is refused as bad input.
 */
const reviewAuthorsFor = Effect.fn("j5.agents.reviewAuthorsFor")(function* (
  personaId: AgentPersonaId,
  request: ReviewAuthorsRequest | undefined,
  catalog: {
    readonly definitions: ReadonlyArray<AgentPersonaDefinition>;
    readonly disabledIds: ReadonlyArray<string>;
  },
  projectId: ProjectId,
) {
  if (
    request === undefined ||
    catalog.disabledIds.includes(personaId) ||
    catalog.definitions.find(({ id }) => id === personaId)?.independentReviewer !== true
  )
    return undefined;
  return yield* resolveReviewAuthors({ ...request, projectId }).pipe(
    Effect.mapError(
      (error) =>
        new AgentPersonaPickError({
          message:
            error._tag === "ReviewAuthorThreadRefusedError"
              ? `${error.message} Name author threads in this project that exist, or omit them to review your own work.`
              : `The authors of the work under review could not be read: ${error.message}`,
          constraint: null,
        }),
    ),
  );
});

export interface AgentPersonaPickInput {
  readonly personaId: AgentPersonaId;
  /** The definition a linked machine sent from its library, picked in place of this library's. */
  readonly definition?: AgentPersonaDefinition | undefined;
  readonly source: AgentPersonaPickSourceKind;
  /** The actual launching thread, when it can hold a playbook approval. */
  readonly ownerThreadId?: ThreadId | undefined;
  readonly caller: AgentPersonaPickCaller;
  readonly projectId: ProjectId;
  readonly pinned?: {
    readonly instanceId: ProviderInstanceId;
    readonly model: string;
    readonly reasoning?: string | undefined;
  };
  /** An access mode chosen for the worker in place of the persona's own (a Crew seat's). */
  readonly runtimeMode?: RuntimeMode | undefined;
  /** The project's lists, already read by a caller that picks several times. */
  readonly eligible?: AgentPersonaEntryEligibility | undefined;
  /** Whose work an independent reviewer reviews; read only when the persona is flagged as one. */
  readonly reviewAuthors?: ReviewAuthorsRequest | undefined;
  /** The participant a refusal escalates for; an outside agent, which can't ask, has none. */
  readonly escalateFor?: string | undefined;
  /** The id a linked machine chose for a refusal here, for `escalateFor`, an agent of its own. */
  readonly elsewhereEscalationId?: string | undefined;
  /** The mode nothing may run above, so no grant is offered past it: a linked machine's limit here. */
  readonly ceiling?: RuntimeMode | undefined;
  /** A granted escalation of this caller's for this persona. */
  readonly allowOnce?: string | undefined;
}

/** A refusal about the persona, recorded for the caller and told in the one text form. */
const escalatePersonaRefusal = Effect.fn("j5.agents.escalatePersonaRefusal")(function* (
  input: Pick<AgentPersonaPickInput, "personaId" | "escalateFor" | "elsewhereEscalationId"> & {
    readonly projectId?: ProjectId;
  },
  error: AgentPersonaPickError,
  unspent = "",
) {
  if (error.code === undefined) return yield* error;
  const code = error.code;
  // A waiver is offered only for a launch whose scope can be recorded.
  const waivable = error.scope === undefined ? null : error.constraint;
  const { elsewhereEscalationId, projectId } = input;
  const escalationId =
    input.escalateFor === undefined
      ? null
      : yield* (yield* AgentPersonaEscalations)
          .record({
            callerParticipantId: input.escalateFor,
            personaId: input.personaId,
            code,
            summary: error.message,
            waivable,
            scope: waivable === null ? null : (error.scope ?? null),
            ...(elsewhereEscalationId === undefined || projectId === undefined
              ? {}
              : { elsewhere: { escalationId: elsewhereEscalationId, projectId } }),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new AgentPersonaPickError({
                  message: `${error.message} Its escalation could not be recorded: ${cause.message}`,
                  constraint: null,
                  code,
                }),
            ),
          );
  return yield* new AgentPersonaPickError({
    message: personaBlockText({
      code,
      detail: `${error.message}${unspent}`,
      escalationId,
      waivable,
      callerElsewhere: elsewhereEscalationId !== undefined,
    }),
    constraint: waivable,
    code,
    ...(escalationId === null ? {} : { escalationId }),
  });
});

/**
 * The definition a launch on another machine sends, read from this library. A persona this
 * library lacks, has turned off or can't read is refused here, before the call, as a local launch
 * of it is.
 */
export const personaToSend = Effect.fn("j5.agents.personaToSend")(function* (input: {
  readonly personaId: AgentPersonaId;
  readonly escalateFor?: string | undefined;
}) {
  return yield* findAgentPersonaDefinition(input.personaId, yield* makeAgentPersonaLibrary).pipe(
    Effect.catchTags({
      AgentPersonaLibraryError: (error) =>
        escalatePersonaRefusal(
          input,
          new AgentPersonaPickError({
            message: error.message,
            constraint: null,
            ...(error.code === undefined ? {} : { code: error.code }),
          }),
        ),
    }),
  );
});

/**
 * The one launch check for a persona. An agent's pick skips entries outside Models for custom
 * members or broader than the caller's access; a pin is a list of one. A refusal escalates for
 * `escalateFor`; a granted `allowOnce` lifts one limit, and the caller spends it on launch.
 */
export const pickAgentPersona = Effect.fn("j5.agents.pickAgentPersona")(function* (
  requested: AgentPersonaPickInput,
) {
  const escalations = yield* AgentPersonaEscalations;
  const approved =
    requested.source === "agent" &&
    requested.ownerThreadId !== undefined &&
    (yield* escalations.approvedRunPicks(requested.ownerThreadId).pipe(
      Effect.mapError(
        () =>
          new AgentPersonaPickError({
            message: "Playbook persona approvals could not be read.",
            constraint: null,
          }),
      ),
    )).has(requested.personaId);
  const input = approved ? { ...requested, source: "person" as const } : requested;
  const agentPick = input.source === "agent";
  // A person's pick has no limits to lift, so it neither checks nor spends a grant.
  const grant =
    input.allowOnce === undefined || !agentPick
      ? undefined
      : yield* escalations
          .grantedWaiver({
            escalationId: input.allowOnce,
            callerParticipantId: input.escalateFor,
            personaId: input.personaId,
            projectId: input.projectId,
          })
          .pipe(
            Effect.mapError(
              (error) => new AgentPersonaPickError({ message: error.message, constraint: null }),
            ),
          );
  const unspent =
    grant === undefined
      ? ""
      : ` allow_once ${input.allowOnce} covers only ${describeScope(grant.scope)}, so it stays unspent for that.`;
  return yield* pickWithin(input, grant).pipe(
    Effect.catchTags({
      AgentPersonaPickError: (error) => escalatePersonaRefusal(input, error, unspent),
    }),
    Effect.map(({ waived, ...picked }) =>
      waived === undefined
        ? picked
        : {
            ...picked,
            assignment: {
              ...picked.assignment,
              pickSource: { kind: "allow-once" as const, waived },
            },
          },
    ),
  );
});

/**
 * A pick a linked J5 machine delegated here, held to the limits it sent. Nothing escalates here:
 * the machine's J5 is too old to ask about a refusal.
 */
export const pickDelegatedPersona = (
  input: Omit<AgentPersonaPickInput, "escalateFor" | "elsewhereEscalationId" | "allowOnce">,
) => pickWithin(input, undefined).pipe(Effect.map(({ waived: _waived, ...picked }) => picked));

const optionsKey = (options: ReadonlyArray<ProviderOptionSelection>) =>
  options
    .map(({ id, value }) => `${id}=${String(value)}`)
    .sort()
    .join(",");

const describeScope = (scope: AgentPersonaWaiverScope) =>
  scope.entries
    .map((entry) => `${entry.instanceId} ${entry.model} at ${accessLabel(entry)}`)
    .join(" or ");

const pickWithin = Effect.fn("j5.agents.pickWithin")(function* (
  input: AgentPersonaPickInput,
  grant:
    | { readonly constraint: AgentPersonaPickConstraint; readonly scope: AgentPersonaWaiverScope }
    | undefined,
) {
  const sources = yield* makeAgentPersonaLibrary;
  // A sent definition is the whole catalog: what this library holds, or turns off, plays no part.
  const catalog =
    input.definition === undefined
      ? yield* sources.catalog().pipe(
          Effect.mapError(
            (error) =>
              new AgentPersonaPickError({
                code: "library_unreadable",
                message: `The persona library cannot be read: ${error.message}`,
                constraint: null,
              }),
          ),
        )
      : {
          definitions: [input.definition],
          diagnostics: [],
          importedIds: [],
          disabledIds: [],
          removedSources: [],
          sourcePaths: new Map<string, string>(),
        };
  // One read serves the reviewer flag and the launch, so an edit between them can't split them.
  const library: Library = { ...sources, catalog: () => Effect.succeed(catalog) };
  const definition = catalog.definitions.find(({ id }) => id === input.personaId);
  const digest = definition === undefined ? undefined : definitionDigest(definition);
  if (grant !== undefined && digest !== undefined && digest !== grant.scope.definitionDigest)
    return yield* new AgentPersonaPickError({
      message: `allow_once ${input.allowOnce} was granted under an earlier version of persona ${input.personaId}'s definition, so it no longer applies; it stays unspent. Ask the person again.`,
      constraint: null,
    });
  // The exact candidate the person was shown: the same instance, model and options, so the
  // same model at another reasoning level is not covered.
  const covers = (selection: {
    readonly instanceId: string;
    readonly model: string;
    readonly options?: ReadonlyArray<ProviderOptionSelection> | undefined;
  }) =>
    grant?.scope.entries.find(
      (entry) =>
        entry.instanceId === selection.instanceId &&
        entry.model === selection.model &&
        optionsKey(entry.options) === optionsKey(selection.options ?? []),
    );
  const providers = yield* (yield* ProviderRegistry).getProviders;
  const authors = yield* reviewAuthorsFor(
    input.personaId,
    input.reviewAuthors,
    catalog,
    input.projectId,
  );
  const agentPick = input.source === "agent";
  const accessOn = (
    authority: OrchestrationV2AgentPersonaCommandAssignment["authorityPolicy"],
    driver: ProviderDriverKind,
  ): AgentAccess =>
    input.runtimeMode === undefined
      ? agentAccessOf(translateAgentPersonaProviderPolicy(authority, driver))
      : { runtimeMode: input.runtimeMode };
  const limit = agentPick ? yield* resolveCallerAccess(input.caller) : undefined;
  const limits: AgentPersonaPickLimits | undefined =
    limit === undefined
      ? undefined
      : {
          eligible:
            input.eligible ?? (yield* (yield* CrewMemberModels).eligibility(input.projectId)),
          accessAbove: agentPersonaAccessLimit(limit, accessOn),
          waived:
            grant === undefined
              ? undefined
              : {
                  constraint: grant.constraint,
                  covers: (selection) => covers(selection) !== undefined,
                },
        };
  // What a refusal waivable by one limit would let run, recorded so a grant allows only that; none
  // of it may run above the ceiling, which the refusal then names.
  const liftOf = (
    message: string,
    entries: ReadonlyArray<{
      readonly entryIndex: number;
      readonly instanceId: string;
      readonly model: string;
      readonly options: ReadonlyArray<ProviderOptionSelection>;
    }>,
  ): { readonly message: string; readonly scope?: AgentPersonaWaiverScope } => {
    if (definition === undefined || digest === undefined) return { message };
    let overCeiling = false;
    const liftable = entries.flatMap((entry) => {
      const driver = providers.find(({ instanceId }) => instanceId === entry.instanceId)?.driver;
      if (driver === undefined) return [];
      const access = accessOn(agentPersonaPolicy(definition), driver);
      if (input.ceiling === undefined || !broaderThan(access.runtimeMode, input.ceiling))
        return [{ ...entry, ...access }];
      overCeiling = true;
      return [];
    });
    if (liftable.length > 0)
      return { message, scope: { definitionDigest: digest, entries: liftable } };
    return {
      message: overCeiling
        ? `${message} It would also run above ${RUNTIME_MODE_LABEL[input.ceiling!]}, the most this launch may run with there: the link's level, or the asking agent's own mode if that is lower.`
        : message,
    };
  };
  const launchRefusal = (error: {
    readonly message: string;
    readonly constraint?: AgentPersonaPickConstraint | undefined;
    readonly code?: AgentPersonaBlockCode | undefined;
    readonly waiverEntries?:
      | ReadonlyArray<{
          readonly entryIndex: number;
          readonly instanceId: string;
          readonly model: string;
          readonly options: ReadonlyArray<ProviderOptionSelection>;
        }>
      | undefined;
  }) => {
    return new AgentPersonaPickError({
      constraint: error.constraint ?? null,
      ...(error.code === undefined ? {} : { code: error.code }),
      ...(error.waiverEntries === undefined
        ? { message: error.message }
        : liftOf(error.message, error.waiverEntries)),
    });
  };
  const pinned = input.pinned;
  const assignment: OrchestrationV2AgentPersonaCommandAssignment =
    pinned === undefined
      ? yield* prepareAgentPersonaLaunch(
          { personaId: input.personaId },
          providers,
          library,
          limits,
          authors === undefined ? undefined : new Set(authors.models),
        ).pipe(Effect.mapError(launchRefusal))
      : yield* prepareAgentPersonaPeerSpawn(
          {
            personaId: input.personaId,
            provider: providers.find(({ instanceId }) => instanceId === pinned.instanceId),
            instanceId: pinned.instanceId,
            model: pinned.model,
            reasoning: pinned.reasoning,
          },
          library,
        ).pipe(Effect.mapError(libraryRefusal));
  const selection = assignment.resolvedModelSelection;
  const access = accessOn(assignment.authorityPolicy, assignment.resolvedDriver);
  const provider = providers.find(({ instanceId }) => instanceId === selection.instanceId);
  if (pinned !== undefined && limit !== undefined && provider !== undefined) {
    // A pin is a list of one: a limit it fails refuses it, and nothing else is tried.
    const failures = agentPersonaLimitFailures(
      limits,
      assignment.authorityPolicy,
      selection,
      provider,
    );
    if (failures.length > 0) {
      const level = selection.options?.find(({ id }) => isAgentPersonaReasoningOptionId(id))?.value;
      const subject = `Persona ${input.personaId} on ${selection.instanceId} ${selection.model}${level === undefined ? "" : ` (${String(level)})`}`;
      const message = `${subject} is blocked: ${failures
        .map(({ code, detail }) =>
          code === "model-not-eligible"
            ? "it is not checked in Models for custom members, so an agent cannot pick it there"
            : detail,
        )
        .join("; ")}.`;
      const lift =
        failures.length === 1
          ? liftOf(message, [
              {
                entryIndex: assignment.resolvedEntryIndex ?? 0,
                instanceId: selection.instanceId,
                model: selection.model,
                // The level the pin asked for, even where the entry leaves it to the spawner.
                options: selection.options ?? [],
              },
            ])
          : { message };
      return yield* new AgentPersonaPickError({
        code: "models_exhausted",
        constraint: failures.length === 1 ? failures[0]!.code : null,
        ...lift,
      });
    }
  }
  // A grant lets through only the candidate it covered, at no more than the access recorded.
  const covered = covers(selection);
  if (covered !== undefined && !withinAccess(access, covered))
    return yield* new AgentPersonaPickError({
      message: `allow_once ${input.allowOnce} covered persona ${input.personaId} on ${covered.instanceId} ${covered.model} at ${accessLabel(covered)}; this launch asks for ${accessLabel(access)}, so the allowance stays unspent. Ask the person again for that.`,
      constraint: null,
    });
  return {
    waived: covered === undefined ? undefined : grant?.constraint,
    assignment: {
      ...assignment,
      pickSource: { kind: input.source },
      // A pinned model is the agent's choice, so it is noted rather than reordered.
      ...(authors === undefined
        ? {}
        : {
            reviewIndependence: reviewIndependenceOf(
              authors,
              selection.model,
              pinned === undefined ? "server" : "agent",
            ),
          }),
    },
    runtimeMode: access.runtimeMode,
  };
});

/**
 * Who picked a persona named in an agent's tool call: the person, when the message that started
 * the caller's current turn was typed by a person and mentions that persona unquoted. Anything
 * else (a relayed mention, a scheduled run, a steer into a running turn) is the agent's pick.
 */
export const turnPickSource = Effect.fn("j5.agents.turnPickSource")(function* (
  threadId: ThreadId,
  personaId: string,
) {
  const threads = yield* ThreadManagementService;
  const readFailed = (error: { readonly message: string }) =>
    new AgentPersonaPickError({
      message: `The turn that asked for persona ${personaId} could not be read: ${error.message}`,
      constraint: null,
    });
  const run = latestActiveRun(
    yield* threads.getThreadRecords(threadId, ["runs"]).pipe(Effect.mapError(readFailed)),
  );
  if (run === undefined) return "agent" as const;
  const { messages } = yield* threads
    .getThreadRecords(threadId, ["messages"], { messageIds: [run.userMessageId] })
    .pipe(Effect.mapError(readFailed));
  const message = messages[0];
  return message !== undefined &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    mentionedPersonaIds(message.text).includes(personaId)
    ? ("person" as const)
    : ("agent" as const);
});

const decodePersonaDefinition = Schema.decodeUnknownOption(AgentPersonaDefinition);

/**
 * The definition a linked machine sent with a persona, or why it can't be run: it sent none (an
 * older J5), or one that isn't that persona's. Read by the agent there, on its own machine.
 */
export const receivedPersonaDefinition = (sent: unknown, personaId: string) => {
  if (sent === undefined)
    return Result.fail({
      state: `Persona ${personaId} came from another machine without its definition.`,
      next: "Update J5 on your machine, so it sends the persona from its library, then retry.",
    });
  const definition = decodePersonaDefinition(sent);
  return Option.isSome(definition) && definition.value.id === personaId
    ? Result.succeed(definition.value)
    : Result.fail({
        state: `Persona ${personaId} came from another machine with a definition that isn't that persona's${Option.isSome(definition) ? ` (it is ${definition.value.id}'s)` : ""}, so nothing was started.`,
        next: "Retry, and tell the person if it happens again.",
      });
};

/**
 * What to do about a persona refused on the other machine of a link. The definition came from the
 * caller's library, so only that machine's models and limits can refuse it.
 */
export const personaBlockedThereNextStep =
  "It is blocked on that machine: have it unblocked there, or run the work on your own machine.";

import { type ThreadId, type OrchestrationV2StoredEvent } from "@t3tools/contracts";
import {
  PlaybookError,
  type PlaybookStepDelivery,
  type PlaybookStepResponse,
} from "@t3tools/contracts/j5";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { ThreadManagementService } from "../../orchestration-v2/ThreadManagementService.ts";
import {
  actOnHolder,
  type HolderAction,
  type HolderActionError,
  type HolderResult,
} from "./holderHost.ts";
import {
  PlaybookStore,
  playbookError,
  type PlaybookLanding,
  type PlaybookMutation,
  type StoredPlaybookRun,
} from "./PlaybookStore.ts";

const isPlaybookError = Schema.is(PlaybookError);
const operationFailed = (error: unknown) =>
  isPlaybookError(error)
    ? error
    : playbookError("operation_failed", error instanceof Error ? error.message : String(error));
const deliveryOf = (
  landing: PlaybookLanding,
  ownerThreadId: string,
): PlaybookStepDelivery | null => {
  if (landing.outcome === "skipped") return null;
  const own = landing.targetThreadId === ownerThreadId;
  return {
    state: own ? "captain" : landing.outcome === "delivered" ? "delivered" : "pending",
    seat: landing.targetSeat,
    threadId: landing.targetThreadId,
    participantId: landing.targetParticipantId,
  };
};
const withDelivery = (
  response: PlaybookStepResponse,
  delivery: PlaybookStepDelivery | null,
): PlaybookStepResponse => ({
  ...response,
  ...(delivery?.state === "blocked" ? { currentStep: null } : {}),
  delivery,
});
const blockedDelivery = (reason: string): PlaybookStepDelivery => ({
  state: "blocked",
  seat: null,
  threadId: null,
  reason,
});

export const makePlaybookCrewRelay = Effect.gen(function* () {
  const store = yield* PlaybookStore;
  const threads = yield* ThreadManagementService;
  const locks = yield* KeyedLock.make<string>();
  const withRun = locks.withLock;

  const act = Effect.fn("PlaybookCrewRelay.act")(function* (
    run: StoredPlaybookRun,
    action: HolderAction,
  ): Effect.fn.Return<HolderResult, HolderActionError | PlaybookError> {
    const {
      holderParticipantId,
      holderThreadId,
      assignedByParticipantId,
      ownerThreadId,
      holderHost,
    } = run;
    if (!holderParticipantId || !holderThreadId || !assignedByParticipantId)
      return {
        state: "gone",
        reason: "The recorded holder or assigning owner identity cannot be resolved.",
      };
    const status = yield* store.holderMembership(ownerThreadId, holderParticipantId);
    if (status.state !== "eligible") return status;
    const { seat } = status;
    if (holderHost) {
      if (
        (seat?.crew_instance_id ?? null) !== holderHost.crewId ||
        (seat && seat.host_environment_id !== holderHost.environmentId)
      )
        return { state: "gone", reason: "The recorded holder is no longer a member of this Crew." };
      return yield* store.callLinkedHolder(ownerThreadId, holderThreadId, holderHost, action);
    }
    return yield* actOnHolder(threads, holderThreadId, assignedByParticipantId, action);
  });

  const finishCancellation = Effect.fn("PlaybookCrewRelay.finishCancellation")(function* (
    runId: string,
  ) {
    const run = yield* store.runById(runId);
    if (run === null || run.status !== "cancelled") return;
    const outcome = yield* Effect.gen(function* () {
      if (run.holderThreadId === null) return { status: "no_holder" as const, reason: null };
      if (run.holderThreadId === run.ownerThreadId)
        return { status: "owner_held" as const, reason: null };
      const stopped = yield* act(run, { kind: "stop", runId });
      if (stopped.state === "stop_requested" || stopped.state === "already_idle")
        return { status: stopped.state, reason: null };
      return {
        status: "failed" as const,
        reason: "reason" in stopped ? stopped.reason : "The holder did not confirm Stop.",
      };
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Playbook holder Stop failed", { runId, cause }).pipe(
          Effect.as({
            status: "failed" as const,
            reason: "The holder Stop command or delegated-task stop failed.",
          }),
        ),
      ),
    );
    yield* store.recordHolderStop(runId, outcome);
  });
  const reconcileOwners = Effect.fn("PlaybookCrewRelay.reconcileOwners")(function* () {
    yield* store.reconcileOwners();
  });
  const handleOwnerEvent = Effect.fn("PlaybookCrewRelay.handleOwnerEvent")(function* (
    stored: OrchestrationV2StoredEvent,
  ) {
    const event = stored.event;
    if (event.type !== "thread.archived" && event.type !== "thread.deleted") return;
    const reason = event.type === "thread.archived" ? "owner_archived" : "owner_deleted";
    for (const { run_id } of yield* store.ownerLifecycleRuns(event.threadId, stored.sequence)) {
      yield* withRun(
        run_id,
        Effect.gen(function* () {
          const cancelled = yield* store.cancelOwner(event.threadId, reason, run_id, true);
          if (cancelled.length) yield* finishCancellation(run_id);
        }),
      );
    }
  });

  const handOff = Effect.fn("PlaybookCrewRelay.handOff")(function* (
    runId: string,
    requestId: string,
  ) {
    const landing = yield* store.landing(runId, requestId);
    const run = yield* store.runById(runId);
    if (landing === null || run === null) return null;
    const result = (record: PlaybookLanding, reason: string | null = null, archived = false) => {
      const delivery = deliveryOf(record, run.ownerThreadId);
      return delivery && reason
        ? { ...delivery, reason, ...(archived ? { holderArchived: true } : {}) }
        : delivery;
    };
    if (landing.resolvedAt !== null) return result(landing);
    if (
      run.status !== "active" ||
      run.currentStepId !== landing.stepId ||
      run.holderThreadId !== landing.targetThreadId ||
      run.holderParticipantId !== landing.targetParticipantId
    )
      return result(yield* store.resolveLanding(runId, requestId, "skipped"));
    if (!landing.targetThreadId || !landing.targetParticipantId || !landing.assignedByParticipantId)
      return result(
        landing,
        "The recorded holder or assigning owner identity cannot be resolved. Use j5_playbook_run assign to take back or reassign this step.",
      );
    const { step, ...playbook } = yield* store.snapshotStep(run, landing.stepId);
    if (step === null) return result(yield* store.resolveLanding(runId, requestId, "skipped"));
    if (landing.targetThreadId === run.ownerThreadId)
      return result(yield* store.resolveLanding(runId, requestId, "captain"));
    const sent = yield* act(run, {
      kind: "deliver",
      runId,
      requestId,
      persona: step.persona ?? null,
      step: {
        playbookName: playbook.name,
        playbookTitle: playbook.title,
        stepId: step.id,
        stepTitle: step.title,
        position: playbook.position,
        total: playbook.total,
        prompt: step.prompt,
      },
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("J5 playbook step hand-off remains pending", {
          runId,
          requestId,
          error,
        }).pipe(
          Effect.as({
            state: "unreachable",
            reason: "The holder's thread could not accept the notice.",
          } as const),
        ),
      ),
    );
    if (sent.state !== "delivered")
      return result(
        landing,
        "reason" in sent ? sent.reason : "The holder did not confirm the notice.",
        sent.state === "archived",
      );
    const resolved = yield* store.resolveLanding(runId, requestId, "delivered").pipe(Effect.option);
    return resolved._tag === "Some"
      ? result(resolved.value)
      : result(landing, "the hand-off could not be recorded");
  }, Effect.mapError(operationFailed));

  const drainLocked = Effect.fn("PlaybookCrewRelay.drainLocked")(function* (runId: string) {
    for (const landing of yield* store.pendingLandings(runId)) {
      const delivery = yield* handOff(runId, landing.requestId);
      if (delivery?.state === "pending" || delivery?.state === "blocked")
        return yield* playbookError(
          "delivery_pending",
          `The handoff of step ${landing.stepId} to ${delivery.participantId ?? "its holder"} is pending. ${delivery.reason ?? "Retry the handoff."} Use j5_playbook_run assign to take back or reassign the step.`,
        );
    }
  });
  const currentDelivery = Effect.fn("PlaybookCrewRelay.currentDelivery")(function* (
    runId: string,
    currentStepId: string,
  ) {
    const run = yield* store.runById(runId);
    const landing = yield* store.latestLanding(runId, currentStepId);
    if (run === null) return null;
    if (run.personaBlockReason !== null) return blockedDelivery(run.personaBlockReason);
    if (landing !== null) {
      const delivery = deliveryOf(landing, run.ownerThreadId);
      if (!delivery || delivery.state === "captain") return delivery;
      const status = yield* act(run, { kind: "inspect" });
      if ("reason" in status)
        return {
          ...delivery,
          reason: status.reason,
          ...(status.state === "archived" ? { holderArchived: true } : {}),
        };
      return delivery.state === "pending"
        ? {
            ...delivery,
            reason:
              "The holder has not accepted the notice yet. Retry the handoff or use j5_playbook_run assign.",
          }
        : delivery;
    }
    return null;
  }, Effect.mapError(operationFailed));
  const respond = Effect.fn("PlaybookCrewRelay.respond")(function* (
    response: PlaybookStepResponse,
    requestId: string,
  ) {
    const sent = yield* handOff(response.runId, requestId);
    if (sent && (!response.replayed || sent.reason)) return withDelivery(response, sent);
    return withDelivery(
      response,
      response.status === "active"
        ? yield* currentDelivery(response.runId, response.currentStepId)
        : null,
    );
  });
  const start = Effect.fn("PlaybookCrewRelay.start")(function* (input: {
    readonly owner: ThreadId;
    readonly root: string;
    readonly name: string;
    readonly key: string;
    readonly assignee?: string;
  }) {
    const response = yield* store.start(
      input.owner,
      input.root,
      input.name,
      input.key,
      input.assignee,
    );
    return yield* withRun(
      response.runId,
      Effect.gen(function* () {
        // A mutation may acquire the run between insertion and this lock.
        const current = yield* store.current(input.owner, response.runId);
        return yield* respond({ ...current, replayed: response.replayed }, input.key);
      }),
    );
  });
  const mutate = Effect.fn("j5.playbooks.playbookCrewRelay.mutate")(function* (
    owner: ThreadId,
    input: PlaybookMutation,
  ) {
    const run = yield* store.runById(input.runId);
    if (run?.ownerThreadId !== owner) return yield* store.mutate(owner, input);
    return yield* withRun(
      run.runId,
      Effect.gen(function* () {
        if (
          input.operation !== "assign" &&
          input.operation !== "cancel" &&
          (yield* store.runById(input.runId))?.currentStepId === input.expectedStepId &&
          !(yield* store.landing(run.runId, input.client_request_id))
        )
          yield* drainLocked(run.runId);
        const response = yield* store.mutate(owner, input);
        if (input.operation === "cancel") {
          if (!response.replayed && response.cancelReason === "agent_cancelled")
            yield* finishCancellation(run.runId);
          return withDelivery(
            { ...(yield* store.current(owner, run.runId)), replayed: response.replayed },
            null,
          );
        }
        if (input.operation === "complete") return withDelivery(response, null);
        return yield* respond(response, input.client_request_id);
      }),
    );
  });
  const deliver = Effect.fn("j5.playbooks.playbookCrewRelay.deliver")(function* (
    runId: string,
    requestId: string,
  ) {
    return yield* withRun(runId, handOff(runId, requestId));
  });
  const drainRun = Effect.fn("j5.playbooks.playbookCrewRelay.drainRun")(function* (runId: string) {
    yield* withRun(runId, drainLocked(runId));
  });
  const current = Effect.fn("j5.playbooks.playbookCrewRelay.current")(function* (
    owner: ThreadId,
    runId?: string,
  ) {
    const response = yield* store.current(owner, runId);
    if (response.status !== "active") return withDelivery(response, null);
    const delivery = yield* currentDelivery(response.runId, response.currentStepId);
    return withDelivery(response, delivery);
  });
  return {
    start,
    mutate,
    current,
    deliver,
    drainRun,
    currentDelivery,
    reconcileOwners,
    handleOwnerEvent,
  };
});

export class PlaybookCrewRelay extends Context.Service<
  PlaybookCrewRelay,
  Effect.Success<typeof makePlaybookCrewRelay>
>()("t3/j5/playbooks/PlaybookCrewRelay") {}
export const layer = Layer.effect(PlaybookCrewRelay, makePlaybookCrewRelay);

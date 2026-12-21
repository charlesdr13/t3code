import type { PlaybookStepResponse } from "@t3tools/contracts/j5";

/** The owner's standing rules for a run, returned when it starts and whenever it is read. */
const RUN_RULES = [
  "You own this run and only you advance it with j5_playbook_run.",
  "The run keeps the scope and approvals of the person's request; a step never widens them.",
  "Pass expectedStepId (currentStepId) and a fresh client_request_id on every change; reuse an ID only to retry that same call.",
  "back moves the position and keeps work already done.",
  "Work directly, use delegate_task for independent pieces you review yourself, or a Crew when workers must collaborate.",
  "To hand off a step, choose a member of a Crew you captain or a Peer Agent you spawned (never a delegate_task child). A linked machine needs Full access and messaging. Pass the holder's participant ID as assignee on next or back, or use assign without moving. Omit assignee to hold the step yourself. The holder reports to you with j5_send_message.",
  "Ask the person before skipping, reordering or replacing a required step, removing a required persona, or bypassing a checkpoint; call revise only after they ask or approve.",
  "Decide whether an “if applicable” step applies, and say why when you skip it.",
  "complete only after every required outcome and checkpoint is satisfied, then report the result, verification and remaining limitations.",
  "To cancel, call cancel first, then stop workers you assigned (t3_thread_interrupt with stop: true, or task_cancel) and report any you could not stop.",
].join(" ");

const personaHints = (
  response: PlaybookStepResponse,
  staffedPersona: string | undefined,
): ReadonlyArray<string> => {
  const required = response.requiredPersonas ?? [];
  if (required.length === 0 && response.currentStep?.persona === undefined) return [];
  const hints = [
    "A step with a persona must be held by an eligible thread running that persona, even when you do the rest yourself; resolve a blocked step with assign.",
  ];
  if (response.personaRequestStatus === "pending")
    hints.push(
      "personaRequestId is a pending Owner request for wider launches: you can still use an eligible holder or launch the persona within your own limits, and wait for the decision before any wider route.",
    );
  const unmet = required.flatMap((entry) => {
    if (entry.status !== "unavailable") return [];
    if (entry.persona === staffedPersona && entry.code === "models_exhausted") return [];
    return [entry.persona];
  });
  if (unmet.length > 0)
    hints.push(`Report ${unmet.join(", ")} as unavailable and ask the person how to proceed.`);
  return hints;
};

const checkpointHint = (response: PlaybookStepResponse): string | undefined => {
  const checkpoint =
    response.checkpoint?.stepId === response.currentStepId ? response.checkpoint : undefined;
  if (response.waitingForApproval || checkpoint?.status === "pending")
    return "A person must approve the checkpoint. Stop and wait for their answer before next or complete.";
  if (checkpoint?.status === "approved")
    return "The checkpoint is approved: call next or complete when you are ready.";
  if (checkpoint?.status === "declined")
    return `The checkpoint was declined.${checkpoint.reason ? ` Reason: ${checkpoint.reason}` : ""} Address the reason, then pass a new summary on next or complete.`;
  if (response.currentStep?.approval === "required")
    return "This step needs approval: pass a summary of the finished work on next or complete, then wait for the person.";
  return undefined;
};

// Terminal hints go only on the call that ended the run: a later read (such as current falling
// back to a long-finished run) must not invite the agent to report or stop workers again.
const stateHints = (response: PlaybookStepResponse, isRead: boolean): ReadonlyArray<string> => {
  if (response.status === "completed")
    return isRead
      ? []
      : ["The run is complete. Report the result, verification and remaining limitations."];
  if (response.status === "cancelled")
    return isRead
      ? []
      : [
          "The run is cancelled. Stop other workers you assigned (t3_thread_interrupt with stop: true, or task_cancel) and report any you could not stop.",
        ];
  const hints: Array<string> = [];
  const delivery = response.delivery;
  let staffedPersona: string | undefined;
  if (delivery?.state === "delivered" && delivery.holderArchived)
    hints.push(
      "The step's holder is archived and will not report: take the step back or reassign it with assign.",
    );
  else if (delivery?.state === "delivered" && delivery.reason)
    hints.push(
      "The notice was delivered, but the holder is unavailable. See delivery.reason. Use j5_playbook_run current to check again or j5_playbook_run assign to take back or reassign the step.",
    );
  else if (delivery?.state === "delivered") {
    staffedPersona = response.currentStep?.persona;
    hints.push(
      `The step was handed to ${delivery.participantId ?? "its holder"}. Wait for its report before you move the run.`,
    );
  }
  if (delivery?.state === "pending")
    hints.push(
      "The hand-off is pending: retry the same call with the same client_request_id, check current, or reassign with assign.",
    );
  if (delivery?.state === "blocked")
    hints.push(
      `The step is blocked${delivery.reason ? `: ${delivery.reason}` : ""}. Staff it with assign.`,
    );
  const checkpoint = checkpointHint(response);
  if (checkpoint !== undefined) hints.push(checkpoint);
  if (response.position !== null && response.position === response.total)
    hints.push("This is the last step: call complete when its work is done.");
  return [...hints, ...personaHints(response, staffedPersona)];
};

/**
 * The `next` field of a playbook result: the run rules when it starts or is read, which is when
 * an owner (or one recovering after compaction) needs them, and hints for its present state.
 */
export const runGuidance = (
  response: PlaybookStepResponse,
  withRules: boolean,
): string | undefined => {
  const parts = [
    ...(withRules && response.status === "active" ? [RUN_RULES] : []),
    ...stateHints(response, withRules),
  ];
  return parts.length === 0 ? undefined : parts.join(" ");
};

import type {
  ModelSelection,
  ProviderOptionDescriptor,
  RuntimeMode,
  ServerProvider,
  ServerProviderModel,
} from "@t3tools/contracts";
import { isAgentPersonaReasoningOptionId } from "@t3tools/contracts";
import { refusesJ5Tools } from "@t3tools/contracts/j5";
import type {
  CrewProposalSeat,
  CrewProposalSeatRuntime,
  CrewSeatWorkspace,
  CrewWorkspaceOptions,
} from "@t3tools/contracts/j5";
import { buildProviderOptionSelectionsFromDescriptors } from "@t3tools/shared/model";
import { mFallback, msg } from "gt-react";

import { runtimeModeConfig } from "../../components/chat/runtimeModeConfig";
import { m, type MessageResolver } from "../../i18n/messages";
import { CUSTOM_AGENT } from "./crewProposalDraft";

export interface CrewSeatDraft {
  readonly seat: string;
  readonly agentId: string;
  readonly instructions: string;
  /** The persona's whole text as edited on the card, run instead of the persona's own. */
  readonly personaInstructions?: string;
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly workspace?: CrewSeatWorkspace;
  readonly host?: CrewProposalSeat["host"];
}

export const CREW_ACCESS_OPTIONS = [
  {
    value: "approval-required",
    label: msg("Supervised", { $context: "permission mode, agent asks before acting" }),
    description: msg("Ask before commands and file changes."),
  },
  {
    value: "auto-accept-edits",
    label: msg("Auto-accept edits"),
    description: msg("Auto-approve edits, ask before other actions."),
  },
  {
    value: "auto",
    label: msg("Auto", { $context: "permission mode, provider approves routine actions" }),
    description: msg("Supported providers approve routine actions; others still ask."),
  },
  {
    value: "full-access",
    label: msg("Full access"),
    description: msg("Allow commands and edits without prompts."),
  },
] as const;

export const crewSeatDraft = (seat: CrewProposalSeat): CrewSeatDraft => ({
  seat: seat.seat,
  agentId: seat.agentId ?? CUSTOM_AGENT,
  instructions: seat.instructions ?? "",
  ...(seat.personaInstructions === undefined
    ? {}
    : { personaInstructions: seat.personaInstructions }),
  ...(seat.modelSelection === undefined ? {} : { modelSelection: seat.modelSelection }),
  ...(seat.runtimeMode === undefined ? {} : { runtimeMode: seat.runtimeMode }),
  ...(seat.host ? { host: seat.host } : {}),
  ...(seat.workspace === undefined ? {} : { workspace: seat.workspace }),
});

/** Freeze the resolved runtime before changing one field, so unrelated settings stay put. */
export const resolvedCrewSeatDraft = (
  draft: CrewSeatDraft,
  runtime?: CrewProposalSeatRuntime,
): CrewSeatDraft => {
  const modelSelection = draft.modelSelection ?? runtime?.modelSelection;
  const runtimeMode =
    draft.runtimeMode ?? (draft.agentId === CUSTOM_AGENT ? runtime?.runtimeMode : undefined);
  return {
    ...draft,
    ...(modelSelection ? { modelSelection } : {}),
    ...(runtimeMode ? { runtimeMode } : {}),
  };
};

/**
 * A newly selected persona starts from its own runtime defaults; those overrides belong to the
 * previous member. Where the seat works is about the seat, so it stays.
 */
export const chooseCrewSeatPersona = (draft: CrewSeatDraft, agentId: string): CrewSeatDraft => ({
  seat: draft.seat,
  instructions: draft.instructions,
  agentId,
  ...(draft.host ? { host: draft.host } : {}),
  ...(draft.workspace === undefined ? {} : { workspace: draft.workspace }),
});

export const CREW_WORKSPACE_OPTIONS = [
  { value: "shared", label: msg("Captain's checkout") },
  { value: "worktree", label: msg("New worktree") },
  { value: "existing_worktree", label: msg("Existing worktree") },
] as const;

/**
 * A new type starts from what the Captain's repository offers: a new worktree from the Captain's
 * current branch, an existing worktree at the first one listed. The server checks both again.
 */
export const chooseCrewSeatWorkspace = (
  draft: CrewSeatDraft,
  type: CrewSeatWorkspace["type"],
  options: CrewWorkspaceOptions | undefined,
): CrewSeatDraft => ({
  ...draft,
  workspace:
    type === "shared"
      ? { type }
      : type === "worktree"
        ? { type, baseRef: options?.currentBranch ?? "" }
        : { type, worktreePath: options?.worktrees[0]?.path ?? "" },
});

/**
 * A new worktree's base branch; other fields of the choice stay as they were. The saved commit is
 * dropped: an edited base is resolved again, and the new commit shown, before it can be approved.
 */
export const setCrewSeatBaseRef = (draft: CrewSeatDraft, baseRef: string): CrewSeatDraft => {
  const { baseCommit: _pin, ...kept } = draft.workspace?.type === "worktree" ? draft.workspace : {};
  return { ...draft, workspace: { ...kept, type: "worktree", baseRef } };
};

/** Whether a new worktree starts from the fetched origin copy of its base branch. */
export const setCrewSeatStartFromOrigin = (
  draft: CrewSeatDraft,
  startFromOrigin: boolean,
): CrewSeatDraft => {
  if (draft.workspace?.type !== "worktree") return draft;
  const { baseCommit: _pin, ...kept } = draft.workspace;
  return { ...draft, workspace: { ...kept, startFromOrigin } };
};

export const setCrewSeatWorktree = (draft: CrewSeatDraft, worktreePath: string): CrewSeatDraft => ({
  ...draft,
  workspace: { type: "existing_worktree", worktreePath },
});

/** A different model starts with its own advertised defaults, never options from another model. */
export const crewModelSelection = (
  provider: Pick<ServerProvider, "instanceId">,
  model: ServerProviderModel,
): ModelSelection => {
  const options = buildProviderOptionSelectionsFromDescriptors(
    model.capabilities?.optionDescriptors,
  );
  return { instanceId: provider.instanceId, model: model.slug, ...(options ? { options } : {}) };
};

/**
 * The mode a seat moves to when its harness refuses the one chosen: ACP cannot enforce Auto or
 * Auto-accept edits, and Cursor loses J5's tools in Auto-accept edits, where Supervised runs like Auto.
 */
const crewSeatFallbackMode = (
  driver: string | undefined,
  mode: RuntimeMode,
): RuntimeMode | undefined =>
  driver === "acpRegistry" && (mode === "auto" || mode === "auto-accept-edits")
    ? "approval-required"
    : driver !== undefined && refusesJ5Tools(driver, mode)
      ? "auto"
      : undefined;

export const crewSeatAccessOptions = (driver: string | undefined) =>
  CREW_ACCESS_OPTIONS.filter(({ value }) => crewSeatFallbackMode(driver, value) === undefined);

/** A harness switch away from a mode the harness refuses visibly chooses another. */
export const chooseCrewHarness = (
  draft: CrewSeatDraft,
  provider: Pick<ServerProvider, "instanceId" | "driver">,
  model: ServerProviderModel,
): CrewSeatDraft => ({
  ...draft,
  modelSelection: crewModelSelection(provider, model),
  ...(draft.runtimeMode === undefined
    ? {}
    : {
        runtimeMode: crewSeatFallbackMode(provider.driver, draft.runtimeMode) ?? draft.runtimeMode,
      }),
});

export const crewReasoningDescriptor = (
  model: ServerProviderModel | undefined,
): ProviderOptionDescriptor | undefined =>
  model?.capabilities?.optionDescriptors?.find(({ id }) => isAgentPersonaReasoningOptionId(id));

export const setCrewReasoning = (
  selection: ModelSelection,
  descriptor: ProviderOptionDescriptor,
  value: string | boolean,
): ModelSelection => ({
  ...selection,
  options: [
    ...(selection.options ?? []).filter(({ id }) => id !== descriptor.id),
    { id: descriptor.id, value },
  ],
});

export const applyCrewSeatDraft = (
  seat: CrewProposalSeat,
  draft: CrewSeatDraft,
): CrewProposalSeat => ({
  seat: seat.seat,
  reason: seat.reason,
  agentId: draft.agentId === CUSTOM_AGENT ? null : draft.agentId,
  ...(draft.instructions ? { instructions: draft.instructions } : {}),
  ...(draft.personaInstructions ? { personaInstructions: draft.personaInstructions } : {}),
  ...(draft.modelSelection ? { modelSelection: draft.modelSelection } : {}),
  ...(draft.runtimeMode ? { runtimeMode: draft.runtimeMode } : {}),
  ...(draft.host ? { host: draft.host } : {}),
  ...(draft.workspace ? { workspace: draft.workspace } : {}),
  ...(seat.reviews === undefined ? {} : { reviews: seat.reviews }),
});

/**
 * The seat's access in the UI language. The server writes it in English: upstream's runtime-mode
 * label, or a persona's "Read only" or "Repository write"; any other word is shown as sent.
 */
export function seatAccessLabel(
  runtime: Pick<CrewProposalSeatRuntime, "access" | "runtimeMode">,
  resolve: MessageResolver = m,
): string {
  const known = [
    runtimeModeConfig[runtime.runtimeMode].label,
    // The key the persona library's read-only access label already has.
    msg("Read only"),
    msg("Repository write", {
      $context: "a Crew seat's persona access: it may change the repository",
    }),
  ].find((label) => mFallback(label) === runtime.access);
  return known === undefined ? runtime.access : resolve(known);
}

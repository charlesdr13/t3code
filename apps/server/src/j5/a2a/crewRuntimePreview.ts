// @effect-diagnostics nodeBuiltinImport:off - synchronous hashing for deterministic ids and digests.
import * as NodeCrypto from "node:crypto";
import type {
  ModelSelection,
  OrchestrationV2AgentPersonaAssignment,
  RuntimeMode,
  ServerProvider,
} from "@t3tools/contracts";
import { isAgentPersonaReasoningOptionId } from "@t3tools/contracts";
import type { CrewProposalSeatRuntime } from "@t3tools/contracts/j5";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import type { CrewCaptain, ResolvedCrewLaunchSeat } from "./CrewLaunchService.ts";
import type { CrewProposal } from "./AgentCrewProposalService.ts";

/** Make advertised defaults explicit so a later provider default cannot alter an approved launch. */
export function materializeCrewModelSelection(
  selection: ModelSelection,
  provider: ServerProvider,
): ModelSelection {
  const descriptors =
    provider.models.find((model) => model.slug === selection.model)?.capabilities
      ?.optionDescriptors ?? [];
  const options = [...(selection.options ?? [])];
  for (const descriptor of descriptors) {
    if (options.some((option) => option.id === descriptor.id)) continue;
    const value = getProviderOptionCurrentValue(descriptor);
    if (value !== undefined) options.push({ id: descriptor.id, value });
  }
  return options.length === 0 ? selection : { ...selection, options };
}

const harnessName = (driver: string) =>
  ({
    codex: "Codex",
    claudeAgent: "Claude Code",
    cursor: "Cursor",
    grok: "Grok",
    opencode: "OpenCode",
    antigravity: "Antigravity",
  })[driver] ?? driver;

/** Keep the model's declared vendor and distinguish custom provider instances from built-in names. */
const providerName = (provider: ServerProvider, subProvider: string | undefined) => {
  const vendor =
    subProvider ??
    (provider.driver === "codex"
      ? "OpenAI"
      : provider.driver === "claudeAgent"
        ? "Anthropic"
        : undefined);
  if (vendor === undefined) return provider.displayName ?? harnessName(provider.driver);
  const name = provider.displayName;
  const builtInNames = [
    harnessName(provider.driver),
    vendor,
    ...(provider.driver === "claudeAgent" ? ["Claude"] : []),
  ];
  return name === undefined ||
    builtInNames.some((builtIn) => builtIn.toLowerCase() === name.toLowerCase())
    ? vendor
    : `${vendor} (${name})`;
};

export function describeCrewSeatRuntime(
  seat: string,
  selection: ModelSelection,
  provider: ServerProvider,
  mode: RuntimeMode,
  assignment: OrchestrationV2AgentPersonaAssignment | null,
  asksForApprovals?: boolean,
): Omit<CrewProposalSeatRuntime, "workspace"> {
  const model = provider.models.find((candidate) => candidate.slug === selection.model);
  const resolved = materializeCrewModelSelection(selection, provider);
  const descriptor = model?.capabilities?.optionDescriptors?.find((option) =>
    isAgentPersonaReasoningOptionId(option.id),
  );
  const effort = resolved.options?.find((option) =>
    descriptor === undefined
      ? isAgentPersonaReasoningOptionId(option.id)
      : option.id === descriptor.id,
  )?.value;
  const reasoning =
    typeof effort === "string"
      ? ((descriptor?.type === "select"
          ? descriptor.options.find((option) => option.id === effort)?.label
          : undefined) ?? effort)
      : typeof effort === "boolean"
        ? effort
          ? "On"
          : "Off"
        : "Provider default";
  const access =
    assignment !== null && assignment.runtimeModeOverride === undefined
      ? mode === "full-access"
        ? "Full access"
        : mode === "approval-required"
          ? "Read only"
          : "Repository write"
      : mode === "full-access"
        ? "Full access"
        : mode === "auto"
          ? "Auto"
          : mode === "auto-accept-edits"
            ? "Auto-accept edits"
            : "Supervised";
  return {
    seat,
    provider: providerName(provider, model?.subProvider),
    harness: harnessName(provider.driver),
    model: model?.name ?? selection.model,
    reasoning,
    access,
    modelSelection: selection,
    runtimeMode: mode,
    ...(asksForApprovals === undefined ? {} : { asksForApprovals }),
  };
}

/**
 * Content token survives restarts and binds both the human's roster and the exact launch snapshot.
 */
export function crewApprovalToken(
  proposal: CrewProposal,
  captain: CrewCaptain,
  seats: ReadonlyArray<ResolvedCrewLaunchSeat>,
): string {
  return NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        proposalId: proposal.id,
        brief: proposal.brief,
        displayName: proposal.displayName,
        projectId: captain.thread.projectId,
        branch: captain.thread.branch,
        worktreePath: captain.thread.worktreePath,
        interactionMode: captain.thread.interactionMode,
        seats,
      }),
    )
    .digest("hex");
}

export const hostSeatToken = (
  project: { readonly id: string; readonly title: string },
  resolved: ResolvedCrewLaunchSeat,
) => NodeCrypto.createHash("sha256").update(JSON.stringify({ project, resolved })).digest("hex");

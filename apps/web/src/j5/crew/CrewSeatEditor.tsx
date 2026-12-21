import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import {
  isCrewMemberModelChecked,
  type CrewMemberModels,
  type CrewMemberReasoning,
  type CrewProposalSeatRuntime,
  type CrewWorkspaceOptions,
} from "@t3tools/contracts/j5";
import { getProviderOptionCurrentValue } from "@t3tools/shared/model";
import { T, useGT, useMessages, Var } from "gt-react";

import { Input } from "../../components/ui/input";
import { WorktreeBaseBranchPicker } from "../../components/WorktreeBaseBranchPicker";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Textarea } from "../../components/ui/textarea";
import { ProviderInstanceIcon } from "../../components/chat/ProviderInstanceIcon";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { serverEnvironment } from "../../state/server";
import { CUSTOM_AGENT, describeSeatAgent } from "./crewProposalDraft";
import {
  CREW_ACCESS_OPTIONS,
  crewSeatAccessOptions,
  CREW_WORKSPACE_OPTIONS,
  chooseCrewSeatWorkspace,
  setCrewSeatBaseRef,
  setCrewSeatStartFromOrigin,
  setCrewSeatWorktree,
  chooseCrewHarness,
  crewReasoningDescriptor,
  resolvedCrewSeatDraft,
  setCrewReasoning,
  type CrewSeatDraft,
  seatAccessLabel,
} from "./crewSeatRuntime";
import { crewReasoningChoicesFor, withEligibleCrewReasoning } from "./crewMemberModels.logic";

interface CrewSeatEditorProps {
  readonly value: CrewSeatDraft;
  readonly hostProviders?: ReadonlyArray<ServerProvider> | undefined;
  readonly environmentId: EnvironmentId | null;
  readonly agents: ReadonlyArray<{ readonly personaId: string; readonly displayName: string }>;
  readonly runtime?: CrewProposalSeatRuntime | undefined;
  /** What the Captain's repository offers a seat's workspace, from the latest preview. */
  readonly workspaceOptions?: CrewWorkspaceOptions | undefined;
  /** The project's models for custom members; a custom member's pickers offer only these. */
  readonly memberModels?: CrewMemberModels | undefined;
  /** The project's reasoning levels for custom members; the reasoning picker offers only these. */
  readonly memberReasoning?: CrewMemberReasoning | undefined;
  readonly disabled: boolean;
  readonly loadingInstructions?: boolean;
  readonly onPersonaChange: (personaId: string) => void;
  readonly onMenuOpenChange: (open: boolean) => void;
  readonly onChange: (value: CrewSeatDraft) => void;
}

/** The same member and runtime controls are used for proposed seats and manual additions. */
export function CrewSeatEditor(props: CrewSeatEditorProps) {
  const { value, disabled } = props;
  const gt = useGT();
  const messages = useMessages();
  const custom = value.agentId === CUSTOM_AGENT;
  return (
    <div className="grid min-w-0 gap-4">
      <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-3">
        <label className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
          <T>Name</T>
          <Input
            aria-label={gt("Member name")}
            size="lg"
            autoFocus
            value={value.seat}
            disabled={disabled}
            placeholder="reviewer"
            onChange={(event) => props.onChange({ ...value, seat: event.currentTarget.value })}
          />
        </label>
        <div className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
          <span>
            <T>Persona</T>
          </span>
          <Select
            value={value.agentId || null}
            onOpenChange={props.onMenuOpenChange}
            disabled={disabled}
            onValueChange={(personaId) => {
              if (personaId) props.onPersonaChange(personaId);
            }}
          >
            <SelectTrigger size="lg" aria-label={gt("Member persona")}>
              <SelectValue>
                {custom
                  ? gt("Custom member")
                  : describeSeatAgent(props.agents, value.agentId, messages)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="start" alignItemWithTrigger={false}>
              <SelectItem value={CUSTOM_AGENT}>
                <T>Custom member</T>
              </SelectItem>
              {props.agents.map((agent) => (
                <SelectItem key={agent.personaId} value={agent.personaId}>
                  {agent.displayName}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>
      <label className="grid gap-1.5 text-xs text-muted-foreground">
        <T>Instructions</T>
        <Textarea
          aria-label={gt("Member instructions")}
          value={value.instructions}
          rows={5}
          style={{ fieldSizing: "fixed", minHeight: "7.5rem" }}
          disabled={disabled || props.loadingInstructions}
          placeholder={gt("What should this member do?")}
          onChange={(event) =>
            props.onChange({ ...value, instructions: event.currentTarget.value })
          }
        />
      </label>
      {props.environmentId === null ? (
        <p className="text-xs text-muted-foreground">
          <T>Connect to the crew’s environment to choose its runtime.</T>
        </p>
      ) : (
        <CrewSeatRuntimeFields {...props} environmentId={props.environmentId} />
      )}
      <CrewSeatWorkspaceField {...props} />
    </div>
  );
}

/**
 * Where the seat works, with the choices the Captain's repository offers. A server that predates
 * seat workspaces sends no options, and then there is nothing to choose.
 */
function CrewSeatWorkspaceField(props: CrewSeatEditorProps) {
  const gt = useGT();
  const messages = useMessages();
  const workspace = props.value.workspace;
  const options = props.workspaceOptions;
  if (options === undefined) return null;
  const seat = props.value.seat;
  const label = seat || "New seat";
  const workspaceLabel = CREW_WORKSPACE_OPTIONS.find(
    ({ value }) => value === workspace?.type,
  )?.label;
  return (
    <div className="grid min-w-0 gap-3">
      <div className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
        <span>
          <T>Workspace</T>
        </span>
        <Select
          value={workspace?.type ?? null}
          onOpenChange={props.onMenuOpenChange}
          disabled={props.disabled}
          onValueChange={(next) => {
            const option = CREW_WORKSPACE_OPTIONS.find(({ value }) => value === next);
            if (option) props.onChange(chooseCrewSeatWorkspace(props.value, option.value, options));
          }}
        >
          <SelectTrigger
            size="lg"
            aria-label={seat ? gt("{seat} workspace", { seat }) : gt("New seat workspace")}
          >
            <SelectValue>
              {workspaceLabel ? messages(workspaceLabel) : gt("Choose workspace")}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {CREW_WORKSPACE_OPTIONS.filter(
              (option) => !props.value.host || option.value !== "shared",
            ).map((option) => (
              <SelectItem
                key={option.value}
                value={option.value}
                disabled={
                  (option.value === "worktree" && options.cwd === null) ||
                  (option.value === "existing_worktree" && !options.worktrees.length)
                }
              >
                {messages(option.label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <p className="text-xs text-muted-foreground">
        {workspace?.type === "worktree" ? (
          <T>
            Only the primary repository is pinned. Any companion repositories are resolved when the
            worktree is prepared.
          </T>
        ) : (
          <T>Where this member will work.</T>
        )}
      </p>
      {workspace?.type === "worktree" ? (
        <div className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
          <span>
            <T>Base branch</T>
          </span>
          {props.value.host ? (
            <>
              <Input
                aria-label={gt("Base branch")}
                size="lg"
                value={workspace.baseRef}
                disabled={props.disabled}
                onChange={(event) =>
                  props.onChange(setCrewSeatBaseRef(props.value, event.currentTarget.value))
                }
              />
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={workspace.startFromOrigin ?? false}
                  disabled={props.disabled}
                  onChange={(event) =>
                    props.onChange(
                      setCrewSeatStartFromOrigin(props.value, event.currentTarget.checked),
                    )
                  }
                />
                <T>Start from origin</T>
              </label>
            </>
          ) : props.environmentId === null ? null : (
            <WorktreeBaseBranchPicker
              id={`${label}-base-branch`}
              environmentId={props.environmentId}
              cwd={options.cwd ?? null}
              value={workspace.baseRef}
              onValueChange={(next) => props.onChange(setCrewSeatBaseRef(props.value, next))}
              startFromOrigin={workspace.startFromOrigin ?? false}
              onStartFromOriginChange={(checked) =>
                props.onChange(setCrewSeatStartFromOrigin(props.value, checked))
              }
              disabled={props.disabled}
            />
          )}
        </div>
      ) : null}
      {workspace?.type === "existing_worktree" ? (
        <div className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
          <span>
            <T>Worktree</T>
          </span>
          <Select
            value={workspace.worktreePath || null}
            onOpenChange={props.onMenuOpenChange}
            disabled={props.disabled || !options?.worktrees.length}
            onValueChange={(next) => {
              if (next) props.onChange(setCrewSeatWorktree(props.value, next));
            }}
          >
            <SelectTrigger
              size="lg"
              aria-label={seat ? gt("{seat} worktree", { seat }) : gt("New seat worktree")}
            >
              <SelectValue>
                {options?.worktrees.find(({ path }) => path === workspace.worktreePath)?.branch ??
                  (workspace.worktreePath || gt("Choose worktree"))}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {(options?.worktrees ?? []).map((worktree) => (
                <SelectItem key={worktree.path} value={worktree.path}>
                  <span className="grid gap-0.5">
                    <span>{worktree.branch}</span>
                    <span className="text-xs text-muted-foreground">{worktree.path}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      ) : null}
    </div>
  );
}

function CrewSeatRuntimeFields(props: CrewSeatEditorProps & { environmentId: EnvironmentId }) {
  const gt = useGT();
  const messages = useMessages();
  const localProviders = useAtomValue(serverEnvironment.providersValueAtom(props.environmentId));
  const providers = props.value.host ? (props.hostProviders ?? []) : (localProviders ?? []);
  // A custom member runs on a model and level the project's lists allow; a persona keeps its own,
  // so its pickers stay whole (the server checks a persona seat whose model or level was changed).
  const custom = props.value.agentId === CUSTOM_AGENT;
  const memberModels = custom ? props.memberModels : null;
  const memberReasoning = custom ? props.memberReasoning : null;
  const choices = providers.flatMap((provider) => {
    if (
      !(
        provider.enabled &&
        provider.installed &&
        provider.status === "ready" &&
        provider.availability !== "unavailable" &&
        provider.models.length > 0
      )
    )
      return [];
    const models = provider.models.filter((model) =>
      isCrewMemberModelChecked(memberModels, {
        instanceId: provider.instanceId,
        model: model.slug,
      }),
    );
    return models.length === 0 ? [] : [{ ...provider, models }];
  });
  const entries = deriveProviderInstanceEntries(choices);
  const value = resolvedCrewSeatDraft(props.value, props.runtime);
  const selection = value.modelSelection;
  const provider = providers.find(({ instanceId }) => instanceId === selection?.instanceId);
  const model = provider?.models.find(({ slug }) => slug === selection?.model);
  const activeProvider = selection?.instanceId ?? choices[0]?.instanceId;
  const offered = choices.find(({ instanceId }) => instanceId === activeProvider);
  const reasoning = crewReasoningDescriptor(model);
  const reasoningValue =
    selection?.options?.find(({ id }) => id === reasoning?.id)?.value ??
    getProviderOptionCurrentValue(reasoning);
  const reasoningChoices = crewReasoningChoicesFor(reasoning, provider, memberReasoning, messages);
  const mode = CREW_ACCESS_OPTIONS.find(({ value: mode }) => mode === value.runtimeMode);
  const accessOptions = crewSeatAccessOptions(provider?.driver);
  const seat = props.value.seat;
  const providerEntry = entries.find((entry) => entry.instanceId === activeProvider);
  return (
    <div className="grid grid-cols-1 min-[400px]:grid-cols-2 gap-x-3 gap-y-4">
      <div className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
        <span>
          <T>Provider</T>
        </span>
        <Select
          value={activeProvider ?? null}
          onOpenChange={props.onMenuOpenChange}
          disabled={props.disabled || choices.length === 0}
          onValueChange={(instanceId) => {
            const nextProvider = choices.find((candidate) => candidate.instanceId === instanceId);
            const nextModel =
              nextProvider?.models.find((candidate) => candidate.slug === selection?.model) ??
              nextProvider?.models[0];
            if (nextProvider && nextModel)
              props.onChange(
                withEligibleCrewReasoning(
                  chooseCrewHarness(value, nextProvider, nextModel),
                  nextProvider,
                  nextModel,
                  memberReasoning,
                ),
              );
          }}
        >
          <SelectTrigger
            size="lg"
            aria-label={seat ? gt("{seat} provider", { seat }) : gt("New seat provider")}
          >
            <SelectValue>
              <span className="flex min-w-0 items-center gap-2">
                {providerEntry ? (
                  <ProviderInstanceIcon
                    driverKind={providerEntry.driverKind}
                    displayName={providerEntry.displayName}
                    acpRegistryIconUrl={providerEntry.acpRegistryIconUrl}
                    iconClassName="size-4"
                  />
                ) : null}
                {providerEntry?.displayName ?? gt("Choose provider")}
              </span>
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {entries.map((entry) => (
              <SelectItem key={entry.instanceId} value={entry.instanceId}>
                <span className="flex min-w-0 items-center gap-2">
                  <ProviderInstanceIcon
                    driverKind={entry.driverKind}
                    displayName={entry.displayName}
                    acpRegistryIconUrl={entry.acpRegistryIconUrl}
                    iconClassName="size-4"
                  />
                  <span className="truncate">{entry.displayName}</span>
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <div className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
        <span>
          <T>Model</T>
        </span>
        <Select
          value={selection?.model ?? null}
          onOpenChange={props.onMenuOpenChange}
          disabled={
            props.disabled || !choices.some((candidate) => candidate.instanceId === activeProvider)
          }
          onValueChange={(slug) => {
            const nextModel = offered?.models.find((candidate) => candidate.slug === slug);
            if (offered && nextModel)
              props.onChange(
                withEligibleCrewReasoning(
                  chooseCrewHarness(value, offered, nextModel),
                  offered,
                  nextModel,
                  memberReasoning,
                ),
              );
          }}
        >
          <SelectTrigger
            size="lg"
            aria-label={seat ? gt("{seat} model", { seat }) : gt("New seat model")}
          >
            <SelectValue>
              {model?.name.replace(/^Claude\s+/u, "") ?? selection?.model ?? gt("Choose model")}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {(offered?.models ?? []).map((entry) => (
              <SelectItem key={entry.slug} value={entry.slug}>
                {entry.name.replace(/^Claude\s+/u, "")}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      {props.value.agentId !== CUSTOM_AGENT ? (
        <p className="col-span-full text-xs text-muted-foreground">
          {props.value.modelSelection === undefined && props.value.runtimeMode === undefined ? (
            <T>
              Using defaults from{" "}
              <Var>{describeSeatAgent(props.agents, props.value.agentId, messages)}</Var>.
            </T>
          ) : (
            <T>
              Based on <Var>{describeSeatAgent(props.agents, props.value.agentId, messages)}</Var>.
            </T>
          )}
        </p>
      ) : null}
      <div className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
        <span>
          <T>Reasoning</T>
        </span>
        <Select
          value={reasoningValue === undefined ? null : String(reasoningValue)}
          onOpenChange={props.onMenuOpenChange}
          disabled={props.disabled || !selection || reasoningChoices.length === 0}
          onValueChange={(next) => {
            if (selection && reasoning && next && reasoningChoices.some(({ id }) => id === next))
              props.onChange({
                ...value,
                modelSelection: setCrewReasoning(
                  selection,
                  reasoning,
                  reasoning.type === "boolean" ? next === "true" : next,
                ),
              });
          }}
        >
          <SelectTrigger
            size="lg"
            aria-label={seat ? gt("{seat} reasoning", { seat }) : gt("New seat reasoning")}
          >
            <SelectValue>
              {reasoningChoices.find(({ id }) => id === String(reasoningValue))?.label ??
                (selection?.model === props.runtime?.modelSelection.model
                  ? props.runtime?.reasoning
                  : undefined) ??
                (selection ? gt("Provider default") : gt("Choose model first"))}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {reasoningChoices.map((choice) => (
              <SelectItem key={choice.id} value={choice.id}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <div className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
        <span>
          <T>Access</T>
        </span>
        <Select
          value={value.runtimeMode ?? (value.agentId === CUSTOM_AGENT ? null : "persona-default")}
          onOpenChange={props.onMenuOpenChange}
          disabled={props.disabled}
          onValueChange={(next) => {
            if (next === "persona-default") {
              const { runtimeMode: _runtimeMode, ...inherited } = props.value;
              props.onChange(inherited);
              return;
            }
            const option = accessOptions.find(({ value }) => value === next);
            if (option) props.onChange({ ...props.value, runtimeMode: option.value });
          }}
        >
          <SelectTrigger
            size="lg"
            aria-label={seat ? gt("{seat} access", { seat }) : gt("New seat access")}
          >
            <SelectValue>
              {value.agentId !== CUSTOM_AGENT && props.value.runtimeMode === undefined
                ? props.runtime
                  ? seatAccessLabel(props.runtime, messages)
                  : gt("Persona default")
                : ((mode ? messages(mode.label) : undefined) ??
                  (props.runtime ? seatAccessLabel(props.runtime, messages) : undefined) ??
                  gt("Choose access"))}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {value.agentId !== CUSTOM_AGENT ? (
              <SelectItem value="persona-default">
                <T>Persona default</T>
              </SelectItem>
            ) : null}
            {accessOptions.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                <span className="grid gap-0.5">
                  <span>{messages(option.label)}</span>
                  <span className="text-xs text-muted-foreground">
                    {messages(option.description)}
                  </span>
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
    </div>
  );
}

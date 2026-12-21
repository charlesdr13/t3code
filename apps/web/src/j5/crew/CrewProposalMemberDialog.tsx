import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { msg, T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { failureText } from "@t3tools/client-runtime/j5/sharing";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import type {
  CrewMemberModels,
  CrewProposalPreviewResponse,
  CrewMemberReasoning,
  CrewWorkspaceOptions,
} from "@t3tools/contracts/j5";
import { useEffect, useEffectEvent, useState, type RefObject } from "react";
import { m } from "~/i18n/messages";

import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { previewCrewProposal } from "./crewProposalsClient";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogPanel,
  DialogPopup,
} from "../../components/ui/dialog";
import { useAtomCommand } from "../../state/use-atom-command";
import { agentPersonaEnvironment } from "../agents/agentPersonaAtoms";
import {
  CUSTOM_AGENT,
  crewMemberInstructions,
  crewProposalRoster,
  type CrewProposalRow,
} from "./crewProposalDraft";
import { CrewSeatEditor } from "./CrewSeatEditor";
import { chooseCrewSeatPersona, type CrewSeatDraft } from "./crewSeatRuntime";
import { serverLabel } from "../serverLabel";
import { useCrewProposalPreview } from "./useCrewProposalPreview";

export function CrewProposalMemberDialog(props: {
  row: CrewProposalRow;
  returnFocus: RefObject<HTMLButtonElement | null>;
  rows: ReadonlyArray<CrewProposalRow>;
  proposalId: string;
  previewSeatName: string;
  environmentId: EnvironmentId | null;
  workspaceOptions?: CrewWorkspaceOptions | undefined;
  memberModels?: CrewMemberModels | undefined;
  memberReasoning?: CrewMemberReasoning | undefined;
  agents: ReadonlyArray<{ personaId: string; displayName: string }>;
  disabled: boolean;
  onClose: () => void;
  onSave: (value: CrewSeatDraft) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [value, setValue] = useState(props.row.value);
  const [machine, setMachine] = useState(value.host?.environmentId);
  const [options, setOptions] = useState<CrewProposalPreviewResponse | null>(null);
  const [destinationError, setDestinationError] = useState<string | null>(null);
  const projectId = value.host?.environmentId === machine ? value.host?.projectId : undefined;
  const selected =
    options?.hostOptions?.selected?.id === projectId ? options?.hostOptions?.selected : undefined;
  const machines = options?.machines ?? [];
  const projects = options?.hostOptions?.projects ?? [];
  const [personaInstructions, setPersonaInstructions] = useState<string | null>(null);
  const [seed, setSeed] = useState<Parameters<typeof crewMemberInstructions>[2]>(null);
  const [loadedPersona, setLoadedPersona] = useState<string | null>(null);
  const [personaError, setPersonaError] = useState<string | null>(null);
  const read = useAtomCommand(agentPersonaEnvironment.readAgentPersona, { reportFailure: false });
  const personaId = value.agentId;
  const custom = personaId === CUSTOM_AGENT;
  const loadingPersona = !custom && loadedPersona !== personaId;
  const currentDraft = useEffectEvent(() => value);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads destinations through the Captain's link even when a seat's current settings cannot resolve.
  useEffect(() => {
    if (!props.environmentId) return;
    let current = true;
    void previewCrewProposal(props.environmentId, {
      proposalId: props.proposalId,
      destinations: {
        ...(machine ? { environmentId: machine } : {}),
        ...(projectId ? { projectId } : {}),
      },
    }).then(
      (response) => {
        if (!current) return;
        setOptions(response);
        setDestinationError(null);
        const target = response.hostOptions?.selected;
        if (target && projectId === target.id)
          setValue((draft) =>
            draft.workspace
              ? draft
              : {
                  ...draft,
                  workspace: {
                    type: "worktree",
                    baseRef: target.workspace.currentBranch ?? "HEAD",
                  },
                },
          );
      },
      (cause: unknown) => {
        if (current)
          setDestinationError(
            failureText(cause, serverLabel(props.environmentId), m(msg("Runtime unavailable")), m),
          );
      },
    );
    return () => {
      current = false;
    };
  }, [machine, projectId, props.environmentId, props.proposalId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the chosen persona from the server whenever the choice changes, and drops a stale answer.
  useEffect(() => {
    if (custom || props.environmentId === null || personaError !== null) return;
    let current = true;
    const { instructions: extra, personaInstructions: edited } = currentDraft();
    void read({ environmentId: props.environmentId, input: { personaId } }).then(
      (result) => {
        if (!current) return;
        if (result._tag === "Failure") {
          const cause = squashAtomCommandFailure(result);
          setPersonaError(
            failureText(
              cause,
              serverLabel(props.environmentId),
              m(msg("Could not load persona.")),
              m,
            ),
          );
          return;
        }
        const instructions = result.value.definition.instructions;
        const text = edited ?? (extra ? `${instructions}\n\n${extra}` : instructions);
        setPersonaInstructions(instructions);
        setSeed({ text, instructions: extra, personaInstructions: edited });
        setValue((draft) => ({ ...draft, instructions: text }));
        setLoadedPersona(personaId);
        setPersonaError(null);
      },
      (cause: unknown) => {
        if (current)
          setPersonaError(
            failureText(
              cause,
              serverLabel(props.environmentId),
              m(msg("Could not load persona.")),
              m,
            ),
          );
      },
    );
    return () => {
      current = false;
    };
  }, [custom, personaId, props.environmentId, read, personaError]);

  const { personaInstructions: _edited, ...rest } = value;
  const saved: CrewSeatDraft = {
    ...rest,
    ...crewMemberInstructions(value.instructions, personaInstructions, seed),
  };
  const roster = crewProposalRoster(
    [...props.rows.filter((row) => row.id !== props.row.id), { ...props.row, value: saved }],
    messages,
  );
  const error = roster.errors.get(props.row.id);
  // Runtime defaults can be repaired independently of invalid names, instructions, or workspaces.
  // Only the card's complete roster preview can authorize approval.
  const seats = [
    {
      seat: props.previewSeatName,
      agentId: custom ? null : personaId,
      reason: "Member runtime preview",
      ...(value.host ? { host: value.host } : {}),
      workspace: value.host && value.workspace ? value.workspace : { type: "shared" as const },
      ...(value.modelSelection ? { modelSelection: value.modelSelection } : {}),
      ...(value.runtimeMode ? { runtimeMode: value.runtimeMode } : {}),
      ...(custom ? { instructions: "Crew member" } : {}),
    },
  ];
  const preview = useCrewProposalPreview(
    props.environmentId,
    props.proposalId,
    seats,
    props.disabled,
    machine === undefined ||
      (projectId !== undefined && selected?.id === projectId && value.workspace !== undefined),
  );
  const runtime = preview.runtimeSeats?.[0];
  const blocked =
    props.disabled ||
    loadingPersona ||
    personaError !== null ||
    (machine !== undefined && (!selected || selected.id !== projectId));

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <DialogPopup finalFocus={props.returnFocus} className="sm:max-w-xl" showCloseButton={false}>
        <div className="flex items-start justify-between gap-3 border-b border-border px-6 py-5">
          <div>
            <DialogPrimitive.Title className="text-base font-medium">
              {props.row.original === null ? <T>Add member</T> : <T>Edit member</T>}
            </DialogPrimitive.Title>
            <DialogPrimitive.Description className="mt-1 text-xs text-muted-foreground">
              {props.row.original === null ? (
                <T>Define a new member for the proposed Crew.</T>
              ) : (
                <T>Update this member in the proposed Crew.</T>
              )}
            </DialogPrimitive.Description>
          </div>
          <DialogClose
            aria-label={gt("Close", { $context: "verb, closes the crew member dialog" })}
            render={<Button size="icon-xs" variant="ghost" />}
          >
            <XIcon />
          </DialogClose>
        </div>
        <DialogPanel>
          {machines.length || machine ? (
            <div className="mb-4 grid min-w-0 grid-cols-1 gap-3 min-[400px]:grid-cols-2">
              <div className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
                <span>
                  <T>Machine</T>
                </span>
                <Select
                  value={machine ?? "local"}
                  disabled={props.disabled}
                  onValueChange={(next) => {
                    if (!next) return;
                    const target = machines.find(
                      (entry) => entry.environmentId === next,
                    )?.environmentId;
                    setMachine(target);
                    setDestinationError(null);
                    setOptions((previous) => {
                      if (!previous) return null;
                      const { hostOptions: _old, ...rest } = previous;
                      return rest;
                    });
                    setValue(
                      ({
                        host: _host,
                        modelSelection: _selection,
                        workspace: _workspace,
                        ...draft
                      }) => ({
                        ...draft,
                        ...(target ? {} : { workspace: { type: "shared" as const } }),
                      }),
                    );
                  }}
                >
                  <SelectTrigger size="lg" aria-label={gt("Machine")}>
                    <SelectValue>
                      {machine
                        ? (machines.find((entry) => entry.environmentId === machine)?.label ??
                          machine)
                        : gt("Captain’s machine")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    <SelectItem value="local">
                      <T>Captain’s machine</T>
                    </SelectItem>
                    {machines.map(({ environmentId, label }) => (
                      <SelectItem key={environmentId} value={environmentId}>
                        {label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              {machine ? (
                <div className="grid min-w-0 gap-1.5 text-xs text-muted-foreground">
                  <span>
                    <T>Project</T>
                  </span>
                  <Select
                    value={projectId ?? null}
                    disabled={props.disabled || !projects.length}
                    onValueChange={(next) => {
                      const project = projects.find(({ id }) => id === next);
                      if (!project) return;
                      setValue(({ workspace: _workspace, modelSelection: _model, ...draft }) => ({
                        ...draft,
                        host: { environmentId: machine, projectId: project.id },
                      }));
                    }}
                  >
                    <SelectTrigger size="lg" aria-label={gt("Project")}>
                      <SelectValue>
                        {projects.find(({ id }) => id === projectId)?.title ??
                          projectId ??
                          (options?.hostOptions
                            ? projects.length
                              ? gt("Choose a project")
                              : gt("No projects yet")
                            : gt("Loading…"))}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {projects.map(({ id, title }) => (
                        <SelectItem key={id} value={id}>
                          {title}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}
            </div>
          ) : null}
          {destinationError ? (
            <p role="alert" className="mb-3 text-xs text-destructive">
              {destinationError}
            </p>
          ) : null}
          {!machine || selected ? (
            <CrewSeatEditor
              value={value}
              environmentId={props.environmentId}
              agents={props.agents}
              runtime={runtime}
              hostProviders={selected?.providers}
              workspaceOptions={
                machine ? selected?.workspace : (props.workspaceOptions ?? preview.workspaceOptions)
              }
              memberModels={machine ? selected?.models : props.memberModels}
              memberReasoning={machine ? selected?.reasoning : props.memberReasoning}
              disabled={props.disabled}
              loadingInstructions={loadingPersona}
              onChange={setValue}
              onMenuOpenChange={() => undefined}
              onPersonaChange={(agentId) => {
                setPersonaInstructions(null);
                setSeed(null);
                setLoadedPersona(null);
                setPersonaError(null);
                const agent = props.agents.find((agent) => agent.personaId === agentId);
                setValue((draft) => ({
                  ...chooseCrewSeatPersona(draft, agentId),
                  ...(agent ? { seat: agent.displayName, instructions: "" } : {}),
                }));
              }}
            />
          ) : null}
          {personaInstructions !== null &&
          value.instructions.trim() !== personaInstructions.trim() ? (
            <Button
              className="mt-2"
              size="xs"
              type="button"
              variant="link"
              disabled={props.disabled}
              onClick={() => setValue((draft) => ({ ...draft, instructions: personaInstructions }))}
            >
              <T>Reset to persona text</T>
            </Button>
          ) : null}
          {loadingPersona && !personaError ? (
            <p className="mt-3 text-xs text-muted-foreground" role="status">
              <T>Loading persona instructions…</T>
            </p>
          ) : null}
          {personaError ? (
            <div className="mt-3 space-y-2">
              <p className="text-xs text-destructive" role="alert">
                {personaError}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setPersonaError(null);
                }}
              >
                <T>Retry persona</T>
              </Button>
            </div>
          ) : null}
          {error ? (
            <p className="mt-3 text-xs text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          {preview.error ? (
            <p className="mt-3 text-xs text-destructive" role="alert">
              {preview.error}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <p className="mr-auto text-xs text-muted-foreground">
            <T>Changes apply to the proposal. Nobody starts yet.</T>
          </p>
          <Button size="lg" variant="outline" onClick={props.onClose}>
            <T>Cancel</T>
          </Button>
          <button
            type="button"
            className="inline-flex h-9 shrink-0 items-center justify-center rounded-md border border-foreground bg-foreground px-3 text-xs font-medium text-background hover:bg-foreground/90 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
            disabled={blocked || error !== undefined || runtime === undefined}
            onClick={() => props.onSave(saved)}
          >
            {props.row.original === null ? <T>Add member</T> : <T>Save changes</T>}
          </button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

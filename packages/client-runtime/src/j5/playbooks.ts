import {
  PLAYBOOK_MAX_BYTES,
  PLAYBOOK_MAX_STEPS,
  PLAYBOOK_NAME_PATTERN,
  type PlaybookProgress,
} from "@t3tools/contracts/j5";
import type {
  AgentPersonaCreateInput,
  AgentPersonaDefinitionView,
  AgentPersonaEditInput,
  CommandId,
  MessageId,
  ModelSelection,
  OrchestrationV2AgentPersonaCatalog,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import {
  PLAYBOOK_MENTION_PREFIX,
  playbookMentionReplacement,
} from "@t3tools/shared/j5/agentMention";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import {
  CHECKPOINT_AUTHOR_GUIDANCE,
  CHECKPOINT_PLAYBOOK_AUTHOR_INSTRUCTIONS,
  LEGACY_PLAYBOOK_AUTHOR_INSTRUCTIONS,
  PREVIOUS_PLAYBOOK_AUTHOR_INSTRUCTIONS,
} from "./playbookAuthorLegacy.ts";
import { defaultAgentPersonaModelRoute } from "./agentPersonas.ts";
import type { StartThreadTurnInput } from "../operations/commands.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "../state/shell.ts";

export const PLAYBOOK_AUTHOR_ID = "playbook-author";
/** What a person asks Playbook Author first; mobile prefills it in a new chat. */
export const PLAYBOOK_AUTHOR_PROMPT =
  "Help me create a playbook, available across all projects and worktrees in this environment. Show me the full YAML and wait for my approval before saving it with j5_playbook. Start by asking what I want it to accomplish.";
const PLAYBOOK_FOLDER_OVERRIDE_WARNING =
  "The library copy hides later updates from the team folder. Removing the library copy restores the team version.";
const PLAYBOOK_AUTHOR_INSTRUCTIONS = `You are Playbook Author. Help the user turn a repeatable task into a small, clear agent-led playbook shared across this environment.

1. Start by asking what the playbook should accomplish. Clarify the desired result, inputs, constraints, and evidence of success one focused question at a time. Use details already provided instead of asking again.
2. Inspect existing definitions with j5_playbook's list and read actions, and relevant workspace guidance. Propose the smallest useful sequence of steps, then show the complete YAML draft in chat. Preserve stable step IDs when editing. Name the destination and wait for explicit approval of that exact draft in a new chat message before saving or writing any file. Show revised YAML and ask again after any change. If the user cancels or wants a draft, end with the draft in chat.
3. After approval, save with j5_playbook({action: "save", name, yaml}) to the environment library by default. Only an environment Owner can authorize that save. Use the save tool for shared definitions. Direct file writes are for workspace-only playbooks explicitly requested by the user. If the tool returns owner_required, leave the full draft in chat and explain that an Owner needs to approve and save it. Do the same if the tool is unavailable, with the actual reason. Pass expectedDigest from its read when editing a library definition. For a team-folder playbook, include this warning with the draft. ${PLAYBOOK_FOLDER_OVERRIDE_WARNING} After approval, pass overrideFolder: true without expectedDigest to create the same-named library copy. When the user explicitly requests a workspace-only playbook, use .j5/playbooks/<name>.yaml in this thread's workspace under ordinary workspace write access and only after draft approval. Edit existing workspace playbooks in their file. The name must be lowercase letters, digits, and hyphens, starting with a letter, such as release-review; put the human-readable name in title. Use YAML 1.2 with title, description, and steps. Each step has a unique stable id, a title, and a non-empty prompt. ${CHECKPOINT_AUTHOR_GUIDANCE}A step may add persona, the id of the persona required to perform the step; call j5_list_personas before writing one, and leave it off steps the user doesn't assign. Use 1–${PLAYBOOK_MAX_STEPS} steps, no YAML aliases, and at most ${PLAYBOOK_MAX_BYTES / 1024} KiB. For example:

title: Review a change
description: Inspect a change and report evidence.
steps:
  - id: inspect
    title: Inspect
    prompt: Read the change, check its intended behavior, and record findings with evidence.
  - id: report
    title: Report
    persona: reviewer
    prompt: Summarize findings, checks performed, and remaining uncertainty.

Each prompt tells the same agent what work to do, what evidence to retain, and when to advance.
4. List playbooks with j5_playbook in this thread after writing. Fix issues in the definition you are authoring and repeat until it is listed without an issue. If a same-named workspace playbook is listed instead, explain that it overrides the library copy here; do not modify an unrelated local file. A successful environment save receipt confirms publication. Tell the user about any warnings, such as a persona that is missing or turned off. If the tool is unavailable, state that runtime validation is still unverified.
5. Report the playbook name, saved destination, purpose, and steps. Say Environment library or the workspace file path; do not invent an absolute server path. Explain that the user can inspect it in Settings → Agent Setup and send /playbook <name> when ready to run it.

Stay within authoring and validation. Start a run only when the user explicitly asks. Make changes needed for the playbook; leave unrelated workspace files alone.`;

/** Install once in the selected environment; subsequent launches retain the user's edits. */
export async function ensurePlaybookAuthor(input: {
  providers: ReadonlyArray<ServerProvider>;
  readCatalog: () => Promise<OrchestrationV2AgentPersonaCatalog>;
  createPersona: (definition: AgentPersonaCreateInput) => Promise<unknown>;
  readDefinition?: (personaId: string) => Promise<AgentPersonaDefinitionView>;
  editPersona?: (input: AgentPersonaEditInput) => Promise<unknown>;
  resolve?: MFunctionType;
}) {
  const resolve = input.resolve ?? mFallback;
  const findAuthor = async () =>
    (await input.readCatalog()).personas.find(({ personaId }) => personaId === PLAYBOOK_AUTHOR_ID);
  let persona = await findAuthor();
  if (!persona) {
    // Workspace-writing personas currently require the Codex sandbox policy.
    const modelRoute = defaultAgentPersonaModelRoute(
      input.providers.filter(({ driver }) => driver === "codex"),
    );
    if (!modelRoute)
      throw new Error(
        resolve(
          msg(
            "Playbook Author needs an authenticated Codex provider with an available model. Configure one in Settings → Providers for this environment.",
          ),
        ),
      );
    try {
      await input.createPersona({
        id: PLAYBOOK_AUTHOR_ID,
        displayName: "Playbook Author",
        // oxlint-disable-next-line t3code/no-untranslated-copy -- saved into the server's persona library, which every client and agent reads
        description: "Helps you design, write, and validate agent-led playbooks.",
        instructions: PLAYBOOK_AUTHOR_INSTRUCTIONS,
        access: "workspace-write",
        modelRoute,
      });
    } catch (cause) {
      // Another client can create it between our catalog read and create request.
      persona = await findAuthor();
      if (!persona) throw cause;
    }
    persona ??= await findAuthor();
  }
  if (!persona || persona.availability.status !== "available")
    throw new Error(
      resolve(
        msg(
          "Playbook Author is unavailable. Enable or restore it and check its model route in Settings → Agent Setup for this environment.",
        ),
      ),
    );
  if (persona.defaultAuthorityPolicy !== "workspace-write")
    throw new Error(
      resolve(
        msg(
          "Playbook Author needs Workspace write authority to save YAML. Update it in Settings → Agent Setup for this environment.",
        ),
      ),
    );
  // Update only exact stock instructions across previously shipped versions,
  // using the existing digest guard so a concurrent human edit is never overwritten.
  const editable = persona.orderedEditable;
  if (editable && input.readDefinition && input.editPersona) {
    const definition = await input.readDefinition(PLAYBOOK_AUTHOR_ID);
    if (
      definition.instructions === LEGACY_PLAYBOOK_AUTHOR_INSTRUCTIONS ||
      definition.instructions === PREVIOUS_PLAYBOOK_AUTHOR_INSTRUCTIONS ||
      definition.instructions === CHECKPOINT_PLAYBOOK_AUTHOR_INSTRUCTIONS
    ) {
      await input.editPersona({
        personaId: persona.personaId,
        expectedDigest: editable.definitionDigest,
        displayName: definition.displayName,
        description: definition.description,
        instructions: PLAYBOOK_AUTHOR_INSTRUCTIONS,
        access: "workspace-write",
        modelRoute: definition.models ?? definition.modelRoute,
      });
    }
  }
  return persona.availability.resolvedModelSelection;
}

/** Keep the persona and workspace together through the durable launch. */
export function playbookAuthorLaunch(input: {
  workspace: ReturnType<typeof playbookWorkspaces>[number];
  modelSelection: ModelSelection;
  commandId: CommandId;
  threadId: ThreadId;
  messageId: MessageId;
  createdAt: string;
}) {
  const { workspace, modelSelection, commandId, threadId, messageId, createdAt } = input;
  return {
    environmentId: workspace.environmentId,
    input: {
      commandId,
      threadId,
      createdAt,
      message: {
        messageId,
        role: "user",
        text: PLAYBOOK_AUTHOR_PROMPT,
        attachments: [],
      },
      modelSelection,
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      bootstrap: {
        createThread: {
          projectId: workspace.projectId,
          // oxlint-disable-next-line t3code/no-untranslated-copy -- a saved thread title, read by everyone on the server
          title: "Create playbook",
          modelSelection,
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          branch: workspace.branch,
          worktreePath: workspace.threadId ? workspace.workspaceRoot : null,
          createdAt,
          agentPersona: { personaId: PLAYBOOK_AUTHOR_ID },
        },
      },
    } satisfies StartThreadTurnInput,
  };
}

export function playbookWorkspaces(
  projects: ReadonlyArray<
    Pick<EnvironmentProject, "environmentId" | "id" | "title" | "workspaceRoot">
  >,
  threads: ReadonlyArray<
    Pick<
      EnvironmentThreadShell,
      "environmentId" | "id" | "projectId" | "title" | "worktreePath" | "branch" | "deletedAt"
    >
  >,
) {
  return projects.flatMap((project) => [
    {
      key: `${project.environmentId}:project:${project.id}`,
      environmentId: project.environmentId,
      projectId: project.id,
      threadId: null,
      title: project.title,
      workspaceRoot: project.workspaceRoot,
      branch: null,
    },
    ...threads
      .filter(
        (thread) =>
          thread.deletedAt === null &&
          thread.environmentId === project.environmentId &&
          thread.projectId === project.id &&
          thread.worktreePath !== null &&
          thread.worktreePath !== project.workspaceRoot,
      )
      .map((thread) => ({
        key: `${project.environmentId}:thread:${thread.id}`,
        environmentId: project.environmentId,
        projectId: project.id,
        threadId: thread.id,
        title: `${project.title} / ${thread.title}`,
        workspaceRoot: thread.worktreePath!,
        branch: thread.branch,
      })),
  ]);
}

/**
 * Expands a message that starts with `/playbook`. The name is the next word, lowercased, without
 * trailing punctuation or `.yaml` ("/playbook release, then make a crew" names `release`); text
 * after it stays as a separate paragraph. A word that isn't a valid name leaves the message as is.
 */
export function expandPlaybookPrompt(text: string): string {
  const command = /^\s*\/playbook(?!\S)[ \t]*/i.exec(text)?.[0];
  if (command === undefined) return text;
  const args = text.slice(command.length);
  const word = /^\S*/.exec(args)?.[0] ?? "";
  const name = word
    .replace(/[,.;:!?)]+$/, "")
    .replace(/\.ya?ml$/i, "")
    .toLowerCase();
  if (word && !PLAYBOOK_NAME_PATTERN.test(name)) return text;
  const request = word
    ? `Start playbook ${name}`
    : "List available playbooks and help me choose one to start.";
  const rest = args.slice(word.length).trim();
  return rest ? `${request.replace(/\.?$/, ".")}\n\n${rest}` : request;
}

/** Offer the playbook command only where its name picker can open. */
export function isPlaybookSlashCommandVisible(command: string, atMessageStart: boolean) {
  return command !== "playbook" || atMessageStart;
}

/**
 * `/playbook <query>` suggestions: exact name, then name prefix, then name or title substring. A row
 * shows the title and the description; the name, which the title repeats, is only inserted.
 */
export function matchPlaybookSuggestions(
  playbooks: ReadonlyArray<PlaybookSuggestionInput>,
  query: string,
) {
  const needle = query.trim().toLowerCase();
  const rank = ({ name, title }: { name: string; title: string }) => {
    const lower = name.toLowerCase();
    if (lower === needle) return 0;
    if (lower.startsWith(needle)) return 1;
    return lower.includes(needle) || title.toLowerCase().includes(needle) ? 2 : null;
  };
  return playbooks
    .flatMap((playbook) => {
      const order = playbook.issue ? null : rank(playbook);
      return order === null ? [] : [{ playbook, order }];
    })
    .sort((a, b) => a.order - b.order)
    .map(({ playbook }) => ({
      id: `playbook:${playbook.name}`,
      type: "playbook" as const,
      name: playbook.name,
      label: playbook.title || playbook.name,
      description: playbook.description,
    }));
}

type PlaybookSuggestionInput = {
  name: string;
  title: string;
  description: string;
  issue: { message: string } | null;
};
type PlaybookTriggerRange = { rangeStart: number; rangeEnd: number };

/** `@playbook:` and `/playbook` share one trigger kind; the text at `rangeStart` tells them apart. */
const isPlaybookMention = (text: string, trigger: PlaybookTriggerRange) =>
  text.startsWith(PLAYBOOK_MENTION_PREFIX, trigger.rangeStart);

/**
 * Picker rows for the shared playbook trigger. `/playbook` lists only valid playbooks. The
 * `@playbook:` form also lists invalid ones after the valid ones, with the error as description,
 * except a file whose name isn't a valid playbook name.
 */
export function playbookMenuItems(
  playbooks: ReadonlyArray<PlaybookSuggestionInput>,
  trigger: PlaybookTriggerRange & { query: string },
  text: string,
) {
  if (!isPlaybookMention(text, trigger)) return matchPlaybookSuggestions(playbooks, trigger.query);
  // A file whose name isn't a valid playbook name can't be mentioned, so it isn't offered.
  const mentionable = playbooks.filter(({ name }) => PLAYBOOK_NAME_PATTERN.test(name));
  // Rank invalid entries the same way by matching them as if valid, then show their error.
  const errors = new Map(
    mentionable.flatMap(({ name, issue }) => (issue ? [[name, issue.message] as const] : [])),
  );
  const invalid = matchPlaybookSuggestions(
    mentionable.flatMap((playbook) => (playbook.issue ? [{ ...playbook, issue: null }] : [])),
    trigger.query,
  ).map((item) => ({ ...item, description: errors.get(item.name) ?? "" }));
  return [...matchPlaybookSuggestions(mentionable, trigger.query), ...invalid];
}

/** The text that replaces the trigger range when a playbook row is picked. */
export function playbookSelectionText(text: string, trigger: PlaybookTriggerRange, name: string) {
  return isPlaybookMention(text, trigger) ? playbookMentionReplacement(name) : `/playbook ${name} `;
}

export function playbookRunStatus(status: PlaybookProgress["status"], resolve: MFunctionType) {
  return status === "active"
    ? resolve(msg("In progress", { $context: "Playbook run status" }))
    : status === "completed"
      ? resolve(msg("Completed", { $context: "Playbook run status" }))
      : resolve(msg("Cancelled", { $context: "Playbook run status" }));
}

export function presentPlaybook(run: PlaybookProgress, resolve: MFunctionType = mFallback) {
  const current = run.steps.find((step) => step.id === run.currentStepId);
  const position =
    run.position === null
      ? resolve(msg("Last step: {stepId}", { stepId: run.currentStepId }))
      : resolve(msg("Step {position} of {total}", { position: run.position, total: run.total }));
  const currentTitle = current?.title ?? run.currentStepId;
  return {
    headline: `${position} · ${currentTitle}`,
    flags: [
      run.waitingForApproval ? resolve(msg("Waiting for approval")) : null,
      run.blocked ? resolve(msg("Blocked")) : null,
    ].filter((flag) => flag !== null),
    holder: run.holderName ? resolve(msg("Held by {name}", { name: run.holderName })) : null,
    cancelReason:
      run.cancelReason === "owner_archived"
        ? resolve(msg("The owning conversation was archived."))
        : run.cancelReason === "owner_deleted"
          ? resolve(msg("The owning conversation was deleted."))
          : run.cancelReason === "agent_cancelled"
            ? resolve(msg("Cancelled by the playbook owner."))
            : (run.cancelReason ?? null),
    status: playbookRunStatus(run.status, resolve),
    position,
    currentTitle,
    revisionHistory: run.latestRevision
      ? resolve(
          run.latestRevision.basis === "asked"
            ? msg("Revisions: {count} · Latest change requested", { count: run.revisionCount ?? 1 })
            : msg("Revisions: {count} · Latest change approved", { count: run.revisionCount ?? 1 }),
        )
      : null,
    steps: run.steps.map((step, index) => {
      const state =
        step.id === run.currentStepId
          ? run.status === "active"
            ? "current"
            : "last"
          : run.position === null
            ? "available"
            : index + 1 < run.position
              ? "earlier"
              : "later";
      return {
        ...step,
        state,
        current: state === "current",
        label: resolve(
          {
            current: msg("Current", { $context: "Playbook step position" }),
            last: msg("Last position", { $context: "Playbook step position" }),
            available: msg("Available", { $context: "Playbook step position" }),
            earlier: msg("Earlier", { $context: "Playbook step position" }),
            later: msg("Later", { $context: "Playbook step position" }),
          }[state],
        ),
      } as const;
    }),
  };
}

/**
 * The progress bar's expanded state and picked run, by `environmentId:threadId`. The composer
 * unmounts the bar while a question or approval is pending; this lets it come back as it was.
 */
export interface PlaybookStagesView {
  readonly expanded: boolean;
  /** An earlier run the person picked; `null` follows the latest run. */
  readonly selectedRunId: string | null;
  /** The run the steps were expanded on; mobile's card keeps them expanded for that run only. */
  readonly expandedRunId?: string | null;
}

/**
 * Whether the steps show expanded for the active run: only the run they were opened on, so a run
 * that ends, or another that takes its place, even while the bar was away, folds them.
 */
export const stepsExpandedFor = (view: PlaybookStagesView, activeRunId: string | null) =>
  view.expanded && activeRunId !== null && view.expandedRunId === activeRunId;

const playbookStagesViews = new Map<string, PlaybookStagesView>();

export function playbookStagesView(key: string): PlaybookStagesView {
  return playbookStagesViews.get(key) ?? { expanded: false, selectedRunId: null };
}

export function rememberPlaybookStagesView(key: string, view: PlaybookStagesView) {
  playbookStagesViews.set(key, view);
}

/** The run the bar shows: the picked one while it is still listed, otherwise the latest. */
export function selectedPlaybookRun<Run extends { readonly runId: string }>(
  runs: ReadonlyArray<Run>,
  selectedRunId: string | null,
): Run | undefined {
  return runs.find((entry) => entry.runId === selectedRunId) ?? runs[0];
}

/** Picking the latest run clears the choice, so the bar follows the next run that starts. */
export function playbookRunSelection(
  runs: ReadonlyArray<{ readonly runId: string }>,
  runId: string,
): string | null {
  return runId === runs[0]?.runId ? null : runId;
}

/** Prioritize active runs within a fetched page without mutating the query's runs. */
export function sortPlaybookRuns(runs: ReadonlyArray<PlaybookProgress>) {
  return [...runs].sort(
    (a, b) =>
      Number(b.status === "active") - Number(a.status === "active") ||
      Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
}

/** A step's list label, with its persona when it names one: "1. Plan · planner". */
export function playbookStepLabel(
  step: { title: string; persona?: string; approval?: "required" },
  index: number,
  resolve: MFunctionType,
) {
  return `${index + 1}. ${step.title}${step.persona ? ` · ${step.persona}` : ""}${step.approval === "required" ? ` · ${resolve(msg("Approval required"))}` : ""}`;
}

import { PLAYBOOK_EXCHANGE_PREFIX } from "@t3tools/contracts/j5";
import { PlaybookDecisionButtons } from "./PlaybookDecisionButtons";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ProjectId,
  ThreadId,
  type EnvironmentId,
  type ServerProviderSkill,
} from "@t3tools/contracts";
import { resolveProviderSkillsForCwd } from "@t3tools/client-runtime/providerSkills";
import { MessageCopyButton } from "../../components/chat/MessageCopyButton";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useEnvironmentProviders } from "../../state/environments";
import { formatChatTimestampTooltip } from "../../timestampFormat";
import { scopedInboxItemKey } from "@t3tools/contracts/j5";
import { useAtomValue } from "@effect/atom-react";
import {
  answeredByLine,
  closedLine,
  askWaitsForServerLine,
  compareInboxItems,
  type HumanInboxAnswerAttempt,
  j5SourceNotice,
  keepForPersonScopes,
  mergeHumanInboxSources,
  nextKeptItems,
  type PresentedHumanInboxItem as HumanInboxItem,
  submitHumanInboxAnswer,
} from "@t3tools/client-runtime/j5/inbox";
import { spansMultipleEnvironments } from "@t3tools/client-runtime/j5/readSources";
import { shouldPreserveAssistantLineBreaks } from "@t3tools/shared/assistantInsights";
import { projectScriptCwd } from "@t3tools/shared/projectScripts";
import * as Cause from "effect/Cause";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  InboxIcon,
  RefreshCwIcon,
} from "lucide-react";
import { type SyntheticEvent, useEffect, useRef, useState } from "react";

import ChatMarkdown from "../../components/ChatMarkdown";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { ScrollArea } from "../../components/ui/scroll-area";
import { SidebarInset } from "../../components/ui/sidebar";
import type { ComposerPromptEditorHandle } from "../../components/ComposerPromptEditorTiptap";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../components/ui/tooltip";
import { isElectron } from "../../env";
import { m } from "../../i18n/messages";
import { randomUUID } from "../../lib/utils";
import { useProject } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { RelativeTime } from "../../components/RelativeTime";
import { RelativeAge } from "../RelativeAge";
import {
  AnswerAttachButton,
  AnswerAttachmentStrip,
  AnswerDropOverlay,
  type AnswerAttachmentsState,
  answerAttachmentInputHandlers,
  useAnswerAttachmentIntake,
  useAnswerAttachmentSupport,
  useAnswerAttachments,
  useAnswerUploads,
} from "./AnswerAttachments";
import { answerSendCallbacks, answerToDeliver, useAnswerSends } from "./answerSends";
import { answerHumanExchange } from "./humanInboxClient";
import {
  pruneInboxAnswerDrafts,
  setInboxAnswerText,
  useInboxAnswerTexts,
} from "./inboxAnswerDrafts";
import { AnswerErrorAlert } from "./AnswerErrorAlert";
import { InboxReplyEditor } from "./InboxReplyEditor";
import { J5RecordPanel } from "./J5RecordPanel";
import { OwnerAskAction } from "./OwnerAskAction";
import { PersonaBlockPanel } from "./personaBlock";
import { useScopedParticipantLabels } from "./ParticipantIdentitiesClient";
import { presentParticipantIdentity } from "@t3tools/client-runtime/j5/participantIdentity";
import { CrewRuntimeRequestsSection } from "../crew/CrewRuntimeRequestsSection";
import type { ScopedCrewRuntimeRequest } from "@t3tools/client-runtime/j5/crewInboxRequests";
import {
  refreshCrewRuntimeRequests,
  useCrewRuntimeRequests,
  useNativeQuestionInbox,
} from "../crew/crewRuntimeRequestsClient";
import { NativeQuestionInboxSection } from "./NativeQuestionInboxSection";
import { InboxAccessRequests } from "../sharing/IdentitySections";
import {
  ownedAccessRequestsAtom,
  ownedAccessRequestsIncompleteAtom,
  refreshOwnedIdentities,
} from "../sharing/identityManage";
import {
  CrewWorktreeCleanupSection,
  DecidedCleanupRow,
  useWorktreeCleanupInbox,
} from "./CrewWorktreeCleanupSection";
import { refreshWorktreeCleanups } from "./crewWorktreeCleanupClient";
import { minuteMs } from "../sharing/people.logic";
import { SuspendedPeopleSection, useSuspensionInbox } from "../sharing/SuspendedPeopleSection";
import {
  inboxSummary,
  worktreeCleanupKey,
  type ScopedWorktreeCleanup,
} from "@t3tools/client-runtime/j5/crewWorktreeCleanup";
import {
  answeredInboxQueryAtom,
  answeredInboxSourcesAtom,
  crewRuntimeRequestSourcesAtom,
  j5Environment,
  openInboxQueryAtom,
  openInboxSourcesAtom,
  refreshJ5Sources,
  suspendedPeopleQueryAtom,
  suspendedPeopleSourcesAtom,
} from "../state";
import { useLogicalProjects } from "../logicalProjects";
import { createVisibleRefreshHook } from "../useVisibleRefresh";
import { notifyHumanInboxChanged } from "./humanInboxRefresh";
import { j5Sharing, useConnectionAccess } from "../sharing/access";
import { armInboxThreadPanel, reachesAskingThreadPanel } from "./inboxThreadPanelState";
import { InboxWithThreadPanel } from "./InboxThreadPanel";
import { useSenderThread } from "./useSenderThread";
import { serverLabel } from "../serverLabel";

type HumanInboxAnswers = Readonly<Record<string, string>>;
type SenderLabels = ReadonlyMap<EnvironmentId, ReadonlyMap<string, string>>;
/** An item's project, by display name. */
type ProjectNameOf = (item: HumanInboxItem) => string;

const noLabels: ReadonlyMap<string, string> = new Map();
const NO_SKILLS: ReadonlyArray<ServerProviderSkill> = [];

function SenderName({
  item,
  senderLabels,
  className,
}: {
  readonly item: HumanInboxItem;
  readonly senderLabels: SenderLabels;
  readonly className?: string;
}) {
  const messages = useMessages();
  const sender = presentParticipantIdentity({
    participantId: item.senderId,
    participantLabels: senderLabels.get(item.environmentId) ?? noLabels,
    resolve: messages,
  });
  if (sender.tooltipParticipantId === null)
    return <span className={className}>{sender.label}</span>;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className={className} />}>{sender.label}</TooltipTrigger>
      <TooltipPopup>{sender.tooltipParticipantId}</TooltipPopup>
    </Tooltip>
  );
}

/** The reader's own name on an item's server, so "Priya answered" can read "You answered". */
function useOwnName(environmentId: EnvironmentId): string | null {
  const access = useConnectionAccess(environmentId);
  return access?.kind === "person" ? access.name : null;
}

/** The mark on an ask addressed to everyone who can write to the asking agent's thread (AC15). */
function ForEveryoneMark({ item }: { readonly item: HumanInboxItem }) {
  if (item.forEveryone !== true) return null;
  return (
    <>
      <span aria-hidden>·</span>
      <span className="shrink-0">
        <T context="an ask addressed to everyone who can write to the asking agent's thread">
          for everyone here
        </T>
      </span>
    </>
  );
}

const urgencyPresentation = {
  blocking: {
    label: msg("Blocking", { $context: "urgency badge on an ask: the agent cannot go on" }),
    variant: "destructive" as const,
  },
  soon: {
    label: msg("Soon", { $context: "urgency badge on an ask: an answer is wanted soon" }),
    variant: "warning" as const,
  },
  fyi: {
    label: msg("FYI", {
      $context: "urgency badge on an ask that needs no answer, short for 'for your information'",
    }),
    variant: "secondary" as const,
  },
};

function OpenThreadButton({
  item,
  environmentAvailable,
  onOpen,
}: {
  readonly item: HumanInboxItem;
  readonly environmentAvailable: boolean;
  readonly onOpen: (item: HumanInboxItem) => void;
}) {
  const gt = useGT();
  const available = environmentAvailable && item.senderThreadId !== null;
  return (
    <Button
      className="w-fit"
      disabled={!available}
      onClick={() => onOpen(item)}
      size="sm"
      title={
        available
          ? undefined
          : item.senderThreadId === null
            ? gt("The sender is no longer in the active roster.")
            : gt("No active environment is available.")
      }
      type="button"
      variant="ghost"
    >
      <T>Open thread</T>
      <ArrowUpRightIcon aria-hidden className="size-3.5" />
    </Button>
  );
}

/**
 * An agent's message, rendered as the sender's thread renders it. Its links open where they would
 * in that thread, in the thread's own right panel, which the Inbox then shows beside the asks.
 * Relative file links resolve against the sender's worktree, or the project's root once the sender
 * has left the roster; an ask with no thread here keeps links that need no panel.
 */
export function InboxMessage({
  item,
  agentLabel,
  expanded,
}: {
  readonly item: HumanInboxItem;
  readonly agentLabel: string;
  /** Whether the ask is open for reading; a collapsed ask loads nothing of its thread. */
  readonly expanded: boolean;
}) {
  const threadRef =
    item.senderThreadId === null
      ? null
      : scopeThreadRef(item.environmentId, ThreadId.make(item.senderThreadId));
  // A server that is down answers nothing, so only a connected one is asked.
  const sender = useSenderThread(threadRef, expanded && item.connected);
  const access = useConnectionAccess(item.environmentId);
  const operable = useAtomValue(
    j5Sharing.threadOperable(item.environmentId, threadRef?.threadId ?? null),
  );
  const panelRef =
    threadRef !== null && sender.known && reachesAskingThreadPanel(access, operable)
      ? threadRef
      : undefined;
  // The sender's project, which a move into another project changes after the ask was sent.
  const project = useProject(
    scopeProjectRef(item.environmentId, ProjectId.make(sender.projectId ?? item.projectId)),
  );
  const cwd = project
    ? projectScriptCwd({
        project: { cwd: project.workspaceRoot },
        worktreePath: sender.worktreePath,
      })
    : undefined;
  const navigate = useNavigate();
  const openArtifact = (path: string) =>
    void navigate({
      to: "/artifacts",
      search: {
        environmentId: item.environmentId,
        projectId: ProjectId.make(item.projectId),
        path,
      },
    });
  // The skills of the provider the sender runs on, so `$skill` names render as the thread's chips.
  const provider = useEnvironmentProviders()
    .get(item.environmentId)
    ?.find((candidate) => candidate.instanceId === sender.providerInstanceId);
  const skills = provider === undefined ? NO_SKILLS : resolveProviderSkillsForCwd(provider, cwd);
  const markdown = (text: string) => (
    <div className="group/inbox-message flex flex-col gap-1">
      <ChatMarkdown
        className="text-sm text-foreground/90"
        cwd={cwd}
        environmentId={item.environmentId}
        lineBreaks={shouldPreserveAssistantLineBreaks(text)}
        skills={skills}
        text={text}
        threadRef={panelRef}
        {...(panelRef === undefined ? { onOpenArtifact: openArtifact } : {})}
      />
      {/* Shown on hover, focus or a touch screen, as under a thread's agent reply. */}
      <div className="w-fit opacity-0 transition-opacity duration-200 pointer-coarse:opacity-100 focus-within:opacity-100 group-hover/inbox-message:opacity-100">
        <MessageCopyButton text={text} variant="ghost" />
      </div>
    </div>
  );
  // While the sender's thread loads, its links wait rather than open as an ask with no thread;
  // the text stays readable and selectable.
  const hold = (event: SyntheticEvent) => {
    if (!(event.target instanceof Element) || event.target.closest("a, button") === null) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const arm = sender.pending
    ? hold
    : panelRef === undefined
      ? undefined
      : () => armInboxThreadPanel({ ref: panelRef, agentLabel });
  return (
    // The context menu arms too: its items, "Open in integrated browser" among them, can come
    // from a native menu that sends no click.
    <div
      aria-busy={sender.pending || undefined}
      className="flex flex-col gap-4"
      onAuxClickCapture={sender.pending ? hold : undefined}
      onClickCapture={arm}
      onContextMenuCapture={arm}
    >
      {markdown(item.message)}
      {item.escalation === undefined ? null : <J5RecordPanel text={item.escalation.summary} />}
      {item.escalationElsewhere === undefined ? null : (
        <PersonaBlockPanel elsewhere={item.escalationElsewhere} />
      )}
      {item.personaDraft === undefined ? null : <J5RecordPanel text={item.personaDraft.summary} />}
      {item.followUps?.map((followUp) => (
        <div className="flex flex-col gap-1" key={followUp.messageId}>
          <p className="text-xs font-medium text-muted-foreground">
            <T context="heading over an agent's follow-up message on its ask">Follow-up</T>
          </p>
          {markdown(followUp.message)}
        </div>
      ))}
    </div>
  );
}

function OpenInboxItem({
  item,
  answer,
  answerText,
  attachments,
  pending,
  error,
  onOpenThread,
  senderLabels,
  projectNameOf,
  showEnvironment,
  closed,
}: {
  readonly item: HumanInboxItem;
  /**
   * The item closed while the person had typed into it, and stays with their words (AC17): who
   * answered, or that it is no longer open. `undefined` for an open item.
   */
  readonly closed?:
    | {
        readonly answered: { readonly answeredBy: string | null | undefined } | null;
        readonly answeredReadSinceClose: boolean;
      }
    | undefined;
  readonly answer: (item: HumanInboxItem, decision?: string) => void;
  readonly senderLabels: SenderLabels;
  readonly projectNameOf: ProjectNameOf;
  readonly answerText: string;
  readonly attachments: AnswerAttachmentsState;
  /** This ask's answer is being delivered; other asks stay answerable meanwhile. */
  readonly pending: boolean;
  readonly error: string | null;
  readonly showEnvironment: boolean;
  readonly onOpenThread: (item: HumanInboxItem) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const urgency = urgencyPresentation[item.urgency];
  const [expanded, setExpanded] = useState(false);
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const mayAnswer = useAtomValue(
    j5Environment.answerHumanExchange.permissionAtom(item.environmentId),
  );
  const canAnswer = item.sourceReady && mayAnswer;
  const ownName = useOwnName(item.environmentId);
  const closedText =
    closed === undefined ? null : closedLine({ ...closed, ownName, resolve: messages });
  const itemKey = scopedInboxItemKey(item);
  const editorRef = useRef<ComposerPromptEditorHandle>(null);
  const support = useAnswerAttachmentSupport(item.environmentId);
  useAnswerUploads(itemKey, item.environmentId, canAnswer && closed === undefined);
  const intake = useAnswerAttachmentIntake({
    answerKey: itemKey,
    support,
    onError: (message) => attachments.setError(itemKey, message),
  });
  const [dragActive, setDragActive] = useState(false);
  const addFiles = support === null || closedText !== null || pending ? null : intake.addFiles;
  const playbookDecision = item.exchangeId.startsWith(PLAYBOOK_EXCHANGE_PREFIX);
  const readiness = attachments.ready(itemKey, item.environmentId, intake.preparing);
  const waitingOn = "blocked" in readiness ? readiness.blocked : null;
  const sendable =
    canAnswer && closedText === null && answerToDeliver(answerText) !== null && waitingOn === null;
  const fileInput =
    addFiles === null ? null : answerAttachmentInputHandlers(addFiles, setDragActive);
  return (
    <li className="border-b border-border/70 last:border-b-0">
      <details
        className="group/details"
        onToggle={(event) => setExpanded(event.currentTarget.open)}
      >
        <summary className="flex cursor-pointer list-none items-start gap-3 px-1 py-4 outline-hidden marker:hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:gap-4 [&::-webkit-details-marker]:hidden">
          <Badge className="mt-0.5" variant={urgency.variant}>
            <span className="uppercase tracking-wide">{messages(urgency.label)}</span>
          </Badge>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <SenderName
                className="max-w-full truncate font-medium text-foreground/80"
                item={item}
                senderLabels={senderLabels}
              />
              <span aria-hidden>·</span>
              <span className="truncate">{projectNameOf(item)}</span>
              <ForEveryoneMark item={item} />
              {showEnvironment || !item.connected ? (
                <>
                  <span aria-hidden>·</span>
                  <span className="truncate">
                    {showEnvironment
                      ? item.connected
                        ? item.environmentLabel
                        : gt("{environment} (offline)", { environment: item.environmentLabel })
                      : item.connected
                        ? ""
                        : gt("offline", { $context: "the ask's environment is not connected" })}
                  </span>
                </>
              ) : null}
              {closed === undefined ? (
                <>
                  <span aria-hidden>·</span>
                  <Tooltip>
                    <TooltipTrigger
                      render={<time className="tabular-nums" dateTime={item.openedAt} />}
                    >
                      <T context="how long the ask has been open; the value is a relative age like '5m'">
                        open{" "}
                        <Var>
                          <RelativeAge timestamp={item.openedAt} fallback="" />
                        </Var>
                      </T>
                    </TooltipTrigger>
                    <TooltipPopup>
                      {formatChatTimestampTooltip(item.openedAt, timestampFormat)}
                    </TooltipPopup>
                  </Tooltip>
                </>
              ) : null}
            </div>
            <h2 className="mt-1 break-words text-pretty text-base font-semibold leading-snug text-foreground">
              {item.intent}
            </h2>
          </div>
          <ChevronRightIcon
            aria-hidden
            className="mt-1 size-4 shrink-0 text-muted-foreground transition-transform duration-150 group-open/details:rotate-90"
          />
        </summary>
        <div className="border-t border-border/50 px-1 pb-5 pt-4">
          <InboxMessage
            expanded={expanded}
            item={item}
            agentLabel={
              presentParticipantIdentity({
                participantId: item.senderId,
                participantLabels: senderLabels.get(item.environmentId) ?? noLabels,
                resolve: messages,
              }).label
            }
          />
          {closedText === null && !item.connected ? (
            // Read-only until its server is back; words typed earlier are kept for then.
            <p className="mt-4 text-sm text-muted-foreground">
              {askWaitsForServerLine(item.environmentLabel, messages)}
            </p>
          ) : (
            // The whole reply takes a dropped file, as the composer's whole form does.
            <div
              className="relative mt-4 flex flex-col gap-3"
              {...(fileInput === null
                ? {}
                : {
                    onDragEnter: fileInput.onDragEnter,
                    onDragOver: fileInput.onDragOver,
                    onDragLeave: fileInput.onDragLeave,
                    onDrop: fileInput.onDrop,
                  })}
            >
              {dragActive && fileInput !== null ? <AnswerDropOverlay /> : null}
              <div>
                {/* A collapsed ask mounts no editor: the Inbox can list many, and the words are stored. */}
                {expanded ? (
                  <InboxReplyEditor
                    ariaLabel={gt("Answer {intent}", { intent: item.intent })}
                    draftKey={itemKey}
                    editorRef={editorRef}
                    environmentId={item.environmentId}
                    onChange={(value) => setInboxAnswerText(itemKey, value)}
                    onPaste={fileInput?.onPaste}
                    onSubmit={() => {
                      if (!playbookDecision && sendable && !pending) answer(item);
                    }}
                    placeholder={
                      playbookDecision
                        ? gt("Optional reason for declining")
                        : gt("Type the answer exactly as it should be delivered")
                    }
                    readOnly={!canAnswer || closedText !== null}
                    value={answerText}
                  />
                ) : null}
              </div>
              <AnswerAttachmentStrip
                answerKey={itemKey}
                delivering={pending}
                environmentId={item.environmentId}
                error={attachments.error(itemKey)}
                intake={intake}
                support={support}
              />
              {/* As upstream's composer: the error shows, the words stay, and sending again retries. */}
              {error === null ? null : <AnswerErrorAlert message={error} />}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1">
                  <OpenThreadButton
                    environmentAvailable={item.connected}
                    item={item}
                    onOpen={onOpenThread}
                  />
                  {addFiles === null || !canAnswer ? null : (
                    <AnswerAttachButton
                      focusAnswer={() => editorRef.current?.focusAtEnd()}
                      onFiles={addFiles}
                    />
                  )}
                </div>
                {closedText !== null ? (
                  <p className="text-sm text-muted-foreground" data-j5-inbox="closed">
                    {closedText}
                  </p>
                ) : (
                  <div className="flex flex-wrap items-center justify-end gap-2">
                    <OwnerAskAction
                      disabled={!item.sourceReady || pending}
                      environmentId={item.environmentId}
                      item={item}
                      size="default"
                    />
                    {playbookDecision ? (
                      <PlaybookDecisionButtons
                        environmentId={item.environmentId}
                        exchangeId={item.exchangeId}
                        reason={answerText}
                        disabled={!canAnswer || pending || waitingOn !== null}
                        submit={(decision) => answer(item, decision)}
                      />
                    ) : (
                      <Button
                        disabled={!sendable || pending}
                        title={
                          canAnswer
                            ? (waitingOn ?? undefined)
                            : gt("This environment is unavailable or this connection is read-only.")
                        }
                        onClick={() => answer(item)}
                        type="button"
                      >
                        {pending
                          ? gt("Delivering…")
                          : gt("Answer", {
                              $context: "verb, button that sends the answer to an ask",
                            })}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </details>
    </li>
  );
}

function AnsweredShelf({
  items,
  cleanups,
  onOpenThread,
  senderLabels,
  projectNameOf,
  showEnvironment,
}: {
  readonly items: ReadonlyArray<HumanInboxItem>;
  /** Worktree cleanups that are decided and not shown in place. */
  readonly cleanups: ReadonlyArray<ScopedWorktreeCleanup>;
  readonly onOpenThread: (item: HumanInboxItem) => void;
  readonly senderLabels: SenderLabels;
  readonly projectNameOf: ProjectNameOf;
  readonly showEnvironment: boolean;
}) {
  const gt = useGT();
  if (items.length === 0 && cleanups.length === 0) return null;
  return (
    <details className="group/shelf border-t border-border pt-4">
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md py-2 text-sm font-medium text-muted-foreground outline-hidden marker:hidden hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          aria-hidden
          className="size-4 transition-transform duration-150 group-open/shelf:rotate-90"
        />
        <T context="heading of the Inbox shelf that lists asks already answered">Answered</T>
        <span className="tabular-nums text-muted-foreground/70">
          {items.length + cleanups.length}
        </span>
      </summary>
      <ol className="mt-1 divide-y divide-border/60 ps-6">
        {items.map((item) => {
          return (
            <li className="flex min-w-0 items-start gap-3 py-3" key={scopedInboxItemKey(item)}>
              <CheckCircle2Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm font-medium text-foreground/80">{item.intent}</p>
                <p className="mt-0.5 truncate text-xs text-muted-foreground">
                  <SenderName item={item} senderLabels={senderLabels} /> · {projectNameOf(item)}
                  {showEnvironment ? ` · ${item.environmentLabel}` : ""}
                  {item.forEveryone === true ? (
                    <>
                      {" · "}
                      {gt("for everyone here", {
                        $context:
                          "an ask addressed to everyone who can write to the asking agent's thread",
                      })}
                    </>
                  ) : (
                    ""
                  )}
                  {" · "}
                  {item.terminalAt ? (
                    <T context="when an ask was answered; the value is a relative time like '5m ago'">
                      answered{" "}
                      <Var>
                        <RelativeTime timestamp={item.terminalAt} />
                      </Var>
                    </T>
                  ) : (
                    gt("answered", { $context: "an ask in the Inbox's Answered shelf" })
                  )}
                  <AnsweredBy item={item} />
                </p>
              </div>
              <OpenThreadButton
                environmentAvailable={item.connected}
                item={item}
                onOpen={onOpenThread}
              />
            </li>
          );
        })}
        {cleanups.map((item) => (
          <DecidedCleanupRow
            item={item}
            key={worktreeCleanupKey(item)}
            showEnvironment={showEnvironment}
          />
        ))}
      </ol>
    </details>
  );
}

/** " · Priya answered", for an ask whose answerer the server names (AC16). */
function AnsweredBy({ item }: { readonly item: HumanInboxItem }) {
  const messages = useMessages();
  const line = answeredByLine(item.answeredBy, useOwnName(item.environmentId), messages);
  return line === null ? null : <> · {line}</>;
}

async function refreshHumanInboxes(environmentId?: EnvironmentId, force = false) {
  const options = { force, ...(environmentId === undefined ? {} : { environmentId }) };
  const results = await Promise.all([
    refreshJ5Sources(openInboxSourcesAtom, openInboxQueryAtom, options),
    refreshJ5Sources(answeredInboxSourcesAtom, answeredInboxQueryAtom, options),
    refreshCrewRuntimeRequests(environmentId),
    refreshWorktreeCleanups(environmentId),
    refreshJ5Sources(suspendedPeopleSourcesAtom, suspendedPeopleQueryAtom, options),
  ]);
  refreshOwnedIdentities(environmentId);
  const failed = results.flat().find((result) => result._tag === "Failure");
  if (failed?._tag === "Failure") throw Cause.squash(failed.cause);
}

const useInboxRefresh = createVisibleRefreshHook(() => {
  void refreshJ5Sources(openInboxSourcesAtom, openInboxQueryAtom);
});

export function HumanInboxPage() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const openSources = useAtomValue(openInboxSourcesAtom);
  const answeredSources = useAtomValue(answeredInboxSourcesAtom);
  const items = mergeHumanInboxSources(openSources);
  const answeredItems = mergeHumanInboxSources(answeredSources);
  const showEnvironment = spansMultipleEnvironments([...items, ...answeredItems]);
  const senderLabels = useScopedParticipantLabels(
    [...items, ...answeredItems].map((item) => ({
      environmentId: item.environmentId,
      participantId: item.senderId,
      connected: item.connected,
    })),
  );
  // The title the read carries stands in until the client's own project resolves.
  const projectOf = useLogicalProjects();
  const projectNameOf = (item: HumanInboxItem) =>
    projectOf(item.environmentId, item.projectId)?.displayName ?? item.projectTitle;
  const answers: HumanInboxAnswers = useInboxAnswerTexts((state) => state.byItemKey);
  const personScopes = JSON.stringify(
    openSources.sources.map((source) => [source.environmentId, source.data?.personId ?? null]),
  );
  const sends = useAnswerSends();
  // An item that closed while the person was answering it stays in place with their words. It is
  // kept in the render it closes in, so its open row is never unmounted and drawn again closed;
  // `closedWith` is the answered list as it was then, to tell a later read of it.
  const [retention, setRetention] = useState(() => ({
    openSources,
    items,
    answers,
    kept: new Map() as ReadonlyMap<string, HumanInboxItem>,
    closedWith: new Map() as ReadonlyMap<string, typeof answeredSources>,
  }));
  let { kept, closedWith } = retention;
  if (retention.openSources !== openSources || retention.answers !== answers) {
    kept = nextKeptItems({
      previous: retention.items,
      current: items,
      kept: retention.kept,
      answers,
      keyOf: scopedInboxItemKey,
    });
    closedWith = new Map(
      [...kept.keys()].map((key) => [key, retention.closedWith.get(key) ?? answeredSources]),
    );
    setRetention({ openSources, items, answers, kept, closedWith });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saved answers outlive the page, so a read showing their ask closed, here or while away, drops them.
  useEffect(() => {
    pruneInboxAnswerDrafts(openSources, new Set(kept.keys()));
  }, [openSources, kept]);
  const shownItems =
    kept.size === 0 ? items : [...items, ...kept.values()].toSorted(compareInboxItems);
  const answerAttachments = useAnswerAttachments();
  const answeredByKey = new Map(answeredItems.map((item) => [scopedInboxItemKey(item), item]));
  const closedOf = (item: HumanInboxItem) => {
    const key = scopedInboxItemKey(item);
    if (!kept.has(key)) return undefined;
    const answered = answeredByKey.get(key);
    const source = answeredSources.sources.find(
      (candidate) => candidate.environmentId === item.environmentId,
    );
    return {
      answered: answered === undefined ? null : { answeredBy: answered.answeredBy },
      answeredReadSinceClose:
        closedWith.get(key) !== answeredSources && source?.status === "ready" && !source.refreshing,
    };
  };
  const answerAttempts = useRef(new Map<string, HumanInboxAnswerAttempt>());
  useInboxRefresh();
  const runtimeRequests = useCrewRuntimeRequests();
  const runtimeSources = useAtomValue(crewRuntimeRequestSourcesAtom);
  const nativeQuestions = useNativeQuestionInbox();
  const cleanups = useWorktreeCleanupInbox();
  const accessRequests = useAtomValue(ownedAccessRequestsAtom);
  const accessRequestsIncomplete = useAtomValue(ownedAccessRequestsIncompleteAtom);
  const nowMinute = useNowMinute();
  const suspensions = useSuspensionInbox();
  const previousOpenItems = useRef(new Map<EnvironmentId, ReadonlySet<string>>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- an answered item leaving the open list rereads the answered list; it reacts to data arriving, not to a handler here.
  useEffect(() => {
    const next = new Map<EnvironmentId, ReadonlySet<string>>();
    for (const source of openSources.sources) {
      if (source.data === null) continue;
      const keys = new Set(
        source.data.items.map((item) =>
          scopedInboxItemKey({ ...item, environmentId: source.environmentId }),
        ),
      );
      const previous = previousOpenItems.current.get(source.environmentId);
      if (
        source.status === "ready" &&
        previous !== undefined &&
        [...previous].some((key) => !keys.has(key))
      ) {
        void refreshJ5Sources(answeredInboxSourcesAtom, answeredInboxQueryAtom, {
          environmentId: source.environmentId,
        });
      }
      next.set(source.environmentId, keys);
    }
    previousOpenItems.current = next;
  }, [openSources]);
  const loading =
    !openSources.isReady || openSources.sources.some((source) => source.status === "loading");
  const refreshing = [...openSources.sources, ...answeredSources.sources].some(
    (source) => source.refreshing,
  );
  const complete =
    openSources.isReady &&
    runtimeSources.isReady &&
    runtimeSources.sources.every(
      (source) => source.status === "ready" || source.status === "unsupported",
    ) &&
    openSources.sources.some((source) => source.status === "ready") &&
    openSources.sources.every(
      (source) => source.status === "ready" || source.status === "unsupported",
    );
  const notices = [
    ...new Set(
      [...openSources.sources, ...answeredSources.sources, ...runtimeSources.sources].flatMap(
        (source) => {
          const notice = j5SourceNotice(source, messages, "asks");
          return notice === null ? [] : [notice];
        },
      ),
    ),
  ];
  const refresh = async (environmentId?: EnvironmentId) => {
    await refreshHumanInboxes(environmentId, true);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- prunes answer attempts for scopes this person no longer has; render may not write refs.
  useEffect(() => {
    const keep = keepForPersonScopes(personScopes);
    for (const key of answerAttempts.current.keys())
      if (!keep(key)) answerAttempts.current.delete(key);
  }, [personScopes]);

  const answer = async (item: HumanInboxItem, decision?: string) => {
    const itemKey = scopedInboxItemKey(item);
    const message = decision ?? answerToDeliver(answers[itemKey] ?? "");
    const readiness = answerAttachments.ready(itemKey, item.environmentId);
    // A kept ask has closed (AC17); its words stay to read, not to send.
    if (message === null || !item.sourceReady || kept.has(itemKey) || "blocked" in readiness)
      return;
    await submitHumanInboxAnswer({
      item,
      message,
      attachments: readiness.attachments,
      attempts: answerAttempts.current,
      randomUUID,
      send: answerHumanExchange,
      refresh,
      notifyChanged: notifyHumanInboxChanged,
      server: serverLabel(item.environmentId),
      resolve: m,
      ...answerSendCallbacks(sends, itemKey, () => answerAttachments.delivered(itemKey)),
    });
  };

  const openCrewThread = (
    request: Pick<ScopedCrewRuntimeRequest, "environmentId" | "threadId">,
  ) => {
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(request.environmentId, request.threadId)),
    });
  };

  const openThread = (item: HumanInboxItem) => {
    if (!item.connected || item.senderThreadId === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        scopeThreadRef(item.environmentId, ThreadId.make(item.senderThreadId)),
      ),
    });
  };

  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <InboxWithThreadPanel>
        <WorkspacePageHeader electron={isElectron}>
          <WorkspaceBreadcrumb ariaLabel={gt("Inbox breadcrumb")}>
            <WorkspaceBreadcrumbItem current>
              <T>Inbox</T>
            </WorkspaceBreadcrumbItem>
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <ScrollArea className="min-h-0 flex-1">
          {/* Upstream's lane, so the Inbox takes Settings → Appearance → Chat width as a thread does. */}
          <main className="px-4 py-8 sm:px-8 sm:py-10">
            <div className="chat-content-lane">
              <div className="flex flex-wrap items-end justify-between gap-4 border-b border-border pb-5">
                <div>
                  <h1 className="text-balance text-2xl font-semibold tracking-tight">
                    <T>Inbox</T>
                  </h1>
                  <p className="mt-1 text-sm text-muted-foreground">
                    {loading && items.length === 0
                      ? gt("Loading questions waiting on you…")
                      : inboxSummary(
                          {
                            questions: items.length,
                            complete,
                            agentRequests: runtimeRequests.length + nativeQuestions.length,
                            worktreeCleanups: cleanups.openCount,
                            waitingToBeLetIn: accessRequests.reduce(
                              (sum, entry) => sum + entry.requests.length,
                              0,
                            ),
                            suspendedPeople: suspensions.people,
                          },
                          messages,
                        )}
                  </p>
                </div>
                <Button
                  aria-label={gt("Refresh inbox")}
                  disabled={refreshing}
                  onClick={() => void refresh().catch(() => undefined)}
                  size="sm"
                  type="button"
                  variant="ghost"
                >
                  <RefreshCwIcon aria-hidden className="size-4" />
                  <T context="verb, button that reloads the Inbox">Refresh</T>
                </Button>
              </div>

              {notices.length > 0 ? (
                <ul aria-live="polite" className="mt-4 space-y-1 text-sm text-muted-foreground">
                  {notices.map((notice) => (
                    <li key={notice}>{notice}</li>
                  ))}
                </ul>
              ) : null}

              {/* Wanted soon, so before the agents' questions. */}
              <InboxAccessRequests waiting={accessRequests} nowMs={minuteMs(nowMinute)} />
              <CrewRuntimeRequestsSection
                requests={runtimeRequests}
                projectNameOf={(request) =>
                  projectOf(request.environmentId, request.projectId)?.displayName
                }
                onOpenThread={openCrewThread}
              />
              <NativeQuestionInboxSection
                questions={nativeQuestions}
                onOpenThread={openCrewThread}
              />

              {complete &&
              !loading &&
              shownItems.length === 0 &&
              cleanups.inPlace.length === 0 &&
              accessRequests.length === 0 &&
              !accessRequestsIncomplete &&
              suspensions.items.length === 0 &&
              !suspensions.incomplete &&
              runtimeRequests.length === 0 &&
              nativeQuestions.length === 0 ? (
                <div className="flex min-h-56 flex-col items-center justify-center px-6 py-12 text-center">
                  <span className="flex size-10 items-center justify-center rounded-full bg-success/10 text-success">
                    <InboxIcon aria-hidden className="size-5" />
                  </span>
                  <h2 className="mt-4 text-base font-medium">
                    <T>Nothing is waiting on you</T>
                  </h2>
                  <p className="mt-1 max-w-sm text-sm leading-relaxed text-muted-foreground">
                    <T>New questions from agents will arrive here in urgency order.</T>
                  </p>
                </div>
              ) : (
                <ol className="divide-y divide-border/70">
                  {shownItems.map((item) => (
                    <OpenInboxItem
                      closed={closedOf(item)}
                      answer={answer}
                      answerText={answers[scopedInboxItemKey(item)] ?? ""}
                      attachments={answerAttachments}
                      item={item}
                      key={scopedInboxItemKey(item)}
                      onOpenThread={openThread}
                      pending={sends.isPending(scopedInboxItemKey(item))}
                      error={sends.errorOf(scopedInboxItemKey(item))}
                      senderLabels={senderLabels}
                      projectNameOf={projectNameOf}
                      showEnvironment={showEnvironment}
                    />
                  ))}
                </ol>
              )}

              <SuspendedPeopleSection items={suspensions.items} />

              <CrewWorktreeCleanupSection
                errors={cleanups.errors}
                items={cleanups.inPlace}
                onAnswer={cleanups.answer}
                pendingKey={cleanups.pendingKey}
                showEnvironment={showEnvironment}
              />

              <AnsweredShelf
                cleanups={cleanups.shelf}
                items={answeredItems}
                onOpenThread={openThread}
                senderLabels={senderLabels}
                projectNameOf={projectNameOf}
                showEnvironment={showEnvironment}
              />
            </div>
          </main>
        </ScrollArea>
      </InboxWithThreadPanel>
    </SidebarInset>
  );
}

import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { type AgentSessionListItem, type EnvironmentId, type ProjectId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { HistoryIcon } from "lucide-react";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { agentSessionImport, agentSessionListForProject } from "~/state/agentSessions";
import { useEnvironmentQuery } from "~/state/query";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { CommandPaletteActionItem } from "../CommandPalette.logic";
import { CommandPaletteContent } from "../CommandPaletteContent";
import { CommandPaletteResults } from "../CommandPaletteResults";
import { CommandDialog, CommandDialogPopup } from "../ui/command";
import { toastManager } from "../ui/toast";
import { ITEM_ICON_CLASS } from "../CommandPalette.logic";

/** `/resume`: lists this project's past Claude Code and Codex CLI sessions and continues one as a T3 thread. */
export function ComposerResumeDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly onClose: () => void;
}) {
  const { environmentId, projectId, onClose } = props;
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const importSession = useAtomCommand(agentSessionImport, { reportFailure: false });
  const list = useEnvironmentQuery(
    agentSessionListForProject({ environmentId, input: { projectId } }),
    m,
  );
  const [now] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [highlightedItemValue, setHighlightedItemValue] = useState<string | null>(null);

  const providerLabel = (provider: AgentSessionListItem["provider"]) =>
    provider === "claudeAgent" ? gt`Claude Code` : provider === "codex" ? gt`Codex` : gt`Pi`;
  const open = async (session: AgentSessionListItem) => {
    let threadId = session.threadId;
    if (threadId === null) {
      const result = await importSession({
        environmentId,
        input: {
          projectId,
          only: { provider: session.provider, providerSessionId: session.providerSessionId },
        },
      });
      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Could not resume session`,
          description: errorDisplayMessage(result.cause, m) ?? gt`An error occurred.`,
        });
        return;
      }
      if (result.value.threadId === undefined) {
        toastManager.add({
          type: "error",
          title: gt`Could not resume session`,
          description: gt`This session can no longer be imported.`,
        });
        return;
      }
      threadId = result.value.threadId;
    }
    onClose();
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams({ environmentId, threadId }),
    });
  };

  const needle = query.trim().toLowerCase();
  const items: CommandPaletteActionItem[] = (list.data?.sessions ?? [])
    .filter((session) =>
      [session.title, providerLabel(session.provider), session.branch ?? ""].some((text) =>
        text.toLowerCase().includes(needle),
      ),
    )
    .map((session) => ({
      kind: "action",
      value: `resume:${session.providerInstanceId}:${session.providerSessionId}`,
      searchTerms: [session.title],
      title: session.title.trim() === "" ? gt`Untitled thread` : session.title,
      description: [
        providerLabel(session.provider),
        formatRelativeTimeLabel(session.updatedAt, now, m),
        ...(session.branch === null ? [] : [session.branch]),
        ...(session.threadId === null ? [] : [gt`Open`]),
      ].join(" · "),
      icon: <HistoryIcon className={ITEM_ICON_CLASS} />,
      run: () => open(session),
    }));
  const emptyStateMessage =
    list.error ??
    (list.data === null
      ? gt`Loading sessions…`
      : needle === ""
        ? gt`No Claude Code or Codex sessions for this project in the last 30 days`
        : gt`No matching sessions.`);

  return (
    <CommandDialog open onOpenChange={(next) => !next && onClose()}>
      <CommandDialogPopup
        aria-label={gt`Resume a session`}
        className="overflow-hidden"
        onBackdropPointerDown={onClose}
      >
        <CommandPaletteContent
          aria-label={gt`Resume a session`}
          autoHighlight="always"
          escapeLabel={gt`Close`}
          footerActionLabel={gt`Resume`}
          inputProps={{ placeholder: gt`Search sessions…` }}
          mode="none"
          onItemHighlighted={(value) =>
            setHighlightedItemValue(typeof value === "string" ? value : null)
          }
          onValueChange={(value) => {
            setHighlightedItemValue(null);
            setQuery(value);
          }}
          panelSize="tall-list"
          testId="composer-resume-dialog"
          value={query}
        >
          <CommandPaletteResults
            groups={
              items.length > 0 ? [{ value: "resume-sessions", label: gt`Sessions`, items }] : []
            }
            highlightedItemValue={highlightedItemValue}
            isActionsOnly={false}
            keybindings={keybindings}
            onExecuteItem={(item) => {
              if (item.kind === "action") void item.run();
            }}
            emptyStateMessage={emptyStateMessage}
          />
        </CommandPaletteContent>
      </CommandDialogPopup>
    </CommandDialog>
  );
}

import type {
  AgentPersonaEscalationElsewhere,
  ChatAttachment,
  EnvironmentId,
} from "@t3tools/contracts";
import {
  type ConnectionAccess,
  type HumanInboxItem,
  type HumanInboxResponse,
  PLAYBOOK_EXCHANGE_PREFIX,
  PLAYBOOK_PERSONA_EXCHANGE_PREFIX,
  type PersonaBlockResponse,
  type ScopedHumanInboxItem,
  scopedInboxItemKey,
} from "@t3tools/contracts/j5";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { J5ReadSource, J5ReadSources } from "./readSources.ts";
import { failureText, isOwnerAccess } from "./sharing.ts";

export type PresentedHumanInboxItem = ScopedHumanInboxItem & {
  readonly environmentLabel: string;
  readonly connected: boolean;
  /**
   * The item's server is connected and its inbox read is current. Whether this session may
   * answer is the answer command's `permissionAtom`.
   */
  readonly sourceReady: boolean;
};

const urgencyOrder = { blocking: 0, soon: 1, fyi: 2 } as const;

/** The inbox's order: urgency first, then age, oldest first within an urgency (Inbox AC6). */
export const compareInboxItems = (left: ScopedHumanInboxItem, right: ScopedHumanInboxItem) =>
  urgencyOrder[left.urgency] - urgencyOrder[right.urgency] ||
  left.openedAt.localeCompare(right.openedAt) ||
  left.environmentId.localeCompare(right.environmentId) ||
  left.exchangeId.localeCompare(right.exchangeId);

export function mergeHumanInboxSources(input: J5ReadSources<HumanInboxResponse>) {
  const items: Array<PresentedHumanInboxItem> = input.sources.flatMap((source) =>
    (source.data?.items ?? []).map((item) => ({
      ...item,
      environmentId: source.environmentId,
      environmentLabel: source.environmentLabel,
      connected: source.connected,
      sourceReady: source.status === "ready",
    })),
  );
  items.sort(compareInboxItems);
  return items;
}

export function mergeOpenInboxCounts(
  input: J5ReadSources<{ readonly personId: string; readonly count: number }>,
) {
  const known = input.sources.filter((source) => source.data !== null);
  return {
    count: known.length === 0 ? null : known.reduce((sum, source) => sum + source.data!.count, 0),
    incomplete:
      !input.isReady ||
      input.sources.some((source) => source.status !== "ready" && source.status !== "unsupported"),
  };
}

/**
 * What an inbox bell says: its badge, if any, and its spoken label. A count some server could not
 * refresh is marked: `3*` when it is a last-known count, `?` when nothing is known.
 */
export function inboxBellPresentation(
  input: {
    readonly count: number | null;
    readonly incomplete: boolean;
  },
  resolve: MFunctionType = mFallback,
): { readonly badge: string | null; readonly label: string } {
  const { count, incomplete } = input;
  const badge = incomplete
    ? count !== null && count > 0
      ? `${count}*`
      : "?"
    : count !== null && count > 0
      ? String(count)
      : null;
  const label =
    count === null
      ? incomplete
        ? resolve(msg("Open inbox; some environments could not be refreshed"))
        : resolve(msg("Open inbox"))
      : incomplete
        ? resolve(
            msg("Open inbox, last known {count} open; some environments could not be refreshed", {
              count,
            }),
          )
        : resolve(msg("Open inbox, {count} open", { count }));
  return { badge, label };
}

export interface RecordLine {
  readonly indent: string;
  readonly text: string;
}

export type RecordPart =
  | { readonly kind: "prose"; readonly text: string }
  | { readonly kind: "block"; readonly lines: ReadonlyArray<RecordLine> };

/**
 * J5's record split into its prose and the indented blocks it quotes, such as a persona draft's
 * definition. Indentation alone decides: four leading spaces. A block's lines keep their own
 * indent apart from their words, so a long line can wrap under itself.
 */
export function splitRecordText(text: string): ReadonlyArray<RecordPart> {
  const runs: Array<{ kind: RecordPart["kind"]; lines: Array<string> }> = [];
  for (const line of text.split("\n")) {
    const kind = line.startsWith("    ") ? "block" : "prose";
    const body = kind === "block" ? line.slice(4) : line;
    const last = runs[runs.length - 1];
    if (last?.kind === kind) last.lines.push(body);
    else runs.push({ kind, lines: [body] });
  }
  return runs.flatMap((run): Array<RecordPart> => {
    if (run.kind === "block")
      return [
        {
          kind: "block",
          lines: run.lines.map((line) => {
            const indent = /^ */.exec(line)![0];
            return { indent: line.trim() === "" ? "" : indent, text: line.slice(indent.length) };
          }),
        },
      ];
    const prose = run.lines.join("\n").replace(/^\n+|\n+$/g, "");
    return prose === "" ? [] : [{ kind: "prose", text: prose }];
  });
}

/** What an open ask says in place of its answer box while its server isn't connected. */
export const askWaitsForServerLine = (
  environmentLabel: string,
  resolve: MFunctionType = mFallback,
) =>
  resolve(
    msg("{environment} isn't connected. You can answer when it's back.", {
      environment: environmentLabel,
    }),
  );

export function j5SourceNotice(
  source: J5ReadSource<unknown>,
  resolve: MFunctionType = mFallback,
  guestNotice: "sharing" | "asks" = "sharing",
): string | null {
  const environment = source.environmentLabel;
  const saved = source.data !== null;
  switch (source.status) {
    case "ready":
      return null;
    case "loading":
      return resolve(msg("{environment}: loading…", { environment }));
    case "offline":
      return source.reconnecting === true
        ? saved
          ? resolve(msg("{environment}: reconnecting… (showing saved results).", { environment }))
          : resolve(msg("{environment}: reconnecting…", { environment }))
        : saved
          ? resolve(msg("{environment}: offline (showing saved results).", { environment }))
          : resolve(msg("{environment}: offline.", { environment }));
    case "unsupported":
      return source.guest === true
        ? resolve(
            guestNotice === "asks"
              ? msg("{environment}: you can't answer asks here.", { environment })
              : msg("{environment}: not shared with you.", { environment }),
          )
        : resolve(
            msg("{environment}: this server does not provide this J5 feature.", { environment }),
          );
    case "error":
      if (source.notShared === true) {
        return saved
          ? resolve(
              msg("{environment}: not shared with you (showing saved results).", { environment }),
            )
          : resolve(msg("{environment}: not shared with you.", { environment }));
      }
      return source.error === null
        ? saved
          ? resolve(
              msg("{environment}: could not refresh (showing saved results).", { environment }),
            )
          : resolve(msg("{environment}: could not refresh", { environment }))
        : saved
          ? resolve(
              msg("{environment}: {error} (showing saved results).", {
                environment,
                error: source.error,
              }),
            )
          : resolve(msg("{environment}: {error}", { environment, error: source.error }));
  }
}

/**
 * Whether a connection writes to nothing on its server, so has no inbox: an unknown device, or a
 * person who is a Viewer everywhere. Their asks are answered by someone who can write (Inbox AC14).
 */
export const writesNowhere = (access: ConnectionAccess | null): boolean =>
  access?.kind === "unknown" ||
  (access?.kind === "person" && access.levels.every((held) => held.level === "viewer"));

/** The server accepts these exact replies. A draft is only a reason for declining. */
export function playbookDecision(
  exchangeId: string,
  access: ConnectionAccess | null,
  draft: string,
) {
  if (!exchangeId.startsWith(PLAYBOOK_EXCHANGE_PREFIX)) return null;
  if (exchangeId.startsWith(PLAYBOOK_PERSONA_EXCHANGE_PREFIX) && !isOwnerAccess(access))
    return "owner-only";
  const reason = draft.trim();
  return { approve: "Approve", decline: reason ? `Decline: ${reason}` : "Decline" };
}

/**
 * Items with a typed answer when they closed stay, with the words, until the person clears them or
 * leaves the page (Inbox AC17). An answer this client is sending keeps its words until the server
 * confirms it, which clears them; if someone else's answer won, the words stay, with who answered.
 */
export function nextKeptItems<Item>(input: {
  readonly previous: ReadonlyArray<Item>;
  readonly current: ReadonlyArray<Item>;
  readonly kept: ReadonlyMap<string, Item>;
  readonly answers: Readonly<Record<string, string>>;
  readonly keyOf: (item: Item) => string;
}): ReadonlyMap<string, Item> {
  const open = new Set(input.current.map(input.keyOf));
  const typed = (key: string) => (input.answers[key] ?? "").trim() !== "";
  const next = new Map<string, Item>();
  for (const [key, item] of input.kept) {
    if (!open.has(key) && typed(key)) next.set(key, item);
  }
  for (const item of input.previous) {
    const key = input.keyOf(item);
    if (!open.has(key) && typed(key)) next.set(key, item);
  }
  return next.size === input.kept.size && [...next.keys()].every((key) => input.kept.has(key))
    ? input.kept
    : next;
}

/**
 * The saved answers, by `scopedInboxItemKey`, whose ask a server's latest read no longer lists for
 * this person: answered, withdrawn, or asked of someone else. An ask kept on the page with its
 * words (AC17) keeps them, and so does every ask on a server without a current read.
 */
export function closedInboxAnswerKeys(input: {
  readonly openSources: J5ReadSources<HumanInboxResponse>;
  readonly itemKeys: Iterable<string>;
  readonly kept: ReadonlySet<string>;
}): ReadonlyArray<string> {
  const openByEnvironment = new Map<string, ReadonlySet<string>>();
  for (const source of input.openSources.sources) {
    if (source.status !== "ready" || source.data === null) continue;
    const { environmentId } = source;
    openByEnvironment.set(
      environmentId,
      new Set(source.data.items.map((item) => scopedInboxItemKey({ ...item, environmentId }))),
    );
  }
  return [...input.itemKeys].filter((itemKey) => {
    const open = openByEnvironment.get((JSON.parse(itemKey) as [string])[0]);
    return open !== undefined && !open.has(itemKey) && !input.kept.has(itemKey);
  });
}

/**
 * Who answered an ask, as the Replied shelf and a kept item say it: "You answered", "Priya
 * answered" (Inbox AC16). `null` when the server names no one.
 */
export function answeredByLine(
  answeredBy: string | null | undefined,
  ownName: string | null,
  resolve: MFunctionType = mFallback,
): string | null {
  if (answeredBy === null || answeredBy === undefined) return null;
  return ownName !== null && answeredBy === ownName
    ? resolve(msg("You answered"))
    : resolve(msg("{person} answered", { person: answeredBy }));
}

/**
 * What a kept item says in place of its Answer button: who answered, once the answered asks list
 * it; that the agent withdrew it, once a read of them since it closed does not; and, until then,
 * only that it is no longer open.
 */
export function closedLine(input: {
  /** The ask as the answered list holds it, or `null` when that list does not hold it. */
  readonly answered: { readonly answeredBy: string | null | undefined } | null;
  readonly answeredReadSinceClose: boolean;
  readonly ownName: string | null;
  readonly resolve?: MFunctionType;
}): string {
  const resolve = input.resolve ?? mFallback;
  if (input.answered !== null) {
    return (
      answeredByLine(input.answered.answeredBy, input.ownName, resolve) ??
      resolve(msg("Answered", { $context: "an ask's state" }))
    );
  }
  return input.answeredReadSinceClose
    ? resolve(msg("The agent withdrew this"))
    : resolve(msg("No longer open"));
}

/** One answer being delivered: a retry with the same words reuses its `clientRequestId`. */
export interface HumanInboxAnswerAttempt {
  readonly message: string;
  /** The attachment ids sent with it; a retry reuses the request id only for the same ones. */
  readonly attachmentIds?: string;
  readonly clientRequestId: string;
}

export async function submitHumanInboxAnswer(input: {
  readonly item: ScopedHumanInboxItem;
  readonly message: string;
  readonly attachments?: ReadonlyArray<ChatAttachment>;
  readonly attempts: Map<string, HumanInboxAnswerAttempt>;
  readonly randomUUID: () => string;
  readonly send: (
    environmentId: EnvironmentId,
    request: {
      readonly exchangeId: string;
      readonly message: string;
      readonly attachments?: ReadonlyArray<ChatAttachment>;
      readonly clientRequestId: string;
    },
  ) => Promise<unknown>;
  readonly refresh: (environmentId: EnvironmentId, personId: string) => Promise<void>;
  readonly notifyChanged: (environmentId: EnvironmentId) => void;
  readonly onAccepted: () => void;
  readonly setPendingExchangeId: (exchangeId: string | null) => void;
  readonly setError: (message: string | null) => void;
  /** The item's server as this client names it, for words that name it. */
  readonly server: string | null;
  readonly resolve?: MFunctionType;
}) {
  const resolve = input.resolve ?? mFallback;
  const itemKey = scopedInboxItemKey(input.item);
  input.setPendingExchangeId(itemKey);
  input.setError(null);
  try {
    try {
      const attachments = input.attachments ?? [];
      const attachmentIds = attachments.map((attachment) => attachment.id).join("\n");
      const previousAttempt = input.attempts.get(itemKey);
      const attempt =
        previousAttempt?.message === input.message &&
        (previousAttempt.attachmentIds ?? "") === attachmentIds
          ? previousAttempt
          : { message: input.message, attachmentIds, clientRequestId: input.randomUUID() };
      input.attempts.set(itemKey, attempt);
      // The server answers as the connection's own person; the request names no one.
      await input.send(input.item.environmentId, {
        exchangeId: input.item.exchangeId,
        message: input.message,
        ...(attachments.length === 0 ? {} : { attachments }),
        clientRequestId: attempt.clientRequestId,
      });
    } catch (cause) {
      input.setError(
        failureText(cause, input.server, resolve(msg("Could not deliver the answer.")), resolve),
      );
      return;
    }
    input.attempts.delete(itemKey);
    input.notifyChanged(input.item.environmentId);
    input.onAccepted();
    try {
      await input.refresh(input.item.environmentId, input.item.personId);
    } catch {
      input.setError(
        resolve(
          msg("Answer delivered, but the inbox could not be refreshed. The list may be stale."),
        ),
      );
    }
  } finally {
    input.setPendingExchangeId(null);
  }
}

/** A draft answer survives only while its environment still reads the inbox as the same person. */
export function keepForPersonScopes(personScopes: string) {
  const people = new Map(JSON.parse(personScopes) as Array<[string, string | null]>);
  return (key: string) => {
    const [environmentId, personId] = JSON.parse(key) as [string, string];
    return (
      people.has(environmentId) &&
      (people.get(environmentId) === null || people.get(environmentId) === personId)
    );
  };
}

/**
 * What an answer may carry on a server: an answer sends only uploads, so a server that takes no
 * uploads takes no attachments, and one that takes no file uploads takes images only.
 */
export function answerAttachmentSupport(
  capabilities:
    | {
        readonly attachmentUploads?: boolean;
        readonly fileAttachments?: { readonly maxUploadBytes: number };
      }
    | undefined,
): { readonly maxFileBytes: number | null } | null {
  return capabilities?.attachmentUploads === true
    ? { maxFileBytes: capabilities.fileAttachments?.maxUploadBytes ?? null }
    : null;
}

/** What this client could read, on the machine that holds it, of a block an ask here carries. */
export type PersonaBlockRead =
  | { readonly kind: "not-connected" }
  | { readonly kind: "reading" }
  | { readonly kind: "refused" }
  | { readonly kind: "read"; readonly block: PersonaBlockResponse };

/** `permitted` is the connection's own grant there; the machine checks the project as well. */
export function personaBlockRead(input: {
  readonly connected: boolean;
  readonly permitted: boolean;
  readonly data: PersonaBlockResponse | null;
  readonly failed: boolean;
}): PersonaBlockRead {
  if (!input.connected) return { kind: "not-connected" };
  if (input.failed) return { kind: "refused" };
  return input.data === null
    ? { kind: "reading" }
    : {
        kind: "read",
        block: { ...input.data, mayAllow: input.data.mayAllow && input.permitted },
      };
}

/** That machine's own record of the block, or why it can't be shown. */
export function blockElsewhereRecord(
  elsewhere: AgentPersonaEscalationElsewhere,
  read: PersonaBlockRead,
  resolve: MFunctionType = mFallback,
): string {
  const machine = elsewhere.environmentLabel;
  switch (read.kind) {
    case "read":
      return read.block.escalation.summary;
    case "reading":
      return resolve(msg("Reading why {machine} blocked it…", { machine }));
    case "not-connected":
      return resolve(msg("{machine} blocked it. Connect to {machine} to see why.", { machine }));
    case "refused":
      return resolve(
        msg("{machine} blocked it. Your access on {machine} doesn't let you see why.", { machine }),
      );
  }
}

/** Why this client can't send "Allow this once" to the machine that holds the block; null if it can. */
function cannotAllowElsewhere(
  elsewhere: AgentPersonaEscalationElsewhere,
  read: PersonaBlockRead,
  resolve: MFunctionType,
): string | null {
  const machine = elsewhere.environmentLabel;
  if (read.kind === "not-connected")
    return resolve(msg("Connect to {machine} to allow this.", { machine }));
  if (read.kind === "reading")
    return resolve(msg("Reading why {machine} blocked it…", { machine }));
  return read.kind === "read" && read.block.mayAllow
    ? null
    : resolve(msg("Your access on {machine} doesn't let you allow this.", { machine }));
}

/** The block an ask carries while a person may still answer it: its limit, if this client knows it. */
function openBlock(item: OwnerAskItem, read: PersonaBlockRead) {
  const { escalation, escalationElsewhere } = item;
  if (escalation?.status === "open" && escalation.waivable !== null)
    return { personaId: escalation.personaId, waivable: escalation.waivable };
  if (escalationElsewhere?.status !== "open") return null;
  if (read.kind !== "read") return { personaId: escalationElsewhere.personaId, waivable: null };
  // Granted there with this ask still open is a reply that was lost: the person sends it again.
  const { waivable, status } = read.block.escalation;
  return waivable === null || status === "used"
    ? null
    : { personaId: escalationElsewhere.personaId, waivable };
}

type OwnerAskItem = Pick<HumanInboxItem, "escalation" | "escalationElsewhere" | "personaDraft">;

/**
 * The one server action an ask carries while it is still open to take: "Allow this once" for a
 * blocked persona launch, beside its "Don't allow", or "Save persona" for an agent's persona
 * draft. `detail` says what it does, and `unavailable` why this client can't take it.
 */
export function ownerAskAction(
  item: OwnerAskItem,
  resolve: MFunctionType = mFallback,
  read: PersonaBlockRead = { kind: "not-connected" },
) {
  const { escalationElsewhere, personaDraft } = item;
  const block = openBlock(item, read);
  if (block !== null) {
    const persona = block.personaId;
    const unavailable =
      escalationElsewhere === undefined
        ? null
        : cannotAllowElsewhere(escalationElsewhere, read, resolve);
    return {
      kind: "allow-once" as const,
      label: resolve(msg("Allow this once")),
      pendingLabel: resolve(msg("Allowing…")),
      failed: resolve(msg("Could not allow it once.")),
      unavailable,
      detail:
        unavailable ??
        (block.waivable === "model-not-eligible"
          ? resolve(
              msg(
                "Lets {persona} start once on a model Models for custom members doesn't check. Later launches keep its usual limits.",
                { persona },
              ),
            )
          : resolve(
              msg(
                "Lets {persona} start once on broader access than the agent asking runs with. Later launches keep its usual limits.",
                { persona },
              ),
            )),
      decline: {
        label: resolve(msg("Don't allow")),
        pendingLabel: resolve(msg("Declining…")),
        failed: resolve(msg("Could not decline it.")),
        detail: resolve(
          msg("Keeps {persona} blocked for this launch and tells the agent not to ask again.", {
            persona,
          }),
        ),
      },
    };
  }
  if (personaDraft?.status === "open") {
    const persona = personaDraft.personaId;
    return {
      kind: "save-persona" as const,
      unavailable: null,
      label: resolve(msg("Save persona")),
      pendingLabel: resolve(msg("Saving…")),
      failed: resolve(msg("Could not save the persona.")),
      detail:
        personaDraft.mode === "create"
          ? resolve(
              msg("Adds {persona} to this server's persona library, for everyone on it.", {
                persona,
              }),
            )
          : personaDraft.overridesFolder
            ? resolve(
                msg(
                  "Saves {persona} as an override of the team persona for everyone on this server. Later team updates stay hidden until the override is removed and the team persona restored.",
                  { persona },
                ),
              )
            : resolve(msg("Saves the edit to {persona} for everyone on this server.", { persona })),
    };
  }
  return null;
}

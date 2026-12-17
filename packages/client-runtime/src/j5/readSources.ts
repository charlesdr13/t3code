import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import { J5_ACTION_FAILED, J5_NOT_SHARED_MESSAGE } from "@t3tools/contracts/j5";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import type { SupervisorConnectionState } from "../connection/model.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "../state/connections.ts";

/** Environment labels are noise until a read model actually spans more than one environment. */
export const spansMultipleEnvironments = (
  items: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
): boolean => new Set(items.map((item) => item.environmentId)).size > 1;

/**
 * Whether a server has a J5 ledger to read: false for one that does not report it (plain T3 Code,
 * for one), and unknown until its config arrives. The only thing that makes a J5 view unsupported.
 */
export const j5LedgerSupported = (config: Pick<ServerConfig, "environment"> | null | undefined) =>
  config == null ? undefined : config.environment.capabilities.j5ProjectLedger === true;

export interface J5ReadSource<A> {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connected: boolean;
  readonly status: "loading" | "ready" | "offline" | "unsupported" | "error";
  readonly data: A | null;
  /** The server's words for a failed read; `null` when the client words it, from `status` and `notShared`. */
  readonly error: string | null;
  /** Set when the read failed because the server doesn't share it with the connection's person. */
  readonly notShared?: true;
  /** Cached approvals must disappear when a device or its read loses access. */
  readonly accessDenied?: true;
  readonly refreshing: boolean;
  /** Set when the source is unsupported because the connection is a guest's, not for the server's age. */
  readonly guest?: true;
  /** Set when an offline source is retrying after a failure, which upstream calls reconnecting. */
  readonly reconnecting?: true;
}

export interface J5ReadSources<A> {
  readonly isReady: boolean;
  readonly sources: ReadonlyArray<J5ReadSource<A>>;
}

export function resolveJ5ReadSource<A>(input: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly phase: SupervisorConnectionState["phase"];
  /** A retry after a failure, or the wait before one, which upstream presents as reconnecting. */
  readonly reconnecting?: boolean;
  readonly supported?: boolean;
  readonly guest?: boolean;
  readonly result: AsyncResult.AsyncResult<A, unknown>;
}): J5ReadSource<A> {
  const connected = input.phase === "connected";
  const data = Option.getOrNull(AsyncResult.value(input.result));
  const failure = input.result._tag === "Failure" ? Cause.squash(input.result.cause) : null;
  const { _tag, code, message } = (failure ?? {}) as {
    readonly _tag?: unknown;
    readonly code?: unknown;
    readonly message?: unknown;
  };
  const serverFailed = code === J5_ACTION_FAILED;
  const notShared = message === J5_NOT_SHARED_MESSAGE;
  const unsupported = input.supported === false;
  const status = unsupported
    ? "unsupported"
    : !connected
      ? input.phase === "connecting" && input.reconnecting !== true
        ? "loading"
        : "offline"
      : failure !== null
        ? "error"
        : data === null
          ? "loading"
          : "ready";
  return {
    environmentId: input.environmentId,
    environmentLabel: input.environmentLabel,
    connected,
    status,
    data: unsupported ? null : data,
    error:
      failure === null || serverFailed || notShared
        ? null
        : failure instanceof Error
          ? failure.message
          : // oxlint-disable-next-line t3code/no-untranslated-copy -- stands in for an error's own (English) message in read-model data
            "The environment request failed.",
    ...(notShared ? { notShared: true as const } : {}),
    ...(notShared || input.phase === "blocked" || _tag === "EnvironmentAuthorizationError"
      ? { accessDenied: true as const }
      : {}),
    refreshing: connected && input.result.waiting,
    ...(input.guest === true ? { guest: true as const } : {}),
    ...(status === "offline" && input.reconnecting === true ? { reconnecting: true as const } : {}),
  };
}

/**
 * Merge read models through the existing catalog; each source keeps its own data and failure state.
 * A server the person turned off is left out, as upstream's thread and project lists leave it out.
 * A server whose config does not report the capability has no J5 ledger: its source is unsupported
 * and this read is never made.
 */
export function createJ5ReadSourcesAtom<A>(input: {
  readonly label: string;
  readonly capability: "j5ProjectLedger";
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly stateAtom: (
    id: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  readonly configValueAtom: (id: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly queryAtom: (id: EnvironmentId) => Atom.Atom<AsyncResult.AsyncResult<A, unknown>>;
  /**
   * Whether the environment's connection is a guest's. A guest is shown nothing of a server's J5
   * read models (Shared server AC24), so its source reads as unsupported as soon as this is true,
   * whatever an earlier read answered, and is not asked again.
   */
  readonly guestAtom?: (id: EnvironmentId) => Atom.Atom<boolean>;
}): Atom.Atom<J5ReadSources<A>> {
  return Atom.make((get) => {
    const catalog = get(input.catalogValueAtom);
    const sources: Array<J5ReadSource<A>> = [];
    for (const environmentId of enabledEnvironmentIds(catalog)) {
      const entry = catalog.entries.get(environmentId)!;
      const state = Option.getOrNull(AsyncResult.value(get(input.stateAtom(environmentId))));
      const config = get(input.configValueAtom(environmentId));
      const guest = input.guestAtom !== undefined && get(input.guestAtom(environmentId));
      const supported = guest
        ? false
        : config === null
          ? undefined
          : config.environment.capabilities[input.capability] === true;
      sources.push(
        resolveJ5ReadSource({
          environmentId,
          environmentLabel: entry.target.label,
          // Before its supervisor publishes, an enabled server is starting to connect.
          phase: state?.phase ?? "connecting",
          // Upstream's `presentConnectionState` rule for "Reconnecting".
          reconnecting:
            state !== null &&
            (state.phase === "backoff" ||
              (state.phase === "connecting" && (state.attempt > 1 || state.lastFailure !== null))),
          ...(supported === undefined ? {} : { supported }),
          guest,
          result:
            supported === false
              ? AsyncResult.initial<A, unknown>(false)
              : get(input.queryAtom(environmentId)),
        }),
      );
    }
    return { isReady: catalog.isReady, sources };
  }).pipe(Atom.withLabel(input.label));
}

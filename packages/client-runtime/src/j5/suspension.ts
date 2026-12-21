import type { EnvironmentId } from "@t3tools/contracts";
import type { SuspendedPeople, SuspendedPerson } from "@t3tools/contracts/j5";
import * as DateTime from "effect/DateTime";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { J5ReadSources } from "./readSources.ts";

/**
 * A suspended person is one whose J5 Connect hasn't confirmed their account for a day (J5 Connect
 * AC31). Owners get one Inbox item per server listing everyone suspended there (Inbox AC28); the
 * suspended person's own device is told why it can't reach the server.
 */

/** One server's Inbox item: everyone suspended there. */
export interface ScopedSuspension {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly connected: boolean;
  readonly sourceReady: boolean;
  /** The J5 Connect's host; `null` once the server has left it. */
  readonly host: string | null;
  readonly people: ReadonlyArray<SuspendedPerson>;
}

/** The servers with anyone suspended, one item each, in the order the sources come. */
export function mergeSuspensionSources(
  sources: J5ReadSources<SuspendedPeople>,
): ReadonlyArray<ScopedSuspension> {
  return sources.sources.flatMap((source) =>
    source.data === null || source.data.people.length === 0
      ? []
      : [
          {
            environmentId: source.environmentId,
            environmentLabel: source.environmentLabel,
            connected: source.connected,
            sourceReady: source.status === "ready",
            host: source.data.host,
            people: source.data.people,
          },
        ],
  );
}

/**
 * Who Remove acts on: the ticked people, or the one person left, who has no box to tick, whatever
 * was unticked while there were more.
 */
export const pickedSuspended = (
  people: ReadonlyArray<SuspendedPerson>,
  unticked: ReadonlySet<string>,
): ReadonlyArray<SuspendedPerson> =>
  people.length > 1 ? people.filter((person) => !unticked.has(person.personId)) : people;

/** How many people the Inbox's count line names as suspended, across servers (Inbox AC29). */
export const suspendedPeopleCount = (items: ReadonlyArray<ScopedSuspension>) =>
  items.reduce((total, item) => total + item.people.length, 0);

const nameOf = (person: SuspendedPerson, resolve: MFunctionType) =>
  person.personName ?? resolve(msg("Someone without a name yet"));

/** The date an account was last confirmed, as "November 27" in the reader's language. */
export const confirmedDateLabel = (at: DateTime.Utc, locale?: string) =>
  new Intl.DateTimeFormat(locale, { month: "long", day: "numeric" }).format(DateTime.toDate(at));

export const suspensionTitle = (item: ScopedSuspension, resolve: MFunctionType = mFallback) => {
  const [only] = item.people;
  return item.people.length === 1 && only !== undefined
    ? resolve(
        msg("{name}'s account couldn't be confirmed. Remove them?", {
          name: nameOf(only, resolve),
        }),
      )
    : resolve(
        msg(
          "{count, plural, one {{count} account couldn't be confirmed. Remove this person?} other {{count} accounts couldn't be confirmed. Remove these people?}}",
          { count: item.people.length },
        ),
      );
};

/** "connect.example hasn't confirmed ada@example.test since November 27." */
const notConfirmedLine = (
  input: {
    readonly host: string | null;
    readonly account: string | null;
    readonly since: string | null;
  },
  resolve: MFunctionType = mFallback,
) => {
  const { host, account, since } = input;
  if (host === null || account === null) {
    return since === null
      ? resolve(msg("This account hasn't been confirmed."))
      : resolve(msg("This account hasn't been confirmed since {date}.", { date: since }));
  }
  return since === null
    ? resolve(msg("{host} hasn't confirmed {account}.", { host, account }))
    : resolve(
        msg("{host} hasn't confirmed {account} since {date}.", { host, account, date: since }),
      );
};

/** What the opened item says beneath the title. */
export const suspensionBody = (
  item: ScopedSuspension,
  dateOf: (at: DateTime.Utc) => string,
  resolve: MFunctionType = mFallback,
) => {
  const [only] = item.people;
  if (item.people.length === 1 && only !== undefined) {
    const name = nameOf(only, resolve);
    return [
      notConfirmedLine(
        {
          host: item.host,
          account: only.email ?? only.personName,
          since: only.lastConfirmedAt === null ? null : dateOf(only.lastConfirmedAt),
        },
        resolve,
      ),
      resolve(
        msg(
          "{name} is suspended and can't reach {server}. You don't have to decide now. If the account is confirmed again, {name} gets access back and this goes away.",
          { name, server: item.environmentLabel },
        ),
      ),
    ];
  }
  return [
    resolve(
      msg(
        "These people are suspended and can't reach {server}. You don't have to decide now. Anyone whose account is confirmed again gets access back.",
        { server: item.environmentLabel },
      ),
    ),
  ];
};

/** One row of the several-people list: "not confirmed since November 27". */
export const notConfirmedSinceLabel = (
  person: SuspendedPerson,
  dateOf: (at: DateTime.Utc) => string,
  resolve: MFunctionType = mFallback,
) =>
  person.lastConfirmedAt === null
    ? resolve(msg("never confirmed"))
    : resolve(msg("not confirmed since {date}", { date: dateOf(person.lastConfirmedAt) }));

/** The Remove button: the one person's name, or how many are ticked. */
export const removeSuspendedLabel = (
  item: ScopedSuspension,
  picked: number,
  resolve: MFunctionType = mFallback,
) => {
  const [only] = item.people;
  return item.people.length === 1 && only !== undefined
    ? resolve(msg("Remove {name}…", { name: nameOf(only, resolve) }))
    : resolve(
        msg("{count, plural, one {Remove {count} person…} other {Remove {count} people…}}", {
          count: picked,
        }),
      );
};

/** The removal's confirmation for several at once, as the People page asks for one. */
export const removeSuspendedWarning = (count: number, resolve: MFunctionType = mFallback) =>
  resolve(
    msg(
      "{count, plural, one {Remove {count} person? Everything they reach is taken away, every device paired as them is signed out at once and their unused links stop working. Their messages stay under their name.} other {Remove {count} people? Everything they reach is taken away, every device paired as them is signed out at once and their unused links stop working. Their messages stay under their names.}}",
      { count },
    ),
  );

/** What a suspended person's own device shows in place of the server (admin design §6). */
export const suspendedNotice = (
  input: {
    readonly server: string;
    readonly host: string | null;
    readonly account: string | null;
    readonly since: string | null;
  },
  resolve: MFunctionType = mFallback,
) => {
  const { server, host, account, since } = input;
  const why =
    host === null
      ? resolve(
          msg("Your account couldn't be confirmed, so you can't reach {server} for now.", {
            server,
          }),
        )
      : account === null
        ? [
            resolve(
              msg("{server} couldn't confirm your account with its J5 Connect server, {host}.", {
                server,
                host,
              }),
            ),
            ...(since === null ? [] : [notConfirmedLine(input, resolve)]),
          ].join(" ")
        : since === null
          ? resolve(
              msg(
                "{server} couldn't confirm your account with its J5 Connect server, {host}. {account} hasn't been confirmed.",
                { server, host, account },
              ),
            )
          : resolve(
              msg(
                "{server} couldn't confirm your account with its J5 Connect server, {host}. {account} hasn't been confirmed since {date}.",
                { server, host, account, date: since },
              ),
            );
  return {
    title: resolve(msg("{server} couldn't confirm your account", { server })),
    why,
    next: resolve(msg("Sign in again to confirm it. If that doesn't work, talk to an owner.")),
    signInAgain: resolve(msg("Sign in again")),
  };
};

/** What a device that leaving signed out shows in place of the server (J5 Connect AC72). */
export const leftNotice = (
  input: { readonly server: string; readonly host: string },
  resolve: MFunctionType = mFallback,
) => ({
  title: resolve(msg("{server} left {host}", input)),
  why: resolve(
    msg(
      "{server} let this device in through your sign-in at {host}. It doesn't use that sign-in anymore, so you're signed out here.",
      input,
    ),
  ),
  next: resolve(msg("Nobody removed you from {server}. Ask an owner how to get back in.", input)),
  continue: resolve(msg("Continue")),
});

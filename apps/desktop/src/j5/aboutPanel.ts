import { forkNotice } from "@t3tools/client-runtime/j5/forkNotice";
import * as Effect from "effect/Effect";

import type { ElectronApp } from "../electron/ElectronApp.ts";
import { m, onLocaleChange } from "../i18n/messages.ts";

export function makeAboutPanel(setOptions: ElectronApp["Service"]["setAboutPanelOptions"]) {
  let unsubscribe: (() => void) | undefined;
  return Effect.fn("J5.configureAboutPanel")(function* (
    options: Electron.AboutPanelOptionsOptions,
  ) {
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    const refresh = () => setOptions({ ...options, credits: m(forkNotice) });
    // Identity runs twice at startup, before the menu loads the saved language.
    unsubscribe?.();
    unsubscribe = onLocaleChange(() => runSync(refresh()));
    yield* refresh();
  });
}

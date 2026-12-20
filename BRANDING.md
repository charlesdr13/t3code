# J5 Code branding boundary

J5 Code keeps upstream's internal names stable and owns only the identifiers that people,
operating systems, installers, and deep-link dispatchers use. The upstream files J5 edits for them
are listed by the `branding` fork case, or by the case for the seam they share (such as 025 for
homes, 040 for release archives and 041 for the service); `vp run fork:why <path>` finds a file's
case. `vp run fork:check` fails when a changed upstream file is in no case, and a change of the
display name alone needs none.

The [trademark policy](./TRADEMARK.md) covers upstream branding separately from its source
license. Keep the attribution on the README, j5.codes and About screens in sync.

**J5 Code is an unofficial fork of T3 Code.** It is not affiliated with, endorsed by, or
maintained by T3 Tools, Inc.

## Canonical identity

Fork-owned values live in `scripts/lib/j5-branding.ts`:

| Surface                  | Production                                                                                                                                                                   | Development / preview                                                                                                                                |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Display name             | `J5 Code`                                                                                                                                                                    | `J5 Code (Dev)`, `J5 Code (Nightly)`, `J5 Code Preview`                                                                                              |
| Desktop / mobile app ID  | `codes.jackson.j5code`                                                                                                                                                       | `.dev` and `.preview` suffixes                                                                                                                       |
| URL scheme               | `j5code`                                                                                                                                                                     | `j5code-dev`, `j5code-preview`                                                                                                                       |
| Default desktop state    | `~/.j5code/userdata`                                                                                                                                                         | `~/.j5code/dev`                                                                                                                                      |
| Default server state     | `~/.j5code/userdata`                                                                                                                                                         | `~/.j5code/dev`                                                                                                                                      |
| Desktop backend recovery | `j5code-backend-recovery`, a folder beside the App Support one that holds the records a relaunch reads to stop a frozen backend (`DesktopBackendRecovery.ts`, since v0.1.12) | same                                                                                                                                                 |
| Desktop App Support      | `j5code`                                                                                                                                                                     | `j5code-dev`                                                                                                                                         |
| Linux executable         | `j5code`                                                                                                                                                                     | `j5code-dev`                                                                                                                                         |
| Desktop artifact prefix  | `J5-Code-`                                                                                                                                                                   | same                                                                                                                                                 |
| CLI command on PATH      | `j5` (`J5_BRANDING.cli.command`; web `CLI_COMMAND` reads it for the hosted empty state and triage copy; `packageName` is the historical npm name only)                       | launcher script `~/.local/bin/j5` running `<home>/runtime/versions/<v>/j5` (a symlink before v0.1.11); the desktop app's launcher is `<home>/bin/j5` |
| Background service       | `j5code.service` (systemd), `codes.jackson.j5code.service` (launchd)                                                                                                         | same                                                                                                                                                 |
| CLI release repository   | `Jacksondr5/j5code`                                                                                                                                                          | archives `t3-<v>-<platform>.tar.gz` (`.zip` on win32), `SHA256SUMS`, `install.sh`                                                                    |

The macOS development launcher adds a checkout-derived suffix to the development bundle ID so
multiple J5 checkouts can coexist. Production remains exactly `codes.jackson.j5code`.

## On an upstream advance

On every advance, grep the files upstream added since the old pin for `t3code`, `T3 Code`, `.t3`,
`T3CODE_HOME`, `pingdotgg`, `t3.codes/install`, and `npx t3`, then rebrand identity sites and
user-visible copy, list each identity edit in the case whose seam it is (`branding` by default;
a change of the display name alone needs no case), and leave the deliberate internals below
unchanged. For new copy in files upstream already had, use the `git grep` step in
[Merging upstream](docs/j5/process/upstream-merge.md).

- In translated copy, rebrand the literal inside `gt()`, `msg()` or `<T>`; where upstream passes
  the name as a variable (`{ product: "T3 Code" }`), change only the value, which keeps the key.
  Leave `$context` strings alone. FORK.md ("Advancing") then carries the translations.
- `packages/client-runtime` has no branding import, so its new copy stays product-neutral where it
  can, and says J5 Code where upstream's names the product.
- The tool labels in `packages/shared/src/t3McpToolPresentation.ts` (such as "a J5 thread") key
  two translation tables, `packages/shared/src/t3McpToolPresentationCopy.ts` and
  `packages/client-runtime/src/work-log/t3ToolSentences.ts`. When an advance changes or rebrands
  those labels, re-key both tables to match.

## App icons

- If upstream redraws its icon sources, keep J5's layers (each channel's `text.svg`, prod's
  `background.svg`, dev's `annotations.svg`) and re-export. Generated files keep upstream's names.
- Each `text.svg` is plain `<path>` elements fitted around 64,64 in the 90×75pt box that
  `scripts/export-android-icons.ts` uses (`TEXT`), because that script lifts those paths for each
  channel's Android foreground.
- `apps/mobile/assets/android-icon-mark.png` and `android-notification-icon.png` are one-off
  renders of the Captain silhouette; the export script doesn't regenerate them.
- The three `*-macos-1024.png` files are the plain macOS export at design generation 26, scaled to
  824×824 at a 100px inset over a black drop shadow (alpha 0.3, 8px down, blur sigma 12). Icon
  Composer 27's "macOS pre-Tahoe" export comes out full-bleed, so `assets/README.md`'s recipe
  doesn't apply to them.

### Install icons and widgets

The 192px and 512px web manifest icons use the J5 boats from each channel's
`app-icon.icon/Assets/text.svg`. Export with Icon Composer's iOS Default rendition at 1×,
design generation 26. Production uses the Captain project as is. For these two sizes,
`icons:export` would restore the native backgrounds, so re-export from temporary project
copies for development and nightly. Start with only the Boat layer in its original group.

- Development uses a solid sRGB `#205EBA` field. Center the speedboat and its wake at scale 7
  with translation `[-49, 49]` points.
- Nightly keeps the searchlight boat at its native position and scale. Add J5's
  [moonlit sea](assets/nightly/nightly-web-background.svg) behind it in the same group,
  centered at scale 8.1 with glass off over solid sRGB `#261D55`.

Keep the `*-web-icon-*.png` names. Copy development's pair to `apps/web/public/icon-*.png`.
Hosted and packaged builds select the channel's pair through `scripts/lib/brand-assets.ts`.

The iOS widget and Live Activity share the mobile `J5Wordmark` path in
`apps/mobile/assets/widget/T3Mark.svg`. Keep the internal asset name and the transparent
111×74 template canvas so both views can tint the mark in their existing frames.

## Deliberately unchanged upstream internals

- The `T3CODE_*` environment variables other than the base-directory override, which is `J5CODE_HOME`. An ambient `T3CODE_HOME` is ignored, and a linked worktree's dev state lives in `<worktree>/.j5code`, so J5 never shares state with an installed T3 Code (FORK.md case 25).
- Internal workspace/package names such as `@t3tools/*`, `t3`, and upstream lint rule names. The
  release archive keeps its `t3-<version>-<platform>` file name (its executable is `j5`, FORK.md
  case 50); the installer's other environment names (`T3CODE_CHANNEL`, `T3CODE_VERSION`,
  `T3CODE_INSTALL_BIN_DIR`, `T3CODE_RELEASE_BASE_URL`), `T3CODE_CLI_PATH`, the
  `T3_BOOT_SERVICE_UNIT` key, and the `__service-launcher` subcommand stay upstream's.
- Database schema names, storage keys, internal CLI flags, and code identifiers, including the
  `"t3code"` message attribution value (`packages/client-runtime/src/userMessage.ts`), the
  `application/x-t3code-*` drag types, the desktop's `--t3code-preview-passkey-bridge` argument and
  `t3codeWebAuthn` field, and the `app.t3.context-fragment` clipboard type.
- The GitHub and GitCafe API `user-agent: t3code` headers.
- Upstream's documentation, `docs/user/` included: it stays as upstream wrote it, "T3 Code", the
  `t3` command and T3 Code's paths and links with it, which marks what is upstream's and what is
  J5's for the agents that read it. Where J5 differs, `docs/j5/user/t3-code-guides.md` says so, and
  `docs/j5/user/install.md` and `telemetry.md` replace upstream's pages for J5 users.
- "T3 Connect", "T3 Account" and "T3 Chat": upstream's hosted relay, sign-in and the hosted
  account linked through it, named as upstream names them wherever they appear, along with
  `infra/relay` and the relay's `T3-Mode-Limit` header.
- "T3 Code for GitHub" (`packages/source-control-github/src/shared/definition.ts` `appName`):
  upstream's GitHub App sign-in, which is off in J5. It turns on only when a server's
  `T3CODE_FEATURE_FLAGS` carries `github_app_client_id` (`packages/shared/src/FeatureFlags.ts`,
  read by `GitHubAppSignIn.ts`), and no J5 build or workflow sets it, so
  web's and mobile's source control settings show no row for it. A server pointed at upstream's
  app has the person authorize upstream's app under that name, so the name stays.
- The Windows installer's running-app check (`apps/desktop/resources/installer.nsh`
  `customAppRunningMessages`) matches upstream's channel names; J5's never match, so it falls back
  to `${PRODUCT_NAME}`, which is J5's.
- The `t3-code` MCP server key (the server's `name` an MCP client is told, in `McpHttpServer.ts`,
  is "J5 Code" since v0.1.11), the Codex
  client info ("T3 Code", `CODEX_CLIENT_NAME` in `apps/server/src/provider/CodexProvider.ts`),
  and the Muse client info (`t3_code` / "T3 Code", `packages/provider-muse`): protocol identity
  that tool names, aliases (`t3McpToolPresentation.ts`) and recorded provider fixtures depend on.
- Telemetry service names (`t3code-server`, `t3code-desktop`, `t3code-mobile`).
- The helper programs inside the desktop app's resources: `t3-resource-monitor` and, since v0.1.12,
  `t3-apple-speech`, which dictation on macOS 26 runs (`scripts/build-desktop-artifact.ts`,
  `apps/desktop/src/speech/AppleSpeech.ts`). The app starts each by its path inside the bundle, and
  no person, installer or other app looks one up by name. The two macOS usage strings that arrived
  with the speech helper (`NSSpeechRecognitionUsageDescription` and
  `NSAppleEventsUsageDescription`) are shown to the person, so they say J5 Code.
- The `T3` global that upstream's workflow files read (`T3.workflow(…)`,
  `apps/server/src/workflows/WorkflowRuntime.ts`): an API name that upstream's guide, skill and
  every workflow file use, like the `t3_*` tool names.
- Strings inside native modules under `apps/mobile/modules/` (for example "T3 Code" in the
  composer editor's Kotlin). J5 adds no native code (FORK.md, mobile seams), so they are left
  as upstream's.
- Linux packaging metadata, which J5 doesn't build: the `.deb` identity strings in
  `scripts/build-desktop-artifact.ts` (maintainer, description, `/usr/share/doc/t3code`) and
  `apps/desktop/resources/linux/com.t3tools.t3code.metainfo.xml`.
- Upstream's leftovers J5 has no use for: `resolveServerInstallation` in `cli/invocation.ts` still
  looks for an npm-global `t3` package, which never matches a J5 install; the AppArmor profile
  path keeps its `t3-` name (`preview/PreviewBrowserHost.ts`); and
  `apps/desktop/src/app/DesktopLegacyLocalStorage.ts` names T3 Code's V1 profile folders
  (FORK.md case 25).
- `apps/web/src/components/settings/MobileAppSettingsRow.tsx` still holds T3 Code's App Store and
  Google Play links; J5 hides the row (FORK.md case 77).
- Upstream's npm launcher, which J5 doesn't publish (`scripts/npm-launcher/`,
  `scripts/build-npm-launcher.ts`), and its Play Store APK mirror (`.github/scripts/mirror-play-apk.cjs`).
- The peer-link protocol names upstream's linked environments use: the sign-in redirect
  `http://127.0.0.1/t3code-peer-link` (`apps/server/src/peer/PeerLinks.ts`) and the MCP client
  name `t3code-peer` (`PeerMcpClient.ts`). They are protocol identity shared with the server at the
  other end of a link, which may be an upstream T3 Code server, and no person reads them.
- The ACP client info every ACP agent receives, `{ name: "t3-code" }`
  (`packages/provider-acp/src/server/adapter.ts`), Antigravity's included: protocol identity, like
  the MCP server key.
- Upstream's mobile `components/T3Wordmark.tsx`, which nothing renders since the header draws
  `J5Wordmark` (listed in `knip.jsonc`, FORK.md case 95).
- The Welcome page's phone section (`WelcomePage.tsx`), which offers T3 Code's store app over T3
  Connect: it shows only when `hasCloudPublicConfig()` is true, and no J5 build sets Clerk or relay
  config. J5 leaves its copy and `MOBILE_APP_URL` as upstream's.
- Mobile's crash-report sentence in `features/diagnostics/SettingsDiagnosticsRouteScreen.tsx`,
  which says reports go to "the T3 Code team": the setting shows only when a relay URL is
  configured (`crashReportingAvailable`), and no J5 build sets one.
- Upstream's root `SECURITY.md` and `.github/SECURITY.md` are deleted, and its `AGENTS.md` line that
  points auditors at them is not ported (Jackson's decision A3 of 2026-11-22): they send reports to
  T3 Tools' address, J5 has no private reporting channel yet, and GitHub would show either file as
  J5's security policy. Keep both deleted when an advance changes them.
- The device tools' state on a remote simulator host, `~/.t3/device`
  (`apps/server/src/device/sshDeviceScript.ts`, `SshDeviceHost.ts`).
- `t3.json`, its schema URL, the `refs/t3code/*` hidden refs,
  `packaging/aur`, the Linux capture and keyring helpers (the Linux files in
  `apps/desktop/src/snapShot/`, `apps/desktop/gnome-extension/`, and `native/kde-snap-shot`,
  `native/hyprland-snap-shot` and `native/browser-secret`; J5 ships no Linux desktop build,
  register D19),
  and developer scripts under `scripts/` and
  `apps/server/scripts/`.

## Cloud and update posture

- Desktop publishing is configured only when `T3CODE_DESKTOP_UPDATE_REPOSITORY` or
  `GITHUB_REPOSITORY` is supplied; the fork does not hard-code an upstream update repository.
- Mobile Expo updates are on, from J5's own Expo project: the update URL is built from the project id
  in `scripts/lib/j5-branding.ts`, where upstream's names its own. Updates are published only by hand,
  with **update only** on `J5 iOS Build`.
- Mobile builds use the J5-owned Expo project `@jacksondr5/j5-code`, defined in
  `scripts/lib/j5-branding.ts`; `apps/mobile/app.config.ts` takes its owner from there, where
  upstream's names `pingdotgg`. `apps/mobile/eas.json` targets Apple team `46A73QH3S8`
  and App Store Connect app `6809314460`; preserve these fork destinations during pin advances.
  See [iOS distribution](docs/j5/runbooks/mobile-distribution.md).
- Clerk and relay remain optional and use the upstream `T3CODE_*` / `EXPO_PUBLIC_*`
  configuration names. No J5 relay or sign-in endpoints are provisioned by the build setup.
- Product usage telemetry reports to J5's own PostHog project (US region): the default
  `T3CODE_POSTHOG_KEY` in `apps/server/src/telemetry/AnalyticsService.ts` is J5's project token,
  not upstream's, and the default `T3CODE_POSTHOG_HOST` is PostHog's US host, `https://us.i.posthog.com`,
  where upstream's is its own relay, `https://ingest.t3.codes` (FORK.md case 86; a test pins it). Events,
  identifiers and the `T3CODE_TELEMETRY_ENABLED=false` opt-out are upstream's, unchanged. J5's release
  workflows stamp each build's `T3CODE_TELEMETRY_CHANNEL`, which upstream's set only in its own
  repository. Keep J5's token and host when an upstream advance touches those defaults.
  Dev servers started by `scripts/dev-runner.ts` send nothing unless started with
  `T3CODE_TELEMETRY_ENABLED=true` (upstream's default since v0.1.3), and then report to a second
  project, "J5 Code Dev" (`scripts/lib/j5-dev-telemetry.ts`).

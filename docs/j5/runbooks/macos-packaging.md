---
title: "Build and install J5 Code for macOS"
kind: runbook
---

# Build and install J5 Code for macOS

The local personal-use build below is ad-hoc signed. It has a valid local code signature but no Apple
Developer ID certificate or notarization ticket, so macOS may require a one-time manual approval.
Local builds omit the update feed unless `T3CODE_DESKTOP_UPDATE_REPOSITORY` or `GITHUB_REPOSITORY`
is configured. GitHub Actions builds use the J5 repository.

## Prerequisites

- Apple Silicon Mac with Xcode 26 or later. The build compiles the Apple Speech helper, which
  dictation uses on macOS 26, against the macOS 26 SDK, and stops with "Building the Apple Speech
  helper requires Xcode 26 or later" when it can't.
- `fnm`, Node from `.nvmrc`, and pnpm `12.14.0`.
- `rustup`; entering the repository selects Rust `1.95.0` from `rust-toolchain.toml` without
  changing the machine's default toolchain.
- A clean J5 checkout on the reviewed `j5/main` pin.

## Build

```sh
fnm install
fnm use
pnpm install --frozen-lockfile
pnpm dist:desktop:dmg:arm64 --adhoc-sign --output-dir release-j5
```

The output is `release-j5/J5-Code-<version>-arm64.dmg` plus the matching ZIP. No certificate,
Apple account, or signing secret is required.

Do not insert a standalone `--` before the build flags. With the repository's pnpm version,
that separator is forwarded to this script as a positional argument instead of being removed.

## Verify

Set `dmg_path` to the exact DMG produced by the build, replacing `<version>`, then mount it
read-only at a temporary path and check its identity and signature:

```sh
dmg_path="release-j5/J5-Code-<version>-arm64.dmg"
mount_dir="$(mktemp -d "${TMPDIR:-/tmp}/j5-dmg.XXXXXX")"
hdiutil attach "$dmg_path" -mountpoint "$mount_dir" -nobrowse -readonly
app_path="$mount_dir/J5 Code.app"
plutil -extract CFBundleDisplayName raw "$app_path/Contents/Info.plist"
plutil -extract CFBundleIdentifier raw "$app_path/Contents/Info.plist"
codesign --verify --deep --strict --verbose=2 "$app_path"
codesign -dv --verbose=4 "$app_path" 2>&1 | grep -F 'Signature=adhoc'
hdiutil detach "$mount_dir"
rmdir "$mount_dir"
```

The expected display name is `J5 Code`, the bundle ID is `codes.jackson.j5code`, and the signature
line is `Signature=adhoc`. These checks inspect the package; they do not launch the application
or verify its interactive behavior.

## Install and first launch

1. Open the verified DMG in Finder and drag **J5 Code** to `/Applications`.
2. In Finder, Control-click **J5 Code**, choose **Open**, then confirm **Open**. This records a
   one-time local Gatekeeper approval for the unnotarized build.
3. If macOS still blocks it, open **System Settings → Privacy & Security**, find the J5 Code notice,
   choose **Open Anyway**, and authenticate when prompted.

Do not disable Gatekeeper globally and do not remove quarantine recursively from `/Applications`.
J5 Code uses `~/.j5code` and J5-specific Application Support paths, so it can remain installed beside
T3 Code.

## GitHub Actions

A stable release promotes a nightly that has been dogfooded. Work on `j5/main` and nightlies carry
on while it is cut:

1. Run `J5 Stable` on `j5/main`:
   `gh workflow run j5-stable.yml -R Jacksondr5/j5code --ref j5/main [-f nightly=v<x.y.z>-nightly.<date>.<n>]`.
   Without `nightly` it promotes the newest nightly. It rebuilds that nightly's commit as `x.y.z`
   and publishes it as the latest release. It stops before building if `vx.y.z` already exists at
   another commit or `x.y.z` is older than the latest stable release.
2. It then pushes `j5/release-<x.y.z>`: `j5/main` with the four manifests at `x.y.z` and FORK.md's
   `Released pin:` set to the upstream pin the nightly was built on. j5.codes reads that line. Open
   the pull request from the link in the run's summary; the workflow cannot open it itself.

The next nightly counts up from `x.y.z` (after `0.0.52`, `0.0.53-nightly.*`) whether or not that
pull request has merged: `J5 Nightly` reads the latest stable release as well as the committed
version. A committed version newer than the latest stable is taken as is, so committing `0.1.0`
after `0.0.55` makes `0.1.0-nightly.*`.

If only the bump job failed, use **Re-run failed jobs**. If the release was published but another
job failed, dispatch J5 Stable again with `-f nightly=<tag>`, using the tag named in the failed
run's summary: the run sees the release is published, skips the builds, and pushes the bump branch.
Don't use **Re-run all jobs** on a run started without `nightly`: it picks the newest nightly
again, which may be a newer one.

If publishing the draft fails, for example because GitHub refuses to let the Actions token tag an
older commit, publish it by hand. First check that no newer stable release exists, since `--latest`
would move every install back to `x.y.z`:
`gh api repos/Jacksondr5/j5code/releases/latest --jq .tag_name`. Only if that prints an older
version (or nothing), run `gh release edit v<x.y.z> -R Jacksondr5/j5code --draft=false --latest`;
otherwise promote a newer nightly instead. Then make the bump branch by hand:
`node scripts/update-release-package-versions.ts <x.y.z>` on `j5/main`, set FORK.md's
`Released pin:` from the nightly commit's `Current pin:`, and push it as `j5/release-<x.y.z>`.

To try it without publishing, add `-f dry_run=true`, with `--ref <branch>` to try a branch's changes
to the workflows. A dry run builds everything into a draft release that nothing reads and pushes no
branch. A dry run of a version that is already published makes no draft, so delete only a draft:
`[[ "$(gh release view v<x.y.z> -R Jacksondr5/j5code --json isDraft --jq .isDraft)" == true ]] && gh release delete v<x.y.z> -R Jacksondr5/j5code --yes`.

For a preview, to test installs and updates from a branch before it merges:

1. On a branch cut from the work under test, run
   `node scripts/update-release-package-versions.ts <x.y.z>-preview.<yyyymmdd>.<n>`, using the next
   release's `x.y.z`, today's date, and a counter that starts at 1. Commit and push it as
   `j5/preview-<x.y.z>-<n>`. This branch is never merged.
2. Run `J5 Signed macOS Build` on that branch, then `J5 Release` with that build's numeric run ID.
   Keep the branch at that commit until the release is published: GitHub restricts release
   creation with the standard Actions token when the target commit is no longer a branch head or
   tag.
3. Install it by naming the version; nothing offers a preview on its own:
   - **Fresh server:** use the installer attached to that release, which is the one under test:
     `curl -fsSL https://github.com/Jacksondr5/j5code/releases/download/v<version>/install.sh | T3CODE_VERSION=<version> sh`.
   - **Installed server:** run `j5 update <version>` in a terminal and confirm the prompt.
   - **Desktop app:** install the release's DMG. It replaces the installed app and has no update
     feed, so reinstall a stable DMG to go back; its window title uses the nightly name. While it
     is installed, it offers to update a connected server to its own version, which is how an
     in-app server update is tested. The offer compares `x.y.z` only, so a server already on that
     `x.y.z`, stable or an earlier preview of it, gets no offer: return it to an older stable
     first, or use `j5 update <version>` on its machine.
4. A server on a preview follows previews. Return it to stable with
   `j5 update --channel stable`, adding `--allow-downgrade` if the stable release is older.
5. Delete the preview release, its tag, and the branch once the work has shipped.

A preview is a GitHub pre-release and is never marked latest. The stable installer URL,
`j5 update`, and desktop updates ignore it.

### Nightly

A nightly is `j5/main` as it stands, published for daily use ahead of a stable release. Nothing is
committed for one: the version is stamped into the four manifests during the build.

`J5 Nightly` runs every day at 11:17 UTC and builds only when `j5/main` has moved since the last
nightly, published at least six hours earlier. To publish one now, run `J5 Nightly` on `j5/main`;
a run started by hand always builds. Its only input, `self_hosted_macos`, is for
[macOS jobs GitHub doesn't pick up](#macos-jobs-github-doesnt-pick-up). It names the build
`<x.y.z>-nightly.<yyyymmdd>.<run>`, where `x.y.z` is the version `j5/main` commits when it is newer
than the latest stable release, and otherwise the next patch after the newer of the two, then runs
the signed macOS build and the release for that commit. The result is a GitHub pre-release, never
marked latest, tagged `v<version>`.

If the release job fails, re-run the failed job in that run: it reuses the draft release the first
attempt created. Running `J5 Nightly` again instead gets a new version and leaves that draft, with
its assets, orphaned, so delete the draft release first if you do. GitHub can refuse to let the
workflow tag a commit that is no longer a branch head; if `j5/main` moved during the run and
creating the release keeps failing for that reason, delete any draft and run `J5 Nightly` again on
the new head.

To move a machine to nightlies:

- **Fresh server:**
  `curl -fsSL https://github.com/Jacksondr5/j5code/releases/latest/download/install.sh | T3CODE_CHANNEL=nightly sh`.
- **Installed server:** `j5 update --channel nightly`. A server on a nightly follows nightlies, so
  later a plain `j5 update` takes the next one.
- **Mac app:** **Settings → About → Update track → Nightly**. This moves the app and every
  connected machine it can, as upstream's does, and lists the ones it skips and why. The app
  updates itself in place: one install, one profile and one database.

To return to stable when the stable build knows every migration the nightly ran:

- **Server:** `j5 update --channel stable`, adding `--allow-downgrade` while the newest stable is
  older than the nightly.
- **Mac app:** **Update track → Stable**. The switch checks each machine's database against the
  stable release and skips a machine whose database it doesn't support, saying why.

That is the case when the stable release was cut from the nightly's commit or a later one. It is
also the case when no nightly you ran migrated the database, which you can check: the server took
no `statev2.pre-migration-*.sqlite` snapshot in `~/.j5code/userdata` while you were on nightlies.
Otherwise the stable build is older than the database, and these steps would leave it running
against migrations it does not know. Use [Going back to an older build](#going-back-to-an-older-build)
instead.

Start with one server and one Mac. A nightly that changes the client-server or peer protocol splits
a mixed fleet until every machine has moved.

### macOS jobs GitHub doesn't pick up

GitHub's hosted macOS arm64 runners are sometimes short, and a macOS job is cancelled with "The job
was not acquired by Runner of type hosted even after multiple attempts". When a J5 Nightly, J5
Stable or J5 Release run fails only that way, `J5 macOS Capacity Retry` re-runs its failed jobs, up
to five attempts in all. If any other job failed, it leaves the run alone.

When a run stays failed, its `J5 macOS Capacity Retry` run says why: "reached the cap of 5" when
GitHub kept not picking the jobs up, or the job that failed on its own. Re-run the failed jobs by
hand once the runners recover, or fix the failure first.

To run the macOS jobs on your own Apple silicon Mac instead, start J5 Nightly, J5 Stable, J5 Release
or J5 Signed macOS Build by hand with `-f self_hosted_macos=true`. Its macOS jobs wait for a runner
labelled `j5-mac`. Then run `node scripts/j5/mac-runner.ts start` from a checkout on a machine where
`gh` is signed in as the repository owner and SSH reaches the Mac.

- **Setup, once:** on the controlling machine, write `~/.config/j5code/mac-runner.json` with
  `{"ssh": "<ssh destination of the Mac>"}`. Add `"runnerDir"` to change the runner folder on the
  Mac, `~/j5-mac-runner` by default. Then run `node scripts/j5/mac-runner.ts setup`. It installs a
  pinned runner and rustup into the runner folder, and checks for Xcode 26 or newer and Apple's
  Developer ID G2 intermediate. It is safe to re-run.
- **A GUI session:** `codesign` fails outside one, so the Mac's user must be logged in at the Mac or
  over Screen Sharing. Setup and start refuse without one.
- **One job at a time:** jobs share the user's keychain search list. `start` registers a single-use
  runner, waits for it to run one job, cleans up, then repeats. The default of two jobs fits J5
  Nightly and J5 Stable. A manual J5 Release or J5 Signed macOS Build has one macOS job, so use
  `start --jobs 1`. Ctrl-C stops it and cleans up.
- **stop and status:** `stop` stops the runner, deletes any leftover `j5-mac` registration and cleans
  up. `status` shows the Mac's state and any registered runner.

Only the repository owner's manual dispatches and re-runs can use this Mac. The job hook accepts
`j5/main`, `j5/release-<x.y.z>`, `j5/preview-<x.y.z>-<n>` and stable, nightly or preview release
tags. It stops the runner on any other job. Cleanup removes signing keychains a job left behind,
`~/setup-pnpm`, `~/.electron-gyp`, `~/Library/Caches/electron`, the notarytool cache and the runner's
work folder.

### Checking a build in a disposable Mac VM

From a trusted checkout, the repository owner can run
`node scripts/j5/mac-runner.ts vm start <full-commit-sha>` during an exclusive idle window. Review
the commit first. The controller checks the signed-in GitHub account and the current `j5/main` tip
before SSH. The guest checks the tip again before building. It runs packaging tests, builds and
verifies an unsigned DMG and ZIP, prints their checksums and discards the clone. It never registers
an Actions runner, receives signing credentials or publishes artifacts. Keep the controller's
GitHub and SSH access private to the owner. Fork workflow approvals do not grant VM access.

Set `vmDir` in the local runner config to a private folder on the Mac (mode 700). It needs
`bin/tart` (2.43.0), `bin/softnet` (0.26.0, root-owned setuid, executable only by the operator's
group and root), and a stopped `base` in its own `tart-home`. Use internal APFS directly. A nested
disk image under the VM disk can panic the host. Provision Softnet separately with administrator
approval. It blocks inbound connections and guest access to local networks and host services
except for bridge DNS. There is no fallback to shared networking.

Prepare the base from Apple media with a dedicated auto-login GUI user, the Tart guest agent
(v0.16.0) as a GUI LaunchAgent, SSH off, Gatekeeper and SIP on, Xcode 27.2, and a `~/tools` shell
file setting PATH for Node, pnpm and Rust. Leave out accounts, credentials, signing identities and
workspaces. Keep the base powered off between jobs.

#### Signed verification

Use this only for a reviewed commit at the tip of `j5/main`. Reserve the Mac exclusively, check
that no Simulators are running or reserved, and check memory pressure before each command. Run
one at a time, using the same full commit ID for both.

```sh
node scripts/j5/mac-runner.ts vm sign "$sha" desktop
node scripts/j5/mac-runner.ts vm sign "$sha" cli
```

Each command creates a fresh clone. The desktop job uses the signed release build and checks
the mounted app's bundle ID, Developer ID team, strict code signature, stapled ticket and
Gatekeeper assessment. The CLI job runs the startup tests, builds the signed archive, waits for
Apple to accept the submission, checks its team and hardened runtime, and smoke-tests it. A bare
executable cannot carry a stapled ticket. Both submit to Apple and discard the output. Neither
registers a runner, uploads artifacts to GitHub or changes which runner a workflow uses. Keep
using the hosted jobs and the manual backup above for releases.

The base needs the Developer ID G2 intermediate. Verify the SSH host key before connecting.
In the controller's private config, set `vmSigningProvider` to the absolute path of an owner-only
executable outside the checkout. The controller rechecks the GitHub owner and main tip before
calling it with the SHA and target. The provider reads the guest's one-use PEM certificate from
stdin. At the credential source, encrypt a UTF-8 JSON object with the same five signing inputs
as J5 Signed macOS Build (`CSC_LINK` as base64 P12, `CSC_KEY_PASSWORD`, `APPLE_API_KEY` as PEM,
`APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) and `APPLE_TEAM_ID`. Return only the binary CMS envelope
on stdout, for example with `openssl cms -encrypt -binary -aes256 -outform DER "$recipient"`.
The provider must use pipes for secret inputs and keep them out of arguments, logs and config.
Only inside the guest do the macOS Keychain tools take passwords as command arguments.

The guest creates its recipient key, signing files and temporary keychain on a RAM disk.
The controller and the Mac relay the encrypted envelope over SSH and Tart stdin. The host,
base image, provider, reviewed source and dependencies are trusted. Clone deletion alone
does not securely erase disk blocks or backups.

#### Stopping or recovering a VM

Ctrl-C or a disconnected controller cancels the build. Use `vm status` to check for a running
job or an interrupted cleanup. Use `vm stop` to request cancellation or remove an orphaned clone,
then check for `idle` before starting another job.

### Going back to an older build

The policy is to roll forward: a broken nightly is fixed by the next nightly. This section is for
going back to a build that lacks a migration the newer build ran. An older build starts against a
newer database without complaint and fails later, at query time. So going back to a build from
before a migration needs the database from before that migration too.

The server keeps that database. Before a new version runs any migration it copies the database to
`~/.j5code/userdata/statev2.pre-migration-u<upstream>-j<j5>.sqlite`, named for the newest upstream
and J5 migrations the database had recorded, and keeps the three most recent copies. Everything
written after the copy is lost by restoring it.

The first snapshot a machine takes when it moves off 0.0.48 (`statev2.pre-migration-u055-j029.sqlite`
on a machine that was up to date; the numbers depend on the machine) is the only copy from before
the ledger was re-keyed to projects. The cap deletes it at the third later update that migrates, so
copy it somewhere else if you want to keep it. The older `statev2.pre-j5-031.sqlite` and
`statev2.pre-upstream-renumber.sqlite` files, from earlier builds, are never deleted by the cap;
remove them by hand when you no longer want them.

**A person runs this, from a terminal outside J5 Code. An agent running inside the J5 Code server
being rolled back must not:** step 1 stops that server, which ends the agent partway through and
leaves the database moved aside with nothing in its place. An agent asked to roll back its own
server stops and hands these steps to the person. In an emergency:

1. Stop everything that has the database open: quit the Mac app, and stop the server
   (`systemctl --user stop j5code.service` on Linux,
   `launchctl bootout gui/$(id -u)/codes.jackson.j5code.service` on macOS).
2. Move the newer database aside and copy the snapshot into its place. There can be up to three
   snapshots: `ls -l` shows when each was written, and the one to restore is the one written when
   the build you are leaving first started.

   ```sh
   cd ~/.j5code/userdata
   ls -l statev2.pre-migration-*.sqlite
   snapshot=statev2.pre-migration-u<upstream>-j<j5>.sqlite
   aside=../db-aside-$(date +%Y%m%d-%H%M%S)
   test -f "$snapshot" && mkdir "$aside" &&
     mv statev2.sqlite "$aside"/ &&
     { [ ! -e statev2.sqlite-wal ] || mv statev2.sqlite-wal "$aside"/; } &&
     { [ ! -e statev2.sqlite-shm ] || mv statev2.sqlite-shm "$aside"/; } &&
     cp "$snapshot" statev2.sqlite &&
     echo "Restored $snapshot. The newer database is in $aside."
   ```

   It stops at the first step that fails, and has worked only if it prints the last line. The
   snapshot is copied, not moved, so it is still there to restore again.

3. Install the older build, which starts the server on it: `j5 update <stable> --allow-downgrade`.
   On the Mac, install the stable DMG. Do not open the nightly app to change its Update track: it
   would start on the restored database and migrate it again before it downgrades.

Restore before the older build starts, in that order: an older build must never run against the
newer database. If the nightly starts again first, it copies and migrates again, which costs only
the time to repeat step 2.

## What the workflows do

`J5 Release` publishes one GitHub Release, tagged `v<version>` at the build's commit, containing:

- the signed and notarized Apple Silicon DMG and ZIP, with their blockmaps and the update feed for
  the channel: `latest-mac.yml` for a stable release, `nightly-mac.yml` for a nightly, and none
  for a preview, which no install updates to;
- the unsigned Windows x64 installer `J5-Code-<version>-x64.exe`, its blockmap, and its update feed:
  `latest.yml` for a stable release, `nightly.yml` for a nightly, none for a preview;
- self-contained CLI archives `t3-<version>-darwin-arm64.tar.gz` (Developer ID signed and notarized),
  `t3-<version>-linux-x64.tar.gz` and `t3-<version>-win32-x64.zip` (unsigned), built and
  smoke-tested in the release run from the same commit. The executable embeds a newer Node than the
  one tests run on, so the run also runs the database startup tests on that Node, on Linux and macOS;
- `install.sh`, `install.ps1`, and `SHA256SUMS` over the archives and both installers;
- `release-metadata.json`, the database migration levels the release carries.

Run by hand with a build's run ID, its resolve job reads the version from the build commit's four
manifests, which must agree, and publishes only a preview. Called by `J5 Nightly` or `J5 Stable`,
it is given the commit and a nightly or stable version, stamps the version before building, and
builds the desktop app in the same run. The version must be at least 0.0.44 (0.0.43 and earlier
were npm releases). If a release for that version already exists at a different commit, or a draft
left by a failed run targets one, the run fails. If it is already published from the same commit
with `SHA256SUMS` attached, the run does nothing. The workflow uses GitHub-hosted runners and does
not deploy relay or Vercel services.

The install one-liner (`https://github.com/Jacksondr5/j5code/releases/latest/download/install.sh`),
`j5 update`, the background service, and desktop SSH remote launch all download from these releases.
J5 no longer publishes to npm. The CLI executable is `j5`; its workspace name remains `t3` to preserve
upstream task references and Effect service identifiers. The archive's program is `j5`.

`J5 Signed macOS Build` builds an Apple Silicon DMG and ZIP on a GitHub-hosted macOS runner,
signs with Developer ID, and notarizes the app. It verifies the mounted app's identity (J5 Code, or
J5 Code (Nightly) for a nightly version), signature, notarization ticket, and Gatekeeper assessment
before uploading artifacts for 30 days. It does not create a GitHub Release. Run by hand it builds
the branch it was started on at the version that branch commits; `J5 Release` calls it with a
commit and a version to stamp. The workflow uses the Apple signing secrets and
`APPLE_TEAM_ID` repository variable; it converts the P12 export to a Keychain-compatible format.
Clerk passkey provisioning is only required when Clerk/passkey configuration is supplied.

`J5 Windows Build` runs only when `J5 Release` calls it, at the commit and version of the release,
after the release run has built the win32-x64 resource monitor and the linux-x64 CLI archive. On a
GitHub-hosted Windows runner it builds and smoke-tests the win32-x64 CLI archive, then packages the
NSIS installer with that Linux archive embedded as the runtime for the app's WSL backend. Neither is
code-signed, so Windows SmartScreen warns before the installer runs. Signing needs an Azure Artifact
Signing account; upstream's `release-desktop.yml` shows the secrets and the `--signed` flag that
turn it on.

- `J5 CI` runs formatting, lint, typecheck, and unit-test gates on every PR, and on
  pushes to `j5/main`, `j5/release-<version>`, and `j5/preview-<x.y.z>-<n>`.

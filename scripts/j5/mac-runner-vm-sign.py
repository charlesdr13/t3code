"""Runs only in the disposable guest after the reviewed checkout and frozen install."""

import base64
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import uuid


def run(stage, script, env=None, data=None):
    # Signing commands can print identities, tool arguments and even the environment on errors.
    result = subprocess.run(["/bin/bash", "-euo", "pipefail", "-c", script],
                            input=data or b"", env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if result.returncode:
        sys.exit(stage + " failed.")
    return result.stdout


def credentials(directory):
    cert = run("Guest recipient", """
        cd "$RUNNER_TEMP"
        /usr/bin/openssl req -x509 -newkey rsa:3072 -nodes -days 1 -subj /CN=job \
          -keyout recipient.key -outform DER
    """)
    print("J5-RECIPIENT " + base64.b64encode(cert).decode(), flush=True)
    try:
        envelope = base64.b64decode(sys.stdin.buffer.readline().rstrip(), validate=True)
        decoded = run("Credential decryption", """
            /usr/bin/openssl cms -decrypt -binary -inform DER -inkey "$RUNNER_TEMP/recipient.key"
        """, data=envelope)
        values = json.loads(decoded)
        keys = ("CSC_LINK", "CSC_KEY_PASSWORD", "APPLE_API_KEY", "APPLE_API_KEY_ID",
                "APPLE_API_ISSUER", "APPLE_TEAM_ID")
        if (not isinstance(values, dict) or set(values) != set(keys)
                or not all(isinstance(v, str) and v.strip() and "\0" not in v for v in values.values())
                or not re.fullmatch("[A-Z0-9]+", values["APPLE_API_KEY_ID"])
                or not re.fullmatch("[A-Z0-9]+", values["APPLE_TEAM_ID"])):
            raise ValueError
        return values
    except ValueError:
        sys.exit("Invalid signing inputs.")
    finally:
        (directory / "recipient.key").unlink()


def desktop(env):
    run("Desktop signing and notarization", """
        pnpm dist:desktop:dmg:arm64 --signed --output-dir release-j5 >/dev/null
        hdiutil verify "release-j5/J5-Code-$RELEASE_VERSION-arm64.dmg"
        unzip -tq "release-j5/J5-Code-$RELEASE_VERSION-arm64.zip"
    """, env)
    print("Signed desktop build, DMG and ZIP integrity passed.")
    run("Mounted app verification", r"""
        mount_dir="$(mktemp -d)"
        hdiutil attach "release-j5/J5-Code-$RELEASE_VERSION-arm64.dmg" -mountpoint "$mount_dir" -nobrowse -readonly
        trap 'hdiutil detach "$mount_dir"; rmdir "$mount_dir"' EXIT
        app="$mount_dir/J5 Code.app"
        test "$(plutil -extract CFBundleDisplayName raw "$app/Contents/Info.plist")" = "J5 Code"
        test "$(plutil -extract CFBundleIdentifier raw "$app/Contents/Info.plist")" = "codes.jackson.j5code"
        codesign --verify --deep --strict "$app"
        details="$(codesign -dv --verbose=4 "$app" 2>&1)"
        grep -Fx "TeamIdentifier=$APPLE_TEAM_ID" <<<"$details"
        grep -F 'Authority=Developer ID Application:' <<<"$details"
        xcrun stapler validate "$app"
        spctl --assess --type execute "$app"
    """)
    print("Mounted app identity, codesign --verify --deep --strict, Team ID, stapler validate and spctl passed.")


def cli(env):
    run("CLI signing and notarization", r"""
        keychain="$J5_SIGNING_DIR/j5-cli-signing.keychain-db"
        password="$(openssl rand -hex 16)"
        security create-keychain -p "$password" "$keychain"
        security set-keychain-settings -lut 21600 "$keychain"
        security unlock-keychain -p "$password" "$keychain"
        security import "$CSC_LINK" -k "$keychain" -P "$CSC_KEY_PASSWORD" -T /usr/bin/codesign
        security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain"
        security list-keychains -d user -s "$keychain" $(security list-keychains -d user | tr -d '"')
        identity="$(security find-identity -v -p codesigning "$keychain" | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p')"
        test -n "$identity"
        export T3CODE_CLI_MAC_SIGN_IDENTITY="$identity"
        pnpm exec node scripts/build-cli-archive.ts --platform mac --arch arm64 --version "$RELEASE_VERSION" \
          --resource-monitor-dir cli-resource-monitor --notary-submission-file "$RUNNER_TEMP/submission"
        test -s "$RUNNER_TEMP/submission"
        pnpm exec node scripts/build-cli-archive.ts await-notarization --submission-file "$RUNNER_TEMP/submission"
    """, env)
    print("CLI notarization accepted.")


def verify_cli():
    run("CLI verification", r"""
        archive="release-cli/t3-$RELEASE_VERSION-darwin-arm64.tar.gz"
        scratch="$(mktemp -d)"
        tar -xzf "$archive" -C "$scratch" --strip-components=1
        codesign --verify --strict "$scratch/j5"
        details="$(codesign -dv --verbose=4 "$scratch/j5" 2>&1)"
        grep -Fx "TeamIdentifier=$APPLE_TEAM_ID" <<<"$details"
        grep -E '^CodeDirectory .*flags=0x[0-9a-f]*\(runtime\)' <<<"$details"
        pnpm exec node scripts/smoke-cli-archive.ts --archive "$archive" --expect-version "$RELEASE_VERSION"
    """)
    print("CLI codesign --verify --strict, Team ID, hardened runtime and smoke test passed.")


def sign(directory, target):
    os.environ.update(RUNNER_TEMP=str(directory), GITHUB_ENV=str(directory / "env"))
    values = credentials(directory)
    os.environ["APPLE_TEAM_ID"] = values["APPLE_TEAM_ID"]
    env = {**os.environ, **values, "T3CODE_APPLE_TEAM_ID": values["APPLE_TEAM_ID"]}
    try:
        run("Signing preparation", "bash scripts/j5/prepare-macos-signing.sh", env)
        env.update(dict(line.split("=", 1) for line in (directory / "env").read_text().splitlines()))
        print("Signing inputs prepared in guest memory.")
        (desktop if target == "desktop" else cli)(env)
    finally:
        run("Keychain cleanup", """
            bash scripts/j5/remove-macos-signing.sh
            test ! -e "$J5_SIGNING_DIR"
            security find-identity -v -p codesigning | grep -E '^[[:space:]]*0 valid identities found$'
        """, {**os.environ, "J5_SIGNING_DIR": next(directory.glob("j5-signing.*"), directory / "absent")})
        print("Signing files removed and zero valid identities found.")


def main(sha, target):
    os.umask(0o077)
    version = json.loads(Path("apps/server/package.json").read_text())["version"]
    if target not in ("desktop", "cli") or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version):
        sys.exit("Expected the committed version on main.")
    os.environ.update(RELEASE_VERSION=version, T3CODE_TELEMETRY_CHANNEL="stable",
                      T3CODE_DESKTOP_UPDATE_REPOSITORY="Jacksondr5/j5code")
    run("Developer ID G2 intermediate", """
        security find-certificate -a -Z -c "Developer ID Certification Authority" |
          grep -i 'SHA-256 hash: F16CD3C54C7F83CEA4BF1A3E6A0819C8AAA8E4A1528FD144715F350643D2DF3A'
    """)
    if target == "cli":
        run("CLI build", """
            test "$(node --version)" = "v26.13.1"
            pnpm exec vp run --filter t3 build
            pnpm exec node scripts/apply-web-brand-assets.ts production apps/server/dist/client
            VP_NODE_VERSION=26.13.1 pnpm exec node apps/server/scripts/cli.ts build-exe --verbose
        """)
        run("CLI startup tests", """
            cd apps/server
            pnpm exec vp test run src/j5/persistence src/persistence src/serverRuntimeState.test.ts
        """)
        print("CLI build and startup tests passed.")
        run("CLI resource monitor", """
            cargo +1.95.0 build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target aarch64-apple-darwin
            mkdir -p cli-resource-monitor/darwin-arm64
            cp native/resource-monitor/target/aarch64-apple-darwin/release/t3-resource-monitor cli-resource-monitor/darwin-arm64/
        """)
    if run("Checkout verification", "git rev-parse HEAD").decode().strip() != sha:
        sys.exit("Unexpected checkout.")
    print("Verified", target, version, sha)
    volume = "sign-" + uuid.uuid4().hex
    device = run("Guest RAM disk", "hdiutil attach -nomount ram://524288").decode().strip()
    try:
        subprocess.run(["diskutil", "eraseVolume", "HFS+", volume, device], check=True,
                       stdout=subprocess.DEVNULL)
        with tempfile.TemporaryDirectory(dir="/Volumes/" + volume) as folder:
            sign(Path(folder), target)
    finally:
        subprocess.run(["hdiutil", "detach", device], check=True, stdout=subprocess.DEVNULL)
        print("Guest RAM disk detached.")
    if target == "cli":
        verify_cli()


if __name__ == "__main__":
    main(*sys.argv[1:])

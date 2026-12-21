"""Mac side of mac-runner.ts vm. Runs under the system Python with Xcode installed."""

import fcntl
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import plistlib
import re
import select
import signal
import subprocess
import sys
import time
import uuid

# Softnet 0.26.0, the extracted executable. Older versions lack directional rules.
SOFTNET_SHA256 = "2ea5572268f814317bc3944d1352032f1f4dafe00bfe453eefc64e9dc32627a3"
PREPARE = r"""
set -euo pipefail
cd "$HOME"
source ./tools
export CI=1 GIT_TERMINAL_PROMPT=0
test "$(stat -f %Su /dev/console)" = "$(id -un)"
launchctl print "gui/$(id -u)" >/dev/null
security find-identity -v -p codesigning | grep -E '^[[:space:]]*0 valid identities found$'
spctl --status | grep 'assessments enabled'
csrutil status | grep 'status: enabled'
test ! -e runner/.credentials
test ! -e runner/.runner
mkdir workspace
cd workspace
git init -q
git fetch -q --depth 1 --no-tags https://github.com/Jacksondr5/j5code.git refs/heads/j5/main
test "$(git rev-parse FETCH_HEAD)" = "$1"
git checkout -q --detach FETCH_HEAD
pnpm install --frozen-lockfile --reporter=append-only
"""
DESKTOP_TESTS = "pnpm exec vp test run scripts/build-desktop-artifact.test.ts scripts/sign-macos.test.ts\n"
BUILD = PREPARE + DESKTOP_TESTS + r"""
export CSC_IDENTITY_AUTO_DISCOVERY=false
pnpm dist:desktop:dmg:arm64 --output-dir release-j5
hdiutil verify release-j5/*.dmg >/dev/null
unzip -tq release-j5/*.zip
shasum -a 256 release-j5/*.dmg release-j5/*.zip
"""


def output(*args):
    return subprocess.check_output(args, stdin=subprocess.DEVNULL, timeout=30)


def check_helper():
    helper = Path("bin/softnet")
    if not helper.is_file():
        sys.exit("Install the pinned Softnet helper first.")
    mode = helper.stat().st_mode
    if (helper.stat().st_uid != 0 or not mode & 0o4000 or mode & 0o027
            or hashlib.sha256(helper.read_bytes()).hexdigest() != SOFTNET_SHA256):
        sys.exit("Expected the pinned, root-owned setuid Softnet executable.")


def network():
    blocked = {"@host", "@peers", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
               "100.64.0.0/10", "169.254.0.0/16", "127.0.0.0/8", "224.0.0.0/4"}
    # Include directly connected public subnets and point-to-point interfaces.
    for line in output("/sbin/ifconfig", "-a").decode().splitlines():
        fields = line.split()
        if fields[:1] != ["inet"]:
            continue
        mask = ipaddress.IPv4Address(int(fields[fields.index("netmask") + 1], 16))
        blocked.add(str(ipaddress.IPv4Network(f"{fields[1]}/{mask}", strict=False)))
        if fields[2] == "-->":
            blocked.add(f"{fields[3]}/32")
    # DHCP advertises the bridge as DNS. Only DNS may use it. The stateful
    # inbound block permits replies to guest-initiated connections.
    return ["--net-softnet", "--net-softnet-allow=out proto udp @host port 53",
            "--net-softnet-block=in 0.0.0.0/0," + ",".join("out " + dest for dest in sorted(blocked))]


def check_storage():
    base = Path("tart-home/vms/base")
    device = output("df", "-P", base).splitlines()[-1].split()[0]
    info = plistlib.loads(output("diskutil", "info", "-plist", device))
    # A disk image underneath the guest disk has panicked a macOS host.
    if (info["FilesystemType"] != "apfs" or not info["Internal"]
            or info["BusProtocol"] == "Disk Image" or base.is_symlink()
            or (base / "disk.img").is_symlink() or base.stat().st_dev != base.parent.stat().st_dev
            or base.stat().st_dev != Path.cwd().stat().st_dev):
        sys.exit("Use a direct clone on internal APFS.")
    if json.loads(output("tart", "get", "base", "--format", "json"))["State"] != "stopped":
        sys.exit("Expected a stopped base.")


def cleanup(lease):
    name = lease.name
    clone = Path("tart-home/vms") / name
    if clone.is_symlink():
        sys.exit("Refusing to delete a symlink.")
    if clone.exists():
        if json.loads(output("tart", "get", name, "--format", "json"))["Running"]:
            output("tart", "stop", name, "--timeout", "15")
        output("tart", "delete", name)
        if clone.exists():
            sys.exit("Clone still exists. Run vm stop before the next build.")
    (lease / "cancel").unlink(missing_ok=True)
    lease.rmdir()
    print("Removed", name)


def build(lease, sha, flags, target=None, signer=None):
    name = lease.name
    deadline = time.monotonic() + 3600

    def check(timeout=0, receiver=None):
        readable = select.select([sys.stdin], [], [], timeout)[0]
        if (lease / "cancel").exists():
            sys.exit("Controller disconnected or job cancelled.")
        if time.monotonic() >= deadline:
            sys.exit("VM job timed out.")
        if readable:
            data = os.read(sys.stdin.fileno(), 16384) if receiver and not receiver.closed else b""
            if not data:
                sys.exit("Controller disconnected or job cancelled.")
            receiver.write(data)
            receiver.flush()
            if data.endswith(b"\n"):
                receiver.close()

    check()
    print("Cloning", name)
    output("tart", "clone", "base", name)
    check()
    vm = subprocess.Popen(["tart", "run", name, "--no-graphics", "--no-audio",
                           "--no-clipboard", "--no-usb-accessories", *flags], stdin=subprocess.DEVNULL)
    try:
        ready = 'test "$(stat -f %Su /dev/console)" = "$(id -un)"'
        boot_deadline = time.monotonic() + 120
        while time.monotonic() < boot_deadline:
            check(1)
            if vm.poll() is not None:
                sys.exit("Tart exited during startup.")
            try:
                result = subprocess.run(["tart", "exec", name, "/bin/bash", "-c", ready],
                                        stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
            except subprocess.TimeoutExpired:
                continue
            if result.returncode == 0:
                break
        else:
            sys.exit("Guest GUI session unavailable.")
        check()
        if target:
            # Reserve stdout for the guest's recipient and fixed verification messages.
            prepare = PREPARE + (DESKTOP_TESTS if target == "desktop" else "")
            script = '{\n' + prepare + '} >&2\nexec /usr/bin/python3 -I -u -c "$2" "$1" "$3"'
            job = subprocess.Popen(["tart", "exec", "-i", name, "/bin/bash", "-c", script,
                                    "sign", sha, signer, target], stdin=subprocess.PIPE)
        else:
            job = subprocess.Popen(["tart", "exec", name, "/bin/bash", "-c", BUILD, "build", sha],
                                   stdin=subprocess.DEVNULL)
        try:
            while job.poll() is None:
                check(1, job.stdin if target else None)
            if job.returncode:
                sys.exit("Signed build failed." if target else "Unsigned build failed.")
        finally:
            if job.poll() is None:
                job.kill()
                job.wait()
    finally:
        if vm.poll() is None:
            output("tart", "stop", name, "--timeout", "15")
        vm.wait(timeout=30)


def main():
    os.umask(0o077)
    # SSH EOF cancels the job through check(), preserving the cleanup handler.
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    os.chdir(sys.argv[1])
    root = Path.cwd()
    if ":" in str(root) or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        sys.exit("Use a private VM directory owned by this user.")
    os.environ.clear()
    os.environ.update(PATH=f"{root}/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME=str(Path.home()),
                      CI="1", TART_HOME=str(root / "tart-home"), TART_NO_AUTO_PRUNE="1")
    action = sys.argv[2]
    if output("tart", "--version").strip() != b"2.43.0":
        sys.exit("Expected Tart 2.43.0.")
    with open("vm.lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            active = False
        except BlockingIOError:
            active = True
        leases = list(root.glob("job-*"))
        if action == "status":
            print("active" if active else "recovery required" if leases else "idle")
            return
        if action == "stop":
            if active and not leases:
                sys.exit("VM starting or stopping. Check vm status and retry.")
            for lease in leases:
                if not re.fullmatch(r"job-[0-9a-f]{32}", lease.name) or lease.is_symlink():
                    sys.exit("Unrecognized job directory.")
                if active:
                    (lease / "cancel").touch()
                    print("Requested cancellation of", lease.name)
                else:
                    cleanup(lease)
            return
        if active or leases:
            sys.exit("VM busy or recovery required. Check vm status and vm stop.")
        if action not in ("start", "sign") or not re.fullmatch(r"[0-9a-f]{40}", sys.argv[3]):
            sys.exit("Expected a full commit ID.")
        target = None
        if action == "sign":
            if len(sys.argv) != 5 or sys.argv[4] not in ("desktop", "cli") or not guest:
                sys.exit("Expected a signed desktop or CLI job.")
            target = sys.argv[4]
        check_storage()
        check_helper()
        flags = network()
        lease = root / ("job-" + uuid.uuid4().hex)
        lease.mkdir()
        try:
            build(lease, sys.argv[3], flags, target, guest if target else None)
        finally:
            cleanup(lease)


if __name__ == "__main__":
    main()

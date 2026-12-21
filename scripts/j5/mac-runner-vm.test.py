import base64
import importlib.util
import io
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location("vm", Path(__file__).with_name("mac-runner-vm.py"))
vm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vm)
spec = importlib.util.spec_from_file_location("sign", Path(__file__).with_name("mac-runner-vm-sign.py"))
sign = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sign)


class MacVMTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(temp.name)
        self.base = Path("tart-home/vms/base")
        self.base.mkdir(parents=True)
        self.lease = Path("job-" + "a" * 32)
        self.lease.mkdir()
        self.clone = self.base.with_name(self.lease.name)

    def test_rejects_nested_image_and_unprivileged_helper(self):
        info = plistlib.dumps(dict(FilesystemType="apfs", Internal=True, BusProtocol="Disk Image"))
        with patch.object(vm, "output", side_effect=[b"disk", info]):
            with self.assertRaisesRegex(SystemExit, "internal APFS"):
                vm.check_storage()
        Path("bin").mkdir()
        Path("bin/softnet").touch()
        with self.assertRaisesRegex(SystemExit, "Softnet"):
            vm.check_helper()

    def test_block_list_covers_interfaces_peers_and_inbound_traffic(self):
        interfaces = (b"inet 203.0.113.7 netmask 0xffffff00 broadcast 203.0.113.255\n"
                      b"inet 100.64.0.2 --> 100.64.0.1 netmask 0xffffffff")
        with patch.object(vm, "output", return_value=interfaces):
            flags = vm.network()
        rules = next(f.split("=", 1)[1] for f in flags if f.startswith("--net-softnet-block="))
        for rule in ("out 203.0.113.0/24", "out 100.64.0.1/32", "out 100.64.0.0/10",
                     "out @host", "out @peers", "out 169.254.0.0/16", "in 0.0.0.0/0"):
            self.assertIn(rule, rules.split(","))

    def test_guest_agent_can_be_unreachable_during_boot(self):
        machine = Mock()
        machine.poll.return_value = None
        job = Mock(returncode=0)
        job.poll.return_value = 0
        probes = [subprocess.TimeoutExpired("tart", 10), subprocess.CompletedProcess("tart", 0)]
        with patch.object(vm, "output"), patch.object(vm.select, "select", return_value=([], [], [])), \
                patch.object(subprocess, "Popen", side_effect=[machine, job]), \
                patch.object(subprocess, "run", side_effect=probes):
            vm.build(self.lease, "b" * 40, [])

    def test_disconnect_or_cancel_stops_before_clone(self):
        with patch.object(vm.select, "select", return_value=([sys.stdin], [], [])):
            with self.assertRaisesRegex(SystemExit, "disconnected"):
                vm.build(self.lease, "b" * 40, [])
        (self.lease / "cancel").touch()
        with patch.object(vm.select, "select", return_value=([], [], [])):
            with self.assertRaisesRegex(SystemExit, "cancelled"):
                vm.build(self.lease, "b" * 40, [])

    def test_cancel_during_credential_handoff_does_not_forward_input(self):
        machine = Mock()
        machine.poll.return_value = None
        job = Mock(stdin=io.BytesIO())
        job.poll.return_value = None

        def ready(readers, writers, errors, timeout):
            if job.poll.called:
                (self.lease / "cancel").touch()
                return [sys.stdin], [], []
            return [], [], []

        with patch.object(vm, "output"), patch.object(vm.select, "select", side_effect=ready), \
                patch.object(subprocess, "Popen", side_effect=[machine, job]), \
                patch.object(subprocess, "run", return_value=subprocess.CompletedProcess("tart", 0)), \
                patch.object(os, "read", return_value=b"fixture"):
            with self.assertRaisesRegex(SystemExit, "cancelled"):
                vm.build(self.lease, "b" * 40, [], "desktop", "sign")
        self.assertEqual(job.stdin.getvalue(), b"")

    def test_guest_only_accepts_the_signing_fields_and_removes_the_recipient_key(self):
        values = dict(CSC_LINK="fixture", CSC_KEY_PASSWORD="fixture", APPLE_API_KEY="fixture",
                      APPLE_API_KEY_ID="EXAMPLE", APPLE_API_ISSUER="fixture", APPLE_TEAM_ID="TEAM")
        for payload in [values, dict(values, PATH="/other"), dict(values, APPLE_API_KEY_ID="../key"),
                        dict(values, APPLE_API_ISSUER="")]:
            output = io.StringIO()

            def seal():
                cert = base64.b64decode(output.getvalue().split()[1])
                pem = subprocess.check_output(["openssl", "x509", "-inform", "DER"], input=cert)
                Path("public.pem").write_bytes(pem)
                envelope = subprocess.check_output(
                    ["openssl", "cms", "-encrypt", "-binary", "-aes256", "-outform", "DER", "public.pem"],
                    input=json.dumps(payload).encode())
                return base64.b64encode(envelope) + b"\n"

            with patch.dict(os.environ, RUNNER_TEMP=str(Path.cwd())), patch.object(sys, "stdout", output), \
                    patch.object(sys, "stdin") as stream:
                stream.buffer.readline.side_effect = seal
                if payload is values:
                    self.assertEqual(sign.credentials(Path.cwd()), values)
                else:
                    with self.assertRaisesRegex(SystemExit, "Invalid signing inputs"):
                        sign.credentials(Path.cwd())
            self.assertFalse(Path("recipient.key").exists())
            self.assertNotIn("fixture", output.getvalue())

    def test_failed_build_removes_signing_files_without_exposing_child_output(self):
        scripts = Path("scripts/j5")
        scripts.mkdir(parents=True)
        (scripts / "prepare-macos-signing.sh").write_text(
            'mkdir "$RUNNER_TEMP/j5-signing.test"\necho "$CSC_KEY_PASSWORD" >&2\nexit 1\n')
        (scripts / "remove-macos-signing.sh").write_text('rmdir "$J5_SIGNING_DIR"\n')
        Path("security").write_text("#!/bin/sh\necho '0 valid identities found'\n")
        Path("security").chmod(0o755)
        with patch.dict(os.environ, PATH=str(Path.cwd()) + ":" + os.environ["PATH"]), \
                patch.object(sign, "credentials", return_value=dict(APPLE_TEAM_ID="TEAM", CSC_KEY_PASSWORD="fixture")):
            with self.assertRaisesRegex(SystemExit, "^Signing preparation failed[.]$"):
                sign.sign(Path.cwd(), "desktop")
        self.assertFalse(Path("j5-signing.test").exists())

    def test_failed_delete_holds_lease_until_recovery_and_preserves_base(self):
        self.clone.mkdir()
        with patch.object(vm, "output", side_effect=[
            b'{"Running":false}', subprocess.CalledProcessError(1, "delete")
        ]):
            with self.assertRaises(subprocess.CalledProcessError):
                vm.cleanup(self.lease)
        self.assertTrue(self.lease.exists())

        def tart(command, action, name, *args):
            self.assertEqual((command, name), ("tart", self.lease.name))
            if action == "get":
                return b'{"Running":false}'
            self.assertEqual(action, "delete")
            self.clone.rmdir()

        with patch.object(vm, "output", side_effect=tart):
            vm.cleanup(self.lease)
        self.assertFalse(self.lease.exists())
        self.assertEqual(list(self.base.parent.iterdir()), [self.base])


if __name__ == "__main__":
    unittest.main()

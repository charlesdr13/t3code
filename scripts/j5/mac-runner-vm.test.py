import importlib.util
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

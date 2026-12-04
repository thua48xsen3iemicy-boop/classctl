"""Exercise coordinator activation and recovery without real system services."""

from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent / "classctl_teacher/files"))
import update_teacher as updater


class UpdateTeacherTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        base = root / "opt"
        self.current = base / ("a" * 40)
        self.target = base / ("b" * 40)
        self.backup = root / "puppet-teacher.previous"
        self.unit = root / "classctl-server"
        self.installer = self.target / "ops/ssh/host.sh"
        self.installer.parent.mkdir(parents=True)
        self.installer.touch()
        (self.target / "server").mkdir()
        (self.target / "server/live.py").touch()

        base_patch = patch.object(updater, "BASE", base)
        base_patch.start()
        self.addCleanup(base_patch.stop)
        output_patch = patch.object(subprocess, "check_output", return_value=self.target.name + "\n")
        output_patch.start()
        self.addCleanup(output_patch.stop)
        run_patch = patch.object(subprocess, "run")
        self.run_command = run_patch.start()
        self.run_command.return_value.returncode = 0
        self.addCleanup(run_patch.stop)

    def service_config(self, release, systemd):
        args = (
            f"{release}/server/live.py --host 0.0.0.0 --port 18767 --ui-port 18768 "
            "--db /var/lib/classctl/coordinator/room.sqlite --policy /etc/classctl/policy.json "
            "--ca /etc/classctl/server/ca.pem --cert /etc/classctl/server/cert.pem "
            "--key /etc/classctl/server/key.pem"
        )
        python = f"{release}/.venv/bin/python"
        if systemd:
            return f"[Service]\nUser=classctl-server\nExecStart={python} {args}\n"
        return (
            f'#!/sbin/openrc-run\ncommand="{python}"\ncommand_args="{args}"\n'
            'command_user="classctl-server"\n'
        )

    def test_preserves_service_configuration_and_checks_local_portal(self):
        for systemd, mode in ((False, 0o755), (True, 0o644)):
            with self.subTest(systemd=systemd):
                self.unit.write_text(self.service_config(self.current, systemd))
                self.unit.chmod(mode)
                self.run_command.reset_mock()
                updater.apply(self.target, self.unit, systemd, self.backup)
                self.assertEqual(self.unit.read_text(), self.service_config(self.target, systemd))
                self.assertEqual(self.unit.stat().st_mode & 0o777, mode)
                self.assertFalse(self.backup.exists())
                self.run_command.assert_any_call(
                    ["bash", self.installer, "check", "http://127.0.0.1:18768"], check=True
                )
                self.run_command.reset_mock()
                updater.apply(self.target, self.unit, systemd, self.backup)
                status = (
                    ["systemctl", "is-active", "--quiet", "classctl-server"] if systemd
                    else ["rc-service", "classctl-server", "status"]
                )
                self.run_command.assert_called_once_with(
                    status, check=False, stdout=subprocess.DEVNULL
                )

    def test_portal_failure_restores_previous_configuration(self):
        self.unit.write_text(self.service_config(self.current, False))
        restarts = []

        def run(command, **kwargs):
            if command[:2] == ["rc-service", "classctl-server"] and command[2] == "restart":
                restarts.append(self.unit.read_text())
            if command[:3] == ["bash", self.installer, "check"]:
                raise subprocess.CalledProcessError(1, command)
            return subprocess.CompletedProcess(command, 0)

        self.run_command.side_effect = run
        with self.assertRaises(subprocess.CalledProcessError):
            updater.apply(self.target, self.unit, False, self.backup)
        self.assertEqual(restarts, [
            self.service_config(self.target, False), self.service_config(self.current, False)
        ])
        self.assertEqual(self.unit.read_text(), self.service_config(self.current, False))
        self.assertFalse(self.backup.exists())

    def test_retry_recovers_an_interrupted_switch(self):
        self.unit.write_text(self.service_config(self.target, True))
        self.backup.write_text(self.service_config(self.current, True))
        updater.apply(self.current, self.unit, True, self.backup)
        self.assertEqual(self.unit.read_text(), self.service_config(self.current, True))
        self.assertFalse(self.backup.exists())
        self.run_command.assert_any_call(["systemctl", "daemon-reload"], check=True)
        self.run_command.assert_any_call(["systemctl", "restart", "classctl-server"], check=True)


if __name__ == "__main__":
    unittest.main()

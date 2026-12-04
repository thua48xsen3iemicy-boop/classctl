"""Exercise the switch between student releases built from real Git bundles."""

import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent / "classctl_student/files"))
import update_student as updater


class UpdateStudentTest(unittest.TestCase):
    def git(self, *args):
        return subprocess.check_output(
            ["git", "-C", self.repo, *args], text=True
        ).strip()

    def commit(self, label):
        (self.repo / "node/live.py").write_text(f"# {label}\n")
        self.git("add", ".")
        self.git("commit", "-qm", label)
        return self.git("rev-parse", "HEAD")

    def publish(self, revision):
        self.git("bundle", "create", self.state / f"{revision}.bundle", "HEAD")

    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.base = root / "opt"
        self.state = root / "var"
        self.tls = root / "tls"
        self.repo = root / "repo"
        for folder in (self.base / "bin", self.state, self.tls, self.repo):
            folder.mkdir(parents=True)
        paths = patch.multiple(updater, BASE=self.base, STATE=self.state, TLS=self.tls)
        paths.start()
        self.addCleanup(paths.stop)
        service = patch.object(updater, "service", return_value=True)
        self.service = service.start()
        self.addCleanup(service.stop)
        for name in ("ca.pem", "cert.pem", "key.pem"):
            (self.tls / name).write_text(name)

        self.git("init", "-q")
        self.git("config", "user.email", "test@example.org")
        self.git("config", "user.name", "classctl test")
        for folder in ("node", "session", "ops/ssh"):
            (self.repo / folder).mkdir(parents=True)
        (self.repo / "session/live.py").touch()
        host_script = Path(__file__).resolve().parents[1] / "ssh/host.sh"
        (self.repo / "ops/ssh/host.sh").write_text(
            host_script.read_text().replace("base=/opt/classctl", f'base="{self.base}"')
            .replace("var=/var/lib/classctl", f'var="{self.state}"')
        )
        # Stub the environment bootstrap and XCB probe. The release action
        # still performs a real Git checkout of the supplied bundle.
        (self.repo / "ops/ssh/prepare_venv.py").write_text(
            "from pathlib import Path\n"
            "import sys\n"
            "bin_dir = Path(sys.argv[1]) / '.venv/bin'\n"
            "bin_dir.mkdir(parents=True, exist_ok=True)\n"
            "if not (bin_dir / 'python').exists():\n"
            "    (bin_dir / 'python').symlink_to('/bin/true')\n"
        )
        revision = self.commit("initial")
        self.publish(revision)
        self.initial = self.base / revision
        self.git("clone", "-q", self.state / f"{revision}.bundle", self.initial)
        self.link = self.base / "current-session"
        self.link.symlink_to(self.initial)
        (self.base / "bin/session-start").touch()
        self.launcher = self.base / "bin/node-start"
        self.launcher.write_text(self.launch_script(self.initial))
        self.launcher.chmod(0o755)

    def launch_script(self, release):
        return (
            f"#!/bin/sh\nexec {release}/.venv/bin/python {release}/node/live.py "
            "--server https://teacher.example.org:8767 --node pc-01 "
            "--socket /run/classctl/seat0.sock --ca /etc/classctl/node/ca.pem "
            "--cert /etc/classctl/node/cert.pem --key /etc/classctl/node/key.pem "
            "--power-db /var/lib/classctl/node/power.sqlite\n"
        )

    def test_skipped_release_and_rollback(self):
        skipped = self.commit("skipped")
        latest = self.commit("latest")
        self.publish(latest)
        target = self.base / latest
        tls_before = {path.name: path.stat() for path in self.tls.iterdir()}
        updater.apply(target)
        self.assertEqual(self.link.resolve(), target)
        self.assertEqual(self.launcher.read_text(), self.launch_script(target))
        self.assertEqual(self.launcher.stat().st_mode & 0o777, 0o755)
        self.assertFalse((self.base / skipped).exists())
        self.assertEqual(tls_before, {path.name: path.stat() for path in self.tls.iterdir()})
        self.service.reset_mock()
        updater.apply(target)
        self.service.assert_called_once_with("status", check=False)
        updater.apply(self.initial)
        self.assertEqual(self.link.resolve(), self.initial)
        self.assertEqual(self.launcher.read_text(), self.launch_script(self.initial))

    def test_failed_preparation_keeps_initial_release(self):
        latest = self.commit("unavailable")
        with self.assertRaises(subprocess.CalledProcessError):
            updater.apply(self.base / latest)
        self.service.assert_not_called()
        self.assertEqual(self.link.resolve(), self.initial)
        self.assertEqual(self.launcher.read_text(), self.launch_script(self.initial))

    def test_updates_through_a_symlinked_installation_directory(self):
        physical_base = self.base.parent / "var/calculate/opt"
        physical_base.parent.mkdir(parents=True)
        self.base.rename(physical_base)
        self.base.symlink_to(physical_base, target_is_directory=True)

        latest = self.commit("latest")
        self.publish(latest)
        target = self.base / latest
        updater.apply(target)
        self.assertEqual(self.link.resolve(), physical_base / latest)
        self.assertEqual(self.launcher.read_text(), self.launch_script(target))
        self.service.assert_any_call("restart")

        self.service.reset_mock()
        with patch.object(sys, "argv", ["update_student.py", latest, "--current"]):
            self.assertEqual(updater.main(), 0)
        self.service.assert_called_once_with("status", check=False)

    def test_failed_restart_restores_initial_launcher(self):
        latest = self.commit("broken service")
        self.publish(latest)
        target = self.base / latest
        restarts = []

        def service(action, *, check=True):
            if action == "restart":
                restarts.append(self.launcher.read_text())
                self.assertEqual(self.link.resolve(), self.initial)
                if len(restarts) == 1:
                    raise subprocess.CalledProcessError(1, "restart")
            return True

        self.service.side_effect = service
        with self.assertRaises(subprocess.CalledProcessError):
            updater.apply(target)
        self.assertEqual(restarts, [self.launch_script(target), self.launch_script(self.initial)])
        self.assertEqual(self.link.resolve(), self.initial)


if __name__ == "__main__":
    unittest.main()

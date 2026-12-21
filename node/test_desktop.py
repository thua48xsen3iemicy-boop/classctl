import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

from node.desktop import Desktop, find_desktop


class DesktopTest(unittest.IsolatedAsyncioTestCase):
    def test_only_local_display_and_authority_from_active_kde(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            entry = proc / "50"
            entry.mkdir()
            (entry / "comm").write_text("plasmashell\n")
            (entry / "environ").write_bytes(b"DISPLAY=:0\0XAUTHORITY=/tmp/auth\0LD_PRELOAD=bad")
            account = SimpleNamespace(pw_name="user", pw_dir="/home/user", pw_gid=100)
            seat = Mock(return_value=None)
            with patch("node.desktop.pwd.getpwuid", return_value=account), patch.object(
                Path, "stat", return_value=SimpleNamespace(st_uid=101)
            ):
                self.assertIsNone(find_desktop(seat, proc))
                seat.return_value = "/session/1"
                pid, uid, path, gid, env = find_desktop(seat, proc)
                self.assertEqual((pid, uid, path, gid), (50, 101, "/session/1", 100))
                self.assertEqual(env["XAUTHORITY"], "/tmp/auth")
                self.assertNotIn("LD_PRELOAD", env)
                (entry / "environ").write_bytes(b"DISPLAY=localhost:10.0")
                self.assertIsNone(find_desktop(seat, proc))

    async def test_one_child_only_until_seat_changes(self):
        seat = Mock(side_effect=lambda pid, uid: "seat" if (pid, uid) == (50, 101) else None)
        desktop = Desktop(seat)
        args = SimpleNamespace(socket="/tmp/test.sock", node="pc-01")
        child = Mock(pid=123, returncode=None, wait=AsyncMock())
        with patch("node.desktop.find_desktop", return_value=(50, 101, "seat", 100, {})), patch(
            "asyncio.create_subprocess_exec", return_value=child
        ) as start:
            await desktop.maintain(args, lambda: False)
            start.assert_not_called()
            await desktop.maintain(args, lambda: True)
            await desktop.maintain(args, lambda: True)
            start.assert_awaited_once()
            self.assertEqual(start.call_args.kwargs["user"], 101)
            self.assertEqual(start.call_args.kwargs["group"], 100)
            self.assertEqual(start.call_args.kwargs["extra_groups"], [])
            self.assertEqual(await desktop.identify(123, 101), "seat")
            self.assertIsNone(await desktop.identify(123, 102))
            self.assertIsNone(await desktop.identify(124, 101))
            seat.side_effect = None
            seat.return_value = "other"
            self.assertIsNone(await desktop.identify(123, 101))
            await desktop.maintain(args, lambda: False)
            child.kill.assert_called_once()
            child.wait.assert_awaited_once()

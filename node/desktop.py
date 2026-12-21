"""Start a temporary source for an already logged-in local KDE user."""

import asyncio
import os
import pwd
import re
import sys
from pathlib import Path


def find_desktop(active_seat, proc=Path("/proc")):
    for entry in proc.iterdir():
        if not entry.name.isdecimal():
            continue
        try:
            if (entry / "comm").read_bytes().strip() not in (
                b"plasmashell", b"ksmserver", b"startplasma-x11",
            ):
                continue
            pid = int(entry.name)
            uid = entry.stat().st_uid
            if not uid:
                continue
            path = active_seat(pid, uid)
            if not path:
                continue
            account = pwd.getpwuid(uid)
            if not account.pw_gid:
                continue
            env = dict(HOME=account.pw_dir, USER=account.pw_name,
                       PATH="/usr/bin:/bin", LANG="C.UTF-8")
            for item in (entry / "environ").read_bytes().split(b"\0"):
                key, _, value = item.partition(b"=")
                if key in (b"DISPLAY", b"XAUTHORITY") and value:
                    env[key.decode()] = os.fsdecode(value)
            if re.fullmatch(r":\d+(?:\.\d+)?", env.get("DISPLAY", "")):
                return pid, uid, path, account.pw_gid, env
        except (OSError, KeyError):
            continue
    return None


class Desktop:
    def __init__(self, active_seat):
        self.active_seat = active_seat
        self.child = None

    async def valid(self):
        child = self.child
        if child is None or child.returncode is not None:
            return False
        path = await asyncio.to_thread(self.active_seat, self.anchor, self.uid)
        return child is self.child and child.returncode is None and path == self.path

    async def identify(self, pid, uid):
        if self.child and self.child.pid == pid and self.uid == uid:
            return self.path if await self.valid() else None
        return await asyncio.to_thread(self.active_seat, pid, uid)

    async def stop(self):
        child, self.child = self.child, None
        if child and child.returncode is None:
            try:
                child.kill()
            except ProcessLookupError:
                pass
            await child.wait()

    async def maintain(self, args, needed):
        if self.child:
            if await self.valid():
                return
            await self.stop()
        if not needed():
            return
        found = await asyncio.to_thread(find_desktop, self.active_seat)
        if not found or not needed():
            return
        self.anchor, self.uid, self.path, gid, env = found
        script = Path(__file__).resolve().parents[1] / "session/live.py"
        self.child = await asyncio.create_subprocess_exec(
            sys.executable, "-s", str(script), "--socket", args.socket, "--node", args.node,
            "--parent-pid", str(os.getpid()), user=self.uid, group=gid, extra_groups=[],
            env=env, cwd="/", stdin=asyncio.subprocess.DEVNULL,
        )
        print(f"Starting X11 source for {self.path}", flush=True)

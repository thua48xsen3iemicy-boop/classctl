"""Apply a Puppet release to an existing classctl coordinator."""

import argparse
import fcntl
from pathlib import Path
import re
import subprocess
import sys
import tempfile


BASE = Path("/opt/classctl")
STATE = Path("/var/lib/classctl")
SYSTEMD_RUNTIME = Path("/run/systemd/system")
SYSTEMD_UNIT = Path("/etc/systemd/system/classctl-server.service")
OPENRC_SCRIPT = Path("/etc/init.d/classctl-server")
REVISION = re.compile(r"[0-9a-f]{40}")


def configuration(script, systemd):
    prefix = re.escape(str(BASE))
    release = rf"(?P<release>{prefix}/[0-9a-f]{{40}})"
    if systemd:
        pattern = rf"^ExecStart={release}/\.venv/bin/python (?P=release)/server/live\.py (?P<args>[^\n]+)$"
    else:
        pattern = (
            rf'^command="{release}/\.venv/bin/python"\n'
            rf'command_args="(?P=release)/server/live\.py (?P<args>[^"\n]+)"$'
        )
    command = re.search(pattern, script, flags=re.MULTILINE)
    port = re.search(r"(?:^| )--ui-port ([0-9]{1,5})(?: |$)", command["args"]) if command else None
    if port is None or not 1 <= int(port[1]) <= 65535:
        raise ValueError("Expected the classctl-server configuration from ops/ssh/deploy.py")
    return Path(command["release"]), int(port[1]), command


def service_status(systemd, *, check):
    command = (
        ["systemctl", "is-active", "--quiet", "classctl-server"] if systemd
        else ["rc-service", "classctl-server", "status"]
    )
    return subprocess.run(
        command, check=check, stdout=None if check else subprocess.DEVNULL
    ).returncode == 0


def restart(systemd):
    if systemd:
        subprocess.run(["systemctl", "daemon-reload"], check=True)
        command = ["systemctl", "restart", "classctl-server"]
    else:
        command = ["rc-service", "classctl-server", "restart"]
    subprocess.run(command, check=True)
    service_status(systemd, check=True)


def atomic_write(path, content, mode):
    with tempfile.TemporaryDirectory(dir=path.parent) as staging:
        pending = Path(staging) / path.name
        pending.write_text(content)
        pending.chmod(mode)
        pending.replace(path)


def restore(backup, unit, systemd, mode):
    atomic_write(unit, backup.read_text(), mode)
    restart(systemd)
    backup.unlink()


def apply(target, unit, systemd, backup):
    mode = unit.stat().st_mode & 0o777
    if backup.exists():
        restore(backup, unit, systemd, mode)
    script = unit.read_text()
    current, port, command = configuration(script, systemd)
    if current == target and service_status(systemd, check=False):
        return

    subprocess.run(["bash", current / "ops/ssh/host.sh", "release", target.name], check=True)
    revision = subprocess.check_output(["git", "-C", target, "rev-parse", "HEAD"], text=True).strip()
    installer = target / "ops/ssh/host.sh"
    if revision != target.name or not installer.is_file() or not (target / "server/live.py").is_file():
        raise ValueError(f"Incomplete coordinator release {target.name}")

    new_command = command[0].replace(f"{current}/.venv/bin/python", f"{target}/.venv/bin/python", 1)
    new_command = new_command.replace(f"{current}/server/live.py", f"{target}/server/live.py", 1)
    updated = script[:command.start()] + new_command + script[command.end():]
    atomic_write(backup, script, 0o600)
    try:
        atomic_write(unit, updated, mode)
        restart(systemd)
        subprocess.run(["bash", installer, "check", f"http://127.0.0.1:{port}"], check=True)
    except (OSError, subprocess.CalledProcessError):
        try:
            restore(backup, unit, systemd, mode)
        except (OSError, subprocess.CalledProcessError) as error:
            print(f"Failed to restore classctl-server: {error}", file=sys.stderr)
        raise
    backup.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("revision")
    parser.add_argument("--current", action="store_true")
    args = parser.parse_args()
    if not REVISION.fullmatch(args.revision):
        parser.error("revision must be a full lowercase Git SHA-1")
    target = BASE / args.revision
    systemd = SYSTEMD_RUNTIME.is_dir()
    unit = SYSTEMD_UNIT if systemd else OPENRC_SCRIPT
    backup = STATE / "puppet-teacher.previous"
    try:
        if args.current:
            current, _, _ = configuration(unit.read_text(), systemd)
            return int(backup.exists() or current != target or not service_status(systemd, check=False))
        with (STATE / "puppet-update.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            apply(target, unit, systemd, backup)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        if not args.current:
            print(f"classctl update: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

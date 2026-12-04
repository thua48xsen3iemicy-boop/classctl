"""Apply a Puppet release to an existing classctl student installation."""

import argparse
import fcntl
from pathlib import Path
import re
import subprocess
import sys
import tempfile


BASE = Path("/opt/classctl")
TLS = Path("/etc/classctl/node")
STATE = Path("/var/lib/classctl")
REVISION = re.compile(r"[0-9a-f]{40}")


def installation():
    link = BASE / "current-session"
    launcher = BASE / "bin/node-start"
    if not (
        link.is_symlink()
        and launcher.is_file()
        and (BASE / "bin/session-start").is_file()
        and all((TLS / name).is_file() for name in ("ca.pem", "cert.pem", "key.pem"))
    ):
        raise ValueError("Initial student installation is required (ops/ssh/deploy.py)")
    current = link.resolve(strict=True)
    if current.parent != BASE.resolve() or not REVISION.fullmatch(current.name):
        raise ValueError(f"Unexpected session release path: {current}")
    script = launcher.read_text()
    prefix = re.escape(str(BASE))
    release_path = rf"^exec ({prefix}/[0-9a-f]{{40}})/\.venv/bin/python \1/node/live\.py "
    match = re.search(release_path, script, flags=re.MULTILINE)
    if match is None:
        raise ValueError(f"Unrecognized student launcher: {launcher}")
    # Keep the installation path used by the SSH launcher, including any symlinks.
    return BASE / current.name, script, match


def service(action, *, check=True):
    if Path("/run/systemd/system").is_dir():
        commands = {
            "status": ["systemctl", "is-active", "--quiet", "classctl-node"],
            "restart": ["systemctl", "restart", "classctl-node"],
        }
    else:
        commands = {
            "status": ["rc-service", "classctl-node", "status"],
            "restart": ["rc-service", "classctl-node", "restart"],
        }
    return subprocess.run(
        commands[action],
        check=check,
        stdout=subprocess.DEVNULL if not check else None,
    ).returncode == 0


def prepare(current, target):
    installer = current / "ops/ssh/host.sh"
    subprocess.run(["bash", installer, "release", target.name], check=True)
    revision = subprocess.check_output(
        ["git", "-C", target, "rev-parse", "HEAD"], text=True
    ).strip()
    if revision != target.name:
        raise ValueError(f"Expected revision {target.name}, found {revision}")
    for component in ("node", "session"):
        if not (target / component / "live.py").is_file():
            raise ValueError(f"Missing {component}/live.py in release {target.name}")
    subprocess.run(
        [
            target / ".venv/bin/python", "-c",
            'from PIL import features; import sys; '
            'sys.exit(0 if features.check_feature("xcb") else "Pillow requires XCB")',
        ],
        check=True,
    )


def apply(target):
    current, script, match = installation()
    if current == target and match[1] == str(target) and service("status", check=False):
        return

    prepare(current, target)
    launcher = BASE / "bin/node-start"
    link = BASE / "current-session"
    new_script = (
        script[:match.start()] + f"exec {target}/.venv/bin/python {target}/node/live.py "
        + script[match.end():]
    )
    with tempfile.TemporaryDirectory(dir=BASE / "bin") as staging:
        backup = Path(staging) / "previous-node-start"
        pending = Path(staging) / "node-start"
        next_session = Path(staging) / "current-session"
        for path, contents in ((backup, script), (pending, new_script)):
            path.write_text(contents)
            path.chmod(launcher.stat().st_mode & 0o777)
        next_session.symlink_to(target)
        pending.replace(launcher)
        try:
            service("restart")
            service("status")
            if current != target:
                next_session.replace(link)
        except (OSError, subprocess.CalledProcessError):
            backup.replace(launcher)
            try:
                service("restart")
                service("status")
            except (OSError, subprocess.CalledProcessError) as error:
                print(f"Failed to restore classctl-node: {error}", file=sys.stderr)
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("revision")
    parser.add_argument("--current", action="store_true")
    args = parser.parse_args()
    if not REVISION.fullmatch(args.revision):
        parser.error("revision must be a full lowercase Git SHA-1")
    target = BASE / args.revision
    try:
        if args.current:
            current, _, match = installation()
            return int(
                current != target or match[1] != str(target) or not service("status", check=False)
            )
        with (STATE / "puppet-update.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            apply(target)
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        if not args.current:
            print(f"classctl update: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

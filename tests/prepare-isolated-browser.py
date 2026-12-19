"""Provision only Linux test tools. No host package installation or browser launch."""
import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import zipfile

root = Path("/var/tmp/eremite-cft-159")
archive = "https://storage.googleapis.com/chrome-for-testing-public/159.0.8154.107/linux64/chrome-linux64.zip"
digest = "76051ef38b0273029d6593f9a6667e626dc7b7ae1651d036c62986782777bc6c"


def fetch(url, filename, expected):
    subprocess.run(["curl", "--fail", "--silent", "--show-error", "--location",
                    "--proto", "=https", "--proto-redir", "=https", "--retry", "2",
                    "--output", filename, url], check=True)
    with filename.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
            raise ValueError(f"Unexpected SHA-256: {filename.name}")


def prepare():
    if os.name != "posix" or "WSL2" not in os.uname().release or os.uname().machine != "x86_64":
        raise SystemExit("Requires an x86-64 WSL2 distribution.")
    if not Path("/usr/bin/bwrap").is_file() or root.exists() or root.is_symlink():
        raise SystemExit("Requires bubblewrap and a new runtime directory. Existing assets are never overwritten.")
    with tempfile.TemporaryDirectory(dir="/var/tmp") as stage:
        build = Path(stage) / "browser"
        build.mkdir()
        package = Path(stage) / "download"
        for row in Path(__file__).with_name("isolated-browser-packages.txt").read_text().splitlines():
            sha, rel = row.split()
            fetch("https://archive.ubuntu.com/ubuntu/" + rel, package, sha)
            target = "deps" if Path(rel).name.startswith(("fonts-", "libasound", "libns", "libnss")) else "xvfb"
            subprocess.run(["dpkg-deb", "-x", package, build / target], check=True)
        fetch(archive, package, digest)
        with zipfile.ZipFile(package) as z:
            for entry in z.infolist():
                if not entry.filename.startswith("chrome-linux64/") or ".." in Path(entry.filename).parts:
                    raise ValueError("Invalid Chrome archive")
                output = Path(z.extract(entry, build / "runtime"))
                if entry.external_attr >> 16 & 0o111:
                    output.chmod(0o755)
        if root.exists() or root.is_symlink():
            raise FileExistsError(root)
        build.rename(root)


if __name__ == "__main__":
    prepare()

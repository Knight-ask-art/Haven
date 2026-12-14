"""Stage only pinned test inputs (never runner credentials/work trees) in the guest."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import zipfile

HERE = Path(__file__).resolve().parent
PYTHON_SHA = "0eb85c2dfccccf1b17352de4c397f69194035b7d37149eacc16f1147d93de3b8"
LEGACY_SHA = "cd32856d2b0aa4a0d60ce64a5b38ec53dae84524cc6427a64463796a2b6dfbde"


def verify(path, expected):
    with path.open("rb") as handle:
        if not re.fullmatch("[a-f0-9]{64}", expected) or hashlib.file_digest(handle, "sha256").hexdigest() != expected:
            raise ValueError(f"Incorrect SHA-256 for {path.name}")


def bundle(payload: Path, oem: Path):
    # Windows Setup can transliterate non-ASCII directories or truncate deep
    # trees in OEM media. Restore the original paths on the guest filesystem.
    archive = oem / "inputs.zip"
    with zipfile.ZipFile(archive, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=1) as z:
        for path in sorted(payload.rglob("*")):
            if path.is_symlink():
                raise ValueError("Links must not be staged as test inputs")
            if path.is_file():
                z.write(path, path.relative_to(payload).as_posix())
    with archive.open("rb") as handle:
        (oem / "inputs.sha").write_text(hashlib.file_digest(handle, "sha256").hexdigest(), "ascii")


def stage(root: Path, app: Path, sha: str, desktop: str, mode: str):
    if not re.fullmatch("[a-f0-9]{40}", sha) or desktop not in ("10", "11"):
        raise ValueError("Full source SHA and supported desktop version required")
    if mode not in ("upgrade", "native"):
        raise ValueError("Unsupported desktop test")
    oem = root / "oem"
    oem.mkdir()
    manifest = json.loads((root / "candidate/packages.json").read_text("utf-8-sig"))
    if (manifest["source"] != sha or manifest["profile"] != "release" or manifest["signed"] is not False
            or set(manifest["files"]) != {f"Haven-0.1.1-X64-candidate.{ext}" for ext in ("exe", "msi")}):
        raise ValueError("Not the expected optimized application")
    (oem / "candidate").mkdir()
    for name, expected in manifest["files"].items():
        verify(root / "candidate" / name, expected)
        shutil.copyfile(root / "candidate" / name, oem / "candidate" / name)
    shutil.copyfile(root / "candidate/packages.json", oem / "candidate/packages.json")
    previous = root / "legacy/Haven_0.1.0_x64-setup.exe"
    verify(previous, LEGACY_SHA)
    (oem / "legacy").mkdir()
    shutil.copyfile(previous, oem / "legacy" / previous.name)
    if mode == "upgrade":
        runtime = root / "legacy/VC_redist.x64.exe"
        verify(runtime, "cc0ff0eb1dc3f5188ae6300faef32bf5beeba4bdd6e8e445a9184072096b713b")
        shutil.copyfile(runtime, oem / "legacy" / runtime.name)
    (oem / "expected.txt").write_text(desktop, "ascii")
    (oem / "source.txt").write_text(sha, "ascii")
    (oem / "mode.txt").write_text(mode, "ascii")
    for name in ("install.bat", "guest.ps1"):
        raw = (HERE / name).read_bytes().replace(b"\r\n", b"\n")
        (oem / name).write_bytes(raw.replace(b"\n", b"\r\n"))
    payload = root / "payload"
    (payload / "tools/windows-acceptance").mkdir(parents=True)
    for script in ("lifecycle.py", "native_smoke.py", "native_picker.py"):
        shutil.copyfile(HERE.parent / script, payload / "tools/windows-acceptance" / script)
    paths = [Path("tools/haven.py"), Path("后端/crates/haven-infrastructure/src/db/migrations.rs")]
    paths.extend(x.relative_to(app) for x in (app / "后端/migrations").glob("*.sql"))
    for relative in paths:
        origin = app / relative
        if not origin.resolve().is_relative_to(app.resolve()) or not origin.is_file():
            raise ValueError("Missing or external application input")
        (payload / relative).parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(origin, payload / relative)
    # Signed upstream Python NuGet distribution, including SQLite, staged locally.
    package = root / "python.nupkg"
    verify(package, PYTHON_SHA)
    with zipfile.ZipFile(package) as archive:
        archive.extractall(root / "runtime", [x for x in archive.namelist() if x.startswith("tools/")])
    python = payload / "python"
    shutil.move(root / "runtime/tools", python)
    site = python / "Lib/site-packages"
    subprocess.run([sys.executable, "-m", "pip", "install", "--disable-pip-version-check",
                    "--only-binary=:all:", "--no-deps", "--require-hashes", "--no-compile",
                    "--platform", "win_amd64", "--implementation", "cp", "--python-version", "3.12",
                    "--abi", "cp312", "--target", str(site), "-r", str(HERE / "requirements.txt")], check=True)
    for path in ("python.exe", "DLLs/_sqlite3.pyd", "Lib/site-packages/pywin32.pth",
                 "Lib/site-packages/pywinauto/__init__.py", "Lib/site-packages/PIL/ImageGrab.py"):
        if not (python / path).is_file():
            raise ValueError(f"Missing test runtime component {path}")

    bundle(payload, oem)


if __name__ == "__main__":
    stage(Path(os.environ["RUNNER_TEMP"]) / "haven-guest", Path("app"),
          os.environ["HAVEN_APPLICATION_COMMIT"], os.environ["TARGET_WINDOWS"], os.environ["DESKTOP_MODE"])

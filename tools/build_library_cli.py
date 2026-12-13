#!/usr/bin/env python3
"""Build a deterministic, isolated Haven library CLI .pyz from this checkout."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import stat
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REGISTRY = Path("后端/crates/haven-infrastructure/src/db/migrations.rs")
MIGRATIONS = Path("后端/migrations")
HAVEN = Path("tools/haven.py")
PACKAGE_JSON = Path("前端/app/package.json")
REGISTRY_RE = re.compile(
    r'"([0-9]{3}_[a-z0-9_]+)"\s*,\s*include_str!\("../../../../migrations/([0-9]{3}_[a-z0-9_]+)\.sql"\)'
)
REPARSE_POINT = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)


ENTRYPOINT = r'''from __future__ import annotations
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
from importlib.resources import files

import haven

def _load_resources(root):
    package = files("haven_library_cli").joinpath("resources")
    metadata = json.loads(package.joinpath("metadata.json").read_text("utf-8"))
    if not isinstance(metadata.get("packageVersion"), str) or not re.fullmatch(r"\d+\.\d+\.\d+", metadata["packageVersion"]):
        raise ValueError("embedded package version is malformed")
    migration_names = []
    for item in metadata.get("migrations", []):
        name, expected = item.get("name"), item.get("sha256")
        if not isinstance(name, str) or not re.fullmatch(r"[0-9]{3}_[a-z0-9_]+", name):
            raise ValueError("embedded migration name is malformed")
        if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected):
            raise ValueError("embedded migration hash is malformed")
        sql = package.joinpath("migrations", name + ".sql").read_bytes()
        if hashlib.sha256(sql.replace(b"\r\n", b"\n")).hexdigest() != expected:
            raise ValueError("embedded migration hash mismatch: " + name)
        migration_names.append(name)
        path = root / "后端" / "migrations" / (name + ".sql")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(sql)
    if not migration_names:
        raise ValueError("embedded migration list is empty")
    registry = package.joinpath("migrations.rs").read_bytes()
    registry_path = root / "后端" / "crates" / "haven-infrastructure" / "src" / "db" / "migrations.rs"
    registry_path.parent.mkdir(parents=True, exist_ok=True)
    registry_path.write_bytes(registry)
    # The embedded registry is trusted only when it describes exactly the
    # hashed SQL resources in the metadata manifest.
    source = registry.decode("utf-8")
    entries = re.findall(r'"([0-9]{3}_[a-z0-9_]+)"\s*,\s*include_str!\("../../../../migrations/([0-9]{3}_[a-z0-9_]+)\.sql"\)', source)
    if not entries or [(a, b) for a, b in entries] != [(n, n) for n in migration_names]:
        raise ValueError("embedded registry does not match migration manifest")
    return metadata["packageVersion"]

def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="haven-library",
        description="Haven standalone local SQLite library snapshot tool. It only backs up, verifies, and restores library database files; it does not run Haven development suites or upgrade a database.",
        epilog="Requires Python 3.11+. Example: python -I haven-library.pyz library backup --database LIBRARY.db --output LIBRARY.snapshot.db",
    )
    parser.add_argument("--version", action="store_true", help="show the packaged Haven version")
    commands = parser.add_subparsers(dest="area")
    library = commands.add_parser("library", help="local SQLite library snapshot operations")
    operations = library.add_subparsers(dest="operation")
    backup = operations.add_parser("backup", help="create an online, self-contained SQLite snapshot")
    backup.add_argument("--database", type=Path, required=True)
    backup.add_argument("--output", type=Path, required=True)
    verify = operations.add_parser("verify", help="verify integrity and the embedded Haven migration schema")
    verify.add_argument("--snapshot", type=Path, required=True)
    verify.add_argument("--sha256")
    restore = operations.add_parser("restore", help="restore verified snapshot bytes to a new database path")
    restore.add_argument("--snapshot", type=Path, required=True)
    restore.add_argument("--database", type=Path, required=True)
    restore.add_argument("--sha256", required=True)
    for child in (backup, verify, restore):
        child.add_argument("--json", action="store_true", help="write a single JSON result to stdout")
    args = parser.parse_args(argv)
    if args.version:
        if args.area:
            parser.error("--version cannot be combined with a command")
        metadata = json.loads(files("haven_library_cli").joinpath("resources", "metadata.json").read_text("utf-8"))
        print("Haven library CLI " + metadata["packageVersion"])
        return 0
    if args.area is None:
        parser.print_help()
        return 0
    if args.area != "library" or args.operation not in ("backup", "verify", "restore"):
        parser.error("choose library backup, verify, or restore")
    data = {"schemaVersion": 1, "cliVersion": 1, "command": "library", "operation": args.operation,
            "status": "failed", "exitCode": 1}
    try:
        if args.operation == "verify" and args.sha256 and not re.fullmatch(r"[0-9a-fA-F]{64}", args.sha256):
            raise ValueError("SHA-256 must contain 64 hexadecimal characters")
        if args.operation == "restore" and not re.fullmatch(r"[0-9a-fA-F]{64}", args.sha256):
            raise ValueError("SHA-256 must contain 64 hexadecimal characters")
        with tempfile.TemporaryDirectory(prefix="haven-library-resources-") as folder:
            root = Path(folder)
            package_version = _load_resources(root)
            if args.operation == "backup":
                facts = haven.library_backup(args.database, args.output, root)
            elif args.operation == "verify":
                facts = haven.library_verify(args.snapshot, args.sha256.lower() if args.sha256 else None, root)
            else:
                facts = haven.library_restore(args.snapshot, args.database, args.sha256.lower(), root)
        data.update(status="passed", exitCode=0, packageVersion=package_version, **facts)
    except (OSError, sqlite3.Error, ValueError, re.error, KeyError, TypeError) as error:
        data["error"] = str(error)
    if args.json:
        print(json.dumps(data, ensure_ascii=True))
    elif data["status"] == "passed":
        print(f"{args.operation}: passed SHA-256 {data['sha256']}")
    else:
        print(f"{args.operation}: failed: {data['error']}", file=__import__("sys").stderr)
    return data["exitCode"]

if __name__ == "__main__":
    if os.name == "nt":
        # Keep redirected output safe for PowerShell when paths contain CJK text.
        for stream in (sys.stdout, sys.stderr):
            if not stream.isatty():
                stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    raise SystemExit(main())
'''


def _reparse(st: os.stat_result) -> bool:
    return stat.S_ISLNK(st.st_mode) or bool(getattr(st, "st_file_attributes", 0) & REPARSE_POINT)


def _assert_no_link_components(path: Path, *, allow_missing_leaf: bool = False) -> Path:
    """Return an absolute normalized path after rejecting symlinks/junctions."""
    absolute = Path(os.path.abspath(os.fspath(path)))
    current = Path(absolute.anchor)
    parts = absolute.parts[1:] if absolute.anchor else absolute.parts
    for index, part in enumerate(parts):
        current = current / part
        try:
            info = current.lstat()
        except FileNotFoundError:
            if allow_missing_leaf and index == len(parts) - 1:
                continue
            raise ValueError("path component does not exist: " + str(current)) from None
        if _reparse(info):
            raise ValueError("symlink or reparse point is not allowed: " + str(current))
    return absolute


def _source_file(root: Path, relative: Path) -> bytes:
    if relative.is_absolute() or any(part in ("", ".", "..") for part in relative.parts):
        raise ValueError("invalid packaged source path")
    path = _assert_no_link_components(root / relative)
    resolved = path.resolve(strict=True)
    try:
        resolved.relative_to(root)
    except ValueError:
        raise ValueError("packaged source escaped checkout: " + str(relative)) from None
    if not stat.S_ISREG(path.lstat().st_mode):
        raise ValueError("packaged source is not a regular file: " + str(relative))
    return path.read_bytes()


def _collect(source_root: Path) -> dict[str, bytes]:
    root = _assert_no_link_components(source_root)
    if not stat.S_ISDIR(root.lstat().st_mode):
        raise ValueError("source root must be a directory")
    root = root.resolve(strict=True)
    cli = _source_file(root, HAVEN)
    registry = _source_file(root, REGISTRY)
    package_json = json.loads(_source_file(root, PACKAGE_JSON).decode("utf-8"))
    version = package_json.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("source package version is malformed")
    source = registry.decode("utf-8")
    entries = REGISTRY_RE.findall(source)
    if not entries or any(name != filename for name, filename in entries):
        raise ValueError("migration registry is malformed")
    migrations: list[tuple[str, bytes, str]] = []
    for name, filename in entries:
        sql = _source_file(root, MIGRATIONS / (filename + ".sql"))
        digest = hashlib.sha256(sql.replace(b"\r\n", b"\n")).hexdigest()
        migrations.append((name, sql, digest))
    metadata = json.dumps({
        "packageVersion": version,
        "migrations": [{"name": name, "sha256": digest} for name, _, digest in migrations],
    }, ensure_ascii=True, separators=(",", ":"), sort_keys=True).encode("ascii")
    files = {
        "__main__.py": ENTRYPOINT.encode("utf-8"),
        "haven.py": cli,
        "haven_library_cli/__init__.py": b"\"\"\"Embedded trusted resources for the Haven library CLI.\"\"\"\n",
        "haven_library_cli/resources/__init__.py": b"\"\"\"Versioned migration resources.\"\"\"\n",
        "haven_library_cli/resources/metadata.json": metadata,
        "haven_library_cli/resources/migrations.rs": registry,
    }
    for name, sql, _ in migrations:
        files[f"haven_library_cli/resources/migrations/{name}.sql"] = sql
    return files


def _zip_bytes(files: dict[str, bytes]) -> bytes:
    import io
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED, strict_timestamps=True) as archive:
        for name in sorted(files):
            if name.startswith("/") or ".." in Path(name).parts or "\\" in name:
                raise ValueError("unsafe archive member")
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_STORED
            info.create_system = 3
            info.external_attr = (stat.S_IFREG | 0o644) << 16
            info.flag_bits = 0
            archive.writestr(info, files[name])
    return output.getvalue()


def build(source_root: Path, output_path: Path) -> str:
    root = _assert_no_link_components(source_root).resolve(strict=True)
    output = _assert_no_link_components(output_path, allow_missing_leaf=True)
    if output.suffix.lower() != ".pyz":
        raise ValueError("output filename must end in .pyz")
    if output == root or root in output.parents:
        raise ValueError("output must be outside the source checkout")
    if not output.parent.is_dir():
        raise ValueError("output parent must already exist")
    if output.exists() and not stat.S_ISREG(output.lstat().st_mode):
        raise ValueError("output must be a regular file")
    payload = _zip_bytes(_collect(root))
    descriptor, temporary_name = tempfile.mkstemp(prefix=".haven-library-cli-", suffix=".tmp", dir=output.parent)
    temporary = Path(temporary_name)
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o644)
        os.replace(temporary, output)
        if os.name != "nt":
            directory_fd = os.open(output.parent, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass
    return hashlib.sha256(payload).hexdigest()


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path, help="destination .pyz; parent directory must exist outside the checkout")
    args = parser.parse_args(argv)
    try:
        digest = build(ROOT, args.output)
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        parser.exit(1, f"build-library-cli: {error}\n")
    print(f"built {args.output} sha256={digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

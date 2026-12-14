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
from pathlib import PurePosixPath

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
import hashlib
import json
import os
from pathlib import Path
from pathlib import PurePosixPath
import re
import sys
import tempfile
import types
import zipfile

REGISTRY_RE = re.compile(r'"([0-9]{3}_[a-z0-9_]+)"\s*,\s*include_str!\("../../../../migrations/([0-9]{3}_[a-z0-9_]+)\.sql"\)')
MIGRATION_PREFIX = "haven_library_cli/resources/migrations/"

def _normalized_sha(data):
    return hashlib.sha256(data.replace(b"\r\n", b"\n")).hexdigest()

def _metadata(archive):
    metadata = json.loads(archive.read("haven_library_cli/resources/metadata.json").decode("utf-8"))
    if not isinstance(metadata.get("packageVersion"), str) or not re.fullmatch(r"\d+\.\d+\.\d+", metadata["packageVersion"]):
        raise ValueError("embedded package version is malformed")
    for field in ("cliSha256", "registrySha256"):
        if not isinstance(metadata.get(field), str) or not re.fullmatch(r"[0-9a-f]{64}", metadata[field]):
            raise ValueError("embedded " + field + " is malformed")
    migrations = metadata.get("migrations")
    if not isinstance(migrations, list) or not migrations:
        raise ValueError("embedded migration list is empty or malformed")
    seen = set()
    for item in migrations:
        if not isinstance(item, dict):
            raise ValueError("embedded migration entry is malformed")
        name, digest = item.get("name"), item.get("sha256")
        if not isinstance(name, str) or not re.fullmatch(r"[0-9]{3}_[a-z0-9_]+", name) or name in seen:
            raise ValueError("embedded migration name is malformed or duplicated")
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise ValueError("embedded migration hash is malformed")
        seen.add(name)
    return metadata

def _read_bundle(bundle_path):
    with zipfile.ZipFile(bundle_path, "r") as archive:
        names = archive.namelist()
        if len(names) != len(set(names)) or any(name.startswith("/") or ".." in PurePosixPath(name).parts or "\\" in name for name in names):
            raise ValueError("bundle contains duplicate or unsafe paths")
        metadata = _metadata(archive)
        cli_source = archive.read("haven.py")
        if _normalized_sha(cli_source) != metadata["cliSha256"]:
            raise ValueError("embedded CLI source hash mismatch")
        expected_names = {"__main__.py", "haven.py", "haven_library_cli/__init__.py",
                          "haven_library_cli/resources/__init__.py",
                          "haven_library_cli/resources/metadata.json",
                          "haven_library_cli/resources/migrations.rs"}
        expected_names.update(MIGRATION_PREFIX + item["name"] + ".sql" for item in metadata["migrations"])
        actual_migrations = {name for name in names if name.startswith(MIGRATION_PREFIX)}
        if actual_migrations != {MIGRATION_PREFIX + item["name"] + ".sql" for item in metadata["migrations"]} or set(names) != expected_names:
            raise ValueError("bundle file list is incomplete or contains unexpected files")
        members = {name: archive.read(name) for name in expected_names}
    return metadata, members

def _materialize_resources(metadata, members, root):
    registry = members["haven_library_cli/resources/migrations.rs"]
    if _normalized_sha(registry) != metadata["registrySha256"]:
        raise ValueError("embedded migration registry hash mismatch")
    entries = REGISTRY_RE.findall(registry.decode("utf-8"))
    expected_entries = [(item["name"], item["name"]) for item in metadata["migrations"]]
    if entries != expected_entries:
        raise ValueError("embedded registry does not match the migration manifest")
    for item in metadata["migrations"]:
        name = item["name"]
        sql = members[MIGRATION_PREFIX + name + ".sql"]
        if _normalized_sha(sql) != item["sha256"]:
            raise ValueError("embedded migration hash mismatch: " + name)
        path = root / "后端" / "migrations" / (name + ".sql")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(sql.replace(b"\r\n", b"\n"))
    registry_path = root / "后端" / "crates" / "haven-infrastructure" / "src" / "db" / "migrations.rs"
    registry_path.parent.mkdir(parents=True, exist_ok=True)
    registry_path.write_bytes(registry.replace(b"\r\n", b"\n"))
    return metadata["packageVersion"]

def _load_haven(cli_source, bundle_path):
    module = types.ModuleType("haven")
    module.__file__ = str(bundle_path) + "/haven.py"
    exec(compile(cli_source, module.__file__, "exec"), module.__dict__)
    sys.modules["haven"] = module
    return module

def _bootstrap_error(tokens, error):
    message = "standalone library package invalid: " + str(error)
    if "--json" in tokens:
        print(json.dumps({"schemaVersion": 2, "cliVersion": 2, "command": "library",
                          "operation": "package", "status": "failed", "phase": "package",
                          "error": message, "exitCode": 1}, ensure_ascii=True))
    else:
        print("资料库 CLI 包校验失败：" + message, file=sys.stderr)
    return 1

def main(argv=None):
    tokens = list(sys.argv[1:] if argv is None else argv)
    haven = None
    try:
        with tempfile.TemporaryDirectory(prefix="haven-library-resources-") as folder:
            root = Path(folder)
            metadata, members = _read_bundle(Path(sys.argv[0]))
            cli_source = members["haven.py"]
            haven = _load_haven(cli_source, Path(sys.argv[0]))
            version = _materialize_resources(metadata, members, root)
            return haven.library_cli_main(tokens, root=root, packaged_version=version)
    except Exception as error:
        if haven is not None:
            return haven.library_package_failure(tokens, error)
        return _bootstrap_error(tokens, error)

if __name__ == "__main__":
    if os.name == "nt":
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


def _lf(data: bytes) -> bytes:
    return data.replace(b"\r\n", b"\n")


def _collect(source_root: Path) -> dict[str, bytes]:
    root = _assert_no_link_components(source_root)
    if not stat.S_ISDIR(root.lstat().st_mode):
        raise ValueError("source root must be a directory")
    root = root.resolve(strict=True)
    cli = _lf(_source_file(root, HAVEN))
    registry = _lf(_source_file(root, REGISTRY))
    package_json = json.loads(_lf(_source_file(root, PACKAGE_JSON)).decode("utf-8"))
    version = package_json.get("version")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+", version):
        raise ValueError("source package version is malformed")
    source = registry.decode("utf-8")
    entries = REGISTRY_RE.findall(source)
    if not entries or any(name != filename for name, filename in entries):
        raise ValueError("migration registry is malformed")
    migrations: list[tuple[str, bytes, str]] = []
    if len({name for name, _ in entries}) != len(entries):
        raise ValueError("migration registry contains duplicate entries")
    for name, filename in entries:
        sql = _lf(_source_file(root, MIGRATIONS / (filename + ".sql")))
        digest = hashlib.sha256(sql).hexdigest()
        migrations.append((name, sql, digest))
    metadata = json.dumps({
        "packageVersion": version,
        "cliSha256": hashlib.sha256(cli).hexdigest(),
        "registrySha256": hashlib.sha256(registry).hexdigest(),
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

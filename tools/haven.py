#!/usr/bin/env python3
"""Haven 源码仓库测试 CLI。无第三方 Python 依赖，不是桌面/MCP 客户端。"""
from __future__ import annotations

import argparse
import errno
import hashlib
import json
import os
import re
import sqlite3
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import quote
from contextlib import closing, contextmanager

ROOT = Path(__file__).resolve().parents[1]
APP = "前端/app"
MCP = "mcp/haven-mcp"
# All child arguments are repository-owned constants, never free-form user input.
STEPS = {
    "versions": (".", "python", "tools/release/version-check.py", "--version", "{version}"),
    "docs": (".", "python", "tools/docs/check.py"),
    "film-contract": (".", "python", "tools/film-tv/evidence-check.py", "--layer", "contract"),
    "film-fixture": (".", "python", "tools/film-tv/evidence-check.test.py"),
    "video": (APP, "npm", "test", "--", "src/features/player", "src/features/search/pages/SearchPage.test.tsx"),
    "frontend": (APP, "npm", "run", "ci:check"),
    "backend": ("后端", "cargo", "test", "--workspace", "--locked", "--offline"),
    "mcp": (MCP, "npm", "test"),
}
STEPS["rust-common"] = ("后端", "cargo", "test", "-p", "haven-common", "--lib", "--locked", "--offline")
SMOKE = ("versions", "docs", "film-contract", "film-fixture")
SUITES = {
    "smoke": ("离线快检：版本一致性、文档、影视合约和证据夹具", SMOKE),
    "rust-common": ("低成本真实 Rust 核查：仅 haven-common 的 lib 测试，不是后端全量", ("rust-common",)),
    "video": ("播放器与全局搜索的前端定向回归", ("video",)),
    "frontend": ("前端完整 ci:check，含生产构建", ("frontend",)),
    "backend": ("Rust 后端工作区测试，不执行 ignored 真实服务场景", ("backend",)),
    "mcp": ("MCP 的 pretest 构建与测试，不连接桌面资料库", ("mcp",)),
    "regression": ("依次运行 smoke、frontend、backend、mcp；非原生桌面验收",
                   (*SMOKE, "frontend", "backend", "mcp")),
}


def pins(root: Path) -> dict:
    version = json.loads((root / APP / "package.json").read_text("utf-8"))["version"]
    node = (root / ".node-version").read_text("utf-8").strip()
    rust = re.search(r'^channel\s*=\s*"(\d+\.\d+\.\d+)"\s*$',
                     (root / "rust-toolchain.toml").read_text("utf-8"), re.M)
    if not rust or not all(isinstance(v, str) and re.fullmatch(r"\d+\.\d+\.\d+", v) for v in (version, node)):
        raise ValueError("仓库版本格式不可识别")
    return {"haven": version, "node": node, "rust": rust[1]}


SCHEMA = 2
STATES = ("passed", "failed", "blocked", "interrupted", "not-run")


def migration_registry(root: Path) -> list[tuple[str, str]]:
    """Read the ordered Rust migration registry and hash its exact SQL bytes."""
    source = (root / "后端/crates/haven-infrastructure/src/db/migrations.rs").read_text("utf-8")
    entries = re.findall(r'"([0-9]{3}_[a-z0-9_]+)"\s*,\s*include_str!\("../../../../migrations/([0-9]{3}_[a-z0-9_]+)\.sql"\)', source)
    if not entries or any(name != file for name, file in entries):
        raise ValueError("migration registry is malformed")
    return [(name, hashlib.sha256((root / "后端/migrations" / f"{file}.sql").read_bytes().replace(b"\r\n", b"\n")).hexdigest())
            for name, file in entries]


def _sidecars(path: Path) -> list[Path]:
    return [Path(str(path) + suffix) for suffix in ("-wal", "-shm", "-journal")]


def _assert_no_sidecars(path: Path) -> None:
    found = [str(p) for p in _sidecars(path) if os.path.lexists(p)]
    if found:
        raise ValueError("SQLite sidecar exists for requested path")


def _canonical_database(conn: sqlite3.Connection, root: Path) -> dict:
    integrity = [row[0] for row in conn.execute("PRAGMA integrity_check")]
    if integrity != ["ok"]:
        raise ValueError("SQLite integrity_check failed")
    foreign_keys = list(conn.execute("PRAGMA foreign_key_check"))
    if foreign_keys:
        raise ValueError("SQLite foreign_key_check failed")
    names = migration_registry(root)
    migration_table = conn.execute(
        "SELECT type FROM sqlite_schema WHERE name='schema_migrations'").fetchone()
    if not migration_table or migration_table[0] != "table":
        raise ValueError("schema_migrations must be a table")
    migration_columns = [(r[1], r[2].upper(), r[3], r[5])
                         for r in conn.execute("PRAGMA table_info(schema_migrations)")]
    if migration_columns != [
            ("version", "TEXT", 0, 1), ("applied_at", "INTEGER", 1, 0),
            ("checksum", "TEXT", 0, 0)]:
        raise ValueError("schema_migrations has an incompatible structure")
    applied = list(conn.execute("SELECT version, checksum FROM schema_migrations ORDER BY rowid"))
    if not applied or len(applied) > len(names):
        raise ValueError("migration history is not a canonical prefix")
    expected = names[:len(applied)]
    if [(version, checksum) for version, checksum in applied] != expected:
        raise ValueError("migration version/checksum history is not canonical")
    # Rebuild the trusted migration prefix in memory; never execute SQL from the
    # snapshot.  This catches missing/replaced migration-owned objects while
    # allowing application tables and columns added by local extensions.
    reference = sqlite3.connect(":memory:")
    try:
        for version, _ in expected:
            sql = (root / "后端/migrations" / f"{version}.sql").read_text("utf-8")
            reference.executescript(sql)

        def tables(database):
            return {row[0]: row[1] for row in database.execute(
                "SELECT name, sql FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")}

        actual_tables, expected_tables = tables(conn), tables(reference)
        for table, create_sql in expected_tables.items():
            if table not in actual_tables:
                raise ValueError("required Haven table missing: " + table)
            # Every migration-owned column (including its declared type,
            # nullability, default and PK ordinal) must match. Extra columns
            # are harmless extensions and therefore permitted.
            actual_info = {r[1]: (r[2].upper(), r[3], r[4], r[5]) for r in conn.execute(f'PRAGMA table_info("{table}")')}
            expected_info = {r[1]: (r[2].upper(), r[3], r[4], r[5]) for r in reference.execute(f'PRAGMA table_info("{table}")')}
            missing = sorted(set(expected_info) - set(actual_info))
            if missing:
                raise ValueError(f"required Haven columns missing: {table}." + ", ".join(missing))
            changed = sorted(name for name, spec in expected_info.items() if actual_info[name] != spec)
            if changed:
                raise ValueError(f"Haven table definition mismatch: {table}." + ", ".join(changed))
            expected_fks = sorted(tuple(r) for r in reference.execute(f'PRAGMA foreign_key_list("{table}")'))
            actual_fks = sorted(tuple(r) for r in conn.execute(f'PRAGMA foreign_key_list("{table}")'))
            if actual_fks != expected_fks:
                raise ValueError("Haven foreign-key definition mismatch: " + table)
            if create_sql.lstrip().upper().startswith("CREATE VIRTUAL TABLE"):
                actual_sql = next((r[0] for r in conn.execute(
                    "SELECT sql FROM sqlite_schema WHERE type='table' AND name=?", (table,))), None)
                if " ".join((actual_sql or "").split()) != " ".join(create_sql.split()):
                    raise ValueError("Haven virtual table definition mismatch: " + table)
        # Explicit migration indexes/triggers and virtual table definitions
        # are part of the trusted schema. Autoindexes are covered by table
        # primary keys and are intentionally not named here.
        def named_objects(database):
            return {(r[0], r[1]): " ".join((r[2] or "").split()) for r in database.execute(
                "SELECT type, name, sql FROM sqlite_schema WHERE type IN ('index','trigger','view') AND sql IS NOT NULL")}
        expected_objects, actual_objects = named_objects(reference), named_objects(conn)
        for key, definition in expected_objects.items():
            if actual_objects.get(key) != definition:
                raise ValueError("required Haven schema object missing or changed: " + key[1])
        trusted_triggers = {name for kind, name in expected_objects if kind == "trigger"}
        protected_tables = {table.casefold() for table in expected_tables} | {"schema_migrations"}
        for name, table in conn.execute(
                "SELECT name, tbl_name FROM sqlite_schema WHERE type='trigger'"):
            if table.casefold() in protected_tables and name not in trusted_triggers:
                raise ValueError("untrusted trigger on migration-owned table: " + name)
        # Ensure unique/ordinary index column order and uniqueness agree,
        # including automatically named indexes created by UNIQUE clauses.
        def indexes(database, table):
            # Index names in imported snapshots are data, not SQL identifiers.
            # Keep key order, direction and collation (including UNIQUE indexes).
            return {name: (unique, tuple(database.execute(
                'SELECT name, "desc", coll FROM pragma_index_xinfo(?) WHERE "key" ORDER BY seqno',
                (name,)))) for name, unique in database.execute(
                    'SELECT name, "unique" FROM pragma_index_list(?)', (table,))}

        for table in expected_tables:
            expected_indexes = indexes(reference, table)
            actual_indexes = indexes(conn, table)
            if any(actual_indexes.get(name) != spec for name, spec in expected_indexes.items()):
                raise ValueError("required Haven index missing or changed: " + table)
    finally:
        reference.close()
    return {"integrity": "ok", "foreignKeys": "ok", "migrationVersion": expected[-1][0],
            "migrationCount": len(expected), "migrationSha256": expected[-1][1]}


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def _readonly_connection(path: Path) -> sqlite3.Connection:
    uri_path = quote(path.resolve().as_posix(), safe="/:")
    return sqlite3.connect(f"file:{uri_path}?mode=ro", uri=True)


def _open_regular(path: Path):
    # Reject special files before open; opening a FIFO read-only can block
    # until a writer appears. NONBLOCK also closes the lstat/open race on Unix.
    try:
        named = path.lstat()
    except FileNotFoundError:
        raise ValueError("snapshot must be an existing regular non-symlink file") from None
    if not stat.S_ISREG(named.st_mode):
        raise ValueError("snapshot must be an existing regular non-symlink file")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
    if os.name != "nt":
        flags |= getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags)
    try:
        opened = os.fstat(fd)
        named = path.lstat()
        if not stat.S_ISREG(opened.st_mode) or not stat.S_ISREG(named.st_mode) or \
                (opened.st_dev, opened.st_ino) != (named.st_dev, named.st_ino):
            raise ValueError("snapshot must be an existing regular non-symlink file")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def _copy_and_hash(source, destination) -> str:
    digest = hashlib.sha256()
    for block in iter(lambda: source.read(1024 * 1024), b""):
        destination.write(block)
        digest.update(block)
    destination.flush()
    os.fsync(destination.fileno())
    return digest.hexdigest()


@contextmanager
def _stage_snapshot_copy(snapshot: Path, expected_sha256: str | None,
                         temp_parent: Path | None = None):
    """Copy one pinned source inode to private storage and hash those exact bytes."""
    if not os.path.lexists(snapshot):
        raise ValueError("snapshot must be an existing regular file")
    _assert_no_sidecars(snapshot)
    with tempfile.TemporaryDirectory(prefix=".haven-verify-", dir=temp_parent) as folder:
        staged = Path(folder) / "snapshot.sqlite3"
        with _open_regular(snapshot) as source, staged.open("xb") as target:
            actual = _copy_and_hash(source, target)
        _assert_no_sidecars(snapshot)
        if expected_sha256 and actual != expected_sha256:
            raise ValueError("snapshot SHA-256 mismatch")
        yield staged, actual


def _verify_database_file(staged: Path, root: Path) -> dict:
    _assert_no_sidecars(staged)
    conn = _readonly_connection(staged)
    try:
        facts = _canonical_database(conn, root)
    finally:
        conn.close()
    _assert_no_sidecars(staged)
    return facts


def _sync_directory(path: Path) -> None:
    if os.name == "nt":
        return
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _publish_noclobber(staged: Path, destination: Path) -> None:
    """Atomically add a verified inode at destination without replacing anything."""
    try:
        os.link(staged, destination)
    except OSError as error:
        unsupported = {errno.EXDEV, errno.EPERM, getattr(errno, "EOPNOTSUPP", -1),
                       getattr(errno, "ENOTSUP", -1), getattr(errno, "ENOSYS", -1)}
        if error.errno in unsupported or getattr(error, "winerror", None) in (1, 50):
            raise ValueError("目标文件系统不支持原子硬链接发布，未创建快照；请改用支持硬链接的文件系统（例如 NTFS）") from error
        raise
    try:
        _assert_no_sidecars(destination)
        staged_stat = staged.stat()
        published_stat = destination.lstat()
        if (staged_stat.st_dev, staged_stat.st_ino) != (published_stat.st_dev, published_stat.st_ino):
            raise ValueError("目标文件在原子发布期间被替换")
        _sync_directory(destination.parent)
    except BaseException:
        try:
            staged_stat = staged.stat()
            published_stat = destination.lstat()
            if (staged_stat.st_dev, staged_stat.st_ino) == (published_stat.st_dev, published_stat.st_ino):
                destination.unlink()
                _sync_directory(destination.parent)
        except OSError:
            pass
        raise


def _secure_file(path: Path) -> None:
    try:
        os.chmod(path, 0o600)
    except OSError:
        if os.name != "nt":
            raise


def _sync_file(path: Path) -> None:
    # This is the private staging file, never the source database. Windows
    # requires write access for _commit; r+b retains the existing bytes.
    with path.open("r+b") as stream:
        os.fsync(stream.fileno())


def _online_backup(source: sqlite3.Connection, target: sqlite3.Connection) -> None:
    started = time.monotonic()
    busy_since = None

    def progress(status, _remaining, _total):
        nonlocal busy_since
        now = time.monotonic()
        if now - started > 1800:
            raise TimeoutError("SQLite online backup exceeded the 30 minute limit")
        if status in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            if busy_since is None:
                busy_since = now
            elif now - busy_since > 30:
                raise TimeoutError("SQLite online backup remained busy for 30 seconds")
        else:
            busy_since = None

    source.backup(target, pages=256, progress=progress, sleep=0.05)


def library_verify(snapshot: Path, expected_sha256: str | None, root: Path) -> dict:
    with _stage_snapshot_copy(snapshot, expected_sha256) as (staged, actual):
        facts = _verify_database_file(staged, root)
        return {"snapshot": str(snapshot), "sha256": actual, **facts}


def library_backup(database: Path, output: Path, root: Path) -> dict:
    if not os.path.lexists(database):
        raise ValueError("database must be an existing regular file")
    with _open_regular(database):
        pass
    output.parent.mkdir(parents=True, exist_ok=True)
    if os.path.lexists(output):
        raise ValueError("snapshot already exists")
    _assert_no_sidecars(output)
    if database.resolve() == output.resolve():
        raise ValueError("snapshot path must differ from source database")
    with tempfile.TemporaryDirectory(prefix=".haven-backup-", dir=output.parent) as folder:
        staged = Path(folder) / "snapshot.sqlite3"
        _assert_no_sidecars(output)
        with closing(_readonly_connection(database)) as source, closing(sqlite3.connect(staged)) as target:
            _online_backup(source, target)
            # A source configured for WAL transfers that setting with its DB
            # header. Force the snapshot to a self-contained rollback journal.
            target.execute("PRAGMA journal_mode=DELETE")
            target.commit()
        _secure_file(staged)
        _sync_file(staged)
        facts = _verify_database_file(staged, root)
        digest = _sha256_file(staged)
        _assert_no_sidecars(staged)
        _assert_no_sidecars(output)
        _publish_noclobber(staged, output)
        return {"database": str(database), "snapshot": str(output), "sha256": digest, **facts}


def library_restore(snapshot: Path, database: Path, expected_sha256: str, root: Path) -> dict:
    database.parent.mkdir(parents=True, exist_ok=True)
    if os.path.lexists(database):
        raise ValueError("restore destination already exists")
    _assert_no_sidecars(database)
    if database.resolve() == snapshot.resolve():
        raise ValueError("restore destination must differ from snapshot")
    with _stage_snapshot_copy(snapshot, expected_sha256, database.parent) as (staged, actual):
        _secure_file(staged)
        _sync_file(staged)
        facts = _verify_database_file(staged, root)
        _assert_no_sidecars(database)
        if os.path.lexists(database):
            raise ValueError("restore destination already exists")
        _publish_noclobber(staged, database)
        return {"database": str(database), "snapshot": str(snapshot), "sha256": actual, **facts}
def child_env(limits=None) -> dict:
    # Only ordinary toolchain/cache and OS settings. Never copy the user's whole
    # environment (tokens, provider keys, bridge URLs, npm credentials, preloads).
    keys = set("PATH PATHEXT SYSTEMROOT WINDIR COMSPEC SYSTEMDRIVE TEMP TMP TMPDIR HOME USERPROFILE HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA LANG LC_ALL TZ CI TERM PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 PROCESSOR_ARCHITECTURE NUMBER_OF_PROCESSORS CARGO_HOME CARGO_TARGET_DIR RUSTUP_HOME PKG_CONFIG_PATH PKG_CONFIG_LIBDIR PKG_CONFIG_SYSROOT_DIR LIBRARY_PATH LD_LIBRARY_PATH SDKROOT INCLUDE LIB LIBPATH VSINSTALLDIR VCTOOLSINSTALLDIR WINDOWSSDKDIR WINDOWSSDKVERSION".split())
    env = {k:v for k,v in os.environ.items() if k.upper() in keys}
    env.update(RUSTUP_AUTO_INSTALL="0", CARGO_NET_OFFLINE="true", npm_config_offline="true",
               npm_config_userconfig=os.devnull, npm_config_update_notifier="false",
               GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1",
               PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1")
    # Retain valid caller-set resource limits in the default profile, never an
    # arbitrary command, compiler wrapper, preload, user credentials or flags.
    for name in ("CARGO_BUILD_JOBS", "RUST_TEST_THREADS", "VITEST_MAX_WORKERS", "RAYON_NUM_THREADS"):
        value = os.environ.get(name, "")
        if re.fullmatch(r"[1-9][0-9]?", value):
            env[name] = value
    for name in ("CARGO_INCREMENTAL", "CARGO_PROFILE_TEST_DEBUG", "CARGO_PROFILE_DEV_DEBUG"):
        value = os.environ.get(name, "")
        if value in ("0", "1", "2"):
            env[name] = value
    env.update(limits or {})
    return env


def policy(profile, jobs):
    n = jobs if jobs is not None else (1 if profile == "low" else None)
    env = {} if n is None else {k:str(n) for k in ("CARGO_BUILD_JOBS", "RUST_TEST_THREADS", "VITEST_MAX_WORKERS", "RAYON_NUM_THREADS")}
    if profile == "low":
        env.update(CARGO_INCREMENTAL="0", CARGO_PROFILE_TEST_DEBUG="0", CARGO_PROFILE_DEV_DEBUG="0")
    return {"profile":profile, "jobs":n, "overrides":env}


def windows_store_alias(path):
    return bool(path and re.search(r"(?:^|[\\/])windowsapps[\\/](?:python(?:3(?:\.\d+)?)?|py)\.exe$", str(path), re.I))


def npm_command(*, windows=(os.name == "nt")):
    """On Windows don't run npm.cmd or construct a cmd.exe command line."""
    if not windows:
        p = shutil.which("npm")
        return [p] if p else None
    node = shutil.which("node.exe")
    if not node:
        return None
    # Standard Node for Windows or a separately installed npm alongside npm.cmd.
    for sibling in (node, shutil.which("npm.cmd")):
        if sibling:
            cli = Path(sibling).parent / "node_modules/npm/bin/npm-cli.js"
            if cli.is_file():
                return [node, str(cli)]
    return None


def command(tool, versions):
    if tool == "python":
        return [sys.executable]
    if tool == "npm":
        return npm_command()
    if tool in {"rustc", "cargo"} and (rustup := shutil.which("rustup")):
        # Unlike +channel and the directory proxy, "run" without --install never
        # installs a missing toolchain. Always test with the same tool we probe.
        return [rustup, "run", versions["rust"], tool]
    p = shutil.which("python" if tool == "path-python" else tool)
    if os.name == "nt" and tool == "path-python" and windows_store_alias(p):
        return None
    return [p] if p else None


def version_of(tool, root, versions):
    argv = command(tool, versions)
    if not argv:
        return None
    try:
        r = subprocess.run([*argv, "--version"], cwd=root, env=child_env(),
                           capture_output=True, timeout=12, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    # Never include arbitrary stdout/stderr, paths or PATH in a doctor report.
    first = r.stdout.decode("utf-8", "replace").strip().splitlines()
    match = re.match(r"^(?:(?:cargo|rustc|Python) |v)?(\d+\.\d+\.\d+)(?:\s|$)", first[0]) if first else None
    return match[1] if r.returncode == 0 and match else None


def preflight(root, suite, versions):
    ids = SUITES[suite][1]
    facts = []

    def add(name, ok, detail, steps=None, *, required=True, hint=None):
        facts.append({"check": name, "ok": bool(ok), "required": required, "steps": list(ids if steps is None else steps),
                      "detail": detail, "hint": None if ok else hint})

    groups = {tool:[key for key in ids if STEPS[key][1] == tool] for tool in ("npm","cargo")}
    add("python", sys.version_info >= (3, 11), f"{sys.version_info.major}.{sys.version_info.minor}；需 3.11+", hint="使用已安装的 Python 3.11 或更新版本。")
    for directory in dict.fromkeys(STEPS[k][0] for k in ids):
        add("workspace:" + directory, (root / directory).is_dir(), "源码目录", [k for k in ids if STEPS[k][0]==directory], hint="请从完整的 Haven 源码 checkout 调用。")
    for k in ids:
        if STEPS[k][1] == "python":
            script = STEPS[k][2]
            add("script:" + k, (root / script).is_file(), script,[k],hint="请恢复仓库中的该检查脚本。")
    npm_steps = groups["npm"]
    if npm_steps:
        actual = version_of("node", root, versions)
        add("node", actual == versions["node"], f"需 {versions['node']}，当前 {actual or '不可用'}", npm_steps, hint="切换到 .node-version 指定的已安装 Node。")
        npm = version_of("npm", root, versions)
        add("npm", npm, npm or "未找到可调用的 npm", npm_steps,hint="Windows 使用 node.exe 配合 npm-cli.js；不执行 npm.cmd 或 npm.ps1。")
        for d in dict.fromkeys(STEPS[k][0] for k in npm_steps):
            targets = [k for k in npm_steps if STEPS[k][0]==d]
            add("lock:"+d,(root/d/"package-lock.json").is_file(),"锁定依赖清单",targets,hint="恢复本仓库对应目录的 package-lock.json。")
            try:
                scripts=json.loads((root/d/"package.json").read_text("utf-8"))["scripts"]
                valid=isinstance(scripts,dict) and all(isinstance(scripts.get((STEPS[k][3] if STEPS[k][2]=="run" else STEPS[k][2])),str) for k in targets)
            except (OSError, KeyError, ValueError, TypeError): valid=False
            add("scripts:"+d,valid,"仓库内声明的 npm 脚本",targets,hint="检查对应 package.json 是否来自完整 checkout。")
            for k in targets:
                required = ["vitest"]
                if k in ("mcp","frontend"): required.append("typescript")
                if k=="frontend": required.extend(["vite","oxlint"])
                missing=[n for n in required if not (root/d/"node_modules"/n/"package.json").is_file()]
                add("deps:"+d,not missing, "关键依赖标记齐备" if not missing else "缺少："+", ".join(missing),[k],hint=f"自行在 {d} 准备与锁文件匹配的依赖（npm ci）；CLI 不会安装。")
    if "frontend" in ids:
        python = version_of("path-python", root, versions)
        add("python-on-path", python and tuple(map(int, python.split("."))) >= (3, 11),
            f"前端 npm 脚本需要 PATH 中的 python 3.11+；当前 {python or '不可用'}",["frontend"],hint="使用可运行的 python.exe，而不是 Microsoft Store 占位别名。")
    if groups["cargo"]:
        targets=groups["cargo"]
        add("backend-lock", (root/"后端/Cargo.lock").is_file(),"Rust 锁文件",targets,hint="恢复后端 Cargo.lock。")
        for name in ("rustc", "cargo"):
            actual = version_of(name, root, versions)
            add(name,actual==versions["rust"],f"需 {versions['rust']}，当前 {actual or '不可用'}",targets,hint="准备 rust-toolchain.toml 锁定的工具链；不会自动安装。")
        if os.name=="nt":
            add("windows-msvc-path",bool(shutil.which("cl.exe") and shutil.which("link.exe")),"仅检查 PATH 中的 MSVC 编译器与链接器；未检查 SDK 或注册表。",targets,required=False,hint="如果构建报链接器错误，请从已安装的 VS Developer PowerShell 重试。")
        elif sys.platform.startswith("linux") and "backend" in ids:
            add("linux-pkg-config",bool(shutil.which("pkg-config")),"仅检查 pkg-config 程序；不确认开发库完整。",["backend"],required=False,hint="后端完整构建可能需要 Wayland 等原生开发文件。")
    return facts


def base_commit(root):
    """Report only the commit, not local paths, diffs or repository remotes."""
    git = shutil.which("git")
    if not git or not (root / ".git").exists():
        return None
    try:
        r = subprocess.run([git, "--no-optional-locks", "rev-parse", "--verify", "HEAD"],
                           cwd=root, env=child_env(), capture_output=True, timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    value = r.stdout.strip()
    return value.decode("ascii") if r.returncode == 0 and re.fullmatch(rb"[0-9a-f]{40,64}", value) else None


def emit(data, as_json):
    if as_json:
        print(json.dumps(data, ensure_ascii=True))
        return
    if data["command"] == "list":
        for item in data["suites"]: print(f"{item['name']:12} {item['description']}")
        return
    if data["command"] == "plan":
        print(f"资源配置：{data['resources']}")
        for step in data["steps"]: print(f"[{step['cwd']}] {' '.join(step['argv'])}")
        return
    for f in data.get("checks", []):
        label="OK" if f["ok"] else ("缺少" if f.get("required",True) else "提示")
        print(f"[{label}] {f['check']}: {f['detail']}")
        if f.get("hint"): print(f"  {f['hint']}")
    for step in data.get("results", []):
        print(f"[{step['status']}] {step['id']} ({step['durationMs']} ms)")
    print(f"{data.get('suite') or 'Haven'}: {data['status']} (exit {data['exitCode']})")


class Terminated(KeyboardInterrupt):
    def __init__(self, signum): self.signum=signum


def classify_return(rc, *, windows=False):
    if windows and rc & 0xffffffff == 0xc000013a: return "interrupted", 130, None
    if not windows and rc < 0:
        n=-rc
        return ("interrupted" if n in (signal.SIGINT,signal.SIGTERM,getattr(signal,"SIGHUP",1)) else "failed"), 128+n, n
    if rc==130: return "interrupted",130,None
    return ("passed" if rc==0 else "failed"),rc,None


def run_child(argv, directory, env, as_json):
    options = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name=="nt" else {"start_new_session": True})
    proc=subprocess.Popen(argv, cwd=directory, env=env, stdin=subprocess.DEVNULL,
                          stdout=sys.stderr if as_json else None, **options)
    can_pin_group = os.name != "nt" and all(
        hasattr(os, name) for name in ("waitid", "P_PID", "WEXITED", "WNOWAIT", "WNOHANG")
    )
    try:
        if can_pin_group:
            # Wait without reaping the group leader. Keeping its child PID
            # reserved through cancellation also prevents accidental PGID reuse.
            os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOWAIT)
        return proc.wait()
    except KeyboardInterrupt:
        if can_pin_group:
            try:
                if proc.returncode is None:
                    os.waitid(os.P_PID, proc.pid, os.WEXITED | os.WNOWAIT | os.WNOHANG)
                    if os.getpgid(proc.pid) == proc.pid:
                        try:
                            os.killpg(proc.pid, signal.SIGTERM)
                            # A leader may exit earlier than its descendants.
                            # Do not reap it until the entire owned group has
                            # had its grace period and escalation.
                            time.sleep(1)
                        finally:
                            try:
                                os.killpg(proc.pid, signal.SIGKILL)
                            except ProcessLookupError:
                                pass
            except (ChildProcessError, ProcessLookupError):
                # Already reaped / no longer ours: never signal a guessed PGID.
                pass
            finally:
                proc.wait()
        else:
            # Windows handles stay tied to this child. Console BREAK is best
            # effort for its group. On other platforms only stop our child
            # rather than signaling a group without a pinned leader.
            try:
                if os.name == "nt":
                    proc.send_signal(signal.CTRL_BREAK_EVENT)
                else:
                    proc.terminate()
            except OSError:
                pass
            try:
                proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        raise


def row(step):
    return {"id":step,"status":"not-run","exitCode":None,"rawExitCode":None,"signal":None,
            "durationMs":0,"reason":"not-started"}


def finish(data, state, code):
    data.update(status=state,exitCode=code)
    data["notRun"]=[r["id"] for r in data["results"] if r["status"]=="not-run"]
    data["summary"]={k:sum(r["status"]==k for r in data["results"]) for k in STATES}
    return code


def run(args, root, data):
    suite=args.suite
    try: versions=pins(root)
    except (OSError,KeyError,TypeError,ValueError):
        data.update(error="invalid-checkout",phase="checkout")
        return finish(data,"blocked",3)
    data["havenVersion"]=versions["haven"]
    resources=data["resources"]
    steps=[{"id":key,"cwd":STEPS[key][0],"argv":[versions["haven"] if a=="{version}" else a for a in STEPS[key][1:]]} for key in SUITES[suite][1]]
    if getattr(args,"plan",False):
        data.update(command="plan",phase="plan",steps=steps)
        return finish(data,"planned",0)
    data["phase"]="preflight"
    facts=preflight(root,suite,versions)
    data["checks"]=facts
    missing={r["id"]:[f["check"] for f in facts if f.get("required",True) and not f["ok"] and r["id"] in f.get("steps",SUITES[suite][1])] for r in data["results"]}
    if args.cmd=="doctor":
        blocked=any(missing.values())
        return finish(data,"blocked" if blocked else "ready",3 if blocked else 0)
    for r in data["results"]:
        if missing[r["id"]]: r.update(status="blocked",exitCode=3,reason="prerequisite",checks=missing[r["id"]])
    if any(missing.values()) and not args.keep_going:
        for r in data["results"]:
            if r["status"]=="not-run": r["reason"]="preflight-blocked"
        return finish(data,"blocked",3)
    data["phase"]="provenance"
    data["baseCommit"]=base_commit(root)
    data["phase"]="execution"
    for step,r in zip(steps,data["results"]):
        if r["status"]=="blocked": continue
        cmd,*tail=step["argv"]
        start=time.monotonic()
        print(f"> [{step['cwd']}] {' '.join(step['argv'])}",file=sys.stderr,flush=True)
        try:
            executable=command(cmd,versions)
            if not executable: raise FileNotFoundError()
            raw=run_child([*executable,*tail],root/step["cwd"],child_env(resources["overrides"]),args.json)
            state,code,signum=classify_return(raw,windows=os.name=="nt")
            r.update(status=state,exitCode=code,rawExitCode=raw,signal=signum,reason=None if state=="passed" else "child-exit")
        except OSError:
            r.update(status="blocked",exitCode=3,reason="launch-failed")
        except KeyboardInterrupt as exc:
            sig=getattr(exc,"signum",signal.SIGINT)
            r.update(status="interrupted",exitCode=128+sig,signal=sig,reason="parent-interrupt")
            raise
        finally:
            r["durationMs"]=round((time.monotonic()-start)*1000)
        if r["status"]=="interrupted" or (r["status"]!="passed" and not args.keep_going):
            for other in data["results"]:
                if other["status"]=="not-run": other["reason"]="stopped"
            break
    for outcome in ("interrupted","failed","blocked"):
        first=next((r for r in data["results"] if r["status"]==outcome),None)
        if first: return finish(data,outcome,first["exitCode"])
    return finish(data,"passed",0)


class ParseFailure(ValueError):
    pass


class CliParser(argparse.ArgumentParser):
    def error(self, message):
        raise ParseFailure(message)


def add_library_parser(subparsers):
    """Register the shared v2 library command tree on an argparse subparser set."""
    library = subparsers.add_parser("library", help="SQLite 媒体库快照操作", allow_abbrev=False)
    library_sub = library.add_subparsers(dest="library_cmd", required=True)
    backup = library_sub.add_parser("backup", help="创建在线 SQLite 单文件快照", allow_abbrev=False)
    backup.add_argument("--database", required=True, type=Path)
    backup.add_argument("--output", required=True, type=Path)
    backup.add_argument("--json", action="store_true")
    verify = library_sub.add_parser("verify", help="验证快照完整性与迁移记录", allow_abbrev=False)
    verify.add_argument("--snapshot", required=True, type=Path)
    verify.add_argument("--sha256", help="期望的 SHA-256")
    verify.add_argument("--json", action="store_true")
    restore = library_sub.add_parser("restore", help="校验并恢复到新的 SQLite 路径", allow_abbrev=False)
    restore.add_argument("--snapshot", required=True, type=Path)
    restore.add_argument("--database", required=True, type=Path)
    restore.add_argument("--sha256", required=True, help="必须匹配快照 SHA-256")
    restore.add_argument("--json", action="store_true")
    return library


def library_result(args, root: Path) -> dict:
    """Execute one parsed library command and return the public CLI v2 result."""
    data = {"schemaVersion": SCHEMA, "cliVersion": 2, "command": "library",
            "operation": args.library_cmd, "status": "failed", "exitCode": 1}
    try:
        if args.library_cmd == "backup":
            facts = library_backup(args.database, args.output, root)
        elif args.library_cmd == "verify":
            if args.sha256 and not re.fullmatch(r"[0-9a-fA-F]{64}", args.sha256):
                raise ValueError("SHA-256 must contain 64 hexadecimal characters")
            facts = library_verify(args.snapshot, args.sha256.lower() if args.sha256 else None, root)
        elif args.library_cmd == "restore":
            if not re.fullmatch(r"[0-9a-fA-F]{64}", args.sha256):
                raise ValueError("SHA-256 must contain 64 hexadecimal characters")
            facts = library_restore(args.snapshot, args.database, args.sha256.lower(), root)
        else:
            raise ValueError("unsupported library operation")
        data.update(status="passed", exitCode=0, **facts)
    except (OSError, sqlite3.Error, ValueError, re.error) as error:
        data["error"] = str(error)
    return data


def emit_library_result(data: dict, as_json: bool) -> int:
    if as_json:
        print(json.dumps(data, ensure_ascii=True))
    elif data["status"] == "passed":
        print(f"{data['operation']}: {data['status']} SHA-256 {data['sha256']}")
    else:
        print(f"{data['operation']}: {data['status']}: {data['error']}", file=sys.stderr)
    return data["exitCode"]


def invalid_arguments(parser, tokens, program: str, error: Exception) -> int:
    if "--json" in tokens:
        print(json.dumps({"schemaVersion": SCHEMA, "cliVersion": 2, "command": "usage", "status": "invalid",
                          "phase": "arguments", "error": "invalid-arguments", "exitCode": 2}))
    else:
        parser.print_usage(file=sys.stderr)
        print(f"{program}: {error}", file=sys.stderr)
    return 2


def library_package_failure(tokens, error: Exception) -> int:
    """Report a damaged standalone package with the CLI v2 error envelope."""
    message = "standalone library package invalid: " + str(error)
    if "--json" in tokens:
        print(json.dumps({"schemaVersion": SCHEMA, "cliVersion": 2, "command": "library",
                          "operation": "package", "status": "failed", "phase": "package",
                          "error": message, "exitCode": 1}, ensure_ascii=True))
    else:
        print("资料库 CLI 包校验失败：" + message, file=sys.stderr)
    return 1


def library_cli_main(argv=None, *, root: Path = ROOT, packaged_version: str | None = None) -> int:
    """Dedicated library-only entrypoint using the same parser and v2 dispatch."""
    tokens = list(sys.argv[1:] if argv is None else argv)
    parser = CliParser(
        prog="haven-library",
        description="Haven standalone local SQLite library snapshot tool. It only backs up, verifies, and restores library database files; it does not run Haven development suites or upgrade a database.",
        epilog="Requires Python 3.11+. Example: python -I haven-library.pyz library backup --database LIBRARY.db --output LIBRARY.snapshot.db",
        allow_abbrev=False,
    )
    parser.add_argument("--version", action="store_true", help="show the packaged Haven version")
    sub = parser.add_subparsers(dest="cmd")
    add_library_parser(sub)
    try:
        args = parser.parse_args(tokens)
        if args.cmd and args.version:
            raise ParseFailure("--version 不能与子命令同时使用")
    except ParseFailure as error:
        return invalid_arguments(parser, tokens, "haven-library", error)
    if args.cmd is None:
        if args.version:
            version = packaged_version
            if version is None:
                try:
                    version = pins(root)["haven"]
                except (OSError, KeyError, TypeError, ValueError):
                    print("无法读取源码版本。", file=sys.stderr)
                    return 3
            print(f"Haven library CLI {version}")
            return 0
        parser.print_help()
        return 0
    return emit_library_result(library_result(args, root), args.json)


def main(argv=None, *, root=ROOT):
    tokens = list(sys.argv[1:] if argv is None else argv)
    parser=CliParser(prog="haven",description=__doc__,allow_abbrev=False)
    parser.add_argument("--version",action="store_true",help="测试 CLI 与源码中的 Haven 版本")
    sub=parser.add_subparsers(dest="cmd")
    add_library_parser(sub)
    for cmd,help_text in (("list","列出套件"),("doctor","检查所选套件的先决条件"),("test","运行所选套件（默认 smoke）")):
        sp=sub.add_parser(cmd,help=help_text,allow_abbrev=False)
        sp.add_argument("--json",action="store_true",help="stdout 仅输出一份 JSON；子进程日志在 stderr")
        if cmd!="list":
            sp.add_argument("--profile",choices=("default","low"),default="default",help="low：串行、低调试开销，不削减测试范围")
            sp.add_argument("--jobs",type=int,choices=range(1,5),help="限 Cargo、Rust 测试、Vitest 等并发为 1 至 4")
        if cmd=="doctor": sp.add_argument("--suite",choices=SUITES,default="regression")
        if cmd=="test":
            sp.add_argument("suite",nargs="?",choices=SUITES,default="smoke")
            sp.add_argument("--plan",action="store_true",help="不运行命令，只显示固定步骤和资源设置")
            sp.add_argument("--keep-going",action="store_true",help="继续独立步骤；中断总是停止")
    try:
        args=parser.parse_args(tokens)
        if args.cmd and args.version:
            raise ParseFailure("--version 不能与子命令同时使用")
    except ParseFailure as error:
        return invalid_arguments(parser, tokens, "haven", error)
    if args.cmd is None:
        if args.version:
            try: v=pins(root)["haven"]
            except (OSError,KeyError,TypeError,ValueError):
                print("无法读取源码版本。",file=sys.stderr);return 3
            print(f"Haven {v} (source CLI v2)");return 0
        parser.print_help();return 0
    common={"schemaVersion":SCHEMA,"cliVersion":2,"command":args.cmd}
    if args.cmd == "library":
        return emit_library_result(library_result(args, root), args.json)
    if args.cmd=="list":
        emit({**common,"suites":[{"name":s,"description":d} for s,(d,_) in SUITES.items()]},args.json)
        return 0
    data={**common,"suite":args.suite,"platform":sys.platform,"phase":"checkout","baseCommit":None,
          "havenVersion":None,"resources":policy(args.profile,args.jobs),"checks":[],
          "results":[row(k) for k in SUITES[args.suite][1]]}
    # Own signals from checkout/doctor through dispatch. Embedding on a worker
    # thread does not install process-wide handlers.
    import threading
    previous=None
    if threading.current_thread() is threading.main_thread():
        def terminate(sig, _frame): raise Terminated(sig)
        previous=signal.signal(signal.SIGTERM,terminate)
    try:
        try: code=run(args,root,data)
        except KeyboardInterrupt as exc:
            sig=getattr(exc,"signum",signal.SIGINT)
            for r in data["results"]:
                if r["status"]=="not-run": r["reason"]="interrupted-before-start"
            data["error"]="interrupted"
            code=finish(data,"interrupted",128+sig)
    finally:
        if previous is not None: signal.signal(signal.SIGTERM,previous)
    emit(data,args.json)
    return code


if __name__ == "__main__":
    if os.name == "nt":
        # Redirected PowerShell streams can default to an ANSI code page even
        # when an interactive console can render Chinese. JSON stays ASCII.
        for stream in (sys.stdout, sys.stderr):
            if not stream.isatty():
                stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    raise SystemExit(main())

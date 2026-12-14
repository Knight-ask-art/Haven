"""Integration and packager-safety tests for the standalone library .pyz."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from contextlib import closing
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
import zipfile

import haven

ROOT = Path(__file__).resolve().parents[1]
BUILDER_PATH = Path(__file__).with_name("build_library_cli.py")
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("build_library_cli", BUILDER_PATH)
builder = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = builder
assert spec.loader is not None
spec.loader.exec_module(builder)


def make_database(path: Path, *, count: int | None = None, corrupt_checksum: bool = False) -> None:
    migrations = haven.migration_registry(ROOT)
    migrations = migrations[:count] if count is not None else migrations
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("CREATE TABLE schema_migrations(version TEXT PRIMARY KEY, applied_at INTEGER NOT NULL, checksum TEXT)")
        for index, (version, checksum) in enumerate(migrations, 1):
            sql = (ROOT / "后端/migrations" / f"{version}.sql").read_text("utf-8")
            db.executescript(sql)
            value = "0" * 64 if corrupt_checksum and index == len(migrations) else checksum
            db.execute("INSERT INTO schema_migrations VALUES(?,?,?)", (version, index, value))
        db.execute("CREATE TABLE payload(value TEXT NOT NULL)")
        db.execute("INSERT INTO payload VALUES('可恢复内容')")


class LibraryPyzTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="Haven CLI 验证 & ")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.install = self.base / "用户 安装 包"
        self.install.mkdir()
        self.bundle = self.install / "haven-library.pyz"
        self.digest = builder.build(ROOT, self.bundle)
        self.poison_cwd = self.base / "恶意 当前目录"
        self.poison_cwd.mkdir()
        self.marker = self.base / "外部 cwd 已执行.txt"
        (self.poison_cwd / "haven.py").write_text(
            "from pathlib import Path\nimport os\nPath(os.environ['HAVEN_POISON_MARKER']).write_text('loaded')\n",
            encoding="utf-8")
        (self.poison_cwd / "sqlite3.py").write_text("raise RuntimeError('cwd sqlite3 loaded')\n", encoding="utf-8")

    def run_cli(self, *args):
        env = {**os.environ, "HAVEN_POISON_MARKER": str(self.marker), "PYTHONPATH": str(self.poison_cwd)}
        return subprocess.run([sys.executable, "-I", str(self.bundle), *args], cwd=self.poison_cwd,
                              env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)

    def run_source(self, *args):
        env = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
        return subprocess.run([sys.executable, str(ROOT / "tools/haven.py"), *args], cwd=self.poison_cwd,
                              env=env, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)

    def test_build_is_reproducible_and_embeds_exact_haven_and_migrations(self):
        second = self.install / "second.pyz"
        second_hash = builder.build(ROOT, second)
        self.assertEqual(self.digest, second_hash)
        self.assertEqual(self.bundle.read_bytes(), second.read_bytes())
        with zipfile.ZipFile(self.bundle) as archive:
            self.assertIsNone(archive.testzip())
            self.assertEqual(archive.read("haven.py"), (ROOT / "tools/haven.py").read_bytes())
            names = [version for version, _ in haven.migration_registry(ROOT)]
            metadata = json.loads(archive.read("haven_library_cli/resources/metadata.json"))
            self.assertEqual([item["name"] for item in metadata["migrations"]], names)
            self.assertEqual(metadata["packageVersion"], "0.1.1")
            self.assertEqual(metadata["cliSha256"], hashlib.sha256(archive.read("haven.py")).hexdigest())
            self.assertEqual(metadata["registrySha256"], hashlib.sha256(
                archive.read("haven_library_cli/resources/migrations.rs")).hexdigest())
            for name, digest in ((item["name"], item["sha256"]) for item in metadata["migrations"]):
                sql = archive.read(f"haven_library_cli/resources/migrations/{name}.sql")
                self.assertEqual(hashlib.sha256(sql.replace(b"\r\n", b"\n")).hexdigest(), digest)
        self.assertFalse(self.marker.exists())

    def test_crlf_and_lf_source_trees_build_identical_zip_bytes(self):
        clone = self.base / "checkout CRLF"
        for relative in (builder.HAVEN, builder.REGISTRY, builder.PACKAGE_JSON):
            target = clone / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            source = (ROOT / relative).read_bytes().replace(b"\r\n", b"\n")
            target.write_bytes(source.replace(b"\n", b"\r\n"))
        for version, _ in haven.migration_registry(ROOT):
            relative = builder.MIGRATIONS / f"{version}.sql"
            target = clone / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            source = (ROOT / relative).read_bytes().replace(b"\r\n", b"\n")
            target.write_bytes(source.replace(b"\n", b"\r\n"))
        lf_bundle = self.base / "lf.pyz"
        crlf_bundle = self.base / "crlf.pyz"
        builder.build(ROOT, lf_bundle)
        builder.build(clone, crlf_bundle)
        self.assertEqual(lf_bundle.read_bytes(), crlf_bundle.read_bytes())

    def test_isolated_version_help_and_unicode_wal_backup_verify_restore(self):
        version = self.run_cli("--version")
        self.assertEqual(version.returncode, 0, version.stderr)
        self.assertIn("Haven library CLI 0.1.1", version.stdout)
        help_result = self.run_cli("--help")
        self.assertEqual(help_result.returncode, 0, help_result.stderr)
        self.assertIn("standalone local SQLite library snapshot tool", help_result.stdout)
        self.assertIn("library", help_result.stdout)
        self.assertNotIn("smoke", help_result.stdout)

        database = self.base / "源数据库 数据.db"
        snapshot = self.base / "安全副本 snapshot.db"
        source_snapshot = self.base / "源码 CLI 副本.db"
        restored = self.base / "还原数据库.db"
        make_database(database)
        source = sqlite3.connect(database)
        self.assertEqual(source.execute("PRAGMA journal_mode=WAL").fetchone()[0].lower(), "wal")
        source.execute("INSERT INTO payload VALUES('WAL 中已提交')")
        source.commit()
        source_backup = self.run_source("library", "backup", "--database", str(database),
                                        "--output", str(source_snapshot), "--json")
        self.assertEqual(source_backup.returncode, 0, source_backup.stderr + source_backup.stdout)
        source_result = json.loads(source_backup.stdout)
        backup = self.run_cli("library", "backup", "--database", str(database), "--output", str(snapshot), "--json")
        source.close()
        self.assertEqual(backup.returncode, 0, backup.stderr + backup.stdout)
        backup_result = json.loads(backup.stdout)
        for field in ("schemaVersion", "cliVersion", "command", "operation", "status", "exitCode",
                      "migrationVersion", "migrationCount", "migrationSha256", "sha256"):
            self.assertEqual(source_result[field], backup_result[field], field)
        self.assertEqual((backup_result["schemaVersion"], backup_result["cliVersion"]), (2, 2))
        self.assertEqual(backup_result["migrationVersion"], "058_download_failure_reason")
        self.assertFalse(any(path.exists() for path in haven._sidecars(snapshot)))

        verify = self.run_cli("library", "verify", "--snapshot", str(snapshot), "--sha256", backup_result["sha256"], "--json")
        self.assertEqual(verify.returncode, 0, verify.stderr + verify.stdout)
        restore = self.run_cli("library", "restore", "--snapshot", str(snapshot), "--database", str(restored),
                               "--sha256", backup_result["sha256"], "--json")
        self.assertEqual(restore.returncode, 0, restore.stderr + restore.stdout)
        restore_result = json.loads(restore.stdout)
        self.assertEqual(restore_result["sha256"], backup_result["sha256"])
        with closing(sqlite3.connect(restored)) as db, db:
            self.assertEqual(db.execute("SELECT value FROM payload ORDER BY rowid").fetchall(),
                             [("可恢复内容",), ("WAL 中已提交",)])
        self.assertEqual(snapshot.read_bytes(), restored.read_bytes())
        self.assertFalse(self.marker.exists(), "CLI loaded a Python module from the external cwd")

    def test_invalid_arguments_match_source_cli_v2_json_and_abbreviations_are_disabled(self):
        database = self.base / "absent.db"
        output = self.base / "never-created.db"
        args = ("library", "backup", "--database", str(database), "--output", str(output), "--bad", "--json")
        source = self.run_source(*args)
        packaged = self.run_cli(*args)
        self.assertEqual((source.returncode, packaged.returncode), (2, 2))
        self.assertEqual(json.loads(source.stdout), json.loads(packaged.stdout))
        self.assertEqual(json.loads(packaged.stdout), {
            "schemaVersion": 2, "cliVersion": 2, "command": "usage", "status": "invalid",
            "phase": "arguments", "error": "invalid-arguments", "exitCode": 2,
        })
        abbreviated = self.run_cli("library", "verify", "--snap", str(database), "--json")
        self.assertEqual(abbreviated.returncode, 2)
        self.assertEqual(json.loads(abbreviated.stdout)["error"], "invalid-arguments")

    def test_corrupt_cli_registry_or_migration_is_reported_without_traceback(self):
        with zipfile.ZipFile(self.bundle) as archive:
            original = {name: archive.read(name) for name in archive.namelist()}
        migrations = haven.migration_registry(ROOT)
        corrupted_members = ("haven.py", "haven_library_cli/resources/migrations.rs",
                             f"haven_library_cli/resources/migrations/{migrations[0][0]}.sql")
        for index, member in enumerate(corrupted_members):
            entries = dict(original)
            entries[member] += b"# corruption\n"
            corrupted = self.install / f"damaged-{index}.pyz"
            corrupted.write_bytes(builder._zip_bytes(entries))
            result = subprocess.run([sys.executable, "-I", str(corrupted), "library", "verify",
                                     "--snapshot", "missing.db", "--json"], cwd=self.poison_cwd,
                                    capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
            self.assertEqual(result.returncode, 1, result.stderr + result.stdout)
            self.assertNotIn("Traceback", result.stderr)
            data = json.loads(result.stdout)
            self.assertEqual((data["schemaVersion"], data["cliVersion"], data["status"]), (2, 2, "failed"))
            self.assertEqual(data["operation"], "package")

    def test_invalid_hash_schema_and_backup_history_fail_without_publishing(self):
        bad_source = self.base / "错误迁移记录.db"
        bad_output = self.base / "不可发布.db"
        make_database(bad_source, corrupt_checksum=True)
        failed_backup = self.run_cli("library", "backup", "--database", str(bad_source),
                                     "--output", str(bad_output), "--json")
        self.assertEqual(failed_backup.returncode, 1)
        self.assertEqual(json.loads(failed_backup.stdout)["status"], "failed")
        self.assertFalse(bad_output.exists())

        good_source = self.base / "正常.db"
        snapshot = self.base / "校验失败.db"
        make_database(good_source)
        shutil.copyfile(good_source, snapshot)
        wrong_hash_target = self.base / "哈希错误时不恢复.db"
        wrong_hash = self.run_cli("library", "restore", "--snapshot", str(snapshot),
                                  "--database", str(wrong_hash_target), "--sha256", "0" * 64, "--json")
        self.assertEqual(wrong_hash.returncode, 1)
        self.assertEqual(json.loads(wrong_hash.stdout)["status"], "failed")
        self.assertFalse(wrong_hash_target.exists())
        occupied = self.base / "已存在.db"
        occupied.write_bytes(b"keep existing")
        no_overwrite = self.run_cli("library", "restore", "--snapshot", str(snapshot),
                                    "--database", str(occupied), "--sha256", haven._sha256_file(snapshot), "--json")
        self.assertEqual(no_overwrite.returncode, 1)
        self.assertEqual(occupied.read_bytes(), b"keep existing")
        with closing(sqlite3.connect(snapshot)) as db, db:
            db.execute("DROP TABLE trending_board_cache")
        failed_verify = self.run_cli("library", "verify", "--snapshot", str(snapshot), "--json")
        self.assertEqual(failed_verify.returncode, 1)
        self.assertIn("trending_board_cache", json.loads(failed_verify.stdout)["error"])
        destination = self.base / "无目标数据库.db"
        failed_restore = self.run_cli("library", "restore", "--snapshot", str(snapshot),
                                      "--database", str(destination), "--sha256", haven._sha256_file(snapshot), "--json")
        self.assertEqual(failed_restore.returncode, 1)
        self.assertFalse(destination.exists())
        self.assertFalse(self.marker.exists())

    def test_rejects_symlinked_migration_and_output_without_escape_or_pollution(self):
        source = self.base / "伪造源码"
        (source / "tools").mkdir(parents=True)
        (source / "后端/crates/haven-infrastructure/src/db").mkdir(parents=True)
        (source / "后端/migrations").mkdir(parents=True)
        (source / "前端/app").mkdir(parents=True)
        shutil.copyfile(ROOT / "tools/haven.py", source / "tools/haven.py")
        (source / "后端/crates/haven-infrastructure/src/db/migrations.rs").write_text(
            '"001_fake" , include_str!("../../../../migrations/001_fake.sql")\n', encoding="utf-8")
        (source / "前端/app/package.json").write_text('{"version":"0.1.1"}', encoding="utf-8")
        secret = self.base / "checkout 外 migration.sql"
        secret.write_text("CREATE TABLE escaped(id INTEGER);", encoding="utf-8")
        sql_link = source / "后端/migrations/001_fake.sql"
        try:
            sql_link.symlink_to(secret)
        except (OSError, NotImplementedError):
            self.skipTest("symlinks cannot be created in this environment")
        escaped_output = self.base / "不能写入.pyz"
        with self.assertRaisesRegex(ValueError, "symlink|reparse"):
            builder.build(source, escaped_output)
        self.assertFalse(escaped_output.exists())
        self.assertEqual(secret.read_text("utf-8"), "CREATE TABLE escaped(id INTEGER);")

        sentinel = self.base / "外部文件.pyz"
        sentinel.write_bytes(b"preserve")
        output_link = self.base / "输出软链.pyz"
        try:
            output_link.symlink_to(sentinel)
        except (OSError, NotImplementedError):
            self.skipTest("symlinks cannot be created in this environment")
        with self.assertRaisesRegex(ValueError, "symlink|reparse"):
            builder.build(ROOT, output_link)
        self.assertEqual(sentinel.read_bytes(), b"preserve")
        self.assertFalse(any(path.name.startswith(".haven-library-cli-") for path in self.base.iterdir()))


if __name__ == "__main__":
    unittest.main(verbosity=2)

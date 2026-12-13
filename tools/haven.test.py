"""Exercise the Windows-compatible public CLI and its controlled dispatch."""
from contextlib import closing, redirect_stdout, redirect_stderr
import io
import errno
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import time
import textwrap
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import haven

SCRIPT = Path(haven.__file__)


def invoke(*args, cwd=None, script=SCRIPT):
    return subprocess.run([sys.executable, str(script), *args], cwd=cwd,
                          capture_output=True, encoding="utf-8", errors="replace",
                          env={**os.environ, "PYTHONUTF8": "1"}, timeout=60)


class CliTests(unittest.TestCase):
    def test_help_and_version_without_node_rust_or_deps(self):
        for args in ([], ["--help"], ["--version"]):
            proc = invoke(*args)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("Haven", proc.stdout)

    def test_presets_and_plan_use_existing_entrypoints(self):
        listing = json.loads(invoke("list", "--json").stdout)
        self.assertEqual([s["name"] for s in listing["suites"]], list(haven.SUITES))
        plan = json.loads(invoke("test", "regression", "--plan", "--json").stdout)
        self.assertEqual([s["id"] for s in plan["steps"]], [*haven.SMOKE, "frontend", "backend", "mcp"])
        for step in plan["steps"]:
            cwd = haven.ROOT / step["cwd"]
            if step["argv"][0] == "python":
                self.assertTrue((cwd / step["argv"][1]).is_file())
            elif step["argv"][0] == "npm":
                script = step["argv"][2] if step["argv"][1] == "run" else step["argv"][1]
                self.assertIn(script, json.loads((cwd / "package.json").read_text("utf-8"))["scripts"])
            elif step["argv"][0] == "cargo":
                self.assertIn("--offline", step["argv"])

    def test_only_allowlisted_arguments(self):
        for args in (["test", "unknown"], ["test", "smoke", "--", "--ignored"],
                     ["--version", "test"], ["test", "frontend; echo anything"]):
            self.assertEqual(invoke(*args).returncode, 2)

    def test_smoke_real_entrypoint_from_unrelated_cwd_with_json(self):
        with tempfile.TemporaryDirectory(prefix="测试 work ") as d:
            proc = invoke("test", "smoke", "--json", cwd=d)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertIn("baseCommit", data)
        if (haven.ROOT / ".git").exists() and shutil.which("git"):
            self.assertRegex(data["baseCommit"], r"^[0-9a-f]{40,64}$")
        self.assertTrue(all(s["status"] == "passed" for s in data["results"]))
        self.assertIn("film-tv evidence contract PASS", proc.stderr)

    def test_root_with_unicode_spaces_and_shell_metachar_comes_from_script_not_cwd(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / "Haven 栖阅 & Tests"
            (root / "tools").mkdir(parents=True)
            script = root / "tools/haven.py"
            shutil.copyfile(SCRIPT, script)
            (root / haven.APP).mkdir(parents=True)
            for p in (".node-version", "rust-toolchain.toml", haven.APP + "/package.json"):
                shutil.copyfile(haven.ROOT / p, root / p)
            plan = invoke("test", "video", "--plan", "--json", cwd=d, script=script)
            self.assertEqual(json.loads(plan.stdout)["steps"][0]["cwd"], haven.APP)
            # Missing source files must not turn a partial checkout into 'ready'.
            doctor = invoke("doctor", "--suite", "smoke", "--json", cwd=d, script=script)
            self.assertEqual(doctor.returncode, 3)
            self.assertNotIn(d, doctor.stdout)

    def test_malformed_checkout_is_blocked_with_json(self):
        with tempfile.TemporaryDirectory() as d, redirect_stdout(io.StringIO()) as out:
            self.assertEqual(haven.main(["doctor", "--json"], root=Path(d)), 3)
        self.assertEqual(json.loads(out.getvalue())["error"], "invalid-checkout")

    def test_doctor_for_smoke_needs_no_external_runtime(self):
        with patch.object(haven, "version_of", side_effect=AssertionError):
            checks = haven.preflight(haven.ROOT, "smoke", haven.pins(haven.ROOT))
        self.assertTrue(all(x["ok"] for x in checks))

    def test_doctor_checks_actual_versions_and_local_dependencies(self):
        with patch.object(haven, "version_of", return_value="99.0.0"):
            checks = {c["check"]: c for c in haven.preflight(haven.ROOT, "regression", haven.pins(haven.ROOT))}
        for key in ("node", "rustc", "cargo"):
            self.assertFalse(checks[key]["ok"])
        self.assertIn("deps:mcp/haven-mcp", checks)

    def test_real_child_failure_keeps_exit_logs_and_skips_rest(self):
        with tempfile.TemporaryDirectory(prefix="测试 fixtures ") as folder:
            root = Path(folder)
            (root / "scripts").mkdir()
            (root / "scripts/failed.py").write_text(
                'import sys\nprint("fixture output")\nsys.exit(7)\n', encoding="utf-8")
            steps = {"fail": (".", "python", "scripts/failed.py"), "never": (".", "python", "missing.py")}
            with patch.dict(haven.SUITES, {"probe": ("fixture", ("fail", "never"))}), \
                 patch.dict(haven.STEPS, steps), patch.object(haven, "pins", return_value={"haven": "0.1.1"}), \
                 patch.object(haven, "preflight", return_value=[]), redirect_stdout(io.StringIO()) as out, \
                 tempfile.TemporaryFile(mode="w+", encoding="utf-8") as log, redirect_stderr(log):
                code = haven.main(["test", "probe", "--json"], root=root)
                log.seek(0)
                self.assertIn("fixture output", log.read())
        self.assertEqual(code, 7)
        report = json.loads(out.getvalue())
        self.assertEqual((report["results"][0]["exitCode"], report["notRun"]), (7, ["never"]))

    def test_child_env_does_not_inherit_personal_haven_settings(self):
        with patch.dict(os.environ, {"HAVEN_MCP_ENDPOINT": "sample", "haven_test_key": "sample"}):
            env = haven.child_env()
        self.assertFalse(any(k.upper().startswith("HAVEN_") for k in env))
        self.assertEqual(env["CARGO_NET_OFFLINE"], "true")

    def test_windows_npm_uses_node_with_script_not_batch_or_shell(self):
        with tempfile.TemporaryDirectory(prefix="Node 栖阅 & tools ") as d:
            directory = Path(d)
            cli = directory / "node_modules/npm/bin/npm-cli.js"
            cli.parent.mkdir(parents=True)
            cli.touch()
            programs = {name: str(directory / name) for name in ("node.exe", "npm.cmd")}
            with patch.object(haven.shutil, "which", side_effect=programs.get):
                self.assertEqual(haven.npm_command(windows=True), [programs["node.exe"], str(cli)])
                cli.unlink()
                self.assertIsNone(haven.npm_command(windows=True))

    def test_missing_tool_blocks_without_invoking_suite(self):
        with patch.object(haven, "version_of", return_value=None), \
             patch.object(haven.subprocess, "run", side_effect=AssertionError), redirect_stdout(io.StringIO()) as out:
            code = haven.main(["test", "backend", "--json"])
        self.assertEqual(code, 3)
        self.assertEqual(json.loads(out.getvalue())["status"], "blocked")

    def test_rustup_run_does_not_install(self):
        with patch.object(haven.shutil, "which", return_value="rustup"):
            self.assertEqual(haven.command("cargo", {"rust": "1.94.1"}),
                             ["rustup", "run", "1.94.1", "cargo"])


class CliV2Tests(unittest.TestCase):
    def fixture(self, scripts, args, facts=None):
        """Private fixture only: no public CLI accepts arbitrary script names."""
        with tempfile.TemporaryDirectory(prefix="Haven 栖阅 & suite ") as tmp:
            root = Path(tmp)
            steps = {}
            for name, script in scripts.items():
                path = name + ".py"
                (root / path).write_text(script, encoding="utf-8")
                steps[name] = (".", "python", path)
            with patch.dict(haven.SUITES, {"fixture":("test",tuple(steps))}), patch.dict(haven.STEPS,steps), \
                 patch.object(haven,"pins",return_value={"haven":"0.1.1"}), patch.object(haven,"preflight",return_value=facts or []), \
                 redirect_stdout(io.StringIO()) as out, tempfile.TemporaryFile(mode="w+", encoding="utf-8") as logs, redirect_stderr(logs):
                rc=haven.main(["test","fixture","--json",*args],root=root)
                logs.seek(0)
                raw=out.getvalue()
                self.assertEqual(len(raw.splitlines()),1)
                return rc,json.loads(raw),logs.read()

    def test_low_plan_is_fixed_bounded_and_does_not_probe(self):
        with patch.object(haven,"version_of",side_effect=AssertionError), patch.object(haven,"base_commit",side_effect=AssertionError), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(haven.main(["test","regression","--profile","low","--jobs","2","--plan","--json"]),0)
        report=json.loads(out.getvalue())
        self.assertEqual((report["schemaVersion"],report["cliVersion"],report["status"]),(2,2,"planned"))
        self.assertEqual(report["resources"]["overrides"]["RUST_TEST_THREADS"],"2")
        self.assertEqual(report["resources"]["overrides"]["VITEST_MAX_WORKERS"],"2")
        self.assertTrue(all(s["status"]=="not-run" for s in report["results"]))
        self.assertEqual(len(report["steps"]),7)
        for value in ("0","5","-1","2; never"):
            p=invoke("test","rust-common","--jobs",value,"--json")
            self.assertEqual((p.returncode,json.loads(p.stdout)["error"]),(2,"invalid-arguments"))
            self.assertNotIn("never",p.stdout)

    def test_resource_knobs_and_no_personal_token_reach_real_child(self):
        expected={"CARGO_BUILD_JOBS":"1","RUST_TEST_THREADS":"1","VITEST_MAX_WORKERS":"1","CARGO_INCREMENTAL":"0",
                  "CARGO_PROFILE_TEST_DEBUG":"0","CARGO_NET_OFFLINE":"true", "npm_config_offline":"true"}
        code="import os; expected="+repr(expected)+"; assert all(os.environ[k]==v for k,v in expected.items()); assert 'CLI_FIXTURE_TOKEN' not in os.environ; print('verified fixed environment')"
        with patch.dict(os.environ,{"CLI_FIXTURE_TOKEN":"dummy-only","HAVEN_MCP_ENDPOINT":"dummy-only"}):
            rc,data,logs=self.fixture({"env":code},["--profile","low"])
        self.assertEqual(rc,0)
        self.assertEqual(data["summary"]["passed"],1)
        self.assertIn("verified fixed environment",logs)
        self.assertNotIn("dummy-only",str(data))

    def test_keep_going_reports_failed_blocked_passed_without_masking_first_exit(self):
        facts=[{"check":"dep:skip","ok":False,"required":True,"steps":["skip"],"detail":"fixture"}]
        scripts={"bad":"raise SystemExit(19)","skip":"raise AssertionError('must not run')","ok":"print('ran ok')"}
        rc,data,logs=self.fixture(scripts,["--keep-going"],facts)
        self.assertEqual((rc,data["status"]),(19,"failed"))
        self.assertEqual([r["status"] for r in data["results"]],["failed","blocked","passed"])
        self.assertEqual(data["results"][0]["rawExitCode"],19)
        self.assertIsNone(data["results"][1]["rawExitCode"])
        self.assertIn("ran ok",logs)
        rc,data,logs=self.fixture(scripts,[],facts)
        self.assertEqual((rc,data["status"]),(3,"blocked"))
        self.assertEqual(data["notRun"],["bad","ok"])
        self.assertNotIn("ran ok",logs)

    def test_real_failed_child_cause_and_remainder(self):
        rc,data,_=self.fixture({"first":"raise SystemExit(3)","next":"raise SystemExit(0)"},[])
        self.assertEqual((rc,data["status"],data["results"][0]["reason"]),(3,"failed","child-exit"))
        self.assertEqual(data["results"][1]["status"],"not-run")

    def test_preflight_keyboard_interrupt_produces_one_result_without_starting(self):
        for exc,code in ((KeyboardInterrupt(),130),(haven.Terminated(signal.SIGTERM),143)):
            with patch.object(haven,"preflight",side_effect=exc), patch.object(haven,"run_child",side_effect=AssertionError), redirect_stdout(io.StringIO()) as out:
                rc=haven.main(["test","smoke","--json"])
            self.assertEqual(rc,code)
            report=json.loads(out.getvalue())
            self.assertEqual((report["phase"],report["status"],report["summary"]["not-run"]),("preflight","interrupted",4))
            self.assertEqual(len(out.getvalue().splitlines()),1)

    @unittest.skipIf(os.name=="nt","POSIX signal semantics")
    def test_child_sigterm_stops_keep_going_and_records_signal(self):
        rc,data,_=self.fixture({"sig":"import os,signal;os.kill(os.getpid(),signal.SIGTERM)","later":"print('no')"},["--keep-going"])
        self.assertEqual((rc,data["status"],data["results"][0]["signal"],data["results"][0]["rawExitCode"]),(143,"interrupted",signal.SIGTERM,-signal.SIGTERM))
        self.assertEqual(data["notRun"],["later"])

    @unittest.skipIf(os.name=="nt","POSIX parent signal; no Windows console claim")
    def test_process_interrupted_during_preflight_has_json_and_shell_exit_130(self):
        # Deterministic rendezvous with the running preflight, not a timing guess.
        with tempfile.TemporaryDirectory() as tmp:
            marker=Path(tmp)/"ready"
            script=textwrap.dedent("""\
                import sys,signal
                from pathlib import Path
                sys.path.insert(0,sys.argv[1])
                import haven
                def wait(*args):
                    Path(sys.argv[2]).touch()
                    signal.pause()
                haven.preflight=wait
                raise SystemExit(haven.main(["test","smoke","--json"]))
            """)
            with subprocess.Popen([sys.executable,"-c",script,str(SCRIPT.parent),str(marker)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True) as proc:
                try:
                    deadline=time.monotonic()+8
                    while not marker.exists() and proc.poll() is None and time.monotonic()<deadline: time.sleep(.02)
                    self.assertTrue(marker.exists(),"preflight did not start")
                    proc.send_signal(signal.SIGINT)
                    stdout,_=proc.communicate(timeout=8)
                finally:
                    if proc.poll() is None: proc.kill();proc.wait()
            data=json.loads(stdout)
            self.assertEqual((proc.returncode,data["status"],data["phase"]),(130,"interrupted","preflight"))

    def test_explicit_help_remains_human_text_even_with_json(self):
        p = invoke("test", "--help", "--json")
        self.assertEqual(p.returncode, 0)
        self.assertIn("usage:", p.stdout)
        self.assertEqual(p.stderr, "")

    @unittest.skipUnless(os.name != "nt" and all(
        hasattr(os, name) for name in ("waitid", "P_PID", "WEXITED", "WNOWAIT", "WNOHANG")
    ), "requires owned POSIX group and non-reaping wait")
    def test_ctrl_c_reaps_group_after_leader_exits_before_term_resistant_grandchild(self):
        with tempfile.TemporaryDirectory() as tmp:
            marker = Path(tmp) / "grandchild-ready"
            # This benign child holds the inherited stderr handle until it exits.
            # Self-exit even on a broken runner instead of leaking a fixture.
            grandchild = (
                "import pathlib,signal,sys;"
                "signal.signal(signal.SIGTERM,signal.SIG_IGN);signal.alarm(12);"
                "pathlib.Path(sys.argv[1]).touch();signal.pause()"
            )
            helper = Path(tmp) / "probe.py"
            helper.write_text(
                "import subprocess,sys,signal\nsubprocess.Popen([sys.executable,'-c',"
                + repr(grandchild) + "," + repr(str(marker)) + "])\nsignal.pause()\n",
                encoding="utf-8",
            )
            caller = textwrap.dedent("""\
                import sys
                from pathlib import Path
                sys.path.insert(0,sys.argv[1])
                import haven
                root=Path(sys.argv[2])
                haven.SUITES["probe"]=("fixture",("probe",))
                haven.STEPS["probe"]=(".","python","probe.py")
                haven.pins=lambda _:{"haven":"0.1.1"}
                haven.preflight=lambda *_:[]
                raise SystemExit(haven.main(["test","probe","--json"],root=root))
            """)
            with subprocess.Popen(
                [sys.executable,"-c",caller,str(SCRIPT.parent),tmp],
                stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,
            ) as proc:
                try:
                    deadline=time.monotonic()+8
                    while not marker.exists() and proc.poll() is None and time.monotonic()<deadline:
                        time.sleep(.02)
                    self.assertTrue(marker.exists(),"grandchild did not enter signal wait")
                    proc.send_signal(signal.SIGINT)
                    # EOF on the inherited stderr proves the grandchild is gone.
                    stdout,_=proc.communicate(timeout=5)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait()
            report=json.loads(stdout)
            self.assertEqual((proc.returncode,report["status"],report["phase"]),(130,"interrupted","execution"))
            self.assertEqual(report["results"][0]["reason"],"parent-interrupt")

    def test_windows_alias_precedence_ctrl_c_and_safe_launcher_shape(self):
        self.assertTrue(haven.windows_store_alias(r"C:\Users\example\AppData\Local\Microsoft\WindowsApps\python.exe"))
        self.assertFalse(haven.windows_store_alias(r"C:\Python Tools\python.exe"))
        for code in (0xc000013a,-1073741510):
            self.assertEqual(haven.classify_return(code,windows=True),("interrupted",130,None))
        wrapper=(haven.ROOT/"tools/haven.ps1").read_text("utf-8")
        self.assertIn("$PSScriptRoot",wrapper);self.assertIn("@args",wrapper)
        self.assertNotIn("Invoke-Expression",wrapper)
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp)
            official,other=base/"Node & Tools",base/"Other Npm"
            for d in (official,other):
                f=d/"node_modules/npm/bin/npm-cli.js";f.parent.mkdir(parents=True);f.touch()
            registry={"node.exe":str(official/"node.exe"),"npm.cmd":str(other/"npm.cmd")}
            with patch.object(haven.shutil,"which",side_effect=registry.get):
                self.assertEqual(haven.npm_command(windows=True),[registry["node.exe"],str(official/"node_modules/npm/bin/npm-cli.js")])

    def test_windows_optional_msvc_diagnostic_does_not_inspect_user_files(self):
        with patch.object(haven,"version_of",return_value="1.94.1"), patch.object(haven.shutil,"which",return_value=None), patch.object(haven.os,"name","nt"):
            facts=haven.preflight(haven.ROOT,"backend",{"rust":"1.94.1"})
        hint=next(f for f in facts if f["check"]=="windows-msvc-path")
        self.assertFalse(hint["required"])
        self.assertFalse(hint["ok"])
        self.assertIn("PowerShell",hint["hint"])


class LibraryBackupTests(unittest.TestCase):
    def make_database(self, path, *, corrupt_checksum=False, invalid_fk=False, count=None):
        migrations = haven.migration_registry(haven.ROOT)
        migrations = migrations[:count] if count is not None else migrations
        conn = sqlite3.connect(path)
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("CREATE TABLE schema_migrations(version TEXT PRIMARY KEY, applied_at INTEGER NOT NULL, checksum TEXT)")
        for i, (version, checksum) in enumerate(migrations, 1):
            sql = (haven.ROOT / "后端/migrations" / f"{version}.sql").read_text("utf-8")
            conn.executescript(sql)
            recorded = "0" * 64 if corrupt_checksum and i == len(migrations) else checksum
            conn.execute("INSERT INTO schema_migrations VALUES(?,?,?)", (version, i, recorded))
        conn.execute("CREATE TABLE payload(id INTEGER PRIMARY KEY)")
        conn.execute("INSERT INTO payload VALUES (1)")
        if invalid_fk:
            conn.commit()
            conn.execute("PRAGMA foreign_keys=OFF")
            conn.executescript("CREATE TABLE parent_probe(id INTEGER PRIMARY KEY); CREATE TABLE child_probe(parent_id INTEGER REFERENCES parent_probe(id));")
            conn.execute("INSERT INTO child_probe VALUES (99)")
        conn.commit()
        conn.close()

    def call(self, *args):
        with redirect_stdout(io.StringIO()) as output:
            code = haven.main(["library", *args], root=haven.ROOT)
        return code, json.loads(output.getvalue())

    def test_download_failure_migration_survives_backup_and_restore(self):
        with tempfile.TemporaryDirectory() as tmp:
            db, backup, restored = [Path(tmp) / name for name in ("数据.db", "副本.db", "还原.db")]
            self.make_database(db)
            code, saved = self.call("backup", "--database", str(db), "--output", str(backup), "--json")
            self.assertEqual((code, saved["migrationVersion"]), (0, "058_download_failure_reason"))
            code, result = self.call("restore", "--snapshot", str(backup), "--database", str(restored),
                                     "--sha256", saved["sha256"], "--json")
            self.assertEqual((code, result["migrationCount"]), (0, 59))
            with closing(sqlite3.connect(restored)) as connection, connection:
                self.assertIn("failure_code", [column[1] for column in connection.execute("PRAGMA table_info(download_tasks)")])
            connection.close()

    def test_online_backup_verify_and_restore_single_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, snapshot, restored = [Path(tmp) / name for name in ("live.sqlite3", "snapshot.sqlite3", "restored.sqlite3")]
            self.make_database(source, count=58)  # Last schema without persistent download reasons.
            conn = sqlite3.connect(source)
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("INSERT INTO payload VALUES (2)")
            conn.commit()
            code, backup = self.call("backup", "--database", str(source), "--output", str(snapshot), "--json")
            conn.close()
            self.assertEqual((code, backup["status"], backup["migrationVersion"]), (0, "passed", "057_local_series_directories"))
            self.assertFalse(any(p.exists() for p in haven._sidecars(snapshot)))
            code, verified = self.call("verify", "--snapshot", str(snapshot), "--sha256", backup["sha256"], "--json")
            self.assertEqual((code, verified["sha256"]), (0, backup["sha256"]))
            code, result = self.call("restore", "--snapshot", str(snapshot), "--database", str(restored), "--sha256", backup["sha256"], "--json")
            self.assertEqual((code, result["status"], result["migrationCount"]), (0, "passed", 58))
            self.assertEqual(result["sha256"], backup["sha256"])
            conn = sqlite3.connect(restored)
            self.assertEqual(conn.execute("SELECT COUNT(*) FROM payload").fetchone()[0], 2)
            conn.close()
            self.assertEqual(self.call("restore", "--snapshot", str(snapshot), "--database", str(restored), "--sha256", backup["sha256"], "--json")[0], 1)

    def test_canonical_legacy_prefix_through_052_with_duplicate_045(self):
        with tempfile.TemporaryDirectory() as tmp:
            snapshot = Path(tmp) / "v052.sqlite3"
            self.make_database(snapshot, count=53)
            code, result = self.call("verify", "--snapshot", str(snapshot), "--json")
            self.assertEqual((code, result["migrationVersion"], result["migrationCount"]),
                             (0, "052_cloud_drive_storage", 53))

    def test_real_migration_schema_is_required_by_matching_version(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing_table = Path(tmp) / "missing-table.sqlite3"
            self.make_database(missing_table)
            conn = sqlite3.connect(missing_table)
            conn.execute("DROP TABLE works")
            conn.commit()
            conn.close()
            code, result = self.call("verify", "--snapshot", str(missing_table), "--json")
            self.assertEqual(code, 1)
            self.assertIn("works", result["error"])

            missing_column = Path(tmp) / "missing-column.sqlite3"
            self.make_database(missing_column, count=53)
            conn = sqlite3.connect(missing_column)
            conn.execute("ALTER TABLE settings DROP COLUMN data_json")
            conn.commit()
            conn.close()
            code, result = self.call("verify", "--snapshot", str(missing_column), "--json")
            self.assertEqual(code, 1)
            self.assertIn("settings.data_json", result["error"])

    def test_rebuilds_migration_schema_and_rejects_missing_table_or_index(self):
        with tempfile.TemporaryDirectory() as tmp:
            missing_table = Path(tmp) / "missing-trending-cache.sqlite3"
            self.make_database(missing_table)
            conn = sqlite3.connect(missing_table)
            conn.execute("DROP TABLE trending_board_cache")
            conn.commit()
            conn.close()
            code, result = self.call("verify", "--snapshot", str(missing_table), "--json")
            self.assertEqual(code, 1)
            self.assertIn("trending_board_cache", result["error"])
            digest = haven._sha256_file(missing_table)
            restored = Path(tmp) / "must-not-restore.sqlite3"
            code, result = self.call("restore", "--snapshot", str(missing_table), "--database", str(restored),
                                     "--sha256", digest, "--json")
            self.assertEqual(code, 1)
            self.assertFalse(restored.exists())

            missing_index = Path(tmp) / "missing-index.sqlite3"
            self.make_database(missing_index)
            conn = sqlite3.connect(missing_index)
            conn.execute("DROP INDEX idx_trending_board_cache_expires")
            conn.commit()
            conn.close()
            code, result = self.call("verify", "--snapshot", str(missing_index), "--json")
            self.assertEqual(code, 1)
            self.assertIn("idx_trending_board_cache_expires", result["error"])

    def test_rejects_a_database_claiming_058_without_the_failure_column(self):
        with tempfile.TemporaryDirectory() as tmp:
            snapshot = Path(tmp) / "missing-reason.db"
            self.make_database(snapshot)
            with closing(sqlite3.connect(snapshot)) as db, db:
                db.execute("ALTER TABLE download_tasks DROP COLUMN failure_code")
            db.close()
            code, result = self.call("verify", "--snapshot", str(snapshot), "--json")
            self.assertEqual(code, 1)
            self.assertIn("download_tasks.failure_code", result["error"])
            target = Path(tmp) / "new" / "haven.db"
            code, _ = self.call("restore", "--snapshot", str(snapshot), "--database", str(target),
                                "--sha256", haven._sha256_file(snapshot), "--json")
            self.assertEqual(code, 1)
            self.assertFalse(target.exists())

    def test_allows_non_conflicting_schema_extensions(self):
        with tempfile.TemporaryDirectory() as tmp:
            snapshot = Path(tmp) / "extended.sqlite3"
            self.make_database(snapshot)
            conn = sqlite3.connect(snapshot)
            conn.execute("ALTER TABLE works ADD COLUMN local_extension TEXT")
            conn.execute("CREATE TABLE local_extension_table(id INTEGER PRIMARY KEY, note TEXT)")
            conn.execute('CREATE INDEX "local""title" ON works(local_extension)')
            conn.commit()
            conn.close()
            code, result = self.call("verify", "--snapshot", str(snapshot), "--json")
            self.assertEqual((code, result["status"]), (0, "passed"), result)
            with closing(sqlite3.connect(snapshot)) as conn, conn:
                self.assertEqual(conn.execute(
                    "SELECT name FROM sqlite_schema WHERE type='index' AND name=?", ('local"title',)
                ).fetchone()[0], 'local"title')

    def test_rejects_incompatible_migration_history_table_shapes(self):
        with tempfile.TemporaryDirectory() as tmp:
            for shape in ("missing-column", "view"):
                snapshot = Path(tmp) / f"{shape}.sqlite3"
                self.make_database(snapshot)
                with closing(sqlite3.connect(snapshot)) as conn, conn:
                    if shape == "missing-column":
                        conn.execute("ALTER TABLE schema_migrations DROP COLUMN applied_at")
                    else:
                        conn.execute("CREATE TABLE migration_history_copy AS SELECT * FROM schema_migrations")
                        conn.execute("DROP TABLE schema_migrations")
                        conn.execute("CREATE VIEW schema_migrations AS SELECT * FROM migration_history_copy")
                code, result = self.call("verify", "--snapshot", str(snapshot), "--json")
                self.assertEqual(code, 1)
                self.assertIn("schema_migrations", result["error"])

    def test_rejects_untrusted_trigger_on_migration_owned_table(self):
        with tempfile.TemporaryDirectory() as tmp:
            for index, name in enumerate(("works", "WORKS", "Works")):
                snapshot = Path(tmp) / f"trigger-{index}.sqlite3"
                self.make_database(snapshot)
                with closing(sqlite3.connect(snapshot)) as conn, conn:
                    conn.execute(f"CREATE TRIGGER extension_trigger AFTER INSERT ON {name} BEGIN "
                                 "UPDATE works SET canonical_title='changed' WHERE id=NEW.id; END")
                code, result = self.call("verify", "--snapshot", str(snapshot), "--json")
                self.assertEqual(code, 1)
                self.assertIn("extension_trigger", result["error"])
                destination = Path(tmp) / f"restored-{index}.sqlite3"
                code, result = self.call("restore", "--snapshot", str(snapshot), "--database", str(destination),
                                         "--sha256", haven._sha256_file(snapshot), "--json")
                self.assertEqual(code, 1)
                self.assertIn("extension_trigger", result["error"])
                self.assertFalse(destination.exists())

    def test_verify_and_restore_reject_non_regular_files_without_creating_destination(self):
        with tempfile.TemporaryDirectory() as tmp:
            inputs = [Path(tmp) / "snapshot-directory"]
            inputs[0].mkdir()
            if hasattr(os, "mkfifo") and os.name != "nt":
                fifo = Path(tmp) / "snapshot.fifo"
                os.mkfifo(fifo)
                inputs.append(fifo)
            for source in inputs:
                code, result = self.call("verify", "--snapshot", str(source), "--json")
                self.assertEqual(code, 1)
                self.assertIn("regular", result["error"])
                destination = Path(tmp) / "nested" / "restored.sqlite3"
                code, result = self.call("restore", "--snapshot", str(source), "--database", str(destination),
                                         "--sha256", "0" * 64, "--json")
                self.assertEqual(code, 1)
                self.assertIn("regular", result["error"])
                self.assertFalse(destination.exists())

    def test_backup_releases_source_if_staged_database_cannot_open(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, output = Path(tmp) / "live.sqlite3", Path(tmp) / "copy.sqlite3"
            self.make_database(source)
            opened = haven._readonly_connection(source)
            try:
                with patch.object(haven, "_readonly_connection", return_value=opened), \
                        patch.object(haven.sqlite3, "connect", side_effect=sqlite3.OperationalError("no space")):
                    code, result = self.call("backup", "--database", str(source), "--output", str(output), "--json")
                self.assertEqual(code, 1)
                self.assertIn("no space", result["error"])
                self.assertFalse(output.exists())
                with self.assertRaises(sqlite3.ProgrammingError):
                    opened.execute("SELECT 1")
            finally:
                opened.close()

    def test_rejects_hash_migration_foreign_key_and_sidecar_failures(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.sqlite3"
            self.make_database(source, corrupt_checksum=True)
            code, result = self.call("backup", "--database", str(source), "--output", str(Path(tmp) / "bad.sqlite3"), "--json")
            self.assertEqual(code, 1)
            self.assertIn("migration", result["error"])
            source.unlink()
            self.make_database(source, invalid_fk=True)
            code, result = self.call("verify", "--snapshot", str(source), "--json")
            self.assertEqual(code, 1)
            self.assertIn("foreign_key_check", result["error"])
            Path(str(source) + "-wal").touch()
            code, result = self.call("verify", "--snapshot", str(source), "--json")
            self.assertEqual(code, 1)
            self.assertIn("sidecar", result["error"])

    def test_existing_destination_and_sha_mismatch_are_never_overwritten(self):
        with tempfile.TemporaryDirectory() as tmp:
            snapshot = Path(tmp) / "snapshot.sqlite3"
            destination = Path(tmp) / "destination.sqlite3"
            self.make_database(snapshot)
            destination.write_bytes(b"keep")
            code, _ = self.call("restore", "--snapshot", str(snapshot), "--database", str(destination), "--sha256", "0" * 64, "--json")
            self.assertEqual(code, 1)
            self.assertEqual(destination.read_bytes(), b"keep")
            code, _ = self.call("restore", "--snapshot", str(snapshot), "--database", str(Path(tmp) / "no.sqlite3"), "--sha256", "0" * 64, "--json")
            self.assertEqual(code, 1)
            self.assertFalse((Path(tmp) / "no.sqlite3").exists())

    def test_atomic_publication_preserves_concurrently_created_file_and_sidecar(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.sqlite3"
            destination = Path(tmp) / "claimed.sqlite3"
            sidecar = Path(str(destination) + "-wal")
            self.make_database(source)
            original_link = os.link

            def concurrent_claim(staged, target):
                destination.write_bytes(b"concurrent owner")
                sidecar.write_bytes(b"unrelated sidecar")
                return original_link(staged, target)

            with patch.object(haven.os, "link", side_effect=concurrent_claim):
                code, _ = self.call("backup", "--database", str(source), "--output", str(destination), "--json")
            self.assertEqual(code, 1)
            self.assertEqual(destination.read_bytes(), b"concurrent owner")
            self.assertEqual(sidecar.read_bytes(), b"unrelated sidecar")

            sidecar_only_target = Path(tmp) / "sidecar-race.sqlite3"
            sidecar_only = Path(str(sidecar_only_target) + "-shm")

            def concurrent_sidecar(staged, target):
                sidecar_only.write_bytes(b"unrelated sidecar")
                return original_link(staged, target)

            with patch.object(haven.os, "link", side_effect=concurrent_sidecar):
                code, _ = self.call("backup", "--database", str(source), "--output", str(sidecar_only_target), "--json")
            self.assertEqual(code, 1)
            self.assertFalse(sidecar_only_target.exists())
            self.assertEqual(sidecar_only.read_bytes(), b"unrelated sidecar")

    def test_restore_publishes_verified_bytes_if_source_path_is_replaced(self):
        with tempfile.TemporaryDirectory() as tmp:
            snapshot = Path(tmp) / "snapshot.sqlite3"
            destination = Path(tmp) / "restored.sqlite3"
            self.make_database(snapshot)
            expected_bytes = snapshot.read_bytes()
            expected_sha256 = haven._sha256_file(snapshot)
            original_link = os.link

            def replace_source_then_link(staged, target):
                snapshot.write_bytes(b"replacement after verification")
                return original_link(staged, target)

            with patch.object(haven.os, "link", side_effect=replace_source_then_link):
                code, result = self.call("restore", "--snapshot", str(snapshot), "--database", str(destination), "--sha256", expected_sha256, "--json")
            self.assertEqual(code, 0)
            self.assertEqual(destination.read_bytes(), expected_bytes)
            self.assertEqual(result["sha256"], expected_sha256)

    def test_snapshot_flush_uses_a_writable_handle_without_truncating_the_file(self):
        # Windows _commit / FlushFileBuffers cannot sync a read-only handle.
        # A zero-byte write also detects this on platforms where fsync(readonly) works.
        with tempfile.TemporaryDirectory() as tmp:
            staged = Path(tmp) / "快照 #1.db"
            staged.write_bytes(b"verified payload")
            real_sync = os.fsync

            def require_write_access(fd):
                self.assertEqual(os.write(fd, b""), 0)
                real_sync(fd)

            with patch.object(haven.os, "fsync", side_effect=require_write_access) as sync:
                haven._sync_file(staged)
                sync.assert_called_once()
            self.assertEqual(staged.read_bytes(), b"verified payload")

    def test_online_backup_busy_window_is_bounded(self):
        class BusySource:
            def backup(self, _target, *, pages, progress, sleep):
                self.assertions = (pages, sleep)
                progress(sqlite3.SQLITE_BUSY, 1, 1)
                progress(sqlite3.SQLITE_BUSY, 1, 1)

        source = BusySource()
        with patch.object(haven.time, "monotonic", side_effect=(0.0, 0.1, 30.2)):
            with self.assertRaisesRegex(TimeoutError, "busy for 30 seconds"):
                haven._online_backup(source, object())

    def test_hardlink_unsupported_filesystem_is_refused_in_chinese(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "source.sqlite3"
            destination = Path(tmp) / "exfat-backup.sqlite3"
            self.make_database(source, count=53)
            with patch.object(haven.os, "link", side_effect=OSError(errno.EOPNOTSUPP, "operation not supported")):
                code, result = self.call("backup", "--database", str(source), "--output", str(destination), "--json")
            self.assertEqual(code, 1)
            self.assertIn("文件系统不支持原子硬链接发布", result["error"])
            self.assertFalse(destination.exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)

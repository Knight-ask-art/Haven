"""Exercise the Windows-compatible public CLI and its controlled dispatch."""
from contextlib import redirect_stdout, redirect_stderr
import io
import json
import os
from pathlib import Path
import shutil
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


if __name__ == "__main__":
    unittest.main(verbosity=2)

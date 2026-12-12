"""Exercise official and candidate installers on a *fresh* disposable Windows VM.

No production profiles are opened. Only the harness's own PDF, control names,
hashes and aggregate counts are retained. No credentials or database artifacts.
"""
from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
from pathlib import Path
import platform
import sqlite3
import subprocess
import sys
import time
import traceback

LEGACY_SHA = "f6e8d2546653188deac1d7ba18ede3a9722a7509"
LEGACY_INSTALLER = "cd32856d2b0aa4a0d60ce64a5b38ec53dae84524cc6427a64463796a2b6dfbde"
PROFILE = "com.haven.reader"
SCENARIOS = ("legacy", "upgrade", "msi", "reinstall", "retention", "failure")


def require(condition, reason):
    if not condition:
        raise AssertionError(reason)


def digest(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def wait(get, reason, timeout=25):
    limit = time.monotonic() + timeout
    while time.monotonic() < limit:
        result = get()
        if result:
            return result
        time.sleep(0.25)
    raise TimeoutError(reason)


def rowset(path, query):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=5)
    try:
        return db.execute(query).fetchall()
    finally:
        db.close()


def count(path, table):
    return rowset(path, f"SELECT count(*) FROM {table}")[0][0]


def state(path):
    require(rowset(path, "PRAGMA integrity_check") == [("ok",)], "integrity_check failed")
    require(not rowset(path, "PRAGMA foreign_key_check"), "foreign_key_check failed")
    migrations = rowset(path, "SELECT version FROM schema_migrations ORDER BY rowid")
    return {"migrations": len(migrations), "latest": migrations[-1][0],
            "counts": {table: count(path, table) for table in
                       ("works", "editions", "media_items", "resources", "storage_locations",
                        "favorites", "markers", "progress", "history_entries", "settings")}}


def identity(path):
    # Compare actual values, not counts alone. Neither titles nor paths leave the runner.
    queries = ["SELECT id, canonical_title FROM works", "SELECT id, work_id FROM editions",
               "SELECT id, edition_id FROM media_items", "SELECT id, media_item_id, locator_json FROM resources",
               "SELECT id, root_ref FROM storage_locations", "SELECT work_id, created_at FROM favorites",
               "SELECT id, media_item_id, marker_type, locator_json, note FROM markers",
               "SELECT id, media_item_id, locator_json, revision FROM progress",
               "SELECT id, media_item_id, last_active_at FROM history_entries",
               "SELECT section, revision, data_json FROM settings"]
    return hashlib.sha256(json.dumps([rowset(path, q + " ORDER BY 1") for q in queries]).encode()).hexdigest()


def seed_records(path):
    """Add known synthetic personal data to a real v0.1.0-imported media item, while closed."""
    db = sqlite3.connect(path)
    try:
        db.execute("PRAGMA foreign_keys=ON")
        wid, eid, mid = db.execute("""SELECT e.work_id, m.edition_id, m.id FROM media_items m
            JOIN editions e ON m.edition_id=e.id JOIN resources r ON r.media_item_id=m.id
            WHERE r.mime_type='application/pdf'""").fetchone()
        record = (wid, eid, mid)
        locator = json.dumps({"version": 1, "kind": "pdf", "data": {
            "page_index": 1, "x": None, "y": None, "zoom": 1.0, "text_anchor": None}})
        timestamp = int(time.time() * 1000)
        db.execute("INSERT INTO favorites(work_id, created_at) VALUES (?,?)", (wid, timestamp))
        db.execute("""INSERT INTO markers (id,work_id,edition_id,media_item_id,locator_json,
            marker_type,note,created_at,updated_at) VALUES ('0196f0d2-0000-7000-8000-000000000101',
            ?,?,?,?,'bookmark','合成记录',?,?)""", (*record, locator, timestamp, timestamp))
        db.execute("""INSERT INTO progress (id,work_id,edition_id,media_item_id,locator_json,
            locator_version,completion,percentage,last_active_at,updated_at,revision)
            VALUES ('0196f0d2-0000-7000-8000-000000000102',?,?,?,?,1,'in_progress',0.5,?,?,'upgrade-fixture')""",
                   (*record, locator, timestamp, timestamp))
        db.execute("""INSERT INTO history_entries (id,work_id,edition_id,media_item_id,locator_json,
            started_at,last_active_at) VALUES ('0196f0d2-0000-7000-8000-000000000103',?,?,?,?,?,?)""",
                   (*record, locator, timestamp, timestamp))
        db.commit()
    finally:
        db.close()


class Lifecycle:
    def __init__(self, args):
        from pywinauto import Desktop
        self.desktop = Desktop(backend="uia")
        self.args = args
        self.steps = []
        self.process = self.window = None
        self.db = Path(os.environ["APPDATA"]) / PROFILE / "haven.db"
        self.temp = Path(os.environ["RUNNER_TEMP"])
        self.root = self.temp / "普通安装 共享目录" / "栖阅 Haven"
        self.app = self.root / "haven-tauri.exe"
        self.fixture = self.temp / "合成资料库 汉字 & #1" / "Haven Upgrade 测试.pdf"
        self.env = {k: v for k, v in os.environ.items()
                    if not any(x in k.upper() for x in ("SECRET", "TOKEN", "PASSWORD", "API_KEY"))}
        self.data = {"mode": args.mode, "platform": platform.platform(), "pythonArch": platform.machine(),
                     "source": args.source, "steps": self.steps, "result": "fail",
                     "isAdmin": bool(ctypes.windll.shell32.IsUserAnAdmin())}

    def save(self):
        (self.args.out / "lifecycle.json").write_text(json.dumps(self.data, ensure_ascii=False, indent=2), "utf-8")

    def step(self, name, task):
        item = {"name": name, "result": "fail"}
        self.steps.append(item)
        self.save()
        start = time.monotonic()
        try:
            value = task()
            if value is not None:
                item["evidence"] = value
            item["result"] = "pass"
        finally:
            item["seconds"] = round(time.monotonic() - start, 3)
            self.save()

    def install(self, installer, source):
        require(installer.is_file(), "missing installer")
        if source == LEGACY_SHA:
            require(digest(installer) == LEGACY_INSTALLER, "v0.1.0 installer hash mismatch")
        # The NSIS /D= argument must be last and must not be quoted.
        cmd = f'"{installer}" /S /D={self.root}'
        subprocess.run(cmd, executable=str(installer), check=True, timeout=180, env=self.env)
        wait(self.app.is_file, "application not installed in the requested Unicode directory")
        return self.provenance(installer, source)

    def provenance(self, installer, source):
        output = subprocess.check_output([self.app, "--verify-bundle"], timeout=30, env=self.env)
        info = json.loads(output.decode("utf-8-sig"))
        require(info["commit"] == source and not info["dirty"], "installed source differs from the requested SHA")
        require(info["version"] == ("0.1.0" if source == LEGACY_SHA else "0.1.1"), "installed version mismatch")
        for part in ("runtime/node.exe", "dist/index.js", "package.json"):
            require((self.root / "haven-mcp" / part).is_file(), "shipped MCP runtime missing " + part)
        return {"installerSha256": digest(installer), "applicationSha256": digest(self.app),
                "version": info["version"], "commit": info["commit"]}

    def launch(self, label):
        self.process = subprocess.Popen([self.app], env=self.env)
        self.window = self.desktop.window(process=self.process.pid, title="栖阅 Haven")
        self.window.wait("visible", timeout=45)
        self.control("app", "Document")
        wait(lambda: len(self.window.descendants(control_type="Hyperlink")) > 0
             or any(e.window_text() == "打开第一份内容" for e in self.window.descendants()),
             "no interactive application content")
        self.screenshot(label)
        return state(self.db)

    def screenshot(self, label):
        self.window.capture_as_image().save(self.args.out / (label + ".png"))

    def control(self, name, kind, prefix=False):
        def match():
            return next((e for e in self.window.descendants(control_type=kind)
                         if (e.window_text().startswith(name) if prefix else e.window_text() == name)
                         and e.is_enabled()), None)
        return wait(match, f"Missing {kind} {name}")

    def activate(self, name, kind="Button", prefix=False):
        from pywinauto.uia_defines import NoPatternInterfaceError
        target = self.control(name, kind, prefix)
        target.set_focus()
        try:
            target.invoke()
        except NoPatternInterfaceError:
            require(ctypes.windll.user32.GetForegroundWindow() == self.window.handle,
                    "actual keyboard foreground unavailable")
            wait(target.has_keyboard_focus, "keyboard focus not on target")
            target.type_keys("{ENTER}" if kind == "Hyperlink" else "{SPACE}", set_foreground=False)

    def close(self):
        self.window.close()
        require(self.process.wait(timeout=35) == 0, "native exit was not clean")
        self.window = self.process = None

    def scan_legacy(self):
        from reportlab.pdfgen import canvas
        self.fixture.parent.mkdir(parents=True, exist_ok=False)
        pdf = canvas.Canvas(str(self.fixture), pagesize=(360, 520), invariant=True)
        for number in range(1, 4):
            pdf.drawString(40, 420, f"Haven Upgrade Page {number}")
            pdf.showPage()
        pdf.save()
        self.activate("媒体库", "Hyperlink")
        self.activate("更多")
        self.activate("设置", "Hyperlink")
        self.activate("存储", prefix=True)
        self.activate("添加本地目录")
        picker = self.desktop.window(class_name="#32770", visible_only=True)
        picker.wait("visible", timeout=20)
        field = picker.child_window(auto_id="1148", control_type="Edit")
        from pywinauto import Desktop
        native = picker.wrapper_object()
        user32 = ctypes.windll.user32
        user32.GetForegroundWindow.restype = ctypes.c_void_p
        user32.SetForegroundWindow.argtypes = [ctypes.c_void_p]
        try:
            Desktop(backend="win32").window(handle=native.handle).set_focus()
        except Exception:
            pass
        if user32.GetForegroundWindow() != native.handle:
            user32.keybd_event(0x12, 0, 0, 0)
            user32.keybd_event(0x12, 0, 2, 0)
            user32.SetForegroundWindow(native.handle)
        require(user32.GetForegroundWindow() == native.handle, "folder dialog has no foreground access")
        if field.exists(timeout=2) and field.is_visible() and field.is_enabled():
            field.set_edit_text(str(self.fixture.parent))
            wait(lambda: field.get_value() == str(self.fixture.parent), "folder field rejected the complete path")
        else:
            native.type_keys("%d", set_foreground=False)
            edit = wait(lambda: next((e for e in native.descendants(control_type="Edit")
                                      if e.has_keyboard_focus() and e.is_enabled()), None),
                        "no folder address field", 10)
            edit.set_edit_text(str(self.fixture.parent))
            require(edit.get_value() == str(self.fixture.parent), "folder address rejected the complete path")
            edit.type_keys("{ENTER}", set_foreground=False)
        picker.child_window(auto_id="1", control_type="Button").wait("enabled visible", timeout=15).invoke()
        wait(lambda: count(self.db, "storage_locations") == 1, "v0.1.0 did not record the location")
        if not count(self.db, "resources"):
            self.activate("扫描")
        wait(lambda: count(self.db, "resources") == 1, "v0.1.0 scan did not import the PDF", 45)
        self.screenshot("legacy-scan")
        self.activate("媒体库", "Hyperlink")
        wait(lambda: any("Haven Upgrade" in e.window_text() for e in self.window.descendants()),
             "imported PDF absent from v0.1.0 library")
        self.screenshot("legacy-library")
        return state(self.db)

    def uninstall(self):
        files = list(self.root.glob("*ninstall*.exe"))
        require(len(files) == 1, "missing or ambiguous NSIS uninstaller")
        subprocess.run([files[0], "/S"], check=True, timeout=150, env=self.env)
        wait(lambda: not self.app.exists(), "uninstall left the application installed", 45)
        require(self.fixture.is_file(), "uninstaller deleted source content")
        return state(self.db)

    def legacy(self):
        self.step("official-v010-install", lambda: self.install(self.args.legacy, LEGACY_SHA))
        self.step("official-v010-start", lambda: self.launch("legacy-startup"))
        require(state(self.db)["latest"] == "052_cloud_drive_storage", "unexpected v0.1.0 schema")
        self.step("official-v010-native-folder-import", self.scan_legacy)
        self.step("official-v010-close", self.close)
        self.step("closed-synthetic-personal-records", lambda: seed_records(self.db))
        self.data["oldLibrary"] = state(self.db)
        self.data["oldRecordDigest"] = identity(self.db)
        self.data["sourceFileDigest"] = digest(self.fixture)

    def run(self):
        for name in ("APPDATA", "LOCALAPPDATA"):
            require(not (Path(os.environ[name]) / PROFILE).exists(), "refusing a pre-existing Haven profile")
        require(not self.root.exists(), "refusing an existing install directory")
        if self.args.mode == "legacy":
            self.legacy()
            self.step("official-v010-uninstall", self.uninstall)
            require(identity(self.db) == self.data["oldRecordDigest"], "legacy uninstaller changed the records")
        else:
            raise ValueError("unsupported scenario")
        self.data["result"] = "pass"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=SCENARIOS, required=True)
    parser.add_argument("--source", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--legacy", type=Path)
    parser.add_argument("--installer", type=Path)
    parser.add_argument("--checkout", type=Path)
    args = parser.parse_args()
    require(sys.platform == "win32" and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted",
            "Run only on an isolated GitHub-hosted Windows runner")
    args.out.mkdir(parents=True, exist_ok=True)
    session = Lifecycle(args)
    try:
        session.run()
    except Exception:
        session.data["error"] = traceback.format_exc()[-3500:]
        if session.window is not None:
            try:
                session.data["dialogs"] = [[e.element_info.control_type, e.element_info.automation_id,
                    e.is_enabled(), e.window_text()[:75]] for window in session.desktop.windows(
                    class_name="#32770", visible_only=True) for e in window.descendants()[:90]]
                session.data["controls"] = [[e.element_info.control_type, e.window_text()[:110]]
                                            for e in session.window.descendants()[:180] if e.window_text()]
                session.screenshot("failure")
            except Exception:
                pass
        raise
    finally:
        if session.process is not None and session.process.poll() is None:
            session.process.terminate()
            session.process.wait(timeout=20)
        session.save()


if __name__ == "__main__":
    main()

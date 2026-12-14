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
import re
import runpy
import sqlite3
from statistics import median
import subprocess
import sys
import time
import traceback

LEGACY_SHA = "f6e8d2546653188deac1d7ba18ede3a9722a7509"
LEGACY_INSTALLER = "cd32856d2b0aa4a0d60ce64a5b38ec53dae84524cc6427a64463796a2b6dfbde"
PROFILE = "com.haven.reader"
SCENARIOS = ("legacy", "upgrade", "msi", "reinstall", "failure", "crash", "soak", "soak-active",
             "standard", "native", "history-ui", "search-ui", "pdf-ui", "storage-ui", "player-ui", "comic-ui")

ACTIVE_SOAK_SECONDS = 2 * 60 * 60
ACTIVE_SOAK_INTERVAL_SECONDS = 30
ACTIVE_SOAK_WARMUP_SECONDS = 10 * 60
ACTIVE_SOAK_SNAPSHOT_INTERVAL = 60
ACTIVE_SOAK_MEMORY_ABSOLUTE_GROWTH = 128 * 1024 * 1024
ACTIVE_SOAK_HANDLE_ABSOLUTE_GROWTH = 256


def pdf_content_version(resource_id, content):
    # Independent implementation of the v1 identity. Never take the expected
    # fingerprint from the progress row or from a renderer-provided header.
    sha = hashlib.sha256(b"haven:pdf-viewport:v1\0")
    sha.update(resource_id.encode("ascii"))
    sha.update(len(content).to_bytes(8, "little"))
    for start in range(0, len(content), 65536):
        sha.update(hashlib.sha256(content[start:start + 65536]).digest())
    return "pdfv1-" + sha.hexdigest()


def active_pdf_locator(page, content_version=None):
    # The synthetic v0.1.0 row has no text anchor. After a real page turn,
    # PDF.js must read the literal text we printed on that particular page.
    locator = {"version": 1, "kind": "pdf", "data": {
        "page_index": page - 1, "zoom": 1.0, "x": None, "y": None,
        "text_anchor": {"exact": f"Haven Upgrade Page {page}", "prefix": None, "suffix": None}}}
    if content_version:
        locator["data"].update(x=0.0, y=0.0, content_version=content_version)
    return locator


def sample_cpu_rate(current, prior, now, prior_time):
    if prior is None or prior_time is None:
        return None
    require(now > prior_time, "CPU samples must be strictly ordered")
    # A disappearing helper must not subtract CPU already spent by the
    # remaining processes. This is a sampled lower bound, not a system trace.
    consumed = sum(max(0, value - prior.get(key, 0)) for key, value in current.items())
    return round(consumed / (now - prior_time), 5)


def active_soak_trend(samples):
    """Compare stable-period endpoint windows; warmup is intentionally excluded."""
    stable = [sample for sample in samples if sample["seconds"] >= ACTIVE_SOAK_WARMUP_SECONDS]
    require(len(stable) >= 200, "active soak lacks at least 100 minutes of post-warmup samples")
    window = min(20, len(stable) // 4)
    early, late = stable[:window], stable[-window:]
    early_memory = median(x["treePrivateBytes"] for x in early)
    late_memory = median(x["treePrivateBytes"] for x in late)
    early_handles = median(x["treeHandles"] for x in early)
    late_handles = median(x["treeHandles"] for x in late)
    memory_limit = max(ACTIVE_SOAK_MEMORY_ABSOLUTE_GROWTH, int(early_memory * 0.35))
    handle_limit = max(ACTIVE_SOAK_HANDLE_ABSOLUTE_GROWTH, int(early_handles * 0.50))
    cpu_tail = [x["treeCpuCores"] for x in stable[-10:]]
    failures = []
    if late_memory - early_memory > memory_limit:
        failures.append("private memory grew beyond the post-warmup allowance")
    if late_handles - early_handles > handle_limit:
        failures.append("process-tree handles grew beyond the post-warmup allowance")
    if len(cpu_tail) == 10 and sum(value >= 0.85 for value in cpu_tail) >= 8:
        failures.append("process-tree CPU stayed above 0.85 cores in at least eight of ten samples")
    return {"stableSamples": len(stable), "comparisonWindowSamples": window,
            "earlyMedianPrivateBytes": early_memory, "lateMedianPrivateBytes": late_memory,
            "privateGrowthLimitBytes": memory_limit, "earlyMedianHandles": early_handles,
            "lateMedianHandles": late_handles, "handleGrowthLimit": handle_limit,
            "lastFiveMinutesCpuCores": cpu_tail, "failures": failures}


def require(condition, reason):
    if not condition:
        raise AssertionError(reason)


def digest(file):
    with file.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


# The standard-user runner executes Python with -I. Load this one trusted
# sibling explicitly without adding any search path to the isolated process.
_picker = runpy.run_path(str(Path(__file__).with_name("native_picker.py")))
poll_ui_condition = _picker["poll_ui_condition"]
activate_window = _picker["activate_window"]


def wait(get, reason, timeout=25):
    limit = time.monotonic() + timeout
    while time.monotonic() < limit:
        result = poll_ui_condition(get)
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
            "settingsSections": [name for (name,) in rowset(path, "SELECT section FROM settings ORDER BY section")],
            "counts": {table: count(path, table) for table in
                       ("works", "editions", "media_items", "resources", "storage_locations",
                        "favorites", "markers", "progress", "history_entries", "settings")}}


def identity_parts(path):
    # Compare actual values, not counts alone. Neither titles nor paths leave the runner.
    queries = ["SELECT id, canonical_title FROM works", "SELECT id, work_id FROM editions",
               "SELECT id, edition_id FROM media_items", "SELECT id, media_item_id, locator_json FROM resources",
               "SELECT id, root_ref FROM storage_locations", "SELECT work_id, created_at FROM favorites",
               "SELECT id, media_item_id, marker_type, locator_json, note FROM markers",
               "SELECT id, media_item_id, locator_json, revision FROM progress",
               "SELECT id, media_item_id, last_active_at FROM history_entries",
               "SELECT section, revision, data_json FROM settings"]
    return {q.split(" FROM ")[-1]: hashlib.sha256(json.dumps(rowset(path, q + " ORDER BY 1")).encode()).hexdigest()
            for q in queries}


def identity(path):
    return hashlib.sha256(json.dumps(identity_parts(path), sort_keys=True).encode()).hexdigest()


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
        db.execute("""INSERT INTO settings(section,schema_version,revision,data_json,updated_at)
            VALUES ('privacy',1,'v010-user-choice',?,?)""",
            (json.dumps({"section": "privacy", "searchHistory": False, "playbackHistory": False}), timestamp))
        # A v0.1.0 user had explicitly switched off *every* source. Exercise
        # the old payload, not the v0.1.1 factory defaults on a missing row.
        db.execute("""INSERT INTO settings(section,schema_version,revision,data_json,updated_at)
            VALUES ('sources',1,'v010-empty-selection',?,?)""",
            (json.dumps({"enabledSources": [], "customSources": [], "endpoints": {
                "opds_gutenberg": "https://m.gutenberg.org/ebooks.opds/"}}), timestamp))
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
        start = time.monotonic()
        self.process = subprocess.Popen([self.app], env=self.env)
        self.window = self.desktop.window(process=self.process.pid, title="栖阅 Haven")
        self.window.wait("visible", timeout=45)
        self.control("app", "Document")
        wait(lambda: len(self.window.descendants(control_type="Hyperlink")) > 0
             or any(e.window_text() == "打开第一份内容" for e in self.window.descendants()),
             "no interactive application content")
        interactive = round(time.monotonic() - start, 3)
        self.screenshot(label)
        return {**state(self.db), "interactiveSeconds": interactive}

    def screenshot(self, label):
        self.window.capture_as_image().save(self.args.out / (label + ".png"))

    def pdf_page_image(self, page, timeout=15):
        from PIL import ImageGrab, ImageStat

        def raster():
            element = next((item for item in self.window.descendants()
                            if item.window_text() == f"PDF 第 {page} 页" and item.is_visible()), None)
            counter = self.data.setdefault("pdfObservation", {})
            counter.update(page=page, element=bool(element))
            if not element:
                return None
            if ctypes.windll.user32.GetForegroundWindow() != self.window.handle:
                if not activate_window(self.window, self.data):
                    counter["foreground"] = False
                    return None
                time.sleep(.3)
            counter["foreground"] = ctypes.windll.user32.GetForegroundWindow() == self.window.handle
            if not counter["foreground"]:
                return None
            bounds = element.rectangle()
            document = self.control("app", "Document").rectangle()
            box = (max(0, bounds.left, document.left), max(0, bounds.top, document.top),
                   min(bounds.right, document.right, ctypes.windll.user32.GetSystemMetrics(0)),
                   min(bounds.bottom, document.bottom, ctypes.windll.user32.GetSystemMetrics(1)))
            counter["bounds"] = box
            if box[2] - box[0] < 20 or box[3] - box[1] < 20:
                return None
            image = ImageGrab.grab(bbox=box).convert("RGB")
            deviation = max(ImageStat.Stat(image).stddev)
            counter["maxStdDev"] = round(deviation, 3)
            return image if deviation > 2 else None

        return wait(raster, f"PDF 第 {page} 页未以非空像素渲染", timeout)

    def control(self, name, kind, prefix=False):
        def match():
            return next((e for e in self.window.descendants(control_type=kind)
                         if (e.window_text().startswith(name) if prefix else e.window_text() == name)
                         and e.is_enabled()), None)
        return wait(match, f"Missing {kind} {name}")

    def activate(self, name, kind="Button", prefix=False):
        self.activate_control(self.control(name, kind, prefix), kind)

    def activate_control(self, target, kind="Button"):
        from pywinauto.uia_defines import NoPatternInterfaceError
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
        return self.scan_fixture("legacy")

    def scan_fixture(self, label):
        from reportlab.pdfgen import canvas
        self.fixture.parent.mkdir(parents=True, exist_ok=False)
        title = "Haven Upgrade"
        if self.args.mode == "player-ui":
            import player_ui
            self.fixture = player_ui.create_fixture(self)
            title = "Haven Player Fixture"
        elif self.args.mode == "comic-ui":
            import comic_ui
            self.fixture = comic_ui.create_fixture(self)
            title = "Haven Comic UI"
        else:
            pdf = canvas.Canvas(str(self.fixture), pagesize=(360, 520), invariant=True)
            for number in range(1, 4):
                pdf.drawString(40, 420, f"Haven Upgrade Page {number}")
                if self.args.mode == "pdf-ui":
                    # Make the same page distinguishable at every scroll position.
                    for row in range(18):
                        pdf.drawString(40, 395 - row * 21, f"Section {row + 1}   page {number}   Haven viewport")
                        pdf.line(40, 390 - row * 21, 300 - row * 3, 390 - row * 21)
                pdf.showPage()
            pdf.save()
        expected_count = 1
        if self.args.mode == "history-ui":
            # 003_fingerprint_and_history_unique requires a separate real
            # media item per history row. Exercise the actual scanner for all.
            expected_count = 205
            for index in range(1, expected_count):
                path = self.fixture.with_name(f"Haven Upgrade Item {index:03}.pdf")
                page = canvas.Canvas(str(path), pagesize=(360, 520), invariant=True)
                for number in range(1, 4):
                    page.drawString(40, 420, f"Haven Upgrade Item {index} Page {number}")
                    page.showPage()
                page.save()
        self.activate("媒体库", "Hyperlink")
        self.activate("更多")
        self.activate("设置", "Hyperlink")
        self.activate("存储", prefix=True)
        self.activate("添加本地目录")
        picker = self.desktop.window(process=self.process.pid, class_name="#32770", visible_only=True)
        picker.wait("visible", timeout=20)
        from native_picker import drive_folder
        self.data["folderMethod"] = drive_folder(picker.wrapper_object(), self.process.pid, self.fixture.parent)
        wait(lambda: count(self.db, "storage_locations") == 1, f"{label} did not record the location")
        if not count(self.db, "resources"):
            self.activate("扫描")
        wait(lambda: count(self.db, "resources") == expected_count,
             f"{label} scan did not import all {expected_count} files", 120 if expected_count > 1 else 45)
        self.screenshot(label + "-scan")
        self.activate("媒体库", "Hyperlink")
        wait(lambda: any(title in e.window_text() for e in self.window.descendants()),
             f"imported {title} absent from {label} library")
        self.screenshot(label + "-library")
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
        self.original = identity_parts(self.db)
        self.data["oldRecordDigest"] = identity(self.db)
        self.data["sourceFileDigest"] = digest(self.fixture)

    def packages(self):
        manifest = json.loads((self.args.packages / "packages.json").read_text("utf-8-sig"))
        require(manifest["source"] == self.args.source, "installer archive does not belong to requested SHA")
        require(manifest["profile"] == "release" and manifest["signed"] is False, "unexpected package metadata")
        names = {f"Haven-0.1.1-X64-candidate.{ext}" for ext in ("msi", "exe")}
        require(set(manifest["files"]) == names, "unexpected installer names")
        for name, sha in manifest["files"].items():
            require(digest(self.args.packages / name) == sha, "package sha256 mismatch")
        self.installer = self.args.packages / "Haven-0.1.1-X64-candidate.exe"
        self.msi = self.args.packages / "Haven-0.1.1-X64-candidate.msi"
        return manifest

    def cli(self, action, *args):
        cli = self.args.checkout / "tools" / "haven.py"
        result = subprocess.run([sys.executable, cli, "library", action, *args, "--json"],
                                capture_output=True, timeout=120, env=self.env)
        data = json.loads(result.stdout.decode("utf-8-sig"))
        require(result.returncode == 0 and data["status"] == "passed",
                f"CLI {action} failed: {data.get('error', 'no error detail')}")
        return data

    def assert_candidate_schema(self, path):
        # Check every SQL digest in registry order. There are two migrations
        # numbered 045, so the numeric suffix is not the number of records.
        cli = runpy.run_path(str(self.args.checkout / "tools" / "haven.py"))
        expected = cli["migration_registry"](self.args.checkout)
        actual = rowset(path, "SELECT version,checksum FROM schema_migrations ORDER BY rowid")
        require(len(expected) >= 58 and expected[57][0] == "057_local_series_directories",
                "candidate migration registry is incomplete")
        require(expected == actual, "fresh / migrated schema history differs from candidate source")
        return {"count": len(actual), "latest": actual[-1][0]}

    def compare_legacy_records(self, path, upgraded):
        current = state(path)
        if upgraded:
            self.assert_candidate_schema(path)
        else:
            require(current["latest"] == "052_cloud_drive_storage" and current["migrations"] == 53,
                    "unexpected v0.1.0 database schema")
        actual = identity_parts(path)
        changed = [table for table, previous in self.original.items() if actual[table] != previous]
        require(not changed and identity(path) == self.data["oldRecordDigest"],
                f"personal records or library identity changed: {changed}")
        require(digest(self.fixture) == self.data["sourceFileDigest"], "original file changed")
        return current

    def verify_snapshot(self):
        snapshots = list((self.db.parent / "backups").glob("*.sqlite3"))
        require(len(snapshots) == 1, "expected exactly one pre-upgrade snapshot")
        snapshot = snapshots[0]
        sha = digest(snapshot)
        require(snapshot.stem.endswith("-" + sha), "digest in the snapshot name did not verify")
        facts = self.cli("verify", "--snapshot", snapshot, "--sha256", sha)
        require(facts["sha256"] == sha and facts["migrationCount"] == 53, "CLI rejected v0.1.0 schema")
        self.compare_legacy_records(snapshot, False)
        self.snapshot = snapshot
        self.snapshot_sha = sha
        return {"sha256": sha, "count": len(snapshots), "cli": facts["status"],
                "integrity": facts["integrity"], "foreignKeys": facts["foreignKeys"]}

    def live_snapshot(self):
        path = self.temp / "快照 #2" / "资料库 在线备份.sqlite3"
        saved = self.cli("backup", "--database", self.db, "--output", path)
        require(saved["sha256"] == digest(path), "CLI did not return the actual snapshot digest")
        return self.compare_legacy_records(path, True)

    def open_resumed_page(self):
        self.activate("媒体库", "Hyperlink")
        entry = wait(lambda: next((e for e in self.window.descendants(control_type="Button")
                                   if "Haven Upgrade" in e.window_text()), None),
                     "upgraded library card missing")
        self.activate_control(entry)
        primary = wait(lambda: next((e for e in self.window.descendants(control_type="Button")
                                     if e.window_text() in ("继续", "开始", "打开") and e.is_enabled()), None),
                       "work detail has no reader action")
        self.activate_control(primary)

        result = self.pdf_page_image(2, 50)
        self.screenshot("upgraded-reader-page2")
        return {"page": 2, "rasterSha256": hashlib.sha256(result.tobytes()).hexdigest()}

    def active_soak_database(self, stable_hashes, baseline_progress, expected_page):
        current = state(self.db)
        hashes = identity_parts(self.db)
        changed = [table for table, expected in stable_hashes.items() if hashes[table] != expected]
        require(not changed, f"active PDF reading changed unrelated user data: {changed}")
        rows = rowset(self.db, "SELECT id,media_item_id,locator_json,revision FROM progress ORDER BY id")
        require(len(rows) == len(baseline_progress) == 1, "unexpected progress rows during active reading")
        original = baseline_progress[0]
        row = rows[0]
        require(row[0] == original[0] and row[1] == original[1], "active reader changed progress identity")
        expected = active_pdf_locator(expected_page, self.expected_pdf_version)
        actual = json.loads(row[2])
        require(actual == expected, f"unexpected synthetic PDF progress for page {expected_page}: {actual!r}")
        require(row[3] and row[3] != "upgrade-fixture", "PDF progress revision was not renewed")
        require(digest(self.fixture) == self.data["sourceFileDigest"], "active reader modified the synthetic PDF")
        return {"schemaLatest": current["latest"], "counts": current["counts"],
                "recordDigest": hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest(),
                "page": expected_page}

    def measure_active(self):
        import psutil

        require(self.process and self.process.poll() is None, "active soak application is not running")
        require(ctypes.windll.user32.GetForegroundWindow() == self.window.handle,
                "active soak requires the real Haven foreground window")
        self.pdf_page_image(2, 30)
        self.assert_candidate_schema(self.db)
        stable_hashes = {name: value for name, value in identity_parts(self.db).items() if name != "progress"}
        baseline_progress = rowset(self.db, "SELECT id,media_item_id,locator_json,revision FROM progress ORDER BY id")
        require(len(baseline_progress) == 1, "active soak expects one synthetic PDF progress row")
        self.expected_pdf_version = None
        source = self.args.checkout / "后端/crates/haven-infrastructure/src/pdf_snapshot.rs"
        if source.is_file():
            resources = rowset(self.db, "SELECT id FROM resources WHERE mime_type='application/pdf'")
            require(len(resources) == 1, "the soak requires exactly one PDF resource")
            self.expected_pdf_version = pdf_content_version(resources[0][0], self.fixture.read_bytes())
            self.data["expectedPdfContentVersion"] = self.expected_pdf_version
        root = psutil.Process(self.process.pid)
        started = time.monotonic()
        samples = []
        previous_cpu = None
        previous_time = None
        target_ticks = int(ACTIVE_SOAK_SECONDS / ACTIVE_SOAK_INTERVAL_SECONDS)

        for tick in range(target_ticks + 1):
            target = started + tick * ACTIVE_SOAK_INTERVAL_SECONDS
            delay = target - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            require(self.process.poll() is None, "application exited during active soak")
            require(ctypes.windll.user32.GetForegroundWindow() == self.window.handle,
                    "Haven lost foreground during active soak")
            self.control("app", "Document")

            page = 1 if tick % 2 == 0 else 2
            spinner = wait(lambda: next((item for item in self.window.descendants(control_type="Spinner")
                                         if item.is_visible() and item.is_enabled()), None),
                           "reader page number control is unavailable", 10)
            spinner.set_focus()
            spinner.type_keys(f"^a{page}{{ENTER}}", pause=0.02, set_foreground=False)
            image = self.pdf_page_image(page, 20)
            raster_sha = hashlib.sha256(image.tobytes()).hexdigest()
            if tick % 20 == 0:
                self.assert_candidate_schema(self.db)

            def matching_database_page():
                rows = rowset(self.db, "SELECT locator_json FROM progress")
                require(len(rows) == 1, "progress vanished while turning a PDF page")
                return json.loads(rows[0][0]) == active_pdf_locator(page, self.expected_pdf_version)

            try:
                wait(matching_database_page, "SQLite progress did not converge to the rendered page", 20)
            except TimeoutError as exc:
                actual = rowset(self.db, "SELECT locator_json FROM progress")
                expected = active_pdf_locator(page, self.expected_pdf_version)
                raise AssertionError(f"Unexpected progress after page {page}: {actual}, expected {expected}") from exc
            database = self.active_soak_database(stable_hashes, baseline_progress, page)

            processes = [root, *root.children(recursive=True)]
            memory = handles = views = count_processes = 0
            cpu_times = {}
            for process in processes:
                try:
                    name = process.name().lower()
                    usage = process.memory_info().private
                    opened = process.num_handles()
                    cpu = process.cpu_times()
                    birth = process.create_time()
                except psutil.NoSuchProcess:
                    if process.pid == root.pid:
                        raise
                    continue
                memory += usage
                handles += opened
                cpu_times[(process.pid, birth)] = cpu.user + cpu.system
                views += int(name == "msedgewebview2.exe")
                count_processes += 1
            require(views > 0, "no live WebView2 process during active soak")
            now = time.monotonic()
            cpu_cores = sample_cpu_rate(cpu_times, previous_cpu, now, previous_time)
            previous_cpu, previous_time = cpu_times, now
            sample = {"tick": tick, "seconds": round(now - started, 3), "page": page,
                      "pageRasterSha256": raster_sha, "database": database,
                      "processTreeCount": count_processes, "webviewProcesses": views,
                      "treePrivateBytes": memory, "treeHandles": handles,
                      "treeCpuSeconds": round(sum(cpu_times.values()), 3), "treeCpuCores": cpu_cores}
            samples.append(sample)
            (self.args.out / "active-samples.json").write_text(json.dumps(samples, ensure_ascii=False), "utf-8")
            if tick % ACTIVE_SOAK_SNAPSHOT_INTERVAL == 0 or tick == target_ticks:
                self.screenshot(f"active-soak-{tick:03}")

        require(samples[-1]["seconds"] >= ACTIVE_SOAK_SECONDS, "active observation was shorter than two hours")
        trend = active_soak_trend(samples)
        require(not trend["failures"], "; ".join(trend["failures"]))
        return {"durationSeconds": samples[-1]["seconds"], "sampleCount": len(samples),
                "warmupSeconds": ACTIVE_SOAK_WARMUP_SECONDS, "trend": trend,
                "first": samples[0], "last": samples[-1],
                "peakTreePrivateBytes": max(sample["treePrivateBytes"] for sample in samples),
                "peakTreeHandles": max(sample["treeHandles"] for sample in samples)}

    def restore_old(self):
        # Both profiles were created by this run. Keep the complete upgraded
        # profile for comparison, then restore into a new, unoccupied path.
        preserved = self.db.parent.with_name("retained-upgraded-Haven-profile")
        require(not preserved.exists(), "profile preservation target exists")
        self.db.parent.rename(preserved)
        snapshot = preserved / "backups" / self.snapshot.name
        require(digest(snapshot) == self.snapshot_sha, "snapshot changed between verification and restore")
        restored = self.cli("restore", "--snapshot", snapshot, "--sha256", self.snapshot_sha,
                            "--database", self.db)
        require(digest(self.db) == self.snapshot_sha == restored["sha256"], "restored bytes differ from snapshot")
        return self.compare_legacy_records(self.db, False)

    def upgrade_failure(self):
        obstacle = self.db.parent / "backups"
        with obstacle.open("xb") as handle:
            handle.write(b"operator-owned")
        self.process = subprocess.Popen([self.app], env=self.env)
        dialog = self.desktop.window(process=self.process.pid, title="栖阅未能启动")
        dialog.wait("visible", timeout=40)
        text = "".join(e.window_text() for e in dialog.descendants())
        require("MIGRATION_BACKUP_FAILED" in text and "已停止升级" in text,
                "expected an actionable backup failure dialog")
        dialog.capture_as_image().save(self.args.out / "upgrade-stopped.png")
        buttons = [e for e in dialog.descendants(control_type="Button")
                   if e.is_visible() and e.is_enabled() and e.element_info.automation_id in ("1", "2")]
        require(len(buttons) == 1, "expected one acknowledgement button on the backup failure dialog")
        buttons[0].invoke()
        require(self.process.wait(timeout=40) != 0, "startup failure returned success")
        self.process = None
        require(obstacle.read_bytes() == b"operator-owned", "pre-existing backup location overwritten")
        obstacle.rename(obstacle.with_name("retained-backup-obstacle"))
        return self.compare_legacy_records(self.db, False)

    def exercise_crash_recovery(self):
        # Each killed PID belongs to this harness on an isolated hosted VM.
        # Recheck all personal records on disk and after the next real startup.
        timings = []
        for cycle in range(1, 9):
            require(self.process.poll() is None, "application exited before the injected failure")
            require(self.window.process_id() == self.process.pid, "window does not belong to the test app")
            self.process.kill()
            require(self.process.wait(timeout=30) != 0, "abnormal exit was not observed")
            self.process = self.window = None
            self.compare_legacy_records(self.db, True)
            restarted = self.launch(f"crash-restart-{cycle}")
            self.compare_legacy_records(self.db, True)
            timings.append(restarted["interactiveSeconds"])
            (self.args.out / "crash-restarts.json").write_text(json.dumps(timings), "utf-8")
        return {"recovered": len(timings), "interactiveSeconds": timings,
                "recordDigest": identity(self.db), "sourceFileSha256": digest(self.fixture)}

    def measure_idle(self):
        import psutil
        root = psutil.Process(self.process.pid)
        started = time.monotonic()
        samples = []
        for tick in range(121):
            delay = started + 30 * tick - time.monotonic()
            if delay > 0:
                time.sleep(delay)
            require(self.process.poll() is None, "application exited during soak")
            self.control("app", "Document")
            children = []
            for child in root.children(recursive=True):
                try:
                    if child.name().lower() == "msedgewebview2.exe":
                        children.append(child)
                except psutil.NoSuchProcess:
                    continue
            memory = handles = views = 0
            for proc in [root, *children]:
                try:
                    private = proc.memory_info().private
                    opened = proc.num_handles()
                except psutil.NoSuchProcess:
                    if proc == root:
                        raise
                    continue
                memory += private
                handles += opened
                views += int(proc != root)
            require(views > 0, "no live WebView2 process to measure")
            if tick % 20 == 0:
                self.compare_legacy_records(self.db, True)
                self.screenshot(f"soak-{tick:03}")
            cpu = root.cpu_times()
            samples.append({"seconds": round(time.monotonic() - started, 3),
                            "webviewProcesses": views, "treePrivateBytes": memory,
                            "treeHandles": handles, "appCpuSeconds": round(cpu.user + cpu.system, 3)})
            (self.args.out / "idle-samples.json").write_text(json.dumps(samples), "utf-8")
        require(len(samples) == 121 and samples[-1]["seconds"] >= 3600, "short idle measurement")
        return {"count": len(samples), "first": samples[0], "last": samples[-1],
                "peakTreePrivateBytes": max(p["treePrivateBytes"] for p in samples),
                "peakTreeHandles": max(p["treeHandles"] for p in samples)}

    def upgrade(self):
        self.legacy()
        self.step("upgrade-v010-to-v011", lambda: self.install(self.installer, self.args.source))
        if self.args.mode == "failure":
            self.step("blocked-backup-stops-upgrade", self.upgrade_failure)
        self.step("launch-upgraded-app", lambda: self.launch("upgraded-library"))
        self.step("preserve-all-records", lambda: self.compare_legacy_records(self.db, True))
        self.step("verify-automatic-v010-snapshot", self.verify_snapshot)
        self.step("cli-backup-running-v011-profile", self.live_snapshot)
        if self.args.mode == "crash":
            self.step("eight-abnormal-exits-and-restarts", self.exercise_crash_recovery)
        if self.args.mode == "soak":
            self.step("one-hour-ui-and-data-idle-observation", self.measure_idle)
        if self.args.mode == "soak-active":
            self.step("open-imported-pdf-before-active-soak", self.open_resumed_page)
            self.step("two-hour-active-ui-data-and-process-observation", self.measure_active)
        else:
            self.step("resume-imported-pdf-after-upgrade", self.open_resumed_page)
        self.step("normal-upgraded-close", self.close)
        current = identity(self.db)
        self.step("uninstall-upgrade-retain-profile", self.uninstall)
        require(identity(self.db) == current, "upgrade uninstall changed user records")
        self.step("restore-v010-in-new-profile", self.restore_old)
        self.step("reinstall-official-v010", lambda: self.install(self.args.legacy, LEGACY_SHA))
        self.step("launch-official-v010-on-restored-library", lambda: self.launch("restored-legacy"))
        self.step("validate-restored-records", lambda: self.compare_legacy_records(self.db, False))
        self.step("normal-restored-close", self.close)
        self.step("uninstall-restored-v010", self.uninstall)

    def msiexec(self, action):
        # Keep raw Windows Installer properties on the ephemeral VM. Only
        # action names and return codes are included in the evidence.
        trace = self.temp / "haven-setup-trace.log"
        # msiexec parses PROPERTY="value with spaces" itself. Python's usual
        # argv quoting moves the first quote before PROPERTY, causing a modal
        # syntax-help window before MSI logging has started.
        engine = Path(os.environ["SystemRoot"]) / "System32" / "msiexec.exe"
        require(action in ("/i", "/x"), "unrecognized MSI operation")
        args = f'"{engine}" {action} "{self.msi}" /qn /norestart /L*V "{trace}"'
        if action == "/i":
            args += f' INSTALLDIR="{self.root}"'
        try:
            subprocess.run(args, executable=str(engine), env=self.env, check=True, timeout=180)
        finally:
            if trace.is_file():
                raw = trace.read_bytes()
                text = raw.decode("utf-16" if raw.startswith(b"\xff\xfe") else "mbcs", errors="replace")
                events = re.findall(r"Action (start|ended) [0-9:]+: ([A-Za-z0-9_.]+)\.(?: Return value ([0-9]+))?", text)
                codes = re.findall(r"(?:MainEngineThread is returning |Error )([0-9]{3,5})", text)
                self.data.setdefault("msiTrace", []).append({"operation": action, "lastActions": events[-12:],
                                                            "codes": codes[-4:], "executable": self.app.is_file()})
                self.save()

    def msi_install(self):
        self.msiexec("/i")
        wait(self.app.is_file, "MSI custom installation directory did not contain Haven")
        return self.provenance(self.msi, self.args.source)

    def msi_uninstall(self):
        self.msiexec("/x")
        require(not self.app.exists(), "MSI uninstall left the executable")
        return state(self.db)

    def native_smoke(self):
        report = self.args.out / "native-acceptance.json"
        command = [sys.executable, str(Path(__file__).with_name("native_smoke.py")), "--uia",
                   "--expected-sha", self.args.source, "--application", str(self.app),
                   "--output", str(self.args.out)]
        process = subprocess.run(command, env=self.env, timeout=940, check=False)
        require(report.is_file(), "native suite did not produce evidence")
        facts = json.loads(report.read_text("utf-8-sig"))
        cases = facts.get("cases", [])
        self.data["uiCases"] = [{key: case[key] for key in ("id", "result", "seconds", "error")
                                 if key in case} for case in cases]
        self.data["screens"] = facts.get("uiaWindowSizes", [])
        self.data["focusTrace"] = facts.get("focusTrace", [])
        self.data["foreground"] = facts.get("nativeForeground")
        require(facts.get("sourceCommit") == self.args.source and facts.get("applicationSha256") == digest(self.app),
                "Incorrect installed desktop binary")
        require(len(cases) == facts.get("plannedCaseCount") and len(cases) >= 11 and
                len({x["id"] for x in cases}) == len(cases) and all(x.get("result") == "pass" for x in cases),
                "Not every native interaction completed successfully")
        require(process.returncode == 0, "Native application did not complete cleanly")
        self.fixture = self.args.out / "fixtures/Haven Windows Fixture.pdf"
        require(self.fixture.is_file(), "Native synthetic PDF missing")
        return {"count": len(cases), "binary": facts["applicationSha256"], "transport": facts["connectionMode"]}

    def native(self):
        self.step("clean-install", lambda: self.install(self.installer, self.args.source))
        self.step("native-ui", self.native_smoke)
        self.step("validate-schema-history", lambda: self.assert_candidate_schema(self.db))
        expected = identity(self.db)
        source_hash = digest(self.fixture)
        self.step("uninstall-after-native-ui", self.uninstall)
        require(identity(self.db) == expected and digest(self.fixture) == source_hash,
                "Uninstall changed the library or imported file")

    def feature_ui(self):
        import history_ui
        import pdf_viewport_ui
        import search_ui
        import comic_ui
        import player_ui
        import storage_ui
        scenarios = {"history-ui": history_ui.run, "search-ui": search_ui.run, "pdf-ui": pdf_viewport_ui.run,
                     "comic-ui": comic_ui.run, "player-ui": player_ui.run, "storage-ui": storage_ui.run}
        self.step("clean-install", lambda: self.install(self.installer, self.args.source))
        self.step("first-start", lambda: self.launch("fresh"))
        self.control("打开第一份内容", "Window")
        self.activate("稍后再说")
        wait(lambda: not any(e.window_text() == "打开第一份内容" for e in
                             self.window.descendants(control_type="Window")), "first-run dialog remained open")
        self.step("native-folder-import", lambda: self.scan_fixture("candidate"))
        source_hash = digest(self.fixture)
        self.step(self.args.mode, lambda: scenarios[self.args.mode](self))
        self.step("clean-close", self.close)
        self.step("validate-schema-history", lambda: self.assert_candidate_schema(self.db))
        expected = identity(self.db)
        self.step("uninstall", self.uninstall)
        require(identity(self.db) == expected and digest(self.fixture) == source_hash,
                "feature test or uninstall changed the library or source file")

    def reinstall(self):
        is_msi = self.args.mode == "msi"
        install = self.msi_install if is_msi else lambda: self.install(self.installer, self.args.source)
        uninstall = self.msi_uninstall if is_msi else self.uninstall
        self.step("clean-install", install)
        self.step("first-open", lambda: self.launch("fresh"))
        self.step("clean-close", self.close)
        self.fixture.parent.mkdir(parents=True, exist_ok=False)
        self.fixture.write_bytes(b"unmanaged sentinel")
        self.step("validate-schema-history", lambda: self.assert_candidate_schema(self.db))
        require(not (self.db.parent / "backups").exists(), "fresh database created an unnecessary snapshot")
        # A legitimate synthetic setting permits an identity comparison after
        # repair and reinstall without copying a real user's database.
        db = sqlite3.connect(self.db)
        try:
            db.execute("""INSERT INTO settings(section,schema_version,revision,data_json,updated_at)
                VALUES ('privacy',1,'test-revision',?,123) ON CONFLICT(section) DO UPDATE SET
                revision=excluded.revision, data_json=excluded.data_json, updated_at=excluded.updated_at""",
                (json.dumps({"section": "privacy", "searchHistory": False, "playbackHistory": False}),))
            db.commit()
        finally:
            db.close()
        expected = identity(self.db)
        self.step("install-same-version", install)
        self.step("open-after-overinstall", lambda: self.launch("after-overinstall"))
        self.step("exit-after-overinstall", self.close)
        require(identity(self.db) == expected, "overinstall changed the settings")
        self.step("uninstall", uninstall)
        require(identity(self.db) == expected, "uninstall changed the settings")
        require(self.fixture.read_bytes() == b"unmanaged sentinel", "outside source file changed")
        self.step("reinstall", install)
        self.step("open-after-reinstall", lambda: self.launch("reinstalled"))
        self.step("exit-after-reinstall", self.close)
        require(identity(self.db) == expected, "reinstall changed the settings")
        self.step("remove-test-install", uninstall)

    def run(self):
        for name in ("APPDATA", "LOCALAPPDATA"):
            require(not (Path(os.environ[name]) / PROFILE).exists(), "refusing a pre-existing Haven profile")
        require(not self.root.exists(), "refusing an existing install directory")
        if self.args.mode == "legacy":
            self.legacy()
            self.step("official-v010-uninstall", self.uninstall)
            require(identity(self.db) == self.data["oldRecordDigest"], "legacy uninstaller changed the records")
        else:
            self.step("verify-optimized-packages", self.packages)
            if self.args.mode in ("upgrade", "failure", "crash", "soak", "soak-active"):
                self.upgrade()
            elif self.args.mode in ("history-ui", "search-ui", "pdf-ui", "storage-ui", "player-ui", "comic-ui"):
                self.feature_ui()
            elif self.args.mode == "native":
                self.native()
            elif self.args.mode in ("msi", "reinstall", "standard"):
                if self.args.mode == "standard":
                    require(not self.data["isAdmin"], "unexpected elevated token")
                    require("栖阅 测试" in os.environ["USERPROFILE"], "missing Unicode profile")
                    self.data["unicodeUserProfile"] = True
                self.reinstall()
            else:
                raise ValueError("unsupported scenario")
        self.data["result"] = "pass"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=SCENARIOS, required=True)
    parser.add_argument("--source", required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--legacy", type=Path)
    parser.add_argument("--packages", type=Path)
    parser.add_argument("--checkout", type=Path)
    parser.add_argument("--disposable-guest", action="store_true")
    args = parser.parse_args()
    require(sys.platform == "win32", "Windows is required")
    if args.disposable_guest:
        # Never relax the hosted-runner condition on ordinary workstations.
        # The harness is staged only in the disposable install's OEM tree.
        import winreg
        oem = Path(r"C:\OEM")
        require(Path(__file__).resolve().is_relative_to(oem) and args.checkout.resolve() == oem,
                "Expected the ephemeral OEM staging tree")
        require(re.fullmatch("[a-f0-9]{40}", args.source)
                and os.getenv("HAVEN_DISPOSABLE_DESKTOP") == args.source
                and (oem / "source.txt").read_text("ascii").strip() == args.source,
                "Missing exact disposable guest scope")
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\BIOS") as key:
            machine = " ".join(winreg.QueryValueEx(key, field)[0]
                               for field in ("SystemManufacturer", "SystemProductName"))
        require(re.search(r"QEMU|Standard PC \((?:Q35|i440FX)|Bochs", machine, re.I),
                "Desktop acceptance requires a disposable QEMU guest")
        require(Path(os.environ["RUNNER_TEMP"]).resolve().is_relative_to(
                Path(os.environ["TEMP"]).resolve()), "Test storage must use the temporary profile")
    else:
        require(os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted",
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
                    class_name="#32770", process=session.process.pid, visible_only=True) for e in window.descendants()[:90]]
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

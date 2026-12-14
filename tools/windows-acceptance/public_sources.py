"""Opt-in Windows provider checks. Publish only sanitized status and assertion locations."""
from __future__ import annotations

import json
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import time

CHECKS = (
    "book_sources::tests::live_public_classics_and_pdf",
    "metadata_sources::tests::kuaikan_public_search_live_smoke",
    "trending::reading::tests::public_ranking_pages_parse_real_rows",
    "source_pipeline_smoke::public_source_pipeline_search_import_and_resource_capabilities",
    "source_pipeline_smoke::chinese_comic_alias_search_reaches_import_and_readable_resources",
    "webtoon::tests::public_comic_sources_live_smoke",
    "kuaikan::tests::kuaikan_public_live_smoke",
    "wikisource_document::tests::wikisource_live_complete_hongloumeng_snapshot",
    "cms10::tests::live_spaced_season_title_returns_the_requested_season",
    "cms10::tests::new_builtin_video_sources_pass_real_catalog_and_media_preflight",
    "source_pipeline_smoke::real_search_acceptance_four_categories",
)


def diagnostic_index(root):
    """Map only fixed application-authored error literals to code locations."""
    entries = {}
    for path in sorted(root.rglob("*.rs")):
        if not re.fullmatch(r"[a-z][a-z0-9_]{0,70}\.rs", path.name):
            continue
        source = path.read_text("utf-8")
        for match in re.finditer(r'"([^"\\\r\n{}]{4,100})"', source):
            literal = match.group(1)
            if re.search(r"[\u4e00-\u9fff]", literal):
                marker = f"{path.name}:{source.count(chr(10), 0, match.start()) + 1}"
                entries.setdefault(literal, []).append(marker)
    return entries


def record(name, result, index=None):
    text = result.stdout
    passed = (result.returncode == 0 and f"test {name} ... ok" in text
              and "test result: ok. 1 passed; 0 failed; 0 ignored" in text)
    details = {"test": name, "result": "pass" if passed else "fail", "exit": result.returncode}
    if not passed:
        # No remote payloads, downloaded artifacts, addresses, or redirect URLs.
        locations = re.findall(r'([a-z0-9_]+\.rs:\d+:\d+)', text)
        codes = re.findall(r'code: "([A-Z0-9_]{2,90})"', text)
        imports = re.findall(r"(?m)^(guwendao|archive|webtoon|xkcd|kuaikan|mangadex) normal import: "
                             r"\[([A-Z0-9_]{2,90})\] ([^\r\n]{1,150})$", text)
        messages = re.findall(r'message: "([^"\r\n]{1,150})"', text)
        for provider, code, message in imports:
            details["importSource"] = provider
            codes.append(code)
            messages.append(message)
        if index:
            details["errorOrigins"] = sorted({marker for msg in messages for marker in index.get(msg, [])})[:10]
        details["locations"] = locations[-3:]
        details["errorCodes"] = sorted(set(codes))[:5]
        details["noTests"] = "running 0 tests" in text
        details["assertion"] = "assertion" in text
        details["network"] = "kind: Network" in text
    return details


def main():
    if os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted" or sys.platform != "win32":
        raise SystemExit("This explicit test suite requires an isolated GitHub Windows runner.")
    source = os.environ["HAVEN_APPLICATION_COMMIT"]
    if not re.fullmatch(r"[a-f0-9]{40}", source):
        raise SystemExit("requires an exact commit")
    actual = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd="app", text=True).strip()
    if source != actual:
        raise SystemExit("source revision mismatch")
    output = Path(os.environ["RUNNER_TEMP"]) / "public-checks.json"
    index = diagnostic_index(Path("app/后端/crates"))
    checks = []
    report = {"platform": platform.platform(), "application": source, "expected": len(CHECKS),
              "checks": checks, "result": "fail"}

    def save():
        output.write_text(json.dumps(report, ensure_ascii=False, indent=2), "utf-8")

    save()
    args = ["cargo", "test", "--locked", "--manifest-path", "后端/Cargo.toml", "-p",
            "haven-infrastructure", "--lib"]
    with tempfile.TemporaryDirectory(dir=output.parent) as scratch:
        env = {k: v for k, v in os.environ.items() if not any(
            word in k.upper() for word in ("CREDENTIAL", "PASSWORD", "SECRET", "TOKEN", "API_KEY"))}
        env.update(HAVEN_COMIC_SMOKE_DIR=scratch, HAVEN_KUAIKAN_SMOKE_DIR=scratch,
                   CARGO_TARGET_DIR=str(output.parent / "haven-public-target"), CARGO_PROFILE_TEST_DEBUG="0")
        env.pop("HAVEN_LIVE_QUERY", None)
        subprocess.run(args + ["--no-run"], cwd="app", env=env, check=True, timeout=1500)
        for name in CHECKS:
            started = time.monotonic()
            try:
                result = subprocess.run(args + [name, "--", "--exact", "--ignored", "--test-threads=1"],
                                        cwd="app", env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                        encoding="utf-8", errors="replace", timeout=360)
                row = record(name, result, index)
            except subprocess.TimeoutExpired:
                row = {"test": name, "result": "timeout"}
            row["seconds"] = round(time.monotonic() - started, 3)
            checks.append(row)
            save()
            print(name, row["result"], flush=True)
    if len(checks) != len(CHECKS) or not all(row["result"] == "pass" for row in checks):
        raise SystemExit(1)
    report["result"] = "pass"
    save()


if __name__ == "__main__":
    main()

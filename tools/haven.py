#!/usr/bin/env python3
"""Haven 源码仓库测试 CLI。无第三方 Python 依赖，不是桌面/MCP 客户端。"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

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
SMOKE = ("versions", "docs", "film-contract", "film-fixture")
SUITES = {
    "smoke": ("离线快检：版本一致性、文档、影视合约和证据夹具", SMOKE),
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


def child_env() -> dict:
    # A developer's running/installed Haven is not a fixture. In particular,
    # never hand its bridge endpoint, credentials or app-data overrides to tests.
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("HAVEN_")}
    env.update(RUSTUP_AUTO_INSTALL="0", CARGO_NET_OFFLINE="true", npm_config_offline="true",
               npm_config_userconfig=os.devnull, npm_config_update_notifier="false",
               PYTHONDONTWRITEBYTECODE="1", PYTHONUTF8="1")
    return env


def npm_command(*, windows=(os.name == "nt")):
    """On Windows don't run npm.cmd or construct a cmd.exe command line."""
    if not windows:
        p = shutil.which("npm")
        return [p] if p else None
    node = shutil.which("node.exe")
    if not node:
        return None
    # Standard Node for Windows or a separately installed npm alongside npm.cmd.
    for sibling in (shutil.which("npm.cmd"), node):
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

    def add(name, ok, detail):
        facts.append({"check": name, "ok": bool(ok), "detail": detail})

    add("python", sys.version_info >= (3, 11), f"{sys.version_info.major}.{sys.version_info.minor}；需 3.11+")
    for directory in dict.fromkeys(STEPS[k][0] for k in ids):
        add("workspace:" + directory, (root / directory).is_dir(), "源码目录")
    for k in ids:
        if STEPS[k][1] == "python":
            script = STEPS[k][2]
            add("script:" + k, (root / script).is_file(), script)
    if any(STEPS[k][1] == "npm" for k in ids):
        actual = version_of("node", root, versions)
        add("node", actual == versions["node"], f"需 {versions['node']}，当前 {actual or '不可用'}")
        npm = version_of("npm", root, versions)
        add("npm", npm, npm or "未找到可调用的 npm；Windows 建议使用标准 Node 发行包")
        for d in dict.fromkeys(STEPS[k][0] for k in ids if STEPS[k][1] == "npm"):
            add("deps:" + d, (root / d / "node_modules/vitest/package.json").is_file(),
                f"{d} 的锁定依赖；缺失时在该目录手动运行 npm ci")
    if "frontend" in ids:
        # ci:check runs 'python' by name via an npm script (not sys.executable).
        python = version_of("path-python", root, versions)
        add("python-on-path", python and tuple(map(int, python.split("."))) >= (3, 11),
            f"前端脚本需要 PATH 中的 python 3.11+；当前 {python or '不可用'}")
    if "backend" in ids:
        add("backend-lock", (root / "后端/Cargo.lock").is_file(), "Rust 锁文件")
        for name in ("rustc", "cargo"):
            actual = version_of(name, root, versions)
            add(name, actual == versions["rust"], f"需 {versions['rust']}，当前 {actual or '不可用'}")
    return facts


def base_commit(root):
    """Report only the commit, not local paths, diffs or repository remotes."""
    git = shutil.which("git")
    if not git or not (root / ".git").exists():
        return None
    try:
        r = subprocess.run([git, "--no-optional-locks", "rev-parse", "--verify", "HEAD"],
                           cwd=root, capture_output=True, timeout=5, check=False)
    except (OSError, subprocess.TimeoutExpired):
        return None
    value = r.stdout.strip()
    return value.decode("ascii") if r.returncode == 0 and re.fullmatch(rb"[0-9a-f]{40,64}", value) else None


def emit(data, as_json):
    if as_json:
        print(json.dumps(data, ensure_ascii=True))
        return
    if data["command"] == "list":
        for item in data["suites"]:
            print(f"{item['name']:12} {item['description']}")
        return
    if data["command"] == "plan":
        for step in data["steps"]:
            print(f"[{step['cwd']}] {' '.join(step['argv'])}")
        return
    for fact in data.get("checks", []):
        print(f"[{'OK' if fact['ok'] else '缺少'}] {fact['check']}: {fact['detail']}")
    for step in data.get("results", []):
        print(f"[{step['status']}] {step['id']} ({step['durationMs']} ms)")
    print(f"{data['suite']}: {data['status']} (exit {data['exitCode']})")


def main(argv=None, *, root=ROOT):
    parser = argparse.ArgumentParser(prog="haven", description=__doc__, allow_abbrev=False)
    parser.add_argument("--version", action="store_true", help="当前源码中的 Haven 版本")
    sub = parser.add_subparsers(dest="cmd")
    for cmd, help_text in (("list", "列出套件"), ("doctor", "只检查所选套件的先决条件"),
                           ("test", "运行所选套件（默认 smoke）")):
        s = sub.add_parser(cmd, help=help_text, allow_abbrev=False)
        s.add_argument("--json", action="store_true", help="仅在 stdout 输出结构化结果；子进程日志转 stderr")
        if cmd == "doctor":
            s.add_argument("--suite", choices=SUITES, default="regression")
        if cmd == "test":
            s.add_argument("suite", nargs="?", choices=SUITES, default="smoke")
            s.add_argument("--plan", action="store_true", help="只列出命令，不探测工具或执行")
    args = parser.parse_args(argv)
    if args.cmd and args.version:
        parser.error("--version 不能与子命令同时使用")
    if not args.cmd and not args.version:
        parser.print_help()
        return 0
    if args.cmd == "list":
        emit({"schemaVersion": 1, "command": "list", "suites": [
            {"name": s, "description": d} for s, (d, _) in SUITES.items()]}, args.json)
        return 0
    try:
        versions = pins(root)
    except (OSError, KeyError, TypeError, ValueError):
        if getattr(args, "json", False):
            print(json.dumps({"schemaVersion": 1, "command": args.cmd, "status": "blocked",
                              "error": "invalid-checkout", "exitCode": 3}))
        else:
            print("无法读取 Haven 源码版本；请使用完整可信的项目 checkout。", file=sys.stderr)
        return 3
    if args.version:
        print("Haven " + versions["haven"] + " (source CLI)")
        return 0
    data = {"schemaVersion": 1, "command": args.cmd, "suite": args.suite, "havenVersion": versions["haven"]}
    steps = [{"id": key, "cwd": STEPS[key][0], "argv": [
        versions["haven"] if a == "{version}" else a for a in STEPS[key][1:]]} for key in SUITES[args.suite][1]]
    if getattr(args, "plan", False):
        emit({**data, "command": "plan", "steps": steps}, args.json)
        return 0
    facts = preflight(root, args.suite, versions)
    ok = all(f["ok"] for f in facts)
    if args.cmd == "doctor" or not ok:
        code = 0 if ok else 3
        emit({**data, "checks": facts, "status": "ready" if ok else "blocked", "exitCode": code}, args.json)
        return code
    data["baseCommit"] = base_commit(root)
    results = []
    code = 0
    for step in steps:
        cmd, *tail = step["argv"]
        start = time.monotonic()
        print(f"> [{step['cwd']}] {' '.join(step['argv'])}", file=sys.stderr, flush=True)
        try:
            executable = command(cmd, versions)
            if not executable:
                raise FileNotFoundError()
            r = subprocess.run([*executable, *tail], cwd=root / step["cwd"], env=child_env(),
                               stdout=sys.stderr if args.json else None, check=False)
            code = r.returncode if r.returncode >= 0 else 128 - r.returncode
            state = "passed" if code == 0 else "failed"
        except OSError:
            code, state = 3, "blocked"
        except KeyboardInterrupt:
            code, state = 130, "interrupted"
        results.append({"id": step["id"], "status": state, "exitCode": code,
                        "durationMs": round((time.monotonic() - start) * 1000)})
        if code:
            break
    emit({**data, "status": results[-1]["status"], "results": results, "exitCode": code,
          "notRun": [s["id"] for s in steps[len(results):]]}, args.json)
    return code


if __name__ == "__main__":
    if os.name == "nt":
        # Redirected PowerShell streams can default to an ANSI code page even
        # when an interactive console can render Chinese. JSON stays ASCII.
        for stream in (sys.stdout, sys.stderr):
            if not stream.isatty():
                stream.reconfigure(encoding="utf-8", errors="backslashreplace")
    raise SystemExit(main())

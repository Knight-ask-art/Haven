"""Fail closed unless a native desktop completed every expected lifecycle step."""
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

STEPS = """verify-optimized-packages official-v010-install official-v010-start
official-v010-native-folder-import official-v010-close closed-synthetic-personal-records
upgrade-v010-to-v011 launch-upgraded-app preserve-all-records verify-automatic-v010-snapshot
cli-backup-running-v011-profile resume-imported-pdf-after-upgrade normal-upgraded-close
uninstall-upgrade-retain-profile restore-v010-in-new-profile reinstall-official-v010
launch-official-v010-on-restored-library validate-restored-records normal-restored-close
uninstall-restored-v010""".split()
SCREENS = {"legacy-startup", "legacy-scan", "legacy-library", "upgraded-library",
           "upgraded-reader-page2", "restored-legacy"}


def transfer(source, proof, name):
    file = source / name
    if (source.is_symlink() or file.is_symlink() or not file.is_file()
            or not stat.S_ISREG(file.stat().st_mode) or file.stat().st_size > 12_000_000):
        return None
    data = file.read_bytes()
    if name.endswith(".png"):
        if len(data) < 500 or not data.startswith(b"\x89PNG\r\n\x1a\n"):
            return None
        (proof / name).write_bytes(data)
        return True
    content = json.loads(data.decode("utf-8-sig"))
    (proof / name).write_bytes(data)
    return content


def validate(report, sha, target):
    status = report["guest"]
    life = report["lifecycle"]
    if not life or not status:
        return False
    steps = life.get("steps", [])
    osinfo = status.get("os", {})
    build = str(osinfo.get("osBuild", "")).split(".")[0]
    return (status.get("completed") is True and status.get("result") == "pass"
            and status.get("source") == sha and status.get("expectedWindowsMajor") == target
            and osinfo.get("architecture") == "x64" and osinfo.get("processorArchitecture") == "AMD64"
            and osinfo.get("editionId", "").startswith("EnterpriseEval")
            and build.isdecimal() and (int(build) == 19045 if target == "10" else int(build) >= 22000)
            and status.get("desktop", {}).get("sessionId", 0) > 0
            and status.get("desktop", {}).get("explorerCount", 0) > 0
            and status.get("webView2", {}).get("after")
            and status.get("lifecycle") == {"result": "pass", "exitCode": 0}
            and life.get("result") == "pass"
            and life.get("mode") == "upgrade" and life.get("source") == sha
            and life.get("pythonArch") == "AMD64"
            and life.get("platform", "").startswith(f"Windows-{target}-10.0.")
            and list(x.get("name") for x in steps) == STEPS
            and all(x.get("result") == "pass" for x in steps)
            and SCREENS.issubset(report["screenshots"]))


def main():
    env = os.environ
    sha, target = env["HAVEN_APPLICATION_COMMIT"], env["TARGET_WINDOWS"]
    if not re.fullmatch("[a-f0-9]{40}", sha) or target not in ("10", "11"):
        raise ValueError("Invalid request")
    temp = Path(env["RUNNER_TEMP"])
    source, proof = temp / "haven-guest/out/HavenResults", temp / "haven-desktop"
    proof.mkdir(exist_ok=True)
    stage = proof / "stage.txt"
    report = {"target": target, "application": sha, "packages": env["PACKAGE_RUN"],
              "stage": stage.read_text().strip() if stage.exists() else "no-inputs",
              "guest": None, "lifecycle": None, "screenshots": []}
    passed = False
    try:
        report["guest"] = transfer(source, proof, "status.json")
        report["lifecycle"] = transfer(source, proof, "lifecycle.json")
        for name in sorted(SCREENS | {"failure"}):
            if transfer(source, proof, f"{name}.png"):
                report["screenshots"].append(name)
        passed = validate(report, sha, target)
    except (OSError, ValueError, TypeError, AttributeError) as exc:
        report["error"] = type(exc).__name__
    report["validated"] = passed
    summary = json.dumps(report, ensure_ascii=False, indent=2)
    (proof / "validation.json").write_text(summary, "utf-8")
    payload = {"name": f"Windows desktop upgrade ({target}, X64)", "head_sha": sha,
               "details_url": env["GITHUB_SERVER_URL"] + "/" + env["GITHUB_REPOSITORY"] + "/actions/runs/" + env["GITHUB_RUN_ID"],
               "status": "completed", "conclusion": "success" if passed else "failure",
               "output": {"title": "Verified native desktop upgrade" if passed else "Desktop validation incomplete",
                          "summary": "```json\n" + summary[:50000] + "\n```"}}
    subprocess.run(["gh", "api", "--method", "POST", "repos/" + env["GITHUB_REPOSITORY"] + "/check-runs",
                    "--input", "-"], text=True, input=json.dumps(payload), stdout=subprocess.DEVNULL, check=True)
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())

import copy
import unittest
from pathlib import Path
import tempfile

from collect import SCREENS, STEPS, transfer, validate
from prepare import verify


class DesktopEvidence(unittest.TestCase):
    def setUp(self):
        self.sha = "a" * 40
        self.report = {"guest": {"result": "pass", "completed": True, "source": self.sha,
                                 "expectedWindowsMajor": "10", "webView2": {"after": ["123.0.0.1"]},
                                 "lifecycle": {"result": "pass", "exitCode": 0},
                                 "desktop": {"sessionId": 1, "explorerCount": 1},
                                 "os": {"osBuild": "19045.2006", "architecture": "x64",
                                        "processorArchitecture": "AMD64", "editionId": "EnterpriseEval"}},
                       "screenshots": list(SCREENS),
                       "lifecycle": {"mode": "upgrade", "source": self.sha, "result": "pass",
                                     "pythonArch": "AMD64", "platform": "Windows-10-10.0.19045-SP0",
                                     "steps": [{"name": name, "result": "pass"} for name in STEPS]}}

    def test_checks_actual_desktop_and_complete_run(self):
        self.assertTrue(validate(self.report, self.sha, "10"))
        self.assertFalse(validate(self.report, self.sha, "11"))
        self.assertFalse(validate(self.report, "b"*40, "10"))
        for field, value in (("pythonArch", "ARM64"), ("platform", "Windows-2025Server-10.0.26100-SP0"),
                             ("mode", "reinstall"), ("steps", []), ("result", "fail")):
            other = copy.deepcopy(self.report)
            other["lifecycle"][field] = value
            self.assertFalse(validate(other, self.sha, "10"))
        self.report["lifecycle"]["steps"][1]["result"] = "fail"
        self.assertFalse(validate(self.report, self.sha, "10"))

    def test_rejects_missing_screens_and_errors(self):
        report = self.report
        report["guest"]["result"] = "fail"
        self.assertFalse(validate(report, self.sha, "10"))
        report["guest"]["result"] = "pass"
        report["screenshots"].pop()
        self.assertFalse(validate(report, self.sha, "10"))

    def test_no_external_or_forged_artifacts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "in"
            source.mkdir()
            bad = root / "invalid"
            bad.write_text("{}")
            (source / "status.json").symlink_to(bad)
            self.assertIsNone(transfer(source, root, "status.json"))
            (source / "failure.png").write_text("invalid")
            self.assertIsNone(transfer(source, root, "failure.png"))
            with self.assertRaises(ValueError):
                verify(bad, "0" * 64)
            self.assertEqual(set(root.iterdir()), {bad, source})


if __name__ == "__main__":
    unittest.main()

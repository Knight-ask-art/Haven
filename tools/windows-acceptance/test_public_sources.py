import json
import unittest
from types import SimpleNamespace

from public_sources import CHECKS, diagnostic_index, record


class ProviderReportTests(unittest.TestCase):
    def test_success_requires_the_one_named_test(self):
        name = CHECKS[0]
        good = f"test {name} ... ok\ntest result: ok. 1 passed; 0 failed; 0 ignored"
        self.assertEqual(record(name, SimpleNamespace(returncode=0, stdout=good))["result"], "pass")
        for text in ("running 0 tests", good.replace(name, "other"), good.replace("1 passed", "0 passed")):
            self.assertEqual(record(name, SimpleNamespace(returncode=0, stdout=text))["result"], "fail")

    def test_does_not_publish_remote_body_or_query(self):
        text = 'panicked at chapter.rs:14:2: AppError { code: "SOURCE_UNAVAILABLE", kind: Network, message: "http://test/?secret=data" }'
        row = record(CHECKS[0], SimpleNamespace(returncode=101, stdout=text))
        self.assertEqual(row["locations"], ["chapter.rs:14:2"])
        self.assertEqual(row["errorCodes"], ["SOURCE_UNAVAILABLE"])
        self.assertNotIn("secret", json.dumps(row))

    def test_only_known_pipeline_sources_and_repository_locations_are_published(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "online_sources.rs").write_text('one\nsecurity_denied("正文来源主机不在允许范围")', "utf-8")
            index = diagnostic_index(root)
        text = ("kuaikan normal import: [SECURITY_POLICY_DENIED] 正文来源主机不在允许范围\n"
                'message: "unknown private value"\n'
                "malicious normal import: [BAD] private value")
        row = record(CHECKS[3], SimpleNamespace(returncode=101, stdout=text), index)
        self.assertEqual(row["importSource"], "kuaikan")
        self.assertEqual(row["errorOrigins"], ["online_sources.rs:2"])
        self.assertEqual(row["errorCodes"], ["SECURITY_POLICY_DENIED"])
        self.assertNotIn("private", json.dumps(row))
        self.assertNotIn("正文来源", json.dumps(row, ensure_ascii=False))

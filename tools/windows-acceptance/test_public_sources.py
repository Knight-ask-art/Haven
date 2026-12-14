import json
import unittest
from types import SimpleNamespace

from public_sources import CHECKS, record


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

import importlib.util
from pathlib import Path
import unittest


LIFECYCLE = Path(__file__).with_name("lifecycle.py")
SPEC = importlib.util.spec_from_file_location("haven_lifecycle", LIFECYCLE)
LIFECYCLE_MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(LIFECYCLE_MODULE)


def stable_samples(memory_growth=0, handle_growth=0, cpu_tail=0.05):
    result = []
    for tick in range(241):
        seconds = tick * 30
        stable_tick = max(0, tick - 20)
        if tick >= 231:
            cpu = cpu_tail
        else:
            cpu = 0.05
        result.append({"seconds": seconds,
                       "treePrivateBytes": 500_000_000 + (memory_growth if stable_tick >= 201 else 0),
                       "treeHandles": 1000 + (handle_growth if stable_tick >= 201 else 0),
                       "treeCpuCores": cpu})
    return result


class ActiveSoakTrendTests(unittest.TestCase):
    def test_versioned_progress_is_bound_to_the_resource_and_every_64k_block(self):
        identity = "0196f0d2-0000-7000-8000-000000000101"
        original = b"a" * 65536 + b"b"
        calculate = LIFECYCLE_MODULE.pdf_content_version
        version = calculate(identity, original)
        self.assertEqual(version, "pdfv1-dc1581eb65143ad8ec874754aa6c0ebf32ddbf7559e7f3a7fa04bad61d01dde9")
        self.assertNotEqual(version, calculate(identity, original[:-1] + b"c"))
        self.assertNotEqual(version, calculate(identity[:-1] + "2", original))
        legacy = LIFECYCLE_MODULE.active_pdf_locator(1)["data"]
        self.assertIsNone(legacy["y"])
        self.assertNotIn("content_version", legacy)
        current = LIFECYCLE_MODULE.active_pdf_locator(1, version)["data"]
        self.assertEqual(current, {**legacy, "content_version": version, "x": 0, "y": 0})

    def test_active_soak_is_separate_from_original_idle_soak(self):
        self.assertIn("soak", LIFECYCLE_MODULE.SCENARIOS)
        self.assertIn("soak-active", LIFECYCLE_MODULE.SCENARIOS)
        self.assertEqual(LIFECYCLE_MODULE.ACTIVE_SOAK_SECONDS, 7200)
        self.assertEqual(LIFECYCLE_MODULE.ACTIVE_SOAK_INTERVAL_SECONDS, 30)

    def test_first_cpu_sample_has_no_interval_and_helper_exit_is_not_negative_cpu(self):
        rate = LIFECYCLE_MODULE.sample_cpu_rate
        self.assertIsNone(rate({(10, 0): 5}, None, 5, None))
        previous = {(10, 0): 5, (11, 0): 1000}
        self.assertEqual(rate({(10, 0): 8}, previous, 35, 5), 0.1)
        self.assertEqual(rate({(10, 0): 8, (11, 9): 3}, previous, 35, 5), 0.2)
        with self.assertRaises(AssertionError):
            rate({}, {}, 5, 5)

    def test_each_raster_page_requires_its_own_new_text_anchor(self):
        first, second = map(LIFECYCLE_MODULE.active_pdf_locator, (1, 2))
        self.assertEqual(first["data"]["text_anchor"]["exact"], "Haven Upgrade Page 1")
        self.assertEqual(second["data"]["text_anchor"]["exact"], "Haven Upgrade Page 2")
        self.assertEqual(second["data"]["page_index"], 1)
        first["data"]["page_index"] = 1
        self.assertNotEqual(first, second)
        second["data"]["text_anchor"] = None
        self.assertNotEqual(LIFECYCLE_MODULE.active_pdf_locator(2), second)

    def test_stable_period_with_bounded_jitter_passes(self):
        result = LIFECYCLE_MODULE.active_soak_trend(stable_samples(memory_growth=64_000_000,
                                                                   handle_growth=100))
        self.assertEqual(result["failures"], [])
        self.assertEqual(result["stableSamples"], 221)

    def test_sustained_private_memory_growth_fails(self):
        result = LIFECYCLE_MODULE.active_soak_trend(stable_samples(memory_growth=200_000_000))
        self.assertTrue(any("memory" in failure for failure in result["failures"]))

    def test_sustained_handle_growth_fails(self):
        result = LIFECYCLE_MODULE.active_soak_trend(stable_samples(handle_growth=600))
        self.assertTrue(any("handles" in failure for failure in result["failures"]))

    def test_sustained_near_machine_saturation_fails(self):
        result = LIFECYCLE_MODULE.active_soak_trend(stable_samples(cpu_tail=0.9))
        self.assertTrue(any("CPU" in failure for failure in result["failures"]))

    def test_incomplete_post_warmup_duration_fails(self):
        with self.assertRaises(AssertionError):
            LIFECYCLE_MODULE.active_soak_trend(stable_samples()[:100])


if __name__ == "__main__":
    unittest.main()

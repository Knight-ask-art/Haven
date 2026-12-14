import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from storage_ui import offline


class StorageSafetyTests(unittest.TestCase):
    def test_directory_offline_cycle_restores_fixture_on_ui_failure(self):
        with TemporaryDirectory() as directory:
            root = Path(directory) / "中文 合成目录"
            root.mkdir()
            source = root / "fixture.pdf"
            source.write_bytes(b"synthetic")
            session = SimpleNamespace(fixture=source, temp=Path(directory))
            with self.assertRaisesRegex(RuntimeError, "expected"):
                with offline(session):
                    self.assertFalse(root.exists())
                    raise RuntimeError("expected")
            self.assertEqual(source.read_bytes(), b"synthetic")
            self.assertFalse(root.with_name(root.name + "-offline").exists())

    def test_cannot_rename_a_folder_containing_unmanaged_data(self):
        with TemporaryDirectory() as directory:
            root = Path(directory) / "test"
            root.mkdir()
            pdf = root / "fixture.pdf"
            pdf.write_bytes(b"synthetic")
            (root / "other").write_bytes(b"unrelated")
            with self.assertRaisesRegex(ValueError, "non-fixture"):
                with offline(SimpleNamespace(fixture=pdf, temp=Path(directory))):
                    self.fail("unsafe rename")
            self.assertEqual((root / "other").read_bytes(), b"unrelated")

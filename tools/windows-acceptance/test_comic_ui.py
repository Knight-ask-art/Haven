import io
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace

from comic_ui import create_fixture


class ComicFixtureTests(unittest.TestCase):
    def test_fixture_is_a_valid_distinct_three_page_cbz(self):
        with tempfile.TemporaryDirectory() as temp:
            session = SimpleNamespace(fixture=Path(temp) / "input.cbz")
            result = create_fixture(session)
            self.assertTrue(result.is_file())
            self.assertEqual(result.suffix, ".cbz")
            with zipfile.ZipFile(result) as archive:
                self.assertEqual(archive.namelist(), ["01.png", "02.png", "03.png"])
                self.assertEqual(len({archive.read(name) for name in archive.namelist()}), 3)

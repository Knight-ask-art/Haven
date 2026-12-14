import importlib.util
from pathlib import Path
import tempfile
import unittest

MODULE = Path(__file__).parent / "player_ui.py"
spec = importlib.util.spec_from_file_location("player_ui", MODULE)
player_ui = importlib.util.module_from_spec(spec)
spec.loader.exec_module(player_ui)


class FixtureTests(unittest.TestCase):
    def test_creates_one_synthetic_mp4_in_empty_fixture_parent(self):
        with tempfile.TemporaryDirectory() as td:
            parent = Path(td) / "fixture"
            parent.mkdir()
            session = type("Session", (), {"fixture": parent / "unused.mp4"})()
            result = player_ui.create_fixture(session)
            self.assertEqual(result.name, "Haven Player Fixture.mp4")
            self.assertEqual(list(parent.iterdir()), [result])
            self.assertGreater(result.stat().st_size, 1000)
            with self.assertRaises(FileExistsError):
                player_ui.create_fixture(session)


if __name__ == "__main__":
    unittest.main()

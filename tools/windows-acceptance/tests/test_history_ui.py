import importlib.util
from pathlib import Path
import unittest
MODULE=Path(__file__).parents[1]/"history_ui.py"
spec=importlib.util.spec_from_file_location("history_ui",MODULE)
history_ui=importlib.util.module_from_spec(spec); spec.loader.exec_module(history_ui)
class HistoryUiTests(unittest.TestCase):
    def test_count_reads_history_count(self):
        import sqlite3, tempfile
        with tempfile.TemporaryDirectory() as td:
            db=Path(td)/"x.db"
            from contextlib import closing
            with closing(sqlite3.connect(db)) as con, con:
                con.execute("create table history_entries(id text)")
                con.executemany("insert into history_entries values(?)",[("a",),("b",)])
            self.assertEqual(history_ui._count(db),2)
    def test_seed_ties_page_boundary_and_rejects_foreign_rows(self):
        import sqlite3, tempfile
        from contextlib import closing
        with tempfile.TemporaryDirectory() as td:
            db = Path(td) / "测试 #2.db"
            with closing(sqlite3.connect(db)) as con:
                con.executescript("""
                CREATE TABLE history_entries(id TEXT PRIMARY KEY,media_item_id TEXT UNIQUE,work_id TEXT,edition_id TEXT,
                    locator_json TEXT,started_at INTEGER,last_active_at INTEGER);
                CREATE TABLE media_items(id TEXT,edition_id TEXT);
                CREATE TABLE editions(id TEXT,work_id TEXT);
                CREATE TABLE resources(media_item_id TEXT,mime_type TEXT);
                """)
                for i in range(205):
                    con.execute("INSERT INTO media_items VALUES (?,?)", (f"m{i}", f"e{i}"))
                    con.execute("INSERT INTO editions VALUES (?,?)", (f"e{i}", f"w{i}"))
                    con.execute("INSERT INTO resources VALUES (?,'application/pdf')", (f"m{i}",))
                con.commit()
            ids = history_ui._seed(db, 200, [])
            with self.assertRaises(AssertionError):
                history_ui._seed(db, 205, [])
            self.assertEqual(history_ui._rows(db), ids)
            ids = history_ui._seed(db, 205, ids)
            with closing(sqlite3.connect(db)) as con:
                times = con.execute("SELECT DISTINCT last_active_at FROM history_entries WHERE id IN (?,?)",
                                    ids[199:201]).fetchall()
            self.assertEqual(len(ids), 205)
            self.assertEqual(len(times), 1)
            self.assertGreater(ids[199], ids[200])

    def test_page_marker_is_exact_and_visible(self):
        class Item:
            def __init__(self,text): self.text=text
            def window_text(self): return self.text
            def is_visible(self): return True
        class S:
            window=type("W",(),{"descendants":lambda self:[Item("第 2 页")]})()
        self.assertIsNotNone(history_ui._page_visible(S(),2))
        self.assertIsNone(history_ui._page_visible(S(),1))
if __name__=="__main__": unittest.main()

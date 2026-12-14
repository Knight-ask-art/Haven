"""E01/E02 and #71.3 against the installed WebView, with disposable data."""
from __future__ import annotations

from contextlib import closing
import hashlib
import json
from pathlib import Path
import sqlite3
import time
import uuid


def _rows(path):
    with closing(sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)) as db:
        return [r[0] for r in db.execute("SELECT id FROM history_entries ORDER BY last_active_at DESC, id DESC")]


def _count(path):
    with closing(sqlite3.connect(Path(path).resolve().as_uri() + "?mode=ro", uri=True)) as db:
        return db.execute("SELECT count(*) FROM history_entries").fetchone()[0]


def _seed(db_path, amount, expected_ids):
    """Only replace rows known to this run, with foreign keys active and Haven closed."""
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE")
        if {r[0] for r in db.execute("SELECT id FROM history_entries")} != set(expected_ids):
            raise AssertionError("refusing a history profile not seeded by this run")
        refs = db.execute("""SELECT m.id,e.work_id,m.edition_id FROM media_items m
                     JOIN editions e ON e.id=m.edition_id JOIN resources r ON r.media_item_id=m.id
                     WHERE r.mime_type='application/pdf' ORDER BY m.id""").fetchall()
        if len(refs) != 205 or len({ref[0] for ref in refs}) != 205:
            raise AssertionError("expected 205 distinct imported PDF media items")
        db.executemany("DELETE FROM history_entries WHERE id=?", [(i,) for i in expected_ids])
        now = int(time.time() * 1000)
        # Deliberately tie timestamps at the page boundary (indices 199, 200).
        for i in range(amount):
            locator = json.dumps({"version": 1, "kind": "pdf", "data": {
                "page_index": i % 3, "x": None, "y": None, "zoom": 1.0, "text_anchor": None}})
            stamp = now - ((i + 1) // 2) * 1000
            db.execute("""INSERT INTO history_entries(id,media_item_id,work_id,edition_id,
                     locator_json,started_at,last_active_at) VALUES(?,?,?,?,?,?,?)""",
                       (str(uuid.uuid4()), *refs[i], locator, stamp, stamp))
        if db.execute("PRAGMA foreign_key_check").fetchall():
            raise AssertionError("synthetic history has a broken relationship")
    return _rows(db_path)


def _page_visible(session, page):
    items = session.window.descendants()
    expected = f"第{page}页"
    for i, item in enumerate(items):
        if not item.is_visible() or not item.window_text().strip().startswith("第"):
            continue
        # React inserts the page number between two static text nodes.
        for count in (1, 2, 3):
            parts = items[i:i+count]
            if all(p.is_visible() for p in parts) and "".join(p.window_text().strip() for p in parts) \
                    .replace(" ", "") == expected:
                return item
    return None


def _buttons(session, prefix):
    # Off-screen cards are still in the accessibility tree. Never interpret
    # the number fitting the current screen as the number of records loaded.
    return [item for item in session.window.descendants(control_type="Button")
            if item.window_text().startswith(prefix)]


def _goto_history(session):
    session.activate("足迹", "Hyperlink")
    session.activate("查看我的浏览记录", "Hyperlink", prefix=True)


def run(session):
    from lifecycle import require, wait
    checks = {}

    def cards(amount):
        def read():
            rows = _buttons(session, "删除历史记录 ")
            return rows if len(rows) == amount and all("Haven Upgrade" in r.window_text() for r in rows) else None
        return wait(read, f"history did not show exactly {amount} synthetic entries", 55)

    def go_to_second(amount):
        cards(200)
        next_page = session.control("下一页", "Button")
        next_page.set_focus()
        wait(lambda: _page_visible(session, 1), "no page 1 navigation")
        session.activate("下一页")
        buttons = cards(amount)
        require(_page_visible(session, 2), "page 2 did not open")
        require(not any(b.is_enabled() for b in _buttons(session, "下一页")), "unexpected third page")
        return buttons

    session.close()
    ids = _seed(session.db, 200, [])
    require(len(ids) == _count(session.db) == 200, "invalid initial history size")
    session.launch("history-200-start")
    _goto_history(session)
    cards(200)
    require(not _buttons(session, "下一页") and not _page_visible(session, 2),
            "exactly 200 records offered a phantom next page")
    session.screenshot("history-exactly-200")
    checks["E01"] = {"rows": len(ids), "cards": 200, "nextPageAbsent": True}
    session.close()

    ids = _seed(session.db, 205, ids)
    require(len(ids) == _count(session.db) == 205, "invalid overflow history size")
    session.launch("history-205-start")
    _goto_history(session)
    buttons = go_to_second(5)
    session.screenshot("history-five-on-second-page")
    buttons[0].set_focus()
    buttons[0].invoke()
    wait(lambda: _count(session.db) == 204, "delete did not remove one row")
    cards(4)
    after = _rows(session.db)
    require(after == ids[:200] + ids[201:], "deleted the wrong row across a cursor boundary")
    session.screenshot("history-after-delete")
    checks["delete"] = {"before": 205, "after": 204, "removedRank": 201, "otherRowsUnchanged": True}
    session.close()
    session.launch("history-restart")
    _goto_history(session)
    go_to_second(4)
    require(_rows(session.db) == after, "deleted row or changed ordering after restart")
    session.screenshot("history-restart-second-page")
    session.activate("上一页")
    cards(200)
    session.control("下一页", "Button").set_focus()
    wait(lambda: _page_visible(session, 1), "failed to return to the first page")
    checks["restart"] = {"rows": 204, "pageSizes": [200, 4],
                         "orderedIdsSha256": hashlib.sha256("".join(after).encode()).hexdigest()}
    return checks

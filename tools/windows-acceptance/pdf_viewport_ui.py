"""C31. Compare a real WebView2 canvas position before and after a new process."""
from __future__ import annotations
import ctypes
import hashlib
import json
import time


def run(session):
    from lifecycle import pdf_content_version, require, rowset, wait
    from pywinauto import mouse

    def canvas():
        return next((x for x in session.window.descendants()
                     if x.window_text() == "PDF 第 1 页" and x.is_visible()), None)

    def bounds():
        item = canvas()
        if not item:
            return None
        r = item.rectangle()
        doc = session.control("app", "Document").rectangle()
        return [r.left - doc.left, r.top - doc.top, r.width(), r.height()]

    def open_book():
        session.activate("媒体库", "Hyperlink")
        card = wait(lambda: next((x for x in session.window.descendants(control_type="Button")
                                  if "Haven Upgrade" in x.window_text()), None), "no imported PDF card")
        card.set_focus()
        card.invoke()
        start = wait(lambda: next((x for x in session.window.descendants(control_type="Button")
                                    if x.window_text() in ("开始", "打开", "继续") and x.is_enabled()), None),
                     "missing primary action")
        start.set_focus()
        start.invoke()
        session.pdf_page_image(1, 45)

    def progress():
        rows = rowset(session.db, "SELECT locator_json FROM progress")
        if not rows:
            return None
        require(len(rows) == 1, "expected one synthetic progress row")
        locator = json.loads(rows[0][0])
        require(locator["version"] == 1 and locator["kind"] == "pdf", "unexpected locator type")
        return locator["data"]

    def at_zoom():
        # WebView2 may expose the numeral and percent sign as adjacent UIA
        # runs. They must be the label between the two zoom controls.
        names = [e.window_text().strip() for e in session.window.descendants()]
        if "缩小 PDF" not in names or "放大 PDF" not in names:
            return False
        return "".join(names[names.index("缩小 PDF") + 1:names.index("放大 PDF")]) == "250%"

    resources = rowset(session.db, "SELECT id FROM resources WHERE mime_type='application/pdf'")
    require(len(resources) == 1, "expected one synthetic PDF")
    version = pdf_content_version(resources[0][0], session.fixture.read_bytes())
    open_book()
    for _ in range(15):
        session.activate("放大 PDF")
    wait(at_zoom, "zoom did not reach 250%")
    session.pdf_page_image(1, 30)
    time.sleep(0.5)
    before = bounds()
    session.screenshot("C31-zoom-before-scroll")
    doc = session.control("app", "Document").rectangle()
    require(ctypes.windll.user32.GetForegroundWindow() == session.window.handle, "no foreground access")
    point = (doc.left + doc.width() // 2, doc.top + doc.height() // 2)
    mouse.scroll(coords=point, wheel_dist=-4)

    def moved():
        now = bounds()
        return now if now and now[1] < before[1] - 120 else None

    scrolled = wait(moved, "wheel did not move the canvas")
    time.sleep(0.6)
    scrolled = bounds()
    session.screenshot("C31-before-close")
    # Close via the window manager, before the ordinary five-second debounce.
    session.close()
    saved = progress()
    require(saved and saved.get("content_version") == version, f"wrong content version: {saved}")
    require(saved["page_index"] == 0 and abs(saved["zoom"] - 2.5) < 0.001 and
            0.0 < saved["y"] <= 1.0 and 0.0 <= saved["x"] <= 1.0, f"scroll not saved on close: {saved}")
    session.launch("C31-relaunch")
    open_book()
    wait(at_zoom, "zoom was not restored")
    def restored():
        now = bounds()
        return now if now and all(abs(x - y) <= 3 for x, y in zip(now, scrolled)) else None
    try:
        final = wait(restored, "saved canvas position did not reappear", 15)
    except TimeoutError as exc:
        raise AssertionError(f"expected canvas {scrolled}, got {bounds()}, locator {saved}") from exc
    bitmap = session.pdf_page_image(1)
    session.screenshot("C31-restored")
    return {"before": before, "scrolled": scrolled, "restored": final, "verifiedVersion": version,
            "locator": saved, "restoredRasterSha256": hashlib.sha256(bitmap.tobytes()).hexdigest()}

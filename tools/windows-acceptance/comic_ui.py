from __future__ import annotations

import hashlib
import io
import json
import zipfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont


def create_fixture(session) -> Path:
    """Create a deterministic, visibly distinct three-page CBZ in fixture parent."""
    target = Path(session.fixture.parent) / "Haven Comic UI 验收.cbz"
    target.parent.mkdir(parents=True, exist_ok=True)
    font = ImageFont.load_default()
    with zipfile.ZipFile(target, "x", compression=zipfile.ZIP_DEFLATED) as archive:
        for n, color in ((1, (225, 45, 55)), (2, (32, 145, 85)), (3, (45, 85, 215))):
            image = Image.new("RGB", (720, 960), color)
            draw = ImageDraw.Draw(image)
            draw.rectangle((35, 35, 685, 925), outline="white", width=12)
            draw.text((90, 250), f"HAVEN COMIC PAGE {n}", fill="white", font=font, stroke_width=1)
            draw.ellipse((220, 390, 500, 670), fill=(245, 205, 55), outline="white", width=8)
            stream = io.BytesIO()
            image.save(stream, "PNG")
            archive.writestr(f"{n:02}.png", stream.getvalue())
    return target


def run(session):
    from lifecycle import require, rowset, wait
    from PIL import ImageGrab

    def open_book():
        session.activate("媒体库", "Hyperlink")
        card = wait(lambda: next((e for e in session.window.descendants(control_type="Button")
                                  if "Haven Comic UI" in e.window_text()), None), "comic card missing")
        card.set_focus()
        card.invoke()
        action = wait(lambda: next((e for e in session.window.descendants(control_type="Button")
                                    if e.window_text() in ("开始", "打开", "继续") and e.is_enabled()), None),
                      "comic detail did not open")
        action.set_focus()
        action.invoke()

    def rendered(number):
        target = (225, 45, 55) if number == 1 else (32, 145, 85)
        item = next((e for e in session.window.descendants(control_type="Image")
                     if e.is_visible() and e.window_text() == f"第 {number} 页"), None)
        if not item:
            return None
        rect = item.rectangle()
        if rect.width() < 100 or rect.height() < 100:
            return None
        image = ImageGrab.grab(bbox=(rect.left, rect.top, rect.right, rect.bottom)).convert("RGB")
        pixels = list(image.resize((32, 32)).getdata())
        matched = sum(all(abs(a-b) < 16 for a, b in zip(p, target)) for p in pixels)
        if matched < 200:
            return None
        return {"bounds": [rect.left, rect.top, rect.width(), rect.height()], "matchedPixelsOf1024": matched,
                "imageSha256": hashlib.sha256(image.tobytes()).hexdigest()}

    def position(table):
        condition = " WHERE marker_type='bookmark' AND deleted_at IS NULL" if table == "markers" else ""
        rows = rowset(session.db, "SELECT locator_json FROM " + table + condition)
        if len(rows) != 1:
            return None
        loc = json.loads(rows[0][0])
        return loc["kind"] == "comic" and loc["data"]["page_index"] == 1

    open_book()
    first = wait(lambda: rendered(1), "page 1 did not paint the expected red image", 40)
    session.screenshot("comic-page-1")
    session.activate("下一页", prefix=True)
    second = wait(lambda: rendered(2), "page 2 did not paint the expected green image")
    session.screenshot("comic-page-2")
    session.activate("上一页", prefix=True)
    wait(lambda: rendered(1), "previous page did not return to page 1")
    session.activate("下一页", prefix=True)
    wait(lambda: rendered(2), "page 2 was not rendered a second time")
    session.activate("添加书签")
    wait(lambda: position("markers") and position("progress"), "missing page 2 bookmark or progress")
    session.screenshot("comic-bookmark")
    session.close()
    session.launch("comic-relaunch")
    open_book()
    restored = wait(lambda: rendered(2), "comic reader did not resume page 2", 40)
    session.control("取消书签", "Button")
    require(position("markers") and position("progress"), "persisted comic records changed")
    session.screenshot("comic-resumed")
    return {"first": first, "second": second, "restored": restored, "bookmarkPage": 2, "progressPage": 2}

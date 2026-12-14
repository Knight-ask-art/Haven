"""Real UIA acceptance for the installed video player."""
from __future__ import annotations

import ctypes
import json
import os
import subprocess
import time


def create_fixture(session):
    """Create one deterministic, short synthetic video in the empty fixture parent."""
    from pathlib import Path

    parent = Path(session.fixture).parent
    parent.mkdir(parents=True, exist_ok=True)
    if any(parent.iterdir()):
        raise FileExistsError(f"fixture directory is not empty: {parent}")
    path = parent / "Haven Player Fixture.mp4"
    subprocess.run([
        os.environ.get("HAVEN_FFMPEG", "ffmpeg"), "-nostdin", "-n", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=24",
        "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000", "-t", "45",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart",
        str(path),
    ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=60)
    return path


def run(session):
    from lifecycle import require, rowset, wait
    from pywinauto import mouse
    from pywinauto.keyboard import send_keys

    def pointer():
        rect = session.window.rectangle()
        require(ctypes.windll.user32.GetForegroundWindow() == session.window.handle, "player lacks foreground")
        mouse.move(coords=(rect.left + rect.width() // 2, rect.top + rect.height() - 42))

    def buttons():
        return [x for x in session.window.descendants(control_type="Button") if x.is_enabled() and x.is_visible()]

    def open_video():
        session.activate("媒体库", "Hyperlink")
        card = wait(lambda: next((e for e in buttons() if "Haven Player Fixture" in e.window_text()), None),
                    "video card absent from library")
        card.set_focus()
        card.invoke()
        primary = wait(lambda: next((e for e in buttons() if e.window_text() in ("播放", "开始", "打开", "继续")),
                                    None), "video has no primary action")
        primary.set_focus()
        primary.invoke()
        pointer()
        session.control("播放进度", "Slider")
        # Do not toggle playback during the startup transition from metadata
        # to autoplay. Exercise a trusted keyboard gesture if explicitly paused.
        wait(lambda: any(e.window_text() == "00:45" for e in session.window.descendants(control_type="Text")),
             "duration never became available")
        time.sleep(.5)
        pointer()
        play_pause = wait(lambda: next((e for e in buttons() if e.window_text() in ("播放", "暂停")), None),
                          "play/pause control absent")
        if play_pause.window_text() == "播放":
            play_pause.set_focus()
            wait(play_pause.has_keyboard_focus, "play button never received keyboard focus")
            send_keys("{SPACE}", pause=.05, vk_packet=False)
        session.control("暂停", "Button")

    def markers():
        return rowset(session.db, "SELECT id,locator_json FROM markers WHERE marker_type='bookmark' AND deleted_at IS NULL")

    def position(row):
        loc = json.loads(row[1])
        require(loc["kind"] == "video", "wrong video marker type")
        return loc["data"]["position_ms"]

    def seek_forward():
        timeline = session.control("播放进度", "Slider")
        timeline.set_focus()
        wait(timeline.has_keyboard_focus, "timeline did not receive focus")
        require(ctypes.windll.user32.GetForegroundWindow() == session.window.handle, "no keyboard foreground")
        send_keys("{RIGHT}", pause=.05, vk_packet=False)

    open_video()
    time.sleep(1.3)
    pointer()
    session.screenshot("player-playing")
    session.activate("暂停")
    session.control("播放", "Button")
    session.screenshot("player-paused")
    session.activate("在当前时间添加书签")
    first = wait(lambda: markers(), "bookmark was not written")
    require(len(first) == 1 and 0 < position(first[0]) < 45000, "invalid initial position")
    session.control("删除当前时间书签", "Button")
    session.screenshot("player-bookmark")
    seek_forward()
    session.control("在当前时间添加书签", "Button")
    session.activate("在当前时间添加书签")
    wait(lambda: len(markers()) == 2, "second bookmark was not saved")
    rows = markers()
    times = sorted(position(row) for row in rows)
    require(abs(times[1] - times[0] - 5000) <= 250, "keyboard seek did not move five seconds")
    session.screenshot("player-seek")
    session.activate("删除当前时间书签")
    wait(lambda: markers() == first, "deletion removed the wrong time bookmark")
    session.activate("退出播放器")
    session.control("媒体库", "Hyperlink")
    session.close()
    session.launch("player-bookmark-relaunch")
    require(markers() == first, "marker state did not survive restart")
    open_video()
    pointer()
    session.activate("暂停")
    session.screenshot("player-reopened")
    return {"playPause": True, "bookmarkTimesMs": times, "deleteSecondOnly": True,
            "restartMarkerMs": position(markers()[0]), "durationSeconds": 45}

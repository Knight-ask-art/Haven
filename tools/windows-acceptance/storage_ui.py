"""Real UIA rescans and same-name binding selection in a synthetic profile."""
from __future__ import annotations

from contextlib import contextmanager


@contextmanager
def offline(session):
    """Exercise an unavailable folder without touching a drive or its mount."""
    parent = session.fixture.parent
    parked = parent.with_name(parent.name + "-offline")
    if (not parent.is_relative_to(session.temp) or parent.parent != session.temp
            or not session.fixture.is_file() or session.fixture.is_symlink()
            or not parent.resolve().is_relative_to(session.temp.resolve()) or parent.is_symlink()
            or list(parent.iterdir()) != [session.fixture] or parked.exists() or parked.is_symlink()):
        raise ValueError("refusing to rename a non-fixture folder")
    parent.rename(parked)
    try:
        yield
    finally:
        if parent.exists():
            raise AssertionError("the original path was recreated; will not overwrite it")
        parked.rename(parent)


def run(session):
    from lifecycle import digest, require, rowset, wait
    from native_picker import drive_folder

    def controls(kind):
        return session.window.descendants(control_type=kind)

    def has(text):
        return any(text in e.window_text() for e in session.window.descendants())

    def removal_warning():
        option = next((x for x in controls("Button") if x.window_text() == "选择目录并核对后移除"), None)
        if not option or not any(x.window_text() == f"确认移除本地目录 {code}" for x in controls("Group")):
            return False
        # WebView2 can expose static text inside a table via TextPattern or
        # the confirmation button's accessible description, not as Text nodes.
        evidence = [option.element_info.element.CurrentHelpText or ""]
        from pywinauto.uia_defines import NoPatternInterfaceError
        try:
            evidence.append(session.control("app", "Document").iface_text.DocumentRange.GetText(-1))
        except NoPatternInterfaceError:
            pass
        evidence.extend(e.window_text() for e in session.window.descendants())
        return any("在线移除会打开系统目录选择器" in text for text in evidence) and any(
            "收藏、书签、进度及历史" in text for text in evidence)

    def bindings():
        return rowset(session.db, "SELECT id, display_name, status, root_ref FROM storage_locations ORDER BY id")

    def resources():
        return rowset(session.db, "SELECT id, media_item_id FROM resources ORDER BY id")

    def picker(folder):
        pane = session.desktop.window(process=session.process.pid, class_name="#32770", visible_only=True)
        pane.wait("visible", timeout=25)
        return drive_folder(pane.wrapper_object(), session.process.pid, folder)

    def menu(name):
        option = wait(lambda: next((e for e in controls("Button")
                                     if name in e.window_text() and e.window_text().endswith("的更多操作")
                                     and e.is_visible()), None), "no storage actions for synthetic binding")
        session.activate_control(option)
        session.control("移除绑定", "Button")

    original = bindings()
    require(len(original) == 1 and original[0][2] == "connected", "one online test directory required")
    location_id, label, _, root = original[0]
    imported = resources()
    require(len(imported) == 1, "expected a single test resource")
    sha = digest(session.fixture)
    session.activate("更多")
    session.activate("设置", "Hyperlink")
    session.activate("存储", prefix=True)
    session.control("扫描", "Button")
    with offline(session):
        session.activate("扫描")
        wait(lambda: bindings()[0][2] == "missing" and has("暂不可访问"), "offline state absent", 45)
        session.control("重试扫描", "Button")
        session.screenshot("B04-unavailable")
    session.activate("重试扫描")
    wait(lambda: bindings() == original and has("可用"), "manual rescan did not restore the location", 45)
    session.control("扫描", "Button")
    require(resources() == imported and digest(session.fixture) == sha, "recovery changed imported identities")
    session.screenshot("B04-restored")

    second = session.temp / "独立测试路径" / session.fixture.parent.name
    second.mkdir(parents=True, exist_ok=False)
    session.activate("添加本地目录")
    picker(second)
    wait(lambda: len(bindings()) == 2, "second folder not bound")
    require(all(r[1] == label for r in bindings()), "expected two locations with the same label")
    code = location_id.replace("-", "").upper()[-8:]
    menu(code)
    session.activate("移除绑定")
    wait(removal_warning,
         "same-name removal omitted identity or data loss warning")
    session.screenshot("B15-cancel-removal")
    session.activate("取消")
    wait(lambda: not has("确认移除本地目录") and not has("选择目录并核对后移除"), "confirmation remained open")
    require(len(bindings()) == 2 and resources() == imported and digest(session.fixture) == sha,
            "cancel changed a binding or source")
    if not any(b.window_text() == "核对目录" and b.is_visible() for b in controls("Button")):
        menu(code)
    session.activate("核对目录")
    picker(session.fixture.parent)
    wait(lambda: has("已通过系统目录选择器核对本行绑定"), "native identity verification failed")
    session.activate("修改名称")
    field = session.control("新的目录名称", "Edit")
    field.set_focus()
    field.set_edit_text("合成存储验收")
    session.activate("保存名称")
    expected = (location_id, "合成存储验收", "connected", root)
    wait(lambda: expected in bindings() and has("合成存储验收"), "changed name did not persist")
    require(len(bindings()) == 2 and sum(r[1] == label for r in bindings()) == 1 and resources() == imported,
            "renaming changed the sibling binding or source")
    session.screenshot("B15-verified-name")
    session.close()
    session.launch("B15-restart")
    require(expected in bindings() and resources() == imported and digest(session.fixture) == sha,
            "binding changed after restart")
    return {"B04": {"method": "fixture-directory-rename", "physicalUnplug": False, "restoredIds": True},
            "B15": {"sameNameBindings": 2, "removalCancelled": True, "renamedAfterPicker": True,
                    "survivedRestart": True, "sourceHash": sha}}

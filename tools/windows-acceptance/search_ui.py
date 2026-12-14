"""Exercise the OS keyboard, WebView2 accessibility tree and a real local query."""
from __future__ import annotations

import ctypes


def run(session):
    from lifecycle import require, wait
    from pywinauto.keyboard import send_keys

    def find(name, kind):
        return next((e for e in session.window.descendants(control_type=kind)
                     if e.is_visible() and e.element_info.name.strip() == name), None)

    def key(keys):
        require(ctypes.windll.user32.GetForegroundWindow() == session.window.handle,
                "installed Haven is not the foreground application")
        send_keys(keys, pause=0.05, vk_packet=False)

    def opened():
        return find("设置", "Hyperlink") and find("下载", "Hyperlink")

    more = session.control("更多", "Button")
    more.set_focus()
    wait(more.has_keyboard_focus, "Dock did not acquire focus")
    key("{SPACE}")
    wait(opened, "Dock menu did not expose settings and downloads")
    session.screenshot("D06-more-open")
    settings = session.control("设置", "Hyperlink")
    settings.set_focus()
    wait(settings.has_keyboard_focus, "settings link could not be reached")
    key("{ESC}")
    wait(lambda: not find("设置", "Hyperlink") and not find("下载", "Hyperlink"),
         "Escape failed to close the menu")
    wait(more.has_keyboard_focus, "Escape did not return focus to the menu button")
    session.screenshot("D06-more-escape")

    key("^k")
    field = wait(lambda: find("搜索媒体库", "Edit"), "missing accessible search label")
    wait(field.has_keyboard_focus, "search did not receive keyboard focus")
    online = session.control("同时搜索在线来源", "CheckBox")
    require(online.get_toggle_state() == 0, "fresh search did not default to local")
    key("haven")
    wait(lambda: field.get_value() == "haven", "typed query did not reach the search field")
    require(field.element_info.name == "搜索媒体库", "label disappeared after typing")
    session.screenshot("D07-search-labelled-with-value")
    key("{ENTER}")
    card = session.control("查看作品：Haven Upgrade", "Button", prefix=True)
    require(session.control("同时搜索在线来源", "CheckBox").get_toggle_state() == 0,
            "local submit enabled online providers")
    session.screenshot("local-search-results")
    title = card.window_text()
    card.set_focus()
    card.invoke()
    wait(lambda: any(e.window_text() in ("开始", "继续", "打开")
                     for e in session.window.descendants(control_type="Button")), "local result did not open")
    session.screenshot("local-result-detail")
    return {"D06": {"opened": True, "escapeClosed": True, "focusRestored": True},
            "D07": {"automationName": "搜索媒体库", "typedQuery": "haven"},
            "localResult": title, "detailOpened": True, "onlineCheckbox": False,
            "networkObservation": "UI preference only; no packet capture"}

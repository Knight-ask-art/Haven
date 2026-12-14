"""Run only on the process-scoped native folder picker in a disposable test desktop."""
from __future__ import annotations

import ctypes
import os
from pathlib import Path
import time

if hasattr(ctypes, "windll"):
    from _ctypes import COMError as _COMError
else:
    class _COMError(Exception):
        """The non-Windows harness tests do not have a COM runtime."""


def _foreground(native, user32, desktop, timeout=40):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not user32.IsWindowVisible(native.handle):
            raise AssertionError("the selected folder picker closed before input")
        if user32.GetForegroundWindow() != native.handle:
            desktop.window(handle=native.handle).set_focus()
            user32.SetForegroundWindow(native.handle)
        time.sleep(.25)
        if user32.GetForegroundWindow() == native.handle:
            return
        time.sleep(.3)
    raise TimeoutError("folder dialog never acquired the keyboard; no keys sent")


def _field(native):
    # Windows 11 26200 exposes Folder: as 1152 rather than 1148.
    candidates = [e for e in native.descendants(control_type="Edit")
                  if e.element_info.automation_id in ("1148", "1152")
                  and e.is_visible() and e.is_enabled()]
    if len(candidates) > 1:
        raise AssertionError("ambiguous folder picker input")
    return candidates[0] if candidates else None


def drive_folder(native, owner_pid, folder, cancel=False):
    if native.element_info.process_id != owner_pid or native.element_info.class_name != "#32770":
        raise AssertionError("refusing input to a dialog outside the installed application")
    from pywinauto import Desktop
    user32 = ctypes.windll.user32
    user32.GetForegroundWindow.restype = ctypes.c_void_p
    user32.SetForegroundWindow.argtypes = [ctypes.c_void_p]
    user32.IsWindowVisible.argtypes = [ctypes.c_void_p]
    desktop = Desktop(backend="win32")
    picker = Desktop(backend="uia").window(handle=native.handle)
    if cancel:
        _foreground(native, user32, desktop)
        native.type_keys("{ESC}", set_foreground=False)
        method = "native-escape"
    else:
        submit = picker.child_window(auto_id="1", control_type="Button").wait("visible enabled", timeout=15)
        edit = _field(native)
        if edit is not None:
            # ValuePattern/InvokePattern are scoped to the actual dialog.
            # They do not require sending global keys to an inactive shell.
            method = "uia-folder-" + edit.element_info.automation_id
            edit.set_edit_text(str(folder))
            if edit.get_value() != str(folder):
                raise AssertionError("folder picker did not retain the full Unicode path")
        else:
            _foreground(native, user32, desktop)
            native.type_keys("%d", set_foreground=False)
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                edit = next((e for e in native.descendants(control_type="Edit")
                             if e.is_enabled() and e.has_keyboard_focus()
                             and e.element_info.automation_id != "SearchEditBox"), None)
                if edit:
                    break
                time.sleep(.2)
            if not edit:
                raise AssertionError("no focused address field in the folder dialog")
            edit.set_edit_text(str(folder))
            if edit.get_value() != str(folder) or user32.GetForegroundWindow() != native.handle:
                raise AssertionError("folder address or input focus changed unexpectedly")
            edit.type_keys("{ENTER}", set_foreground=False)
            method = "native-address"
        submit.invoke()
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if not user32.IsWindowVisible(native.handle):
            return method
        time.sleep(.25)
    raise TimeoutError(f"folder picker stayed open ({method})")


def poll_ui_condition(condition):
    """Retry only a detached UIA node observed while WebView2 replaces a page."""
    try:
        return condition()
    except _COMError as exc:
        # UIA_E_ELEMENTNOTAVAILABLE: WebView2 replaced an accessible node
        # between enumeration and reading its properties. Only a bounded
        # read-side poll may re-query the tree, never replay user input.
        if exc.hresult & 0xffffffff == 0x80040201:
            return None
        raise
    except KeyError as exc:
        # pywinauto 0.6.9 reads control_type twice in find_wrapper(). A
        # detached provider can turn the second read into a lookup of None.
        if exc.args != (None,):
            raise
        tb = exc.__traceback__
        while tb:
            frame = tb.tb_frame
            if (frame.f_globals.get("__name__") == "pywinauto.controls.uiawrapper"
                    and frame.f_code.co_name == "find_wrapper"):
                return None
            tb = tb.tb_next
        raise


def activate_window(native, report):
    """Acquire the verified application title bar before keyboard or pixel assertions."""
    from pywinauto import Desktop
    from ctypes import wintypes
    user32=ctypes.windll.user32
    user32.GetForegroundWindow.restype=ctypes.c_void_p
    user32.SetForegroundWindow.argtypes=[ctypes.c_void_p]
    try:
        Desktop(backend='win32').window(handle=native.handle).set_focus()
    except Exception as exc:
        report['foregroundActivationError']=str(exc)[:1000]
    if user32.GetForegroundWindow()!=native.handle:
        # Standard desktop activation fallback: Alt releases the foreground lock.
        user32.keybd_event(0x12,0,0,0)
        user32.keybd_event(0x12,0,2,0)
        user32.SetForegroundWindow(native.handle)
    current=user32.GetForegroundWindow()
    if current!=native.handle and current:
        # Join input queues only for this same-session test desktop, and always detach.
        from ctypes import wintypes
        message=wintypes.MSG()
        user32.PeekMessageW(ctypes.byref(message),None,0,0,0)
        thread=ctypes.windll.kernel32.GetCurrentThreadId()
        user32.GetWindowThreadProcessId.argtypes=[ctypes.c_void_p,ctypes.POINTER(ctypes.c_uint)]
        user32.SetFocus.argtypes=[ctypes.c_void_p]
        user32.BringWindowToTop.argtypes=[ctypes.c_void_p]
        attached=[]
        try:
            for handle in (current,native.handle):
                process=ctypes.c_uint()
                other=user32.GetWindowThreadProcessId(handle,ctypes.byref(process))
                if other and other!=thread and other not in attached and user32.AttachThreadInput(thread,other,True):
                    attached.append(other)
            user32.BringWindowToTop(native.handle)
            user32.SetForegroundWindow(native.handle)
            user32.SetFocus(native.handle)
        finally:
            for other in reversed(attached):
                user32.AttachThreadInput(thread,other,False)
        current=user32.GetForegroundWindow()
    # Click an unobstructed title bar, as a user would. Never send a
    # click to the underlying application, the desktop or a shell modal.
    user32.WindowFromPoint.argtypes = [wintypes.POINT]
    user32.WindowFromPoint.restype = wintypes.HWND
    user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.SendMessageW.restype = wintypes.LPARAM
    def window_class(hwnd):
        name = ctypes.create_unicode_buffer(128)
        if hwnd:
            user32.GetClassNameW(hwnd, name, len(name))
        return name.value
    bounds = native.rectangle()
    x, y = bounds.left + bounds.width() // 2, bounds.top + 14
    point = wintypes.POINT(x, y)
    owner = user32.WindowFromPoint(point)
    if current != native.handle and owner == native.handle:
        hit = user32.SendMessageW(native.handle, 0x0084, 0, (y & 65535) << 16 | (x & 65535))
        if hit == 2 and user32.WindowFromPoint(point) == native.handle:  # HTCAPTION
            from pywinauto import mouse
            mouse.click(coords=(x, y))
            time.sleep(.2)
            current = user32.GetForegroundWindow()
    foreground_pid = ctypes.c_uint()
    if current:
        user32.GetWindowThreadProcessId(current, ctypes.byref(foreground_pid))
    process_name = None
    if current:
        try:
            import win32process, win32api
            process = win32api.OpenProcess(0x1000, False, foreground_pid.value)
            try:
                process_name = Path(win32process.QueryFullProcessImageName(process, 0)).name
            finally:
                process.Close()
        except Exception:
            process_name = None
    session=ctypes.c_uint()
    ctypes.windll.kernel32.ProcessIdToSessionId(os.getpid(),ctypes.byref(session))
    report['nativeForeground']={'applicationHandle':native.handle,'foregroundHandle':current,
        'foregroundClass':window_class(current),'foregroundProcess':process_name,
        'titleOwnerClass':window_class(owner),'titleBarVisible':owner == native.handle,
        'processSession':session.value,'activeConsoleSession':ctypes.windll.kernel32.WTSGetActiveConsoleSessionId()}
    return current == native.handle

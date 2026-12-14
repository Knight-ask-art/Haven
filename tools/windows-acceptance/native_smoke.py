"""Real Windows/WebView2 acceptance smoke; never substitutes browser mocks.

This bounded suite does not close the 77 PR audit rows automatically. IME,
removable disks, external providers and unpublished patches remain separate.
"""
from __future__ import annotations
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import sqlite3
import subprocess
import time
import traceback

EXPECTED_SHA = "6840a69bfcbe1ee9b1cbd7e432d89479220858d7"
CASE_IDS = ["WIN-NATIVE-BOOT", "WIN-FIRST-DIALOG", "WIN-FIRST-GEOMETRY-KEYBOARD",
            "WIN-NATIVE-FOLDER-CANCEL", "WIN-PDF-SAMPLE-C04-BOUNDS",
            "WIN-REAL-PDF-IMPORT", "WIN-REAL-PDF-RESTART-RESUME",
            "WIN-D14-NATIVE-CTRL-K", "WIN-D01-NATIVE-FILTER-COLLAPSE",
            "WIN-D17-NATIVE-DRAFT-GUARD", "WIN-D23-NATIVE-CONFIRMED-SUMMARIES"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--expected-sha", default=EXPECTED_SHA)
    parser.add_argument("--application", type=Path, required=True)
    transport = parser.add_mutually_exclusive_group(required=True)
    transport.add_argument("--edge-driver", type=Path)
    transport.add_argument("--uia", action="store_true",
                           help="Interact through the native Windows accessibility tree without WebDriver")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    import re
    if not re.fullmatch(r"[a-f0-9]{40}", args.expected_sha):
        parser.error("A full application source commit is required")
    expected_sha = args.expected_sha
    if platform.system() != "Windows":
        parser.error("This suite requires actual Windows; Linux/Wine is not evidence.")
    if not args.uia:
        from selenium import webdriver
        from selenium.webdriver.common.by import By
        from selenium.webdriver.common.keys import Keys
        from selenium.webdriver.common.action_chains import ActionChains
        from selenium.webdriver.support.ui import WebDriverWait
        from selenium.webdriver.remote.client_config import ClientConfig
        from selenium.webdriver.edge.service import Service as EdgeService
    from pywinauto import Desktop
    from reportlab.pdfgen import canvas

    args.output.mkdir(parents=True, exist_ok=True)
    fixture = args.output / "fixtures" / "Haven Windows Fixture.pdf"
    fixture.parent.mkdir(parents=True, exist_ok=True)
    for name in ('Haven Empty.MP4','Haven Empty.cbz'):
        (fixture.parent/name).write_bytes(b'')
    pdf = canvas.Canvas(str(fixture))
    pdf.setTitle("Haven Windows Fixture")
    for page in range(1, 4):
        pdf.drawString(72, 720, f"Haven Windows native acceptance page {page}")
        pdf.drawString(72, 680, "Synthetic disposable content; no personal media.")
        pdf.showPage()
    pdf.save()
    report = {"sourceCommit": expected_sha, "platform": platform.platform(),
              "applicationSha256": hashlib.sha256(args.application.read_bytes()).hexdigest(),
              "scope": "Windows native smoke; not full PR audit acceptance",
              "cases": [{"id": identifier, "result": "not-run"} for identifier in CASE_IDS]}
    report["plannedCaseCount"] = len(CASE_IDS)
    pe = args.application.read_bytes()
    pe_offset = int.from_bytes(pe[60:64], "little")
    report["peMachine"] = hex(int.from_bytes(pe[pe_offset + 4:pe_offset + 6], "little"))
    driver = None
    application_process = None
    application_log = (args.output / "native-application.log").open("w", encoding="utf-8")
    server_log = (args.output / "tauri-driver.log").open("w", encoding="utf-8")
    # No GitHub token is inherited by the application/test driver.
    env = {k: v for k, v in os.environ.items()
           if not any(s in k.upper() for s in ("TOKEN", "SECRET", "PASSWORD", "API_KEY"))}
    server = None
    if args.uia:
        report["connectionMode"] = "Windows UI Automation (direct)"
    else:
        env.update(TAURI_WEBVIEW_AUTOMATION="true", TAURI_AUTOMATION="true",
                   WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222")
        server = EdgeService(executable_path=str(args.edge_driver), service_args=["--verbose"],
                             log_output=server_log, env=env)
        report["connectionMode"] = "Attach Microsoft Edge WebDriver to actual installed application WebView2 on loopback"

    def write_report():
        (args.output / "native-acceptance.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    class NativeDesktopUnavailable(RuntimeError):
        pass

    def case(identifier, action):
        started = time.monotonic()
        record = next(item for item in report["cases"] if item["id"] == identifier)
        record["result"] = "fail"
        try:
            action()
            record["result"] = "pass"
        except Exception as exc:
            if isinstance(exc, NativeDesktopUnavailable):
                record['result']='blocked'
            record["error"] = type(exc).__name__ + ": " + str(exc)[:2000]
            record["traceback"] = traceback.format_exc()[-4000:]
            if driver is None and application_process is not None:
                try:
                    root=Desktop(backend='uia').window(process=application_process.pid,title='栖阅 Haven')
                    record['uiaControls']=[{'type':e.element_info.control_type,'name':e.window_text()[:180]}
                                           for e in root.descendants()[:120]]
                    root.capture_as_image().save(args.output / f'{identifier}-UIA-failure.png')
                except Exception:
                    pass
            if driver:
                try:
                    driver.save_screenshot(str(args.output / f"{identifier}-failure.png"))
                except Exception:
                    pass
            return False
        finally:
            record["seconds"] = round(time.monotonic() - started, 2)
            write_report()
        return True

    def connect():
        nonlocal application_process
        import urllib.request
        application_process = subprocess.Popen([str(args.application)], env=env,
                                                stdout=application_log, stderr=subprocess.STDOUT)
        started = time.monotonic()
        endpoint = None
        while time.monotonic() - started < 40:
            try:
                with urllib.request.urlopen('http://127.0.0.1:9222/json/version', timeout=2) as response:
                    endpoint = json.load(response)
                break
            except Exception:
                time.sleep(0.5)
        assert_true(endpoint is not None, 'The real application did not expose its loopback WebView2 debugger')
        report['nativeWebViewVersion'] = {k:v for k,v in endpoint.items() if k in ('Browser','Protocol-Version')}
        options = webdriver.EdgeOptions()
        options.use_webview = True
        options.add_experimental_option("debuggerAddress", "127.0.0.1:9222")
        options.set_capability("ms:edgeChromium", True)
        last = None
        for _ in range(2):
            try:
                result = webdriver.Remote(server.service_url, options=options,
                    client_config=ClientConfig(remote_server_addr=server.service_url, timeout=45))
                result.set_script_timeout(30)
                return result
            except Exception as exc:
                last = exc
                time.sleep(1)
        raise RuntimeError("Native WebDriver session failed") from last

    def wait(condition, timeout=30):
        if not args.uia:
            return WebDriverWait(driver, timeout).until(lambda _: condition())
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            from native_picker import poll_ui_condition
            result = poll_ui_condition(condition)
            if result:
                return result
            time.sleep(0.25)
        raise TimeoutError("Expected native control state did not appear")

    def button(text):
        return wait(lambda: next((e for e in driver.find_elements(By.TAG_NAME, "button")
                                 if e.is_displayed() and e.is_enabled() and e.text.strip() == text), None))

    def click(element):
        driver.execute_script("arguments[0].scrollIntoView({block:'center'})", element)
        element.click()

    def label(text):
        return wait(lambda: next((e for e in driver.find_elements(By.CSS_SELECTOR, "[aria-label]")
                                 if e.is_displayed() and e.get_attribute("aria-label") == text), None))

    def invoke(command, arguments=None):
        result = driver.execute_async_script("""
          const done=arguments[arguments.length-1];
          window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1])
            .then(value=>done({ok:true,value}),error=>done({ok:false,error}));
        """, command, arguments or {})
        if not result["ok"]:
            raise AssertionError(json.dumps(result["error"], ensure_ascii=False))
        return result["value"]

    def dialog():
        return wait(lambda: next((e for e in driver.find_elements(By.CSS_SELECTOR, '[role="dialog"]')
                                 if e.is_displayed()), None))

    def assert_true(value, message):
        if not value:
            raise AssertionError(message)

    def owned_dialogs():
        # No global input on a hosted desktop: a Windows system warning can
        # coexist with the application's common file dialog.
        if application_process is None or application_process.poll() is not None:
            return []
        return Desktop(backend="uia").windows(process=application_process.pid,
                                               class_name="#32770", visible_only=True)

    def native_folder(cancel=False):
        native = None
        for _ in range(30):
            windows = owned_dialogs()
            if windows:
                assert_true(len(windows) == 1, "Ambiguous Haven folder dialog")
                native = windows[0]
                break
            time.sleep(0.5)
        assert_true(native is not None, "Real Windows folder dialog did not open")
        from native_picker import drive_folder
        try:
            method = drive_folder(native, application_process.pid, fixture.parent, cancel=cancel)
            report.setdefault('nativeFolderMethods', []).append(method)
        except Exception:
            report['nativeFolderDialogs']=[{'title':w.window_text(),'controls':[
                {'type':e.element_info.control_type,'name':e.window_text()[:160],
                 'automationId':e.element_info.automation_id,'enabled':e.is_enabled()}
                for e in w.descendants()[:80]]} for w in owned_dialogs()]
            raise

    def canvas_page(page):
        elements = driver.find_elements(By.CSS_SELECTOR, f'canvas[aria-label="PDF 第 {page} 页"]')
        return bool(elements) and driver.execute_script(
            """const c=arguments[0]; if(!c.width||!c.height)return false;
            const p=c.getContext('2d').getImageData(0,0,c.width,c.height).data;
            for(let i=0;i<p.length;i+=4)if(p[i+3]>0&&(p[i]<240||p[i+1]<240||p[i+2]<240))return true;
            return false;""", elements[0])

    def raster_hash(page):
        element = driver.find_element(By.CSS_SELECTOR, f'canvas[aria-label="PDF 第 {page} 页"]')
        image = driver.execute_script("return arguments[0].toDataURL('image/png')", element)
        return hashlib.sha256(image.encode()).hexdigest()

    def open_fixture():
        entry = wait(lambda: next((e for e in driver.find_elements(By.XPATH,
                     "//*[@role='button'][.//*[text()='Haven Windows Fixture']]") if e.is_displayed()), None), 60)
        click(entry)
        # Library cards open the authoritative Work detail, not the reader directly.
        wait(lambda: '/work/' in driver.current_url or '/reader/' in driver.current_url, 60)
        if '/work/' in driver.current_url:
            primary = wait(lambda: next((e for e in driver.find_elements(By.TAG_NAME, 'button')
                            if e.is_displayed() and e.is_enabled()
                            and e.text.strip() in ('开始', '继续', '打开')), None), 60)
            click(primary)
        wait(lambda: canvas_page(1) or canvas_page(2), 60)

    def go_path(path):
        from urllib.parse import urlsplit
        current = urlsplit(driver.current_url)
        driver.get(current.scheme + '://' + current.netloc + path)
        wait(lambda: driver.execute_script('return !!window.__TAURI_INTERNALS__'))

    def settings_section(prefix):
        navigation = label('设置分类')
        target = wait(lambda: next((e for e in navigation.find_elements(By.TAG_NAME, 'button')
                                   if e.text.strip().startswith(prefix)), None))
        click(target)

    def saved_form_ready():
        wait(lambda: '所有设置已保存' in driver.find_element(By.TAG_NAME, 'body').text)

    def choose_library_draft():
        saved_form_ready()
        radio = wait(lambda: next((e for e in driver.find_elements(By.CSS_SELECTOR,
                       'input[name="general-launch-page"][value="library"]') if e.is_enabled()), None))
        click(radio.find_element(By.XPATH, './ancestor::label[1]'))
        wait(lambda: radio.is_selected())
        wait(lambda: '有未保存的修改' in driver.find_element(By.TAG_NAME, 'body').text)
        return radio

    def dock_library():
        dock = label('全局浮动导航栏')
        target = next(e for e in dock.find_elements(By.TAG_NAME, 'a') if e.text.strip() == '媒体库')
        click(target)

    def restore_first_guide():
        for native in owned_dialogs():
            native.set_focus()
            native.type_keys('{ESC}')
        go_path('/')
        wait(lambda: driver.find_elements(By.CSS_SELECTOR, '[role="dialog"]')
             or driver.find_elements(By.XPATH, "//button[normalize-space()='打开入门指引']"))
        if not any(e.is_displayed() for e in driver.find_elements(By.CSS_SELECTOR, '[role="dialog"]')):
            click(button('打开入门指引'))
        dialog()

    def accessibility_fallback():
        """Bounded real Windows UIA evidence when the CDP transport is unavailable."""
        import ctypes
        from PIL import ImageStat
        native = Desktop(backend='uia').window(process=application_process.pid, title='栖阅 Haven')
        native.wait('visible', timeout=15)
        def activate_window():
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

        def foreground():
            # Explorer and the first-logon shell can briefly take focus. Do
            # not send a keystroke until the real application owns the HWND.
            deadline = time.monotonic() + 40
            while time.monotonic() < deadline:
                if activate_window():
                    time.sleep(0.25)
                    if ctypes.windll.user32.GetForegroundWindow() == native.handle:
                        return
                time.sleep(0.5)
            raise NativeDesktopUnavailable('Actual foreground window unavailable: '+json.dumps(report['nativeForeground']))
        report['transport' if args.uia else 'fallbackTransport'] = 'Windows UI Automation and native keyboard/mouse input'

        def control(name, kind=None, visible=True):
            return wait(lambda: next((e for e in native.descendants()
                if e.window_text() == name and (not visible or e.is_visible())
                and (kind is None or e.element_info.control_type == kind)), None), 15)

        def activate(target):
            from pywinauto.uia_defines import NoPatternInterfaceError
            foreground()
            target.set_focus()
            try:
                target.invoke()
            except NoPatternInterfaceError:
                wait(lambda:target.has_keyboard_focus(),5)
                key='{ENTER}' if target.element_info.control_type=='Hyperlink' else '{SPACE}'
                target.type_keys(key,set_foreground=False)

        def press(name):
            target=control(name, 'Button',visible=False)
            wait(lambda:target.is_enabled(),15)
            activate(target)

        def guide():
            return control('打开第一份内容', 'Window')

        def boot():
            control('app', 'Document')
            control('用示例 PDF 试读', 'Button')
        case('WIN-NATIVE-BOOT', boot)
        case('WIN-FIRST-DIALOG', guide)

        def geometry():
            for width, height in [(1280,720), (1024,640)]:
                assert_true(ctypes.windll.user32.MoveWindow(native.handle,0,0,width,height,True), 'MoveWindow failed')
                def contained():
                    document=control('app','Document').rectangle()
                    modal=guide().rectangle()
                    return (modal.left>=document.left-1 and modal.top>=document.top-1
                        and modal.right<=document.right+1 and modal.bottom<=document.bottom+1)
                wait(contained,10)
                report.setdefault('uiaWindowSizes',[]).append({'requestedOuter':[width,height],
                    'actualOuter':str(native.rectangle()),'document':str(control('app','Document').rectangle())})
                from pywinauto.keyboard import send_keys
                foreground()
                start_button = control('添加本地文件夹','Button')
                start_button.set_focus()
                wait(start_button.has_keyboard_focus, 8)

                def focus_identity():
                    # Some WebView2 versions reuse the UIA runtime ID. Capture
                    # the focused accessible control as well, inside this
                    # modal only, and await an actual transition after each key.
                    for element in guide().descendants():
                        if element.has_keyboard_focus():
                            return (element.element_info.control_type,
                                    element.window_text()[:60],
                                    tuple(element.element_info.runtime_id or ()))
                    return None

                for key, count in [('{TAB}',18),('+{TAB}',12)]:
                    before = wait(focus_identity, 5)
                    identities = {before}
                    trace = {'width': width, 'key': key, 'positions': [before[1]], 'moves': 0}
                    report.setdefault('focusTrace', []).append(trace)
                    for _ in range(count):
                        if ctypes.windll.user32.GetForegroundWindow() != native.handle:
                            foreground()
                            before = wait(focus_identity, 5)
                        send_keys(key, pause=0.05, vk_packet=False)
                        def changed():
                            current = focus_identity()
                            return current if current and current != before else None
                        try:
                            after = wait(changed, 5)
                        except TimeoutError as exc:
                            raise AssertionError(f'No focus transition in guide after {key} at {before[1]}') from exc
                        identities.add(after)
                        trace['positions'].append(after[1])
                        trace['moves'] += 1
                        before = after
                    assert_true(len(identities)>1 and trace['moves']==count,'Native Tab did not actually move keyboard focus')
                native.capture_as_image().save(args.output / f'UIA-first-run-{width}x{height}.png')
        case('WIN-FIRST-GEOMETRY-KEYBOARD',geometry)
        if next(c for c in report['cases'] if c['id']=='WIN-FIRST-GEOMETRY-KEYBOARD')['result']=='blocked':
            for item in report['cases']:
                if item['result']=='not-run':
                    item.update(result='blocked',error='Actual Windows foreground input is unavailable on this runner')
            return

        def cancelled():
            press('添加本地文件夹')
            native_folder(cancel=True)
            guide()
            paths=[Path(os.environ[key])/'com.haven.reader'/'haven.db' for key in ('APPDATA','LOCALAPPDATA')]
            databases=[p for p in paths if p.is_file()]
            assert_true(len(databases)==1,'Expected one actual application database')
            with sqlite3.connect(databases[0].resolve().as_uri()+'?mode=ro',uri=True) as db:
                assert_true(db.execute('SELECT COUNT(*) FROM storage_locations').fetchone()[0]==0,
                            'Cancelled native picker registered a folder')
        case('WIN-NATIVE-FOLDER-CANCEL',cancelled)

        def page_image(page):
            element=next((e for e in native.descendants()
                         if e.window_text()==f'PDF 第 {page} 页' and e.is_visible()),None)
            if element is None:
                return None
            from PIL import ImageGrab
            foreground()
            bounds=element.rectangle()
            document=control('app','Document').rectangle()
            box=(max(bounds.left,document.left,0),max(bounds.top,document.top,0),
                 min(bounds.right,document.right,ctypes.windll.user32.GetSystemMetrics(0)),
                 min(bounds.bottom,document.bottom,ctypes.windll.user32.GetSystemMetrics(1)))
            if box[2]-box[0]<20 or box[3]-box[1]<20:
                return None
            raster=ImageGrab.grab(bbox=box).convert('RGB')
            return raster if max(ImageStat.Stat(raster).stddev)>2 else None

        def sample_pdf():
            press('用示例 PDF 试读')
            first=wait(lambda:page_image(1),60)
            digest=hashlib.sha256(first.tobytes()).hexdigest()
            press('下一页')
            second=wait(lambda:page_image(2),60)
            wait(lambda:hashlib.sha256(page_image(2).tobytes()).hexdigest()!=digest,15)
            # Chromium exposes this native number input as Spinner named by its value.
            edit=wait(lambda:next((e for e in native.descendants(control_type='Spinner')
                                  if e.is_visible()),None),15)
            edit.type_keys('^a999{ENTER}',pause=0.05)
            def bounded_value():
                try:
                    return float(edit.iface_value.CurrentValue)==2
                except Exception:
                    return edit.iface_range_value.CurrentValue==2
            wait(bounded_value,10)
            second.save(args.output/'UIA-native-sample-page2.png')
            press('返回入门指引')
            guide()
            wait(lambda:control('用示例 PDF 试读','Button').has_keyboard_focus(),10)
        case('WIN-PDF-SAMPLE-C04-BOUNDS',sample_pdf)

        def ctrl_k():
            returns=[e for e in native.descendants(control_type='Button')
                     if e.window_text()=='返回入门指引' and e.is_visible()]
            if returns:
                activate(returns[0])
            press('稍后再说')
            wait(lambda:not any(e.window_text()=='打开第一份内容' for e in native.descendants(control_type='Window')),10)
            foreground()
            control('app','Document').set_focus()
            native.type_keys('^k',pause=0.05,set_foreground=False)
            def focused_search():
                return next((e for e in native.descendants(control_type='Edit')
                             if e.is_visible() and e.has_keyboard_focus()),None)
            search=wait(focused_search,15)
            identity=search.element_info.runtime_id
            search.type_keys('native-keyboard-draft',pause=0.02)
            native.type_keys('^k',pause=0.05,set_foreground=False)
            current=wait(focused_search,15)
            assert_true(current.get_value()=='native-keyboard-draft','Native Ctrl+K cleared the draft')
            assert_true(current.element_info.runtime_id==identity,'Native Ctrl+K replaced the search field')
            native.capture_as_image().save(args.output/'UIA-D14-native-ctrl-k.png')
        case('WIN-D14-NATIVE-CTRL-K',ctrl_k)

        def database_rows(query):
            paths=[Path(os.environ[key])/'com.haven.reader'/'haven.db' for key in ('APPDATA','LOCALAPPDATA')]
            databases=[p for p in paths if p.is_file()]
            assert_true(len(databases)==1,'Expected the actual application database')
            with sqlite3.connect(databases[0].resolve().as_uri()+'?mode=ro',uri=True) as db:
                return db.execute(query).fetchall()

        def saved_settings():
            return database_rows('SELECT section,schema_version,revision,data_json,updated_at FROM settings ORDER BY section')

        def navigate_library():
            activate(control('媒体库','Hyperlink'))

        def navigate_settings():
            if not any(e.window_text()=='更多' for e in native.descendants(control_type='Button')):
                navigate_library()
                control('更多','Button')
            press('更多')
            activate(control('设置','Hyperlink'))

        def section(prefix):
            target=wait(lambda:next((e for e in native.descendants(control_type='Button')
                       if e.window_text().strip().startswith(prefix)),None),15)
            activate(target)

        def clean_form():
            control('所有设置已保存','Text',visible=False)

        def library_radio():
            return wait(lambda:next((e for e in native.descendants(control_type='RadioButton')
                        if e.window_text().startswith('媒体库')),None),15)

        def draft_library():
            clean_form()
            library_radio().select()
            wait(lambda:library_radio().is_selected(),10)
            control('有未保存的修改','Text',visible=False)

        def reset_to_library():
            pending=[e for e in native.descendants(control_type='Button') if e.window_text()=='放弃并离开']
            if pending:
                activate(pending[0])
            else:
                navigate_library()
                wait(lambda:any(e.window_text() in ('放弃并离开','媒体库中还没有内容') for e in native.descendants()),15)
                pending=[e for e in native.descendants(control_type='Button') if e.window_text()=='放弃并离开']
                if pending:
                    activate(pending[0])
            control('媒体库中还没有内容','Text')

        def draft_guard():
            reset_to_library()
            navigate_settings()
            section('通用')
            clean_form()
            before=saved_settings()
            draft_library()
            navigate_library()
            wait(lambda:control('继续编辑','Button').has_keyboard_focus(),10)
            press('继续编辑')
            assert_true(library_radio().is_selected(),'Continue editing lost the actual native draft')
            navigate_library()
            press('放弃并离开')
            control('媒体库中还没有内容','Text')
            assert_true(saved_settings()==before,'Discarding native settings unexpectedly wrote the database')
            native.capture_as_image().save(args.output/'UIA-D17-native-draft-guard.png')
        case('WIN-D17-NATIVE-DRAFT-GUARD',draft_guard)

        def preferences():
            result={}
            for name in ('当前主题','阅读字体','启动页','默认播放倍速'):
                item=next((e for e in native.descendants(control_type='Button')
                           if e.window_text().startswith(name)),None)
                if item is None or any(s in item.window_text() for s in ('读取','不可用','未确认')):
                    return None
                result[name]=item.window_text()
            return result

        def summaries():
            reset_to_library()
            navigate_settings()
            section('总览')
            baseline=wait(preferences,20)
            before=saved_settings()
            section('通用')
            draft_library()
            section('总览')
            assert_true(wait(preferences)==baseline,'General draft leaked into confirmed native summaries')
            section('外观')
            clean_form()
            press('深色')
            control('有未保存的修改','Text',visible=False)
            section('总览')
            assert_true(wait(preferences)==baseline,'Appearance draft leaked into confirmed native summaries')
            section('阅读')
            clean_form()
            font=control('默认字体','ComboBox',visible=False)
            assert_true(font.is_enabled(),'Reading font control unavailable')
            foreground()
            font.set_focus()
            font.type_keys('{SPACE}',set_foreground=False)
            control('系统无衬线',visible=False)
            font.type_keys('{UP}{ENTER}',set_foreground=False)
            wait(lambda:any('系统无衬线' in e.window_text() for e in native.descendants(control_type='Text')),15)
            control('有未保存的修改','Text',visible=False)
            section('总览')
            assert_true(wait(preferences)==baseline,'Reading draft leaked into confirmed native summaries')
            section('播放')
            clean_form()
            press('1.5x')
            control('有未保存的修改','Text',visible=False)
            section('总览')
            assert_true(wait(preferences)==baseline,'Playback draft leaked into confirmed native summaries')
            assert_true(saved_settings()==before,'Unsaved native preferences wrote backend settings')
            native.capture_as_image().save(args.output/'UIA-D23-native-confirmed-summaries.png')
            navigate_library()
            press('放弃并离开')
            control('媒体库中还没有内容','Text')
        case('WIN-D23-NATIVE-CONFIRMED-SUMMARIES',summaries)

        def filters():
            reset_to_library()
            more=wait(lambda:[e for e in native.descendants(control_type='Button') if e.window_text()=='查看更多'],15)
            assert_true(len(more)>=2,'Book shelf browse entry is unavailable')
            activate(more[1])
            wait(lambda:any(e.window_text() in ('展开更多筛选','收起更多筛选') for e in native.descendants(control_type='Button')),15)
            if not any(e.window_text()=='收起更多筛选' for e in native.descendants(control_type='Button')):
                press('展开更多筛选')
            year=control('自定义年份','Edit')
            year.type_keys('2024',pause=0.05)
            press('筛选年份')
            def active_filter():
                import re
                text=' '.join(e.window_text() for e in native.descendants(control_type='Text'))
                return bool(re.search(r'已选\s*1\s*项',text))
            wait(active_filter,10)
            year=wait(lambda:next((e for e in native.descendants(control_type='Edit') if e.get_value()=='2024'),None),15)
            year.type_keys('^a2023',pause=0.05)
            identity=year.element_info.runtime_id
            press('收起更多筛选')
            assert_true(not any(e.element_info.runtime_id==identity and e.is_visible()
                        for e in native.descendants(control_type='Edit')),'Collapsed native year input remains visible')
            for _ in range(18):
                native.type_keys('{TAB}',pause=0.01,set_foreground=False)
                assert_true(not any(e.element_info.runtime_id==identity and e.has_keyboard_focus()
                            for e in native.descendants(control_type='Edit')),'Tab entered a collapsed year input')
            assert_true(active_filter(),'Collapse removed the applied native filter')
            press('展开更多筛选')
            restored=wait(lambda:next((e for e in native.descendants(control_type='Edit') if e.get_value()=='2023'),None),15)
            restored.set_focus()
            wait(lambda:restored.is_visible(),10)
            assert_true(restored.get_value()=='2023','Collapse lost the native year draft')
            native.capture_as_image().save(args.output/'UIA-D01-native-filters.png')
        case('WIN-D01-NATIVE-FILTER-COLLAPSE',filters)

        def open_native_fixture():
            entry=wait(lambda:next((e for e in native.descendants(control_type='Button')
                       if 'Haven Windows Fixture' in e.window_text()),None),60)
            activate(entry)
            primary=wait(lambda:next((e for e in native.descendants(control_type='Button')
                         if e.window_text() in ('开始','继续','打开') and e.is_enabled()),None),60)
            activate(primary)

        def real_pdf():
            reset_to_library()
            activate(control('首页','Hyperlink'))
            if not any(e.window_text()=='打开第一份内容' for e in native.descendants(control_type='Window')):
                press('打开入门指引')
            guide()
            opening=any(e.window_text()=='正在打开目录…' for e in native.descendants(control_type='Button'))
            if not opening and not owned_dialogs():
                press('添加本地文件夹')
            native_folder()
            press('查看媒体库')
            count=database_rows('SELECT COUNT(*) FROM resources')[0][0]
            zeros=database_rows('SELECT COUNT(*) FROM resources WHERE size=0')[0][0]
            assert_true(count==1 and zeros==0,'New empty MP4/CBZ claimed a persistent native resource')
            report['nativeImportFixture']={'result':'pass','pdfPages':3,'ordinaryZeroByteFiles':['MP4','cbz'],'resourceCount':count,'zeroByteResources':zeros}
            report['nativeResourceProbe']=database_rows('SELECT locator_kind,mime_type,size,availability FROM resources')
            open_native_fixture()
            wait(lambda:page_image(1),60)
            press('下一页')
            wait(lambda:page_image(2),60)
            def saved_page_two():
                rows=database_rows('SELECT locator_json FROM progress')
                return any((v:=json.loads(row[0])).get('kind')=='pdf'
                           and v.get('data',{}).get('page_index')==1 for row in rows)
            wait(saved_page_two,20)
            report['nativeSavedProgress']=json.loads(database_rows('SELECT locator_json FROM progress')[0][0])
            native.capture_as_image().save(args.output/'UIA-native-import-page2.png')
        imported=case('WIN-REAL-PDF-IMPORT',real_pdf)

        def resume():
            nonlocal native, application_process
            native.close()
            assert_true(application_process.wait(timeout=30)==0,'Normal native close did not exit cleanly')
            application_process=subprocess.Popen([str(args.application)],env=env,
                                                stdout=application_log,stderr=subprocess.STDOUT)
            native=Desktop(backend='uia').window(process=application_process.pid,title='栖阅 Haven')
            native.wait('visible',timeout=30)
            control('app','Document')
            assert_true(not any(e.window_text()=='打开第一份内容' for e in native.descendants(control_type='Window')),
                        'Populated library reopened the first-content dialog')
            navigate_library()
            open_native_fixture()
            wait(lambda:page_image(2),60)
            native.capture_as_image().save(args.output/'UIA-native-restart-resume-page2.png')
        if imported:
            case('WIN-REAL-PDF-RESTART-RESUME',resume)
        else:
            next(c for c in report['cases'] if c['id']=='WIN-REAL-PDF-RESTART-RESUME').update(
                result='blocked',error='A successfully rendered and persisted real PDF page two is required')
        for item in report['cases']:
            if item['result']=='not-run':
                item.update(result='blocked',error='The UIA path did not establish this scenario prerequisite')

    def exercise_webdriver():
        nonlocal driver
        server.start()
        driver = connect()
        report["webDriverCapabilities"] = {k: v for k, v in driver.capabilities.items()
                                         if k in ["browserName", "browserVersion", "platformName"]}
        if not case("WIN-NATIVE-BOOT", lambda: wait(lambda: driver.execute_script(
             "return !!window.__TAURI_INTERNALS__ && document.body.innerText.includes('栖阅')"))):
            raise RuntimeError('Native boot failed; dependent UI scenarios cannot execute')
        case("WIN-FIRST-DIALOG", dialog)

        def geometry_and_focus():
            for width, height in [(1280, 720), (1024, 640)]:
                driver.set_window_rect(width=width, height=height)
                state = driver.execute_script("""
                  const d=document.querySelector('[role="dialog"]'),r=d.getBoundingClientRect();
                  return {x:r.x,y:r.y,right:r.right,bottom:r.bottom,w:innerWidth,h:innerHeight,
                          overflow:d.scrollWidth>d.clientWidth+2};
                """)
                assert_true(state["x"] >= -1 and state["y"] >= -1 and
                            state["right"] <= state["w"] + 1 and
                            state["bottom"] <= state["h"] + 1 and not state["overflow"],
                            "First-run dialog is clipped: " + json.dumps(state))
                for _ in range(18):
                    driver.switch_to.active_element.send_keys(Keys.TAB)
                    assert_true(driver.execute_script("return !!document.activeElement.closest('[role=dialog]')"),
                                "Native Tab escaped the first-run dialog")
                for _ in range(12):
                    ActionChains(driver).key_down(Keys.SHIFT).send_keys(Keys.TAB).key_up(Keys.SHIFT).perform()
                    assert_true(driver.execute_script("return !!document.activeElement.closest('[role=dialog]')"),
                                "Native Shift+Tab escaped the first-run dialog")
                driver.save_screenshot(str(args.output / f"first-run-{width}x{height}.png"))
        case("WIN-FIRST-GEOMETRY-KEYBOARD", geometry_and_focus)

        def cancel_picker():
            button("添加本地文件夹").click()
            native_folder(cancel=True)
            dialog()
            assert_true(invoke("storage_location_list") == [], "Cancelled picker registered a directory")
        case("WIN-NATIVE-FOLDER-CANCEL", cancel_picker)

        def sample():
            restore_first_guide()
            button("用示例 PDF 试读").click()
            wait(lambda: canvas_page(1), 60)
            first_raster = raster_hash(1)
            label("下一页").click()
            wait(lambda: canvas_page(2) and raster_hash(2) != first_raster)
            page = label("跳转到指定页")
            page.send_keys(Keys.CONTROL, "a")
            page.send_keys("999", Keys.ENTER)
            wait(lambda: label("跳转到指定页").get_attribute("value") == "2")
            driver.save_screenshot(str(args.output / "native-sample-page2.png"))
            button("返回入门指引").click()
            wait(lambda: driver.switch_to.active_element.text.strip() == "用示例 PDF 试读")
            assert_true(len(driver.find_elements(By.CSS_SELECTOR, '[role="dialog"]')) == 1,
                        "Sample created duplicate dialogs")
        case("WIN-PDF-SAMPLE-C04-BOUNDS", sample)

        def real_import():
            restore_first_guide()
            button("添加本地文件夹").click()
            native_folder()
            button("查看媒体库").click()
            open_fixture()
            wait(lambda: canvas_page(1), 60)
            label("下一页").click()
            wait(lambda: canvas_page(2))
            # Wait for observable save acknowledgement rather than sleeping and claiming persistence.
            wait(lambda: "保存中" not in driver.find_element(By.TAG_NAME, "body").text)
            driver.save_screenshot(str(args.output / "native-import-page2.png"))
        imported = case("WIN-REAL-PDF-IMPORT", real_import)

        def restart():
            nonlocal driver
            # Normal native window close; let the application flush progress before quitting the driver.
            native = Desktop(backend="uia").window(title="栖阅 Haven", visible_only=True)
            native.close()
            try:
                driver.quit()
            except Exception:
                pass
            driver = connect()
            wait(lambda: "栖阅" in driver.find_element(By.TAG_NAME, "body").text)
            assert_true(not driver.find_elements(By.CSS_SELECTOR, '[role="dialog"]'),
                        "Populated library reopened first-run dialog automatically")
            links = wait(lambda: [e for e in driver.find_elements(By.TAG_NAME, "a")
                                  if e.is_displayed() and e.text.strip() == "媒体库"])
            links[0].click()
            open_fixture()
            wait(lambda: label("跳转到指定页").get_attribute("value") == "2", 60)
            wait(lambda: canvas_page(2))
            driver.save_screenshot(str(args.output / "native-restart-resume-page2.png"))
        if imported:
            case("WIN-REAL-PDF-RESTART-RESUME", restart)
        else:
            pending = next(c for c in report['cases'] if c['id']=='WIN-REAL-PDF-RESTART-RESUME')
            pending.update(result='blocked', error='A successfully rendered/saved page-two import is required')

        def native_ctrl_k():
            go_path('/')
            for e in driver.find_elements(By.TAG_NAME, 'button'):
                if e.is_displayed() and e.text.strip() == '稍后再说':
                    click(e)
                    break
            ActionChains(driver).key_down(Keys.CONTROL).send_keys('k').key_up(Keys.CONTROL).perform()
            search = wait(lambda: next((e for e in driver.find_elements(By.CSS_SELECTOR, 'input')
                         if e.is_displayed() and e.get_attribute('placeholder') == '搜索媒体库和已启用的在线来源'), None))
            wait(lambda: driver.switch_to.active_element == search)
            search.send_keys('native-keyboard-draft')
            before = driver.current_url
            ActionChains(driver).key_down(Keys.CONTROL).send_keys('k').key_up(Keys.CONTROL).perform()
            wait(lambda: driver.switch_to.active_element == search)
            assert_true(search.get_attribute('value') == 'native-keyboard-draft', 'Ctrl+K cleared the live native input')
            assert_true(driver.current_url == before, 'Ctrl+K replaced the current search entry')
            driver.save_screenshot(str(args.output / 'D14-native-ctrl-k.png'))
        case('WIN-D14-NATIVE-CTRL-K', native_ctrl_k)

        def native_filters():
            go_path('/library/browse/book')
            click(button('展开更多筛选'))
            year = label('自定义年份')
            year.send_keys('2024')
            click(button('筛选年份'))
            wait(lambda: '2024' in driver.current_url)
            year = label('自定义年份')
            year.send_keys(Keys.CONTROL, 'a')
            year.send_keys('2023')
            before = driver.current_url
            click(button('收起更多筛选'))
            assert_true(not year.is_displayed(), 'Collapsed native filter is still visible')
            for _ in range(18):
                driver.switch_to.active_element.send_keys(Keys.TAB)
                assert_true(driver.switch_to.active_element != year, 'Tab entered a collapsed native year field')
            assert_true(driver.current_url == before, 'Collapsing filters changed the query')
            click(button('展开更多筛选'))
            assert_true(label('自定义年份').get_attribute('value') == '2023', 'Collapsed filter discarded its draft')
            driver.save_screenshot(str(args.output / 'D01-native-filters.png'))
        case('WIN-D01-NATIVE-FILTER-COLLAPSE', native_filters)

        def native_leave_guard():
            go_path('/settings/general')
            baseline = invoke('settings_get', {'section':'general'})
            radio = choose_library_draft()
            dock_library()
            dialog()
            assert_true('/settings/general' in driver.current_url, 'Native navigation discarded the unsaved draft')
            wait(lambda: driver.switch_to.active_element.text.strip() == '继续编辑')
            click(button('继续编辑'))
            assert_true(radio.is_selected(), 'Rejecting navigation lost the draft')
            dock_library()
            dialog()
            click(button('放弃并离开'))
            wait(lambda: driver.current_url.rstrip('/').endswith('/library'))
            assert_true(invoke('settings_get', {'section':'general'}) == baseline, 'Discard unexpectedly wrote settings')
            driver.save_screenshot(str(args.output / 'D17-native-leave.png'))
        case('WIN-D17-NATIVE-DRAFT-GUARD', native_leave_guard)

        def native_saved_summaries():
            go_path('/settings')
            names = ('当前主题','阅读字体','启动页','默认播放倍速')
            def preferences():
                panel = label('当前偏好')
                values = {}
                for name in names:
                    item = next((e for e in panel.find_elements(By.TAG_NAME, 'button') if e.text.strip().startswith(name)), None)
                    if item is None:
                        return None
                    values[name] = item.find_elements(By.TAG_NAME, 'p')[1].text
                if any(any(s in value for s in ['读取','不可用','未确认','…','—']) for value in values.values()):
                    return None
                return values
            baseline = wait(preferences)
            sections = ('general','appearance','reading','playback')
            saved = {s:invoke('settings_get', {'section':s}) for s in sections}
            settings_section('通用')
            choose_library_draft()
            settings_section('总览')
            assert_true(wait(preferences)==baseline, 'General draft leaked into native summaries')
            settings_section('外观')
            saved_form_ready()
            group = label('主题')
            click(next(e for e in group.find_elements(By.TAG_NAME,'button') if e.text.strip()=='深色'))
            settings_section('总览')
            assert_true(wait(preferences)==baseline, 'Appearance draft leaked into native summaries')
            settings_section('阅读')
            saved_form_ready()
            font=label('默认字体')
            assert_true(font.get_attribute('role')=='combobox','Missing accessible font selector')
            click(font)
            wait(lambda:font.get_attribute('aria-expanded')=='true')
            click(wait(lambda: next((e for e in driver.find_elements(By.CSS_SELECTOR,'[role="option"]')
                                     if e.is_displayed() and e.text.strip()=='系统无衬线'),None)))
            wait(lambda:font.get_attribute('aria-expanded')=='false' and '系统无衬线' in font.text)
            wait(lambda:'有未保存的修改' in driver.find_element(By.TAG_NAME, 'body').text)
            settings_section('总览')
            assert_true(wait(preferences)==baseline, 'Reading font draft leaked into native summaries')
            settings_section('播放')
            saved_form_ready()
            group=label('默认倍速')
            click(next(e for e in group.find_elements(By.TAG_NAME,'button') if e.text.strip()=='1.5x'))
            settings_section('总览')
            assert_true(wait(preferences)==baseline, 'Playback draft leaked into native summaries')
            assert_true({s:invoke('settings_get', {'section':s}) for s in sections} == saved,
                        'Unsaved native drafts changed backend settings')
            driver.save_screenshot(str(args.output / 'D23-native-confirmed-summaries.png'))
            dock_library()
            click(button('放弃并离开'))
        case('WIN-D23-NATIVE-CONFIRMED-SUMMARIES', native_saved_summaries)

    write_report()
    try:
        embedded = json.loads(subprocess.check_output([str(args.application), "--verify-bundle"],
                                                       text=True, encoding="utf-8", env=env))
        assert_true(embedded["commit"] == expected_sha and not embedded["dirty"],
                    "Candidate does not embed the requested clean source assets")
        report["embeddedFrontend"] = {k: embedded[k] for k in ["version", "commit", "dirty"]}
        if args.uia:
            application_process = subprocess.Popen([str(args.application)], env=env,
                stdout=application_log, stderr=subprocess.STDOUT)
            accessibility_fallback()
            if application_process.poll() is not None:
                raise RuntimeError("The native application exited during UI acceptance")
            window = Desktop(backend="uia").window(process=application_process.pid, title="栖阅 Haven")
            window.close()
            assert_true(application_process.wait(timeout=30) == 0, "Native window did not close cleanly")
        else:
            exercise_webdriver()
    except Exception:
        report["fatal"] = traceback.format_exc()[-6000:]
        try:
            windows = Desktop(backend="uia").windows(title_re=".*栖阅.*", visible_only=True)
            report["visibleApplicationWindows"] = [{"title": w.window_text(), "rectangle": str(w.rectangle()),
                "controls": [{"type": c.element_info.control_type, "name": c.window_text()[:300]} for c in w.descendants()[:90]]} for w in windows]
            processes = subprocess.check_output(['pwsh', '-NoProfile', '-Command',
                "Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('haven-tauri.exe','msedgewebview2.exe') } | Select-Object Name,ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"], timeout=15)
            report['nativeProcesses'] = processes.decode('utf-8', errors='replace')[-12000:]
            from PIL import ImageGrab
            ImageGrab.grab().save(args.output / "native-desktop-at-failure.png")
        except Exception as snapshot_error:
            report["desktopCaptureError"] = str(snapshot_error)[:1000]
        recovered=False
        if not args.uia and driver is None and application_process is not None and application_process.poll() is None:
            try:
                accessibility_fallback()
                report['webDriverUnavailable']=report.pop('fatal')
                recovered=True
            except Exception as fallback_error:
                report['fallbackError']=type(fallback_error).__name__+': '+str(fallback_error)[:2000]
        if not recovered:
            raise
    finally:
        if driver:
            try:
                driver.quit()
            except Exception:
                pass
        if server is not None:
            server.stop()
        if application_process is not None and application_process.poll() is None:
            application_process.terminate()
        application_log.close()
        report["applicationLogTail"] = (args.output / "native-application.log").read_text(encoding="utf-8", errors="replace")[-6000:]
        server_log.close()
        report["driverLogTail"] = (args.output / "tauri-driver.log").read_text(encoding="utf-8", errors="replace")[-10000:]
        write_report()
    if any(item['result'] != 'pass' for item in report['cases']):
        raise SystemExit(1)


if __name__ == "__main__":
    main()

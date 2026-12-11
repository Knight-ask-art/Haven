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
            "WIN-REAL-PDF-IMPORT", "WIN-REAL-PDF-RESTART-RESUME"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--application", type=Path, required=True)
    parser.add_argument("--edge-driver", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if platform.system() != "Windows":
        parser.error("This suite requires actual Windows; Linux/Wine is not evidence.")
    from selenium import webdriver
    from selenium.webdriver.common.by import By
    from selenium.webdriver.common.keys import Keys
    from selenium.webdriver.common.action_chains import ActionChains
    from selenium.webdriver.support.ui import WebDriverWait
    from pywinauto import Desktop
    from reportlab.pdfgen import canvas

    args.output.mkdir(parents=True, exist_ok=True)
    fixture = args.output / "fixtures" / "Haven Windows Fixture.pdf"
    fixture.parent.mkdir(parents=True, exist_ok=True)
    pdf = canvas.Canvas(str(fixture))
    pdf.setTitle("Haven Windows Fixture")
    for page in range(1, 4):
        pdf.drawString(72, 720, f"Haven Windows native acceptance page {page}")
        pdf.drawString(72, 680, "Synthetic disposable content; no personal media.")
        pdf.showPage()
    pdf.save()
    report = {"sourceCommit": EXPECTED_SHA, "platform": platform.platform(),
              "applicationSha256": hashlib.sha256(args.application.read_bytes()).hexdigest(),
              "scope": "Windows native smoke; not full PR audit acceptance",
              "cases": [{"id": identifier, "result": "not-run"} for identifier in CASE_IDS]}
    pe = args.application.read_bytes()
    pe_offset = int.from_bytes(pe[60:64], "little")
    report["peMachine"] = hex(int.from_bytes(pe[pe_offset + 4:pe_offset + 6], "little"))
    driver = None
    server_log = (args.output / "tauri-driver.log").open("w", encoding="utf-8")
    # No GitHub token is inherited by the application/test driver.
    env = {k: v for k, v in os.environ.items()
           if not any(s in k.upper() for s in ("TOKEN", "SECRET", "PASSWORD", "API_KEY"))}
    server = subprocess.Popen(["tauri-driver", "--native-driver", str(args.edge_driver)],
                              stdout=server_log, stderr=subprocess.STDOUT, env=env)

    def write_report():
        (args.output / "native-acceptance.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    def case(identifier, action):
        started = time.monotonic()
        record = next(item for item in report["cases"] if item["id"] == identifier)
        record["result"] = "fail"
        try:
            action()
            record["result"] = "pass"
        except Exception as exc:
            record["error"] = type(exc).__name__ + ": " + str(exc)[:2000]
            if driver:
                try:
                    driver.save_screenshot(str(args.output / f"{identifier}-failure.png"))
                except Exception:
                    pass
            raise
        finally:
            record["seconds"] = round(time.monotonic() - started, 2)
            write_report()

    def connect():
        options = webdriver.EdgeOptions()
        options.set_capability("tauri:options", {"application": str(args.application)})
        last = None
        for _ in range(30):
            try:
                result = webdriver.Remote("http://127.0.0.1:4444", options=options)
                result.set_script_timeout(30)
                return result
            except Exception as exc:
                last = exc
                time.sleep(1)
        raise RuntimeError("Native WebDriver session failed") from last

    def wait(condition, timeout=30):
        return WebDriverWait(driver, timeout).until(lambda _: condition())

    def button(text):
        return wait(lambda: next((e for e in driver.find_elements(By.TAG_NAME, "button")
                                 if e.is_displayed() and e.text.strip() == text), None))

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

    def native_folder(cancel=False):
        native = None
        for _ in range(30):
            windows = Desktop(backend="uia").windows(class_name="#32770", visible_only=True)
            if windows:
                native = windows[-1]
                break
            time.sleep(0.5)
        assert_true(native is not None, "Real Windows folder dialog did not open")
        native.set_focus()
        if cancel:
            native.type_keys("{ESC}")
            return
        native.type_keys("%d")
        native.type_keys(str(fixture.parent), with_spaces=True)
        native.type_keys("{ENTER}")
        native.child_window(auto_id="1", control_type="Button").wait("enabled", timeout=15).click_input()

    def canvas_page(page):
        elements = driver.find_elements(By.CSS_SELECTOR, f'canvas[aria-label="PDF 第 {page} 页"]')
        return bool(elements) and driver.execute_script(
            "return arguments[0].width>0 && arguments[0].height>0", elements[0])

    def open_fixture():
        entry = wait(lambda: next((e for e in driver.find_elements(By.XPATH,
                     "//*[text()='Haven Windows Fixture']") if e.is_displayed()), None), 60)
        entry.click()
        wait(lambda: canvas_page(1) or canvas_page(2), 60)

    try:
        embedded = json.loads(subprocess.check_output([str(args.application), "--verify-bundle"],
                                                       text=True, encoding="utf-8", env=env))
        assert_true(embedded["commit"] == EXPECTED_SHA and not embedded["dirty"],
                    "Candidate does not embed clean PR #75 source assets")
        report["embeddedFrontend"] = {k: embedded[k] for k in ["version", "commit", "dirty"]}
        driver = connect()
        report["webDriverCapabilities"] = {k: v for k, v in driver.capabilities.items()
                                         if k in ["browserName", "browserVersion", "platformName"]}
        case("WIN-NATIVE-BOOT", lambda: wait(lambda: driver.execute_script(
             "return !!window.__TAURI_INTERNALS__ && document.body.innerText.includes('栖阅')")))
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
            button("用示例 PDF 试读").click()
            wait(lambda: canvas_page(1), 60)
            label("下一页").click()
            wait(lambda: canvas_page(2))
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
        case("WIN-REAL-PDF-IMPORT", real_import)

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
        case("WIN-REAL-PDF-RESTART-RESUME", restart)
    except Exception:
        report["fatal"] = traceback.format_exc()[-6000:]
        raise
    finally:
        if driver:
            try:
                driver.quit()
            except Exception:
                pass
        server.terminate()
        try:
            server.wait(timeout=10)
        except subprocess.TimeoutExpired:
            server.kill()
        server_log.close()
        write_report()


if __name__ == "__main__":
    main()

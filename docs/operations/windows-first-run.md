---
doc_id: operations.windows-first-run
type: canonical
status: active
owner: repository-steward
visibility: public
source_of_truth: desktop-first-run-and-installer-acceptance
last_reviewed: 2026-12-09
review_after: 2027-03-09
---

# Windows first-run acceptance / Windows 首次使用验收

This is an acceptance checklist, not a completed test report.

Use Windows 10/11 in a fresh VM or a disposable Windows user profile. Record the installer name and SHA‑256, source commit, OS build, and WebView2 version. Use an installer built from the commit being tested; an older published installer or browser mock is not evidence for this change. Do not launch against an existing Haven profile or point the scanner at personal folders.

在干净的虚拟机或临时 Windows 用户下使用待验收安装包。记录安装包名称、SHA‑256、构建提交、Windows 和 WebView2 版本；不要复用日常账号的栖阅资料库或扫描个人目录。

Prepare disposable folders outside Haven's app data: one with a known-good PDF of at least three pages, one empty, one with only unsupported content (a plain `.bin` file), and one large enough to leave a scan running while switching pages. Optional: include a PDF which Windows denies this test user's read permission; verify the denial independently rather than inferring it from an empty index. Use an interior page for resume; the bundled two-page preview is for the isolated sample test, not this assertion.

1. **Install / 安装:** Install and launch from the Windows Start menu with no config or sign-in. Verify the first-content card on Home and the same entry in the empty Library. Cancel the native folder picker; verify no scan starts and the card remains usable. Use **稍后再说**; verify navigation still works and the empty Library retains the add-folder entry.
2. **Optional sample / 示例试读:** Open the bundled PDF, turn to page 2, then close it with Escape and again with its close control. Check keyboard focus returns to the launch button. Verify no synthetic library entry, bookmark, or footprint appeared.
3. **Real import and resume / 本地导入与续读:** Choose the folder with a real PDF and wait for indexing. Open the actual indexed PDF through the onboarding entry, verify a rendered page (not just a route change), turn to page 2 and allow progress to save. Fully exit Haven, reopen, and reopen that PDF through Library or Footprints. Verify the rendered page and page indicator restore to page 2.
4. **No supported content / 无可用内容:** In a fresh profile or VM snapshot, try the empty and unsupported-only folders separately. Verify neither offers a false success or an open action. If the scanner reports errors, verify the UI does not confuse them with a proven clean empty folder. For a folder with one good item and one independently unreadable item, verify a partial result shows errors and never claims a first open until the good content actually renders. Verify recovery: select a different folder or retry.
5. **Leave during a scan / 扫描期间切页:** Select the large test folder, leave while the scan is active, and return to the first-content or Storage screen. Verify progress still refers to the same task, cancellation is available without starting another scan, and the UI distinguishes cancellation from completion. Repeat and let it finish to verify the result is visible after returning.
6. **Record / 留痕:** Mark each step passed/failed/not run. Note visible UI state and any difference between setup, folder analysis, and reader behavior; redact paths/user data in evidence shared outside the test profile.

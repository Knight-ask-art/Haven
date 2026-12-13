# PR #75 Windows native acceptance

Application target: `6840a69bfcbe1ee9b1cbd7e432d89479220858d7` (PR #75 final head).
The harness is kept separate from that checkout. No application source or test
assertions are weakened. Nothing is released or signed by this workflow.

Run the existing Public CI workflow on this harness branch with the boolean
`windows_acceptance_only=true`. This builds an exact-source NSIS candidate,
installs it into a disposable path containing spaces and Chinese characters,
checks its embedded source identity, and exercises a real Tauri/WebView2 window.
The Microsoft Edge driver must pass Authenticode verification. The harness uses
its native WebView2 capability directly, with bounded session timeouts and verbose
driver diagnostics; the application is not replaced by an Edge browser tab. Only generated
PDF content and a fresh hosted-runner profile are used.

The bounded checks cover native boot, the first-content dialog, its two
window sizes and native Tab/Shift+Tab, native folder-picker cancellation, sample
PDF page rendering and out-of-range page entry (part of C04), real folder import,
and real PDF page-two resume after closing/relaunching the application. Results
distinguish pass, fail and not-run. A check run and downloadable JSON/screenshots
are produced, including source/candidate/installer hashes and Windows/WebView2
versions. A hosted Windows Server runner is not Windows 10/11 desktop certification.

The audit stage also exercises real native Ctrl+K preservation (D14), expanded
year-filter collapse with an applied filter and retained draft (D01), the actual
settings keep/discard navigation dialog (D17), and all four confirmed summaries
while real settings forms hold unsaved drafts (D23). It uses production IPC for
read-only settings verification, never a mock bridge. Independent UI checks
continue after a failed PDF scenario; dependent resume is explicitly blocked if
the required saved page was not established. Raster checks require nonblank
canvas pixels, and the sample's second raster must differ from its first.

`windows_runner=windows-11-arm` selects an actual Windows 11 ARM hosted VM. Keep
architecture/OS evidence separate from the x64 hosted Windows Server run.
Once a candidate has been preserved, `reuse_candidate_run_id` reuses that exact
installed tree for subsequent UI checks. Its clean embedded PR identity is
verified again, and the report labels this as restored content, not a new install.

`pr75-matrix.json` preserves all 77 audit rows mentioning Windows/native gaps.
Only 35 rows explicitly record changes included in PR #75. The other rows include
unpublished fixes and unresolved defects. The cited unpublished combination
`2fb0301` is not available through this repository's commit API. Do not silently
test unrelated remote branches as if they contained that combination.

These checks **do not** close all audit rows. Real Chinese IME,
external players, removable-disk/reparse-point behavior, actual provider faults,
installation on the supported Windows 10/11 OS versions and unpublished patches
need their own evidence. The runtime/release film-TV matrix is also separate.

The optional `soak-active` lifecycle mode preserves the original one-hour `soak`
idle check and adds a separate two-hour real-UI run. It repeatedly changes the
imported synthetic PDF between pages through its exposed page control, verifies
the rendered page and saved SQLite resume position, and samples private bytes,
handles, process count, and CPU for the complete Haven process tree every 30
seconds. The first ten minutes are treated as warmup for leak trends. After
warmup, the first and last ten-minute median windows are compared; sustained
memory or handle growth beyond the recorded allowance, or at least eight of
the last ten samples using 0.85 CPU cores or more, fails the active mode. Bounded raw aggregate
samples go to `active-samples.json`; at most five periodic UI screenshots are
kept. Paths and document contents are not written to these samples. Run it by
selecting `soak-active` in the existing manually dispatched Windows lifecycle
workflow; the legacy `soak` thresholds and behavior are unchanged.

When hosted WebView2 does not expose its debugger, a bounded Windows UI
Automation fallback checks actual rendered controls, first-dialog containment
and real Tab/Shift+Tab, folder cancellation against the actual read-only SQLite
database, and actual sample PDF raster/page-entry behavior. The same UIA path also exercises Ctrl+K, settings draft navigation and confirmed
summaries, filter collapse, real PDF import, and resume. These operate on actual
Windows controls and verify persisted settings/progress through a read-only
connection to the disposable application database. A failed prerequisite keeps
its dependent scenario blocked. Successful UIA recovery is recorded separately
from the unavailable WebDriver transport. UIA window
measurements record requested outer dimensions and actual native/document bounds.

The optional `application_commit` input must be a full source commit. It permits
a separately recorded repair candidate without changing the default PR #75
baseline. Build/manifest guards, runtime provenance and check-run target all use
that exact commit. Fresh builds run the resource protocol Rust contract tests.
The import fixture includes new empty MP4/CBZ alongside the healthy PDF; the
resource-count assertion is recorded before reader startup so a separate PDF
render failure does not erase successful scan evidence.

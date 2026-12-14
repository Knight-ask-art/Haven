<div align="center">
  <img src="assets/haven-banner.png" alt="Haven" width="720" />

  <img src="assets/haven-icon.png" alt="Haven icon" width="112" />

  <h1>Haven (栖阅)</h1>

  <p>A local-first personal space for stories, media, and reading progress.</p>

  <p>
    <a href="README.md">简体中文</a>
    · <a href="https://github.com/Knight-ask-art/Haven">GitHub</a>
    · <a href="LICENSE">MIT License</a>
  </p>

  <p>
    <strong><a href="https://github.com/Knight-ask-art/Haven/releases/latest">Download for Windows</a></strong>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" alt="Tauri 2" />
    <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=111827" alt="React 19" />
    <img src="https://img.shields.io/badge/Rust-1.94.1-000000?logo=rust&logoColor=white" alt="Rust 1.94.1" />
    <img src="https://img.shields.io/badge/platform-Windows-0078D4?logo=windows&logoColor=white" alt="Windows" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2ea44f" alt="MIT License" /></a>
  </p>
</div>

## Download for Windows

**[Download the desktop app from GitHub Releases](https://github.com/Knight-ask-art/Haven/releases/latest)**. Under **Assets**, choose a Windows installer (`.exe` or `.msi`), not a **Source code** archive. You do not need Node.js or Rust to run the desktop app.

On first launch with an empty library, Haven opens a first-run dialog. Add a local folder containing a PDF, then open a document when scanning finishes. You can dismiss the dialog and reopen it from Home or the empty Library. There is no account, sign-in, AI setup, or cloud-drive connection required. If your release does not yet show the first-run dialog, add and scan the folder from **Settings → Storage**, then open it in **Library**.

Before upgrading, close Haven and back up the entire `%APPDATA%\com.haven.reader` folder and any external media. See the [Windows recovery guide (Chinese)](docs/operations/windows-library-recovery.md) for snapshot verification and restoration to a new location.

To preview the interface or build from source, see [Developer preview and builds](#developer-preview-and-builds).

## Overview

<b>Haven (栖阅)</b>
Haven (栖阅) is a Local-first desktop reading and multimedia library management
tool.

The project combines a system-level backend with a modern frontend: file
indexing, reading progress, media favorites, history, annotations, and settings
are all powered by local Rust + SQLite to keep performance high and data
private; React is used solely for interaction and presentation.

Core features

Local-first: No account is required; all local reading, media management, and
data organization capabilities are available without signing in.

Rust + SQLite storage engine: Efficiently manages large metadata collections
and local file indexes with low resource usage and responsive queries.

Controlled network security model: Network fetching, remote image loading, and
external Provider calls are restricted by strict source allowlists and resource
isolation policies to reduce privacy risks.

Clean public repository architecture: The open-source repository focuses on the
runnable core product, product test source, build configuration, and public
contract examples, keeping the engineering structure concise and transparent.

## Core capabilities

- Register local folders, scan media, and organize Work → Edition → MediaItem.
- Play local and controlled remote video resources.
- Read TXT, Markdown, EPUB, PDF, and HTML/Article content through controlled
  session resources. PDF rendering uses the bundled PDF.js runtime.
- Read CBZ archives and direct image directories in single-page, double-page,
  strip, and RTL/LTR modes, with bounded preloading and bad-page isolation.
- Keep favorites, progress, playback/reading history, markers, and resource-
  level Reading/Comic preferences with restart recovery.
- Ctrl+K searches the local library by default. Enable online search and submit
  to send the query to enabled sources. Partial results remain available if a source fails.
- Queue offline downloads with restart recovery, storage admission checks, and
  a unified notice center.
- Cache artwork through the backend, use type-specific default-cover fallbacks,
  and self-heal missing cache files. The frontend never fetches third-party
  posters directly.
- Use the `Ctrl+Shift+S` player shortcut to capture a bounded JPEG through a
  Windows save dialog. The default directory is `Downloads/Haven/Screenshots`.
- Apply strict CSP, minimal Tauri capabilities, generated command/ACL checks,
  and redacted structured logs.

## Supported formats and boundaries

The first release targets Windows local content: video, TXT, Markdown, EPUB,
PDF, HTML, CBZ, and image directories. See [CHANGELOG.md](CHANGELOG.md) for
the detailed support matrix, known limitations, and compatibility notes.

The film/TV optimization branch is adding controlled external subtitles. The
current implementation covers encoding normalization, track switching, and
resource lifecycles for SRT/VTT/SBV, but it has not completed the four-layer
runtime/release acceptance and must not be presented as a `v0.1.0-beta.1`
release capability. Audio-track selection and user-controlled HEVC decoding
remain unavailable. OCR/translation, Sync, and full local-data deletion
require separate foundations and risk reviews. The AI workbench is wired to
real typed IPC and consumers; live provider responses still await acceptance
against a locally configured credential. Auto-update signing is wired to
the Tauri updater, but installable releases are only
available after the maintainer configures signing secrets and publishes a
signed GitHub Release. The beta route is `0.1.0-beta.1`; `0.1.0` is reserved for
the stable release. Long-running playback, very large EPUB/comic libraries,
and extreme download-worker conditions remain user-feedback areas rather than
unsupported guarantees.

This release is Windows desktop only. Android and iOS builds are outside the
current product scope.

## Built-in sources

All built-in sources are expected to provide a real search implementation. The
public capability table, source types, configuration requirements, upstream
limits, and privacy boundary are documented in [SOURCES.md](SOURCES.md).

## Architecture and public fixtures

```text
React UI
  -> Feature Hook / Action
  -> Typed HavenClient
  -> Tauri Command
  -> Application Service
  -> Domain / Repository Port
  -> Infrastructure (SQLite, files, network, Windows)
```

Rust + SQLite are the persistence authority. Browser Mock is explicit and does
not silently become the production Tauri path. Image bytes, video frames, PDF
pages, and comic originals are delivered through controlled resource protocols
or bounded uploads instead of ordinary JSON IPC.

`contracts/ipc/v1/fixtures/` contains deterministic, sanitized public examples
used by the Browser Mock client. These are contract samples, not desktop
acceptance screenshots, diagnostic logs, or real user data.

## Developer preview and builds

### Browser UI preview (Mock)

Install Node.js 22. The development server uses demo data. It does not read local folders and cannot verify real scans, SQLite, or resume after restart.

```powershell
cd 前端/app
npm ci
npm run dev
```

### Standalone Windows desktop build

Also install Rust 1.94.1 from [rust-toolchain.toml](rust-toolchain.toml) and the Windows build tools required by Tauri 2. Build a standalone custom-protocol desktop executable without a `localhost:1420` server:

```powershell
cd 前端/app
npm ci
npm run build
cd ../../src-tauri
cargo build --locked --features custom-protocol
```

The root `build.ps1` script performs the dependency installation, frontend
build, and Tauri build in one command. Use `-SkipInstall` when dependencies are
already present.

Before release, use the [Windows first-run checklist](docs/operations/windows-first-run.md) to verify the installer, a real PDF scan, and resume after restarting. Browser preview does not cover these checks.

## Development checks

Product tests are public source and run in CI. Generated output, local logs,
diagnostic exports, and desktop acceptance evidence are not part of the public
tree.

```powershell
cd 前端/app
npm run ci:check

cd ../../后端
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace --locked
cargo build --workspace

cd ../src-tauri
cargo fmt --all -- --check
cargo clippy --all-targets -- -D warnings
cargo test --locked
cargo build --locked --features custom-protocol
```

## Diagnostics and issue reports

The Settings page can preview and export a redacted diagnostic report. It
contains a report ID, build/system/mode metadata, stable error codes, and a
limited sanitized log summary. It does not include databases, media files,
book contents, search terms, cookies, tokens, signed URLs, full URLs, or
absolute paths. After explicit confirmation, the user can open the fixed Haven
GitHub Issue template and attach the exported report manually.

Haven never stores or sends a GitHub token without user authorization. For a
security issue, follow [SECURITY.md](SECURITY.md) and do not paste credentials
or complete diagnostic exports into a public issue.

## Releases and updates

Source control contains product code, public tests, and build configuration.
Windows installers,
MSI/NSIS archives, updater signatures, `latest.json`, checksums, and release
notes belong in GitHub Releases rather than `main`.

The Tauri updater checks the fixed HTTPS GitHub Release endpoint and verifies
minisign metadata before installation. The signing private key is configured
only as GitHub Actions secrets; it is never committed to this repository.

## Documentation

- [Documentation home](docs/README.md)
- [User configuration reference](用户配置参考.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)

## License

Haven source code is released under the [MIT License](LICENSE). Third-party
dependencies and other licensed material remain subject to their respective
licenses and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

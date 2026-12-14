<div align="center">
  <img src="assets/haven-banner.png" alt="Haven" width="720" />

  <br>

  <img src="assets/haven-icon.png" alt="栖阅 Haven 图标" width="112" />

  <h1>栖阅 Haven</h1>

  <p>一个本地优先、面向 Windows 的个人内容空间，让所有故事在一个地方继续。</p>

  <p>
    <a href="https://github.com/Knight-ask-art/Haven">GitHub</a>
    · <a href="LICENSE">MIT License</a>
    · <a href="README.en.md">English</a>
  </p>

  <p>
    <strong><a href="https://github.com/Knight-ask-art/Haven/releases/latest">下载 Windows 版</a></strong>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Tauri-2-24C8DB?logo=tauri&logoColor=white" alt="Tauri 2" />
    <img src="https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=111827" alt="React 19" />
    <img src="https://img.shields.io/badge/Rust-1.94.1-000000?logo=rust&logoColor=white" alt="Rust 1.94.1" />
    <img src="https://img.shields.io/badge/platform-Windows-0078D4?logo=windows&logoColor=white" alt="Windows" />
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-2ea44f" alt="MIT License" /></a>
  </p>
</div>

## 下载 Windows 版

**[前往 GitHub Releases 下载安装包](https://github.com/Knight-ask-art/Haven/releases/latest)**。在发布页的 **Assets** 中选择 Windows 安装包（`.exe` 或 `.msi`），不要下载 **Source code** 压缩包。使用桌面版不需要安装 Node.js 或 Rust。

第一次使用，打开栖阅，空媒体库首次会自动打开入门指引。添加一个放有 PDF 的本地文件夹，等扫描结束后打开文档。也可以先关闭弹窗，再从首页或空媒体库打开指引。不需要注册、联网登录、配置 AI 或连接网盘。旧版本若没有入门弹窗，可从「设置 → 存储」添加并扫描目录，再从「媒体库」打开文件。

准备升级或迁移电脑？请先阅读 [Windows 安装、升级和资料库恢复](docs/operations/windows-library-recovery.md)。

只想查看界面或从源码构建？跳到[开发者预览与构建](#开发者预览与构建)。

## Overview

<b>Haven (栖阅)</b>
Haven（栖阅）是一个以 Local-first（本地优先）为核心理念的桌面阅读与多媒体库管理工具。

项目采用系统级底层与现代前端结合的架构：文件索引、阅读进度、媒体收藏、历史记录、标注及配置全部由本地 Rust + SQLite 驱动，这些记录保存在本机；使用在线来源搜索时，查询词会发送给已启用的来源；React 仅作为纯粹的交互与展示层。

核心特性
本地优先 (Local-first)：零账号依赖，无需登录即可完整使用所有本地阅读、媒体管理与数据组织能力。

Rust + SQLite 存储引擎：在本机保存作品元数据与文件索引，支持按分类浏览和全文搜索。

受控的网络安全模型：网络抓取、远程图片加载与外部 Provider 调用均受到严格的来源白名单与资源隔离策略限制，防范隐私泄露。

干净的公开仓库架构：开源仓库聚焦于核心可运行产品、产品测试源码、构建配置及公开契约样例，保持工程结构精简透明。

## Core capabilities

- 本地目录登记、扫描、SQLite 媒体库和 Work → Edition → MediaItem 路由。
- 视频、TXT/Markdown/EPUB/PDF/HTML 阅读与受控 Session Resource；PDF 使用本地打包的 PDF.js。
- CBZ 与图片目录的受控漫画页面协议，支持单页、双页、条漫、RTL/LTR、预加载和坏页隔离。
- 收藏、进度、播放/阅读历史、标记和资源级 Reading/Comic 偏好，支持 CAS 与关闭后重启恢复。
- 按 Ctrl+K 默认只搜索本地媒体库。勾选「同时搜索在线来源」并提交后，才会向已启用的来源发送搜索词。部分来源失败时仍可查看已有结果或重试。
- 本地 Offline Download、队列操作、重启恢复、软限速、空间准入和统一 Notice Center。
- Artwork Cache、默认封面 fallback、离线读取和缓存自愈；前端不直接请求第三方海报。
- 严格 CSP、最小 Tauri Capability、命令清单/ACL 一致性检查和脱敏日志。
- 播放器 `Ctrl+Shift+S` 截图：受限 JPEG 分块上传，Windows 原生保存对话框，默认保存到“下载 / 栖阅 / 截图”。
- 设置页的 General、Appearance、Playback、Reading、Comic、Downloads、Privacy、Sources、Storage、AI 工作台、Updates 和 About 真实数据闭环；Sync 等未接入分区会明确显示不可用，未配置签名发布时更新安装也会安全显示不可用。
- 来源管理支持内置来源与用户登记的自定义来源（OPDS、CMS10、M3U、RSS/Atom、Komga/Kavita）；自定义来源可指向私网、回环与本地 DNS 名称。
- 存储支持本地目录与 Google Drive 只读 PDF（需部署方配置 OAuth 客户端）；AI 工作台（栖伴）支持 Provider 配置、模型目录、Agent 提案与 MCP / Skills 管理。

## Architecture

```text
React UI
  -> Feature Hook / Action
  -> Feature API / Gateway
  -> Typed HavenClient
  -> Tauri Command
  -> Application Service
  -> Domain / Repository Port
  -> Infrastructure (SQLite, files, network, Windows)
```

Rust + SQLite 是持久化事实源。前端的 Mock 只在显式浏览器开发模式存在；独立 Tauri custom-protocol 构建不会回退到演示数据。图片字节、视频帧、PDF 页面和漫画原图不进入 JSON IPC，而是使用受控资源协议或有界上传。

`contracts/ipc/v1/fixtures/` 是随仓库公开的、脱敏且稳定的 IPC 契约样例，供 Browser Mock 构建使用；它不是验收测试、诊断日志或用户数据目录。

## Supported formats and boundaries

目前支持的 Windows 本地内容核心有：视频、TXT、Markdown、EPUB、PDF、HTML、CBZ 和图片目录。支持范围、已知限制和升级说明请参阅[公开变更记录](CHANGELOG.md)。

影视优化分支正在接入受控外挂字幕：当前实现覆盖 SRT/VTT/SBV 的编码归一化、轨道切换与资源生命周期，但尚未完成 runtime/release 四层验收，不能宣称已进入 `v0.1.0-beta.1` 发布能力。音轨切换和 HEVC 控制仍未开放；OCR/翻译、Sync 和“清除全部本地数据”需要独立 Foundation/风险评审后再开放。AI 工作台已接入真实 typed IPC 与消费者，但真实 Provider 响应尚待本机凭据下的联调验收。自动更新在签名 Release 正式发布前保持不可用。

## 开发者预览与构建

### 浏览器界面预览（Mock）

仅用于查看界面：开发服务器默认使用演示数据，不读取本地目录，也不能验证真实扫描、SQLite 或续读。安装 Node.js 22 后运行：

```powershell
cd 前端/app
npm ci
npm run dev
```

### 独立 Windows 桌面构建

另需仓库锁定的 Rust 1.94.1 和 Tauri 2 所需的 Windows 构建工具。使用 custom-protocol 构建可独立启动的调试程序（不依赖 `localhost:1420`）：

```powershell
cd 前端/app
npm ci
npm run build
cd ../../src-tauri
cargo build --locked --features custom-protocol
```

也可以在仓库根目录运行 `.\build.ps1` 一键完成依赖安装、前端构建和 Tauri 构建；已有依赖时可使用 `.\build.ps1 -SkipInstall`。

发布前在干净的 Windows 环境按[首次使用验收清单](docs/operations/windows-first-run.md)检查安装包、真实本地 PDF 扫描和重启续读。浏览器预览不能替代这些检查。

## Development checks

公开发布流水线运行静态检查、产品自动化测试和构建步骤。产品测试源码属于公开仓库的一部分；真机验收记录、诊断输出和本地测试资料不随仓库分发。

```powershell
cd 前端/app
npm run ci:check

cd ../..
python tools/film-tv/evidence-check.py --layer contract

cd 后端
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo build --workspace

cd ../src-tauri
cargo fmt --all -- --check
cargo clippy --all-targets -- -D warnings
cargo build --locked --features custom-protocol
```

## Diagnostics and issue reports

设置页提供脱敏诊断报告预览和本地导出。报告只包含报告 ID、版本/系统/运行模式、稳定错误码和经过脱敏的有限日志；不会包含数据库、媒体文件、正文、搜索词、Cookie、Token、Signed URL、完整 URL 或绝对路径。用户确认后可以打开固定的 Haven GitHub Issue 模板，并在页面中手动附加导出的报告。

Haven 不会在没有用户授权的情况下保存或发送 GitHub Token。发现安全问题请阅读 [SECURITY.md](SECURITY.md)，不要在公开 Issue 中粘贴凭据或完整诊断导出。

## Updates

Tauri 桌面版本已经接入固定的 HTTPS GitHub Release 检查链；在维护者配置签名私钥并发布签名 Release 前，`v0.1.0-beta.1` 设置页只显示“更新不可用/检查失败”，不会安装未签名文件。正式开放后，用户确认才会安装由 Tauri Updater 校验 minisign 签名的 Windows 被动更新包；签名私钥只配置在 GitHub Actions Secret，仓库不保存私钥。版本路线固定为：内测 `0.1.0-beta.1`，正式版 `0.1.0`。

## Documentation

- [文档中心](docs/README.md)
- [公开变更记录](CHANGELOG.md)
- [内置来源能力表](SOURCES.md)
- [用户配置参考](用户配置参考.md)
- [第三方许可说明](THIRD_PARTY_NOTICES.md)
- [影视四层验收合同](contracts/film-tv/README.md)

## License

Haven 自有代码以 [MIT License](LICENSE) 发布。仓库中的第三方依赖和其他受许可约束的材料仍受各自许可证与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 约束。

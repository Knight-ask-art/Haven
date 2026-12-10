# 参与贡献

感谢你为栖阅 Haven 提交改进。项目目前以 Windows 本地优先能力为重点，欢迎提交可复现的 bug、文档修正和小范围功能改进。

## 提交前准备

1. 使用仓库提供的 Node.js 与 Rust 版本：Node.js 22、Rust 1.94.1。`rust-toolchain.toml` 会让 rustup 自动选择该版本。
2. 在 `前端/app` 安装依赖并运行 `npm run ci:check`（包含公开前端测试）。
3. 在 `后端` 运行 `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace --locked` 和 `cargo build --workspace`。
4. 如果修改了 Tauri 界面或 IPC，在前端构建完成后从 `src-tauri` 运行 `cargo fmt --all -- --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test --locked` 和 `cargo build --locked --features custom-protocol`。

公共 CI 会重复执行这些检查。产品单元/集成测试源码属于公开仓库的一部分；生成的 `dist/`、`target/`、日志、诊断导出、真机验收证据和本地测试资料不应提交。

## 开发测试 CLI

在可信的 Haven **源码 checkout** 使用 Python 3.11+。它是开发者测试入口，不是安装包自带的播放器或 MCP 服务。可从任意目录按脚本路径调用，不需全局安装，也不会自动安装工具或下载依赖。

```powershell
# 在仓库根目录；macOS/Linux 将 py -3 换成 python3
py -3 tools/haven.py --version
py -3 tools/haven.py list
py -3 tools/haven.py test smoke
py -3 tools/haven.py doctor --suite video
py -3 tools/haven.py test video
py -3 tools/haven.py test regression --plan
py -3 tools/haven.py test regression --json
$LASTEXITCODE
```

| 套件 | 实际范围 |
| --- | --- |
| `smoke`（默认） | 不要求 Node/Rust，核对版本、公开文档、影视验收矩阵与证据检查器合成用例。不是实播。 |
| `video` | 前端播放器与搜索页 Vitest 用例，包括书签和失败反馈；不启动 WebView。 |
| `frontend` | 已有 `npm run ci:check`，包括前端全量测试及生产构建。 |
| `backend` | 已有 Rust 工作区全部非 ignored 测试，使用锁文件和离线 Cargo 缓存。 |
| `mcp` | 独立 MCP 包的构建、Vitest 与 stdio 测试；不使用个人的 Haven 桥接环境变量。 |
| `regression` | 顺序运行 smoke、frontend、backend、mcp。不是全部托管 CI；不含原生 Tauri、安装升级、CodeQL 或真实提供商。 |

**第一次使用**：先跑 smoke；要跑哪种套件，就用 `doctor --suite 套件名` 检查其前置条件。Node 与 Rust 需匹配仓库文件；Windows 标准 Node 发行包可直接使用。按需在 `前端/app` 和/或 `mcp/haven-mcp` 手动执行 `npm ci`；Rust 须预先具备平台编译依赖与锁定 crate 缓存。前端完整检查调用的 `python` 也须在 PATH 中。doctor 不会验证依赖完整性、编译器 SDK 或工具缓存的所有内容；准备就绪不代表用例已通过。

**脚本化**：`list`、`doctor`、`test` 均可加 `--json`。用 `--plan` 查看固定参数与相对目录，不运行测试。实际执行默认实时输出；JSON 模式将原生工具日志导向 stderr，stdout 只保留版本化 JSON（`schemaVersion: 1`）。测试结果的 `baseCommit` 是 Git HEAD（无 Git 时为 null），不保证工作树干净。首个失败即停止，报告已执行步骤、耗时、子进程退出码与 `notRun`；退出 0 为通过，参数错误为 2，工具/仓库缺失为 3，子进程失败透传其退出码（可能重叠，请结合 status），中断通常为 130。运行原工具会生成正常的依赖缓存、构建与测试输出；不连接个人库，不启用真实来源测试。原始测试日志可能包含本地路径，请勿直接公开。

## 代码与架构边界

- 持久化业务事实由 Rust + SQLite 负责；前端通过 Typed HavenClient 使用受控 IPC。
- 页面组件不直接访问文件系统、数据库、来源 Provider 或任意网络地址。
- 大型媒体和图片使用受控资源协议或有界上传，不放入 JSON IPC。
- 错误需要稳定错误码和安全用户文案；日志不得包含 Token、Cookie、正文、Signed URL、完整 URL 或完整本地路径。
- 新增来源时必须同时提供真实搜索实现、来源清单条目和面向用户的能力说明。

## Issue 与 Pull Request

- 先搜索已有 Issue，尽量提供最小复现步骤、Haven 版本、Windows 版本和运行模式。
- 不要上传数据库、媒体文件、书籍正文、Cookie、Token、完整本地路径、完整远程 URL 或原始日志。
- UI 变更请描述受影响状态；只有在不含个人数据时才附加截图。
- PR 应说明修改目的、验证命令、未验证的环境差异和已知限制。
- 安全问题请遵循 [SECURITY.md](SECURITY.md)，不要在公开 Issue 中披露敏感细节。

## 许可

提交代码即表示你同意该贡献按仓库的 MIT License 发布。第三方资源和运行时仍受各自 Notice 与许可证约束。

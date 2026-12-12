# 参与贡献

感谢你为栖阅 Haven 提交改进。项目目前以 Windows 本地优先能力为重点，欢迎提交可复现的 bug、文档修正和小范围功能改进。

## 提交前准备

1. 使用仓库提供的 Node.js 与 Rust 版本：Node.js 22、Rust 1.94.1。`rust-toolchain.toml` 会让 rustup 自动选择该版本。
2. 在 `前端/app` 安装依赖并运行 `npm run ci:check`（包含公开前端测试）。
3. 在 `后端` 运行 `cargo fmt --all -- --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace --locked` 和 `cargo build --workspace`。
4. 如果修改了 Tauri 界面或 IPC，在前端构建完成后从 `src-tauri` 运行 `cargo fmt --all -- --check`、`cargo clippy --all-targets -- -D warnings`、`cargo test --locked` 和 `cargo build --locked --features custom-protocol`。

公共 CI 会重复执行这些检查。产品单元/集成测试源码属于公开仓库的一部分；生成的 `dist/`、`target/`、日志、诊断导出、真机验收证据和本地测试资料不应提交。

## 开发测试 CLI v2

这是可信 **Haven 源码仓库**里的测试入口，不是安装版播放器、MCP 客户端，也不操作个人媒体库。只需已安装的 Python 3.11+ 就可以运行快检。CLI 不安装依赖、不探测真实在线来源。

```powershell
# 切到源码根目录；路径有空格/中文时，用 & 加引号调用脚本
& '.\tools\haven.ps1' test smoke
& '.\tools\haven.ps1' doctor --suite regression --profile low
& '.\tools\haven.ps1' test rust-common --profile low --json
& '.\tools\haven.ps1' test regression --profile low --jobs 2 --keep-going --json
$LASTEXITCODE
```

如果不允许执行 PowerShell 脚本，无需更改系统策略：用现有 Python 直接运行，例如 `py -3 tools/haven.py test smoke`。macOS/Linux 使用 `python3 tools/haven.py`。想先看会运行什么，用 `test regression --profile low --plan`（不会探测工具或执行）。v1 的 `--version`、`list`、`doctor --suite …`、`test [suite]` 和 `--plan` 保留；**JSON 消费端请迁移到 schemaVersion 2**。

### SQLite 媒体库快照

源码 CLI 也提供显式的本地数据库快照操作，不连接桌面或 MCP 服务：

```powershell
$database = "$env:APPDATA\com.haven.reader\haven.db"
$snapshot = Join-Path $PWD 'library.sqlite3'
py -3 tools/haven.py library backup --database $database --output $snapshot --json
py -3 tools/haven.py library verify --snapshot $snapshot --sha256 '替换为返回的64位十六进制摘要' --json
py -3 tools/haven.py library restore --snapshot $snapshot --database 'E:\recovery\haven-restored.sqlite3' --sha256 '替换为返回的64位十六进制摘要' --json
```

`backup` 使用 SQLite 在线备份 API，可在数据库继续运行时生成独立单文件快照；它验证 SQLite 完整性、外键和有序迁移前缀及每条 SQL 的 SHA-256。快照先在目标目录的私有临时目录中写入并校验，再以不覆盖现有文件的方式原子发布。SQLite 持续繁忙 30 秒或总耗时超过 30 分钟时会中止备份。迁移记录必须匹配 Rust 迁移注册表，包括两个不同的 `045` 项。`verify` 可省略 `--sha256`，此时返回实测摘要；`restore` 必须提供快照摘要，并把校验过的原始字节发布到全新目标，因此返回摘要与快照相同。目标路径旁有 `-wal`、`-shm` 或 `-journal` 残留时会拒绝操作。恢复后 Haven 不会自动切换到新路径；请在 Haven 已完全退出后于隔离配置中明确指定恢复路径，再验证启动和资料内容。恢复 CLI 不会替换生产数据库或改动桌面启动迁移。MCP 仍只提供配置的只读媒体库摘要，没有备份/恢复工具。

| 套件 | 实际范围 |
| --- | --- |
| `smoke`（默认） | 版本、公开文档、影视契约、证据检查器夹具，四步，不是实播。 |
| `video` | 播放器与全局搜索的 Vitest 定向回归，不启动 WebView。 |
| `rust-common` | 只跑后端共用库的 lib 测试；适合先验证本地 Rust，不等于后端全绿。 |
| `frontend` / `backend` / `mcp` | 前端完整 ci:check；Rust 工作区全部非 ignored 用例；独立 MCP pretest 与测试。 |
| `regression` | 依次运行 smoke、frontend、backend、mcp。不是全部托管 CI，也不是 Windows 安装/启动/解码验收。 |

**低资源模式**：`--profile low` 不删用例；默认一个 Cargo 编译任务、一个 Rust 测试线程、一个 Vitest worker 和一个 Rayon 线程，关闭 Cargo 增量与 dev/test 调试符号。`--jobs 1..4` 可显式覆盖并发。不开 low 也可以单独给 `--jobs`。这是对支持这些设置的工具限并发，不是全进程内存硬上限；链接器、Vite 构建和单个测试仍可能需要较大内存。首次切换编译参数可能重编译。

**诊断边界**：检查源码中的脚本/锁文件、关键依赖标记及工具实际版本，给出对应修复提示。Windows 启动器按 PATH 中真实的 Python 3.11+ 程序/已安装 launcher 选用，跳过 Store 占位路径；npm 顶层通过 node.exe 和 npm-cli.js 启动，不拼接 cmd 命令字符串。编译器/shell PATH 提示不等于验证了 Windows SDK、完整离线 crate 缓存或 WebView。建议先手动准备仓库锁定的 Node、Rust 和所需 npm 包；CLI 只读上述受控信息，不枚举个人文件、注册表或凭据。子进程只获准继承系统/工具链/缓存等必要环境和有效的资源设置，不传递个人 Haven 环境变量、令牌或任意 preload。底层构建仍会使用其配置和依赖缓存、产生正常的测试/构建输出；日志可能包含本机路径。

**自动化与退出码**：`--json` 的 stdout 只是一份 JSON，底层测试输出在 stderr。显式 `--help` 始终显示普通帮助文本（与 `--json` 共用时也是如此）。`schemaVersion: 2` 与 `cliVersion: 2` 标识报告。`doctor` 的 `ready` 只表示必要前置检查通过；`plan` 的 `planned` 不表示测试通过。测试报告包含固定顺序的全部 `results`、只含未开始项的 `notRun`、按状态的 `summary`、`resources` 和执行时的 `baseCommit`（仅 HEAD，不保证工作树干净）。每一步区分 `passed`、`failed`、`blocked`、`interrupted`、`not-run`。没有启动的命令无原始退出码。

默认先检查完整套件，缺必要条件不启动；测试遇错即停。`--keep-going` 遇到失败或缺条件仍运行其他独立步骤，但收到中断必停。总体结果优先级为中断、失败、阻塞、通过。成功 0，参数错误 2，依赖或启动阻塞 3，失败透传首个失败子进程的退出码（即使也是 3，状态仍为 failed）；Ctrl-C 通常 130、POSIX SIGTERM 143。不要仅从非零数字猜原因：同时看 `status`、`phase` 及 `results[].reason/rawExitCode/signal`。POSIX 支持无回收等待时会清理 CLI 启动的整组子进程（不包括自行脱离组的进程）；Windows 控制台中断只尽力清理后代。无法捕获的 OS 强杀、断电、Python 无法启动等情形不能承诺报告。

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

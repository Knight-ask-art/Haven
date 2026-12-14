---
doc_id: operations.windows-library-recovery
type: canonical
status: active
owner: release-owner
visibility: public
source_of_truth: installed-windows-library-backup-and-restore
last_reviewed: 2026-12-14
review_after: 2027-03-14
---

# Windows 安装、升级和资料库恢复

本说明适用于 v0.1.1 候选版。正式安装包以 [GitHub Releases](https://github.com/Knight-ask-art/Haven/releases/latest) 为准。旧版本的操作入口和自动备份行为可能不同。

## 首次安装

1. 在 Windows 10 或 11 x64 上选择一个安装包。个人电脑通常使用名称以 `-setup.exe` 结尾的文件。使用组织统一部署的电脑请遵循管理员的 MSI 安装方式。只安装一种格式。不要把源码压缩包当作安装包。
2. 保持 [Microsoft Edge WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/) 为最新。首次安装时如果系统缺少运行时，安装程序可能需要联网下载。离线电脑可以事先从微软获取适用于 x64 的 Evergreen 独立安装程序。应用本身无需另装开发工具。
3. 用日常使用的 Windows 账户启动栖阅。在「打开第一份内容」里选择「添加本地文件夹」，先添加一个只有几本书的目录。原文件留在原处。完成扫描后打开「媒体库」，打开其中一本书，翻页后退出并重新打开，核对续读位置。
4. 可用 Ctrl+K 搜索本地资料库。「同时搜索在线来源」默认不勾选，勾选并提交后才会将搜索词发往已启用的来源。「在线加载热榜」会访问网络。打开远程内容、检查更新、连接云盘或使用在线 AI 也可能联网。

## 从 v0.1.0 升级

- 先关掉所有栖阅窗口。按 Win+R，输入 `%APPDATA%`，将整个 `com.haven.reader` 文件夹复制到受保护的独立备份位置。请确认备份内有 `haven.db`。外部媒体文件、下载目录和系统凭据需另外保管。
- 使用原 Windows 账户和原安装方式升级。若旧版报缺少 `VCRUNTIME140.dll` 或 `VCRUNTIME140_1.dll`，可先安装或修复微软提供的 [Visual C++ x64 运行库](https://aka.ms/vs/17/release/vc_redist.x64.exe)。请勿从第三方网站单独下载 DLL。
- 首次打开已有资料库时，如需要迁移，栖阅会先把一致的数据库快照写入 `%APPDATA%\com.haven.reader\backups`，文件名含 `haven-before-` 和 SHA-256 摘要。请为快照、临时文件和数据库迁移留出额外空间。全新资料库不会生成升级前快照。
- 若提示备份失败，升级会停止。保留原文件和已生成的备份，关闭其他实例，检查该账户的读写权限和剩余空间，再启动栖阅。不要清空数据目录或单独删除 `-wal`、`-shm`、`-journal` 文件。
- 升级后检查原作品数量、收藏、进度、书签和目录绑定。旧 PDF 记录可以恢复页码和缩放。已有可信内容版本的本地 PDF 才能跨会话还原页内位置。移动硬盘恢复连接后，可在「设置 → 存储」对原绑定使用「重试扫描」。
- 如需卸载，请在 Windows「已安装的应用」中操作。保留应用数据，避免选择任何同时清除用户数据的选项。重装时使用同一 Windows 账户。移除目录绑定可能同时移除仅由这个目录提供的作品及其收藏、书签、进度和历史，确认前请核对目录。

## 可选的资料库命令行工具

便携文件 `haven-library-0.1.1.pyz` 只处理资料库快照。需要支持 SQLite FTS5 的 Python 3.11 或更新版本。请从相应版本的可信渠道取得文件并核对公布的 SHA-256。校验值要与备份分开保存。快照未加密，可能包含私人路径、历史和笔记，不要上传到公共位置。

在存放工具的文件夹中打开 PowerShell。以下命令会在当前用户的本地应用数据目录下创建一个新的备份目录。建议使用有足够空间的本地 NTFS 磁盘。使用其他磁盘存放备份时，可先在本地完成校验，再复制快照并重新核对摘要。

```powershell
$tool = (Resolve-Path -LiteralPath '.\haven-library-0.1.1.pyz').Path
$source = Join-Path $env:APPDATA 'com.haven.reader\haven.db'
$folder = Join-Path $env:LOCALAPPDATA ("Haven Backup " + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$snapshot = Join-Path $folder 'haven.sqlite3'
py -3 -I $tool --version
if ($LASTEXITCODE -ne 0) { throw '工具未能启动' }
$result = py -3 -I $tool library backup --database $source --output $snapshot --json
if ($LASTEXITCODE -ne 0) { throw $result }
$sha = ($result | ConvertFrom-Json).sha256
py -3 -I $tool library verify --snapshot $snapshot --sha256 $sha
if ($LASTEXITCODE -ne 0) { throw '快照校验失败' }
Write-Output $snapshot
Write-Output $sha
```

如果使用的是已有备份，请先把 `$snapshot` 设为该快照的完整路径，把 `$sha` 设为创建快照时保存的 64 位十六进制摘要。自动升级备份的摘要是文件名最后一段、扩展名之前的 64 个字符。若没有独立记录，文件名只能帮助查出意外损坏，无法证明文件来源。

### 恢复到新位置

恢复步骤不会覆盖当前资料库。先在同一个 PowerShell 窗口执行以下命令，核对新文件。

```powershell
$recovery = Join-Path $env:LOCALAPPDATA ("Haven Recovery " + (Get-Date -Format 'yyyyMMdd-HHmmss'))
$database = Join-Path $recovery 'haven.db'
py -3 -I $tool library restore --snapshot $snapshot --database $database --sha256 $sha
if ($LASTEXITCODE -ne 0) { throw '恢复失败，请保留原文件' }
if ((Get-FileHash -LiteralPath $database -Algorithm SHA256).Hash -ine $sha) { throw '恢复文件不符' }
Write-Output $database
```

1. 完全退出栖阅。为现有的整个 `%APPDATA%\com.haven.reader` 目录另存一份副本，并把原目录改名保留。若改名失败，先检查进程和文件占用，切勿强制覆盖。
2. 在 `%APPDATA%` 下新建空的 `com.haven.reader` 目录。只把刚刚校验过的 `haven.db` 复制进去。不要混入其他数据库的日志或临时文件。快照不会恢复外部媒体、独立文件和系统凭据。
3. 用与快照兼容的版本打开。回退到 v0.1.0 必须配合升级前的 v0.1.0 快照。恢复命令不会降级数据库。以新版打开旧快照会再次触发升级。
4. 核对作品、历史及书签。如结果有误，关闭栖阅，将恢复目录移到别处，再把之前保留的完整目录改回原名，用与它匹配的版本启动。不要在两份资料库之间混合复制单个表或日志。

使用源码版时，可将命令中的 `py -3 -I $tool` 替换为仓库根目录下的 `py -3 .\tools\haven.py`。要从源码生成独立工具，可在仓库根目录执行 `py -3 -I .\tools\build_library_cli.py --output "$env:TEMP\haven-library-0.1.1.pyz"`。输出目录必须已存在且位于源码树外。

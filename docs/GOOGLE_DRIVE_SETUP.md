---
doc_id: guides.google-drive-setup
type: guide
status: active
owner: storage
visibility: public
source_of_truth: runtime-contracts
last_reviewed: 2026-12-06
review_after: 2027-03-06
---

# Google Drive 只读 PDF 配置

首次使用时，需要一个属于你自己的 Google OAuth「桌面应用」客户端。Haven 可以直接导入 Google Cloud 下载的 JSON，无需重新编译。客户端配置导入成功仅表示本机配置已保存；账户授权、目录登记和 PDF 导入仍是后续步骤。

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，创建或选择项目。
2. 在 API 库中启用 **Google Drive API**。
3. 打开 **Google Auth Platform**，填写 OAuth 同意屏幕所需的应用名称、联系邮箱等信息。按账号类型选择受众；外部应用处于测试状态时，在测试用户中加入实际用于连接的 Google 账户。
4. 创建 OAuth 客户端 ID，应用类型选择 **桌面应用（Desktop app）**。不要选择 Web 应用，也不要创建服务账号密钥。
5. 下载该客户端的 JSON 文件。不要将文件内容粘贴到聊天、问题反馈、截图或日志中。
6. 在 Haven 的「设置 → 存储 → 连接 Google Drive」中，点击「导入桌面应用 OAuth JSON」，通过系统文件选择器选择文件。
7. 等待页面重新读取配置。出现本机导入配置后，点击「打开 Google 授权页」，在系统浏览器中选择 Google 账户并确认授权，然后回到 Haven。
8. 授权完成后选择并确认媒体目录，再将目录中的 PDF 加入媒体库。

导入配置保存在本机系统凭据库中；重启应用后仍会读取。客户端密钥、授权码和令牌不会通过页面传递。页面可显示公开的 Client ID。Haven 使用随机本机回环端口接收授权回调，无需手动输入回调网址。

更换客户端前，需要先结束所有正在进行的授权，并在存储页面断开全部云盘账户。随后可以重新导入 JSON。账户断开和移除目录都不会删除 Google Drive 原始文件。

如果应用内置了可用客户端，未导入配置时仍可直接使用。已保存的导入配置优先；如果它无法读取或损坏，应用会提示错误，不会静默换用另一客户端。请先断开全部账户后重新导入有效 JSON。

Google Drive 授权使用账户级 `drive.readonly` 权限。Google 的授权范围可以读取账户内的文件；Haven 只登记用户确认的目录，当前只支持 PDF，不上传、不删除远端文件，不同步或备份。外部应用发布及 restricted scope 的验证要求由 Google 决定；测试状态的应用和 refresh token 有效期也受 Google 策略限制。

## 网络要求

浏览器和 Haven 原生进程都需要能访问 Google 服务。浏览器使用 `accounts.google.com`；原生令牌与云盘请求使用 `oauth2.googleapis.com` 和 `www.googleapis.com`。当前原生请求不使用系统 HTTP 代理或 HTTP 代理环境变量，并保留固定端点、公开地址校验及 DNS pinning 策略。

在中国大陆等无法直接访问 Google 的网络中，仅配置浏览器代理可能不足。覆盖应用流量的网络连接方式可能有效，但必须实际验证。浏览器登录成功与原生令牌交换、目录读取成功是独立结果。

## 常见恢复步骤

- JSON 无法识别：确认从 OAuth 桌面应用客户端下载，没有选择 Web 客户端或服务账号文件。
- 导入被阻止：结束授权，返回存储页面断开全部云盘账户，再重新导入。
- Google 拒绝登录：检查同意屏幕和测试用户设置，以及客户端对应项目。
- 浏览器登录后仍授权失败：检查本机应用能否访问 Google API；不要把令牌或回调 URL 放进反馈。
- PDF 没有出现：授权后还需要登记目录，并在目录中选择 PDF 加入媒体库。当前不会递归扫描子目录。

配置导入及离线测试不能证明真实账户授权成功。真实验收应分别确认：重启后配置可用、浏览器授权完成、账户显示已授权、目录可浏览、PDF 可导入并在阅读器打开。

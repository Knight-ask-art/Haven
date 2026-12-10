# 内置来源能力

栖阅的内置来源目录位于 [`后端/crates/haven-application/resources/builtin-sources.json`](后端/crates/haven-application/resources/builtin-sources.json)。下表是面向使用者的公开能力说明；代码中的来源 ID 是稳定标识，后续更新应同步修改来源目录和本文件。

## 能力边界

- 表中的“搜索”表示已经接入真实 Provider，可以返回受控的搜索结果；不是占位条目。
- Provider 只把安全的搜索/元数据投影交给应用，不把 Cookie、凭据、任意远端 Header 或完整来源响应交给前端。
- `cms10` 和 `m3u` 属于可包含多个站点/频道的聚合来源；其余来源是单一上游来源。聚合来源仍然只有一个受控端点配置入口。
- 海报可能缺失或被上游拒绝。此时由 Artwork Cache 和按内容类型选择的默认封面处理，不影响来源搜索结果。
- 上游服务可能限流、变更协议或暂时不可用；Haven 不承诺第三方 SLA。

## 来源清单

| sourceId / 名称 | 类型与模式 | 能力 | 默认与配置 | 上游与限制 |
| --- | --- | --- | --- | --- | --- |
| `tvmaze` · TVMaze | 影视 · 单一来源 | 搜索 | 默认停用；无需账号或凭据 | [TVMaze Search API](https://api.tvmaze.com/search/shows)。受上游速率和字段变化影响 |
| `bangumi` · Bangumi | 影视、漫画 · 单一来源 | 搜索 | 默认停用；无需账号或凭据 | [Bangumi API](https://api.bgm.tv/v0/search/subjects)。中文资料覆盖较好，字段由上游决定 |
| `anilist` · AniList | 影视、漫画 · 单一来源 | 搜索 | 默认停用；无需账号或凭据 | [AniList GraphQL](https://graphql.anilist.co)。公共 API 可能限流 |
| `mangadex` · MangaDex | 漫画 · 单一来源 | 搜索 · 在线打开（章节） · 保存本地（CBZ） | 首次安装默认启用；无需账号或凭据 | [MangaDex API](https://api.mangadex.org/manga)。章节版权、地区和上游可用性由来源决定 |
| `itunes` · iTunes Search | 影视 · 单一来源 | 搜索 | 默认停用；无需账号或凭据 | [iTunes Search API](https://itunes.apple.com/search)。结果受 Apple 目录和地区影响 |
| `gutenberg` · Project Gutenberg | 图书 · 单一来源 | 搜索 | 默认停用；无需账号或凭据 | [Gutenberg OPDS Search](https://www.gutenberg.org/ebooks/search.opds)。书目资源许可和可用性以条目为准 |
| `archive` · Internet Archive | 图书 · 单一来源 | 搜索 | 默认停用；无需账号或凭据 | [Advanced Search API](https://archive.org/advancedsearch.php)。条目权限和上游限流可能变化 |
| `opds_gutenberg` · 古腾堡计划（OPDS） | 图书 · 单一来源 | 搜索 · 在线打开（EPUB） · 保存本地（EPUB） | 首次使用可登记默认端点；无需账号或凭据 | [Gutenberg OPDS](https://m.gutenberg.org/ebooks.opds/)。在线正文受 32 MiB 读取上限约束，只接受符合安全策略的 EPUB 资源 |
| `arxiv` · arXiv | 报刊文章 · 单一来源 | 搜索 · 在线打开（服务端支持范围读取时） · 保存本地（PDF） | 首次安装默认启用；无需账号或凭据 | [arXiv API](https://export.arxiv.org/api/query)。遵循上游查询和速率限制 |
| `europepmc` · Europe PMC | 报刊文章 · 单一来源 | 搜索 · 在线打开（安全全文） · 保存本地（HTML） | 首次安装默认启用；无需账号或凭据 | [Europe PMC API](https://www.ebi.ac.uk/europepmc/webservices/rest/search)。仅开放获取全文可用 |
| `wikisource` · 中文维基文库 | 报刊文章 · 单一来源 | 搜索 · 在线打开（安全正文） · 保存本地（HTML） | 首次安装默认启用；无需账号或凭据 | [MediaWiki API](https://zh.wikisource.org/w/api.php)。版权和页面可用性以公版来源为准 |
| `crossref` · Crossref | 报刊文章 · 单一来源 | 搜索 | 默认停用；无需账号或凭据 | [Crossref Works API](https://api.crossref.org/works)。完整正文不由本来源提供 |
| `openalex` · OpenAlex | 报刊文章 · 单一来源 | 搜索 | 默认停用；无需账号或凭据 | [OpenAlex Works API](https://api.openalex.org/works)。公共 API 可能限流 |
| `cms10` · 苹果 CMS V10 | 影视 · 聚合来源 | 搜索 · 在线播放 · 保存本地（按需） | 默认停用、无预设；端点由用户在设置页填写，不需要账号 | 用户配置端点必须通过协议、Host、重定向和 SSRF 校验；上游站点内容和可用性不由 Haven 保证 |
| `m3u` · M3U 播放列表 | 影视 · 聚合来源 | 搜索 · 在线播放 | 默认停用；用户必须配置端点；本版本不自动收集账号或凭据 | M3U 地址由用户明确提供，并受出站安全策略、格式和重定向限制 |
| `custom_*` · 自定义 OPDS 书库 | 图书 · 用户登记 | 搜索（正文导入仅 `opds_gutenberg`） | 用户登记；可配置凭据 | 地址与凭据边界见下文《用户登记的自定义 OPDS 书库》。除 `opds_gutenberg` 外，自定义 OPDS 目前**仅支持搜索**，正文导入尚未开放 |
| `custom_tvbox_*` · TVBox / FongMi 配置 | 影视 · 用户登记 | 仅登记（**不可启用**） | 用户导入配置；可预览与保存 | 本切片只能登记并预览配置，**不注册搜索或播放参与者，启用入口被显式拒绝**。详见下文《用户登记的 TVBox / FongMi 配置》 |

## 影视来源：首次使用、升级与播放
- 内置地址与自动启用是两件事。360、爱坤、魔都、豪华、红牛、金鹰和光速可一键试用；没有与当前候选安装包匹配的 Windows 实播证据时，不列为新装默认启用。其他可选片源可逐个开启。
- 在「影视」分类提交搜索，没有已配置且已启用的播放来源时，可点「启用未设置的内置影视源」。它不改写自填 CMS10 地址，不复活明确停用过的来源。升级保留已有来源选择、已导入作品、进度和书签；旧配置下的 360 继续按旧身份访问，不重写历史。
- 搜索可用、某个候选样本可读、当前所选集数可播是不同事实。HLS 使用当前会话实际请求的清单与分片，不额外并行抓取；只有视频产生画面且时间向前推进才记首次播放。部分内置来源共用 CDN。
- 在线失败后最多自动尝试一次：仅限同一媒体项中唯一的可读本地离线副本。来源名不同不足以证明 CDN 独立；远端备选由用户选择，同集匹配必须唯一。跨版本时只有双方有限时长足够接近才携带当前时间，否则按目标自身进度设置打开。
- 不将搜索接口、样本、模拟 IPC 或浏览器测试计为 Windows 实播验收。验收需以已授权样本从指定安装包实测搜索→选集→有画有声→拖动→断源恢复，并分别覆盖新装和旧版升级。

## 用户配置来源的网络策略

用户在「设置 → 来源」手动登记的 OPDS、CMS10、M3U、RSS/Atom、Komga 与 Kavita 来源可以连接私网 IPv4、回环、IPv6 ULA、共享 VPN 地址和本地 DNS 名称。TVBox/FongMi 配置同样按此策略校验地址，但它当前只能登记、不会发起任何出站请求（见下文）。手动登记端点表示用户选择该目标，无需再单独开启局域网授权。

来源端点可使用任意非零服务端口。链路本地、未指定、组播、云元数据和其他保留地址仍会被拒绝；Fake-IP 字面地址也会拒绝。本地 DNS 代理为主机名返回受支持的 Fake-IP 时，应用会固定校验过的解析结果。内置 metadata、AI Provider 和媒体资源请求保留各自的端点策略，不继承用户来源的私网地址例外。

用户配置的 M3U 频道导入后会保留来源身份，其播放授权和 HLS 片段请求可以访问相同范围的本机或局域网目标。未带这一来源身份的媒体资源继续使用原有媒体策略。OPDS 登录使用用户填写的用户名与密码；旧版本的密码凭据需要补充用户名后重新保存。

RSS/Atom 与 Komga/Kavita 继续要求 HTTPS、有效证书且地址不带查询串；来源凭据只会发送到登记来源绑定的 HTTPS origin。每个请求目标仍要经过对应来源类型的校验和 DNS 地址固定。

## 用户登记的 RSS/Atom 订阅源（`custom_feed_*`）

用户可以在「设置 → 来源 → 添加来源」中选择「RSS/Atom 订阅源」，登记自己订阅的 Feed。
它和内置来源一样走真实的注册、搜索、导入、在线读取与离线快照链路，不是目录占位：

- 能力：搜索（按条目标题/摘要包含匹配）· 在线安全正文 · 保存本地 HTML 快照。
- 默认停用；确认地址无误后再启用。最多 20 个自定义来源（与 OPDS 书库共用上限）。
- 没有单独的访问凭据入口：订阅源地址本身必须是 `https://`，且**不能包含 `?` 查询串**。

### 身份与隐私边界

- Haven **只请求登记的那个 Feed 地址**，绝不打开条目 `link` 指向的网页，也不做任意网页爬取。
- 在线阅读与离线快照只使用 Feed 自带的标题、发布时间、摘要/正文；脚本、`iframe`、
  表单、外链图片和其它任意 HTML 行为在落库前统一剥离为纯文本段落。
- 条目身份不使用 `guid`/`link` 原文：候选句柄与持久化远端身份里只有来源 sourceId 与
  条目身份的固定长度单向摘要（SHA-256 前 128 位）。因此即使 `guid` 是带访问令牌的 URL，
  该 URL 与 query token 也不会出现在 Wire、来源身份或错误文案里。
- 同一 Feed 内身份相同的条目只保留一条；不同 Feed 的同名条目不互相命中。重复导入幂等。

### 端点与解析限制

- 端点只接受 `https://`，且沿用通用用户端点策略：拒绝 userinfo（`user:pass@host`）、
  fragment（`#...`）、链路本地、未指定、组播、云元数据和其他保留地址；手动登记的 Feed 可以使用私网 IP 和本地 DNS 名称。
- **不接受查询串**：私有 Feed 常把访问令牌放在 URL query 中，而当前没有受控的 typed
  credential 路径可以安全承载它。与其把凭据留在设置里、再让它渗进日志或来源身份，
  这里直接拒绝（错误提示为「订阅源地址不能包含查询串」）。需要订阅这类 Feed 时，
  请在来源服务端改用不带 query 的地址；当前版本不支持把 Feed token 作为凭据保存。
- 局域网自托管 Feed 可以使用，但仍必须是 HTTPS、通过系统证书校验且不能带查询串。
- 单次抓取：4 MiB 响应上限、10 秒超时、最多 3 次同主机/同端口重定向。条目录入超过
  500 条时明确报错，而不是静默返回前 500 条让人以为结果完整。
- **搜索时限以调度器的 5 秒为准**：订阅源的 HTTP 客户端超时是 10 秒，但搜索分发对每个
  来源只给 5 秒（`search_source.rs` 的 `SOURCE_TIMEOUT`）。因此一次用户搜索里，慢于
  5 秒的订阅源会被记为「该搜索源响应超时」，而不是等到 10 秒。这里的 5 秒上限对所有
  来源一致，本轮没有为订阅源单独放宽或收紧。
- 只解析 RSS 2.0 / Atom；无法识别的文档、畸形 XML 与超大响应都会返回稳定的
  `SOURCE_UNAVAILABLE`，不会退化成空结果。
- 清洗后的文章 HTML 上限同样是 4 MiB，且由渲染生产者统一判定：超限条目不进搜索候选、
  详情不返回可导入的远端身份，在线阅读与离线快照也一并 fail closed。

## 用户登记的自托管漫画库（`custom_komga_*` / `custom_kavita_*`）

用户可以在「设置 → 来源 → 添加来源」中选择「Komga 漫画库」或「Kavita 漫画库」，
登记自己的自托管漫画服务器。它和内置来源一样走真实的注册、搜索、导入、章节目录、
在线逐页读取与离线下载链路，不是目录占位：

- 能力：搜索 · 在线逐页阅读 · 保存本地（CBZ）。
- 默认停用；确认地址与 API key 无误后再启用。最多 20 个自定义来源（与 OPDS/订阅源共用上限）。
- API key 通过「配置访问凭据」录入，只写入系统凭据管理器；来源列表只显示
  「已配置 / 未配置」，绝不回显 key 本身。

### 上游接口（固定路径，全部由后端构造）

| 能力 | Komga | Kavita |
| --- | --- | --- |
| 搜索 | `POST /api/v1/series/list`（body `SeriesSearch.fullTextSearch`，query `page`/`size`） | `GET /api/Search/search?queryString=…&includeChapterAndFiles=false`（只投影 `SearchResultGroupDto.series`） |
| 作品详情 | `GET /api/v1/series/{seriesId}` | `GET /api/Series/{seriesId}` |
| 章节目录 | `POST /api/v1/books/list`（`BookSearch.condition = SearchConditionSeriesId`，按 `page`/`size` 有界分页） | `GET /api/Search/chapters-by-series?seriesId=…` |
| 页清单 / 页数 | `GET /api/v1/books/{bookId}/pages` | `GET /api/Reader/chapter-info?chapterId=…` |
| 单页字节 | `GET /api/v1/books/{bookId}/pages/{pageNumber}/raw` | `GET /api/Reader/image?chapterId=…&page=…` |
| 章节归档 | `GET /api/v1/books/{bookId}/file` | `GET /api/Download/chapter?chapterId=…` |

- 认证：Komga 用请求头 `X-API-Key`，Kavita 用请求头 `x-api-key`。Haven **只**发请求头，
  从不把 key 写进 URL、query 或 path。
- 服务端返回的 URL、文件路径或页面地址**从不**被当成下一次请求的目标：所有请求都由
  已登记的 endpoint + 上表的固定路径 + 经过形状校验的 opaque 标识（seriesId/bookId/chapterId）构造。
- 分页、页数、单页字节、单章总字节、归档字节与重定向次数都有上限。服务端归档仅按
  ZIP 文件头（`PK\x03\x04`）识别，不做完整性校验；没有该文件头或请求失败时回退到逐页
  组装。带有该文件头但内容损坏的服务端归档仍可能无法打开。
- 端点必须是 `https://` 且不能带查询串；仍然拒绝 userinfo、fragment、链路本地、未指定、组播、云元数据和其他保留地址。
  局域网 IP 与本地 DNS 名称可使用非零服务端口，但服务器证书必须通过系统校验。
- 封面需要 API key 才能取，而图片代理不带凭据：漫画库卡片不投影封面地址，使用默认封面。

## 用户登记的自定义 OPDS 书库（`custom_*`）

用户可以在「设置 → 来源 → 添加来源」中选择 OPDS 书库，登记自己的书库地址。它与内置
`opds_gutenberg` 共用同一套搜索、凭据与出站安全边界，但能力范围不同：

- 能力：搜索。**除 `opds_gutenberg` 外，自定义 OPDS 目前不支持「搜索后导入正文」**；
  点击导入会明确返回「该 OPDS 来源目前仅支持搜索，正文导入尚未开放」，不会静默失败。
- 可配置用户名与密码；凭据保存在系统凭据管理器，不会进入来源 Wire、Agent 返回或日志。
- 地址支持 `http://` 与 `https://`；用户明确配置的本机、局域网或 VPN 书库可使用任意非零端口。
  仍拒绝内嵌用户名密码、fragment、云元数据和其他保留地址；用户名中的有效空格会被保留。
- 最多 20 个自定义来源（与订阅源、漫画库、TVBox 配置共用同一上限）。

## 用户登记的 TVBox / FongMi 配置（`custom_tvbox_*`）

用户可以在「设置 → 来源 → 添加来源」中选择「TVBox / FongMi」，导入现有的 TVBox 风格
配置。**本版本该来源只能登记和预览，不能启用**：

- 登记后来源列表会明确提示「本版本尚未提供影视搜索与播放能力，该来源不会参与搜索，
  也不提供启用开关」。
- 后端没有为该来源族注册任何搜索或读取参与者，启用入口被显式拒绝
  （错误信息为「TVBox 配置来源尚不支持启用」），因此它不会发起任何出站请求。
- 第三方 JS / JAR / Python Spider 一律不执行；未确认的数字 `type` 只标记为
  Unsupported，不按猜测执行。
- 不使用来源页面之外的方式绕过这一限制；能力表把该来源标为「仅登记」。

## 在线正文与全文资源候选

下面记录内置正文访问使用的固定上游接口和安全边界。搜索卡片只携带 opaque candidate；点击“加入媒体库”只登记远端 Resource，不写正文文件。在线阅读由受控 Remote Session 提供；点击“下载到本地”后才由 DownloadTask 写入分类目录。

### 漫画在线正文

| Provider | 搜索 | 章节与页面 | 固定安全边界 | 当前结论 |
| --- | --- | --- | --- | --- |
| MangaDex | `https://api.mangadex.org/manga?title={query}&limit={limit}&includes[]=cover_art` | `https://api.mangadex.org/manga/{mangaId}/feed`；`https://api.mangadex.org/at-home/server/{chapterId}` 返回章节 hash、页名和页面主机；页面形如 `{baseUrl}/data/{hash}/{filename}` | API 只允许 `api.mangadex.org`；图片主机只允许 `*.mangadex.network` 的 label-aware allowlist，并重新执行 HTTPS、重定向和页面大小/页数限制；图片先校验魔数，再打包为本地 CBZ；不把 `baseUrl` 或图片 URL 交给前端 | 已接入搜索 → 加入媒体库仅登记 SourceObject → 章节在线按页读取；点击下载后才生成 CBZ；已删除/无页面章节会跳过，全部不可用时返回可重试错误 |
| Komga / Kavita（自托管） | 用户登记的库地址 + API key；见下节 | 搜索 → 加入媒体库仅登记 SourceObject → 章节在线逐页读取；点击下载后才生成 CBZ | 只访问用户登记并通过 HTTPS/Host/DNS/端口策略校验的地址；API key 只经系统凭据库并作为请求头注入（Komga `X-API-Key`、Kavita `x-api-key`），绝不进入 URL/query/wire/日志；页面与归档大小、页数、并发与重定向均有界 | 已接入搜索 → 导入 → 章节目录 → 在线逐页读取 → 离线 CBZ；真实 Komga/Kavita 服务端往返与桌面构建仍需单独验收 |

MangaDex 的章节 Feed 可能包含已删除或没有页面的章节；At-Home 返回 404 时应显示可重试的“章节不可用”，不能把它当成本地解析错误，也不能自动绕过来源策略。漫画内容的版权和地区可用性以来源和用户使用权为准。

### 报刊/文章全文

| Provider | 搜索 | 正文资源 | 固定安全边界 | 当前结论 |
| --- | --- | --- | --- | --- |
| arXiv | `https://export.arxiv.org/api/query?search_query=all:{query}&max_results={limit}` | `https://arxiv.org/pdf/{id}.pdf`（也可使用 `export.arxiv.org/pdf/{id}.pdf`） | 只允许 `export.arxiv.org`/`arxiv.org`；响应必须是 PDF、校验 `%PDF-` 魔数、大小上限和原子落盘；远端 ID 由后端生成，不能让前端提交任意 PDF URL | 已接入搜索 → 加入媒体库登记远端 PDF → 服务端支持 Range 时在线打开，否则提示下载；点击下载后才写入本地 PDF |
| Europe PMC（开放获取文章） | `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=OPEN_ACCESS:Y&format=json` | `https://www.ebi.ac.uk/europepmc/webservices/rest/{pmcid}/fullTextXML` | 只接受 `OPEN_ACCESS:Y` 结果；XML 在后端清洗为安全 Article HTML，移除脚本、外链资源和任意媒体加载；响应大小、重定向和 MIME 受控 | 已接入搜索 → 加入媒体库登记 PMCID → 在线安全正文；点击下载后才写入 HTML 快照 |
| Wikisource（公版全文） | `https://zh.wikisource.org/w/api.php?action=query&list=search&srsearch={query}&format=json` | `https://zh.wikisource.org/w/api.php?action=parse&page={title}&prop=text&format=json` | 只允许 `zh.wikisource.org`；解析后的 HTML 由后端转换为纯文本段落，禁止图片、脚本、iframe、表单和外链资源 | 已接入搜索 → 加入媒体库登记页面标题 → 在线安全正文；点击下载后才写入 HTML 快照 |

这些候选都不携带 Cookie、Authorization、用户搜索正文之外的额外信息或任意远端 Header。正文始终先落本地，再复用现有 `haven-resource://session/*` / 受控页面协议，不恢复前端第三方图片或 PDF 直连。

## 隐私与请求边界

内置 metadata Provider 使用源码中固定的 HTTPS API。用户配置的 CMS10、OPDS、M3U、
Komga/Kavita 漫画库与 RSS/Atom 订阅源只在用户明确登记后使用；TVBox/FongMi 配置只登记、
不启用，因此不产生出站请求；来源端点可按上节
策略访问自托管服务，但协议、Host、DNS、重定向和响应大小仍由对应来源适配器校验。Feed
与漫画库继续要求 HTTPS 且不接受查询串。
来源搜索结果只通过 Typed HavenClient 进入 UI，前端不获得任意网络代理能力。

来源返回的海报不会绕过 Artwork Cache。缓存失败、缺图或来源暂时不可用时，栖阅显示本地默认封面或已有的 stale 缓存；不会把远端 URL 当作前端图片直链。

## 导入、在线阅读与下载的边界（V02-ONLINE-READ-DOWNLOAD-001）

搜索结果的“加入媒体库”只登记作品元数据、来源去重身份和受控
`SourceObject`。它不会创建正文文件、`DownloadTask` 或 `Offline Resource`，也不会
把远端 URL 交给前端。

只有用户明确点击“下载到本地”后，统一的 `DownloadTask` 才会调用对应 Provider
获取完整对象，先写入受控临时目录并校验大小、MIME 和格式，再原子移动到：

```text
下载/栖阅/books       # EPUB 等图书文件
下载/栖阅/comics      # MangaDex 章节 CBZ
下载/栖阅/articles    # PDF 或清洗后的 HTML 文章快照
```

当前代码已接入固定来源与用户登记订阅源的 SourceObject、Remote Session 和远端下载分支；
OPDS/Gutenberg EPUB 可在 32 MiB 限制内在线打开，超限或来源不可用时明确提示下载后阅读。
订阅源正文来自 Feed 自身并经清洗，在线与离线使用同一份 HTML。远端 Provider 当前按受控
完整对象获取后切片，不把这条路径描述为上游 HTTP Range 或长期断点续传能力。

本文件记录的是代码与契约边界，不替代真实网络和 Windows custom-protocol EXE 验收。
MangaDex、Europe PMC、Wikisource、arXiv、OPDS/Gutenberg、用户登记的 RSS/Atom 订阅源
以及 Komga/Kavita 漫画库的真实网络、关闭/重启、断网和本地目录证据仍需在独立桌面构建中
逐项留下；自动化测试通过不等于这些证据已经取得。Komga/Kavita 的响应字段与分页语义也
尚未与真实服务端逐项核对。

---
doc_id: architecture.media-stream-policy
type: canonical
status: active
owner: architecture
visibility: public
source_of_truth: runtime-contracts
last_reviewed: 2026-12-06
review_after: 2027-03-06
---

# 媒体流地址与清单完整性

适用实现：`haven-common::network`、Infrastructure HLS 获取和 Tauri resource protocol。

## 公开媒体 CDN

`HttpUrlPolicy::MediaResource` 接受公开 HTTP(S) 服务的任意非零端口。媒体 CDN 的分片端口并不总是80/443，端口号不能代替地址安全校验。

这项能力不授予本机、私网、链路本地、metadata、保留地址或 Fake-IP literal 访问权。主机语法、userinfo/fragment 拒绝、DNS 地址分类与连接 pinning 继续生效。fixture 的局部回环例外单独维持原有范围，不由公开 CDN 端口能力扩大。

`SourceEndpoint` 与公网 AI Provider 的端口规则不随之改变。用户明确配置的来源和明确配置的 AI loopback 仍由各自策略授权。

## HLS 清单必须完整

原生代理必须把清单中每个受支持的分片、子清单、key、map 引用改写为当前会话的不透明目标令牌。任一引用无法通过策略或无法改写时，整份请求失败；不得返回悄悄省略资源后的成功清单。

尤其不能保留 EXTINF 却删除它对应的正文 URI。这会改变播放器实际解析出的片段数量和时长，甚至产生“正文被省略、只剩标准端口广告”的错误播放结果。

候选目标仅在整份清单改写成功后原子提交，失败不发布部分新版本。此规则保证媒体引用完整性，不代表识别或删除上游插播广告。

## 用户恢复路径

播放器选集抽屉的“换源”不依赖已有来源数量。用户可选已入库版本，或查询启用的影视来源并显式加入当前作品。归属、作品元数据与集数身份由后端及 typed edition 数据验证；失败、关闭或旧异步结果不得切换当前播放。

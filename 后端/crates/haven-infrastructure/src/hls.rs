//! Finite HLS downloads stored as one opaque, self-contained ZIP artifact.
//! The player consumes its packaged playlist/assets through the session protocol.

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::time::Duration;

use haven_application::services::ports::{
    RemoteAcquiredFile, RemoteByteRange, RemoteContentRange, RemoteSessionBody,
    RemoteTransferContext,
};
use haven_common::hls::{PACKAGE_MIME, PLAYLIST_ENTRY, VERSION, VERSION_ENTRY, is_asset_name};
use haven_common::network::{StreamUrlScope, parse_http_url};
use haven_common::{AppError, ErrorKind};
use reqwest::Url;
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

use crate::http_security::{pin_client_builder, resolve_public_http_target};

const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_ASSET_BYTES: usize = 32 * 1024 * 1024;
const MAX_ASSETS: usize = 20_000;
const MAX_PACKAGE_BYTES: u64 = 32 * 1024 * 1024 * 1024;
const MAX_DIRECTORY_BYTES: u64 = 8 * 1024 * 1024;
const NETWORK_TIMEOUT: Duration = Duration::from_secs(20);

fn invalid(message: &'static str) -> AppError {
    AppError::new(
        "DOWNLOAD_PARTIAL_INVALID",
        ErrorKind::Validation,
        message,
        false,
    )
}

fn unavailable() -> AppError {
    AppError::new(
        "SOURCE_UNAVAILABLE",
        ErrorKind::Network,
        "视频资源暂时不可达",
        true,
    )
}

fn unsupported(message: &'static str) -> AppError {
    AppError::new(
        "DOWNLOAD_SOURCE_UNSUPPORTED",
        ErrorKind::Unsupported,
        message,
        false,
    )
}

fn io_error() -> AppError {
    AppError::new(
        "DOWNLOAD_IO_FAILED",
        ErrorKind::Io,
        "无法写入离线视频文件",
        true,
    )
}

fn file_error(error: std::io::Error) -> AppError {
    match error.kind() {
        std::io::ErrorKind::StorageFull => AppError::new(
            "DOWNLOAD_DISK_SPACE_LOW",
            ErrorKind::Io,
            "下载空间不足",
            false,
        ),
        std::io::ErrorKind::PermissionDenied => AppError::new(
            "DOWNLOAD_PERMISSION_DENIED",
            ErrorKind::Io,
            "没有离线目录写入权限",
            false,
        ),
        _ => io_error(),
    }
}

fn zip_error(error: zip::result::ZipError) -> AppError {
    match error {
        zip::result::ZipError::Io(error) => file_error(error),
        _ => invalid("无法生成离线视频目录"),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct ByteSlice {
    offset: u64,
    length: u64,
}

impl ByteSlice {
    fn parse(value: &str, implicit_offset: Option<u64>) -> Result<Self, AppError> {
        let (length, offset) = value
            .split_once('@')
            .map_or((value, None), |(length, offset)| (length, Some(offset)));
        let length = length
            .parse::<u64>()
            .map_err(|_| invalid("视频分片范围无效"))?;
        let offset = match offset {
            Some(offset) => offset.parse().map_err(|_| invalid("视频分片范围无效"))?,
            None => implicit_offset.ok_or_else(|| invalid("视频分片缺少连续范围"))?,
        };
        if length == 0 || length > MAX_ASSET_BYTES as u64 || offset.checked_add(length).is_none() {
            return Err(invalid("视频分片范围无效"));
        }
        Ok(Self { offset, length })
    }
}

fn attributes(line: &str) -> Result<Vec<(String, String)>, AppError> {
    let (_, tail) = line
        .split_once(':')
        .ok_or_else(|| invalid("视频清单属性无效"))?;
    let mut quoted = false;
    let mut start = 0;
    let mut fields = Vec::new();
    for (index, byte) in tail.bytes().enumerate() {
        if byte == b'"' {
            quoted = !quoted;
        }
        if byte == b',' && !quoted {
            fields.push(&tail[start..index]);
            start = index + 1;
        }
    }
    if quoted {
        return Err(invalid("视频清单属性未闭合"));
    }
    fields.push(&tail[start..]);
    let mut seen = HashSet::new();
    fields
        .into_iter()
        .map(|field| {
            let (key, value) = field
                .trim()
                .split_once('=')
                .ok_or_else(|| invalid("视频清单属性无效"))?;
            if matches!(key, "URI" | "BYTERANGE" | "KEYFORMAT" | "KEYFORMATVERSIONS")
                && !(value.starts_with('"') && value.ends_with('"'))
            {
                return Err(invalid("视频资源属性必须使用引号"));
            }
            let value = value
                .strip_prefix('"')
                .and_then(|value| value.strip_suffix('"'))
                .unwrap_or(value);
            if key.is_empty() || value.contains('"') || !seen.insert(key) {
                return Err(invalid("视频清单属性无效"));
            }
            Ok((key.to_owned(), value.to_owned()))
        })
        .collect()
}

fn attribute<'a>(values: &'a [(String, String)], name: &str) -> Option<&'a str> {
    values
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value.as_str())
}

fn validate_resource_tag(line: &str, attrs: &[(String, String)]) -> Result<(), AppError> {
    let key = line.starts_with("#EXT-X-KEY:");
    let allowed: &[&str] = if key {
        &["METHOD", "URI", "IV", "KEYFORMAT", "KEYFORMATVERSIONS"]
    } else {
        &["URI", "BYTERANGE"]
    };
    if attrs
        .iter()
        .any(|(field, _)| !allowed.contains(&field.as_str()))
    {
        return Err(unsupported("视频清单含暂不支持的资源属性"));
    }
    if key && attribute(attrs, "METHOD") == Some("NONE") {
        return if attrs.len() == 1 {
            Ok(())
        } else {
            Err(invalid("未加密视频含多余密钥属性"))
        };
    }
    if attribute(attrs, "URI").is_none_or(str::is_empty) {
        return Err(invalid("视频清单缺少资源地址"));
    }
    if key
        && (attribute(attrs, "METHOD") != Some("AES-128")
            || attribute(attrs, "KEYFORMAT").is_some_and(|value| value != "identity"))
    {
        return Err(unsupported("该视频的加密格式暂不支持离线保存"));
    }
    if attribute(attrs, "IV").is_some_and(|value| {
        !value.strip_prefix("0x").is_some_and(|hex| {
            !hex.is_empty() && hex.len() <= 32 && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
        })
    }) {
        return Err(invalid("视频密钥 IV 无效"));
    }
    if attribute(attrs, "KEYFORMATVERSIONS").is_some_and(|value| {
        value.is_empty()
            || !value
                .bytes()
                .all(|byte| byte.is_ascii_digit() || byte == b'/')
    }) {
        return Err(invalid("视频密钥版本无效"));
    }
    Ok(())
}

fn media_text(bytes: &[u8]) -> Result<&str, AppError> {
    let text = std::str::from_utf8(bytes).map_err(|_| invalid("视频播放清单编码无效"))?;
    let text = text.trim_start_matches('\u{feff}');
    if !text.starts_with("#EXTM3U") {
        return Err(invalid("来源返回的不是视频播放清单"));
    }
    Ok(text)
}

/// Select an ordinary standalone rendition. External audio/video groups need a
/// multi-playlist package; reject those rather than producing silent video.
fn valid_information_tag(line: &str) -> bool {
    if [
        "#EXTM3U",
        "#EXT-X-ENDLIST",
        "#EXT-X-DISCONTINUITY",
        "#EXT-X-INDEPENDENT-SEGMENTS",
    ]
    .contains(&line)
    {
        return true;
    }
    let Some((tag, value)) = line.split_once(':') else {
        return false;
    };
    match tag {
        "#EXT-X-VERSION" | "#EXT-X-TARGETDURATION" => {
            value.parse::<u64>().is_ok_and(|value| value > 0)
        }
        "#EXT-X-MEDIA-SEQUENCE" | "#EXT-X-DISCONTINUITY-SEQUENCE" => value.parse::<u64>().is_ok(),
        "#EXT-X-PLAYLIST-TYPE" => matches!(value, "VOD" | "EVENT"),
        "#EXTINF" => value.split(',').next().is_some_and(|value| {
            value
                .parse::<f64>()
                .is_ok_and(|duration| duration.is_finite() && duration > 0.0)
        }),
        "#EXT-X-START" => attributes(line).is_ok_and(|attrs| {
            attribute(&attrs, "TIME-OFFSET")
                .is_some_and(|value| value.parse::<f64>().is_ok_and(f64::is_finite))
                && attrs.iter().all(|(key, value)| {
                    key == "TIME-OFFSET"
                        || (key == "PRECISE" && matches!(value.as_str(), "YES" | "NO"))
                })
        }),
        _ => false,
    }
}

fn master_target(text: &str) -> Result<Option<String>, AppError> {
    let mut variant = false;
    for line in text.lines().map(str::trim) {
        if line.starts_with("#EXT-X-SESSION-KEY:") {
            return Err(unsupported("该视频的会话密钥清单暂不支持离线保存"));
        }
        if line.starts_with("#EXT-X-STREAM-INF:") {
            let attrs = attributes(line)?;
            if ["AUDIO", "VIDEO", "SUBTITLES"]
                .iter()
                .any(|name| attribute(&attrs, name).is_some())
            {
                return Err(unsupported("该视频的独立音轨清单暂不支持离线保存"));
            }
            variant = true;
        } else if !line.is_empty() && !line.starts_with('#') && variant {
            return Ok(Some(line.to_owned()));
        }
    }
    if variant {
        return Err(invalid("视频主清单缺少播放线路"));
    }
    Ok(None)
}

struct DownloadHttp {
    scope: StreamUrlScope,
    clients: HashMap<String, reqwest::Client>,
}

/// A bounded import preflight, using the same pinned transport as offline HLS.
/// It proves manifest structure/reported duration, not the visual identity of
/// the content. No keyword-based segment deletion or "ad-free" claim is made.
pub(crate) async fn validate_vod_source(
    raw: &str,
    declared_seconds: Option<u32>,
) -> Result<(), AppError> {
    inspect_vod_source(raw, declared_seconds, false, StreamUrlScope::Media).await
}

/// Bounded content sample, not a claim about codec playback or visual identity.
pub(crate) async fn probe_vod_source(
    raw: &str,
    declared_seconds: Option<u32>,
) -> Result<(), AppError> {
    inspect_vod_source(raw, declared_seconds, true, StreamUrlScope::Media).await
}
pub(crate) async fn probe_user_vod_source(
    raw: &str,
    declared_seconds: Option<u32>,
) -> Result<(), AppError> {
    inspect_vod_source(
        raw,
        declared_seconds,
        true,
        StreamUrlScope::UserProvidedSource,
    )
    .await
}
pub(crate) async fn validate_user_vod_source(
    raw: &str,
    declared_seconds: Option<u32>,
) -> Result<(), AppError> {
    inspect_vod_source(
        raw,
        declared_seconds,
        false,
        StreamUrlScope::UserProvidedSource,
    )
    .await
}

async fn inspect_vod_source(
    raw: &str,
    declared_seconds: Option<u32>,
    sample: bool,
    scope: StreamUrlScope,
) -> Result<(), AppError> {
    struct IgnoreProgress;
    impl haven_application::services::ports::RemoteAcquisitionObserver for IgnoreProgress {
        fn on_progress(&self, _: haven_application::services::ports::RemoteAcquisitionProgress) {}
    }
    let observer = IgnoreProgress;
    let transfer = RemoteTransferContext::new(None, &observer);
    let mut http = DownloadHttp {
        scope,
        clients: HashMap::new(),
    };
    let mut current = raw.to_owned();
    let check = async {
        for _ in 0..4 {
            let (url, bytes) = http
                .fetch(&current, None, MAX_MANIFEST_BYTES, &transfer)
                .await?;
            let text = media_text(&bytes)
                .map_err(|_| content_invalid("来源返回的不是视频播放清单，请更换片源"))?;
            if let Some(child) = master_target(text)? {
                current = url
                    .join(&child)
                    .map_err(|_| content_invalid("来源播放线路无效"))?
                    .to_string();
                continue;
            }
            validate_vod_duration(text, declared_seconds)?;
            if sample {
                let (asset, range) = first_sample_asset(text, &url)?;
                let (_, prefix) = http
                    .fetch_inner(asset.as_str(), range, 1024, &transfer, true)
                    .await?;
                if prefix.is_empty()
                    || prefix
                        .iter()
                        .copied()
                        .take(128)
                        .find(|byte| !byte.is_ascii_whitespace())
                        == Some(b'<')
                {
                    return Err(content_invalid("视频分片返回空内容或网页占位，请更换来源"));
                }
            }
            return Ok(());
        }
        Err(content_invalid("来源播放清单嵌套过多，请更换片源"))
    };
    tokio::time::timeout(Duration::from_secs(25), check)
        .await
        .map_err(|_| unavailable())?
}

fn first_sample_asset(
    text: &str,
    manifest: &reqwest::Url,
) -> Result<(reqwest::Url, Option<ByteSlice>), AppError> {
    let mut range = None;
    for line in text.lines().map(str::trim) {
        if let Some(value) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            range = Some(ByteSlice::parse(value, None)?);
        } else if !line.is_empty() && !line.starts_with('#') {
            let url = manifest
                .join(line)
                .map_err(|_| content_invalid("视频分片地址无效"))?;
            // The HTTP owner revalidates every target and redirect before sending.
            return Ok((url, range));
        }
    }
    Err(content_invalid("视频播放列表没有可抽测的分片"))
}

/// Pure manifest interpretation for the shared-budget diagnostic transport.
/// Byte-range sampling needs an explicit range-aware adapter and remains unsupported here.
pub(crate) fn validation_manifest_next(
    bytes: &[u8],
    base: &str,
) -> Result<(String, bool), AppError> {
    let text = media_text(bytes)?;
    let base = reqwest::Url::parse(base).map_err(|_| invalid("视频清单地址无效"))?;
    if let Some(child) = master_target(text)? {
        return Ok((
            base.join(&child)
                .map_err(|_| invalid("播放线路无效"))?
                .to_string(),
            false,
        ));
    }
    validate_vod_duration(text, None)?;
    let (asset, range) = first_sample_asset(text, &base)?;
    if range.is_some() {
        return Err(haven_application::services::source_validation::validation_unsupported());
    }
    Ok((asset.to_string(), true))
}

pub(crate) fn validation_video_prefix(bytes: &[u8]) -> Result<(), AppError> {
    validate_direct_video_prefix(bytes)
}

/// Sniff only a bounded prefix, then drop the response. A full-size movie is
/// never downloaded just to distinguish media bytes from an HTML error page.
pub(crate) async fn validate_direct_video_source_with_scope(
    raw: &str,
    scope: StreamUrlScope,
) -> Result<(), AppError> {
    struct IgnoreProgress;
    impl haven_application::services::ports::RemoteAcquisitionObserver for IgnoreProgress {
        fn on_progress(&self, _: haven_application::services::ports::RemoteAcquisitionProgress) {}
    }
    let observer = IgnoreProgress;
    let transfer = RemoteTransferContext::new(None, &observer);
    let mut http = DownloadHttp {
        scope,
        clients: HashMap::new(),
    };
    let (_, bytes) = tokio::time::timeout(
        Duration::from_secs(25),
        http.fetch_inner(raw, None, 512, &transfer, true),
    )
    .await
    .map_err(|_| unavailable())??;
    validate_direct_video_prefix(&bytes)
}

fn validate_direct_video_prefix(bytes: &[u8]) -> Result<(), AppError> {
    // ISO BMFF (MP4/M4V) or WebM EBML. An extension/Content-Type by itself is
    // never proof: providers sometimes serve HTML placeholders at media paths.
    if bytes
        .get(4..8)
        .is_some_and(|kind| kind == b"ftyp" || kind == b"styp")
        || bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3])
    {
        Ok(())
    } else {
        Err(content_invalid(
            "来源返回的不是支持的视频文件，可能是广告页面或失效占位，请更换片源",
        ))
    }
}

fn content_invalid(message: &'static str) -> AppError {
    AppError::new(
        "SOURCE_CONTENT_INVALID",
        ErrorKind::Validation,
        message,
        false,
    )
}

fn validate_vod_duration(text: &str, declared_seconds: Option<u32>) -> Result<(), AppError> {
    let mut durations = Vec::new();
    for line in text.lines().map(str::trim) {
        if let Some(value) = line.strip_prefix("#EXTINF:") {
            let value: f64 = value
                .split(',')
                .next()
                .unwrap_or("")
                .parse()
                .map_err(|_| content_invalid("来源视频时长无效"))?;
            if !value.is_finite() || value <= 0.0 {
                return Err(content_invalid("来源视频时长无效"));
            }
            durations.push(value);
        }
    }
    if durations.is_empty()
        || !text
            .lines()
            .any(|line| !line.trim().is_empty() && !line.trim().starts_with('#'))
    {
        return Err(content_invalid("来源没有实际视频分片，请更换片源"));
    }
    let seconds: f64 = durations.iter().sum();
    // Only a strong contradiction against the provider's own declared feature
    // duration is rejected. Genuine short works/live windows are not inferred
    // to be advertising merely because of their length.
    if text.lines().any(|line| line.trim() == "#EXT-X-ENDLIST")
        && declared_seconds.is_some_and(|expected| {
            expected >= 600 && seconds < 180.0 && seconds < f64::from(expected) / 5.0
        })
    {
        return Err(content_invalid(
            "播放内容明显短于来源标注时长，可能是广告或失效占位，请更换片源",
        ));
    }
    Ok(())
}

impl DownloadHttp {
    async fn fetch(
        &mut self,
        raw: &str,
        range: Option<ByteSlice>,
        limit: usize,
        transfer: &RemoteTransferContext<'_>,
    ) -> Result<(Url, Vec<u8>), AppError> {
        self.fetch_inner(raw, range, limit, transfer, false).await
    }

    async fn fetch_inner(
        &mut self,
        raw: &str,
        range: Option<ByteSlice>,
        limit: usize,
        transfer: &RemoteTransferContext<'_>,
        prefix_only: bool,
    ) -> Result<(Url, Vec<u8>), AppError> {
        let mut current = parse_http_url(raw, self.scope.policy())
            .map_err(|_| invalid("视频资源地址无效"))?
            .into_url();
        for _ in 0..=3 {
            current = parse_http_url(current.as_str(), self.scope.policy())
                .map_err(|_| invalid("视频资源地址无效"))?
                .into_url();
            let origin = current.origin().ascii_serialization();
            let client = match self.clients.get(&origin) {
                Some(client) => client.clone(),
                None => {
                    let target = resolve_public_http_target(current.as_str(), self.scope.policy())
                        .await
                        .map_err(|_| unavailable())?;
                    let builder = reqwest::Client::builder()
                        .connect_timeout(Duration::from_secs(5))
                        .redirect(reqwest::redirect::Policy::none())
                        .user_agent(concat!("Haven/", env!("CARGO_PKG_VERSION")));
                    let client = pin_client_builder(builder, &target)
                        .build()
                        .map_err(|_| unavailable())?;
                    // Pins remain immutable for this one acquisition. Reusing their
                    // connections avoids a TLS handshake for every media fragment.
                    if self.clients.len() < 32 {
                        self.clients.insert(origin, client.clone());
                    }
                    client
                }
            };
            let mut request = client.get(current.clone());
            if let Some(range) = range {
                request = request.header(
                    "Range",
                    format!("bytes={}-{}", range.offset, range.offset + range.length - 1),
                );
            }
            let mut response = tokio::time::timeout(NETWORK_TIMEOUT, request.send())
                .await
                .map_err(|_| unavailable())?
                .map_err(|_| unavailable())?;
            if response.status().is_redirection() {
                let location = response
                    .headers()
                    .get("location")
                    .and_then(|value| value.to_str().ok())
                    .ok_or_else(unavailable)?;
                current = current.join(location).map_err(|_| unavailable())?;
                continue;
            }
            if !response.status().is_success() {
                return Err(unavailable());
            }
            if let Some(range) = range {
                let expected = format!(
                    "bytes {}-{}/",
                    range.offset,
                    range.offset + range.length - 1
                );
                if response.status() != reqwest::StatusCode::PARTIAL_CONTENT
                    || !response
                        .headers()
                        .get("content-range")
                        .and_then(|value| value.to_str().ok())
                        .is_some_and(|value| value.starts_with(&expected))
                {
                    return Err(invalid("来源未返回请求的视频分片范围"));
                }
            }
            if !prefix_only
                && response
                    .content_length()
                    .is_some_and(|size| size > limit as u64)
            {
                return Err(invalid("视频分片超过大小限制"));
            }
            let mut bytes = Vec::new();
            while let Some(chunk) = tokio::time::timeout(NETWORK_TIMEOUT, response.chunk())
                .await
                .map_err(|_| unavailable())?
                .map_err(|_| unavailable())?
            {
                if prefix_only {
                    let length = chunk.len().min(limit.saturating_sub(bytes.len()));
                    transfer.record(length as u64).await;
                    bytes.extend_from_slice(&chunk[..length]);
                    if bytes.len() == limit {
                        break;
                    }
                    continue;
                }
                if bytes.len().saturating_add(chunk.len()) > limit {
                    return Err(invalid("视频分片超过大小限制"));
                }
                transfer.record(chunk.len() as u64).await;
                bytes.extend_from_slice(&chunk);
            }
            if bytes.is_empty() || range.is_some_and(|range| range.length != bytes.len() as u64) {
                return Err(invalid("视频分片不完整"));
            }
            return Ok((current, bytes));
        }
        Err(unavailable())
    }
}

struct PackageWriter {
    zip: ZipWriter<File>,
    assets: HashMap<(String, Option<ByteSlice>), String>,
    bytes: u64,
}

struct PartialPackage {
    path: std::path::PathBuf,
    keep: bool,
}

impl Drop for PartialPackage {
    fn drop(&mut self) {
        if !self.keep {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

impl PackageWriter {
    fn write(&mut self, name: &str, bytes: &[u8]) -> Result<(), AppError> {
        self.bytes = self
            .bytes
            .checked_add(bytes.len() as u64)
            .ok_or_else(|| invalid("离线视频过大"))?;
        if self.bytes > MAX_PACKAGE_BYTES {
            return Err(invalid("离线视频过大"));
        }
        self.zip
            .start_file(
                name,
                SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
            )
            .map_err(zip_error)?;
        self.zip.write_all(bytes).map_err(file_error)
    }

    async fn asset(
        &mut self,
        base: &Url,
        uri: &str,
        http: &mut DownloadHttp,
        range: Option<ByteSlice>,
        key: bool,
        transfer: &RemoteTransferContext<'_>,
    ) -> Result<String, AppError> {
        let url = base.join(uri).map_err(|_| invalid("视频分片地址无效"))?;
        let identity = (url.as_str().to_owned(), range);
        if let Some(name) = self.assets.get(&identity) {
            return Ok(name.clone());
        }
        if self.assets.len() >= MAX_ASSETS {
            return Err(invalid("视频分片数量过多"));
        }
        let (_, bytes) = http
            .fetch(
                url.as_str(),
                range,
                if key { 16 } else { MAX_ASSET_BYTES },
                transfer,
            )
            .await?;
        if key && bytes.len() != 16 {
            return Err(invalid("视频 AES-128 密钥长度无效"));
        }
        if bytes.starts_with(b"<!DOCTYPE") || bytes.starts_with(b"<html") {
            return Err(invalid("来源返回了网页而非视频分片"));
        }
        let name = format!("asset-{:06}.bin", self.assets.len());
        self.write(&name, &bytes)?;
        self.assets.insert(identity, name.clone());
        Ok(name)
    }
}

/// Acquires one finished VOD rendition. The caller owns and removes the .part
/// file when this future is dropped or fails, as for other provider downloads.
pub async fn acquire(
    url: &str,
    scope: StreamUrlScope,
    destination: &Path,
    transfer: &RemoteTransferContext<'_>,
) -> Result<RemoteAcquiredFile, AppError> {
    let mut current = url.to_owned();
    let mut http = DownloadHttp {
        scope,
        clients: HashMap::new(),
    };
    let mut media = None;
    for _ in 0..4 {
        let (base, bytes) = http
            .fetch(&current, None, MAX_MANIFEST_BYTES, transfer)
            .await?;
        let text = media_text(&bytes)?;
        if let Some(target) = master_target(text)? {
            current = base
                .join(&target)
                .map_err(|_| invalid("视频清单地址无效"))?
                .to_string();
        } else {
            media = Some((base, text.to_owned()));
            break;
        }
    }
    let (base, text) = media.ok_or_else(|| invalid("视频清单嵌套过多"))?;
    if !text.lines().any(|line| line.trim() == "#EXT-X-ENDLIST") {
        return Err(unsupported("直播视频暂不支持完整离线保存"));
    }
    let mut partial = PartialPackage {
        path: destination.to_path_buf(),
        keep: false,
    };
    let file = File::create(destination).map_err(file_error)?;
    let mut writer = PackageWriter {
        zip: ZipWriter::new(file),
        assets: HashMap::new(),
        bytes: 0,
    };
    writer.write(VERSION_ENTRY, VERSION)?;
    let mut playlist = String::from("#EXTM3U\n");
    let mut pending_range = None;
    let mut previous_range: Option<(String, u64)> = None;
    let mut segments = 0usize;
    let mut pending_duration = false;
    let mut encrypted_map_requires_iv = false;
    let mut previous_map_range: Option<(String, u64)> = None;
    for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
        if line == "#EXTM3U" {
            continue;
        }
        if !line.starts_with('#') {
            if !pending_duration {
                return Err(invalid("视频分片缺少时长"));
            }
            pending_duration = false;
            let absolute = base
                .join(line)
                .map_err(|_| invalid("视频分片地址无效"))?
                .to_string();
            let range = match pending_range.take() {
                Some(value) => {
                    let implicit = previous_range
                        .as_ref()
                        .filter(|(url, _)| url == &absolute)
                        .map(|(_, offset)| *offset);
                    Some(ByteSlice::parse(value, implicit)?)
                }
                None => None,
            };
            previous_range = range.map(|range| (absolute, range.offset + range.length));
            let name = writer
                .asset(&base, line, &mut http, range, false, transfer)
                .await?;
            playlist.push_str(&name);
            playlist.push('\n');
            segments += 1;
        } else if let Some(value) = line.strip_prefix("#EXT-X-BYTERANGE:") {
            if pending_range.replace(value).is_some() {
                return Err(invalid("视频分片范围重复"));
            }
        } else if line.starts_with("#EXT-X-KEY:") || line.starts_with("#EXT-X-MAP:") {
            let attrs = attributes(line)?;
            validate_resource_tag(line, &attrs)?;
            let key = line.starts_with("#EXT-X-KEY:");
            if key {
                encrypted_map_requires_iv = attribute(&attrs, "METHOD") == Some("AES-128")
                    && attribute(&attrs, "IV").is_none();
            } else if encrypted_map_requires_iv {
                return Err(invalid("加密初始化片段缺少明确 IV"));
            }
            if key && attribute(&attrs, "METHOD") == Some("NONE") {
                playlist.push_str("#EXT-X-KEY:METHOD=NONE\n");
                continue;
            }
            let uri = attribute(&attrs, "URI").ok_or_else(|| invalid("视频清单缺少资源地址"))?;
            let map_url = base
                .join(uri)
                .map_err(|_| invalid("初始化片段地址无效"))?
                .to_string();
            let implicit = previous_map_range
                .as_ref()
                .filter(|(url, _)| url == &map_url)
                .map(|(_, offset)| *offset);
            let range = attribute(&attrs, "BYTERANGE")
                .map(|value| ByteSlice::parse(value, implicit))
                .transpose()?;
            if !key {
                previous_map_range = range.map(|range| (map_url, range.offset + range.length));
            }
            let name = writer
                .asset(&base, uri, &mut http, range, key, transfer)
                .await?;
            let tag = if key { "#EXT-X-KEY:" } else { "#EXT-X-MAP:" };
            playlist.push_str(tag);
            let mut fields = Vec::new();
            for (field, value) in attrs {
                match field.as_str() {
                    "URI" => fields.push(format!("URI=\"{name}\"")),
                    "BYTERANGE" => {}
                    "METHOD" => fields.push(format!("{field}={value}")),
                    "IV" => {
                        let hex = value
                            .strip_prefix("0x")
                            .ok_or_else(|| invalid("视频密钥 IV 无效"))?;
                        fields.push(format!("IV=0x{hex:0>32}"));
                    }
                    "KEYFORMAT" | "KEYFORMATVERSIONS" => {
                        fields.push(format!("{field}=\"{value}\""))
                    }
                    _ => return Err(unsupported("视频清单含暂不支持的资源属性")),
                }
            }
            playlist.push_str(&fields.join(","));
            playlist.push('\n');
        } else if line.starts_with("#EXTINF:") {
            if pending_duration || !valid_information_tag(line) {
                return Err(invalid("视频分片时长无效"));
            }
            pending_duration = true;
            let duration = line.split_once(',').map_or(line, |(duration, _)| duration);
            playlist.push_str(duration);
            playlist.push_str(",\n");
        } else if valid_information_tag(line) {
            playlist.push_str(line);
            playlist.push('\n');
        } else if line.starts_with("#EXT-X-") && !line.starts_with("#EXT-X-PROGRAM-DATE-TIME:") {
            return Err(unsupported("该视频清单包含暂不支持的离线功能"));
        }
        if playlist.len() > MAX_MANIFEST_BYTES {
            return Err(invalid("离线视频清单过大"));
        }
    }
    if segments == 0 || pending_range.is_some() || pending_duration {
        return Err(invalid("视频清单没有完整分片"));
    }
    writer.write(PLAYLIST_ENTRY, playlist.as_bytes())?;
    let file = writer.zip.finish().map_err(zip_error)?;
    file.sync_all().map_err(file_error)?;
    let size_bytes = file.metadata().map_err(file_error)?.len();
    validate_package(File::open(destination).map_err(|_| io_error())?)?;
    partial.keep = true;
    Ok(RemoteAcquiredFile {
        size_bytes,
        mime: PACKAGE_MIME.to_owned(),
    })
}

fn read_entry(
    archive: &mut ZipArchive<File>,
    name: &str,
    limit: usize,
) -> Result<Vec<u8>, AppError> {
    let mut entry = archive
        .by_name(name)
        .map_err(|_| invalid("离线视频缺少必要文件"))?;
    if entry.compression() != CompressionMethod::Stored
        || entry.size() == 0
        || entry.size() > limit as u64
    {
        return Err(invalid("离线视频文件大小或格式无效"));
    }
    let mut bytes = Vec::new();
    entry
        .by_ref()
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid("离线视频文件无法读取"))?;
    if bytes.len() > limit {
        return Err(invalid("离线视频文件过大"));
    }
    Ok(bytes)
}

fn zip_number(bytes: &[u8], offset: usize, width: usize) -> u64 {
    bytes[offset..offset + width]
        .iter()
        .enumerate()
        .fold(0, |value, (index, byte)| {
            value | (u64::from(*byte) << (index * 8))
        })
}

/// Check directory allocation bounds before the ZIP library constructs its
/// in-memory index. Private packages have no archive comment or trailing data.
fn preflight(file: &mut File) -> Result<(), AppError> {
    let length = file
        .metadata()
        .map_err(|_| invalid("离线视频无法读取"))?
        .len();
    if !(22..=MAX_PACKAGE_BYTES).contains(&length) {
        return Err(invalid("离线视频大小无效"));
    }
    file.seek(SeekFrom::End(-22))
        .map_err(|_| invalid("离线视频目录无效"))?;
    let mut end = [0u8; 22];
    file.read_exact(&mut end)
        .map_err(|_| invalid("离线视频目录无效"))?;
    if &end[..4] != b"PK\x05\x06"
        || zip_number(&end, 4, 2) != 0
        || zip_number(&end, 6, 2) != 0
        || zip_number(&end, 20, 2) != 0
    {
        return Err(invalid("离线视频目录无效"));
    }
    let mut entries = zip_number(&end, 10, 2);
    let mut directory_size = zip_number(&end, 12, 4);
    let mut directory_offset = zip_number(&end, 16, 4);
    let mut directory_end = length - 22;
    if entries == u16::MAX as u64
        || directory_size == u32::MAX as u64
        || directory_offset == u32::MAX as u64
    {
        if length < 42 {
            return Err(invalid("离线视频 ZIP64 目录无效"));
        }
        file.seek(SeekFrom::End(-42))
            .map_err(|_| invalid("离线视频目录无效"))?;
        let mut locator = [0u8; 20];
        file.read_exact(&mut locator)
            .map_err(|_| invalid("离线视频目录无效"))?;
        if &locator[..4] != b"PK\x06\x07"
            || zip_number(&locator, 4, 4) != 0
            || zip_number(&locator, 16, 4) != 1
        {
            return Err(invalid("离线视频 ZIP64 目录无效"));
        }
        directory_end = zip_number(&locator, 8, 8);
        if directory_end
            .checked_add(56)
            .is_none_or(|end| end > length - 42)
        {
            return Err(invalid("离线视频 ZIP64 目录无效"));
        }
        file.seek(SeekFrom::Start(directory_end))
            .map_err(|_| invalid("离线视频目录无效"))?;
        let mut record = [0u8; 56];
        file.read_exact(&mut record)
            .map_err(|_| invalid("离线视频目录无效"))?;
        if &record[..4] != b"PK\x06\x06"
            || !(44..=4096).contains(&zip_number(&record, 4, 8))
            || zip_number(&record, 16, 4) != 0
            || zip_number(&record, 20, 4) != 0
        {
            return Err(invalid("离线视频 ZIP64 目录无效"));
        }
        entries = zip_number(&record, 32, 8);
        directory_size = zip_number(&record, 40, 8);
        directory_offset = zip_number(&record, 48, 8);
        if zip_number(&record, 24, 8) != entries {
            return Err(invalid("离线视频跨卷目录无效"));
        }
    } else if zip_number(&end, 8, 2) != entries {
        return Err(invalid("离线视频跨卷目录无效"));
    }
    if !(3..=MAX_ASSETS as u64 + 2).contains(&entries)
        || directory_size > MAX_DIRECTORY_BYTES
        || directory_offset
            .checked_add(directory_size)
            .is_none_or(|end| end > directory_end)
    {
        return Err(invalid("离线视频目录超过限制"));
    }
    file.rewind().map_err(|_| invalid("离线视频目录无效"))?;
    Ok(())
}

fn package(mut file: File) -> Result<(ZipArchive<File>, String), AppError> {
    preflight(&mut file)?;
    let mut archive = ZipArchive::new(file).map_err(|_| invalid("离线视频文件格式无效"))?;
    if archive.len() > MAX_ASSETS + 2 {
        return Err(invalid("离线视频分片数量过多"));
    }
    let mut names = HashSet::new();
    let mut size = 0u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|_| invalid("离线视频目录无效"))?;
        let name = entry
            .name()
            .map_err(|_| invalid("离线视频目录无效"))?
            .into_owned();
        if ![VERSION_ENTRY, PLAYLIST_ENTRY].contains(&name.as_str()) && !is_asset_name(&name) {
            return Err(invalid("离线视频含未知文件"));
        }
        if entry.compression() != CompressionMethod::Stored
            || entry.size() == 0
            || entry.size() > MAX_ASSET_BYTES as u64
            || !names.insert(name)
        {
            return Err(invalid("离线视频目录无效"));
        }
        size = size
            .checked_add(entry.size())
            .ok_or_else(|| invalid("离线视频过大"))?;
        if size > MAX_PACKAGE_BYTES {
            return Err(invalid("离线视频过大"));
        }
    }
    if read_entry(&mut archive, VERSION_ENTRY, 8)? != VERSION {
        return Err(invalid("离线视频版本不受支持"));
    }
    let bytes = read_entry(&mut archive, PLAYLIST_ENTRY, MAX_MANIFEST_BYTES)?;
    let text = media_text(&bytes)?.to_owned();
    if !text.lines().any(|line| line == "#EXT-X-ENDLIST") {
        return Err(invalid("离线视频清单不完整"));
    }
    let mut referenced = HashSet::new();
    let mut pending_duration = false;
    let mut segments = 0usize;
    let mut encrypted_map_requires_iv = false;
    for line in text.lines().filter(|line| !line.is_empty()) {
        let asset = if line.starts_with("#EXT-X-KEY:") || line.starts_with("#EXT-X-MAP:") {
            let attrs = attributes(line)?;
            validate_resource_tag(line, &attrs)?;
            if attribute(&attrs, "IV").is_some_and(|value| value.len() != 34) {
                return Err(invalid("离线视频密钥 IV 未规范化"));
            }
            if attribute(&attrs, "BYTERANGE").is_some() {
                return Err(invalid("离线初始化片段仍引用外部范围"));
            }
            if line.starts_with("#EXT-X-KEY:") {
                encrypted_map_requires_iv = attribute(&attrs, "METHOD") == Some("AES-128")
                    && attribute(&attrs, "IV").is_none();
                match attribute(&attrs, "METHOD") {
                    Some("NONE") if attribute(&attrs, "URI").is_none() => {}
                    Some("AES-128")
                        if attribute(&attrs, "KEYFORMAT")
                            .is_none_or(|value| value == "identity") =>
                    {
                        let uri =
                            attribute(&attrs, "URI").ok_or_else(|| invalid("离线视频密钥缺失"))?;
                        if read_entry(&mut archive, uri, 16)?.len() != 16 {
                            return Err(invalid("离线视频密钥无效"));
                        }
                    }
                    _ => return Err(invalid("离线视频密钥格式无效")),
                }
            } else if encrypted_map_requires_iv {
                return Err(invalid("离线加密初始化片段缺少明确 IV"));
            }
            attribute(&attrs, "URI").map(str::to_owned)
        } else if !line.starts_with('#') {
            if !pending_duration {
                return Err(invalid("离线视频分片缺少时长"));
            }
            pending_duration = false;
            segments += 1;
            Some(line.to_owned())
        } else {
            if !valid_information_tag(line) {
                return Err(invalid("离线视频清单含外部依赖"));
            }
            if line.starts_with("#EXTINF:") {
                if pending_duration {
                    return Err(invalid("离线视频时长重复"));
                }
                pending_duration = true;
            }
            None
        };
        if let Some(asset) = asset {
            if !is_asset_name(&asset) || !names.contains(&asset) {
                return Err(invalid("离线视频分片缺失"));
            }
            referenced.insert(asset);
        }
    }
    if segments == 0
        || pending_duration
        || referenced.is_empty()
        || referenced.len() + 2 != names.len()
    {
        return Err(invalid("离线视频目录与清单不一致"));
    }
    Ok((archive, text))
}

pub fn validate_package(file: File) -> Result<(), AppError> {
    package(file).map(|_| ())
}

/// Read one member from an already authorized file handle; no extraction or
/// filesystem path reconstruction occurs at this boundary.
pub fn read_package(
    file: File,
    name: &str,
    range: Option<RemoteByteRange>,
) -> Result<RemoteSessionBody, AppError> {
    if name != PLAYLIST_ENTRY && !is_asset_name(name) {
        return Err(invalid("离线视频分片身份无效"));
    }
    let (mut archive, playlist) = package(file)?;
    let bytes = if name == PLAYLIST_ENTRY {
        playlist.into_bytes()
    } else {
        read_entry(&mut archive, name, MAX_ASSET_BYTES)?
    };
    let total_size = bytes.len() as u64;
    let (bytes, content_range) = match range {
        Some(range) => {
            let end = range
                .end
                .unwrap_or(total_size.saturating_sub(1))
                .min(total_size.saturating_sub(1));
            if range.start >= total_size || range.start > end {
                return Err(invalid("离线视频读取范围无效"));
            }
            (
                bytes[range.start as usize..=end as usize].to_vec(),
                Some(RemoteContentRange {
                    start: range.start,
                    end,
                    total: total_size,
                }),
            )
        }
        None => (bytes, None),
    };
    Ok(RemoteSessionBody {
        bytes,
        mime_type: if name == PLAYLIST_ENTRY {
            "application/vnd.apple.mpegurl"
        } else {
            "application/octet-stream"
        }
        .to_owned(),
        total_size,
        content_range,
        accept_ranges: name != PLAYLIST_ENTRY,
    })
}

/// The only strings rewritten here are validated opaque package member names.
pub fn session_playlist(text: &str, session_id: &str) -> String {
    text.lines()
        .map(|line| {
            if is_asset_name(line) {
                format!("http://haven-resource.hls/{session_id}/{line}")
            } else if line.starts_with("#EXT-X-KEY:") || line.starts_with("#EXT-X-MAP:") {
                match attributes(line)
                    .ok()
                    .and_then(|attrs| attribute(&attrs, "URI").map(str::to_owned))
                {
                    Some(name) => line.replace(
                        &format!("URI=\"{name}\""),
                        &format!("URI=\"http://haven-resource.hls/{session_id}/{name}\""),
                    ),
                    None => line.to_owned(),
                }
            } else {
                line.to_owned()
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

#[cfg(test)]
pub(crate) mod tests;

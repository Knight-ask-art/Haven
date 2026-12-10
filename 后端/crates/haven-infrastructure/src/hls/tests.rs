use super::*;

#[test]
fn direct_video_preflight_uses_actual_prefix_not_filename_or_mime() {
    assert!(validate_direct_video_prefix(b"\x00\x00\x00\x18ftypisom").is_ok());
    assert!(validate_direct_video_prefix(&[0x1a, 0x45, 0xdf, 0xa3, 0]).is_ok());
    assert!(validate_direct_video_prefix(b"<!DOCTYPE html><video src='ad.mp4'>").is_err());
    assert!(validate_direct_video_prefix(b"").is_err());
}

#[test]
fn vod_preflight_rejects_empty_and_short_placeholder_but_preserves_real_short_works() {
    assert_eq!(
        validate_vod_duration("#EXTM3U\n#EXT-X-ENDLIST", Some(2700))
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_CONTENT_INVALID"
    );
    let short = "#EXTM3U\n#EXTINF:15,\na.ts\n#EXTINF:15,\nb.ts\n#EXT-X-ENDLIST";
    assert_eq!(
        validate_vod_duration(short, Some(2700))
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_CONTENT_INVALID"
    );
    assert!(validate_vod_duration(short, Some(30)).is_ok());
    assert!(validate_vod_duration(short, None).is_ok());
    assert!(
        validate_vod_duration("#EXTM3U\n#EXTINF:2700,\na.ts\n#EXT-X-ENDLIST", Some(2700)).is_ok()
    );
    assert!(validate_vod_duration("#EXTM3U\n#EXTINF:30,\na.ts", Some(2700)).is_ok());
    for duration in ["NaN", "inf", "-1", "0"] {
        assert!(
            validate_vod_duration(&format!("#EXTM3U\n#EXTINF:{duration},\na.ts"), None).is_err()
        );
    }
}
use haven_application::services::ports::{RemoteAcquisitionObserver, RemoteAcquisitionProgress};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct Observer;
impl RemoteAcquisitionObserver for Observer {
    fn on_progress(&self, _progress: RemoteAcquisitionProgress) {}
}

#[derive(Clone)]
struct Reply {
    body: Vec<u8>,
    location: Option<String>,
    delay: Duration,
}

fn body(bytes: impl AsRef<[u8]>) -> Reply {
    Reply {
        body: bytes.as_ref().to_vec(),
        location: None,
        delay: Duration::ZERO,
    }
}

pub(crate) struct Server {
    pub(crate) url: String,
    requests: Arc<Mutex<Vec<String>>>,
    task: tokio::task::JoinHandle<()>,
}

pub(crate) async fn finite_fixture() -> Server {
    Server::start(HashMap::from([
        (
            "/index.m3u8",
            body("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nchunk.ts\n#EXT-X-ENDLIST\n"),
        ),
        ("/chunk.ts", body([0x47u8; 188])),
    ]))
    .await
}

impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Server {
    async fn start(routes: HashMap<&'static str, Reply>) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let observed = requests.clone();
        let routes = Arc::new(routes);
        let task = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let routes = routes.clone();
                let observed = observed.clone();
                tokio::spawn(async move {
                    let mut request = Vec::new();
                    let mut chunk = [0u8; 1024];
                    while !request.ends_with(b"\r\n\r\n") {
                        let read = socket.read(&mut chunk).await.unwrap_or(0);
                        if read == 0 || request.len() > 16 * 1024 {
                            return;
                        }
                        request.extend_from_slice(&chunk[..read]);
                    }
                    let request = String::from_utf8(request).unwrap();
                    let path = request
                        .lines()
                        .next()
                        .unwrap()
                        .split_whitespace()
                        .nth(1)
                        .unwrap();
                    observed.lock().unwrap().push(path.to_owned());
                    let Some(reply) = routes.get(path) else {
                        let _ = socket.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await;
                        return;
                    };
                    let mut status = "200 OK";
                    let mut headers = String::new();
                    let mut bytes = reply.body.as_slice();
                    if let Some(location) = &reply.location {
                        status = "302 Found";
                        headers.push_str(&format!("Location: {location}\r\n"));
                    } else if let Some(range) = request
                        .lines()
                        .find(|line| line.to_ascii_lowercase().starts_with("range:"))
                    {
                        let raw = range.split_once("bytes=").unwrap().1;
                        let (start, end) = raw.split_once('-').unwrap();
                        let start = start.parse::<usize>().unwrap();
                        let end = end.parse::<usize>().unwrap();
                        if end >= bytes.len() || start > end {
                            return;
                        }
                        status = "206 Partial Content";
                        headers.push_str(&format!(
                            "Content-Range: bytes {start}-{end}/{}\r\n",
                            bytes.len()
                        ));
                        bytes = &bytes[start..=end];
                    }
                    let header = format!(
                        "HTTP/1.1 {status}\r\n{headers}Content-Length: {}\r\nConnection: close\r\n\r\n",
                        bytes.len()
                    );
                    if socket.write_all(header.as_bytes()).await.is_err() {
                        return;
                    }
                    tokio::time::sleep(reply.delay).await;
                    let _ = socket.write_all(bytes).await;
                });
            }
        });
        Self {
            url,
            requests,
            task,
        }
    }
}

fn package_fixture(path: &Path, playlist: &str, assets: &[(&str, &[u8])]) {
    let mut writer = ZipWriter::new(File::create(path).unwrap());
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
    for (name, bytes) in [
        (VERSION_ENTRY, VERSION),
        (PLAYLIST_ENTRY, playlist.as_bytes()),
    ]
    .into_iter()
    .chain(assets.iter().copied())
    {
        writer.start_file(name, options).unwrap();
        writer.write_all(bytes).unwrap();
    }
    writer.finish().unwrap();
}

#[tokio::test]
async fn acquisition_materializes_keys_init_maps_and_byte_ranges_without_upstream_urls() {
    let server = Server::start(HashMap::from([
        ("/master.m3u8", body("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nmedia/index.m3u8\n")),
        ("/media/index.m3u8", body("#EXTM3U\n#EXT-X-VERSION:6\n#EXT-X-TARGETDURATION:1\n#EXT-X-MEDIA-SEQUENCE:7\n#EXT-X-KEY:METHOD=AES-128,URI=\"../key.bin\",IV=0x00000000000000000000000000000007\n#EXT-X-MAP:URI=\"init.mp4\",BYTERANGE=\"4@2\"\n#EXTINF:1,private title\n#EXT-X-BYTERANGE:4@0\nsegment.bin\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:1,\n#EXT-X-BYTERANGE:4\nsegment.bin\n#EXT-X-ENDLIST\n")),
        ("/key.bin", body([9u8; 16])),
        ("/media/init.mp4", body(b"xxINITyy")),
        ("/media/segment.bin", body(b"ABCDEFGH")),
    ])).await;
    let directory = tempfile::tempdir().unwrap();
    let destination = directory.path().join("video.part");
    let transfer = RemoteTransferContext::new(None, &Observer);
    let acquired = acquire(
        &format!("{}/master.m3u8", server.url),
        StreamUrlScope::UserProvidedSource,
        &destination,
        &transfer,
    )
    .await
    .unwrap();
    assert_eq!(acquired.mime, PACKAGE_MIME);
    assert_eq!(
        std::fs::metadata(&destination).unwrap().len(),
        acquired.size_bytes
    );
    let root = read_package(File::open(&destination).unwrap(), PLAYLIST_ENTRY, None).unwrap();
    let text = String::from_utf8(root.bytes).unwrap();
    assert!(
        !text.contains("http") && !text.contains("private title") && !text.contains("BYTERANGE")
    );
    assert!(text.contains("#EXT-X-MEDIA-SEQUENCE:7") && text.contains("METHOD=NONE"));
    let mut zip = ZipArchive::new(File::open(&destination).unwrap()).unwrap();
    let mut payloads = Vec::new();
    for index in 0..zip.len() {
        let mut entry = zip.by_index(index).unwrap();
        if is_asset_name(&entry.name().unwrap()) {
            let mut bytes = Vec::new();
            entry.read_to_end(&mut bytes).unwrap();
            payloads.push(bytes);
        }
    }
    assert!(payloads.contains(&b"INIT".to_vec()));
    assert!(payloads.contains(&b"ABCD".to_vec()));
    assert!(payloads.contains(&b"EFGH".to_vec()));
    assert!(payloads.contains(&vec![9; 16]));
    assert_eq!(server.requests.lock().unwrap().len(), 6);
    assert!(transfer.progress().bytes >= 32);
}

#[tokio::test]
async fn redirects_resolve_relative_references_against_the_response_location() {
    let server = Server::start(HashMap::from([
        (
            "/start",
            Reply {
                location: Some("/actual/index.m3u8".to_owned()),
                ..body("")
            },
        ),
        (
            "/actual/index.m3u8",
            body("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nchunk.ts\n#EXT-X-ENDLIST\n"),
        ),
        ("/actual/chunk.ts", body([0x47u8; 188])),
    ]))
    .await;
    let directory = tempfile::tempdir().unwrap();
    acquire(
        &format!("{}/start", server.url),
        StreamUrlScope::UserProvidedSource,
        &directory.path().join("video.part"),
        &RemoteTransferContext::new(None, &Observer),
    )
    .await
    .unwrap();
    assert!(
        server
            .requests
            .lock()
            .unwrap()
            .iter()
            .any(|path| path == "/actual/chunk.ts")
    );
}

#[tokio::test]
async fn live_and_external_audio_manifests_are_rejected_without_an_artifact() {
    for manifest in [
        "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nsegment.ts\n",
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO=\"audio\"\nmedia.m3u8\n",
    ] {
        let server = Server::start(HashMap::from([("/index.m3u8", body(manifest))])).await;
        let directory = tempfile::tempdir().unwrap();
        let destination = directory.path().join("video.part");
        let error = acquire(
            &format!("{}/index.m3u8", server.url),
            StreamUrlScope::UserProvidedSource,
            &destination,
            &RemoteTransferContext::new(None, &Observer),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code().as_str(), "DOWNLOAD_SOURCE_UNSUPPORTED");
        assert!(!destination.exists());
    }
}

#[tokio::test]
async fn dropping_an_inflight_acquisition_closes_and_removes_its_partial_package() {
    let server = Server::start(HashMap::from([
        (
            "/index.m3u8",
            body("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nslow.ts\n#EXT-X-ENDLIST\n"),
        ),
        (
            "/slow.ts",
            Reply {
                delay: Duration::from_secs(30),
                ..body([0x47u8; 188])
            },
        ),
    ]))
    .await;
    let directory = tempfile::tempdir().unwrap();
    let destination = directory.path().join("video.part");
    let url = format!("{}/index.m3u8", server.url);
    let transfer = RemoteTransferContext::new(None, &Observer);
    let mut acquisition = Box::pin(acquire(
        &url,
        StreamUrlScope::UserProvidedSource,
        &destination,
        &transfer,
    ));
    tokio::select! {
        result = &mut acquisition => panic!("unexpected completed acquisition: {result:?}"),
        _ = async {
            loop {
                if server.requests.lock().unwrap().iter().any(|path| path == "/slow.ts") { break; }
                tokio::task::yield_now().await;
            }
        } => {},
    }
    assert!(destination.exists());
    drop(acquisition);
    assert!(!destination.exists());
}

#[test]
fn package_validation_rejects_missing_external_and_unreferenced_members() {
    let directory = tempfile::tempdir().unwrap();
    let destination = directory.path().join("video.zip");
    for (playlist, assets) in [
        (
            "#EXTM3U\n#EXTINF:1,\nasset-000000.bin\n#EXT-X-ENDLIST\n",
            vec![],
        ),
        (
            "#EXTM3U\n#EXTINF:1,\nhttps://example.invalid/segment.ts\n#EXT-X-ENDLIST\n",
            vec![("asset-000000.bin", b"abc".as_slice())],
        ),
        (
            "#EXTM3U\n#EXT-X-SESSION-KEY:METHOD=AES-128,URI=\"https://example.invalid/key\"\n#EXTINF:1,\nasset-000000.bin\n#EXT-X-ENDLIST\n",
            vec![("asset-000000.bin", b"abc".as_slice())],
        ),
        (
            "#EXTM3U\n#EXTINF:1,\nasset-000000.bin\n#EXT-X-ENDLIST\n",
            vec![
                ("asset-000000.bin", b"abc".as_slice()),
                ("asset-000001.bin", b"unused".as_slice()),
            ],
        ),
    ] {
        package_fixture(&destination, playlist, &assets);
        assert!(validate_package(File::open(&destination).unwrap()).is_err());
    }
}

#[test]
fn opaque_members_support_exact_ranges_and_session_scoped_manifest_rewriting() {
    let directory = tempfile::tempdir().unwrap();
    let destination = directory.path().join("video.zip");
    package_fixture(
        &destination,
        "#EXTM3U\n#EXTINF:1,\nasset-000000.bin\n#EXT-X-ENDLIST\n",
        &[("asset-000000.bin", b"abcdef")],
    );
    let body = read_package(
        File::open(&destination).unwrap(),
        "asset-000000.bin",
        Some(RemoteByteRange {
            start: 2,
            end: Some(4),
        }),
    )
    .unwrap();
    assert_eq!(body.bytes, b"cde");
    assert_eq!(body.content_range.unwrap().total, 6);
    let text = session_playlist("#EXTM3U\nasset-000000.bin\n", "owned-session");
    assert!(text.contains("http://haven-resource.hls/owned-session/asset-000000.bin"));
    for name in [
        "../asset-000000.bin",
        "asset-000000.bin/extra",
        "%2e%2e",
        "playlist.m3u8?url=http://x",
    ] {
        assert!(read_package(File::open(&destination).unwrap(), name, None).is_err());
    }
}

#[tokio::test]
async fn aes_initialization_maps_without_an_explicit_iv_are_rejected_and_cleaned() {
    let server = Server::start(HashMap::from([
        ("/index.m3u8", body("#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:1,\nsegment.m4s\n#EXT-X-ENDLIST\n")),
        ("/key", body([9; 16])),
    ])).await;
    let directory = tempfile::tempdir().unwrap();
    let destination = directory.path().join("video.part");
    let error = acquire(
        &format!("{}/index.m3u8", server.url),
        StreamUrlScope::UserProvidedSource,
        &destination,
        &RemoteTransferContext::new(None, &Observer),
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("IV"));
    assert!(!destination.exists());
    assert!(
        !server
            .requests
            .lock()
            .unwrap()
            .iter()
            .any(|path| path == "/init.mp4")
    );
}

#[test]
fn package_reader_enforces_key_map_schema_and_canonical_rewrite_inputs() {
    let directory = tempfile::tempdir().unwrap();
    let destination = directory.path().join("video.zip");
    for tag in [
        "#EXT-X-KEY:METHOD=AES-128,URI=\"asset-000000.bin\",X-URI=\"https://upstream.invalid/secret\"",
        "#EXT-X-KEY:METHOD=AES-128,URI=asset-000000.bin",
        "#EXT-X-KEY:METHOD=AES-128,URI=\"asset-000000.bin\",IV=garbage",
        "#EXT-X-KEY:METHOD=NONE,URI=\"asset-000000.bin\"",
        "#EXT-X-MAP:URI=\"asset-000000.bin\",BYTERANGE=\"4@0\"",
        "#EXT-X-MAP:URI=\"asset-000000.bin\",X-URI=\"https://upstream.invalid/secret\"",
    ] {
        let playlist = format!("#EXTM3U\n{tag}\n#EXTINF:1,\nasset-000000.bin\n#EXT-X-ENDLIST\n");
        package_fixture(&destination, &playlist, &[("asset-000000.bin", &[9; 16])]);
        assert!(
            validate_package(File::open(&destination).unwrap()).is_err(),
            "accepted unsupported tag {tag}"
        );
    }
}

#[test]
fn package_directory_limits_are_checked_before_constructing_the_archive_index() {
    let directory = tempfile::tempdir().unwrap();
    let destination = directory.path().join("video.zip");
    package_fixture(
        &destination,
        "#EXTM3U\n#EXTINF:1,\nasset-000000.bin\n#EXT-X-ENDLIST\n",
        &[("asset-000000.bin", b"abc")],
    );
    let mut bytes = std::fs::read(&destination).unwrap();
    let end = bytes.len() - 22;
    bytes[end + 10..end + 12].copy_from_slice(&u16::MAX.to_le_bytes());
    std::fs::write(&destination, bytes).unwrap();
    assert!(validate_package(File::open(&destination).unwrap()).is_err());
}

#[tokio::test]
async fn a_public_media_scope_cannot_download_a_loopback_playlist() {
    let server = finite_fixture().await;
    let directory = tempfile::tempdir().unwrap();
    let destination = directory.path().join("video.part");
    assert!(
        acquire(
            &format!("{}/index.m3u8", server.url),
            StreamUrlScope::Media,
            &destination,
            &RemoteTransferContext::new(None, &Observer)
        )
        .await
        .is_err()
    );
    assert!(server.requests.lock().unwrap().is_empty());
    assert!(!destination.exists());
}
#[test]
fn content_probe_samples_first_media_uri_and_preserves_explicit_byte_range() {
    let manifest = reqwest::Url::parse("https://example.com/path/main.m3u8").unwrap();
    let (asset, range) = super::first_sample_asset(
        "#EXTM3U\n#EXT-X-BYTERANGE:2048@4096\n#EXTINF:10,\nfirst.ts\nsecond.ts",
        &manifest,
    )
    .unwrap();
    assert_eq!(asset.as_str(), "https://example.com/path/first.ts");
    let range = range.unwrap();
    assert_eq!(range.offset, 4096);
    assert_eq!(range.length, 2048);
    assert!(super::first_sample_asset("#EXTM3U\n#EXT-X-ENDLIST", &manifest).is_err());
}

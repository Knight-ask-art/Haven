//! Private, single-file offline HLS package identity shared by its producers and consumers.

pub const PACKAGE_MIME: &str = "video/vnd.haven.hls+zip";
pub const VERSION_ENTRY: &str = "haven-hls-version";
pub const VERSION: &[u8] = b"1\n";
pub const PLAYLIST_ENTRY: &str = "playlist.m3u8";

/// Package members never contain source URLs or filesystem paths.
pub fn is_asset_name(name: &str) -> bool {
    name.strip_prefix("asset-")
        .and_then(|name| name.strip_suffix(".bin"))
        .is_some_and(|number| number.len() == 6 && number.bytes().all(|byte| byte.is_ascii_digit()))
}

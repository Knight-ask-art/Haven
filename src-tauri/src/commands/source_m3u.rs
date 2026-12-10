//! Native file ownership ends here: only compiled channels enter SourcesPayload.
use crate::{ipc::to_error_dto, state::AppState};
use haven_application::services::source_registry::{
    parse_m3u, CustomSourceKind, RuntimeSourceConfiguration, MAX_M3U_BYTES,
};
use haven_application::wire::{ErrorDto, SourceM3uImportRequest, SourceM3uImportResult};
use haven_common::{AppError, ErrorKind};
use std::io::Read;

fn invalid(message: &str) -> AppError {
    AppError::new("INVALID_ARGUMENT", ErrorKind::Validation, message, false)
}
fn read_playlist(path: &std::path::Path) -> Result<String, AppError> {
    let file = std::fs::File::open(path).map_err(|_| invalid("无法读取所选播放列表"))?;
    let metadata = file
        .metadata()
        .map_err(|_| invalid("无法读取所选播放列表"))?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_M3U_BYTES as u64 {
        return Err(invalid("请选择不超过 2 MiB 的 M3U 文件"));
    }
    let mut bytes = Vec::new();
    file.take((MAX_M3U_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid("无法读取所选播放列表"))?;
    if bytes.len() > MAX_M3U_BYTES {
        return Err(invalid("播放列表超过 2 MiB"));
    }
    String::from_utf8(bytes).map_err(|_| invalid("播放列表必须使用 UTF-8 编码"))
}
#[tauri::command]
pub async fn source_m3u_import(
    state: tauri::State<'_, AppState>,
    request: SourceM3uImportRequest,
) -> Result<SourceM3uImportResult, ErrorDto> {
    let replacement = match (&request.source_id, &request.expected_revision) {
        (None, None) => None,
        (Some(id), Some(revision))
            if !id.is_empty()
                && id.len() <= 64
                && !revision.is_empty()
                && revision.len() <= 128 =>
        {
            let snapshot = state
                .source_registry
                .runtime_configuration_snapshot(id)
                .await
                .map_err(|e| to_error_dto(&e))?;
            if !snapshot.is_some_and(|s| {
                s.kind() == CustomSourceKind::M3u
                    && matches!(s.configuration(), RuntimeSourceConfiguration::LocalM3u(_))
                    && s.revision() == Some(revision.as_str())
            }) {
                return Err(to_error_dto(&invalid("来源已变化，请重新加载")));
            }
            Some((id.clone(), revision.clone()))
        }
        _ => return Err(to_error_dto(&invalid("替换播放列表需要来源身份和版本"))),
    };
    if request.display_name.trim().is_empty() || request.display_name.chars().count() > 100 {
        return Err(to_error_dto(&invalid("请填写不超过 100 字符的来源名")));
    }
    let text = tauri::async_runtime::spawn_blocking(|| {
        let path = rfd::FileDialog::new()
            .set_title("选择 M3U 播放列表")
            .add_filter("M3U 播放列表", &["m3u", "m3u8"])
            .pick_file()
            .ok_or_else(|| {
                AppError::new(
                    "OPERATION_CANCELLED",
                    ErrorKind::Validation,
                    "已取消选择播放列表",
                    false,
                )
            })?;
        read_playlist(&path)
    })
    .await
    .map_err(|_| to_error_dto(&invalid("无法打开播放列表选择器")))?
    .map_err(|e| to_error_dto(&e))?;
    let compiled = parse_m3u(&text).map_err(|e| to_error_dto(&e))?;
    state
        .source_registry
        .import_local_m3u(
            &request.display_name,
            compiled,
            replacement
                .as_ref()
                .map(|(id, revision)| (id.as_str(), revision.as_str())),
        )
        .await
        .map_err(|e| to_error_dto(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_reader_does_not_follow_playlist_references() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("playlist.m3u");
        std::fs::write(
            &path,
            "#EXTM3U\n#EXTINF:-1,Channel\nhttps://example.org/channel.m3u8",
        )
        .unwrap();
        let text = read_playlist(&path).unwrap();
        std::fs::remove_file(&path).unwrap();
        assert_eq!(parse_m3u(&text).unwrap().channels.len(), 1);
        assert!(read_playlist(directory.path()).is_err());
        assert!(parse_m3u("#EXTM3U\n#EXTINF:-1,Local\n../movie.mp4").is_err());
    }
}

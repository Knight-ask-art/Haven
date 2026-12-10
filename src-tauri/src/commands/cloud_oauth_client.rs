//! 原生配置导入适配器：用户选择文件后才读取，路径与正文始终留在 Rust。
use crate::{ipc::to_error_dto, state::AppState};
use haven_application::wire::{CloudOAuthClientStateDto, ErrorDto};
use haven_common::{AppError, ErrorKind};
use std::io::Read;
use std::path::Path;
use tauri::State;
use zeroize::Zeroizing;

const MAX_JSON_BYTES: usize = 64 * 1024;

fn read_config(path: &Path) -> Result<Zeroizing<Vec<u8>>, AppError> {
    let invalid = || {
        AppError::new(
            "CLOUD_OAUTH_CLIENT_INVALID",
            ErrorKind::Validation,
            "无法读取配置，请选择小于 64 KiB 的 Google 桌面应用 OAuth JSON 文件。",
            false,
        )
    };
    let file = std::fs::File::open(path).map_err(|_| invalid())?;
    let metadata = file.metadata().map_err(|_| invalid())?;
    if !metadata.is_file() || metadata.len() > MAX_JSON_BYTES as u64 {
        return Err(invalid());
    }
    let mut bytes = Zeroizing::new(Vec::new());
    file.take((MAX_JSON_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    if bytes.is_empty() || bytes.len() > MAX_JSON_BYTES {
        return Err(invalid());
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn cloud_oauth_client_state(
    state: State<'_, AppState>,
) -> Result<CloudOAuthClientStateDto, ErrorDto> {
    state
        .cloud_storage
        .oauth_client_state()
        .await
        .map(Into::into)
        .map_err(|error| to_error_dto(&error))
}

#[tauri::command]
pub async fn cloud_oauth_client_import(
    state: State<'_, AppState>,
) -> Result<CloudOAuthClientStateDto, ErrorDto> {
    // 后端在真正写入时再次检查；在打开选择器之前也给出明确的禁用原因。
    let current = state
        .cloud_storage
        .oauth_client_state()
        .await
        .map_err(|error| to_error_dto(&error))?;
    if !current.change_allowed {
        return Err(to_error_dto(&AppError::new(
            "CLOUD_OAUTH_CLIENT_BUSY",
            ErrorKind::Validation,
            "请先断开云盘账户并结束授权，再更换客户端配置。",
            false,
        )));
    }
    let bytes = tauri::async_runtime::spawn_blocking(|| {
        let path = rfd::FileDialog::new()
            .set_title("选择 Google 桌面应用 OAuth JSON")
            .add_filter("OAuth JSON", &["json"])
            .pick_file()
            .ok_or_else(|| {
                AppError::new(
                    "OPERATION_CANCELLED",
                    ErrorKind::Validation,
                    "已取消选择配置。",
                    false,
                )
            })?;
        read_config(&path)
    })
    .await
    .map_err(|_| {
        to_error_dto(&AppError::new(
            "INTERNAL_ERROR",
            ErrorKind::Internal,
            "无法打开配置文件选择器，请重试。",
            true,
        ))
    })?
    .map_err(|error| to_error_dto(&error))?;
    state
        .cloud_storage
        .import_oauth_client_json(&bytes)
        .await
        .map(Into::into)
        .map_err(|error| to_error_dto(&error))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_reader_rejects_empty_oversized_and_non_file_without_echoing_path() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("configuration.json");
        std::fs::write(&path, []).unwrap();
        assert!(read_config(&path).is_err());
        std::fs::write(&path, vec![b'x'; MAX_JSON_BYTES + 1]).unwrap();
        assert!(read_config(&path).is_err());
        assert!(read_config(root.path()).is_err());
        std::fs::write(&path, b"{}").unwrap();
        assert_eq!(&**read_config(&path).unwrap(), b"{}");
    }
}

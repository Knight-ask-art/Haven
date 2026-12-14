//! 账户生命周期：断开、重新授权与进程重启后的凭据刷新。

use crate::support::*;
use haven_application::services::cloud_storage::state::{
    CLOUD_CREDENTIAL_CLEANUP_BATCH, CloudStorageRepository,
};

#[tokio::test]
async fn reconnecting_the_same_drive_account_refreshes_its_display_name_and_keeps_folders() {
    let harness = Harness::new(vec![
        credential("access-token-1", "refresh-token-1"),
        credential("access-token-2", "refresh-token-2"),
    ]);
    let original = harness.connect_new().await;
    let root = harness.browse.browse_root(&original.id).await.unwrap();
    let folder_handle = find_entry(&root, FOLDER_NAME).handle.clone().unwrap();
    let location_id = harness
        .browse
        .register_folder(&folder_handle, LOCATION_NAME)
        .await
        .unwrap();

    harness.drive.rename_account("已更新的云盘名称");
    let reconnected = harness.reconnect(&original.id).await;
    assert_eq!(reconnected.id, original.id);
    assert_eq!(reconnected.display_name, "已更新的云盘名称");
    assert!(reconnected.connected);

    let listed = harness.core.list_accounts().await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].display_name, "已更新的云盘名称");
    let page = harness.browse.browse_location(location_id).await.unwrap();
    assert!(
        page.entries
            .iter()
            .any(|entry| entry.display_name == PDF_NAME)
    );
}

#[tokio::test]
async fn reopening_a_renamed_drive_folder_refreshes_the_same_opaque_selection() {
    let harness = Harness::new(vec![credential("access-token", "refresh-token")]);
    let account = harness.connect_new().await;
    let root = harness.browse.browse_root(&account.id).await.unwrap();
    let handle = find_entry(&root, FOLDER_NAME).handle.clone().unwrap();
    harness.drive.rename_folder(FOLDER_ID, "改名后的文献");

    let reopened = harness.browse.browse_folder(&handle).await.unwrap();
    assert_eq!(reopened.folder_handle.as_deref(), Some(handle.as_str()));
    assert!(
        reopened
            .entries
            .iter()
            .any(|entry| entry.display_name == PDF_NAME)
    );
    let location_id = harness
        .browse
        .register_folder(&handle, "改名后的文献")
        .await
        .expect("重开后同一 ID 的新名称应能完成确认");
    let binding = harness.repo.get_folder(location_id).await.unwrap().unwrap();
    assert_eq!(binding.provider_folder_id, FOLDER_ID);
}

struct ConfigProbe(std::sync::atomic::AtomicUsize);
#[async_trait::async_trait]
impl haven_application::services::cloud_storage::oauth_config::CloudOAuthConfigPort
    for ConfigProbe
{
    fn state(
        &self,
    ) -> haven_application::services::cloud_storage::oauth_config::CloudOAuthConfigView {
        use haven_application::services::cloud_storage::oauth_config::*;
        CloudOAuthConfigView {
            configured: true,
            source: CloudOAuthConfigSource::Imported,
            client_id: Some("test-client".into()),
            change_allowed: true,
            blocked_reason: None,
            error_code: None,
        }
    }
    async fn import_json(&self, _: &[u8]) -> Result<(), haven_common::AppError> {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
}

#[tokio::test]
async fn oauth_configuration_cannot_change_during_authorization_or_connected_account() {
    use haven_application::services::cloud_storage::{
        oauth_config::*, service::CloudStorageService, views::CloudConnectBeginRequest,
    };
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let harness = Harness::new(vec![credential("access-token-1", "refresh-token-1")]);
    let probe = Arc::new(ConfigProbe(AtomicUsize::new(0)));
    let core = CloudStorageService::new(
        harness.repo.clone(),
        harness.drive.clone(),
        harness.auth.clone(),
        harness.store.clone(),
    )
    .with_oauth_config(probe.clone());
    core.import_oauth_client_json(b"native bytes")
        .await
        .unwrap();
    let attempt = core
        .begin_connect(CloudConnectBeginRequest { account_id: None })
        .await
        .unwrap();
    assert_eq!(
        core.oauth_client_state().await.unwrap().blocked_reason,
        Some(CloudOAuthConfigBlockedReason::AuthorizationInProgress)
    );
    assert_eq!(
        core.import_oauth_client_json(b"must not import")
            .await
            .unwrap_err()
            .code()
            .as_str(),
        "CLOUD_OAUTH_CONFIG_BUSY"
    );
    let account = core.complete_connect(&attempt.attempt_id).await.unwrap();
    assert_eq!(
        core.oauth_client_state().await.unwrap().blocked_reason,
        Some(CloudOAuthConfigBlockedReason::ConnectedAccounts)
    );
    assert!(
        core.import_oauth_client_json(b"must not import")
            .await
            .is_err()
    );
    assert_eq!(probe.0.load(Ordering::SeqCst), 1);
    core.disconnect_account(&account.id, account.generation)
        .await
        .unwrap();
    core.import_oauth_client_json(b"allowed after disconnect")
        .await
        .unwrap();
    assert_eq!(probe.0.load(Ordering::SeqCst), 2);
    let pending = core
        .begin_connect(CloudConnectBeginRequest { account_id: None })
        .await
        .unwrap();
    core.cancel_connect(&pending.attempt_id).await.unwrap();
    core.import_oauth_client_json(b"allowed after cancel")
        .await
        .unwrap();
}

struct BlockingConfig {
    started: tokio::sync::Notify,
    finish: tokio::sync::Notify,
}
#[async_trait::async_trait]
impl haven_application::services::cloud_storage::oauth_config::CloudOAuthConfigPort
    for BlockingConfig
{
    fn state(
        &self,
    ) -> haven_application::services::cloud_storage::oauth_config::CloudOAuthConfigView {
        ConfigProbe(std::sync::atomic::AtomicUsize::new(0)).state()
    }
    async fn import_json(&self, _: &[u8]) -> Result<(), haven_common::AppError> {
        self.started.notify_one();
        self.finish.notified().await;
        Ok(())
    }
}

#[tokio::test]
async fn begin_waits_for_config_write_even_when_import_caller_is_cancelled() {
    use haven_application::services::cloud_storage::{
        service::CloudStorageService, views::CloudConnectBeginRequest,
    };
    use std::sync::Arc;
    let harness = Harness::new(vec![]);
    let config = Arc::new(BlockingConfig {
        started: tokio::sync::Notify::new(),
        finish: tokio::sync::Notify::new(),
    });
    let core = Arc::new(
        CloudStorageService::new(
            harness.repo.clone(),
            harness.drive.clone(),
            harness.auth.clone(),
            harness.store.clone(),
        )
        .with_oauth_config(config.clone()),
    );
    let import_service = core.clone();
    let importing = tokio::spawn(async move {
        import_service
            .import_oauth_client_json(b"native-json")
            .await
    });
    config.started.notified().await;
    importing.abort();
    let mut beginning = Box::pin(core.begin_connect(CloudConnectBeginRequest { account_id: None }));
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(20), &mut beginning)
            .await
            .is_err()
    );
    assert!(harness.auth.issued_scopes().is_empty());
    config.finish.notify_one();
    beginning.await.unwrap();
    assert!(!harness.auth.issued_scopes().is_empty());
}

#[tokio::test]
async fn disconnect_clears_secret_and_outbox_but_keeps_remote_files() {
    let harness = Harness::new(vec![credential("access-token-1", "refresh-token-1")]);
    let (account, _, _, _, _, binding) = harness.connect_register_import().await;
    let snapshot = harness
        .core
        .object_snapshot(&binding.object_id)
        .await
        .unwrap();
    assert!(
        !harness.store.is_empty(),
        "连接后 keystore 有 refresh token"
    );
    let remote_before = harness.drive.remote_file_ids();

    let tombstone = harness
        .core
        .disconnect_account(&account.id, account.generation)
        .await
        .unwrap();
    assert!(!tombstone.connected);
    assert_eq!(tombstone.generation, account.generation + 1);

    // 固定快照的会话被拒绝；断开后的账户也不能再浏览。
    let stale = harness
        .core
        .read_pdf(&binding.object_id, &snapshot, None)
        .await
        .unwrap_err();
    assert_eq!(stale.code().as_str(), "CLOUD_BINDING_STALE");
    let browse = harness.browse.browse_root(&account.id).await.unwrap_err();
    assert_eq!(browse.code().as_str(), "CLOUD_BINDING_STALE");

    // 秘密与 outbox 清空；账户行不再持有凭据引用。
    assert!(harness.store.is_empty());
    let pending = harness
        .repo
        .pending_credentials(CLOUD_CREDENTIAL_CLEANUP_BATCH)
        .await
        .unwrap();
    assert!(pending.is_empty(), "断开后 outbox 必须清空");
    let row = harness
        .repo
        .get_account(&account.id)
        .await
        .unwrap()
        .unwrap();
    assert!(row.credential_ref.is_none());

    // 远端文件原样保留，且断开未触发任何远端读取（只读切片不删远端）。
    assert_eq!(harness.drive.remote_file_ids(), remote_before);
    assert_eq!(harness.drive.read_calls(), 0);
}

#[tokio::test]
async fn reconnect_bumps_generation_and_stales_the_pinned_snapshot() {
    let harness = Harness::new(vec![
        credential("access-token-1", "refresh-token-1"),
        credential("access-token-2", "refresh-token-2"),
    ]);
    let (account, _, _, _, _, binding) = harness.connect_register_import().await;
    let pinned = harness
        .core
        .object_snapshot(&binding.object_id)
        .await
        .unwrap();
    assert_eq!(pinned.account_generation, 1);

    let refreshed = harness.reconnect(&account.id).await;
    assert!(refreshed.connected);
    assert_eq!(refreshed.generation, pinned.account_generation + 1);

    let stale = harness
        .core
        .read_pdf(&binding.object_id, &pinned, None)
        .await
        .unwrap_err();
    assert_eq!(stale.code().as_str(), "CLOUD_BINDING_STALE");

    let current = harness
        .core
        .object_snapshot(&binding.object_id)
        .await
        .unwrap();
    assert_eq!(current.account_generation, refreshed.generation);
    let body = harness
        .core
        .read_pdf(&binding.object_id, &current, None)
        .await
        .unwrap();
    assert_eq!(body.total_size, PDF_LEN as u64);
}

#[tokio::test]
async fn restart_refreshes_from_the_stored_refresh_token_exactly_once() {
    let harness = Harness::new(vec![credential("access-token-1", "refresh-token-1")]);
    let (_, _, _, _, _, binding) = harness.connect_register_import().await;
    let snapshot = harness
        .core
        .object_snapshot(&binding.object_id)
        .await
        .unwrap();
    assert_eq!(harness.auth.refresh_calls(), 0, "首次连接不经过 refresh");

    // 重启：新服务、新内存缓存，只有 keystore 里的 refresh token 可用。
    let restarted = harness.restart();
    let body = restarted
        .read_pdf(&binding.object_id, &snapshot, None)
        .await
        .unwrap();
    assert_eq!(body.bytes, pdf_bytes());
    assert_eq!(harness.auth.refresh_calls(), 1);
    assert_eq!(
        harness.auth.last_refresh_token().as_deref(),
        Some("refresh-token-1")
    );
    for value in harness.store.values() {
        assert!(
            value.starts_with("refresh-token"),
            "keystore 只保存 refresh token: {value}"
        );
    }

    // 命中缓存后不再重复刷新。
    assert!(
        restarted
            .read_pdf(&binding.object_id, &snapshot, None)
            .await
            .is_ok()
    );
    assert_eq!(harness.auth.refresh_calls(), 1);
}

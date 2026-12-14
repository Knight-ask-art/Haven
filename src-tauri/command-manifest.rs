// 命令名单唯一事实源（R-MAIN-06/阻塞一复审修复）。
//
// 被三处 include（单一真源，防漂移）：
// - build.rs：AppManifest::commands（生成 allow-*/deny-* ACL）；
// - src/lib.rs（include!）：`target_handler_entries!()` 直接驱动 tauri::generate_handler
//   注册（**不再是手写第二份命令列表**）；
// - 发布前的构建检查：registered 集合直接从 TARGET_COMMAND_NAMES 派生
//   （**不再是手写第三份**），并校验真实生成 ACL 产物。
//
// 宏同时派生：
// - 命令名静态数组（build.rs 需要 &'static [&str]）；
// - 权限 id 数组；
// - `target_handler_entries!()`：展开成 `generate_handler` 所需的函数引用 token 流
//   （每个命令函数路径，如 `commands::library::library_list`）。
//   该宏只在 lib.rs 注册点展开；build.rs 只展开/使用其余派生项。

macro_rules! define_commands {
    ($(($name:literal, $perm:literal, $handler:path)),*) => {
        pub const TARGET_COMMANDS: &[(&str, &str)] = &[$(($name, $perm)),*];
        pub const TARGET_COMMAND_NAMES: &[&str] = &[$($name),*];
        pub const TARGET_PERMISSIONS: &[&str] = &[$($perm),*];
        /// 展开为完整的 `tauri::generate_handler![...]` 调用；handler 函数引用来自本宏
        /// 的同一份声明（单真源驱动注册，杜绝手写第二份命令列表）。
        #[allow(unused_macros)]
        macro_rules! registered_handlers {
            () => { tauri::generate_handler![ $($handler,)* ] };
        }
    };
}

define_commands!(
    (
        "cache_clear",
        "allow-cache-clear",
        commands::cache::cache_clear
    ),
    (
        "app_info_get",
        "allow-app-info-get",
        commands::app_info::app_info_get
    ),
    (
        "app_update_prepare",
        "allow-app-update-prepare",
        commands::app_update::app_update_prepare
    ),
    (
        "app_update_cancel",
        "allow-app-update-cancel",
        commands::app_update::app_update_cancel
    ),
    (
        "error_report_preview_get",
        "allow-error-report-preview-get",
        commands::error_report::error_report_preview_get
    ),
    (
        "error_report_confirm",
        "allow-error-report-confirm",
        commands::error_report::error_report_confirm
    ),
    (
        "error_report_export",
        "allow-error-report-export",
        commands::error_report::error_report_export
    ),
    (
        "error_report_open_issue",
        "allow-error-report-open-issue",
        commands::error_report::error_report_open_issue
    ),
    (
        "open_data_directory",
        "allow-open-data-directory",
        commands::app_info::open_data_directory
    ),
    (
        "open_logs_directory",
        "allow-open-logs-directory",
        commands::app_info::open_logs_directory
    ),
    (
        "open_cache_directory",
        "allow-open-cache-directory",
        commands::app_info::open_cache_directory
    ),
    ("library_list", "allow-library-list", commands::library::library_list),
    ("library_remove", "allow-library-remove", commands::library::library_remove),
    ("progress_save", "allow-progress-save", commands::progress::progress_save),
    (
        "progress_mark_completed",
        "allow-progress-mark-completed",
        commands::progress::progress_mark_completed
    ),
    ("favorite_set", "allow-favorite-set", commands::favorite::favorite_set),
    ("home_get", "allow-home-get", commands::home::home_get),
    ("home_continue", "allow-home-continue", commands::home::home_continue),
    (
        "storage_location_list",
        "allow-storage-location-list",
        commands::storage_location::storage_location_list
    ),
    (
        "storage_location_pick_local_directory",
        "allow-storage-location-pick-local-directory",
        commands::storage_location::storage_location_pick_local_directory
    ),
    (
        "storage_location_rebind_local_directory",
        "allow-storage-location-rebind-local-directory",
        commands::storage_location::storage_location_rebind_local_directory
    ),
    (
        "storage_location_verify_local_directory",
        "allow-storage-location-verify-local-directory",
        commands::storage_location::storage_location_verify_local_directory
    ),
    (
        "storage_location_rename",
        "allow-storage-location-rename",
        commands::storage_location::storage_location_rename
    ),
    (
        "storage_location_disconnect",
        "allow-storage-location-disconnect",
        commands::storage_location::storage_location_disconnect
    ),
    (
        "storage_location_remove",
        "allow-storage-location-remove",
        commands::storage_location::storage_location_remove
    ),
    (
        "agent_capability_manifest_get",
        "allow-agent-capability-manifest-get",
        commands::agent::agent_capability_manifest_get
    ),
    (
        "agent_settings_context_get",
        "allow-agent-settings-context-get",
        commands::agent::agent_settings_context_get
    ),
    (
        "agent_settings_proposal_create",
        "allow-agent-settings-proposal-create",
        commands::agent::agent_settings_proposal_create
    ),
    (
        "agent_settings_proposal_get",
        "allow-agent-settings-proposal-get",
        commands::agent::agent_settings_proposal_get
    ),
    (
        "agent_settings_proposal_list",
        "allow-agent-settings-proposal-list",
        commands::agent::agent_settings_proposal_list
    ),
    (
        "agent_settings_proposal_reject",
        "allow-agent-settings-proposal-reject",
        commands::agent::agent_settings_proposal_reject
    ),
    (
        "agent_settings_proposal_approve",
        "allow-agent-settings-proposal-approve",
        commands::agent::agent_settings_proposal_approve
    ),
    (
        "agent_setting_change_receipt_get",
        "allow-agent-setting-change-receipt-get",
        commands::agent::agent_setting_change_receipt_get
    ),
    (
        "agent_resource_preference_proposal_create",
        "allow-agent-resource-preference-proposal-create",
        commands::agent::agent_resource_preference_proposal_create
    ),
    (
        "agent_resource_preference_proposal_get",
        "allow-agent-resource-preference-proposal-get",
        commands::agent::agent_resource_preference_proposal_get
    ),
    (
        "agent_resource_preference_proposal_approve",
        "allow-agent-resource-preference-proposal-approve",
        commands::agent::agent_resource_preference_proposal_approve
    ),
    (
        "agent_trace_get",
        "allow-agent-trace-get",
        commands::agent::agent_trace_get
    ),
    (
        "ai_conversation_list",
        "allow-ai-conversation-list",
        commands::ai_conversation::ai_conversation_list
    ),
    (
        "ai_conversation_get",
        "allow-ai-conversation-get",
        commands::ai_conversation::ai_conversation_get
    ),
    (
        "ai_conversation_save",
        "allow-ai-conversation-save",
        commands::ai_conversation::ai_conversation_save
    ),
    (
        "ai_conversation_delete",
        "allow-ai-conversation-delete",
        commands::ai_conversation::ai_conversation_delete
    ),
    (
        "ai_conversation_clear",
        "allow-ai-conversation-clear",
        commands::ai_conversation::ai_conversation_clear
    ),
    ("settings_get", "allow-settings-get", commands::settings::settings_get),
    (
        "settings_update",
        "allow-settings-update",
        commands::settings::settings_update
    ),
    (
        "settings_export",
        "allow-settings-export",
        commands::settings::settings_export
    ),
    (
        "settings_import",
        "allow-settings-import",
        commands::settings::settings_import
    ),
    (
        "interface_font_system_list",
        "allow-interface-font-system-list",
        commands::interface_font::interface_font_system_list
    ),
    (
        "interface_font_asset_list",
        "allow-interface-font-asset-list",
        commands::interface_font::interface_font_asset_list
    ),
    (
        "interface_font_asset_import",
        "allow-interface-font-asset-import",
        commands::interface_font::interface_font_asset_import
    ),
    (
        "interface_font_asset_delete",
        "allow-interface-font-asset-delete",
        commands::interface_font::interface_font_asset_delete
    ),
    (
        "preference_get",
        "allow-preference-get",
        commands::resource_preferences::preference_get
    ),
    (
        "preference_update",
        "allow-preference-update",
        commands::resource_preferences::preference_update
    ),
    (
        "library_scan_start",
        "allow-library-scan-start",
        commands::scan::library_scan_start
    ),
    ("scan_cancel", "allow-scan-cancel", commands::scan::scan_cancel),
    ("work_get", "allow-work-get", commands::work::work_get),
    (
        "resource_list_by_media_item",
        "allow-resource-list-by-media-item",
        commands::resource::resource_list_by_media_item
    ),
    (
        "edition_list_by_work",
        "allow-edition-list-by-work",
        commands::work::edition_list_by_work
    ),
    (
        "edition_get",
        "allow-edition-get",
        commands::work::edition_get
    ),
    (
        "session_open",
        "allow-session-open",
        commands::session::session_open
    ),
    (
        "session_close",
        "allow-session-close",
        commands::session::session_close
    ),
    (
        "comic_page_manifest_get",
        "allow-comic-page-manifest-get",
        commands::comic::comic_page_manifest_get
    ),
    (
        "comic_page_grant_validate",
        "allow-comic-page-grant-validate",
        commands::comic::comic_page_grant_validate
    ),
    (
        "comic_work_chapter_catalog_get",
        "allow-comic-work-chapter-catalog-get",
        commands::comic::comic_work_chapter_catalog_get
    ),
    (
        "comic_work_chapter_catalog_refresh",
        "allow-comic-work-chapter-catalog-refresh",
        commands::comic::comic_work_chapter_catalog_refresh
    ),
    (
        "comic_chapter_catalog_get",
        "allow-comic-chapter-catalog-get",
        commands::comic::comic_chapter_catalog_get
    ),
    (
        "comic_chapter_catalog_registered_get",
        "allow-comic-chapter-catalog-registered-get",
        commands::comic::comic_chapter_catalog_registered_get
    ),
    (
        "comic_chapter_catalog_refresh",
        "allow-comic-chapter-catalog-refresh",
        commands::comic::comic_chapter_catalog_refresh
    ),
    (
        "comic_chapter_source_candidates_get",
        "allow-comic-chapter-source-candidates-get",
        commands::comic::comic_chapter_source_candidates_get
    ),
    (
        "comic_progress_migrate",
        "allow-comic-progress-migrate",
        commands::comic::comic_progress_migrate
    ),
    (
        "comic_progress_remap",
        "allow-comic-progress-remap",
        commands::comic::comic_progress_remap
    ),
    (
        "comic_progress_revert",
        "allow-comic-progress-revert",
        commands::comic::comic_progress_revert
    ),
    (
        "reader_toc_get",
        "allow-reader-toc-get",
        commands::reader::reader_toc_get
    ),
    (
        "reader_search",
        "allow-reader-search",
        commands::reader::reader_search
    ),
    (
        "reader_search_start",
        "allow-reader-search-start",
        commands::reader::reader_search_start
    ),
    (
        "reader_search_cancel",
        "allow-reader-search-cancel",
        commands::reader::reader_search_cancel
    ),
    (
        "progress_recent",
        "allow-progress-recent",
        commands::progress::progress_recent
    ),
    (
        "progress_reset",
        "allow-progress-reset",
        commands::progress::progress_reset
    ),
    (
        "history_list",
        "allow-history-list",
        commands::history::history_list
    ),
    (
        "history_clear",
        "allow-history-clear",
        commands::history::history_clear
    ),
    ("history_delete", "allow-history-delete", commands::history::history_delete),
    (
        "search_history_list",
        "allow-search-history-list",
        commands::search_history::search_history_list
    ),
    (
        "search_history_record",
        "allow-search-history-record",
        commands::search_history::search_history_record
    ),
    (
        "search_history_remove",
        "allow-search-history-remove",
        commands::search_history::search_history_remove
    ),
    (
        "search_history_clear",
        "allow-search-history-clear",
        commands::search_history::search_history_clear
    ),
    (
        "marker_create",
        "allow-marker-create",
        commands::marker::marker_create
    ),
    (
        "marker_list",
        "allow-marker-list",
        commands::marker::marker_list
    ),
    (
        "marker_list_all",
        "allow-marker-list-all",
        commands::marker::marker_list_all
    ),
    (
        "marker_delete",
        "allow-marker-delete",
        commands::marker::marker_delete
    ),
    ("download_create", "allow-download-create", commands::download::download_create),
    ("download_list", "allow-download-list", commands::download::download_list),
    ("download_pause", "allow-download-pause", commands::download::download_pause),
    ("download_resume", "allow-download-resume", commands::download::download_resume),
    ("download_cancel", "allow-download-cancel", commands::download::download_cancel),
    ("download_retry", "allow-download-retry", commands::download::download_retry),
    (
        "download_remove_record",
        "allow-download-remove-record",
        commands::download::download_remove_record
    ),
    (
        "download_delete_offline",
        "allow-download-delete-offline",
        commands::download::download_delete_offline
    ),
    (
        "download_reveal_offline",
        "allow-download-reveal-offline",
        commands::download::download_reveal_offline
    ),
    (
        "download_delete_offline_resource",
        "allow-download-delete-offline-resource",
        commands::download::download_delete_offline_resource
    ),
    (
        "download_reveal_offline_resource",
        "allow-download-reveal-offline-resource",
        commands::download::download_reveal_offline_resource
    ),
    (
        "download_subscribe",
        "allow-download-subscribe",
        commands::download::download_subscribe
    ),
    (
        "download_unsubscribe",
        "allow-download-unsubscribe",
        commands::download::download_unsubscribe
    ),
    // v0.2 契约冻结批次（契约 §36.2/§36.3/§36.5；CONTRACT-V02-*）。
    (
        "source_registry_list",
        "allow-source-registry-list",
        commands::source_registry::source_registry_list
    ),
    (
        "source_registry_set",
        "allow-source-registry-set",
        commands::source_registry::source_registry_set
    ),
    (
        "search_source_start",
        "allow-search-source-start",
        commands::search_source::search_source_start
    ),
    (
        "search_source_cancel",
        "allow-search-source-cancel",
        commands::search_source::search_source_cancel
    ),
    // v0.2 V2-F 批次（契约 §36.8；CONTRACT-V02-ENRICHMENT-001）。
    (
        "enrichment_status",
        "allow-enrichment-status",
        commands::enrichment::enrichment_status
    ),
    (
        "credential_status",
        "allow-credential-status",
        commands::credential::credential_status
    ),
    (
        "credential_set",
        "allow-credential-set",
        commands::credential::credential_set
    ),
    (
        "credential_delete",
        "allow-credential-delete",
        commands::credential::credential_delete
    ),
    // V2-B 实战批次（来源运行时；契约 §36.2/§36.3/§36.4 演进）。
    (
        "source_registry_set_endpoint",
        "allow-source-registry-set-endpoint",
        commands::source_runtime::source_registry_set_endpoint
    ),
    (
        "source_registry_apply_video_preset",
        "allow-source-registry-apply-video-preset",
        commands::source_registry::source_registry_apply_video_preset
    ),
    // V2-H 收尾批次（自定义 OPDS 书源；契约 §36.2 演进）。
    ("source_add", "allow-source-add", commands::source_custom::source_add),
    ("source_m3u_import", "allow-source-m3u-import", commands::source_m3u::source_m3u_import),
    ("source_rule_import", "allow-source-rule-import", commands::source_rule::source_rule_import),
    ("source_rule_chapter_probe", "allow-source-rule-chapter-probe", commands::source_rule::source_rule_chapter_probe),
    ("source_validate", "allow-source-validate", commands::source_validation::source_validate),
    ("source_validation_cancel", "allow-source-validation-cancel", commands::source_validation::source_validation_cancel),
    (
        "source_update",
        "allow-source-update",
        commands::source_custom::source_update
    ),
    (
        "source_remove",
        "allow-source-remove",
        commands::source_custom::source_remove
    ),
    (
        "source_set_credential",
        "allow-source-set-credential",
        commands::source_custom::source_set_credential
    ),
    (
        "source_candidate_assess",
        "allow-source-candidate-assess",
        commands::source_assessment::source_candidate_assess
    ),
    (
        "source_work_import",
        "allow-source-work-import",
        commands::source_runtime::source_work_import
    ),
    (
        "stream_open",
        "allow-stream-open",
        commands::source_runtime::stream_open
    ),
    (
        "stream_close",
        "allow-stream-close",
        commands::source_runtime::stream_close
    ),
    (
        "trending_boards_get",
        "allow-trending-boards-get",
        commands::trending::trending_boards_get
    ),
    (
        "trending_boards_refresh",
        "allow-trending-boards-refresh",
        commands::trending::trending_boards_refresh
    ),
    ("cast_discover", "allow-cast-discover", commands::cast::cast_discover),
    ("cast_play", "allow-cast-play", commands::cast::cast_play),
    ("cast_status", "allow-cast-status", commands::cast::cast_status),
    ("cast_stop", "allow-cast-stop", commands::cast::cast_stop),
    (
        "video_screenshot_begin",
        "allow-video-screenshot-begin",
        commands::video_screenshot::video_screenshot_begin
    ),
    (
        "video_screenshot_chunk",
        "allow-video-screenshot-chunk",
        commands::video_screenshot::video_screenshot_chunk
    ),
    (
        "video_screenshot_commit",
        "allow-video-screenshot-commit",
        commands::video_screenshot::video_screenshot_commit
    ),
    (
        "video_screenshot_cancel",
        "allow-video-screenshot-cancel",
        commands::video_screenshot::video_screenshot_cancel
    ),
    (
        "periodical_tree_get",
        "allow-periodical-tree-get",
        commands::periodical::periodical_tree_get
    ),
    // Appearance Stage 1B（契约 §12；045/046）：资产列表 / Native 导入 / 删除 +
    // 首页布局 get/save/reset。六条命令的公开签名里没有任何路径参数。
    (
        "appearance_assets_list",
        "allow-appearance-assets-list",
        commands::appearance::appearance_assets_list
    ),
    (
        "appearance_asset_import",
        "allow-appearance-asset-import",
        commands::appearance::appearance_asset_import
    ),
    (
        "appearance_asset_delete",
        "allow-appearance-asset-delete",
        commands::appearance::appearance_asset_delete
    ),
    (
        "home_layout_get",
        "allow-home-layout-get",
        commands::appearance::home_layout_get
    ),
    (
        "home_layout_save",
        "allow-home-layout-save",
        commands::appearance::home_layout_save
    ),
    (
        "home_layout_reset",
        "allow-home-layout-reset",
        commands::appearance::home_layout_reset
    ),
    // 设置页总览布局（048）：与首页布局平行的第二条布局通道，各自独立的 revision CAS。
    (
        "overview_layout_get",
        "allow-overview-layout-get",
        commands::appearance::overview_layout_get
    ),
    (
        "overview_layout_save",
        "allow-overview-layout-save",
        commands::appearance::overview_layout_save
    ),
    (
        "overview_layout_reset",
        "allow-overview-layout-reset",
        commands::appearance::overview_layout_reset
    ),
    // 阅读总览（契约 §12）：按请求窗口聚合已持久化的阅读会话事实。空库返回显式空态
    // （sessionCount=0 + 可选统计量为 null），不伪造 0 分钟。
    (
        "reading_overview_get",
        "allow-reading-overview-get",
        commands::reading::reading_overview_get
    ),
    // A2 AI Provider 基础切片（docs/architecture/AI_SYSTEM.md）。
    // 只有 profile 生命周期与只读模型目录；没有任何把提示词直通模型的自由入口。
    (
        "ai_provider_profile_list",
        "allow-ai-provider-profile-list",
        commands::ai_provider::ai_provider_profile_list
    ),
    (
        "ai_provider_profile_get",
        "allow-ai-provider-profile-get",
        commands::ai_provider::ai_provider_profile_get
    ),
    (
        "ai_provider_profile_upsert",
        "allow-ai-provider-profile-upsert",
        commands::ai_provider::ai_provider_profile_upsert
    ),
    (
        "ai_provider_profile_delete",
        "allow-ai-provider-profile-delete",
        commands::ai_provider::ai_provider_profile_delete
    ),
    (
        "ai_provider_models_list",
        "allow-ai-provider-models-list",
        commands::ai_provider::ai_provider_models_list
    ),
    (
        "ai_settings_recommendation_generate",
        "allow-ai-settings-recommendation-generate",
        commands::ai_provider::ai_settings_recommendation_generate
    ),
    // A5 外部 Agent Broker：默认关闭；仅暴露状态与显式启停，不开放任意 invoke。
    (
        "agent_broker_status",
        "allow-agent-broker-status",
        commands::agent_broker::agent_broker_status
    ),
    (
        "agent_broker_enable",
        "allow-agent-broker-enable",
        commands::agent_broker::agent_broker_enable
    ),
    (
        "agent_broker_disable",
        "allow-agent-broker-disable",
        commands::agent_broker::agent_broker_disable
    ),
    // 原生 Skill 运行时：只暴露"列出内置技能"与"逐项启停"。
    // 没有注册/安装/按路径加载技能的命令——技能正文随应用分发，不是运行时输入。
    (
        "agent_skill_list",
        "allow-agent-skill-list",
        commands::agent_skill::agent_skill_list
    ),
    (
        "agent_skill_set_enabled",
        "allow-agent-skill-set-enabled",
        commands::agent_skill::agent_skill_set_enabled
    ),
    // 外部 MCP 客户端一键配置（`MCP_EXTERNAL_AGENT_TRANSPORT.md` §9.1.1）。
    // 授权范围被钉死在两个固定文件的一个键上：`~/.codex/config.toml` 的
    // `[mcp_servers.haven]` 与 `~/.claude.json` 的 `mcpServers.haven`。
    // 没有"写任意路径""写任意客户端""提交一段配置片段"的命令。
    (
        "mcp_client_config_status",
        "allow-mcp-client-config-status",
        commands::mcp_client::mcp_client_config_status
    ),
    (
        "mcp_client_config_apply",
        "allow-mcp-client-config-apply",
        commands::mcp_client::mcp_client_config_apply
    ),
    // Film/TV Provider 基础切片：TVBox / FongMi 配置的**只读预览**。
    // 只有「取回 → 解析 → 返回形态摘要」一条路径：没有保存、没有来源注册、没有缓存，
    // 响应里也没有配置地址、正文、端点或凭据。
    (
        "tvbox_config_preview",
        "allow-tvbox-config-preview",
        commands::tvbox_config_preview::tvbox_config_preview
    ),
    // Film/TV Provider 基础切片：TVBox / FongMi 配置的**保存/导入**。
    // 取回与解析成功后登记来源（默认停用）并把 last-known-good 原文写进 Rust/SQLite；
    // 响应只有形态摘要与稳定 sourceId，没有地址、正文、端点或凭据。
    (
        "tvbox_config_save",
        "allow-tvbox-config-save",
        commands::tvbox_config_save::tvbox_config_save
    ),
    // 只读云盘：内部 UUID / 租约句柄；不暴露 Provider ID、凭据或远端删除。
    ("cloud_storage_list", "allow-cloud-storage-list", commands::cloud_storage::cloud_storage_list),
    ("cloud_oauth_client_state", "allow-cloud-oauth-client-state", commands::cloud_oauth_client::cloud_oauth_client_state),
    ("cloud_oauth_client_import", "allow-cloud-oauth-client-import", commands::cloud_oauth_client::cloud_oauth_client_import),
    ("cloud_account_connect_begin", "allow-cloud-account-connect-begin", commands::cloud_storage::cloud_account_connect_begin),
    ("cloud_account_connect_poll", "allow-cloud-account-connect-poll", commands::cloud_storage::cloud_account_connect_poll),
    ("cloud_account_connect_complete", "allow-cloud-account-connect-complete", commands::cloud_storage::cloud_account_connect_complete),
    ("cloud_account_connect_cancel", "allow-cloud-account-connect-cancel", commands::cloud_storage::cloud_account_connect_cancel),
    ("cloud_account_disconnect", "allow-cloud-account-disconnect", commands::cloud_storage::cloud_account_disconnect),
    ("cloud_folder_binding_get", "allow-cloud-folder-binding-get", commands::cloud_storage::cloud_folder_binding_get),
    ("cloud_folder_remove", "allow-cloud-folder-remove", commands::cloud_storage::cloud_folder_remove),
    ("cloud_browse_root", "allow-cloud-browse-root", commands::cloud_storage::cloud_browse_root),
    ("cloud_browse_folder", "allow-cloud-browse-folder", commands::cloud_storage::cloud_browse_folder),
    ("cloud_browse_next_page", "allow-cloud-browse-next-page", commands::cloud_storage::cloud_browse_next_page),
    ("cloud_browse_abandon_page", "allow-cloud-browse-abandon-page", commands::cloud_storage::cloud_browse_abandon_page),
    ("cloud_browse_location", "allow-cloud-browse-location", commands::cloud_storage::cloud_browse_location),
    ("cloud_register_folder", "allow-cloud-register-folder", commands::cloud_storage::cloud_register_folder),
    ("cloud_import_pdf", "allow-cloud-import-pdf", commands::cloud_storage::cloud_import_pdf)
);

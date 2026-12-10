//! Native rule input remains native; only validated compiled rules reach Registry.
use crate::{ipc::to_error_dto, state::AppState};
use haven_application::{
    services::html_rule::{HtmlSourceKind, MAX_RULE_BYTES},
    wire::{
        ErrorDto, SourceRuleFormatDto, SourceRuleImportRequest, SourceRuleImportResult,
        SourceRuleKindDto,
    },
};
use haven_common::{AppError, ErrorKind};
use std::io::Read;
pub async fn run_source_rule_chapter_probe(
    service: &haven_application::services::source_import::SourceImportService,
    request: haven_application::wire::SourceRuleChapterProbeRequest,
) -> Result<haven_application::wire::SourceRuleChapterProbeResult, ErrorDto> {
    let id: haven_domain::ids::MediaItemId = request
        .media_item_id
        .parse()
        .map_err(|_| to_error_dto(&invalid("章节身份无效")))?;
    if id.to_string() != request.media_item_id {
        return Err(to_error_dto(&invalid("章节身份无效")));
    }
    let page_count = service
        .probe_html_rule_chapter(id)
        .await
        .map_err(|e| to_error_dto(&e))?;
    Ok(haven_application::wire::SourceRuleChapterProbeResult {
        schema_version: 1,
        media_item_id: id.to_string(),
        page_count,
    })
}
#[tauri::command]
pub async fn source_rule_chapter_probe(
    state: tauri::State<'_, AppState>,
    request: haven_application::wire::SourceRuleChapterProbeRequest,
) -> Result<haven_application::wire::SourceRuleChapterProbeResult, ErrorDto> {
    let service = state.source_import.clone();
    crate::ipc::run_blocking(move || async move {
        run_source_rule_chapter_probe(&service, request).await
    })
    .await
}
fn invalid(message: &'static str) -> AppError {
    AppError::new("HTML_RULE_INVALID", ErrorKind::Validation, message, false)
}
fn read_rule(path: &std::path::Path) -> Result<String, AppError> {
    let file = std::fs::File::open(path).map_err(|_| invalid("无法读取所选规则文件"))?;
    let metadata = file
        .metadata()
        .map_err(|_| invalid("无法读取所选规则文件"))?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_RULE_BYTES as u64 {
        return Err(invalid("请选择不超过 64 KiB 的规则 JSON 文件"));
    }
    let mut bytes = Vec::new();
    file.take((MAX_RULE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid("无法读取所选规则文件"))?;
    if bytes.len() > MAX_RULE_BYTES {
        return Err(invalid("规则文件超过 64 KiB"));
    }
    String::from_utf8(bytes).map_err(|_| invalid("规则文件必须使用 UTF-8 编码"))
}
#[tauri::command]
pub async fn source_rule_import(
    state: tauri::State<'_, AppState>,
    request: SourceRuleImportRequest,
) -> Result<SourceRuleImportResult, ErrorDto> {
    let kind = match request.kind {
        SourceRuleKindDto::Book => HtmlSourceKind::Book,
        SourceRuleKindDto::Comic => HtmlSourceKind::Comic,
    };
    if request.display_name.trim().is_empty() || request.display_name.chars().count() > 100 {
        return Err(to_error_dto(&invalid("请填写不超过 100 字符的来源名称")));
    }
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
                .html_rule_snapshot(id)
                .await
                .map_err(|e| to_error_dto(&e))?;
            if !snapshot.is_some_and(|s| s.compiled().kind == kind && s.revision() == revision) {
                return Err(to_error_dto(&invalid("规则来源已变化，请重新加载")));
            }
            Some((id.clone(), revision.clone()))
        }
        _ => return Err(to_error_dto(&invalid("替换规则需要来源身份和版本"))),
    };
    let text = tauri::async_runtime::spawn_blocking(|| {
        let path = rfd::FileDialog::new()
            .set_title("选择阅读或漫画规则 JSON")
            .add_filter("JSON 规则", &["json"])
            .pick_file()
            .ok_or_else(|| {
                AppError::new(
                    "OPERATION_CANCELLED",
                    ErrorKind::Validation,
                    "已取消选择规则文件",
                    false,
                )
            })?;
        read_rule(&path)
    })
    .await
    .map_err(|_| to_error_dto(&invalid("规则文件选择器未能完成")))?
    .map_err(|e| to_error_dto(&e))?;
    let text = text.trim_start_matches('\u{feff}');
    let compiled = match request.format {
        SourceRuleFormatDto::Legado => haven_infrastructure::html_rules::compile_legado(text, kind),
        SourceRuleFormatDto::Native => haven_infrastructure::html_rules::compile_native(text),
    }
    .map_err(|e| to_error_dto(&e))?;
    if compiled.kind != kind {
        return Err(to_error_dto(&invalid("规则文件媒介类型与所选入口不符")));
    }
    let source_id = state
        .source_registry
        .import_html_rule(
            &request.display_name,
            compiled,
            replacement
                .as_ref()
                .map(|(id, rev)| (id.as_str(), rev.as_str())),
        )
        .await
        .map_err(|e| to_error_dto(&e))?;
    Ok(SourceRuleImportResult {
        schema_version: 1,
        source_id,
        kind: request.kind,
        reader_mode: if kind == HtmlSourceKind::Book {
            "continuousArticle"
        } else {
            "comic"
        }
        .into(),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_reader_is_bounded_and_returns_no_path() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("rules.json");
        std::fs::write(&path, "{\"schemaVersion\":1}").unwrap();
        assert!(read_rule(&path).unwrap().starts_with('{'));
        assert!(read_rule(directory.path()).is_err());
        std::fs::write(&path, vec![b'x'; MAX_RULE_BYTES + 1]).unwrap();
        assert!(read_rule(&path).is_err());
        std::fs::write(&path, [0xff, 0xfe]).unwrap();
        assert!(read_rule(&path).is_err());
    }
    #[test]
    fn utf8_bom_export_compiles_through_the_native_read_path() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("rules.json");
        let body=include_str!("../../../后端/crates/haven-infrastructure/src/html_rules/fixtures/legado-book-export.json");
        std::fs::write(&path, format!("\u{feff}{body}")).unwrap();
        let text = read_rule(&path).unwrap();
        assert!(haven_infrastructure::html_rules::compile_legado(
            text.trim_start_matches('\u{feff}'),
            HtmlSourceKind::Book
        )
        .is_ok());
    }
}

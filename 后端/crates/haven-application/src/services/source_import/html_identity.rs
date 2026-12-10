//! Backend-owned, restart-safe identities for declarative rule sources.
use super::*;
pub const HTML_BOOK_SOURCE_KEY: &str = "html_book";
pub const HTML_COMIC_SOURCE_KEY: &str = "html_comic";

pub fn valid_html_locator(locator: &str) -> bool {
    if !locator.starts_with('/')
        || locator.starts_with("//")
        || locator.len() > crate::services::html_rule::MAX_LOCATOR_BYTES
        || locator.contains(['\\', '#'])
        || locator.chars().any(char::is_control)
    {
        return false;
    }
    let Ok(base) = haven_common::network::parse_http_url(
        "https://rule.example.invalid",
        haven_common::network::HttpUrlPolicy::UserProvidedSource,
    ) else {
        return false;
    };
    let base = base.into_url();
    base.join(locator).is_ok_and(|url| {
        url.origin() == base.origin()
            && format!(
                "{}{}",
                url.path(),
                url.query().map(|q| format!("?{q}")).unwrap_or_default()
            ) == locator
    })
}
pub fn html_rule_family(source_id: &str) -> Result<&'static str, AppError> {
    match SourceRegistryService::custom_kind_from_source_id(source_id) {
        Some(CustomSourceKind::RuleBook) => Ok(HTML_BOOK_SOURCE_KEY),
        Some(CustomSourceKind::RuleComic) => Ok(HTML_COMIC_SOURCE_KEY),
        _ => Err(invalid_remote_candidate_id()),
    }
}
pub fn html_rule_remote_id(
    source_id: &str,
    work: &str,
    chapter: Option<&str>,
) -> Result<String, AppError> {
    html_rule_family(source_id)?;
    if !valid_html_locator(work) || chapter.is_some_and(|c| !valid_html_locator(c)) {
        return Err(invalid_remote_candidate_id());
    }
    serde_json::to_string(&(source_id, work, chapter)).map_err(|_| invalid_remote_candidate_id())
}
pub fn split_html_rule_remote_id(
    value: &str,
) -> Result<(String, String, Option<String>), AppError> {
    if value.len() > 3 * crate::services::html_rule::MAX_LOCATOR_BYTES {
        return Err(invalid_remote_candidate_id());
    }
    let (source, work, chapter): (String, String, Option<String>) =
        serde_json::from_str(value).map_err(|_| invalid_remote_candidate_id())?;
    let canonical = html_rule_remote_id(&source, &work, chapter.as_deref())?;
    if canonical != value {
        return Err(invalid_remote_candidate_id());
    }
    Ok((source, work, chapter))
}

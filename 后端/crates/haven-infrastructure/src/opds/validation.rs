//! Parser/authority reuse for sealed diagnostics; no enabled-policy changes to normal OPDS I/O.
use super::*;
pub(crate) fn validate_builtin_target(raw: &str) -> Result<(), AppError> {
    validate_opds_url(
        raw,
        &OpdsRequestContext::builtin_gutenberg(OPDS_SOURCE_GUTENBERG),
    )
    .map(|_| ())
}
pub(crate) fn entries(xml: &str, base: &str) -> Result<Vec<OpdsEntry>, AppError> {
    parse_document(xml, base, false)
}
pub(crate) fn entry_document(xml: &str, base: &str) -> Result<Vec<OpdsEntry>, AppError> {
    parse_document(xml, base, true)
}
fn parse_document(xml: &str, base: &str, entry_allowed: bool) -> Result<Vec<OpdsEntry>, AppError> {
    use quick_xml::{Reader, events::Event};
    let mut reader = Reader::from_str(xml);
    let mut depth = 0usize;
    let mut root = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(start)) => {
                if depth == 0 {
                    if root
                        || !(start.local_name().as_ref() == "feed"
                            || (entry_allowed && start.local_name().as_ref() == "entry"))
                    {
                        return Err(haven_application::services::source_validation::validation_protocol_invalid());
                    }
                    root = true;
                }
                depth += 1;
            }
            Ok(Event::Empty(start)) if depth == 0 => {
                if root
                    || !(start.local_name().as_ref() == "feed"
                        || (entry_allowed && start.local_name().as_ref() == "entry"))
                {
                    return Err(
                        haven_application::services::source_validation::validation_protocol_invalid(
                        ),
                    );
                }
                root = true;
            }
            Ok(Event::End(_)) => {
                depth = depth.checked_sub(1).ok_or_else(
                    haven_application::services::source_validation::validation_protocol_invalid,
                )?;
            }
            Ok(Event::Eof) if root && depth == 0 => break,
            Ok(Event::Eof) | Ok(Event::DocType(_)) | Err(_) => {
                return Err(
                    haven_application::services::source_validation::validation_protocol_invalid(),
                );
            }
            Ok(Event::Text(text))
                if depth == 0 && !text.as_ref().as_bytes().iter().all(u8::is_ascii_whitespace) =>
            {
                return Err(
                    haven_application::services::source_validation::validation_protocol_invalid(),
                );
            }
            _ => {}
        }
    }
    Ok(parse_atom(xml, base).0)
}

pub(crate) async fn candidate(
    client: &OpdsClient,
    permit: &haven_application::services::source_validation::SourceValidationPermit,
    external: &str,
) -> Result<Option<(String, String)>, AppError> {
    if !external.starts_with(OPDS_CACHED_ENTRY_PREFIX) {
        return Ok(None);
    }
    permit.check_current().await?;
    let context = client
        .request_context(Some(permit.snapshot().source_id()))
        .await?;
    let cached = client
        .cached_entries
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(external)
        .cloned()
        .ok_or_else(|| invalid_feed("搜索候选已过期，请重新搜索"))?;
    if !context.is_registered_custom_opds()
        || cached.context != context
        || client.candidate_cache_now().duration_since(cached.created)
            >= std::time::Duration::from_secs(600)
    {
        return Err(opds_request_context_changed());
    }
    permit.check_current().await?;
    Ok(Some((cached.feed, cached.entry.entry_id)))
}

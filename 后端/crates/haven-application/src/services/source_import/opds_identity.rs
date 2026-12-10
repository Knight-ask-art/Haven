//! The persisted provider family is fixed; the registered library identity and
//! entry stay inside the backend-owned resource object, never a frontend URL.
use super::{AppError, CustomSourceKind, SourceRegistryService, invalid_remote_candidate_id};
use haven_common::network::{HttpUrlPolicy, parse_http_url};

pub const CUSTOM_OPDS_SOURCE_KEY: &str = "opds";
pub const OPDS_CACHED_ENTRY_PREFIX: &str = "opds-entry-";

pub fn opds_feed_remote_id(source_id: &str, feed: &str, entry: &str) -> Result<String, AppError> {
    opds_remote_id(source_id, feed)?;
    if entry.is_empty() || entry.chars().any(char::is_control) {
        return Err(invalid_remote_candidate_id());
    }
    let identity = serde_json::to_string(&("feed", source_id, feed, entry))
        .map_err(|_| invalid_remote_candidate_id())?;
    if identity.len() > 512 {
        return Err(invalid_remote_candidate_id());
    }
    Ok(identity)
}

pub fn split_opds_feed_remote_id(identity: &str) -> Result<(String, String, String), AppError> {
    if identity.len() > 512 {
        return Err(invalid_remote_candidate_id());
    }
    let (tag, source, feed, entry): (String, String, String, String) =
        serde_json::from_str(identity).map_err(|_| invalid_remote_candidate_id())?;
    if tag != "feed" || opds_feed_remote_id(&source, &feed, &entry)? != identity {
        return Err(invalid_remote_candidate_id());
    }
    Ok((source, feed, entry))
}

pub fn opds_remote_id(source_id: &str, entry: &str) -> Result<String, AppError> {
    if SourceRegistryService::custom_kind_from_source_id(source_id) != Some(CustomSourceKind::Opds)
        || source_id.len() > 100
    {
        return Err(invalid_remote_candidate_id());
    }
    parse_http_url(entry, HttpUrlPolicy::UserProvidedSource)
        .map_err(|_| invalid_remote_candidate_id())?;
    let identity =
        serde_json::to_string(&(source_id, entry)).map_err(|_| invalid_remote_candidate_id())?;
    if identity.len() > 512 || entry.chars().any(char::is_control) {
        return Err(invalid_remote_candidate_id());
    }
    Ok(identity)
}

pub fn split_opds_remote_id(identity: &str) -> Result<(String, String), AppError> {
    if identity.len() > 512 {
        return Err(invalid_remote_candidate_id());
    }
    if let Ok((source, _, entry)) = split_opds_feed_remote_id(identity) {
        return Ok((source, entry));
    }
    let (source_id, entry): (String, String) =
        serde_json::from_str(identity).map_err(|_| invalid_remote_candidate_id())?;
    if opds_remote_id(&source_id, &entry)? != identity {
        return Err(invalid_remote_candidate_id());
    }
    Ok((source_id, entry))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn identity_is_canonical_and_kind_scoped() {
        let id = "custom_0123456789ab";
        let remote = opds_remote_id(id, "http://127.0.0.1:8096/books/1.opds").unwrap();
        assert_eq!(split_opds_remote_id(&remote).unwrap().0, id);
        assert!(
            opds_remote_id("custom_feed_0123456789ab", "https://library.invalid/entry").is_err()
        );
        assert!(opds_remote_id(id, "file:///book.epub").is_err());
        assert!(opds_remote_id(id, "https://user:password@library.invalid/entry").is_err());
        assert!(split_opds_remote_id(&format!(" {remote}")).is_err());
        let feed = opds_feed_remote_id(id, "http://127.0.0.1:8096/results?q=book", "urn:uuid:book")
            .unwrap();
        assert_eq!(
            split_opds_remote_id(&feed).unwrap(),
            (id.to_owned(), "urn:uuid:book".to_owned())
        );
        assert_eq!(
            split_opds_feed_remote_id(&feed).unwrap().1,
            "http://127.0.0.1:8096/results?q=book"
        );
        assert!(split_opds_feed_remote_id(&feed.replace("\"feed\"", "\"unknown\"")).is_err());
        assert!(opds_feed_remote_id(id, "http://127.0.0.1/results", &"x".repeat(512)).is_err());
    }
}

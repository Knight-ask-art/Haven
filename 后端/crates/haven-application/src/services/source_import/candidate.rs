//! The sole opaque candidate decoder shared by import and non-mutating assessment.
use super::*;

pub(super) enum CandidateRoute {
    Video {
        source_id: String,
        external_id: String,
    },
    Opds {
        source_id: String,
        external_id: String,
    },
    Content {
        source_id: String,
        external_id: String,
    },
    M3u {
        source_id: String,
        external_id: String,
    },
}

impl CandidateRoute {
    pub(super) fn decode(handle: &str) -> Result<Self, AppError> {
        let handle = handle.trim();
        if let Some(rest) = handle.strip_prefix(CMS10_SOURCE_CANDIDATE_PREFIX) {
            let (source_id, external_id) = rest
                .split_once('-')
                .ok_or_else(invalid_remote_candidate_id)?;
            return Ok(Self::Video {
                source_id: source_id.into(),
                external_id: external_id.into(),
            });
        }
        if let Some(rest) = handle.strip_prefix(OPDS_CANDIDATE_PREFIX) {
            let (source_id, encoded) = rest
                .split_once('\u{1}')
                .ok_or_else(invalid_remote_candidate_id)?;
            let source_id = source_id.trim();
            if source_id.is_empty() || source_id.len() > 64 || has_control_character(source_id) {
                return Err(invalid_remote_candidate_id());
            }
            return Ok(Self::Opds {
                source_id: source_id.into(),
                external_id: decode_candidate_component(encoded)?,
            });
        }
        if let Some(rest) = handle.strip_prefix(CONTENT_CANDIDATE_PREFIX) {
            let (source_id, encoded) = rest
                .split_once('-')
                .ok_or_else(invalid_remote_candidate_id)?;
            if source_id == M3U_SOURCE_ID
                || source_id.starts_with(crate::services::source_registry::CUSTOM_M3U_SOURCE_PREFIX)
            {
                return Ok(Self::M3u {
                    source_id: source_id.into(),
                    external_id: decode_candidate_component_with_separator(encoded)?,
                });
            }
            return Ok(Self::Content {
                source_id: source_id.into(),
                external_id: decode_candidate_component(encoded)?,
            });
        }
        if let Some(external_id) = handle.strip_prefix(CMS10_CANDIDATE_PREFIX) {
            return Ok(Self::Video {
                source_id: SOURCE_PROVIDER.into(),
                external_id: external_id.into(),
            });
        }
        Err(AppError::new(
            "SOURCE_IMPORT_UNSUPPORTED",
            ErrorKind::Unsupported,
            "该搜索候选暂不支持导入媒体库",
            false,
        ))
    }

    pub(super) fn source_id(&self) -> &str {
        match self {
            Self::Video { source_id, .. }
            | Self::Opds { source_id, .. }
            | Self::Content { source_id, .. } => source_id,
            Self::M3u { source_id, .. } => source_id,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn canonical_routes_keep_import_and_assessment_identity_identical() {
        let cases = [
            ("cms10-candidate-42", "cms10"),
            ("cms10-source-candidate-cms10_ikun-42", "cms10_ikun"),
            ("content-candidate-guwendao-book_1.aspx", "guwendao"),
        ];
        for (handle, source) in cases {
            assert_eq!(CandidateRoute::decode(handle).unwrap().source_id(), source);
        }
        assert!(CandidateRoute::decode("arbitrary-url-or-local-id").is_err());
        assert!(CandidateRoute::decode("content-candidate-guwendao-%ZZ").is_err());
    }
}

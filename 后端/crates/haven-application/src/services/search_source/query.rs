//! One bounded fallback for an explicit trailing year. The original query is
//! always attempted first, so numeric titles keep their normal source behavior.

use super::SearchSourceParticipant;
use crate::wire::{ContentCategory, QueryCategory, WorkCardDto};
use haven_common::AppError;

pub(super) async fn search_with_year_fallback(
    participant: &dyn SearchSourceParticipant,
    source_id: &str,
    query: &str,
    limit: u32,
    is_cancelled: &(dyn Fn() -> bool + Send + Sync),
) -> Result<Vec<WorkCardDto>, AppError> {
    let works = participant
        .search_for(source_id, query, limit, is_cancelled)
        .await?;
    if works.is_empty()
        && !is_cancelled()
        && let Some(title) = without_trailing_year(query)
    {
        return participant
            .search_for(source_id, title, limit, is_cancelled)
            .await;
    }
    Ok(works)
}

pub(super) fn retain_category(works: &mut Vec<WorkCardDto>, category: Option<QueryCategory>) {
    let expected = match category {
        None | Some(QueryCategory::All) => return,
        Some(QueryCategory::Video) => ContentCategory::Video,
        Some(QueryCategory::Book) => ContentCategory::Book,
        Some(QueryCategory::Comic) => ContentCategory::Comic,
        Some(QueryCategory::Periodical) => ContentCategory::Periodical,
    };
    works.retain(|work| work.categories.contains(&expected));
}

pub(super) fn without_trailing_year(query: &str) -> Option<&str> {
    let query = query.trim();
    let (title, year) = if let Some(inner) = query.strip_suffix(')') {
        inner.rsplit_once('(')?
    } else if let Some(inner) = query.strip_suffix('）') {
        inner.rsplit_once('（')?
    } else {
        query.rsplit_once(char::is_whitespace)?
    };
    let title = title.trim();
    let year = year.trim();
    if title.is_empty() || year.len() != 4 || !year.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    (1900..=2100)
        .contains(&year.parse::<u16>().ok()?)
        .then_some(title)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    struct RecordingSource {
        calls: Mutex<Vec<String>>,
        original_hit: bool,
        fail: bool,
    }
    #[async_trait::async_trait]
    impl SearchSourceParticipant for RecordingSource {
        fn source_id(&self) -> &str {
            "source"
        }
        async fn search(
            &self,
            query: &str,
            _: u32,
            _: &(dyn Fn() -> bool + Send + Sync),
        ) -> Result<Vec<WorkCardDto>, AppError> {
            self.calls.lock().unwrap().push(query.into());
            if self.fail {
                return Err(AppError::new(
                    "SOURCE_UNAVAILABLE",
                    haven_common::ErrorKind::Network,
                    "来源不可用",
                    true,
                ));
            }
            Ok(if self.original_hit || query == "三体" {
                vec![super::super::tests::card("opaque", "三体")]
            } else {
                vec![]
            })
        }
    }

    #[tokio::test]
    async fn year_fallback_is_only_for_empty_results_and_keeps_error_and_cancellation_semantics() {
        for (hit, fail, cancelled, expected_calls) in [
            (false, false, false, 2),
            (true, false, false, 1),
            (false, true, false, 1),
            (false, false, true, 1),
        ] {
            let source = RecordingSource {
                calls: Mutex::new(vec![]),
                original_hit: hit,
                fail,
            };
            let result =
                search_with_year_fallback(&source, "source", "三体 2023", 20, &|| cancelled).await;
            assert_eq!(result.is_err(), fail);
            let calls = source.calls.lock().unwrap();
            assert_eq!(calls.len(), expected_calls);
            assert_eq!(calls[0], "三体 2023");
            if expected_calls == 2 {
                assert_eq!(calls[1], "三体");
            }
        }
    }

    #[test]
    fn category_filter_keeps_display_and_import_cache_indices_together() {
        let comic = super::super::tests::card("comic", "三体漫画");
        let mut video = super::super::tests::card("video", "三体");
        video.categories = vec![ContentCategory::Video];
        let original = vec![comic, video];
        let mut works = original.clone();
        retain_category(&mut works, Some(QueryCategory::Video));
        let cache = Arc::new(Mutex::new(vec![]));
        super::super::cache_displayed_candidates(&cache, &works);
        assert_eq!(works.len(), 1);
        assert_eq!(*cache.lock().unwrap(), vec!["video"]);
        let mut all = original.clone();
        retain_category(&mut all, Some(QueryCategory::All));
        assert_eq!(all, original);
        retain_category(&mut all, Some(QueryCategory::Book));
        assert!(all.is_empty());
    }

    #[test]
    fn only_removes_an_explicit_year_suffix_without_losing_numeric_titles() {
        assert_eq!(without_trailing_year("三体 2023"), Some("三体"));
        assert_eq!(without_trailing_year("三体（2023）"), Some("三体"));
        assert_eq!(
            without_trailing_year("The Three Body Problem (2024)"),
            Some("The Three Body Problem")
        );
        for query in ["1984", "三体2023", "三体 12", "三体 9999", "2023 三体"] {
            assert_eq!(without_trailing_year(query), None, "{query}");
        }
    }
}

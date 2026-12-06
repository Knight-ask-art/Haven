use haven_application::{
    services::{
        source_assessment::{
            CandidateAssessor, ContentSampleEvidence, SourceAssessmentService,
            SourceContentAssessment, SourceObservationStage,
        },
        source_registry::{SourceRegistryService, SourceSearchObservation},
    },
    wire::SourceCandidateStageDto,
};
use haven_common::{AppError, UtcMillis};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

struct Assessor {
    calls: AtomicUsize,
    empty: bool,
}
#[async_trait::async_trait]
impl CandidateAssessor for Assessor {
    fn source_id(&self, _: &str) -> Result<String, AppError> {
        Ok("guwendao".into())
    }
    async fn inspect(&self, _: &str) -> Result<SourceContentAssessment, AppError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        tokio::task::yield_now().await;
        Ok(SourceContentAssessment {
            item_count: Some(if self.empty { 0 } else { 20 }),
            detail_latency_ms: 5,
            sample_latency_ms: Some(7),
            sample: ContentSampleEvidence::Fetched,
        })
    }
}
async fn registry() -> SourceRegistryService {
    let db = Arc::new(haven_infrastructure::Db::open_in_memory().unwrap());
    let repos = Arc::new(haven_infrastructure::db::repos::SqliteRepositories::new(
        db.clone(),
    ));
    let registry = SourceRegistryService::new(repos).with_settings_uow(Arc::new(
        haven_infrastructure::db::repos::settings::SqliteSettingsUoW::new(db),
    ));
    registry.list().await.unwrap();
    registry
}

#[tokio::test]
async fn same_receipt_coalesces_and_content_observations_stay_separate() {
    let registry = registry().await;
    let assessor = Arc::new(Assessor {
        calls: AtomicUsize::new(0),
        empty: false,
    });
    let service = SourceAssessmentService::new(assessor.clone(), registry.clone());
    let (one, two) = tokio::join!(
        service.assess("operation", 2, "handle"),
        service.assess("operation", 2, "handle")
    );
    assert_eq!(one.unwrap().stage, SourceCandidateStageDto::SampleFetched);
    assert_eq!(two.unwrap().item_count, Some(20));
    assert_eq!(assessor.calls.load(Ordering::SeqCst), 1);
    let quality = registry.content_quality("guwendao").await.unwrap();
    assert_eq!(quality.detail.unwrap().latency_ms, 5);
    assert_eq!(quality.sample.unwrap().latency_ms, 7);
    let source = registry
        .list()
        .await
        .unwrap()
        .sources
        .into_iter()
        .find(|source| source.source_id == "guwendao")
        .unwrap();
    assert!(
        source.last_checked.is_none(),
        "content evidence must not pretend search ran"
    );
    registry
        .set(haven_application::wire::SourceRegistrySetRequest {
            source_id: "guwendao".into(),
            enabled: false,
        })
        .await
        .unwrap();
    assert_eq!(
        service
            .assess("operation", 2, "handle")
            .await
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_DISABLED"
    );
}

#[tokio::test]
async fn zero_catalog_cannot_be_upgraded_to_sample_success() {
    let assessor = Arc::new(Assessor {
        calls: AtomicUsize::new(0),
        empty: true,
    });
    let service = SourceAssessmentService::new(assessor.clone(), registry().await);
    assert_eq!(
        service
            .assess("operation", 0, "handle")
            .await
            .unwrap()
            .stage,
        SourceCandidateStageDto::Unavailable
    );
    assert_eq!(
        service
            .assess("operation", 0, "handle")
            .await
            .unwrap()
            .stage,
        SourceCandidateStageDto::Unavailable
    );
    assert_eq!(
        assessor.calls.load(Ordering::SeqCst),
        2,
        "explicit retry must refetch unavailable evidence"
    );
}

#[tokio::test]
async fn stale_and_expired_stage_observations_are_not_current_quality() {
    let registry = registry().await;
    registry
        .record_content_observation(
            SourceObservationStage::Sample,
            SourceSearchObservation {
                source_id: "guwendao".into(),
                source_revision: Some("old-config".into()),
                started_at: UtcMillis::now(),
                succeeded: true,
                latency_ms: 1,
            },
        )
        .await
        .unwrap();
    assert!(
        registry
            .content_quality("guwendao")
            .await
            .unwrap()
            .sample
            .is_none()
    );
    registry
        .record_content_observation(
            SourceObservationStage::Detail,
            SourceSearchObservation {
                source_id: "guwendao".into(),
                source_revision: None,
                started_at: UtcMillis(UtcMillis::now().0 - 25 * 60 * 60 * 1000),
                succeeded: true,
                latency_ms: 1,
            },
        )
        .await
        .unwrap();
    assert!(
        registry
            .content_quality("guwendao")
            .await
            .unwrap()
            .detail
            .is_none()
    );
}

#[tokio::test]
async fn terminal_search_receipt_rejects_endpoint_change_and_a_b_a_replay() {
    use haven_application::{
        services::search_source::{SearchEventSink, SearchSourceService},
        wire::{SearchSourceEvent, SearchSourceEventKind, SearchSourceStartRequest},
    };
    struct Sink(tokio::sync::mpsc::UnboundedSender<SearchSourceEvent>);
    impl SearchEventSink for Sink {
        fn emit_search_event(&self, event: SearchSourceEvent) {
            let _ = self.0.send(event);
        }
    }
    let registry = registry().await;
    registry
        .set_endpoint("cms10", "https://example.com/api/a")
        .await
        .unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let search = SearchSourceService::new(registry.clone(), vec![], Arc::new(Sink(tx)));
    let started = search
        .start(SearchSourceStartRequest {
            query: "作品".into(),
            category: None,
            limit_per_source: None,
        })
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        while let Some(event) = rx.recv().await {
            if event.kind == SearchSourceEventKind::Completed {
                break;
            }
        }
    })
    .await
    .unwrap();
    search
        .validate_candidate_revision(&started.operation_id, "cms10")
        .await
        .unwrap();
    registry
        .set_endpoint("cms10", "https://example.com/api/b")
        .await
        .unwrap();
    assert_eq!(
        search
            .validate_candidate_revision(&started.operation_id, "cms10")
            .await
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_CONFIG_STALE"
    );
    registry
        .set_endpoint("cms10", "https://example.com/api/a")
        .await
        .unwrap();
    assert_eq!(
        search
            .validate_candidate_revision(&started.operation_id, "cms10")
            .await
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_CONFIG_STALE"
    );
}

use super::*;
use haven_domain::contracts::SettingsRepository;
use tokio::sync::Notify;

struct Port {
    block: Arc<AtomicBool>,
    entered: Arc<Notify>,
    calls: Arc<AtomicUsize>,
    wait_stage: Stage,
}
struct Session {
    block: Arc<AtomicBool>,
    entered: Arc<Notify>,
    wait_stage: Stage,
}
impl SourceValidationPort for Port {
    fn session(
        &self,
        _: &ValidationSnapshot,
        _: &str,
        _: Option<CandidateValidationTarget>,
    ) -> Result<Box<dyn SourceValidationSession>, AppError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(Session {
            block: self.block.clone(),
            entered: self.entered.clone(),
            wait_stage: self.wait_stage,
        }))
    }
}
#[async_trait]
impl SourceValidationSession for Session {
    async fn stage(
        &mut self,
        _: &SourceValidationPermit,
        stage: Stage,
    ) -> Result<StageEvidence, AppError> {
        if stage == self.wait_stage && self.block.load(Ordering::Acquire) {
            self.entered.notify_one();
            std::future::pending::<()>().await;
        }
        Ok(StageEvidence::passed(Some(1)))
    }
}
fn setup(
    wait_stage: Stage,
) -> (
    SourceValidationService,
    Arc<Port>,
    Arc<haven_infrastructure::db::repos::SqliteRepositories>,
) {
    let db = Arc::new(haven_infrastructure::Db::open_in_memory().unwrap());
    let repos = Arc::new(haven_infrastructure::db::repos::SqliteRepositories::new(db));
    let port = Arc::new(Port {
        block: Arc::new(AtomicBool::new(true)),
        entered: Arc::new(Notify::new()),
        calls: Arc::new(AtomicUsize::new(0)),
        wait_stage,
    });
    (
        SourceValidationService::new(SourceRegistryService::new(repos.clone()), port.clone()),
        port,
        repos,
    )
}
fn request(source: &str) -> SourceValidationRequest {
    SourceValidationRequest {
        request_id: uuid::Uuid::new_v4().to_string(),
        source_id: source.into(),
        query: None,
    }
}

#[tokio::test]
async fn timeout_preserves_completed_evidence_and_emits_all_remaining_stage_facts() {
    let (mut service, _, repos) = setup(Stage::Catalog);
    service.timeout = Duration::from_millis(200);
    let report = tokio::time::timeout(Duration::from_secs(2), service.validate(&request("tvmaze")))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(report.stages.len(), 6);
    assert_eq!(report.stages[0].outcome, Outcome::Passed);
    assert_eq!(report.stages[1].outcome, Outcome::Passed);
    assert_eq!(report.stages[2].outcome, Outcome::Incomplete);
    assert_eq!(report.stages[2].reason, Some(Reason::TimedOut));
    assert_eq!(report.stages[3].outcome, Outcome::Skipped);
    assert_eq!(report.stages[4].outcome, Outcome::Skipped);
    assert_eq!(report.stages[5].outcome, Outcome::Disabled);
    assert!(
        SettingsRepository::get(&*repos, "sources")
            .await
            .unwrap()
            .is_none(),
        "diagnostics must not initialize source settings"
    );
    assert!(service.active.lock().unwrap().is_empty());
}

#[tokio::test]
async fn cancel_wakes_a_pending_stage_and_releases_its_slot_without_a_late_report() {
    let (service, port, _) = setup(Stage::Protocol);
    let request = request("tvmaze");
    let task = {
        let service = service.clone();
        let request = request.clone();
        tokio::spawn(async move { service.validate(&request).await })
    };
    tokio::time::timeout(Duration::from_secs(1), port.entered.notified())
        .await
        .unwrap();
    assert!(service.cancel(&request.request_id));
    let error = tokio::time::timeout(Duration::from_secs(1), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code().as_str(), "SOURCE_VALIDATION_CANCELLED");
    assert!(!service.cancel(&request.request_id));
    assert!(service.active.lock().unwrap().is_empty());
    port.block.store(false, Ordering::Release);
    assert_eq!(
        service.validate(&request).await.unwrap().stages.len(),
        6,
        "request identifiers may be reused only after the old operation has fully finished"
    );
}

#[tokio::test]
async fn same_source_and_global_concurrency_are_bounded_without_touching_configuration() {
    let (service, port, repos) = setup(Stage::Protocol);
    let one = request("tvmaze");
    let first = {
        let service = service.clone();
        let request = one.clone();
        tokio::spawn(async move { service.validate(&request).await })
    };
    tokio::time::timeout(Duration::from_secs(1), port.entered.notified())
        .await
        .unwrap();
    assert_eq!(
        service
            .validate(&request("tvmaze"))
            .await
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_VALIDATION_BUSY"
    );
    let two = request("bangumi");
    let second = {
        let service = service.clone();
        let request = two.clone();
        tokio::spawn(async move { service.validate(&request).await })
    };
    tokio::time::timeout(Duration::from_secs(1), port.entered.notified())
        .await
        .unwrap();
    assert_eq!(
        service
            .validate(&request("anilist"))
            .await
            .unwrap_err()
            .code()
            .as_str(),
        "SOURCE_VALIDATION_BUSY"
    );
    service.cancel(&one.request_id);
    service.cancel(&two.request_id);
    assert!(first.await.unwrap().is_err());
    assert!(second.await.unwrap().is_err());
    assert!(
        SettingsRepository::get(&*repos, "sources")
            .await
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn candidate_receipt_mismatch_or_disabled_state_never_opens_a_provider_session() {
    let (service, port, _) = setup(Stage::Protocol);
    let error = service
        .assess_candidate(
            &request("guwendao"),
            Some("obsolete".into()),
            CandidateValidationTarget::new("guwendao".into(), "fixture".into()),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code().as_str(), "SOURCE_CONFIG_STALE");
    let error = service
        .assess_candidate(
            &request("tvmaze"),
            None,
            CandidateValidationTarget::new("tvmaze".into(), "fixture".into()),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code().as_str(), "SOURCE_DISABLED");
    assert_eq!(port.calls.load(Ordering::SeqCst), 0);
}

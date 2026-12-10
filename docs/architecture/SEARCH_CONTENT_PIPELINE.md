---
doc_id: architecture.search-content-pipeline
type: canonical
status: active
owner: architecture
visibility: public
source_of_truth: runtime-contracts
last_reviewed: 2026-12-06
review_after: 2027-03-06
---

# Search and stored-source consumption

Search results retain the server-owned operation/index receipt. Presentation grouping, filtering and ranking never renumber it. Candidate import and read-only content assessment share one opaque candidate decoder; the frontend does not infer provider capability from an ID prefix.

## Work and version identity

Video groups require comparable title, year and media kind. Other media require explicit author/title/year/kind evidence or a compatible shared external identity; missing or conflicting evidence keeps results separate. Metadata-only results cannot become playable alternatives. Chinese incidental keyword matches remain available under “其他匹配” instead of appearing as target works.

Video and Comic may import compatible candidates into the same Work through their existing backend validation. Book and Article grouping is a search comparison: their selected versions are independently imported, with separate saved progress. The application does not yet expose a validated cross-provider Book/Article merge transaction. It must not silently reuse the video/comic target-Work contract for these imports.

## Content assessment

`source_candidate_assess` accepts only `{ operationId, index }`. Search receipts retain source configuration generations; assessment validates them before and after the operation. The service checks enabled/configuration state, coalesces identical requests, limits concurrency to three, caches recent successful evidence for 45 seconds with a 128-entry bound, and limits a probe to 30 seconds (detail, catalog and first-image acquisition may require several sequential requests). Unavailable results are evicted so explicit retry performs another request.

Evidence stages are detail_ready, catalog_ready, sample_fetched, unavailable and unsupported. Video sampling reads a bounded segment prefix through the existing pinned HTTP transport; comic sampling reads the first real available image; Guwendao samples its TOC and first chapter. Unsupported formats remain unchecked. A sample is not proof of complete coverage, codec playback, visual identity or advertisement-free content. A whole-operation timeout does not invent a failed detail-stage observation.

The UI automatically probes up to six matching candidates, at most three at once, after search reaches its terminal state. Another candidate can be checked explicitly. Late results from a previous operation cannot update the current page.

## Local scheduling facts

The existing settings transaction/revision owner stores separate detail and sample health rows. They contain bounded success windows, start times and latency, never URLs, credentials or queries. Configuration edits invalidate old observations, including A→B→A; observations expire after 24 hours. Scheduling prefers recent sample, then detail facts, otherwise ordinary search health. This is machine-local evidence and never permanently disables an unknown provider.

## Stored-source switching

`SessionOpenRequest.resourceId` is optional. Omission preserves default resource selection. Explicit choices must be canonical, belong to the requested MediaItem, and pass existing availability/type/transport rules; invalid choices cannot fall back to a different resource. The response reports the actual opaque `resourceId`. Session-to-stream fallback preserves it.

The reader/player pickers consume stored resources and actual Edition actions. Switching waits for strict progress persistence. Other versions open their own saved progress, routed by their real action. Comic migration only uses actual openable catalog candidates in the same Edition, never overwrites existing target progress, and requires an explicit action for best-effort migration. Same-item mirrors use actual resource selection rather than treating migration as resource selection. Existing comic page-identity remapping does not guarantee equivalence between differently arranged mirrors.

## Book HTML

The bounded fixed-source book rule implements catalog/search, TOC, ownership validation, safe HTML body extraction and explicit pagination policy. Guwendao declares no pagination; the engine supports bounded same-chapter next pages. This is not full Legado JavaScript compatibility. HTML books retain Article media and the Article reader/snapshot engine; their registered book-source provenance changes product classification consistently in SQLite filtering, cards, details and home projections.

Real-source acceptance and Windows/WebView2 acceptance are separate evidence. Modern Chinese novels without a verified content provider remain absent rather than being advertised as readable resources.

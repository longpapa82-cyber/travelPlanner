# trips/ — Deferred findings (design-first)

From `trips-review.md` (34 findings: 0 CRITICAL, 23 HIGH, 11 MEDIUM).
Fixed in commit `e3eaebb8` (6 low-risk): job-status IDOR, expired-share readable,
addActivity cost/currency loss, departure-reminder off-by-one, trip date-range inversion.
Everything below is deferred because it changes generation/concurrency/deployment behavior
and needs a design pass + targeted tests first.

## AI-generation integrity cluster (HIGH) — one shared gate
These share a root cause: **no post-generation invariant on the full-trip path** before persistence.
- Full-trip AI path saves empty itineraries as successful paid generation (`ai.service.ts:568`).
- Token-truncated responses returned & counted as success; parse is outside withRetry (`ai.service.ts:1060`).
- AI output persisted without runtime schema validation — bad times/coords/costs (`ai.service.ts:464`).
- Async job reports `completed` even when `aiStatus='failed'` (`trips.controller.ts:173`).
> Fix together: a `validateGeneratedItinerary()` that classifies complete/partial/failed,
> rejects total emptiness, treats `finish_reason==='length'` as failure, and propagates a
> typed failure so the caller marks failure + compensates quota. The *parallel* path already
> rejects `completedDays===0` — extend the same invariant to the full-trip path.

## Concurrency / transaction cluster (HIGH)
- Concurrent itinerary JSONB edits overwrite each other — no version/lock (`trips.service.ts:1281`).
- Cancellation lost before worker attach & during final save; updateJob allows arbitrary
  terminal transitions (`trips.controller.ts:149`, `jobs.service.ts`).
- Quota refund flag committed before refund succeeds — idempotency marker records attempt as
  done (`trips.service.ts:154`).
- QueryRunner not released if startTransaction fails (connect/start outside try/finally)
  (`trips.service.ts:245`, `:699`).
> Fix: optimistic locking (@VersionColumn) or conditional JSONB mutation for itinerary edits;
> explicit job state machine with conditional transitions; atomic refund (decrement + flag in
> one tx); wrap connect()+startTransaction() in the try/finally.

## Durable jobs (HIGH) — deployment-level
- Process-local Map for job state/ownership/cancellation; Phase A commits trip+quota before
  long work. Restart or multi-process loses state / cannot cancel (`jobs.service.ts:48`).
> Fix: move job lifecycle to shared durable storage (Redis/BullMQ — the code comment already
> anticipates this) + reconcile stale `generating` trips and quota reservations after failure.

## Cross-user disclosure (HIGH) — partially product decision
- Destination recommendations expose private itinerary titles across users and feed them into
  other users' AI prompts; no min-aggregation size (`analytics.service.ts:358`).
> Fix: build only from explicitly public/consented content with a min group size; never use
> verbatim private titles as shared AI context; treat user text as untrusted prompt input.

## Timezone / correctness (HIGH)
- Status/editability depends on server timezone (`*`).
- Timezone cache reuses a DST offset for the wrong travel date (`timezone.service.ts`).
- Weather beyond provider horizon presented as real (`weather.service.ts`).
- iCal export mixes local start with UTC-converted end times (`:957`).
- Read-triggered status changes bypass lifecycle notifications (`:916`).
- Arbitrary recommendation keys → repeated full scans + unbounded cache growth (`:980`).

## Other HIGH
- Trip duplication can leave a partially copied trip after an error (`:592`) — wrap in tx.
- Update DTOs accept malformed JSONB state (`:624`).
- Departure reminder: still needs a durable per-trip/date dedup key + explicit reminder TZ
  (range off-by-one already fixed in e3eaebb8).

## MEDIUM (deferred)
Whole-itinerary replacement bypasses past-activity edit restriction; diagnostics log private
locations/coords; budget value exceeds DB column range; activity index/time ambiguity; template
persistence failures reported as success; seeding treats relaxed/vector matches as exact;
template/embedding cache-key collisions; analytics outage indistinguishable from empty; user
stats undercount days/misstate spending; warmup serial per-combination queries; oversized
orchestration + duplicated policies (trips.service.ts 1835 lines, ai.service.ts 1284).

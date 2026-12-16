# common/ — Deferred findings (design-first)

From `common-review.md` (24 findings: 0 CRITICAL, 12 HIGH, 11 MEDIUM, 1 LOW).
Fixed in commit `b8aa601e`: maskPii ReDoS cap + redact-before-truncate (maskBounded) in both
error-log writers. The two best-designed pieces (admin-check 3-tier policy, and the general
maskPii *intent*) are sound — see Clean areas.

## maskPii REGEX rewrite (HIGH) — security-critical, deferred
The ReDoS and ordering issues are mitigated by `maskBounded` (commit b8aa601e), but the regex
still has coverage gaps Codex demonstrated:
- JSON/quoted secrets `{"password":"x"}` not matched (expects `key=`/`key:` adjacency).
- Authorization value only first word masked (`Authorization: Bearer xyz` → `...=[redacted] xyz`).
- JWTs whose encoded header doesn't start with `eyJ` (whitespace-prefixed JSON) missed.
> Fix: redact structured keys before serialization; support quoted keys/full quoted values;
> treat the whole Authorization scheme+credential as one value; recognize bounded JWT candidates
> without the `eyJ` assumption; keep a LINEAR-time scanner. This is a rewrite of a security
> function — do it with the E13 test suite extended, not as a drive-by.

## Logging boundary leaks raw PII (HIGH)
- `correlation-id.middleware.ts:23` logs `originalUrl` incl. query (`?code=...&email=...`);
  `all-exceptions.filter.ts:107` logs raw error message + stack; `resilience.ts:50` logs raw
  retry errors — all BEFORE any masking (maskPii only protects DB fields).
> Fix: a safe structured-logging boundary (path without query, omit auth/cookie/token, redact
> free-text via maskBounded, strip control chars, length-limit) used before every logger call.

## Resilience / circuit-breaker (HIGH)
- `resilience.ts:91`: HALF_OPEN lets ALL concurrent requests through (not a single probe); a
  pre-open in-flight success can reset a newly-opened breaker to CLOSED, bypassing the timeout.
> Fix: reserve a single half-open probe; tag outcomes with a breaker generation so stale results
> can't close a newer breaker.

## Geocoding (HIGH)
- Batch workers suppress failures; `Promise.allSettled` results ignored; null-prefilled array
  makes failure indistinguishable from no-match (`geocoding.service.ts:181`).
- Daily quota is get/parse/set (not atomic) + fail-open on counter error; the Redis→in-memory
  fallback (`cache.module.ts:38`, max:100) makes the "5000/day" counter process-local/evictable.
- Provider coordinates unvalidated (`:277,332`): `parseFloat('not-a-lat')`=NaN, lon 999 returned
  and cached as success; no finite/range checks.
> Fix: per-query failure handling + explicit success/no-match/failure; atomic shared quota
> reservation with a defined degraded policy; validate finite lat[-90,90]/lon[-180,180] + DB
> CHECK constraints (separate migration).

## Exception filter / lifecycle (HIGH)
- Production HttpException returns arbitrary nonstandard body fields + raw message; no 5xx
  diagnostic-stripping policy (`all-exceptions.filter.ts:73`). Wrapping an internal error as an
  HttpException bypasses the generic-500 protection.
- The filter THROWS while formatting some valid HttpException object bodies (`:190`).
- Shutdown destroys the DB in onModuleDestroy (earlier hook) before the drain flag in
  beforeApplicationShutdown — reversed phases; in-flight requests can lose the DB while health
  still reads ready (`lifecycle.service.ts:44`).

## image.service (HIGH)
- `image.service.ts:88`: input/output path equality is a raw-string compare; an equivalent
  relative path (`./uploads/x.webp` vs `uploads/x.webp`) unlinks the just-written output.
> Fix: canonicalize paths before the identity check; temp-output + atomic rename; enforce
> upload-root contract.

## MEDIUM
Concurrent LocationIQ requests share one rate-limit slot; cache failure breaks the geocoding
fallback chain; Google error statuses silently become no-match; generic error classification
defeats expected-cancellation exclusions; standalone image signature check accepts non-images /
truncated headers; mail-domain check rejects implicit-MX & accepts null MX; timeout/retry
helpers overlap side-effecting ops; response envelope wraps streams / double-wraps; i18n ignores
quality values + filter forces Korean; duration validator counts 24h blocks not calendar days;
background error writer can't record undefined rejection reasons.

## LOW
Long orchestration methods + duplicated error persistence (i18n.ts 839 lines).

# subscription/ + users/ — Deferred findings (design-first)

From `subscription-users-review.md` (31 findings: 0 CRITICAL, 22 HIGH, 9 MEDIUM).
Fixed in commit `9f35e824` (low-risk): undefined→null credential clearing (reset/verify
tokens, 2FA secret) across 6 sites; account-delete audit ordering; logged audit catches.

The webhook auth handler itself is solid (mandatory secret in prod, timingSafeEqual with
length pre-check) — see Clean areas. Everything below changes payment/entitlement/concurrency
behavior and needs design + targeted tests.

## Webhook atomicity & payload integrity (HIGH)
- Dedup INSERT commits before the entitlement UPDATE, no enclosing tx — a failure after
  INSERT permanently marks the event processed; retry no-ops (`subscription.service.ts:532`).
- Malformed events: DTO only checks `event` is an object; missing event id is processed
  without dedup; invalid/missing `expiration_at_ms` fabricates now+1y premium
  (`dto/revenuecat-webhook.dto.ts`, `subscription.service.ts:47,522`).
> Fix: claim+resolve+apply in ONE transaction; retryable state for unresolved events;
> per-event-type required-field validation; never fabricate a paid term from an invalid expiry.

## Entitlement verification & ordering (HIGH)
- Premium granted without verifying which entitlement/product was purchased (`:116`).
- Late events can overwrite newer entitlements and reset usage — no event-time ordering (`:211`).
- Transfers leave sender entitled; receiver tier inferred from optional fields (`:254`).
- Restore/sync cannot repair missing/revoked state (`:469`).

## Preflight / purchase verification (HIGH)
- Fail-open when verification disabled or RC response malformed (`:317`).
- Cached negative preflight allows overlapping purchases (`:373`).
- Deletion marker ($deleted_at) overrides a currently active paid subscription (`:378`);
  marker never cleared on successful purchase/sync.
- Premium cache authorizes after expiry (`:500`) — mirror of the auth/premium.guard fix;
  apply the same remaining-lifetime TTL cap here.

## Auth-boundary fail-open (HIGH)
- Webhook auth skips when secret unset and NODE_ENV !== literal 'production' (`controller:104`).
> Fix: require the secret in every non-development/test deploy; don't key fail-open on the
> exact string 'production'.

## users/ security & integrity (HIGH)
- Password reset omits the session-revocation (pwd_changed cutoff) that changePassword does
  (`users.service.ts:970`) — share one password-rotation routine.
- Email-verification attempt limits bypassable across methods / concurrent (`:641`).
- Unverified-registration mutations rely on stale verification state (`:701`).
- Entity does not enforce unique OAuth identities (provider+providerId) (`entity`).
- Post-delete third-party cleanup (RC/Apple) failures stranded, no retryable record (`:808`).
- Apple token revocation treats HTTP failures as success (`:878`).
- Consent state + audit history not atomic / not concurrency-safe (`:912`).
- Deprecated optional grants remain active, not withdrawable via these endpoints (`:986`).
- Quota resets/refunds have no period identity or replay guard (`:1039`).
- Password-reset tx cleanup leaks connections & masks intended errors (`:1080`) — same
  connect/startTransaction-outside-try/finally pattern as trips.

## MEDIUM (deferred)
Profile-upload not cleaned on account deletion; consent-audit IP from caller-supplied
forwarding headers (spoofable); DTOs accept null for DB-required fields / unbounded
collections; partial travel-preference update erases omitted prefs; user-data export omits
consent records/audit; sync/status infer inconsistent billing metadata; preflight SKU
validation rejects products in the server's own mapping; oversized services + duplicated
policy (users.service 1423, subscription.service 1050).

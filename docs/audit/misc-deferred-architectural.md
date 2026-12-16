# expenses/social/places/notifications/email/config — Deferred findings

From `misc-review.md` (22 findings: 0 CRITICAL, 13 HIGH, 6 MEDIUM, 3 LOW).
Fixed in commit `2a3b3fd1` (low-risk): push-token undefined→null, JWT prod-secret validation,
SMTP requireTLS, migration DataSource verified-TLS parity.

## expenses (HIGH — money/IDOR logic, design-first)
- **Payer-only update bypasses trip-participant validation** (`expenses.service.ts:43`): update
  path validates less than create — a split can be assigned to a non-participant.
- **Update deletes valid splits before rejecting** (`:85`): non-atomic — a later validation
  failure leaves splits already removed.
- **Resubmitting unchanged splits reopens settled debts** (`:140`).
- **Changing only splitMethod leaves the previous allocation** (`:170`).
- **Cent arithmetic → negative shares / unequal totals / unbalanced penny debts** (`:205`).
- **Balances & settlement add different currencies together** (`:274`).
> These need a money-model design pass (integer minor units, atomic expense+split tx, per-trip
> single-currency or explicit FX, settlement that balances to zero). Expenses DOES have a sound
> verifyTripAccess/verifyTripParticipants helper — the gap is secondary paths not re-checking.
- MEDIUM: private expense descriptions logged without PII/control-char sanitization (reuse
  safeForLog + maskPii, as done for affiliate in batch 6).

## social (HIGH)
- Relationship rows + counters can commit only partially (`social.service.ts:400`) — wrap in tx.
- Concurrent unfollow/unlike decrement counts for already-removed rows (`:455`) — conditional
  decrement / atomic delete-then-count.

## places (MEDIUM)
- Provider budget omits detail-call fan-out + resets per instance; provider failures returned as
  successful empty searches (silent-failure pattern); search input + provider coords lack runtime
  validation (same coordinate-range gap as common/geocoding).

## notifications (HIGH)
- Push send logs 'sent' without checking HTTP status or per-ticket errors; no timeout; caller
  awaits delivery (`notifications.service.ts:175`). → validate tickets, clear invalid tokens,
  bounded retry, decouple in-app notification creation from push delivery.

## email (MEDIUM)
- Logging masks the recipient label but can still reveal recipients / auth secrets elsewhere.

## config (deferred remainder)
- **[HIGH] migration credential defaults**: data-source still falls back to
  postgres/localhost/postgres when required env is missing (runtime throws). TLS verification
  parity was fixed in `2a3b3fd1`; credential required-env parity deferred (operator-run CLI,
  not attacker-reachable).
- **[MEDIUM] OAuth callback localhost guard** (`oauth.config.ts:7`): case-sensitive substring —
  accepts `LOCALHOST`/`127.0.0.1`/`[::1]`, and mangles a valid remote callback containing
  `?hint=localhost`. → parse the URL and check the host, not a substring.

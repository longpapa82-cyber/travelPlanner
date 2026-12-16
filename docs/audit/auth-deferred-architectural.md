# auth/ — Deferred architectural findings (design-first)

These findings from `auth-review.md` are **not** fixed in commit `3e069833`. They touch the
authentication architecture and carry regression risk, so they need a design pass + focused
tests before implementation. Severity as assessed by the review.

## CRITICAL
- **2FA-pending JWTs accepted as full access tokens** (`jwt.strategy.ts`, `auth.service.ts:305`).
  Needs an explicit per-token `purpose`/audience allowlist validated at every auth boundary.

## HIGH
- **OAuth login bypasses enabled local 2FA** (`auth.service.ts:769`). Centralize the
  post-primary-auth 2FA decision for both password and OAuth paths.
- **OAuth state validation never rejects invalid callbacks** (`auth.controller.ts:396`;
  guards). Require server-issued, expiring, single-use state for every provider/platform;
  remove legacy/mobile bypasses; PKCE for mobile.
- **Email match can replace an existing OAuth identity** (`auth.service.ts:716`). Key identity
  on provider+immutable subject; require proven ownership for linking.
- **Refresh-token rotation replay** (`auth.service.ts:511`) — get-then-del not atomic.
- **OAuth exchange codes redeemable more than once** (`auth.service.ts:668`) — same root.
- **Backup-code consumption race** (`auth.service.ts:472,1211`) — array read-modify-write.
- **Lockout counters lose concurrent failures** (`auth.service.ts:488`) — read-modify-write.
  > The four above share one fix: atomic Redis consume (GETDEL / Lua CAS) + per-account
  > atomic increment. Do them together.
- **Reauth establishes no enforceable sudo session** (`auth.service.ts:440`). Issue a
  short-lived session-bound proof; add a guard that requires+validates it with expiry.
- **JWT principal omits DB role, retains stale email** (`jwt.strategy.ts:29`). Build the
  principal from current DB identity (role + current email); reissue tokens with current email.
- **Apple browser OAuth: routing/key/identity blockers** (`apple.strategy.ts`). form_post
  callback, `privateKeyString`/`privateKeyLocation` option, ID-token claim extraction.
- **Refresh infra errors disguised as invalid credentials after consuming the token**
  (`auth.service.ts:582`). Classify infra failures as retryable 5xx; make rotation atomic/idempotent.
- **Password reset accepts passwords login rejects** (`reset-password.dto.ts` vs `login.dto.ts`).
  Share one password-length policy across register/reset/login/reauth. *(low-risk; can be
  batched into a future quick-fix commit.)*

## MEDIUM (deferred)
- Optional JWT guard leaks restricted identities / suppresses errors (`optional-jwt-auth.guard.ts:25`).
- TOTP replay within the accepted step (`auth.service.ts:1183`) — persist last-used step.
- Several inputs bypass runtime shape validation (`auth.controller.ts:186`, `verify-email.dto.ts`).
- AuthService is 1404 lines with 7 methods >50 lines + duplicated OAuth/backup logic — refactor.

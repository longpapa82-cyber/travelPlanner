# Backend Code Review Campaign — `backend/src`

**Date started:** 2026-12-16
**Branch:** `feat/store-reviews-collector`
**Method:** Codex (`codex --yolo`) reviews module-by-module and writes findings here as Markdown. Claude reads each report and applies fixes. **Codex does not edit source code.**

## Scope

Entire `backend/src` — 211 non-spec `.ts` files, ~28.5K lines across 15 NestJS modules.

> Note: the 1534 "modified" files in the working tree are permission-bit (mode 100644→100755) noise with zero content change — intentionally left untouched for now.

## Review batches

| # | Batch | Report file | Status |
|---|-------|-------------|--------|
| 1 | `auth/` | `auth-review.md` | reviewed (22 findings) — 5 low-risk fixed (commit 3e069833); 10 architectural findings deferred |
| 2 | `trips/` | `trips-review.md` | reviewed (34 findings) — 6 low-risk fixed (commit e3eaebb8); AI-integrity/concurrency/TZ clusters deferred |
| 3 | `subscription/` + `users/` | `subscription-users-review.md` | reviewed (31 findings) — low-risk fixed (commit 9f35e824); webhook/entitlement/consent clusters deferred |
| 4 | `admin/` (incl. store-reviews) | `admin-review.md` | reviewed (24 findings) — PII-masking fixed (commit a4d934e0); store-reviews findings → feat branch; admin accounting deferred |
| 5 | `common/` | `common-review.md` | reviewed (24 findings) — maskPii ReDoS+ordering fixed (commit b8aa601e); regex rewrite + infra clusters deferred |
| 6 | `analytics/` + `marketing/` | `analytics-marketing-review.md` | reviewed (21 findings) — analytics low-risk fixed (commit 78d1833f); marketing SSRF/publish-race clusters deferred |
| 7 | `expenses/`+`social/`+`places/`+`notifications/`+`email/`+`config/` | `misc-review.md` | reviewed (22 findings) — low-risk fixed (commit 2a3b3fd1); expenses money-math + infra deferred |

## Severity levels (Codex must use these)

| Level | Meaning | Action |
|-------|---------|--------|
| CRITICAL | Security vulnerability or data-loss risk | BLOCK — fix before merge |
| HIGH | Bug or significant quality issue | Fix before merge |
| MEDIUM | Maintainability concern | Consider fixing |
| LOW | Style / minor suggestion | Optional |

## Finding format (each finding in the report)

```
### [SEVERITY] <short title>
- **File:** `path:line`
- **Problem:** what is wrong and why it matters
- **Evidence:** the offending code snippet
- **Fix:** concrete suggested change (description, not an edit)
```

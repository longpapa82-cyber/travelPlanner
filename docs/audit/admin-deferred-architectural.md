# admin/ + store-reviews — Deferred findings

From `admin-review.md` (24 findings: 0 CRITICAL, 10 HIGH, 13 MEDIUM, 1 LOW).
Fixed in commit `a4d934e0`: error-log breadcrumb/routeName/screen PII masking (admin, on main).

---

## ⚠️ STORE-REVIEWS — belongs on `feat/store-reviews-collector`, NOT this branch

The store-reviews feature (commit `6beb96dc`) is only on `feat/store-reviews-collector`.
It was reviewed here from a snapshot (now removed). **Apply these fixes on that branch.**

- **[HIGH] SSRF via pagination next-link** (`store-reviews.service.ts:114`): `body.links.next`
  is fetched with the ASC bearer token without validating scheme/host/path. A spoofed/proxied
  upstream response could redirect to an internal host and leak the token.
  → Allowlist the exact HTTPS ASC origin + expected path for every URL (initial and next);
  reject other hosts/ports/schemes; handle redirects explicitly.
- **[HIGH] Malformed response = silent empty success** (`:129,68`): a 2xx with no valid
  `data` array (or missing ASC config) returns `{ios:0, upserted:0}` — identical to a
  genuinely empty store. Hides provider schema changes / an unusable collector.
  → Return an explicit outcome (completed/disabled/partial/failed) + reason + last-success time.
- **[HIGH] Unvalidated review fields corrupt dedup / block batch** (`:133`): missing id → same
  `''` key; rating `Number(x)||1` lets -7/999 through; missing date → 1970; a bad row fails the
  serial INSERT and starves later rows.
  → Validate each row (nonempty bounded id, rating 1–5 int, finite dates, bounded strings);
  DB CHECK constraints; partial-success/quarantine semantics.
- **[HIGH] 10-page cap silently drops remainder** (`:113`): newest-first + hard 10-page stop
  with no continuation cursor can leave older pages permanently unreachable; reported as complete.
  → Persist a resume cursor/watermark; mark budget-limited runs partial.
- **[MEDIUM]** No request deadline / response-size budget (`:114`); overlapping cron+manual
  collection can overwrite newer content with older (`:211`); serial 1-round-trip-per-row
  upsert (`:262`); removed developer replies can't be cleared locally (COALESCE, `:294`);
  query parsing accepts fractional/excessive pagination (`:327`).
- **[LOW]** Entity/migration naming churn (`:379`).

> Note: the store-reviews endpoints ARE admin-guarded (class-level
> `@UseGuards(JwtAuthGuard, AdminGuard)` on AdminController) and the upsert IS parameterized —
> no missing-guard or SQL-injection issue there.

---

## admin/ (current branch — fixable here in a later pass)

- **[HIGH] Announcement audience bypass** (`announcement.service.ts:165`): list/count filter by
  tier, but getOneForUser/markAsRead/dismiss only check active/published/date — a free user who
  knows a premium announcement id can read & record read/dismiss. Tier check also ignores
  subscription expiry.
  → One shared visibility+entitlement predicate across list/count/detail/read/dismiss.
- **[HIGH] API-accounting & audit writes resolve after persistence failure**
  (`api-usage.service.ts:76`, `audit.service.ts:16`): catch logs + resolves void; awaiting
  callers get no failure signal, no durable retry → undercounted usage / lost audit events.
  → Outbox/durable queue with stable event ids; expose degraded-accounting to monitoring.
- **[HIGH] Previous-month MTD spills into current month** (`api-usage.service.ts:103`): day
  number not clamped to prior month length; `Date.UTC` overflow pulls current-month spend in.
- **[HIGH] Daily/monthly KST window vs grouping mismatch** (`admin.controller.ts:128`): inputs
  parsed at UTC midnight / server-local while rows labelled Asia/Seoul; `createdAt` is `timestamp`
  (not `timestamptz`) so `AT TIME ZONE 'Asia/Seoul'` mislabels buckets.
- **[HIGH] Subscription summary loses NULL-platform groups & excludes NULL-email subscribers** (`:694`).
- **[MEDIUM]** Privileged admin actions emit no audit events in reviewed paths; concurrent
  read/dismiss fails despite unique receipt; announcement DTOs accept invalid state transitions;
  bounded list loads full read history; DAU reconstructed from latest-login only; platform active
  counts use a different population than headline; error-health misclassifies web reports as
  server; oversized aggregation methods + duplicated policy.

> These admin findings are mostly dashboard-accuracy (lower blast radius) + two authz/durability
> items. Fixable on this branch in a follow-up pass; deferred now to keep batches low-risk.

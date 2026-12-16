# analytics/ + marketing/ — Deferred findings (design-first)

From `analytics-marketing-review.md` (21 findings: 0 CRITICAL, 12 HIGH, 7 MEDIUM, 2 LOW).
Fixed in commit `78d1833f` (analytics low-risk): DTO bounds (affiliate/conversion/events),
surfaced event-ingest failures, affiliate log sanitization (safeForLog + maskPii).

The marketing HTML/JSON-LD escaping is solid (escapeHtml/escapeJsonString applied to scraped +
AI content) — no XSS finding. Deferred items below are architectural.

## analytics (deferred)
- **[HIGH] Anonymous tracking accepts replayed/fabricated attribution** (`affiliate.service.ts`):
  no auth/signature on click tracking → counts can be inflated / conversions forged.
  → signed/authenticated attribution or server-side correlation; dedup key.
- **[MEDIUM]** full token-bearing URLs + arbitrary metadata retained; client `X-Forwarded-For`
  overrides recorded IP (spoofable); reporting loads full click history into memory (unbounded);
  end-date-only filter ignored + no window validation; conversion replay overwrites original
  conversion time.

## marketing (deferred — all design-first)
- **[HIGH] SSRF via Pexels image URLs** (`pexels.service.ts:185,237`): image URLs from the JSON
  response pass only `startsWith('http')` before fetch; `http://127.0.0.1`, link-local metadata,
  and `images.pexels.com.evil.test` all reach the downloader; redirects unrestricted.
  → require HTTPS + exact approved image host; block private/link-local/loopback; constrain or
  disable redirects; egress policy.
- **[HIGH] No run reservation before publish/send** (`scenario.service.ts:44`,
  `marketing.scheduler.ts`): 30-day check is read-then-act with no lease/daily-run key/unique
  constraint → concurrent `generateNow` or multiple cron replicas double-send; random fallback
  (`scenario.pool.ts:224`) can return a recently-used key.
  → distributed daily-run lease + unique (date) reservation before any send.
- **[HIGH] Audit persistence failure returns published/drafted success** (`:571`).
- **[HIGH] Atomic rename doesn't make concurrent blog publication safe** (`:612`).
- **[HIGH] Different scenarios share a slug, recorded as newly published** (`:673`) — slug
  uniqueness constraint needed.
- **[HIGH] Missing index/sitemap update treated as completed publication** (`:721`).
- **[HIGH] Heading-only / length-truncated AI output published as a complete article** (`:794`)
  — same completeness-invariant gap as the trips AI cluster; validate structure before publish.
- **[MEDIUM]** image downloads accept non-images / no byte budget; the 08:00 KST job labels posts
  with the previous UTC date (timezone).
- **[LOW]** long template/orchestration functions mixing rendering + policy + ops.

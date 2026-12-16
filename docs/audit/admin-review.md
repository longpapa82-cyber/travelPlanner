Reviewed **19 artifacts**: all **15 non-spec TypeScript files** under `backend/src/admin/`, plus the **three store-review TypeScript snapshots and their wiring diff** (2,654 TypeScript lines and a 120-line diff). Found **24 findings: 0 CRITICAL, 10 HIGH, 13 MEDIUM, and 1 LOW**—10 findings for the proposed store-review feature and 14 for the current admin module. The main risks are unvalidated authenticated outbound pagination, incomplete or malformed collection reported as success, announcement audience bypasses, sensitive diagnostic data, and inaccurate or incomplete accounting.

Validation used static inspection, in-memory execution of the actual reviewed methods with synthetic repositories/caches/fetch responses, installed class-validator, and TypeORM metadata/query-runner simulations. No live server, database, or network request was used. Imported guard implementations, common helpers, frontend renderers, global throttling, and deployed database settings were outside scope; dependency mocks represented their stated contracts. Snapshot citations use original source paths. Proposed controller citations use post-diff line numbers reconstructed only in memory; current-admin citations use current-branch line numbers. No source or snapshot file was modified.

## Store reviews (snapshot feature)

### [HIGH] Pagination follows arbitrary hosts with the App Store Connect bearer token

- **File:** `backend/src/admin/store-reviews.service.ts:114`
- **Problem:** The initial URL is fixed to Apple, but every subsequent request uses body.links.next without validating its scheme, host, port, or path and attaches the same Authorization header. A controlled or malformed upstream/proxy response can therefore redirect collection to an internal service or an attacker host and disclose the ASC bearer token. A mocked next link to a metadata-service address was fetched with the bearer header. This is not an unauthenticated user-supplied URL endpoint; exploitation requires influence over the upstream link or response.
- **Evidence:**

  ```typescript
  // backend/src/admin/store-reviews.service.ts:109
      let url: string | null =
        `https://api.appstoreconnect.apple.com/v1/apps/${appId}/customerReviews` +
        `?limit=200&sort=-createdDate&include=response`;
      // 7일 창이라 페이지 수는 적지만, 커서를 안전 상한(10p)까지만 따라간다.
      for (let page = 0; page < 10 && url; page++) {
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${jwt}` },
        });
        if (!res.ok) throw new Error(`ASC ${res.status}`);
        const body: any = await res.json();
  
  // backend/src/admin/store-reviews.service.ts:149
        url = body?.links?.next ?? null;
      }
  ```
- **Fix:** Parse every initial/pagination URL and allow only the exact HTTPS ASC origin and expected API path. Reject credentials, unexpected ports, and non-HTTP schemes. Handle redirects explicitly and validate each destination before contacting it or forwarding authorization; use an egress policy as an additional boundary.

### [HIGH] Malformed collection responses are reported as successful empty collections

- **File:** `backend/src/admin/store-reviews.service.ts:129`
- **Problem:** A 2xx response with no valid data array is silently treated as zero reviews. collectStoreReviews then returns the same success-shaped counters as a genuinely empty store. Missing ASC configuration also returns those zero counters, with no disabled/error status in the response. In-memory execution with an unexpected JSON object returned {ios:0, upserted:0}. This can hide provider schema changes or an unusable collector from callers and the normal cron result log. Non-2xx HTTP responses do throw correctly.
- **Evidence:**

  ```typescript
  // backend/src/admin/store-reviews.service.ts:57
    async scheduledCollect(): Promise<void> {
      try {
        const r = await this.collectStoreReviews();
        this.logger.log(`store-reviews cron: ${JSON.stringify(r)}`);
      } catch (e) {
        this.logger.error(`store-reviews cron failed: ${(e as Error).message}`);
  
  // backend/src/admin/store-reviews.service.ts:68
      const p8 = this.config.get<string>('ASC_P8');
      const keyId = this.config.get<string>('ASC_KEY_ID');
      const issuer = this.config.get<string>('ASC_ISSUER_ID');
      const appId = this.config.get<string>('ASC_APP_ID');
      if (!p8 || !keyId || !issuer || !appId) {
        this.logger.warn('store-reviews: ASC env not configured — skip');
        return { ios: 0, upserted: 0 };
      }
      const rows = await this.collectAppStore(p8, keyId, issuer, appId);
      await this.upsertRows(rows);
      return { ios: rows.length, upserted: rows.length };
  
  // backend/src/admin/store-reviews.service.ts:117
        if (!res.ok) throw new Error(`ASC ${res.status}`);
        const body: any = await res.json();
        // 답글(customerReviewResponses)은 included에 담긴다 — 리뷰 응답 id로 매핑.
        const replyById = new Map<string, { text: string; at: string | null }>();
        for (const inc of Array.isArray(body.included) ? body.included : []) {
  
  // backend/src/admin/store-reviews.service.ts:129
        for (const r of Array.isArray(body.data) ? body.data : []) {
          const a = r?.attributes ?? {};
  ```
- **Fix:** Validate the provider envelope and distinguish empty data from malformed data. Return an explicit collection outcome such as completed, disabled, partial, or failed, and surface the reason/last successful collection time to operators. Do not count schema failure as an empty successful run.

### [HIGH] Unvalidated review fields corrupt deduplication and can block the remaining batch

- **File:** `backend/src/admin/store-reviews.service.ts:133`
- **Problem:** Missing IDs become the same empty string, invalid/zero ratings default to one while negative/out-of-range ratings survive, missing dates become the Unix epoch, and title/author are accepted without string checks. The entity/migration enforce neither a nonempty external ID nor a 1–5 rating. Synthetic reviews with no IDs mapped to one upsert key, ratings -7 and 999, and 1970 dates while returning two upserts. Invalid dates or oversized bounded columns can instead fail a serial INSERT: a synthetic second-row failure left the first saved and skipped the third, and retries encounter the same bad row.
- **Evidence:**

  ```typescript
  // backend/src/admin/store-reviews.service.ts:129
        for (const r of Array.isArray(body.data) ? body.data : []) {
          const a = r?.attributes ?? {};
          const replyId = r?.relationships?.response?.data?.id;
          const reply = replyId ? replyById.get(String(replyId)) : undefined;
          rows.push({
            platform: 'appstore',
            storeReviewId: String(r?.id ?? ''),
            rating: Number(a.rating) || 1,
            title: a.title ?? null,
            body: String(a.body ?? ''),
            author: a.reviewerNickname ?? null,
            territory: a.territory ?? null,
            appVersion: null, // customerReviews는 앱 버전을 주지 않음
            reviewCreatedAt: new Date(a.createdDate ?? 0),
            reviewUpdatedAt: null,
            developerReply: reply?.text ?? null,
            replyUpdatedAt: reply?.at ? new Date(reply.at) : null,
            raw: r,
          });
  
  // backend/src/admin/store-reviews.service.ts:159
    private async upsertRows(rows: ReviewRow[]): Promise<void> {
      if (rows.length === 0) return;
      for (const r of rows) {
        await this.repo.query(
          `INSERT INTO store_reviews
             (platform, "storeReviewId", rating, title, body, author, territory,
              "appVersion", "reviewCreatedAt", "reviewUpdatedAt", "developerReply",
              "replyUpdatedAt", raw, "fetchedAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now())
           ON CONFLICT (platform, "storeReviewId") DO UPDATE SET
  
  // backend/src/admin/entities/store-review.entity.ts:21
    @Column({ type: 'varchar', length: 16 })
    platform: 'appstore' | 'googleplay';
  
    @Column({ type: 'varchar', length: 128 })
    storeReviewId: string;
  
    @Column({ type: 'int' })
    rating: number; // 1-5
  
  // backend/src/migrations/1779500000000-CreateStoreReviews.ts:20
          "platform" varchar(16) NOT NULL,
          "storeReviewId" varchar(128) NOT NULL,
          "rating" int NOT NULL,
          "title" text,
          "body" text NOT NULL DEFAULT '',
          "author" text,
          "territory" varchar(8),
          "appVersion" varchar(32),
          "reviewCreatedAt" timestamptz NOT NULL,
          "reviewUpdatedAt" timestamptz,
          "developerReply" text,
          "replyUpdatedAt" timestamptz,
          "raw" jsonb,
          "fetchedAt" timestamptz NOT NULL DEFAULT now(),
          CONSTRAINT "UQ_store_reviews_platform_storeReviewId" UNIQUE ("platform", "storeReviewId")
  ```
- **Fix:** Validate each review before persistence: nonempty bounded identity, known platform, integer rating 1–5, finite valid dates, and bounded strings. Add corresponding database checks where appropriate. Quarantine/report invalid rows and define batch atomicity or partial-success semantics so one malformed review cannot permanently starve later valid reviews.

### [HIGH] The ten-page cap silently drops the rest of the collection

- **File:** `backend/src/admin/store-reviews.service.ts:113`
- **Problem:** The loop stops after ten pages even when links.next remains, returns the partial array, and reports it as a completed collection. No continuation cursor, incomplete flag, or checkpoint is persisted. Because each run restarts with newest-first ordering, older pages can remain permanently unreachable while the first ten pages remain full. A mock with an eleventh page performed ten fetches and reported successful counts without indicating outstanding data.
- **Evidence:**

  ```typescript
  // backend/src/admin/store-reviews.service.ts:76
      const rows = await this.collectAppStore(p8, keyId, issuer, appId);
      await this.upsertRows(rows);
      return { ios: rows.length, upserted: rows.length };
  
  // backend/src/admin/store-reviews.service.ts:109
      let url: string | null =
        `https://api.appstoreconnect.apple.com/v1/apps/${appId}/customerReviews` +
        `?limit=200&sort=-createdDate&include=response`;
      // 7일 창이라 페이지 수는 적지만, 커서를 안전 상한(10p)까지만 따라간다.
      for (let page = 0; page < 10 && url; page++) {
  
  // backend/src/admin/store-reviews.service.ts:149
        url = body?.links?.next ?? null;
      }
      return rows;
  ```
- **Fix:** Keep a work budget but persist/resume the continuation cursor or a collection watermark. Mark budget-limited runs partial and schedule continuation, with overlap/dedup protection for reviews that change during pagination. Expose completeness separately from fetched/upserted counts.

### [MEDIUM] Collector requests have no application deadline or response-size budget

- **File:** `backend/src/admin/store-reviews.service.ts:114`
- **Problem:** fetch has no AbortSignal/deadline, res.json buffers the whole response, and the code accepts every item in data. limit=200 is only a request to the provider, not a locally enforced row/byte limit. The synthetic collector accepted 2,500 rows from one page; captured fetch options had no deadline. Slow or oversized responses can tie up a manual request or scheduled run and retain large raw objects in memory. Runtime transport defaults do not provide an explicit whole-run budget.
- **Evidence:**

  ```typescript
  // backend/src/admin/store-reviews.service.ts:108
      const rows: ReviewRow[] = [];
      let url: string | null =
        `https://api.appstoreconnect.apple.com/v1/apps/${appId}/customerReviews` +
        `?limit=200&sort=-createdDate&include=response`;
      // 7일 창이라 페이지 수는 적지만, 커서를 안전 상한(10p)까지만 따라간다.
      for (let page = 0; page < 10 && url; page++) {
        const res = await fetch(url, {
          headers: { Authorization: `Bearer ${jwt}` },
        });
        if (!res.ok) throw new Error(`ASC ${res.status}`);
        const body: any = await res.json();
  
  // backend/src/admin/store-reviews.service.ts:129
        for (const r of Array.isArray(body.data) ? body.data : []) {
          const a = r?.attributes ?? {};
          const replyId = r?.relationships?.response?.data?.id;
          const reply = replyId ? replyById.get(String(replyId)) : undefined;
          rows.push({
            platform: 'appstore',
            storeReviewId: String(r?.id ?? ''),
            rating: Number(a.rating) || 1,
            title: a.title ?? null,
            body: String(a.body ?? ''),
            author: a.reviewerNickname ?? null,
            territory: a.territory ?? null,
            appVersion: null, // customerReviews는 앱 버전을 주지 않음
            reviewCreatedAt: new Date(a.createdDate ?? 0),
            reviewUpdatedAt: null,
            developerReply: reply?.text ?? null,
            replyUpdatedAt: reply?.at ? new Date(reply.at) : null,
            raw: r,
          });
  ```
- **Fix:** Set bounded per-request and whole-run deadlines, validate content type, and enforce response byte/page/row limits before accumulating raw payloads. Process bounded chunks and report budget exhaustion explicitly. Limit retained raw fields to those needed for diagnostics.

### [MEDIUM] Overlapping collections can overwrite newer review content with older snapshots

- **File:** `backend/src/admin/store-reviews.service.ts:67`
- **Problem:** Cron and the manual admin endpoint start the same collector without a shared lease, in-flight guard, or version-aware update. The upsert overwrites content unconditionally, so a slower run that fetched an older snapshot can finish last and replace newer text/rating. A controlled overlap test left the old body after the newer run completed. There is also no collector-specific cooldown/throttle in the proposed route; any global throttling or cross-process scheduler controls are outside scope.
- **Evidence:**

  ```typescript
  // backend/src/admin/store-reviews.service.ts:55
    // ── cron: 매일 새벽 2시 (일 1회로 7일 창 커버·ASC 예산 안전) ──
    @Cron('0 2 * * *')
    async scheduledCollect(): Promise<void> {
      try {
        const r = await this.collectStoreReviews();
  
  // backend/src/admin/store-reviews.service.ts:67
    async collectStoreReviews(): Promise<{ ios: number; upserted: number }> {
      const p8 = this.config.get<string>('ASC_P8');
      const keyId = this.config.get<string>('ASC_KEY_ID');
      const issuer = this.config.get<string>('ASC_ISSUER_ID');
      const appId = this.config.get<string>('ASC_APP_ID');
      if (!p8 || !keyId || !issuer || !appId) {
        this.logger.warn('store-reviews: ASC env not configured — skip');
        return { ios: 0, upserted: 0 };
      }
      const rows = await this.collectAppStore(p8, keyId, issuer, appId);
      await this.upsertRows(rows);
      return { ios: rows.length, upserted: rows.length };
  
  // backend/src/admin/store-reviews.service.ts:168
           ON CONFLICT (platform, "storeReviewId") DO UPDATE SET
             rating = EXCLUDED.rating,
             title = EXCLUDED.title,
             body = EXCLUDED.body,
             author = EXCLUDED.author,
             territory = EXCLUDED.territory,
             "appVersion" = EXCLUDED."appVersion",
             "reviewCreatedAt" = EXCLUDED."reviewCreatedAt",
             "reviewUpdatedAt" = EXCLUDED."reviewUpdatedAt",
             "developerReply" = COALESCE(EXCLUDED."developerReply", store_reviews."developerReply"),
             "replyUpdatedAt" = COALESCE(EXCLUDED."replyUpdatedAt", store_reviews."replyUpdatedAt"),
             raw = EXCLUDED.raw,
             "fetchedAt" = now()`,
  
  // backend/src/admin/admin.controller.ts:220 (proposed wiring)
    @Post('reviews/collect')
    collectReviews() {
      return this.storeReviewsService.collectStoreReviews();
    }
  ```
- **Fix:** Use a shared per-app collection lease/job with an explicit manual-trigger cooldown. Compare a trustworthy source revision or monotonic collection version before overwriting existing data, and ensure an expired worker cannot commit after its replacement.

### [MEDIUM] Persistence performs one serial database round trip per review

- **File:** `backend/src/admin/store-reviews.service.ts:161`
- **Problem:** upsertRows awaits an individual INSERT for every collected review. Ten provider-sized pages of 200 rows therefore require 2,000 serial round trips, including reviews whose content did not change. A synthetic three-row batch showed one query per attempted row; an oversized 2,500-row page is also accepted by the collector. This increases collection duration and the opportunity for overlapping runs. No live latency claim is made.
- **Evidence:**

  ```typescript
  // backend/src/admin/store-reviews.service.ts:110
        `https://api.appstoreconnect.apple.com/v1/apps/${appId}/customerReviews` +
        `?limit=200&sort=-createdDate&include=response`;
      // 7일 창이라 페이지 수는 적지만, 커서를 안전 상한(10p)까지만 따라간다.
      for (let page = 0; page < 10 && url; page++) {
  
  // backend/src/admin/store-reviews.service.ts:159
    private async upsertRows(rows: ReviewRow[]): Promise<void> {
      if (rows.length === 0) return;
      for (const r of rows) {
        await this.repo.query(
          `INSERT INTO store_reviews
             (platform, "storeReviewId", rating, title, body, author, territory,
              "appVersion", "reviewCreatedAt", "reviewUpdatedAt", "developerReply",
              "replyUpdatedAt", raw, "fetchedAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, now())
  
  // backend/src/admin/store-reviews.service.ts:194
            r.raw == null ? null : JSON.stringify(r.raw),
          ],
        );
      }
  ```
- **Fix:** Validate and upsert bounded batches with one parameterized statement per chunk, deduplicating keys within a chunk. Choose explicit transaction/checkpoint boundaries and report accepted, rejected, and committed counts accurately.

### [MEDIUM] Removed developer replies can never be cleared locally

- **File:** `backend/src/admin/store-reviews.service.ts:177`
- **Problem:** Both an omitted response relationship and an explicitly absent response map to developerReply=null. COALESCE then preserves the old stored reply and timestamp in either case. Consequently, an upstream deletion is indistinguishable from an incomplete response and an obsolete developer reply can remain visible indefinitely. A synthetic explicit relationship data:null retained the previous reply. Updating text without a timestamp can also retain a timestamp belonging to the old reply.
- **Evidence:**

  ```typescript
  // backend/src/admin/store-reviews.service.ts:130
          const a = r?.attributes ?? {};
          const replyId = r?.relationships?.response?.data?.id;
          const reply = replyId ? replyById.get(String(replyId)) : undefined;
          rows.push({
            platform: 'appstore',
            storeReviewId: String(r?.id ?? ''),
            rating: Number(a.rating) || 1,
            title: a.title ?? null,
            body: String(a.body ?? ''),
            author: a.reviewerNickname ?? null,
            territory: a.territory ?? null,
            appVersion: null, // customerReviews는 앱 버전을 주지 않음
            reviewCreatedAt: new Date(a.createdDate ?? 0),
            reviewUpdatedAt: null,
            developerReply: reply?.text ?? null,
            replyUpdatedAt: reply?.at ? new Date(reply.at) : null,
  
  // backend/src/admin/store-reviews.service.ts:175
             "reviewCreatedAt" = EXCLUDED."reviewCreatedAt",
             "reviewUpdatedAt" = EXCLUDED."reviewUpdatedAt",
             "developerReply" = COALESCE(EXCLUDED."developerReply", store_reviews."developerReply"),
             "replyUpdatedAt" = COALESCE(EXCLUDED."replyUpdatedAt", store_reviews."replyUpdatedAt"),
  ```
- **Fix:** Represent response-not-fetched separately from an authoritative absent/deleted response. Update or clear the reply text and timestamp together when the provider confirms the state; preserve them only when the response was genuinely omitted or unavailable.

### [MEDIUM] Review query parsing accepts fractional and excessive pagination values

- **File:** `backend/src/admin/admin.controller.ts:208`
- **Problem:** Number.isFinite rejects NaN/Infinity but accepts fractional values and arbitrarily large finite offsets. The service bounds limit numerically without requiring an integer and leaves offset unbounded. In-memory execution of the proposed controller passed minRating=5.5, LIMIT=1.5, and OFFSET=2.5 directly to SQL parameters. PostgreSQL integer pagination parameters can reject those values, while very large valid offsets cause excessive scans. Platform and rating are not validated against the supported domain either; values remain parameterized, so this is not SQL injection.
- **Evidence:**

  ```typescript
  // backend/src/admin/admin.controller.ts:200 (proposed wiring)
    @Get('reviews')
    getReviews(
      @Query('platform') platform?: string,
      @Query('minRating') minRating?: string,
      @Query('limit') limit?: string,
      @Query('offset') offset?: string,
    ) {
      // 🔴 H-3: `+v || default`(falsy 폭탄) 금지 — minRating=0·limit=0이 기본값으로 날아감.
      const num = (v?: string) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      };
      return this.storeReviewsService.list({
        platform,
        minRating: num(minRating),
        limit: num(limit) ?? 20,
        offset: num(offset) ?? 0,
      });
  
  // backend/src/admin/store-reviews.service.ts:256
      if (q.platform) {
        params.push(q.platform);
        where.push(`platform = $${params.length}`);
      }
      if (q.minRating != null) {
        params.push(q.minRating);
        where.push(`rating >= $${params.length}`);
  
  // backend/src/admin/store-reviews.service.ts:269
      const limit = Math.max(1, Math.min(100, q.limit));
      const offset = Math.max(0, q.offset);
      params.push(limit, offset);
      const reviews = await this.repo.query(
        `SELECT "storeReviewId" AS id, "storeReviewId" AS store_review_id, rating, title, body,
                author, platform, territory, "appVersion" AS app_version,
                "reviewCreatedAt" AS created_at, "reviewUpdatedAt" AS updated_at,
                "developerReply" AS developer_reply, "replyUpdatedAt" AS reply_updated_at
         FROM store_reviews ${whereSql}
         ORDER BY "reviewCreatedAt" DESC, "storeReviewId"
         LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
  ```
- **Fix:** Use a query DTO with integer, range, and platform validation, returning a client error for invalid values. Bound pagination depth or use a stable cursor including the full unique ordering key. Define explicit zero/empty-string behavior instead of relying on numeric coercion.

### [LOW] Entity and migration names cause avoidable schema reconciliation churn

- **File:** `backend/src/admin/entities/store-review.entity.ts:15`
- **Problem:** The decorators leave the unique constraint and date index unnamed, while the migration gives them explicit names. Installed TypeORM generated different hash-based names; a fully mocked schema reconciliation against the migration-shaped table scheduled dropping and recreating both objects. A fresh migration still creates the intended uniqueness and one date index—this is not evidence of immediate duplicate indexes in production. The drift makes future generated migrations/synchronization unnecessarily destructive or noisy.
- **Evidence:**

  ```typescript
  // backend/src/admin/entities/store-review.entity.ts:14
  @Entity('store_reviews')
  @Unique(['platform', 'storeReviewId'])
  @Index(['reviewCreatedAt'])
  
  // backend/src/migrations/1779500000000-CreateStoreReviews.ts:34
          CONSTRAINT "UQ_store_reviews_platform_storeReviewId" UNIQUE ("platform", "storeReviewId")
        )
      `);
      await queryRunner.query(
        `CREATE INDEX IF NOT EXISTS "IDX_store_reviews_created" ON "store_reviews" ("reviewCreatedAt" DESC)`,
      );
  ```
- **Fix:** Declare the same constraint/index names in the entity and migration, and keep ordering definitions aligned where relevant. Review future generated SQL against the migrated schema before applying it.

## Admin (current branch)

### [HIGH] Announcement detail and state mutations bypass audience restrictions

- **File:** `backend/src/admin/announcement.service.ts:165`
- **Problem:** The announcement list/count filter by user tier, but getOneForUser, markAsRead, and dismiss only check active/published/date state. An authenticated free user who knows a premium-targeted announcement ID can read its content and create read/dismiss records. A synthetic free-user detail/read request succeeded without querying the user's tier. Even the list's tier lookup ignores subscription expiry, so a stored premium flag can retain premium targeting after expiry. This is an audience authorization gap in the JWT-only user routes, not a bypass of AdminController's admin guard.
- **Evidence:**

  ```typescript
  // backend/src/admin/announcement.service.ts:29
    private async getUserTier(userId: string): Promise<'free' | 'premium'> {
      const user = await this.userRepo.findOne({
        where: { id: userId },
        select: ['id', 'subscriptionTier'],
      });
      return (user?.subscriptionTier as 'free' | 'premium') || 'free';
    }
  
  // backend/src/admin/announcement.service.ts:111
      // Filter by audience
      if (userTier === 'premium') {
        qb.andWhere('a.targetAudience IN (:...audiences)', {
          audiences: [
            AnnouncementTargetAudience.ALL,
            AnnouncementTargetAudience.PREMIUM,
          ],
        });
      } else {
        qb.andWhere('a.targetAudience IN (:...audiences)', {
          audiences: [
            AnnouncementTargetAudience.ALL,
            AnnouncementTargetAudience.FREE,
          ],
        });
  
  // backend/src/admin/announcement.service.ts:165
    async getOneForUser(userId: string, announcementId: string, lang = 'en') {
      const a = await this.findActiveAnnouncement(announcementId);
  
      const readRecord = await this.readRepo.findOne({
        where: { userId, announcementId },
        select: ['readAt', 'dismissedAt'],
  
  // backend/src/admin/announcement.service.ts:248
    private async findActiveAnnouncement(id: string): Promise<Announcement> {
      const now = new Date();
      const announcement = await this.announcementRepo.findOne({
        where: {
          id,
          isActive: true,
          isPublished: true,
          startDate: LessThanOrEqual(now),
        },
      });
      if (!announcement) throw new NotFoundException('Announcement not found');
      if (announcement.endDate && announcement.endDate <= now) {
        throw new NotFoundException('Announcement not found');
      }
      return announcement;
    }
  
    async markAsRead(userId: string, announcementId: string): Promise<void> {
      await this.findActiveAnnouncement(announcementId);
  
  // backend/src/admin/announcement.service.ts:281
    async dismiss(userId: string, announcementId: string): Promise<void> {
      await this.findActiveAnnouncement(announcementId);
  
      const existing = await this.readRepo.findOne({
        where: { userId, announcementId },
      });
  ```
- **Fix:** Use one visibility/entitlement predicate for list, count, detail, read, and dismiss, including current subscription validity. Return not found/forbidden for an ineligible audience and ensure target changes cannot leave a cached authorization decision valid.

### [HIGH] Breadcrumb and route context persists credentials and PII without redaction

- **File:** `backend/src/admin/dto/create-error-log.dto.ts:39`
- **Problem:** The DTO applies maskPii to errorMessage and stackTrace, but sanitizeBreadcrumbs only truncates strings and stringifies nested objects. Credentials, email addresses, and authorization headers in those objects survive, as do tokens in routeName/screen. AdminService persists the supplied data unchanged. A synthetic report passed validation and stored a password, nested bearer token, email, and reset-token URL unchanged. The masking helper was mocked only to observe call sites; it was never called for those context fields. Admin-only viewing does not prevent the initial logging of secrets.
- **Evidence:**

  ```typescript
  // backend/src/admin/dto/create-error-log.dto.ts:35
        const entries = Object.entries(b as Record<string, unknown>).slice(0, 20);
        const out: Record<string, unknown> = {};
        for (const [k, v] of entries) {
          const safeKey = String(k).slice(0, MAX_BREADCRUMB_KEY_LEN);
          if (typeof v === 'string') {
            out[safeKey] = v.slice(0, MAX_BREADCRUMB_VALUE_LEN);
          } else if (v == null || ['number', 'boolean'].includes(typeof v)) {
            out[safeKey] = v;
          } else {
            // Nested objects are stringified + truncated so the JSONB column
            // never receives an unbounded structure.
            try {
              out[safeKey] = JSON.stringify(v).slice(0, MAX_BREADCRUMB_VALUE_LEN);
            } catch {
              out[safeKey] = '[unserializable]';
  
  // backend/src/admin/dto/create-error-log.dto.ts:69
  export class CreateErrorLogDto {
    // E13: mask PII (email/JWT/credential kv) on the client-report path too, so
    // all three write paths (filter, service, this DTO) redact consistently.
    @Transform(({ value }) => maskPii(value) ?? value)
    @IsString()
    @MaxLength(500)
    errorMessage: string;
  
  // backend/src/admin/dto/create-error-log.dto.ts:121
    @IsOptional()
    @IsString()
    @MaxLength(150)
    routeName?: string;
  
    @IsOptional()
    @IsArray()
    @ArrayMaxSize(MAX_BREADCRUMBS)
    @IsObject({ each: true })
    // V187 P1-C: serialized payload is bounded per-breadcrumb at the DTO
    // boundary so storage exhaustion via the JSONB column is infeasible.
    @Transform(({ value }) => sanitizeBreadcrumbs(value))
    breadcrumbs?: Array<Record<string, unknown>>;
  
  // backend/src/admin/admin.controller.ts:278
        errorName: dto.errorName,
        routeName: dto.routeName,
        breadcrumbs: dto.breadcrumbs,
        httpStatus: dto.httpStatus,
        deviceModel: dto.deviceModel,
  
  // backend/src/admin/admin.service.ts:330
      const log = this.errorLogRepository.create(data);
      return this.errorLogRepository.save(log);
  ```
- **Fix:** Apply centralized recursive redaction at the persistence boundary, including sensitive keys, nested/stringified values, and URL query parameters. Retain bounded diagnostic context through an allowlist where possible; do not rely only on field truncation or on selected DTO transforms.

### [HIGH] API accounting and audit writes resolve successfully after persistence failure

- **File:** `backend/src/admin/api-usage.service.ts:76`
- **Problem:** Both logApiUsage and AuditService.log catch storage errors, log a message, and resolve void. Even a caller that awaits the method receives no failure indication, and neither path records a durable retry. A synthetic repository rejection produced normal resolution in both services. Usage/cost summaries can silently undercount from the caller's perspective, while security actions lose their audit record. The implementation logs the failure; the defect is the hidden outcome and unrecoverable event loss, not an empty catch.
- **Evidence:**

  ```typescript
  // backend/src/admin/api-usage.service.ts:65
      try {
        const record = this.apiUsageRepo.create();
        record.provider = data.provider;
        record.feature = data.feature;
        record.status = data.status ?? 'success';
        record.inputTokens = data.inputTokens ?? (null as any);
        record.outputTokens = data.outputTokens ?? (null as any);
        record.costUsd = data.costUsd ?? 0;
        record.latencyMs = data.latencyMs ?? 0;
        record.errorCode = data.errorCode ?? (null as any);
        record.userId = data.userId ?? (null as any);
        await this.apiUsageRepo.save(record);
      } catch (error) {
        this.logger.warn(
          `Failed to log API usage: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
  
  // backend/src/admin/audit.service.ts:16
    async log(data: {
      userId?: string;
      action: AuditAction;
      targetType?: string;
      targetId?: string;
      metadata?: Record<string, any>;
      ipAddress?: string;
    }): Promise<void> {
      try {
        const entry = this.auditLogRepository.create(data);
        await this.auditLogRepository.save(entry);
      } catch (err) {
        this.logger.error(`Failed to write audit log: ${err}`);
      }
  ```
- **Fix:** Use a durable queue/outbox or another retryable recording path with stable event IDs. Expose recording failures/degraded accounting to the caller or monitoring contract, while deliberately keeping unrelated user work available where appropriate. Reconcile accounting against authoritative usage rather than presenting dropped records as complete coverage.

### [HIGH] Previous-month MTD comparison spills into the current month

- **File:** `backend/src/admin/api-usage.service.ts:103`
- **Problem:** The previous-month endpoint uses the current day number without clamping it to the prior month's length. Date.UTC normalizes overflow into the next month. For a synthetic March 31, 2027 request, the previous-month range ended at March 3, 23:59:59.999 KST, including three days of the current month's spending in the prior-month comparison. The test used a mocked KST helper with the documented calendar contract; the overflow occurs in this service's own calculation.
- **Evidence:**

  ```typescript
  // backend/src/admin/api-usage.service.ts:97
      // Compare same-day MTD of previous month (e.g., Apr 9 MTD vs Mar 1-9), in KST.
      const prevMonthAnchor = new Date(Date.UTC(kstYear, kstMonth - 2, 1));
      const prevMonthStart = kstMonthStartUtc(prevMonthAnchor);
      // End of the same KST day-of-month a month earlier: take KST midnight of the
      // day *after* it, then step back 1ms. Date.UTC yields the calendar y/m/d we
      // then reinterpret at +09:00 (we only read the date fields, not the instant).
      const prevDayAfter = new Date(
        Date.UTC(
          prevMonthAnchor.getUTCFullYear(),
          prevMonthAnchor.getUTCMonth(),
          kstDay + 1,
        ),
      );
      const pmm = String(prevDayAfter.getUTCMonth() + 1).padStart(2, '0');
      const pdd = String(prevDayAfter.getUTCDate()).padStart(2, '0');
      const prevMonthSameDayEnd = new Date(
        new Date(
          `${prevDayAfter.getUTCFullYear()}-${pmm}-${pdd}T00:00:00+09:00`,
        ).getTime() - 1,
      );
  
  // backend/src/admin/api-usage.service.ts:142
      // Previous month stats
      const prevMonthRows = await this.apiUsageRepo
        .createQueryBuilder('u')
        .select('SUM(u.costUsd)', 'cost')
        .addSelect('COUNT(*)::int', 'calls')
        .where(
          'u.createdAt >= :prevMonthStart AND u.createdAt <= :prevMonthSameDayEnd',
          {
            prevMonthStart,
            prevMonthSameDayEnd,
          },
        )
  ```
- **Fix:** Clamp the comparison day to the number of days in the previous month and use an exclusive next-day boundary. Compute all range endpoints from the supplied now value and test short-month and year-boundary cases.

### [HIGH] Usage report windows and timestamp grouping disagree about KST

- **File:** `backend/src/admin/admin.controller.ts:128`
- **Problem:** Daily inputs are parsed at UTC midnight and monthly/year boundaries use the server's local timezone, while rows are labeled using Asia/Seoul. On a synthetic UTC server, a December 16 daily query covered 00:00–23:59 UTC instead of the KST day's preceding-15:00 to 15:00 UTC interval, shifting nine hours of costs; yearly windows have the same boundary error. Installed TypeORM metadata also declares ApiUsage.createdAt as timestamp without time zone. If its values use the UTC convention described in the code, a single AT TIME ZONE 'Asia/Seoul' interprets the stored wall time in Seoul instead of converting UTC to Seoul, mislabeling buckets. Actual deployed migrations/session settings were outside scope.
- **Evidence:**

  ```typescript
  // backend/src/admin/admin.controller.ts:126
    @Get('api-usage/daily')
    getApiUsageDaily(@Query('from') from?: string, @Query('to') to?: string) {
      const fromDate = from
        ? new Date(from)
        : (() => {
            const d = new Date();
            d.setDate(d.getDate() - 7);
            return d;
          })();
      const toDate = to ? new Date(to + 'T23:59:59.999Z') : new Date();
      return this.apiUsageService.getApiUsageDaily(fromDate, toDate);
    }
  
    @Get('api-usage/monthly')
    getApiUsageMonthly(@Query('year') year?: string) {
      const y = parseInt(year || String(new Date().getFullYear()), 10);
      return this.apiUsageService.getApiUsageMonthly(y);
  
  // backend/src/admin/api-usage.service.ts:195
    async getApiUsageDaily(from: Date, to: Date): Promise<DailyUsage[]> {
      const rows = await this.apiUsageRepo
        .createQueryBuilder('u')
        .select(
          "TO_CHAR(u.createdAt AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD')",
          'date',
        )
        .addSelect('u.provider', 'provider')
        .addSelect('SUM(u.costUsd)', 'cost')
        .addSelect('COUNT(*)::int', 'calls')
        .where('u.createdAt >= :from AND u.createdAt <= :to', { from, to })
        .groupBy("TO_CHAR(u.createdAt AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD')")
        .addGroupBy('u.provider')
        .orderBy('date', 'ASC')
  
  // backend/src/admin/api-usage.service.ts:242
    async getApiUsageMonthly(year: number): Promise<MonthlyUsage[]> {
      const yearStart = new Date(year, 0, 1);
      const yearEnd = new Date(year, 11, 31, 23, 59, 59, 999);
  
      const rows = await this.apiUsageRepo
        .createQueryBuilder('u')
        .select(
          "EXTRACT(MONTH FROM u.createdAt AT TIME ZONE 'Asia/Seoul')::int",
          'month',
        )
        .addSelect('u.provider', 'provider')
        .addSelect('SUM(u.costUsd)', 'cost')
        .addSelect('COUNT(*)::int', 'calls')
        .where('u.createdAt >= :yearStart AND u.createdAt <= :yearEnd', {
          yearStart,
          yearEnd,
        })
        .groupBy("EXTRACT(MONTH FROM u.createdAt AT TIME ZONE 'Asia/Seoul')")
        .addGroupBy('u.provider')
  
  // backend/src/admin/entities/api-usage.entity.ts:61
    @CreateDateColumn()
    createdAt: Date;
  ```
- **Fix:** Validate calendar-date/year inputs and construct bounded half-open KST intervals consistently for daily and monthly queries. Align the database timestamp type/storage convention with grouping SQL: use timestamptz instants, or explicitly interpret UTC timestamp values before converting to Seoul. Reject invalid/inverted ranges rather than passing Invalid Date to the query builder.

### [HIGH] Subscription summaries lose NULL-platform groups and exclude NULL-email subscribers

- **File:** `backend/src/admin/admin.service.ts:542`
- **Problem:** NULL platforms are mapped to web, but each grouped row assigns rather than adds to that bucket. If both NULL and web groups exist, one overwrites the other's active count/revenue while totalActive includes both. The synthetic two-group case reported total.active=5 but web.active=3. The SQL email NOT IN filter also excludes NULL emails through SQL three-valued logic, unlike the module's NULL-safe active-user filter. These omissions make subscription totals internally inconsistent and can understate the reported entitlement-based revenue estimate.
- **Evidence:**

  ```typescript
  // backend/src/admin/admin.service.ts:35
  const EXCLUDE_INTERNAL_SQL =
    '(u.email IS NULL OR (u.email NOT IN (:...internalEmails) AND u.email NOT ILIKE :internalDomain))';
  const EXCLUDE_INTERNAL_PARAMS = {
    internalEmails: INTERNAL_EMAILS,
    internalDomain: `%@${INTERNAL_EMAIL_DOMAIN}`,
  
  // backend/src/admin/admin.service.ts:509
        .where('u.subscriptionTier = :premium', { premium: 'premium' })
        .andWhere(
          '(u.subscriptionExpiresAt IS NULL OR u.subscriptionExpiresAt > :now)',
          { now },
        )
        .andWhere('u.email NOT IN (:...testEmails)', { testEmails: TEST_EMAILS })
        .andWhere(
          '(u.subscriptionIsSandbox IS NULL OR u.subscriptionIsSandbox = false)',
        )
        .groupBy('u.subscriptionPlatform')
        .addGroupBy('u.subscriptionTier')
  
  // backend/src/admin/admin.service.ts:540
      let totalActive = 0;
      for (const row of subsRaw) {
        const plat = row.platform || 'web';
        const count = parseInt(row.count, 10);
        totalActive += count;
        if (byPlatform[plat]) {
          byPlatform[plat].active = count;
          const gross = count * premiumPrice;
          const net = gross * (1 - (commissions[plat] || 0));
          byPlatform[plat].revenue = Math.round(net * 100) / 100;
          byPlatform[plat].mrr = Math.round(net * 100) / 100;
  ```
- **Fix:** Accumulate all groups mapped to the same canonical platform and explicitly decide how unknown platforms appear. Make internal-account exclusion NULL-safe. Verify that overall and per-platform totals reconcile, and identify revenue estimates separately from actual billing-ledger revenue.

### [MEDIUM] Privileged admin actions do not emit audit events in the reviewed paths

- **File:** `backend/src/admin/admin.controller.ts:89`
- **Problem:** AdminController injects AuditService but uses it only to read logs. User-list access, error resolution, and announcement creation/publication/deletion do not pass an actor or emit an audit event, even though ADMIN_USER_VIEW and ADMIN_ERROR_RESOLVE exist in AuditAction. Synthetic error resolution, creation, and publication made zero audit calls. A global auditing layer could exist outside scope; no such guarantee is established by these controller/service paths.
- **Evidence:**

  ```typescript
  // backend/src/admin/admin.controller.ts:37
    constructor(
      private readonly adminService: AdminService,
      private readonly auditService: AuditService,
      private readonly announcementService: AnnouncementService,
      private readonly apiUsageService: ApiUsageService,
  
  // backend/src/admin/admin.controller.ts:89
    @Patch('error-logs/:id/resolve')
    resolveErrorLog(@Param('id', ParseUUIDPipe) id: string) {
      return this.adminService.resolveErrorLog(id);
    }
  
  // backend/src/admin/admin.controller.ts:147
    @Post('announcements')
    createAnnouncement(@Body() dto: CreateAnnouncementDto) {
      return this.announcementService.create(dto);
    }
  
  // backend/src/admin/admin.controller.ts:176
    @Delete('announcements/:id')
    removeAnnouncement(@Param('id', ParseUUIDPipe) id: string) {
      return this.announcementService.remove(id);
    }
  
    @Patch('announcements/:id/publish')
    publishAnnouncement(@Param('id', ParseUUIDPipe) id: string) {
      return this.announcementService.publish(id);
    }
  
    @Patch('announcements/:id/unpublish')
    unpublishAnnouncement(@Param('id', ParseUUIDPipe) id: string) {
      return this.announcementService.unpublish(id);
  
  // backend/src/admin/entities/audit-log.entity.ts:20
    ADMIN_USER_VIEW = 'ADMIN_USER_VIEW',
    ADMIN_ERROR_RESOLVE = 'ADMIN_ERROR_RESOLVE',
  ```
- **Fix:** Record the authenticated actor, target, action, and outcome for sensitive admin reads and mutations using a durable auditing mechanism. Make any global interception contract explicit and test its coverage; extend action types for announcement and collection operations as needed.

### [MEDIUM] Concurrent read/dismiss requests fail despite the unique receipt constraint

- **File:** `backend/src/admin/announcement.service.ts:268`
- **Problem:** markAsRead and dismiss perform a find-then-insert without an atomic conflict handler. Two requests can both see no receipt and then race on the userId/announcementId unique constraint. The database prevents duplicates, but one idempotent client action fails with a storage error. A barrier-controlled pair of markAsRead calls produced one success and one 23505 rejection. The same first-receipt race exists between read and dismiss.
- **Evidence:**

  ```typescript
  // backend/src/admin/announcement.service.ts:268
      const existing = await this.readRepo.findOne({
        where: { userId, announcementId },
      });
  
      if (existing) {
        // Already read, skip
        return;
      }
  
      await this.readRepo.save(this.readRepo.create({ userId, announcementId }));
      this.invalidateUnreadCountCache(userId);
  
  // backend/src/admin/announcement.service.ts:284
      const existing = await this.readRepo.findOne({
        where: { userId, announcementId },
      });
  
      if (existing) {
        existing.dismissedAt = new Date();
        await this.readRepo.save(existing);
      } else {
        await this.readRepo.save(
          this.readRepo.create({
            userId,
            announcementId,
            dismissedAt: new Date(),
          }),
        );
  
  // backend/src/admin/entities/announcement-read.entity.ts:14
  @Entity('announcement_reads')
  @Unique(['userId', 'announcementId'])
  @Index(['userId'])
  ```
- **Fix:** Use INSERT ON CONFLICT DO NOTHING for read receipts and an atomic upsert for dismissal, preserving the earliest read time and intended dismissal state. Await or reliably invalidate the unread cache after the committed operation.

### [MEDIUM] Announcement DTOs accept invalid stored-state transitions

- **File:** `backend/src/admin/dto/update-announcement.dto.ts:4`
- **Problem:** PartialType makes required JSONB fields optional in a way that also accepts explicit null; title:null and content:null passed installed class-validator even though the entity columns are non-null and readers index them as objects. Start/end dates are validated independently, so an end before the start also passes and is saved, producing an announcement that can never be active. Synthetic validation accepted both cases and the service saved the reversed interval.
- **Evidence:**

  ```typescript
  // backend/src/admin/dto/update-announcement.dto.ts:1
  import { PartialType } from '@nestjs/mapped-types';
  import { CreateAnnouncementDto } from './create-announcement.dto';
  
  export class UpdateAnnouncementDto extends PartialType(CreateAnnouncementDto) {}
  
  // backend/src/admin/dto/create-announcement.dto.ts:100
    @IsDateString()
    startDate: string;
  
    @IsDateString()
    @IsOptional()
    endDate?: string;
  
  // backend/src/admin/entities/announcement.entity.ts:50
    @Column({ type: 'jsonb' })
    title: Record<string, string>; // { ko: '...', en: '...', ... }
  
    @Column({ type: 'jsonb' })
    content: Record<string, string>;
  
  // backend/src/admin/announcement.service.ts:39
    async create(dto: CreateAnnouncementDto): Promise<Announcement> {
      const announcement = this.announcementRepo.create({
        ...dto,
        startDate: new Date(dto.startDate),
        endDate: dto.endDate ? new Date(dto.endDate) : null,
      });
      return this.announcementRepo.save(announcement);
  
  // backend/src/admin/announcement.service.ts:63
    async update(id: string, dto: UpdateAnnouncementDto): Promise<Announcement> {
      const announcement = await this.findOne(id);
      Object.assign(announcement, {
        ...dto,
        startDate: dto.startDate
          ? new Date(dto.startDate)
          : announcement.startDate,
        endDate:
          dto.endDate !== undefined
            ? dto.endDate
              ? new Date(dto.endDate)
              : null
            : announcement.endDate,
      });
      return this.announcementRepo.save(announcement);
  ```
- **Fix:** Distinguish omission from explicit null for non-null fields and validate the merged announcement state, including start/end ordering. Allow explicit null only for intentionally nullable fields such as endDate, and return a client validation error before persistence.

### [MEDIUM] The bounded announcement list loads the user's entire read history

- **File:** `backend/src/admin/announcement.service.ts:135`
- **Problem:** The visible announcement query is capped at 50, but the following readRepo.find loads every read/dismiss receipt ever created for the user without an announcement-ID restriction or pagination. A synthetic list call confirmed the receipt query filters only by userId. Work and response-mapping memory therefore grow with account history on every list refresh even though at most 50 receipts are needed.
- **Evidence:**

  ```typescript
  // backend/src/admin/announcement.service.ts:128
      qb.orderBy('a.priority', 'ASC') // critical first
        .addOrderBy('a.createdAt', 'DESC')
        .take(50);
  
      const announcements = await qb.getMany();
  
      // Get read/dismissed status for this user
      const readRecords = await this.readRepo.find({
        where: { userId },
        select: ['announcementId', 'readAt', 'dismissedAt'],
      });
      const readMap = new Map(readRecords.map((r) => [r.announcementId, r]));
  ```
- **Fix:** Fetch receipts only for the returned announcement IDs, or join the user's receipt while querying the limited active set. Keep the selected receipt data bounded independently of lifetime history.

### [MEDIUM] Daily active-user history is reconstructed from each user's latest login

- **File:** `backend/src/admin/admin.service.ts:225`
- **Problem:** dailyActiveByPlatform groups the current lastLoginAt and lastPlatform fields. When a user logs in on another day, that user moves to the new bucket and disappears from the previous day's historical count; a platform change similarly rewrites historical attribution. The headline queries also use login time even though getUsers recognizes lastActiveAt for ongoing-session activity. These queries cannot produce a stable history of daily active users from one latest-state row per user.
- **Evidence:**

  ```typescript
  // backend/src/admin/admin.service.ts:149
      const todayActive = await this.userRepository
        .createQueryBuilder('u')
        .where('u.lastLoginAt >= :today', { today })
        .andWhere(EXCLUDE_INTERNAL_SQL, EXCLUDE_INTERNAL_PARAMS)
        .getCount();
  
      const weekAgo = new Date();
      weekAgo.setDate(weekAgo.getDate() - 7);
  
      const weeklyActive = await this.userRepository
        .createQueryBuilder('u')
        .where('u.lastLoginAt >= :weekAgo', { weekAgo })
        .andWhere(EXCLUDE_INTERNAL_SQL, EXCLUDE_INTERNAL_PARAMS)
  
  // backend/src/admin/admin.service.ts:225
      // Daily active by platform (30 days)
      const dailyActiveByPlatform = await this.userRepository
        .createQueryBuilder('u')
        .select(
          "TO_CHAR(u.lastLoginAt AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD')",
          'date',
        )
        .addSelect(
          `SUM(CASE WHEN u.lastPlatform = 'web' THEN 1 ELSE 0 END)`,
          'web',
        )
        .addSelect(
          `SUM(CASE WHEN u.lastPlatform = 'ios' THEN 1 ELSE 0 END)`,
          'ios',
        )
        .addSelect(
          `SUM(CASE WHEN u.lastPlatform = 'android' THEN 1 ELSE 0 END)`,
          'android',
        )
        .where('u.lastLoginAt >= :thirtyDaysAgo', { thirtyDaysAgo })
        // Same internal/bot exclusion as DAU/WAU so the daily breakdown agrees with
        // the headline active counts (previously this query had no exclusion → its
        // per-day totals were inflated by the admin poll login).
        .andWhere(EXCLUDE_INTERNAL_SQL, EXCLUDE_INTERNAL_PARAMS)
        .groupBy("TO_CHAR(u.lastLoginAt AT TIME ZONE 'Asia/Seoul', 'YYYY-MM-DD')")
        .orderBy('date', 'ASC')
  
  // backend/src/admin/admin.service.ts:275
          'u.lastLoginAt',
          'u.lastActiveAt',
          'u.createdAt',
        ])
        // Order by recent activity (falls back to login, then signup) so users
        // with a live session surface at the top even without a full re-login.
        .orderBy('COALESCE(u.lastActiveAt, u.lastLoginAt, u.createdAt)', 'DESC');
  ```
- **Fix:** Define activity consistently and derive historical daily counts from dated activity events or per-user/per-day presence records. Use the latest activity timestamp only for current recency views, and keep historical platform attribution attached to the activity record.

### [MEDIUM] Platform active counts use a different user population from the headline counts

- **File:** `backend/src/admin/admin.service.ts:188`
- **Problem:** Headline daily/weekly active queries and the daily-platform history apply EXCLUDE_INTERNAL_SQL, but platformStats applies only lastPlatform IS NOT NULL. Internal accounts can therefore contribute to per-platform todayActive/weeklyActive while being absent from the headline totals. The captured query confirmed no internal-account predicate on that aggregation. The member-list filter also omits the bot-domain exclusion used by the active-user queries, despite its stated shared policy.
- **Evidence:**

  ```typescript
  // backend/src/admin/admin.service.ts:149
      const todayActive = await this.userRepository
        .createQueryBuilder('u')
        .where('u.lastLoginAt >= :today', { today })
        .andWhere(EXCLUDE_INTERNAL_SQL, EXCLUDE_INTERNAL_PARAMS)
        .getCount();
  
      const weekAgo = new Date();
      weekAgo.setDate(weekAgo.getDate() - 7);
  
      const weeklyActive = await this.userRepository
        .createQueryBuilder('u')
        .where('u.lastLoginAt >= :weekAgo', { weekAgo })
        .andWhere(EXCLUDE_INTERNAL_SQL, EXCLUDE_INTERNAL_PARAMS)
        .getCount();
  
  // backend/src/admin/admin.service.ts:188
      // Platform breakdown
      const platformStatsRaw = await this.userRepository
        .createQueryBuilder('u')
        .select('u.lastPlatform', 'platform')
        .addSelect('COUNT(*)', 'total')
        .addSelect(
          `SUM(CASE WHEN u.lastLoginAt >= :today THEN 1 ELSE 0 END)`,
          'todayActive',
        )
        .addSelect(
          `SUM(CASE WHEN u.lastLoginAt >= :weekAgo THEN 1 ELSE 0 END)`,
          'weeklyActive',
        )
        .where('u.lastPlatform IS NOT NULL')
        .setParameters({ today, weekAgo })
        .groupBy('u.lastPlatform')
        .getRawMany();
  
  // backend/src/admin/admin.service.ts:283
      // Exclude internal/bot accounts (see INTERNAL_EMAILS) so automated dashboard
      // logins don't dominate the "최근 접속" ordering or mask real user activity.
      qb.andWhere('(u.email IS NULL OR u.email NOT IN (:...internalEmails))', {
        internalEmails: INTERNAL_EMAILS,
      });
  ```
- **Fix:** Reuse the same eligibility policy for each active-user aggregate and member view that promises that population. Define all-user totals separately if they intentionally include internal accounts, and add a reconciliation check between headline and per-platform active counts.

### [MEDIUM] Error-pipeline health checks misclassify ordinary web client reports as server reports

- **File:** `backend/src/admin/admin.service.ts:80`
- **Problem:** The health check defines client reports as ios/android rows or a small screen-name allowlist. The JWT client-intake route also accepts web reports with arbitrary validated screens, so a valid web-client report with screen='Home' matches none of those conditions. It is then counted as server data by total-clientCount, potentially producing a false 'server rows but 0 client reports' outage warning. The table has no explicit source field to support the claimed independent pipeline comparison.
- **Evidence:**

  ```typescript
  // backend/src/admin/admin.service.ts:77
      // Client-reported rows come through POST /error-logs and carry an app
      // platform (ios/android) or the interceptor screen; server-filter rows are
      // tagged with "METHOD /path". Count the client contribution explicitly.
      const clientCount = await this.errorLogRepository
        .createQueryBuilder('el')
        .where('el.createdAt >= :since', { since })
        .andWhere(
          "(el.platform IN ('ios','android') OR el.screen = 'ApiInterceptor' OR el.screen LIKE 'ErrorBoundary%')",
        )
        .getCount();
  
      if (total === 0) {
        this.logger.warn(
          '[HealthCheck] error_logs: 0 entries in the last 24h — possible silent failure in the reporting pipeline',
        );
        return;
      }
  
      const serverCount = total - clientCount;
      if (clientCount === 0 && serverCount > 0) {
        this.logger.warn(
          `[HealthCheck] error_logs: ${serverCount} server rows but 0 client reports in 24h — possible one-sided client-reporting outage (check POST /error-logs contract)`,
  
  // backend/src/admin/admin.controller.ts:265
      const ua = req.headers['user-agent'] as string | undefined;
      return this.adminService.createErrorLog({
        errorMessage: dto.errorMessage,
        stackTrace: dto.stackTrace,
        screen: dto.screen,
        severity: dto.severity,
        deviceOS: dto.deviceOS,
        appVersion: dto.appVersion,
        userId: req.user?.userId,
        userEmail: req.user?.email,
        platform: detectPlatform(ua),
        userAgent: ua?.slice(0, 1000),
  
  // backend/src/admin/dto/create-error-log.dto.ts:95
    @IsOptional()
    @IsString()
    @MaxLength(200)
    screen?: string;
  ```
- **Fix:** Persist a server-assigned ingestion-source field for each trusted reporting path and aggregate by it. Do not infer provenance from client-controlled screen names or from device platform; make expected traffic/health criteria explicit.

### [MEDIUM] Large aggregation methods and duplicated policies increase maintenance risk

- **File:** `backend/src/admin/admin.service.ts:133`
- **Problem:** Five current admin methods exceed 50 source lines: getUserStats (131), getErrorLogStats (115), getSubscriptionStats (72), getActiveForUser (64), and getApiUsageSummary (110). Breadcrumb sanitization reaches five nested control-flow constructs. Time boundaries, audience predicates, internal-account exclusions, and provider aggregation are repeated with the concrete inconsistencies above; revenue assumptions are embedded as literal prices/fees. No reviewed file exceeds 800 lines. Measurements include signatures/decorators.
- **Evidence:**

  ```typescript
  // backend/src/admin/admin.service.ts:133
    async getUserStats(now: Date = new Date()) {
      const totalUsers = await this.userRepository.count();
  
      // KST midnight — container runs UTC, so a naive setHours(0,0,0,0) would
      // count from UTC midnight (= 09:00 KST), leaking yesterday's KST rows into
      // "오늘" during 00:00–09:00 KST.
      const today = kstMidnightUtc(now);
  
      const todaySignups = await this.userRepository
        .createQueryBuilder('u')
        .where('u.createdAt >= :today', { today })
        .getCount();
  
  // backend/src/admin/api-usage.service.ts:84
    async getApiUsageSummary(now: Date = new Date()): Promise<ApiUsageSummary> {
      // KST anchoring — the container runs UTC, so a naive local-time boundary
      // would key "today"/MTD off UTC midnight (= 09:00 KST) and roll the day/month
      // 9 hours late in Korea. All of these anchor to the Asia/Seoul calendar.
      const todayStart = kstMidnightUtc(now);
  
      const mtdStart = kstMonthStartUtc(now);
  
      // KST calendar parts (month is 1-based). JS Date months are 0-based, so we
      // pass kstMonth - 1 into Date.UTC to name the current month, and kstMonth - 2
      // for the previous month; Date.UTC normalizes year rollover (e.g. Jan → Dec).
      const { year: kstYear, month: kstMonth, day: kstDay } = kstParts(now);
  
      // Compare same-day MTD of previous month (e.g., Apr 9 MTD vs Mar 1-9), in KST.
      const prevMonthAnchor = new Date(Date.UTC(kstYear, kstMonth - 2, 1));
      const prevMonthStart = kstMonthStartUtc(prevMonthAnchor);
      // End of the same KST day-of-month a month earlier: take KST midnight of the
      // day *after* it, then step back 1ms. Date.UTC yields the calendar y/m/d we
      // then reinterpret at +09:00 (we only read the date fields, not the instant).
      const prevDayAfter = new Date(
  
  // backend/src/admin/admin.service.ts:522
      // Commission rates by platform
      const commissions: Record<string, number> = {
        web: 0.029, // Stripe: 2.9% + $0.30 (approximated to 2.9% for simplicity)
        ios: 0.15, // Apple: 15% (small business)
        android: 0.15, // Google: 15% (first $1M)
      };
  
      const premiumPrice = 3.99; // monthly price
  
  // backend/src/admin/dto/create-error-log.dto.ts:35
        const entries = Object.entries(b as Record<string, unknown>).slice(0, 20);
        const out: Record<string, unknown> = {};
        for (const [k, v] of entries) {
          const safeKey = String(k).slice(0, MAX_BREADCRUMB_KEY_LEN);
          if (typeof v === 'string') {
            out[safeKey] = v.slice(0, MAX_BREADCRUMB_VALUE_LEN);
          } else if (v == null || ['number', 'boolean'].includes(typeof v)) {
            out[safeKey] = v;
          } else {
            // Nested objects are stringified + truncated so the JSONB column
            // never receives an unbounded structure.
            try {
              out[safeKey] = JSON.stringify(v).slice(0, MAX_BREADCRUMB_VALUE_LEN);
            } catch {
              out[safeKey] = '[unserializable]';
  ```
- **Fix:** Extract shared, tested calendar/window, audience, population, and aggregation policies, and separate query construction from response shaping. Simplify breadcrumb normalization into bounded steps. Name/version business assumptions and configuration rather than embedding pricing and commission policy in the report method.

**Clean areas:** Every current AdminController route and all three proposed review routes inherit both JwtAuthGuard and AdminGuard; the supplied wiring does not create a public review-intake endpoint. User announcement/error-report routes deliberately use JWT authentication, and reporting identity comes from the authenticated request. Their throttle decorators are present; guard/throttler internals were not re-audited. Inspected query values are parameterized, including review filters/upserts; dynamic SQL fragments are built from fixed code. Review list limits are capped at 100, and active announcements at 50. The store-review migration declares the composite platform/external-ID uniqueness used by ON CONFLICT, and its down method drops the matching table. Fresh-install SQL does not create duplicate secondary indexes. Non-2xx ASC responses propagate from manual collection and are logged by cron. ASC credentials come from configuration; in-memory signing accepted real and escaped-newline PEM inputs and produced the expected 64-byte ES256 signature. Announcement receipt uniqueness and cascade relations are declared. Error resolution and missing-announcement checks inspect results directly; no confirmed dead lookup guard was found. External review text remains untrusted JSON content; without a renderer in scope, its preservation alone was not classified as proven XSS. All reviewed source and snapshot hashes remained unchanged.

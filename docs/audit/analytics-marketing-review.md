Reviewed all **21 non-spec TypeScript files** in `backend/src/analytics/` (9 files, 900 lines) and `backend/src/marketing/` (12 files, 2,263 lines), totaling **3,163 physical lines**. Found **21 findings: 0 CRITICAL, 12 HIGH, 7 MEDIUM, and 2 LOW**. The main risks are fabricated/replayed tracking, unsafe public-ingest validation and logging, lost event writes, unrestricted image-download destinations, duplicate marketing delivery, publication races and false success states, and acceptance of incomplete generated content. Review date: 2026-12-16.

**Scope and validation:** Every file below was inspected. Selected modules were transpiled and executed entirely in memory with synthetic inputs, real class-validator/class-transformer decorators, mocked repositories, deterministic clocks/randomness, mocked OpenAI/fetch/email clients, and a virtual filesystem. Tests covered anonymous replay, DTO/entity boundaries, guard declarations, lost writes, HTML/JSON-LD escaping, internal image URLs, cron dates, duplicate sends, persistence failures, and overlapping file updates. No live server, database, real network/email request, source change, or temporary test file was used. All 22 existing files in the two directories, including the unreviewed spec file, matched their pre-review hashes; pre-existing working-tree changes were preserved. Global guards/proxies, guard implementations, email transport, migrations, deployment layout, and callers outside these directories were not reviewed. Their behavior is not assumed when describing endpoint exposure or database enforcement.

**Files reviewed** (paths relative to `backend/src/`):

| File | Lines |
| --- | ---: |
| `analytics/affiliate.controller.ts` | 196 |
| `analytics/affiliate.service.ts` | 328 |
| `analytics/analytics.module.ts` | 15 |
| `analytics/dto/track-affiliate-click.dto.ts` | 87 |
| `analytics/dto/track-events.dto.ts` | 28 |
| `analytics/dto/update-conversion.dto.ts` | 13 |
| `analytics/entities/affiliate-click.entity.ts` | 150 |
| `analytics/entities/analytics-event.entity.ts` | 33 |
| `analytics/events.controller.ts` | 50 |
| `marketing/blog-manifest.ts` | 102 |
| `marketing/content.service.ts` | 349 |
| `marketing/entities/viral-post.entity.ts` | 106 |
| `marketing/html.templates.ts` | 349 |
| `marketing/image.types.ts` | 36 |
| `marketing/marketing.module.ts` | 35 |
| `marketing/marketing.scheduler.ts` | 289 |
| `marketing/naver-email.publisher.ts` | 225 |
| `marketing/pexels.service.ts` | 288 |
| `marketing/scenario.pool.ts` | 226 |
| `marketing/scenario.service.ts` | 53 |
| `marketing/self-blog.publisher.ts` | 205 |

## Analytics findings

### [HIGH] Anonymous tracking accepts replayed and fabricated affiliate attribution

- **File:** `backend/src/analytics/affiliate.service.ts:45`
- **Problem:** The optionally authenticated track endpoint inserts a new row for every submission. Provider, trackingId, affiliateUrl, metadata, and tripId are entirely client-supplied; there is no issued-click proof, replay key, provider/host pairing, or trip-visibility check. Two identical anonymous submissions in the mock returned different click IDs and produced two rows, including a caller-selected trip UUID and unrelated affiliate host. A known foreign trip ID can therefore receive fabricated click attribution, and repeated submissions inflate counts without any actual partner navigation. This is analytics poisoning, not a demonstrated read-IDOR or public conversion bypass. No endpoint-specific throttle appears in the scoped controllers; global throttler wiring is outside scope, and a global request limit would not authenticate the events.
- **Evidence:**

  `backend/src/analytics/affiliate.controller.ts:31`

  ```typescript
    @Post('track')
    @UseGuards(OptionalJwtAuthGuard)
    async trackClick(
      @Body() dto: TrackAffiliateClickDto,
      @Req() req: Request & { user?: { userId: string } },
    ) {
      const userId = req.user?.userId;
      const click = await this.affiliateService.trackClick(dto, userId, req);
  ```

  `backend/src/analytics/affiliate.service.ts:45`

  ```typescript
        const click = this.affiliateClickRepository.create({
          provider: dto.provider,
          destination: dto.destination,
          checkIn: dto.checkIn ? new Date(dto.checkIn) : undefined,
          checkOut: dto.checkOut ? new Date(dto.checkOut) : undefined,
          travelers: dto.travelers,
          trackingId: dto.trackingId,
          affiliateUrl: dto.affiliateUrl,
          referrer: dto.referrer,
          tripId: dto.tripId,
          userId: userId,
          metadata: dto.metadata,
  ```

  `backend/src/analytics/affiliate.service.ts:63`

  ```typescript
        const saved = await this.affiliateClickRepository.save(click);
  
        this.logger.log(
          `Tracked affiliate click: ${dto.provider} - ${dto.destination || 'N/A'}`,
        );
  
        return saved;
  ```

- **Fix:** Separate untrusted client telemetry from trusted affiliate attribution. Issue/validate signed click context tying together the allowed provider, destination host, and authorized trip context; add a per-event idempotency identifier and atomic uniqueness enforcement. Do not make the existing campaign/trip trackingId unique because legitimate clicks can share it. Apply an explicit public-ingest abuse budget and retain user identity exclusively from validated request context.

### [HIGH] Public tracking text can forge log lines and disclose submitted PII

- **File:** `backend/src/analytics/affiliate.service.ts:65`
- **Problem:** Provider and destination are logged verbatim after insertion. Their DTOs allow arbitrary strings, including CR/LF and PII. A payload with destination `synthetic@example.test\n[ERROR] forged entry` passed real class-validator validation and reached the captured logger with the newline and email intact. A successful public request can therefore add attacker-chosen log text/line breaks and place submitted personal data into operational logs. Database length limits do not stop this short payload.
- **Evidence:**

  `backend/src/analytics/dto/track-affiliate-click.dto.ts:16`

  ```typescript
    @IsString()
    provider: string;
  
    /**
     * 여행 목적지
     * @example '도쿄'
     */
    @IsOptional()
    @IsString()
    destination?: string;
  ```

  `backend/src/analytics/affiliate.service.ts:65`

  ```typescript
        this.logger.log(
          `Tracked affiliate click: ${dto.provider} - ${dto.destination || 'N/A'}`,
        );
  ```

- **Fix:** Log bounded structured identifiers rather than raw destinations. Apply control-character sanitization and PII redaction at the logging boundary, with an allowed provider identifier. Keep any required location details in access-controlled analytics fields under a defined retention policy.

### [HIGH] Event persistence failures are silently acknowledged as successful ingestion

- **File:** `backend/src/analytics/events.controller.ts:46`
- **Problem:** The controller catches repository.save rejection with an empty handler and still completes the method decorated HTTP 204. With a repository mock that rejected every save, the call resolved normally, logged nothing, and offered no retry signal. Database outages, schema violations, and other save errors therefore lose telemetry while callers see the same outcome as a successful insert.
- **Evidence:**

  `backend/src/analytics/events.controller.ts:24`

  ```typescript
    @Post('events')
    @HttpCode(HttpStatus.NO_CONTENT)
    @UseGuards(OptionalJwtAuthGuard)
  ```

  `backend/src/analytics/events.controller.ts:36`

  ```typescript
      const entities = events.map((e) =>
        this.eventRepo.create({
          name: e.name,
          platform: e.properties?.platform as string,
          properties: e.properties,
          userId,
          clientTimestamp: e.timestamp,
        }),
      );
  
      await this.eventRepo.save(entities).catch(() => {
        // Best-effort — don't fail the request
      });
  ```

- **Fix:** Expose ingestion failure through a retriable response or durably enqueue accepted events before acknowledging them. If deliberate best-effort loss remains a product choice, make it observable with bounded failure metrics/logs and report accepted-versus-dropped counts through an explicit contract.

### [HIGH] Event validation admits values incompatible with its entity

- **File:** `backend/src/analytics/dto/track-events.dto.ts:11`
- **Problem:** Event names have no length/nonempty bound, properties has only IsOptional, and timestamp accepts any finite number rather than a safe integer timestamp. Real validation, including whitelist and forbidNonWhitelisted, accepted a 101-character name, object-valued properties.platform, timestamp 1.5, and a separate payload with string properties and timestamp 1e100. The entity declares name varchar(100), platform varchar(20), and clientTimestamp bigint. Invalid values can reject an entire batch or persist a nonsensical property shape; the controller then hides save errors as described above. The 100-event count cap does not validate individual event contents.
- **Evidence:**

  `backend/src/analytics/dto/track-events.dto.ts:11`

  ```typescript
  class EventPayloadDto {
    @IsString()
    name: string;
  
    @IsOptional()
    properties?: Record<string, any>;
  
    @IsNumber()
    timestamp: number;
  ```

  `backend/src/analytics/entities/analytics-event.entity.ts:16`

  ```typescript
    @Column({ type: 'varchar', length: 100 })
    name: string;
  
    @Column({ type: 'varchar', length: 20, nullable: true })
    platform?: string;
  
    @Column({ type: 'jsonb', nullable: true })
    properties?: Record<string, any>;
  
    @Column({ type: 'uuid', nullable: true })
    userId?: string;
  
    @Column({ type: 'bigint' })
    clientTimestamp: number;
  ```

  `backend/src/analytics/events.controller.ts:37`

  ```typescript
        this.eventRepo.create({
          name: e.name,
          platform: e.properties?.platform as string,
          properties: e.properties,
          userId,
          clientTimestamp: e.timestamp,
        }),
  ```

- **Fix:** Use a bounded event-name vocabulary or explicit nonempty/length limits, validate properties as an object with allowed bounded fields, and validate platform independently. Require a safe integer timestamp within the supported unit/range. Reject invalid items before constructing entities and define whether batches are atomic or return per-event outcomes.

### [HIGH] Affiliate DTOs do not enforce UUID, string, integer, or money column limits

- **File:** `backend/src/analytics/dto/track-affiliate-click.dto.ts:77`
- **Problem:** Validation accepts a non-UUID tripId, provider longer than 50 characters, destination longer than 255, trackingId longer than 100, travelers=2147483648, and checkout before check-in. Synthetic DTO checks accepted all of them. Conversion validation also accepted conversionValue=1e100 and commission=0.001 despite decimal(10,2) columns. These inputs exceed the declared persistence schema or produce rounded/inconsistent financial/date data instead of a clear boundary error; actual database migrations were not inspected or executed.
- **Evidence:**

  `backend/src/analytics/dto/track-affiliate-click.dto.ts:47`

  ```typescript
    @IsOptional()
    @IsInt()
    @Min(1)
    travelers?: number;
  
    /**
     * 추적 ID
     * @example 'trip_123'
     */
    @IsOptional()
    @IsString()
    trackingId?: string;
  ```

  `backend/src/analytics/dto/track-affiliate-click.dto.ts:77`

  ```typescript
    @IsOptional()
    @IsString()
    tripId?: string;
  
    /**
     * 추가 메타데이터
     */
    @IsOptional()
    @IsObject()
    metadata?: Record<string, any>;
  ```

  `backend/src/analytics/dto/update-conversion.dto.ts:3`

  ```typescript
  export class UpdateConversionDto {
    @IsOptional()
    @IsNumber()
    @Min(0)
    conversionValue?: number;
  
    @IsOptional()
    @IsNumber()
    @Min(0)
    commission?: number;
  ```

  `backend/src/analytics/entities/affiliate-click.entity.ts:107`

  ```typescript
    @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
    conversionValue?: number;
  
    /**
     * 커미션 금액 (USD)
     */
    @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
    commission?: number;
  ```

- **Fix:** Match DTO limits to every declared column: UUID validation for tripId, provider enum/nonempty limits, bounded destination/trackingId, and a realistic maximum traveler count. Validate chronological dates. Bound monetary values to decimal(10,2) capacity and enforce a deliberate two-decimal representation, preferably integer minor units at the boundary; reject excessive precision rather than relying on database rounding.

### [MEDIUM] Analytics retains full token-bearing URLs and arbitrary metadata

- **File:** `backend/src/analytics/affiliate.service.ts:52`
- **Problem:** affiliateUrl/referrer and metadata are copied directly into the click entity, while events.properties is also stored wholesale. There is no field allowlist or removal of query credentials. A synthetic referrer `https://example.test/reset?token=synthetic-secret` was saved unchanged, alongside the raw IP and user-agent. If clients send a current/referrer URL containing reset, OAuth, or session material, the analytics store becomes a second credential/PII repository; no consumer outside these modules was needed to demonstrate this write. User-deletion/purge behavior elsewhere was not reviewed.
- **Evidence:**

  `backend/src/analytics/affiliate.service.ts:51`

  ```typescript
          trackingId: dto.trackingId,
          affiliateUrl: dto.affiliateUrl,
          referrer: dto.referrer,
          tripId: dto.tripId,
          userId: userId,
          metadata: dto.metadata,
  
          // Request 정보 추출
          ipAddress: request ? this.extractIpAddress(request) : undefined,
          userAgent: request ? request.headers['user-agent'] : undefined,
  ```

  `backend/src/analytics/events.controller.ts:37`

  ```typescript
        this.eventRepo.create({
          name: e.name,
          platform: e.properties?.platform as string,
          properties: e.properties,
          userId,
          clientTimestamp: e.timestamp,
  ```

- **Fix:** Store normalized origin/path and explicitly allowed attribution parameters instead of complete URLs. Allowlist event/click metadata, strip credential-bearing fields, and minimize or pseudonymize network identifiers according to the intended analytics purpose. Define retention and deletion behavior for these records.

### [MEDIUM] Client-controlled forwarding headers override the recorded IP address

- **File:** `backend/src/analytics/affiliate.service.ts:319`
- **Problem:** The service directly trusts the first X-Forwarded-For value, then X-Real-IP, before the socket address. A mocked request with socket address 192.0.2.1 and caller header 203.0.113.99 stored the header value. Unless a separately configured trusted proxy always replaces these headers, attribution and IP-based fraud analysis can be spoofed. The function also accepts non-IP strings, potentially exceeding the varchar(50) column. Deployment proxy configuration is outside scope, so this is a conditional trust-boundary defect rather than a claim that production ingress forwards hostile headers.
- **Evidence:**

  ```typescript
    private extractIpAddress(request: Request): string {
      return (
        (request.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
        (request.headers['x-real-ip'] as string) ||
        request.connection?.remoteAddress ||
        request.socket?.remoteAddress ||
        'unknown'
  ```

- **Fix:** Use the framework's client-IP resolution with an explicit trusted-proxy configuration, then validate and normalize the result. Ignore forwarding headers from untrusted peers and ensure ingress strips/rebuilds them. Do not use raw client headers as an abuse-control identity.

### [MEDIUM] Reporting loads complete click histories into application memory

- **File:** `backend/src/analytics/affiliate.service.ts:117`
- **Problem:** Provider/daily/summary statistics fetch full AffiliateClick entities and aggregate them in memory, including URL, metadata, IP, and user-agent fields unnecessary for counts/sums. Stats can be requested without a date bound, and trip-click history has no limit or pagination (unlike my-clicks, which is capped at 100). As public tracking accumulates rows, dashboard queries and a user's trip history have unbounded transfer/memory/serialization cost. Inspection found set-based repository queries, not an N+1 pattern; the defect is unbounded materialization.
- **Evidence:**

  `backend/src/analytics/affiliate.service.ts:117`

  ```typescript
      const clicks = await this.affiliateClickRepository.find({
        where: whereClause,
      });
  
      // 제휴사별 그룹화
      const providerMap = new Map<string, AffiliateClick[]>();
      clicks.forEach((click) => {
        if (!providerMap.has(click.provider)) {
          providerMap.set(click.provider, []);
        }
        providerMap.get(click.provider)!.push(click);
  ```

  `backend/src/analytics/affiliate.service.ts:235`

  ```typescript
    async getTripClickHistory(
      tripId: string,
      userId: string,
    ): Promise<AffiliateClick[]> {
      return await this.affiliateClickRepository.find({
        where: { tripId, userId },
        order: { createdAt: 'DESC' },
      });
  ```

  `backend/src/analytics/affiliate.service.ts:260`

  ```typescript
      const clicks = await this.affiliateClickRepository.find({
        where: {
          createdAt: MoreThan(startDate),
        },
      });
  
      const totalClicks = clicks.length;
      const conversions = clicks.filter((c) => c.converted);
      const totalConversions = conversions.length;
  ```

- **Fix:** Compute counts, sums, and grouping in the database using parameterized aggregate queries, selecting only needed fields. Require bounded reporting windows and paginate trip history with a stable cursor and maximum page size. Preserve the existing userId predicate.

### [MEDIUM] An end-date-only filter is ignored and reporting windows are not validated

- **File:** `backend/src/analytics/affiliate.service.ts:111`
- **Problem:** getProviderStats applies an upper bound only when startDate is also supplied. A synthetic call with only endDate produced find({where:{}}), returning an all-time query instead of data ending at the requested date. Controller query strings are converted to Date without validity/order checks, and the summary days parameter is only parsed as an integer: days=-1 generated a lower bound in the future. These cases yield misleading empty/all-time statistics or database errors.
- **Evidence:**

  `backend/src/analytics/affiliate.service.ts:109`

  ```typescript
      const whereClause: Record<string, unknown> = {};
  
      if (startDate && endDate) {
        whereClause.createdAt = Between(startDate, endDate);
      } else if (startDate) {
        whereClause.createdAt = MoreThan(startDate);
      }
  
      const clicks = await this.affiliateClickRepository.find({
        where: whereClause,
      });
  ```

  `backend/src/analytics/affiliate.controller.ts:82`

  ```typescript
    async getProviderStats(
      @Query('startDate') startDate?: string,
      @Query('endDate') endDate?: string,
    ) {
      const start = startDate ? new Date(startDate) : undefined;
      const end = endDate ? new Date(endDate) : undefined;
  
      const stats = await this.affiliateService.getProviderStats(start, end);
  ```

  `backend/src/analytics/affiliate.controller.ts:139`

  ```typescript
    @Get('summary')
    @UseGuards(JwtAuthGuard, AdminGuard)
    async getSummaryStats(
      @Query('days', new DefaultValuePipe(30), ParseIntPipe) days: number,
    ) {
      const summary = await this.affiliateService.getSummaryStats(days);
  ```

- **Fix:** Validate date/time query DTOs, range ordering, and a positive maximum days window. Handle start-only, end-only, both, and neither explicitly, using the agreed inclusive/exclusive boundary semantics.

### [MEDIUM] Replaying a conversion overwrites its original conversion time

- **File:** `backend/src/analytics/affiliate.service.ts:94`
- **Problem:** Every call sets convertedAt to the current time and saves, even if the click is already converted and the supplied amounts are identical. Replaying an identical synthetic conversion one day later changed convertedAt by one day and issued a second save. The guarded endpoint is not publicly forgeable on the scoped declarations, and this implementation does not increment a revenue counter; the defect is non-idempotent conversion history and the absence of a source-event/version policy for repeated or stale updates.
- **Evidence:**

  ```typescript
      const click = await this.affiliateClickRepository.findOne({
        where: { id: clickId },
      });
  
      if (!click) {
        throw new Error('Affiliate click not found');
      }
  
      click.converted = true;
      click.convertedAt = new Date();
      click.conversionValue = conversionValue;
      click.commission = commission;
  
      return await this.affiliateClickRepository.save(click);
  ```

- **Fix:** Make the first conversion transition atomic and preserve its original timestamp on duplicate delivery. If amount corrections are supported, distinguish them from replay using a provider event ID/version and audit trail, with an explicit ordering rule for stale events.

### [LOW] Affiliate aggregate logic is duplicated across long methods

- **File:** `backend/src/analytics/affiliate.service.ts:105`
- **Problem:** AST inspection measured getProviderStats at 58 physical lines and getSummaryStats at 67. Provider, daily, and summary methods separately implement converted-row filtering, monetary Number coercion, and revenue/commission reductions. Repeating this policy increases the chance that a later currency, null-handling, or conversion-definition change produces inconsistent reports.
- **Evidence:**

  `backend/src/analytics/affiliate.service.ts:138`

  ```typescript
        const totalRevenue = providerClicks
          .filter((c) => c.converted && c.conversionValue)
          .reduce((sum, c) => sum + Number(c.conversionValue), 0);
  
        const totalCommission = providerClicks
          .filter((c) => c.converted && c.commission)
          .reduce((sum, c) => sum + Number(c.commission), 0);
  ```

  `backend/src/analytics/affiliate.service.ts:199`

  ```typescript
        const revenue = dayClicks
          .filter((c) => c.converted && c.conversionValue)
          .reduce((sum, c) => sum + Number(c.conversionValue), 0);
        const commission = dayClicks
          .filter((c) => c.converted && c.commission)
          .reduce((sum, c) => sum + Number(c.commission), 0);
  ```

- **Fix:** Centralize reporting definitions and shared monetary handling while moving bulk aggregation into focused parameterized database queries. Keep each endpoint's grouping/window logic explicit and independently testable.

## Marketing findings

### [HIGH] Pexels image URLs can direct server requests to internal or unrelated hosts

- **File:** `backend/src/marketing/pexels.service.ts:185`
- **Problem:** The search API destination is fixed, but image URLs from its JSON response pass only startsWith('http') before being fetched. Synthetic responses containing `http://127.0.0.1:8080/private`, a link-local metadata address, and `https://images.pexels.com.evil.test/file.jpg` all reached the mocked downloader and returned buffers. Fetch options do not restrict redirects, so validating only an initial URL would also be insufficient. This is an SSRF boundary if upstream response/redirect content is compromised or otherwise attacker-controlled; no direct public parameter-to-download path was found, and no real internal request was made.
- **Evidence:**

  `backend/src/marketing/pexels.service.ts:185`

  ```typescript
    private pickSrc(src: PexelsSrc): string {
      const candidates = [src.large, src.medium, src.landscape, src.original];
      for (const url of candidates) {
        if (typeof url === 'string' && url.startsWith('http')) {
          return url;
        }
      }
      return '';
  ```

  `backend/src/marketing/pexels.service.ts:237`

  ```typescript
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
      try {
        const res = await fetch(image.srcUrl, { signal: controller.signal });
        if (!res.ok) {
          this.logger.warn(`Pexels image download failed: HTTP ${res.status}`);
          return null;
        }
        const arrayBuffer = await res.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
  ```

- **Fix:** Parse URLs and require HTTPS plus exact approved image hosts, rejecting credentials and invalid ports. Enforce the destination policy for every redirect or disable automatic redirects, with appropriate private/link-local/loopback address protections at resolution/connection time. Keep outbound image access constrained by an egress policy as an additional control.

### [HIGH] Scenario lookup does not reserve a run before publishing or sending

- **File:** `backend/src/marketing/scenario.service.ts:44`
- **Problem:** The 30-day check reads recent keys, chooses a scenario, and returns without a reservation. The scheduler has no running flag/distributed lease or daily run key, and the entity declares ordinary indexes rather than a uniqueness/reservation constraint. Two concurrent synthetic generateNow calls with the same deterministic scenario both sent email and saved drafted rows. Multiple replicas can also run the cron independently and send different scenarios on the same day, which scenario-only dedup would not prevent. The random-selection fallback at scenario.pool.ts:224 can additionally return a recently used key after exhausting its attempts; a deterministic probe demonstrated that behavior.
- **Evidence:**

  `backend/src/marketing/scenario.service.ts:44`

  ```typescript
    async pickFreshScenario(days = DEFAULT_DEDUP_DAYS): Promise<Scenario> {
      const recentKeys = await this.recentlyUsedKeys(days);
      const scenario = selectScenario(recentKeys);
      this.logger.log(
        `Picked scenario: ${buildScenarioKey(scenario)} ` +
          `(recent keys in last ${days}d: ${recentKeys.size})`,
      );
      return scenario;
  ```

  `backend/src/marketing/marketing.scheduler.ts:99`

  ```typescript
      try {
        const scenario = await this.scenarioService.pickFreshScenario();
        const scenarioKey = buildScenarioKey(scenario);
  ```

  `backend/src/marketing/marketing.scheduler.ts:207`

  ```typescript
        content = await this.contentService.generate(scenario, 'naver_draft');
        await this.naverEmailPublisher.sendDraft(scenario, content, images);
        await this.persist({
          scenario,
          scenarioKey,
          channel: ViralPostChannel.NAVER_DRAFT,
          status: ViralPostStatus.DRAFTED,
          title: content.title,
          slug: null,
          url: null,
          naverEmailSent: true,
        });
  ```

  `backend/src/marketing/entities/viral-post.entity.ts:42`

  ```typescript
  @Entity('viral_posts')
  @Index(['scenarioKey', 'createdAt'])
  @Index(['createdAt'])
  export class ViralPost {
    @PrimaryGeneratedColumn('uuid')
    id: string;
  ```

- **Fix:** Atomically reserve a marketing run/day and each enabled channel before any external side effect, using a shared lease/unique run identity and an explicit 30-day scenario reservation. Use durable delivery state/outbox semantics and downstream idempotency where available; reconcile uncertain email delivery instead of blindly resending. If no fresh scenario is found, skip with an explicit reason rather than returning a recent one.

### [HIGH] Audit persistence failure still returns published/drafted success

- **File:** `backend/src/marketing/marketing.scheduler.ts:277`
- **Problem:** The scheduler's persist helper catches and logs repository failures but never signals them to its caller. Both channel methods then return a successful status even though their only durable audit/dedup record is absent. With repository.find succeeding and save always rejecting, two sequential runs sent two emails for the same scenario and both returned drafted. This is not an unlogged failure—the logger/error service are invoked—but the result contract conceals the loss of state required to prevent subsequent duplication.
- **Evidence:**

  `backend/src/marketing/marketing.scheduler.ts:208`

  ```typescript
        await this.naverEmailPublisher.sendDraft(scenario, content, images);
        await this.persist({
          scenario,
          scenarioKey,
          channel: ViralPostChannel.NAVER_DRAFT,
          status: ViralPostStatus.DRAFTED,
          title: content.title,
          slug: null,
          url: null,
          naverEmailSent: true,
        });
        return { status: ViralPostStatus.DRAFTED };
  ```

  `backend/src/marketing/marketing.scheduler.ts:276`

  ```typescript
        await this.viralPostRepository.save(row);
      } catch (error) {
        this.logger.error(
          `Failed to persist ViralPost row (${params.channel}): ${getErrorMessage(error)}`,
        );
        void this.errorLogService?.record({
          error,
          source: 'Cron dailyMarketing:persist',
          routeName: 'cron:daily-marketing',
          severity: 'error',
        });
  ```

- **Fix:** Treat reservation/audit storage as required for delivery coordination, checking it before sending/publishing. Propagate durable-state failure to the run result; distinguish external delivery completed, persistence failed, and outcome unknown. Preserve an idempotent reconciliation path so fixing the audit record does not repeat an already completed email or publish.

### [HIGH] Atomic rename does not make concurrent blog publication safe

- **File:** `backend/src/marketing/self-blog.publisher.ts:126`
- **Problem:** The index and sitemap are read-modify-write operations without synchronization; rename only makes each replacement indivisible. In a virtual filesystem with unique mocked timestamps, two different-slug publishes both fulfilled and both post files existed, but only one new card and one sitemap URL survived. The exists-then-write post guard also allowed two concurrent writes to the same slug, replacing the first content. Separately, temp names use only process.pid and millisecond Date.now: with a frozen millisecond, overlapping shared-file writes collided and one rename failed because the shared temp had already been moved. These contradict the claim that overlapping runs cannot corrupt/lossily update the shared artifacts.
- **Evidence:**

  `backend/src/marketing/self-blog.publisher.ts:97`

  ```typescript
      if (await this.fileExists(filePath)) {
        this.logger.warn(`Post already exists, skipping: ${filePath}`);
        return false;
      }
      // Self-blog embeds the Pexels-hosted src URL directly (no file saving) —
      // Pexels permits hotlinking, which keeps publishing simple/static.
      const html = renderBlogPostHtml(content, {
        siteUrl: this.siteUrl,
        adsenseClient: this.adsenseClient,
        images,
      });
      await this.atomicWrite(filePath, html);
  ```

  `backend/src/marketing/self-blog.publisher.ts:126`

  ```typescript
      const html = await fs.readFile(indexPath, 'utf8');
  
      if (html.includes(`href="/blog/${content.slug}"`)) {
        return false; // already present
      }
      const markerIndex = html.indexOf(INSERT_MARKER);
      if (markerIndex === -1) {
        this.logger.warn(
          `Marker ${INSERT_MARKER} not found in index.html, skipping card`,
        );
        return false;
      }
  
      const insertAt = markerIndex + INSERT_MARKER.length;
      const card = `\n${renderBlogCard(content)}`;
      const updated = html.slice(0, insertAt) + card + html.slice(insertAt);
      await this.atomicWrite(indexPath, updated);
  ```

  `backend/src/marketing/self-blog.publisher.ts:194`

  ```typescript
    /** Write to a temp file in the same dir then rename (atomic on same FS). */
    private async atomicWrite(filePath: string, data: string): Promise<void> {
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmpPath, data, 'utf8');
      try {
        await fs.rename(tmpPath, filePath);
      } catch (error) {
        await fs.rm(tmpPath, { force: true }).catch(() => undefined);
        throw error;
  ```

- **Fix:** Serialize shared index/sitemap updates across all publisher processes or build them from an authoritative manifest under a publication lock. Use exclusive no-clobber creation for posts, and unique exclusively created temporary files instead of pid-plus-millisecond names. Keep atomic replacement, but do not substitute it for locking/CAS of the whole read-modify-write operation.

### [HIGH] Different scenarios share a slug and are recorded as newly published content

- **File:** `backend/src/marketing/content.service.ts:336`
- **Problem:** The scenario key includes six dimensions, but the slug includes only destination, duration, and UTC date. Two scenarios differing in persona produced different dedup keys but the same slug. Sequential scheduler runs then skipped the existing file and recorded both as published with the same URL and different titles, because runSelfBlog ignores result.skipped. The second title/body never appeared in the blog. This creates false audit attribution and spends generation tokens on content that is discarded; the 30-day full-scenario dedup does not prevent the collision.
- **Evidence:**

  `backend/src/marketing/content.service.ts:336`

  ```typescript
    private buildSlug(scenario: Scenario): string {
      const dateKey = this.todayIso().replace(/-/g, '');
      return [
        'review',
        scenario.destinationSlug,
        `${scenario.durationDays}d`,
        dateKey,
      ].join('-');
  ```

  `backend/src/marketing/self-blog.publisher.ts:97`

  ```typescript
      if (await this.fileExists(filePath)) {
        this.logger.warn(`Post already exists, skipping: ${filePath}`);
        return false;
      }
  ```

  `backend/src/marketing/marketing.scheduler.ts:162`

  ```typescript
        content = await this.contentService.generate(scenario, 'self_blog');
        const result = await this.selfBlogPublisher.publish(content, images);
        await this.persist({
          scenario,
          scenarioKey,
          channel: ViralPostChannel.SELF_BLOG,
          status: ViralPostStatus.PUBLISHED,
          title: content.title,
          slug: content.slug,
          url: result.url,
          selfBlogPublished: true,
        });
        return { status: ViralPostStatus.PUBLISHED, url: result.url };
  ```

- **Fix:** Include a stable full-scenario/run identifier or hash in the slug, and persist that identity with the artifact. Handle the publisher's skipped/existing result explicitly: verify the existing artifact belongs to the same content identity and report it as already published, rather than attaching a new generated title/scenario to an old URL.

### [HIGH] Missing index/sitemap updates are treated as a completed publication

- **File:** `backend/src/marketing/self-blog.publisher.ts:78`
- **Problem:** Missing index.html, a missing insertion marker, or a missing/invalid sitemap returns false just like an already-present entry. publish still returns a URL, and the scheduler unconditionally persists PUBLISHED/selfBlogPublished=true. With an initially empty virtual directory, the test created a post and returned success with skipped=false despite having neither index nor sitemap. The entity defines PUBLISHED as HTML written plus index/sitemap updated, so the success status overstates completion and the scenario dedup can prevent a normal later run from repairing the omitted steps.
- **Evidence:**

  `backend/src/marketing/self-blog.publisher.ts:78`

  ```typescript
      const postWritten = await this.writePostHtml(filePath, content, images);
      const indexUpdated = await this.insertIndexCard(blogDir, content);
      const sitemapUpdated = await this.appendSitemapUrl(content.slug);
  
      const skipped = !postWritten && !indexUpdated && !sitemapUpdated;
      this.logger.log(
        `Self-blog publish ${content.slug}: post=${postWritten} ` +
          `index=${indexUpdated} sitemap=${sitemapUpdated}`,
      );
  
      return { url, filePath, skipped };
  ```

  `backend/src/marketing/self-blog.publisher.ts:121`

  ```typescript
      const indexPath = path.join(blogDir, 'index.html');
      if (!(await this.fileExists(indexPath))) {
        this.logger.warn(`index.html not found at ${indexPath}, skipping card`);
        return false;
      }
      const html = await fs.readFile(indexPath, 'utf8');
  
      if (html.includes(`href="/blog/${content.slug}"`)) {
        return false; // already present
      }
      const markerIndex = html.indexOf(INSERT_MARKER);
      if (markerIndex === -1) {
        this.logger.warn(
          `Marker ${INSERT_MARKER} not found in index.html, skipping card`,
        );
        return false;
  ```

  `backend/src/marketing/self-blog.publisher.ts:151`

  ```typescript
      const sitemapPath = this.sitemapPath;
      if (!(await this.fileExists(sitemapPath))) {
        this.logger.warn(
          `sitemap.xml not found at ${sitemapPath}, skipping sitemap update`,
        );
        return false;
      }
  ```

  `backend/src/marketing/marketing.scheduler.ts:164`

  ```typescript
        await this.persist({
          scenario,
          scenarioKey,
          channel: ViralPostChannel.SELF_BLOG,
          status: ViralPostStatus.PUBLISHED,
          title: content.title,
          slug: content.slug,
          url: result.url,
          selfBlogPublished: true,
        });
        return { status: ViralPostStatus.PUBLISHED, url: result.url };
  ```

- **Fix:** Preflight required publication artifacts/markers and return explicit per-step outcomes, distinguishing already complete from unavailable/failed. Mark the run complete only after all required artifacts are verified, and provide idempotent repair of partial publication independent of selecting a new scenario.

### [HIGH] Heading-only and length-truncated AI output can be published as a complete article

- **File:** `backend/src/marketing/content.service.ts:125`
- **Problem:** The completion finish_reason is ignored, and the body check only requires one normalized section. normalizeSections retains a heading even with no paragraphs. Synthetic generation accepted sections=[{heading:'Only heading',paragraphs:[]}] and produced only `<h2>Only heading</h2>`; a complete JSON object marked finish_reason='length' was also accepted. Such content can flow directly to the automated publisher and be recorded as successful. Invalid truncated JSON does throw, but parsing occurs outside the retry/breaker callback: the truncated-JSON mock made one API attempt despite the configured retry count.
- **Evidence:**

  `backend/src/marketing/content.service.ts:118`

  ```typescript
            const completion = await openai.chat.completions.create({
              model: this.model,
              messages,
              temperature: 0.8,
              max_tokens: 1800,
              response_format: { type: 'json_object' },
            });
            const text = completion.choices[0]?.message?.content;
            if (!text || text.trim() === '') {
              throw new Error('OpenAI returned empty content');
            }
            return text;
          },
          2,
          1000,
          `MarketingContent ${variant}`,
        ),
      );
  
      return this.parseAndValidate(content, scenario);
  ```

  `backend/src/marketing/content.service.ts:215`

  ```typescript
      const tags = this.normalizeTags(parsed.tags, scenario);
      const sections = this.normalizeSections(parsed.sections);
  
      if (sections.length === 0) {
        throw new Error('MARKETING_CONTENT_EMPTY_BODY');
      }
  
      const bodyHtml = this.renderBodyHtml(sections);
      const bodyPlain = this.renderBodyPlain(title, sections, tags);
      const slug = this.buildSlug(scenario);
  ```

  `backend/src/marketing/content.service.ts:274`

  ```typescript
        const heading =
          typeof section.heading === 'string' ? section.heading.trim() : '';
        const paragraphs = Array.isArray(section.paragraphs)
          ? section.paragraphs
              .filter(
                (p): p is string => typeof p === 'string' && p.trim() !== '',
              )
              .map((p) => p.trim())
          : [];
        if (heading === '' && paragraphs.length === 0) continue;
        sections.push({ heading, paragraphs });
      }
  ```

- **Fix:** Validate completion/refusal/finish status before accepting output and explicitly handle token-limit termination. Require meaningful paragraph content and a bounded schema/body size, not only section count. Perform output parsing/validation within the intended generation failure/retry accounting, with a bounded corrective retry strategy and no publish on incomplete content.

### [MEDIUM] Image downloads accept non-images and have no byte-size budget

- **File:** `backend/src/marketing/pexels.service.ts:245`
- **Problem:** The downloader buffers the entire response before any size/type check, and any nonempty body is accepted. Unsupported Content-Type falls back to the URL-derived extension, ultimately jpg. A mocked text/html response containing 'synthetic private non-image response' became a MarketingImage with ext=jpg; NaverEmailPublisher passes those same bytes into an image/jpeg attachment. Timeouts limit duration but do not cap bytes arriving within that duration. The class also has no finite upper bound on requested count, so safe configuration is relied upon externally.
- **Evidence:**

  `backend/src/marketing/pexels.service.ts:245`

  ```typescript
        const arrayBuffer = await res.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);
        if (buffer.length === 0) {
          return null;
        }
        const contentType = res.headers.get('content-type') ?? '';
        const ext = this.extFromContentType(contentType) || image.ext;
        return { ...image, buffer, ext };
  ```

  `backend/src/marketing/naver-email.publisher.ts:93`

  ```typescript
    private buildAttachments(
      images: readonly AttachableImage[],
    ): EmailAttachment[] {
      return images.map((img, i) => ({
        filename: `mytravel-photo-${i + 1}.${img.ext || 'jpg'}`,
        content: img.buffer,
        contentType: this.contentTypeFromExt(img.ext),
      }));
  ```

- **Fix:** Enforce a small count limit plus per-image and total-run byte budgets while streaming, aborting before oversized buffers are allocated. Require allowed image MIME types and verify file signatures/decodability; reject HTML/JSON/error pages instead of relabeling them JPEG. Derive attachment extension/MIME from validated content.

### [MEDIUM] The 08:00 KST job labels every scheduled post with the previous UTC date

- **File:** `backend/src/marketing/content.service.ts:346`
- **Problem:** The cron explicitly runs at 08:00 Asia/Seoul, which is 23:00 UTC on the previous date, but todayIso uses toISOString(). A synthetic cron-time clock of 2026-12-15T23:00:00Z yielded KST day 2026-12-16 while datePublished and slug used 2026-12-15. The prior-day value reaches blog metadata, JSON-LD, cards, and the email date. Separate clock reads for slug and datePublished can also disagree if generation crosses UTC midnight.
- **Evidence:**

  `backend/src/marketing/marketing.scheduler.ts:67`

  ```typescript
    @Cron('0 8 * * *', { timeZone: 'Asia/Seoul' })
    async handleDailyMarketing(): Promise<MarketingRunSummary> {
      return this.run();
  ```

  `backend/src/marketing/content.service.ts:224`

  ```typescript
      const slug = this.buildSlug(scenario);
      const datePublished = this.todayIso();
  ```

  `backend/src/marketing/content.service.ts:336`

  ```typescript
    private buildSlug(scenario: Scenario): string {
      const dateKey = this.todayIso().replace(/-/g, '');
      return [
        'review',
        scenario.destinationSlug,
        `${scenario.durationDays}d`,
        dateKey,
      ].join('-');
    }
  
    private todayIso(): string {
      return new Date().toISOString().slice(0, 10);
  ```

- **Fix:** Capture a single run timestamp and derive its publication calendar date in Asia/Seoul, then pass that date consistently into content, slug generation, run identity, HTML, and email rendering. Keep the cron's existing explicit timezone.

### [LOW] Long template/orchestration functions mix rendering, policy, and operational behavior

- **File:** `backend/src/marketing/html.templates.ts:103`
- **Problem:** AST inspection found renderBlogPostHtml at 215 physical lines, scheduler.run at 75, buildEmailHtml at 60, and buildMessages at 51. The large renderers are mostly literal HTML/CSS/prompt data, so their line counts should not be confused with deep control-flow complexity. However, channel orchestration duplicates generation/persist/error handling, while site/AdSense defaults and page chrome are embedded in multiple places, increasing review cost and policy drift risk. No scoped file exceeds 800 lines, and no function exceeded four nested control-flow levels in the AST measure.
- **Evidence:**

  `backend/src/marketing/marketing.scheduler.ts:128`

  ```typescript
        const selfBlog = selfBlogEnabled
          ? await this.runSelfBlog(scenario, scenarioKey, images)
          : { status: 'skipped' as const };
        const naver = naverEmailEnabled
          ? await this.runNaverDraft(scenario, scenarioKey, images)
          : { status: 'skipped' as const };
  
        this.logger.log(
          `Marketing run complete: self-blog=${selfBlog.status} naver=${naver.status}`,
        );
        return { ran: true, scenarioKey, selfBlog, naver };
  ```

  `backend/src/marketing/html.templates.ts:107`

  ```typescript
    const siteUrl = options.siteUrl ?? SITE_URL_DEFAULT;
    const adsenseClient = options.adsenseClient ?? ADSENSE_CLIENT_DEFAULT;
    const canonical = `${siteUrl}/blog/${content.slug}`;
  
    const title = escapeHtml(content.title);
    const metaDesc = escapeHtml(content.metaDescription);
    const dateLabel = formatDateLabel(content.datePublished);
    // content.bodyHtml already has every heading/paragraph escaped by the content
    // service (only structural <h2>/<p> tags are raw), so it is inserted as-is.
    const body = content.bodyHtml;
  ```

  `backend/src/marketing/self-blog.publisher.ts:54`

  ```typescript
    private get siteUrl(): string {
      return (
        this.configService.get<string>('marketing.siteUrl') ??
        'https://mytravel-planner.com'
      );
    }
  
    private get adsenseClient(): string {
      return (
        this.configService.get<string>('marketing.adsenseClient') ??
        'ca-pub-7330738950092177'
      );
  ```

- **Fix:** Extract reusable rendering fragments and typed configuration defaults, preserving explicit context-aware escaping. Keep publication state transitions in focused functions with shared failure/result handling, while leaving channel-specific semantics visible rather than hiding them behind a generic abstraction.

**Clean areas:** Conversion updates and all aggregate-stat endpoints declare both JWT and admin guards; personal and trip-click history include the requesting userId predicate. Explicit field mappings do not let tracking payloads assign the stored userId, converted flag, or commission. No scoped endpoint redirects to or fetches affiliateUrl, so accepting an unrelated URL was not reported as a demonstrated affiliate open redirect/SSRF. Repository filters use ORM parameters; no raw SQL injection path was found. The event DTO rejects batches over 100 items. Model headings/paragraphs, email copy, card text, photo credit text, and JSON-LD title/description escaped the synthetic HTML/script/control-character payloads; no model-text XSS was reproduced through the actual generation-to-rendering path. The Pexels search endpoint is fixed, absent keys/count zero avoid image requests, and a simulated 429 produced an observable warning with the intended text-only fallback. Email-send rejection propagated to a FAILED channel row. The master switch and missing-OpenAI-key checks stopped work, and cron declares Asia/Seoul explicitly (the separate publication-date bug is listed above). No marketing HTTP controller exists in scope; authentication on any external manual-trigger caller remains unverified. API credentials come from configuration, with no hardcoded API password/key found; the AdSense publisher ID is a public identifier. The static manifest's 64 blog and 20 guide entries contained safe slug characters and date-shaped literals; generated-manifest synchronization and external sitemap consumers were outside scope.

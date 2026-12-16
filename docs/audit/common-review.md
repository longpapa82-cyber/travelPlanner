Reviewed all 23 non-spec TypeScript files in `backend/src/common/` (2,843 physical lines). Found **24 findings: 0 CRITICAL, 12 HIGH, 11 MEDIUM, and 1 LOW**. The most consequential issues are credential/PII disclosure and quadratic work in diagnostic handling, broken shutdown ordering, concurrent breaker/quota behavior, geocoding failures disguised as absent results, invalid cached coordinates, and deletion of a successful image conversion. Review date: 2026-12-16.

**Validation and scope:** Inspected every file listed below and transpiled selected TypeScript modules in memory for synthetic tests. HTTP/DNS, repositories, caches, logging, timers, and image filesystem operations were mocked; Sharp decoded/encoded synthetic buffers only. Checked the installed Nest shutdown sequence without starting an application. Regex timing probes ran in isolated workers with a 1.5-second cutoff. No live server, database, or real network request was used, and no source was modified. Existing working-tree edits were preserved; hashes of all 35 existing files under common/ matched the pre-review baseline. Controllers/consumers, guard registration order, migrations, and modules outside common/ were not reviewed, so findings explicitly distinguish local behavior from unverified endpoint exposure.

**Files reviewed** (relative to `backend/src/common/`; specs excluded):

| File | Lines |
| --- | ---: |
| `cache.module.ts` | 49 |
| `email-domain.ts` | 132 |
| `entities/geocoding-cache.entity.ts` | 39 |
| `filters/all-exceptions.filter.ts` | 377 |
| `guards/admin-exempt-throttler.guard.ts` | 22 |
| `guards/dev-throttler.guard.ts` | 17 |
| `i18n.ts` | 839 |
| `image.service.ts` | 137 |
| `interceptors/response-envelope.interceptor.ts` | 56 |
| `kst.ts` | 62 |
| `lifecycle.service.ts` | 52 |
| `middleware/correlation-id.middleware.ts` | 30 |
| `services/error-log.service.ts` | 109 |
| `services/expected-flow-errors.ts` | 54 |
| `services/geocoding.service.ts` | 392 |
| `types/request.types.ts` | 25 |
| `utils/admin-check.ts` | 87 |
| `utils/file-validation.ts` | 28 |
| `utils/platform-detector.ts` | 30 |
| `utils/resilience.ts` | 138 |
| `utils/sanitize.ts` | 74 |
| `validators/is-after-date.validator.ts` | 38 |
| `validators/is-within-max-duration.validator.ts` | 56 |

### [HIGH] Credential redaction misses JSON secrets, authorization values, and valid JWTs

- **File:** `backend/src/common/utils/sanitize.ts:63`
- **Problem:** The credential pattern expects a colon/equal sign immediately after the key, so ordinary quoted JSON keys do not match. It consumes only the first word of an authorization value or quoted password. In-memory execution left `{"password":"Synthetic Secret","refresh_token":"opaque-refresh"}` unchanged; `Authorization: Bearer opaque-synthetic-token` became `Authorization=[redacted] opaque-synthetic-token`, and Basic credentials were similarly retained. A synthetic HMAC-signed JWT whose header JSON begins with whitespace passed JWT verification but remained unchanged because its encoded header does not start with `eyJ`. Both error-log writers rely on this helper, so these representations retain credentials in diagnostics.
- **Evidence:**

  ```typescript
  const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
  // key=value / key: value 형태의 민감 키. 값은 공백/따옴표/& 전까지.
  const SECRET_KV_RE =
    /\b(password|passwd|secret|token|access_token|refresh_token|api[-_]?key|authorization|auth)\b\s*[=:]\s*["']?([^\s"'&,}]+)/gi;
  
  export const maskPii = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return value as undefined;
    return value
      .replace(JWT_RE, '[jwt]')
      .replace(SECRET_KV_RE, (_m, key: string) => `${key}=[redacted]`)
      .replace(EMAIL_RE, (_m, first: string) => `${first}***@***`);
  ```

- **Fix:** Redact sensitive structured keys before serialization; support quoted keys and complete quoted values, and treat Authorization schemes plus credentials as one sensitive value. Recognize bounded compact-JWT candidates without assuming a particular JSON serialization prefix. Cover all demonstrated representations with regression cases without introducing unbounded regex backtracking.

### [HIGH] Operational logs receive raw URLs, error messages, and stacks before masking

- **File:** `backend/src/common/middleware/correlation-id.middleware.ts:23`
- **Problem:** The request logger records `originalUrl`, including query parameters, and the exception filter sends raw error messages/stacks to the logger. The later `maskPii` calls protect only selected database fields. A mocked request to `/auth/callback?code=synthetic-oauth-code&email=synthetic@example.test` produced a log containing both values; a thrown `Error('password=synthetic-secret')` also appeared unchanged in the log and stack. This leaks credentials/PII whenever they occur in URLs or exceptions, independently of whether the database masking succeeds. `utils/resilience.ts:50` likewise logs unredacted retry error messages.
- **Evidence:**

  `backend/src/common/middleware/correlation-id.middleware.ts:21`

  ```typescript
      res.on('finish', () => {
        const duration = Date.now() - start;
        this.logger.log(
          `${req.method} ${req.originalUrl} ${res.statusCode} ${duration}ms [${requestId}]`,
        );
  ```

  `backend/src/common/filters/all-exceptions.filter.ts:107`

  ```typescript
        this.logger.error(
          `Unhandled exception on ${request.method} ${request.url}: ${
            exception instanceof Error ? exception.message : String(exception)
          }`,
          exception instanceof Error ? exception.stack : undefined,
        );
  ```

- **Fix:** Centralize safe structured logging before every logger call: use a route/path without query strings, omit authorization/cookie/token fields, redact permitted free-text, strip control characters, and enforce length limits. Apply the same boundary to retry and persistence-failure logs.

### [HIGH] Email masking performs quadratic work on attacker-shaped text

- **File:** `backend/src/common/utils/sanitize.ts:60`
- **Problem:** The unanchored pattern greedily scans a possible local part, fails at `@`, then retries from each subsequent character. Isolated worker tests of the actual `maskPii` implementation on `a.repeat(n)` measured approximately 46 ms at 10,000 characters, 187 ms at 20,000, and 741 ms at 40,000; 80,000 exceeded the 1,500 ms cutoff and the worker was terminated. A dotted invalid domain showed similar growth. This is observed quadratic backtracking, not a claim of exponential behavior. The filter and shared writer pass entire error stacks to this synchronous helper, so a large error containing untrusted text can block the application's event loop; the 500-character message cap does not bound its stack.
- **Evidence:**

  `backend/src/common/utils/sanitize.ts:60`

  ```typescript
  const EMAIL_RE =
    /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  ```

  `backend/src/common/filters/all-exceptions.filter.ts:173`

  ```typescript
            errorMessage: maskPii(errorMessage.slice(0, 500)),
            errorName:
              exception instanceof Error
                ? exception.name?.slice(0, 100)
                : undefined,
            stackTrace:
              exception instanceof Error ? maskPii(exception.stack) : undefined,
  ```

  `backend/src/common/services/error-log.service.ts:69`

  ```typescript
        errorMessage: maskPii(extractMessage(err).slice(0, 500)),
        errorName: err instanceof Error ? err.name?.slice(0, 100) : undefined,
        stackTrace: err instanceof Error ? maskPii(err.stack) : undefined,
  ```

- **Fix:** Use a bounded, linear-time scanner/tokenizer or an equivalent redaction implementation with a demonstrated linear bound. Enforce explicit total message/stack limits before expensive processing, conservatively redact any token cut by a limit, and retain bounded adversarial timing tests.

### [HIGH] Truncating before redaction preserves JWT payloads at the limit

- **File:** `backend/src/common/services/error-log.service.ts:69`
- **Problem:** Both persistence paths slice a message to 500 characters before calling `maskPii`. If the cut lands at the JWT signature, the three-part JWT regex no longer matches. A synthetic standard JWT was fully replaced with `[jwt]` before slicing; with padding positioning its signature separator at character 500, the stored form retained the complete encoded payload, including its email claim. This exposes recoverable payload PII even though the truncated token is not a reusable complete credential. Email and quoted-secret boundaries can suffer the same ordering problem.
- **Evidence:**

  `backend/src/common/services/error-log.service.ts:68`

  ```typescript
        // E13: mask PII (email/JWT/credential kv) in free-text before persisting.
        errorMessage: maskPii(extractMessage(err).slice(0, 500)),
        errorName: err instanceof Error ? err.name?.slice(0, 100) : undefined,
        stackTrace: err instanceof Error ? maskPii(err.stack) : undefined,
  ```

  `backend/src/common/filters/all-exceptions.filter.ts:172`

  ```typescript
            // E13: mask PII (email/JWT/credential kv) in free-text before persist.
            errorMessage: maskPii(errorMessage.slice(0, 500)),
            errorName:
              exception instanceof Error
                ? exception.name?.slice(0, 100)
                : undefined,
            stackTrace:
              exception instanceof Error ? maskPii(exception.stack) : undefined,
  ```

- **Fix:** Redact complete bounded input before applying the storage-column limit. When a hard input cap is necessary, mask any partially retained sensitive token at the cutoff. Share this ordering between the filter and background writer and test cutoffs throughout each token segment.

### [HIGH] Production HTTP exceptions can return private messages and arbitrary diagnostic fields

- **File:** `backend/src/common/filters/all-exceptions.filter.ts:73`
- **Problem:** The filter preserves every nonstandard `HttpException` response property and returns its message unchanged unless it matches a small translation map. There is no production/5xx policy for excluding diagnostics. With `NODE_ENV=production`, a synthetic `InternalServerErrorException({message:'synthetic private message', stack:'synthetic stack', debug:{token:'opaque-secret'}})` exposed those fields in the response. Ordinary unhandled `Error` objects do receive a generic response, but wrapping an internal error as an HTTP exception bypasses that protection. This is a demonstrated filter boundary weakness; callers that attach real sensitive details were outside scope.
- **Evidence:**

  `backend/src/common/filters/all-exceptions.filter.ts:69`

  ```typescript
          message = body.message || exception.message;
          code = body.code;
          // Preserve any non-standard keys (resumeToken, user, ...) so V112
          // structured error payloads pass through unchanged.
          const {
            message: _m,
            code: _c,
            statusCode: _s,
            error: _e,
            ...rest
          } = body;
          extra = rest;
  ```

  `backend/src/common/filters/all-exceptions.filter.ts:208`

  ```typescript
      response.status(status).json({
        statusCode: status,
        error,
        message: Array.isArray(userFriendlyMessage)
          ? userFriendlyMessage
          : [userFriendlyMessage],
        ...(code ? { code } : {}),
        ...extra,
        timestamp: new Date().toISOString(),
        path: request.url,
      });
  ```

- **Fix:** Define explicit public error schemas and allowlist their auxiliary fields. Return a generic message for unexpected 5xx failures and keep stacks/internal details in safely redacted server diagnostics. Preserve intentional auth fields such as resume tokens only through their specific public error contract.

### [HIGH] The global filter throws while formatting valid HttpException object bodies

- **File:** `backend/src/common/filters/all-exceptions.filter.ts:69`
- **Problem:** The response-body assertion does not validate the runtime type of `message`. `HttpException` accepts an object response, so `{message:{detail:'bad'}}`, `{message:4}`, or `{message:['a',{}]}` reaches `s.toLowerCase()` and throws a new TypeError before `response.status(...).json(...)` is called. All three shapes were reproduced with real Nest exception instances and a mocked response. The catch-all error handler therefore fails to send its intended response for these inputs instead of safely handling the original error.
- **Evidence:**

  `backend/src/common/filters/all-exceptions.filter.ts:64`

  ```typescript
          const body = exceptionResponse as {
            message?: string | string[];
            code?: string;
            [key: string]: unknown;
          };
          message = body.message || exception.message;
          code = body.code;
  ```

  `backend/src/common/filters/all-exceptions.filter.ts:361`

  ```typescript
    private toUserFriendlyMessage(msg: string | string[]): string | string[] {
      const convert = (s: string): string => {
        const lower = s.toLowerCase().trim();
        return AllExceptionsFilter.MESSAGE_MAP[lower] || s;
      };
      if (Array.isArray(msg)) {
        return msg.map(convert);
      }
      return convert(msg);
  ```

- **Fix:** Normalize unknown response bodies into a bounded string/string-array representation, validating every array element. Use a generic fallback for unsupported structures and ensure diagnostic formatting cannot throw out of the global filter.

### [HIGH] Shutdown destroys the database before the advertised drain phase

- **File:** `backend/src/common/lifecycle.service.ts:44`
- **Problem:** Nest invokes module-destroy hooks before before-application-shutdown hooks. This service puts database destruction in the earlier hook and the shutdown flag/drain in the later one, reversing its documented phases. An in-memory call to the installed Nest application-context close routine with mocked hooks recorded `destroy DB` while `isShuttingDown` was still false, followed by the drain flag and delay. In-flight requests can therefore lose database access while health still appears ready.
- **Evidence:**

  `backend/src/common/lifecycle.service.ts:30`

  ```typescript
    async beforeApplicationShutdown(signal?: string) {
      this.logger.log(
        `Shutdown signal received: ${signal ?? 'unknown'} — starting connection drain`,
      );
      isShuttingDown = true;
  
      // Wait for in-flight requests to complete (Nginx polls health every 10-30s)
      await new Promise((resolve) => setTimeout(resolve, DRAIN_PERIOD_MS));
  ```

  `backend/src/common/lifecycle.service.ts:44`

  ```typescript
    async onModuleDestroy() {
      this.logger.log('Graceful shutdown: closing DB connections...');
  
      if (this.dataSource.isInitialized) {
        await this.dataSource.destroy();
        this.logger.log('DB connection pool closed');
  ```

- **Fix:** Move readiness withdrawal and draining into a phase that runs before any database teardown, accounting for TypeORM's own shutdown hooks. Close the database only after draining, avoid competing ownership of connection destruction, and verify actual Nest hook ordering with mocks.

### [HIGH] Circuit-breaker state races permit multiple probes and premature recovery

- **File:** `backend/src/common/utils/resilience.ts:91`
- **Problem:** The admission check handles only OPEN. Once one request changes it to HALF_OPEN, every concurrent request proceeds too, contradicting the documented single-probe policy. Three concurrent synthetic calls all entered their provider function in HALF_OPEN. Separately, a request started before another request opened the breaker later succeeded and unconditionally reset the breaker to CLOSED, bypassing the reset timeout. During an outage, this permits bursts against the failing dependency and lets stale outcomes override recovery state.
- **Evidence:**

  `backend/src/common/utils/resilience.ts:91`

  ```typescript
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (this.state === CircuitState.OPEN) {
        if (Date.now() - this.lastFailureTime >= this.resetTimeoutMs) {
          this.state = CircuitState.HALF_OPEN;
          logger.log(
            `Circuit ${this.name}: HALF_OPEN — testing with probe request`,
          );
        } else {
          throw new Error(
            `Circuit ${this.name} is OPEN — fast-fail (resets in ${Math.ceil((this.resetTimeoutMs - (Date.now() - this.lastFailureTime)) / 1000)}s)`,
          );
        }
      }
  
      try {
        const result = await fn();
        this.onSuccess();
  ```

  `backend/src/common/utils/resilience.ts:115`

  ```typescript
    private onSuccess() {
      if (this.state === CircuitState.HALF_OPEN) {
        logger.log(`Circuit ${this.name}: CLOSED — service recovered`);
      }
      this.failureCount = 0;
      this.state = CircuitState.CLOSED;
  ```

- **Fix:** Reserve a single half-open probe before starting it and reject/queue other callers until it settles. Associate outcomes with a breaker generation/state transition so requests from an older generation cannot close a newly opened breaker. Test overlapping success/failure and recovery probes.

### [HIGH] Geocoding batches suppress worker failures and return unattempted entries as no results

- **File:** `backend/src/common/services/geocoding.service.ts:181`
- **Problem:** A rejection terminates a worker, but `Promise.allSettled` results are ignored. The array was prefilled with null, so failed and never-attempted queries become indistinguishable from legitimate no-match results. With three queries and a cache mock that succeeded during phase one but rejected the workers' second lookups, the batch resolved to `[null,null,null]` after only five cache reads: the third query was never attempted by a worker. This can make downstream generation treat infrastructure failure as normal missing geodata.
- **Evidence:**

  `backend/src/common/services/geocoding.service.ts:158`

  ```typescript
      const results: (GeocodingResult | null)[] = new Array(capped.length).fill(
        null,
      );
  ```

  `backend/src/common/services/geocoding.service.ts:181`

  ```typescript
      const processNext = async (): Promise<void> => {
        while (cursor < uncachedIndices.length) {
          const idx = uncachedIndices[cursor++];
          results[idx] = await this.geocode(capped[idx]);
        }
      };
  
      const workers = Array.from(
        { length: Math.min(CONCURRENCY, uncachedIndices.length) },
        () => processNext(),
      );
      await Promise.allSettled(workers);
  
      return results;
  ```

- **Fix:** Handle failure per query so one exception cannot abandon the remaining queue. Return explicit success/no-match/failure outcomes or reject the batch according to its contract; inspect all settled results and surface failures rather than returning a successful null-filled array.

### [HIGH] The daily geocoding quota loses concurrent increments and fails open

- **File:** `backend/src/common/services/geocoding.service.ts:205`
- **Problem:** The quota is an asynchronous get/parse/set sequence, not an atomic reservation. Starting at 4,999, two concurrent synthetic checks both returned true and both stored 5,000, allowing two calls for one remaining slot and undercounting subsequent usage. Counter errors are silently accepted as well. Moreover, the configured Redis fallback in `cache.module.ts:31` switches this shared cache to a per-process, 100-entry memory cache; daily counters then cease to be shared/durable and can be evicted with cached geocoding results. These paths defeat the stated 5,000/day protection.
- **Evidence:**

  `backend/src/common/services/geocoding.service.ts:203`

  ```typescript
        const today = new Date().toISOString().split('T')[0];
        const counterKey = `geocoding:locationiq:daily:${today}`;
        const countStr = await this.cacheManager.get<string>(counterKey);
        const count = countStr ? parseInt(String(countStr), 10) : 0;
  
        if (count >= GeocodingService.LOCATIONIQ_DAILY_LIMIT) {
          this.logger.warn(
            `LocationIQ daily limit reached (${count}/${GeocodingService.LOCATIONIQ_DAILY_LIMIT}), using Google Maps fallback`,
          );
          return false;
  ```

  `backend/src/common/services/geocoding.service.ts:221`

  ```typescript
        // Increment counter (TTL: 25 hours to cover timezone differences)
        await this.cacheManager.set(
          counterKey,
          String(count + 1),
          25 * 60 * 60 * 1000,
        );
        return true;
      } catch {
        // On counter failure, allow the call (fail-open)
        return true;
  ```

  `backend/src/common/cache.module.ts:38`

  ```typescript
          // Fallback to in-memory cache
          logger.log('Using in-memory cache');
          return {
            ttl: 300000,
            max: 100,
          };
  ```

- **Fix:** Use an atomic shared reservation with expiry and limit enforcement, separate from evictable result caching. Define an observable degraded policy when the counter store fails (for example, deny LocationIQ or use a bounded fallback); do not silently replace a distributed quota with independent process-local counters.

### [HIGH] Unvalidated provider coordinates are returned and offered to the cache as successful results

- **File:** `backend/src/common/services/geocoding.service.ts:277`
- **Problem:** LocationIQ coordinates use permissive `parseFloat`; Google coordinates are copied without runtime type/range checks. A mocked LocationIQ response `{lat:'not-a-lat',lon:'999'}` returned a truthy success containing NaN and longitude 999, and the repository upsert mock received those same values. This suppresses provider fallback and can poison result caches; JSON serialization of NaN also produces null despite the numeric TypeScript interface. The entity's numeric columns declare no finite/range checks, although actual migrations were outside scope.
- **Evidence:**

  `backend/src/common/services/geocoding.service.ts:277`

  ```typescript
          return {
            latitude: parseFloat(lat),
            longitude: parseFloat(lon),
            source: 'locationiq',
            confidence: 0.9,
          };
  ```

  `backend/src/common/services/geocoding.service.ts:332`

  ```typescript
          return {
            latitude: loc.lat,
            longitude: loc.lng,
            source: 'google',
            confidence: 1.0,
          };
  ```

  `backend/src/common/entities/geocoding-cache.entity.ts:18`

  ```typescript
    @Column({ type: 'double precision' })
    latitude: number;
  
    @Column({ type: 'double precision' })
    longitude: number;
  
    @Column({ type: 'varchar', length: 20, default: 'google' })
    source: string;
  
    @Column({ type: 'real', default: 1.0 })
    confidence: number;
  ```

- **Fix:** Validate response schemas, require finite numeric coordinates, enforce latitude [-90,90] and longitude [-180,180], and reject partial numeric strings. Treat invalid provider/cached data as a provider/cache failure, attempt the defined fallback, and add matching database constraints through a separately reviewed migration.

### [HIGH] Equivalent upload paths cause deletion of the newly converted image

- **File:** `backend/src/common/image.service.ts:88`
- **Problem:** The output path is normalized by `join`, but the input/output equality test compares raw strings. In a virtual filesystem with real Sharp buffer decoding/encoding, `processUpload('./uploads/probe.webp')` wrote `uploads/probe.webp`, then unlinked `./uploads/probe.webp`—the same file—and returned a success URL whose file no longer existed. Relative paths and redundant path segments are accepted by this public method, so ordinary path spelling can destroy a successful upload.
- **Evidence:**

  `backend/src/common/image.service.ts:66`

  ```typescript
      const options = { ...DEFAULTS, ...opts };
      const { dir, name } = parse(filePath);
      const outputName = `${name}.webp`;
      const outputPath = join(dir, outputName);
  ```

  `backend/src/common/image.service.ts:84`

  ```typescript
        // Write the processed image
        writeFileSync(outputPath, inputBuffer);
  
        // Remove original file immediately to free disk space
        if (filePath !== outputPath && existsSync(filePath)) {
          unlinkSync(filePath);
        }
  
        const result: ProcessedImage = {
          url: this.toUrlPath(outputPath),
        };
  ```

- **Fix:** Canonicalize input and output paths before identity checks, enforce the intended upload-root contract, and use temporary output plus an atomic replacement strategy. Remove the original only when it is a distinct file and all required outputs are ready.

### [MEDIUM] Concurrent LocationIQ requests wake into the same rate-limit slot

- **File:** `backend/src/common/services/geocoding.service.ts:241`
- **Problem:** The limiter reads one shared timestamp, sleeps, and updates the timestamp only after waking; it does not reserve the next slot. Four concurrent calls with the previous call at the current mocked time all started their mocked HTTP request at exactly +500 ms. The batch's two-worker cap only bounds one batch, and concurrent batches/single requests share this race. The per-instance timestamp also provides no coordination across processes. Provider throttling and avoidable fallback calls can result despite the stated two-requests/second limit.
- **Evidence:**

  ```typescript
      // Rate limiting
      const now = Date.now();
      const waitMs =
        GeocodingService.LOCATIONIQ_RATE_MS - (now - this.lastLocationIQCall);
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      this.lastLocationIQCall = Date.now();
  ```

- **Fix:** Serialize slot reservations before awaiting, or use a token bucket/queue that enforces the actual provider-wide limit. If the limit applies across replicas, coordinate it in shared storage. Test concurrent batches and direct calls together.

### [MEDIUM] Cache failures break the advertised geocoding fallback chain

- **File:** `backend/src/common/services/geocoding.service.ts:90`
- **Problem:** A failed Redis read rejects before the DB/provider fallback starts. When a DB cache hit is available, failure to warm Redis is caught as a 'DB cache lookup failed' error and discards the valid DB result. Mocks demonstrated zero DB/provider calls after a Redis-read rejection and a null result after a valid DB hit plus Redis-set rejection with no provider keys. An optional cache outage thus becomes unavailable geodata or unnecessary outbound requests.
- **Evidence:**

  `backend/src/common/services/geocoding.service.ts:89`

  ```typescript
      // 1. Redis cache
      const cached = await this.cacheManager.get<GeocodingResult>(cacheKey);
      if (cached) {
        return cached;
      }
  
      // 2. DB cache
      try {
        const dbCached = await this.geocodingCacheRepo.findOne({
          where: { queryHash: hash },
        });
  ```

  `backend/src/common/services/geocoding.service.ts:107`

  ```typescript
          // Warm Redis cache from DB
          await this.cacheManager.set(
            cacheKey,
            result,
            GeocodingService.REDIS_TTL,
          );
          // Increment hit count (fire-and-forget)
          this.geocodingCacheRepo
            .increment({ queryHash: hash }, 'hitCount', 1)
            .catch(() => {});
          return result;
        }
      } catch (error) {
        this.logger.warn(
          `DB cache lookup failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
  ```

- **Fix:** Isolate cache reads and cache warming from the authoritative result path. Log bounded cache failures, continue to DB/providers after a cache-read failure, and return a valid DB result even if warming or hit-count accounting fails.

### [MEDIUM] Google API error statuses are silently reported as no geocoding match

- **File:** `backend/src/common/services/geocoding.service.ts:320`
- **Problem:** Only a nonempty results array is treated as success; all other HTTP-success bodies become null without checking the provider's application-level status. A synthetic `{status:'REQUEST_DENIED',error_message:'synthetic denied',results:[]}` response returned null, produced zero usage events, and emitted no failure log. Quota/configuration errors are therefore indistinguishable from a legitimate no-match response. The accounting path also omits completed no-result requests, so request counts understate outbound attempts; no assumption about which responses are billable is needed.
- **Evidence:**

  `backend/src/common/services/geocoding.service.ts:319`

  ```typescript
        const latencyMs = Date.now() - startTime;
        if (response.data?.results?.length > 0) {
          const loc = response.data.results[0].geometry.location;
          // Google Maps Geocoding: $5/1000 requests
          this.apiUsageService
            ?.logApiUsage({
              provider: 'google_maps',
              feature: 'geocoding',
              status: 'success',
  ```

  `backend/src/common/services/geocoding.service.ts:332`

  ```typescript
          return {
            latitude: loc.lat,
            longitude: loc.lng,
            source: 'google',
            confidence: 1.0,
          };
        }
        return null;
  ```

- **Fix:** Validate the provider status, distinguish legitimate zero results from denial/quota/provider failures, and expose the latter through the service's failure contract and redacted diagnostics. Record each outbound attempt and its outcome; determine cost separately from whether coordinates were found.

### [MEDIUM] Generic error classification defeats expected-cancellation exclusions

- **File:** `backend/src/common/filters/all-exceptions.filter.ts:103`
- **Problem:** The generic branch replaces the original error name with `InternalServerError` before passing it to `shouldLogError`, so the shared AbortError/CancelledError exclusions never see those names. A synthetic Error named AbortError was persisted with HTTP 500 despite being in `EXPECTED_FLOW_ERROR_NAMES`, consuming the real-server-error budget. A standard-shaped non-Nest `PayloadTooLargeError` with status/statusCode 413 was also converted to 500 because only the name BadRequestError receives special handling.
- **Evidence:**

  `backend/src/common/filters/all-exceptions.filter.ts:101`

  ```typescript
      } else {
        // Unknown/unhandled exceptions → 500
        status = HttpStatus.INTERNAL_SERVER_ERROR;
        message = 'An unexpected error occurred';
        error = 'InternalServerError';
  
        this.logger.error(
          `Unhandled exception on ${request.method} ${request.url}: ${
            exception instanceof Error ? exception.message : String(exception)
          }`,
          exception instanceof Error ? exception.stack : undefined,
        );
      }
  
      // Determine if this error should be logged
      const shouldLogError = this.shouldLogError(status, request.path, error);
  ```

  `backend/src/common/filters/all-exceptions.filter.ts:229`

  ```typescript
    private shouldLogError(status: number, path: string, error: string): boolean {
      // E05: single source of truth for expected-flow exclusion (shared with the
      // client-report controller) — was a local name Set that drifted from the
      // controller's message-substring list.
      if (isExpectedFlowErrorName(error)) return false;
  
      // Always log 5xx errors
      if (status >= 500) return true;
  ```

- **Fix:** Keep original error identity separate from the public response label and apply expected-flow exclusions to that identity. Recognize trusted framework/body-parser error classes and validated HTTP status values without blindly accepting arbitrary thrown fields. Test cancellation, malformed JSON, oversized payloads, and unknown failures independently.

### [MEDIUM] The standalone image signature check accepts non-images and truncated headers

- **File:** `backend/src/common/utils/file-validation.ts:3`
- **Problem:** The WebP check tests only `RIFF`, shared by other formats; PNG/GIF/JPEG checks also accept incomplete signatures without a complete decodable image. A virtual-file test accepted `RIFF0000WAVEfake`, a four-byte PNG prefix, and a three-byte JPEG prefix. Thus this helper cannot establish that an upload is an image. ImageService's separate Sharp decode/re-encode is stronger and mitigates paths that use it; this review does not establish an exploitable upload route outside common/. The helper also synchronously reads the entire file to inspect at most 12 bytes.
- **Evidence:**

  ```typescript
  const IMAGE_SIGNATURES: Array<{ ext: string; magic: number[] }> = [
    { ext: 'jpg', magic: [0xff, 0xd8, 0xff] },
    { ext: 'png', magic: [0x89, 0x50, 0x4e, 0x47] },
    { ext: 'gif', magic: [0x47, 0x49, 0x46, 0x38] },
    { ext: 'webp', magic: [0x52, 0x49, 0x46, 0x46] }, // RIFF header
  ];
  
  export function validateImageMagicBytes(filePath: string): boolean {
    try {
      const buffer = Buffer.alloc(12);
      const fd = readFileSync(filePath);
      fd.copy(buffer, 0, 0, Math.min(12, fd.length));
  
      const isValid = IMAGE_SIGNATURES.some(({ magic }) =>
        magic.every((byte, i) => buffer[i] === byte),
      );
  ```

- **Fix:** Check complete format signatures, including WEBP at RIFF bytes 8–11, minimum length, and valid decoding before treating an upload as an image. Route security-sensitive uploads through bounded decode/re-encode validation. Read only the required header bytes for preliminary checks and enforce independent byte/pixel limits.

### [MEDIUM] Mail-domain checks reject valid implicit-MX domains and accept null MX

- **File:** `backend/src/common/email-domain.ts:65`
- **Problem:** MX lookup ENODATA goes directly to a definitive rejection instead of trying address fallback. The fallback calls `dns.resolve(domain)` without a record type, checking A only despite promising A/AAAA. Conversely, any nonempty MX array is accepted, including an explicit null-MX entry. Offline DNS mocks reproduced all three: ENODATA plus an available A record was rejected with zero address lookups; an AAAA-only domain was rejected; and `{exchange:'',priority:0}` was accepted as `has_mx`. This violates the documented advisory policy of avoiding rejection of legitimate users.
- **Evidence:**

  `backend/src/common/email-domain.ts:64`

  ```typescript
    try {
      const mx = await withTimeout(dns.resolveMx(domain), DNS_TIMEOUT_MS);
      if (mx && mx.length > 0) {
        return { deliverable: true, reason: 'has_mx' };
      }
      // No MX record. Per RFC 5321, a domain with an A/AAAA record but no MX can
      // still receive mail (implicit MX). Fall back to an address lookup before
      // declaring the domain undeliverable.
      return await checkAddressFallback(domain);
    } catch (error) {
      return classifyDnsError(error, domain);
    }
  ```

  `backend/src/common/email-domain.ts:85`

  ```typescript
    try {
      const addrs = await withTimeout(dns.resolve(domain), DNS_TIMEOUT_MS);
      if (addrs && addrs.length > 0) {
        return { deliverable: true, reason: 'has_address_fallback' };
      }
      return { deliverable: false, reason: 'no_records' };
    } catch (error) {
      return classifyDnsError(error, domain);
  ```

  `backend/src/common/email-domain.ts:122`

  ```typescript
    // Conclusive: the domain (or its records) does not exist → reject.
    if (code === 'ENOTFOUND' || code === 'ENODATA') {
      return { deliverable: false, reason: 'no_records' };
    }
  ```

- **Fix:** Treat MX ENODATA as the trigger for implicit-MX address lookup, distinguish it from NXDOMAIN, and check both A and AAAA while preserving transient-error fail-open behavior. Reject explicit null MX and require a usable exchange before accepting MX delivery.

### [MEDIUM] Timeout and retry helpers can overlap operations that still have side effects

- **File:** `backend/src/common/utils/resilience.ts:15`
- **Problem:** `withTimeout` only rejects its wrapper; it neither cancels nor waits for the underlying operation. `withRetry` retries every error, including cancellation and permanent failures, without an idempotency/error-classification contract. With fake timers, a 100 ms operation wrapped in a 10 ms timeout and one retry reported failure while both attempts later completed their synthetic side effects. A synthetic AbortError was invoked three times with maxRetries=2. This proves unsafe composition for non-idempotent callers; no actual duplicate business operation outside common/ was asserted.
- **Evidence:**

  `backend/src/common/utils/resilience.ts:14`

  ```typescript
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`${label} timed out after ${ms}ms`));
      }, ms);
  
      promise
        .then((result) => {
          clearTimeout(timer);
          resolve(result);
        })
  ```

  `backend/src/common/utils/resilience.ts:42`

  ```typescript
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < maxRetries) {
          const delay = backoffMs * Math.pow(2, attempt);
          logger.warn(
            `${label} attempt ${attempt + 1}/${maxRetries + 1} failed, retrying in ${delay}ms: ${lastError.message}`,
          );
          await new Promise((r) => setTimeout(r, delay));
        }
  ```

- **Fix:** Accept a cancellable operation factory/AbortSignal, explicitly document that a timeout alone does not cancel work, and avoid retrying while an uncancelled prior attempt can still commit. Add a retry predicate that excludes cancellation/permanent errors, and require idempotency protection for operations with side effects.

### [MEDIUM] Response envelopes change native stream responses and double-wrap existing envelopes

- **File:** `backend/src/common/interceptors/response-envelope.interceptor.ts:42`
- **Problem:** The only bypass is `headersSent`, which is still false when Nest receives a newly returned StreamableFile. A real StreamableFile passed through the interceptor became a plain `{data,meta}` object, so the HTTP adapter can no longer identify it as a top-level stream response. An existing `{data,meta}` response was also nested inside another envelope. Both were reproduced with RxJS and a mocked context; whether any current controller returns these shapes was outside the permitted review scope.
- **Evidence:**

  ```typescript
      return next.handle().pipe(
        map((data: T) => {
          // Skip envelope for handlers using @Res() that already sent the response
          if (response.headersSent) return data as unknown as EnvelopeResponse<T>;
  
          return {
            data,
            meta: {
              timestamp: new Date().toISOString(),
              ...(requestId && { requestId }),
            },
          };
  ```

- **Fix:** Provide explicit opt-out metadata for streaming/download/already-enveloped handlers and preserve native StreamableFile responses. Use an explicit marker or contract for existing envelopes rather than guessing from any ordinary object's `data` property; verify response shape and stream behavior at the boundary.

### [MEDIUM] Language negotiation ignores quality values and the error filter forces Korean text

- **File:** `backend/src/common/i18n.ts:804`
- **Problem:** `parseLang` examines only the first entry and strips a region without parsing quality parameters or whitespace. Tests returned Korean for `en;q=1,fr;q=0.5` and `xx,en`, and French for `fr-CA;q=0.1,en;q=1` despite the higher English preference. Separately, the exception filter's literal message map converts recognized English errors to Korean without consulting the request language. Consequently, a properly selected English error such as 'Invalid credentials' still loses its language at the response boundary.
- **Evidence:**

  `backend/src/common/i18n.ts:802`

  ```typescript
  export function parseLang(acceptLanguage?: string): SupportedLang {
    if (!acceptLanguage) return 'ko';
    const lang = acceptLanguage.split(',')[0].split('-')[0].toLowerCase();
    const supported: SupportedLang[] = [
  ```

  `backend/src/common/i18n.ts:824`

  ```typescript
    return (supported.find((l) => l === lang) as SupportedLang) ?? 'ko';
  }
  ```

  `backend/src/common/filters/all-exceptions.filter.ts:295`

  ```typescript
      // Auth
      'incorrect password': '비밀번호가 올바르지 않습니다.',
      'invalid credentials': '이메일 또는 비밀번호가 올바르지 않습니다.',
      unauthorized: '인증이 필요합니다. 다시 로그인해주세요.',
      'authentication required': '인증이 필요합니다. 다시 로그인해주세요.',
      forbidden: '접근 권한이 없습니다.',
  ```

  `backend/src/common/filters/all-exceptions.filter.ts:361`

  ```typescript
    private toUserFriendlyMessage(msg: string | string[]): string | string[] {
      const convert = (s: string): string => {
        const lower = s.toLowerCase().trim();
        return AllExceptionsFilter.MESSAGE_MAP[lower] || s;
      };
      if (Array.isArray(msg)) {
        return msg.map(convert);
      }
      return convert(msg);
  ```

- **Fix:** Parse and rank Accept-Language entries, remove parameters, trim values, exclude q=0, and choose the best supported fallback. Translate public errors once using the selected language and stable error keys; remove the unconditional Korean conversion from the global filter.

### [MEDIUM] Duration validation counts elapsed 24-hour blocks rather than calendar days

- **File:** `backend/src/common/validators/is-within-max-duration.validator.ts:45`
- **Problem:** The validator promises an inclusive day count but accepts full ISO timestamps through `IsDateString` and uses ceil(elapsed milliseconds/24h)+1. Real class-validator execution with maxDays=2 rejected `2026-11-01T00:00:00-04:00` through `2026-11-02T00:00:00-05:00`: two calendar dates spanning a DST fallback become 25 hours and count as three days. Even different times on the same date can count as two. Date-only inputs passed normal boundary tests. This is a boundary-contract issue when offset-bearing timestamps are permitted, not a defect in the separate modern-KST helpers.
- **Evidence:**

  ```typescript
            if (!value || !startValue) return true;
  
            const start = new Date(startValue as string);
            const end = new Date(value as string);
            if (isNaN(start.getTime()) || isNaN(end.getTime())) return true;
  
            const numberOfDays =
              Math.ceil((end.getTime() - start.getTime()) / MS_PER_DAY) + 1;
            return numberOfDays <= max;
  ```

- **Fix:** If trip fields represent calendar dates, enforce a strict date-only format and compare calendar-day ordinals. If timestamps are required, specify the itinerary timezone and count dates in that zone instead of applying a fixed 24-hour ceiling. Preserve separate missing/invalid/start-order validation contracts.

### [MEDIUM] The background error writer cannot record undefined promise rejection reasons

- **File:** `backend/src/common/services/error-log.service.ts:43`
- **Problem:** `JSON.stringify(undefined)`, functions, and symbols returns undefined without throwing. `extractMessage` therefore violates its string return contract, and the following `.slice` throws before repository.save. In-memory calls with those three values returned false with zero saves; only the generic persistence-failure log remained. Promise rejection reasons can legitimately be undefined, so diagnostics for that failure category disappear even when the repository is healthy. The writer's explicit false return and fallback log were observed; this is not a claim that it falsely reports success.
- **Evidence:**

  `backend/src/common/services/error-log.service.ts:43`

  ```typescript
  function extractMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === 'string') return error;
    try {
      return JSON.stringify(error);
    } catch {
      return 'Unknown error';
    }
  ```

  `backend/src/common/services/error-log.service.ts:64`

  ```typescript
      const err = ctx.error;
      await dataSource.getRepository(ErrorLog).save({
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        // E13: mask PII (email/JWT/credential kv) in free-text before persisting.
        errorMessage: maskPii(extractMessage(err).slice(0, 500)),
        errorName: err instanceof Error ? err.name?.slice(0, 100) : undefined,
        stackTrace: err instanceof Error ? maskPii(err.stack) : undefined,
  ```

- **Fix:** Guarantee a string result with a fallback when serialization returns undefined, not only when serialization throws. Keep bounded handling for circular objects and non-Error rejections and verify that the original error record reaches the repository.

### [LOW] Long orchestration methods and duplicated error persistence make policy drift harder to prevent

- **File:** `backend/src/common/filters/all-exceptions.filter.ts:44`
- **Problem:** AST inspection found six functions/methods longer than 50 physical lines: filter.catch (176), filter.shouldLogError (55), ImageService.processUpload (60), geocode (65), geocodeViaLocationIQ (67), and geocodeViaGoogleMaps (54). The filter duplicates ErrorLog persistence instead of using the shared writer, spreading redaction/truncation/field policy across two implementations. i18n.ts is the only file over 800 lines (839), mostly translation data; that size is less concerning than the mixed responsibilities in the filter. No function exceeded four nested control-flow levels under the AST measure used.
- **Evidence:**

  `backend/src/common/filters/all-exceptions.filter.ts:167`

  ```typescript
        this.dataSource
          .getRepository(ErrorLog)
          .save({
            userId: jwtUser?.userId,
            userEmail: jwtUser?.email,
            // E13: mask PII (email/JWT/credential kv) in free-text before persist.
            errorMessage: maskPii(errorMessage.slice(0, 500)),
            errorName:
              exception instanceof Error
                ? exception.name?.slice(0, 100)
                : undefined,
            stackTrace:
              exception instanceof Error ? maskPii(exception.stack) : undefined,
  ```

  `backend/src/common/services/error-log.service.ts:64`

  ```typescript
      const err = ctx.error;
      await dataSource.getRepository(ErrorLog).save({
        userId: ctx.userId,
        userEmail: ctx.userEmail,
        // E13: mask PII (email/JWT/credential kv) in free-text before persisting.
        errorMessage: maskPii(extractMessage(err).slice(0, 500)),
        errorName: err instanceof Error ? err.name?.slice(0, 100) : undefined,
        stackTrace: err instanceof Error ? maskPii(err.stack) : undefined,
        severity: ctx.severity ?? 'error',
        platform: ctx.platform,
        screen: ctx.source.slice(0, 200),
        routeName: (ctx.routeName ?? ctx.source).slice(0, 150),
  ```

- **Fix:** Extract focused error classification, safe public serialization, and shared persistence policy, keeping request-specific rate budgets outside the writer. Separate geocoding cache/provider/quota responsibilities and image output cleanup. Consider separating translation data from negotiation logic while preserving complete locale coverage.

**Clean areas:** Exact, case-normalized allowlist membership in `isOperationalAdmin` resisted substring/suffix and empty-environment probes; `isSecurityAdmin` and the throttler exemption required the exact `admin` role. Operational and service-admin lists remained separate. The dev guard delegated for production, staging, and unset NODE_ENV, skipping only development/test; actual guard installation and identity provenance are outside scope. Geocoding uses fixed HTTPS provider endpoints and parameter values rather than caller-chosen URLs, and its query hash is a 128-bit SHA-256 prefix backed by a primary key; no practical hash collision or raw-SQL injection was found in scope. Modern KST midnight/month boundaries, including leap day and year rollover, passed. Basic email/standard-JWT redaction, HTML stripping, and ASCII-control sanitization passed their baseline probes. Date-only duration/order checks passed when composed with date validation. All 41 translation keys had all 17 locales and consistent interpolation placeholders. ImageService uses an actual decoder and an explicit allowed-format set. Separate 4xx/5xx error-log budgets and caught persistence rejections prevent one diagnostic class from automatically consuming the other's budget; unknown plain errors return a generic client response without their stack. These clean observations are bounded to the inspected helpers and do not negate the defects above.

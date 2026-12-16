Reviewed all **32 non-spec TypeScript files (8,366 lines)** under `backend/src/trips/`, covering controllers, services, DTOs, entities, helpers, commands, jobs, and scheduling. Found **34 findings: 0 CRITICAL, 23 HIGH, 11 MEDIUM, and 0 LOW**. The highest-priority issues concern cross-user disclosure, expired-share access, empty or truncated AI output reported as success, cancellation/quota consistency, lost concurrent updates, and destination-time calculations.

Validation used static inspection and in-memory execution of the reviewed TypeScript methods with synthetic inputs and mocked repositories/external services, plus installed class-validator, TypeORM query generation, and Luxon behavior. No live server, database, or external API was run. Source files were not changed. Application code outside this directory, migrations, global guards/pipes/rate-limit configuration, and separate expense modules were outside scope; spending fields within trip activities were reviewed. Deployment-dependent risks are identified as such rather than claimed as observed production incidents.

### [HIGH] Job-status polling does not authorize the job owner

- **File:** `backend/src/trips/trips.controller.ts:130`
- **Problem:** The authenticated polling endpoint passes only jobId to getJob(); neither layer checks the requesting user. Any authenticated user who obtains another user's job ID can read its owner ID, private trip ID, progress, and raw error message. The random ID makes guessing harder but is not an ownership check. This contrasts with cancelJob(), which checks userId. In-memory execution returned the owner's job data without any caller identity.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.controller.ts:130
    @Get('job-status/:jobId')
    getJobStatus(@Param('jobId') jobId: string) {
      return this.jobsService.getJob(jobId);
    }
  
  // backend/src/trips/jobs.service.ts:168
    getJob(jobId: string): JobData {
      const job = this.jobs.get(jobId);
      if (!job) {
        this.logger.warn(`Job not found: ${jobId}`);
        throw new NotFoundException(`Job not found: ${jobId}`);
      }
      return job;
  
  // backend/src/trips/jobs.service.ts:106
      if (job.userId && job.userId !== userId) {
        this.logger.warn(
          `User ${userId} attempted to cancel job ${jobId} owned by ${job.userId}`,
        );
        throw new ForbiddenException('Cannot cancel another user’s job');
  ```
- **Fix:** Pass CurrentUser('userId') into a public job-status method and require ownership before returning data. Return a dedicated status DTO that excludes the owner identifier, AbortController, and raw internal errors; retain a separate internal lookup for workers.

### [HIGH] Destination recommendations expose private itinerary content across users

- **File:** `backend/src/trips/services/analytics.service.ts:358`
- **Problem:** Any authenticated user can request destination recommendations. The service loads every recent trip without userId, isPublic, or consent filtering, then returns raw activity titles and preference values. There is no minimum group size: one private trip is enough to expose its appointment/activity titles to unrelated users. These titles are also incorporated into other users' AI prompts as traveler insights. A synthetic private trip's unique title was returned by the recommendations method.
- **Evidence:**

  ```typescript
  // backend/src/trips/analytics.controller.ts:60
    @Get('destination-recommendations')
    @UseGuards(JwtAuthGuard)
    @Throttle({ short: { ttl: 60000, limit: 40 } })
    async getDestinationRecommendations(
      @Query('destination') destination: string,
    ) {
      if (!destination?.trim()) {
        throw new BadRequestException('destination parameter is required');
      }
      return this.analyticsService.getDestinationRecommendations(destination);
  
  // backend/src/trips/services/analytics.service.ts:358
        const trips = await this.tripRepository.find({
          where: {
            createdAt: MoreThan(threeMonthsAgo),
          },
          relations: ['itineraries'],
        });
  
        // 해당 여행지 필터링 (부분 매칭)
        const relevantTrips = trips.filter(
          (trip) =>
            trip.destination.toLowerCase().includes(destination.toLowerCase()) ||
            destination.toLowerCase().includes(trip.destination.toLowerCase()),
  
  // backend/src/trips/services/analytics.service.ts:434
        // 인기 활동 (itinerary의 activities에서 추출)
        const allActivities: string[] = [];
        relevantTrips.forEach((trip) => {
          trip.itineraries?.forEach((itinerary) => {
            itinerary.activities?.forEach((activity) => {
              if (activity.title) {
                allActivities.push(activity.title);
              }
            });
          });
        });
        const activityCounts = this.countOccurrences(allActivities);
        const topActivities = Object.entries(activityCounts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([activity]) => activity);
  
  // backend/src/trips/services/ai.service.ts:934
        if (recommendations.topActivities.length > 0) {
          prompt += `\n- Popular activities: ${recommendations.topActivities.slice(0, 10).join(', ')}`;
  ```
- **Fix:** Build recommendations only from explicitly eligible public/consented content, with an appropriate minimum aggregation size. Do not expose verbatim private activity titles or use them as shared AI context. Treat any user-contributed recommendation text as untrusted prompt data.

### [HIGH] Expired share links remain readable through the ordinary trip-detail route

- **File:** `backend/src/trips/trips.service.ts:942`
- **Problem:** Generating a share link sets isPublic=true. getSharedTrip() checks shareExpiresAt, but findOne() falls back to any trip with the requested ID and isPublic=true without checking expiry. An unrelated authenticated user who knows the trip ID can therefore keep reading a trip after its share link expires; exports and duplication also use findOne(). The in-memory check returned an expired shared trip to an unrelated reader.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:942
      if (!trip) {
        // Allow read-only access to public trips (for social feed detail view)
        trip = await this.tripRepository.findOne({
          where: { id, isPublic: true },
          relations: ['itineraries'],
        });
        // Public trips without collaboration are view-only
        userRole = 'viewer';
  
  // backend/src/trips/trips.service.ts:1522
      // Update trip with share token
      trip.shareToken = shareToken;
      trip.isPublic = true;
      trip.shareExpiresAt = shareExpiresAt;
  
      await this.tripRepository.save(trip);
  
  // backend/src/trips/trips.service.ts:1548
        .where('trip.shareToken = :shareToken', { shareToken })
        .andWhere('trip.isPublic = :isPublic', { isPublic: true })
        // Database-level expiration check: only return non-expired shares
        .andWhere('(trip.shareExpiresAt IS NULL OR trip.shareExpiresAt > :now)', {
          now,
        })
  ```
- **Fix:** Separate discoverable public visibility from token-based sharing, or enforce the same expiry/visibility policy in every public-read path. Apply the policy consistently to detail, export, and duplication and project only fields appropriate for a public viewer.

### [HIGH] The full-trip AI path still saves empty itineraries as successful paid generation

- **File:** `backend/src/trips/services/ai.service.ts:568`
- **Problem:** For trips of up to seven days, an unconfigured OpenAI client, empty response, or schema-empty JSON such as {} returns empty day objects normally. Missing days are also filled with empty activities without a completeness check. TripsService then sets finalAiStatus='success', commits those days, and keeps the quota increment. The parallel path's completedDays===0 protection does not cover this path. In-memory execution reproduced a persisted success with zero activities and one quota unit charged.
- **Evidence:**

  ```typescript
  // backend/src/trips/services/ai.service.ts:568
      if (!this.openai) {
        this.logger.warn('OpenAI not configured, returning empty itineraries');
        return this.buildEmptyItineraries(tripContext, totalDays);
  
  // backend/src/trips/services/ai.service.ts:613
        if (!content) {
          this.logger.warn('OpenAI returned empty content for full trip');
          return this.buildEmptyItineraries(tripContext, totalDays);
  
  // backend/src/trips/services/ai.service.ts:641
        for (let i = 0; i < totalDays; i++) {
          const date = new Date(tripContext.startDate);
          date.setDate(date.getDate() + i);
          const dayData = daysData[i];
          const rawActivities = dayData
            ? dayData.activities || dayData.itinerary || []
            : [];
          const activities = this.formatActivities(rawActivities);
  
          itineraries.push({ dayNumber: i + 1, date, activities });
  
  // backend/src/trips/trips.service.ts:625
            // Combine AI results with weather data (in-memory only)
            for (const aiItinerary of aiItineraries) {
              itineraryData.push({
                tripId: savedTrip.id,
                date: aiItinerary.date,
                dayNumber: aiItinerary.dayNumber,
                activities: aiItinerary.activities,
                timezone: timezoneInfo?.timezoneId,
                timezoneOffset: timezoneInfo?.timezoneOffset,
                weather: weatherMap.get(aiItinerary.dayNumber) ?? undefined,
              });
            }
            finalAiStatus = 'success';
  ```
- **Fix:** Apply one post-generation invariant to every generation path before persistence: distinguish complete, partial, and failed output and reject total emptiness. Propagate a typed generation failure so the caller marks failure and performs the quota compensation. Keep intentionally empty manual trips as an explicit separate mode.

### [HIGH] Token-truncated AI responses are returned and counted as successful API calls

- **File:** `backend/src/trips/services/ai.service.ts:1060`
- **Problem:** finish_reason='length' only produces a warning and an error usage entry. streamCompletion() still returns the content and, when usage is present, records a success entry too. A truncated but parseable response can be accepted as incomplete itinerary data. If parsing fails, parsing is outside the withRetry callback, so that retry policy does not handle the parse/truncation failure. A synthetic length-terminated stream returned normally and recorded both error and success.
- **Evidence:**

  ```typescript
  // backend/src/trips/services/ai.service.ts:1060
      if (finishReason === 'length') {
        this.logger.warn(
          `AI ${label} truncated by max_tokens (${maxTokens}) — finish_reason=length, content length=${content.length}. Increase token budget for this day count.`,
        );
        this.apiUsageService
          .logApiUsage({
            provider: 'openai',
            feature: 'ai_trip',
            status: 'error',
            errorCode: `truncated_max_tokens_${maxTokens}`,
            latencyMs: Date.now() - startTime,
          })
          .catch(() => {});
      }
  
  // backend/src/trips/services/ai.service.ts:1085
        this.apiUsageService
          .logApiUsage({
            provider: 'openai',
            feature: 'ai_trip',
            status: 'success',
            inputTokens: usage.prompt_tokens,
            outputTokens: usage.completion_tokens,
            costUsd,
            latencyMs: elapsed,
          })
          .catch(() => {});
      }
  
      return content || null;
  
  // backend/src/trips/services/ai.service.ts:600
        const content = await this.openaiBreaker.run(() =>
          withRetry(
            () =>
              this.streamCompletion(
                `${SYSTEM_PROMPT_BASE}\n\nLanguage: ${langName}. Return a JSON multi-day itinerary with logical geographic flow.`,
                prompt,
                { maxTokens, label: `full ${totalDays}d trip`, signal },
              ),
            2,
            1000,
            'OpenAI full trip',
          ),
        );
        if (!content) {
          this.logger.warn('OpenAI returned empty content for full trip');
          return this.buildEmptyItineraries(tripContext, totalDays);
        }
  
        const parsed = JSON.parse(content) as {
  ```
- **Fix:** Treat length termination and other incomplete terminal states as generation failures before returning content. Retry with an adjusted budget or a smaller generation unit under a bounded policy. Validate structural completeness and record one accurate final outcome while retaining token/cost accounting.

### [HIGH] AI output is persisted without runtime schema validation

- **File:** `backend/src/trips/services/ai.service.ts:464`
- **Problem:** JSON.parse plus TypeScript assertions do not validate model output. formatActivities() accepts truthy non-string titles/locations, invalid times, out-of-range coordinates, negative costs, and non-finite numeric conversions. Those results flow directly into itinerary and template JSONB. Synthetic output with time='99:99', an object title, latitude=999, negative cost, and a NaN duration was accepted. Later helpers and calendar export assume valid strings/numbers, so malformed or prompt-influenced output can corrupt saved plans and break reads/exports.
- **Evidence:**

  ```typescript
  // backend/src/trips/services/ai.service.ts:464
    private formatActivities(rawActivities: RawAiActivity[]): ActivityDto[] {
      return rawActivities
        .filter((activity) => activity && typeof activity === 'object')
        .map((activity) => ({
          time: activity.time || '09:00',
          title: activity.title || activity.name || 'Activity',
          description: activity.description || '',
          location: activity.location || activity.place || '',
          latitude: activity.latitude ? Number(activity.latitude) : undefined,
          longitude: activity.longitude ? Number(activity.longitude) : undefined,
          estimatedDuration: Number(
            activity.estimatedDuration || activity.duration || 60,
          ),
          estimatedCost: Number(activity.estimatedCost || activity.cost || 0),
          type: activity.type || activity.category || 'sightseeing',
        }))
        .filter((activity) => activity.title && activity.location);
  
  // backend/src/trips/trips.service.ts:625
            // Combine AI results with weather data (in-memory only)
            for (const aiItinerary of aiItineraries) {
              itineraryData.push({
                tripId: savedTrip.id,
                date: aiItinerary.date,
                dayNumber: aiItinerary.dayNumber,
                activities: aiItinerary.activities,
                timezone: timezoneInfo?.timezoneId,
                timezoneOffset: timezoneInfo?.timezoneOffset,
                weather: weatherMap.get(aiItinerary.dayNumber) ?? undefined,
              });
  
  // backend/src/trips/trips.service.ts:704
          // Bulk-create itinerary entities and save
          const itineraries = itineraryData.map((data) =>
            phaseCRunner.manager.create(Itinerary, data),
          );
          await phaseCRunner.manager.save(itineraries);
  ```
- **Fix:** Validate generated days and activities with a strict runtime schema, including field types, bounded lengths, valid times/coordinates, finite nonnegative amounts, unique day numbers, and expected day coverage. Reject or explicitly repair invalid results before saving. Treat free-text preferences and prior-traveler content as untrusted input; prompt instructions alone are not validation.

### [HIGH] The async job reports completion when AI generation has explicitly failed

- **File:** `backend/src/trips/trips.controller.ts:173`
- **Problem:** TripsService's AI-error fallback marks aiStatus='failed', emits an error progress event, saves empty day cards, and still resolves with a trip. It later emits complete; startTripCreation() unconditionally overwrites the job with status='completed' and complete progress. Thus even failures correctly recognized by the service are disguised as success in the polling contract. A synthetic create() result with aiStatus='failed' produced a completed job with no failure indicator.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:667
            finalAiStatus = 'failed';
            progress$?.next({
              step: 'error',
              message: 'AI generation failed, creating empty itineraries',
            });
  
  // backend/src/trips/trips.service.ts:685
            // Fallback: Create empty itineraries — reuse weatherMap already fetched above
            itineraryData = buildEmptyItineraries(weatherMap);
  
  // backend/src/trips/trips.service.ts:805
      // Return trip with itineraries
      progress$?.next({ step: 'complete' });
      return this.findOne(userId, savedTrip.id);
  
  // backend/src/trips/trips.controller.ts:173
        this.jobsService.updateJob(jobId, {
          status: 'completed',
          tripId: trip.id,
          progress: { step: 'complete' },
        });
  ```
- **Fix:** Return a structured creation outcome containing generation status and any preserved fallback trip ID. Set a failed/partial job outcome when AI fails, and retain its user-safe error instead of overwriting it with complete. Make synchronous and polling APIs communicate the same outcome.

### [HIGH] Cancellation is lost before worker attachment and during the final save

- **File:** `backend/src/trips/trips.controller.ts:149`
- **Problem:** A pending job can be cancelled while it has no AbortController. Worker startup later attaches a fresh, un-aborted controller and overwrites cancelled with processing. At the other end, create() checks cancellation before Phase C but never checks it inside or after the final transaction; the worker then overwrites cancelled with completed. updateJob() permits arbitrary terminal-state transitions. In-memory checks reproduced both a cancelled pending job completing and a signal aborted during Phase C still returning success with quota charged.
- **Evidence:**

  ```typescript
  // backend/src/trips/jobs.service.ts:84
    attachAbortController(jobId: string, controller: AbortController): void {
      const job = this.jobs.get(jobId);
      if (!job) return;
      job.abortController = controller;
  
  // backend/src/trips/jobs.service.ts:122
      if (job.abortController && !job.abortController.signal.aborted) {
        job.abortController.abort();
      }
  
      job.status = 'cancelled';
      job.error = 'Cancelled by user';
      job.progress = { step: 'cancelled' };
  
  // backend/src/trips/jobs.service.ts:149
      Object.assign(job, updates, { updatedAt: new Date() });
  
  // backend/src/trips/trips.controller.ts:149
      const abortController = new AbortController();
      this.jobsService.attachAbortController(jobId, abortController);
  
      try {
        this.jobsService.updateJob(jobId, { status: 'processing' });
  
  // backend/src/trips/trips.controller.ts:173
        this.jobsService.updateJob(jobId, {
          status: 'completed',
          tripId: trip.id,
          progress: { step: 'complete' },
        });
  
  // backend/src/trips/trips.service.ts:690
        throwIfCancelled();
  
        // ────────────────────────────────────────────────────────────
        // Phase C: SHORT transaction — save itineraries + update trip
        // Uses a NEW connection from the pool, holds it for <2 seconds.
        // ────────────────────────────────────────────────────────────
        progress$?.next({ step: 'saving' });
        const savingStart = Date.now();
  
        const phaseCRunner = this.dataSource.createQueryRunner();
        await phaseCRunner.connect();
        await phaseCRunner.startTransaction();
  
  // backend/src/trips/trips.service.ts:717
          await phaseCRunner.commitTransaction();
  ```
- **Fix:** Use an explicit job state machine with conditional transitions. Reject worker startup for cancelled jobs or immediately abort an attached controller when cancellation already exists. Define the commit/cancel boundary, check cancellation before committing, and never overwrite a terminal cancelled state without a deliberate reconciled outcome. Keep trip status and quota compensation consistent with that outcome.

### [HIGH] The quota refund flag is committed before the refund succeeds

- **File:** `backend/src/trips/trips.service.ts:154`
- **Problem:** restoreAiQuota() first persists quotaRefunded=true and only afterwards reads the user and decrements the quota, outside a shared transaction. If either later step fails, the catch merely logs it; retries see the flag and exit permanently. The idempotency marker therefore records an attempted refund as a completed refund. A synthetic decrement failure left the flag true, and a second refund call never retried the decrement. Rechecking current admin status also does not establish whether Phase A actually charged this trip.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:154
        const result = await this.dataSource
          .createQueryBuilder()
          .update(Trip)
          .set({ quotaRefunded: true })
          .where('id = :tripId AND "quotaRefunded" = :prev', {
            tripId,
            prev: false,
          })
          .execute();
  
        if ((result.affected ?? 0) === 0) {
          // Either already refunded, or trip is gone. Either way, no-op.
          return;
  
  // backend/src/trips/trips.service.ts:174
        const userRow = await this.dataSource
          .createQueryBuilder()
          .select(['users.email', 'users.role'])
          .from('users', 'users')
          .where('users.id = :userId', { userId })
          .getRawOne<{ users_email: string; users_role: string }>();
        if (
          userRow &&
          isOperationalAdmin(userRow.users_email, userRow.users_role)
        ) {
          this.logger.log(
            `[QuotaSaga] trip=${tripId} user=${userId} — admin (env or role), skip decrement (Phase A had no increment)`,
          );
          return;
        }
  
        await this.subscriptionService.decrementAiTripCount(userId);
  
  // backend/src/trips/trips.service.ts:194
      } catch (err) {
        // Refund must never crash the request — at worst we log and the user
        // is over-charged in counter terms. Better than throwing on top of the
        // original failure that brought us here.
        this.logger.error(
          `[QuotaSaga] Refund failed for trip=${tripId} user=${userId}: ${getErrorMessage(err)}`,
        );
  ```
- **Fix:** Record whether and which quota period was charged in Phase A. Atomically apply the decrement and transition the refund record to completed in the same database transaction, or use a durable pending/completed compensation workflow with retries. Do not mark a refund complete before its effect succeeds.

### [HIGH] Process-local jobs cannot recover committed generation work after a restart

- **File:** `backend/src/trips/jobs.service.ts:48`
- **Problem:** Job state, ownership, and cancellation controllers live only in a process-local Map, while Phase A commits a generating trip and quota charge before the long external work. A process exit between phases loses both the worker and polling state; no recovery/reconciliation for those committed reservations exists in the reviewed module. With multiple application processes, polling/cancellation routed to another process also sees an unknown job. These are deployment/restart failure conditions, not live-server observations.
- **Evidence:**

  ```typescript
  // backend/src/trips/jobs.service.ts:45
  @Injectable()
  export class JobsService {
    private readonly logger = new Logger(JobsService.name);
    private jobs = new Map<string, JobData>();
  
    // 작업 TTL: 1시간 후 자동 삭제
    private readonly JOB_TTL = 60 * 60 * 1000;
  
  // backend/src/trips/jobs.service.ts:71
      this.jobs.set(jobId, job);
      this.scheduleCleanup(jobId);
  
      this.logger.log(`Job created: ${jobId} (user ${userId})`);
      return jobId;
  
  // backend/src/trips/trips.controller.ts:94
      // 비동기로 여행 생성 시작 (응답 반환 후 백그라운드 실행)
      // 즉시 jobId를 반환하고, 실제 생성은 백그라운드에서 진행
      setImmediate(() => {
        this.startTripCreation(jobId, userId, createTripDto, language);
      });
  
      return { jobId, status: 'pending' };
  
  // backend/src/trips/trips.service.ts:345
        // Create trip with aiStatus: 'generating' for AI mode
        // Trip is visible to frontend immediately after Phase A commit
        const trip = phaseARunner.manager.create(Trip, {
          userId,
          ...createTripDto,
          numberOfTravelers: safeTravelers,
          ...(isManualMode ? {} : { aiStatus: 'generating' }),
        });
  
        savedTrip = await phaseARunner.manager.save(trip);
  
        // Commit Phase A — quota and trip are now persisted
        await phaseARunner.commitTransaction();
  ```
- **Fix:** Persist job ownership and lifecycle in shared durable storage and execute work through a recoverable queue/worker model. Use idempotent phase transitions and reconcile stale generating trips and quota reservations after worker failure. Route cancellation through durable shared state rather than only an in-process controller.

### [HIGH] Transaction startup failures bypass QueryRunner release

- **File:** `backend/src/trips/trips.service.ts:245`
- **Problem:** Both Phase A and Phase C call connect() and startTransaction() before entering the try/finally that releases their QueryRunner. If transaction startup fails after a connection is acquired, release() is never reached, potentially leaking pool connections during an outage. Phase C's outer failure handler does not release its runner either. A synthetic startTransaction failure produced zero release calls.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:245
      const phaseARunner = this.dataSource.createQueryRunner();
      await phaseARunner.connect();
      await phaseARunner.startTransaction();
  
  // backend/src/trips/trips.service.ts:261
      try {
        // Check AI trip limit with row-level locking (prevents race conditions)
  
  // backend/src/trips/trips.service.ts:369
      } finally {
        await phaseARunner.release();
      }
  
  // backend/src/trips/trips.service.ts:699
        const phaseCRunner = this.dataSource.createQueryRunner();
        await phaseCRunner.connect();
        await phaseCRunner.startTransaction();
  
        try {
  
  // backend/src/trips/trips.service.ts:759
        } finally {
          await phaseCRunner.release();
        }
  ```
- **Fix:** Put connection acquisition and transaction startup inside an encompassing try/finally that always releases the runner. Roll back only when a transaction is active, and preserve the original error if cleanup also fails.

### [HIGH] Trip date patches can invert the range and leave itinerary dates inconsistent

- **File:** `backend/src/trips/trips.service.ts:1003`
- **Problem:** update() assigns the patch and saves without validating the merged start/end dates or reconciling child day cards. The DTO's cross-field annotation is on endDate; a startDate-only patch can therefore move the start beyond the existing end. Even a valid shift leaves itinerary dates/day numbers unchanged. The synthetic update persisted start=December 30, end=December 22, and a child dated December 20. These inconsistent dates affect status locks, exports, weather, and scheduling.
- **Evidence:**

  ```typescript
  // backend/src/trips/dto/update-trip.dto.ts:37
    @IsDateString()
    @IsOptional()
    startDate?: string;
  
    @IsDateString()
    @IsOptional()
    @IsAfterDate('startDate', {
      message: 'endDate must be on or after startDate',
    })
    endDate?: string;
  
  // backend/src/trips/trips.service.ts:1000
      // Check if trip can be modified
      this.canModifyTrip(trip);
  
      // Update trip
      Object.assign(trip, updateTripDto);
      await this.tripRepository.save(trip);
  
      return this.findOne(userId, id);
  
  // backend/src/trips/entities/itinerary.entity.ts:50
    @Column({ type: 'date' })
    date: Date;
  
    @Column({ type: 'int' })
    dayNumber: number;
  ```
- **Fix:** Validate the merged trip state, including inclusive duration and start<=end, before saving. Define how changing dates shifts/adds/removes itinerary days and refreshes date-dependent metadata, and apply the trip/itinerary changes atomically. Do not rely solely on validation of fields present in the patch.

### [HIGH] Concurrent itinerary edits overwrite one another's JSONB changes

- **File:** `backend/src/trips/trips.service.ts:1281`
- **Problem:** Activity add/update/delete/reorder and whole-day replacement all read an itinerary, modify its activities array in memory, and save the whole row without a version check, row lock, or conditional JSONB mutation. Concurrent editors can both succeed while the later save discards the other's changes. A barrier-controlled test adding two activities preserved only one addition. Related full-trip saves include loaded itineraries under cascade=true, expanding the risk of stale child data being written by unrelated updates/status changes.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:1232
      const itinerary = await this.itineraryRepository.findOne({
        where: { id: itineraryId, tripId },
      });
  
  // backend/src/trips/trips.service.ts:1281
      itinerary.activities = [...itinerary.activities, newActivity];
  
      // Sort activities by startTime to maintain chronological order
      itinerary.activities.sort((a, b) => {
        if (!a.time && !b.time) return 0;
        if (!a.time) return 1;
        if (!b.time) return -1;
        return a.time.localeCompare(b.time);
  
  // backend/src/trips/trips.service.ts:1295
      return this.itineraryRepository.save(itinerary);
  
  // backend/src/trips/trips.service.ts:1356
      const updatedActivity = {
        ...existingActivity,
        ...definedUpdates,
      };
  
      itinerary.activities[activityIndex] = updatedActivity;
  
  // backend/src/trips/trips.service.ts:1375
      return this.itineraryRepository.save(itinerary);
  
  // backend/src/trips/entities/trip.entity.ts:106
    @OneToMany(() => Itinerary, (itinerary) => itinerary.trip, {
      cascade: true,
    })
    itineraries: Itinerary[];
  ```
- **Fix:** Use optimistic version/ETag checks or transactionally locked mutations and return a conflict for stale edits. Prefer stable activity IDs over mutable array indices. Save only the intended fields when updating trip status/metadata rather than cascading an entire previously loaded itinerary graph.

### [HIGH] Trip duplication can leave a partially copied trip after an error

- **File:** `backend/src/trips/trips.service.ts:1051`
- **Problem:** duplicate() saves the new trip first and then saves each itinerary individually without a transaction. If a later day fails, the API rejects but leaves the new trip and earlier days persisted; retrying creates another copy. A synthetic failure on the second day left the trip and first day saved. This is also one serial write per day.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:1051
      const savedTrip = await this.tripRepository.save(newTrip);
  
      // Duplicate itineraries with shifted dates
      if (original.itineraries && original.itineraries.length > 0) {
        for (const itinerary of original.itineraries) {
  
  // backend/src/trips/trips.service.ts:1066
          const newItinerary = this.itineraryRepository.create({
            tripId: savedTrip.id,
            dayNumber: itinerary.dayNumber,
            date: newDate,
            activities: clonedActivities,
            notes: itinerary.notes,
            timezone: itinerary.timezone,
            timezoneOffset: itinerary.timezoneOffset,
          });
  
          await this.itineraryRepository.save(newItinerary);
  
  // backend/src/trips/trips.service.ts:1080
      return this.findOne(userId, savedTrip.id);
  ```
- **Fix:** Create the copied trip and all copied days in one short transaction, using a bulk itinerary save. Consider a request idempotency key for retries so ambiguous failures cannot create duplicate copies.

### [HIGH] Update DTOs accept malformed JSONB state that breaks downstream consumers

- **File:** `backend/src/trips/dto/update-trip.dto.ts:59`
- **Problem:** UpdateTripDto validates preferences only as an object, unlike the nested create DTO. A patch such as preferences.interests=123 passes validation and is persisted; analytics later spreads that value as an iterable, catches the resulting exception, and returns empty results for the entire dataset. IsOptional also permits null in activity fields and the activities array, despite downstream string/array assumptions and the non-null activities column. Installed class-validator accepted these synthetic malformed values; the malformed preference made getTravelTrends() return [].
- **Evidence:**

  ```typescript
  // backend/src/trips/dto/update-trip.dto.ts:59
    @IsObject()
    @IsOptional()
    preferences?: {
      budget?: string;
      travelStyle?: string;
      interests?: string[];
    };
  
  // backend/src/trips/dto/update-activity.dto.ts:15
    @IsOptional()
    @IsString()
    @Matches(/^([01]?\d|2[0-3]):[0-5]\d$/, {
      message: 'time must be in HH:MM format (00:00-23:59)',
    })
    time?: string;
  
    @IsOptional()
    @IsString()
    @MaxLength(200)
    @Transform(stripHtml)
    title?: string;
  
  // backend/src/trips/dto/update-itinerary.dto.ts:64
  export class UpdateItineraryDto {
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => ActivityDto)
    @IsOptional()
    activities?: ActivityDto[];
  
  // backend/src/trips/services/analytics.service.ts:232
          const allInterests: string[] = [];
          tripList.forEach((trip) => {
            if (trip.preferences?.interests) {
              allInterests.push(...trip.preferences.interests);
            }
          });
  
  // backend/src/trips/entities/itinerary.entity.ts:56
    @Column({ type: 'jsonb', default: [] })
    activities: Activity[];
  ```
- **Fix:** Reuse concrete nested preference/activity schemas for both creation and updates. Distinguish omitted values from explicit null and permit null only where the domain and column allow it. Validate the merged JSONB structure before persistence and bound array sizes and nested fields.

### [HIGH] Adding an activity silently discards accepted actual cost and currency

- **File:** `backend/src/trips/trips.service.ts:1269`
- **Problem:** AddActivityDto explicitly accepts actualCost and currency, and Activity stores both, but addActivity() omits them when constructing newActivity. The request succeeds while the user's entered spending and currency disappear. In-memory execution confirmed both fields were absent from the saved addition. getUserStats() then falls back to estimatedCost, so the loss changes spending reports.
- **Evidence:**

  ```typescript
  // backend/src/trips/dto/add-activity.dto.ts:59
    @IsOptional()
    @IsNumber()
    @Min(0)
    @Max(10000000)
    actualCost?: number;
  
    @IsOptional()
    @IsString()
    @MaxLength(10)
    currency?: string;
  
  // backend/src/trips/trips.service.ts:1269
      const newActivity = {
        time: addActivityDto.time,
        title: addActivityDto.title,
        description: addActivityDto.description,
        location: addActivityDto.location,
        latitude: addActivityDto.latitude,
        longitude: addActivityDto.longitude,
        estimatedDuration: addActivityDto.estimatedDuration,
        estimatedCost: addActivityDto.estimatedCost,
        type: addActivityDto.type || 'other',
      };
  
  // backend/src/trips/trips.service.ts:1635
              if (a.actualCost) totalSpent += Number(a.actualCost);
              else if (a.estimatedCost) totalSpent += Number(a.estimatedCost);
  ```
- **Fix:** Map all supported expense-related fields explicitly into the new activity and preserve zero-valued actual costs. Keep DTO, domain activity schema, persistence mapping, and reporting semantics aligned.

### [HIGH] Status and editability calculations depend on the server timezone

- **File:** `backend/src/trips/trip-status.scheduler.ts:174`
- **Problem:** Database date values are parsed with new Date(dateString), then converted to server-local midnight. In a negative-offset server zone, a date-only UTC-parsed value becomes the previous calendar day. The activity mutation checks separately interpret destination wall times as server-local timestamps and ignore the itinerary timezone. Synthetic execution on an America/Los_Angeles server marked a UTC July 10 one-day trip completed during July 10; a 20:00 activity already past in UTC+9 was considered future on a UTC server.
- **Evidence:**

  ```typescript
  // backend/src/trips/trip-status.scheduler.ts:164
      // Calculate today in destination timezone
      let today = new Date();
      if (timezoneOffset != null) {
        // Convert to destination time
        const localOffsetMinutes = today.getTimezoneOffset();
        const destOffsetMinutes = timezoneOffset * 60; // hours → minutes
        today = new Date(
          today.getTime() + (localOffsetMinutes + destOffsetMinutes) * 60 * 1000,
        );
      }
      today.setHours(0, 0, 0, 0);
  
      const start = new Date(startDate);
      start.setHours(0, 0, 0, 0);
  
      const end = new Date(endDate);
      end.setHours(0, 0, 0, 0);
  
  // backend/src/trips/helpers/trip-progress.helper.ts:36
    // 시간 제거 (날짜만 비교)
    const currentDateOnly = new Date(current.toDateString());
    const start = new Date(startDate.toDateString());
    const end = new Date(endDate.toDateString());
  
  // backend/src/trips/trips.service.ts:1212
    private isActivityInPast(activityTime: string): boolean {
      const now = new Date();
      const activityDateTime = new Date(activityTime);
      return activityDateTime < now;
  
  // backend/src/trips/trips.service.ts:1331
      const activityDateTime = `${updDateStr}T${existingActivity.time}`;
      this.canModifyActivity(trip, activityDateTime);
  
      // For ongoing trips with past activities, only allow marking as completed
      if (
        trip.status === TripStatus.ONGOING &&
        this.isActivityInPast(activityDateTime)
      ) {
  ```
- **Fix:** Treat SQL date columns as calendar dates rather than implicit UTC instants. Compare dates and activity instants in the destination's IANA timezone, using one shared implementation for status, completion, and editability. Avoid server-local setHours()/Date parsing for destination wall-clock values.

### [HIGH] Timezone caching reuses a DST offset for the wrong travel date

- **File:** `backend/src/trips/services/timezone.service.ts:154`
- **Problem:** The cache key contains only rounded coordinates, but the cached rawOffset+dstOffset came from one requested date and is reused for every date for 30 days. The method already computes a date-correct Luxon localTime but ignores its offset. Creation then copies the start-date numeric offset to every itinerary, and scheduling/completion use that fixed offset. A cached winter Paris entry returned offset=+1 for July while its own localTime was +02:00; trips spanning a DST transition have the same problem even without a cache hit.
- **Evidence:**

  ```typescript
  // backend/src/trips/services/timezone.service.ts:154
      const cacheKey = `tz:${latitude.toFixed(1)}:${longitude.toFixed(1)}`;
      const cached = await this.cacheManager.get<{
        timeZoneId: string;
        timeZoneName: string;
        rawOffset: number;
        dstOffset: number;
      }>(cacheKey);
  
      if (cached) {
        const targetTimestamp = timestamp || new Date();
        const localDateTime = DateTime.fromJSDate(targetTimestamp, {
          zone: cached.timeZoneId,
        });
        const totalOffset = cached.rawOffset + cached.dstOffset;
        return {
          timezone: cached.timeZoneName,
          timezoneId: cached.timeZoneId,
          timezoneOffset: totalOffset / 3600,
          localTime: localDateTime.toISO() ?? '',
  
  // backend/src/trips/services/timezone.service.ts:188
        const { timeZoneId, timeZoneName, rawOffset, dstOffset } = response.data;
  
        await this.cacheManager.set(
          cacheKey,
          { timeZoneId, timeZoneName, rawOffset, dstOffset },
          30 * 24 * 60 * 60 * 1000,
  
  // backend/src/trips/trips.service.ts:629
                date: aiItinerary.date,
                dayNumber: aiItinerary.dayNumber,
                activities: aiItinerary.activities,
                timezone: timezoneInfo?.timezoneId,
                timezoneOffset: timezoneInfo?.timezoneOffset,
                weather: weatherMap.get(aiItinerary.dayNumber) ?? undefined,
  
  // backend/src/trips/trip-status.scheduler.ts:243
      const timezoneOffset =
        trip.itineraries && trip.itineraries.length > 0
          ? trip.itineraries[0].timezoneOffset
          : undefined;
  
      const correctStatus = this.calculateTripStatus(
        trip.startDate,
        trip.endDate,
        timezoneOffset,
      );
  ```
- **Fix:** Cache the IANA zone identity and derive its offset for the relevant date/current instant with the timezone library. Use the zone, not a frozen start-date offset, for each itinerary and status/completion calculation.

### [HIGH] Weather outside the provider's forecast horizon is presented as real trip weather

- **File:** `backend/src/trips/services/weather.service.ts:257`
- **Problem:** The range method limits processing to the first five days of the trip, not to dates covered by the returned forecast. It always selects the closest forecast even if that timestamp is years away from the requested day. The single-date method has the same issue. Consequently, current weather is cached under future travel dates and fed into AI planning as that day's forecast. A synthetic 2026 forecast was assigned to all three days of a 2030 trip. Noon selection also uses the server zone instead of destination time.
- **Evidence:**

  ```typescript
  // backend/src/trips/services/weather.service.ts:257
      // OpenWeather free tier only provides 5-day forecasts
      const forecastableDays = Math.min(totalDays, 5);
  
  // backend/src/trips/services/weather.service.ts:312
          const date = new Date(start);
          date.setDate(date.getDate() + dayIndex);
          const targetDate = new Date(date);
          targetDate.setHours(12, 0, 0, 0);
          const targetTimestamp = targetDate.getTime() / 1000;
  
          // Find closest forecast to noon on target date
          let closestForecast = forecasts[0];
          let minDiff = Math.abs(forecasts[0].dt - targetTimestamp);
  
          for (const forecast of forecasts) {
            const diff = Math.abs(forecast.dt - targetTimestamp);
            if (diff < minDiff) {
              minDiff = diff;
              closestForecast = forecast;
            }
          }
  
  // backend/src/trips/services/weather.service.ts:341
          // Cache each day individually (6 hour TTL)
          const dateStr = date.toISOString().split('T')[0];
          const cacheKey = `weather:${latitude.toFixed(2)}:${longitude.toFixed(2)}:${dateStr}`;
          await this.cacheManager.set(cacheKey, weatherData, 6 * 60 * 60 * 1000);
  
          result.set(dayIndex + 1, weatherData);
  
  // backend/src/trips/services/ai.service.ts:414
      const weather = context.weatherByDay?.get(dayNumber);
      if (weather) {
        const rainWarning =
          (weather.precipitation ?? 0) >= 50
            ? ' ⚠️ HIGH RAIN CHANCE — use indoor venues (museums, galleries, covered markets)'
            : (weather.precipitation ?? 0) >= 30
              ? ' (some rain possible — include indoor backup options)'
              : '';
        prompt += `\n\nToday's Weather: ${weather.condition}, ${weather.temperature}°C${rainWarning}`;
        prompt += `\n- Adapt outdoor activities accordingly`;
  ```
- **Fix:** Only attach weather when the forecast covers the requested destination-local date and is within an explicit acceptable time distance. Return an unavailable value for out-of-horizon dates; never cache nearest-edge forecasts under unrelated dates. Select the representative forecast in the destination timezone.

### [HIGH] Departure reminders include the day after tomorrow

- **File:** `backend/src/trips/trip-status.scheduler.ts:212`
- **Problem:** The query uses SQL BETWEEN(tomorrow, dayAfter), whose upper bound is inclusive. Because startDate is a date column, both tomorrow and the day after tomorrow match. A day-after-tomorrow trip receives 'Departing Tomorrow!' early and can receive it again on the following daily run. The cron/date calculation also uses the host timezone rather than an explicit reminder timezone. In-memory SQL generation confirmed BETWEEN, and the synthetic sweep notified both dates.
- **Evidence:**

  ```typescript
  // backend/src/trips/trip-status.scheduler.ts:200
    @Cron('0 9 * * *')
    async handleDepartureReminders() {
      if (!this.notificationsService) return;
  
      try {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        tomorrow.setHours(0, 0, 0, 0);
  
        const dayAfter = new Date(tomorrow);
        dayAfter.setDate(dayAfter.getDate() + 1);
  
        const departingTrips = await this.tripRepository.find({
          where: {
            status: TripStatus.UPCOMING,
            startDate: Between(tomorrow, dayAfter),
          },
        });
  
  // backend/src/trips/trip-status.scheduler.ts:219
        for (const trip of departingTrips) {
          await this.notificationsService.create(
            trip.userId,
            NotificationType.TRIP_DEPARTURE,
            'Departing Tomorrow!',
            `Your trip to ${trip.destination} starts tomorrow. Are you ready?`,
            { tripId: trip.id, destination: trip.destination },
  
  // backend/src/trips/entities/trip.entity.ts:45
    @Column({ type: 'date' })
    startDate: Date;
  ```
- **Fix:** For a date column, match the intended calendar date exactly; for timestamps, use a half-open interval. Define the timezone used for reminders and add a durable deduplication key per trip/reminder/date so retries and multiple workers cannot resend the same notice.

### [HIGH] Read-triggered status changes bypass lifecycle notifications

- **File:** `backend/src/trips/trip-status.scheduler.ts:254`
- **Problem:** findOne()/findAll() call validateAndUpdateTripStatus(), which persists status changes without emitting the lifecycle notifications used by the cron path. Once a read has changed upcoming to ongoing, the later cron sees no transition and sends nothing. A synthetic read-triggered transition followed by the cron produced zero start notifications. Conversely, cron workers independently read old status and unconditionally save before notifying, with no atomic transition claim in this module; notifications can be attempted twice under concurrent sweeps.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:956
      // Validate and update trip status
      await this.tripStatusScheduler.validateAndUpdateTripStatus(trip);
  
  // backend/src/trips/trip-status.scheduler.ts:254
      if (trip.status !== correctStatus) {
        this.logger.log(
          `Updating trip ${trip.id} status from ${trip.status} to ${correctStatus}`,
        );
        trip.status = correctStatus;
        await this.tripRepository.save(trip);
        return true;
  
  // backend/src/trips/trip-status.scheduler.ts:70
          // Update if status changed
          if (trip.status !== correctStatus) {
            const oldStatus = trip.status;
            trip.status = correctStatus;
            await this.tripRepository.save(trip);
  
            // Track transition for logging
            if (
              oldStatus === TripStatus.UPCOMING &&
              correctStatus === TripStatus.ONGOING
            ) {
              upcomingToOngoing++;
  
              // Notify user that their trip has started
              if (this.notificationsService) {
                this.notificationsService
                  .create(
  ```
- **Fix:** Centralize transitions in one operation that conditionally updates the previous status and records a unique notification event in the same transaction. Let both read reconciliation and cron use that operation, with durable delivery/retry of the event instead of attaching notifications only to one caller.

### [HIGH] Calendar export mixes local start times with UTC-converted end times

- **File:** `backend/src/trips/trips.controller.ts:299`
- **Problem:** DTSTART is built directly from the itinerary date and activity wall time. DTEND is computed using server-local setHours() and then toISOString(), but its UTC marker is removed and no TZID is emitted. The result mixes two time bases within one event. On a synthetic Asia/Seoul server, a 09:00 activity lasting 60 minutes exported DTSTART=09:00 and DTEND=01:00 on the same date.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.controller.ts:299
          const [hours, minutes] = (activity.time || '09:00').split(':');
          const startTime = `${dateStr}T${hours.padStart(2, '0')}${minutes.padStart(2, '0')}00`;
          const dur = activity.estimatedDuration || 60;
          const startDt = new Date(parsedDate);
          startDt.setHours(parseInt(hours), parseInt(minutes), 0, 0);
          const endDt = new Date(startDt.getTime() + dur * 60000);
          const endTime = endDt.toISOString().replace(/[-:]/g, '').split('.')[0];
  
          lines.push(
            'BEGIN:VEVENT',
            `DTSTART:${startTime}`,
            `DTEND:${endTime}`,
  ```
- **Fix:** Construct both endpoints in the itinerary's destination timezone, then serialize them consistently as UTC values with Z or as local values with the same TZID. Validate times/durations before export and test across date boundaries and DST changes.

### [HIGH] Arbitrary recommendation keys trigger repeated full scans and unbounded cache growth

- **File:** `backend/src/trips/services/analytics.service.ts:350`
- **Problem:** The destination query is unrestricted apart from being nonblank. Each new value loads all recent trips plus their itineraries before filtering in memory, then stores a cache entry, including no-result fallbacks. The Map has no size limit or sweeping eviction: expired entries are deleted only if that same key is queried again. Different strings therefore force repeated dataset-sized work and permanently retain old keys within the process. A synthetic 25-key run followed by expiry and a new key retained 26 entries and performed 26 repository reads.
- **Evidence:**

  ```typescript
  // backend/src/trips/analytics.controller.ts:63
    async getDestinationRecommendations(
      @Query('destination') destination: string,
    ) {
      if (!destination?.trim()) {
        throw new BadRequestException('destination parameter is required');
      }
      return this.analyticsService.getDestinationRecommendations(destination);
  
  // backend/src/trips/services/analytics.service.ts:66
    private getCached<T>(key: string): T | undefined {
      const entry = this.cache.get(key);
      if (!entry) return undefined;
      if (Date.now() > entry.expiresAt) {
        this.cache.delete(key);
        return undefined;
      }
      return entry.value as T;
    }
  
    private setCached(key: string, value: unknown): void {
      this.cache.set(key, {
        value,
        expiresAt: Date.now() + AnalyticsService.CACHE_TTL_MS,
      });
  
  // backend/src/trips/services/analytics.service.ts:350
      const cacheKey = `destination-recommendations:${destination.toLowerCase().trim()}`;
      const cached = this.getCached<DestinationRecommendation>(cacheKey);
      if (cached) return cached;
  
      const threeMonthsAgo = new Date();
      threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
  
      try {
        const trips = await this.tripRepository.find({
          where: {
            createdAt: MoreThan(threeMonthsAgo),
          },
          relations: ['itineraries'],
        });
  
        // 해당 여행지 필터링 (부분 매칭)
        const relevantTrips = trips.filter(
          (trip) =>
            trip.destination.toLowerCase().includes(destination.toLowerCase()) ||
            destination.toLowerCase().includes(trip.destination.toLowerCase()),
  
  // backend/src/trips/services/analytics.service.ts:372
        if (relevantTrips.length === 0) {
          const fallback: DestinationRecommendation = {
            recommendedDuration: 5,
            recommendedTravelers: 2,
            bestMonths: [],
            topActivities: [],
          };
          this.setCached(cacheKey, fallback);
          return fallback;
  ```
- **Fix:** Validate and bound query length, normalize to a canonical destination, filter/aggregate in SQL over eligible rows, and avoid loading full itinerary graphs when unnecessary. Use a bounded cache with actual expiry eviction and coalesce concurrent misses. Keep query costs bounded independently of route throttling.

### [MEDIUM] Whole-itinerary replacement bypasses the past-activity edit restriction

- **File:** `backend/src/trips/trips.service.ts:1089`
- **Problem:** The individual update/delete activity methods prohibit changing past activities during ongoing trips, but updateItinerary() checks only trip-level completion and then replaces the entire activities array. An owner/editor can therefore rewrite or delete the same past activity through the bulk endpoint. A synthetic past-day update was rejected by updateActivity() and accepted by updateItinerary(). This is a domain-rule inconsistency, not a cross-user ownership bypass.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:1089
      // Verify trip access and write permission
      const trip = await this.findOne(userId, tripId);
      await this.canWriteTrip(trip, userId);
      this.canModifyTrip(trip);
  
      const itinerary = await this.itineraryRepository.findOne({
        where: { id: itineraryId, tripId },
      });
  
      if (!itinerary) {
        throw new NotFoundException('Itinerary not found');
      }
  
      Object.assign(itinerary, updateItineraryDto);
      return this.itineraryRepository.save(itinerary);
  
  // backend/src/trips/trips.service.ts:1334
      // For ongoing trips with past activities, only allow marking as completed
      if (
        trip.status === TripStatus.ONGOING &&
        this.isActivityInPast(activityDateTime)
      ) {
        // Check if trying to modify fields other than 'completed'
        const updateKeys = Object.keys(updateActivityDto);
        const hasNonCompletedUpdate = updateKeys.some(
          (key) => key !== 'completed' && updateActivityDto[key] !== undefined,
        );
  
        if (hasNonCompletedUpdate) {
          throw new ForbiddenException(
            'Cannot modify past activities during an ongoing trip. You can only mark them as completed.',
  ```
- **Fix:** Apply the same destination-time editability policy to bulk replacements, comparing the old and new activities and allowing only the changes that individual operations permit. Alternatively, define and document an intentional privileged override separately.

### [MEDIUM] Routine diagnostics log private activity locations and precise coordinates

- **File:** `backend/src/trips/trips.service.ts:1261`
- **Problem:** Every activity addition logs the user-provided location plus exact latitude/longitude at normal log level, then logs its title with the itinerary identifier. Deletion also logs the title. Private addresses or appointment descriptions entered as activity names therefore become ordinary application logs even when the trip is not shared. This expands the exposure and retention of sensitive travel details; no claim is made that the logs themselves are publicly accessible.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:1261
      // DIAGNOSTIC: Log what the frontend is actually sending
      this.logger.log(
        `[COORDS-DIAG] addActivity received: location=${addActivityDto.location}, ` +
          `lat=${addActivityDto.latitude}, lng=${addActivityDto.longitude}, ` +
          `keys=${Object.keys(addActivityDto).join(',')}`,
      );
  
  // backend/src/trips/trips.service.ts:1291
      this.logger.log(
        `Added activity "${newActivity.title}" to itinerary ${itineraryId}`,
      );
  
  // backend/src/trips/trips.service.ts:1428
      this.logger.log(
        `Deleted activity "${activityToDelete.title}" from itinerary ${itineraryId}`,
      );
  ```
- **Fix:** Remove payload-level coordinate/title logging from normal operation. Log operation identifiers and outcome metrics instead, and use a narrowly controlled, redacted diagnostic mode if detailed troubleshooting is necessary.

### [MEDIUM] Budget validation allows a value outside the database column's range

- **File:** `backend/src/trips/dto/create-trip.dto.ts:96`
- **Problem:** Both create and update DTOs accept totalBudget=100,000,000, while Trip.totalBudget is decimal(10,2), whose largest positive value is 99,999,999.99. The upper-bound value therefore passes request validation but cannot fit the declared column. Installed class-validator accepted the boundary value; this finding is based on the entity declaration, without inspecting or applying migrations.
- **Evidence:**

  ```typescript
  // backend/src/trips/dto/create-trip.dto.ts:96
    @IsNumber()
    @Min(1)
    @Max(100000000)
    @IsOptional()
    totalBudget?: number;
  
  // backend/src/trips/dto/update-trip.dto.ts:75
    @IsNumber()
    @Min(0)
    @Max(100000000)
    @IsOptional()
    totalBudget?: number;
  
  // backend/src/trips/entities/trip.entity.ts:71
    @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true })
    totalBudget?: number;
  ```
- **Fix:** Align DTO bounds and decimal-place validation with the actual monetary storage policy, or deliberately widen the database column through a separately reviewed migration. Keep monetary values in a representation that preserves the intended precision.

### [MEDIUM] Activity index and time inputs permit ambiguous mutations and incorrect ordering

- **File:** `backend/src/trips/trips.controller.ts:373`
- **Problem:** Activity indices use parseInt without a strict integer pipe: '0garbage' targets index zero, while nonnumeric input yields NaN, bypasses the service's range comparisons, and later dereferences an undefined activity. Time DTOs also allow unpadded '9:00', but activities are sorted lexicographically and parsed as ISO-like strings elsewhere. The installed validator accepted '9:00'; sorting placed '10:00' before it. These inconsistencies can target the wrong array element or break chronological/editability behavior.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.controller.ts:373
      @Param('index') index: string,
      @Body() updateActivityDto: UpdateActivityDto,
    ) {
      return this.tripsService.updateActivity(
        userId,
        tripId,
        itineraryId,
        parseInt(index, 10),
        updateActivityDto,
  
  // backend/src/trips/trips.service.ts:1320
      if (activityIndex < 0 || activityIndex >= itinerary.activities.length) {
        throw new NotFoundException('Activity not found at the specified index');
      }
  
      const existingActivity = itinerary.activities[activityIndex];
  
      // Check modification permission using existing activity time
      const updDateStr =
        typeof itinerary.date === 'string'
          ? itinerary.date
          : new Date(itinerary.date).toISOString().split('T')[0];
      const activityDateTime = `${updDateStr}T${existingActivity.time}`;
      this.canModifyActivity(trip, activityDateTime);
  
  // backend/src/trips/dto/add-activity.dto.ts:14
  export class AddActivityDto {
    @IsString()
    @IsNotEmpty()
    @Matches(/^([01]?\d|2[0-3]):[0-5]\d$/, {
      message: 'time must be in HH:MM format (00:00-23:59)',
    })
    time: string;
  
  // backend/src/trips/trips.service.ts:1283
      // Sort activities by startTime to maintain chronological order
      itinerary.activities.sort((a, b) => {
        if (!a.time && !b.time) return 0;
        if (!a.time) return 1;
        if (!b.time) return -1;
        return a.time.localeCompare(b.time);
  ```
- **Fix:** Use strict integer path validation and require a finite nonnegative index; prefer stable activity IDs. Accept or normalize only canonical HH:MM values before storing/comparing them, and sort by numeric minutes rather than display text.

### [MEDIUM] Template persistence failures are reported as successful refreshes and seeds

- **File:** `backend/src/trips/services/template.service.ts:313`
- **Problem:** saveFromAI() catches every persistence error and resolves void. refreshStaleTemplates() increments refreshed immediately after awaiting it, and seeding counts a nonempty AI response as generated even though its template save is fire-and-forget. A synthetic database failure in saveFromAI() still produced refreshed=1. Best-effort caching may be acceptable for a user's trip, but it cannot supply an accurate success contract for explicit template maintenance.
- **Evidence:**

  ```typescript
  // backend/src/trips/services/template.service.ts:313
      } catch (error) {
        // Non-critical: log but don't fail the user request
        this.logger.warn(
          `Failed to save template: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
  
  // backend/src/trips/services/ai.service.ts:1182
              itineraries.map((it) => ({
                dayNumber: it.dayNumber,
                activities: it.activities,
              })),
            );
            refreshed++;
            this.logger.log(
              `Refreshed stale template: "${template.destination}" ${template.durationDays}d`,
  
  // backend/src/trips/services/ai.service.ts:534
      // Auto-save AI result as template for future reuse (fire-and-forget)
      this.templateService
        .saveFromAI(
  
  // backend/src/trips/commands/seed-templates.command.ts:212
              // Generate via AI (this also auto-saves via the template integration)
              const itineraries =
                await this.aiService.generateAllItineraries(tripContext);
  
              if (itineraries.some((it) => it.activities.length > 0)) {
                generated++;
              } else {
                this.logger.warn(
                  `Empty result for "${dest.destination}" ${duration}d [${lang}]`,
                );
                failed++;
  ```
- **Fix:** Return an explicit persistence result or throw from the maintenance operation. Keep best-effort behavior at the user-trip caller if needed, but await confirmed writes and count stored/skipped/failed outcomes accurately in refresh/seed workflows. Handle expected upsert conflicts atomically rather than hiding arbitrary storage failures.

### [MEDIUM] Seeding treats relaxed and vector matches as proof that an exact template exists

- **File:** `backend/src/trips/commands/seed-templates.command.ts:186`
- **Problem:** skipExisting calls findTemplate(), which falls back to different styles, different durations, and even semantic matches for another destination. Any fresh result causes seeding to skip the requested combination. Once a two-day template exists, three/five-day templates can remain permanently unseeded despite the coverage calculation expecting those combinations. The synthetic run skipped both requested durations and made zero generation calls.
- **Evidence:**

  ```typescript
  // backend/src/trips/commands/seed-templates.command.ts:184
              // Check if template already exists
              if (skipExisting) {
                const existing = await this.templateService.findTemplate({
                  destination: dest.destination,
                  durationDays: duration,
                  language: lang,
                });
                if (existing && !existing.isStale) {
                  skipped++;
                  continue;
                }
  
  // backend/src/trips/services/template.service.ts:92
      // 3. Duration-flexible match: destination + language, closest duration
      if (!template) {
        matchType = 'duration-flex';
        template = await this.templateRepo
          .createQueryBuilder('t')
          .where('t.destinationNormalized = :normalized', { normalized })
          .andWhere('t.language = :lang', { lang })
          .orderBy(`ABS(t.durationDays - :duration)`, 'ASC')
          .setParameter('duration', params.durationDays)
          .addOrderBy('t.popularity', 'DESC')
          .getOne();
      }
  
      if (template) {
        return this.buildResult(template, matchType, params);
      }
  
      // 4. Vector similarity search: semantic matching via embeddings
      const vectorResult = await this.findByVectorSimilarity(params);
  ```
- **Fix:** Use a side-effect-free exact-key existence/freshness query for seeding. Do not reuse a serving lookup that relaxes identity or increments popularity/served counters. Count coverage over distinct exact destination/duration/style/budget/language combinations.

### [MEDIUM] Template and embedding cache keys can conflate distinct destinations

- **File:** `backend/src/trips/services/template.service.ts:48`
- **Problem:** Template normalization discards everything after the first comma, and the unique key contains no country, so 'Paris, France' and 'Paris, Texas' map to the same destination key and can overwrite the same template's days. Separately, EmbeddingService uses a 32-bit polynomial hash with no original-text verification: distinct 'Aa' and 'BB' destination descriptions produced the same key in memory, allowing the wrong cached vector to be used. Normal trip generation currently bypasses template serving, limiting that path's immediate user impact, but template storage, seeding, and embedding data are still affected.
- **Evidence:**

  ```typescript
  // backend/src/trips/services/template.service.ts:48
    private normalize(destination: string): string {
      return destination
        .split(',')[0] // Take city part before comma
        .trim()
        .toLowerCase();
  
  // backend/src/trips/services/template.service.ts:259
        const existing = await this.templateRepo.findOne({
          where: {
            destinationNormalized: normalized,
            durationDays: params.durationDays,
            travelStyle: style,
            budgetLevel: budget,
            language: lang,
          },
        });
  
        if (existing) {
          // Update existing template
          existing.days = days as Array<{
            dayNumber: number;
            activities: Activity[];
          }>;
  
  // backend/src/trips/services/embedding.service.ts:65
      // Check cache
      const cacheKey = `emb:${this.hashText(text)}`;
      const cached = await this.cacheManager.get<number[]>(cacheKey);
      if (cached) {
        return cached;
  
  // backend/src/trips/services/embedding.service.ts:172
    private hashText(text: string): string {
      let hash = 0;
      for (let i = 0; i < text.length; i++) {
        const char = text.charCodeAt(i);
        hash = (hash << 5) - hash + char;
        hash |= 0;
      }
      return hash.toString(36);
  ```
- **Fix:** Use a canonical place identity that includes country/region or a provider place ID in the template uniqueness key. Use a collision-resistant digest of the full canonical embedding text, with model/version included in the cache key; verify the original text when necessary. Plan any key/schema migration separately.

### [MEDIUM] Analytics outages are indistinguishable from valid empty/default results

- **File:** `backend/src/trips/services/analytics.service.ts:182`
- **Problem:** Repository or aggregation errors return normal endpoint result shapes: [] for popularity/trends, zeroed preference statistics, or a fabricated five-day/two-traveler recommendation. Logging does not let the API caller distinguish an outage or malformed stored data from real observations. Synthetic repository failures returned [] and the default recommendation successfully. The same default recommendation may then be presented to the AI as learned traveler information.
- **Evidence:**

  ```typescript
  // backend/src/trips/services/analytics.service.ts:182
      } catch (error) {
        this.logger.error(
          `Failed to get popular destinations: ${getErrorMessage(error)}`,
        );
        return [];
      }
  
  // backend/src/trips/services/analytics.service.ts:330
      } catch (error) {
        this.logger.error(
          `Failed to get user preference stats: ${getErrorMessage(error)}`,
        );
        return {
          budgetDistribution: {},
          travelStyleDistribution: {},
          interestDistribution: {},
          averageDuration: 0,
          averageTravelers: 0,
        };
  
  // backend/src/trips/services/analytics.service.ts:461
      } catch (error) {
        this.logger.error(
          `Failed to get destination recommendations: ${getErrorMessage(error)}`,
        );
        return {
          recommendedDuration: 5,
          recommendedTravelers: 2,
          bestMonths: [],
          topActivities: [],
        };
  ```
- **Fix:** Separate 'no matching data' from 'data unavailable'. Propagate an operational error for analytics endpoints or return an explicit degraded/source status. Let AI callers deliberately omit unavailable insights rather than silently treating manufactured defaults as observed statistics.

### [MEDIUM] User statistics undercount travel days and misstate spending

- **File:** `backend/src/trips/trips.service.ts:1603`
- **Problem:** getUserStats() omits the inclusive +1 used by trip creation, so every single-day trip contributes zero days. It also tests actualCost by truthiness, so a recorded zero actual cost is replaced with the estimate. Budget/spend totals sum all trips without reconciling budgetCurrency or per-activity currency. Synthetic execution of a one-day trip with actualCost=0 and estimatedCost=20 returned totalDays=0 and totalSpent=20.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:1603
      // Total travel days
      let totalDays = 0;
      trips.forEach((t) => {
        const start = new Date(t.startDate);
        const end = new Date(t.endDate);
        totalDays += Math.ceil(
          (end.getTime() - start.getTime()) / (1000 * 60 * 60 * 24),
        );
  
  // backend/src/trips/trips.service.ts:1623
      // Total spending and budget
      let totalSpent = 0;
      let totalBudget = 0;
      trips.forEach((t) => {
        if (t.totalBudget) totalBudget += Number(t.totalBudget);
        (t.itineraries || []).forEach((it) => {
          (it.activities || []).forEach(
            (a: {
              actualCost?: number;
              estimatedCost?: number;
              completed?: boolean;
            }) => {
              if (a.actualCost) totalSpent += Number(a.actualCost);
              else if (a.estimatedCost) totalSpent += Number(a.estimatedCost);
            },
  
  // backend/src/trips/entities/trip.entity.ts:74
    @Column({ type: 'varchar', length: 3, default: 'USD' })
    budgetCurrency: string;
  
  // backend/src/trips/entities/itinerary.entity.ts:21
    estimatedCost?: number;
    actualCost?: number;
    currency?: string;
  ```
- **Fix:** Use the shared inclusive calendar-day calculation. Prefer actualCost whenever it is present, including zero. Group monetary totals by currency or convert using an explicit rate/date policy before adding amounts, and distinguish estimated from actual spending.

### [MEDIUM] Warmup discovery performs a serial query for every template combination

- **File:** `backend/src/trips/services/template.service.ts:763`
- **Problem:** getWarmupQueue() executes findOne() inside destination × duration × language loops. The configured weekly job requests 50 × 5 × 3 combinations, yielding 750 sequential lookups before it processes at most ten results. An in-memory call counted exactly 750 lookups. This makes queue discovery unnecessarily slow and multiplies database work when scheduled/manual maintenance overlaps.
- **Evidence:**

  ```typescript
  // backend/src/trips/services/template.service.ts:763
      for (const dest of popular) {
        const normalized = this.normalize(dest.destination);
        for (const duration of durations) {
          for (const lang of languages) {
            // Check if template already exists and is fresh
            const existing = await this.templateRepo.findOne({
              where: {
                destinationNormalized: normalized,
                durationDays: duration,
                language: lang,
              },
            });
  
  // backend/src/trips/services/ai.service.ts:1216
        const queue = await this.templateService.getWarmupQueue(
          50,
          [2, 3, 4, 5, 7],
          ['ko', 'en', 'ja'],
  
  // backend/src/trips/services/ai.service.ts:1228
        // Process max 10 per run to avoid API overload
        const batch = queue.slice(0, 10);
  ```
- **Fix:** Fetch the relevant existing template keys/freshness in one or a few bounded queries and compare combinations in memory, or compute missing keys with a set-based query. Claim a bounded batch for work so overlapping maintenance runs do not regenerate the same items.

### [MEDIUM] Oversized orchestration and duplicated policies make invariants difficult to maintain

- **File:** `backend/src/trips/trips.service.ts:204`
- **Problem:** Three files exceed 800 lines: trips.service.ts (1,835), ai.service.ts (1,284), and template.service.ts (815). AST inspection found 41 methods/functions over 50 lines; create() spans 605 lines, parallel generation 154, and full-trip generation 151. Maximum control-flow nesting is six (counting if/loop/try/catch/switch constructs). Status/completion calculations, weather selection, activity editability, and generation outcome handling are duplicated, with the concrete inconsistencies documented above.
- **Evidence:**

  ```typescript
  // backend/src/trips/trips.service.ts:204
    async create(
      userId: string,
      createTripDto: CreateTripDto,
      language: string = 'ko',
      progress$?: Subject<TripCreationProgress>,
      signal?: AbortSignal,
    ): Promise<Trip> {
      // V112 fix #4: helper that throws if the caller cancelled the request.
      // Called at each async boundary so work stops quickly after DELETE /jobs/:id.
      const throwIfCancelled = () => {
        if (signal?.aborted) {
          throw new TripCancelledError();
        }
      };
  
  // backend/src/trips/trip-status.scheduler.ts:159
    calculateTripStatus(
      startDate: Date,
      endDate: Date,
      timezoneOffset?: number,
    ): TripStatus {
      // Calculate today in destination timezone
      let today = new Date();
      if (timezoneOffset != null) {
        // Convert to destination time
        const localOffsetMinutes = today.getTimezoneOffset();
        const destOffsetMinutes = timezoneOffset * 60; // hours → minutes
        today = new Date(
          today.getTime() + (localOffsetMinutes + destOffsetMinutes) * 60 * 1000,
        );
      }
      today.setHours(0, 0, 0, 0);
  
  // backend/src/trips/helpers/trip-progress.helper.ts:16
  export function calculateTripStatus(
    trip: Trip,
    currentDate: Date = new Date(),
    tripTimezoneOffset?: number,
  ): TripStatus {
    const startDate = new Date(trip.startDate);
    const endDate = new Date(trip.endDate);
  
    // 목적지 시간 계산 (timezoneOffset이 제공된 경우)
    let current = new Date(currentDate);
    if (tripTimezoneOffset != null) {
      // 현지 시간으로 변환
      // getTimezoneOffset()은 분 단위이고 부호가 반대 (UTC+9 → -540)
      const localOffsetMinutes = current.getTimezoneOffset();
      const destOffsetMinutes = tripTimezoneOffset * 60; // hours → minutes
      current = new Date(
        current.getTime() + (localOffsetMinutes + destOffsetMinutes) * 60 * 1000,
      );
  
  // backend/src/trips/services/ai.service.ts:717
    private async generateParallelItineraries(
      tripContext: TripContext,
      totalDays: number,
      signal?: AbortSignal,
      progress$?: Subject<TripCreationProgress>,
    ): Promise<{ dayNumber: number; date: Date; activities: ActivityDto[] }[]> {
      // Batch size: 8 concurrent calls per batch (well within gpt-4o-mini 500 RPM).
      // Batches run sequentially so each batch can pass the accumulated location list
      // from prior batches to prevent duplicate places across days.
      // Within a batch, days run in parallel but share the same pre-batch location list —
      // good enough for inter-batch deduplication without sacrificing parallelism.
      const BATCH_SIZE = 8;
  ```
- **Fix:** Extract small cohesive operations for job state transitions, generation-result validation, quota reservations/refunds, destination-time calculations, activity mutations, and template maintenance. Centralize each domain invariant and share it across single/bulk and synchronous/background paths. Keep external API orchestration separate from short persistence transactions.

**Clean areas:** The main trip controller applies JWT authentication; inspected write paths enforce owner/editor access, and owner-only actions cover deletion, sharing, and collaborator administration. Itinerary lookups used for mutations include the parent trip ID. Collaborator membership has a uniqueness constraint. Share tokens use cryptographic randomness, and the dedicated shared-trip endpoint validates token format and expiry. Inspected query values are parameterized and dynamic sorting uses an allowlist; in-memory TypeORM SQL generation confirmed the quota increment quotes the camel-case column correctly. Initial quota reservation uses a transaction and row lock. Parallel AI generation already rejects a result with no completed days, and optional weather failures are logged as a fallback. No confirmed raw SQL injection or dead lookup guard was found within the reviewed scope. These observations do not override the specific gaps above or certify authentication infrastructure outside this directory.

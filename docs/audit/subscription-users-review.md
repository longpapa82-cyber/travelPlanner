Reviewed all **21 non-spec TypeScript files (3,779 lines)** in `backend/src/subscription/` and `backend/src/users/`, including controllers, services, entities, DTOs, the RevenueCat client, constants, and module wiring. Found **31 findings: 0 CRITICAL, 22 HIGH, 9 MEDIUM, and 0 LOW**. The most significant defects affect webhook atomicity, entitlement verification and ordering, duplicate-purchase protection, reset-token consumption, recoverable account cleanup, and consent/audit consistency.

Validation combined complete static inspection with in-memory execution of the reviewed methods using synthetic repositories, caches, HTTP responses, failures, and concurrent schedules. Installed TypeORM SQL/metadata generation and class-validator were used to verify persistence and boundary behavior. No live server, database, RevenueCat, Apple, or other external service was contacted. No source files were changed. Authentication consumers, global validation/throttling, proxy configuration, migrations, media-storage implementation, and relations/cascades in other modules were outside scope. Constraint findings identify what the declared entities enforce, not a verified production schema; deployment-dependent risks and unverified external behavior are qualified below.

### [HIGH] Webhook deduplication commits before the entitlement change

- **File:** `backend/src/subscription/subscription.service.ts:532`
- **Problem:** The event INSERT and the user update use separate repository operations, with no enclosing transaction, despite the atomicity comments. A crash, lookup failure, or user-update error after INSERT permanently marks the event processed; a retry returns before applying it. Unknown/unresolved users are also acknowledged after the event is consumed. An in-memory failure at userRepository.update followed by a retry produced one update attempt and left the user free. Concurrent duplicate inserts are deduplicated on the happy path, but this does not make the whole operation atomic.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:532
          const result = await this.processedWebhookEventRepository
            .createQueryBuilder()
            .insert()
            .values({
              eventId: String(eventId),
              source: 'rc',
              eventType: event.type || null,
              userId: null, // resolved below; we update after handler completes
            })
            .orIgnore() // INSERT ... ON CONFLICT DO NOTHING
            .execute();
  
  // backend/src/subscription/subscription.service.ts:563
        if (insertedRows === 0) {
          this.logger.log(
            `RevenueCat event ${eventId} already processed (idempotency hit), skipping`,
          );
          return;
        }
  
  // backend/src/subscription/subscription.service.ts:627
      if (!user) {
        this.logger.warn(
          `RevenueCat event for unknown user: ${appUserId}, type: ${event.type}`,
        );
        return;
  
  // backend/src/subscription/subscription.service.ts:670
          await this.userRepository.update(user.id, {
            subscriptionTier: SubscriptionTier.PREMIUM,
            subscriptionPlatform:
              storeToPlatform[event.store || ''] || user.subscriptionPlatform,
            subscriptionExpiresAt: expiresAt,
            subscriptionIsSandbox: event.environment === 'SANDBOX',
            ...(planType && { subscriptionPlanType: planType }),
            ...(purchasedAt && { subscriptionStartedAt: purchasedAt }),
            revenuecatAppUserId: appUserId,
            ...(eventType === 'INITIAL_PURCHASE' && { aiTripsUsedThisMonth: 0 }),
          });
  ```
- **Fix:** Claim the event, resolve the user, and apply the entitlement transition using one transaction-bound manager. Retain unresolved events in a retryable state instead of marking them completed. Publish cache changes through a durable post-commit mechanism so a cache failure can also be recovered.

### [HIGH] Malformed webhook events bypass deduplication or receive a fabricated year of premium

- **File:** `backend/src/subscription/subscription.service.ts:47`
- **Problem:** The DTO validates only that event is an object. Missing event IDs are explicitly processed without deduplication, while missing, malformed, nonpositive, or excessively distant expiration values become now plus one year. Thus an invalid purchase payload can grant a long entitlement rather than fail verification; replaying an ID-less INITIAL_PURCHASE also repeatedly resets the usage counter. Synthetic events with no ID were processed twice, and an invalid expiration string granted premium until December 2027. This is payload-validation failure after the webhook authentication boundary, not evidence that a correctly configured production secret was bypassed.
- **Evidence:**

  ```typescript
  // backend/src/subscription/dto/revenuecat-webhook.dto.ts:9
  export class RevenueCatWebhookDto {
    @IsString()
    @IsOptional()
    api_version?: string;
  
    @IsObject()
    event: Record<string, any>;
  }
  
  // backend/src/subscription/subscription.service.ts:47
  const parseExpirationAt = (rawMs: unknown, logger: Logger): Date => {
    const fallback = () => new Date(Date.now() + ONE_YEAR_MS);
    if (rawMs === null || rawMs === undefined || rawMs === '') return fallback();
    // Stringify once for parsing/logging. For objects this yields
    // '[object Object]' (same as the prior String(rawMs) behaviour), which
    // parseInt then turns into NaN and the guard below rejects.
    // eslint-disable-next-line @typescript-eslint/no-base-to-string
    const rawStr = String(rawMs);
    const ms = typeof rawMs === 'number' ? rawMs : parseInt(rawStr, 10);
    if (!Number.isFinite(ms) || ms <= 0) {
      logger.warn(`expiration_at_ms invalid (${rawStr}); falling back to now+1y`);
      return fallback();
  
  // backend/src/subscription/subscription.service.ts:60
    const now = Date.now();
    if (ms - now > MAX_LEGITIMATE_EXPIRATION_MS) {
      logger.error(
        `expiration_at_ms ${ms} exceeds 5y bound — clamping to now+1y. ` +
          'Possible forged webhook event or seconds-vs-ms confusion.',
      );
      return fallback();
    }
    return new Date(ms);
  
  // backend/src/subscription/subscription.service.ts:522
      const eventId = event.id;
      if (!eventId) {
        // Without an event id we cannot dedup. RevenueCat always sends one
        // for real events; missing id implies test/malformed payload.
        this.logger.warn(
          'RevenueCat event without event.id — cannot dedup; processing anyway',
        );
      } else {
  
  // backend/src/subscription/subscription.service.ts:675
            subscriptionIsSandbox: event.environment === 'SANDBOX',
            ...(planType && { subscriptionPlanType: planType }),
            ...(purchasedAt && { subscriptionStartedAt: purchasedAt }),
            revenuecatAppUserId: appUserId,
            ...(eventType === 'INITIAL_PURCHASE' && { aiTripsUsedThisMonth: 0 }),
  ```
- **Fix:** Validate the required fields for each supported event type, including a bounded nonempty event ID and strict timestamp types. Reject or quarantine malformed events before deduplication or entitlement mutation. Represent verified lifetime access explicitly; never fabricate a paid term from an invalid/missing subscription expiry.

### [HIGH] Premium grants do not verify the entitlement or product being purchased

- **File:** `backend/src/subscription/subscription.service.ts:670`
- **Problem:** The SKU table controls only planType; an unmapped product still receives PREMIUM. Similarly, RevenueCatClient discards entitlement identifiers and syncFromRc promotes the user whenever any active entitlement exists. A synthetic unrelated_addon purchase and an unrelated RC entitlement both upgraded a free account. A deployment with other products or misconfigured entitlements can therefore grant this module's paid access without the corresponding premium purchase. This is server-side eligibility failure, not client mass assignment.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:657
          const productId: string = (
            event.product_id ||
            event.product_identifier ||
            ''
          ).toLowerCase();
          const planType = this.resolvePlanType(productId, eventType);
  
          const purchasedAt = event.purchased_at_ms
            ? new Date(parseInt(event.purchased_at_ms, 10))
            : eventType === 'INITIAL_PURCHASE'
              ? new Date()
              : undefined;
  
          await this.userRepository.update(user.id, {
            subscriptionTier: SubscriptionTier.PREMIUM,
            subscriptionPlatform:
              storeToPlatform[event.store || ''] || user.subscriptionPlatform,
            subscriptionExpiresAt: expiresAt,
            subscriptionIsSandbox: event.environment === 'SANDBOX',
            ...(planType && { subscriptionPlanType: planType }),
  
  // backend/src/subscription/revenuecat.client.ts:181
      for (const [, ent] of Object.entries(entitlements)) {
        const expiresDate = ent.expires_date ? new Date(ent.expires_date) : null;
        if (expiresDate === null || expiresDate > now) {
          // is_sandbox is on the subscriptions object, not entitlements.
          // Cross-reference via product_identifier to get the correct flag.
          const productId: string = ent.product_identifier ?? '';
          const subInfo = subscriptions[productId] ?? {};
          activeEntitlements.push({
            productIdentifier: productId,
            expiresDate,
            isSandbox: !!subInfo.is_sandbox,
          });
        }
  
  // backend/src/subscription/subscription.service.ts:1015
      const allActive = subscriberInfo.activeEntitlements;
      const isSandboxOnly =
        allActive.length > 0 && allActive.every((e) => e.isSandbox);
  
      if (allActive.length === 0) {
        this.logger.log(`[syncFromRc] No active entitlements for user=${userId}`);
        return { synced: false, tier: user.subscriptionTier };
      }
  
  // backend/src/subscription/subscription.service.ts:1031
      await this.userRepository.update(userId, {
        subscriptionTier: SubscriptionTier.PREMIUM,
        subscriptionPlatform: SubscriptionPlatform.IOS,
        subscriptionExpiresAt:
          expiresAt ?? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        subscriptionStartedAt: new Date(),
        subscriptionIsSandbox: isSandboxOnly,
      });
  ```
- **Fix:** Preserve entitlement IDs and require an explicit server-configured premium entitlement/product mapping before granting this tier. Apply the same eligibility and environment policy to webhook, transfer, synchronization, and purchase-preflight paths. Quarantine unknown products instead of granting premium with an unknown plan.

### [HIGH] Webhook authentication fails open outside the literal production environment

- **File:** `backend/src/subscription/subscription.controller.ts:104`
- **Problem:** When REVENUECAT_WEBHOOK_SECRET is missing, only NODE_ENV='production' rejects the request. Staging, development, an unset value, or a mislabelled production deployment accepts unauthenticated events and passes them to entitlement mutation. In-memory controller execution with NODE_ENV='staging' reached the mutation with no Authorization header; production correctly rejected it. Exploitability requires an exposed deployment using this permissive configuration.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.controller.ts:101
      const webhookSecret = this.configService.get<string>(
        'REVENUECAT_WEBHOOK_SECRET',
      );
      if (!webhookSecret) {
        if (process.env.NODE_ENV === 'production') {
          this.logger.error(
            'REVENUECAT_WEBHOOK_SECRET not configured in production',
          );
          throw new InternalServerErrorException('Webhook not configured');
        }
        this.logger.warn(
          'RevenueCat webhook: no secret configured, skipping auth',
        );
      } else {
  
  // backend/src/subscription/subscription.controller.ts:128
      await this.subscriptionService.handleRevenueCatEvent(dto.event);
      return { received: true };
  ```
- **Fix:** Require webhook authentication in every deployment connected to real users or billing. Fail startup or disable the route when the secret is absent. If local fixtures are necessary, expose an explicitly isolated test mechanism that cannot modify shared entitlement data.

### [HIGH] Late webhook events can overwrite newer entitlements and reset usage

- **File:** `backend/src/subscription/subscription.service.ts:740`
- **Problem:** Distinct event IDs are applied in delivery order, without comparing event time, purchase/transaction identity, or the user's current subscription period. An older EXPIRATION or BILLING_ISSUE unconditionally downgrades a newer paid subscription; an old INITIAL_PURCHASE can overwrite newer dates and reset aiTripsUsedThisMonth. A synthetic newer purchase followed by an older expiration changed premium back to free. Event-ID deduplication does not prevent this because these are different events.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:645
      switch (eventType) {
        case 'INITIAL_PURCHASE':
        case 'RENEWAL':
        case 'PRODUCT_CHANGE':
        case 'UNCANCELLATION': {
          const expiresAt = parseExpirationAt(
            event.expiration_at_ms,
            this.logger,
          );
  
  // backend/src/subscription/subscription.service.ts:670
          await this.userRepository.update(user.id, {
            subscriptionTier: SubscriptionTier.PREMIUM,
            subscriptionPlatform:
              storeToPlatform[event.store || ''] || user.subscriptionPlatform,
            subscriptionExpiresAt: expiresAt,
            subscriptionIsSandbox: event.environment === 'SANDBOX',
            ...(planType && { subscriptionPlanType: planType }),
            ...(purchasedAt && { subscriptionStartedAt: purchasedAt }),
            revenuecatAppUserId: appUserId,
            ...(eventType === 'INITIAL_PURCHASE' && { aiTripsUsedThisMonth: 0 }),
  
  // backend/src/subscription/subscription.service.ts:740
        case 'EXPIRATION':
        case 'BILLING_ISSUE': {
          await this.userRepository.update(user.id, {
            subscriptionTier: SubscriptionTier.FREE,
          });
  
          // Invalidate cache
          await this.cacheManager.del(`premium:${user.id}`);
          this.logger.log(`User ${user.id} downgraded to FREE (${eventType})`);
  ```
- **Fix:** Persist the authoritative subscription identity and last-applied event/version, and apply conditional, serialized transitions. Reconcile ambiguous or out-of-order events against current provider entitlement state. Tie quota changes to a verified quota period rather than every INITIAL_PURCHASE notification.

### [HIGH] Subscription transfers leave the sender entitled and infer the receiver's tier from optional fields

- **File:** `backend/src/subscription/subscription.service.ts:773`
- **Problem:** handleTransferEvent resolves only transferred_to and never processes transferred_from. The source user's premium state/cache can therefore remain after access moves elsewhere. The receiver is downgraded when the event lacks expiration_at_ms, without fetching its current entitlements. A synthetic transfer containing only the two identity arrays left the source premium and changed the receiver to free. No assertion about the live provider's exact payload was needed to demonstrate the accepted handler behavior.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:777
      const transferredTo: string[] = Array.isArray(event.transferred_to)
        ? event.transferred_to
        : event.transferred_to
          ? [event.transferred_to]
          : [];
  
  // backend/src/subscription/subscription.service.ts:796
      for (const candidateId of transferredTo) {
        // Try by revenuecatAppUserId first
        user = await this.userRepository
          .createQueryBuilder('user')
          .addSelect('user.revenuecatAppUserId')
          .where('user.revenuecatAppUserId = :id', { id: candidateId })
          .getOne();
  
        if (!user && uuidRegex.test(candidateId)) {
          // candidateId may be our own UUID (RC uses it as appUserId by default)
          user = await this.userRepository.findOne({
            where: { id: candidateId },
          });
        }
  
        if (user) {
          matchedAppUserId = candidateId;
          break;
        }
      }
  
  // backend/src/subscription/subscription.service.ts:824
      const transferExpiresAt = event.expiration_at_ms
        ? parseExpirationAt(event.expiration_at_ms, this.logger)
        : null;
  
  // backend/src/subscription/subscription.service.ts:840
      if (transferExpiresAt && transferExpiresAt > new Date()) {
        update.subscriptionTier = SubscriptionTier.PREMIUM;
        update.subscriptionExpiresAt = transferExpiresAt;
        update.subscriptionIsSandbox = event.environment === 'SANDBOX';
        if (planType) update.subscriptionPlanType = planType;
        const remainingMs = transferExpiresAt.getTime() - Date.now();
        await this.cacheManager.set(
          `premium:${user.id}`,
          'true',
          Math.min(remainingMs, PREMIUM_CACHE_TTL),
        );
      } else {
        // Expired or missing expiry — clear any stale premium state
        update.subscriptionTier = SubscriptionTier.FREE;
        await this.cacheManager.del(`premium:${user.id}`);
      }
  
      await this.userRepository.update(user.id, update);
  ```
- **Fix:** Resolve both sides of the transfer and fetch authoritative current entitlements for each affected account. Apply the corresponding ownership/tier changes atomically with event completion, and invalidate both premium and preflight caches. Do not equate an absent transfer-payload expiry with no entitlement.

### [HIGH] Purchase verification fails open when disabled or when the RC response is malformed

- **File:** `backend/src/subscription/subscription.service.ts:287`
- **Problem:** Preflight allows purchase when the API key is absent, even in production. A successful but structurally invalid RC response also becomes an empty subscriber/entitlement set, which preflight treats as verified absence of purchases. Within an entitlement object, missing expiry is treated as lifetime even if the product ID is also missing. Synthetic disabled-client and empty-response cases followed the allow path; an empty entitlement was accepted as lifetime. Network/server failures correctly fail closed, but configuration and schema failures do not.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:286
      // ── Layer 2: RC backend authoritative check ───────────────────────────
      if (!this.rcClient.isEnabled) {
        // RC API key not configured — degraded mode, rely on DB only.
        this.logger.warn(
          `Preflight ALLOW [db-only/degraded]: user ${userId} tier=free, ` +
            `RC verification disabled, sku=${safeForLog(sku, 50)}`,
        );
        return {
          canPurchase: true,
          reason: 'free_tier',
          currentPlan: null,
          activeSkus: [],
        };
  
  // backend/src/subscription/revenuecat.client.ts:149
    async getSubscriberInfo(rcAppUserId: string): Promise<RcSubscriberInfo> {
      if (!this.http || !this.enabled) {
        return { activeEntitlements: [], deletedAt: null };
      }
  
  // backend/src/subscription/revenuecat.client.ts:170
      const subscriber = response.data?.subscriber ?? {};
      const entitlements: Record<string, any> = subscriber.entitlements ?? {};
      const subscriptions: Record<string, any> = subscriber.subscriptions ?? {};
      const attributes: Record<string, any> =
        subscriber.subscriber_attributes ?? {};
  
      const deletedAt: string | null = attributes['$deleted_at']?.value ?? null;
  
      const now = new Date();
      const activeEntitlements: RcActiveEntitlement[] = [];
  
      for (const [, ent] of Object.entries(entitlements)) {
        const expiresDate = ent.expires_date ? new Date(ent.expires_date) : null;
        if (expiresDate === null || expiresDate > now) {
  
  // backend/src/subscription/revenuecat.client.ts:186
          const productId: string = ent.product_identifier ?? '';
          const subInfo = subscriptions[productId] ?? {};
          activeEntitlements.push({
            productIdentifier: productId,
            expiresDate,
            isSandbox: !!subInfo.is_sandbox,
          });
        }
  ```
- **Fix:** Treat missing required configuration and invalid provider response schemas as verification unavailable. Require a validated subscriber/entitlement shape before deciding that no active subscription exists, and distinguish a documented not-found response from malformed success data. Reserve degraded allow behavior for isolated tests.

### [HIGH] Cached negative preflight results allow overlapping purchases

- **File:** `backend/src/subscription/subscription.service.ts:303`
- **Problem:** A no-entitlement result is cached for 30 seconds and reused across SKUs. No purchase reservation or in-progress state is created. Before a webhook updates the database, a second purchase can therefore pass using the old empty result even after the provider has an active purchase; simultaneous preflights can also both pass. The synthetic sequence allowed monthly and then yearly with only one RC lookup after the mocked provider became active. This endpoint cannot provide the duplicate-purchase prevention promised by its comments.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:71
  // Redis cache key for preflight RC-check result (30s TTL — shorter than
  // PREMIUM_CACHE_TTL because this guards purchase entry, not status display)
  const PREFLIGHT_RC_CACHE_TTL = 30 * 1000;
  
  // backend/src/subscription/subscription.service.ts:303
      // Short-circuit: check if we already fetched RC result for this user
      // recently (30s cache) to avoid hammering RC on rapid retaps.
      const cacheKey = `preflight:rc:${userId}`;
      const cachedRcActive = await this.cacheManager.get<string>(cacheKey);
  
  // backend/src/subscription/subscription.service.ts:320
      if (cachedRcActive !== null && cachedRcActive !== undefined) {
        const parsed: RcCacheEntry = cachedRcActive
          ? JSON.parse(cachedRcActive)
          : { skus: [], deletedAt: null };
        rcActiveSkus = parsed.skus ?? (parsed as unknown as string[]); // backward compat
        rcDeletedAt = parsed.deletedAt ?? null;
        rcIsSandboxOnly = parsed.isSandboxOnly ?? false;
      } else {
  
  // backend/src/subscription/subscription.service.ts:339
          const entry: RcCacheEntry = {
            skus: rcActiveSkus,
            deletedAt: rcDeletedAt,
            isSandboxOnly: rcIsSandboxOnly,
          };
          await this.cacheManager.set(
            cacheKey,
            JSON.stringify(entry),
            PREFLIGHT_RC_CACHE_TTL,
          );
  
  // backend/src/subscription/subscription.service.ts:423
      return {
        canPurchase: true,
        reason: 'free_tier',
        currentPlan: null,
        activeSkus: [],
      };
  ```
- **Fix:** Do not reuse negative entitlement results as authorization for a subsequent checkout. Introduce a bounded per-user purchase-intent/reservation protocol and reconcile it after completion, cancellation, or timeout. Make cross-device/SKU concurrency and the limits of preflight relative to the billing provider explicit.

### [HIGH] A deletion marker overrides a currently active paid subscription

- **File:** `backend/src/subscription/subscription.service.ts:378`
- **Problem:** If RC reports active production SKUs but $deleted_at predates the new account's createdAt, preflight calls them phantom and allows another purchase. The marker establishes that an application account was deleted; it does not prove that the currently active entitlement stopped billing or that every current purchase predates account recreation. A synthetic response with a real active SKU and an older deletion marker returned canPurchase=true. The marker is also never cleared by the inspected successful purchase/sync paths.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:374
      if (rcActiveSkus.length > 0) {
        // V213 (P0-2): If $deleted_at is set on the RC subscriber and is older
        // than this user's account (user was created after deletion), the
        // entitlement is a phantom from a previous account. Allow purchase.
        if (rcDeletedAt) {
          const userCreatedAt = user.createdAt as Date | undefined;
          const deletedAtMs = new Date(rcDeletedAt).getTime();
          const userCreatedMs = userCreatedAt ? userCreatedAt.getTime() : 0;
          if (deletedAtMs < userCreatedMs) {
            this.logger.warn(
              `Preflight ALLOW [phantom-detected]: user=${userId} RC deleted_at=${rcDeletedAt} ` +
                `is before user.createdAt — entitlement is from a prior deleted account. Skipping block.`,
            );
            // Fall through to the ALLOW path below
  
  // backend/src/subscription/subscription.service.ts:419
      this.logger.log(
        `Preflight ALLOW [rc-verified]: user ${userId} tier=free, ` +
          `RC confirmed no active entitlements, sku=${safeForLog(sku, 50)}`,
      );
      return {
        canPurchase: true,
        reason: 'free_tier',
        currentPlan: null,
        activeSkus: [],
  
  // backend/src/users/users.service.ts:555
      const rcId = user.revenuecatAppUserId ?? id;
      try {
        await this.rcClient.setSubscriberAttribute(
          rcId,
          '$deleted_at',
          new Date().toISOString(),
        );
        await this.rcClient.deleteSubscriber(rcId);
  ```
- **Fix:** Keep active provider subscriptions purchase-blocking until transaction-level verification establishes that they are no longer billable or belong to an explicitly resolved ownership case. Reconcile restoration/transfer rather than overriding active entitlements from an account-deletion timestamp, and define the marker's lifecycle.

### [HIGH] Restore and synchronization cannot repair missing or revoked entitlement state

- **File:** `backend/src/subscription/subscription.service.ts:1019`
- **Problem:** restoreSubscription only clears the premium cache and reads the same database; it never verifies provider purchases. syncFromRc promotes active subscribers but returns the existing tier unchanged when there are no active entitlements. Consequently, a missed purchase webhook cannot be restored through /restore, and a missed revocation remains premium until the stored expiry even after a successful empty RC check. Synthetic restore made zero RC calls; synchronization against an empty active set retained premium.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:900
    async restoreSubscription(userId: string): Promise<{ restored: boolean }> {
      // Force refresh from DB (clear cache)
      await this.cacheManager.del(`premium:${userId}`);
      const status = await this.getSubscriptionStatus(userId);
      return { restored: status.isPremium };
  
  // backend/src/subscription/subscription.service.ts:1001
      let subscriberInfo;
      try {
        subscriberInfo = await this.rcClient.getSubscriberInfo(rcAppUserId);
      } catch {
        this.logger.warn(`[syncFromRc] RC API unavailable for user=${userId}`);
        return { synced: false, tier: user.subscriptionTier };
      }
  
  // backend/src/subscription/subscription.service.ts:1019
      if (allActive.length === 0) {
        this.logger.log(`[syncFromRc] No active entitlements for user=${userId}`);
        return { synced: false, tier: user.subscriptionTier };
      }
  ```
- **Fix:** Provide one authoritative reconciliation operation that handles verified activation, revocation, expiry, and unknown/unavailable states. Have restore invoke it, update all relevant fields/caches consistently, and expose an explicit verification error rather than conflating provider failure with no restoration.

### [HIGH] The premium cache can authorize access after the subscription expires

- **File:** `backend/src/subscription/subscription.service.ts:875`
- **Problem:** isPremiumUser returns a cached boolean without checking its underlying expiry and stores it for a fixed five minutes. Purchase/sync handlers also cache true for five minutes regardless of time remaining; they can cache true even for an already expired purchase payload. A synthetic subscription expiring in one second still returned true from isPremiumUser two seconds later while getSubscriptionStatus returned false. Concurrent cache refresh and revocation can similarly publish stale true values because cache writes are not versioned.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:875
    async isPremiumUser(userId: string): Promise<boolean> {
      // Check Redis cache first
      const cached = await this.cacheManager.get<string>(`premium:${userId}`);
      if (cached !== null && cached !== undefined) {
        return cached === 'true';
      }
  
      // Cache miss — check DB
      const user = await this.userRepository.findOne({
        where: { id: userId },
        select: ['id', 'subscriptionTier', 'subscriptionExpiresAt'],
      });
  
      const isPremium = user ? this.isUserPremium(user) : false;
  
      // Cache the result
      await this.cacheManager.set(
        `premium:${userId}`,
        isPremium ? 'true' : 'false',
        PREMIUM_CACHE_TTL,
      );
  
  // backend/src/subscription/subscription.service.ts:686
          await this.cacheManager.set(
            `premium:${user.id}`,
            'true',
            PREMIUM_CACHE_TTL,
          );
  
  // backend/src/subscription/subscription.service.ts:1040
      await this.cacheManager.set(`premium:${userId}`, 'true', PREMIUM_CACHE_TTL);
      await this.cacheManager.del(`preflight:rc:${userId}`);
  ```
- **Fix:** Cache a versioned entitlement snapshot containing expiry, verify expiry on every read, and cap positive TTL at the remaining term. Serialize/reconcile cache invalidation with entitlement transitions so an older read cannot overwrite a newer revocation.

### [HIGH] Undefined assignments leave reset tokens and 2FA secrets stored

- **File:** `backend/src/users/users.service.ts:963`
- **Problem:** TypeORM omits undefined values in UPDATE statements; they do not clear nullable columns. Successful password resets therefore leave the reset hash/expiry intact, allowing the same token to set another password until expiry despite the row lock. Verification/registration refresh uses the same ineffective clearing pattern, and disabling 2FA retains its secret and backup codes. Installed TypeORM SQL generation omitted the credential columns, and the real resetPassword method with a TypeORM-consistent mock accepted the same token twice.
- **Evidence:**

  ```typescript
  // backend/src/users/users.service.ts:963
        await queryRunner.manager.update(User, user.id, {
          passwordHash: newHash,
          passwordResetToken: undefined,
          passwordResetExpiry: undefined,
          passwordResetAttempts: 0, // Reset counter on success
        });
  
        await queryRunner.commitTransaction();
  
  // backend/src/users/users.service.ts:156
      await this.userRepository.update(existing.id, {
        passwordHash,
        name: data.name,
        emailVerificationToken: undefined,
        emailVerificationExpiry: undefined,
        emailVerificationAttempts: 0,
        lastVerificationSentAt: undefined,
      });
  
  // backend/src/users/users.service.ts:761
      await this.userRepository.update(userId, {
        isEmailVerified: true,
        emailVerificationToken: undefined,
        emailVerificationExpiry: undefined,
        emailVerificationAttempts: 0,
      });
  
  // backend/src/users/users.service.ts:1024
    async disableTwoFactor(userId: string): Promise<void> {
      await this.userRepository.update(userId, {
        isTwoFactorEnabled: false,
        twoFactorSecret: undefined,
        twoFactorBackupCodes: undefined,
      });
  
  // backend/src/users/entities/user.entity.ts:83
    @Column({ type: 'varchar', nullable: true, select: false })
    passwordResetToken?: string;
  
    @Column({ type: 'timestamp', nullable: true })
    passwordResetExpiry?: Date;
  
    @Column({ type: 'int', default: 0 })
    passwordResetAttempts: number;
  
    @Column({ default: false })
    isTwoFactorEnabled: boolean;
  
    @Column({ type: 'varchar', nullable: true, select: false })
    twoFactorSecret?: string;
  
    @Column({ type: 'simple-array', nullable: true, select: false })
    twoFactorBackupCodes?: string[];
  ```
- **Fix:** Use explicit null for nullable credential columns and reflect that nullability in the entity types. Consume reset/verification tokens atomically with the successful state change, checking affected rows, and verify the actual generated SQL. Clear stored 2FA material when disabling it.

### [HIGH] Password reset omits the session revocation performed by password change

- **File:** `backend/src/users/users.service.ts:970`
- **Problem:** changePassword writes a pwd_changed cutoff used to invalidate older refresh tokens, but resetPassword only commits the password and returns the profile. Thus the account-recovery path does not invoke this module's existing revocation mechanism for previously issued sessions. The in-memory reset completed with zero cache writes. Authentication consumers outside these directories were not re-reviewed; the concrete defect is the inconsistent security state transition within UsersService.
- **Evidence:**

  ```typescript
  // backend/src/users/users.service.ts:394
      // Invalidate every refresh token issued before this moment. The refresh
      // flow rejects tokens whose `iat` predates this timestamp, so an attacker
      // holding a leaked refresh token loses access the moment the victim
      // rotates their password. Key outlives the longest refresh TTL (30 days).
      const passwordChangedAt = Math.floor(Date.now() / 1000);
      await this.cacheManager.set(
        `pwd_changed:${id}`,
        String(passwordChangedAt),
        31 * 24 * 60 * 60 * 1000,
      );
  
  // backend/src/users/users.service.ts:962
        // Atomically update password and invalidate token
        await queryRunner.manager.update(User, user.id, {
          passwordHash: newHash,
          passwordResetToken: undefined,
          passwordResetExpiry: undefined,
          passwordResetAttempts: 0, // Reset counter on success
        });
  
        await queryRunner.commitTransaction();
  
        return this.findProfileById(user.id);
  ```
- **Fix:** Use a shared password-rotation operation for change and reset that atomically advances a durable session/token version or revocation cutoff. Ensure failure to publish cache state cannot leave a completed password rotation with unrecoverable stale-session authorization.

### [HIGH] Email verification attempt limits are bypassable across methods and concurrent requests

- **File:** `backend/src/users/users.service.ts:807`
- **Problem:** Six-digit codes and long email tokens share emailVerificationToken. verifyEmail hashes any input and searches that column without a user ID or attempt-budget check, so it also accepts a six-digit code after verifyEmailCode's five-attempt cap. A synthetic exhausted code was successfully verified through verifyEmail. Separately, verifyEmailCode reads the attempt count before an unconditional increment; eight concurrent guesses starting at four attempts all proceeded, ending at twelve. HTTP reachability and additional throttling outside this scope were not assumed.
- **Evidence:**

  ```typescript
  // backend/src/users/users.service.ts:683
    async generateEmailVerificationCode(userId: string): Promise<string> {
      const code = crypto.randomInt(100000, 999999).toString();
      const codeHash = crypto.createHash('sha256').update(code).digest('hex');
      const expiry = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes
  
      await this.userRepository
        .createQueryBuilder()
        .update(User)
        .set({
          emailVerificationToken: codeHash,
          emailVerificationExpiry: expiry,
          emailVerificationAttempts: 0,
          lastVerificationSentAt: new Date(),
  
  // backend/src/users/users.service.ts:725
      // Check attempts
      if (user.emailVerificationAttempts >= MAX_EMAIL_VERIFICATION_ATTEMPTS) {
        throw new BadRequestException(
          t('email.verification.tooManyAttempts', lang),
        );
  
  // backend/src/users/users.service.ts:740
      // Compare hashed code
      const codeHash = crypto.createHash('sha256').update(code).digest('hex');
      if (codeHash !== user.emailVerificationToken) {
        await this.userRepository.increment(
          { id: userId },
          'emailVerificationAttempts',
          1,
        );
  
  // backend/src/users/users.service.ts:804
      // Hash the input token to compare with stored hash
      const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  
      const user = await this.userRepository
        .createQueryBuilder('user')
        .addSelect('user.emailVerificationToken')
        .where('user.emailVerificationToken = :tokenHash', { tokenHash })
        .getOne();
  
  // backend/src/users/users.service.ts:824
      await this.userRepository.update(user.id, {
        isEmailVerified: true,
        emailVerificationToken: undefined,
        emailVerificationExpiry: undefined,
      });
  
      return this.findProfileById(user.id);
  ```
- **Fix:** Separate token purposes/storage and require the correct format, user binding, expiry, and attempt policy in every verifier. Reserve attempts and consume the matching credential in a locked or conditional database operation, rather than a separate read/check/increment sequence.

### [HIGH] Unverified-registration mutations rely on stale verification state

- **File:** `backend/src/users/users.service.ts:156`
- **Problem:** refreshUnverifiedRegistration checks a previously loaded User, then asynchronously hashes and updates solely by ID. hardDeleteUnverifiedUser similarly checks a snapshot and later deletes solely by ID. If verification completes between those steps, the refresh can replace a verified account's password/name or deletion can remove the verified account. A synthetic stale unverified snapshot overwrote a currently verified account's password; the deletion criteria likewise contained no verification/provider condition.
- **Evidence:**

  ```typescript
  // backend/src/users/users.service.ts:143
      if (existing.provider !== AuthProvider.EMAIL) {
        throw new BadRequestException(
          'refreshUnverifiedRegistration called on non-EMAIL provider',
        );
      }
      if (existing.isEmailVerified) {
        throw new BadRequestException(
          'refreshUnverifiedRegistration called on already-verified user',
        );
      }
  
      const passwordHash = await bcrypt.hash(data.password, 12);
  
      await this.userRepository.update(existing.id, {
        passwordHash,
        name: data.name,
        emailVerificationToken: undefined,
        emailVerificationExpiry: undefined,
        emailVerificationAttempts: 0,
        lastVerificationSentAt: undefined,
      });
  
  // backend/src/users/users.service.ts:176
    async hardDeleteUnverifiedUser(userId: string): Promise<void> {
      const existing = await this.userRepository.findOne({
        where: { id: userId },
      });
      if (!existing) return;
      if (existing.provider !== AuthProvider.EMAIL) {
        throw new BadRequestException(
          'hardDeleteUnverifiedUser called on non-EMAIL provider',
        );
      }
      if (existing.isEmailVerified) {
        throw new BadRequestException(
          'hardDeleteUnverifiedUser called on already-verified user',
        );
      }
      await this.userRepository.delete(userId);
  ```
- **Fix:** Make the write conditional on the current provider and isEmailVerified=false, checking affected rows, or re-read and lock the row inside the same transaction. Coordinate this with atomic verification-token consumption so the verification and reset/delete transitions have a single winner.

### [HIGH] The declared schema does not enforce unique OAuth identities

- **File:** `backend/src/users/entities/user.entity.ts:34`
- **Problem:** createOrFindOAuthUser calls create directly and relies on a unique-violation exception to recover concurrent signups. The entity's provider/providerId index is not unique; only email is unique and email is nullable. The declared schema therefore permits duplicate rows for the same OAuth identity when email is absent or differs, and findByProviderAndId can return an arbitrary match. Installed TypeORM metadata confirmed the nonunique identity index. A separate migration might add a constraint, but migrations were outside scope, so that deployment assumption is unverified.
- **Evidence:**

  ```typescript
  // backend/src/users/entities/user.entity.ts:33
  @Entity('users')
  @Index(['provider', 'providerId'])
  export class User {
    @PrimaryGeneratedColumn('uuid')
    id: string;
  
    @Column({ type: 'varchar', unique: true, nullable: true })
    email?: string;
  
    @Column({ type: 'varchar', nullable: true, select: false })
    passwordHash?: string;
  
  // backend/src/users/entities/user.entity.ts:52
    @Column({ type: 'varchar', nullable: true, select: false })
    providerId?: string;
  
  // backend/src/users/users.service.ts:102
      try {
        return await this.create(data);
      } catch (err: any) {
        // PostgreSQL unique_violation code = '23505'
        if (err?.code === '23505') {
          // Another concurrent request already inserted this user — look it up.
          if (data.providerId) {
            const existing = await this.findByProviderAndId(
              data.provider,
              data.providerId,
            );
            if (existing) return existing;
          }
          if (data.email) {
            const existing = await this.findByEmail(data.email);
            if (existing) return existing;
          }
  
  // backend/src/users/users.service.ts:325
    async findByProviderAndId(
      provider: AuthProvider,
      providerId: string,
    ): Promise<User | null> {
      return this.userRepository
        .createQueryBuilder('user')
        .addSelect('user.providerId')
        .where('user.provider = :provider', { provider })
        .andWhere('user.providerId = :providerId', { providerId })
        .getOne();
  ```
- **Fix:** Declare and deploy an appropriate unique constraint on non-null provider/providerId identities after reviewing existing duplicates. Make identity resolution an atomic upsert/find operation, and verify the exact constraint involved before recovering a generic unique-violation error by email.

### [HIGH] Post-delete failures strand third-party cleanup with no retryable record

- **File:** `backend/src/users/users.service.ts:535`
- **Problem:** The user row is committed as deleted before the blacklist and external cleanup steps. If the blacklist write fails, the method throws before RevenueCat cleanup or Apple revocation; retrying remove cannot recover because it throws 'User not found'. RevenueCat deletion failures are merely logged after the only stored external identity/token record has gone. A synthetic cache outage deleted the row, made zero RC/Apple cleanup calls, and the retry failed at lookup. The comments describing idempotent recovery do not match the implementation.
- **Evidence:**

  ```typescript
  // backend/src/users/users.service.ts:425
    async remove(id: string, password?: string): Promise<void> {
      const user = await this.userRepository.findOne({
        where: { id },
        select: [
          'id',
          'provider',
          'passwordHash',
          'revenuecatAppUserId',
          'appleRefreshToken',
        ],
      });
      if (!user) throw new NotFoundException('User not found');
  
  // backend/src/users/users.service.ts:522
        const result = await manager.delete('users', { id });
        // affected === 0 means a concurrent termination already removed the
        // row. That is fine — both transactions arrive at the same end state.
        if (result.affected === 0) {
          throw new NotFoundException('User already deleted');
        }
      });
  
  // backend/src/users/users.service.ts:535
      try {
        await this.cacheManager.set(
          `deleted_user:${id}`,
          '1',
          30 * 24 * 60 * 60 * 1000,
        );
      } catch (err) {
        // Surface to the diagnostic pipeline so we can detect Redis outages.
        // V187 P0-A added /users/me 4xx logging; this 5xx will be visible too.
        throw new Error(
          `Account row deleted but blacklist set failed for ${id}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
  
  // backend/src/users/users.service.ts:555
      const rcId = user.revenuecatAppUserId ?? id;
      try {
        await this.rcClient.setSubscriberAttribute(
          rcId,
          '$deleted_at',
          new Date().toISOString(),
        );
        await this.rcClient.deleteSubscriber(rcId);
        this.logger.log(`[remove] RC subscriber marked+deleted for user=${id}`);
      } catch (err) {
        this.logger.warn(
          `[remove] RC subscriber delete failed for user=${id} rcId=${rcId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
  
  // backend/src/users/users.service.ts:580
      if (user.provider === AuthProvider.APPLE) {
        await this.revokeAppleToken(id, user.appleRefreshToken);
      }
  ```
- **Fix:** Atomically create a minimal, protected deletion-work record/outbox with the database purge. Execute blacklist publication and external erasure/revocation as independently retryable steps with recorded outcomes, then erase the temporary identifiers/tokens. Allow idempotent status/retry even after the account row is gone.

### [HIGH] Apple token revocation treats HTTP failures as success

- **File:** `backend/src/users/users.service.ts:610`
- **Problem:** fetch resolves for HTTP error responses, but revokeAppleToken never checks res.ok or the response status and always logs 'token revoked'. It also has no explicit request timeout. A synthetic HTTP 500 was logged as successful revocation, with no retry or failure outcome, leaving the external token revocation unconfirmed after account deletion.
- **Evidence:**

  ```typescript
  // backend/src/users/users.service.ts:602
      try {
        const clientSecret = this.generateAppleClientSecret();
        const params = new URLSearchParams({
          client_id: process.env.APPLE_CLIENT_ID ?? '',
          client_secret: clientSecret,
          token: appleRefreshToken,
          token_type_hint: 'refresh_token',
        });
        const res = await fetch('https://appleid.apple.com/auth/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString(),
        });
        this.logger.log(
          `[remove] Apple token revoked for user=${userId} status=${res.status}`,
        );
      } catch (err) {
        this.logger.warn(
          `[remove] Apple token revoke failed for user=${userId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
  ```
- **Fix:** Require a successful provider response, classify retryable and permanent errors, and enforce a bounded timeout. Record unresolved revocation in the durable deletion workflow rather than reporting success from any HTTP response.

### [HIGH] Consent state and its audit history are not atomic or concurrency-safe

- **File:** `backend/src/users/users.service.ts:1247`
- **Problem:** Consent rows are saved before separate audit inserts, and an entire batch runs without a transaction. An audit failure leaves an effective consent change with no audit record; a later-item failure leaves a partially applied batch. Concurrent read/modify/save requests also derive previousState from stale snapshots, corrupting the audit chain or colliding on first insert. Synthetic execution left a grant persisted after audit failure; concurrent grant/revoke operations both recorded previousState=false even though their transitions were sequentially inconsistent.
- **Evidence:**

  ```typescript
  // backend/src/users/users.service.ts:1214
      for (const consentItem of dto.consents) {
        const { type, isConsented } = consentItem;
        // V115 (V114-4c): silently ignore deprecated consent types — legacy
        // clients or stale state may still try to send them.
        if (this.DEPRECATED_CONSENTS.includes(type)) continue;
        // Always use server-side version to prevent client-side version injection
        const version = this.CONSENT_VERSIONS[type];
  
        // Find existing consent record
        const existingConsent = await this.consentRepository.findOne({
          where: {
            userId,
            consentType: type,
            consentVersion: version,
          },
        });
  
  // backend/src/users/users.service.ts:1233
          const previousState = {
            isConsented: existingConsent.isConsented,
            consentedAt: existingConsent.consentedAt,
            revokedAt: existingConsent.revokedAt,
          };
  
          existingConsent.isConsented = isConsented;
          existingConsent.consentedAt = isConsented
            ? new Date()
            : existingConsent.consentedAt;
          existingConsent.revokedAt = !isConsented ? new Date() : null;
          existingConsent.ipAddress = ipAddress;
          existingConsent.userAgent = userAgent;
  
          await this.consentRepository.save(existingConsent);
  
          // Log audit trail
          await this.logConsentChange({
            userId,
            action: isConsented ? ConsentAction.GRANT : ConsentAction.REVOKE,
            consentType: type,
            previousState,
  
  // backend/src/users/users.service.ts:1278
          await this.consentRepository.save(newConsent);
  
          // Log audit trail
          await this.logConsentChange({
            userId,
            action: isConsented ? ConsentAction.GRANT : ConsentAction.REVOKE,
            consentType: type,
            previousState: null,
  
  // backend/src/users/users.service.ts:1341
      const auditLog = this.auditLogRepository.create({
        userId: data.userId,
        action: data.action,
        consentType: data.consentType,
        previousState: data.previousState ?? undefined,
        newState: data.newState,
        ipAddress: data.ipAddress,
        userAgent: data.userAgent,
      });
  
      await this.auditLogRepository.save(auditLog);
  ```
- **Fix:** Apply the consent batch and its audit inserts through the same transaction-bound repositories. Serialize or version each consent key and use a conflict-safe insert/update so the recorded prior state is the actual committed state. Reject duplicate types within a batch or define their ordering explicitly.

### [HIGH] Deprecated optional grants remain active and cannot be withdrawn through these endpoints

- **File:** `backend/src/users/users.service.ts:1307`
- **Problem:** MARKETING and PRIVACY_OPTIONAL are hidden from status, silently ignored by updateConsents, and excluded from revokeOptionalConsents. Existing granted rows remain isActive()=true, even after the endpoint advertised to revoke all optional consent succeeds. A synthetic marketing grant stayed active and invisible after revokeOptionalConsents. No downstream marketing behavior was assumed; the retained active consent and missing withdrawal path are directly observable within this module.
- **Evidence:**

  ```typescript
  // backend/src/users/users.service.ts:1128
    private readonly DEPRECATED_CONSENTS: ConsentType[] = [
      ConsentType.PRIVACY_OPTIONAL,
      ConsentType.MARKETING,
    ];
  
    /**
     * Get user's consent status for all consent types
     */
    async getConsentsStatus(userId: string): Promise<ConsentsStatusDto> {
      // Validate the user exists (findById throws NotFoundException otherwise).
      await this.findById(userId);
  
      const allConsentTypes = Object.values(ConsentType).filter(
        (type) => !this.DEPRECATED_CONSENTS.includes(type),
      );
  
  // backend/src/users/users.service.ts:1214
      for (const consentItem of dto.consents) {
        const { type, isConsented } = consentItem;
        // V115 (V114-4c): silently ignore deprecated consent types — legacy
        // clients or stale state may still try to send them.
        if (this.DEPRECATED_CONSENTS.includes(type)) continue;
        // Always use server-side version to prevent client-side version injection
        const version = this.CONSENT_VERSIONS[type];
  
  // backend/src/users/users.service.ts:1307
      const optionalTypes = (Object.values(ConsentType) as ConsentType[]).filter(
        (t) =>
          !this.REQUIRED_CONSENTS.includes(t) &&
          !this.DEPRECATED_CONSENTS.includes(t),
      );
  
      const dto = {
        consents: optionalTypes.map((type) => ({
          type,
          version: this.CONSENT_VERSIONS[type],
          isConsented: false,
        })),
  
  // backend/src/users/entities/user-consent.entity.ts:111
    isActive(): boolean {
      return this.isConsented && !this.revokedAt;
  ```
- **Fix:** Keep deprecated grants withdrawable, or explicitly revoke them with an auditable transition when deprecating their purpose. The revoke-all operation should cover every active optional grant, including historical versions/types, while preserving historical evidence separately.

### [HIGH] Quota resets and refunds have no period identity or replay guard

- **File:** `backend/src/subscription/subscription.service.ts:953`
- **Problem:** Usage is one integer with no recorded quota period. The monthly job unconditionally resets every row, so a repeated/overlapping execution can erase generations charged after the first reset. decrementAiTripCount identifies only the user, so a delayed compensation from the previous month can subtract current-month usage. Synthetic reset→increment→reset and new-month increment→old-work refund both ended at zero. Individual SQL increments/decrements are atomic, but the period-level accounting is not.
- **Evidence:**

  ```typescript
  // backend/src/users/entities/user.entity.ts:171
    @Column({ type: 'int', default: 0 })
    aiTripsUsedThisMonth: number;
  
  // backend/src/subscription/subscription.service.ts:472
    async incrementAiTripCount(userId: string): Promise<void> {
      await this.userRepository.increment(
        { id: userId },
        'aiTripsUsedThisMonth',
        1,
      );
  
  // backend/src/subscription/subscription.service.ts:489
    async decrementAiTripCount(userId: string): Promise<void> {
      await this.userRepository
        .createQueryBuilder()
        .update('users')
        .set({
          aiTripsUsedThisMonth: () => 'GREATEST("aiTripsUsedThisMonth" - 1, 0)',
        })
        .where('id = :userId', { userId })
        .execute();
  
  // backend/src/subscription/subscription.service.ts:951
    // Reset AI trip counters on the 1st of each month
    @Cron(CronExpression.EVERY_1ST_DAY_OF_MONTH_AT_MIDNIGHT)
    async resetMonthlyAiTripCounters(): Promise<void> {
      const result = await this.userRepository.update(
        {},
        { aiTripsUsedThisMonth: 0 },
      );
  ```
- **Fix:** Key usage and reservations/refunds by an explicit quota period and generation/charge ID. Make rollover an idempotent conditional transition or derive the current period without destructive global resets. Apply refunds only to the original charge/period and define the scheduler timezone.

### [HIGH] Password-reset transaction cleanup leaks connections and masks intended errors

- **File:** `backend/src/users/users.service.ts:913`
- **Problem:** connect/startTransaction run before the releasing finally block, so startup failure after connection acquisition leaks the runner. Invalid/expired-token branches roll back and throw, then catch rolls back again; the attempt-limit branch commits and throws, then catch tries to roll back the committed transaction. The second rollback can replace the intended client error with TransactionNotStartedError. Synthetic startup failure called release zero times, and an invalid token produced the transaction-state error instead of the intended validation error.
- **Evidence:**

  ```typescript
  // backend/src/users/users.service.ts:913
      const queryRunner = this.dataSource.createQueryRunner();
      await queryRunner.connect();
      await queryRunner.startTransaction();
  
      try {
  
  // backend/src/users/users.service.ts:927
        if (!user) {
          await queryRunner.rollbackTransaction();
          throw new BadRequestException(t('password.reset.invalid', lang));
        }
  
        if (user.passwordResetExpiry && user.passwordResetExpiry < new Date()) {
          await queryRunner.rollbackTransaction();
          throw new BadRequestException(t('password.reset.expired', lang));
        }
  
        // Security: Limit password reset attempts to 5 per token
        // This prevents brute-force attacks even with a valid token
        if (user.passwordResetAttempts >= 5) {
          // Invalidate token after too many attempts
          await queryRunner.manager.update(User, user.id, {
            passwordResetToken: undefined,
            passwordResetExpiry: undefined,
            passwordResetAttempts: 0,
          });
          await queryRunner.commitTransaction();
          throw new BadRequestException(
            t('password.reset.too_many_attempts', lang),
          );
  
  // backend/src/users/users.service.ts:973
      } catch (error) {
        await queryRunner.rollbackTransaction();
        throw error;
      } finally {
        await queryRunner.release();
  ```
- **Fix:** Put connection acquisition/startup inside an encompassing try/finally, release in all cases, and roll back only when a transaction is active. Use one rollback owner and preserve the original error; do not throw a domain error through cleanup code that assumes the transaction is still open.

### [MEDIUM] Profile-upload cleanup is absent from the account-deletion workflow

- **File:** `backend/src/users/users.service.ts:425`
- **Problem:** Profile uploads are written into uploads/profiles and then associated with the user, but account removal loads neither profileImage nor an owned-media reference and the purge only removes database data and external identity records. No file/object cleanup is queued by this workflow. Replacing a photo likewise does not identify the previous upload here. Thus deleting the account row alone does not establish deletion of its uploaded image. External image-service or garbage-collection behavior is outside scope; this finding concerns the missing ownership/cleanup integration in the reviewed workflow.
- **Evidence:**

  ```typescript
  // backend/src/users/users.controller.ts:71
      FileInterceptor('photo', {
        storage: diskStorage({
          destination: (_req, _file, cb) => {
            const uploadDir = join(process.cwd(), 'uploads', 'profiles');
            if (!existsSync(uploadDir)) {
              mkdirSync(uploadDir, { recursive: true });
            }
            cb(null, uploadDir);
          },
          filename: (_req, file, cb) => {
            const uniqueSuffix = `${Date.now()}-${randomBytes(8).toString('hex')}`;
            cb(null, `profile-${uniqueSuffix}${extname(file.originalname)}`);
  
  // backend/src/users/users.controller.ts:107
      const result = await this.imageService.processUpload(file.path, {
        maxWidth: 800,
        maxHeight: 800,
        quality: 85,
        generateThumbnail: false,
      });
      // Update user profile with the new image URL
      await this.usersService.update(userId, {
        profileImage: result.url,
      });
  
  // backend/src/users/users.service.ts:425
    async remove(id: string, password?: string): Promise<void> {
      const user = await this.userRepository.findOne({
        where: { id },
        select: [
          'id',
          'provider',
          'passwordHash',
          'revenuecatAppUserId',
          'appleRefreshToken',
        ],
      });
  
  // backend/src/users/users.service.ts:522
        const result = await manager.delete('users', { id });
        // affected === 0 means a concurrent termination already removed the
        // row. That is fine — both transactions arrive at the same end state.
        if (result.affected === 0) {
          throw new NotFoundException('User already deleted');
        }
      });
  ```
- **Fix:** Track owned upload/object identifiers and enqueue removal of original/derived images as part of the durable account-deletion workflow. Retire replaced images safely and define how external URLs differ from application-owned media. Verify the storage lifecycle separately before claiming account-erasure completeness.

### [MEDIUM] Consent audit IP addresses come directly from caller-supplied forwarding headers

- **File:** `backend/src/users/users.controller.ts:206`
- **Problem:** Both consent mutation endpoints take the first X-Forwarded-For value, falling back to X-Real-IP, and persist it as audit evidence. They do not use a trusted-proxy-aware request address or validate the value before writing inet columns. A synthetic supplied first hop was forwarded unchanged. A proxy that does not strip/rebuild client-supplied headers therefore permits forged audit IPs; invalid strings can instead fail persistence. Proxy configuration was outside scope, so external exploitability depends on that boundary.
- **Evidence:**

  ```typescript
  // backend/src/users/users.controller.ts:199
    async updateConsents(
      @CurrentUser('userId') userId: string,
      @Body() dto: UpdateConsentsDto,
      @Headers('x-forwarded-for') xForwardedFor?: string,
      @Headers('x-real-ip') xRealIp?: string,
      @Headers('user-agent') userAgent?: string,
    ) {
      const ipAddress = xForwardedFor?.split(',')[0]?.trim() || xRealIp;
      await this.usersService.updateConsents(userId, dto, ipAddress, userAgent);
  
  // backend/src/users/users.controller.ts:217
    async revokeOptionalConsents(
      @CurrentUser('userId') userId: string,
      @Headers('x-forwarded-for') xForwardedFor?: string,
      @Headers('x-real-ip') xRealIp?: string,
      @Headers('user-agent') userAgent?: string,
    ) {
      const ipAddress = xForwardedFor?.split(',')[0]?.trim() || xRealIp;
      await this.usersService.revokeOptionalConsents(
        userId,
        ipAddress,
        userAgent,
  
  // backend/src/users/entities/user-consent.entity.ts:82
    @Column({ type: 'inet', nullable: true })
    ipAddress?: string;
  
    @Column({ type: 'text', nullable: true })
    userAgent?: string;
  
  // backend/src/users/entities/consent-audit-log.entity.ts:62
    @Column({ type: 'inet', nullable: true })
    ipAddress?: string;
  
    @Column({ type: 'text', nullable: true })
    userAgent?: string;
  ```
- **Fix:** Derive the address from the request using explicitly configured trusted proxies, validate its IP syntax, and bound/redact other audit metadata as appropriate. Treat user-agent text as client-asserted metadata rather than authenticated evidence.

### [MEDIUM] Security audit failures are swallowed and deletion is recorded before it succeeds

- **File:** `backend/src/users/users.controller.ts:177`
- **Problem:** Password change, data export, and account deletion launch unawaited audit writes with empty catch handlers. Failures disappear without a durable retry or diagnostic signal. ACCOUNT_DELETE is written before password verification and the destructive operation, so an incorrect password can create a deletion action even though nothing was deleted. Synthetic audit rejection still returned password-change success; a rejected deletion still invoked the deletion audit write.
- **Evidence:**

  ```typescript
  // backend/src/users/users.controller.ts:135
      this.auditService
        .log({ userId, action: AuditAction.PASSWORD_CHANGE })
        .catch(() => {});
  
  // backend/src/users/users.controller.ts:161
    async exportData(@CurrentUser('userId') userId: string) {
      const data = await this.usersService.exportUserData(userId);
      this.auditService
        .log({ userId, action: AuditAction.DATA_EXPORT })
        .catch(() => {});
  
  // backend/src/users/users.controller.ts:177
      this.auditService
        .log({ userId, action: AuditAction.ACCOUNT_DELETE })
        .catch(() => {});
      await this.usersService.remove(userId, dto.password);
      return { message: t('account.deleted', parseLang(acceptLanguage)) };
  ```
- **Fix:** Record attempts and completed outcomes distinctly. Publish security audit events through an awaited durable enqueue/outbox or another explicitly reliable mechanism, with failure monitoring and retries. Do not silently drop audit failures or label a failed attempt as a completed deletion.

### [MEDIUM] Mutable DTOs accept null database-required fields and unbounded collections

- **File:** `backend/src/users/dto/update-profile.dto.ts:6`
- **Problem:** IsOptional accepts explicit null, so name:null passes UpdateProfileDto and the controller forwards it to the non-null name column. Interests have no item/array length limits, and consent batches have neither a size bound nor uniqueness by type despite causing serial reads, writes, and audit inserts for every item. Installed class-validator accepted name:null, 2,000 long interests, and repeated consent types. Global request-size limits were not inspected and do not replace field-level contracts.
- **Evidence:**

  ```typescript
  // backend/src/users/dto/update-profile.dto.ts:5
  export class UpdateProfileDto {
    @IsOptional()
    @IsString()
    @MaxLength(100)
    @Transform(stripHtml)
    name?: string;
  
  // backend/src/users/users.controller.ts:59
      const updateData: Record<string, string> = {};
      if (dto.name !== undefined) updateData.name = dto.name;
      if (dto.profileImage !== undefined)
        updateData.profileImage = dto.profileImage;
  
      return this.usersService.update(userId, updateData);
  
  // backend/src/users/entities/user.entity.ts:55
    @Column({ type: 'varchar', length: 100 })
    name: string;
  
  // backend/src/users/dto/update-travel-preferences.dto.ts:18
    @IsOptional()
    @IsArray()
    @IsString({ each: true })
    @Transform(({ value }) =>
      Array.isArray(value)
        ? value.map((v: string) =>
            typeof v === 'string' ? v.replace(/<[^>]*>/g, '') : v,
          )
        : value,
    )
    interests?: string[];
  
  // backend/src/users/dto/consent.dto.ts:22
  export class UpdateConsentsDto {
    @IsArray()
    @ValidateNested({ each: true })
    @Type(() => ConsentItemDto)
    consents: ConsentItemDto[];
  
  // backend/src/users/users.service.ts:1214
      for (const consentItem of dto.consents) {
        const { type, isConsented } = consentItem;
        // V115 (V114-4c): silently ignore deprecated consent types — legacy
        // clients or stale state may still try to send them.
        if (this.DEPRECATED_CONSENTS.includes(type)) continue;
  ```
- **Fix:** Distinguish omitted values from explicit null, allowing null only where the storage/domain permits it. Bound interest counts/item lengths and consent batch size, require unique consent types, and reject malformed requests before database work.

### [MEDIUM] Partial travel-preference updates erase omitted preferences

- **File:** `backend/src/users/users.service.ts:991`
- **Problem:** The PATCH endpoint accepts optional preference fields, but updateTravelPreferences replaces the entire JSONB object. Updating only budget removes existing travelStyle and interests; an empty object clears everything. Synthetic execution of a budget-only patch left only that field. Concurrent partial updates also lose each other's fields because there is no merge/version policy.
- **Evidence:**

  ```typescript
  // backend/src/users/users.controller.ts:141
    @UseGuards(JwtAuthGuard)
    @Patch('me/travel-preferences')
    async updateTravelPreferences(
      @CurrentUser('userId') userId: string,
      @Body() dto: UpdateTravelPreferencesDto,
    ) {
      return this.usersService.updateTravelPreferences(userId, dto);
  
  // backend/src/users/dto/update-travel-preferences.dto.ts:5
  export class UpdateTravelPreferencesDto {
    @IsOptional()
    @IsString()
    @MaxLength(50)
    @Transform(stripHtml)
    budget?: string;
  
    @IsOptional()
    @IsString()
    @MaxLength(50)
    @Transform(stripHtml)
    travelStyle?: string;
  
  // backend/src/users/users.service.ts:983
    async updateTravelPreferences(
      userId: string,
      preferences: {
        budget?: string;
        travelStyle?: string;
        interests?: string[];
      },
    ): Promise<Partial<User>> {
      await this.userRepository.update(userId, {
        travelPreferences: preferences,
      });
      return this.findProfileById(userId);
  ```
- **Fix:** Define PATCH as a validated merge with explicit clearing semantics and perform it atomically, or expose/document whole-object replacement through a suitable contract. Add a version/conflict check when concurrent profile edits must be preserved.

### [MEDIUM] User-data export omits the module's own consent records and audit history

- **File:** `backend/src/users/users.service.ts:1075`
- **Problem:** exportUserData returns user fields, trips, expenses, and notifications, but never queries user_consents or consent_audit_logs even though this module stores consent versions, grant/revocation timestamps, IPs, user agents, and state history. The synthetic export contained only the four data sections plus exportedAt. This is an incomplete data-export implementation; no legal-compliance conclusion is asserted.
- **Evidence:**

  ```typescript
  // backend/src/users/users.service.ts:1091
        trips,
        expenses,
        notifications,
      };
  
  // backend/src/users/entities/user-consent.entity.ts:69
    @Column({ type: 'varchar', length: 20 })
    @Index()
    consentVersion: string;
  
    @Column({ type: 'boolean', default: false })
    isConsented: boolean;
  
    @Column({ type: 'timestamp with time zone', nullable: true })
    consentedAt?: Date;
  
    @Column({ type: 'timestamp with time zone', nullable: true })
    revokedAt: Date | null;
  
    @Column({ type: 'inet', nullable: true })
    ipAddress?: string;
  
    @Column({ type: 'text', nullable: true })
    userAgent?: string;
  
  // backend/src/users/entities/consent-audit-log.entity.ts:56
    @Column({ type: 'jsonb', nullable: true })
    previousState?: Record<string, any>;
  
    @Column({ type: 'jsonb', nullable: true })
    newState?: Record<string, any>;
  
    @Column({ type: 'inet', nullable: true })
    ipAddress?: string;
  
    @Column({ type: 'text', nullable: true })
    userAgent?: string;
  
    @CreateDateColumn({ type: 'timestamp with time zone' })
    @Index()
    createdAt: Date;
  ```
- **Fix:** Include the user's consent records and consent audit history with explicit field projections. Define the supported export coverage, avoid credentials/secrets, and use a bounded consistent snapshot/streaming strategy for large histories.

### [MEDIUM] Subscription sync and status infer inconsistent billing metadata

- **File:** `backend/src/subscription/subscription.service.ts:1031`
- **Problem:** syncFromRc always writes platform=IOS and startedAt=now, regardless of the provider store or original purchase time, and never sets planType. Repeated calls rewrite the start date. It accepts sandbox entitlements, whereas preflight filters them only in its RC layer; after sync, the DB-premium fast path blocks the same purchase. getSubscriptionStatus ignores the stored subscriptionIsSandbox field and guesses from a short yearly duration, so monthly sandbox subscriptions report false. Synthetic sync changed a sandbox account from preflight-allowed to denied and returned isSandbox=false while the stored flag was true.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:105
        select: [
          'id',
          'email',
          'role',
          'subscriptionTier',
          'subscriptionPlatform',
          'subscriptionExpiresAt',
          'subscriptionStartedAt',
          'subscriptionPlanType',
          'aiTripsUsedThisMonth',
        ],
  
  // backend/src/subscription/subscription.service.ts:154
      const isSandbox =
        user.subscriptionPlanType === 'yearly' &&
        !!user.subscriptionStartedAt &&
        !!user.subscriptionExpiresAt &&
        new Date(user.subscriptionExpiresAt).getTime() -
          new Date(user.subscriptionStartedAt).getTime() <
          SANDBOX_YEARLY_THRESHOLD_MS;
  
  // backend/src/subscription/subscription.service.ts:270
      // ── Layer 1: DB tier (fast path) ──────────────────────────────────────
      if (this.isUserPremium(user)) {
        const currentPlan =
          (user.subscriptionPlanType as 'monthly' | 'yearly' | null) || null;
        this.logger.log(
          `Preflight DENY [db]: user ${userId} already premium ` +
            `(plan=${currentPlan}, sku=${safeForLog(sku, 50)})`,
        );
        return {
          canPurchase: false,
          reason: 'already_subscribed',
          currentPlan,
          activeSkus: currentPlan ? [`premium_${currentPlan}`] : [],
  
  // backend/src/subscription/subscription.service.ts:334
          const allActive = info.activeEntitlements;
          const prodActive = allActive.filter((e) => !e.isSandbox);
          rcIsSandboxOnly = allActive.length > 0 && prodActive.length === 0;
          rcActiveSkus = prodActive.map((e) => e.productIdentifier);
  
  // backend/src/subscription/subscription.service.ts:1031
      await this.userRepository.update(userId, {
        subscriptionTier: SubscriptionTier.PREMIUM,
        subscriptionPlatform: SubscriptionPlatform.IOS,
        subscriptionExpiresAt:
          expiresAt ?? new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        subscriptionStartedAt: new Date(),
        subscriptionIsSandbox: isSandboxOnly,
      });
  ```
- **Fix:** Preserve authoritative store, product/plan, purchase start, expiry, and sandbox metadata in the RC client result and reconcile them consistently. Use one explicit sandbox policy across preflight, entitlement grants, and status; report the stored verified sandbox flag instead of a duration heuristic.

### [MEDIUM] Preflight SKU validation rejects products in the server's own mapping

- **File:** `backend/src/subscription/dto/preflight-purchase.dto.ts:19`
- **Problem:** PreflightPurchaseDto permits at most 40 characters and excludes ':', while PLAN_TYPE_BY_PRODUCT_ID explicitly includes Google Play product:basePlan keys and longer iOS product identifiers. A supported mapped monthly base-plan SKU failed installed DTO validation. Although sku is optional and currently used mainly for logging, clients that send the mapped value can be blocked before purchase preflight runs.
- **Evidence:**

  ```typescript
  // backend/src/subscription/dto/preflight-purchase.dto.ts:16
  export class PreflightPurchaseDto {
    @IsOptional()
    @IsString()
    @MaxLength(40)
    @Matches(/^[a-z0-9_.-]+$/, {
      message: 'sku must be lowercase alphanumeric, dot, dash, or underscore',
    })
    sku?: string;
  
  // backend/src/subscription/constants.ts:29
    // App Store Connect product IDs (iOS)
    'com.longpapa82.travelplanner.premium.monthly': 'monthly',
    // Google Play base plan format: <productId>:<basePlanId>
    'travelplanner_premium_monthly:monthly-base': 'monthly',
    travelplanner_premium_monthly: 'monthly',
  
  // backend/src/subscription/constants.ts:39
    // App Store Connect product IDs (iOS)
    'com.longpapa82.travelplanner.premium.yearly': 'yearly',
    // Google Play base plan format: <productId>:<basePlanId>
    'travelplanner_premium_yearly:yearly-base': 'yearly',
    travelplanner_premium_yearly: 'yearly',
  ```
- **Fix:** Align the accepted canonical SKU formats and length bounds with the server's product mapping. Keep control-character rejection and validate product/base-plan components explicitly rather than applying an incompatible generic product-ID regex.

### [MEDIUM] Large services and duplicated policies obscure security invariants

- **File:** `backend/src/subscription/subscription.service.ts:500`
- **Problem:** users.service.ts has 1,423 lines and subscription.service.ts has 1,050. AST inspection found 14 function/method source spans over 50 lines, including the webhook handler at 268 lines, preflight at 200, transfer at 101, and consent updates at 92; UsersService reaches five nested control-flow constructs. Counts include signatures/decorators. Historical comments claim transactional webhook processing and idempotent deletion recovery that the current code does not implement. Entitlement, password rotation, cleanup, and metadata policies are duplicated across paths, producing the inconsistencies above.
- **Evidence:**

  ```typescript
  // backend/src/subscription/subscription.service.ts:513
      // V187 wraps the dedup INSERT and (resolved below) the user-update
      // call in a single transaction. We also fail loudly with a 5xx if
      // the dedup table itself is unreachable, so RevenueCat retries the
      // event — that is the correct semantics, not "drop the guard".
      //
      // `result.raw` shape: TypeORM 0.3 + pg returns `[]` when the conflict
      // path took effect, `[{}]` when the row was newly inserted. Some pg
      // configurations (older drivers) return `undefined` instead of `[]`.
      // We treat any falsy / zero-length raw as a duplicate.
  
  // backend/src/subscription/subscription.service.ts:532
          const result = await this.processedWebhookEventRepository
            .createQueryBuilder()
            .insert()
            .values({
              eventId: String(eventId),
              source: 'rc',
              eventType: event.type || null,
              userId: null, // resolved below; we update after handler completes
            })
            .orIgnore() // INSERT ... ON CONFLICT DO NOTHING
            .execute();
  
  // backend/src/users/users.service.ts:419
     * The transaction wraps the DB delete; the blacklist set is sequenced
     * AFTER commit so a successful response always implies the row is gone.
     * If the blacklist set fails after commit we rethrow — the client retries
     * and the second attempt becomes a no-op (user already deleted) but the
     * blacklist will be set on retry. Idempotent.
  
  // backend/src/users/users.service.ts:436
      if (!user) throw new NotFoundException('User not found');
  
  // backend/src/users/users.service.ts:1205
    async updateConsents(
      userId: string,
      dto: UpdateConsentsDto,
      ipAddress?: string,
      userAgent?: string,
    ): Promise<void> {
      // Validate the user exists (findById throws NotFoundException otherwise).
      await this.findById(userId);
  
      for (const consentItem of dto.consents) {
        const { type, isConsented } = consentItem;
        // V115 (V114-4c): silently ignore deprecated consent types — legacy
        // clients or stale state may still try to send them.
        if (this.DEPRECATED_CONSENTS.includes(type)) continue;
  ```
- **Fix:** Extract cohesive entitlement reconciliation, purchase-intent, credential-rotation, consent-transaction, and deletion-workflow components. Centralize each invariant across entry points, remove unused/historical policy code, and update comments to describe verified behavior. Keep orchestration separate from short database transactions.

**Clean areas:** The reviewed account mutation routes derive the subject from CurrentUser and apply JWT guards; profile updates explicitly allowlist name/profileImage rather than accepting tier or role changes. Public profile reads use a UUID pipe and a limited projection that excludes email and credentials. New accounts explicitly start free, and normal subscription sync derives the RC identity on the server rather than accepting a client-claimed tier. With a configured secret, webhook authorization uses a length-checked timing-safe comparison; production rejects a missing secret. Recognized RC network/server failures deny purchase preflight. The webhook event ID is a primary key, and concurrent duplicate delivery was suppressed on the successful path, subject to the transaction gap above. Inspected SQL values are parameterized; counter increments/decrements use database expressions, and the decrement is clamped at zero. Password change checks the current bcrypt password, email-account deletion requires password reauthentication, and generated verification/reset tokens are cryptographically random and hashed before storage. Consent versions come from server configuration; both consent entities declare cascading deletion, and consent identity/version has a unique index. Sensitive user columns generally use select:false, and error-log identifier redaction shares the database deletion transaction. No confirmed direct profile mass-assignment escalation, raw SQL injection, or dead lookup guard was found in these directories. These observations do not establish complete erasure or authorization behavior in unreviewed modules.

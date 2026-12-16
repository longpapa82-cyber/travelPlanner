Reviewed all **29 non-spec TypeScript files (2,801 physical lines)** in `backend/src/expenses/`, `social/`, `places/`, `notifications/`, `email/`, and `config/`. Found **22 findings: 0 CRITICAL, 13 HIGH, 6 MEDIUM, and 3 LOW**. The most consequential defects affect expense participant validation and monetary integrity, destructive/non-atomic updates, social counters, push-token removal and delivery reporting, SMTP encryption, JWT secret validation, and migration database security. Review date: 2026-12-16.

**Scope and validation:** Every file listed below was inspected. Selected modules were transpiled in memory and exercised with synthetic inputs, real class-validator/class-transformer metadata, mocked repositories/provider clients/mailers, and controlled configuration/clock values. Concurrency and partial-failure tests covered expense updates and follow/like mutations. An uninitialized TypeORM DataSource was used only to build a synthetic update query; SMTP negotiation and MIME header tests ran against dependency code with no socket or transport delivery. No live server, database connection, real network/email request, temporary test file, or source modification was used. All 31 existing files in the six directories, including two unreviewed spec files, matched the pre-review hashes. Existing working-tree changes were preserved. Auth implementations, global validation/throttler wiring, user/trip entities outside scope, migrations, and deployed credentials/configuration were not reviewed. The `.hbs` template directory referenced by EmailModule is outside these six directories and was not inspected, so actual template escaping and upstream recipient validation cannot be fully assessed here.

**Structural checks:** Nine functions/methods exceed 50 physical lines. The largest file is `expenses.service.ts` at 529 lines; no file exceeds 800 lines. No function exceeded four nested control-flow levels under the AST measure used. Long methods and duplication are discussed in their module sections.

**Files reviewed** (relative to `backend/src/`):

| File | Lines |
| --- | ---: |
| `expenses/dto/create-expense.dto.ts` | 64 |
| `expenses/dto/settle-expense.dto.ts` | 7 |
| `expenses/dto/update-expense.dto.ts` | 4 |
| `expenses/entities/expense-split.entity.ts` | 41 |
| `expenses/entities/expense.entity.ts` | 83 |
| `expenses/expenses.controller.ts` | 103 |
| `expenses/expenses.module.ts` | 15 |
| `expenses/expenses.service.ts` | 529 |
| `social/entities/follow.entity.ts` | 37 |
| `social/entities/trip-like.entity.ts` | 38 |
| `social/social.controller.ts` | 112 |
| `social/social.module.ts` | 20 |
| `social/social.service.ts` | 385 |
| `places/mapbox.service.ts` | 124 |
| `places/places.controller.ts` | 24 |
| `places/places.module.ts` | 13 |
| `places/places.service.ts` | 170 |
| `notifications/entities/notification.entity.ts` | 56 |
| `notifications/notifications.controller.ts` | 68 |
| `notifications/notifications.module.ts` | 14 |
| `notifications/notifications.service.ts` | 199 |
| `email/email.module.ts` | 66 |
| `email/email.service.ts` | 398 |
| `config/data-source.ts` | 28 |
| `config/database.config.ts` | 69 |
| `config/email.config.ts` | 17 |
| `config/jwt.config.ts` | 28 |
| `config/marketing.config.ts` | 45 |
| `config/oauth.config.ts` | 44 |

## Expenses

### [HIGH] A payer-only update bypasses trip-participant validation

- **File:** `backend/src/expenses/expenses.service.ts:285`
- **Problem:** Participant validation is inside the branch that runs only when splits or amount changes. UpdateExpenseDto independently allows paidByUserId, and the later update spreads that value into the entity. A valid payer-only DTO naming an outsider UUID reached repository.update without any participant query; the expense then credited a user outside the trip. Trip access for the caller was checked, so this is a bypass of the financial participant invariant, not a demonstrated ability to read another trip's expenses.
- **Evidence:**

  `backend/src/expenses/expenses.service.ts:284`

  ```typescript
      // If splits or amount are being updated, recalculate
      if (dto.splits || dto.amount !== undefined) {
        const newAmount =
          dto.amount !== undefined ? dto.amount : Number(expense.amount);
        const newSplits =
          dto.splits ||
          expense.splits.map((s) => ({
            userId: s.userId,
            amount: Number(s.amount),
          }));
        const newMethod = dto.splitMethod || expense.splitMethod;
  
        // Validate participants
        const allUserIds = [
          dto.paidByUserId || expense.paidByUserId,
          ...newSplits.map((s) => s.userId),
        ];
        const uniqueUserIds = [...new Set(allUserIds)];
        await this.verifyTripParticipants(tripId, uniqueUserIds);
  ```

  `backend/src/expenses/expenses.service.ts:326`

  ```typescript
      // Update expense fields (exclude splits from the update object)
      const { splits: _splits, ...updateFields } = dto;
      if (Object.keys(updateFields).length > 0) {
        await this.expenseRepository.update(expenseId, updateFields);
      }
  ```

- **Fix:** Validate the effective payer whenever paidByUserId changes, regardless of whether amounts/splits change. Validate the complete proposed expense state before mutation, and explicitly allowlist updatable fields rather than relying only on external validation-pipe configuration.

### [HIGH] Updating an expense can delete valid splits before rejecting the request

- **File:** `backend/src/expenses/expenses.service.ts:304`
- **Problem:** The update deletes old splits before calculateSplits can reject the proposed total. The split delete, replacement save, and parent update also have no enclosing transaction/lock. A synthetic exact expense totaling 10 with one split of 10 lost all splits when PATCH amount=20 failed validation. A second test failed the parent update after inserting replacement splits, leaving parent amount 10 and split total 20. Two overlapping valid updates left two rows for the same user totaling 50 while the parent amount was 20. ExpenseSplit declares no unique (expenseId,userId) constraint to stop the latter state.
- **Evidence:**

  `backend/src/expenses/expenses.service.ts:304`

  ```typescript
        // Remove old splits
        await this.expenseSplitRepository.delete({ expenseId });
  
        // Calculate new splits
        const splitEntries = this.calculateSplits(
          newAmount,
          newSplits,
          newMethod,
        );
  
        // Create new splits
        const newSplitEntities = splitEntries.map((entry) =>
          this.expenseSplitRepository.create({
            expenseId,
            userId: entry.userId,
            amount: entry.amount,
            isSettled: false,
          }),
        );
        await this.expenseSplitRepository.save(newSplitEntities);
  ```

  `backend/src/expenses/expenses.service.ts:326`

  ```typescript
      // Update expense fields (exclude splits from the update object)
      const { splits: _splits, ...updateFields } = dto;
      if (Object.keys(updateFields).length > 0) {
        await this.expenseRepository.update(expenseId, updateFields);
      }
  ```

  `backend/src/expenses/entities/expense-split.entity.ts:12`

  ```typescript
  @Entity('expense_splits')
  export class ExpenseSplit {
    @PrimaryGeneratedColumn('uuid')
    id: string;
  
    @Column('uuid')
    expenseId: string;
  ```

- **Fix:** Build and validate the entire replacement state before any delete. Perform split replacement and parent update in one transaction with an expense-row lock or optimistic version check. Add a declared/database unique key on (expenseId,userId) after resolving existing duplicates. Reject null updates to required columns before reaching this path; PartialType currently permits amount=null.

### [HIGH] Resubmitting unchanged splits reopens settled debts

- **File:** `backend/src/expenses/expenses.service.ts:315`
- **Problem:** Every replacement split is created with isSettled=false, and the old rows are deleted even when the supplied participants/amounts are unchanged. A synthetic update resubmitting the same single split of 10 changed its settled state from true to false. Subsequent balance/settlement calculations therefore ask for an amount that had already been marked paid. Amount edits also erase all prior settlement information rather than recording only the outstanding adjustment.
- **Evidence:**

  `backend/src/expenses/expenses.service.ts:304`

  ```typescript
        // Remove old splits
        await this.expenseSplitRepository.delete({ expenseId });
  ```

  `backend/src/expenses/expenses.service.ts:314`

  ```typescript
        // Create new splits
        const newSplitEntities = splitEntries.map((entry) =>
          this.expenseSplitRepository.create({
            expenseId,
            userId: entry.userId,
            amount: entry.amount,
            isSettled: false,
          }),
        );
        await this.expenseSplitRepository.save(newSplitEntities);
  ```

- **Fix:** Preserve settlement state for unchanged obligations and define explicit adjustment/reversal rules for changed amounts. Prefer a durable payment/settlement ledger or disallow ordinary edits to settled obligations; do not infer that prior payments disappear when expense fields are edited.

### [HIGH] Changing only splitMethod leaves the previous allocation unchanged

- **File:** `backend/src/expenses/expenses.service.ts:285`
- **Problem:** splitMethod is independently updatable, but it is absent from the recalculation trigger. Updating an exact 10 expense with shares 2 and 8 using only {splitMethod:'equal'} saved method='equal' while retaining shares 2 and 8. The stored method and payable amounts then contradict each other.
- **Evidence:**

  `backend/src/expenses/expenses.service.ts:284`

  ```typescript
      // If splits or amount are being updated, recalculate
      if (dto.splits || dto.amount !== undefined) {
        const newAmount =
          dto.amount !== undefined ? dto.amount : Number(expense.amount);
        const newSplits =
          dto.splits ||
          expense.splits.map((s) => ({
            userId: s.userId,
            amount: Number(s.amount),
          }));
        const newMethod = dto.splitMethod || expense.splitMethod;
  
  ```

  `backend/src/expenses/expenses.service.ts:326`

  ```typescript
      // Update expense fields (exclude splits from the update object)
      const { splits: _splits, ...updateFields } = dto;
      if (Object.keys(updateFields).length > 0) {
        await this.expenseRepository.update(expenseId, updateFields);
      }
  ```

- **Fix:** Include split-method changes in effective-state validation/recalculation. Define the required input when changing to exact allocation, and persist the new method and its corresponding shares together in the same transaction.

### [HIGH] Cent arithmetic can create negative shares, unequal totals, and unbalanced penny debts

- **File:** `backend/src/expenses/expenses.service.ts:183`
- **Problem:** Rounding each equal share first and subtracting all excess from the first user can make that share negative: 0.02 split among four users produced [-0.01,0.01,0.01,0.01]. Exact splitting accepts a one-cent discrepancy, so total 10 with shares summing to 9.99 passed. DTO validation also accepted total 1.005 although the entity uses decimal(12,2); the equal algorithm produced a share of 1.00 from that input. Separately, a one-cent debt debited the debtor but did not credit the payer because owedToPayer must exceed 0.01, and settlement filters dropped that debt altogether. These are verified monetary-conservation failures, not just display rounding.
- **Evidence:**

  `backend/src/expenses/expenses.service.ts:183`

  ```typescript
      if (method === SplitMethod.EQUAL) {
        const perPerson = Math.round((totalAmount / splits.length) * 100) / 100;
        // Handle rounding: give remainder to the first person
        const remainder =
          Math.round((totalAmount - perPerson * splits.length) * 100) / 100;
  
        return splits.map((s, index) => ({
          userId: s.userId,
          amount: index === 0 ? perPerson + remainder : perPerson,
        }));
      }
  
      // Exact method: validate that splits sum to total (using integer arithmetic)
      const splitTotalCents = splits.reduce(
        (sum, s) => sum + Math.round(Number(s.amount || 0) * 100),
        0,
      );
      const totalCents = Math.round(totalAmount * 100);
  
      if (Math.abs(splitTotalCents - totalCents) > 1) {
  ```

  `backend/src/expenses/expenses.service.ts:408`

  ```typescript
        // Payer gets +owedToPayer (only what others owe, excluding payer's own share)
        if (owedToPayer > 0.01) {
          if (!balanceMap.has(payerId)) {
            balanceMap.set(payerId, { name: payerName, balance: 0 });
          }
          balanceMap.get(payerId)!.balance += owedToPayer;
        }
  ```

  `backend/src/expenses/expenses.service.ts:439`

  ```typescript
      // Separate creditors (positive balance) and debtors (negative balance)
      const creditors = balances
        .filter((b) => b.balance > 0.01)
        .map((b) => ({ ...b }))
        .sort((a, b) => b.balance - a.balance);
  
      const debtors = balances
        .filter((b) => b.balance < -0.01)
        .map((b) => ({ ...b, balance: Math.abs(b.balance) }))
        .sort((a, b) => b.balance - a.balance);
  ```

  `backend/src/expenses/dto/create-expense.dto.ts:35`

  ```typescript
    @IsNumber()
    @Min(0)
    @Max(100000000)
    amount: number;
  ```

- **Fix:** Validate supported currency precision and use integer minor units throughout calculations. Allocate floor-divided units plus one extra unit to selected participants, never a negative remainder. Require exact equality of total units, preserve every nonzero unit in balances/settlements, and add matching nonnegative/uniqueness constraints where appropriate.

### [HIGH] Balances and settlement suggestions add different currencies together

- **File:** `backend/src/expenses/expenses.service.ts:392`
- **Problem:** Each expense stores a currency, but getBalances accumulates raw amounts only by userId and SettlementEntry has no currency. A mock containing a 10 USD debt and a 1,000 JPY debt for the same users returned balances +/-1,010 and one settlement of 1,010 with no denomination. The result is not a valid amount to pay and can materially overstate or understate debts.
- **Evidence:**

  `backend/src/expenses/expenses.service.ts:377`

  ```typescript
      // Accumulate balances per user (only unsettled splits count)
      const balanceMap = new Map<string, { name: string; balance: number }>();
  
      for (const expense of expenses) {
        const payerId = expense.paidByUserId;
        const payerName = expense.paidBy?.name || 'Unknown';
  
        // Only count unsettled splits for balance calculation
        const unsettledSplits = expense.splits.filter((s) => !s.isSettled);
  
        // Calculate how much others (non-payer) owe to the payer
        let owedToPayer = 0;
        for (const split of unsettledSplits) {
          const splitUserId = split.userId;
          const splitUserName = split.user?.name || 'Unknown';
          const splitAmount = Number(split.amount);
  ```

  `backend/src/expenses/expenses.service.ts:399`

  ```typescript
          // Others owe this amount to the payer
          owedToPayer += splitAmount;
  
          if (!balanceMap.has(splitUserId)) {
            balanceMap.set(splitUserId, { name: splitUserName, balance: 0 });
          }
          balanceMap.get(splitUserId)!.balance -= splitAmount;
  ```

  `backend/src/expenses/expenses.service.ts:462`

  ```typescript
        if (transferAmount > 0.01) {
          settlements.push({
            fromUserId: debtor.userId,
            fromUserName: debtor.userName,
            toUserId: creditor.userId,
            toUserName: creditor.userName,
            amount: transferAmount,
          });
  ```

- **Fix:** Group balances and transfers by normalized currency, including currency in response types. Alternatively, require one trip settlement currency and store explicit conversion rate/date and converted minor units. Never aggregate unrelated denominations as plain numbers.

### [MEDIUM] Private expense descriptions are logged without PII or control-character sanitization

- **File:** `backend/src/expenses/expenses.service.ts:160`
- **Problem:** The create log includes the complete description and amount. The DTO strips HTML but permits embedded newlines and sensitive plain text. A DTO containing `synthetic@example.test\n[ERROR] fake entry` passed validation and produced that exact newline/email inside the captured operational log. This duplicates private trip financial details in general logs and permits forged-looking log lines.
- **Evidence:**

  `backend/src/expenses/dto/create-expense.dto.ts:29`

  ```typescript
  export class CreateExpenseDto {
    @IsString()
    @MaxLength(200)
    @Transform(stripHtml)
    description: string;
  ```

  `backend/src/expenses/expenses.service.ts:160`

  ```typescript
      this.logger.log(
        `Created expense ${saved.id} for trip ${tripId}: ${dto.description} (${dto.amount} ${dto.currency || 'USD'})`,
      );
  ```

- **Fix:** Log the expense/trip identifiers and outcome rather than the free-text description. If any user text is necessary, apply bounded control-character sanitization and PII redaction before logging, with an explicit retention/access policy.

### [LOW] Expense update and balance calculation mix several policies in long methods

- **File:** `backend/src/expenses/expenses.service.ts:267`
- **Problem:** AST inspection measured update at 69 physical lines and getBalances at 64. Update combines access, participant validation, monetary calculation, destructive persistence, and logging; balance/settlement code repeats thresholds and mutable accumulation. This organization makes the financial invariants and transaction boundary difficult to review consistently.
- **Evidence:**

  `backend/src/expenses/expenses.service.ts:294`

  ```typescript
        const newMethod = dto.splitMethod || expense.splitMethod;
  
        // Validate participants
        const allUserIds = [
          dto.paidByUserId || expense.paidByUserId,
          ...newSplits.map((s) => s.userId),
        ];
        const uniqueUserIds = [...new Set(allUserIds)];
        await this.verifyTripParticipants(tripId, uniqueUserIds);
  
        // Remove old splits
        await this.expenseSplitRepository.delete({ expenseId });
  
        // Calculate new splits
        const splitEntries = this.calculateSplits(
          newAmount,
          newSplits,
          newMethod,
  ```

  `backend/src/expenses/expenses.service.ts:417`

  ```typescript
      // Convert to array and sort by balance descending
      const balances: BalanceEntry[] = Array.from(balanceMap.entries())
        .map(([uid, data]) => ({
          userId: uid,
          userName: data.name,
          balance: Math.round(data.balance * 100) / 100,
        }))
        .sort((a, b) => b.balance - a.balance);
  ```

- **Fix:** Extract pure money/allocation functions and an explicit validated update plan, then keep persistence in one focused transaction. Centralize minor-unit and currency rules and share the participant/access predicates without weakening them.

## Social

### [HIGH] Relationship rows and their counters can commit only partially

- **File:** `backend/src/social/social.service.ts:54`
- **Problem:** Follow/like rows and their cached counts are written through separate awaited operations without a transaction. In a mock where follow insertion succeeded but the first counter update failed, the follow row remained with both counts unchanged. Retrying returned early because the row already existed, permanently preserving the mismatch. Unfollow/unlike likewise remove the relationship before updating counts. SQL arithmetic makes each counter update atomic, but does not make the multi-record operation atomic.
- **Evidence:**

  `backend/src/social/social.service.ts:46`

  ```typescript
      // Idempotent follow — silently succeed if already following
      const existing = await this.followRepository.findOne({
        where: { followerId, followingId },
      });
      if (existing) {
        return;
      }
  
      await this.followRepository.save(
        this.followRepository.create({ followerId, followingId }),
      );
  
      // Atomic counter increments
      await this.userRepository
        .createQueryBuilder()
        .update(User)
        .set({ followingCount: () => '"followingCount" + 1' })
        .where('id = :id', { id: followerId })
        .execute();
  
      await this.userRepository
        .createQueryBuilder()
        .update(User)
        .set({ followersCount: () => '"followersCount" + 1' })
        .where('id = :id', { id: followingId })
        .execute();
  ```

  `backend/src/social/social.service.ts:191`

  ```typescript
      await this.tripLikeRepository.save(
        this.tripLikeRepository.create({ userId, tripId }),
      );
  
      // Atomic increment
      await this.tripRepository
        .createQueryBuilder()
        .update(Trip)
        .set({ likesCount: () => '"likesCount" + 1' })
        .where('id = :id', { id: tripId })
        .execute();
  ```

- **Fix:** Commit each relationship transition and all associated counter deltas in one transaction, or derive counts from the relation table. Tie deltas to a confirmed inserted/deleted row, reconcile existing drift, and dispatch notifications only after successful commit (for example through an outbox).

### [HIGH] Concurrent unfollow/unlike requests decrement counts for rows already removed

- **File:** `backend/src/social/social.service.ts:92`
- **Problem:** Two requests can both read the same relationship before either removes it; both then decrement counters regardless of whether their delete affected a row. Concurrent synthetic unfollows left one actual following row but followingCount=0. Concurrent unlikes left another user's like present but likesCount=0. GREATEST(...,0) prevents negatives while hiding the discrepancy, so a user can reduce other users' counted engagement through overlapping removals. On the insertion side, declared unique keys prevent duplicate rows, but simultaneous follow calls can still surface an unhandled 23505 instead of the advertised idempotent success.
- **Evidence:**

  `backend/src/social/social.service.ts:92`

  ```typescript
    async unfollow(followerId: string, followingId: string): Promise<void> {
      const existing = await this.followRepository.findOne({
        where: { followerId, followingId },
      });
      if (!existing) {
        return; // Idempotent — already not following
      }
  
      await this.followRepository.remove(existing);
  
      await this.userRepository
        .createQueryBuilder()
        .update(User)
        .set({ followingCount: () => 'GREATEST("followingCount" - 1, 0)' })
        .where('id = :id', { id: followerId })
        .execute();
  ```

  `backend/src/social/social.service.ts:224`

  ```typescript
    async unlikeTrip(userId: string, tripId: string): Promise<void> {
      const existing = await this.tripLikeRepository.findOne({
        where: { userId, tripId },
      });
      if (!existing) {
        return; // Idempotent — already not liked
      }
  
      await this.tripLikeRepository.remove(existing);
  
      await this.tripRepository
        .createQueryBuilder()
        .update(Trip)
        .set({ likesCount: () => 'GREATEST("likesCount" - 1, 0)' })
        .where('id = :id', { id: tripId })
        .execute();
  ```

- **Fix:** Use a conditional delete keyed by the actor/target pair and decrement only when its affected-row count is one, within the relationship/counter transaction. Use insert-on-conflict semantics or narrowly handle the known pair-uniqueness conflict so duplicate creation requests do not fail or increment twice.

## Places

### [MEDIUM] Provider budgets omit detail-call fan-out and reset with each service instance

- **File:** `backend/src/places/places.service.ts:124`
- **Problem:** One autocomplete increments monthlyCount once, then immediately calls Place Details for every prediction, even though the user may select none. A three-prediction mock generated four Google HTTP calls with a counter delta of one. Those detail calls have neither a separate budget nor a concurrency limit. Both provider counters also live only in memory: an exhausted Mapbox instance and a fresh instance with the same configured token reported unavailable and fully available respectively. Restarts/replicas therefore defeat the intended account-level monthly cap. This finding concerns actual request accounting; no current provider price/session-billing claim is assumed.
- **Evidence:**

  `backend/src/places/places.service.ts:84`

  ```typescript
      try {
        this.monthlyCount++;
        const params: Record<string, string> = {
          input: input.trim(),
          key: this.apiKey,
          language,
          types: 'establishment|geocode',
        };
        if (sessionToken) {
          params.sessiontoken = sessionToken;
  ```

  `backend/src/places/places.service.ts:122`

  ```typescript
        // Fetch coordinates for each prediction via Place Details API
        // Google session billing: autocomplete + details = single session charge
        const predictions: PlacePrediction[] = await Promise.all(
          rawPredictions.map(async (pred: PlacePrediction) => {
            try {
              const detailParams: Record<string, string> = {
                place_id: pred.placeId,
                key: this.apiKey!,
                fields: 'geometry',
              };
              if (sessionToken) detailParams.sessiontoken = sessionToken;
              const { data: detailData } = await axios.get(
                'https://maps.googleapis.com/maps/api/place/details/json',
                { params: detailParams, timeout: 3000 },
              );
  ```

  `backend/src/places/mapbox.service.ts:9`

  ```typescript
    private readonly accessToken: string | null = null;
    private readonly MONTHLY_LIMIT = 95000; // Stay under 100,000 free tier
    private monthlyCount = 0;
    private currentMonth = new Date().getMonth();
  ```

- **Fix:** Fetch details on selection or impose an explicit bounded enrichment policy. Account for every relevant request category using a shared durable year/month budget with defined reset semantics, and bound outbound concurrency. Keep per-user throttling separate from account-wide provider limits.

### [MEDIUM] Provider failures are returned as successful empty searches

- **File:** `backend/src/places/places.service.ts:157`
- **Problem:** Timeouts, HTTP 5xx, parsing errors, and many provider status errors resolve to predictions=[] with available=true. Synthetic timeout failures produced this result from both Mapbox and the final Google fallback. The error is logged, but callers cannot distinguish a real zero-result search from failed infrastructure; malformed provider arrays can take the same path. The normal success log also says 'with coords' even when individual detail failures leave coordinates absent.
- **Evidence:**

  `backend/src/places/mapbox.service.ts:105`

  ```typescript
      } catch (error: any) {
        this.logger.error(`Mapbox geocoding error: ${error.message}`);
  
        // Check for API errors
        if (error.response?.status === 401 || error.response?.status === 403) {
          return { predictions: [], available: false };
        }
  
        return { predictions: [], available: true };
  ```

  `backend/src/places/places.service.ts:101`

  ```typescript
        if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
          this.logger.warn(
            `Places API status: ${data.status} — ${data.error_message || ''}`,
          );
          // Return available:false when API is denied or has errors
          if (
            data.status === 'REQUEST_DENIED' ||
            data.status === 'OVER_QUERY_LIMIT'
          ) {
            return { predictions: [], available: false };
          }
          return { predictions: [], available: true };
        }
  ```

  `backend/src/places/places.service.ts:153`

  ```typescript
        this.logger.log(
          `Google Places success: ${predictions.length} results (with coords)`,
        );
        return { predictions, available: true };
      } catch (error: any) {
        this.logger.error(`Google Places error: ${error.message}`);
        return { predictions: [], available: true };
      }
  ```

- **Fix:** Represent no-match, degraded/partial results, quota/auth unavailability, and transient provider failure distinctly. Preserve the fallback behavior, but return an explicit failure/degraded signal when all providers fail and record truthful per-provider/detail outcomes.

### [MEDIUM] Place-search inputs and provider coordinates lack runtime shape validation

- **File:** `backend/src/places/places.controller.ts:14`
- **Problem:** Query parameters are annotated as strings but have no DTO/pipes that enforce type or length. Passing a repeated-parameter array into the controller/service boundary threw `input.trim is not a function` before the try/catch. Provider data is cast through any and its coordinates are returned directly: a synthetic Mapbox center=[999,'bad'] yielded longitude=999 and latitude='bad' despite the numeric interface. These are reproducible boundary failures; no database persistence of those values was assumed.
- **Evidence:**

  `backend/src/places/places.controller.ts:13`

  ```typescript
    async autocomplete(
      @Query('input') input: string,
      @Query('sessionToken') sessionToken?: string,
      @Query('language') language?: string,
    ) {
      return this.placesService.autocomplete(
        input,
        sessionToken,
        language || 'en',
      );
  ```

  `backend/src/places/places.service.ts:43`

  ```typescript
      if (!input || input.trim().length < 2) {
        return { predictions: [], available: true };
      }
  ```

  `backend/src/places/mapbox.service.ts:93`

  ```typescript
            return {
              placeId: feature.id,
              description: feature.place_name,
              mainText,
              secondaryText,
              latitude: feature.center?.[1],
              longitude: feature.center?.[0],
            };
  ```

- **Fix:** Validate query strings, lengths, language/session-token formats, and repeated-parameter behavior before calling providers. Validate provider response arrays/objects and require finite in-range numeric coordinates; reject or mark malformed results as degraded instead of treating type assertions as validation.

### [LOW] Long provider methods duplicate quota, parsing, and failure policy

- **File:** `backend/src/places/places.service.ts:38`
- **Problem:** AST inspection measured autocomplete at 124 physical lines and geocodeForward at 90. Provider fallback, monthly counters, HTTP calls, response mapping, per-result enrichment, and logging are interleaved, while reset/availability logic is duplicated between providers. This makes it harder to keep accounting and failure contracts consistent.
- **Evidence:**

  `backend/src/places/places.service.ts:70`

  ```typescript
      // ===== 2. Fallback to Google Places =====
      // Reset counter on new month
      const now = new Date();
      if (now.getMonth() !== this.currentMonth) {
        this.currentMonth = now.getMonth();
        this.monthlyCount = 0;
      }
  
      // No API key or exceeded free limit → return unavailable
      if (!this.apiKey || this.monthlyCount >= this.MONTHLY_LIMIT) {
        this.logger.warn('Google Places unavailable (no key or limit exceeded)');
        return { predictions: [], available: false };
      }
  
      try {
        this.monthlyCount++;
  ```

  `backend/src/places/mapbox.service.ts:30`

  ```typescript
      // Reset counter on new month
      const now = new Date();
      if (now.getMonth() !== this.currentMonth) {
        this.currentMonth = now.getMonth();
        this.monthlyCount = 0;
      }
  
      // No access token or exceeded free limit → return empty
      if (!this.accessToken || this.monthlyCount >= this.MONTHLY_LIMIT) {
        return { predictions: [], available: false };
      }
  ```

- **Fix:** Separate bounded request execution, provider response validation, quota accounting, and fallback orchestration into small functions with explicit outcome types. Centralize only shared policy; keep provider-specific response semantics visible.

## Notifications

### [HIGH] Push-token removal uses undefined, so TypeORM does not clear the token

- **File:** `backend/src/notifications/notifications.service.ts:123`
- **Problem:** TypeORM ignores undefined update values rather than assigning SQL NULL. The only field supplied here is undefined, leaving no update assignment. Using the installed TypeORM query builder with synthetic entity metadata and an uninitialized DataSource, this call raised UpdateValuesMissingError during query construction without connecting to a database. The stored push token would remain, so any caller relying on this helper for unregister/logout/opt-out cannot complete that removal. The external callers of this helper were outside scope.
- **Evidence:**

  ```typescript
    async registerPushToken(userId: string, token: string) {
      await this.userRepository.update(userId, { pushToken: token });
      this.logger.log(`Push token registered for user ${userId}`);
    }
  
    async removePushToken(userId: string) {
      await this.userRepository.update(userId, { pushToken: undefined });
    }
  ```

- **Fix:** Write an explicit null to a nullable pushToken column and make the type contract reflect nullability. Verify the affected row/result and test that subsequent push lookup no longer returns the token. Audit unregister callers separately for the desired device/account semantics.

### [HIGH] Rejected push responses are logged as sent without examining HTTP or ticket status

- **File:** `backend/src/notifications/notifications.service.ts:175`
- **Problem:** The response body is parsed and discarded; response.ok/status and per-message error tickets are never checked. An HTTP 429 JSON error and an HTTP 200 body with a DeviceNotRegistered error both produced 'Push sent: 1 messages' and no failure record in the mock. Invalid tokens are retained and retryable failures are not distinguishable from success. The fetch also has no timeout/cancellation bound, while notification creation awaits it.
- **Evidence:**

  ```typescript
    private async sendPushNotifications(messages: ExpoPushMessage[]) {
      try {
        const response = await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: {
            Accept: 'application/json',
            'Accept-Encoding': 'gzip, deflate',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(messages),
        });
  
        await response.json();
        this.logger.log(`Push sent: ${messages.length} messages`);
  ```

- **Fix:** Check HTTP status and validate each provider ticket before recording the outcome. Clear invalid tokens, report per-recipient failures, and use bounded retry/backoff only for eligible transient failures. Add a timeout and separate durable in-app notification creation from push-delivery state so slow delivery does not indefinitely hold the caller.

## Email

### [HIGH] Default SMTP configuration permits plaintext fallback instead of requiring TLS

- **File:** `backend/src/email/email.module.ts:41`
- **Problem:** email.secure defaults to false (the standard port-587 STARTTLS mode), but the transport never sets requireTLS. That makes STARTTLS opportunistic: if the server or an intervening peer omits its advertisement, authentication can proceed without encryption. In an offline probe of the installed Nodemailer SMTP protocol handler, an EHLO response advertising AUTH PLAIN but no STARTTLS reached the connect state with secure=false; setting requireTLS=true instead requested STARTTLS. No socket or email was opened/sent. The risk applies when SMTP_SECURE is false, including the default, rather than a deployment already using implicit TLS.
- **Evidence:**

  `backend/src/config/email.config.ts:4`

  ```typescript
    host: process.env.SMTP_HOST || 'localhost',
    port: parseInt(process.env.SMTP_PORT || '587', 10),
    secure: process.env.SMTP_SECURE === 'true',
    user: process.env.SMTP_USER || '',
    pass: process.env.SMTP_PASS || '',
  ```

  `backend/src/email/email.module.ts:41`

  ```typescript
          return {
            transport: {
              host: configService.get<string>('email.host'),
              port: configService.get<number>('email.port'),
              secure: configService.get<boolean>('email.secure'),
              auth: {
                user: smtpUser,
                pass: configService.get<string>('email.pass'),
              },
  ```

- **Fix:** Require verified TLS for production SMTP: use secure=true for an implicit-TLS endpoint or requireTLS=true for STARTTLS, preserving certificate/hostname verification. Reject external SMTP configuration that permits plaintext fallback; any approved local-relay exception should be explicit.

### [MEDIUM] Email logging masks the recipient label but can still reveal recipients and authentication secrets

- **File:** `backend/src/email/email.service.ts:114`
- **Problem:** Transport error messages are appended verbatim to masked-recipient logs and copied into API-usage errorCode fields. A synthetic SMTP rejection containing `<person@example.test>` exposed that full recipient in both outputs despite the wrapper's maskEmail call. Separately, non-production sends whose result includes message (such as JSON transport) log the complete verification URL/token or six-digit code and recipient. Those token logs were reproduced under their actual development condition; this is not a claim that the guarded debug branch runs in correctly configured production.
- **Evidence:**

  `backend/src/email/email.service.ts:114`

  ```typescript
        if (this.isDev && result?.message) {
          this.logger.debug(
            `[DEV] Verification email for ${email}:\n` +
              `  URL: ${verificationUrl}`,
          );
  ```

  `backend/src/email/email.service.ts:187`

  ```typescript
        if (this.isDev && result?.message) {
          this.logger.debug(`[DEV] Verification code for ${email}: ${code}`);
        }
  ```

  `backend/src/email/email.service.ts:381`

  ```typescript
      } catch (error) {
        this.logger.error(
          `Failed to send password reset email to ${maskEmail(email)}: ${getErrorMessage(error)}`,
        );
        this.apiUsageService
          ?.logApiUsage({
            provider: 'email',
            feature: 'email',
            status: 'error',
            errorCode: getErrorMessage(error).slice(0, 100),
            latencyMs: Date.now() - startTime,
  ```

- **Fix:** Redact and bound transport diagnostics before both logging and usage persistence, preferring structured status/error codes. Remove reusable verification tokens/codes from logs, including development logs; correlate messages with opaque diagnostic identifiers instead.

### [LOW] Email delivery and usage/error handling are repeated across long methods

- **File:** `backend/src/email/email.service.ts:76`
- **Problem:** AST inspection measured sendVerificationEmail at 71 lines, sendVerificationCodeEmail at 66, sendPasswordResetEmail at 70, and sendRawHtmlWithAttachments at 54. The methods repeat send timing, success/error accounting, recipient masking, development logging, and rethrow behavior; language subject maps add substantial literal data. Duplicated diagnostic policy contributes to inconsistent handling of sensitive fields. Usage-write rejections also have empty catch handlers, leaving accounting failures unobservable even though mail-delivery failures correctly rethrow.
- **Evidence:**

  `backend/src/email/email.service.ts:121`

  ```typescript
        this.apiUsageService
          ?.logApiUsage({
            provider: 'email',
            feature: 'email',
            status: 'success',
            latencyMs: Date.now() - startTime,
          })
          .catch(() => {});
        this.logger.log(`Verification email sent to ${maskEmail(email)}`);
      } catch (error) {
        this.logger.error(
          `Failed to send verification email to ${maskEmail(email)}: ${getErrorMessage(error)}`,
        );
        this.apiUsageService
          ?.logApiUsage({
            provider: 'email',
            feature: 'email',
            status: 'error',
            errorCode: getErrorMessage(error).slice(0, 100),
            latencyMs: Date.now() - startTime,
          })
          .catch(() => {});
        // Always throw — email delivery failure must be reported to the caller
        throw error;
  ```

  `backend/src/email/email.service.ts:372`

  ```typescript
        this.apiUsageService
          ?.logApiUsage({
            provider: 'email',
            feature: 'email',
            status: 'success',
            latencyMs: Date.now() - startTime,
          })
          .catch(() => {});
        this.logger.log(`Password reset email sent to ${maskEmail(email)}`);
      } catch (error) {
        this.logger.error(
          `Failed to send password reset email to ${maskEmail(email)}: ${getErrorMessage(error)}`,
        );
        this.apiUsageService
          ?.logApiUsage({
            provider: 'email',
            feature: 'email',
            status: 'error',
            errorCode: getErrorMessage(error).slice(0, 100),
            latencyMs: Date.now() - startTime,
          })
          .catch(() => {});
        // Always throw — email delivery failure must be reported to the caller
        throw error;
  ```

- **Fix:** Extract a small delivery wrapper with one safe logging/accounting policy while keeping each public method's recipient, template, subject, and context explicit. Move locale subject data into a typed table and preserve rejection propagation. Surface bounded usage-accounting failures without reclassifying an already sent email as a delivery failure.

## Config

### [HIGH] Production JWT checks accept whitespace and publicly known fallback secrets

- **File:** `backend/src/config/jwt.config.ts:9`
- **Problem:** The production guard tests truthiness only. Synthetic production configuration accepted a single-space access secret and refresh secret, and also accepted the literal published development defaults. Staging or an unset NODE_ENV silently selects those defaults when keys are missing. The factory can therefore supply predictable HMAC key material despite its production-required-secret check. Actual deployed secrets and auth strategy algorithm/token-purpose enforcement were outside scope; no algorithm-confusion claim is made.
- **Evidence:**

  `backend/src/config/jwt.config.ts:7`

  ```typescript
    const isProd = process.env.NODE_ENV === 'production';
  
    if (isProd && !process.env.JWT_SECRET) {
      throw new Error('JWT_SECRET must be set in production');
    }
    if (isProd && !process.env.JWT_REFRESH_SECRET) {
      throw new Error('JWT_REFRESH_SECRET must be set in production');
    }
  ```

  `backend/src/config/jwt.config.ts:22`

  ```typescript
    return {
      secret: process.env.JWT_SECRET || 'dev-secret-key',
      expiresIn: process.env.JWT_EXPIRATION || '15m',
      refreshSecret: process.env.JWT_REFRESH_SECRET || 'dev-refresh-secret',
      refreshExpiresIn: process.env.JWT_REFRESH_EXPIRATION || '30d',
  ```

- **Fix:** Validate nonempty trimmed values and adequate randomly generated secret strength, reject known development placeholders in production, and document distinct access/refresh key policy. Limit hardcoded development fallback behavior to explicitly approved local development/test modes; require configured keys for staging and other deployed environments.

### [HIGH] The migration DataSource bypasses runtime TLS verification and production required-env checks

- **File:** `backend/src/config/data-source.ts:15`
- **Problem:** The runtime database factory defaults production TLS to rejectUnauthorized=true, honors a CA file, and rejects missing/blank required connection settings. The standalone migration DataSource instead defaults missing credentials/host to localhost/postgres and sets rejectUnauthorized=false whenever production TLS is enabled, ignoring DB_SSL_CA and DB_SSL_REJECT_UNAUTHORIZED. With the same synthetic production environment and CA, runtime returned verified TLS plus that CA while CLI returned unverified TLS. With required values omitted, runtime threw but CLI still constructed default connection options. Migration credentials/data are exposed to an unverified endpoint, and misconfiguration can direct CLI operations at the wrong database.
- **Evidence:**

  `backend/src/config/data-source.ts:13`

  ```typescript
  export default new DataSource({
    type: 'postgres',
    host: process.env.DB_HOST || 'localhost',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    username: process.env.DB_USERNAME || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    database: process.env.DB_DATABASE || 'travelplanner',
    entities: [__dirname + '/../**/*.entity{.ts,.js}'],
    migrations: [__dirname + '/../migrations/*{.ts,.js}'],
    ssl:
      process.env.DB_SSL === 'false'
        ? false
        : process.env.NODE_ENV === 'production'
          ? { rejectUnauthorized: false }
          : false,
  ```

  `backend/src/config/database.config.ts:30`

  ```typescript
    if (process.env.DB_SSL === 'false') return false;
    if (process.env.DB_SSL !== 'true' && process.env.NODE_ENV !== 'production')
      return false;
  
    const rejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false';
    const sslConfig: { rejectUnauthorized: boolean; ca?: string } = {
      rejectUnauthorized,
    };
  
    if (process.env.DB_SSL_CA) {
      sslConfig.ca = fs.readFileSync(process.env.DB_SSL_CA, 'utf8');
  ```

  `backend/src/config/database.config.ts:49`

  ```typescript
      type: 'postgres',
      host: requireEnvInProduction('DB_HOST') || 'localhost',
      port: parseInt(process.env.DB_PORT || '5432', 10),
      username: requireEnvInProduction('DB_USERNAME') || 'postgres',
      password: requireEnvInProduction('DB_PASSWORD') || 'postgres',
      database: requireEnvInProduction('DB_DATABASE') || 'travelplanner',
  ```

- **Fix:** Share connection validation and TLS construction between runtime and CLI, including production-required settings, CA loading, and certificate verification. Keep migration execution flags separate from connection/security policy. Require an explicit approved override for any insecure local connection.

### [MEDIUM] OAuth callback validation uses a case-sensitive substring instead of parsing the URL

- **File:** `backend/src/config/oauth.config.ts:7`
- **Problem:** The production localhost guard rejects only strings containing lowercase 'localhost'. Synthetic production configurations accepted http://LOCALHOST:3000/cb, http://127.0.0.1:3000/cb, and http://[::1]:3000/cb. Conversely, a valid remote HTTPS callback containing '?hint=localhost' was replaced with the hardcoded production callback. This defeats the stated no-localhost policy and can break the registered redirect URI. These values come from operator configuration, so no remote-user callback override or OAuth bypass was demonstrated.
- **Evidence:**

  ```typescript
  /** In production, never allow localhost callback URLs */
  function resolveCallbackUrl(envVar: string | undefined, path: string): string {
    if (envVar && !envVar.includes('localhost')) return envVar;
    if (process.env.NODE_ENV === 'production') return `${PROD_DOMAIN}${path}`;
    return envVar || `http://localhost:3000${path}`;
  ```

- **Fix:** Parse the callback as a URL, normalize its hostname, require the production HTTPS/origin policy, and reject loopback/invalid callback destinations explicitly. Validate the actual host rather than unrelated query/path substrings; fail clearly on misconfiguration instead of silently selecting a different callback.

**Clean areas:** Expense CRUD/balance/settlement paths check trip membership, and individual expense lookups include both expenseId and tripId; outsider read/balance/delete probes returned 403. Creation validates payer/split membership and uses an explicit field map plus cascade-enabled splits. This verifies cross-trip isolation, not an owner/creditor-only policy within a shared trip. Social controllers take actor IDs from CurrentUser, reject self-follow in the service, require public trips for likes, and filter both feeds/profile trip lists to isPublic=true. Follow and like entities declare pair uniqueness; feed formatting exposes a small user/trip projection and batches like lookups rather than querying once per trip. Notification reads, counts, updates, and deletes include the current userId; list limits are capped at 50, as are social list/feed limits. Notification bodies are JSON/push text in scope, with no demonstrated HTML-rendering sink. Raw query-builder predicates use bound parameters. Mapbox and Google destinations are fixed; a URL-shaped input remained an encoded path component on api.mapbox.com, and API tokens did not appear in the synthetic prediction response. SMTP send failures rethrow, and the offline Nodemailer CRLF-subject probe did not create an injected Bcc header or extra recipient. No hardcoded SMTP/API password was found; the known JWT development defaults are addressed above. The runtime database factory rejects missing production settings and defaults to verified TLS, production synchronization is disabled, and marketing defaults to off with image count clamped to 0–3. These observations are limited to the inspected declarations and tested paths, not an end-to-end deployment security guarantee.
